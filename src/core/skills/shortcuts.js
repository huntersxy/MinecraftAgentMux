/**
 * High-level unified shortcut skills (`AgentSkills`) operating purely on the
 * unified backend interface (works identically in Mineflayer, adapted:<id>,
 * and HeadlessMC modes).
 *
 * Provides:
 *   - craft(args):     Plan -> Inspect chests/recipes -> Choose -> Execute
 *   - container(args): scan / inspect / search / withdraw / deposit with ChestMemory
 *   - inventory(args): summary / equip (smart best_pickaxe/best_armor/etc.) / eat / drop / collect
 *   - smelt(args):     plan / start / status / collect
 *   - world(args):     find_blocks / find_entities / sleep / combat_engage / place_block / use_block
 *   - waypoint(args):  save / list / get / delete / goto
 */
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { getBackendTraits } from '../backend-registry.js';
import { AgentError, CODES } from '../errors.js';
import { clampInt, readBackendState, sleep } from '../util.js';
import { ChestMemory, posKey } from './chest-memory.js';
import { moveStack, transferItems } from './transfer.js';
import { buildAcquirePlan } from './craft-planner.js';
import { buildObtainPlan } from './obtain-planner.js';
import { WaypointStore } from '../waypoints.js';
import { analyzeEntrance, analyzeStandingColumn } from '../world-perception.js';
import { renderStructureSvg } from '../structure-renderer.js';
import { describeScene } from '../scene-observer.js';
import { StructureBuilder } from './builder.js';
import {
  isAirBlockName,
  isContainerWithLid,
  isHazardBlockName,
  isLiquidBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isSolidSupportBlock,
  isWorkstationBlockName,
} from '../block-taxonomy.js';
import {
  PLACEMENT_FACE_OFFSETS,
  blockPosKey,
  doesBlockCollideOnPlacement,
  eyeDistanceToBlock,
  normalizeBlockPos,
  placementFootprint,
  playerOverlapsFootprint,
  rankStandCandidates,
  selectPlacementFace,
} from '../placement-geometry.js';
import {
  BED_BLOCKS,
  CONTAINER_BLOCKS,
  FOOD_SCORES,
  FUEL_ITEMS,
  chooseFuel,
  FURNACE_BLOCKS,
  foodScore,
  isHostileEntityName,
  normalizeItemName,
  scoreEquipmentItem,
} from '../smelting-data.js';
import {
  classifyHostile,
  computeFleeOrigin,
  evaluateCombatReadiness,
  filterReachableHostiles,
  weaponCooldownMs,
} from '../combat-tactics.js';

const FACE_OFFSETS = PLACEMENT_FACE_OFFSETS;
// Full player inventory capacity (36 slots * 64). Craft/drop counts are
// deltas for this call, so batch requests are not capped at one stack.
const MAX_CRAFT_COUNT = 2304;
const MAX_DROP_COUNT = 2304;

function blocksList(res) {
  return Array.isArray(res) ? res : (res?.blocks || []);
}

function inventoryCountOf(inv, itemName) {
  if (!inv) return null;
  if (inv.counts && typeof inv.counts === 'object') {
    const count = Number(inv.counts[itemName] || 0);
    return Number.isFinite(count) ? count : 0;
  }
  if (Array.isArray(inv.items)) {
    let seen = false;
    let total = 0;
    for (const item of inv.items) {
      if (normalizeItemName(item?.name || '') !== itemName) continue;
      seen = true;
      total += Number(item.count) || 0;
    }
    if (seen) return total;
  }
  return null;
}

export class AgentSkills {
  constructor(agent) {
    this.agent = agent;
    this.chestMemory = new ChestMemory(path.join(agent.config.stateDir, 'container-memory.json'));
    this.waypoints = new WaypointStore(path.join(agent.config.stateDir, 'waypoints.json'));
    this.builder = new StructureBuilder(this);
  }

  _backend(cap = 'state') {
    return this.agent._requireCapability(cap);
  }

