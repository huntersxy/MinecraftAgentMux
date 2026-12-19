/**
 * High-level navigation for the Mineflayer protocol bot (Baritone-equivalent
 * goto / mine / follow / stop / status), built on mineflayer-pathfinder 2.4.5.
 *
 * - Movements are configured for survival traversal: digging, 1x1 towers,
 *   scaffolding blocks, parkour, sprinting, lava/fire avoidance, bedrock/etc.
 *   unbreakable blocks, bounded drop-down.
 * - Scaffolding blocks are auto-gathered (dirt/grass/log -> planks) when needed.
 * - A guard monitors health / lava / drowning / damage spikes and aborts with a
 *   structured reason before the bot dies; stuck detection nudges + replans and
 *   eventually fails with STUCK instead of looping forever.
 * - Every task returns a structured JSON object with taskId and can be cancelled
 *   at any time with mc_stop.
 */
import pathfinderPkg from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import { searchLoadedBlocks } from './block-search.js';
import { AgentError, CODES } from '../core/errors.js';
import { NavTaskStore, serializeTask } from '../core/nav-store.js';
import { blockKey, countHeld, FALLING_BLOCK, MINING_SKIP_BLOCKS, miningSpec, regionPositions, resumeMining } from '../core/mining.js';
import {
  NAV_REASONS,
  DEFAULT_GUARD,
  evaluateDanger,
  createStuckTracker,
  resetStuckTracker,
  updateStuckTracker,
  updateDamageWindow,
  isWaterBlockName,
} from '../core/nav-guard.js';
import { sleep, clampInt, finishWithin } from '../core/util.js';
import { createNavConfig, mergeNavConfig } from '../core/nav-config.js';
import { isHostileEntityName } from '../core/smelting-data.js';
import {
  classifyHostile,
  computeFleeOrigin,
  isSolidBarrierBlock,
  sampleBarrierPositions,
} from '../core/combat-tactics.js';

const { pathfinder, Movements, goals } = pathfinderPkg;

const SCAFFOLD_NAMES = [
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'mud',
  'stone', 'cobblestone', 'cobbled_deepslate', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff',
  'netherrack', 'sandstone', 'red_sandstone', 'basalt', 'smooth_basalt',
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks',
  'mangrove_planks', 'cherry_planks', 'bamboo_planks', 'crimson_planks', 'warped_planks',
];
const SCAFFOLD_NAME_SET = new Set(SCAFFOLD_NAMES);
const BLOCKS_TO_AVOID = [
  'fire', 'soul_fire', 'lava', 'magma_block', 'campfire', 'soul_campfire', 'sweet_berry_bush',
  'wither_rose', 'powder_snow', 'cactus', 'cobweb', 'tnt',
];
const BLOCKS_CANT_BREAK = [
  'bedrock', 'barrier', 'command_block', 'chain_command_block', 'repeating_command_block',
  'structure_block', 'jigsaw', 'end_portal_frame', 'end_portal', 'nether_portal', 'reinforced_deepslate',
  'ender_chest', 'trapped_chest',
];
const GATHER_BLOCKS = ['dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'mud',
  'oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'];
const LOG_TO_PLANKS = {
  oak_log: 'oak_planks', spruce_log: 'spruce_planks', birch_log: 'birch_planks', jungle_log: 'jungle_planks',
  acacia_log: 'acacia_planks', dark_oak_log: 'dark_oak_planks', mangrove_log: 'mangrove_planks', cherry_log: 'cherry_planks',
};
const UNBREAKABLE_GATHER_GUARD = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'bedrock', 'barrier']);

const r3 = (n) => (typeof n === 'number' ? Math.round(n * 1000) / 1000 : n);
const posObj = (p) => (p ? { x: r3(p.x), y: r3(p.y), z: r3(p.z) } : null);

function normalizeBlockName(name) {
  return String(name || '').trim().toLowerCase().replace(/^minecraft:/, '');
}

function summarizePathResult(res) {
  const path = Array.isArray(res?.path) ? res.path : [];
  return {
    status: res?.status ?? null,
    cost: typeof res?.cost === 'number' ? Math.round(res.cost * 100) / 100 : null,
    timeMs: typeof res?.time === 'number' ? Math.round(res.time) : null,
    visitedNodes: res?.visitedNodes ?? null,
    length: path.length,
    next: path.slice(0, 5).map((n) => ({
      x: r3(n.x),
      y: r3(n.y),
      z: r3(n.z),
      toBreak: Array.isArray(n.toBreak) ? n.toBreak.length : 0,
      toPlace: Array.isArray(n.toPlace) ? n.toPlace.length : 0,
    })),
  };
}

export class MineflayerNavigator {
  constructor({ bot, logger, config = null }) {
    this.bot = bot;
    this.logger = logger;
    this.config = config || {};
    this.guard = { ...DEFAULT_GUARD, ...(config?.navigation?.guard || config?.navGuard || {}) };
    this.navConfig = createNavConfig({
      dangerHealth: this.guard.dangerHealth,
      stuckMs: this.guard.stuckMs,
      maxStuckRecoveries: this.guard.maxStuckRecoveries,
      ...(config?.navigation?.settings || {}),
    });
    this.store = new NavTaskStore({ historyLimit: 20 });
    this._globalListeners = [];
    this._disposed = false;
    this._pausedGoal = null;
    this._pausedDynamic = false;
    this._setup();
    this._attachGlobalListeners();
  }

  getConfig() {
    return { ok: true, backend: 'mineflayer', config: { ...this.navConfig } };
  }

  setConfig(patch = {}) {
    const { config, changed } = mergeNavConfig(this.navConfig, patch);
    this.navConfig = config;
    this.guard.dangerHealth = config.dangerHealth;
    this.guard.stuckMs = config.stuckMs;
    this.guard.maxStuckRecoveries = config.maxStuckRecoveries;
    if (this.bot?.pathfinder) {
      this.movements = this._buildMovements(this.bot);
      try {
        this.bot.pathfinder.setMovements(this.movements);
      } catch {
        /* ignore */
      }
    }
    return { ok: true, backend: 'mineflayer', changed, config: { ...this.navConfig } };
  }

  /* ------------------------------ setup ---------------------------------- */

  _setup() {
    const bot = this.bot;
    if (!bot) return;
    if (!bot.pathfinder) {
      try {
        bot.loadPlugin(pathfinder);
      } catch (e) {
        this.logger?.warn?.('failed to load mineflayer-pathfinder plugin', e.message);
      }
    }
    if (bot.pathfinder && !this.movements) {
      this.movements = this._buildMovements(bot);
    }
    if (bot.pathfinder) {
      bot.pathfinder.thinkTimeout = clampInt(this.config?.navigation?.pathfinder?.thinkTimeoutMs, 1000, 60000, 10000);
      bot.pathfinder.tickTimeout = clampInt(this.config?.navigation?.pathfinder?.tickTimeoutMs, 10, 100, 50);
      bot.pathfinder.searchRadius = -1;
      bot.pathfinder.enablePathShortcut = false;
      bot.pathfinder.LOSWhenPlacingBlocks = true;
    }
  }

  _buildMovements(bot) {
    const reg = bot.registry;
    const mv = new Movements(bot);
    const nc = this.navConfig || createNavConfig();
    // Baritone-modeled survival traversal controlled by unified navConfig.
    mv.canDig = !!nc.allowBreak;
    // Disabled by default because mineflayer-pathfinder places 1x1 tower blocks before centering on the column,
    // walling itself off; prefer walking/staircase digging unless explicitly opted in via allow1by1towers=true.
    mv.allow1by1towers = !!nc.allow1by1towers;
    mv.allowParkour = !!nc.allowParkour;
    mv.allowSprinting = !!nc.allowSprint;
    mv.allowFreeMotion = false;
    mv.allowEntityDetection = true;
    mv.canOpenDoors = !!nc.canOpenDoors;
    mv.maxDropDown = nc.maxFallHeight ?? 3;
    mv.dontCreateFlow = !!nc.dontCreateFlow;
    mv.dontMineUnderFallingBlock = !!nc.dontMineUnderFallingBlock;
    mv.digCost = nc.digCost ?? 1;
    mv.placeCost = nc.placeCost ?? 1;
    // Penalize entering water so pathfinder strongly prefers dry land over diving into deep lakes/rivers
    mv.liquidCost = nc.avoidHazards ? 25 : 4;
    mv.scafoldingBlocks = [];
    if (nc.allowPlace) {
      for (const name of SCAFFOLD_NAMES) {
        const item = reg?.itemsByName?.[name];
        if (item && !mv.scafoldingBlocks.includes(item.id)) mv.scafoldingBlocks.push(item.id);
      }
    }
    if (nc.avoidHazards) {
      for (const name of BLOCKS_TO_AVOID) {
        const b = reg?.blocksByName?.[name];
        if (b) mv.blocksToAvoid.add(b.id);
      }
    }
    for (const name of [...BLOCKS_CANT_BREAK, ...(nc.blocksToAvoidBreaking || [])]) {
      const b = reg?.blocksByName?.[name];
      if (b) mv.blocksCantBreak.add(b.id);
    }
    if (nc.protectBuilds !== false && reg?.blocksByName) {
      for (const [name, b] of Object.entries(reg.blocksByName)) {
        if (b && this._isManMadeStructureBlockName(name)) {
          mv.blocksCantBreak.add(b.id);
        }
      }
    }
    return mv;
  }

  _buildFleeMovements(bot) {
    const mv = this._buildMovements(bot);
    mv.liquidCost = 80;
    mv.canDig = false;
    mv.allowParkour = true;
    mv.allowSprinting = true;
    mv.maxDropDown = Math.min(3, this.navConfig?.maxFallHeight ?? 3);
    // Avoid entering water when fleeing from dry land (don't block if already swimming!)
    const pos = bot.entity?.position?.floored?.();
    const feet = pos ? bot.blockAt?.(pos)?.name : null;
    const inWater = !!(bot.entity?.isInWater || isWaterBlockName(feet));
    if (!inWater && bot.registry?.blocksByName) {
      for (const wName of ['water', 'flowing_water']) {
        const wb = bot.registry.blocksByName[wName];
        if (wb) mv.blocksToAvoid.add(wb.id);
      }
    }
    return mv;
  }

  _applyMovements({ flee = false } = {}) {
    if (!this.bot?.pathfinder) throw new AgentError(CODES.ACTION_FAILED, 'mineflayer-pathfinder plugin is not available on this bot', { reason: 'PATHFINDER_UNAVAILABLE' });
    if (flee) {
      this.bot.pathfinder.setMovements(this._buildFleeMovements(this.bot));
      return;
    }
    if (!this.movements) this.movements = this._buildMovements(this.bot);
    this.bot.pathfinder.setMovements(this.movements);
  }

  _attachGlobalListeners() {
    const bot = this.bot;
    if (!bot) return;
    const add = (event, fn) => {
      bot.on(event, fn);
      this._globalListeners.push([event, fn]);
    };
    add('death', () => {
      const task = this.store.active;
      if (task && task.state === 'running') {
        this._finishTask(task, 'failed', { error: { code: CODES.ACTION_FAILED, reason: NAV_REASONS.DEATH, message: 'Bot died during the navigation task' } });
      }
    });
    add('end', (reason) => {
      const task = this.store.active;
      if (task && task.state === 'running') {
        this._finishTask(task, 'failed', { error: { code: CODES.NOT_CONNECTED, reason: NAV_REASONS.DISCONNECTED, message: `Connection ended during navigation: ${String(reason || '')}` } });
      }
    });
    add('health', () => {
      const task = this.store.active;
      if (!task || task.state !== 'running') return;
      task._damageWindow = updateDamageWindow(task._damageWindow, { health: bot.health, now: Date.now(), guard: this.guard });
      if (typeof bot.health === 'number' && bot.health <= 0) {
        // A single lethal hit (e.g. a long fall) can take health straight to 0
        // between two guard checks; report it as DEATH, not low health.
        this._finishTask(task, 'failed', {
          error: {
            code: CODES.ACTION_FAILED,
            reason: NAV_REASONS.DEATH,
            message: 'Bot died during the navigation task (lethal damage before the guard could intervene)',
            details: { health: bot.health, position: posObj(bot.entity?.position) },
          },
        });
        return;
      }
      if (typeof bot.health === 'number' && bot.health <= this.guard.dangerHealth) {
        this._finishTask(task, 'failed', {
          error: {
            code: CODES.ACTION_FAILED,
            reason: NAV_REASONS.DANGER_LOW_HEALTH,
            message: `Bot health dropped to ${bot.health} (<= ${this.guard.dangerHealth}); navigation aborted to avoid death`,
            details: { health: bot.health, position: posObj(bot.entity?.position) },
          },
        });
      }
    });
    add('diggingCompleted', (newBlock) => {
      const task = this.store.active;
      if (!task || task.state !== 'running') return;
      task.progress.blocksDug = (task.progress.blocksDug || 0) + 1;
      if (!task._dugBlocks) task._dugBlocks = [];
      const pos = newBlock?.position;
      if (pos && task._dugBlocks.length < 80) task._dugBlocks.push({ x: pos.x, y: pos.y, z: pos.z });
    });
  }

  dispose() {
    this._disposed = true;
    const task = this.store.active;
    if (task && task.state === 'running') this._finishTask(task, 'cancelled', { error: { code: CODES.CANCELLED, reason: NAV_REASONS.CANCELLED, message: 'Session disconnected' } });
    for (const [ev, fn] of this._globalListeners) {
      try {
        this.bot?.off?.(ev, fn);
      } catch {
        /* ignore */
      }
    }
    this._globalListeners = [];
  }

  /* --------------------------- task lifecycle ---------------------------- */

  _requireTaskFields(extra) {
    return {
      _startedAtMs: Date.now(),
      _stuck: createStuckTracker(),
      _damageWindow: updateDamageWindow(null, { health: this.bot?.health, now: Date.now(), guard: this.guard }),
      _lastPath: null,
      _currentGoal: null,
      _goal: null,
      _busy: false,
      _recovering: false,
      ...extra,
    };
  }

