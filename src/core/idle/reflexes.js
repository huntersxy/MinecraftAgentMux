import { DANGER_HEALTH } from '../damage-assessment.js';
/**
 * Layer A: Always-On Survival Reflex Engine (`SurvivalReflexEngine`).
 *
 * Decoupled from Layer B ambient idle autonomy so the bot never starves,
 * stands in contact hazards, or ignores attackers even when ambient idle
 * is disabled or in post-task standby. Every reflex can still be explicitly
 * toggled off via `mc_idle({ action: "reflexes", reflexes: { ... } })`.
 */
import { isPlayerSource } from '../damage-assessment.js';
import { readBackendState } from '../util.js';
import { foodScore } from '../smelting-data.js';
import {
  decideEncounterAction,
  evaluateCombatReadiness,
  filterReachableHostiles,
} from '../combat-tactics.js';
import {
  isAirBlockName,
  isHazardBlockName,
  isReplaceableBlock,
  isSafeBuildingBlockItem,
  isSolidSupportBlock,
} from '../block-taxonomy.js';
import { playerOverlapsFootprint } from '../placement-geometry.js';
import { DEFAULT_REFLEX_CONFIG } from './presets.js';

function isNonSurvivalMode(st) {
  const gm = String(st?.game?.gameMode || st?.gameMode || '').toLowerCase();
  return gm === 'creative' || gm === 'spectator';
}

export class SurvivalReflexEngine {
  constructor(controller) {
    this.ctrl = controller;
    this.config = { ...DEFAULT_REFLEX_CONFIG };
    this._respawnSafetyPromise = null;
    this._safetyLockUntil = 0;
    this._lastSafetyLockRecordAt = 0;
    this._hazardFieldCooldowns = new Map();
    this._hazardFieldDirections = new Map();
    this._lastEatFailed = false;
  }

  get agent() {
    return this.ctrl.agent;
  }

  configure(patch = {}) {
    if (!patch || typeof patch !== 'object') return this.summary();
    for (const key of Object.keys(DEFAULT_REFLEX_CONFIG)) {
      if (patch[key] !== undefined) {
        this.config[key] = Boolean(patch[key]);
      }
    }
    return this.summary();
  }

  summary() {
    return { ...this.config };
  }

  isEnabled() {
    return Boolean(this.config.enabled);
  }

  isSafetyLocked() {
    return this._safetyLockUntil > Date.now();
  }

  safetyLockSummary() {
    const remainingMs = Math.max(0, this._safetyLockUntil - Date.now());
    return {
      active: remainingMs > 0,
      until: remainingMs > 0 ? new Date(this._safetyLockUntil).toISOString() : null,
      remainingMs,
    };
  }

  refreshDeathSafetyLock() {
    const incidents = this.agent.incidents;
    if (typeof incidents?.recentDeaths !== 'function') return [];
    const deaths = incidents.recentDeaths({ scope: incidents.activeScope, withinMs: 120000, limit: 20 });
    if (!deaths.length) return deaths;
    const now = Date.now();
    if (this._safetyLockUntil <= now) {
      this._safetyLockUntil = now + 120000;
      if (this._lastSafetyLockRecordAt < now - 5000) {
        this._lastSafetyLockRecordAt = now;
        this.ctrl._record('idle_safety_lock', {
          durationMs: 120000,
          deaths: deaths.length,
          latestSource: deaths[0]?.sourceName || 'unknown',
        });
      }
    }
    return deaths;
  }

  pruneTransientMaps() {
    if (this._hazardFieldDirections.size > 64) {
      for (const key of this._hazardFieldDirections.keys()) {
        if (!this._hazardFieldCooldowns.has(key)) this._hazardFieldDirections.delete(key);
      }
    }
  }

  _hazardFieldKey(field) {
    const center = field?.center || {};
    return `${Math.round(Number(center.x) || 0)},${Math.round(Number(center.y) || 0)},${Math.round(Number(center.z) || 0)}`;
  }