  async _context() {
    const backend = this._backend('state');
    const st = await backend.state();
    const host = this.agent.session?.host || 'local';
    const port = this.agent.session?.port || 25565;
    const serverKey = `${host}:${port}`;
    const dimension = st?.game?.dimension || st?.dimension || 'overworld';
    const origin = st?.blockPosition || (st?.position ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) } : null);
    const worldId = backend.worldIdentity?.id || st?.worldIdentity?.id || null;
    return { backend, state: st, serverKey, dimension, origin, worldId };
  }

  async validateWaypointTarget(waypoint, { maxDrop = 1, scanBelow = 6 } = {}) {
    const { backend } = await this._context();
    if (!waypoint || ![waypoint.x, waypoint.y, waypoint.z].every((n) => Number.isFinite(Number(n)))) {
      throw new AgentError(CODES.INVALID_ARGS, 'A waypoint with numeric x, y and z is required');
    }
    const x = Math.floor(Number(waypoint.x));
    const y = Math.floor(Number(waypoint.y));
    const z = Math.floor(Number(waypoint.z));
    const positions = [{ x, y, z }, { x, y: y + 1, z }];
    for (let offset = 1; offset <= Math.max(1, Math.floor(Number(scanBelow) || 6)); offset++) positions.push({ x, y: y - offset, z });
    const sampled = await backend.blocksAt({ positions });
    const blocks = sampled?.blocks || [];
    const analysis = analyzeStandingColumn({ position: { x, y, z }, blocks, maxDrop, scanBelow });
    // An unloaded destination is expected during progressive navigation. Let
    // the navigator warm that chunk instead of rejecting it as stale.
    if (analysis.reason === 'TARGET_CHUNK_NOT_LOADED') return { ok: true, checked: false, reason: analysis.reason, analysis };
    return { ok: analysis.ok, checked: true, reason: analysis.reason, analysis };
  }

  async _sampleLocalBlockMap(backend, center, { radius = 3, yMin = -3, yMax = 3 } = {}) {
    if (typeof backend.blocksAt !== 'function') return null;
    const base = normalizeBlockPos(center);
    if (!base) return null;
    const positions = [];
    for (let dy = yMin; dy <= yMax; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
          positions.push({ x: base.x + dx, y: base.y + dy, z: base.z + dz });
        }
      }
    }
    const map = new Map();
    for (let i = 0; i < positions.length; i += 1024) {
      const res = await backend.blocksAt({ positions: positions.slice(i, i + 1024) }).catch(() => null);
      for (const block of blocksList(res)) {
        const key = blockPosKey(block);
        if (key) map.set(key, block);
      }
    }
    return map.size ? map : null;
  }

  async _moveToNonOverlappingStand(backend, pos, {
    footprint = null,
    reach = 4.0,
    timeoutMs = 15000,
    allowPlace = false,
    scaffoldMin = 0,
    scaffoldBudgetMs = 0,
  } = {}) {
    const target = normalizeBlockPos(pos);
    const avoid = Array.isArray(footprint) && footprint.length
      ? footprint.map(normalizeBlockPos).filter(Boolean)
      : (target ? [target] : []);
    const stBefore = await readBackendState(backend);
    const blocksMap = await this._sampleLocalBlockMap(backend, target, { radius: 3, yMin: -3, yMax: 3 });
    let candidates = rankStandCandidates(target, {
      footprint: avoid,
      currentPos: stBefore?.position || null,
      maxReach: reach,
      blocksMap,
    });
    if (!candidates.length && blocksMap) {
      candidates = rankStandCandidates(target, {
        footprint: avoid,
        currentPos: stBefore?.position || null,
        maxReach: reach,
        blocksMap: null,
      });
    }
    if (typeof backend.goto !== 'function') {
      throw new AgentError(CODES.ACTION_FAILED, `Player overlaps placement target at (${target.x},${target.y},${target.z}) and cannot reposition`, {
        reason: 'PLACEMENT_OVERLAPS_PLAYER',
        pos: target,
        footprint: avoid,
      });
    }
    const perCandidateTimeout = Math.min(Math.max(3000, timeoutMs), 8000);
    for (const cand of candidates.slice(0, 8)) {
      const go = await backend.goto({
        x: cand.x,
        y: cand.y,
        z: cand.z,
        goal: 'block',
        range: 0,
        avoidPositions: avoid,
        maxReach: reach,
        noFallback: true,
        timeoutMs: perCandidateTimeout,
        waitMs: perCandidateTimeout,
        allowBreak: false,
        allowPlace,
        allowParkour: false,
        allowSprint: false,
        scaffoldMin,
        scaffoldBudgetMs,
      }).catch(() => null);
      if (!go || go.ok === false || go.running) continue;
      let stAfter = await readBackendState(backend);
      let afterPos = stAfter?.position || null;
      if (afterPos && playerOverlapsFootprint(afterPos, avoid)) {
        // Player reached the non-overlapping integer cell but its 0.6-wide AABB
        // still grazes the target edge: nudge toward the center of `cand`.
        const inCandCell = Math.floor(afterPos.x) === cand.x && Math.floor(afterPos.z) === cand.z;
        if (inCandCell && typeof backend.look === 'function' && typeof backend.move === 'function') {
          await backend.look({ x: cand.x + 0.5, y: cand.y + 1.0, z: cand.z + 0.5 }).catch(() => {});
          await backend.move({ forward: 1, ticks: 4 }).catch(() => {});
          stAfter = await readBackendState(backend);
          afterPos = stAfter?.position || afterPos;
        }
      }
      if (!afterPos || (!playerOverlapsFootprint(afterPos, avoid) && eyeDistanceToBlock(afterPos, target) <= reach + 0.5)) {
        return { ok: true, alreadyInReach: false, repositioned: true, stand: cand, navTaskId: go.taskId };
      }
    }
    throw new AgentError(CODES.ACTION_FAILED, `Could not move to a non-overlapping standing position to place at (${target.x},${target.y},${target.z})`, {
      reason: 'PLACEMENT_OVERLAPS_PLAYER',
      pos: target,
      footprint: avoid,
    });
  }

  async _approachBlock(backend, pos, {
    reach = 3.6,
    timeoutMs = 45000,
    allowBreak = undefined,
    allowPlace = false,
    scaffoldMin = 0,
    scaffoldBudgetMs = 0,
    avoidPositions = [],
  } = {}) {
    const st = await readBackendState(backend);
    const dangerHealth = getBackendTraits(backend).dangerHealth;
    if (typeof st?.health === 'number' && st.health <= dangerHealth && st.dead !== true) {
      throw new AgentError(CODES.ACTION_FAILED, `Refused to approach block at health ${st.health} (<= ${dangerHealth})`, {
        reason: 'DANGER_LOW_HEALTH',
        health: st.health,
        dangerHealth,
        pos,
      });
    }
    const avoid = Array.isArray(avoidPositions) ? avoidPositions.map(normalizeBlockPos).filter(Boolean) : [];
    const cur = st?.position;
    if (cur) {
      const d = eyeDistanceToBlock(cur, pos);
      const overlaps = avoid.length > 0 && playerOverlapsFootprint(cur, avoid);
      if (d <= reach && !overlaps) return { ok: true, alreadyInReach: true, distance: Math.round(d * 100) / 100 };
      if (overlaps) {
        return await this._moveToNonOverlappingStand(backend, pos, {
          footprint: avoid,
          reach,
          timeoutMs,
          allowPlace,
          scaffoldMin,
          scaffoldBudgetMs,
        });
      }
    }
    // Interactions must approach through existing space. A failed approach is
    // safer than leaving scaffolding around a house or farming area.
    const go = await backend.goto({
      x: pos.x,
      y: pos.y,
      z: pos.z,
      range: Math.max(1, Math.floor(reach - 0.5)),
      timeoutMs,
      ...(allowBreak !== undefined ? { allowBreak } : avoid.length ? { allowBreak: false } : {}),
      allowPlace,
      scaffoldMin,
      scaffoldBudgetMs,
      ...(avoid.length ? { avoidPositions: avoid, maxReach: reach } : {}),
    });
    if (!go?.ok) {
      if (avoid.length) {
        return await this._moveToNonOverlappingStand(backend, pos, {
          footprint: avoid,
          reach,
          timeoutMs,
          allowPlace,
          scaffoldMin,
          scaffoldBudgetMs,
        });
      }
      throw new AgentError(CODES.ACTION_FAILED, `Could not reach block at (${pos.x},${pos.y},${pos.z}): ${go?.error?.message || go?.error?.reason || 'navigation failed'}`, { pos, navResult: go });
    }
    if (avoid.length) {
      const stAfter = await readBackendState(backend);
      if (stAfter?.position && playerOverlapsFootprint(stAfter.position, avoid)) {
        return await this._moveToNonOverlappingStand(backend, pos, {
          footprint: avoid,
          reach,
          timeoutMs,
          allowPlace,
          scaffoldMin,
          scaffoldBudgetMs,
        });
      }
    }
    return { ok: true, alreadyInReach: false, navTaskId: go.taskId };
  }

  /**
   * Execute a block interaction and, if the backend reports LINE_OF_SIGHT_BLOCKED,
   * step to a nearby unobstructed standing tile and retry once per reachable spot.
   * Covers chests, furnaces, crafting tables, beds, doors, and modded workstations uniformly.
   */
  async _withLineOfSightRetry(backend, pos, fn, { maxAttempts = 4, perCandidateTimeout = 6000 } = {}) {
    try {
      return await fn();
    } catch (firstError) {
      if (firstError?.details?.reason !== 'LINE_OF_SIGHT_BLOCKED' || typeof backend?.goto !== 'function') {
        throw firstError;
      }
      const target = normalizeBlockPos(pos);
      if (!target) throw firstError;
      const st = await readBackendState(backend).catch(() => null);
      const cur = st?.position || null;
      const curCell = cur ? { x: Math.floor(cur.x), y: Math.floor(cur.y), z: Math.floor(cur.z) } : null;
      const blocker = normalizeBlockPos(firstError?.details?.blocker);
      const rawCandidates = [];
      const offsets = [
        [1, 0], [-1, 0], [0, 1], [0, -1],
        [1, 1], [1, -1], [-1, 1], [-1, -1],
      ];
      for (const [dx, dz] of offsets) {
        const cx = target.x + dx;
        const cz = target.z + dz;
        if (blocker && cx === blocker.x && cz === blocker.z) continue;
        if (curCell && cx === curCell.x && cz === curCell.z && target.y === curCell.y) continue;
        const dist = cur ? Math.hypot(cx + 0.5 - cur.x, cz + 0.5 - cur.z) : 0;
        const cardinal = dx === 0 || dz === 0 ? 0 : 1;
        rawCandidates.push({ x: cx, y: target.y, z: cz, sortKey: cardinal * 100 + dist });
      }
      rawCandidates.sort((a, b) => a.sortKey - b.sortKey);
      let tried = 0;
      let lastError = firstError;
      for (const cand of rawCandidates) {
        if (tried >= maxAttempts) break;
        const go = await backend.goto({
          x: cand.x,
          y: cand.y,
          z: cand.z,
          range: 0,
          timeoutMs: perCandidateTimeout,
          waitMs: perCandidateTimeout,
          allowBreak: false,
          allowPlace: false,
          allowParkour: false,
          allowSprint: false,
        }).catch(() => null);
        if (!go || go.ok === false || go.running) continue;
        tried += 1;
        try {
          return await fn();
        } catch (retryError) {
          if (retryError?.details?.reason !== 'LINE_OF_SIGHT_BLOCKED') throw retryError;
          lastError = retryError;
        }
      }
      throw lastError;
    }
  }

  async _openContainerAt(backend, pos, { block = 'chest', serverKey, dimension, timeoutMs = 45000 } = {}) {
    await this._approachBlock(backend, pos, { reach: 3.8, timeoutMs });
    // Close any previously open container first
    await backend.closeContainer().catch(() => {});
    const useRes = await this._withLineOfSightRetry(backend, pos, () => backend.interact({ action: 'use_block', x: pos.x, y: pos.y, z: pos.z }));
    await sleep(180);
    const cont = await backend.container();
    if (!cont?.open) {
      const blockName = String(useRes?.block || block || '').toLowerCase();
      let above = [];
      if (isContainerWithLid(blockName)) {
        const sampled = await backend.blocksAt({
          positions: [
            { x: pos.x, y: pos.y + 1, z: pos.z },
            { x: pos.x, y: pos.y + 2, z: pos.z },
          ],
        }).catch(() => null);
        above = (sampled?.blocks || []).filter((b) => b && !b.isAir && b.boundingBox === 'block');
      }
      const blockedAbove = above.length > 0;
      throw new AgentError(
        CODES.ACTION_FAILED,
        blockedAbove
          ? `Container at (${pos.x},${pos.y},${pos.z}) is blocked above by ${above[0].name}`
          : `Container at (${pos.x},${pos.y},${pos.z}) did not open (block=${useRes?.block || block})`,
        {
          pos,
          container: cont,
          reason: blockedAbove ? 'CONTAINER_BLOCKED_ABOVE' : 'CONTAINER_NOT_OPENED',
          ...(blockedAbove ? { blockersAbove: above } : {}),
        },
      );
    }
    const containerItems = (cont.slots || [])
      .filter((s) => !s.isPlayerSlot && s.item)
      .map((s) => ({ slot: s.index, name: s.item.name, displayName: s.item.displayName, count: s.item.count }));
    const recorded = this.chestMemory.record({
      serverKey,
      dimension,
      pos,
      block: useRes?.block || block,
      title: cont.title || null,
      items: containerItems,
    });
    return { cont, recorded };
  }

  async _refreshOpenContainerMemory(backend, { pos, block, serverKey, dimension }) {
    const cont = await backend.container().catch(() => null);
    if (!cont?.open) return null;
    const containerItems = (cont.slots || [])
      .filter((s) => !s.isPlayerSlot && s.item)
      .map((s) => ({ slot: s.index, name: s.item.name, displayName: s.item.displayName, count: s.item.count }));
    return this.chestMemory.record({ serverKey, dimension, pos, block, title: cont.title || null, items: containerItems });
  }

  async _depositToOpenContainer(backend, { items, allExcept }) {
    if (items?.length) return transferItems(backend, items, true);
    const kept = new Set((allExcept || []).map(normalizeItemName));
    const cont = await backend.container();
    const names = new Set(cont.slots.filter((s) => s.isPlayerSlot && s.item).map((s) => normalizeItemName(s.item.name)));
    const requests = [...names].filter((item) => !kept.has(item)).map((item) => ({ item }));
    return transferItems(backend, requests, true);
  }

  /* ============================== mc_container ============================= */

  async container(args = {}) {
    const action = String(args.action || 'scan').toLowerCase();
    const { backend, serverKey, dimension, origin } = await this._context();
    const radius = clampInt(args.radius, 2, 48, 24);

    if (action === 'scan') {
      const found = await backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: clampInt(args.maxCount, 1, 64, 32) });
      const containers = (found.blocks || []).map((b) => {
        const mem = this.chestMemory.get({ serverKey, dimension, pos: b });
        const ageMs = mem?.lastInspectedAt ? Math.max(0, Date.now() - Date.parse(mem.lastInspectedAt)) : null;
        return {
          pos: { x: b.x, y: b.y, z: b.z },
          block: b.name,
          distance: b.distance,
          indexed: !!mem,
          ageMs,
          lastInspectedAt: mem?.lastInspectedAt || null,
          counts: mem?.counts || null,
          totalItems: mem?.totalItems ?? null,
        };
      });
      return {
        ok: true,
        action: 'scan',
        radius,
        total: containers.length,
        indexedCount: containers.filter((c) => c.indexed).length,
        unindexedCount: containers.filter((c) => !c.indexed).length,
        containers,
      };
    }

    if (action === 'inspect') {
      const targets = [];
      if (Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))) {
        targets.push({ x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)), name: args.block || 'chest' });
      } else {
        const found = await backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 32 });
        const staleMs = clampInt(args.staleMs, 0, 86400000, 300000);
        const onlyUnindexed = args.force !== true;
        const limit = clampInt(args.limit, 1, 16, 4);
        for (const b of found.blocks || []) {
          if (targets.length >= limit) break;
          const mem = this.chestMemory.get({ serverKey, dimension, pos: b });
          const age = mem?.lastInspectedAt ? Date.now() - Date.parse(mem.lastInspectedAt) : Infinity;
          if (!onlyUnindexed || !mem || age > staleMs) targets.push(b);
        }
      }
      const inspected = [];
      const errors = [];
      for (const t of targets) {
        try {
          const { recorded } = await this._openContainerAt(backend, t, { block: t.name, serverKey, dimension, timeoutMs: args.timeoutMs ?? 45000 });
          await backend.closeContainer().catch(() => {});
          inspected.push(recorded);
        } catch (e) {
          await backend.closeContainer().catch(() => {});
          errors.push({ pos: { x: t.x, y: t.y, z: t.z }, error: e.message });
        }
      }
      return { ok: errors.length === 0 || inspected.length > 0, action: 'inspect', inspectedCount: inspected.length, inspected, errors };
    }

    if (action === 'search') {
      const wantedList = Array.isArray(args.items)
        ? args.items.map(normalizeItemName).filter(Boolean)
        : args.item
          ? [normalizeItemName(args.item)]
          : [];
      if (!wantedList.length) throw new AgentError(CODES.INVALID_ARGS, 'search requires item or items[]');
      if (args.inspectUnindexed) {
        await this.container({ action: 'inspect', radius, limit: clampInt(args.maxInspect, 1, 12, 4) });
      }
      const inv = await backend.inventory();
      const results = {};
      for (const itemName of wantedList) {
        const memFound = this.chestMemory.findItem({ serverKey, dimension, item: itemName, origin, radius });
        results[itemName] = {
          inInventory: inv.counts?.[itemName] || 0,
          inContainers: memFound.totalCount,
          total: (inv.counts?.[itemName] || 0) + memFound.totalCount,
          containers: memFound.matches,
        };
      }
      return { ok: true, action: 'search', radius, results };
    }

    if (action === 'withdraw' || action === 'take') {
      const itemsReq = Array.isArray(args.items) && args.items.length
        ? args.items.map((x) => ({ item: normalizeItemName(x.item || x.name), count: Math.max(1, Number(x.count) || 1) }))
        : args.item
          ? [{ item: normalizeItemName(args.item), count: Math.max(1, Number(args.count) || 1) }]
          : [];
      if (!itemsReq.length) throw new AgentError(CODES.INVALID_ARGS, 'withdraw requires item (+ count) or items:[{item,count}]');

      let pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) }
        : null;
      if (!pos) {
        // Auto-select nearest remembered container holding the first requested item
        const found = this.chestMemory.findItem({ serverKey, dimension, item: itemsReq[0].item, origin, radius });
        if (!found.matches.length) {
          throw new AgentError(CODES.ACTION_FAILED, `No known nearby container contains "${itemsReq[0].item}". Run mc_container action="inspect" first or pass x,y,z.`);
        }
        pos = found.matches[0].pos;
      }
      const invBefore = (await backend.inventory()).counts || {};
      await this._openContainerAt(backend, pos, { serverKey, dimension, timeoutMs: args.timeoutMs ?? 45000 });
      let taken = {};
      try {
        taken = await transferItems(backend, itemsReq, false);
        await this._refreshOpenContainerMemory(backend, { pos, block: 'chest', serverKey, dimension });
      } finally {
        await backend.closeContainer().catch(() => {});
      }
      const invAfter = await backend.inventory();
      const delta = {};
      for (const [k, v] of Object.entries(invAfter.counts || {})) {
        const d = v - (invBefore[k] || 0);
        if (d > 0) delta[k] = d;
      }
      return { ok: Object.keys(delta).length > 0, action: 'withdraw', pos, requested: itemsReq, withdrawn: delta, takenClicks: taken, inventory: invAfter };
    }

    if (action === 'deposit' || action === 'store') {
      let pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) }
        : null;
      if (!pos) {
        const found = await backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 1 });
        if (!found.blocks?.length) throw new AgentError(CODES.ACTION_FAILED, `No container found within ${radius} blocks`);
        pos = found.blocks[0];
      }
      const itemsReq = Array.isArray(args.items) && args.items.length
        ? args.items.map((x) => ({ item: normalizeItemName(x.item || x.name), count: x.count }))
        : args.item
          ? [{ item: normalizeItemName(args.item), count: args.count }]
          : null;
      await this._openContainerAt(backend, pos, { serverKey, dimension, timeoutMs: args.timeoutMs ?? 45000 });
      let deposited = {};
      try {
        deposited = await this._depositToOpenContainer(backend, { items: itemsReq, allExcept: args.allExcept });
        await this._refreshOpenContainerMemory(backend, { pos, block: 'chest', serverKey, dimension });
      } finally {
        await backend.closeContainer().catch(() => {});
      }
      return { ok: !itemsReq || Object.keys(deposited).length > 0, action: 'deposit', pos, deposited, inventory: await backend.inventory() };
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown container action "${args.action}". Supported: scan, inspect, search, withdraw, deposit`);
  }

  /* ================================ mc_craft =============================== */

  async _gatherCraftContext({ item, radius, inspectUnindexedChests, maxChestsToInspect }) {
    const { backend, serverKey, dimension, origin } = await this._context();
    const targetItem = normalizeItemName(item);
    // Independent reads. Keep separate result limits so a large chest wall
    // cannot crowd a crafting table or furnace out of the nearest hits.
    const [inv, recRes, nearbyContRes, nearbyTableRes, nearbyFurnaceRes] = await Promise.all([
      backend.inventory(), backend.recipes({ item: targetItem }),
      backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 32 }),
      backend.findBlocks({ blocks: ['crafting_table'], radius, maxCount: 16 }),
      backend.findBlocks({ blocks: FURNACE_BLOCKS, radius, maxCount: 16 }),
    ]);

    const seenKeys = new Set();
    const unindexed = [];
    for (const b of nearbyContRes.blocks || []) {
      const k = posKey(b);
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      if (!this.chestMemory.get({ serverKey, dimension, pos: b })) {
        unindexed.push({ x: b.x, y: b.y, z: b.z, block: b.name, distance: b.distance });
      }
    }

    const inspectedNow = [];
    if (inspectUnindexedChests && unindexed.length) {
      const limit = clampInt(maxChestsToInspect, 1, 12, 4);
      for (const u of unindexed.slice(0, limit)) {
        try {
          const { recorded } = await this._openContainerAt(backend, u, { block: u.block, serverKey, dimension, timeoutMs: 30000 });
          await backend.closeContainer().catch(() => {});
          inspectedNow.push(recorded);
        } catch {
          await backend.closeContainer().catch(() => {});
        }
      }
    }

    const remainingUnindexed = unindexed.filter((u) => !this.chestMemory.get({ serverKey, dimension, pos: u }));
    const knownContainers = this.chestMemory.listNearby({ serverKey, dimension, origin, radius })
      .filter((c) => nearbyContRes.truncated || seenKeys.has(posKey(c.pos)));

    const scope = { serverKey, dimension };
    const mergeRememberedStations = async (liveBlocks, names, maxRememberedDistance = Math.max(radius, 64)) => {
      const merged = [...(liveBlocks || [])];
      const seen = new Set(merged.map((b) => posKey(b)));
      const remembered = this.agent.memory?.findPlacements?.({ scope, names, near: origin, maxDistance: maxRememberedDistance }) || [];
      if (!remembered.length) return merged;
      // Verify loaded remembered stations and prune any that were broken.
      const toCheck = remembered.filter((r) => !seen.has(posKey(r)));
      if (!toCheck.length) return merged;
      const checked = typeof backend.blocksAt === 'function'
        ? await backend.blocksAt({ positions: toCheck.map((r) => ({ x: r.x, y: r.y, z: r.z })) }).catch(() => null)
        : null;
      const nameSet = new Set((Array.isArray(names) ? names : [names]).map(normalizeItemName));
      for (let i = 0; i < toCheck.length; i++) {
        const r = toCheck[i];
        const actual = checked?.blocks?.[i] || null;
        if (actual && actual.loaded !== false && actual.missing !== true) {
          const actualName = normalizeItemName(actual.name || '');
          if (!nameSet.has(actualName)) {
            this.agent.memory?.forgetPlacementAt?.({ scope, pos: r, blockName: r.name });
            continue;
          }
        }
        seen.add(posKey(r));
        merged.push({ x: r.x, y: r.y, z: r.z, name: r.name, distance: r.distance, remembered: true });
      }
      merged.sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999));
      return merged;
    };

    const allTables = await mergeRememberedStations(nearbyTableRes.blocks || [], ['crafting_table']);
    const allFurnaces = await mergeRememberedStations(nearbyFurnaceRes.blocks || [], FURNACE_BLOCKS);

    return {
      backend,
      serverKey,
      dimension,
      origin,
      inv: inspectedNow.length ? await backend.inventory() : inv,
      recRes,
      knownContainers,
      unindexedContainers: remainingUnindexed,
      inspectedNow,
      nearbyWorkstations: {
        craftingTable: allTables[0] || null,
        craftingTables: allTables,
        furnace: allFurnaces[0] || null,
        furnaces: allFurnaces,
      },
    };
  }

  async _placeWorkstationNearby(backend, name, { reuseRadius = 24 } = {}) {
    const normName = normalizeItemName(name);
    const st = await backend.state();
    const base = st?.blockPosition;
    if (!base) throw new AgentError(CODES.ACTION_FAILED, `Cannot place ${normName}: player position unknown`);
    const scope = this.agent.memory?.scopeFromAgent?.(this.agent, st) || { serverKey: 'local', dimension: 'overworld' };

    // Memory-assisted deduplication: before placing a new workstation, check
    // live nearby blocks and remembered placements within `reuseRadius` so we
    // don't litter crafting tables / furnaces every few meters.
    if (reuseRadius > 0) {
      const remembered = this.agent.memory?.findPlacements?.({ scope, names: [normName], near: base, maxDistance: reuseRadius }) || [];
      if (remembered.length && typeof backend.blocksAt === 'function') {
        const read = await backend.blocksAt({ positions: remembered.map((r) => ({ x: r.x, y: r.y, z: r.z })) }).catch(() => null);
        for (let i = 0; i < remembered.length; i++) {
          const r = remembered[i];
          const actual = read?.blocks?.[i] || null;
          if (actual && actual.loaded !== false && actual.missing !== true) {
            if (normalizeItemName(actual.name || '') === normName) {
              return { x: r.x, y: r.y, z: r.z, name: normName, reused: true, source: 'memory' };
            }
            this.agent.memory?.forgetPlacementAt?.({ scope, pos: r, blockName: normName });
          } else {
            return { x: r.x, y: r.y, z: r.z, name: normName, reused: true, source: 'memory' };
          }
        }
      }
      if (typeof backend.findBlocks === 'function') {
        const existing = await backend.findBlocks({ blocks: [normName], radius: reuseRadius, maxCount: 4 }).catch(() => null);
        const found = existing?.blocks?.[0] || null;
        if (found) {
          this.agent.memory?.rememberPlacement?.({ scope, blockName: normName, pos: found, kind: 'station' });
          return { x: found.x, y: found.y, z: found.z, name: normName, reused: true, source: 'world' };
        }
      }
    }

    // Search a small supported ring instead of only six adjacent cells. A tree
    // trunk, slope or hazard field can occupy every immediate placement spot.
    const candidates = [];
    for (let radius = 1; radius <= 4; radius++) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
          for (const dy of [-1, 0, 1]) candidates.push({ x: base.x + dx, y: base.y + dy, z: base.z + dz, distance: radius + Math.abs(dy) * 0.25 });
        }
      }
    }
    candidates.sort((a, b) => a.distance - b.distance);
    const belows = candidates.map((c) => ({ x: c.x, y: c.y - 1, z: c.z }));
    const check = await backend.blocksAt({ positions: [...candidates, ...belows] });
    const list = check.blocks || [];
    for (let i = 0; i < candidates.length; i++) {
      const target = list[i];
      const below = list[candidates.length + i];
      if (!target) continue;
      if (st?.position && playerOverlapsFootprint(st.position, placementFootprint(target, normName))) continue;
      const directlyReplaceable = isReplaceableBlock(target);
      const softObstruction = !directlyReplaceable && isSoftObstructionBlock(target);
      const targetFree = directlyReplaceable || softObstruction;
      const safeTarget = !isHazardBlockName(target, { includeWater: true }) && !isOpenableBlock(target);
      const supported = isSolidSupportBlock(below);
      const fieldHazard = backend.nav?.findHazardNear?.(target);
      if (targetFree && safeTarget && supported && !fieldHazard) {
        if (softObstruction) {
          await backend.interact({ action: 'dig_block', x: target.x, y: target.y, z: target.z, timeoutMs: 10000 }).catch(() => {});
        }
        await backend.equip({ item: normName, destination: 'hand' });
        const placed = await backend.interact({ action: 'place_block', x: target.x, y: target.y, z: target.z, face: 'up' });
        if (placed?.placed) {
          for (let attempt = 0; attempt < 8; attempt++) {
            const confirmed = await backend.blocksAt({ positions: [{ x: target.x, y: target.y, z: target.z }] });
            if (normalizeItemName(blocksList(confirmed)?.[0]?.name || '') === normName) {
              this.agent.memory?.rememberPlacement?.({ scope, blockName: normName, pos: target, kind: 'station' });
              return { x: target.x, y: target.y, z: target.z, name: normName };
            }
            await sleep(100);
          }
          throw new AgentError(CODES.ACTION_FAILED, `Placement of ${normName} was not confirmed`, { target });
        }
      }
    }
    throw new AgentError(CODES.ACTION_FAILED, `Could not find a free adjacent spot to place ${normName}`);
  }

  async _ensureCraftOutputCapacity(backend, item, requiredCount) {
    const name = normalizeItemName(item);
    const need = Math.max(0, Number(requiredCount) || 0);
    if (!name || need <= 0) return { ok: true, item: name, required: need };
    const inv = await backend.inventory();
    const stackSize = Number(backend.bot?.registry?.itemsByName?.[name]?.stackSize)
      || Number(backend.bot?._moddedRegistry?.items?.[name]?.stackSize)
      || 64;
    const mergeRoom = (inv.items || [])
      .filter((entry) => normalizeItemName(entry.name) === name)
      .reduce((sum, entry) => sum + Math.max(0, stackSize - (Number(entry.count) || 0)), 0);
    const emptySlots = Math.max(0, Number(inv.emptySlots) || 0);
    const capacity = mergeRoom + emptySlots * stackSize;
    if (capacity < need) {
      throw new AgentError(CODES.ACTION_FAILED, `Inventory has no room for crafted ${name}`, {
        reason: 'INVENTORY_FULL_FOR_CRAFT',
        item: name,
        required: need,
        capacity,
        emptySlots,
        mergeRoom,
      });
    }
    return { ok: true, item: name, required: need, capacity, emptySlots, mergeRoom };
  }

  async craft(args = {}) {
    const targetItem = normalizeItemName(args.item);
    if (!targetItem) throw new AgentError(CODES.INVALID_ARGS, 'item is required (e.g. "golden_apple", "iron_pickaxe")');
    const count = clampInt(args.count, 1, MAX_CRAFT_COUNT, 1);
    const mode = String(args.mode || (args.strategy && args.strategy !== 'plan' ? 'execute' : 'plan')).toLowerCase();
    const strategy = String(args.strategy || 'auto').toLowerCase();
    const radius = clampInt(args.searchRadius ?? args.radius, 4, 48, 24);
    const inspectUnindexedChests = args.inspectUnindexedChests === true || args.inspectChests === true;
    const maxChestsToInspect = clampInt(args.maxChestsToInspect, 1, 12, 4);
    const allowSubCraft = args.allowSubCraft !== false;
    const allowPlaceCraftingTable = args.allowPlaceCraftingTable !== false;

    if (mode === 'execute' && strategy === 'cancel') {
      return { ok: true, mode: 'execute', strategy: 'cancel', item: targetItem, cancelled: true };
    }

    const ctx = await this._gatherCraftContext({ item: targetItem, radius, inspectUnindexedChests, maxChestsToInspect });
    const plan = buildAcquirePlan({
      item: targetItem,
      count,
      inventoryCounts: ctx.inv.counts || {},
      containerEntries: ctx.knownContainers,
      unindexedContainers: ctx.unindexedContainers,
      craftingRecipes: ctx.recRes.crafting || [],
      smeltingRecipes: ctx.recRes.smelting || [],
      nearbyWorkstations: ctx.nearbyWorkstations,
      allowSubCraft,
      allowPlaceCraftingTable,
    });

    if (mode === 'plan') {
      return {
        ...plan,
        inspectedChestsNow: ctx.inspectedNow.length,
      };
    }

    // EXECUTE mode
    const chosenStrategy = strategy === 'auto' ? plan.recommendedOption : strategy;
    const steps = [];
    const beforeCount = ctx.inv.counts?.[targetItem] || 0;

    if (chosenStrategy === 'already_have') {
      return {
        ok: true,
        mode: 'execute',
        strategy: 'already_have',
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount: beforeCount,
        acquiredCount: 0,
        remaining: count,
        alreadyHadEnough: true,
        steps,
      };
    }

    if (chosenStrategy === 'take_ready') {
      if (!plan.containers.readyMatches.length) {
        throw new AgentError(CODES.ACTION_FAILED, `No ready-made ${targetItem} found in nearby known chests`, { plan });
      }
      let remaining = count;
      for (const m of plan.containers.readyMatches) {
        if (remaining <= 0) break;
        const takeN = Math.min(remaining, m.count);
        const w = await this.container({ action: 'withdraw', x: m.pos.x, y: m.pos.y, z: m.pos.z, item: targetItem, count: takeN });
        const got = w.withdrawn?.[targetItem] || 0;
        steps.push({ step: 'withdraw_ready', pos: m.pos, requested: takeN, got });
        remaining -= got;
      }
      const afterInv = await ctx.backend.inventory();
      const afterCount = afterInv.counts?.[targetItem] || 0;
      return {
        ok: afterCount - beforeCount >= count,
        remaining: Math.max(0, count - (afterCount - beforeCount)),
        mode: 'execute',
        strategy: 'take_ready',
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount,
        acquiredCount: Math.max(0, afterCount - beforeCount),
        steps,
        inventory: afterInv,
      };
    }

    if (chosenStrategy === 'smelt') {
      const smelt = plan.smeltPlan;
      if (!smelt?.hasEnoughInput || !smelt.hasFuel || !smelt.nearestFurnace) {
        throw new AgentError(CODES.ACTION_FAILED, 'Smelting requires enough input, fuel and a compatible furnace', { smelt });
      }
      for (const wp of smelt.withdrawPlan) {
        const w = await this.container({ action: 'withdraw', ...wp.pos, items: wp.items });
        steps.push({ step: 'withdraw_materials', pos: wp.pos, requested: wp.items, withdrawn: w.withdrawn });
      }
      const { input, count: inputs, fuel, fuelCount, nearestFurnace: { x, y, z } } = smelt;
      const sm = await this.smelt({ action: 'start', item: targetItem, input, count: inputs, fuel, fuelCount, x, y, z });
      steps.push({ step: 'smelt_start', result: sm });
      const afterInv = await ctx.backend.inventory().catch(() => null);
      const afterCount = inventoryCountOf(afterInv, targetItem) ?? beforeCount;
      const acquiredCount = Math.max(0, afterCount - beforeCount);
      return {
        ok: sm.ok,
        mode: 'execute',
        strategy: 'smelt',
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount,
        acquiredCount,
        remaining: Math.max(0, count - acquiredCount),
        steps,
        smelt: sm,
      };
    }

    if (chosenStrategy === 'craft_direct' || chosenStrategy === 'withdraw_and_craft') {
      const recipe = args.recipeIndex !== undefined
        ? plan.recipes.find((r) => r.recipeIndex === Number(args.recipeIndex))
        : plan.bestRecipe;
      if (!recipe) {
        throw new AgentError(CODES.ACTION_FAILED, `No crafting recipe found for "${targetItem}"`, { plan });
      }
      if (chosenStrategy === 'withdraw_and_craft' && recipe.withdrawPlan?.length) {
        for (const wp of recipe.withdrawPlan) {
          const w = await this.container({ action: 'withdraw', x: wp.pos.x, y: wp.pos.y, z: wp.pos.z, items: wp.items });
          steps.push({ step: 'withdraw_materials', pos: wp.pos, requested: wp.items, withdrawn: w.withdrawn });
        }
      }
      const needsTable = recipe.requiresTable || (recipe.subCraftSteps || []).some((s) => s.requiresTable);
      // Run intermediate sub-crafts first (e.g., gold_block -> gold_ingot, log -> planks -> stick).
      // An inventory table is a safer local workstation than walking to a stale
      // table found in another vertical layer or across a hostile route. Place
      // it beside the player first when one is available.
      let tablePos = null;
      let tableCandidates = [];
      if (needsTable && allowPlaceCraftingTable && (ctx.inv.counts?.crafting_table || 0) > 0) {
        tablePos = await this._placeWorkstationNearby(ctx.backend, 'crafting_table');
        steps.push({ step: 'place_crafting_table', pos: tablePos });
        tableCandidates = [tablePos];
      } else {
        tablePos = ctx.nearbyWorkstations.craftingTable;
        tableCandidates = [...(ctx.nearbyWorkstations.craftingTables || [])];
        if (tablePos && !tableCandidates.some((candidate) => posKey(candidate) === posKey(tablePos))) tableCandidates.unshift(tablePos);
      }
      if (needsTable && !tablePos) {
        throw new AgentError(CODES.ACTION_FAILED, `Crafting "${targetItem}" requires a crafting_table, but none was found within ${radius} blocks or in inventory`, { plan });
      }

      const executeCraftOp = async (craftItem, craftOps, needsTbl, recipeId = null, outputTarget = null, yieldCount = 1) => {
        const requestedOps = Math.max(1, Number(craftOps) || 1);
        const expectedOutput = outputTarget === null || outputTarget === undefined
          ? requestedOps * Math.max(1, Number(yieldCount) || 1)
          : Math.max(0, Number(outputTarget) || 0);
        await this._ensureCraftOutputCapacity(ctx.backend, craftItem, expectedOutput);
        const beforeInv = await ctx.backend.inventory();
        const beforeItemCount = beforeInv.counts?.[normalizeItemName(craftItem)] || 0;
        let remainingOps = requestedOps;
        let producedTotal = 0;
        let actualOps = 0;
        let attempts = 0;
        let lastResult = null;
        const maxAttempts = Math.min(64, Math.max(8, Math.ceil(requestedOps / 64) + 2));
        while (remainingOps > 0 && attempts < maxAttempts && (expectedOutput <= 0 || producedTotal < expectedOutput)) {
          if (needsTbl && tablePos) {
            let approached = false;
            let lastApproachError = null;
            const candidates = tableCandidates.length ? tableCandidates : [tablePos];
            for (const candidate of candidates) {
              try {
                await this._approachBlock(ctx.backend, candidate, {
                  reach: 3.8,
                  allowPlace: true,
                  scaffoldMin: 8,
                  scaffoldBudgetMs: 6000,
                });
                tablePos = candidate;
                approached = true;
                break;
              } catch (error) {
                lastApproachError = error;
                steps.push({
                  step: 'skip_unreachable_workstation',
                  pos: candidate,
                  reason: error?.details?.reason || error?.details?.navResult?.error?.reason || error?.code || 'NAVIGATION_FAILED',
                  message: error?.message || String(error),
                });
              }
            }
            if (!approached) throw lastApproachError || new AgentError(CODES.ACTION_FAILED, 'No reachable crafting table found', { reason: 'NO_REACHABLE_WORKSTATION' });
            if (getBackendTraits(ctx.backend).requiresManualWorkstationMenu) {
              await ctx.backend.closeContainer().catch(() => {});
              await ctx.backend.interact({ action: 'use_block', x: tablePos.x, y: tablePos.y, z: tablePos.z });
              await sleep(200);
            }
          }
          try {
            lastResult = needsTbl && tablePos
              ? await this._withLineOfSightRetry(ctx.backend, tablePos, () => ctx.backend.craftAtMenu({ item: craftItem, count: remainingOps, tablePos, recipeId }))
              : await ctx.backend.craftAtMenu({ item: craftItem, count: remainingOps, tablePos: needsTbl ? tablePos : null, recipeId });
          } finally {
            if (needsTbl && getBackendTraits(ctx.backend).requiresManualWorkstationMenu) {
              await ctx.backend.closeContainer().catch(() => {});
            }
          }
          const afterInv = await ctx.backend.inventory();
          const afterItemCount = afterInv.counts?.[normalizeItemName(craftItem)] || 0;
          producedTotal = Math.max(0, afterItemCount - beforeItemCount);
          const reportedOps = Number(lastResult?.craftOperations);
          const observedOps = Number.isFinite(reportedOps) && reportedOps > 0
            ? Math.floor(reportedOps)
            : Math.floor(producedTotal / Math.max(1, Number(yieldCount) || 1));
          if (observedOps <= 0) break;
          const completed = Math.min(remainingOps, observedOps);
          actualOps += completed;
          remainingOps -= completed;
          attempts += 1;
        }
        return {
          ...(lastResult || {}),
          craftedCount: producedTotal,
          craftOperations: actualOps,
          requestedCraftOperations: requestedOps,
          craftAttempts: attempts,
          craftComplete: expectedOutput <= 0 || producedTotal >= expectedOutput,
        };
      };

      for (const sub of recipe.subCraftSteps || []) {
        const subYield = Math.max(1, Math.ceil(Number(sub.produces || 1) / Math.max(1, Number(sub.craftOps) || 1)));
        const subRes = await executeCraftOp(sub.item, sub.craftOps, sub.requiresTable, null, sub.produces, subYield);
        steps.push({ step: 'sub_craft', item: sub.item, ops: sub.craftOps, actualOps: subRes.craftOperations, craftedCount: subRes.craftedCount, attempts: subRes.craftAttempts });
        if (subRes.craftedCount < sub.produces) throw new AgentError(CODES.ACTION_FAILED, `Incomplete sub-craft of ${sub.item}`, { steps });
      }

      // `count` is the incremental amount requested for this call, even when
      // the inventory already holds that many (or more) of the target item.
      const requiredTargetOutput = Math.max(0, count);
      const mainRes = await executeCraftOp(targetItem, recipe.craftOps, recipe.requiresTable, recipe.id, requiredTargetOutput, recipe.resultCount || 1);
      steps.push({ step: 'craft', item: targetItem, ops: recipe.craftOps, actualOps: mainRes.craftOperations, craftedCount: mainRes.craftedCount, attempts: mainRes.craftAttempts, tablePos: recipe.requiresTable ? tablePos : null });

      const afterInv = await ctx.backend.inventory();
      const afterCount = afterInv.counts?.[targetItem] || 0;
      const acquiredCount = Math.max(0, afterCount - beforeCount);
      return {
        ok: acquiredCount >= count,
        remaining: Math.max(0, count - acquiredCount),
        mode: 'execute',
        strategy: chosenStrategy,
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount,
        acquiredCount,
        steps,
        inventory: afterInv,
      };
    }

    // Fallback when strategy is gather_missing / inspect_more_chests / unfeasible
    return {
      ok: false,
      mode: 'execute',
      strategy: chosenStrategy,
      item: targetItem,
      message: `Cannot automatically complete "${targetItem}" with strategy="${chosenStrategy}". Inspect the returned plan/options to gather missing materials or inspect unindexed chests.`,
      plan,
    };
  }

  /* =============================== mc_obtain =============================== */

  async obtain(args = {}) {
    const targetItem = normalizeItemName(args.item);
    if (!targetItem) throw new AgentError(CODES.INVALID_ARGS, 'item is required (e.g. "furnace", "iron_pickaxe", "golden_apple")');
    const count = clampInt(args.count, 1, 64, 1);
    const mode = String(args.mode || 'plan').toLowerCase();
    const radius = clampInt(args.searchRadius ?? args.radius, 4, 48, 24);
    const ctx = await this._gatherCraftContext({
      item: targetItem,
      radius,
      inspectUnindexedChests: args.inspectChests === true,
      maxChestsToInspect: clampInt(args.maxChestsToInspect, 1, 12, 4),
    });
    const plan = await buildObtainPlan({
      item: targetItem,
      count,
      inventoryCounts: ctx.inv.counts || {},
      containerEntries: ctx.knownContainers,
      nearbyWorkstations: ctx.nearbyWorkstations,
      recipeProvider: (name) => name === targetItem ? ctx.recRes : ctx.backend.recipes({ item: name }).catch(() => null),
    });

    if (mode === 'plan') {
      return {
        ...plan,
        workstations: ctx.nearbyWorkstations,
        unindexedChestsCount: ctx.unindexedContainers.length,
        suggestedExecute: plan.feasible && plan.steps.length
          ? { tool: 'mc_obtain', args: { item: targetItem, count, mode: 'execute', waitMs: 0 } }
          : null,
      };
    }

    if (!plan.feasible) {
      return { ...plan, ok: false, mode: 'execute' };
    }
    if (plan.alreadyHave || !plan.steps.length) {
      return { ok: true, mode: 'execute', alreadyHave: true, item: targetItem, requestedCount: count, steps: [] };
    }

    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, 0) : 0;
    const queued = await this.agent.queue.handle({
      action: 'enqueue',
      steps: plan.steps,
      waitMs,
    });
    return {
      ok: queued.ok,
      mode: 'execute',
      item: targetItem,
      jobId: queued.jobId,
      state: queued.state,
      ...(queued.error ? { error: queued.error } : {}),
      requestedCount: count,
      summary: plan.summary,
      plannedSteps: plan.steps.length,
      queue: queued,
    };
  }

  /* ============================== mc_inventory ============================= */

  async inventory(args = {}) {
    const action = String(args.action || 'summary').toLowerCase();
    const { backend } = await this._context();

    if (action === 'summary' || action === 'list') {
      const inv = await backend.inventory();
      const tools = {};
      for (const cat of ['pickaxe', 'axe', 'shovel', 'hoe', 'sword']) {
        let best = null;
        let bestScore = 0;
        for (const it of inv.items || []) {
          const sc = scoreEquipmentItem(it.name, cat);
          if (sc > bestScore) {
            bestScore = sc;
            best = it;
          }
        }
        if (best) tools[cat] = best.name;
      }
      const foods = (inv.items || [])
        .filter((it) => foodScore(it.name) > 0)
        .map((it) => ({ name: it.name, count: it.count, score: foodScore(it.name) }))
        .sort((a, b) => b.score - a.score);
      return { ok: true, action: 'summary', ...inv, bestTools: tools, foods };
    }

    if (action === 'equip') {
      const inv = await backend.inventory();
      const selector = normalizeItemName(args.item || args.selector || '');
      if (!selector && args.slot === undefined) {
        throw new AgentError(CODES.INVALID_ARGS, 'equip requires item/selector (e.g. "diamond_pickaxe", "best_pickaxe", "best_sword", "best_armor", "shield", "food") or slot');
      }
      if (selector === 'best_armor' || selector === 'armor') {
        const equipped = [];
        for (const [cat, dest] of [['helmet', 'head'], ['chestplate', 'torso'], ['leggings', 'legs'], ['boots', 'feet']]) {
          let best = null;
          let bestScore = 0;
          for (const it of inv.items || []) {
            const sc = scoreEquipmentItem(it.name, cat);
            if (sc > bestScore) {
              bestScore = sc;
              best = it;
            }
          }
          if (best) {
            await backend.equip({ item: best.name, destination: dest }).catch(() => {});
            equipped.push({ item: best.name, destination: dest });
          }
        }
        return { ok: equipped.length > 0, action: 'equip', selector, equipped, inventory: await backend.inventory() };
      }
      const smartMap = {
        best_pickaxe: 'pickaxe', pickaxe: 'pickaxe',
        best_axe: 'axe', axe: 'axe',
        best_shovel: 'shovel', shovel: 'shovel',
        best_hoe: 'hoe', hoe: 'hoe',
        best_sword: 'sword', sword: 'sword', weapon: 'sword',
        best_food: 'food', food: 'food',
        shield: 'shield', torch: 'torch',
      };
      let chosenItem = selector;
      if (smartMap[selector]) {
        const cat = smartMap[selector];
        let best = null;
        let bestScore = 0;
        for (const it of inv.items || []) {
          const sc = scoreEquipmentItem(it.name, cat);
          if (sc > bestScore) {
            bestScore = sc;
            best = it;
          }
        }
        if (!best) throw new AgentError(CODES.ACTION_FAILED, `No ${cat} found in inventory`);
        chosenItem = best.name;
      }
      const dest = args.destination || (selector === 'shield' ? 'offhand' : 'hand');
      return await backend.equip({ item: chosenItem || undefined, slot: args.slot, destination: dest });
    }

    if (action === 'eat') {
      const stBefore = await backend.state();
      const inv = await backend.inventory();
      let foodItem = args.item ? normalizeItemName(args.item) : null;
      if (!foodItem) {
        const foods = (inv.items || [])
          .filter((it) => foodScore(it.name) > 0)
          .sort((a, b) => foodScore(b.name) - foodScore(a.name));
        if (!foods.length) throw new AgentError(CODES.ACTION_FAILED, 'No food items found in inventory');
        // Prefer normal food over golden_apple unless health is low or only golden_apple exists
        const nonGap = foods.find((f) => f.name !== 'golden_apple' && f.name !== 'enchanted_golden_apple');
        foodItem = ((stBefore.health ?? 20) > 10 && nonGap) ? nonGap.name : foods[0].name;
      }
      const beforeCount = inv.counts?.[foodItem] || 0;
      if (beforeCount <= 0) throw new AgentError(CODES.ACTION_FAILED, `Food item "${foodItem}" not in inventory`);
      await backend.equip({ item: foodItem, destination: 'hand' });
      const holdTicks = clampInt(args.holdTicks, 10, 100, 38);
      let useResult = await backend.interact({ action: 'use_item', holdTicks, offhand: false });
      await sleep(350);
      let stAfter = await backend.state();
      let invAfter = await backend.inventory();
      let afterCount = invAfter.counts?.[foodItem] || 0;
      // HeadlessMC can deliver the food update before its inventory mirror
      // removes the consumed stack. Prefer the authoritative hunger change and
      // make one retry only when neither hunger nor inventory changed.
      const firstUseChanged = (stAfter.food ?? 0) > (stBefore.food ?? 0) || afterCount < beforeCount;
      if (!firstUseChanged && getBackendTraits(backend).retryFoodUse && (stAfter.health ?? 20) > 10 && (stAfter.food ?? 20) < 20) {
        useResult = await backend.interact({ action: 'use_item', holdTicks, offhand: false }).catch(() => useResult);
        await sleep(350);
        stAfter = await backend.state();
        invAfter = await backend.inventory();
        afterCount = invAfter.counts?.[foodItem] || 0;
      }
      return {
        ok: afterCount < beforeCount || (stAfter.food ?? 0) > (stBefore.food ?? 0),
        action: 'eat',
        item: foodItem,
        consumed: Math.max(0, beforeCount - afterCount),
        foodBefore: stBefore.food ?? null,
        foodAfter: stAfter.food ?? null,
        healthBefore: stBefore.health ?? null,
        healthAfter: stAfter.health ?? null,
        ...(useResult?.interactionResult ? { interactionResult: useResult.interactionResult } : {}),
      };
    }

    if (action === 'drop') {
      const itemName = normalizeItemName(args.item || '');
      if (!itemName) throw new AgentError(CODES.INVALID_ARGS, 'drop requires item');
      const invBefore = await backend.inventory?.().catch(() => null);
      const beforeKnown = inventoryCountOf(invBefore, itemName);
      if (beforeKnown !== null && beforeKnown <= 0) {
        throw new AgentError(CODES.ACTION_FAILED, `Item "${itemName}" is not in the inventory`);
      }
      const hasExplicitCount = args.count !== undefined && args.count !== null && args.count !== '';
      const requestedCount = hasExplicitCount ? clampInt(args.count, 1, MAX_DROP_COUNT, 1) : null;
      const dropAll = !hasExplicitCount && args.all !== false;
      const targetCount = hasExplicitCount
        ? Math.min(requestedCount, beforeKnown ?? requestedCount)
        : (dropAll ? null : 1);
      if (hasExplicitCount && targetCount <= 0) {
        throw new AgentError(CODES.ACTION_FAILED, `Item "${itemName}" is not in the inventory`);
      }
      let droppedCount = 0;
      let previousCount = beforeKnown;
      let lastResult = null;
      const maxIterations = hasExplicitCount ? Math.min(64, Math.max(1, targetCount)) : 1;
      for (let i = 0; i < maxIterations; i++) {
        if (hasExplicitCount && droppedCount >= targetCount) break;
        await backend.equip({ item: itemName, destination: 'hand' });
        const chunkRequest = hasExplicitCount ? Math.max(1, targetCount - droppedCount) : null;
        const res = await backend.interact({
          action: 'drop_item',
          all: dropAll,
          ...(chunkRequest !== null ? { count: chunkRequest } : {}),
        });
        lastResult = res;
        const reportedDropped = Number(res?.droppedCount ?? res?.count);
        const invNow = await backend.inventory?.().catch(() => null);
        const nowKnown = inventoryCountOf(invNow, itemName);
        const observedDelta = previousCount !== null && nowKnown !== null
          ? Math.max(0, previousCount - nowKnown)
          : null;
        let chunkDropped;
        if (Number.isFinite(reportedDropped) && reportedDropped > 0) chunkDropped = reportedDropped;
        else if (observedDelta !== null && observedDelta > 0) chunkDropped = observedDelta;
        else if (res?.ok === false || res?.dropped === false) chunkDropped = 0;
        else chunkDropped = hasExplicitCount ? chunkRequest : (dropAll ? (beforeKnown ?? 1) : 1);
        droppedCount += Math.max(0, chunkDropped);
        if (nowKnown !== null) previousCount = nowKnown;
        if (!hasExplicitCount || droppedCount >= targetCount) break;
        if (chunkDropped <= 0) break;
        if (nowKnown !== null && nowKnown <= 0) break;
        // Only repeat when the backend actually made measurable progress
        // through a partial stack/batch instead of ignoring the request.
        const partialReported = Number.isFinite(reportedDropped) && reportedDropped > 0 && reportedDropped < chunkRequest;
        const partialObserved = observedDelta !== null && observedDelta > 0 && observedDelta < chunkRequest;
        if (!partialReported && !partialObserved) break;
      }
      const invAfter = await backend.inventory?.().catch(() => null);
      const afterKnown = inventoryCountOf(invAfter, itemName);
      const beforeCount = beforeKnown ?? (lastResult?.itemBefore?.count ?? null);
      const afterCount = beforeCount !== null
        ? Math.max(0, beforeCount - droppedCount)
        : afterKnown;
      const effectiveRequested = hasExplicitCount
        ? requestedCount
        : (dropAll ? (beforeCount ?? droppedCount) : 1);
      return {
        ...lastResult,
        ok: lastResult?.ok !== false,
        action: 'drop',
        item: itemName,
        all: dropAll,
        ...(hasExplicitCount ? { count: targetCount } : {}),
        requestedCount: effectiveRequested,
        beforeCount,
        afterCount,
        droppedCount,
        remaining: Math.max(0, effectiveRequested - droppedCount),
      };
    }

    if (action === 'collect') {
      const radius = clampInt(args.radius, 2, 32, 12);
      const invBefore = (await backend.inventory()).counts || {};
      const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: radius, chatLimit: 0 });
      const drops = (obs.nearbyEntities?.entities || []).filter((e) => normalizeItemName(e.name) === 'item' || e.itemName);
      let visited = 0;
      const attempts = [];
      for (const drop of drops.slice(0, clampInt(args.max, 1, 16, 8))) {
        if (!drop.position) continue;
        attempts.push({ id: drop.id ?? null, itemName: drop.itemName || null, itemCount: drop.itemCount || null, position: drop.position });
        await backend.goto({ x: drop.position.x, y: drop.position.y, z: drop.position.z, range: 1, timeoutMs: 3500, stuckMs: 2500 }).catch(() => {});
        visited++;
        await sleep(150);
      }
      const invAfter = await backend.inventory();
      const collected = {};
      for (const [k, v] of Object.entries(invAfter.counts || {})) {
        const d = v - (invBefore[k] || 0);
        if (d > 0) collected[k] = d;
      }
      return { ok: true, action: 'collect', dropsFound: drops.length, visited, attempts, collected, inventory: invAfter };
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown inventory action "${args.action}". Supported: summary, equip, eat, drop, collect`);
  }

  /* =============================== mc_smelt ================================ */

  async smelt(args = {}) {
    const action = String(args.action || 'plan').toLowerCase();
    const { backend, serverKey, dimension, origin } = await this._context();
    const radius = clampInt(args.radius, 4, 48, 24);
    const explicit = ['x', 'y', 'z'].some((k) => args[k] !== undefined);
    if (explicit && ![args.x, args.y, args.z].every(Number.isFinite)) {
      throw new AgentError(CODES.INVALID_ARGS, 'Furnace selection requires x,y,z');
    }
    const rec = args.item && ['start', 'plan'].includes(action)
      ? await backend.recipes({ item: normalizeItemName(args.item) }) : null;
    const input = normalizeItemName(args.input);
    const compatible = (rec?.smelting || []).filter((r) => !input || r.inputs?.includes(input));
    const stations = compatible.length ? [...new Set(compatible.map((r) => r.station || 'furnace'))] : FURNACE_BLOCKS;
    const furnaces = explicit
      ? (await backend.blocksAt({ positions: [{ x: args.x, y: args.y, z: args.z }] })).blocks.filter((b) => stations.includes(b.name))
      : (await backend.findBlocks({ blocks: stations, radius, maxCount: 16 })).blocks || [];
    let furnacePos = furnaces[0] || null;

    if (action === 'plan') {
      const inv = await backend.inventory();
      const fuelsInInv = Object.keys(FUEL_ITEMS).filter((f) => (inv.counts?.[f] || 0) > 0).map((f) => ({ item: f, count: inv.counts[f] }));
      return {
        ok: true,
        action: 'plan',
        item: args.item ? normalizeItemName(args.item) : null,
        furnacesFound: furnaces.length,
        nearestFurnace: furnacePos,
        smeltingRecipes: rec?.smelting || [],
        fuelsInInventory: fuelsInInv,
      };
    }

    // A furnace that was placed by the bot can be broken by terrain updates,
    // an accidental cleanup or a server-side block event while it is cooking.
    // Its contents then become item entities. Recover those entities before
    // reporting that the furnace is simply missing. This keeps smelting from
    // silently losing iron or fuel and also repairs stale ChestMemory entries.
    if (!furnacePos && action === 'collect') {
      const remembered = this.chestMemory.listNearby({ serverKey, dimension, origin, radius })
        .filter((entry) => stations.includes(entry.block))
        .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))[0] || null;
      if (remembered) {
        const checked = await backend.blocksAt({ positions: [remembered.pos] }).catch(() => ({ blocks: [] }));
        const actual = checked.blocks?.[0];
        if (actual && stations.includes(actual.name)) {
          furnacePos = actual;
        } else {
          this.chestMemory.remove({ serverKey, dimension, pos: remembered.pos });
        }
      }
      if (!furnacePos) {
        const recovered = await this.inventory({ action: 'collect', radius: Math.min(radius, 16), max: 16 }).catch(() => null);
        const collected = recovered?.collected || {};
        const wanted = args.item ? normalizeItemName(args.item) : null;
        const matched = !wanted || Object.prototype.hasOwnProperty.call(collected, wanted);
        if (Object.keys(collected).length && matched) {
          return {
            ok: true,
            action: 'collect',
            pos: remembered?.pos || null,
            collected,
            recoveredFromDroppedStation: true,
            stationMissing: true,
            inventory: recovered.inventory,
          };
        }
      }
    }

    if (!furnacePos && !explicit && action === 'start' && args.allowPlaceFurnace === true && stations.includes('furnace')) {
      furnacePos = await this._placeWorkstationNearby(backend, 'furnace');
    }
    if (!furnacePos) throw new AgentError(CODES.ACTION_FAILED, explicit
      ? 'No compatible furnace at the specified coordinates'
      : `No compatible furnace within ${radius} blocks`, { stations });

    if (action === 'status') {
      await this._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension });
      try {
        const cont = await backend.container();
        return {
          ok: true,
          action: 'status',
          pos: furnacePos,
          input: cont.slots?.[0]?.item || null,
          fuel: cont.slots?.[1]?.item || null,
          output: cont.slots?.[2]?.item || null,
        };
      } finally {
        await backend.closeContainer().catch(() => {});
      }
    }

    if (action === 'collect') {
      const invBefore = (await backend.inventory()).counts || {};
      await this._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension });
      try {
        const cont = await backend.container();
        if (cont.slots?.[2]?.item && (!args.item || normalizeItemName(cont.slots[2].item.name) === normalizeItemName(args.item))) {
          await backend.click({ slot: 2, button: 0, mode: 'quick_move' });
        }
      } finally {
        await backend.closeContainer().catch(() => {});
      }
      const invAfter = await backend.inventory();
      const collected = {};
      for (const [k, v] of Object.entries(invAfter.counts || {})) {
        const d = v - (invBefore[k] || 0);
        if (d > 0) collected[k] = d;
      }
      return { ok: Object.keys(collected).length > 0, action: 'collect', pos: furnacePos, collected, inventory: invAfter };
    }

    if (action === 'start') {
      const inv = await backend.inventory();
      const inputs = compatible.filter((r) => (r.station || 'furnace') === furnacePos.name).flatMap((r) => r.inputs || []);
      const inputItem = input || inputs.sort((a, b) => (inv.counts?.[b] || 0) - (inv.counts?.[a] || 0))[0];
      if (!inputItem) throw new AgentError(CODES.INVALID_ARGS, 'start requires input or an item with a known smelting recipe');
      const available = inv.counts?.[inputItem] || 0;
      if (!available) throw new AgentError(CODES.ACTION_FAILED, `Input "${inputItem}" not found in inventory`);
      const count = Math.min(available, clampInt(args.count, 1, 64, 64));
      const spare = { ...inv.counts, [inputItem]: available - count };
      const fuel = chooseFuel(count, spare);
      const fuelItem = normalizeItemName(args.fuel) || fuel?.fuel || Object.keys(FUEL_ITEMS).find((f) => spare[f] > 0);
      const fuelCount = clampInt(args.fuelCount, 1, 64, Math.ceil(count / (FUEL_ITEMS[fuelItem] || 1)));
      await this._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension });
      try {
        let cont = await backend.container();
        const load = async (item, slot, amount) => {
          let moved = 0;
          while (moved < amount) {
            const source = cont.slots.find((s) => s.isPlayerSlot && s.item && normalizeItemName(s.item.name) === item);
            if (!source) break;
            const n = await moveStack(backend, cont, source, amount - moved, cont.slots[slot]);
            if (!n) break;
            moved += n;
            cont = await backend.container();
          }
          return moved;
        };
        if (!cont.slots[1]?.item && !spare[fuelItem]) {
          throw new AgentError(CODES.ACTION_FAILED, 'No available fuel in inventory or furnace');
        }
        const inputLoaded = await load(inputItem, 0, count);
        const existingFuel = !!cont.slots[1]?.item;
        const fuelLoaded = inputLoaded && fuelItem && (!existingFuel || args.fuelCount !== undefined || args.fuel)
          ? await load(fuelItem, 1, fuelCount) : 0;
        const loadedInput = inputLoaded === count;
        const loadedFuel = existingFuel || fuelLoaded > 0;
        return {
          ok: loadedInput && loadedFuel, action: 'start', pos: furnacePos,
          inputItem, fuelItem, loadedInput, loadedFuel, inputLoaded, fuelLoaded,
          furnace: { input: cont.slots[0]?.item || null, fuel: cont.slots[1]?.item || null, output: cont.slots[2]?.item || null },
        };
      } finally {
        await backend.closeContainer().catch(() => {});
      }
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown smelt action "${args.action}". Supported: plan, start, status, collect`);
  }

  /* =============================== mc_world ================================ */

  async world(args = {}) {
    const action = String(args.action || '').toLowerCase();
    const backend = this._backend('state');

    if (action === 'describe_scene') {
      return describeScene(this.agent, args);
    }

    if (action === 'find_blocks') {
      return await backend.findBlocks({ blocks: args.blocks ?? args.block, radius: args.radius ?? 24, maxCount: args.maxCount ?? 32 });
    }

    if (action === 'blocks_at') {
      return await backend.blocksAt({ positions: args.positions, x: args.x, y: args.y, z: args.z });
    }

    if (action === 'raycast') {
      if (typeof backend.raycast !== 'function') throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'raycast is unavailable in the active backend', { capability: 'raycast', supported: false });
      return await backend.raycast({ origin: args.origin, direction: args.direction, yaw: args.yaw, pitch: args.pitch, maxDistance: args.maxDistance });
    }

    if (action === 'region_scan') {
      if (!args.from || !args.to || ![args.from.x, args.from.y, args.from.z, args.to.x, args.to.y, args.to.z].every((n) => Number.isFinite(Number(n)))) {
        throw new AgentError(CODES.INVALID_ARGS, 'region_scan requires from and to coordinates');
      }
      const from = { x: Math.floor(Number(args.from.x)), y: Math.floor(Number(args.from.y)), z: Math.floor(Number(args.from.z)) };
      const to = { x: Math.floor(Number(args.to.x)), y: Math.floor(Number(args.to.y)), z: Math.floor(Number(args.to.z)) };
      const lo = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), z: Math.min(from.z, to.z) };
      const hi = { x: Math.max(from.x, to.x), y: Math.max(from.y, to.y), z: Math.max(from.z, to.z) };
      const total = (hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1);
      const maxBlocks = clampInt(args.maxBlocks, 1, 200000, 32768);
      if (total > maxBlocks) throw new AgentError(CODES.INVALID_ARGS, `region_scan volume ${total} exceeds maxBlocks=${maxBlocks}`, { reason: 'REGION_TOO_LARGE', total, maxBlocks });
      const positions = [];
      for (let y = lo.y; y <= hi.y; y++) for (let z = lo.z; z <= hi.z; z++) for (let x = lo.x; x <= hi.x; x++) positions.push({ x, y, z });
      const blocks = [];
      for (let i = 0; i < positions.length; i += 1024) {
        const res = await backend.blocksAt({ positions: positions.slice(i, i + 1024) });
        blocks.push(...(res.blocks || []));
      }
      return { ok: true, action, from: lo, to: hi, total, truncated: false, blocks: args.includeAir === true ? blocks : blocks.filter((b) => !b.isAir) };
    }

    if (action === 'inspect_entrance') {
      if (![args.x, args.y, args.z].every((n) => Number.isFinite(Number(n)))) {
        throw new AgentError(CODES.INVALID_ARGS, 'inspect_entrance requires the lower door block coordinates x, y, z');
      }
      const door = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
      const positions = [];
      for (const { dx, dz } of [{ dx: 0, dz: -1 }, { dx: 0, dz: 1 }, { dx: -1, dz: 0 }, { dx: 1, dz: 0 }]) {
        for (let y = door.y - 5; y <= door.y + 4; y++) {
          positions.push({ x: door.x + dx, y, z: door.z + dz });
        }
      }
      positions.push(
        { x: door.x, y: door.y, z: door.z },
        { x: door.x, y: door.y + 1, z: door.z },
      );
      const sampled = await backend.blocksAt({ positions });
      return { action, ...analyzeEntrance({ door, blocks: sampled.blocks || [], maxStep: clampInt(args.maxStep, 0, 2, 1) }) };
    }

    if (action === 'render_structure') {
      const state = await backend.state();
      const center = {
        x: Number.isFinite(Number(args.x)) ? Number(args.x) : state.blockPosition?.x ?? 0,
        y: Number.isFinite(Number(args.y)) ? Number(args.y) : state.blockPosition?.y ?? 0,
        z: Number.isFinite(Number(args.z)) ? Number(args.z) : state.blockPosition?.z ?? 0,
      };
      const style = args.style === 'plan' ? 'plan' : 'line3d';
      const radius = clampInt(args.radius, 1, 16, style === 'line3d' ? 10 : 6);
      const minY = Number.isFinite(Number(args.minY)) ? Math.floor(Number(args.minY)) : Math.floor(center.y) - (style === 'line3d' ? 6 : 1);
      const maxY = Number.isFinite(Number(args.maxY)) ? Math.floor(Number(args.maxY)) : Math.floor(center.y) + (style === 'line3d' ? 6 : 3);
      const positions = [];
      for (let x = Math.floor(center.x) - radius; x <= Math.floor(center.x) + radius; x++) {
        for (let z = Math.floor(center.z) - radius; z <= Math.floor(center.z) + radius; z++) {
          for (let y = minY; y <= maxY; y++) positions.push({ x, y, z });
        }
      }
      const sampledBlocks = [];
      for (let i = 0; i < positions.length; i += 1024) {
        const chunk = await backend.blocksAt({ positions: positions.slice(i, i + 1024) });
        sampledBlocks.push(...(Array.isArray(chunk) ? chunk : (chunk?.blocks || [])));
      }
      const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: Math.max(8, radius * 2), chatLimit: 0 });
      const rendered = renderStructureSvg({ style, center, radius, minY, maxY, blocks: sampledBlocks, entities: obs.nearbyEntities?.entities || [] });
      const evidenceDir = this.agent.config.evidenceDir || path.join(this.agent.config.root || process.cwd(), 'evidence');
      mkdirSync(evidenceDir, { recursive: true });
      const file = path.join(evidenceDir, `structure-${Date.now()}.svg`);
      writeFileSync(file, rendered.svg, 'utf8');
      return { ok: true, action, path: file, mimeType: 'image/svg+xml', ...rendered };
    }

    if (action === 'enter_pen') {
      if (![args.x, args.y, args.z, args.insideX, args.insideY, args.insideZ].every((n) => Number.isFinite(Number(n)))) {
        throw new AgentError(CODES.INVALID_ARGS, 'enter_pen requires gate x,y,z and insideX,insideY,insideZ');
      }
      const gate = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
      const inside = { x: Number(args.insideX), y: Number(args.insideY), z: Number(args.insideZ) };
      const beforeGate = (await backend.blocksAt({ positions: [gate] })).blocks?.[0];
      if (!beforeGate || !isOpenableBlock(beforeGate)) {
        throw new AgentError(CODES.ACTION_FAILED, `No openable gate or door at (${gate.x},${gate.y},${gate.z})`, { reason: 'PEN_GATE_MISSING', gate, block: beforeGate?.name || null });
      }
      const expectedFacing = args.expectedFacing ? String(args.expectedFacing).toLowerCase() : null;
      const beforeFacing = String(beforeGate.properties?.facing || '').toLowerCase() || null;
      if (expectedFacing && beforeFacing && beforeFacing !== expectedFacing) {
        throw new AgentError(CODES.ACTION_FAILED, `Fence gate faces ${beforeFacing}, expected ${expectedFacing}`, { reason: 'PEN_GATE_WRONG_FACING', gate, expectedFacing, actualFacing: beforeFacing });
      }
      await this._approachBlock(backend, gate, { reach: 3.6, timeoutMs: args.timeoutMs ?? 30000 });
      let currentGate = (await backend.blocksAt({ positions: [gate] })).blocks?.[0] || beforeGate;
      if (currentGate.properties?.open !== true && currentGate.properties?.open !== 'true') {
        await backend.interact({ action: 'use_block', x: gate.x, y: gate.y, z: gate.z });
      }
      await backend.look({ x: inside.x + 0.5, y: inside.y + 1.0, z: inside.z + 0.5 });
      const move = await backend.move({ forward: 1, jump: true, ticks: clampInt(args.ticks, 6, 120, 24) });
      const afterMove = await backend.state();
      const pos = afterMove.position || {};
      const insideDistance = Math.hypot(Number(pos.x) - (inside.x + 0.5), Number(pos.y) - inside.y, Number(pos.z) - (inside.z + 0.5));
      const entered = insideDistance <= Number(args.insideTolerance ?? 2.0);
      if (!entered) {
        throw new AgentError(CODES.ACTION_FAILED, `Manual pen entry did not reach the inside point, distance=${Math.round(insideDistance * 100) / 100}`, { reason: 'PEN_ENTRY_FAILED', gate, inside, position: pos, move });
      }
      await backend.interact({ action: 'use_block', x: gate.x, y: gate.y, z: gate.z });
      const afterGate = (await backend.blocksAt({ positions: [gate] })).blocks?.[0] || null;
      const closed = afterGate?.properties?.open === false || afterGate?.properties?.open === 'false';
      return { ok: closed, action, gate, inside, entered, insideDistance, gateBefore: beforeGate, gateAfter: afterGate, move, state: afterMove, gateClosed: closed };
    }

    if (action === 'modded_registry') {
      const reg = backend.moddedRegistry || backend.bot?._moddedRegistry || null;
      if (!reg) {
        return {
          ok: true,
          action: 'modded_registry',
          loaded: false,
          note: 'No modded registry snapshot loaded for this session (either vanilla server or compat-mod < 0.3.0 without registry bridge).',
        };
      }
      return {
        action: 'modded_registry',
        ...reg.search({ query: args.query, kind: args.kind || 'all', mod: args.mod, limit: args.maxCount ?? args.limit ?? 100 }),
      };
    }

    if (action === 'find_entities') {
      const radius = clampInt(args.radius, 1, 64, 24);
      const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: radius, chatLimit: 0 });
      let list = obs.nearbyEntities?.entities || [];
      if (args.hostile === true) list = list.filter((e) => isHostileEntityName(e.name));
      if (args.player === true) list = list.filter((e) => e.player || e.type === 'player');
      if (args.item === true) list = list.filter((e) => normalizeItemName(e.name) === 'item' || e.itemName);
      if (args.type || args.name) {
        const key = normalizeItemName(args.type || args.name);
        list = list.filter((e) => normalizeItemName(e.name).includes(key) || normalizeItemName(e.username) === key || normalizeItemName(e.type) === key);
      }
      return { ok: true, action: 'find_entities', radius, total: list.length, entities: list.slice(0, clampInt(args.maxCount, 1, 64, 25)) };
    }

    if (action === 'sleep') {
      const radius = clampInt(args.radius, 2, 48, 24);
      const beds = (await backend.findBlocks({ blocks: BED_BLOCKS, radius, maxCount: 4 })).blocks || [];
      if (!beds.length) throw new AgentError(CODES.ACTION_FAILED, `No bed found within ${radius} blocks`);
      const bed = beds[0];
      await this._approachBlock(backend, bed, { reach: 3.2 });
      const res = await this._withLineOfSightRetry(backend, bed, () => backend.interact({ action: 'use_block', x: bed.x, y: bed.y, z: bed.z }));
      return { ok: true, action: 'sleep', bed, interaction: res };
    }

    if (action === 'use_block') {
      if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y)) || !Number.isFinite(Number(args.z))) {
        throw new AgentError(CODES.INVALID_ARGS, 'use_block requires x, y, z');
      }
      const pos = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
      await this._approachBlock(backend, pos, { reach: 3.8 });
      return await this._withLineOfSightRetry(backend, pos, () => backend.interact({ action: 'use_block', x: pos.x, y: pos.y, z: pos.z, face: args.face }));
    }

    if (action === 'place_block') {
      if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y)) || !Number.isFinite(Number(args.z))) {
        throw new AgentError(CODES.INVALID_ARGS, 'place_block requires x, y, z');
      }
      const pos = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
      const itemName = normalizeItemName(args.item || args.block || '');
      const collides = doesBlockCollideOnPlacement(itemName);
      const footprint = collides ? placementFootprint(pos, itemName, args.facing) : [];
      const checkCells = footprint.length ? footprint : [pos];

      // Clear non-replaceable soft obstructions (flowers, snow layers > 1,
      // mushrooms, moss carpets, modded flora) or explicitly replaced blocks
      // across the placement footprint before equipping and placing.
      if (typeof backend.blocksAt === 'function' && (args.autoClear !== false || args.replaceExisting === true)) {
        const currentCells = blocksList(await backend.blocksAt({ positions: checkCells }).catch(() => null));
        let dugAny = false;
        for (let i = 0; i < checkCells.length; i++) {
          const cell = checkCells[i];
          let existing = currentCells[i];
          if (dugAny) {
            existing = blocksList(await backend.blocksAt({ positions: [cell] }).catch(() => null))[0] || null;
          }
          if (!existing || isAirBlockName(existing) || isReplaceableBlock(existing)) continue;
          const shouldClear = args.replaceExisting === true
            || (args.autoClear !== false && isSoftObstructionBlock(existing));
          if (!shouldClear) continue;
          if (args.skipApproach !== true) {
            await this._approachBlock(backend, cell, { reach: 4.0, allowBreak: false, avoidPositions: footprint });
          }
          await backend.interact({ action: 'dig_block', x: cell.x, y: cell.y, z: cell.z, timeoutMs: 15000 });
          dugAny = true;
        }
      }

      if (itemName) {
        await backend.equip({ item: itemName, destination: 'hand' });
      }
      if (args.skipApproach !== true) {
        await this._approachBlock(backend, pos, { reach: 4.0, allowBreak: false, avoidPositions: footprint });
      } else if (footprint.length) {
        const stNow = await readBackendState(backend);
        if (stNow?.position && playerOverlapsFootprint(stNow.position, footprint)) {
          throw new AgentError(CODES.ACTION_FAILED, `Cannot place ${itemName || 'block'} at (${pos.x},${pos.y},${pos.z}): player overlaps placement footprint`, {
            reason: 'PLACEMENT_OVERLAPS_PLAYER',
            target: pos,
            footprint,
            playerPosition: stNow.position,
          });
        }
      }
      if (Number.isFinite(Number(args.yaw)) || Number.isFinite(Number(args.pitch))) {
        await backend.look({ yaw: args.yaw, pitch: args.pitch ?? 0 });
      } else if (args.facing) {
        // Mineflayer places directional blocks opposite the view direction
        // on this protocol path.  Use the inverse yaw so the read-back state
        // matches the requested facing property.
        const facingYaw = { south: 180, west: 270, north: 0, east: 90 }[String(args.facing).toLowerCase()];
        if (facingYaw !== undefined) await backend.look({ yaw: facingYaw, pitch: args.pitch ?? 0 });
      }
      let face = args.face || null;
      if (!face) {
        const neighborPositions = FACE_OFFSETS.map((f) => ({ x: pos.x + f.dx, y: pos.y + f.dy, z: pos.z + f.dz }));
        const checked = await backend.blocksAt({ positions: neighborPositions });
        const stForFace = await readBackendState(backend);
        const eyePos = stForFace?.position
          ? { x: Number(stForFace.position.x), y: Number(stForFace.position.y) + 1.62, z: Number(stForFace.position.z) }
          : null;
        face = selectPlacementFace(pos, blocksList(checked), { eyePos }) || 'up';
      }
      let placed;
      try {
        placed = await backend.interact({ action: 'place_block', x: pos.x, y: pos.y, z: pos.z, face, ...(args.facing ? { facing: args.facing } : {}) });
      } catch (firstErr) {
        if (args.autoClear === false || typeof backend.blocksAt !== 'function') throw firstErr;
        const live = blocksList(await backend.blocksAt({ positions: [pos] }).catch(() => null))[0] || null;
        const clearableLive = live && !isAirBlockName(live) && !isLiquidBlockName(live) && (isSoftObstructionBlock(live) || isReplaceableBlock(live));
        if (!clearableLive) throw firstErr;
        await backend.interact({ action: 'dig_block', x: pos.x, y: pos.y, z: pos.z, timeoutMs: 15000 });
        if (itemName) await backend.equip({ item: itemName, destination: 'hand' });
        placed = await backend.interact({ action: 'place_block', x: pos.x, y: pos.y, z: pos.z, face, ...(args.facing ? { facing: args.facing } : {}) });
      }
      if (placed && placed.placed === false && args.autoClear !== false && typeof backend.blocksAt === 'function') {
        const live = blocksList(await backend.blocksAt({ positions: [pos] }).catch(() => null))[0] || null;
        if (live && !isAirBlockName(live) && !isLiquidBlockName(live) && (isSoftObstructionBlock(live) || isReplaceableBlock(live))) {
          await backend.interact({ action: 'dig_block', x: pos.x, y: pos.y, z: pos.z, timeoutMs: 15000 }).catch(() => {});
          if (itemName) await backend.equip({ item: itemName, destination: 'hand' }).catch(() => {});
          placed = await backend.interact({ action: 'place_block', x: pos.x, y: pos.y, z: pos.z, face, ...(args.facing ? { facing: args.facing } : {}) });
        }
      }
      const placedBlockName = normalizeItemName(
        (typeof placed?.blockAfter === 'string' ? placed.blockAfter : placed?.blockAfter?.name)
        || args.item || args.block || ''
      );
      if (placed?.placed && isWorkstationBlockName(placedBlockName)) {
        const stNow = placed.state || await readBackendState(backend);
        const scope = this.agent.memory?.scopeFromAgent?.(this.agent, stNow) || { serverKey: 'local', dimension: 'overworld' };
        this.agent.memory?.rememberPlacement?.({ scope, blockName: placedBlockName, pos, kind: 'station' });
      }
      if (args.facing) {
        const after = blocksList(await backend.blocksAt({ positions: [pos] }))[0];
        const actualFacing = after?.properties?.facing ? String(after.properties.facing).toLowerCase() : null;
        if (actualFacing && actualFacing !== String(args.facing).toLowerCase()) {
          throw new AgentError(CODES.ACTION_FAILED, `Placed block facing=${actualFacing}, expected=${String(args.facing).toLowerCase()}`, {
            reason: 'PLACED_WRONG_FACING',
            target: pos,
            expectedFacing: String(args.facing).toLowerCase(),
            actualFacing,
            block: after?.name || null,
            placement: placed,
          });
        }
        return { ...placed, verifiedFacing: actualFacing || String(args.facing).toLowerCase(), blockAfter: after || placed.blockAfter };
      }
      return placed;
    }

    if (action === 'combat_engage') {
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
      const dangerHealth = clampInt(args.dangerHealth, 1, 18, 6);
      const autoFlee = args.autoFlee !== false;
      const deadline = Date.now() + clampInt(args.timeoutMs, 2000, 120000, 25000);

      let weaponName = null;
      let shieldReady = false;
      let shieldUsed = false;
      if (args.autoEquip !== false) {
        const eqSword = await this.inventory({ action: 'equip', item: 'best_sword' }).catch(() => null);
        if (eqSword?.item) weaponName = eqSword.item;
        else {
          const eqAxe = await this.inventory({ action: 'equip', item: 'best_axe' }).catch(() => null);
          if (eqAxe?.item) weaponName = eqAxe.item;
          else {
            // A pickaxe is an emergency melee weapon when survival has not
            // produced a sword or axe yet. Keep ranged-threat readiness based
            // on real weapons while still preventing empty-hand attacks.
            const eqPickaxe = await this.inventory({ action: 'equip', item: 'best_pickaxe' }).catch(() => null);
            if (eqPickaxe?.item) weaponName = eqPickaxe.item;
          }
        }
        if (args.useShield !== false) {
          const invNow = await backend.inventory().catch(() => null);
          const readiness = evaluateCombatReadiness(invNow);
          if (readiness.hasShield && !readiness.shieldEquipped) {
            const eqShield = await this.inventory({ action: 'equip', item: 'shield', destination: 'offhand' }).catch(() => null);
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
          const searched = await this.world({ action: 'find_entities', ...(targetName ? { type: targetName } : {}), radius, maxCount: 128 }).catch(() => null);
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
        if (match.distance > desiredReach && match.position) {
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

    throw new AgentError(CODES.INVALID_ARGS, `Unknown world action "${args.action}". Supported: describe_scene, find_blocks, blocks_at, raycast, region_scan, inspect_entrance, render_structure, enter_pen, find_entities, sleep, use_block, place_block, combat_engage`);
  }

  /* ============================== mc_build ================================= */

  async build(args = {}) {
    return this.builder.handle(args);
  }

  /* ============================= mc_waypoint =============================== */

  async waypoint(args = {}) {
    const action = String(args.action || 'list').toLowerCase();
    const { backend, state, serverKey, dimension, worldId } = await this._context();

    const resolveWaypoint = async (name) => {
      const wp = this.waypoints.get({ serverKey, dimension, name });
      if (!wp) throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${name}" not found in ${dimension}`);
      if (worldId && !wp.worldId) {
        throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${name}" has no world identity and cannot be used in the active save`, {
          reason: 'WAYPOINT_WORLD_UNVERIFIED',
          waypoint: wp,
          activeWorldId: worldId,
        });
      }
      if (wp.worldId && worldId && wp.worldId !== worldId) {
        throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${name}" belongs to another world save`, {
          reason: 'WAYPOINT_WORLD_MISMATCH',
          waypoint: wp,
          activeWorldId: worldId,
        });
      }
      return wp;
    };

    const guardWaypointTarget = async (wp, name) => {
      const checked = await this.validateWaypointTarget(wp, { maxDrop: args.maxDrop ?? 1, scanBelow: args.scanBelow ?? 6 });
      if (checked.ok) return checked;
      throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${name}" is not a walkable standing position`, {
        reason: 'WAYPOINT_TARGET_INVALID',
        waypoint: wp,
        analysis: checked.analysis,
      });
    };

    if (action === 'list') {
      const list = this.waypoints.list({ serverKey, dimension: args.allDimensions ? null : dimension, tag: args.tag });
      return { ok: true, action: 'list', serverKey, dimension, count: list.length, waypoints: list };
    }
    if (action === 'set_home') {
      const pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
        : state.blockPosition || state.position;
      if (!pos) throw new AgentError(CODES.ACTION_FAILED, 'Cannot determine coordinates to set home');
      const wp = this.waypoints.save({ serverKey, dimension, name: 'home', x: pos.x, y: pos.y, z: pos.z, tag: 'home', note: args.note || 'Home base', worldId });
      if (this.agent?.idle) {
        this.agent.idle.config.homeWaypoint = 'home';
        this.agent.idle.config.anchorPos = { x: wp.x, y: wp.y, z: wp.z };
        this.agent.idle._anchorDimension = wp.dimension || dimension || null;
      }
      return { ok: true, action: 'set_home', waypoint: wp };
    }
    if (action === 'home') {
      const wp = await resolveWaypoint('home').catch((error) => {
        if (error?.message?.includes('not found')) throw new AgentError(CODES.ACTION_FAILED, 'No "home" waypoint set yet. Call mc_waypoint({ action: "set_home" }) first.');
        throw error;
      });
      await guardWaypointTarget(wp, 'home');
      const navRes = await backend.goto({
        x: wp.x,
        y: wp.y,
        z: wp.z,
        requiredY: wp.y,
        verticalTolerance: args.verticalTolerance ?? 2,
        range: args.range ?? 2,
        timeoutMs: args.timeoutMs,
        waitMs: args.waitMs,
      });
      return { ok: navRes?.ok !== false, action: 'home', waypoint: wp, nav: navRes };
    }
    if (action === 'save') {
      if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'save requires name');
      const pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
        : state.blockPosition || state.position;
      if (!pos) throw new AgentError(CODES.ACTION_FAILED, 'Cannot determine coordinates to save waypoint');
      const wp = this.waypoints.save({ serverKey, dimension, name: args.name, x: pos.x, y: pos.y, z: pos.z, tag: args.tag || 'user', note: args.note || null, worldId });
      return { ok: true, action: 'save', waypoint: wp };
    }
    if (action === 'get') {
      if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'get requires name');
      const wp = this.waypoints.get({ serverKey, dimension, name: args.name });
      if (!wp) throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${args.name}" not found in ${dimension}`);
      if (worldId && !wp.worldId) {
        throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${args.name}" has no world identity and cannot be used in the active save`, {
          reason: 'WAYPOINT_WORLD_UNVERIFIED',
          waypoint: wp,
          activeWorldId: worldId,
        });
      }
      if (wp.worldId && worldId && wp.worldId !== worldId) {
        throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${args.name}" belongs to another world save`, {
          reason: 'WAYPOINT_WORLD_MISMATCH',
          waypoint: wp,
          activeWorldId: worldId,
        });
      }
      return { ok: true, action: 'get', waypoint: wp };
    }
    if (action === 'delete' || action === 'remove') {
      if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'delete requires name');
      const deleted = this.waypoints.delete({ serverKey, dimension, name: args.name });
      return { ok: deleted, action: 'delete', name: args.name, deleted };
    }
    if (action === 'goto') {
      if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'goto requires name');
      const wp = await resolveWaypoint(args.name);
      await guardWaypointTarget(wp, args.name);
      return await backend.goto({
        x: wp.x,
        y: wp.y,
        z: wp.z,
        requiredY: wp.y,
        verticalTolerance: args.verticalTolerance ?? 2,
        range: args.range ?? 1,
        timeoutMs: args.timeoutMs,
        waitMs: args.waitMs,
      });
    }
    throw new AgentError(CODES.INVALID_ARGS, `Unknown waypoint action "${args.action}". Supported: save, list, get, delete, goto`);
  }
}
