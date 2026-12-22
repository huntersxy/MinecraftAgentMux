/**
 * Closed-loop executor for the project-owned voxel planner.
 *
 * A plan is made from the bridge world snapshot, the real client moves only
 * one or two blocks at a time, and the next decision is based on a fresh state
 * read. This prevents a stale path from turning into an interaction through a
 * wall.
 */

import { AgentError, CODES } from './errors.js';
import { createNavConfig, mergeNavConfig } from './nav-config.js';
import { evaluateDanger, NAV_REASONS } from './nav-guard.js';
import { planAccessRoute, validateRoutePlan } from './route-planner.js';
import { executeRoutePlan, verifyRouteOpen } from './route-executor.js';
import {
  DEFAULT_PATHFINDER_CONFIG,
  blockKey,
  goalIsSatisfied,
  isHostileEntity,
  normalizeBlockName,
  planUnifiedPath,
} from './unified-pathfinder.js';
import { eyeDistanceToBlock, normalizeBlockPos, playerOverlapsFootprint } from './placement-geometry.js';
import { clampInt, readBackendState, sleep } from './util.js';

function finite(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function floorPosition(pos) {
  if (!pos || finite(pos.x) === null || finite(pos.y) === null || finite(pos.z) === null) return null;
  return { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
}

function horizontalDistance(a, b) {
  return Math.hypot(Number(a.x) - Number(b.x), Number(a.z) - Number(b.z));
}

function positionSatisfies(position, goal) {
  if (!position || !goal) return false;
  if (Array.isArray(goal.avoidPositions) && goal.avoidPositions.length && playerOverlapsFootprint(position, goal.avoidPositions)) {
    return false;
  }
  if (Number.isFinite(Number(goal.maxReach)) && Number(goal.maxReach) > 0 && finite(goal.x) !== null && finite(goal.y) !== null && finite(goal.z) !== null) {
    if (eyeDistanceToBlock(position, goal) > Number(goal.maxReach)) return false;
  }
  const range = Math.max(0, Number(goal.range ?? (goal.kind === 'near' ? 1 : 0)) || 0);
  if (goal.kind === 'y') return Math.abs(Number(position.y) - Number(goal.y)) <= range + 0.35;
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

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function targetName(record) {
  return normalizeBlockName(record?.name || record?.block || '');
}

export class UnifiedNavigator {
  constructor({ backend, logger = null, config = {}, onTaskFinished = null } = {}) {
    this.backend = backend;
    this.logger = logger;
    this.onTaskFinished = typeof onTaskFinished === 'function' ? onTaskFinished : null;
    this.config = createNavConfig(config.navigation || {});
    this.pathConfig = { ...DEFAULT_PATHFINDER_CONFIG, ...(config.navigation?.pathfinder || {}) };
    this.active = null;
    this.cancelRequested = false;
    this.lastPlan = null;
    this.history = [];
    this._noDigWalk = false;
  }

  _record(event, details = {}) {
    const entry = { at: new Date().toISOString(), event, ...details };
    this.history.push(entry);
    if (this.history.length > 80) this.history.splice(0, this.history.length - 80);
    return entry;
  }

  getConfig() {
    return {
      ok: true,
      engine: 'mcagent-a-star',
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

  _newTask(type, args) {
    return {
      taskId: 'custom-' + type + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      type,
      args,
      startedAt: new Date().toISOString(),
      startedMs: Date.now(),
      replans: 0,
      moves: 0,
      failedMoves: 0,
      blockedNodes: new Set(),
    };
  }

  _notifyTaskFinished(task, { result = null, error = null } = {}) {
    if (!this.onTaskFinished || !task) return;
    const cancelled = Boolean(task.cancelled)
      || error?.code === CODES.CANCELLED
      || result?.reason === NAV_REASONS.CANCELLED;
    const state = cancelled ? 'cancelled' : (error || result?.ok === false) ? 'failed' : 'completed';
    const outcomeError = error
      ? { code: error.code || null, reason: error.reason || error.details?.reason || null, message: error.message || String(error) }
      : result?.ok === false
        ? { reason: result.reason || null, message: result.message || result.reason || 'Task failed' }
        : null;
    try {
      this.onTaskFinished({
        taskId: task.taskId,
        type: task.type,
        state,
        args: task.args || {},
        elapsedMs: Math.max(0, Date.now() - Number(task.startedMs || Date.now())),
        result: result ?? null,
        error: outcomeError,
      });
    } catch {
      /* lifecycle listeners must never affect navigation */
    }
  }

  _checkCancelled(task) {
    if (this.cancelRequested || task?.cancelled) {
      const err = new AgentError(CODES.CANCELLED, 'Navigation was cancelled', { taskId: task?.taskId });
      err.reason = NAV_REASONS.CANCELLED;
      throw err;
    }
  }

  async _state() {
    const state = await this.backend.state();
    if (!state?.inWorld && !state?.connected) throw new AgentError(CODES.NOT_IN_WORLD, 'Headless client is not in a world');
    if (!state?.position) throw new AgentError(CODES.NOT_IN_WORLD, 'World state has no player position');
    return state;
  }

  async _nearbyEntities() {
    try {
      const observed = await this.backend.observe({ radius: 2, entityRadius: 18, includeBlocks: false, includeEntities: true, includeInventory: false, chatLimit: 0 });
      return observed?.nearbyEntities?.entities || observed?.entities || [];
    } catch (error) {
      this.logger?.debug?.('custom navigator entity observation failed', { error: error.message });
      return [];
    }
  }

  async _readBlocksAt(positions) {
    if (!positions.length) return [];
    const result = await this.backend.blocksAt({ positions });
    return Array.isArray(result?.blocks) ? result.blocks : [];
  }

  _regionBounds(start, target) {
    let padding = clampInt(this.pathConfig.regionPadding, 1, 8, 4);
    const maxBlocks = clampInt(this.pathConfig.regionMaxBlocks, 2000, 32000, 28000);
    const yRadius = Math.max(4, Math.min(8, this.config.maxFallHeight + 3));
    const make = (pad) => ({
      minX: Math.min(start.x, target.x) - pad,
      maxX: Math.max(start.x, target.x) + pad,
      minY: Math.min(start.y, target.y) - yRadius,
      maxY: Math.max(start.y, target.y) + Math.min(5, yRadius),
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

  async _readRegion(start, target) {
    const bounds = this._regionBounds(start, target);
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

  async _safety(state, nearbyBlocks = null) {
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
    const danger = evaluateDanger({ ...state, feetBlock, headBlock }, {
      dangerHealth: this.config.dangerHealth,
      avoidWater: this.config.avoidHazards,
    });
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

  _segmentGoal(current, goal) {
    if (positionSatisfies(current, goal)) return goal;
    const point = goalPoint(goal, current);
    const horizontal = horizontalDistance(current, point);
    const segmentLength = Math.max(4, finite(this.pathConfig.segmentLength) ?? 12);
    if (horizontal <= segmentLength + 0.5) return goal;
    const ratio = segmentLength / horizontal;
    const x = Math.round(current.x + (point.x - current.x) * ratio);
    const z = Math.round(current.z + (point.z - current.z) * ratio);
    return { kind: 'xz', x, y: current.y, z, range: 1.1 };
  }

  async _planSegment(task, state, goal) {
    const start = floorPosition(state.position);
    const segment = this._segmentGoal(state.position, goal);
    const target = floorPosition(goalPoint(segment, start));
    const region = await this._readRegion(start, target);
    const entities = await this._nearbyEntities();
    const plannerConfig = {
      ...DEFAULT_PATHFINDER_CONFIG,
      ...this.pathConfig,
      ...this.config,
      ...(this._noDigWalk ? { allowBreak: false, allowPlace: false } : {}),
      maxExpansions: this.pathConfig.maxExpansions ?? 18000,
      timeBudgetMs: this.pathConfig.timeBudgetMs ?? 1200,
    };
    const result = planUnifiedPath({
      start,
      goal: segment,
      blocks: region.blocks,
      entities,
      config: plannerConfig,
      bounds: region.bounds,
      blockedNodes: task.blockedNodes,
    });
    task.replans++;
    this.lastPlan = { at: new Date().toISOString(), taskId: task.taskId, goal: segment, result: { ...result, path: undefined } };
    this._record('plan', { taskId: task.taskId, result: result.ok ? 'found' : result.reason, expanded: result.expanded, sampled: result.sampled, pathLength: result.path?.length || 0 });
    return { result, segment, entities };
  }

  async _moveOne(task, from, next, args = {}) {
    const dx = next.x - from.x;
    const dz = next.z - from.z;
    if (Math.abs(dx) + Math.abs(dz) !== 1) return { ok: false, reason: 'INVALID_STEP' };
    await this.backend.look({ yaw: yawForDirection(dx, dz), pitch: 0 });
    const durationMs = clampInt(args.stepMs, 80, 800, next.y > from.y ? 300 : 190);
    const moved = await this.backend.move({
      forward: 1,
      jump: next.y > from.y,
      sprint: args.sprint === true && this.config.allowSprint !== false,
      durationMs,
    });
    task.moves++;
    if (moved?.ok === false) return { ok: false, reason: moved.reason || NAV_REASONS.STUCK, state: moved.state || null, moved };
    const state = moved?.state?.position ? moved.state : await this._state();
    return { ok: true, state, moved };
  }

  async _executePath(task, path, goal, args) {
    const maxNodes = clampInt(args.nodesPerPlan, 1, 8, 3);
    let currentState = await this._state();
    for (let index = 1; index < path.length && index <= maxNodes; index++) {
      this._checkCancelled(task);
      const safety = await this._safety(currentState);
      if (safety.danger) return { ok: false, reason: safety.danger.reason, message: safety.danger.message, state: currentState };
      const prevPos = currentState.position ? { x: Number(currentState.position.x), y: Number(currentState.position.y), z: Number(currentState.position.z) } : null;
      const from = floorPosition(currentState.position);
      const next = path[index];
      const expectedFrom = path[index - 1];
      if (!expectedFrom || from.x !== expectedFrom.x || from.y !== expectedFrom.y || from.z !== expectedFrom.z) {
        return { ok: true, arrived: positionSatisfies(currentState.position, goal), state: currentState, actual: from, replanned: true };
      }
      for (const block of path[index].edge?.breakPositions || []) {
        const dig = await this.backend.interact({ action: 'dig_block', x: block.x, y: block.y, z: block.z, expectedBlock: block.name, timeoutMs: 15000, taskId: task.taskId });
        if (dig?.ok === false || dig?.broken === false) return { ok: false, reason: NAV_REASONS.NO_PATH, message: 'Could not clear ' + block.name + ' at ' + block.x + ',' + block.y + ',' + block.z, details: dig, state: currentState };
      }
      const step = await this._moveOne(task, from, next, args);
      if (!step.ok) return step;
      currentState = step.state;
      const actual = floorPosition(currentState.position);
      if (positionSatisfies(currentState.position, goal)) return { ok: true, arrived: true, state: currentState, actual };
      const refPos = prevPos || from;
      const movedDistance = Math.hypot(currentState.position.x - refPos.x, currentState.position.z - refPos.z);
      if (!actual || movedDistance < 0.08) {
        task.failedMoves++;
        task.blockedNodes.add(blockKey(next.x, next.y, next.z));
        this._record('stuck', { taskId: task.taskId, from, next, failedMoves: task.failedMoves });
        return { ok: false, reason: NAV_REASONS.STUCK, state: currentState, next };
      }
    }
    return { ok: true, arrived: positionSatisfies(currentState.position, goal), state: currentState, actual: floorPosition(currentState.position) };
  }

  async _runToGoal(task, goal, args = {}) {
    const timeoutMs = clampInt(args.timeoutMs, 1000, 20 * 60 * 1000, 120000);
    const deadline = Date.now() + timeoutMs;
    let lastFailure = null;
    while (Date.now() < deadline) {
      this._checkCancelled(task);
      const state = await this._state();
      const safety = await this._safety(state);
      if (safety.danger) {
        return { ok: false, reason: safety.danger.reason, message: safety.danger.message, state, engine: 'mcagent-a-star', taskId: task.taskId };
      }
      if (positionSatisfies(state.position, goal) || goalIsSatisfied(state.position, goal)) {
        return { ok: true, arrived: true, reason: NAV_REASONS.ARRIVED, position: state.position, state, taskId: task.taskId, engine: 'mcagent-a-star', replans: task.replans, moves: task.moves };
      }
      const planned = await this._planSegment(task, state, goal);
      if (!planned.result.ok) {
        lastFailure = planned.result;
        if (planned.result.reason === 'TIME_BUDGET' || planned.result.reason === 'EXPANSION_LIMIT') {
          await sleep(20);
          continue;
        }
        return { ok: false, reason: NAV_REASONS.NO_PATH, plannerReason: planned.result.reason, message: 'Project-owned planner could not find a safe path in the sampled region', closest: planned.result.closest, state, taskId: task.taskId, engine: 'mcagent-a-star', replans: task.replans };
      }
      if (planned.result.path.length <= 1) {
        lastFailure = { reason: 'EMPTY_PATH' };
        await sleep(50);
        continue;
      }
      const executed = await this._executePath(task, planned.result.path, goal, args);
      if (!executed.ok && executed.reason !== NAV_REASONS.STUCK) return { ...executed, taskId: task.taskId, engine: 'mcagent-a-star', replans: task.replans, moves: task.moves };
      if (executed.ok && executed.arrived) {
        return { ok: true, arrived: true, reason: NAV_REASONS.ARRIVED, position: executed.state.position, state: executed.state, taskId: task.taskId, engine: 'mcagent-a-star', replans: task.replans, moves: task.moves };
      }
      if (task.failedMoves > Math.max(2, this.config.maxStuckRecoveries + 1)) {
        return { ok: false, reason: NAV_REASONS.STUCK, message: 'Repeated short-step movement made no progress', state: executed.state, taskId: task.taskId, engine: 'mcagent-a-star', replans: task.replans, moves: task.moves };
      }
    }
    const state = await this._state().catch(() => null);
    return { ok: false, reason: NAV_REASONS.TIMEOUT, message: 'Custom navigation timed out', state, lastFailure, taskId: task.taskId, engine: 'mcagent-a-star', replans: task.replans, moves: task.moves };
  }

  /* --------------------------- structured routes ------------------------- */

  _routeScope() {
    if (typeof this.worldMemoryScope === 'function') {
      try { return this.worldMemoryScope(); } catch {}
    }
    return {
      serverKey: this.backend?.host ? `${this.backend.host}:${this.backend.port || 25565}` : 'local',
      dimension: this.backend?.state?.dimension || 'overworld',
    };
  }

  _routePlanOptions(entrance, target, extra = {}) {
    return {
      entrance,
      target,
      shape: extra.shape || this.config?.routeShape || 'auto',
      width: extra.width ?? this.config?.routeWidth ?? 1,
      headroom: extra.headroom ?? this.config?.routeHeadroom ?? 3,
      maxDepth: 64,
      maxDrift: Math.max(32, this.config?.routeSearchRadius ?? 24),
      targetMode: extra.targetMode || 'adjacent',
      ...(extra.depth !== undefined ? { depth: extra.depth } : {}),
      ...(extra.direction ? { direction: extra.direction } : {}),
      protectStructures: this.config?.protectBuilds !== false,
      avoidHazards: this.config?.avoidHazards !== false,
      isProtected: (pos) => {
        if (this.config?.protectRoutes !== false && this.worldMemory?.isProtectedByRoute) {
          try {
            if (this.worldMemory.isProtectedByRoute({ scope: this._routeScope(), pos }).protected) return true;
          } catch {}
        }
        return false;
      },
    };
  }

  async _planRouteWithBackend(options = {}) {
    const cache = new Map();
    let last = null;
    const key = (x, y, z) => `${x},${y},${z}`;
    for (let round = 0; round < 90; round++) {
      const missing = new Map();
      const blockAt = (x, y, z) => {
        const k = key(x, y, z);
        if (cache.has(k)) return cache.get(k);
        missing.set(k, { x, y, z });
        return null;
      };
      last = planAccessRoute({ ...options, blockAt });
      if (last.ok) return last;
      if (!missing.size) return last;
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
      entrance: route.entrance || null,
      exit: route.exit || null,
      targetLevel: route.targetLevel ?? null,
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
        const st = await nav.backend.state();
        if (!st?.position) throw new Error('player position unavailable');
        return floorPosition(st.position);
      },
      async readBlocks(positions) {
        const res = await nav.backend.blocksAt({ positions });
        return (res?.blocks || []).map((b) => ({ ...b, x: Math.floor(b.x), y: Math.floor(b.y), z: Math.floor(b.z) }));
      },
      async dig(cell) {
        if (task.cancelled || nav.cancelRequested) return { ok: false, reason: 'CANCELLED' };
        const res = await nav.backend.interact({
          action: 'dig_block', x: cell.x, y: cell.y, z: cell.z,
          expectedBlock: cell.expectedName, timeoutMs: 25000, taskId: task.taskId,
        });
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
        return Boolean(task.cancelled || nav.cancelRequested);
      },
    };
  }

  async _runNoDigToStand(task, stand, { timeoutMs = 12000 } = {}) {
    const state = await this._state();
    const cur = floorPosition(state.position);
    if (cur.x === stand.x && cur.y === stand.y && cur.z === stand.z) return { ok: true, alreadyThere: true };
    const prev = this._noDigWalk;
    this._noDigWalk = true;
    try {
      const result = await this._runToGoal(
        task,
        { kind: 'near', x: stand.x, y: stand.y, z: stand.z, range: 0.35 },
        { timeoutMs, nodesPerPlan: 3, stepMs: 140 },
      );
      const end = result?.ok ? floorPosition((result.state || await this._state()).position) : null;
      return result?.ok && end && end.x === stand.x && end.y === stand.y && end.z === stand.z
        ? { ok: true }
        : { ok: false, reason: result?.reason || 'STAND_NOT_REACHED', end };
    } finally {
      this._noDigWalk = prev;
    }
  }

  async _executeStructuredRoute(task, plan, { reused = false, startStep = 0 } = {}) {
    const adapter = this._routeAdapter(task);
    const result = await executeRoutePlan({
      plan,
      adapter,
      task,
      memory: this.worldMemory || null,
      scope: this._routeScope(),
      startStep,
      onProgress: (p) => {
        this._record('route_tread', { taskId: task.taskId, routeId: plan.id, completed: p.completed, total: plan.steps.length });
      },
    });
    task.route = this._routeSummary(plan, result, reused);
    return result;
  }

  async _approachTargetWithRoute(task, target, args = {}) {
    const state = await this._state();
    const pos = state.position;
    const reach = (p) => Math.hypot(p.x - target.x - 0.5, p.y + 1.62 - target.y - 0.5, p.z - target.z - 0.5) <= 4.4;
    if (reach(pos)) return { ok: true, method: 'reach' };
    // First try to reach an already open adjacent standing cell without any
    // digging.  This handles exposed surface blocks/trees without a route.
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const stand = { x: target.x + dx, y: target.y, z: target.z + dz };
      const retry = await this._runNoDigToStand(task, stand, { timeoutMs: 3500 });
      if (task.cancelled) return { ok: false, reason: 'CANCELLED' };
      if (retry.ok && reach((await this._state()).position)) return { ok: true, method: 'walk' };
    }
    const current = floorPosition((await this._state()).position);
    const options = this._routePlanOptions(current, target, {
      shape: args.routeShape || args.shape || this.config?.routeShape || 'auto',
      width: args.routeWidth ?? args.width,
      headroom: this.config?.routeHeadroom,
      targetMode: 'adjacent',
    });
    const planned = await this._planRouteWithBackend(options);
    if (!planned.ok) {
      task.routeRejections = planned.rejections || [];
      return { ok: false, reason: 'NO_SAFE_ROUTE', rejections: planned.rejections || [] };
    }
    const record = this._persistRoute(planned, 'mine_access');
    const result = await this._executeStructuredRoute(task, record);
    if (!result.ok) return { ok: false, reason: result.reason, route: record, result };
    const after = (await this._state()).position;
    if (!reach(after)) return { ok: false, reason: 'WORKFACE_NOT_IN_REACH', route: record, result };
    return { ok: true, method: 'route', route: record, result };
  }

  async goto(args = {}) {
    if (this.active) throw new AgentError(CODES.ACTION_FAILED, 'A custom navigation task is already running', { taskId: this.active.taskId });
    const state = await this._state();
    const goal = this._normalizeGoal(args, floorPosition(state.position));
    const task = this._newTask('goto', args);
    task.goal = goal;
    this.active = task;
    this.cancelRequested = false;
    this._record('start', { taskId: task.taskId, type: 'goto', goal });
    let result = null;
    let failure = null;
    try {
      result = await this._runToGoal(task, goal, args);
      return result;
    } catch (error) {
      if (error.code === CODES.CANCELLED) {
        result = { ok: false, reason: NAV_REASONS.CANCELLED, message: error.message, taskId: task.taskId, engine: 'mcagent-a-star' };
        return result;
      }
      failure = error;
      throw error;
    } finally {
      this._record('finish', { taskId: task.taskId });
      if (this.active === task) this.active = null;
      this._notifyTaskFinished(task, { result, error: failure });
    }
  }

  async mine(args = {}) {
    if (this.active) throw new AgentError(CODES.ACTION_FAILED, 'A custom navigation task is already running', { taskId: this.active.taskId });
    const raw = args.blocks ?? args.block;
    const blocks = unique((Array.isArray(raw) ? raw : String(raw || '').split(/[\s,]+/)).map(normalizeBlockName));
    if (!blocks.length) throw new AgentError(CODES.INVALID_ARGS, 'blocks (array or name) is required');
    const quantity = clampInt(
      args.all ? (args.max ?? args.count ?? args.quantity ?? 64) : (args.count ?? args.quantity),
      1, 256, 1,
    );
    const task = this._newTask('mine', args);
    this.active = task;
    this.cancelRequested = false;
    const mined = [];
    const skipped = [];
    let result = null;
    let failure = null;
    try {
      for (let i = 0; i < quantity; i++) {
        this._checkCancelled(task);
        const found = await this.backend.findBlocks({ blocks, radius: clampInt(args.radius, 1, 64, 24), maxCount: Math.max(8, quantity * 2) });
        let candidates = (found?.blocks || []).filter((b) => blocks.includes(targetName(b)));
        if (!candidates.length) break;
        candidates.sort((a, b) => Number(a.distance || 0) - Number(b.distance || 0));
        let target = null;
        while (candidates.length) {
          const candidate = candidates.shift();
          if (this.config?.protectRoutes !== false && this.worldMemory?.isProtectedByRoute) {
            let guard = null;
            try { guard = this.worldMemory.isProtectedByRoute({ scope: this._routeScope(), pos: candidate }); } catch {}
            if (guard?.protected) {
              skipped.push({ target: candidate, reason: 'ROUTE_PROTECTED', routeId: guard.routeId || null });
              continue;
            }
          }
          target = candidate;
          break;
        }
        if (!target) break;
        const tx = Math.floor(target.x), ty = Math.floor(target.y), tz = Math.floor(target.z);
        const stands = [
          { x: tx + 1, y: ty, z: tz }, { x: tx - 1, y: ty, z: tz },
          { x: tx, y: ty, z: tz + 1 }, { x: tx, y: ty, z: tz - 1 },
          { x: tx, y: ty + 1, z: tz },
        ];
        let navigation = { ok: false, reason: 'NOT_NEAR' };
        for (const stand of stands) {
          navigation = await this._runNoDigToStand(task, stand, { timeoutMs: 3500 });
          if (navigation.ok) break;
        }
        if (!navigation?.ok) {
          const approach = await this._approachTargetWithRoute(task, target, args);
          if (!approach.ok) {
            skipped.push({ target, reason: approach.reason || navigation?.reason || NAV_REASONS.NO_PATH, ...(approach.rejections ? { rejections: approach.rejections.slice(0, 8) } : {}) });
            if (approach.reason === 'NO_SAFE_ROUTE') task.skippedNoRoute = (task.skippedNoRoute || 0) + 1;
            continue;
          }
        }
        const dig = await this.backend.interact({ action: 'dig_block', x: tx, y: ty, z: tz, expectedBlock: targetName(target), timeoutMs: 30000, taskId: task.taskId });
        if (dig?.ok === false || dig?.broken === false || (dig?.ok === undefined && dig?.broken === undefined)) {
          skipped.push({ target, reason: dig?.reason || 'DIG_FAILED', details: dig });
          continue;
        }
        mined.push({ x: tx, y: ty, z: tz, block: targetName(target) });
      }
      const routeSummary = task.route || null;
      const noSafeRoute = task.skippedNoRoute > 0;
      result = { ok: mined.length > 0, mined, skipped, requested: quantity, reason: mined.length ? 'COMPLETED' : noSafeRoute ? 'NO_SAFE_ROUTE' : NAV_REASONS.NO_LOCATIONS, route: routeSummary, skippedNoRoute: task.skippedNoRoute || 0, engine: 'mcagent-a-star', taskId: task.taskId, moves: task.moves, replans: task.replans };
      return result;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (this.active === task) this.active = null;
      this._notifyTaskFinished(task, { result, error: failure });
    }
  }

  async follow(args = {}) {
    if (this.active) throw new AgentError(CODES.ACTION_FAILED, 'A custom navigation task is already running', { taskId: this.active.taskId });
    const task = this._newTask('follow', args);
    this.active = task;
    this.cancelRequested = false;
    const deadline = Date.now() + clampInt(args.timeoutMs, 1000, 20 * 60 * 1000, 120000);
    const stopDistance = Math.max(1, finite(args.distance ?? args.stopDistance) ?? 3);
    let result = null;
    let failure = null;
    try {
      while (Date.now() < deadline) {
        this._checkCancelled(task);
        const state = await this._state();
        const entities = await this._nearbyEntities();
        const wanted = String(args.username || args.name || args.entity || '').toLowerCase();
        const target = entities.filter((entity) => !wanted || String(entity.username || entity.name || entity.displayName || '').toLowerCase().includes(wanted))
          .sort((a, b) => Number(a.distance || 999) - Number(b.distance || 999))[0];
        if (!target?.position) {
          result = { ok: false, reason: NAV_REASONS.TARGET_NOT_FOUND, taskId: task.taskId, engine: 'mcagent-a-star' };
          return result;
        }
        const d = horizontalDistance(state.position, target.position);
        if (d > stopDistance) {
          const step = await this._runToGoal(task, { kind: 'xz', x: target.position.x, y: state.position.y, z: target.position.z, range: stopDistance }, { ...args, timeoutMs: Math.min(10000, deadline - Date.now()), nodesPerPlan: 3 });
          if (!step.ok && step.reason !== NAV_REASONS.STUCK) {
            result = step;
            return result;
          }
        } else {
          await sleep(250);
        }
      }
      result = { ok: true, reason: NAV_REASONS.TIMEOUT, taskId: task.taskId, engine: 'mcagent-a-star', moves: task.moves, replans: task.replans };
      return result;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (this.active === task) this.active = null;
      this._notifyTaskFinished(task, { result, error: failure });
    }
  }

  async navAction(args = {}) {
    const action = String(args.action || args.mode || args.goal || '').toLowerCase();
    if (action === 'stop') return this.stop(args);
    if (action === 'goto' || action === 'move') return this.goto(args);
    if (action === 'mine') return this.mine(args);
    if (action === 'follow') return this.follow(args);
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
      const state = await this._state();
      const base = floorPosition(state.position);
      const target = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) }
        : null;
      const shape = String(args.shape || args.layout || this.config?.routeShape || 'auto').toLowerCase();
      let depth = null;
      if (target === null) {
        if (args.toY !== undefined && Number.isFinite(Number(args.toY))) depth = base.y - Math.floor(Number(args.toY));
        else if (args.depth !== undefined || args.steps !== undefined) depth = Number(args.depth ?? args.steps);
        else depth = 10;
      }
      const planned = await this._planRouteWithBackend(this._routePlanOptions(base, target, {
        shape, width: args.width, headroom: args.headroom, direction: args.direction,
        targetMode: target ? 'adjacent' : undefined,
        ...(depth !== null ? { depth } : {}),
      }));
      return planned.ok
        ? { ok: true, action, route: planned, validation: validateRoutePlan(planned), entrance: planned.entrance, exit: planned.exit, shape: planned.shape }
        : { ok: false, action, reason: 'NO_SAFE_ROUTE', rejections: planned.rejections || [] };
    }
    if (action === 'route_build' || action === 'staircase_mine' || action === 'route_resume') {
      return await this._runRouteAction(action, args);
    }
    const state = await this._state();
    const p = state.position;
    if (action === 'flee') {
      const entities = await this._nearbyEntities();
      const hostile = entities.filter(isHostileEntity).sort((a, b) => Number(a.distance || 999) - Number(b.distance || 999))[0];
      let dx = 0, dz = 1;
      if (hostile?.position) {
        dx = p.x - hostile.position.x;
        dz = p.z - hostile.position.z;
        const len = Math.hypot(dx, dz) || 1;
        dx /= len; dz /= len;
      } else {
        const yaw = Number(state.yawDeg || 0) * Math.PI / 180;
        dx = -Math.sin(yaw); dz = Math.cos(yaw);
      }
      const distance = Math.max(6, finite(args.distance) ?? 12);
      return this.goto({ ...args, x: p.x + dx * distance, z: p.z + dz * distance, y: undefined, goal: 'xz', timeoutMs: args.timeoutMs || 30000 });
    }
    if (action === 'surface') {
      return this.goto({ ...args, y: Math.max(p.y + 4, finite(args.y) ?? p.y + 12), x: undefined, z: undefined, goal: 'y', timeoutMs: args.timeoutMs || 30000 });
    }
    if (action === 'explore') {
      const yaw = Number(state.yawDeg || 0) * Math.PI / 180;
      const distance = Math.max(6, finite(args.distance) ?? 12);
      return this.goto({ ...args, x: p.x - Math.sin(yaw) * distance, z: p.z + Math.cos(yaw) * distance, goal: 'xz', timeoutMs: args.timeoutMs || 30000 });
    }
    throw new AgentError(CODES.INVALID_ARGS, 'Unknown custom navigation action "' + action + '"', { supported: ['goto', 'mine', 'follow', 'flee', 'surface', 'explore', 'route_plan', 'route_build', 'staircase_mine', 'route_resume', 'route_list', 'route_forget', 'stop'] });
  }

  async _runRouteAction(action, args = {}) {
    if (this.active) throw new AgentError(CODES.ACTION_FAILED, 'A custom navigation task is already running', { taskId: this.active.taskId });
    const task = this._newTask('route_build', args);
    this.active = task;
    this.cancelRequested = false;
    this._record('start', { taskId: task.taskId, type: 'route_build', action });
    try {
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
      const state = await this._state();
      const base = floorPosition(state.position);
      const target = action === 'route_build' && Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) }
        : null;
      const shape = String(
        args.shape || args.layout || args.routeShape
        || (action === 'staircase_mine' ? 'ramp' : this.config?.routeShape || 'auto'),
      ).toLowerCase();
      let depth = null;
      if (target === null) {
        if (args.toY !== undefined && Number.isFinite(Number(args.toY))) depth = base.y - Math.floor(Number(args.toY));
        else if (args.depth !== undefined || args.steps !== undefined) depth = Number(args.depth ?? args.steps);
        else depth = action === 'staircase_mine' ? 10 : (args.depth !== undefined ? Number(args.depth) : 0);
      }
      if (action === 'route_build' && target === null && !depth) depth = 10;
      const planned = await this._planRouteWithBackend(this._routePlanOptions(base, target, {
        shape, width: args.width, headroom: args.headroom, direction: args.direction,
        targetMode: target ? 'adjacent' : undefined,
        ...(depth !== null ? { depth } : {}),
      }));
      if (!planned.ok) {
        this._record('route_missing', { taskId: task.taskId, reason: 'NO_SAFE_ROUTE' });
        return { ok: false, action, reason: 'NO_SAFE_ROUTE', rejections: planned.rejections || [], taskId: task.taskId };
      }
      const record = this._persistRoute(planned, 'mine_access');
      const result = await this._executeStructuredRoute(task, record);
      const summary = this._routeSummary(record, result, false);
      task.route = summary;
      if (result.ok) {
        return { ok: true, action, routeId: record.id, shape: record.shape, direction: record.direction || null, entrance: record.entrance, exit: record.exit, stepsDone: result.completed, requestedDepth: record.depth, exitOpen: true, route: summary, taskId: task.taskId };
      }
      return { ok: false, action, reason: result.reason || 'ROUTE_BUILD_FAILED', routeId: record.id, completed: result.completed, stepsDone: result.completed, requestedDepth: record.depth, exitOpen: true, route: summary, taskId: task.taskId };
    } finally {
      this._record('finish', { taskId: task.taskId });
      if (this.active === task) this.active = null;
    }
  }

  async stop({ cancelReason = 'requested' } = {}) {
    this.cancelRequested = true;
    if (this.active) this.active.cancelled = true;
    return { ok: true, stopped: !!this.active, taskId: this.active?.taskId || null, state: 'idle', controlsReleased: true, engine: 'mcagent-a-star', cancelReason };
  }

  async status() {
    const state = await readBackendState(this.backend);
    return {
      ok: true,
      engine: 'mcagent-a-star',
      active: this.active ? { taskId: this.active.taskId, type: this.active.type, goal: this.active.goal, startedAt: this.active.startedAt, replans: this.active.replans, moves: this.active.moves, failedMoves: this.active.failedMoves } : null,
      lastPlan: this.lastPlan,
      recent: this.history.slice(-10),
      route: this.active?.route || null,
      position: state?.position || null,
      state,
    };
  }
}
