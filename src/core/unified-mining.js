import { prepareHarvest, verifyHarvest } from './mods/harvest.js';
import { scoreEquipmentItem } from './smelting-data.js';
import { AgentError, CODES } from './errors.js';
import { blockKey, collectedItems, countHeld, MINING_SKIP_BLOCKS, regionPositions } from './mining.js';
import { isFallingBlockName, isLiquidBlockName, isStructureBlockName, isUnbreakableBlock } from './block-taxonomy.js';
import { normalizeBlockName } from './unified-pathfinder.js';
import { digInventoryView, isDurabilityItem, planDigTool, toolKindOf } from './tool-selection.js';
import { sleep } from './util.js';

const coords = ({ x, y, z }) => ({ x, y, z });
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const adjacent = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];

// Use the session's block and item registries. Numeric IDs belong to that
// registry only, so never interpret a bridge slot number as an item ID.
async function switchToSafeHand(nav, task, inv, ctx) {
  const items = Array.isArray(inv?.items) ? inv.items : [];
  const bySlot = new Map();
  for (const item of items) {
    const slot = Number(item?.slot);
    if (Number.isInteger(slot)) bySlot.set(slot, item);
  }
  if (bySlot.size) {
    const slots = [...bySlot.keys()];
    const hotbarBase = slots.some((slot) => slot >= 0 && slot <= 8) ? 0 : 36;
    let safeQuick = -1;
    for (let quick = 0; quick < 9; quick++) {
      const item = bySlot.get(hotbarBase + quick);
      if (!item) {
        safeQuick = quick;
        break;
      }
      if (safeQuick < 0 && !isDurabilityItem(item, ctx)) safeQuick = quick;
    }
    if (safeQuick >= 0) {
      const res = await nav._control(task, 'interact', { action: 'switch_hotbar', slot: safeQuick });
      if (res?.ok === false) return { ok: false, reason: 'BARE_HAND_SWITCH_FAILED' };
      const heldAfter = typeof res?.heldItem === 'string' ? res.heldItem : res?.heldItem?.name || '';
      if (heldAfter && isDurabilityItem(heldAfter, ctx)) return { ok: false, reason: 'BARE_HAND_NOT_CONFIRMED', held: heldAfter };
      return { ok: true, slot: safeQuick };
    }
  }
  const safe = digInventoryView(inv).items.find((item) => !isDurabilityItem(item, ctx));
  if (safe && typeof nav.backend.equip === 'function') {
    const res = await nav._control(task, 'equip', { item: safe.name, destination: 'hand' });
    if (res?.ok === false) return { ok: false, reason: 'BARE_HAND_SWITCH_FAILED' };
    const confirmed = String(res?.item || '').toLowerCase().replace(/^minecraft:/, '');
    if (confirmed && confirmed !== safe.name) return { ok: false, reason: 'BARE_HAND_NOT_CONFIRMED', held: confirmed };
    return { ok: true, item: safe.name };
  }
  return { ok: false, reason: 'BARE_HAND_UNAVAILABLE' };
}

