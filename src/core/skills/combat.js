import { DANGER_HEALTH } from '../damage-assessment.js';
import { AgentError, CODES } from '../errors.js';
import { clampInt, sleep } from '../util.js';
import { normalizeItemName } from '../smelting-data.js';
import {
  AERIAL_MELEE_RANGE,
  AERIAL_MELEE_VERTICAL,
  classifyHostile,
  computeFleeOrigin,
  evaluateCombatReadiness,
  filterReachableHostiles,
  weaponCooldownMs,
} from '../combat-tactics.js';

export async function combatEngage({ skills, backend }, args) {
  const targetName = args.type || args.name || null;
  let entityId = args.entityId;
  const autoPickHostile = args.hostile === true && !targetName && entityId === undefined;
  if (!targetName && entityId === undefined && !autoPickHostile) {
    throw new AgentError(CODES.INVALID_ARGS, 'combat_engage requires type/name, entityId, or hostile=true');
  }

  // Keep combat discovery in step with find_entities.  A mob can be
  // returned by the shared world search at the maximum supported radius,
  // so narrowing this value here makes a visible target look missing.
  const radius = clampInt(args.radius, 2, 64, 20);
  const maxHits = args.kill ? clampInt(args.maxHits, 1, 40, 15) : clampInt(args.maxHits, 1, 20, 1);
  const dangerHealth = clampInt(args.dangerHealth, 1, 18, DANGER_HEALTH);
  const autoFlee = args.autoFlee !== false;
  const deadline = Date.now() + clampInt(args.timeoutMs, 2000, 120000, 25000);

  let weaponName = null;
  let shieldReady = false;
  let shieldUsed = false;
  if (args.autoEquip !== false) {
    const eqSword = await skills.inventory({ action: 'equip', item: 'best_sword' }).catch(() => null);
    if (eqSword?.item) weaponName = eqSword.item;
    else {
      const eqAxe = await skills.inventory({ action: 'equip', item: 'best_axe' }).catch(() => null);
      if (eqAxe?.item) weaponName = eqAxe.item;
      else {
        // A pickaxe is an emergency melee weapon when survival has not
        // produced a sword or axe yet. Keep ranged-threat readiness based
        // on real weapons while still preventing empty-hand attacks.
        const eqPickaxe = await skills.inventory({ action: 'equip', item: 'best_pickaxe' }).catch(() => null);
        if (eqPickaxe?.item) weaponName = eqPickaxe.item;
      }
    }
    if (args.useShield !== false) {
      const invNow = await backend.inventory().catch(() => null);
      const readiness = evaluateCombatReadiness(invNow);
      if (readiness.hasShield && !readiness.shieldEquipped) {
        const eqShield = await skills.inventory({ action: 'equip', item: 'shield', destination: 'offhand' }).catch(() => null);
        shieldReady = !!(eqShield && eqShield.ok !== false);
      } else {
        shieldReady = readiness.shieldEquipped;
      }
    }
  }

  let hits = 0;
  let killed = false;
  let fled = false;
  let abortReason = null;
  let strategy = 'melee';
  let engagedTarget = null;
  let navigation = null;
  let consecutiveMisses = 0;

  while (hits < maxHits && Date.now() < deadline) {
    const st = await backend.state();
    if (!weaponName && st?.heldItem?.name) weaponName = st.heldItem.name;
    const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: Math.max(radius, 20), chatLimit: 0 });
    const observedEntities = obs.nearbyEntities?.entities || [];
    // Mineflayer's observe snapshot may be capped or arrive before a
    // distant entity update. Merge its direct loaded-entity index when the
    // backend exposes it, so find_entities and combat_engage share target
    // identity and position data.
    const directEntityResult = typeof backend._listEntities === 'function'
      ? backend._listEntities(Math.max(radius, 20), 128)
      : null;
    const directEntities = Array.isArray(directEntityResult)
      ? directEntityResult
      : (directEntityResult?.entities || []);
    const byId = new Map();
    for (const entity of [...observedEntities, ...directEntities]) {
      if (entity?.id !== undefined && entity?.id !== null) byId.set(entity.id, entity);
    }
    const entities = [...byId.values()];

    // A distant mob can be present in the backend entity search while the
    // immediate observe snapshot is still catching up. Reuse the same
    // public search path exposed by mc_world before declaring TARGET_NOT_FOUND.
    if ((targetName || entityId !== undefined) && !entities.some((entity) => (
      entityId !== undefined
        ? Number(entity.id) === Number(entityId)
        : normalizeItemName(entity.name).includes(normalizeItemName(targetName))
    ))) {
      const searched = await skills.world({ action: 'find_entities', ...(targetName ? { type: targetName } : {}), radius, maxCount: 128 }).catch(() => null);
      for (const entity of searched?.entities || []) {
        if (entity?.id !== undefined && entity?.id !== null) byId.set(entity.id, entity);
      }
      entities.splice(0, entities.length, ...byId.values());
    }

    if (typeof st.health === 'number' && st.health <= dangerHealth) {
      abortReason = 'DANGER_LOW_HEALTH';
      if (autoFlee && typeof backend.navAction === 'function') {
        const nearbyThreats = await filterReachableHostiles(entities, st.position, {
          blocksAt: typeof backend.blocksAt === 'function' ? (a) => backend.blocksAt(a) : null,
          maxDistance: 14,
          includeProvoked: true,
        });
        const origin = computeFleeOrigin(st.position, nearbyThreats);
        if (origin) {
          await backend.navAction({ action: 'flee', x: origin.x, y: origin.y, z: origin.z, distance: 12, timeoutMs: 8000, waitMs: 3500 }).catch(() => {});
          fled = true;
        }
      }
      break;
    }

    let match = null;
    if (entityId !== undefined) {
      match = entities.find((e) => Number(e.id) === Number(entityId));
    } else if (targetName) {
      const key = normalizeItemName(targetName);
      match = entities.find((e) => normalizeItemName(e.name).includes(key));
    } else if (autoPickHostile) {
      const reachable = await filterReachableHostiles(entities, st.position, {
        blocksAt: typeof backend.blocksAt === 'function' ? (a) => backend.blocksAt(a) : null,
        maxDistance: radius,
      });
      match = reachable[0]?.entity || null;
      if (match) entityId = match.id;
    }

    if (!match) {
      if (hits > 0) killed = true;
      else abortReason = 'TARGET_NOT_FOUND';
      break;
    }

    engagedTarget = { id: match.id, name: match.name };
    const profile = classifyHostile(match.name);
    strategy = profile.archetype === 'explosive'
      ? 'kite_creeper'
      : profile.archetype === 'ranged'
        ? 'shield_approach'
        : 'melee';

    // Raise offhand shield briefly before closing in on ranged enemies
    if (shieldReady && strategy === 'shield_approach' && match.distance > 3.6 && match.distance <= 14 && typeof backend.interact === 'function') {
      if (match.position && typeof backend.look === 'function') {
        await backend.look({ x: match.position.x, y: match.position.y + 1.2, z: match.position.z }).catch(() => {});
      }
      await backend.interact({ action: 'use_item', offhand: true, holdTicks: 8 }).catch(() => {});
      shieldUsed = true;
    }

    const desiredReach = strategy === 'kite_creeper' ? 3.4 : 3.1;
    if (profile.aerial) {
      const verticalGap = match.position && st.position
        ? Math.abs(Number(match.position.y) - Number(st.position.y))
        : 0;
      // A flying target can only be struck during a low pass. Never walk the
      // A* toward its airborne hover point; wait for/evade a real swoop.
      if (match.distance > AERIAL_MELEE_RANGE
        || (Number.isFinite(verticalGap) && verticalGap > AERIAL_MELEE_VERTICAL)) {
        abortReason = 'TARGET_OUT_OF_REACH';
        break;
      }
    } else if (match.distance > desiredReach && match.position) {
      const go = await backend.goto({
        x: match.position.x,
        y: match.position.y,
        z: match.position.z,
        range: strategy === 'kite_creeper' ? 2.6 : 2,
        timeoutMs: Math.min(20000, Math.max(6500, Math.round(match.distance * 300))),
        ...(args.allowTerrainModification === false ? {
          allowBreak: false,
          allowPlace: false,
          scaffoldMin: 0,
          scaffoldBudgetMs: 0,
        } : {}),
      }).catch((error) => ({
        ok: false,
        error: { reason: error?.details?.reason || error?.reason || 'NAVIGATION_FAILED', message: error?.message || String(error) },
      }));
      navigation = go ? {
        ok: go.ok !== false,
        running: !!go.running,
        state: go.state || null,
        reason: go.error?.reason || null,
        message: go.error?.message || null,
        details: go.error?.details || null,
        goal: go.goal || go.result?.goal || null,
        elapsedMs: go.elapsedMs ?? go.result?.elapsedMs ?? null,
        position: go.position || null,
      } : { ok: false, running: false, state: null, reason: 'NAVIGATION_FAILED', message: null, position: null };
      if (!go?.ok || go.running) {
        abortReason = go?.error?.reason || (go?.running ? 'NAVIGATION_TIMEOUT' : 'TARGET_UNREACHABLE');
        if (go?.running && typeof backend.stop === 'function') {
          await backend.stop({ taskId: go.taskId, cancelReason: 'combat navigation did not arrive' }).catch(() => {});
          navigation.stopped = true;
        }
        break;
      }
    }

    try {
      const atk = await backend.interact({ action: 'attack_entity', entityId: match.id, radius: 5 });
      hits++;
      consecutiveMisses = 0;
      if (atk.entityStillPresent === false) {
        killed = true;
        break;
      }
      // Creeper kiting: backstep immediately after each hit to reset explosion fuse!
      if (strategy === 'kite_creeper' && typeof backend.move === 'function') {
        if (match.position && typeof backend.look === 'function') {
          await backend.look({ x: match.position.x, y: match.position.y + 1.0, z: match.position.z }).catch(() => {});
        }
        await backend.move({ forward: -1, ticks: 10 }).catch(() => {});
      }
    } catch {
      consecutiveMisses++;
      if (consecutiveMisses >= 3) {
        abortReason = 'TARGET_UNREACHABLE';
        break;
      }
    }

    const cooldown = weaponCooldownMs(weaponName);
    if (hits < maxHits && Date.now() < deadline) {
      await sleep(Math.min(cooldown, Math.max(100, deadline - Date.now())));
    }
  }
  return {
    ok: hits > 0 && (!abortReason || killed),
    action: 'combat_engage',
    target: engagedTarget,
    strategy,
    weapon: weaponName,
    shieldUsed,
    navigation,
    hits,
    killed,
    fled,
    abortReason,
    state: await backend.state(),
  };
}
