import { resolveHeadingYaw, survey } from './survey.js';
/**
 * Closed-loop executor for the project-owned voxel planner.
 *
 * A plan is made from the backend world snapshot, the player moves only
 * one or two blocks at a time, and the next decision is based on a fresh state
 * read. This prevents a stale path from turning into an interaction through a
 * wall.
 */

import { AgentError, CODES } from './errors.js';
import { NAV_ENGINE, createNavConfig, mergeNavConfig } from './nav-config.js';
import { isSafeBuildingBlockItem, isSolidSupportBlock, isHazardBlockName } from './block-taxonomy.js';
import { failureReason } from './memory/learning.js';
import { NavigationTasks } from './navigation-tasks.js';
import { miningSpec, resumeMining } from './mining.js';
import { digBlock, runMining } from './unified-mining.js';
import { runFarm, tunnelSpec } from './navigation-actions.js';
import { evaluateDanger, guardForGoal, isEmergencyEscapeGoal, NAV_REASONS } from './nav-guard.js';
import { planAccessRoute, validateRoutePlan } from './route-planner.js';
import { executeRoutePlan } from './route-executor.js';
import {
  DEFAULT_PATHFINDER_CONFIG,
  blockKey,
  goalIsSatisfied,
  isHostileEntity,
  planUnifiedPath,
} from './unified-pathfinder.js';
import { eyeDistanceToBlock, normalizeBlockPos, playerOverlapsFootprint } from './placement-geometry.js';
import { clampInt, readBackendState, sleep } from './util.js';

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function floorPosition(pos) {
  if (!pos || finite(pos.x) === null || finite(pos.y) === null || finite(pos.z) === null) return null;
  return { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
}

// The collision surface of paths and farmland can be a fraction below
// the grid top. Use the cell above it for planning, without changing the
// backend's reported coordinates or rounding airborne motion.
function gridState(state) {
  const p = state?.position;
  if (!p || !state.onGround || state.inWater || state.inLava) return state;
  const top = Math.ceil(p.y);
  if (top === p.y || top - p.y > 0.125) return state;
  return { ...state, position: { ...p, y: top }, observedPosition: p };
}

function horizontalDistance(a, b) {
  return Math.hypot(Number(a.x) - Number(b.x), Number(a.z) - Number(b.z));
}

function positionSatisfies(position, goal) {
  if (!position || !goal) return false;
  if (goal.requiredY != null && Math.abs(position.y - goal.requiredY) > goal.verticalTolerance) return false;
  if (Array.isArray(goal.avoidPositions) && goal.avoidPositions.length && playerOverlapsFootprint(position, goal.avoidPositions)) {
    return false;
  }
  if (Number.isFinite(Number(goal.maxReach)) && Number(goal.maxReach) > 0 && finite(goal.x) !== null && finite(goal.y) !== null && finite(goal.z) !== null) {
    if (eyeDistanceToBlock(position, goal) > Number(goal.maxReach)) return false;
  }
  const range = Math.max(0, Number(goal.range ?? (goal.kind === 'near' ? 1 : 0)) || 0);
  if (goal.kind === 'block') return goalIsSatisfied(position, goal);
  if (goal.kind === 'y') return Math.abs(Number(position.y) - Number(goal.y)) <= range + 0.35;
  if (goal.kind === 'follow') return horizontalDistance(position, goal) <= range;
  if (goal.kind === 'xz') return Math.hypot(Number(position.x) - Number(goal.x), Number(position.z) - Number(goal.z)) <= range + 0.45;
  if (goal.kind === 'flee') return Math.hypot(Number(position.x) - Number(goal.x), Number(position.z) - Number(goal.z)) >= Math.max(1, Number(goal.distance || range || 8));
  return Math.hypot(Number(position.x) - Number(goal.x), Number(position.y) - Number(goal.y), Number(position.z) - Number(goal.z)) <= range + 0.55;
}

function goalPoint(goal, current) {
  return {
    x: finite(goal.x) ?? current.x,
    y: finite(goal.y) ?? current.y,
    z: finite(goal.z) ?? current.z,
  };
}

function yawForDirection(dx, dz) {
  return Math.atan2(-dx, dz) * 180 / Math.PI;
}

function matchEntity(entities, args) {
  const name = String(args.target || args.player || args.username || args.name || args.entity || args.type || '').toLowerCase();
  if (!name && args.entityId == null) throw new AgentError(CODES.INVALID_ARGS, 'Provide target, player, entityId or type');
  return entities.filter((e) => e.position && (args.entityId != null
    ? Number(e.id ?? e.entityId) === Number(args.entityId)
    : [e.username, e.name, e.displayName, e.type].some((value) => String(value || '').toLowerCase() === name)))
    .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))[0];
}

export class UnifiedNavigator {
  constructor({ backend, logger = null, config = {}, onTaskFinished = null } = {}) {
    this.backend = backend;
    this.logger = logger;
    this.store = new NavigationTasks(backend, onTaskFinished);
    const nav = config.navigation || {};
    this.guard = nav.guard || {};
    this.config = createNavConfig({ ...this.guard, ...nav });
    this.pathConfig = { ...DEFAULT_PATHFINDER_CONFIG, ...nav.pathfinder };
    this.worldMemory = backend.worldMemory;
    this.hazardMemory = backend.hazardMemory;
    this.worldMemoryScope = backend._worldMemoryScope;
    this.lastPlan = null;
    this.visibleHazards = [];
  }

  get active() { return this.store.active; }

  _record(event, details = {}) {
    if (this.active && (!details.taskId || this.active.taskId === details.taskId)) {
      this.store.addEvent(this.active, event, event, details);
    }
  }

  getConfig() {
    return {
      ok: true,
      engine: NAV_ENGINE,
      config: { ...this.config },
      planner: { ...this.pathConfig },
      active: this.active ? { taskId: this.active.taskId, type: this.active.type, startedAt: this.active.startedAt } : null,
    };
  }

  async setConfig(patch = {}) {
    const merged = mergeNavConfig(this.config, patch);
    this.config = merged.config;
    this.pathConfig = { ...this.pathConfig, ...(patch.pathfinder || {}) };
    this._record('config', { changed: merged.changed });
    return { ...this.getConfig(), changed: merged.changed };
  }

  _checkCancelled(task) {
    if (task.state !== 'running') throw new AgentError(CODES.CANCELLED, 'Navigation task ended', { taskId: task.taskId });
    if (Date.now() >= task._deadline) throw new AgentError(CODES.TIMEOUT, 'Navigation timed out');
  }

  async _checkpoint(task) {
    // Local block reads often resolve synchronously. Yield to the socket and
    // timers even when hundreds of candidates are rejected without any I/O.
    if (Date.now() >= (task._yieldAt || 0)) {
      task._yieldAt = Date.now() + 16;
      await new Promise(resolve => setImmediate(resolve));
    }
    while (task._paused && task.state === 'running') await task._paused;
    this._checkCancelled(task);
  }

  async _control(task, method, args) {
    await this._checkpoint(task);
    this._checkCancelled(task);
    try {
      task._control = Promise.resolve(this.backend[method](args));
      const result = await task._control;
      this._checkCancelled(task);
      return result;
    } finally {
      task._control = null;
    }
  }

  _protected(pos) {
    if (!this.worldMemory) return false;
    const scope = this._routeScope();
    return (this.config.protectBuilds && this.worldMemory.isProtectedFromMining?.({
      scope, pos, defaultMargin: this.config.buildProtectionMargin,
    })?.protected) || (this.config.protectRoutes && this.worldMemory.isProtectedByRoute?.({ scope, pos })?.protected) || false;
  }