  _watchHazardFieldEscape(taskId, fieldKey) {
    if (!taskId || !fieldKey || typeof this.agent.backend?.path !== 'function') return;
    const timer = setTimeout(async () => {
      try {
        const snapshot = await this.agent.backend.path({ taskId, probe: true });
        const task = snapshot?.task || null;
        const reason = task?.error?.reason || task?.error?.details?.reason || null;
        const traveled = Number(task?.result?.traveledDistance);
        const failed = task?.state === 'failed'
          || (task?.state === 'completed' && Number.isFinite(traveled) && traveled < 1);
        if (!failed) return;
        this._hazardFieldCooldowns.set(fieldKey, Date.now() + 15000);
        this.ctrl._record('idle_hazard_field_route_blocked', {
          fieldKey,
          taskId,
          reason: reason || 'NO_PROGRESS',
          state: task?.state || null,
          traveledDistance: Number.isFinite(traveled) ? traveled : null,
        });
        if (this._hazardFieldCooldowns.size > 64) {
          const now = Date.now();
          for (const [key, until] of this._hazardFieldCooldowns) {
            if (until <= now) this._hazardFieldCooldowns.delete(key);
          }
        }
      } catch {
        /* Navigation task may have been superseded or backend disconnected. */
      }
    }, 17000);
    timer.unref?.();
  }

  async buildEmergencyRespawnCover(st, base, nearbyHostiles = []) {
    const backend = this.agent.backend;
    if (!backend || typeof backend.interact !== 'function' || typeof backend.blocksAt !== 'function') return false;
    const inv = await backend.inventory?.().catch(() => null);
    const counts = inv?.counts || {};
    const registry = backend.bot?.registry || null;
    const material = Object.entries(counts)
      .filter(([name, count]) => Number(count) > 0 && isSafeBuildingBlockItem(name, registry))
      .sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0];
    if (!material) return false;