export async function digBlock(nav, task, target, { harvest = false, helper = null, timeoutMs = 15000 } = {}) {
  const expectedBlock = normalizeBlockName(target.name ?? target.expectedName);
  if (nav._protected(target) || nav.config.blocksToAvoidBreaking.includes(expectedBlock)) {
    return { ok: false, reason: 'PROTECTED_BLOCK' };
  }
  const registry = nav.backend.navigationRegistry;
  const block = registry?.blocksByName?.[expectedBlock];
  const moddedTools = nav.backend.bot?._moddedRegistry?.tools || nav.backend.moddedRegistry?.tools || null;
  let equipped = false;
  if (nav.config.autoTool && (block || helper) && typeof nav.backend.equip === 'function') {
    const required = block?.harvestTools && Object.keys(block.harvestTools).length ? block.harvestTools : null;
    const inv = await nav.backend.inventory();
    const plan = planDigTool({
      block: block || { name: expectedBlock },
      inventory: inv,
      registry,
      moddedTools,
      harvest,
    });
    if (plan.missingHarvestTool) return { ok: false, reason: 'MISSING_HARVEST_TOOL' };
    let selectedName = plan.selectedName;
    if (!selectedName && helper && !required) {
      // A server helper rule may name a tool category that the vanilla
      // material table does not know (e.g. modded log materials). Rank by
      // the same registry-derived category, never by a weapon's combat score.
      const ranked = digInventoryView(inv).items
        .map(({ name }) => ({
          name,
          score: scoreEquipmentItem(name, helper.rule.tool),
          kind: toolKindOf(name, { registry, moddedTools }),
        }))
        .filter((it) => it.score > 0 && it.kind !== 'sword' && it.kind !== 'shield')
        .sort((a, b) => b.score - a.score);
      if (ranked.length) selectedName = ranked[0].name;
    }
    if (selectedName) {
      const heldName = String(plan.heldName || '').toLowerCase().replace(/^minecraft:/, '');
      if (heldName !== selectedName) {
        const res = await nav._control(task, 'equip', { item: selectedName, destination: 'hand' });
        if (res?.ok === false) return { ok: false, reason: 'EQUIP_FAILED', item: selectedName };
        const confirmed = String(res?.item || res?.state?.heldItem?.name || res?.inventory?.mainHand?.name || '')
          .toLowerCase().replace(/^minecraft:/, '');
        if (confirmed && confirmed !== selectedName) {
          return { ok: false, reason: 'EQUIP_NOT_CONFIRMED', requested: selectedName, held: confirmed };
        }
      }
      equipped = true;
    } else if (plan.needsUnequip) {
      const switched = await switchToSafeHand(nav, task, inv, { registry, moddedTools });
      if (!switched.ok) return { ok: false, reason: switched.reason || 'BARE_HAND_UNAVAILABLE', ...(switched.held ? { held: switched.held } : {}) };
    }
  }
  const activate = !!helper?.canActivate && equipped;
  if (activate) {
    await nav._checkpoint(task);
    const current = await nav._state();
    const { danger } = await nav._safety(current);
    if (danger) throw new AgentError(CODES.ACTION_FAILED, danger.message, { reason: danger.reason });
    if (nav._protected(target)) return { ok: false, reason: 'PROTECTED_BLOCK' };
  }
  if (helper) helper.activated = activate;
  return nav._control(task, activate ? 'digWithStance' : 'interact', {
    ...(activate && { signal: task._abort.signal }),
    action: 'dig_block', ...coords(target), expectedBlock, taskId: task.taskId,
    timeoutMs: Math.min(timeoutMs, task._deadline - Date.now()),
  });
}

function matches(block, spec) {
  const name = normalizeBlockName(block?.name);
  return name && !block.isAir && !block.unknown && block.loaded !== false && block.known !== false
    && !MINING_SKIP_BLOCKS.has(name) && !isUnbreakableBlock(block)
    && (!spec.blocks.length || spec.blocks.includes(name));
}

async function selection(nav, task, spec, ignored) {
  if (!spec.coords && !spec.region) {
    const result = await nav.backend.findBlocks({ blocks: spec.blocks, radius: spec.radius, maxCount: 256 });
    return (result.blocks || []).filter((b) => matches(b, spec) && !ignored.has(blockKey(b)));
  }
  const pool = [];
  const batch = [];
  const scan = async () => {
    await nav._checkpoint(task);
    const blocks = await nav._readBlocksAt(batch.splice(0));
    for (const block of blocks) if (matches(block, spec)) pool.push(block);
  };
  for (const pos of spec.coords ? [spec.coords] : regionPositions(spec.region)) {
    if (!ignored.has(blockKey(pos))) batch.push(pos);
    if (batch.length === 512) await scan();
    if (pool.length >= spec.want + 64) break;
  }
  if (batch.length) await scan();
  return pool;
}

// The protocol backend used to inspect these cells through bot.blockAt.
// A batched snapshot gives the same protection to real-client mining.
async function nearConstruction(nav, target) {
  const wood = /_(?:log|wood|stem|hyphae)$/.test(target.name);
  const radius = wood ? 3 : 2;
  const positions = [];
  for (let x = -radius; x <= radius; x++) for (let z = -radius; z <= radius; z++) {
    for (let y = -2; y <= (wood ? 10 : 2); y++) {
      positions.push({ x: target.x + x, y: target.y + y, z: target.z + z });
    }
  }
  const cells = await nav._readBlocksAt(positions);
  return cells.some((b) => isStructureBlockName(b) && Math.abs(b.x - target.x) <= 2 &&
    Math.abs(b.y - target.y) <= 2 && Math.abs(b.z - target.z) <= 2)
    || (wood && !cells.some((b) => b.y >= target.y && /leaves/.test(b.name)));
}