  findHazardNear(position) {
    if (!position) return null;
    const risk = this.hazardMemory?.findRiskNear?.(position, { scope: this._routeScope() });
    if (risk) return { name: risk.sourceName, pos: risk.position, remembered: true };
    return this.visibleHazards?.find(({ pos }) => horizontalDistance(pos, position) <= 1 && Math.abs(pos.y - position.y) <= 1) || null;
  }

  findHazardFieldNear(position, radius = 8) {
    if (!position) return null;
    const nearby = this.visibleHazards?.filter(({ pos }) => horizontalDistance(pos, position) <= radius && Math.abs(pos.y - position.y) <= 3);
    if (!nearby || nearby.length < 3) return null;
    const center = { x: 0, y: 0, z: 0 };
    for (const { pos } of nearby) for (const key of Object.keys(center)) center[key] += pos[key] / nearby.length;
    return { center, count: nearby.length, blocks: nearby.slice(0, 12) };
  }

  async _state() {
    const state = await this.backend.state();
    if (state?.inWorld === false || (!state?.inWorld && !state?.connected)) throw new AgentError(CODES.NOT_IN_WORLD, 'Player is not in a world');
    if (!state?.position) throw new AgentError(CODES.NOT_IN_WORLD, 'World state has no player position');
    const dimension = state.game?.dimension || state.dimension;
    if (this.dimension !== dimension) this.visibleHazards = [];
    this.dimension = dimension;
    return gridState(state);
  }

  async _nearbyEntities(radius = 18) {
    try {
      const observed = await this.backend.observe({ radius: 2, entityRadius: radius, includeBlocks: false, includeEntities: true, includeInventory: false, chatLimit: 0 });
      return observed?.nearbyEntities?.entities || observed?.entities || [];
    } catch (error) {
      this.logger?.debug?.('custom navigator entity observation failed', { error: error.message });
      return [];
    }
  }

  async _readBlocksAt(positions) {
    if (!positions.length) return [];
    const result = await this.backend.blocksAt({ positions });
    return Array.isArray(result) ? result : (result?.blocks || []);
  }

  _regionBounds(start, target, radius = null, terrain = false) {
    let padding = radius == null ? clampInt(this.pathConfig.regionPadding, 1, 8, 4) : clampInt(radius, 4, 24, 16);
    const maxBlocks = clampInt(this.pathConfig.regionMaxBlocks, 2000, 32000, 28000);
    const yRadius = Math.max(4, Math.min(8, this.config.maxFallHeight + 3));
    const horizontal = Math.max(Math.abs(target.x - start.x), Math.abs(target.z - start.z));
    const height = terrain ? Math.max(yRadius, Math.min(14, horizontal + 2,
      Math.floor(14000 / ((Math.abs(target.x - start.x) + 3) * (Math.abs(target.z - start.z) + 3))) - 1)) : yRadius;
    const make = (pad) => ({
      minX: Math.min(start.x, target.x) - pad,
      maxX: Math.max(start.x, target.x) + pad,
      minY: Math.min(start.y, target.y) - height,
      maxY: Math.max(start.y, target.y) + (terrain ? height : Math.min(5, yRadius)),
      minZ: Math.min(start.z, target.z) - pad,
      maxZ: Math.max(start.z, target.z) + pad,
    });
    let bounds = make(padding);
    const volume = (b) => (b.maxX - b.minX + 1) * (b.maxY - b.minY + 1) * (b.maxZ - b.minZ + 1);
    while (volume(bounds) > maxBlocks && padding > 1) bounds = make(--padding);
    if (volume(bounds) > 32000) {
      throw new AgentError(CODES.INVALID_ARGS, 'Navigation region is too large. Reduce the segment length or vertical distance.', { bounds, volume: volume(bounds) });
    }
    return bounds;
  }