  _startTask(type, args, { timeoutMs, goal = null, extra = {} } = {}) {
    if (!this.bot || !this.bot.entity) throw new AgentError(CODES.NOT_IN_WORLD, 'Bot is not spawned in a world; cannot start navigation');
    this._cancelActive(`Superseded by a new ${type} task`);
    this._setup();
    this._applyMovements();
    const task = this.store.create({ type, args, goal });
    Object.assign(task, this._requireTaskFields(extra));
    task._startedAtMs = Date.now();
    task._deadline = task._startedAtMs + timeoutMs;
    task.timeoutMs = timeoutMs;
    task.backend = 'mineflayer';
    this.store.activate(task);
    task._monitor = setInterval(() => {
      try {
        this._monitorTask(task);
      } catch (e) {
        this.logger?.warn?.('navigation monitor error', e.message);
      }
    }, 500);
    return task;
  }

  _cancelActive(message) {
    const task = this.store.active;
    if (task && task.state === 'running') {
      this._finishTask(task, 'cancelled', { error: { code: CODES.CANCELLED, reason: NAV_REASONS.CANCELLED, message } });
      return task;
    }
    return null;
  }

  _addEvent(task, type, message, data) {
    this.store.addEvent(task, type, message, data);
  }

  _finishTask(task, state, { result = null, error = null } = {}) {
    if (!task || task.state !== 'running') return;
    const bot = this.bot;
    try {
      if (bot?.pathfinder) bot.pathfinder.setGoal(null);
    } catch {
      /* ignore */
    }
    try {
      if (bot?.clearControlStates) bot.clearControlStates();
    } catch {
      /* ignore */
    }
    try {
      if (bot?.stopDigging) bot.stopDigging();
    } catch {
      /* ignore */
    }
    try {
      if (bot?.deactivateItem) bot.deactivateItem();
    } catch {
      /* ignore */
    }
    if (task._monitor) {
      clearInterval(task._monitor);
      task._monitor = null;
    }
    task._currentGoal = null;
    task._busy = false;
    task.progress = { ...task.progress, ...this._liveProgress(task) };
    if (result && task._startPos && !result.start) result.start = task._startPos;
    if (result && bot?.entity?.position && !result.end) result.end = posObj(bot.entity.position);
    if (error && !error.details) error.details = { position: posObj(bot?.entity?.position), health: bot?.health ?? null };
    this.store.finish(task, state, { result, error });
    for (const r of [...task._abortResolvers]) {
      try {
        r({ ok: false, reason: error?.reason || 'ABORTED', error, cancelled: state === 'cancelled' });
      } catch {
        /* ignore */
      }
    }
    task._abortResolvers.clear();
    if (task._runPromise) task._runPromise.catch(() => {});
  }

  _remainingMs(task) {
    return Math.max(0, task._deadline - Date.now());
  }

  _liveProgress(task) {
    const bot = this.bot;
    const p = bot?.entity?.position;
    const prog = {
      position: posObj(p),
      health: bot?.health ?? null,
      food: bot?.food ?? null,
      stuckAttempts: task._stuck?.attempts ?? 0,
      path: task._lastPath || null,
      pathing: !!(bot?.pathfinder?.isMoving?.()),
      mining: !!(bot?.pathfinder?.isMining?.() || bot?.targetDigBlock),
      building: !!(bot?.pathfinder?.isBuilding?.()),
    };
    if (task.type === 'goto' && task._goal && p) {
      try {
        const g = task._goal;
        if (typeof g.x === 'number' && typeof g.z === 'number') {
          const dx = Math.floor(p.x) - g.x;
          const dz = Math.floor(p.z) - g.z;
          const dy = typeof g.y === 'number' ? Math.floor(p.y) - g.y : null;
          prog.distanceToGoal = r3(Math.sqrt(dx * dx + dz * dz + (dy === null ? 0 : dy * dy)));
          prog.atGoal = !!g.isEnd?.(p.floored());
        } else if (typeof g.x === 'number') {
          prog.distanceToGoal = r3(Math.hypot(p.x - g.x, p.z - g.z));
        }
      } catch {
        /* ignore */
      }
    }
    if (task.type === 'follow' && task._targetEntity?.position && p) {
      prog.target = { id: task._targetEntity.id ?? null, name: task._targetEntity.name ?? task._targetEntity.username ?? null, position: posObj(task._targetEntity.position) };
      prog.distance = r3(p.distanceTo(task._targetEntity.position));
    }
    return prog;
  }

  /* ------------------------------- monitor ------------------------------- */

  _isAtGoal(task, pos) {
    if (!pos) return false;
    if (task.type === 'goto' && task._goal?.isEnd) {
      try {
        return !!task._goal.isEnd(pos.floored()) || !!task._goal.isEnd(pos.floored().offset(0, 1, 0));
      } catch {
        return false;
      }
    }
    if (task.type === 'follow' && task._targetEntity && task._targetEntity.isValid !== false && task._targetEntity.position) {
      return task._targetEntity.position.distanceTo(pos) <= (task._followDistance || 3) + 0.75;
    }
    return false;
  }

  _monitorTask(task) {
    if (task.state !== 'running' || this._disposed) return;
    const bot = this.bot;
    const now = Date.now();
    if (!bot || !bot.entity) {
      this._finishTask(task, 'failed', { error: { code: CODES.NOT_IN_WORLD, reason: NAV_REASONS.DISCONNECTED, message: 'Bot is no longer in a world' } });
      return;
    }
    if (typeof bot.health === 'number' && bot.health <= 0) {
      this._finishTask(task, 'failed', { error: { code: CODES.ACTION_FAILED, reason: NAV_REASONS.DEATH, message: 'Bot died during navigation', details: { position: posObj(bot.entity.position) } } });
      return;
    }
    const pos = bot.entity.position;
    if (!pos) return;
    task._damageWindow = updateDamageWindow(task._damageWindow, { health: bot.health, now, guard: this.guard });
    task.progress = { ...task.progress, ...this._liveProgress(task) };
    // Danger checks
    if (!task._recovering) {
      const floored = pos.floored();
      const feetBlock = bot.blockAt(floored);
      const headBlock = bot.blockAt(floored.offset(0, 1, 0));
      const feetName = feetBlock?.name;
      const headName = headBlock?.name;
      const inLava = !!(bot.entity.isInLava || feetName === 'lava' || headName === 'lava' || feetName === 'flowing_lava' || headName === 'flowing_lava');
      const inWater = !!(bot.entity.isInWater || isWaterBlockName(feetName) || isWaterBlockName(headName));
      const effectiveGuard = task._guardOverrides ? { ...this.guard, ...task._guardOverrides } : this.guard;
      const danger = evaluateDanger({ dead: false, health: bot.health, oxygen: bot.oxygenLevel, inLava, inWater, feetBlock: feetName, headBlock: headName, damageWindow: task._damageWindow }, effectiveGuard);
      if (danger) {
        this._handleDanger(task, danger, { pos, feetName, headName, inLava, inWater });
        if (task.state !== 'running') return;
      }
      // Active hostile mob avoidance during navigation (honours navConfig.avoidHostileMobs & hostileAvoidRadius)
      const isFleeTask = task.goal?.kind === 'invert';
      const gm = String(bot.game?.gameMode || '').toLowerCase();
      if (!isFleeTask && gm !== 'creative' && gm !== 'spectator' && this.navConfig.avoidHostileMobs !== false && this.navConfig.hostileAvoidRadius > 0) {
        const threats = this._findReachableHostiles(this.navConfig.hostileAvoidRadius);
        if (threats.length) {
          const explosive = threats.find((t) => t.profile.archetype === 'explosive' && t.distance <= Math.min(4.5, this.navConfig.hostileAvoidRadius));
          const extreme = threats.find((t) => t.profile.archetype === 'extreme');
          const closeDamaging = (task._damageWindow?.lost || 0) > 0 && threats.find((t) => t.distance <= 4.0);
          const critical = explosive || extreme || closeDamaging;
          if (critical) {
            const fleeOrigin = computeFleeOrigin(pos, threats);
            this._handleDanger(
              task,
              {
                kind: 'hostile',
                reason: NAV_REASONS.DANGER_HOSTILE,
                message: `Hostile ${critical.entity.name} (${Math.round(critical.distance * 10) / 10}m) threatens navigation`,
                details: {
                  threat: critical.entity.name,
                  archetype: critical.profile.archetype,
                  distance: Math.round(critical.distance * 10) / 10,
                  threatCount: threats.length,
                  fleeOrigin,
                },
              },
              { pos, feetName, headName, inLava, inWater },
            );
            if (task.state !== 'running') return;
          }
        }
      }
    }
    // Timeout
    if (now >= task._deadline) {
      if (task.type === 'follow') {
        this._finishTask(task, 'completed', {
          result: {
            following: true,
            endedBy: 'timeout',
            ...this._followSummary(task),
          },
        });
      } else {
        const collected = task.type === 'mine' && task._collectedBefore
          ? this._inventoryDelta(task._collectedBefore, this._inventoryCounts())
          : undefined;
        const resumeState = task.progress?.resumeState || null;
        this._finishTask(task, 'failed', {
          result: task.type === 'mine' ? { mined: task.progress?.mined || 0, remaining: task.progress?.remaining ?? null, collected, resumeState } : null,
          error: {
            code: CODES.TIMEOUT,
            reason: NAV_REASONS.TIMEOUT,
            message: `${task.type} task timed out after ${task.timeoutMs}ms${task.type === 'mine' ? ` (mined ${task.progress?.mined || 0}/${task.progress?.requested || '?'}, pass resumeTaskId="${task.taskId}" to continue)` : ''}`,
            details: { position: posObj(pos), progress: task.progress, lastPath: task._lastPath || null, ...(collected ? { collected } : {}), ...(resumeState ? { resumeState } : {}) },
          },
        });
      }
      return;
    }
    if (task._recovering || task._paused) return;
    // Stuck detection
    const busy = !!(task._busy || bot.targetDigBlock || bot.pathfinder?.isMining?.() || bot.pathfinder?.isBuilding?.());
    const atGoal = this._isAtGoal(task, pos);
    const st = updateStuckTracker(task._stuck, { pos, now, busy, atGoal, guard: this.guard });
    task.progress.stuckAttempts = task._stuck.attempts;
    if (st.status === 'stuck_recover') {
      task.progress.stuckRecoveries = (task.progress.stuckRecoveries || 0) + 1;
      this._addEvent(task, 'stuck_recovery', `no movement for ${Math.round(st.idleMs)}ms; recovery attempt ${st.attempts}`, { attempts: st.attempts });
      this._recoverStuck(task);
    } else if (st.status === 'stuck_limit') {
      this._finishTask(task, 'failed', {
        error: {
          code: CODES.ACTION_FAILED,
          reason: NAV_REASONS.STUCK,
          message: `Navigation stuck at (${r3(pos.x)}, ${r3(pos.y)}, ${r3(pos.z)}) after ${st.attempts - 1} recovery attempts`,
          details: { position: posObj(pos), attempts: st.attempts, goal: task.goal, lastPath: task._lastPath || null },
        },
      });
    }
  }

  _handleDanger(task, danger, { pos, feetName, headName }) {
    this._addEvent(task, 'danger', danger.message, { kind: danger.kind, health: this.bot.health, feet: feetName, head: headName });
    if (danger.kind === 'lava') {
      task._lavaRecoveries = (task._lavaRecoveries || 0) + 1;
      if (task._lavaRecoveries <= 2 && (this.bot.health ?? 20) > this.guard.dangerHealth) {
        this._recoverLava(task);
        return;
      }
      this._finishTask(task, 'failed', {
        error: { code: CODES.ACTION_FAILED, reason: NAV_REASONS.DANGER_LAVA, message: `Bot is in lava and could not escape: ${danger.message}`, details: { position: posObj(pos), health: this.bot.health, lavaRecoveries: task._lavaRecoveries } },
      });
      return;
    }
    if (danger.kind === 'drowning') {
      task._drowningRecoveries = (task._drowningRecoveries || 0) + 1;
      if (task._drowningRecoveries <= 2) {
        this._recoverDrowning(task);
        return;
      }
      this._finishTask(task, 'failed', {
        error: { code: CODES.ACTION_FAILED, reason: NAV_REASONS.DANGER_DROWNING, message: `Bot is drowning and could not surface: ${danger.message}`, details: { position: posObj(pos), oxygen: this.bot.oxygenLevel, health: this.bot.health } },
      });
      return;
    }
    if (danger.kind === 'hostile') {
      task._hostileRecoveries = (task._hostileRecoveries || 0) + 1;
      const effectiveDangerHp = task._guardOverrides?.dangerHealth ?? this.guard.dangerHealth;
      if (task._hostileRecoveries <= 2 && (this.bot.health ?? 20) > effectiveDangerHp && danger.details?.archetype !== 'extreme') {
        this._recoverHostile(task, danger);
        return;
      }
      this._finishTask(task, 'failed', {
        error: {
          code: CODES.ACTION_FAILED,
          reason: NAV_REASONS.DANGER_HOSTILE,
          message: `${danger.message}; navigation aborted to avoid hostile encounter`,
          details: { position: posObj(pos), health: this.bot.health, hostileRecoveries: task._hostileRecoveries, ...danger.details },
        },
      });
      return;
    }
    // low_health / damage_spike / death => abort before dying
    this._finishTask(task, 'failed', {
      error: {
        code: CODES.ACTION_FAILED,
        reason: danger.reason,
        message: `${danger.message}; navigation aborted to avoid death`,
        details: { position: posObj(pos), health: this.bot.health, food: this.bot.food, ...danger.details },
      },
    });
  }