async function inspect(nav, target, spec) {
  const positions = [coords(target), ...adjacent.map(([dx, dy, dz]) =>
    ({ x: target.x + dx, y: target.y + dy, z: target.z + dz }))];
  const [live, ...near] = await nav._readBlocksAt(positions);
  if (!matches(live, spec) || live.name !== target.name) return 'TARGET_CHANGED';
  if (nav._protected(target) || (nav.config.protectBuilds && isStructureBlockName(live))) return 'PROTECTED_BLOCK';
  if (nav.config.blocksToAvoidBreaking.includes(normalizeBlockName(live.name))) return 'PROTECTED_BLOCK';
  if (near.length !== adjacent.length || near.some((b) => !b || b.unknown || b.missing || b.known === false || b.loaded === false)) return 'NO_SAFE_ROUTE';
  if (nav.config.dontMineUnderFallingBlock && isFallingBlockName(near[0])) return 'FALLING_BLOCK';
  if (nav.config.dontCreateFlow && near.some(isLiquidBlockName)) return 'FLUID_RISK';
  if (!near.some((b) => b.isAir || b.solid === false)) {
    return (spec.legitMine ?? nav.config.legitMine) ? 'NOT_EXPOSED' : 'ENCLOSED';
  }
  return null;
}

async function extract(nav, task, target, spec) {
  const player = await nav._state();
  const { danger } = await nav._safety(player);
  if (danger) throw new AgentError(CODES.ACTION_FAILED, danger.message, { reason: danger.reason });
  const rejected = await inspect(nav, target, spec);
  if (rejected && rejected !== 'ENCLOSED') return { ok: false, reason: rejected };
  if (nav.config.protectBuilds && await nearConstruction(nav, target)) return { ok: false, reason: 'PROTECTED_BLOCK' };
  const approach = await nav._approachTargetWithRoute(task, target, task.args, rejected === 'ENCLOSED');
  if (!approach.ok) return approach;
  try {
    return await harvestFromStand(nav, task, target, spec);
  } catch (error) {
    // At the lip of a workface the ceiling can obstruct the eye-to-centre
    // ray. Step back on the already verified route; never dig the obstruction.
    const previous = approach.route?.stands?.at(-2);
    if (error.details?.reason !== 'LINE_OF_SIGHT_BLOCKED' || !previous ||
        (previous.x === target.x && previous.z === target.z) || distance(previous, target) > 3) throw error;
    const retreat = await nav._runNoDigToStand(task, previous, { timeoutMs: 4000 });
    if (!retreat.ok) throw error;
    await nav._checkpoint(task);
    return harvestFromStand(nav, task, target, spec);
  }
}

async function harvestFromStand(nav, task, target, spec) {
  const state = await nav._state();
  const p = state.position;
  if (target.y < Math.floor(p.y) && Math.abs(p.x - target.x - 0.5) < 0.8 && Math.abs(p.z - target.z - 0.5) < 0.8) {
    return { ok: false, reason: 'PLAYER_SUPPORT' };
  }
  const safety = await nav._safety(state);
  if (safety.danger) throw new AgentError(CODES.ACTION_FAILED, safety.danger.message, { reason: safety.danger.reason });
  const changed = await inspect(nav, target, spec);
  if (changed) return { ok: false, reason: changed === 'ENCLOSED' ? 'NO_SAFE_ROUTE' : changed };
  const helper = await prepareHarvest(nav, task, target, spec, p);
  if (helper?.blocked) return { ok: false, reason: helper.blocked };
  const result = await digBlock(nav, task, target, { harvest: true, helper, timeoutMs: 30000 });
  return verifyHarvest(nav, task, helper, target, result);
}

async function collectNearby(nav, task, mined) {
  // Let the server publish the dropped stack and its initial velocity.
  await sleep(350);
  await nav._checkpoint(task);
  const relevant = (e) => e.position && (e.itemName || e.name === 'item')
    && mined.some(({ pos }) => distance(pos, e.position) <= 3);
  const drops = (await nav._nearbyEntities(12)).filter(relevant);
  if (!drops.length) {
    await sleep(250);
    await nav._checkpoint(task);
    drops.push(...(await nav._nearbyEntities(12)).filter(relevant));
  }
  if (!drops.length) return [];
  const nearby = async () => (await nav._nearbyEntities(12)).filter(relevant);
  let pending = drops;
  // A near goal may finish just outside pickup distance. Re-read the live
  // stack before one precise attempt, never dig or build to chase a drop.
  for (const exact of [false, true]) {
    for (const drop of pending.slice(0, 8)) {
      await nav._checkpoint(task);
      const { x, y, z } = drop.position;
      const goal = exact
        ? { kind: 'block', x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), range: 0 }
        : { kind: 'near', x, y, z, range: 1 };
      const step = await nav._runToGoal(task, goal, { timeoutMs: 3000, allowBreak: false, allowPlace: false });
      if (step?.reason?.startsWith('DANGER_') || step?.reason === 'DEATH') {
        throw new AgentError(CODES.ACTION_FAILED, 'Drop collection interrupted by danger', { reason: step.reason });
      }
    }
    await sleep(200);
    pending = await nearby();
    if (!pending.length) return [];
  }
  return pending.slice(0, 64).map(({ id, position, itemName, itemCount }) => ({ id, position, itemName, itemCount }));
}