  async _readRegion(start, target, radius, terrain) {
    const bounds = this._regionBounds(start, target, radius, terrain);
    if (typeof this.backend.blocksBox === 'function') {
      const result = await this.backend.blocksBox(bounds);
      return { bounds, blocks: result?.blocks || [] };
    }
    const positions = [];
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      for (let y = bounds.minY; y <= bounds.maxY; y++) {
        for (let z = bounds.minZ; z <= bounds.maxZ; z++) positions.push({ x, y, z });
      }
    }
    const blocks = [];
    for (let i = 0; i < positions.length; i += 800) {
      blocks.push(...await this._readBlocksAt(positions.slice(i, i + 800)));
    }
    return { bounds, blocks };
  }

  _dangerGuard(goal = null) {
    return guardForGoal(goal, {
      ...this.guard,
      dangerHealth: this.config.dangerHealth,
      avoidWater: this.config.avoidHazards,
    });
  }

  _moveArgs(goal, args) {
    return isEmergencyEscapeGoal(goal) ? { ...args, emergencyEscape: true } : args;
  }

  async _safety(state, nearbyBlocks = null, goal = null) {
    let feetBlock = null;
    let headBlock = null;
    if (nearbyBlocks?.length) {
      const pos = floorPosition(state.position);
      feetBlock = nearbyBlocks.find((b) => b.x === pos.x && b.y === pos.y && b.z === pos.z)?.name || null;
      headBlock = nearbyBlocks.find((b) => b.x === pos.x && b.y === pos.y + 1 && b.z === pos.z)?.name || null;
    } else if (state.position && typeof this.backend.blocksAt === 'function') {
      try {
        const pos = floorPosition(state.position);
        const read = await this._readBlocksAt([{ x: pos.x, y: pos.y, z: pos.z }, { x: pos.x, y: pos.y + 1, z: pos.z }]);
        feetBlock = read.find((b) => b.y === pos.y)?.name || null;
        headBlock = read.find((b) => b.y === pos.y + 1)?.name || null;
      } catch {
        /* State-level danger fields remain useful when a block read fails. */
      }
    }
    const danger = evaluateDanger({ ...state, feetBlock, headBlock }, this._dangerGuard(goal));
    return { danger, feetBlock, headBlock };
  }

  _normalizeGoal(args, current) {
    const rawKind = String(args.goal || args.kind || '').toLowerCase();
    const x = finite(args.x);
    const y = finite(args.y);
    const z = finite(args.z);
    const avoidPositions = Array.isArray(args.avoidPositions)
      ? args.avoidPositions.map(normalizeBlockPos).filter(Boolean)
      : [];
    const maxReach = finite(args.maxReach);
    const extra = {
      ...(avoidPositions.length ? { avoidPositions } : {}),
      ...(maxReach !== null && maxReach > 0 ? { maxReach } : {}),
    };
    if (args.requiredY != null) {
      extra.requiredY = Number(args.requiredY);
      extra.verticalTolerance = Math.max(0, finite(args.verticalTolerance) ?? 2);
    }
    if (rawKind === 'invert' || rawKind === 'flee') {
      if (x === null || z === null) throw new AgentError(CODES.INVALID_ARGS, 'Flee goals need x and z');
      return { kind: 'flee', x, z, y: current.y, distance: Math.max(1, finite(args.distance) ?? 8), ...extra };
    }
    if (rawKind === 'y' && y === null) throw new AgentError(CODES.INVALID_ARGS, 'Vertical goals need y');
    if (rawKind === 'xz' && x !== null && z !== null) return { kind: 'xz', x, z, y: current.y, range: finite(args.range) ?? 1, ...extra };
    if (rawKind === 'y' || (x === null && z === null && y !== null)) {
      return { kind: 'y', x: current.x, y, z: current.z, range: Math.max(0.5, finite(args.range) ?? 0.75), ...extra };
    }
    if (x === null || z === null) throw new AgentError(CODES.INVALID_ARGS, 'Custom navigation requires x and z coordinates, or only y for a vertical goal');
    if (rawKind === 'block' || rawKind === 'exact') {
      return { kind: 'block', x: Math.floor(x), y: Math.floor(y ?? current.y), z: Math.floor(z), range: Math.max(0, finite(args.range) ?? 0), ...extra };
    }
    if (rawKind === 'near' || y !== null) {
      return { kind: 'near', x, y: y ?? current.y, z, range: Math.max(0.35, finite(args.range) ?? 1), ...extra };
    }
    return { kind: 'xz', x, y: current.y, z, range: Math.max(0.35, finite(args.range) ?? 0.75), ...extra };
  }

  _segmentGoal(current, goal, args) {
    if (positionSatisfies(current, goal)) return goal;
    // Vertical targets have no fixed X/Z. Recenter the observation on the
    // current stand so lateral travel to a staircase never turns into a
    // horizontal command to return to the bottom of the ravine.
    if (goal.kind === 'y') return { ...goal, x: current.x, z: current.z };
    if (goal.kind === 'flee') {
      const dx = current.x - goal.x, dz = current.z - goal.z;
      const distance = Math.hypot(dx, dz);
      if (goal.distance - distance <= 12) return goal;
      return { ...goal, distance: distance + 10 };
    }
    const point = goalPoint(goal, current);
    const horizontal = horizontalDistance(current, point);
    const segmentLength = clampInt(args.progressiveStep ?? this.pathConfig.segmentLength, 4, 32, 12);
    const threshold = clampInt(args.progressiveThreshold, segmentLength, 64, segmentLength);
    if (horizontal <= threshold + 0.5) return goal;
    if (args.progressive === false) {
      try {
        this._regionBounds(floorPosition(current), floorPosition(point), null, goal.kind === 'xz');
        return goal;
      } catch (error) {
        if (error.code !== CODES.INVALID_ARGS || !error.details?.bounds) throw error;
      }
    }
    // A long direct diagonal can exceed the bounded voxel sample. Continue
    // toward the requested destination without allocating an oversized box.
    const ratio = segmentLength / horizontal;
    const x = Math.round(current.x + (point.x - current.x) * ratio);
    const z = Math.round(current.z + (point.z - current.z) * ratio);
    // A segment is a steering hint. Requiring the exact centreline makes
    // a tree or rock at an arbitrary intermediate point block long walks.
    return { kind: 'xz', x, y: current.y, z, range: Math.min(3, segmentLength * 0.25), intermediate: true };
  }

  async _planSegment(task, state, goal, args) {
    const start = floorPosition(state.position);
    const segment = this._segmentGoal(state.position, goal, args);
    const target = floorPosition(goalPoint(segment, start));
    if (segment.kind === 'flee') {
      const dx = start.x - target.x, dz = start.z - target.z;
      const scale = Math.min(12, segment.distance) / (Math.hypot(dx, dz) || 1);
      target.x = start.x + Math.round(dx * scale);
      target.z = start.z + Math.round((dz || (!dx ? 1 : 0)) * scale);
    }
    // XZ has no requested height. Allow a hillside to rise or descend
    // farther than a single step instead of clipping off its top.
    const region = await this._readRegion(start, target, segment.kind === 'y' ? args.radius ?? 18 : null, segment.kind === 'xz');
    const entities = await this._nearbyEntities();
    this._checkCancelled(task);
    this.visibleHazards = region.blocks.filter((b) => isHazardBlockName(b)).map(({ x, y, z, name }) => ({ pos: { x, y, z }, name }));
    const riskCache = new Map();
    const protection = new Map();
    const plannerConfig = {
      ...DEFAULT_PATHFINDER_CONFIG,
      ...this.pathConfig,
      ...this.config,
      survey: task.type === 'survey' || segment.kind === 'y' || segment.intermediate === true,
      // A drop of two blocks is safe on landing but may strand a scout.
      maxFallHeight: task.type === 'survey' || args.reversible === true ? 1 : this.config.maxFallHeight,
      avoidHostileMobs: this.config.avoidHostileMobs && goal.kind !== 'flee',
      allowBreak: this.config.allowBreak && args.allowBreak !== false,
      allowPlace: this.config.allowPlace && args.allowPlace !== false,
      scaffold: null,
      isProtected: (pos) => {
        const k = blockKey(pos.x, pos.y, pos.z);
        if (!protection.has(k)) protection.set(k, this._protected(pos));
        return protection.get(k);
      },
      isRisky: this.config.avoidHazards && this.hazardMemory && goal.kind !== 'flee' ? (pos) => {
        const key = blockKey(pos.x, pos.y, pos.z);
        if (!riskCache.has(key)) riskCache.set(key, !!this.hazardMemory.findRiskNear?.(pos, { scope: this._routeScope() }));
        return riskCache.get(key);
      } : null,
      maxExpansions: this.pathConfig.maxExpansions ?? 18000,
      timeBudgetMs: this.pathConfig.timeBudgetMs ?? 1200,
    };
    const plan = () => planUnifiedPath({
      start,
      goal: segment,
      blocks: region.blocks,
      entities,
      config: plannerConfig,
      bounds: region.bounds,
      blockedNodes: task._blockedNodes,
    });
    let result = plan();
    if (!result.ok && plannerConfig.allowPlace && this.backend.inventory && this.backend.equip) {
      const inventory = await this.backend.inventory();
      const materials = inventory.items || Object.entries(inventory.counts || {}).map(([name, count]) => ({ name, count }));
      plannerConfig.scaffold = materials.find((item) => item.count > 0 && isSafeBuildingBlockItem(item))?.name;
      if (plannerConfig.scaffold) result = plan();
    }
    this._checkCancelled(task);
    task.replans++;
    task.progress = { ...task.progress, position: state.position, moves: task.moves, replans: task.replans,
      path: { status: result.reason, length: result.path?.length || 0,
        next: result.path?.slice(1, 33).map(({ x, y, z }) => ({ x, y, z })) || [] } };
    this.lastPlan = { at: new Date().toISOString(), taskId: task.taskId, goal: segment, result: { ...result, path: undefined } };
    this._record('plan', { taskId: task.taskId, result: result.ok ? 'found' : result.reason, expanded: result.expanded, sampled: result.sampled, pathLength: result.path?.length || 0 });
    return { result, segment, entities };
  }

  // A voxel stand is only meaningful after the movement packet settles.
  // A jump can be at the correct Y while its feet are still over air.
  async _groundedState(task, state) {
    for (let tick = 0; tick < 12 && state.onGround === false; tick++) {
      if (state.inWater || state.inLava || state.dead || state.flying) break;
      await sleep(50);
      await this._checkpoint(task);
      state = await this._state();
    }
    return state;
  }

  // The player's 0.6-block footprint can still rest on the old edge even
  // after the centre has crossed into the next column. Wait for physics
  // before sampling a new A* start, then finish only a verified single drop.
  async _settleDescent(task, next, initial, goal = null) {
    let state = initial;
    if (state.onGround === undefined) return state;
    for (let pulse = 0; pulse <= 1; pulse++) {
      state = await this._groundedState(task, state);
      const p = state.position;
      if (pulse || !state.onGround || !p || Math.floor(p.y) !== next.y + 1
        || Math.floor(p.x) !== next.x || Math.floor(p.z) !== next.z) return state;
      const dx = next.x + 0.5 - p.x, dz = next.z + 0.5 - p.z;
      if (Math.max(Math.abs(dx), Math.abs(dz)) < 0.2) return state;
      const cells = await this._readBlocksAt([-1, 0, 1, 2].map(dy => ({ x: next.x, y: next.y + dy, z: next.z })));
      if (cells.length !== 4 || cells.some(b => !b?.name || b.known === false || b.unknown || b.missing
        || b.loaded === false || isHazardBlockName(b, { includeWater: true }))) return state;
      if (!isSolidSupportBlock(cells[0]) || !cells.slice(1).every(b => b.isAir === true)) return state;
      if ((await this._safety(state, null, goal)).danger) return state;
      await this._control(task, 'look', { yaw: yawForDirection(dx, dz), pitch: 0 });
      const moved = await this._control(task, 'move', this._moveArgs(goal, { signal: task._abort.signal, forward: 1, durationMs: 100 }));
      if (moved?.ok === false) return moved.state || state;
      task.moves++;
      await sleep(150);
      state = await this._state();
    }
    return state;
  }

  // A grounded player's centre can be over air while the back edge of
  // their bounding box still touches a full block. Move toward that support
  // once, never toward an unverified neighbour or down an unknown drop.
  async _recoverLedge(task, state, goal = null) {
    const p = state.position;
    if (!state.onGround || !p || Math.abs(p.y - Math.round(p.y)) > 0.001) return false;
    const origin = floorPosition(p);
    const candidates = [];
    for (const [dx, dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]) {
      const x = origin.x + dx, z = origin.z + dz;
      const distance = Math.hypot(x + 0.5 - p.x, z + 0.5 - p.z);
      if (Math.abs(x + 0.5 - p.x) < 0.8 && Math.abs(z + 0.5 - p.z) < 0.8) {
        candidates.push({ x, y: origin.y, z, distance });
      }
    }
    if (!candidates.length) return false;
    const positions = [origin, ...candidates].flatMap(({x,y,z}) => [-1,0,1].map(d => ({x,y:y+d,z})));
    const cells = await this._readBlocksAt(positions);
    const lookup = (pos, dy) => cells.find(b => b.x === pos.x && b.z === pos.z && b.y === pos.y + dy);
    const safe = b => b?.name && !b.unknown && !b.missing && b.known !== false && b.loaded !== false &&
      !isHazardBlockName(b, { includeWater: true, includeTnt: true });
    const clear = b => safe(b) && (b.isAir || b.solid === false);
    const below = lookup(origin, -1);
    // The body may still be entirely out of water at an ice edge. Permit
    // only a crouched retreat onto the verified dry block under the heels.
    const overWater = below?.name === 'water' && below.known !== false && !below.unknown &&
      below.loaded !== false && !below.missing && !state.inWater;
    if (!(clear(below) || overWater) || !clear(lookup(origin, 0)) || !clear(lookup(origin, 1))) return false;
    const target = candidates.sort((a,b) => a.distance - b.distance).find(c => {
      const floor = lookup(c, -1);
      if (c.x !== origin.x && c.z !== origin.z) {
        // A corner may be the only remaining support. Both side columns
        // must be open before sliding diagonally back onto it.
        const sides = [{ ...c, x: origin.x }, { ...c, z: origin.z }];
        if (!sides.every(side => clear(lookup(side, 0)) && clear(lookup(side, 1)))) return false;
      }
      return safe(floor) && isSolidSupportBlock(floor) && clear(lookup(c, 0)) && clear(lookup(c, 1))
        && !this.findHazardNear(c);
    });
    if (!target) return false;
    await this._control(task, 'look', { yaw: yawForDirection(target.x + 0.5 - p.x, target.z + 0.5 - p.z), pitch: 0 });
    const step = await this._control(task, 'move', this._moveArgs(goal, { signal: task._abort.signal, forward: 1,
      sneak: true, durationMs: target.distance > 0.8 ? 440 : 320 }));
    task.moves++;
    if (step?.ok === false) return false;
    await sleep(150);
    const end = await this._state();
    const cell = floorPosition(end.position);
    return end.onGround && cell.x === target.x && cell.y === target.y && cell.z === target.z;
  }

  async _centerStand(task, state, tolerance = 0.19, goal = null) {
    const cell = floorPosition(state.position);
    const [support] = await this._readBlocksAt([{ ...cell, y: cell.y - 1 }]);
    if (!isSolidSupportBlock(support) || support.known === false || support.unknown) return false;
    for (let i = 0; i < 3; i++) {
      const p = state.position;
      const dx = cell.x + 0.5 - p.x, dz = cell.z + 0.5 - p.z;
      if (Math.max(Math.abs(dx), Math.abs(dz)) <= tolerance) return true;
      if (!state.onGround || blockKey(p.x,p.y,p.z) !== blockKey(cell.x,cell.y,cell.z) || (await this._safety(state, null, goal)).danger) return false;
      await this._control(task, 'look', { yaw: yawForDirection(dx, dz), pitch: 0 });
      const moved = await this._control(task, 'move', this._moveArgs(goal, { signal: task._abort.signal, forward: 1, sneak: true,
        durationMs: Math.min(280, Math.max(100, Math.hypot(dx, dz) * 660)) }));
      if (moved?.ok === false) return false;
      task.moves++;
      await sleep(150);
      state = await this._state();
    }
    const p = state.position;
    return state.onGround && Math.max(Math.abs(cell.x + 0.5 - p.x), Math.abs(cell.z + 0.5 - p.z)) <= tolerance;
  }

  async _moveOne(task, from, next, args = {}, position = null, goal = null) {
    const dx = next.x - from.x;
    const dz = next.z - from.z;
    if (Math.abs(dx) + Math.abs(dz) !== 1) return { ok: false, reason: 'INVALID_STEP' };
    // Cardinal movement preserves lateral error forever. If the player's
    // width would clip a door jamb, steer inward along the validated edge.
    let yaw = yawForDirection(dx, dz);
    if (position && next.y > from.y) {
      const lateral = dx ? position.z - from.z - 0.5 : position.x - from.x - 0.5;
      if (Math.abs(lateral) > 0.21) await this._centerStand(task, await this._state(), 0.19, goal);
    }
    if (position && next.y === from.y) {
      const offset = dx ? position.z - from.z - 0.5 : position.x - from.x - 0.5;
      if (Math.abs(offset) > 0.18) yaw = yawForDirection(next.x + 0.5 - position.x, next.z + 0.5 - position.z);
    }
    await this._control(task, 'look', { yaw, pitch: 0 });
    const durationMs = clampInt(args.stepMs, 80, 800, next.y > from.y ? 300 : 190);
    const moved = await this._control(task, 'move', this._moveArgs(goal, {
      signal: task._abort.signal,
      forward: 1,
      jump: next.y > from.y,
      sprint: args.sprint === true && this.config.allowSprint !== false,
      durationMs,
    }));
    task.moves++;
    if (moved?.ok === false) return { ok: false, reason: moved.reason || NAV_REASONS.STUCK, state: moved.state || null, moved };
    let state = moved?.state?.position ? gridState(moved.state) : await this._state();
    state = next.y < from.y ? await this._settleDescent(task, next, state, goal) : await this._groundedState(task, state);
    if (next.y > from.y && state.onGround && floorPosition(state.position)?.y === next.y) {
      // Jumping up can land just the front edge of the hitbox on the tread.
      // Complete the validated forward step before turning or replanning.
      const feet = floorPosition(state.position);
      if (feet.x === from.x && feet.z === from.z) {
        const support = (await this._readBlocksAt([{ x: next.x, y: next.y - 1, z: next.z }]))[0];
        if (isSolidSupportBlock(support) && !(await this._safety(state, null, goal)).danger) {
          await this._control(task, 'move', this._moveArgs(goal, { signal: task._abort.signal, forward: 1, durationMs: 100 }));
          task.moves++;
          await sleep(100);
          state = await this._groundedState(task, await this._state());
        }
      }
    }
    const danger = evaluateDanger(state, this._dangerGuard(goal));
    if (danger) return { ok: false, reason: danger.reason, message: danger.message, state };
    task.progress = { ...task.progress, moves: task.moves, position: state.position, health: state.health };
    return { ok: true, state, moved };
  }

  async _executePath(task, path, goal, args) {
    const maxNodes = clampInt(args.nodesPerPlan, 1, 8, 3);
    let currentState = await this._state();
    for (let index = 1; index < path.length && index <= maxNodes; index++) {
      await this._checkpoint(task);
      const safety = await this._safety(currentState, null, goal);
      if (safety.danger) return { ok: false, reason: safety.danger.reason, message: safety.danger.message, state: currentState };
      const prevPos = currentState.position ? { x: Number(currentState.position.x), y: Number(currentState.position.y), z: Number(currentState.position.z) } : null;
      const from = floorPosition(currentState.position);
      const next = path[index];
      const expectedFrom = path[index - 1];
      if (!expectedFrom || from.x !== expectedFrom.x || from.y !== expectedFrom.y || from.z !== expectedFrom.z) {
        return { ok: true, arrived: positionSatisfies(currentState.position, goal), state: currentState, actual: from, replanned: true };
      }
      const place = next.edge?.place;
      if (place) {
        if (this._protected(place) || args.allowPlace === false || !this.config.allowPlace) return { ok: false, reason: 'PLACEMENT_DISABLED' };
        const { item, ...pos } = place;
        await this._control(task, 'equip', { item, destination: 'hand' });
        const placed = await this._control(task, 'interact', { action: 'place_block', ...pos });
        const [support] = await this._readBlocksAt([pos]);
        if (placed.placed === false || !isSolidSupportBlock(support)) return { ok: false, reason: 'SCAFFOLD_UNVERIFIED' };
        task.progress = { ...task.progress, placed: (task.progress.placed || 0) + 1 };
      }
      for (const block of next.edge?.breakPositions || []) {
        if (!this.config.allowBreak || args.allowBreak === false) return { ok: false, reason: 'PROTECTED_BLOCK' };
        const dig = await digBlock(this, task, block);
        if (dig?.ok === false || dig?.broken === false) return { ok: false, reason: NAV_REASONS.NO_PATH, message: 'Could not clear ' + block.name + ' at ' + block.x + ',' + block.y + ',' + block.z, details: dig, state: currentState };
        task.progress = { ...task.progress, blocksDugForPath: (task.progress.blocksDugForPath || 0) + 1 };
      }
      const step = await this._moveOne(task, from, next, args, prevPos, goal);
      if (!step.ok) {
        if (step.reason === NAV_REASONS.STUCK) {
          task.failedMoves++;
          task._blockedNodes.add(blockKey(next.x, next.y, next.z));
        }
        return step;
      }
      currentState = step.state;
      const actual = floorPosition(currentState.position);
      if (positionSatisfies(currentState.position, goal)) return { ok: true, arrived: true, state: currentState, actual };
      const refPos = prevPos || from;
      const movedDistance = Math.hypot(currentState.position.x - refPos.x, currentState.position.z - refPos.z);
      if (!actual || movedDistance < 0.08) {
        task.failedMoves++;
        task._blockedNodes.add(blockKey(next.x, next.y, next.z));
        this._record('stuck', { taskId: task.taskId, from, next, failedMoves: task.failedMoves });
        return { ok: false, reason: NAV_REASONS.STUCK, state: currentState, next };
      }
    }
    return { ok: true, arrived: positionSatisfies(currentState.position, goal), state: currentState, actual: floorPosition(currentState.position) };
  }

  async _runToGoal(task, goal, args = {}) {
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 180000);
    const deadline = Math.min(task._deadline, Date.now() + timeoutMs);
    let lastFailure = null;
    let lastProgress = null;
    let resampledAtMove = -1;
    const recoveredEdges = new Set();
    const stuckMs = clampInt(args.stuckMs, 2000, 300000, this.config.stuckMs);
    while (Date.now() < deadline) {
      await this._checkpoint(task);
      const state = await this._groundedState(task, await this._state());
      const safety = await this._safety(state, null, goal);
      if (safety.danger) {
        return { ok: false, reason: safety.danger.reason, message: safety.danger.message, state, engine: NAV_ENGINE, taskId: task.taskId };
      }
      if (positionSatisfies(state.position, goal) || (goalIsSatisfied(state.position, goal)
        && !playerOverlapsFootprint(state.position, goal.avoidPositions || []))) {
        return { ok: true, arrived: true, reason: NAV_REASONS.ARRIVED, position: state.position, state, taskId: task.taskId, engine: NAV_ENGINE, replans: task.replans, moves: task.moves };
      }
      const cell = blockKey(state.position.x, state.position.y, state.position.z);
      if (lastProgress?.cell !== cell) {
        lastProgress = { cell, moves: task.moves, at: Date.now() };
      } else if (Date.now() - lastProgress.at >= stuckMs) {
        return { ok: false, reason: NAV_REASONS.STUCK, state, message: 'Repeated movement failed to leave the current cell' };
      }
      const planned = await this._planSegment(task, state, goal, args);
      if (!planned.result.ok) {
        lastFailure = planned.result;
        if (planned.result.reason === 'START_BLOCKED' && resampledAtMove !== task.moves) {
          // The centre may be on the previous side of the grid boundary for
          // several ticks after landing. Never invent a floor in the planner.
          resampledAtMove = task.moves;
          await sleep(220);
          continue;
        }
        if (planned.result.reason === 'START_BLOCKED' && !recoveredEdges.has(cell)) {
          recoveredEdges.add(cell);
          if (await this._recoverLedge(task, state, goal)) continue;
        }
        if (planned.result.reason === 'TIME_BUDGET' || planned.result.reason === 'EXPANSION_LIMIT') {
          await sleep(20);
          continue;
        }
        return { ok: false, reason: NAV_REASONS.NO_PATH, plannerReason: planned.result.reason, message: 'Project-owned planner could not find a safe path in the sampled region', closest: planned.result.closest, state, taskId: task.taskId, engine: NAV_ENGINE, replans: task.replans };
      }
      if (planned.result.path.length <= 1) {
        lastFailure = { reason: 'EMPTY_PATH' };
        await sleep(50);
        continue;
      }
      const executed = await this._executePath(task, planned.result.path, goal, args);
      if (!executed.ok && executed.reason !== NAV_REASONS.STUCK) return { ...executed, taskId: task.taskId, engine: NAV_ENGINE, replans: task.replans, moves: task.moves };
      if (executed.ok && executed.arrived) {
        return { ok: true, arrived: true, reason: NAV_REASONS.ARRIVED, position: executed.state.position, state: executed.state, taskId: task.taskId, engine: NAV_ENGINE, replans: task.replans, moves: task.moves };
      }
      if (task.failedMoves > Math.max(2, this.config.maxStuckRecoveries + 1)) {
        return { ok: false, reason: NAV_REASONS.STUCK, message: 'Repeated short-step movement made no progress', state: executed.state, taskId: task.taskId, engine: NAV_ENGINE, replans: task.replans, moves: task.moves };
      }
    }
    const state = await this._state().catch(() => null);
    return { ok: false, reason: NAV_REASONS.TIMEOUT, message: 'Custom navigation timed out', state, lastFailure, taskId: task.taskId, engine: NAV_ENGINE, replans: task.replans, moves: task.moves };
  }

  /* --------------------------- structured routes ------------------------- */

  _routeScope() {
    if (typeof this.worldMemoryScope === 'function') {
      try { return this.worldMemoryScope(); } catch {}
    }
    return {
      serverKey: this.backend?.host ? `${this.backend.host}:${this.backend.port || 25565}` : 'local',
      dimension: this.dimension || 'overworld',
    };
  }

  _routePlanOptions(entrance, target, extra = {}) {
    const learning = this.backend.taskLearning;
    const scope = this._routeScope();
    const family = target ? 'access' : 'descent';
    return {
      entrance,
      target,
      chooseShape: learning && ((shapes) => learning.choose(scope, 'route', family, shapes)),
      task: extra.task,
      shape: extra.shape || this.config?.routeShape || 'auto',
      width: extra.width ?? this.config?.routeWidth ?? 1,
      headroom: extra.headroom ?? this.config?.routeHeadroom ?? 3,
      maxDepth: 64,
      maxDrift: extra.maxDrift ?? Math.max(32, this.config?.routeSearchRadius ?? 24),
      targetMode: extra.targetMode || 'adjacent',
      // An automatic server-side multi-break can remove adjacent ore even
      // with local stance assistance off. Don't use that material as a floor.
      harvestMaterial: target?.name && this.backend.serverMods?.harvestHelper?.(target.name) ? target.name : null,
      ...(extra.depth !== undefined ? { depth: extra.depth } : {}),
      ...(extra.direction ? { direction: extra.direction } : {}),
      protectStructures: this.config?.protectBuilds !== false,
      avoidHazards: this.config?.avoidHazards !== false,
      isProtected: (pos) => this._protected(pos),
    };
  }

  async _planRouteWithBackend(options = {}) {
    const cache = new Map();
    const protection = new Map();
    const isProtected = pos => {
      const k = blockKey(pos.x, pos.y, pos.z);
      if (!protection.has(k)) protection.set(k, Boolean(options.isProtected?.(pos)));
      return protection.get(k);
    };
    let last = null;
    const key = (x, y, z) => `${x},${y},${z}`;
    for (let round = 0; round < 90; round++) {
      if (options.task) await this._checkpoint(options.task);
      const missing = new Map();
      const blockAt = (x, y, z) => {
        const k = key(x, y, z);
        if (cache.has(k)) return cache.get(k);
        missing.set(k, { x, y, z });
        return null;
      };
      last = planAccessRoute({ ...options, blockAt, isProtected });
      if (last.ok) return last;
      if (!missing.size) return last;
      // Fetch nearby clearance, floor and drift cells together. Re-planning
      // after each individual unknown block multiplies work for deep routes.
      const seeds = [...missing.values()];
      if (this.backend.bot && seeds.length <= 64) {
        for (const pos of seeds) {
          for (let dy = -1; dy <= 3; dy++) {
            for (const [dx, dz] of [[0,0], [1,0], [-1,0], [0,1], [0,-1]]) {
              const x = pos.x + dx, y = pos.y + dy, z = pos.z + dz;
              const k = key(x, y, z);
              if (!cache.has(k)) missing.set(k, { x, y, z });
            }
          }
        }
      }
      const positions = [...missing.values()];
      const fetched = [];
      for (let i = 0; i < positions.length; i += 512) {
        const res = await this.backend.blocksAt({ positions: positions.slice(i, i + 512) }).catch(() => ({ blocks: [] }));
        for (const block of res?.blocks || []) if (block && Number.isFinite(Number(block.x))) fetched.push(block);
      }
      let added = 0;
      for (const block of fetched) {
        const k = key(block.x, block.y, block.z);
        if (!cache.has(k)) added++;
        cache.set(k, block);
      }
      for (const pos of positions) {
        const k = key(pos.x, pos.y, pos.z);
        if (!cache.has(k)) cache.set(k, null);
      }
      if (!added) return last;
    }
    return last || { ok: false, reason: 'NO_SAFE_ROUTE', rejections: [] };
  }

  _persistRoute(plan, purpose = 'access') {
    if (!plan?.ok) return plan;
    const record = {
      ...plan,
      id: plan.id || `route-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      purpose,
      status: plan.status || 'planned',
      completedSteps: Number(plan.completedSteps) || 0,
      createdAt: plan.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    // Access candidates are speculative until the first verified step.
    if (purpose === 'mine_access' && !record.completedSteps) return record;
    try {
      this.worldMemory?.rememberRoute?.({ scope: this._routeScope(), route: record });
    } catch (e) {
      this.logger?.warn?.('route memory write failed', { error: e.message });
    }
    return record;
  }

  _routeSummary(route, result = null, reused = false) {
    if (!route) return null;
    return {
      id: route.id || null,
      shape: route.shape || null,
      ...(route.strategyDecision && { strategyDecision: route.strategyDecision }),
      entrance: route.entrance || null,
      exit: route.exit || null,
      targetLevel: route.targetLevel ?? null,
      ...(route.workface?.target && {
        workface: route.workface,
        targetMode: blockKey(route.exit.x, route.exit.y, route.exit.z) === blockKey(route.workface.target.x, route.workface.target.y, route.workface.target.z) ? 'stand' : 'adjacent',
      }),
      steps: route.steps?.length || 0,
      completed: result?.completed ?? route.completedSteps ?? route.steps?.length ?? 0,
      reused,
      status: !result ? (route.status || 'planned') : result.ok ? 'complete' : (result.completed > 0 ? 'partial' : 'failed'),
      exitOpen: result?.ok === false ? result.exitOpen !== false : true,
      ...(route.direction ? { direction: route.direction } : {}),
    };
  }

  _routeAdapter(task) {
    const nav = this;
    return {
      async getStand() {
        const st = await nav._state();
        if (!st?.position) throw new Error('player position unavailable');
        return floorPosition(st.position);
      },
      async readBlocks(positions) {
        const res = await nav.backend.blocksAt({ positions });
        return (res?.blocks || []).map((b) => ({ ...b, x: Math.floor(b.x), y: Math.floor(b.y), z: Math.floor(b.z) }));
      },
      async dig(cell) {
        if (!nav.config.allowBreak || task.args.allowBreak === false || nav._protected(cell)) return { ok: false, reason: 'PROTECTED_BLOCK' };
        const safety = await nav._safety(await nav._state());
        if (safety.danger) return { ok: false, reason: safety.danger.reason };
        const res = await digBlock(nav, task, cell, { timeoutMs: 25000 });
        const broken = res?.broken === true || res?.ok === true && res?.broken !== false;
        if (broken) {
          task.moves = (task.moves || 0);
          task.routeDug = (task.routeDug || 0) + 1;
        }
        return { ok: broken, broken, blockBefore: res?.blockBefore || cell.expectedName, reason: res?.reason };
      },
      async walkTo(stand, ctx = {}) {
        const result = await nav._runNoDigToStand(task, stand, ctx);
        return result;
      },
      async isCancelled() {
        if (task._paused) await task._paused;
        return task.state !== 'running' || Date.now() >= task._deadline;
      },
    };
  }

  async _runNoDigToStand(task, stand, { timeoutMs = 12000, allowPlace = false } = {}) {
    const state = await this._state();
    const cur = floorPosition(state.position);
    if (cur.x === stand.x && cur.y === stand.y && cur.z === stand.z) return { ok: true, alreadyThere: true };
    if (cur.x === stand.x && cur.z === stand.z && cur.y === stand.y + 1) {
      const settled = await this._settleDescent(task, stand, state);
      const pos = floorPosition(settled.position);
      if (settled.onGround && pos.x === stand.x && pos.y === stand.y && pos.z === stand.z) return { ok: true };
    }
    const result = await this._runToGoal(task,
      { kind: 'block', x: stand.x, y: stand.y, z: stand.z, range: 0 },
      { timeoutMs, nodesPerPlan: 3, stepMs: 140, allowBreak: false, allowPlace });
    const end = floorPosition((result?.state || await this._state()).position);
    return result?.ok && end && end.x === stand.x && end.y === stand.y && end.z === stand.z
      ? { ok: true }
      : { ok: false, reason: result?.reason || 'STAND_NOT_REACHED', plannerReason: result?.plannerReason, end };
  }

  async _executeStructuredRoute(task, plan, { reused = false, startStep = 0 } = {}) {
    const family = task.args.action === 'route_resume' ? 'resume' : plan.target ? 'access' : 'descent';
    const attempt = this.backend.taskLearning?.begin(this._routeScope(), 'route', family, plan.shape,
      { taskId: task.taskId, backend: this.backend.name, decision: plan.strategyDecision });
    task._routeEpisode = attempt;
    task._routeStarted = true;
    try {
      const adapter = this._routeAdapter(task);
      const result = await executeRoutePlan({
        plan,
        adapter,
        task,
        memory: this.worldMemory || null,
        scope: this._routeScope(),
        startStep,
        onProgress: (p) => {
          task.progress = { ...task.progress, routeId: plan.id, completed: p.completed, total: plan.steps.length };
          this._record('route_tread', { taskId: task.taskId, routeId: plan.id, completed: p.completed, total: plan.steps.length });
        },
      });
      task.route = this._routeSummary(plan, result, reused);
      // A shared entrance failure across ore candidates is one observation,
      // not independent evidence against every route in the vein.
      const repeated = !result.ok && result.completed === startStep;
      const failures = task._routeFailures ??= new Set();
      const key = [plan.shape, result.reason, result.stopper?.reason, result.stopper?.plannerReason].join(':');
      const score = startStep < plan.steps.length && (!repeated || !failures.has(key));
      if (repeated) failures.add(key);
      attempt?.finish(result.ok ? 'completed' : result.completed > startStep ? 'partial' : 'failed',
        { reason: result.reason, requested: plan.steps.length - startStep, achieved: result.completed - startStep, scored: score });
      return result;
    } catch (error) {
      attempt?.finish('failed', { reason: failureReason(error) });
      throw error;
    } finally {
      task._routeEpisode = null;
    }
  }

  async _approachTargetWithRoute(task, target, args = {}, enclosed = false) {
    const state = await this._state();
    const pos = state.position;
    const reach = (p) => Math.hypot(p.x - target.x - 0.5, p.y + 1.62 - target.y - 0.5, p.z - target.z - 0.5) <= 4.4;
    if (!enclosed && reach(pos)) return { ok: true, method: 'reach' };
    // First try to reach an already open adjacent standing cell without any
    // digging.  This handles exposed surface blocks/trees without a route.
    if (!enclosed) {
      const deadline = Date.now() + clampInt(args.perBlockTimeoutMs, 2000, 30000, 8000);
      const stands = [[1, 0], [-1, 0], [0, 1], [0, -1]]
        .map(([dx, dz]) => ({ x: target.x + dx, y: target.y, z: target.z + dz }))
        .sort((a, b) => horizontalDistance(a, pos) - horizontalDistance(b, pos));
      for (const stand of stands) {
        if (Date.now() >= deadline) break;
        const retry = await this._runNoDigToStand(task, stand, {
          timeoutMs: Math.min(3500, deadline - Date.now()), allowPlace: args.allowPlace !== false,
        });
        this._checkCancelled(task);
        if (retry.ok && reach((await this._state()).position)) return { ok: true, method: 'walk' };
      }
    }
    await this._checkpoint(task);
    const current = floorPosition((await this._state()).position);
    const options = this._routePlanOptions(current, target, {
      task,
      shape: args.routeShape || args.shape || this.config?.routeShape || 'auto',
      width: args.routeWidth ?? args.width,
      headroom: this.config?.routeHeadroom,
      targetMode: 'adjacent',
    });
    if (!this.config.allowBreak || args.allowBreak === false) return { ok: false, reason: 'NO_SAFE_ROUTE' };
    const planned = await this._planRouteWithBackend(options);
    if (!planned.ok) {
      task.routeRejections = planned.rejections || [];
      return { ok: false, reason: 'NO_SAFE_ROUTE', rejections: planned.rejections || [] };
    }
    this._checkCancelled(task);
    const record = this._persistRoute(planned, 'mine_access');
    const result = await this._executeStructuredRoute(task, record);
    if (!result.ok) return { ok: false, reason: result.reason, route: record, result };
    const after = (await this._state()).position;
    if (!reach(after)) return { ok: false, reason: 'WORKFACE_NOT_IN_REACH', route: record, result };
    return { ok: true, method: 'route', route: record, result };
  }

  async goto(args = {}) {
    return this.store.run('goto', args, async (task) => {
      const state = await this._state();
      let target = args;
      if (args.block) {
        const found = await this.backend.findBlocks({ blocks: [args.block], radius: args.radius ?? 48, maxCount: 1 });
        if (!found.blocks?.length) return { ok: false, reason: NAV_REASONS.TARGET_NOT_FOUND };
        const { x, y, z } = found.blocks[0];
        target = { ...args, x, y, z, goal: 'near', range: args.range ?? 2 };
      } else if (args.target || args.player || args.username || args.type || args.entityId != null) {
        const entity = matchEntity(await this._nearbyEntities(64), args);
        if (!entity) return { ok: false, reason: NAV_REASONS.TARGET_NOT_FOUND };
        target = { ...args, ...entity.position, range: args.range ?? 2 };
      }
      task.goal = this._normalizeGoal(target, floorPosition(state.position));
      const result = await this._runToGoal(task, task.goal, target);
      if (result.ok && args.center === true) {
        const centered = await this._centerStand(task, await this._state(), 0.15, task.goal);
        const end = await this._state();
        const arrived = centered && positionSatisfies(end.position, task.goal);
        return { ...result, ok: arrived, arrived, centered, position: end.position, state: end,
          reason: arrived ? 'ARRIVED' : 'CENTER_NOT_REACHED' };
      }
      return { ...result, blocksDugForPath: task.progress.blocksDugForPath || 0, blocksPlaced: task.progress.placed || 0 };
    });
  }

  async mine(args = {}) {
    const resumed = resumeMining(args, this.store);
    const spec = miningSpec(resumed.args);
    return this.store.run('mine', resumed.args, (task) => runMining(this, task, spec, resumed.blacklist));
  }

  async follow(args = {}) {
    const stopDistance = Math.max(1, finite(args.distance ?? args.stopDistance) ?? 3);
    return this.store.run('follow', args, async (task) => {
      while (Date.now() < task._deadline) {
        await this._checkpoint(task);
        const state = await this._state();
        const { danger } = await this._safety(state);
        if (danger) return { ok: false, ...danger };
        const target = matchEntity(await this._nearbyEntities(64), args);
        if (!target) return { ok: false, reason: task.progress.following ? NAV_REASONS.TARGET_LOST : NAV_REASONS.TARGET_NOT_FOUND };
        const distance = horizontalDistance(state.position, target.position);
        task.progress = { ...task.progress, following: true, entityId: target.id, distance, position: state.position };
        if (distance <= stopDistance) {
          if (args.once) return { ok: true, arrived: true, following: true, endedBy: 'arrived', reason: NAV_REASONS.ARRIVED };
          await sleep(200);
          continue;
        }
        // A* nodes are cells, entities are continuous coordinates. Aim inside
        // the stopping radius so a near miss doesn't keep returning ARRIVED.
        task.goal = { kind: 'follow', target: target.username || target.name, x: target.position.x, y: state.position.y,
          z: target.position.z, range: Math.max(Math.SQRT1_2, stopDistance - 0.35) };
        const step = await this._runToGoal(task, task.goal, { ...args, timeoutMs: 1200 });
        if (!step.ok && ![NAV_REASONS.STUCK, NAV_REASONS.TIMEOUT].includes(step.reason)) return step;
        await sleep(50);
      }
      return { ok: !args.once, following: true, endedBy: 'timeout', reason: NAV_REASONS.TIMEOUT };
    });
  }

  async navAction(args = {}) {
    const action = String(args.action || args.mode || args.goal || '').toLowerCase();
    if (action === 'stop') return this.stop(args);
    if (action === 'goto' || action === 'move') return this.goto(args);
    if (action === 'mine') return this.mine(args);
    if (action === 'follow') return this.follow(args);
    if (action === 'pause' || action === 'resume') return this.store.pause(action === 'pause');
    if (action === 'clear_area') {
      if (!args.from || !args.to) throw new AgentError(CODES.INVALID_ARGS, 'clear_area requires from and to');
      return this.mine({ ...args, all: true, max: args.max ?? 256 });
    }
    if (action === 'tunnel') return this.store.run('mine', args, async (task) => {
      task.args = tunnelSpec(await this._state(), args);
      return runMining(this, task, miningSpec(task.args), new Set());
    });
    if (action === 'farm') return this.store.run('farm', args, (task) => runFarm(this, task));
    if (action === 'route_list') {
      const routes = this.worldMemory?.findRoutes?.({ scope: this._routeScope(), limit: clampInt(args.limit, 1, 128, 32) }) || [];
      return { ok: true, action, routes: routes.map((r) => ({ id: r.id, shape: r.shape, status: r.status, purpose: r.purpose, entrance: r.entrance, exit: r.exit, completedSteps: r.completedSteps || 0, steps: r.steps?.length || 0, targetLevel: r.targetLevel })) };
    }
    if (action === 'route_forget') {
      const routeId = args.routeId || args.id;
      if (!routeId) throw new AgentError(CODES.INVALID_ARGS, 'route_forget requires routeId');
      return { ok: true, action, ...(this.worldMemory?.forgetRoute?.({ scope: this._routeScope(), id: routeId }) || { ok: false, removed: false }) };
    }
    if (action === 'route_plan') {
      const planned = await this._planRouteAction(action, args);
      return planned.ok
        ? { ok: true, action, route: planned, validation: validateRoutePlan(planned), entrance: planned.entrance, exit: planned.exit, shape: planned.shape }
        : { ok: false, action, reason: 'NO_SAFE_ROUTE', rejections: planned.rejections || [] };
    }
    if (action === 'route_build' || action === 'staircase_mine' || action === 'route_resume') {
      return this.store.run('route_build', args, (task) => this._runRouteAction(task, action, args));
    }
    if (action === 'explore' && (args.blocks || args.block)) {
      return this.store.run('survey', { ...args, timeoutMs: args.timeoutMs ?? 90000 }, task => survey(this, task));
    }
    if (['flee', 'invert', 'surface', 'explore'].includes(action)) {
      return this.store.run('goto', { ...args, timeoutMs: args.timeoutMs ?? 30000 },
        (task) => this._directionalGoal(task, action));
    }
    throw new AgentError(CODES.INVALID_ARGS, 'Unknown navigation action "' + action + '"');
  }

  async _directionalGoal(task, action) {
    const state = await this._state();
    const p = state.position;
    const { args } = task;
    const distance = Math.max(1, finite(args.distance) ?? 12);
    const yaw = resolveHeadingYaw(args.direction, args.yaw, state.yawDeg) * Math.PI / 180;
    let target = { goal: 'xz', x: p.x - Math.sin(yaw) * distance, z: p.z + Math.cos(yaw) * distance };
    if (action === 'surface') {
      target = { goal: 'y', y: Math.max(p.y + 4, finite(args.y) ?? p.y + 12) };
    } else if (action === 'flee' || action === 'invert') {
      const threat = finite(args.x) !== null && finite(args.z) !== null ? args :
        (await this._nearbyEntities()).filter(isHostileEntity).sort((a, b) => a.distance - b.distance)[0]?.position;
      if (threat) target = { goal: 'flee', x: threat.x, z: threat.z, distance };
    }
    task.goal = this._normalizeGoal(target, floorPosition(p));
    return this._runToGoal(task, task.goal, args);
  }

  async _planRouteAction(action, args, task = null) {
    const base = floorPosition((await this._state()).position);
    const target = action === 'staircase_mine' ? null : floorPosition(args);
    if (target && args.targetMode !== 'stand' && this.backend.serverMods?.harvestHelper) {
      const [actual] = await this._readBlocksAt([target]);
      if (actual?.name) target.name = actual.name;
    }
    const shape = args.shape || args.layout || args.routeShape || (action === 'staircase_mine' ? 'ramp' : this.config.routeShape);
    const depth = finite(args.toY) !== null ? base.y - Math.floor(args.toY) : Number(args.depth ?? args.steps ?? 10);
    return this._planRouteWithBackend(this._routePlanOptions(base, target, {
      task, shape, width: args.width, headroom: args.headroom, direction: args.direction,
      targetMode: args.targetMode, maxDrift: args.maxDrift, ...(!target && { depth }),
    }));
  }

  async _runRouteAction(task, action, args) {
    if (action === 'route_resume') {
      const routeId = args.routeId || args.id;
      if (!routeId) throw new AgentError(CODES.INVALID_ARGS, 'route_resume requires routeId');
      const route = (this.worldMemory?.findRoutes?.({ scope: this._routeScope(), limit: 256 }) || []).find((r) => r.id === routeId);
      if (!route) throw new AgentError(CODES.INVALID_ARGS, `Unknown route id "${routeId}"`, { reason: 'ROUTE_NOT_FOUND' });
      if (!validateRoutePlan(route).ok) throw new AgentError(CODES.ACTION_FAILED, 'Saved route plan is structurally invalid', { reason: 'INVALID_ROUTE_PLAN' });
      const result = await this._executeStructuredRoute(task, route, { startStep: Number(route.completedSteps) || 0 });
      const summary = this._routeSummary(route, result, false);
      return result.ok
        ? { ok: true, action, routeId: route.id, shape: route.shape, stepsDone: result.completed, requestedDepth: route.depth, exitOpen: true, route: summary, taskId: task.taskId }
        : { ok: false, action, reason: result.reason || 'ROUTE_RESUME_FAILED', routeId: route.id, completed: result.completed, stepsDone: result.completed, exitOpen: true, route: summary, taskId: task.taskId };
    }
    const planned = await this._planRouteAction(action, args, task);
    if (!planned.ok) {
      this._record('route_missing', { taskId: task.taskId, reason: 'NO_SAFE_ROUTE' });
      return { ok: false, action, reason: 'NO_SAFE_ROUTE', rejections: planned.rejections || [], taskId: task.taskId };
    }
    this._checkCancelled(task);
    const record = this._persistRoute(planned, 'mine_access');
    const result = await this._executeStructuredRoute(task, record);
    const summary = this._routeSummary(record, result, false);
    task.route = summary;
    if (result.ok) {
      return { ok: true, action, routeId: record.id, shape: record.shape, direction: record.direction || null, entrance: record.entrance, exit: record.exit, stepsDone: result.completed, requestedDepth: record.depth, exitOpen: true, route: summary, taskId: task.taskId };
    }
    return { ok: false, action, reason: result.reason || 'ROUTE_BUILD_FAILED', routeId: record.id, completed: result.completed, stepsDone: result.completed, requestedDepth: record.depth, exitOpen: true, route: summary, taskId: task.taskId };
  }

  stop(args) {
    return this.store.stop(args);
  }

  async dispose() {
    this.store.closed = true;
    if (this.active) await this.stop({ cancelReason: 'Client disconnecting' });
    await this.store.draining;
  }

  async status({ taskId } = {}) {
    const task = this.store.lookup(taskId);
    const state = await readBackendState(this.backend);
    return {
      ok: true, engine: NAV_ENGINE, active: !!this.active, paused: !!this.active?._paused,
      task: this.store.snapshot(task), path: task?.progress?.path ?? null,
      route: task?.route ?? task?.result?.route ?? null, config: { ...this.config },
      lastPlan: this.lastPlan, recent: this.store.recent(10), position: state?.position || null,
      state: state && { ...state, pathfinderMoving: !!this.active && !this.active._paused, pathfinderMining: this.active?.type === 'mine' },
    };
  }
}