    const nearest = nearbyHostiles
      .map((threat) => threat?.entity?.position || threat?.position)
      .filter((p) => Number.isFinite(Number(p?.x)) && Number.isFinite(Number(p?.z)))
      .sort((a, b) => Math.hypot(a.x - st.position.x, a.z - st.position.z) - Math.hypot(b.x - st.position.x, b.z - st.position.z))[0];
    const tx = nearest ? Number(nearest.x) - (base.x + 0.5) : 1;
    const tz = nearest ? Number(nearest.z) - (base.z + 0.5) : 0;
    const primary = Math.abs(tx) >= Math.abs(tz)
      ? [tx >= 0 ? 1 : -1, 0]
      : [0, tz >= 0 ? 1 : -1];
    const side = primary[0] ? [[0, -1], [0, 1]] : [[-1, 0], [1, 0]];
    const directions = [primary, ...side];
    const positions = [];
    for (const [dx, dz] of directions) {
      positions.push(
        { x: base.x + dx, y: base.y - 1, z: base.z + dz },
        { x: base.x + dx, y: base.y, z: base.z + dz },
        { x: base.x + dx, y: base.y + 1, z: base.z + dz },
      );
    }
    const read = await backend.blocksAt({ positions }).catch(() => null);
    const blockMap = new Map((read?.blocks || []).map((block) => [`${block.x},${block.y},${block.z}`, block]));
    const isHazard = (block) => isHazardBlockName(block, { includeWater: true });
    let built = 0;
    await backend.equip({ item: material, destination: 'hand' }).catch(() => {});
    for (const [dx, dz] of directions) {
      const floor = blockMap.get(`${base.x + dx},${base.y - 1},${base.z + dz}`);
      if (!isSolidSupportBlock(floor)) continue;
      for (const y of [base.y, base.y + 1]) {
        const cell = { x: base.x + dx, y, z: base.z + dz };
        const target = blockMap.get(`${cell.x},${cell.y},${cell.z}`);
        if (target && !isAirBlockName(target) && !isReplaceableBlock(target)) {
          if (isSolidSupportBlock(target) && !isHazard(target)) built++;
          continue;
        }
        if (st?.position && playerOverlapsFootprint(st.position, [cell])) continue;
        const placed = await backend.interact({ action: 'place_block', x: cell.x, y: cell.y, z: cell.z, face: 'up' }).catch(() => null);
        if (placed?.placed || placed?.blockAfter === material) built++;
      }
    }
    if (built < 2) return false;
    this.ctrl._record('idle_respawn_cover', { material, blocks: built, base: { x: base.x, y: base.y, z: base.z }, hostile: nearest ? { x: nearest.x, z: nearest.z } : null });
    this.agent.events?.emitEvent?.('idle_action', { action: 'idle_respawn_cover', material, blocks: built, position: base });
    return true;
  }

  async tryRespawnSafety() {
    if (!this.config.enabled || !this.config.respawnSafety) return false;
    if (this._respawnSafetyPromise) return this._respawnSafetyPromise;
    this._respawnSafetyPromise = (async () => {
      const backend = this.agent.backend;
      const st = await readBackendState(backend);
      if (!st?.inWorld || st.dead || typeof backend?.blocksAt !== 'function') return false;
      const base = st.blockPosition || (st.position
        ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) }
        : null);
      if (!base) return false;

      const nearbyHostiles = typeof backend.nav?._findReachableHostiles === 'function'
        ? backend.nav._findReachableHostiles(16)
        : [];
      const recentDeaths = typeof this.agent.incidents?.recentDeaths === 'function'
        ? this.agent.incidents.recentDeaths({ scope: this.agent.incidents.activeScope, withinMs: 120000, limit: 20 })
        : [];
      const recentCombatDeath = recentDeaths.some((death) => death?.sourceKind === 'entity' || death?.details?.lastDamage?.sourceKind === 'entity');
      if (recentCombatDeath && await this.buildEmergencyRespawnCover(st, base, nearbyHostiles)) return true;

      const candidates = [{ x: base.x, y: base.y, z: base.z, distance: 0 }];
      for (let radius = 1; radius <= 6; radius++) {
        for (let dx = -radius; dx <= radius; dx++) {
          for (let dz = -radius; dz <= radius; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
            for (const dy of [-1, 0, 1]) {
              candidates.push({
                x: base.x + dx,
                y: base.y + dy,
                z: base.z + dz,
                distance: Math.hypot(dx, dz) + Math.abs(dy) * 0.5,
              });
            }
          }
        }
      }
      candidates.sort((a, b) => a.distance - b.distance);
      const selected = candidates.slice(0, 360);
      const positions = [];
      for (const c of selected) {
        positions.push(
          { x: c.x, y: c.y - 1, z: c.z },
          { x: c.x, y: c.y, z: c.z },
          { x: c.x, y: c.y + 1, z: c.z },
          { x: c.x, y: c.y + 2, z: c.z },
        );
      }
      const read = await backend.blocksAt({ positions }).catch(() => null);
      const blocks = read?.blocks || [];
      const contactHazard = (block) => isHazardBlockName(block, { includeWater: true });
      const airLike = (block) => !block || block.isAir || isReplaceableBlock(block) || block.solid === false || block.boundingBox === 'empty';
      const safeFloor = (block) => isSolidSupportBlock(block);
      const safeSpace = (block) => airLike(block) && !contactHazard(block);
      let chosen = null;
      let openFallback = null;
      for (let i = 0; i + 3 < blocks.length; i += 4) {
        const c = selected[i / 4];
        const floor = blocks[i];
        const feet = blocks[i + 1];
        const head = blocks[i + 2];
        const roof = blocks[i + 3];
        if (!c || !safeFloor(floor) || !safeSpace(feet) || !safeSpace(head)) continue;
        const remembered = backend.nav?.findHazardNear?.({ x: c.x, y: c.y, z: c.z });
        if (remembered) continue;
        const hostileNearby = nearbyHostiles.some((threat) => {
          const p = threat?.entity?.position;
          return p && Math.hypot((c.x + 0.5) - p.x, (c.z + 0.5) - p.z) <= 16;
        });
        if (hostileNearby) continue;
        const night = st.time?.isDay === false || (st.weather?.thunderState ?? 0) > 0;
        const covered = safeFloor(roof);
        if (night && covered) {
          chosen = c;
          break;
        }
        if (!night && !openFallback) openFallback = c;
      }
      if (!chosen) chosen = openFallback;
      if (!chosen) {
        return await this.buildEmergencyRespawnCover(st, base, nearbyHostiles);
      }
      if (chosen.distance === 0 && st.position
        && Math.hypot(st.position.x - (chosen.x + 0.5), st.position.z - (chosen.z + 0.5)) <= 1.5
        && Math.abs(st.position.y - chosen.y) <= 1.5) return true;
      const result = await backend.goto({
        x: chosen.x,
        y: chosen.y,
        z: chosen.z,
        range: 1,
        requiredY: chosen.y,
        verticalTolerance: 1,
        timeoutMs: 10000,
        waitMs: 8000,
        allowBreak: false,
        allowPlace: false,
        allowParkour: false,
        allowSprint: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      if (result?.ok !== false) {
        this.agent.events?.emitEvent?.('idle_action', {
          action: 'idle_respawn_safety_move',
          position: { x: chosen.x, y: chosen.y, z: chosen.z },
        });
        return true;
      }
      return false;
    })().finally(() => {
      this._respawnSafetyPromise = null;
    });
    return this._respawnSafetyPromise;
  }

  /**
   * Pre-ambient vitals reflexes: respawn, death safety lock, drowning, auto-eat.
   * Returns `'handled'` if an action was taken or execution should stop this tick,
   * or `'continue'` to proceed.
   */
  async runVitalsReflexes(st, epoch, tickCtx, { reflexOnly = false } = {}) {
    const allowRespawn = reflexOnly
      ? (this.config.enabled && this.config.autoRespawn)
      : Boolean(this.ctrl.config.autoRespawn);
    if (allowRespawn && st.dead) {
      if (!this.ctrl._onCooldown('auto_respawn', 5000)) {
        this.ctrl._markActivity('auto_respawn');
        await this.agent.backend.interact({ action: 'respawn' }).catch(() => {});
        this.ctrl._record('auto_respawn');
      }
      return 'handled';
    }
    if (!st.inWorld || st.dead) return 'handled';

    this.refreshDeathSafetyLock();
    if (this._safetyLockUntil > Date.now()) {
      await this.tryRespawnSafety().catch(() => {});
      return 'handled';
    }

    const nonSurvival = isNonSurvivalMode(st);
    if (nonSurvival) return 'continue';

    // Drowning survival reflex
    if (this.config.enabled && this.config.drowningEscape && typeof st.oxygen === 'number' && st.oxygen <= 8 && !this.ctrl._onCooldown('auto_oxygen', 8000)) {
      this.ctrl._markActivity('auto_oxygen');
      // Terrestrial A* rejects submerged starts, so first try the protocol
      // backend's bounded buoyancy and open-surface retreat.
      if (st.inWater && typeof this.agent.backend.move === 'function') {
        const res = await this.agent.backend.move({ jump: true, allowWater: true, forward: 0, ticks: 20 }).catch(() => null);
        this.ctrl._record('idle_avoid_drowning', { oxygen: st.oxygen, ok: res?.ok ?? false, reason: res?.reason || null });
        const after = res?.state;
        const stillDrowning = res?.ok === false || (after?.inWater && typeof after?.oxygen === 'number' && after.oxygen <= 8);
        if (!stillDrowning) return 'handled';
        // Still trapped under a ceiling/ice: allow faster retry and fall through to surface recovery.
        if (this.ctrl._activityCooldowns) this.ctrl._activityCooldowns.set('auto_oxygen', Date.now() - 6000);
      }
      if (typeof this.agent.backend.navAction === 'function') {
        const res = await this.agent.backend.navAction({ action: 'surface', radius: 12, timeoutMs: 12000, waitMs: 0 }).catch(() => null);
        const taskId = await this.ctrl._adoptIdleTask(res, epoch, { allowWhenDisabled: reflexOnly });
        if (taskId) {
          this.ctrl._record('idle_avoid_drowning', { oxygen: st.oxygen, taskId });
          return 'handled';
        }
      } else if (typeof this.agent.backend.move === 'function') {
        await this.agent.backend.move({ jump: true, ticks: 12 }).catch(() => {});
        this.ctrl._record('idle_avoid_drowning', { oxygen: st.oxygen });
        return 'handled';
      }
    }

    // Auto-eat reflex
    const allowEat = reflexOnly
      ? (this.config.enabled && this.config.autoEat)
      : Boolean(this.ctrl.config.autoEat);
    if (
      allowEat
      && ((typeof st.food === 'number' && st.food <= 14) || (typeof st.health === 'number' && st.health <= 12 && (st.food ?? 20) < 20))
      && !this.ctrl._onCooldown('auto_eat', this._lastEatFailed ? 15000 : 4000)
    ) {
      const inv = await tickCtx.getInventory();
      if (this.ctrl._isStale(epoch, { allowWhenDisabled: reflexOnly })) return 'handled';
      const hasFood = !inv || (inv.items || []).some((it) => foodScore(it.name) > 0);
      if (!hasFood) {
        this._lastEatFailed = true;
        this.ctrl._markActivity('auto_eat');
      } else {
        const res = await this.agent.skills.inventory({ action: 'eat' }).catch(() => null);
        this.ctrl._markActivity('auto_eat');
        if (res?.ok) {
          this._lastEatFailed = false;
          this.ctrl._record('auto_eat', { item: res.item, foodAfter: res.foodAfter });
          return 'handled';
        }
        this._lastEatFailed = true;
      }
    }

    return 'continue';
  }

  /**
   * Hazard & dense contact-hazard field escape reflexes.
   */
  async runHazardReflexes(st, epoch, { reflexOnly = false } = {}) {
    if (!this.config.enabled || !this.config.hazardEscape || isNonSurvivalMode(st)) return false;
    const pos = st?.position;
    if (!pos) return false;

    if (!this.ctrl._onCooldown('hazard_escape', 2500)) {
      const hazard = this.agent.backend.nav?.findHazardNear?.(pos);
      if (hazard) {
        this.ctrl._markActivity('hazard_escape');
        const res = await Promise.resolve(this.agent.backend.navAction?.({
          action: 'flee',
          x: hazard.pos?.x,
          y: hazard.pos?.y,
          z: hazard.pos?.z,
          distance: 7,
          timeoutMs: 12000,
          waitMs: 0,
          allowBreak: false,
          allowPlace: false,
          scaffoldMin: 0,
          scaffoldBudgetMs: 0,
        })).catch(() => null);
        const taskId = await this.ctrl._adoptIdleTask(res, epoch, { allowWhenDisabled: reflexOnly });
        if (taskId || (res && res.ok !== false && !this.ctrl._isStale(epoch, { allowWhenDisabled: reflexOnly }))) {
          this.ctrl._record('idle_escape_hazard', {
            hazard: hazard.name || 'environmental hazard',
            position: hazard.pos || null,
            remembered: Boolean(hazard.remembered),
            taskId: taskId || null,
          });
          return true;
        }
      }
    }

    if (!this.ctrl._onCooldown('hazard_field_escape', 10000)) {
      const field = this.agent.backend.nav?.findHazardFieldNear?.(pos, 8);
      const fieldKey = field ? this._hazardFieldKey(field) : null;
      const fieldBlockedUntil = fieldKey ? (this._hazardFieldCooldowns.get(fieldKey) || 0) : 0;
      if (field && fieldBlockedUntil <= Date.now()) {
        this.ctrl._markActivity('hazard_field_escape');
        const dx = Number(pos.x) - Number(field.center?.x ?? pos.x);
        const dz = Number(pos.z) - Number(field.center?.z ?? pos.z);
        const length = Math.hypot(dx, dz) || 1;
        const directionAttempt = fieldKey ? (this._hazardFieldDirections.get(fieldKey) || 0) : 0;
        const baseAngle = Math.atan2(dz / length, dx / length);
        const angle = baseAngle + directionAttempt * (Math.PI / 2);
        if (fieldKey) this._hazardFieldDirections.set(fieldKey, (directionAttempt + 1) % 4);
        const escapeTarget = {
          x: Math.round((Number(pos.x) + Math.cos(angle) * 14) * 2) / 2,
          z: Math.round((Number(pos.z) + Math.sin(angle) * 14) * 2) / 2,
        };
        const res = typeof this.agent.backend.goto === 'function'
          ? await Promise.resolve(this.agent.backend.goto({
            ...escapeTarget,
            goal: 'xz',
            range: 2,
            timeoutMs: 16000,
            waitMs: 0,
            allowBreak: false,
            allowPlace: false,
            allowParkour: false,
            allowSprint: false,
            maxFallHeight: 2,
            progressive: true,
            progressiveStep: 10,
            progressiveThreshold: 12,
            hazardDetourRadius: 10,
            scaffoldMin: 0,
            scaffoldBudgetMs: 0,
          })).catch(() => null)
          : await Promise.resolve(this.agent.backend.navAction?.({
            action: 'flee',
            x: field.center?.x,
            y: field.center?.y,
            z: field.center?.z,
            distance: 12,
            timeoutMs: 16000,
            waitMs: 0,
            allowBreak: false,
            allowPlace: false,
            scaffoldMin: 0,
            scaffoldBudgetMs: 0,
          })).catch(() => null);
        const taskId = await this.ctrl._adoptIdleTask(res, epoch, { allowWhenDisabled: reflexOnly });
        if (taskId || (res && res.ok !== false && !this.ctrl._isStale(epoch, { allowWhenDisabled: reflexOnly }))) {
          if (taskId) this._watchHazardFieldEscape(taskId, fieldKey);
          this.ctrl._record('idle_escape_hazard_field', {
            count: field.count,
            center: field.center,
            fieldKey,
            nearest: field.nearest || null,
            target: escapeTarget,
            taskId: taskId || null,
          });
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Combat self-defense / flee reflex (used both by Layer A under-attack reflex
   * and by Layer B `self_defense` behavior).
   */
  async trySelfDefense(st, epoch = this.ctrl._epoch, tickCtx = null, { reflexOnly = false } = {}) {
    if (isNonSurvivalMode(st)) return false;
    const isBodyguard = !reflexOnly && (this.ctrl.config.mode === 'guard' || this.ctrl.config.preset === 'bodyguard');
    const night = st?.time?.isDay === false || (typeof st?.weather?.thunderState === 'number' && st.weather.thunderState > 0);
    const baseRadius = reflexOnly ? 8 : this.ctrl.config.radius;
    const guardRange = isBodyguard
      ? Math.min(night ? 24 : 12, Math.max(12, baseRadius))
      : Math.min(8, baseRadius);
    const scanRange = isBodyguard && night ? Math.max(32, guardRange) : Math.max(14, Math.min(20, baseRadius));
    const entities = tickCtx
      ? await tickCtx.getEntities(scanRange)
      : await this.agent.backend
        .observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: scanRange, chatLimit: 0 })
        .then((obs) => (obs?.nearbyEntities?.entities || []).slice().sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)))
        .catch(() => []);

    const botPos = st?.position || null;
    const nonBlacklisted = entities.filter((e) => !isPlayerSource(e) && !this.ctrl._isEntityBlacklisted(e.id));
    const provokedIds = this.ctrl._activeProvokedSet();
    const threats = await filterReachableHostiles(nonBlacklisted, botPos, {
      blocksAt: typeof this.agent.backend?.blocksAt === 'function' ? (a) => this.agent.backend.blocksAt(a) : null,
      maxDistance: guardRange,
      provokedIds,
      knownHostile: (name) => this.agent.backend?.hazardMemory?.isKnownEntityHostile?.(name),
      includeBlocked: true,
    });
    if (!threats.length) return false;
    if (epoch !== this.ctrl._epoch) return false;

    let ownerPos = null;
    if (!reflexOnly && this.ctrl._effectiveActivities().includes('follow_player')) {
      const selfName = String(st?.username || '').toLowerCase();
      const owner = this.ctrl.config.target
        ? entities.find((e) => String(e.username || e.name || '').toLowerCase() === String(this.ctrl.config.target).toLowerCase())
        : entities.find((e) => (e.player || e.type === 'player') && String(e.username || e.name || '').toLowerCase() !== selfName);
      ownerPos = owner?.position || null;
    }

    const inv = tickCtx ? await tickCtx.getInventory() : await this.agent.backend.inventory?.().catch(() => null);
    if (epoch !== this.ctrl._epoch) return false;
    const readiness = evaluateCombatReadiness(inv);

    const decision = decideEncounterAction({
      state: st,
      threats,
      readiness,
      mode: reflexOnly ? 'free' : this.ctrl.config.mode,
      preset: reflexOnly ? null : this.ctrl.config.preset,
      ownerPos,
      allowFight: true,
      guardRadius: guardRange,
    });

    if (decision.action === 'none') return false;

    if (decision.action === 'flee') {
      if (this.ctrl._onCooldown('idle_flee', 5000)) return false;
      if (typeof this.agent.backend?.navAction !== 'function') return false;
      this.ctrl._markActivity('idle_flee');
      const origin = decision.fleeOrigin || decision.primaryThreat?.entity?.position;
      const res = await this.agent.backend.navAction({
        action: 'flee',
        x: origin?.x,
        y: origin?.y,
        z: origin?.z,
        distance: 14,
        waitMs: 0,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      const taskId = await this.ctrl._adoptIdleTask(res, epoch, { allowWhenDisabled: reflexOnly });
      if (taskId || (res && res.ok !== false && epoch === this.ctrl._epoch)) {
        const threatName = decision.primaryThreat?.entity?.name || 'hostile';
        this.agent.events?.emitEvent?.('hostile_encounter', {
          action: 'flee',
          reason: decision.reason,
          threat: threatName,
          threatCount: threats.length,
          health: st.health,
        });
        this.ctrl._record('idle_flee', {
          threat: threatName,
          reason: decision.reason,
          threatCount: threats.length,
          health: st.health,
        });
        return true;
      }
      return false;
    }

    const target = decision.target;
    const res = await this.agent.skills.world({
      action: 'combat_engage',
      entityId: target.id,
      kill: false,
      maxHits: isBodyguard ? 4 : 2,
      useShield: decision.useShield,
      autoFlee: true,
      dangerHealth: DANGER_HEALTH,
      allowTerrainModification: false,
    }).catch(() => null);

    if (res && (res.ok || res.hits > 0 || res.fled)) {
      this.agent.events?.emitEvent?.('hostile_encounter', {
        action: res.fled ? 'flee' : 'engage',
        target: target.name,
        strategy: res.strategy || decision.strategy,
        hits: res.hits ?? 0,
        killed: !!res.killed,
        fled: !!res.fled,
      });
      this.ctrl._record(res.fled ? 'idle_flee' : 'idle_guard_attack', {
        target: target.name,
        entityId: target.id,
        strategy: res.strategy || decision.strategy,
        hits: res.hits ?? 1,
        killed: !!res.killed,
      });
      return true;
    }
    this.ctrl._blacklistEntity(target.id, 20000);
    return false;
  }
}