  _recoverStuck(task) {
    if (task.state !== 'running' || task._recovering) return;
    task._recovering = true;
    (async () => {
      const bot = this.bot;
      try {
        try {
          bot.pathfinder.setGoal(null);
        } catch {}
        try {
          bot.clearControlStates();
        } catch {}
        // If pathfinder got stuck trying to pillar vertically (`toPlace > 0`), disable scaffolding
        // on this movement plan so replanning switches to walking/digging stairs instead of jumping in place.
        if (task._lastPath?.next?.some((n) => n.toPlace > 0) && this.movements?.scafoldingBlocks?.length) {
          this.movements.scafoldingBlocks = [];
          try {
            bot.pathfinder.setMovements(this.movements);
          } catch {}
          this._addEvent(task, 'stuck_disable_pillar', 'disabled scaffolding after stuck vertical pillar; switching to dig/walk path');
        }
        // Baritone-inspired unstuck: if breaking is allowed, try clearing a breakable block directly ahead at head/feet level.
        let brokeObstacle = false;
        if (this.navConfig?.allowBreak && bot.entity?.position) {
          try {
            const yaw = bot.entity.yaw || 0;
            const dx = -Math.sin(yaw);
            const dz = -Math.cos(yaw);
            const stepX = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) : 0;
            const stepZ = Math.abs(dz) > Math.abs(dx) ? Math.sign(dz) : 0;
            const base = bot.entity.position.floored();
            for (const dy of [1, 0]) {
              const p = base.offset(stepX, dy, stepZ);
              const blk = bot.blockAt(p);
              if (blk && blk.boundingBox === 'block' && !MINING_SKIP_BLOCKS.has(blk.name) && this._isSafeToBreak(p)
                && !this.navConfig.blocksToAvoidBreaking.includes(blk.name)
                && (!this.navConfig.protectBuilds || !this._isLikelyPlayerStructure(p, blk))) {
                const tool = this.navConfig?.autoTool !== false ? this._bestTool(blk) : null;
                if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand').catch(() => {});
                if (task.state !== 'running') return;
                brokeObstacle = await finishWithin(bot.dig(blk, true), 2000);
                if (!brokeObstacle) bot.stopDigging?.();
                break;
              }
            }
          } catch {
            /* fall through to directional nudge */
          }
        }
        if (!brokeObstacle) {
          const dir = ['left', 'right', 'forward', 'back'][(task._stuck.attempts - 1) % 4];
          try {
            bot.setControlState('jump', true);
            bot.setControlState(dir === 'back' ? 'back' : dir === 'forward' ? 'forward' : dir, true);
          } catch {}
          await sleep(450);
          try {
            bot.clearControlStates();
          } catch {}
        }
      } finally {
        task._recovering = false;
        if (task.state === 'running' && this.bot === bot && task._currentGoal) {
          // Replan toward the current goal (dynamic for follow).
          task._stuck.lastPos = null;
          task._stuck.lastProgressAt = Date.now();
          try {
            bot.pathfinder.setGoal(task._currentGoal, task.type === 'follow');
          } catch {
            /* ignore */
          }
        }
      }
    })().catch(() => {});
  }

  _findReachableHostiles(maxRadius = 12, { includeProvoked = false } = {}) {
    const bot = this.bot;
    const self = bot?.entity?.position;
    if (!self) return [];
    const out = [];
    for (const e of Object.values(bot.entities || {})) {
      if (!e || e === bot.entity || !e.position) continue;
      const profile = classifyHostile(e.name);
      if (!profile.hostile) continue;
      if (profile.passiveUntilProvoked && !includeProvoked) continue;
      const distance = e.position.distanceTo(self);
      if (distance > maxRadius) continue;
      const probes = sampleBarrierPositions(self, e.position);
      let blocked = false;
      for (const p of probes) {
        if (isSolidBarrierBlock(bot.blockAt(new Vec3(p.x, p.y, p.z)))) {
          blocked = true;
          break;
        }
      }
      if (!blocked) out.push({ entity: e, profile, distance });
    }
    out.sort((a, b) => a.distance - b.distance);
    return out;
  }

  _recoverHostile(task, danger) {
    if (task._recovering || task._paused) return;
    task._recovering = true;
    (async () => {
      const bot = this.bot;
      try {
        const origin = danger?.details?.fleeOrigin || bot.entity?.position;
        if (origin) {
          this._applyMovements({ flee: true });
          const fleeGoal = new goals.GoalInvert(new goals.GoalNearXZ(origin.x, origin.z, 10));
          try {
            bot.pathfinder.setGoal(fleeGoal, false);
          } catch {}
          await sleep(1200);
          try {
            bot.pathfinder.setGoal(null);
            this._applyMovements();
          } catch {}
        }
      } finally {
        task._recovering = false;
        if (task.state === 'running' && this.bot === bot && task._currentGoal) {
          task._stuck.lastPos = null;
          task._stuck.lastProgressAt = Date.now();
          try {
            bot.pathfinder.setGoal(task._currentGoal, task.type === 'follow');
          } catch {}
        }
      }
    })().catch(() => {});
  }

  _recoverLava(task) {
    if (task._recovering || task._paused) return;
    task._recovering = true;
    (async () => {
      const bot = this.bot;
      try {
        try {
          bot.pathfinder.setGoal(null);
        } catch {}
        // Walk/jump toward the nearest nearby column that has no lava at feet/head.
        const pos = bot.entity.position.floored();
        let best = null;
        for (let dx = -4; dx <= 4; dx++) {
          for (let dz = -4; dz <= 4; dz++) {
            if (dx === 0 && dz === 0) continue;
            const d = Math.hypot(dx, dz);
            if (d > 4.5) continue;
            for (let dy = 0; dy <= 1; dy++) {
              const feet = bot.blockAt(pos.offset(dx, dy, dz));
              const head = bot.blockAt(pos.offset(dx, dy + 1, dz));
              const below = bot.blockAt(pos.offset(dx, dy - 1, dz));
              const safeName = (b) => b && !['lava', 'flowing_lava', 'fire', 'soul_fire'].includes(b.name) && b.boundingBox !== 'block';
              if (safeName(feet) && safeName(head) && below && below.boundingBox === 'block' && !['lava', 'flowing_lava'].includes(below.name)) {
                if (!best || d < best.d) best = { d, dx, dy, dz };
              }
            }
          }
        }
        if (best) {
          const target = pos.offset(best.dx, best.dy, best.dz);
          await bot.lookAt(new Vec3(target.x + 0.5, bot.entity.position.y + 1.2, target.z + 0.5), true).catch(() => {});
        }
        try {
          bot.setControlState('forward', true);
          bot.setControlState('jump', true);
          bot.setControlState('sprint', true);
        } catch {}
        await sleep(1200);
        try {
          bot.clearControlStates();
        } catch {}
      } finally {
        task._recovering = false;
        if (task.state === 'running' && this.bot === bot && task._currentGoal) {
          task._stuck.lastPos = null;
          task._stuck.lastProgressAt = Date.now();
          try {
            bot.pathfinder.setGoal(task._currentGoal, task.type === 'follow');
          } catch {}
        }
      }
    })().catch(() => {});
  }

  _recoverDrowning(task) {
    if (task._recovering || task._paused) return;
    task._recovering = true;
    (async () => {
      const bot = this.bot;
      try {
        try {
          bot.clearControlStates();
          bot.setControlState('jump', true);
        } catch {}
        await sleep(1200);
        try {
          bot.clearControlStates();
        } catch {}
      } finally {
        task._recovering = false;
        if (task.state === 'running' && this.bot === bot && task._currentGoal) {
          task._stuck.lastPos = null;
          task._stuck.lastProgressAt = Date.now();
          try {
            bot.pathfinder.setGoal(task._currentGoal, task.type === 'follow');
          } catch {}
        }
      }
    })().catch(() => {});
  }

  /* --------------------------- goal driving helper ----------------------- */

  _driveToGoal(task, goal, { timeoutMs = 30000, fastFailPartialMs = 0, thinkTimeoutMs = null } = {}) {
    const bot = this.bot;
    if (!task || task.state !== 'running') return Promise.resolve({ ok: false, reason: NAV_REASONS.CANCELLED });
    task._currentGoal = goal;
    resetStuckTracker(task._stuck, Date.now());
    task._stuck.lastProgressAt = Date.now();
    const prevThink = bot.pathfinder?.thinkTimeout;
    if (thinkTimeoutMs && bot.pathfinder) {
      bot.pathfinder.thinkTimeout = thinkTimeoutMs;
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let noPathTimer = null;
      let partialTimer = null;
      let startPos = bot.entity?.position ? bot.entity.position.clone() : null;
      let lastMoveAt = Date.now();
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (noPathTimer) clearTimeout(noPathTimer);
        if (partialTimer) clearTimeout(partialTimer);
        if (thinkTimeoutMs && bot.pathfinder && prevThink !== undefined) {
          bot.pathfinder.thinkTimeout = prevThink;
        }
        try {
          bot.off('goal_reached', onReach);
          bot.off('path_update', onPath);
        } catch {}
        task._abortResolvers.delete(onAbort);
      };
      const done = (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };
      const onReach = (g) => {
        if (g === goal) done({ ok: true });
      };
      const onPath = (res) => {
        task._lastPath = summarizePathResult(res);
        if (task._goal === goal || task._lastPath) task.progress.path = task._lastPath;
        if (bot.entity?.position && startPos && bot.entity.position.distanceTo(startPos) >= 0.45) {
          startPos = bot.entity.position.clone();
          lastMoveAt = Date.now();
        }
        if (res?.status === 'noPath') {
          if (!noPathTimer) {
            noPathTimer = setTimeout(() => {
              noPathTimer = null;
              done({ ok: false, reason: NAV_REASONS.NO_PATH });
            }, fastFailPartialMs ? 220 : 350);
          }
        } else if (res?.status === 'partial' && fastFailPartialMs > 0) {
          if (noPathTimer) { clearTimeout(noPathTimer); noPathTimer = null; }
          if (!partialTimer) {
            partialTimer = setTimeout(() => {
              partialTimer = null;
              const cur = bot.entity?.position;
              const moved = cur && startPos ? cur.distanceTo(startPos) : 0;
              if (moved < 0.45 && Date.now() - lastMoveAt >= fastFailPartialMs - 200) {
                done({ ok: false, reason: NAV_REASONS.NO_PATH, partial: true });
              }
            }, fastFailPartialMs);
          }
        } else if (res?.status === 'success' || res?.status === 'partial') {
          if (noPathTimer) { clearTimeout(noPathTimer); noPathTimer = null; }
          if (partialTimer && res?.status === 'success') { clearTimeout(partialTimer); partialTimer = null; }
        }
      };
      const onAbort = (res) => done({ ...res, aborted: true });
      task._abortResolvers.add(onAbort);
      bot.on('goal_reached', onReach);
      bot.on('path_update', onPath);
      timer = setTimeout(() => done({ ok: false, reason: NAV_REASONS.TIMEOUT }), Math.max(1000, Math.min(timeoutMs, this._remainingMs(task) || timeoutMs)));
      try {
        bot.pathfinder.setGoal(goal, false);
      } catch (e) {
        done({ ok: false, reason: NAV_REASONS.INTERNAL_ERROR, error: e.message });
      }
    });
  }

  /**
   * Run a short internal pathfinder drive (approach a block / pick up a drop)
   * with the task marked busy, so the 500ms monitor does not run its own stuck
   * recovery against the same goal. These drives have their own timeout.
   */
  async _internalDrive(task, goal, timeoutMs, opts = {}) {
    const previous = task._busy;
    task._busy = true;
    try {
      return await this._driveToGoal(task, goal, { timeoutMs, ...opts });
    } finally {
      task._busy = previous;
      if (task.state === 'running') task._stuck.lastProgressAt = Date.now();
    }
  }

  /* ------------------------------ scaffolding ---------------------------- */

  _scaffoldCount() {
    try {
      const items = this.bot.inventory?.items?.() || [];
      let n = 0;
      for (const it of items) {
        if (SCAFFOLD_NAME_SET.has(it.name) || /_planks$/.test(it.name)) n += it.count;
      }
      return n;
    } catch {
      return 0;
    }
  }

  _bestTool(block) {
    const bot = this.bot;
    let fastest;
    try {
      fastest = block.digTime(null, false, false, false, [], bot.entity?.effects || {});
    } catch {
      return null;
    }
    let best = null;
    const modTools = bot._moddedRegistry?.tools || null;
    for (const item of bot.inventory?.items?.() || []) {
      const isModTool = Boolean(modTools && modTools[item.name]);
      if (!isModTool && !/_(pickaxe|axe|shovel|hoe|sword)$/.test(item.name) && item.name !== 'shears') continue;
      let t;
      try {
        t = block.digTime(item.type, false, false, false, [], bot.entity?.effects || {});
      } catch {
        continue;
      }
      if (Number.isFinite(t) && t < fastest - 0.01) {
        fastest = t;
        best = item;
      }
    }
    return best;
  }

  _findGatherTarget(avoidSet = null) {
    const bot = this.bot;
    const reg = bot.registry;
    if (!reg) return null;
    const ids = GATHER_BLOCKS.map((n) => reg.blocksByName?.[n]?.id).filter((x) => x !== undefined);
    if (!ids.length) return null;
    let positions = [];
    try {
      positions = searchLoadedBlocks(bot, ids, 5, 24).positions;
    } catch {
      return null;
    }
    const p = bot.entity.position;
    const eye = p.offset(0, (bot.entity.height || 1.62) * 0.85, 0);
    let best = null;
    for (const pos of positions) {
      const block = bot.blockAt(pos);
      if (!block || !block.diggable || UNBREAKABLE_GATHER_GUARD.has(block.name)) continue;
      if (avoidSet && avoidSet.has(block.name)) continue;
      if (this.navConfig?.blocksToAvoidBreaking?.includes(block.name)) continue;
      if (pos.x === Math.floor(p.x) && pos.z === Math.floor(p.z) && (pos.y === Math.floor(p.y) || pos.y === Math.floor(p.y) - 1)) continue;
      const d = eye.distanceTo(pos.offset(0.5, 0.5, 0.5));
      if (d > 4.2 || (best && d >= best.d)) continue;
      if (!this._isSafeToBreak(pos)) continue;
      if (this.navConfig?.protectBuilds !== false && this._isLikelyPlayerStructure(pos, block)) continue;
      try {
        if (typeof bot.canDigBlock === 'function' && !bot.canDigBlock(block)) continue;
      } catch {
        /* ignore */
      }
      if (!best || d < best.d) best = { block, d };
    }
    return best?.block || null;
  }

  async _craftPlanks(avoidLogs = null, avoidPlanks = null, limit = Infinity, task = null) {
    const bot = this.bot;
    let crafted = 0;
    try {
      const items = bot.inventory?.items?.() || [];
      for (const it of items) {
        const planksName = LOG_TO_PLANKS[it.name];
        if (!planksName) continue;
        if (avoidLogs && avoidLogs.has(it.name)) continue;
        if (avoidPlanks && avoidPlanks.has(planksName)) continue;
        const planks = bot.registry?.itemsByName?.[planksName];
        if (!planks) continue;
        for (let i = 0; i < it.count; i++) {
          if (crafted >= limit || (task && task.state !== 'running')) return crafted;
          let recipes = [];
          try {
            recipes = bot.recipesFor(planks.id, null, 1, null) || [];
          } catch {
            recipes = [];
          }
          if (!recipes.length) break;
          try {
            await bot.craft(recipes[0], 1, null);
            crafted += 4;
            await sleep(80);
          } catch {
            break;
          }
        }
      }
    } catch {
      /* best effort */
    }
    return crafted;
  }

  async _ensureScaffolding(task, { min = 8, budgetMs = 2200, avoid = null } = {}) {
    const bot = this.bot;
    const start = Date.now();
    const previousBusy = task._busy;
    const dugBefore = task.progress.blocksDug || 0;
    task._busy = true;
    const avoidSet = avoid && avoid.length ? new Set(avoid) : null;
    const avoidPlanks = avoidSet ? new Set([...avoidSet].filter((n) => /_planks$/.test(n))) : null;
    let have = this._scaffoldCount();
    if (have >= min || !this.navConfig.allowBreak || !this.navConfig.allowPlace) {
      task._busy = previousBusy;
      task.progress.scaffoldDug = 0;
      return { scaffoldBlocks: have, gathered: 0, crafted: 0, blocksDug: 0 };
    }
    let gathered = 0;
    let crafted = 0;
    while (have < min && Date.now() - start < budgetMs && task.state === 'running') {
      const block = this._findGatherTarget(avoidSet);
      if (!block) break;
      try {
        const tool = this._bestTool(block);
        if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand').catch(() => {});
        else if (!tool) await this._unequipDurabilityTool().catch(() => {});
        if (task.state !== 'running' || !this._isSafeToBreak(block.position) || this._isUnsafeDigUnderFeet(block.position)) break;
        const dug = await finishWithin(bot.dig(block, true), 2500);
        if (!dug) {
          bot.stopDigging?.();
          break;
        }
        gathered += 1;
        await sleep(120);
        if (/log$/i.test(block.name)) {
          crafted += await this._craftPlanks(avoidSet, avoidPlanks, min - have, task);
        }
      } catch {
        break;
      }
      have = this._scaffoldCount();
    }
    task._busy = previousBusy;
    task.progress.scaffoldDug = (task.progress.blocksDug || 0) - dugBefore;
    if (gathered || crafted) this._addEvent(task, 'scaffolding', `gathered ${gathered} block(s), crafted ${crafted} plank(s); scaffold supply=${have}`, { have, gathered, crafted });
    return { scaffoldBlocks: have, gathered, crafted, blocksDug: task.progress.scaffoldDug };
  }

  /* -------------------------------- goto --------------------------------- */

  _resolveEntityTarget({ target, player, username, entityId, type, name }) {
    const bot = this.bot;
    const wanted = target || player || username;
    if (entityId !== undefined && entityId !== null) {
      const e = bot.entities?.[Number(entityId)];
      if (!e) throw new AgentError(CODES.ACTION_FAILED, `Entity id ${entityId} is not loaded`, { reason: NAV_REASONS.TARGET_NOT_FOUND });
      return e;
    }
    if (wanted) {
      const key = String(wanted).toLowerCase();
      const p = Object.entries(bot.players || {}).find(([n]) => n.toLowerCase() === key);
      if (p?.[1]?.entity) return p[1].entity;
      const e = Object.values(bot.entities || {}).find((en) => en && en !== bot.entity && en.position && (String(en.username || '').toLowerCase() === key || String(en.name || '').toLowerCase() === key));
      if (e) return e;
      throw new AgentError(CODES.ACTION_FAILED, `Player/entity "${wanted}" is not visible (no entity loaded)`, { reason: NAV_REASONS.TARGET_NOT_FOUND, target: wanted });
    }
    const wantedType = type || name;
    if (wantedType) {
      const key = String(wantedType).toLowerCase().replace(/^minecraft:/, '');
      const list = Object.values(bot.entities || {})
        .filter((en) => en && en !== bot.entity && en.position)
        .filter((en) => {
          const n = String(en.name || '').toLowerCase().replace(/^minecraft:/, '');
          const t = String(en.type || en.kind || '').toLowerCase();
          return n === key || n.includes(key) || t === key;
        })
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
      if (list.length) return list[0];
      throw new AgentError(CODES.ACTION_FAILED, `Entity matching "${wantedType}" is not visible`, { reason: NAV_REASONS.TARGET_NOT_FOUND });
    }
    throw new AgentError(CODES.INVALID_ARGS, 'goto requires x,y,z (or x,z), or target/player/entityId/type');
  }

  _buildGotoPlan(args) {
    const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
    let x = num(args.x);
    let y = num(args.y);
    let z = num(args.z);
    const hasBlock = typeof args.block === 'string' && args.block.trim().length > 0;
    const hasTarget = args.target !== undefined || args.player !== undefined || args.username !== undefined || args.entityId !== undefined || args.type !== undefined;
    let entity = null;
    let matchedBlock = null;
    if (hasBlock && (x === null || z === null)) {
      const bName = normalizeBlockName(args.block);
      const bDef = this.bot.registry?.blocksByName?.[bName];
      if (!bDef) throw new AgentError(CODES.INVALID_ARGS, `Unknown block "${bName}"`);
      const rad = clampInt(args.radius, 2, 128, 48);
      const found = searchLoadedBlocks(this.bot, [bDef.id], rad, 1).positions;
      if (!found.length) throw new AgentError(CODES.ACTION_FAILED, `No "${bName}" block found within ${rad} blocks`, { reason: NAV_REASONS.NO_LOCATIONS });
      matchedBlock = { name: bName, x: found[0].x, y: found[0].y, z: found[0].z };
      x = found[0].x;
      y = found[0].y;
      z = found[0].z;
    } else if (hasTarget && (x === null || z === null)) {
      entity = this._resolveEntityTarget(args);
      x = entity.position.x;
      y = entity.position.y;
      z = entity.position.z;
    }
    const rawGoal = String(args.goal || args.mode || '').toLowerCase();
    if ((rawGoal === 'y' || (x === null && z === null && Number.isFinite(y))) && Number.isFinite(y)) {
      const ty = Math.floor(y);
      return {
        goal: new goals.GoalY(ty),
        goalDesc: { kind: 'y', y: ty },
        fallbackGoal: null,
        fallbackDesc: null,
        entity: null,
        matchedBlock: null,
        target: { x: null, y: ty, z: null, range: 0 },
      };
    }
    if (!Number.isFinite(x) || !Number.isFinite(z)) throw new AgentError(CODES.INVALID_ARGS, 'goto requires finite x and z coordinates (y optional), y alone, a block name, or a visible target/player');
    const range = clampInt(args.range, 0, 32, matchedBlock ? 3 : entity ? 2 : 1);
    const mode = rawGoal || (matchedBlock || entity ? 'near' : y === null || !Number.isFinite(y) ? 'xz' : 'near');
    let goal;
    let goalDesc;
    let fallbackGoal = null;
    let fallbackDesc = null;
    if (mode === 'invert' || mode === 'flee') {
      const fleeDist = clampInt(args.distance ?? args.range, 4, 64, 16);
      // Always use horizontal GoalNearXZ so fleeing sprints across dry ground instead of diving deep underwater!
      const base = new goals.GoalNearXZ(x, z, fleeDist);
      goal = new goals.GoalInvert(base);
      goalDesc = { kind: 'invert', x: r3(x), y: y === null ? null : r3(y), z: r3(z), distance: fleeDist };
    } else if (mode === 'block' || mode === 'exact') {
      if (!Number.isFinite(y)) throw new AgentError(CODES.INVALID_ARGS, 'goal="block"/"exact" requires y');
      goal = new goals.GoalBlock(Math.floor(x), Math.floor(y), Math.floor(z));
      goalDesc = { kind: 'block', x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
      fallbackGoal = new goals.GoalNear(Math.floor(x), Math.floor(y), Math.floor(z), 2);
      fallbackDesc = { kind: 'near', x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), range: 2 };
    } else if (mode === 'xz' || !Number.isFinite(y)) {
      goal = new goals.GoalXZ(Math.floor(x), Math.floor(z));
      goalDesc = { kind: 'xz', x: Math.floor(x), z: Math.floor(z) };
    } else {
      goal = new goals.GoalNear(x, y, z, range);
      goalDesc = { kind: 'near', x: r3(x), y: r3(y), z: r3(z), range, ...(matchedBlock ? { block: matchedBlock.name } : {}) };
      const wider = Math.max(range + 3, 4);
      fallbackGoal = new goals.GoalNear(x, y, z, wider);
      fallbackDesc = { kind: 'near', x: r3(x), y: r3(y), z: r3(z), range: wider };
    }
    return { goal, goalDesc, fallbackGoal, fallbackDesc, entity, matchedBlock, target: { x: r3(x), y: y === null ? null : r3(y), z: r3(z), range } };
  }

  async goto(args = {}) {
    const plan = this._buildGotoPlan(args);
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 180000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const isFlee = plan.goalDesc?.kind === 'invert';
    const guardOverrides = isFlee
      ? { dangerHealth: 0, damageWindowMax: 999 }
      : (args.dangerHealth !== undefined ? { dangerHealth: Number(args.dangerHealth) } : null);
    const task = this._startTask('goto', { ...args, goal: plan.goalDesc }, {
      timeoutMs,
      goal: plan.goalDesc,
      extra: {
        _goal: plan.goal,
        _currentGoal: plan.goal,
        _fallbackGoal: plan.fallbackGoal,
        _fallbackDesc: plan.fallbackDesc,
        _fallbackTried: false,
        _guardOverrides: guardOverrides,
        _startPos: posObj(this.bot.entity.position),
        entity: plan.entity ? { id: plan.entity.id ?? null, username: plan.entity.username ?? plan.entity.name ?? null } : null,
      },
    });
    task._runPromise = (async () => {
      try {
        task.scaffold = isFlee || plan.goal.isEnd(this.bot.entity.position.floored())
          ? { scaffoldBlocks: this._scaffoldCount(), gathered: 0, crafted: 0, blocksDug: 0 }
          : await this._ensureScaffolding(task, {
            min: clampInt(args.scaffoldMin ?? this.config?.navigation?.scaffolding?.min, 0, 128, 8),
            budgetMs: clampInt(args.scaffoldBudgetMs ?? this.config?.navigation?.scaffolding?.budgetMs, 0, 30000, 2200),
          }).catch(() => ({ scaffoldBlocks: 0, gathered: 0, crafted: 0 }));
        if (task.state !== 'running') return;
        if (isFlee) this._applyMovements({ flee: true });
        let res = await this._driveToGoal(task, task._goal, { timeoutMs: this._remainingMs(task) });
        if (isFlee) {
          try { this._applyMovements(); } catch {}
        }
        if (task.state !== 'running') return;
        if (!res.ok && res.reason === NAV_REASONS.NO_PATH && task._fallbackGoal && !task._fallbackTried) {
          task._fallbackTried = true;
          this._addEvent(task, 'path_fallback', `no path to ${JSON.stringify(task.goal)}; retrying with widened range`, task._fallbackDesc);
          task._goal = task._fallbackGoal;
          task.goal = task._fallbackDesc;
          res = await this._driveToGoal(task, task._goal, { timeoutMs: this._remainingMs(task) });
          if (task.state !== 'running') return;
        }
        if (!res.ok) {
          const reason = res.reason || NAV_REASONS.NO_PATH;
          this._finishTask(task, 'failed', {
            error: {
              code: reason === NAV_REASONS.TIMEOUT ? CODES.TIMEOUT : CODES.ACTION_FAILED,
              reason,
              message: reason === NAV_REASONS.NO_PATH ? `No path found to ${JSON.stringify(task.goal)}` : res.error || `Failed to reach goal: ${reason}`,
              details: { goal: task.goal, position: posObj(this.bot.entity.position), lastPath: task._lastPath || null, stuckRecoveries: task.progress.stuckRecoveries || 0 },
            },
          });
          return;
        }
        const p = this.bot.entity.position;
        const result = {
          arrived: true,
          goal: task.goal,
          traveledDistance: task._startPos ? r3(Math.hypot(p.x - task._startPos.x, p.y - task._startPos.y, p.z - task._startPos.z)) : null,
          elapsedMs: Date.now() - task._startedAtMs,
          stuckRecoveries: task.progress.stuckRecoveries || 0,
          blocksDug: task.progress.blocksDug || 0,
          blocksDugForPath: Math.max(0, (task.progress.blocksDug || 0) - (task.progress.scaffoldDug || 0)),
          dugPositions: task._dugBlocks || [],
          scaffold: task.scaffold,
          finalPath: task._lastPath || null,
        };
        this._finishTask(task, 'completed', { result });
      } catch (e) {
        if (task.state === 'running') {
          this._finishTask(task, 'failed', {
            error: { code: e?.code || CODES.INTERNAL_ERROR, reason: e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, message: e?.message || String(e) },
          });
        }
      }
    })();
    if (!task._startPos) task._startPos = posObj(this.bot.entity.position);
    const snap = await this.store.waitFor(task, waitMs);
    const out = { ...snap, waitedMs: Math.min(waitMs, snap.elapsedMs ?? waitMs) };
    if (task.state === 'running') {
      out.ok = true;
      out.running = true;
    } else {
      out.ok = task.state === 'completed';
    }
    return out;
  }

  /* -------------------------------- mine --------------------------------- */

  _parseMineArgs(args = {}) {
    const bot = this.bot;
    const reg = bot.registry;
    if (!reg?.blocksByName) throw new AgentError(CODES.BACKEND_ERROR, 'Block registry is not available yet');
    const spec = miningSpec(args);
    const blockIds = spec.blocks.map((name) => {
      const def = reg.blocksByName[name];
      if (!Number.isInteger(def?.id)) throw new AgentError(CODES.INVALID_ARGS, 'Unknown block "' + name + '" in the active registry', { block: name });
      return def.id;
    });
    return { ...spec, blockIds };
  }

  _inventoryCounts() {
    const counts = {};
    try {
      for (const it of this.bot.inventory?.items?.() || []) counts[it.name] = (counts[it.name] || 0) + it.count;
    } catch {}
    return counts;
  }

  _inventoryDelta(before, after) {
    const out = {};
    for (const [name, count] of Object.entries(after || {})) {
      const d = count - (before?.[name] || 0);
      if (d !== 0) out[name] = d;
    }
    return out;
  }

  _dropDepthBelow(pos, maxCheck = 8) {
    const bot = this.bot;
    let depth = 0;
    for (let dy = 1; dy <= maxCheck; dy++) {
      const below = bot.blockAt?.(pos.offset(0, -dy, 0));
      if (!below) return maxCheck + 1;
      const n = String(below.name || '');
      if (n === 'lava' || n === 'flowing_lava') return maxCheck + 1;
      if (below.boundingBox === 'block' && n !== 'air' && n !== 'cave_air' && n !== 'void_air') {
        return depth;
      }
      depth++;
    }
    return depth;
  }

  _isStandingOn(pos) {
    const p = this.bot?.entity?.position;
    if (!p) return false;
    return Math.abs(p.x - (pos.x + 0.5)) < 0.85 && Math.abs(p.z - (pos.z + 0.5)) < 0.85 && pos.y === Math.floor(p.y) - 1;
  }

  _isManMadeStructureBlockName(name) {
    const n = String(name || '').toLowerCase();
    if (!n) return false;
    return /(?:_planks|_stairs|_slab|_door|_trapdoor|_fence|_fence_gate|_bed|_stained_glass|glass_pane|chest|barrel|shulker_box|crafting_table|furnace|smoker|anvil|enchanting_table|bookshelf|brewing_stand|grindstone|smithing_table|stonecutter|loom|cartography_table|torch|lantern|campfire|stone_bricks|bricks|polished_|concrete|wool|carpet|_sign|banner|ladder|flower_pot|lectern|bell|jukebox|beacon|hopper|dispenser|dropper|observer|piston|repeater|comparator|waystone)$/.test(n)
      || n === 'glass';
  }

  _hasTreeLeavesNearby(pos) {
    const bot = this.bot;
    if (!bot || !pos) return false;
    for (let dy = 0; dy <= 10; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        for (let dz = -3; dz <= 3; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const b = bot.blockAt?.(pos.offset(dx, dy, dz));
          if (b && /leaves/.test(String(b.name || ''))) return true;
        }
      }
    }
    return false;
  }

  /**
   * Detect whether a block likely belongs to a player-built house/structure rather than
   * natural terrain/trees:
   *  - Any man-made block (planks, doors, glass, chests, furnaces, torches, beds, bricks, etc.)
   *    itself or within 2 blocks in 3D => protected!
   *  - Any `*_log` / `*_wood` / `*_stem` block without tree leaves nearby (e.g. cabin corner
   *    pillar, bridge post, decorative beam) => protected!
   */
  _isLikelyPlayerStructure(pos, block = null) {
    const bot = this.bot;
    if (!bot || !pos) return false;
    const target = block || bot.blockAt?.(pos);
    const tName = String(target?.name || '').toLowerCase();
    if (this._isManMadeStructureBlockName(tName)) return true;

    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dz = -2; dz <= 2; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const nb = bot.blockAt?.(pos.offset(dx, dy, dz));
          if (nb && this._isManMadeStructureBlockName(nb.name)) return true;
        }
      }
    }

    // For logs/wood/stems: require real tree leaves above/around so we never chop log-cabin pillars
    if (/(?:_log|_wood|_stem|_hyphae)$/.test(tName) && !this._hasTreeLeavesNearby(pos)) {
      return true;
    }
    return false;
  }

  async _unequipDurabilityTool() {
    const bot = this.bot;
    const held = bot?.heldItem;
    if (!held) return false;
    const isDurabilityTool =
      held.maxDurability > 0 ||
      /_(pickaxe|axe|shovel|hoe|sword)$/.test(String(held.name || '')) ||
      held.name === 'shears' ||
      Boolean(bot._moddedRegistry?.tools?.[held.name]);
    if (!isDurabilityTool) return false;
    // Pick an empty hotbar slot (slots 36..44 => quickBarSlot 0..8), or any non-tool hotbar slot
    const invSlots = bot.inventory?.slots || [];
    let bestQuickSlot = -1;
    for (let q = 0; q < 9; q++) {
      const it = invSlots[36 + q];
      if (!it) {
        bestQuickSlot = q;
        break;
      }
      const isTool = it.maxDurability > 0 || /_(pickaxe|axe|shovel|hoe|sword)$/.test(String(it.name || ''));
      if (!isTool && bestQuickSlot < 0) bestQuickSlot = q;
    }
    if (bestQuickSlot >= 0 && typeof bot.setQuickBarSlot === 'function') {
      bot.setQuickBarSlot(bestQuickSlot);
      return true;
    }
    if (typeof bot.unequip === 'function') {
      await bot.unequip('hand').catch(() => {});
      return true;
    }
    return false;
  }

  _isSafeToBreak(pos) {
    const bot = this.bot;
    if (this.navConfig?.avoidHazards) {
      const neighbors = [
        pos.offset(1, 0, 0), pos.offset(-1, 0, 0),
        pos.offset(0, 1, 0), pos.offset(0, -1, 0),
        pos.offset(0, 0, 1), pos.offset(0, 0, -1),
      ];
      for (const np of neighbors) {
        const nb = bot.blockAt?.(np);
        if (nb && (nb.name === 'lava' || nb.name === 'flowing_lava')) return false;
      }
    }
    if (this.navConfig?.dontMineUnderFallingBlock) {
      const above = bot.blockAt?.(pos.offset(0, 1, 0));
      if (above && FALLING_BLOCK.test(String(above.name || ''))) {
        return false;
      }
    }
    return true;
  }

  _isUnsafeDigUnderFeet(pos) {
    if (!this._isStandingOn(pos)) return false;
    const maxFall = clampInt(this.navConfig?.maxFallHeight, 1, 8, 3);
    // Never dig the block directly beneath our feet if it opens into a drop deeper than maxFall (or lava/void)
    return this._dropDepthBelow(pos, maxFall + 2) >= maxFall;
  }

  _isExposedBlock(pos) {
    const bot = this.bot;
    const neighbors = [
      pos.offset(1, 0, 0), pos.offset(-1, 0, 0),
      pos.offset(0, 1, 0), pos.offset(0, -1, 0),
      pos.offset(0, 0, 1), pos.offset(0, 0, -1),
    ];
    for (const np of neighbors) {
      const nb = bot.blockAt?.(np);
      if (nb && (nb.boundingBox !== 'block' || nb.name === 'air' || nb.name === 'cave_air')) return true;
    }
    return false;
  }

  _blockMatches(block, spec) {
    if (!block || MINING_SKIP_BLOCKS.has(block.name)) return false;
    if (this.navConfig?.blocksToAvoidBreaking?.includes(block.name)) return false;
    if (spec.blocks.length && !spec.blocks.includes(block.name)) return false;
    if ((spec.legitMine ?? this.navConfig?.legitMine) && block.position && !this._isExposedBlock(block.position)) return false;
    return true;
  }

  _scoreMineCandidate(pos, playerPos, candidateSet = null) {
    const dx = pos.x + 0.5 - playerPos.x;
    const dy = pos.y + 0.5 - playerPos.y;
    const dz = pos.z + 0.5 - playerPos.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    let score = dist;
    const exposed = this._isExposedBlock(pos);
    // Strongly prefer exposed surface/wall blocks over buried underground blocks
    if (exposed) score -= 6;
    else score += 8;
    // Prefer dense ore/log veins over isolated 1-block strays
    if (candidateSet && candidateSet.size > 1) {
      let neighbors = 0;
      // The vein bonus is capped at 10, reached by the fifth neighbour.
      for (let ox = -1; ox <= 1 && neighbors < 5; ox++) {
        for (let oy = -1; oy <= 1 && neighbors < 5; oy++) {
          for (let oz = -1; oz <= 1 && neighbors < 5; oz++) {
            if (ox === 0 && oy === 0 && oz === 0) continue;
            if (candidateSet.has(`${pos.x + ox},${pos.y + oy},${pos.z + oz}`)) neighbors++;
          }
        }
      }
      score -= Math.min(10, neighbors * 2.2);
    }
    // Prefer same/nearby elevation; penalize buried or cliff-drop blocks
    score += Math.abs(dy) * 1.8;
    if (dy < -1.5) score += 3;
    // Avoid directly under feet unless no choice, and strongly penalize ceilings/floors over deep drops
    if (Math.floor(playerPos.x) === pos.x && Math.floor(playerPos.z) === pos.z && pos.y < Math.floor(playerPos.y)) {
      score += 12;
    }
    const maxFall = clampInt(this.navConfig?.maxFallHeight, 1, 8, 3);
    if (this._dropDepthBelow(pos, maxFall + 1) >= maxFall) {
      score += 14;
    }
    return score;
  }

  _findMineCandidates(task, spec) {
    const bot = this.bot;
    const out = [];
    const accept = (pos) => {
      if (task._blacklist.has(blockKey(pos))) return;
      const block = bot.blockAt(pos);
      if (block && this._blockMatches(block, spec)) out.push(pos);
    };
    if (spec.coords) {
      accept(new Vec3(spec.coords.x, spec.coords.y, spec.coords.z));
    } else if (spec.region) {
      for (const { x, y, z } of regionPositions(spec.region)) {
        accept(new Vec3(x, y, z));
        if (out.length >= spec.want * 3 + 64) break;
      }
    } else {
      if (!spec.blockIds.length) return out;
      const count = Math.min(256, Math.max(spec.want * 8, 64));
      try {
        const { positions } = searchLoadedBlocks(bot, spec.blockIds, spec.radius, count);
        for (const pos of positions) accept(pos);
      } catch (e) {
        this.logger?.warn?.('findBlocks failed', e.message);
      }
    }
    // The loop scores live candidates after each move. Sorting here repeated
    // expensive world lookups and 26-neighbour scoring for every comparison.
    return out;
  }

  _eyePos() {
    const bot = this.bot;
    return bot.entity.position.offset(0, (bot.entity.height || 1.62) * 0.85, 0);
  }

  _withinReach(pos, max = 4.3) {
    try {
      return this._eyePos().distanceTo(pos.offset(0.5, 0.5, 0.5)) <= max;
    } catch {
      return false;
    }
  }

  async _breakBlock(task, pos) {
    const bot = this.bot;
    const block = bot.blockAt(pos);
    if (!block || !this._blockMatches(block, task?._spec ?? { blocks: [] }) || !this._isSafeToBreak(pos)) return { broken: false, blockBefore: block?.name ?? null };
    if (typeof bot.canDigBlock === 'function' && !bot.canDigBlock(block)) {
      throw new Error(`cannot dig ${block.name} at ${pos}`);
    }
    let toolName = 'bare_hand';
    let usedProperTool = false;
    let estimatedDigMs = null;
    try {
      const tool = this.navConfig.autoTool ? this._bestTool(block) : null;
      if (tool) {
        if (bot.heldItem?.type !== tool.type) {
          await bot.equip(tool, 'hand');
        }
        toolName = tool.name;
        usedProperTool = true;
      } else if (this.navConfig?.autoTool !== false) {
        // Bare hand is just as fast as any tool we own — don't waste pickaxe/sword durability on trees or dirt!
        await this._unequipDurabilityTool();
        toolName = 'bare_hand';
      } else if (bot.heldItem?.name) {
        toolName = bot.heldItem.name;
      }
      if (typeof bot.digTime === 'function') {
        const dt = bot.digTime(block);
        if (Number.isFinite(dt)) estimatedDigMs = Math.round(dt);
      }
    } catch {
      /* best effort: mine without the optimal tool */
    }
    if (!usedProperTool && estimatedDigMs !== null && estimatedDigMs >= 4000 && task) {
      const material = String(block.material || '');
      const requiredToolKind = material.match(/^mineable\/(pickaxe|axe|shovel|hoe)$/)?.[1] || null;
      const suggestedItem = requiredToolKind === 'axe'
        ? 'stone_axe'
        : requiredToolKind === 'pickaxe'
          ? 'stone_pickaxe'
          : requiredToolKind === 'shovel'
            ? 'stone_shovel'
            : requiredToolKind === 'hoe'
              ? 'stone_hoe'
              : null;
      const suggestion = suggestedItem ? `; craft/equip ${suggestedItem} first` : '';
      const warnMsg = `No suitable tool for ${block.name}; mining bare-handed (~${(estimatedDigMs / 1000).toFixed(1)}s/block)${suggestion}`;
      task.progress.warning = warnMsg;
      if (!task._bareHandWarned) {
        task._bareHandWarned = true;
        this._addEvent(task, 'bare_hand_warning', warnMsg, {
          block: block.name,
          estimatedDigMs,
          requiredToolKind,
          suggestedItem,
        });
      }
    }
    const beforeName = block.name;
    if ((task && task.state !== 'running') || !this.navConfig.allowBreak || bot.blockAt(pos)?.name !== beforeName || this._isUnsafeDigUnderFeet(pos)) {
      return { broken: false, blockBefore: beforeName };
    }
    let timer = null;
    try {
      await Promise.race([
        bot.dig(block, true),
        new Promise((_, rej) => {
          timer = setTimeout(() => {
            try {
              bot.stopDigging?.();
            } catch {}
            rej(new Error(`dig timeout for ${beforeName} at ${pos}`));
          }, 25000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    await sleep(60);
    const after = bot.blockAt(pos);
    return {
      broken: !after || after.name !== beforeName,
      blockBefore: beforeName,
      blockAfter: after?.name ?? null,
      tool: toolName,
      usedProperTool,
      heldItem: bot.heldItem?.name ?? null,
      ...(estimatedDigMs !== null ? { estimatedDigMs } : {}),
    };
  }

  _findDroppedItems(radius = 6) {
    const bot = this.bot;
    const p = bot.entity.position;
    const list = [];
    for (const e of Object.values(bot.entities || {})) {
      if (!e || e === bot.entity || !e.position) continue;
      const n = String(e.name || '').toLowerCase();
      if (n !== 'item' && n !== 'item_stack' && String(e.displayName || '').toLowerCase() !== 'item') continue;
      const d = p.distanceTo(e.position);
      if (d <= radius) list.push({ entity: e, d });
    }
    list.sort((a, b) => a.d - b.d);
    return list.map((x) => x.entity);
  }

  async _collectDrops(task, pos) {
    if (task.state !== 'running') return;
    await sleep(180);
    const bot = this.bot;
    const anchor = pos ? pos.offset(0.5, 0.5, 0.5) : bot.entity.position;
    const maxFall = clampInt(this.navConfig?.maxFallHeight, 1, 8, 3);
    const drops = this._findDroppedItems(5)
      .filter((e) => {
        if (!e?.position) return false;
        // Only collect drops near the just-mined block and never walk off cliffs/ravines for fallen items
        if (e.position.distanceTo(anchor) > 3.8) return false;
        if (bot.entity.position.y - e.position.y > Math.min(2.2, maxFall)) return false;
        return true;
      })
      .slice(0, 2);
    if (!drops.length) return;
    for (const drop of drops) {
      if (task.state !== 'running' || !bot.entities?.[drop.id]) continue;
      // Already close enough to auto-pick up
      if (bot.entity.position.distanceTo(drop.position) <= 1.2) {
        await sleep(220);
        continue;
      }
      task._busy = false;
      const target = drop.position.clone();
      const goal = new goals.GoalNear(target.x, target.y, target.z, 0.8);
      task._currentGoal = goal;
      resetStuckTracker(task._stuck, Date.now());
      await this._internalDrive(task, goal, 1600, { fastFailPartialMs: 900 });
      if (task.state !== 'running') return;
      if (bot.entities?.[drop.id] && bot.entity.position.distanceTo(bot.entities[drop.id].position) <= 1.6) {
        const waitUntil = Date.now() + 450;
        while (Date.now() < waitUntil && task.state === 'running') {
          if (!bot.entities?.[drop.id]) break;
          await sleep(90);
        }
      }
      try {
        bot.pathfinder.setGoal(null);
      } catch {}
      task._currentGoal = null;
    }
  }

  async mine(args = {}) {
    // Support resuming a previous partial/timed-out mine task cleanly without losing progress or retrying blacklisted blocks
    const { args: effectiveArgs, blacklist: initialBlacklist } = resumeMining(args, this.store);
    const spec = this._parseMineArgs(effectiveArgs);
    const before = this._inventoryCounts();
    if (spec.countMode === 'total') spec.want = Math.max(0, spec.want - countHeld(spec.blocks, before));
    if (spec.want && !this.navConfig.allowBreak) throw new AgentError(CODES.ACTION_FAILED, 'Mining is disabled by allowBreak=false');
    const timeoutMs = clampInt(effectiveArgs.timeoutMs, 1000, 1800000, 120000);
    const waitMs = effectiveArgs.waitMs !== undefined ? clampInt(effectiveArgs.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const perBlockTimeoutMs = clampInt(effectiveArgs.perBlockTimeoutMs, 2000, 30000, 8000);
    const fastFailPartialMs = clampInt(effectiveArgs.fastFailPartialMs, 800, 15000, 2000);
    const task = this._startTask('mine', { ...effectiveArgs, blocks: spec.blocks, count: spec.want, all: spec.all }, {
      timeoutMs,
      goal: { type: 'mine', blocks: spec.blocks, count: spec.want, all: spec.all, coords: spec.coords, region: spec.region },
      extra: {
        _spec: spec,
        _startPos: posObj(this.bot.entity.position),
        _collectedBefore: before,
        _blacklist: initialBlacklist,
      },
    });
    task._runPromise = (async () => {
      try {
        if (!spec.want) {
          this._finishTask(task, 'completed', { result: { alreadySatisfied: true, mined: 0, remaining: 0, collected: {}, minedBlocks: [] } });
          return;
        }
        const posKey = blockKey;
        const candidates = this._findMineCandidates(task, spec);
        task.progress.targetsFound = candidates.length;
        task.progress.requested = spec.want;
        task.progress.mined = 0;
        task.progress.remaining = spec.want;
        if (!candidates.length) {
          this._finishTask(task, 'failed', {
            error: {
              code: CODES.ACTION_FAILED,
              reason: NAV_REASONS.NO_LOCATIONS,
              message: spec.blocks.length ? `No matching blocks (${spec.blocks.join(', ')}) found within ${spec.radius} blocks` : 'No matching blocks found in the requested region/coordinate',
              details: { spec: { blocks: spec.blocks, radius: spec.radius, coords: spec.coords, region: spec.region } },
            },
          });
          return;
        }
        const want = spec.all ? Math.min(candidates.length, spec.want) : spec.want;
        task.progress.remaining = want;
        let mined = 0;
        let unreachable = 0;
        let failures = 0;
        let skippedStructure = 0;
        let skippedHazard = 0;
        const minedBlocks = [];
        let consecutiveUnreachable = 0;
        const pool = candidates.slice();

        const buildResumeState = () => ({
          taskId: task.taskId,
          blocks: spec.blocks,
          requested: want,
          mined,
          remaining: Math.max(0, want - mined),
          blacklist: [...task._blacklist].slice(-64),
          lastTarget: task.progress.currentTarget || null,
        });

        task.progress.resumeState = buildResumeState();
        // Do not gather scaffolding for an in-reach block or an explicit selection.
        const scaffold = spec.coords || spec.region || candidates.some((p) => this._withinReach(p))
          ? { scaffoldBlocks: this._scaffoldCount(), gathered: 0, crafted: 0, blocksDug: 0 }
          : await this._ensureScaffolding(task, {
            min: clampInt(effectiveArgs.scaffoldMin ?? this.config?.navigation?.scaffolding?.min, 0, 128, 8),
            budgetMs: clampInt(effectiveArgs.scaffoldBudgetMs ?? this.config?.navigation?.scaffolding?.budgetMs, 0, 30000, 1500),
            avoid: spec.blocks,
          }).catch(() => ({ scaffoldBlocks: 0, gathered: 0, crafted: 0 }));
        task.scaffold = scaffold;
        const poolSet = new Set(pool.map(posKey));
        while (pool.length > 0 && task.state === 'running' && mined < want) {
          // Dynamically pick the highest-scoring (nearest exposed / vein-clustered) candidate from current position
          const curPos = this.bot.entity.position;
          let bestIdx = 0;
          let bestScore = Infinity;
          for (let i = 0; i < pool.length; i++) {
            const sc = this._scoreMineCandidate(pool[i], curPos, poolSet);
            if (sc < bestScore) {
              bestScore = sc;
              bestIdx = i;
            }
          }
          const pos = pool.splice(bestIdx, 1)[0];
          const k = posKey(pos);
          poolSet.delete(k);
          if (task._blacklist.has(k)) continue;
          const block = this.bot.blockAt(pos);
          if (!block || !this._blockMatches(block, spec)) continue;
          if (!this._isSafeToBreak(pos)) {
            skippedHazard++;
            task._blacklist.add(k);
            this._addEvent(task, 'hazard_skip', `skipped ${block.name} at (${pos.x},${pos.y},${pos.z}) due to adjacent lava or falling block`);
            continue;
          }
          if (!spec.coords && !spec.region && this.navConfig?.protectBuilds !== false && this._isLikelyPlayerStructure(pos, block)) {
            skippedStructure++;
            task._blacklist.add(k);
            this._addEvent(task, 'structure_protect', `skipped ${block.name} at (${pos.x},${pos.y},${pos.z}) — likely part of a player house/structure`, { pos: posObj(pos), block: block.name });
            continue;
          }
          task.progress.currentTarget = posObj(pos);
          task.progress.resumeState = buildResumeState();
          task._busy = false;
          if (!this._withinReach(pos)) {
            const distToTarget = this.bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5));
            const dynamicTimeout = Math.min(30000, Math.max(perBlockTimeoutMs, Math.round(distToTarget * 900 + 8000)));
            const goal = new goals.GoalLookAtBlock(pos, this.bot.world, { reach: 4.5 });
            task._currentGoal = goal;
            const res = await this._internalDrive(
              task,
              goal,
              Math.min(dynamicTimeout, this._remainingMs(task)),
              { fastFailPartialMs, thinkTimeoutMs: 1800 },
            );
            if (task.state !== 'running') break;
            if (!res.ok) {
              unreachable++;
              consecutiveUnreachable++;
              failures++;
              task._blacklist.add(k);
              this._addEvent(task, 'target_unreachable', `fast-skipped ${block.name} at (${pos.x},${pos.y},${pos.z}): ${res.reason}${res.partial ? ' (partial)' : ''}`, { pos: posObj(pos), reason: res.reason });
              try {
                this.bot.pathfinder.setGoal(null);
              } catch {}
              if (consecutiveUnreachable >= 10 && mined === 0) break;
              continue;
            }
          }
          // Safety guard: never break a block directly beneath our feet if it opens into a deep drop / ravine
          if (this._isUnsafeDigUnderFeet(pos)) {
            let steppedOff = false;
            const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
            for (const [ox, oz] of offsets) {
              const standFloor = pos.offset(ox, 0, oz);
              const floorBlk = this.bot.blockAt?.(standFloor);
              const head1 = this.bot.blockAt?.(standFloor.offset(0, 1, 0));
              const head2 = this.bot.blockAt?.(standFloor.offset(0, 2, 0));
              const floorSolid = floorBlk && floorBlk.boundingBox === 'block';
              const clear1 = !head1 || head1.boundingBox !== 'block';
              const clear2 = !head2 || head2.boundingBox !== 'block';
              if (floorSolid && clear1 && clear2) {
                const stepGoal = new goals.GoalBlock(standFloor.x, standFloor.y + 1, standFloor.z);
                const sr = await this._internalDrive(task, stepGoal, 2500, { fastFailPartialMs: 1000 });
                if (sr.ok && !this._isStandingOn(pos) && this._withinReach(pos)) {
                  steppedOff = true;
                  break;
                }
              }
            }
            if (!steppedOff && this._isUnsafeDigUnderFeet(pos)) {
              task._blacklist.add(k);
              this._addEvent(task, 'hazard_skip', `skipped ${block.name} at (${pos.x},${pos.y},${pos.z}) to avoid digging under own feet into deep drop`, { pos: posObj(pos) });
              continue;
            }
          }
          task._busy = true;
          task.progress.mining = posObj(pos);
          let br;
          try {
            try {
              this.bot.pathfinder.setGoal(null);
            } catch {}
            this.bot.clearControlStates?.();
            br = await this._breakBlock(task, pos);
          } catch (e) {
            failures++;
            task._blacklist.add(k);
            this._addEvent(task, 'dig_failed', `failed to dig ${block.name} at (${pos.x},${pos.y},${pos.z}): ${e.message}`, { pos: posObj(pos) });
            task._busy = false;
            task.progress.mining = null;
            try {
              this.bot.pathfinder.setGoal(null);
            } catch {}
            continue;
          } finally {
            task._busy = false;
            task.progress.mining = null;
          }
          if (!br.broken) {
            failures++;
            task._blacklist.add(k);
            this._addEvent(task, 'dig_incomplete', `block ${br.blockBefore} at (${pos.x},${pos.y},${pos.z}) still present`, { pos: posObj(pos) });
            continue;
          }
          mined++;
          consecutiveUnreachable = 0;
          minedBlocks.push({ block: br.blockBefore, pos: posObj(pos), tool: br.tool });
          task.progress.mined = mined;
          task.progress.remaining = Math.max(0, want - mined);
          task.progress.collected = this._inventoryDelta(task._collectedBefore, this._inventoryCounts());
          task.progress.resumeState = buildResumeState();
          this._addEvent(task, 'mined', `mined ${br.blockBefore} at (${pos.x},${pos.y},${pos.z}) (${mined}/${want})`, { pos: posObj(pos), block: br.blockBefore, tool: br.tool, mined, want });
          if (spec.collect) await this._collectDrops(task, pos);
          try {
            this.bot.pathfinder.setGoal(null);
          } catch {}
          task._currentGoal = null;
        }
        if (task.state !== 'running') return;
        const after = this._inventoryCounts();
        const collected = this._inventoryDelta(task._collectedBefore, after);
        const elapsedMs = Date.now() - task._startedAtMs;
        const timedOut = Date.now() >= task._deadline;
        const result = {
          requested: spec.want,
          all: spec.all,
          mined,
          remaining: Math.max(0, want - mined),
          minedBlocks,
          collected,
          targetsFound: candidates.length,
          remainingCandidates: pool.length,
          unreachable,
          failures,
          skippedStructure,
          skippedHazard,
          timedOut,
          ...(task.progress.warning ? { warning: task.progress.warning } : {}),
          blocksDug: task.progress.blocksDug || 0,
          scaffoldDug: task.progress.scaffoldDug || 0,
          scaffold,
          elapsedMs,
          finalPath: task._lastPath || null,
          resumeState: buildResumeState(),
        };
        if (mined >= want) {
          this._finishTask(task, 'completed', { result: { ...result, shortfall: 0 } });
        } else if (mined > 0) {
          this._finishTask(task, 'failed', {
            result,
            error: {
              code: timedOut ? CODES.TIMEOUT : CODES.ACTION_FAILED,
              reason: timedOut ? NAV_REASONS.TIMEOUT : NAV_REASONS.PARTIAL,
              message: `Only mined ${mined} of ${want} requested ${spec.blocks.join(', ') || 'block(s)'} (targetsFound=${candidates.length}, elapsed=${elapsedMs}ms, timedOut=${timedOut}, unreachable=${unreachable}, failures=${failures}, skippedStructure=${skippedStructure}, skippedHazard=${skippedHazard})`,
              details: { mined, requested: spec.want, targetsFound: candidates.length, elapsedMs, timedOut, unreachable, failures, skippedStructure, skippedHazard },
            },
          });
        } else {
          this._finishTask(task, 'failed', {
            result,
            error: {
              code: timedOut ? CODES.TIMEOUT : CODES.ACTION_FAILED,
              reason: timedOut ? NAV_REASONS.TIMEOUT : unreachable > 0 ? NAV_REASONS.NO_PATH : NAV_REASONS.PARTIAL,
              message: unreachable > 0 ? `Could not reach any of ${candidates.length} target block(s) (elapsed=${elapsedMs}ms)` : `Failed to mine any target block (targetsFound=${candidates.length}, elapsed=${elapsedMs}ms, failures=${failures}, skippedStructure=${skippedStructure}, skippedHazard=${skippedHazard})`,
              details: { unreachable, failures, skippedStructure, skippedHazard, elapsedMs, timedOut, targetsFound: candidates.length },
            },
          });
        }
      } catch (e) {
        if (task.state === 'running') {
          this._finishTask(task, 'failed', { error: { code: e?.code || CODES.INTERNAL_ERROR, reason: e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, message: e?.message || String(e) } });
        }
      }
    })();
    const snap = await this.store.waitFor(task, waitMs);
    return { ...snap, waitedMs: Math.min(waitMs, snap.elapsedMs ?? waitMs), ok: task.state === 'running' ? true : task.state === 'completed', running: task.state === 'running' };
  }

  /* ------------------------------- follow -------------------------------- */

  _followSummary(task) {
    return {
      target: task._targetInfo || null,
      stopDistance: task._followDistance ?? null,
      movedDistance: task._followStart ? r3(Math.hypot(this.bot.entity.position.x - task._followStart.x, this.bot.entity.position.y - task._followStart.y, this.bot.entity.position.z - task._followStart.z)) : null,
      finalDistance: task._targetEntity?.position && this.bot.entity?.position ? r3(this.bot.entity.position.distanceTo(task._targetEntity.position)) : null,
      samples: task._followSamples || [],
    };
  }

  _resolveFollowTarget(args = {}) {
    const wanted = args.target || args.player || args.username;
    const bot = this.bot;
    if (args.entityId !== undefined && args.entityId !== null) {
      const e = bot.entities?.[Number(args.entityId)];
      if (!e) throw new AgentError(CODES.ACTION_FAILED, `Entity id ${args.entityId} is not loaded`, { reason: NAV_REASONS.TARGET_NOT_FOUND });
      return e;
    }
    if (wanted) {
      const key = String(wanted).toLowerCase();
      const p = Object.entries(bot.players || {}).find(([n]) => n.toLowerCase() === key);
      if (p?.[1]?.entity) return p[1].entity;
      const e = Object.values(bot.entities || {}).find((en) => en && en !== bot.entity && en.position && (String(en.username || '').toLowerCase() === key || String(en.name || '').toLowerCase() === key));
      if (e) return e;
      throw new AgentError(CODES.ACTION_FAILED, `Follow target "${wanted}" is not visible (no entity loaded)`, { reason: NAV_REASONS.TARGET_NOT_FOUND });
    }
    const wantedType = args.type || args.name;
    if (wantedType) {
      const key = String(wantedType).toLowerCase().replace(/^minecraft:/, '');
      const e = Object.values(bot.entities || {})
        .filter((en) => en && en !== bot.entity && en.position)
        .filter((en) => String(en.name || '').toLowerCase().replace(/^minecraft:/, '').includes(key))
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
      if (e) return e;
      throw new AgentError(CODES.ACTION_FAILED, `Entity matching "${wantedType}" is not visible`, { reason: NAV_REASONS.TARGET_NOT_FOUND });
    }
    throw new AgentError(CODES.INVALID_ARGS, 'follow requires target/player/username or entityId/type');
  }

  async follow(args = {}) {
    const target = this._resolveFollowTarget(args);
    const stopDistance = Number.isFinite(Number(args.stopDistance)) ? Math.max(1, Math.min(32, Number(args.stopDistance))) : Number.isFinite(Number(args.distance)) ? Math.max(1, Math.min(32, Number(args.distance))) : 3;
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 60000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, 5000) : Math.min(timeoutMs, 5000);
    const task = this._startTask('follow', { ...args, target: args.target || args.player || args.username || args.type || null, stopDistance }, {
      timeoutMs,
      goal: { type: 'follow', target: args.target || args.player || args.username || args.type || null, entityId: target.id ?? null, stopDistance },
      extra: {
        _targetEntity: target,
        _targetInfo: { id: target.id ?? null, name: target.username || target.name || null, type: target.type || target.kind || null, uuid: target.uuid || null },
        _followDistance: stopDistance,
        _followStart: posObj(this.bot.entity.position),
        _followSamples: [],
        _missingSince: null,
      },
    });
    task._runPromise = (async () => {
      try {
        const goal = new goals.GoalFollow(target, stopDistance);
        task._goal = goal;
        task._currentGoal = goal;
        this.bot.pathfinder.setGoal(goal, true);
        this._addEvent(task, 'follow_start', `following ${task._targetInfo.name || 'entity'} with stop distance ${stopDistance}`);
        const sampleEvery = 1000;
        let lastSample = 0;
        while (task.state === 'running') {
          await sleep(250);
          if (task.state !== 'running') break;
          const now = Date.now();
          const bot = this.bot;
          if (!target || target.isValid === false || !target.position || target.id === undefined || bot.entities?.[target.id] === undefined) {
            if (task._missingSince === null) task._missingSince = now;
            if (now - task._missingSince > 2500) {
              this._finishTask(task, 'failed', { error: { code: CODES.ACTION_FAILED, reason: NAV_REASONS.TARGET_LOST, message: `Follow target ${task._targetInfo.name || ''} is no longer visible`, details: { target: task._targetInfo, lastDistance: task.progress.distance ?? null } } });
              return;
            }
            continue;
          }
          task._missingSince = null;
          const dist = bot.entity.position.distanceTo(target.position);
          task.progress.distance = r3(dist);
          task.progress.inRange = dist <= stopDistance + 0.6;
          if (now - lastSample >= sampleEvery) {
            lastSample = now;
            const s = { at: new Date().toISOString(), distance: r3(dist), inRange: task.progress.inRange };
            task._followSamples.push(s);
            if (task._followSamples.length > 30) task._followSamples.shift();
          }
          if (args.once === true && task.progress.inRange) {
            this._finishTask(task, 'completed', { result: { ...this._followSummary(task), following: true, endedBy: 'in_range' } });
            return;
          }
        }
      } catch (e) {
        if (task.state === 'running') {
          this._finishTask(task, 'failed', { error: { code: e?.code || CODES.INTERNAL_ERROR, reason: e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, message: e?.message || String(e) } });
        }
      }
    })();
    const snap = await this.store.waitFor(task, waitMs);
    return { ...snap, waitedMs: Math.min(waitMs, snap.elapsedMs ?? waitMs), ok: task.state === 'running' ? true : task.state === 'completed', running: task.state === 'running' };
  }

  /* ---------------------------- stop / status ---------------------------- */

  async stop({ taskId, cancelReason } = {}) {
    const active = this.store.active;
    let target = active;
    if (taskId) {
      const t = this.store.find(taskId);
      if (!t) throw new AgentError(CODES.INVALID_ARGS, `Unknown navigation taskId "${taskId}"`, { reason: 'TASK_NOT_FOUND' });
      if (t.state !== 'running') {
        return { ok: true, stopped: false, taskId: t.taskId, state: t.state, message: `Task ${t.taskId} is already ${t.state}`, recent: this.store.recent(5) };
      }
      target = t;
    }
    if (target && target.state === 'running') {
      this._finishTask(target, 'cancelled', { error: { code: CODES.CANCELLED, reason: NAV_REASONS.CANCELLED, message: cancelReason || 'Navigation cancelled by mc_stop' } });
      return {
        ok: true,
        stopped: true,
        taskId: target.taskId,
        type: target.type,
        state: 'cancelled',
        controlsReleased: true,
        pathfinderStopped: true,
        position: posObj(this.bot?.entity?.position),
        recent: this.store.recent(5),
      };
    }
    // Ensure any manually-started pathfinder path is also cleared.
    try {
      if (this.bot?.pathfinder) this.bot.pathfinder.setGoal(null);
    } catch {}
    try {
      this.bot?.clearControlStates?.();
    } catch {}
    try {
      this.bot?.stopDigging?.();
    } catch {}
    return { ok: true, stopped: false, taskId: null, state: 'idle', controlsReleased: true, pathfinderStopped: true, position: posObj(this.bot?.entity?.position), recent: this.store.recent(5) };
  }

  async status({ taskId } = {}) {
    let task;
    if (taskId) {
      task = this.store.find(taskId);
      if (!task) throw new AgentError(CODES.INVALID_ARGS, `Unknown navigation taskId "${taskId}"`, { reason: 'TASK_NOT_FOUND' });
    } else {
      task = this.store.active;
    }
    const snap = task ? serializeTask(task) : null;
    if (task && task.state === 'running') {
      snap.progress = { ...snap.progress, ...this._liveProgress(task) };
      snap.elapsedMs = Date.now() - Date.parse(task.startedAt);
    }
    const p = this.bot?.entity?.position;
    return {
      ok: true,
      active: !!this.store.active && this.store.active.state === 'running',
      paused: !!this.store.active?._paused,
      task: snap,
      path: task?._lastPath || snap?.progress?.path || null,
      config: { ...this.navConfig },
      state: {
        position: posObj(p),
        health: this.bot?.health ?? null,
        food: this.bot?.food ?? null,
        onGround: this.bot?.entity?.onGround ?? null,
        pathfinderMoving: !!this.bot?.pathfinder?.isMoving?.(),
        pathfinderMining: !!this.bot?.pathfinder?.isMining?.(),
        stuckAttempts: task?._stuck?.attempts ?? 0,
      },
      recent: this.store.recent(10),
      capabilities: {
        goto: true,
        mine: true,
        follow: true,
        stop: true,
        path: true,
        navConfig: true,
        navAction: true,
        canDig: this.movements?.canDig ?? null,
        scaffoldingBlocks: this.movements?.scafoldingBlocks?.length ?? 0,
      },
    };
  }

  /* ------------------ Baritone-style extended nav actions ----------------- */

  pause() {
    const task = this.store.active;
    if (!task || task.state !== 'running') {
      return { ok: true, paused: false, state: 'idle', message: 'No active navigation task to pause' };
    }
    task._paused = true;
    this._pausedGoal = task._currentGoal;
    this._pausedDynamic = task.type === 'follow';
    try {
      this.bot?.pathfinder?.setGoal(null);
      this.bot?.clearControlStates?.();
    } catch {}
    this._addEvent(task, 'paused', 'Navigation paused');
    return { ok: true, paused: true, taskId: task.taskId, type: task.type };
  }

  resume() {
    const task = this.store.active;
    if (!task || task.state !== 'running' || !task._paused) {
      return { ok: true, resumed: false, state: task ? task.state : 'idle', message: 'No paused navigation task to resume' };
    }
    task._paused = false;
    resetStuckTracker(task._stuck, Date.now());
    if (this._pausedGoal) {
      try {
        this.bot?.pathfinder?.setGoal(this._pausedGoal, this._pausedDynamic);
      } catch {}
    }
    this._addEvent(task, 'resumed', 'Navigation resumed');
    return { ok: true, resumed: true, taskId: task.taskId, type: task.type };
  }

  async navAction(args = {}) {
    const action = String(args.action || '').toLowerCase();
    switch (action) {
      case 'pause':
        return this.pause();
      case 'resume':
        return this.resume();
      case 'clear_area': {
        if (!args.from || !args.to) throw new AgentError(CODES.INVALID_ARGS, 'clear_area requires from:{x,y,z} and to:{x,y,z}');
        return await this.mine({ ...args, all: true, max: args.max ?? 256 });
      }
      case 'flee':
      case 'invert': {
        const bot = this.bot;
        let fx = Number.isFinite(Number(args.x)) ? Number(args.x) : null;
        let fy = Number.isFinite(Number(args.y)) ? Number(args.y) : null;
        let fz = Number.isFinite(Number(args.z)) ? Number(args.z) : null;
        if (fx === null || fz === null) {
          // Compute weighted threat centroid of all reachable nearby hostiles (ignoring mobs behind solid barriers)
          const self = bot.entity.position;
          const reachable = this._findReachableHostiles(20, { includeProvoked: true });
          const fallbackHostiles = reachable.length
            ? reachable
            : Object.values(bot.entities || {})
                .filter((e) => e && e !== bot.entity && e.position && isHostileEntityName(e.name))
                .map((e) => ({ entity: e, profile: classifyHostile(e.name), distance: e.position.distanceTo(self) }))
                .sort((a, b) => a.distance - b.distance)
                .slice(0, 6);
          const origin = computeFleeOrigin(self, fallbackHostiles);
          if (origin && fallbackHostiles.length) {
            fx = origin.x;
            fy = origin.y;
            fz = origin.z;
          } else {
            fx = self.x;
            fy = self.y;
            fz = self.z;
          }
        }
        return await this.goto({ x: fx, y: fy, z: fz, goal: 'invert', distance: args.distance ?? 16, timeoutMs: args.timeoutMs ?? 60000, waitMs: args.waitMs });
      }
      case 'surface': {
        return await this._goToSurface(args);
      }
      case 'explore': {
        const bot = this.bot;
        const base = bot.entity.position.floored();
        const originX = Number.isFinite(Number(args.originX)) ? Math.floor(Number(args.originX)) : base.x;
        const originZ = Number.isFinite(Number(args.originZ)) ? Math.floor(Number(args.originZ)) : base.z;
        const step = clampInt(args.step ?? args.distance, 8, 96, 24);
        const angle = Number.isFinite(Number(args.angleDeg)) ? (Number(args.angleDeg) * Math.PI) / 180 : Math.random() * Math.PI * 2;
        const tx = Math.round(originX + Math.cos(angle) * step);
        const tz = Math.round(originZ + Math.sin(angle) * step);
        return await this.goto({ x: tx, z: tz, goal: 'xz', timeoutMs: args.timeoutMs ?? 90000, waitMs: args.waitMs });
      }
      case 'tunnel': {
        const bot = this.bot;
        const base = bot.entity.position.floored();
        const height = clampInt(args.height, 2, 5, 2);
        const width = clampInt(args.width, 1, 5, 1);
        const depth = clampInt(args.depth, 1, 64, 12);
        const dirMap = { north: { dx: 0, dz: -1 }, south: { dx: 0, dz: 1 }, east: { dx: 1, dz: 0 }, west: { dx: -1, dz: 0 } };
        let dir = dirMap[String(args.direction || '').toLowerCase()];
        if (!dir) {
          const yaw = bot.entity.yaw || 0;
          const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
          dir = Math.abs(fx) >= Math.abs(fz) ? { dx: Math.sign(fx) || 1, dz: 0 } : { dx: 0, dz: Math.sign(fz) || 1 };
        }
        const sideX = -dir.dz, sideZ = dir.dx;
        const halfW = Math.floor(width / 2);
        const from = {
          x: base.x + dir.dx - sideX * halfW,
          y: base.y,
          z: base.z + dir.dz - sideZ * halfW,
        };
        const to = {
          x: base.x + dir.dx * depth + sideX * (width - 1 - halfW),
          y: base.y + height - 1,
          z: base.z + dir.dz * depth + sideZ * (width - 1 - halfW),
        };
        return await this.mine({ from, to, all: true, max: Math.min(512, height * width * depth), timeoutMs: args.timeoutMs ?? 180000, waitMs: args.waitMs });
      }
      case 'farm': {
        const bot = this.bot;
        const radius = clampInt(args.radius, 2, 48, 16);
        const cropSeedMap = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds', nether_wart: 'nether_wart' };
        const maxAgeMap = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3, nether_wart: 3 };
        const ids = Object.keys(cropSeedMap).map((n) => bot.registry?.blocksByName?.[n]?.id).filter((id) => id !== undefined);
        const positions = ids.length ? searchLoadedBlocks(bot, ids, radius, 64).positions : [];
        const mature = positions.filter((p) => {
          const b = bot.blockAt(p);
          if (!b) return false;
          const age = b.getProperties?.()?.age ?? b.metadata ?? 0;
          return Number(age) >= (maxAgeMap[b.name] ?? 7);
        });
        if (!mature.length) {
          return { ok: true, action: 'farm', harvested: 0, replanted: 0, message: `No mature crops found within ${radius} blocks` };
        }
        let harvested = 0;
        let replanted = 0;
        const maxCrops = clampInt(args.max, 1, 64, 24);
        for (const p of mature.slice(0, maxCrops)) {
          const b = bot.blockAt(p);
          if (!b) continue;
          const cropName = b.name;
          const go = await this.goto({ x: p.x, y: p.y, z: p.z, range: 3, timeoutMs: 20000 });
          if (!go.ok) continue;
          try {
            await bot.dig(b, true);
            harvested++;
            await sleep(150);
            const seedName = cropSeedMap[cropName];
            const seed = (bot.inventory?.items?.() || []).find((it) => it.name === seedName);
            const soil = bot.blockAt(p.offset(0, -1, 0));
            if (seed && soil && (soil.name === 'farmland' || soil.name === 'soul_sand')) {
              await bot.equip(seed, 'hand').catch(() => {});
              await bot.placeBlock(soil, new Vec3(0, 1, 0)).catch(() => {});
              replanted++;
            }
          } catch {
            /* continue to next crop */
          }
        }
        return { ok: true, action: 'farm', harvested, replanted, matureFound: mature.length };
      }
      default:
        throw new AgentError(CODES.INVALID_ARGS, `Unknown navAction "${args.action}". Supported: explore, surface, tunnel, farm, flee, clear_area, pause, resume`);
    }
  }

  _isSkyOpen(pos) {
    const bot = this.bot;
    if (!bot || !pos) return false;
    for (let sy = pos.y + 2; sy <= Math.min(319, pos.y + 64); sy++) {
      const sb = bot.blockAt(new Vec3(pos.x, sy, pos.z));
      // Ignore tree canopy (leaves/logs) so ground beneath trees still counts as surface
      if (sb && sb.boundingBox === 'block' && !/(leaves|log|wood|vine|moss_carpet)/.test(String(sb.name || ''))) {
        return false;
      }
    }
    return true;
  }

  _isNaturalTerrainGround(block) {
    if (!block || block.boundingBox !== 'block') return false;
    const n = String(block.name || '');
    if (['lava', 'flowing_lava', 'water', 'flowing_water', 'fire', 'soul_fire', 'magma_block', 'campfire', 'cactus'].includes(n)) return false;
    // Never treat tree canopy (leaves/logs/branches) or thin structures as surface ground!
    if (/(leaves|log|wood|stem|hyphae|fence|wall|bamboo|vine|scaffolding|slab|carpet)/.test(n)) return false;
    return true;
  }

  async _goToSurface(args = {}) {
    const bot = this.bot;
    const startBase = bot.entity.position.floored();
    const underFeet = bot.blockAt(startBase.offset(0, -1, 0));
    if (this._isSkyOpen(startBase) && this._isNaturalTerrainGround(underFeet)) {
      return { ok: true, action: 'surface', alreadyOnSurface: true, position: posObj(bot.entity.position) };
    }

    const timeoutMs = clampInt(args.timeoutMs, 5000, 180000, 75000);
    const deadline = Date.now() + timeoutMs;
    const rad = clampInt(args.radius, 4, 32, 20);
    const scanTop = Math.min(315, Math.max(startBase.y + 48, 128));
    const scanBottom = Math.max(-60, startBase.y - 6);

    // 1) Find best reachable sky-open spot (prefer horizontal offset >= climb height so stairs work without pillaring)
    let best = null;
    let bestScore = Infinity;
    for (let dx = -rad; dx <= rad; dx += 2) {
      for (let dz = -rad; dz <= rad; dz += 2) {
        const horiz = Math.hypot(dx, dz);
        if (horiz > rad) continue;
        for (let y = scanTop; y >= scanBottom; y--) {
          const ground = bot.blockAt(new Vec3(startBase.x + dx, y, startBase.z + dz));
          const above1 = bot.blockAt(new Vec3(startBase.x + dx, y + 1, startBase.z + dz));
          const above2 = bot.blockAt(new Vec3(startBase.x + dx, y + 2, startBase.z + dz));
          if (!ground || !above1 || !above2) continue;
          const solidGround = this._isNaturalTerrainGround(ground);
          const clearHead = above1.boundingBox !== 'block' && above2.boundingBox !== 'block';
          if (solidGround && clearHead && this._isSkyOpen(new Vec3(startBase.x + dx, y + 1, startBase.z + dz))) {
            const climb = Math.max(0, y + 1 - startBase.y);
            // Penalize spots directly overhead that force vertical pillaring
            const steepPenalty = horiz < climb ? (climb - horiz) * 4 : 0;
            const score = horiz + climb * 1.4 + steepPenalty;
            if (score < bestScore) {
              bestScore = score;
              best = { x: startBase.x + dx, y: y + 1, z: startBase.z + dz };
            }
            break;
          }
        }
      }
    }

    // 2) Try pathfinder without vertical pillaring first (walks out natural cave exits fast!)
    const prevAllowPlace = this.navConfig.allowPlace;
    if (best) {
      try {
        this.setConfig({ allowPlace: false });
        const go = await this.goto({
          x: best.x,
          y: best.y,
          z: best.z,
          range: 2,
          timeoutMs: Math.min(20000, Math.max(6000, deadline - Date.now())),
          waitMs: args.waitMs,
        }).catch(() => null);
        if (go?.ok || this._isSkyOpen(bot.entity.position.floored())) {
          return { ok: true, action: 'surface', method: 'pathfinder', target: best, position: posObj(bot.entity.position), nav: go };
        }
      } finally {
        this.setConfig({ allowPlace: prevAllowPlace });
      }
    }

    // 3) Deterministic 45-degree staircase ascent out of enclosed caves (never needs vertical pillaring!)
    const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0]];
    const isHazard = (b) => b && ['lava', 'flowing_lava', 'water', 'flowing_water', 'bedrock', 'obsidian'].includes(String(b.name || ''));
    const canStepDir = (base, dx, dz) => {
      const floor = bot.blockAt(base.offset(dx, 0, dz));
      if (!floor || floor.boundingBox !== 'block' || isHazard(floor)) return false;
      for (const dy of [1, 2, 3]) {
        const b = bot.blockAt(base.offset(dx, dy, dz));
        if (isHazard(b)) return false;
        if (b && b.boundingBox === 'block' && (!b.diggable || MINING_SKIP_BLOCKS.has(b.name))) return false;
      }
      return true;
    };

    let curDirIdx = 0;
    let stepsClimbed = 0;
    const maxSteps = clampInt(args.maxSteps, 4, 80, 48);
    const digOne = async (p) => {
      const b = bot.blockAt(p);
      if (!b || b.boundingBox !== 'block' || MINING_SKIP_BLOCKS.has(b.name)) return true;
      if (!b.diggable || isHazard(b)) return false;
      const tool = this._bestTool(b);
      if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand').catch(() => {});
      if (!await finishWithin(bot.dig(b, true), 4500).catch(() => false)) bot.stopDigging?.();
      await sleep(60);
      const after = bot.blockAt(p);
      return !after || after.boundingBox !== 'block';
    };

    while (stepsClimbed < maxSteps && Date.now() < deadline) {
      const base = bot.entity.position.floored();
      if (this._isSkyOpen(base) && this._isNaturalTerrainGround(bot.blockAt(base.offset(0, -1, 0)))) {
        return { ok: true, action: 'surface', method: 'staircase', stepsClimbed, position: posObj(bot.entity.position) };
      }
      // Pick current direction if safe, otherwise rotate to a safe cardinal direction
      let chosen = null;
      for (let i = 0; i < 4; i++) {
        const idx = (curDirIdx + i) % 4;
        const [dx, dz] = dirs[idx];
        if (canStepDir(base, dx, dz)) {
          curDirIdx = idx;
          chosen = [dx, dz];
          break;
        }
      }
      if (!chosen) break;
      const [dx, dz] = chosen;
      // Clear headroom directly above current feet + 3-tall staircase slice ahead
      const toClear = [
        base.offset(0, 2, 0),
        base.offset(dx, 1, dz),
        base.offset(dx, 2, dz),
        base.offset(dx, 3, dz),
      ];
      let cleared = true;
      for (const p of toClear) {
        if (!(await digOne(p))) {
          cleared = false;
          break;
        }
      }
      if (!cleared) {
        curDirIdx = (curDirIdx + 1) % 4;
        continue;
      }
      // Step up 1 block onto (base.x + dx, base.y + 1, base.z + dz)
      const targetCenter = new Vec3(base.x + dx + 0.5, base.y + 1, base.z + dz + 0.5);
      await bot.lookAt(new Vec3(targetCenter.x, targetCenter.y + 1.0, targetCenter.z), true).catch(() => {});
      try {
        bot.setControlState('forward', true);
        bot.setControlState('jump', true);
      } catch {}
      const stepUntil = Date.now() + 1400;
      let stepped = false;
      while (Date.now() < stepUntil) {
        await sleep(80);
        const cur = bot.entity.position;
        if (Math.floor(cur.x) === base.x + dx && Math.floor(cur.z) === base.z + dz && cur.y >= base.y + 0.8) {
          stepped = true;
          break;
        }
      }
      try {
        bot.clearControlStates();
      } catch {}
      if (stepped) {
        stepsClimbed++;
      } else {
        curDirIdx = (curDirIdx + 1) % 4;
      }
    }

    const endBase = bot.entity.position.floored();
    const onSurface = this._isSkyOpen(endBase);
    return {
      ok: onSurface,
      action: 'surface',
      method: 'staircase',
      stepsClimbed,
      onSurface,
      position: posObj(bot.entity.position),
    };
  }
}

export { NAV_REASONS };
