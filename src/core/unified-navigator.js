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
  constructor({ backend, logger = null, config = {} } = {}) {
    this.backend = backend;
    this.logger = logger;
    this.config = createNavConfig(config.navigation || {});
    this.pathConfig = { ...DEFAULT_PATHFINDER_CONFIG, ...(config.navigation?.pathfinder || {}) };
    this.active = null;
    this.cancelRequested = false;
    this.lastPlan = null;
    this.history = [];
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

  async goto(args = {}) {
    if (this.active) throw new AgentError(CODES.ACTION_FAILED, 'A custom navigation task is already running', { taskId: this.active.taskId });
    const state = await this._state();
    const goal = this._normalizeGoal(args, floorPosition(state.position));
    const task = this._newTask('goto', args);
    task.goal = goal;
    this.active = task;
    this.cancelRequested = false;
    this._record('start', { taskId: task.taskId, type: 'goto', goal });
    try {
      return await this._runToGoal(task, goal, args);
    } catch (error) {
      if (error.code === CODES.CANCELLED) return { ok: false, reason: NAV_REASONS.CANCELLED, message: error.message, taskId: task.taskId, engine: 'mcagent-a-star' };
      throw error;
    } finally {
      this._record('finish', { taskId: task.taskId });
      if (this.active === task) this.active = null;
    }
  }

  async mine(args = {}) {
    if (this.active) throw new AgentError(CODES.ACTION_FAILED, 'A custom navigation task is already running', { taskId: this.active.taskId });
    const raw = args.blocks ?? args.block;
    const blocks = unique((Array.isArray(raw) ? raw : String(raw || '').split(/[\s,]+/)).map(normalizeBlockName));
    if (!blocks.length) throw new AgentError(CODES.INVALID_ARGS, 'blocks (array or name) is required');
    const quantity = clampInt(args.quantity, 1, 256, 1);
    const task = this._newTask('mine', args);
    this.active = task;
    this.cancelRequested = false;
    const mined = [];
    const skipped = [];
    try {
      for (let i = 0; i < quantity; i++) {
        this._checkCancelled(task);
        const found = await this.backend.findBlocks({ blocks, radius: clampInt(args.radius, 1, 64, 24), maxCount: Math.max(8, quantity * 2) });
        const candidates = (found?.blocks || []).filter((b) => blocks.includes(targetName(b)));
        if (!candidates.length) break;
        candidates.sort((a, b) => Number(a.distance || 0) - Number(b.distance || 0));
        const target = candidates[0];
        const tx = Math.floor(target.x), ty = Math.floor(target.y), tz = Math.floor(target.z);
        const stands = [
          { x: tx + 1, y: ty, z: tz }, { x: tx - 1, y: ty, z: tz },
          { x: tx, y: ty, z: tz + 1 }, { x: tx, y: ty, z: tz - 1 },
          { x: tx, y: ty + 1, z: tz },
        ];
        let navigation = null;
        for (const stand of stands) {
          navigation = await this._runToGoal(task, { kind: 'near', x: stand.x, y: stand.y, z: stand.z, range: 0.45 }, { ...args, timeoutMs: Math.min(30000, args.timeoutMs || 30000), nodesPerPlan: 3 });
          if (navigation.ok) break;
        }
        if (!navigation?.ok) {
          skipped.push({ target, reason: navigation?.reason || NAV_REASONS.NO_PATH });
          continue;
        }
        const dig = await this.backend.interact({ action: 'dig_block', x: tx, y: ty, z: tz, expectedBlock: targetName(target), timeoutMs: 30000, taskId: task.taskId });
        if (dig?.ok === false || dig?.broken === false || (dig?.ok === undefined && dig?.broken === undefined)) {
          skipped.push({ target, reason: dig?.reason || 'DIG_FAILED', details: dig });
          continue;
        }
        mined.push({ x: tx, y: ty, z: tz, block: targetName(target) });
      }
      return { ok: mined.length > 0, mined, skipped, requested: quantity, reason: mined.length ? 'COMPLETED' : NAV_REASONS.NO_LOCATIONS, engine: 'mcagent-a-star', taskId: task.taskId, moves: task.moves, replans: task.replans };
    } finally {
      if (this.active === task) this.active = null;
    }
  }

  async follow(args = {}) {
    if (this.active) throw new AgentError(CODES.ACTION_FAILED, 'A custom navigation task is already running', { taskId: this.active.taskId });
    const task = this._newTask('follow', args);
    this.active = task;
    this.cancelRequested = false;
    const deadline = Date.now() + clampInt(args.timeoutMs, 1000, 20 * 60 * 1000, 120000);
    const stopDistance = Math.max(1, finite(args.distance ?? args.stopDistance) ?? 3);
    try {
      while (Date.now() < deadline) {
        this._checkCancelled(task);
        const state = await this._state();
        const entities = await this._nearbyEntities();
        const wanted = String(args.username || args.name || args.entity || '').toLowerCase();
        const target = entities.filter((entity) => !wanted || String(entity.username || entity.name || entity.displayName || '').toLowerCase().includes(wanted))
          .sort((a, b) => Number(a.distance || 999) - Number(b.distance || 999))[0];
        if (!target?.position) return { ok: false, reason: NAV_REASONS.TARGET_NOT_FOUND, taskId: task.taskId, engine: 'mcagent-a-star' };
        const d = horizontalDistance(state.position, target.position);
        if (d > stopDistance) {
          const result = await this._runToGoal(task, { kind: 'xz', x: target.position.x, y: state.position.y, z: target.position.z, range: stopDistance }, { ...args, timeoutMs: Math.min(10000, deadline - Date.now()), nodesPerPlan: 3 });
          if (!result.ok && result.reason !== NAV_REASONS.STUCK) return result;
        } else {
          await sleep(250);
        }
      }
      return { ok: true, reason: NAV_REASONS.TIMEOUT, taskId: task.taskId, engine: 'mcagent-a-star', moves: task.moves, replans: task.replans };
    } finally {
      if (this.active === task) this.active = null;
    }
  }

  async navAction(args = {}) {
    const action = String(args.action || args.mode || args.goal || '').toLowerCase();
    if (action === 'stop') return this.stop(args);
    if (action === 'goto' || action === 'move') return this.goto(args);
    if (action === 'mine') return this.mine(args);
    if (action === 'follow') return this.follow(args);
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
    throw new AgentError(CODES.INVALID_ARGS, 'Unknown custom navigation action "' + action + '"', { supported: ['goto', 'mine', 'follow', 'flee', 'surface', 'explore', 'stop'] });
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
      position: state?.position || null,
      state,
    };
  }
}