export async function runMining(nav, task, spec, blacklist) {
  const counts = async () => ({ ...(await nav.backend.inventory?.())?.counts });
  if (spec.countMode === 'total' && !nav.backend.inventory) throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Inventory unavailable');
  const before = spec.collect || spec.countMode === 'total' ? await counts() : {};
  const requested = spec.countMode === 'total' ? Math.max(0, spec.want - countHeld(spec.blocks, before)) : spec.want;
  const minedBlocks = [];
  const skipped = [];
  const visited = new Set(blacklist);
  let skippedNoRoute = 0;
  let failedStarts = 0;
  const update = (currentTarget = null) => {
    const mined = minedBlocks.length;
    const remaining = Math.max(0, requested - mined);
    const resumeState = { requested, mined, remaining, blocks: spec.blocks, blacklist: [...blacklist].slice(-64) };
    task.progress = { ...task.progress, requested, mined, remaining, currentTarget, resumeState };
  };
  update();
  while (minedBlocks.length < requested) {
    await nav._checkpoint(task);
    const pool = await selection(nav, task, spec, visited);
    if (!pool.length) break;
    const { position } = await nav._state();
    const previousSize = visited.size;
    pool.sort((a, b) => distance(a, position) - distance(b, position));
    for (const target of pool) {
      if (minedBlocks.length >= requested) break;
      await nav._checkpoint(task);
      const key = blockKey(target);
      if (visited.has(key)) continue;
      visited.add(key);
      update(coords(target));
      let dig;
      try {
        dig = await extract(nav, task, target, spec);
      } catch (err) {
        const reason = err.details?.reason || err.code;
        if (err.code !== CODES.ACTION_FAILED || String(reason).startsWith('DANGER_') || reason === 'DEATH') throw err;
        dig = { ok: false, reason, message: err.message };
      }
      if (dig?.broken === true || (dig?.ok && dig.broken !== false)) {
        failedStarts = 0;
        minedBlocks.push({ block: target.name, pos: coords(target) });
        for (const extra of dig.verifiedExtra || []) {
          const id = blockKey(extra.pos);
          if (visited.has(id)) continue;
          visited.add(id);
          minedBlocks.push(extra);
        }
      } else {
        const reason = dig?.reason || 'DIG_FAILED';
        if (reason === 'NO_SAFE_ROUTE') skippedNoRoute++;
        blacklist.add(key);
        const route = dig?.result;
        const diagnostic = route && { stepIndex: route.stepIndex, stand: route.stand, stopper: route.stopper, details: route.details };
        if (skipped.length < 64) skipped.push({ target, reason, rejections: dig?.rejections?.slice(0, 8), ...diagnostic });
        // Retrying the same failed entrance for every ore in a vein can
        // starve keepalives and damage the surroundings. Return control.
        if (route && !route.completed && ++failedStarts >= 3) {
          task.progress.blocker = { reason, target, ...diagnostic };
          update();
          break;
        }
      }
      update();
    }
    if (task.progress.blocker || spec.coords || previousSize === visited.size) break;
  }
  const uncollectedDrops = minedBlocks.length && spec.collect && nav.backend.inventory
    ? await collectNearby(nav, task, minedBlocks) : [];
  const collected = spec.collect ? collectedItems(before, await counts()) : {};
  if (spec.all && minedBlocks.length && !skipped.length) {
    task.progress = { ...task.progress, remaining: 0, resumeState: null };
  }
  const ok = task.progress.remaining === 0;
  const reason = ok ? 'COMPLETED' : minedBlocks.length ? 'PARTIAL' : task.progress.blocker?.reason || (skippedNoRoute ? 'NO_SAFE_ROUTE' : skipped[0]?.reason) || 'NO_LOCATIONS';
  return { ...task.progress, ok, reason, alreadySatisfied: requested === 0, all: spec.all,
    minedBlocks, collected, uncollectedDrops, collectionIncomplete: uncollectedDrops.length > 0,
    skipped, skippedNoRoute, route: task.route || null };
}
