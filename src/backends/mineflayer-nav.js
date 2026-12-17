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
import { AgentError, CODES } from '../core/errors.js';
import { NavTaskStore, serializeTask } from '../core/nav-store.js';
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
import { sleep, clampInt } from '../core/util.js';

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
const MINING_SKIP_BLOCKS = new Set(['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava', 'bedrock', 'barrier', 'command_block', 'chain_command_block', 'repeating_command_block', 'structure_block', 'jigsaw', 'end_portal', 'end_portal_frame', 'nether_portal']);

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
    this.store = new NavTaskStore({ historyLimit: 20 });
    this._globalListeners = [];
    this._disposed = false;
    this._setup();
    this._attachGlobalListeners();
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
    // Survival traversal: allow digging obstacles, pillaring up, bridging with
    // scaffolding blocks, sprinting and parkour, but bound drop-down and avoid hazards.
    mv.canDig = true;
    mv.allow1by1towers = true;
    mv.allowParkour = true;
    mv.allowSprinting = true;
    mv.allowFreeMotion = false;
    mv.allowEntityDetection = true;
    mv.canOpenDoors = false;
    mv.maxDropDown = 3;
    mv.dontCreateFlow = true;
    mv.dontMineUnderFallingBlock = true;
    mv.digCost = 1;
    mv.placeCost = 1;
    mv.scafoldingBlocks = [];
    for (const name of SCAFFOLD_NAMES) {
      const item = reg?.itemsByName?.[name];
      if (item && !mv.scafoldingBlocks.includes(item.id)) mv.scafoldingBlocks.push(item.id);
    }
    for (const name of BLOCKS_TO_AVOID) {
      const b = reg?.blocksByName?.[name];
      if (b) mv.blocksToAvoid.add(b.id);
    }
    for (const name of BLOCKS_CANT_BREAK) {
      const b = reg?.blocksByName?.[name];
      if (b) mv.blocksCantBreak.add(b.id);
    }
    // Never dig the blocks we are standing in / about to step into.
    mv.dontMineUnderFallingBlock = true;
    return mv;
  }

  _applyMovements() {
    if (!this.bot?.pathfinder) throw new AgentError(CODES.ACTION_FAILED, 'mineflayer-pathfinder plugin is not available on this bot', { reason: 'PATHFINDER_UNAVAILABLE' });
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
      const danger = evaluateDanger({ dead: false, health: bot.health, oxygen: bot.oxygenLevel, inLava, inWater, feetBlock: feetName, headBlock: headName, damageWindow: task._damageWindow }, this.guard);
      if (danger) {
        this._handleDanger(task, danger, { pos, feetName, headName, inLava, inWater });
        if (task.state !== 'running') return;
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
        this._finishTask(task, 'failed', {
          error: {
            code: CODES.TIMEOUT,
            reason: NAV_REASONS.TIMEOUT,
            message: `${task.type} task timed out after ${task.timeoutMs}ms`,
            details: { position: posObj(pos), progress: task.progress, lastPath: task._lastPath || null },
          },
        });
      }
      return;
    }
    if (task._recovering) return;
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
        const dir = ['left', 'right', 'forward', 'back'][(task._stuck.attempts - 1) % 4];
        try {
          bot.setControlState('jump', true);
          bot.setControlState(dir === 'back' ? 'back' : dir === 'forward' ? 'forward' : dir, true);
        } catch {}
        await sleep(450);
        try {
          bot.clearControlStates();
        } catch {}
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

  _recoverLava(task) {
    if (task._recovering) return;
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
    if (task._recovering) return;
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

  _driveToGoal(task, goal, { timeoutMs = 30000 } = {}) {
    const bot = this.bot;
    if (!task || task.state !== 'running') return Promise.resolve({ ok: false, reason: NAV_REASONS.CANCELLED });
    task._currentGoal = goal;
    resetStuckTracker(task._stuck, Date.now());
    task._stuck.lastProgressAt = Date.now();
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let noPathTimer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (noPathTimer) clearTimeout(noPathTimer);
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
        if (res?.status === 'noPath') {
          if (!noPathTimer) {
            noPathTimer = setTimeout(() => {
              noPathTimer = null;
              done({ ok: false, reason: NAV_REASONS.NO_PATH });
            }, 350);
          }
        } else if (res?.status === 'success' || res?.status === 'partial') {
          if (noPathTimer) {
            clearTimeout(noPathTimer);
            noPathTimer = null;
          }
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
  async _internalDrive(task, goal, timeoutMs) {
    const previous = task._busy;
    task._busy = true;
    try {
      return await this._driveToGoal(task, goal, { timeoutMs });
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
    for (const item of bot.inventory?.items?.() || []) {
      if (!/_(pickaxe|axe|shovel|hoe|sword)$/.test(item.name) && item.name !== 'shears') continue;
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
      positions = bot.findBlocks({ matching: ids, maxDistance: 5, count: 24 });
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
      if (pos.x === Math.floor(p.x) && pos.z === Math.floor(p.z) && (pos.y === Math.floor(p.y) || pos.y === Math.floor(p.y) - 1)) continue;
      const d = eye.distanceTo(pos.offset(0.5, 0.5, 0.5));
      if (d > 4.2) continue;
      try {
        if (typeof bot.canDigBlock === 'function' && !bot.canDigBlock(block)) continue;
      } catch {
        /* ignore */
      }
      if (!best || d < best.d) best = { block, d };
    }
    return best?.block || null;
  }

  async _craftPlanks(avoidLogs = null, avoidPlanks = null) {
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
    if (have >= min) {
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
        await Promise.race([bot.dig(block, true), sleep(2500)]);
        gathered += 1;
        await sleep(120);
        if (/log$/i.test(block.name)) {
          crafted += await this._craftPlanks(avoidSet, avoidPlanks);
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
    const hasTarget = args.target !== undefined || args.player !== undefined || args.username !== undefined || args.entityId !== undefined || args.type !== undefined;
    let entity = null;
    if (hasTarget && (x === null || z === null)) {
      entity = this._resolveEntityTarget(args);
      x = entity.position.x;
      y = entity.position.y;
      z = entity.position.z;
    }
    if (!Number.isFinite(x) || !Number.isFinite(z)) throw new AgentError(CODES.INVALID_ARGS, 'goto requires finite x and z coordinates (y optional), or a visible target/player');
    const range = clampInt(args.range, 0, 32, entity ? 2 : 1);
    const mode = String(args.goal || args.mode || (entity ? 'near' : y === null || !Number.isFinite(y) ? 'xz' : 'near')).toLowerCase();
    let goal;
    let goalDesc;
    let fallbackGoal = null;
    let fallbackDesc = null;
    if (mode === 'block' || mode === 'exact') {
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
      goalDesc = { kind: 'near', x: r3(x), y: r3(y), z: r3(z), range };
      const wider = Math.max(range + 3, 4);
      fallbackGoal = new goals.GoalNear(x, y, z, wider);
      fallbackDesc = { kind: 'near', x: r3(x), y: r3(y), z: r3(z), range: wider };
    }
    return { goal, goalDesc, fallbackGoal, fallbackDesc, entity, target: { x: r3(x), y: y === null ? null : r3(y), z: r3(z), range } };
  }

  async goto(args = {}) {
    const plan = this._buildGotoPlan(args);
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 180000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const task = this._startTask('goto', { ...args, goal: plan.goalDesc }, {
      timeoutMs,
      goal: plan.goalDesc,
      extra: {
        _goal: plan.goal,
        _currentGoal: plan.goal,
        _fallbackGoal: plan.fallbackGoal,
        _fallbackDesc: plan.fallbackDesc,
        _fallbackTried: false,
        _startPos: posObj(this.bot.entity.position),
        entity: plan.entity ? { id: plan.entity.id ?? null, username: plan.entity.username ?? plan.entity.name ?? null } : null,
      },
    });
    const scaffold = await this._ensureScaffolding(task, {
      min: clampInt(args.scaffoldMin ?? this.config?.navigation?.scaffolding?.min, 0, 128, 8),
      budgetMs: clampInt(args.scaffoldBudgetMs ?? this.config?.navigation?.scaffolding?.budgetMs, 0, 30000, 2200),
    }).catch(() => ({ scaffoldBlocks: 0, gathered: 0, crafted: 0 }));
    task.scaffold = scaffold;
    task._runPromise = (async () => {
      try {
        if (task.state !== 'running') return;
        let res = await this._driveToGoal(task, task._goal, { timeoutMs: this._remainingMs(task) });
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
    let rawBlocks = args.block !== undefined ? args.block : args.blocks;
    let blocks = [];
    if (rawBlocks !== undefined && rawBlocks !== null) {
      const arr = Array.isArray(rawBlocks) ? rawBlocks : String(rawBlocks).split(/[,\s]+/);
      blocks = arr.map(normalizeBlockName).filter(Boolean).map((n) => {
        const b = reg.blocksByName[n];
        if (!b) throw new AgentError(CODES.INVALID_ARGS, `Unknown block "${n}" (not in the 1.21.1 block registry)`, { block: n });
        return n;
      });
    }
    const hasCoords = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z));
    const from = args.from || args.region?.min || args.region?.from || null;
    const to = args.to || args.region?.max || args.region?.to || null;
    const hasRegion = !!(from && to);
    if (!blocks.length && !hasCoords && !hasRegion) throw new AgentError(CODES.INVALID_ARGS, 'mine requires block (name or array), x/y/z coordinates, or from/to region');
    if (!blocks.length && hasCoords && args.all !== true) {
      // Without a block filter for one coordinate, mine whatever block is there.
    }
    if (hasRegion) {
      for (const [k, v] of Object.entries({ from, to })) {
        if (!v || !Number.isFinite(Number(v.x)) || !Number.isFinite(Number(v.y)) || !Number.isFinite(Number(v.z))) {
          throw new AgentError(CODES.INVALID_ARGS, `region ${k} must have numeric x,y,z`);
        }
      }
    }
    let want;
    let all = false;
    if (args.all === true || Number(args.count) === 0) {
      all = true;
      want = clampInt(args.max ?? args.limit, 1, 512, 64);
    } else if (args.count !== undefined && args.count !== null) {
      const c = Number(args.count);
      if (!Number.isFinite(c) || c < 1) throw new AgentError(CODES.INVALID_ARGS, 'count must be a positive integer (or 0 for all)');
      want = clampInt(c, 1, 512, 1);
    } else if (hasRegion) {
      all = true;
      want = clampInt(args.max ?? args.limit, 1, 512, 64);
    } else {
      want = 1;
    }
    return {
      blocks,
      blockIds: blocks.map((n) => reg.blocksByName[n].id),
      coords: hasCoords ? { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) } : null,
      region: hasRegion ? { from: { x: Math.floor(Number(from.x)), y: Math.floor(Number(from.y)), z: Math.floor(Number(from.z)) }, to: { x: Math.floor(Number(to.x)), y: Math.floor(Number(to.y)), z: Math.floor(Number(to.z)) } } : null,
      want,
      all,
      radius: clampInt(args.radius, 2, 128, 32),
      collect: args.collect !== false,
    };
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

  _blockMatches(block, spec) {
    if (!block || MINING_SKIP_BLOCKS.has(block.name)) return false;
    if (spec.blocks.length) return spec.blocks.includes(block.name);
    return true;
  }

  _findMineCandidates(task, spec) {
    const bot = this.bot;
    const p = bot.entity.position;
    const out = [];
    if (spec.coords) {
      const v = new Vec3(spec.coords.x, spec.coords.y, spec.coords.z);
      const b = bot.blockAt(v);
      if (b && this._blockMatches(b, spec)) out.push(v);
      return out;
    }
    if (spec.region) {
      const { from, to } = spec.region;
      const minX = Math.min(from.x, to.x), maxX = Math.max(from.x, to.x);
      const minY = Math.min(from.y, to.y), maxY = Math.max(from.y, to.y);
      const minZ = Math.min(from.z, to.z), maxZ = Math.max(from.z, to.z);
      const volume = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
      if (volume > 200000) throw new AgentError(CODES.INVALID_ARGS, `region volume ${volume} is too large (max 200000 blocks)`);
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          for (let z = minZ; z <= maxZ; z++) {
            const b = bot.blockAt(new Vec3(x, y, z));
            if (b && this._blockMatches(b, spec)) out.push(new Vec3(x, y, z));
            if (out.length >= spec.want * 3 + 64) break;
          }
          if (out.length >= spec.want * 3 + 64) break;
        }
        if (out.length >= spec.want * 3 + 64) break;
      }
    } else {
      if (!spec.blockIds.length) return out;
      const count = Math.min(256, Math.max(spec.want * 4, 32));
      try {
        const positions = bot.findBlocks({ matching: spec.blockIds, maxDistance: spec.radius, count });
        for (const pos of positions) {
          const b = bot.blockAt(pos);
          if (b && this._blockMatches(b, spec)) out.push(pos);
        }
      } catch (e) {
        this.logger?.warn?.('findBlocks failed', e.message);
      }
    }
    out.sort((a, b) => a.distanceTo(p) - b.distanceTo(p));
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
    if (!block || MINING_SKIP_BLOCKS.has(block.name)) return { broken: false, blockBefore: block?.name ?? null };
    if (typeof bot.canDigBlock === 'function' && !bot.canDigBlock(block)) {
      throw new Error(`cannot dig ${block.name} at ${pos}`);
    }
    let toolName = null;
    try {
      const tool = this._bestTool(block);
      if (tool && bot.heldItem?.type !== tool.type) {
        await bot.equip(tool, 'hand');
        toolName = tool.name;
      }
    } catch {
      /* best effort: mine without the optimal tool */
    }
    const beforeName = block.name;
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
    return { broken: !after || after.name !== beforeName, blockBefore: beforeName, blockAfter: after?.name ?? null, tool: toolName };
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
    await sleep(220);
    const bot = this.bot;
    for (let round = 0; round < 3 && task.state === 'running'; round++) {
      const drops = this._findDroppedItems(8).slice(0, 4);
      if (!drops.length) break;
      for (const drop of drops) {
        if (task.state !== 'running' || !bot.entities?.[drop.id]) continue;
        task._busy = false;
        const target = drop.position.clone();
        const goal = new goals.GoalNear(target.x, target.y, target.z, 0.6);
        task._currentGoal = goal;
        resetStuckTracker(task._stuck, Date.now());
        await this._internalDrive(task, goal, 2400);
        if (task.state !== 'running') return;
        const waitUntil = Date.now() + 1200;
        while (Date.now() < waitUntil && task.state === 'running') {
          if (!bot.entities?.[drop.id]) break;
          await sleep(120);
        }
        try {
          bot.pathfinder.setGoal(null);
        } catch {}
        task._currentGoal = null;
        await sleep(80);
      }
    }
  }

  async mine(args = {}) {
    const spec = this._parseMineArgs(args);
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 180000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const task = this._startTask('mine', { ...args, blocks: spec.blocks, count: spec.want, all: spec.all }, {
      timeoutMs,
      goal: { type: 'mine', blocks: spec.blocks, count: spec.want, all: spec.all, coords: spec.coords, region: spec.region },
      extra: {
        _spec: spec,
        _startPos: posObj(this.bot.entity.position),
        _collectedBefore: this._inventoryCounts(),
      },
    });
    const scaffold = await this._ensureScaffolding(task, {
      min: clampInt(args.scaffoldMin ?? this.config?.navigation?.scaffolding?.min, 0, 128, 8),
      budgetMs: clampInt(args.scaffoldBudgetMs ?? this.config?.navigation?.scaffolding?.budgetMs, 0, 30000, 1800),
      avoid: spec.blocks,
    }).catch(() => ({ scaffoldBlocks: 0, gathered: 0, crafted: 0 }));
    task.scaffold = scaffold;
    task._runPromise = (async () => {
      try {
        if (task.state !== 'running') return;
        const candidates = this._findMineCandidates(task, spec);
        task.progress.targetsFound = candidates.length;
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
        let mined = 0;
        let unreachable = 0;
        let failures = 0;
        const minedBlocks = [];
        let consecutiveUnreachable = 0;
        for (const pos of candidates) {
          if (task.state !== 'running') break;
          if (mined >= want) break;
          const block = this.bot.blockAt(pos);
          if (!block || !this._blockMatches(block, spec)) continue;
          task.progress.currentTarget = posObj(pos);
          task._busy = false;
          if (!this._withinReach(pos)) {
            const goal = new goals.GoalLookAtBlock(pos, this.bot.world, { reach: 4.5 });
            task._currentGoal = goal;
            const res = await this._internalDrive(task, goal, Math.min(30000, this._remainingMs(task)));
            if (task.state !== 'running') break;
            if (!res.ok) {
              unreachable++;
              consecutiveUnreachable++;
              failures++;
              this._addEvent(task, 'target_unreachable', `cannot reach ${block.name} at (${pos.x},${pos.y},${pos.z}): ${res.reason}`, { pos: posObj(pos), reason: res.reason });
              try {
                this.bot.pathfinder.setGoal(null);
              } catch {}
              if (consecutiveUnreachable >= 6 && mined === 0) break;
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
            this._addEvent(task, 'dig_incomplete', `block ${br.blockBefore} at (${pos.x},${pos.y},${pos.z}) still present`, { pos: posObj(pos) });
            continue;
          }
          mined++;
          consecutiveUnreachable = 0;
          minedBlocks.push({ block: br.blockBefore, pos: posObj(pos), tool: br.tool });
          task.progress.mined = mined;
          this._addEvent(task, 'mined', `mined ${br.blockBefore} at (${pos.x},${pos.y},${pos.z})`, { pos: posObj(pos), block: br.blockBefore, tool: br.tool });
          if (spec.collect) await this._collectDrops(task, pos);
          try {
            this.bot.pathfinder.setGoal(null);
          } catch {}
          task._currentGoal = null;
        }
        if (task.state !== 'running') return;
        const after = this._inventoryCounts();
        const collected = this._inventoryDelta(task._collectedBefore, after);
        const result = {
          requested: spec.want,
          all: spec.all,
          mined,
          minedBlocks,
          collected,
          targetsFound: candidates.length,
          unreachable,
          failures,
          blocksDug: task.progress.blocksDug || 0,
          scaffoldDug: task.progress.scaffoldDug || 0,
          scaffold,
          elapsedMs: Date.now() - task._startedAtMs,
          finalPath: task._lastPath || null,
        };
        if (mined >= want) {
          this._finishTask(task, 'completed', { result: { ...result, shortfall: 0 } });
        } else if (mined > 0) {
          this._finishTask(task, 'failed', {
            result,
            error: {
              code: CODES.ACTION_FAILED,
              reason: NAV_REASONS.PARTIAL,
              message: `Only mined ${mined} of ${want} requested ${spec.blocks.join(', ') || 'block(s)'} (unreachable=${unreachable}, failures=${failures})`,
              details: { mined, requested: spec.want, unreachable, failures },
            },
          });
        } else {
          this._finishTask(task, 'failed', {
            result,
            error: {
              code: CODES.ACTION_FAILED,
              reason: unreachable > 0 ? NAV_REASONS.NO_PATH : NAV_REASONS.PARTIAL,
              message: unreachable > 0 ? `Could not reach any of ${candidates.length} target block(s)` : `Failed to mine any target block (failures=${failures})`,
              details: { unreachable, failures, targetsFound: candidates.length },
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
      task: snap,
      path: task?._lastPath || snap?.progress?.path || null,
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
        canDig: this.movements?.canDig ?? null,
        scaffoldingBlocks: this.movements?.scafoldingBlocks?.length ?? 0,
      },
    };
  }
}

export { NAV_REASONS };
