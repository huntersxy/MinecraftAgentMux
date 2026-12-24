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
import { isDurabilityItem, planDigTool } from '../core/tool-selection.js';
import { planAccessRoute, validateRoutePlan, classifyRouteBlock } from '../core/route-planner.js';
import { executeRoutePlan, followOpenRoute, verifyRouteOpen } from '../core/route-executor.js';
import {
  isHazardBlockName as isTaxonomyHazardBlockName,
  isStructureBlockName,
} from '../core/block-taxonomy.js';
import {
  eyeDistanceToBlock,
  normalizeBlockPos,
  playerOverlapsFootprint,
  standingNodeOverlapsFootprint,
} from '../core/placement-geometry.js';
import {
  classifyHostile,
  computeFleeOrigin,
  isSolidBarrierBlock,
  sampleBarrierPositions,
} from '../core/combat-tactics.js';

const { pathfinder, Movements, goals } = pathfinderPkg;

/**
 * Goal wrapper that forbids ending on any standing column whose feet or head
 * overlap a protected/placement footprint (and optionally enforces eye reach).
 */
export class GoalAvoidingBlocks extends goals.Goal {
  constructor(innerGoal, avoidPositions = [], { target = null, maxReach = null } = {}) {
    super();
    this.innerGoal = innerGoal;
    this.avoidPositions = (Array.isArray(avoidPositions) ? avoidPositions : [])
      .map(normalizeBlockPos)
      .filter(Boolean);
    this.target = normalizeBlockPos(target);
    this.maxReach = Number.isFinite(Number(maxReach)) && Number(maxReach) > 0 ? Number(maxReach) : null;
    this.exactFeetOnly = true;
    this.x = innerGoal?.x;
    this.y = innerGoal?.y;
    this.z = innerGoal?.z;
  }

  heuristic(node) {
    const h = typeof this.innerGoal?.heuristic === 'function' ? this.innerGoal.heuristic(node) : 0;
    if (standingNodeOverlapsFootprint(node, this.avoidPositions)) {
      return Math.max(h, 1.5);
    }
    return h;
  }

  isEnd(node) {
    if (standingNodeOverlapsFootprint(node, this.avoidPositions)) return false;
    if (this.maxReach && this.target) {
      if (eyeDistanceToBlock(node, this.target, { centered: true }) > this.maxReach) return false;
    }
    return typeof this.innerGoal?.isEnd === 'function' ? Boolean(this.innerGoal.isEnd(node)) : true;
  }

  hasChanged() {
    return typeof this.innerGoal?.hasChanged === 'function' ? Boolean(this.innerGoal.hasChanged()) : false;
  }

  isValid() {
    return typeof this.innerGoal?.isValid === 'function' ? Boolean(this.innerGoal.isValid()) : true;
  }
}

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
const SURFACE_NATURAL_DIGGABLE = new Set([
  'stone', 'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'mud',
  'andesite', 'diorite', 'granite', 'tuff', 'deepslate', 'cobblestone', 'sand', 'red_sand',
  'gravel', 'clay', 'netherrack', 'sandstone', 'red_sandstone',
]);

const r3 = (n) => (typeof n === 'number' ? Math.round(n * 1000) / 1000 : n);
const posObj = (p) => (p ? { x: r3(p.x), y: r3(p.y), z: r3(p.z) } : null);
const floorEntityPos = (p) => ({ x: Math.floor(Number(p.x)), y: Math.floor(Number(p.y)), z: Math.floor(Number(p.z)) });

function normalizeBlockName(name) {
  return String(name || '').trim().toLowerCase().replace(/^minecraft:/, '');
}

function isHazardBlockName(name) {
  return isTaxonomyHazardBlockName(name, { includeTnt: true });
}

function isWaterPathHazardBlockName(name) {
  const n = normalizeBlockName(name);
  return ['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'].some((hazard) => n === hazard || n.endsWith(`:${hazard}`));
}

function isPathHazardBlockName(name) {
  const n = normalizeBlockName(name);
  return isHazardBlockName(n) || isWaterPathHazardBlockName(n);
}

function isSurfaceDiggable(block) {
  if (!block) return false;
  if (block.diggable !== false) return true;
  return SURFACE_NATURAL_DIGGABLE.has(normalizeBlockName(block.name));
}

function expectedDropNames(blockName, registry = null) {
  const n = normalizeBlockName(blockName);
  if (!n) return null;
  if (registry?.blocksByName?.[n]?.drops?.length) {
    const mapped = registry.blocksByName[n].drops
      .map((id) => registry.items?.[id]?.name || registry.blocks?.[id]?.name || null)
      .filter(Boolean)
      .map(normalizeBlockName);
    if (mapped.length) return [...new Set(mapped)];
  }
  if (/_log$|_wood$|_stem$|_hyphae$/.test(n)) return [n];
  if (n === 'stone' || n === 'deepslate') return ['cobblestone', 'cobbled_deepslate'];
  if (n === 'cobblestone' || n === 'cobbled_deepslate') return [n];
  if (n === 'grass_block' || n === 'dirt' || n === 'coarse_dirt' || n === 'rooted_dirt') return ['dirt'];
  if (n === 'coal_ore' || n === 'deepslate_coal_ore') return ['coal'];
  if (n === 'iron_ore' || n === 'deepslate_iron_ore') return ['raw_iron'];
  if (n === 'copper_ore' || n === 'deepslate_copper_ore') return ['raw_copper'];
  if (n === 'gold_ore' || n === 'deepslate_gold_ore') return ['raw_gold'];
  if (n === 'diamond_ore' || n === 'deepslate_diamond_ore') return ['diamond'];
  if (n === 'emerald_ore' || n === 'deepslate_emerald_ore') return ['emerald'];
  if (n === 'redstone_ore' || n === 'deepslate_redstone_ore') return ['redstone'];
  if (n === 'lapis_ore' || n === 'deepslate_lapis_ore') return ['lapis_lazuli'];
  return null;
}

function isDroppedItemEntity(entity) {
  const name = String(entity?.name || entity?.displayName || '').toLowerCase();
  return name === 'item' || name === 'item_stack' || !!(entity?.metadata?.item || entity?.metadata?.[8] || entity?.item || entity?.itemStack);
}

function droppedItemStack(entity) {
  return entity?.metadata?.item ?? entity?.metadata?.[8] ?? entity?.item ?? entity?.itemStack ?? null;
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
  constructor({ bot, logger, config = null, onTaskFinished = null }) {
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
    this.store = new NavTaskStore({
      historyLimit: 20,
      ...(typeof onTaskFinished === 'function'
        ? { onFinish: (task) => onTaskFinished(task) }
        : {}),
    });
    this._globalListeners = [];
    this._disposed = false;
    this._pausedGoal = null;
    this._pausedDynamic = false;
    this._defaultMovements = null;
    this.hazardMemory = null;
    this._setup();
    this._attachGlobalListeners();
  }

  getConfig() {
    return { ok: true, backend: 'mineflayer', engine: 'mineflayer-pathfinder', config: { ...this.navConfig } };
  }

  setConfig(patch = {}) {
    const { config, changed } = mergeNavConfig(this.navConfig, patch);
    this.navConfig = config;
    this.guard.dangerHealth = config.dangerHealth;
    this.guard.stuckMs = config.stuckMs;
    this.guard.maxStuckRecoveries = config.maxStuckRecoveries;
    if (this.bot?.pathfinder) {
      this._defaultMovements = this._buildMovements(this.bot);
      this.movements = this._defaultMovements;
      try {
        this.bot.pathfinder.setMovements(this.movements);
      } catch {
        /* ignore */
      }
    }
    return { ok: true, backend: 'mineflayer', engine: 'mineflayer-pathfinder', changed, config: { ...this.navConfig } };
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
      this._defaultMovements = this._buildMovements(bot);
      this.movements = this._defaultMovements;
    }
    if (bot.pathfinder) {
      bot.pathfinder.thinkTimeout = clampInt(this.config?.navigation?.pathfinder?.thinkTimeoutMs, 1000, 60000, 10000);
      bot.pathfinder.tickTimeout = clampInt(this.config?.navigation?.pathfinder?.tickTimeoutMs, 10, 100, 50);
      bot.pathfinder.searchRadius = -1;
      bot.pathfinder.enablePathShortcut = false;
      bot.pathfinder.LOSWhenPlacingBlocks = true;
    }
  }

  _buildMovements(bot, { allowPlaceOverride = null, allowBreakOverride = null } = {}) {
    const reg = bot.registry;
    const mv = new Movements(bot);
    const nc = this.navConfig || createNavConfig();
    // Baritone-modeled survival traversal controlled by unified navConfig.
    mv.canDig = allowBreakOverride === null ? !!nc.allowBreak : !!allowBreakOverride;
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
    const allowPlace = allowPlaceOverride === null ? !!nc.allowPlace : !!allowPlaceOverride;
    if (allowPlace) {
      for (const name of SCAFFOLD_NAMES) {
        const item = reg?.itemsByName?.[name];
        if (item && !mv.scafoldingBlocks.includes(item.id)) mv.scafoldingBlocks.push(item.id);
      }
    }
    if (nc.avoidHazards) {
      for (const [name, b] of Object.entries(reg?.blocksByName || {})) {
        if (b && isHazardBlockName(name)) mv.blocksToAvoid.add(b.id);
      }
      // A high liquid cost still permits a route through a deep pool. That is
      // unsafe for a protocol bot because it may enter water before the path
      // event can be cancelled. Keep liquid blocks out of dry routes. When
      // already swimming, leave the current liquid traversable so recovery can
      // still search for solid ground.
      const current = bot.entity?.position?.floored?.();
      const feet = current ? bot.blockAt?.(current)?.name : null;
      const head = current ? bot.blockAt?.(current.offset(0, 1, 0))?.name : null;
      const inWater = Boolean(bot.entity?.isInWater || isWaterBlockName(feet) || isWaterBlockName(head));
      if (!inWater) {
        for (const [name, b] of Object.entries(reg?.blocksByName || {})) {
          const normalized = normalizeBlockName(name);
          if (b && ['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'].includes(normalized)) {
            mv.blocksToAvoid.add(b.id);
          }
        }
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

  _applyMovements({ flee = false, allowPlaceOverride = null, allowBreakOverride = null } = {}) {
    if (!this.bot?.pathfinder) throw new AgentError(CODES.ACTION_FAILED, 'mineflayer-pathfinder plugin is not available on this bot', { reason: 'PATHFINDER_UNAVAILABLE' });
    if (flee) {
      this.bot.pathfinder.setMovements(this._buildFleeMovements(this.bot));
      return;
    }
    if (allowPlaceOverride !== null || allowBreakOverride !== null) {
      // Keep the temporary movement set in `this.movements` so stuck recovery
      // cannot silently replace allowPlace=false with the normal scaffold set.
      this.movements = this._buildMovements(this.bot, { allowPlaceOverride, allowBreakOverride });
      this.bot.pathfinder.setMovements(this.movements);
      return;
    }
    if (!this._defaultMovements) this._defaultMovements = this._buildMovements(this.bot);
    this.movements = this._defaultMovements;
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
      // A flee task carries an explicit guard override (dangerHealth: 0);
      // its health event must not abort the same retreat the monitor allows.
      const effectiveGuard = { ...this.guard, ...(task._guardOverrides || {}) };
      if (typeof bot.health === 'number' && bot.health <= effectiveGuard.dangerHealth) {
        this._finishTask(task, 'failed', {
          error: {
            code: CODES.ACTION_FAILED,
            reason: NAV_REASONS.DANGER_LOW_HEALTH,
            message: `Bot health dropped to ${bot.health} (<= ${effectiveGuard.dangerHealth}); navigation aborted to avoid death`,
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
        if (task._goal.exactFeetOnly || task._goal.avoidPositions?.length) {
          if (playerOverlapsFootprint(pos, task._goal.avoidPositions)) return false;
          return !!task._goal.isEnd(pos.floored());
        }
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
      const effectiveGuard = {
        ...this.guard,
        ...(task._guardOverrides || {}),
        avoidWater: this.navConfig?.avoidHazards !== false && task.args?.allowWater !== true,
      };
      const contactHazard = task._damageWindow?.lost > 0 ? this._hazardNearPathNode(pos) : null;
      if (contactHazard) {
        this._handleDanger(task, {
          kind: 'contact_hazard',
          reason: NAV_REASONS.DANGER_LOW_HEALTH,
          message: `Navigation stopped after damage near ${contactHazard.name || 'environment hazard'}`,
          details: { hazard: contactHazard, damageWindow: task._damageWindow, health: bot.health },
        }, { pos, feetName, headName, inLava, inWater });
        if (task.state !== 'running') return;
      }
      const danger = evaluateDanger({ dead: false, health: bot.health, oxygen: bot.oxygenLevel, inLava, inWater, feetBlock: feetName, headBlock: headName, damageWindow: task._damageWindow }, effectiveGuard);
      if (danger) {
        this._handleDanger(task, danger, { pos, feetName, headName, inLava, inWater });
        if (task.state !== 'running') return;
      }
      // Active hostile mob avoidance during navigation (honours navConfig.avoidHostileMobs & hostileAvoidRadius)
      const isFleeTask = task.goal?.kind === 'invert';
      const gm = String(bot.game?.gameMode || '').toLowerCase();
      if (!isFleeTask && gm !== 'creative' && gm !== 'spectator' && this.navConfig.avoidHostileMobs !== false && this.navConfig.hostileAvoidRadius > 0) {
        // Melee mobs can be handled close to the body, while ranged mobs can
        // start damaging the bot from much farther away. Scan the larger
        // radius for every navigation task so a skeleton or pillager cannot
        // begin firing before the six-block default notices it.
        const hostileScanRadius = Math.max(this.navConfig.hostileAvoidRadius, 16);
        const threats = this._findReachableHostiles(hostileScanRadius);
        if (threats.length) {
          const explosive = threats.find((t) => t.profile.archetype === 'explosive' && t.distance <= Math.min(4.5, this.navConfig.hostileAvoidRadius));
          const extreme = threats.find((t) => t.profile.archetype === 'extreme');
          const ranged = threats.find((t) => t.profile.archetype === 'ranged' && t.distance <= hostileScanRadius);
          const closeDamaging = (task._damageWindow?.lost || 0) > 0 && threats.find((t) => t.distance <= 4.0);
          const critical = explosive || extreme || ranged || closeDamaging;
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
                  scanRadius: hostileScanRadius,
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
      // The tracker intentionally resets after genuine movement. Keep a second,
      // task-level budget as well so a route cannot oscillate forever while
      // making tiny recovery movements around an impossible hazard or ledge.
      const cumulativeLimit = Math.max(6, (this.guard.maxStuckRecoveries || 3) * 2);
      if (task.progress.stuckRecoveries > cumulativeLimit) {
        this._finishTask(task, 'failed', {
          error: {
            code: CODES.ACTION_FAILED,
            reason: NAV_REASONS.STUCK,
            message: `Navigation made ${task.progress.stuckRecoveries} cumulative stuck recoveries without reaching the goal`,
            details: {
              position: posObj(pos),
              cumulativeRecoveries: task.progress.stuckRecoveries,
              cumulativeLimit,
              goal: task.goal,
              lastPath: task._lastPath || null,
            },
          },
        });
        return;
      }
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

  /**
   * Find a nearby block position where the bot can stand without remaining in
   * a liquid or contact hazard. The returned coordinates are player-feet
   * coordinates, matching Mineflayer pathfinder goal coordinates.
   */
  _findDryEscapeGoal(position = null, radius = 5) {
    const bot = this.bot;
    const p = position || bot?.entity?.position;
    if (!p || typeof bot?.blockAt !== 'function') return null;
    const base = new Vec3(Math.floor(Number(p.x)), Math.floor(Number(p.y)), Math.floor(Number(p.z)));
    const max = Math.max(2, Math.min(6, Number(radius) || 5));
    const candidates = [];
    const isPassable = (block) => {
      if (!block) return true;
      if (isPathHazardBlockName(block.name)) return false;
      return block.boundingBox !== 'block';
    };
    for (let dx = -max; dx <= max; dx++) {
      for (let dz = -max; dz <= max; dz++) {
        if (Math.hypot(dx, dz) > max + 0.25) continue;
        for (let dy = -4; dy <= 4; dy++) {
          const feet = base.offset(dx, dy, dz);
          const floor = bot.blockAt(feet.offset(0, -1, 0));
          const body = bot.blockAt(feet);
          const head = bot.blockAt(feet.offset(0, 1, 0));
          if (!floor || floor.boundingBox !== 'block' || isPathHazardBlockName(floor.name)) continue;
          if (!isPassable(body) || !isPassable(head)) continue;
          candidates.push({
            x: feet.x,
            y: feet.y,
            z: feet.z,
            score: Math.hypot(dx, dz) + Math.abs(dy) * 1.75,
          });
        }
      }
    }
    candidates.sort((a, b) => a.score - b.score);
    return candidates[0] ? { x: candidates[0].x, y: candidates[0].y, z: candidates[0].z } : null;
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
        // Some modded door collision shapes still stop pathfinder at the
        // threshold even after the door was opened.  Use a short, goal-facing
        // push through the already open doorway before considering digging or
        // a generic directional nudge.
        if (await this._nudgeThroughOpenDoor(task, task.goal)) return;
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
        const taskAllowsBreak = task._allowBreakOverride === undefined || task._allowBreakOverride === null
          ? this.navConfig?.allowBreak
          : task._allowBreakOverride;
        if (taskAllowsBreak && bot.entity?.position) {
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
                else if (!tool && this.navConfig?.autoTool !== false) await this._unequipDurabilityTool().catch(() => {});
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
      const remembered = Boolean(this.hazardMemory?.isKnownEntityHostile?.(e.name));
      if (!profile.hostile && !remembered) continue;
      const effectiveProfile = remembered && !profile.hostile
        ? { ...profile, hostile: true, passiveUntilProvoked: false, archetype: 'remembered_hostile', baseThreat: 1.1 }
        : profile;
      if (effectiveProfile.passiveUntilProvoked && !includeProvoked) continue;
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
      if (!blocked) out.push({ entity: e, profile: effectiveProfile, distance, remembered });
    }
    out.sort((a, b) => a.distance - b.distance);
    return out;
  }

  _recoverHostile(task, danger) {
    if (task._recovering || task._paused) return;
    task._recovering = true;
    (async () => {
      const bot = this.bot;
      const ranged = danger?.details?.archetype === 'ranged';
      const retreatDistance = ranged ? 24 : 10;
      const retreatMs = ranged ? 1800 : 1200;
      try {
        const origin = danger?.details?.fleeOrigin || bot.entity?.position;
        if (origin) {
          this._applyMovements({ flee: true });
          const fleeGoal = new goals.GoalInvert(new goals.GoalNearXZ(origin.x, origin.z, retreatDistance));
          try {
            bot.pathfinder.setGoal(fleeGoal, false);
          } catch {}
          await sleep(retreatMs);
          try {
            bot.pathfinder.setGoal(null);
            this._applyMovements();
          } catch {}
        }
        // A ranged mob can keep firing after a short dodge. Re-planning the
        // original goal here sends the bot straight back into the line of
        // sight, which caused the observed pillager death during surface
        // recovery. Leave the navigation task failed after the retreat so the
        // caller can choose combat, cover or a different route.
        if (ranged && task.state === 'running') {
          this._finishTask(task, 'failed', {
            error: {
              code: CODES.ACTION_FAILED,
              reason: NAV_REASONS.DANGER_HOSTILE,
              message: `Retreated ${retreatDistance} blocks from ranged hostile; original navigation was cancelled for safety`,
              details: {
                position: posObj(bot.entity.position),
                health: bot.health,
                threat: danger?.details?.threat || null,
                archetype: danger?.details?.archetype || 'ranged',
                retreatDistance,
              },
            },
          });
          return;
        }
      } finally {
        task._recovering = false;
        if (!ranged && task.state === 'running' && this.bot === bot && task._currentGoal) {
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
      const originalGoal = task._currentGoal;
      try {
        try { bot.pathfinder?.stop?.(); } catch {}
        const escape = this._findDryEscapeGoal(bot.entity?.position, 5);
        if (escape && task.state === 'running') {
          this._addEvent(task, 'drowning_escape', `routing to dry block (${escape.x},${escape.y},${escape.z})`, {
            escape,
          });
          const escapeGoal = new goals.GoalNear(escape.x, escape.y, escape.z, 1);
          await this._driveToGoal(task, escapeGoal, { timeoutMs: 3500, fastFailPartialMs: 900 }).catch(() => null);
          if (task.state !== 'running') return;
        }
        try {
          bot.clearControlStates();
          bot.setControlState('jump', true);
        } catch {}
        await sleep(1200);
        try {
          bot.clearControlStates();
        } catch {}
        const waterPos = bot.entity?.position?.floored?.();
        const waterFeet = waterPos ? bot.blockAt?.(waterPos)?.name : null;
        const waterHead = waterPos ? bot.blockAt?.(waterPos.offset(0, 1, 0))?.name : null;
        const stillInWater = Boolean(bot.entity?.isInWater || isWaterBlockName(waterFeet) || isWaterBlockName(waterHead));
        if (stillInWater && task.state === 'running') {
          this._finishTask(task, 'failed', {
            error: {
              code: CODES.ACTION_FAILED,
              reason: NAV_REASONS.DANGER_DROWNING,
              message: 'Navigation stopped after failing to leave water safely',
              details: { position: posObj(bot.entity?.position), oxygen: bot.oxygenLevel ?? null },
            },
          });
          return;
        }
      } finally {
        task._recovering = false;
        if (task.state === 'running' && this.bot === bot && originalGoal) {
          task._currentGoal = originalGoal;
          task._stuck.lastPos = null;
          task._stuck.lastProgressAt = Date.now();
          try { bot.pathfinder.setGoal(originalGoal, task.type === 'follow'); } catch {}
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
        if (this.navConfig?.avoidHazards !== false && (res?.status === 'success' || res?.status === 'partial') && Array.isArray(res.path)) {
          const unsafe = res.path.slice(1).map((node) => this._hazardNearPathNode(node)).find(Boolean);
          if (unsafe) {
            this._addEvent(task, 'hazard_path_blocked', `refused path beside ${unsafe.name}`, unsafe);
            try { bot.pathfinder.stop(); } catch {}
            done({ ok: false, reason: NAV_REASONS.HAZARD_PATH, hazard: unsafe });
            return;
          }
        }
        if (res?.status === 'success' && this._goalSatisfied(goal)) {
          done({ ok: true });
          return;
        }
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

  _goalSatisfied(goal) {
    const position = this.bot?.entity?.position;
    if (!position || typeof goal?.isEnd !== 'function') return false;
    try {
      if (goal.avoidPositions?.length && playerOverlapsFootprint(position, goal.avoidPositions)) {
        return false;
      }
      return Boolean(goal.isEnd(position.floored()));
    } catch {
      return false;
    }
  }

  _doorCandidatesForGoal(task, goalDesc = task?.goal, { open = null } = {}) {
    const bot = this.bot;
    if (!task || !bot?.entity?.position || !bot?.blockAt) return [];
    if (!goalDesc || goalDesc.kind === 'invert' || goalDesc.kind === 'follow') return [];
    const gx = Number(goalDesc.x);
    const gz = Number(goalDesc.z);
    if (!Number.isFinite(gx) || !Number.isFinite(gz)) return [];
    // GoalNear/GoalBlock coordinates refer to block coordinates.  Door
    // crossing tests use the physical center of that destination column.
    const goalX = gx + 0.5;
    const goalZ = gz + 0.5;

    const start = bot.entity.position;
    const vx = goalX - start.x;
    const vz = goalZ - start.z;
    const len2 = vx * vx + vz * vz;
    if (len2 < 0.04) return [];

    const base = typeof start.floored === 'function'
      ? start.floored()
      : { x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z) };
    const candidates = [];
    for (let dx = -3; dx <= 3; dx += 1) {
      for (let dy = 0; dy <= 1; dy += 1) {
        for (let dz = -3; dz <= 3; dz += 1) {
          const pos = new Vec3(base.x + dx, base.y + dy, base.z + dz);
          let block;
          try { block = bot.blockAt(pos); } catch { block = null; }
          if (!block || !/_door$/i.test(String(block.name || ''))) continue;
          let props;
          try { props = typeof block.getProperties === 'function' ? block.getProperties() : block.properties; } catch { props = block.properties; }
          if (props?.half && String(props.half).toLowerCase() !== 'lower') continue;
          const isOpen = props?.open === true || props?.open === 'true';
          if (open === true && !isOpen) continue;
          if (open === false && isOpen) continue;
          const cx = pos.x + 0.5;
          const cz = pos.z + 0.5;
          const sx = cx - start.x;
          const sz = cz - start.z;
          const dot = sx * vx + sz * vz;
          if (dot < -0.5 || dot > len2 + 1.5) continue;
          const cross = Math.abs(sx * vz - sz * vx) / Math.sqrt(len2);
          const distance = Math.hypot(sx, sz);
          if (distance > 3.8 || cross > 1.15) continue;
          const facing = String(props?.facing || '').toLowerCase();
          if (facing === 'north' || facing === 'south') {
            const plane = pos.z + 0.5;
            if (Math.abs(goalZ - start.z) < 1e-6 || (start.z - plane) * (goalZ - plane) > 0.05) continue;
            const t = (plane - start.z) / (goalZ - start.z);
            const acrossX = start.x + (goalX - start.x) * t;
            if (acrossX < pos.x - 0.1 || acrossX > pos.x + 1.1) continue;
          } else if (facing === 'east' || facing === 'west') {
            const plane = pos.x + 0.5;
            if (Math.abs(goalX - start.x) < 1e-6 || (start.x - plane) * (goalX - plane) > 0.05) continue;
            const t = (plane - start.x) / (goalX - start.x);
            const acrossZ = start.z + (goalZ - start.z) * t;
            if (acrossZ < pos.z - 0.1 || acrossZ > pos.z + 1.1) continue;
          }
          candidates.push({ block, pos, distance, cross, properties: props });
        }
      }
    }
    candidates.sort((a, b) => (a.distance + a.cross) - (b.distance + b.cross));
    return candidates;
  }

  /**
   * Open a nearby closed door before pathfinder plans its first step.
   *
   * On some NeoForge/modded servers the door state arrives with a full
   * collision box while it is closed.  Mineflayer-pathfinder can therefore
   * return a one-node partial path at the doorway even when
   * `canOpenDoors=true`.  Opening a door that is directly between the bot and
   * its goal keeps the normal pathfinder responsible for the actual movement
   * and avoids a blind forward nudge through walls.
   */
  async _openDoorForGoal(task, goalDesc = task?.goal) {
    const bot = this.bot;
    if (!task || task.state !== 'running' || this.navConfig?.canOpenDoors === false) return null;
    const candidate = this._doorCandidatesForGoal(task, goalDesc, { open: false })[0];
    if (!candidate) return null;
    try {
      const hitPoint = candidate.pos.offset(0.5, 0.25, 0.5);
      await bot.lookAt(hitPoint, true).catch(() => {});
      await bot.activateBlock(candidate.block);
      await sleep(100).catch(() => {});
      let after;
      try { after = bot.blockAt(candidate.pos); } catch { after = null; }
      let afterProps;
      try { afterProps = typeof after?.getProperties === 'function' ? after.getProperties() : after?.properties; } catch { afterProps = after?.properties; }
      if (afterProps?.open === true || afterProps?.open === 'true') {
        task._openedDoors = task._openedDoors || [];
        if (!task._openedDoors.some((door) => door.position?.x === candidate.pos.x && door.position?.y === candidate.pos.y && door.position?.z === candidate.pos.z)) {
          task._openedDoors.push({
            block: candidate.block.name,
            position: { x: candidate.pos.x, y: candidate.pos.y, z: candidate.pos.z },
          });
        }
        this._addEvent(task, 'door_opened_for_path', `opened ${candidate.block.name} at (${candidate.pos.x}, ${candidate.pos.y}, ${candidate.pos.z})`, {
          block: candidate.block.name,
          position: { x: candidate.pos.x, y: candidate.pos.y, z: candidate.pos.z },
        });
        return { opened: true, block: candidate.block.name, position: { x: candidate.pos.x, y: candidate.pos.y, z: candidate.pos.z } };
      }
    } catch {
      // A door can become invalid while chunks update. Let pathfinder report
      // the real navigation result instead of failing the whole task here.
    }
    return null;
  }

  async _closeOpenedDoors(task) {
    if (!task || task._doorsHandled) return { closed: [], leftOpen: [] };
    task._doorsHandled = true;
    const bot = this.bot;
    const closed = [];
    const leftOpen = [];
    for (const record of task._openedDoors || []) {
      const position = record?.position;
      if (!position || ![position.x, position.y, position.z].every((v) => Number.isFinite(Number(v)))) continue;
      const pos = new Vec3(Math.floor(Number(position.x)), Math.floor(Number(position.y)), Math.floor(Number(position.z)));
      let block;
      try { block = bot.blockAt(pos); } catch { block = null; }
      let props;
      try { props = typeof block?.getProperties === 'function' ? block.getProperties() : block?.properties; } catch { props = block?.properties; }
      const isOpen = props?.open === true || props?.open === 'true';
      if (!isOpen) continue;
      const hitPoint = pos.offset(0.5, 0.25, 0.5);
      const eye = bot.entity?.position?.offset
        ? bot.entity.position.offset(0, bot.entity.height ? bot.entity.height * 0.85 : 1.62, 0)
        : null;
      if (!eye || eye.distanceTo(hitPoint) > 4.5) {
        leftOpen.push({ ...record, reason: 'OUT_OF_REACH' });
        continue;
      }
      try {
        await bot.lookAt(hitPoint, true).catch(() => {});
        await bot.activateBlock(block);
        await sleep(100).catch(() => {});
        let after;
        try { after = bot.blockAt(pos); } catch { after = null; }
        let afterProps;
        try { afterProps = typeof after?.getProperties === 'function' ? after.getProperties() : after?.properties; } catch { afterProps = after?.properties; }
        if (afterProps?.open !== true && afterProps?.open !== 'true') {
          closed.push({ ...record });
          this._addEvent(task, 'door_closed_after_path', `closed ${record.block || after?.name || 'door'} at (${pos.x}, ${pos.y}, ${pos.z})`, {
            block: record.block || after?.name || null,
            position: { x: pos.x, y: pos.y, z: pos.z },
          });
        } else {
          leftOpen.push({ ...record, reason: 'CLOSE_REJECTED' });
        }
      } catch {
        leftOpen.push({ ...record, reason: 'CLOSE_FAILED' });
      }
    }
    for (const record of leftOpen) {
      this._addEvent(task, 'door_left_open', `left ${record.block || 'door'} open`, { position: record.position, reason: record.reason });
    }
    return { closed, leftOpen };
  }

  async _nudgeThroughOpenDoor(task, goalDesc = task?.goal) {
    const bot = this.bot;
    if (!task || task.state !== 'running' || this.navConfig?.canOpenDoors === false || !bot?.entity?.position) return false;
    const candidate = this._doorCandidatesForGoal(task, goalDesc, { open: true })[0];
    if (!candidate) return false;
    const gx = Number(goalDesc?.x);
    const gy = Number(goalDesc?.y);
    const gz = Number(goalDesc?.z);
    if (![gx, gz].every(Number.isFinite)) return false;
    const before = bot.entity.position.clone ? bot.entity.position.clone() : { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
    try {
      await bot.lookAt(new Vec3(gx + 0.5, Number.isFinite(gy) ? gy + 1 : before.y + 0.8, gz + 0.5), true).catch(() => {});
      bot.setControlState('forward', true);
      await sleep(700);
    } catch {
      return false;
    } finally {
      try { bot.clearControlStates(); } catch {}
    }
    const after = bot.entity.position;
    const moved = Math.hypot(after.x - before.x, after.z - before.z);
    if (moved >= 0.25) {
      this._addEvent(task, 'door_nudge', `nudged through open ${candidate.block.name} at (${candidate.pos.x}, ${candidate.pos.y}, ${candidate.pos.z})`, {
        block: candidate.block.name,
        position: { x: candidate.pos.x, y: candidate.pos.y, z: candidate.pos.z },
        moved: r3(moved),
      });
      return true;
    }
    return false;
  }

  /**
   * Mineflayer can only plan through chunks that have already arrived from the
   * server. A distant GoalXZ therefore fails immediately even when the terrain
   * between the bot and the target is ordinary and walkable. Warm the route in
   * short, horizontal segments so each successful segment loads the next area.
   */
  async _driveProgressivelyToGoal(task, plan, args = {}) {
    if (args.progressive === false || args.chunkWarmup === false) return null;
    if (plan?.entity || plan?.goalDesc?.kind === 'invert') return null;
    const target = plan?.target;
    if (!Number.isFinite(Number(target?.x)) || !Number.isFinite(Number(target?.z))) return null;
    const current = this.bot?.entity?.position;
    if (!current) return null;

    const threshold = clampInt(args.progressiveThreshold, 8, 64, 24);
    const step = clampInt(args.progressiveStep, 8, 32, 12);
    const maxSteps = clampInt(args.progressiveMaxSteps, 1, 64, 32);
    const segmentTimeoutMs = clampInt(args.progressiveSegmentTimeoutMs, 3000, 30000, 12000);
    let distance = Math.hypot(Number(target.x) - current.x, Number(target.z) - current.z);
    if (distance <= threshold) return null;

    let steps = 0;
    while (distance > threshold && steps < maxSteps) {
      if (task.state !== 'running') return { ok: false, reason: NAV_REASONS.CANCELLED, progressive: true, warmupSteps: steps };
      const pos = this.bot.entity.position;
      const dx = Number(target.x) - pos.x;
      const dz = Number(target.z) - pos.z;
      distance = Math.hypot(dx, dz);
      if (distance <= threshold) break;

      const advance = Math.min(step, distance - threshold * 0.25);
      const tx = Math.round(pos.x + (dx / distance) * advance);
      const tz = Math.round(pos.z + (dz / distance) * advance);
      if (tx === Math.floor(pos.x) && tz === Math.floor(pos.z)) break;

      const segmentGoal = new goals.GoalXZ(tx, tz);
      this._addEvent(task, 'chunk_warmup', `walking a short segment toward ${Math.floor(target.x)},${Math.floor(target.z)}`, {
        x: tx,
        z: tz,
        remainingDistance: Math.round(distance * 10) / 10,
        step: steps + 1,
      });
      const remainingMs = this._remainingMs(task);
      if (remainingMs <= 0) return { ok: false, reason: NAV_REASONS.TIMEOUT, progressive: true, warmupSteps: steps };
      const segment = await this._driveToGoal(task, segmentGoal, {
        timeoutMs: Math.min(remainingMs, segmentTimeoutMs),
      });
      steps += 1;
      if (!segment.ok) return { ...segment, progressive: true, warmupSteps: steps };

      const after = this.bot.entity.position;
      const nextDistance = Math.hypot(Number(target.x) - after.x, Number(target.z) - after.z);
      if (nextDistance >= distance - 0.5) {
        return {
          ok: false,
          reason: NAV_REASONS.NO_PATH,
          progressive: true,
          warmupSteps: steps,
          error: 'Progressive navigation made no measurable progress',
        };
      }
      distance = nextDistance;
    }

    if (distance > threshold) {
      return { ok: false, reason: NAV_REASONS.NO_PATH, progressive: true, warmupSteps: steps };
    }
    const remainingMs = this._remainingMs(task);
    if (remainingMs <= 0) return { ok: false, reason: NAV_REASONS.TIMEOUT, progressive: true, warmupSteps: steps };
    const final = await this._driveToGoal(task, task._goal, { timeoutMs: remainingMs });
    return { ...final, progressive: true, warmupSteps: steps };
  }

  async _driveAroundHazard(task, plan, args = {}, hazard = null) {
    const target = plan?.target;
    const current = this.bot?.entity?.position;
    const danger = hazard?.pos;
    if (!target || !current || !danger || !Number.isFinite(Number(danger.x)) || !Number.isFinite(Number(danger.z))) return null;

    const baseRadius = clampInt(args.hazardDetourRadius, 4, 16, 8);
    const radii = [...new Set([baseRadius, Math.max(baseRadius * 2, 16), Math.max(baseRadius * 3, 24)])];
    for (const radius of radii) {
      const offsets = [
        [radius, 0], [-radius, 0], [0, radius], [0, -radius],
        [radius, radius], [radius, -radius], [-radius, radius], [-radius, -radius],
      ];
      const candidates = offsets
        .map(([dx, dz]) => ({ x: Math.round(Number(danger.x) + dx), z: Math.round(Number(danger.z) + dz) }))
        .filter((candidate, index, list) => list.findIndex((x) => x.x === candidate.x && x.z === candidate.z) === index)
        .filter((candidate) => !this._hazardNearPathNode({ x: candidate.x, y: Number(danger.y) || current.y, z: candidate.z }))
        .sort((a, b) => {
          const score = (p) => Math.hypot(Number(target.x) - p.x, Number(target.z) - p.z)
            + Math.hypot(p.x - current.x, p.z - current.z) * 0.15;
          return score(a) - score(b);
        });

      for (const candidate of candidates.slice(0, 5)) {
        if (task.state !== 'running' || this._remainingMs(task) <= 0) return { ok: false, reason: NAV_REASONS.TIMEOUT, hazardDetour: true };
        this._addEvent(task, 'hazard_detour', `routing around ${hazard.name || 'hazard'}`, {
          hazard: danger,
          waypoint: candidate,
          radius,
        });
        const detour = await this._driveToGoal(task, new goals.GoalXZ(candidate.x, candidate.z), {
          timeoutMs: Math.min(this._remainingMs(task), clampInt(args.hazardDetourTimeoutMs, 4000, 30000, 12000)),
        });
        if (!detour.ok) continue;
        const final = await this._driveProgressivelyToGoal(task, plan, args);
        if (final) return { ...final, hazardDetour: true };
        return { ...detour, hazardDetour: true };
      }
    }
    return null;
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

  _hazardNearPathNode(node) {
    if (!node || !this.bot?.blockAt) return null;
    const base = new Vec3(Math.floor(node.x), Math.floor(node.y), Math.floor(node.z));
    const remembered = this.hazardMemory?.findRiskNear?.({ x: base.x, y: base.y, z: base.z }, { radius: 1.5 });
    if (remembered) return { pos: remembered.position, name: remembered.sourceName, remembered: true, confidence: remembered.confidence };
    // Cactus and berry-like blocks damage entities standing beside them. Check
    // the one-block horizontal safety ring, not only the exact path cell.
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -3; dy <= 5; dy++) {
          const pos = base.offset(dx, dy, dz);
          const block = this.bot.blockAt(pos, false);
          if (!block) continue;
          // Water below a dry-land path or far overhead is not a walkable hazard;
          // only treat water-family blocks as path hazards at body height (dy 0..1).
          if (isWaterPathHazardBlockName(block.name) && (dy < 0 || dy > 1)) continue;
          if (isPathHazardBlockName(block.name)) return { pos: posObj(pos), name: block.name };
        }
      }
    }
    return null;
  }

  /**
   * Return a learned or currently visible hazard close to a standing position.
   * Idle survival uses the same check as path validation so the reflex does not
   * disagree with the route planner about a modded contact-damage block.
   */
  findHazardNear(position = null) {
    const p = position || this.bot?.entity?.position;
    if (!p) return null;
    return this._hazardNearPathNode(p);
  }

  /**
   * Detect a dense visible field of contact hazards before the bot walks into
   one of them. This is deliberately based on the loaded block registry, so a
   modded cactus-like block is handled without adding its name to a global list
   in the idle controller.
   */
  findHazardFieldNear(position = null, radius = 8) {
    const p = position || this.bot?.entity?.position;
    if (!p || !this.bot?.blockAt) return null;
    const base = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    const blocks = [];
    const seen = new Set();
    const max = Math.max(2, Math.min(16, Number(radius) || 8));
    for (let dx = -max; dx <= max; dx++) {
      for (let dz = -max; dz <= max; dz++) {
        if (dx * dx + dz * dz > max * max) continue;
        for (let dy = -3; dy <= 5; dy++) {
          const pos = base.offset(dx, dy, dz);
          const key = `${pos.x},${pos.y},${pos.z}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const block = this.bot.blockAt(pos, false);
          if (block && isPathHazardBlockName(block.name)) blocks.push({ pos: posObj(pos), name: block.name });
        }
      }
    }
    if (blocks.length < 4) return null;
    const center = blocks.reduce((sum, item) => ({
      x: sum.x + item.pos.x,
      y: sum.y + item.pos.y,
      z: sum.z + item.pos.z,
    }), { x: 0, y: 0, z: 0 });
    center.x /= blocks.length;
    center.y /= blocks.length;
    center.z /= blocks.length;
    const nearest = blocks
      .slice()
      .sort((a, b) => Math.hypot(a.pos.x - p.x, a.pos.z - p.z) - Math.hypot(b.pos.x - p.x, b.pos.z - p.z))[0];
    return { count: blocks.length, center: posObj(center), nearest, blocks: blocks.slice(0, 64) };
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
    try {
      const plan = planDigTool({
        block,
        inventory: {
          items: bot.inventory?.items?.() || [],
          mainHand: bot.heldItem ? { name: bot.heldItem.name, maxDurability: bot.heldItem.maxDurability } : null,
          selectedSlot: bot.quickBarSlot,
        },
        registry: bot.registry || null,
        moddedTools: bot._moddedRegistry?.tools || null,
        harvest: true,
      });
      return plan.selected || null;
    } catch {
      return null;
    }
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
        const tool = this.navConfig?.autoTool !== false ? this._bestTool(block) : null;
        if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand').catch(() => {});
        else if (!tool && this.navConfig?.autoTool !== false) await this._unequipDurabilityTool().catch(() => {});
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
      const matches = Object.values(bot.entities || {})
        .filter((en) => en && en !== bot.entity && en.position)
        .filter((en) => String(en.username || '').toLowerCase() === key || String(en.name || '').toLowerCase() === key)
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
      if (matches.length) return matches[0];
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
    const avoidPositions = Array.isArray(args.avoidPositions)
      ? args.avoidPositions.map(normalizeBlockPos).filter(Boolean)
      : [];
    const noFallback = args.noFallback === true || args.strictGoal === true;
    const maxReach = Number.isFinite(Number(args.maxReach)) && Number(args.maxReach) > 0 ? Number(args.maxReach) : null;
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
      if (!noFallback) {
        fallbackGoal = new goals.GoalNear(Math.floor(x), Math.floor(y), Math.floor(z), 2);
        fallbackDesc = { kind: 'near', x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), range: 2 };
      }
    } else if (mode === 'xz' || !Number.isFinite(y)) {
      goal = new goals.GoalXZ(Math.floor(x), Math.floor(z));
      goalDesc = { kind: 'xz', x: Math.floor(x), z: Math.floor(z) };
    } else {
      goal = new goals.GoalNear(x, y, z, range);
      goalDesc = { kind: 'near', x: r3(x), y: r3(y), z: r3(z), range, ...(matchedBlock ? { block: matchedBlock.name } : {}) };
      if (!noFallback) {
        const wider = Math.max(range + 3, 4);
        fallbackGoal = new goals.GoalNear(x, y, z, wider);
        fallbackDesc = { kind: 'near', x: r3(x), y: r3(y), z: r3(z), range: wider };
      }
    }
    if (avoidPositions.length && mode !== 'invert' && mode !== 'flee') {
      const reachTarget = Number.isFinite(y) ? { x, y, z } : null;
      goal = new GoalAvoidingBlocks(goal, avoidPositions, { target: reachTarget, maxReach });
      goalDesc = { ...goalDesc, avoidPositions };
      if (fallbackGoal) {
        fallbackGoal = new GoalAvoidingBlocks(fallbackGoal, avoidPositions, { target: reachTarget, maxReach });
        fallbackDesc = { ...fallbackDesc, avoidPositions };
      }
    }
    return { goal, goalDesc, fallbackGoal, fallbackDesc, entity, matchedBlock, target: { x: r3(x), y: y === null ? null : r3(y), z: r3(z), range } };
  }

  async goto(args = {}) {
    const plan = this._buildGotoPlan(args);
    const requestedGoal = plan.goal;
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
        _allowBreakOverride: args.allowBreak === undefined ? null : Boolean(args.allowBreak),
        _allowPlaceOverride: args.allowPlace === undefined ? null : Boolean(args.allowPlace),
        _requiredY: Number.isFinite(Number(args.requiredY)) ? Number(args.requiredY) : null,
        _verticalTolerance: clampInt(args.verticalTolerance, 0, 16, 2),
        _startPos: posObj(this.bot.entity.position),
        entity: plan.entity ? { id: plan.entity.id ?? null, username: plan.entity.username ?? plan.entity.name ?? null } : null,
      },
    });
    task._runPromise = (async () => {
      try {
        const actionNoBuild = args.allowPlace === false;
        const actionNoDig = args.allowBreak === false;
        const noTerrainMutation = actionNoBuild && actionNoDig;
        task.scaffold = isFlee || noTerrainMutation || plan.goal.isEnd(this.bot.entity.position.floored())
          ? { scaffoldBlocks: this._scaffoldCount(), gathered: 0, crafted: 0, blocksDug: 0 }
          : await this._ensureScaffolding(task, {
            min: clampInt(args.scaffoldMin ?? this.config?.navigation?.scaffolding?.min, 0, 128, 8),
            budgetMs: clampInt(args.scaffoldBudgetMs ?? this.config?.navigation?.scaffolding?.budgetMs, 0, 30000, 2200),
          }).catch(() => ({ scaffoldBlocks: 0, gathered: 0, crafted: 0 }));
        if (task.state !== 'running') return;
        if (isFlee) this._applyMovements({ flee: true });
        else this._applyMovements({
          ...(actionNoBuild ? { allowPlaceOverride: false } : {}),
          // Pathfinder never digs implicit tunnels/shafts now.  Any terrain
          // excavation goes through the structured route planner below.
          allowBreakOverride: false,
        });
        await this._openDoorForGoal(task, task.goal);
        if (task.state !== 'running') return;
        let res = await this._driveToGoal(task, task._goal, { timeoutMs: this._remainingMs(task) });
        if (isFlee) {
          try { this._applyMovements(); } catch {}
        }
        if (task.state !== 'running') return;
        if (!res.ok && res.reason === NAV_REASONS.NO_PATH) {
          const progressive = await this._driveProgressivelyToGoal(task, plan, args);
          if (progressive) res = progressive;
          if (task.state !== 'running') return;
        }
        if (!res.ok && res.reason === NAV_REASONS.NO_PATH && !isFlee && args.allowBreak !== false) {
          const planned = await this._gotoViaRoute(task, plan, args);
          if (task.state !== 'running') return;
          if (planned?.ok) {
            res = { ok: true, route: planned.route };
          } else if (planned?.reason) {
            res = { ok: false, reason: planned.reason, error: planned.message || 'No safe structured route to the goal', routeRejections: planned.rejections || [] };
          }
        }
        let hazardDetours = 0;
        while (!res.ok && res.reason === NAV_REASONS.HAZARD_PATH && hazardDetours < 3) {
          // Contact hazards and learned incident positions are hard route
          // boundaries. A detour around them can still enter the same cactus
          // field or remembered hostile zone, so leave replanning to the next
          // higher-level plan instead of walking farther on a failed route.
          const hardHazard = res.hazard?.remembered || isPathHazardBlockName(res.hazard?.name);
          if (hardHazard) break;
          const detour = await this._driveAroundHazard(task, plan, args, res.hazard);
          hazardDetours += 1;
          if (!detour) break;
          res = detour;
          if (task.state !== 'running') return;
        }
        // A hazard detour can successfully reach its temporary waypoint while
        // leaving the original goal unfinished. Never report that waypoint as
        // the requested destination. Re-plan the original goal from the safe
        // position before allowing the task to complete.
        if (res.ok && !this._goalSatisfied(requestedGoal)) {
          this._addEvent(task, 'goal_replan_after_detour', 'detour reached a safe waypoint; resuming the original goal');
          task._goal = requestedGoal;
          task.goal = plan.goalDesc;
          res = await this._driveToGoal(task, requestedGoal, { timeoutMs: this._remainingMs(task) });
          if (task.state !== 'running') return;
        }
        if (res.ok && !this._goalSatisfied(requestedGoal)) {
          res = { ok: false, reason: 'GOAL_NOT_REACHED', error: 'Navigation returned success without reaching the requested goal' };
        }
        if (!res.ok && res.reason === NAV_REASONS.NO_PATH && task._fallbackGoal && !task._fallbackTried) {
          task._fallbackTried = true;
          this._addEvent(task, 'path_fallback', `no path to ${JSON.stringify(task.goal)}; retrying with widened range`, task._fallbackDesc);
          task._goal = task._fallbackGoal;
          task.goal = task._fallbackDesc;
          res = await this._driveToGoal(task, task._goal, { timeoutMs: this._remainingMs(task) });
          if (task.state !== 'running') return;
          if (res.ok && !this._goalSatisfied(requestedGoal)) {
            res = { ok: false, reason: 'GOAL_NOT_REACHED', error: 'Widened fallback range did not reach the requested goal' };
          } else if (res.ok) {
            task._goal = requestedGoal;
            task.goal = plan.goalDesc;
          }
        }
        if (!res.ok) {
          const reason = res.reason || NAV_REASONS.NO_PATH;
          this._finishTask(task, 'failed', {
            error: {
              code: reason === NAV_REASONS.TIMEOUT ? CODES.TIMEOUT : CODES.ACTION_FAILED,
              reason,
              message: reason === NAV_REASONS.NO_PATH ? `No path found to ${JSON.stringify(task.goal)}` : reason === NAV_REASONS.HAZARD_PATH ? 'Refused a path that passed beside a hazardous block' : res.error || `Failed to reach goal: ${reason}`,
              details: { goal: task.goal, position: posObj(this.bot.entity.position), lastPath: task._lastPath || null, stuckRecoveries: task.progress.stuckRecoveries || 0, ...(res.hazard ? { hazard: res.hazard } : {}) },
            },
          });
          return;
        }
        const p = this.bot.entity.position;
        if (task._requiredY !== null && Math.abs(Number(p.y) - task._requiredY) > task._verticalTolerance) {
          this._finishTask(task, 'failed', {
            error: {
              code: CODES.ACTION_FAILED,
              reason: 'VERTICAL_MISMATCH',
              message: `Reached horizontal target but y=${r3(p.y)} is outside required y=${r3(task._requiredY)}±${task._verticalTolerance}`,
              details: {
                position: posObj(p),
                requiredY: task._requiredY,
                verticalTolerance: task._verticalTolerance,
                goal: task.goal,
              },
            },
          });
          return;
        }
        const doorClosure = await this._closeOpenedDoors(task);
        const result = {
          arrived: true,
          goal: task.goal,
          ...(task._lastRoute ? { route: task._lastRoute } : {}),
          traveledDistance: task._startPos ? r3(Math.hypot(p.x - task._startPos.x, p.y - task._startPos.y, p.z - task._startPos.z)) : null,
          elapsedMs: Date.now() - task._startedAtMs,
          stuckRecoveries: task.progress.stuckRecoveries || 0,
          blocksDug: task.progress.blocksDug || 0,
          blocksDugForPath: Math.max(0, (task.progress.blocksDug || 0) - (task.progress.scaffoldDug || 0)),
          dugPositions: task._dugBlocks || [],
          scaffold: task.scaffold,
          finalPath: task._lastPath || null,
          ...(doorClosure.closed.length || doorClosure.leftOpen.length ? { doorClosure } : {}),
          ...(task._requiredY !== null ? { verticalCheck: { requiredY: task._requiredY, actualY: r3(p.y), tolerance: task._verticalTolerance } } : {}),
        };
        this._finishTask(task, 'completed', { result });
      } catch (e) {
        if (task.state === 'running') {
          this._finishTask(task, 'failed', {
            error: { code: e?.code || CODES.INTERNAL_ERROR, reason: e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, message: e?.message || String(e) },
          });
        }
      } finally {
        if (!isFlee) {
          try { this._applyMovements(); } catch {}
        }
        if (task._openedDoors?.length && !task._doorsHandled) {
          await this._closeOpenedDoors(task).catch(() => {});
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

  /* --------------------------- structured routes ------------------------- */

  _routeScope() {
    if (typeof this.worldMemoryScope === 'function') {
      try { return this.worldMemoryScope(); } catch {}
    }
    const host = this.backend?.host || this.config?.host || null;
    const port = this.backend?.port || this.config?.port || 25565;
    return {
      serverKey: host ? `${host}:${port}` : 'local',
      dimension: this.bot?.game?.dimension || 'overworld',
    };
  }

  _routeIsProtected(pos) {
    if (!pos) return false;
    if (this.navConfig?.protectBuilds !== false && typeof this._isLikelyPlayerStructure === 'function' && this._isLikelyPlayerStructure(pos)) {
      return true;
    }
    if (this.navConfig?.protectRoutes !== false && this.worldMemory?.isProtectedByRoute) {
      try {
        if (this.worldMemory.isProtectedByRoute({ scope: this._routeScope(), pos }).protected) return true;
      } catch {}
    }
    return false;
  }

  _routeBlockAt(x, y, z) {
    try {
      const block = this.bot?.blockAt?.(new Vec3(x, y, z));
      return block || null;
    } catch {
      return null;
    }
  }

  _routeStandInfo(pos, headroom = 3) {
    if (!pos) return { ok: false, reason: 'NO_STAND' };
    const p = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
    const floor = classifyRouteBlock(this._routeBlockAt(p.x, p.y - 1, p.z));
    if (floor.kind !== 'solid') return { ok: false, reason: 'NO_FLOOR', floor };
    for (let h = 0; h < headroom; h++) {
      const rec = classifyRouteBlock(this._routeBlockAt(p.x, p.y + h, p.z));
      if (rec.kind !== 'air' && rec.kind !== 'passable') return { ok: false, reason: 'NO_HEADROOM', h, block: rec };
    }
    return { ok: true, stand: { x: p.x, y: p.y, z: p.z }, floor };
  }

  _findRouteEntrances(target, { current = null, radius = 24, headroom = 3 } = {}) {
    const out = [];
    const seen = new Set();
    const add = (p) => {
      if (!p) return;
      const f = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
      const k = `${f.x},${f.y},${f.z}`;
      if (seen.has(k)) return;
      const info = this._routeStandInfo(f, headroom);
      if (!info.ok) return;
      seen.add(k);
      out.push(info.stand);
    };
    const cur = current || (this.bot?.entity?.position ? floorEntityPos(this.bot.entity.position) : null);
    add(cur);
    const t = target ? floorEntityPos(target) : null;
    if (!t) return out;
    const r = clampInt(radius, 4, 64, 24);
    const stride = Math.max(1, Math.floor(r / 8));
    // Search a bounded set of columns around the target; each column is
    // scanned downward from a safe upper bound until a walkable surface is
    // found.  This never scans the whole world.
    for (let dx = -r; dx <= r && out.length < 20; dx += stride) {
      for (let dz = -r; dz <= r && out.length < 20; dz += stride) {
        if (dx * dx + dz * dz > r * r) continue;
        const x = t.x + dx;
        const z = t.z + dz;
        const top = Math.min(300, Math.max((cur?.y ?? t.y) + 8, t.y + 16));
        const bottom = Math.max(-62, t.y + 2);
        for (let y = top; y >= bottom; y--) {
          const info = this._routeStandInfo({ x, y, z }, headroom);
          if (!info.ok) continue;
          add(info.stand);
          break;
        }
      }
    }
    return out;
  }

  _routePlanOptions(entranceOrEntrances, target, extra = {}) {
    const opts = {
      target,
      shape: this.navConfig?.routeShape || 'auto',
      width: this.navConfig?.routeWidth ?? 1,
      headroom: this.navConfig?.routeHeadroom ?? 3,
      maxDepth: 64,
      maxDrift: Math.max(32, this.navConfig?.routeSearchRadius ?? 24),
      blockAt: (x, y, z) => this._routeBlockAt(x, y, z),
      isProtected: (p) => this._routeIsProtected(p),
      protectStructures: this.navConfig?.protectBuilds !== false,
      avoidHazards: this.navConfig?.avoidHazards !== false,
      ...extra,
    };
    if (Array.isArray(entranceOrEntrances)) opts.entrances = entranceOrEntrances;
    else opts.entrance = entranceOrEntrances;
    return opts;
  }

  _persistRoute(plan, { purpose = 'access', parentId = null } = {}) {
    if (!plan || !plan.ok) return plan;
    if (!plan.id) {
      plan.id = `route-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }
    const record = {
      ...plan,
      purpose,
      ...(parentId ? { parentId } : {}),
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

  _routeAdapter(task) {
    const nav = this;
    return {
      async getStand() {
        const p = nav.bot?.entity?.position;
        if (!p) throw new Error('player position unavailable');
        return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
      },
      async readBlocks(positions) {
        return positions.map((p) => {
          const block = nav._routeBlockAt(p.x, p.y, p.z);
          return block ? { ...block, x: p.x, y: p.y, z: p.z } : { x: p.x, y: p.y, z: p.z, name: '', unknown: true };
        });
      },
      async dig(cell) {
        return await nav._digRouteCell(cell, task);
      },
      async walkTo(stand, ctx = {}) {
        return await nav._walkRouteToStand(stand, task, ctx);
      },
      async isCancelled() {
        return Boolean(task && task.state !== 'running');
      },
    };
  }

  async _digRouteCell(cell, task = null) {
    const bot = this.bot;
    const pos = new Vec3(cell.x, cell.y, cell.z);
    if (task && task.state !== 'running') return { ok: false, reason: 'CANCELLED' };
    const block = bot.blockAt(pos);
    if (!block || block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') {
      return { ok: true, broken: false, alreadyClear: true, blockBefore: block?.name || 'air' };
    }
    const rec = classifyRouteBlock(block);
    if (rec.kind !== 'solid') return { ok: false, reason: `UNSAFE_${rec.kind.toUpperCase()}`, blockBefore: block.name };
    if (cell.expectedName && normalizeBlockName(block.name) !== cell.expectedName) {
      return { ok: false, reason: 'BLOCK_CHANGED', expected: cell.expectedName, blockBefore: block.name };
    }
    if (!this._isSafeToBreak(pos)) return { ok: false, reason: 'UNSAFE_DIG', blockBefore: block.name };
    if (this.navConfig?.protectBuilds !== false && this._isLikelyPlayerStructure(pos, block)) {
      return { ok: false, reason: 'PROTECTED_ZONE', blockBefore: block.name };
    }
    if (this.navConfig?.protectRoutes !== false && this.worldMemory?.isProtectedByRoute) {
      try {
        if (this.worldMemory.isProtectedByRoute({ scope: this._routeScope(), pos, excludeRouteId: task?._activeRouteId || null }).protected) {
          return { ok: false, reason: 'ROUTE_PROTECTED', blockBefore: block.name };
        }
      } catch {}
    }
    let chosenTool = null;
    try {
      chosenTool = this.navConfig?.autoTool !== false ? this._bestTool(block) : null;
      if (chosenTool && bot.heldItem?.type !== chosenTool.type) await bot.equip(chosenTool, 'hand');
      else if (!chosenTool && this.navConfig?.autoTool !== false) await this._unequipDurabilityTool().catch(() => {});
    } catch {}
    try {
      if (bot.pathfinder?.setGoal) bot.pathfinder.setGoal(null);
      bot.clearControlStates?.();
    } catch {}
    let timer = null;
    try {
      const digPromise = Promise.resolve().then(() => bot.dig(block, true));
      digPromise.catch(() => {});
      await Promise.race([
        digPromise,
        new Promise((_, rej) => {
          timer = setTimeout(() => {
            try { bot.stopDigging?.(); } catch {}
            rej(new Error(`route dig timeout at ${pos.x},${pos.y},${pos.z}`));
          }, 25000);
        }),
      ]);
    } catch (e) {
      return { ok: false, reason: 'DIG_FAILED', message: e.message, blockBefore: block.name };
    } finally {
      if (timer) clearTimeout(timer);
    }
    await sleep(40);
    const after = bot.blockAt(pos);
    const broken = !after || ['air', 'cave_air', 'void_air'].includes(after.name);
    if (broken) {
      if (task) {
        task.progress.blocksDug = (task.progress.blocksDug || 0) + 1;
        if (!Array.isArray(task._dugBlocks)) task._dugBlocks = [];
        task._dugBlocks.push({ x: cell.x, y: cell.y, z: cell.z, block: block.name, forRoute: true });
      }
    }
    return { ok: broken, broken, blockBefore: block.name, tool: chosenTool?.name || null };
  }

  async _walkRouteToStand(stand, task, { timeoutMs = 9000 } = {}) {
    const bot = this.bot;
    const p = bot?.entity?.position;
    if (!p) return { ok: false, reason: 'NO_POSITION' };
    if (Math.abs(p.x - (stand.x + 0.5)) <= 0.65 && Math.abs(p.z - (stand.z + 0.5)) <= 0.65 && Math.abs(p.y - stand.y) <= 0.65) {
      return { ok: true, alreadyThere: true };
    }
    if (!bot.pathfinder || !this._internalDrive) return { ok: false, reason: 'PATHFINDER_UNAVAILABLE' };
    const prevMovements = this.movements;
    const noDig = this._buildMovements(bot, { allowBreakOverride: false, allowPlaceOverride: false });
    try {
      bot.pathfinder.setMovements(noDig);
      const goal = new goals.GoalBlock(stand.x, stand.y, stand.z);
      const res = await this._internalDrive(task, goal, timeoutMs, { fastFailPartialMs: 1400 });
      if (!res?.ok) return { ok: false, reason: res?.reason || NAV_REASONS.NO_PATH };
      const now = bot.entity?.position;
      if (!now || Math.abs(now.x - (stand.x + 0.5)) > 0.9 || Math.abs(now.z - (stand.z + 0.5)) > 0.9 || Math.abs(now.y - stand.y) > 1.2) {
        return { ok: false, reason: 'STAND_NOT_REACHED' };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message };
    } finally {
      try {
        if (this._disposed || !this.bot?.pathfinder) return;
        bot.pathfinder.setMovements(prevMovements || this._defaultMovements || this._buildMovements(bot));
      } catch {}
    }
  }

  _routeSummary(route, result = null, reused = false) {
    if (!route) return null;
    return {
      id: route.id || null,
      shape: route.shape || null,
      direction: route.direction || null,
      entrance: route.entrance || null,
      exit: route.exit || null,
      targetLevel: route.targetLevel ?? null,
      steps: route.steps?.length ?? 0,
      completed: result?.completed ?? route.completedSteps ?? route.steps?.length ?? 0,
      reused,
      status: result?.ok === false ? (result.completed > 0 ? 'partial' : 'failed') : 'complete',
      exitOpen: result?.ok === false ? result.exitOpen !== false : true,
    };
  }

  async _walkNoDigToBlock(task, pos, timeoutMs = 4500) {
    if (!this.bot?.pathfinder || !this._internalDrive) return { ok: false, reason: 'PATHFINDER_UNAVAILABLE' };
    const prevMovements = this.movements;
    const noDig = this._buildMovements(this.bot, { allowBreakOverride: false, allowPlaceOverride: false });
    try {
      this.bot.pathfinder.setMovements(noDig);
      const goal = new goals.GoalLookAtBlock(pos, this.bot.world, { reach: 4.5 });
      const res = await this._internalDrive(task, goal, timeoutMs, { fastFailPartialMs: 900, thinkTimeoutMs: 1600 });
      return { ok: Boolean(res?.ok && this._withinReach(pos)), reason: res?.reason || null };
    } catch (e) {
      return { ok: false, reason: e.message };
    } finally {
      try {
        if (this.bot?.pathfinder) this.bot.pathfinder.setMovements(prevMovements || this._defaultMovements || this._buildMovements(this.bot));
      } catch {}
    }
  }

  async _tryExistingRoute(task, targetPos) {
    if (!this.worldMemory?.findRoutes) return null;
    let routes = [];
    try {
      routes = this.worldMemory.findRoutes({ scope: this._routeScope(), near: targetPos, targetLevel: floorEntityPos(targetPos).y, status: 'complete', limit: 12 });
    } catch { routes = []; }
    for (const route of routes) {
      if (!validateRoutePlan(route).ok) continue;
      if (route.shape === 'corridor' && Number(route.targetLevel) !== floorEntityPos(targetPos).y) continue;
      const adapter = this._routeAdapter(task);
      const checked = await verifyRouteOpen({ plan: route, adapter });
      if (!checked.ok) {
        try { this.worldMemory.updateRouteProgress({ scope: this._routeScope(), id: route.id, patch: { status: 'stale' } }); } catch {}
        continue;
      }
      const followed = await followOpenRoute({ plan: route, adapter, task, onEvent: (ev, msg, data) => this._addEvent(task, ev, msg, data) });
      if (!followed.ok) continue;
      if (this._withinReach(targetPos)) return { ok: true, route, result: { ok: true, completed: route.steps.length, exitOpen: true }, reused: true };
      const stand = floorEntityPos(this.bot.entity.position);
      if (Math.abs(stand.y - floorEntityPos(targetPos).y) <= 0) {
        const drift = planAccessRoute(this._routePlanOptions(stand, targetPos, { shape: 'corridor', targetMode: 'adjacent' }));
        if (drift.ok) {
          const record = this._persistRoute(drift, { purpose: 'mine_branch', parentId: route.id });
          task._activeRouteId = record.id;
          let branch;
          try {
            branch = await executeRoutePlan({ plan: record, adapter, task, memory: this.worldMemory || null, scope: this._routeScope(), onEvent: (ev, msg, data) => this._addEvent(task, ev, msg, data), onProgress: (p) => { task.progress.route = p; } });
          } finally {
            task._activeRouteId = null;
          }
          if (branch.ok && this._withinReach(targetPos)) return { ok: true, route: record, result: branch, reused: false, parent: route.id };
          if (!branch.ok) return { ok: false, reason: branch.reason, route: record, result: branch };
        }
      }
    }
    return null;
  }

  async _approachMineTarget(task, targetPos, args = {}) {
    if (this._withinReach(targetPos)) return { ok: true, method: 'reach' };
    if (this._isExposedBlock(targetPos)) {
      const walked = await this._walkNoDigToBlock(task, targetPos, 2500);
      if (task.state !== 'running') return { ok: false, reason: 'CANCELLED' };
      if (walked.ok && this._withinReach(targetPos)) return { ok: true, method: 'walk' };
    }

    const reused = await this._tryExistingRoute(task, targetPos);
    if (reused) return reused;
    if (task.state !== 'running') return { ok: false, reason: 'CANCELLED' };

    const current = this.bot?.entity?.position ? floorEntityPos(this.bot.entity.position) : null;
    const target = floorEntityPos(targetPos);
    const routeShape = args.routeShape || this.navConfig?.routeShape || 'auto';
    const entrances = this._findRouteEntrances(target, {
      current,
      radius: this.navConfig?.routeSearchRadius ?? 24,
      headroom: this.navConfig?.routeHeadroom ?? 3,
    });
    if (!entrances.length) return { ok: false, reason: 'NO_SAFE_ROUTE', rejections: [{ reason: 'NO_SAFE_ENTRANCE' }] };
    const planned = planAccessRoute(this._routePlanOptions(entrances, target, {
      shape: routeShape,
      width: args.routeWidth ?? this.navConfig?.routeWidth ?? 1,
      headroom: this.navConfig?.routeHeadroom ?? 3,
      targetMode: 'adjacent',
    }));
    if (!planned.ok) {
      if (Array.isArray(task._routeRejections)) task._routeRejections.push(...(planned.rejections || []).slice(0, 12));
      else task._routeRejections = (planned.rejections || []).slice(0, 12);
      return { ok: false, reason: 'NO_SAFE_ROUTE', rejections: planned.rejections || [] };
    }
    const record = this._persistRoute(planned, { purpose: 'mine_access' });
    const adapter = this._routeAdapter(task);
    task._activeRouteId = record.id;
    let result;
    try {
      result = await executeRoutePlan({
        plan: record,
        adapter,
        task,
        memory: this.worldMemory || null,
        scope: this._routeScope(),
        onEvent: (ev, msg, data) => this._addEvent(task, ev, msg, data),
        onProgress: (p) => { task.progress.route = p; },
      });
    } finally {
      task._activeRouteId = null;
    }
    task._lastRoute = this._routeSummary(record, result, false);
    task.progress.route = task._lastRoute;
    if (!result.ok) return { ok: false, reason: result.reason, route: record, result, rejections: result };
    if (!this._withinReach(targetPos)) {
      // The workface is adjacent by construction; one short no-dig move is
      // allowed if the server placed the bot a little farther away.
      await this._walkNoDigToBlock(task, targetPos, 2500);
    }
    if (!this._withinReach(targetPos)) return { ok: false, reason: 'WORKFACE_NOT_IN_REACH', route: record, result };
    return { ok: true, method: 'route', route: record, result, reused: false };
  }

  async _gotoViaRoute(task, plan, args = {}) {
    const desc = plan?.goalDesc;
    if (!desc || !Number.isFinite(Number(desc.x)) || !Number.isFinite(Number(desc.z))) {
      return { ok: false, reason: 'NO_SAFE_ROUTE', message: 'Goal has no finite x/z for a structured route' };
    }
    if (desc.kind === 'invert' || desc.kind === 'y' || desc.kind === 'flee') {
      return { ok: false, reason: 'NO_SAFE_ROUTE', message: 'This goal type needs a natural route; refusing to dig an unstructured shaft' };
    }
    const current = this.bot?.entity?.position ? floorEntityPos(this.bot.entity.position) : null;
    const y = Number.isFinite(Number(desc.y)) ? Math.floor(Number(desc.y)) : current?.y;
    const target = { x: Math.floor(Number(desc.x)), y: Math.floor(Number(y)), z: Math.floor(Number(desc.z)) };
    const targetMode = desc.kind === 'block' || desc.kind === 'exact' ? 'adjacent' : 'stand';
    const entrances = this._findRouteEntrances(target, {
      current,
      radius: this.navConfig?.routeSearchRadius ?? 24,
      headroom: this.navConfig?.routeHeadroom ?? 3,
    });
    if (!entrances.length) return { ok: false, reason: 'NO_SAFE_ROUTE', message: 'No safe standing entrance for a structured route', rejections: [{ reason: 'NO_SAFE_ENTRANCE' }] };
    const planned = planAccessRoute(this._routePlanOptions(entrances, target, {
      shape: args.routeShape || this.navConfig?.routeShape || 'auto',
      width: args.routeWidth ?? this.navConfig?.routeWidth ?? 1,
      headroom: this.navConfig?.routeHeadroom ?? 3,
      targetMode,
      maxDrift: clampInt(args.maxDrift ?? this.navConfig?.routeSearchRadius, 4, 128, 48),
    }));
    if (!planned.ok) {
      task._routeRejections = planned.rejections || [];
      return { ok: false, reason: 'NO_SAFE_ROUTE', message: 'No safe ramp/spiral route reaches this goal; refusing to dig an unstructured shaft', rejections: planned.rejections || [] };
    }
    const record = this._persistRoute(planned, { purpose: 'travel' });
    const adapter = this._routeAdapter(task);
    task._activeRouteId = record.id;
    let result;
    try {
      result = await executeRoutePlan({
        plan: record,
        adapter,
        task,
        memory: this.worldMemory || null,
        scope: this._routeScope(),
        onEvent: (ev, msg, data) => this._addEvent(task, ev, msg, data),
        onProgress: (p) => { task.progress.route = p; },
      });
    } finally {
      task._activeRouteId = null;
    }
    const summary = this._routeSummary(record, result, false);
    task._lastRoute = summary;
    task.progress.route = summary;
    if (!result.ok) return { ok: false, reason: result.reason === 'NO_SAFE_ROUTE' ? 'NO_SAFE_ROUTE' : 'ROUTE_BUILD_FAILED', message: `Structured route stopped after ${result.completed}/${record.steps.length} tread(s); completed prefix remains walkable`, route: record, result };
    if (!this._goalSatisfied(plan.goal)) {
      return { ok: false, reason: 'GOAL_NOT_REACHED', message: 'Structured route finished but the goal was not reached', route: record };
    }
    return { ok: true, route: record, result };
  }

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

  _dropCapacity(expectedNames = []) {
    const names = [...new Set((expectedNames || []).map((name) => normalizeBlockName(name)).filter(Boolean))];
    const slots = Array.isArray(this.bot.inventory?.slots) ? this.bot.inventory.slots.slice(9, 45) : [];
    const emptySlots = slots.filter((item) => !item).length;
    const mergeable = names.find((name) => slots.some((item) => item?.name === name && item.count < (item.stackSize || 64))) || null;
    return { ok: Boolean(mergeable || emptySlots > 0), expectedNames: names, emptySlots, mergeable };
  }

  _inventoryDelta(before, after) {
    const out = {};
    for (const [name, count] of Object.entries(after || {})) {
      const d = count - (before?.[name] || 0);
      // This helper feeds collection results and drop verification. Inventory
      // consumption from scaffolding or tool use is not a collected item.
      if (d > 0) out[name] = d;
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
    return isStructureBlockName(name);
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
    // 1) Check persistent WorldMemory protection zones (houses, pens, farms, bases)
    if (this.worldMemory?.isProtectedFromMining) {
      const host = this.backend?.host || this.config?.host || null;
      const port = this.backend?.port || this.config?.port || 25565;
      const scope = typeof this.worldMemoryScope === 'function'
        ? this.worldMemoryScope()
        : {
            serverKey: host ? `${host}:${port}` : 'local',
            dimension: bot.game?.dimension || 'overworld',
          };
      const check = this.worldMemory.isProtectedFromMining({
        scope,
        pos,
        defaultMargin: this.navConfig?.buildProtectionMargin ?? 6,
      });
      if (check?.protected) return true;
    }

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

  /**
   * Detect whether breaking `pos` would dig straight down under the bot's feet
   * or create an unsafe 1x1 vertical shaft.
   */
  _isVerticalShaftTarget(pos) {
    const bot = this.bot;
    const p = bot?.entity?.position;
    if (!bot || !p || !pos) return false;
    const footX = Math.floor(p.x);
    const footY = Math.floor(p.y);
    const footZ = Math.floor(p.z);
    if (pos.x === footX && pos.z === footZ && pos.y < footY) return true;
    if (pos.y <= footY - 2) {
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      const enclosedSides = dirs.filter(([dx, dz]) => {
        const nb = bot.blockAt?.(pos.offset(dx, 0, dz));
        return nb && nb.boundingBox === 'block';
      }).length;
      const above = bot.blockAt?.(pos.offset(0, 1, 0));
      const openAbove = !above || above.name === 'air' || above.boundingBox === 'empty';
      if (enclosedSides === 4 && openAbove) return true;
    }
    return false;
  }

  async _unequipDurabilityTool() {
    const bot = this.bot;
    const held = bot?.heldItem;
    if (!held) return false;
    const ctx = { registry: bot.registry || null, moddedTools: bot._moddedRegistry?.tools || null };
    if (!isDurabilityItem(held, ctx)) return false;
    // Pick an empty hotbar slot (slots 36..44 => quickBarSlot 0..8), or any non-tool hotbar slot
    const invSlots = bot.inventory?.slots || [];
    let bestQuickSlot = -1;
    for (let q = 0; q < 9; q++) {
      const it = invSlots[36 + q];
      if (!it) {
        bestQuickSlot = q;
        break;
      }
      if (!isDurabilityItem(it, ctx) && bestQuickSlot < 0) bestQuickSlot = q;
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
    const effectiveLegitMine = spec.legitMine ?? this.navConfig?.legitMine;
    const candidateStats = {
      discovered: 0,
      blacklisted: 0,
      matching: 0,
      filteredByLegitMine: 0,
    };
    task._candidateStats = candidateStats;
    const accept = (pos) => {
      candidateStats.discovered++;
      if (task._blacklist.has(blockKey(pos))) {
        candidateStats.blacklisted++;
        return;
      }
      const block = bot.blockAt(pos);
      if (!block || (spec.blocks.length && !spec.blocks.includes(block.name))) return;
      candidateStats.matching++;
      if (effectiveLegitMine && !this._isExposedBlock(pos)) {
        candidateStats.filteredByLegitMine++;
        return;
      }
      if (this._blockMatches(block, spec)) out.push(pos);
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
    let chosenTool = null;
    try {
      chosenTool = this.navConfig?.autoTool !== false ? this._bestTool(block) : null;
      if (chosenTool) {
        if (bot.heldItem?.type !== chosenTool.type) {
          await bot.equip(chosenTool, 'hand');
        }
        toolName = chosenTool.name;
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
    const harvestTools = block.harvestTools && Object.keys(block.harvestTools).length
      ? block.harvestTools
      : null;
    if (harvestTools && !chosenTool) {
      const requiredToolKind = String(block.material || '').match(/^mineable\/(pickaxe|axe|shovel|hoe)$/)?.[1] || null;
      const suggestedItem = requiredToolKind === 'axe'
        ? 'stone_axe'
        : requiredToolKind === 'pickaxe'
          ? 'stone_pickaxe'
          : requiredToolKind === 'shovel'
            ? 'stone_shovel'
            : requiredToolKind === 'hoe'
              ? 'stone_hoe'
              : null;
      const message = `No harvest-capable tool for ${block.name}; skipped without digging${suggestedItem ? `; craft/equip ${suggestedItem}` : ''}`;
      task.progress.warning = message;
      this._addEvent(task, 'missing_harvest_tool', message, { block: block.name, requiredToolKind, suggestedItem });
      return { broken: false, blockBefore: block.name, blockAfter: block.name, tool: 'none', usedProperTool: false, missingHarvestTool: true };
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
    const digPromise = Promise.resolve().then(() => bot.dig(block, true));
    digPromise.catch(() => {});
    try {
      await Promise.race([
        digPromise,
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
      if (!isDroppedItemEntity(e)) continue;
      const d = p.distanceTo(e.position);
      if (d <= radius) list.push({ entity: e, d });
    }
    list.sort((a, b) => a.d - b.d);
    return list.map((x) => x.entity);
  }

  async _collectDrops(task, pos) {
    if (task.state !== 'running') return;
    const bot = this.bot;
    const anchor = pos ? pos.offset(0.5, 0.5, 0.5) : bot.entity.position;
    const maxFall = clampInt(this.navConfig?.maxFallHeight, 1, 8, 3);
    let drops = [];
    const attempts = [];
    const deadline = Date.now() + 2200;
    while (Date.now() < deadline && task.state === 'running') {
      drops = this._findDroppedItems(6)
        .filter((e) => {
          if (!e?.position) return false;
          // Only collect drops near the just-mined block and never walk off cliffs/ravines for fallen items
          if (e.position.distanceTo(anchor) > 5.5) return false;
          if (bot.entity.position.y - e.position.y > Math.min(2.2, maxFall)) return false;
          return true;
        })
        .slice(0, 4);
      if (!drops.length) {
        await sleep(120);
        continue;
      }
      for (const drop of drops) {
        if (task.state !== 'running' || !bot.entities?.[drop.id]) continue;
        const stack = droppedItemStack(drop);
        attempts.push({ id: drop.id ?? null, itemName: stack?.name || null, itemCount: stack?.count || null, position: posObj(drop.position) });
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
    return {
      attempts,
      remaining: this._findDroppedItems(6).map((drop) => ({
        id: drop.id ?? null,
        position: posObj(drop.position),
        itemName: droppedItemStack(drop)?.name || null,
        itemCount: droppedItemStack(drop)?.count || null,
      })),
    };
  }

  async mine(args = {}) {
    const bot = this.bot;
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
      const restrictPlacement = effectiveArgs.allowPlace === false;
      try {
        if (restrictPlacement) this._applyMovements({ allowPlaceOverride: false });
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
          const candidateStats = task._candidateStats || null;
          const noExposed = Boolean(candidateStats?.filteredByLegitMine);
          const effectiveLegitMine = spec.legitMine ?? this.navConfig?.legitMine;
          this._finishTask(task, 'failed', {
            error: {
              code: CODES.ACTION_FAILED,
              reason: noExposed ? 'NO_EXPOSED_LOCATIONS' : NAV_REASONS.NO_LOCATIONS,
              message: noExposed
                ? `Found ${candidateStats.matching} matching block(s), but none are exposed while legitMine=true`
                : (spec.blocks.length ? `No matching blocks (${spec.blocks.join(', ')}) found within ${spec.radius} blocks` : 'No matching blocks found in the requested region/coordinate'),
              details: {
                spec: { blocks: spec.blocks, radius: spec.radius, coords: spec.coords, region: spec.region, legitMine: effectiveLegitMine },
                candidateStats,
                ...(noExposed ? { retryWith: { legitMine: false } } : {}),
              },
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
        let skippedInventoryFull = 0;
        let skippedNoRoute = 0;
        const minedBlocks = [];
        const uncollectedDrops = [];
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
        const scaffold = restrictPlacement || spec.coords || spec.region || candidates.some((p) => this._withinReach(p))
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
          const expectedDropsForTarget = expectedDropNames(block.name, bot.registry);
          const dropCapacity = spec.collect && expectedDropsForTarget ? this._dropCapacity(expectedDropsForTarget) : { ok: true };
          if (!dropCapacity.ok) {
            skippedInventoryFull++;
            task._blacklist.add(k);
            this._addEvent(task, 'inventory_full_for_drop', `kept ${block.name} at (${pos.x},${pos.y},${pos.z}) because the inventory has no room for its drop`, {
              pos: posObj(pos),
              block: block.name,
              expectedDrops: expectedDropsForTarget,
              inventory: dropCapacity,
            });
            continue;
          }
          if (!this._isSafeToBreak(pos)) {
            skippedHazard++;
            task._blacklist.add(k);
            this._addEvent(task, 'hazard_skip', `skipped ${block.name} at (${pos.x},${pos.y},${pos.z}) due to adjacent lava or falling block`);
            continue;
          }
          if (!spec.coords && !spec.region && this.navConfig?.protectBuilds !== false && this._isLikelyPlayerStructure(pos, block)) {
            skippedStructure++;
            task._blacklist.add(k);
            this._addEvent(task, 'structure_protect', `skipped ${block.name} at (${pos.x},${pos.y},${pos.z}) — inside/near a player structure or protected zone`, { pos: posObj(pos), block: block.name });
            continue;
          }
          if (this.navConfig?.protectRoutes !== false && this.worldMemory?.isProtectedByRoute) {
            let routeGuard = null;
            try { routeGuard = this.worldMemory.isProtectedByRoute({ scope: this._routeScope(), pos }); } catch {}
            if (routeGuard?.protected) {
              skippedStructure++;
              task._blacklist.add(k);
              this._addEvent(task, 'route_protect', `skipped ${block.name} at (${pos.x},${pos.y},${pos.z}) — part of a remembered route's floor/pillar or corridor`, { pos: posObj(pos), block: block.name, routeId: routeGuard.routeId, guardReason: routeGuard.reason });
              continue;
            }
          }
          task.progress.currentTarget = posObj(pos);
          task.progress.resumeState = buildResumeState();
          task._busy = false;
          if (!this._withinReach(pos)) {
            const approach = await this._approachMineTarget(task, pos, { ...effectiveArgs, perBlockTimeoutMs });
            if (task.state !== 'running') break;
            if (!approach.ok) {
              unreachable++;
              consecutiveUnreachable++;
              failures++;
              task._blacklist.add(k);
              if (approach.reason === 'NO_SAFE_ROUTE') skippedNoRoute++;
              this._addEvent(task, approach.reason === 'NO_SAFE_ROUTE' ? 'route_missing' : 'target_unreachable', `fast-skipped ${block.name} at (${pos.x},${pos.y},${pos.z}): ${approach.reason}`, { pos: posObj(pos), reason: approach.reason, rejections: approach.rejections || null, route: approach.route ? this._routeSummary(approach.route, approach.result, false) : null });
              try {
                this.bot.pathfinder.setGoal(null);
              } catch {}
              // A cluster can be hidden behind one learned hazard field. Do
              // not let the first ten blocked candidates prevent a later,
              // reachable vein from being tried. Keep a bounded cap so a
              // completely unreachable selection still fails promptly.
              if (consecutiveUnreachable >= Math.min(32, candidates.length) && mined === 0) break;
              continue;
            }
          }
          // The target may be below the original entrance, but after the
          // structured route the bot stands at a side workface.  Only refuse
          // extraction now if it would still dig straight down under its feet
          // (or carve a 1x1 vertical pit from its current position).
          if (!spec.coords && !spec.region && this._isVerticalShaftTarget(pos)) {
            skippedHazard++;
            task._blacklist.add(k);
            this._addEvent(task, 'vertical_shaft_skip', `skipped ${block.name} at (${pos.x},${pos.y},${pos.z}) — avoids digging a 1x1 vertical shaft straight down`, { pos: posObj(pos), block: block.name });
            continue;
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
          const targetInventoryBefore = this._inventoryCounts();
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
          const dropCollection = spec.collect ? await this._collectDrops(task, pos) : null;
          const targetInventoryDelta = this._inventoryDelta(targetInventoryBefore, this._inventoryCounts());
          const expectedDrops = expectedDropNames(br.blockBefore, bot.registry);
          if (spec.collect && expectedDrops && !expectedDrops.some((name) => (targetInventoryDelta[name] || 0) > 0)) {
            failures++;
            const dropRecord = {
              pos: posObj(pos),
              block: br.blockBefore,
              expectedDrops,
              inventoryDelta: targetInventoryDelta,
              ...(dropCollection ? { collection: dropCollection } : {}),
            };
            uncollectedDrops.push(dropRecord);
            this._addEvent(task, 'drop_not_collected', `mined ${br.blockBefore} at (${pos.x},${pos.y},${pos.z}) but no expected drop entered inventory yet`, {
              pos: posObj(pos),
              block: br.blockBefore,
              expectedDrops,
              inventoryDelta: targetInventoryDelta,
              ...(dropCollection ? { collection: dropCollection } : {}),
            });
          }
          mined++;
          consecutiveUnreachable = 0;
          minedBlocks.push({ block: br.blockBefore, pos: posObj(pos), tool: br.tool });
          task.progress.mined = mined;
          task.progress.remaining = Math.max(0, want - mined);
          task.progress.collected = this._inventoryDelta(task._collectedBefore, this._inventoryCounts());
          task.progress.uncollectedDrops = uncollectedDrops.slice(-64);
          task.progress.resumeState = buildResumeState();
          this._addEvent(task, 'mined', `mined ${br.blockBefore} at (${pos.x},${pos.y},${pos.z}) (${mined}/${want})`, { pos: posObj(pos), block: br.blockBefore, tool: br.tool, mined, want });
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
          uncollectedDrops,
          collectionIncomplete: uncollectedDrops.length > 0,
          targetsFound: candidates.length,
          remainingCandidates: pool.length,
          unreachable,
          failures,
          skippedStructure,
          skippedHazard,
          skippedInventoryFull,
          skippedNoRoute,
          route: task._lastRoute || null,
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
              message: `Only mined ${mined} of ${want} requested ${spec.blocks.join(', ') || 'block(s)'} (targetsFound=${candidates.length}, elapsed=${elapsedMs}ms, timedOut=${timedOut}, unreachable=${unreachable}, failures=${failures}, skippedStructure=${skippedStructure}, skippedHazard=${skippedHazard}, skippedInventoryFull=${skippedInventoryFull})`,
              details: { mined, requested: spec.want, targetsFound: candidates.length, elapsedMs, timedOut, unreachable, failures, skippedStructure, skippedHazard, skippedInventoryFull },
            },
          });
        } else {
          const routeReason = skippedNoRoute > 0 ? 'NO_SAFE_ROUTE' : null;
          this._finishTask(task, 'failed', {
            result,
            error: {
              code: timedOut ? CODES.TIMEOUT : CODES.ACTION_FAILED,
              reason: timedOut ? NAV_REASONS.TIMEOUT : routeReason || (unreachable > 0 ? NAV_REASONS.NO_PATH : NAV_REASONS.PARTIAL),
              message: routeReason ? `No safe ramp/spiral access route could reach ${candidates.length} target block(s); refusing to dig a vertical or unstructured shaft` : unreachable > 0 ? `Could not reach any of ${candidates.length} target block(s) (elapsed=${elapsedMs}ms)` : skippedInventoryFull > 0 && failures === 0 ? `Inventory has no room for ${spec.blocks.join(', ') || 'the requested block drop'}` : `Failed to mine any target block (targetsFound=${candidates.length}, elapsed=${elapsedMs}ms, failures=${failures}, skippedStructure=${skippedStructure}, skippedHazard=${skippedHazard}, skippedInventoryFull=${skippedInventoryFull})`,
              details: { unreachable, failures, skippedStructure, skippedHazard, skippedInventoryFull, skippedNoRoute, elapsedMs, timedOut, targetsFound: candidates.length, routeRejections: task._routeRejections || [] },
            },
          });
        }
      } catch (e) {
        if (task.state === 'running') {
          this._finishTask(task, 'failed', { error: { code: e?.code || CODES.INTERNAL_ERROR, reason: e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, message: e?.message || String(e) } });
        }
      } finally {
        if (restrictPlacement) {
          try { this._applyMovements(); } catch {}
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
      route: task?._lastRoute || task?.progress?.route || snap?.result?.route || null,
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

  _planRouteArgs(args = {}, { base = null, target = null, depth = null } = {}) {
    const bot = this.bot;
    const origin = base || floorEntityPos(bot.entity.position);
    const shape = String(args.shape || args.layout || args.routeShape || this.navConfig?.routeShape || 'auto').toLowerCase();
    const width = args.width ?? args.routeWidth ?? this.navConfig?.routeWidth ?? 1;
    const headroom = args.headroom ?? this.navConfig?.routeHeadroom ?? 3;
    const direction = args.direction ? String(args.direction).toLowerCase() : null;
    const targetPos = target || (Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
      ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
      : null);
    let selectedDepth = depth;
    if (selectedDepth === null && args.toY !== undefined && Number.isFinite(Number(args.toY))) {
      selectedDepth = origin.y - Math.floor(Number(args.toY));
    }
    if (selectedDepth === null && args.depth !== undefined && args.steps === undefined && targetPos === null) {
      selectedDepth = Number(args.depth);
    }
    if (selectedDepth === null && args.steps !== undefined) selectedDepth = Number(args.steps);
    if (selectedDepth === null && !targetPos) selectedDepth = args.depth !== undefined ? Number(args.depth) : 10;
    return {
      entrance: origin,
      ...(targetPos ? { target: targetPos } : {}),
      ...(selectedDepth !== null && selectedDepth !== undefined ? { depth: Math.max(0, Math.floor(selectedDepth)) } : {}),
      shape,
      width,
      headroom,
      ...(direction ? { direction } : {}),
      targetMode: args.targetMode || 'adjacent',
      maxDepth: 64,
      maxDrift: clampInt(args.maxDrift ?? this.navConfig?.routeSearchRadius, 4, 96, 32),
      blockAt: (x, y, z) => this._routeBlockAt(x, y, z),
      isProtected: (p) => this._routeIsProtected(p),
      protectStructures: this.navConfig?.protectBuilds !== false,
      avoidHazards: this.navConfig?.avoidHazards !== false,
    };
  }

  async _startRouteBuildTask(args = {}, { base = null, target = null, depth = null, actionName = 'route_build', purpose = 'mine_access' } = {}) {
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 180000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const task = this._startTask('route_build', { ...args, action: actionName }, {
      timeoutMs,
      goal: { type: 'route_build', shape: String(args.shape || args.layout || args.shape || '').toLowerCase() || null, target },
      extra: { _routeAction: actionName },
    });
    task._runPromise = (async () => {
      try {
        const planArgs = this._planRouteArgs(args, { base, target, depth });
        const planned = planAccessRoute(planArgs);
        if (!planned.ok) {
          this._finishTask(task, 'failed', {
            result: { ok: false, action: actionName, route: null, rejections: planned.rejections || [] },
            error: {
              code: CODES.ACTION_FAILED,
              reason: 'NO_SAFE_ROUTE',
              message: 'No safe ramp/spiral route can be built here; refusing to dig an unstructured vertical shaft',
              details: { rejections: planned.rejections || [], origin: planArgs.entrance, target: planArgs.target || null },
            },
          });
          return;
        }
        const record = this._persistRoute(planned, { purpose });
        task.progress.route = this._routeSummary(record, null, false);
        const adapter = this._routeAdapter(task);
        task._activeRouteId = record.id;
        let result;
        try {
          result = await executeRoutePlan({
            plan: record,
            adapter,
            task,
            memory: this.worldMemory || null,
            scope: this._routeScope(),
            onEvent: (ev, msg, data) => this._addEvent(task, ev, msg, data),
            onProgress: (p) => { task.progress.route = { ...this._routeSummary(record, null, false), completed: p.completed }; },
          });
        } finally {
          task._activeRouteId = null;
        }
        const summary = this._routeSummary(record, result, false);
        task._lastRoute = summary;
        task.progress.route = summary;
        if (result.ok) {
          this._finishTask(task, 'completed', {
            result: {
              ok: true,
              action: actionName,
              routeId: record.id,
              shape: record.shape,
              direction: record.direction || null,
              entrance: record.entrance,
              exit: record.exit,
              stepsDone: result.completed,
              requestedDepth: record.depth,
              dug: result.builtCells?.length || 0,
              exitOpen: true,
              route: summary,
            },
          });
        } else {
          this._finishTask(task, 'failed', {
            result: { ok: false, action: actionName, routeId: record.id, completed: result.completed, stepsDone: result.completed, requestedDepth: record.depth, exitOpen: true, route: summary },
            error: {
              code: result.reason === 'CANCELLED' ? CODES.CANCELLED : CODES.ACTION_FAILED,
              reason: result.reason || 'ROUTE_BUILD_FAILED',
              message: `Route build stopped after ${result.completed}/${record.steps.length} tread(s); the completed prefix remains walkable back to the entrance`,
              details: { routeId: record.id, completed: result.completed, total: record.steps.length, exitOpen: true, ...(result.pos ? { pos: result.pos } : {}), ...(result.expected ? { expected: result.expected, actual: result.actual } : {}) },
            },
          });
        }
      } catch (e) {
        if (task.state === 'running') {
          this._finishTask(task, 'failed', {
            error: {
              code: e?.code || CODES.INTERNAL_ERROR,
              reason: e?.details?.reason || 'ROUTE_BUILD_FAILED',
              message: e?.message || String(e),
              ...(e?.details ? { details: e.details } : {}),
            },
          });
        }
      }
    })();
    const snap = await this.store.waitFor(task, waitMs);
    return this._routeReturn(task, waitMs, snap);
  }

  _routeReturn(task, waitMs, snap) {
    return { ...snap, waitedMs: Math.min(waitMs, snap.elapsedMs ?? waitMs), ok: task.state === 'running' ? true : task.state === 'completed', running: task.state === 'running' };
  }

  _startResumeRouteTask(route, args = {}) {
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 180000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const task = this._startTask('route_build', { ...args, action: 'route_resume', routeId: route.id }, {
      timeoutMs,
      goal: { type: 'route_resume', routeId: route.id },
      extra: { _routeAction: 'route_resume' },
    });
    task._runPromise = (async () => {
      try {
        if (!validateRoutePlan(route).ok) {
          this._finishTask(task, 'failed', { error: { code: CODES.ACTION_FAILED, reason: 'INVALID_ROUTE_PLAN', message: 'Saved route plan is structurally invalid' } });
          return;
        }
        const adapter = this._routeAdapter(task);
        task._activeRouteId = route.id;
        let result;
        try {
          result = await executeRoutePlan({
            plan: route,
            adapter,
            task,
            memory: this.worldMemory || null,
            scope: this._routeScope(),
            startStep: Number(route.completedSteps) || 0,
            onEvent: (ev, msg, data) => this._addEvent(task, ev, msg, data),
            onProgress: (p) => { task.progress.route = { ...this._routeSummary(route, null, false), completed: p.completed }; },
          });
        } finally {
          task._activeRouteId = null;
        }
        const summary = this._routeSummary(route, result, false);
        task._lastRoute = summary;
        task.progress.route = summary;
        if (result.ok) {
          this._finishTask(task, 'completed', { result: { ok: true, action: 'route_resume', routeId: route.id, shape: route.shape, stepsDone: result.completed, requestedDepth: route.depth, exitOpen: true, route: summary } });
        } else {
          this._finishTask(task, 'failed', {
            result: { ok: false, action: 'route_resume', routeId: route.id, completed: result.completed, stepsDone: result.completed, requestedDepth: route.depth, exitOpen: true, route: summary },
            error: { code: result.reason === 'CANCELLED' ? CODES.CANCELLED : CODES.ACTION_FAILED, reason: result.reason || 'ROUTE_RESUME_FAILED', message: `Route resume stopped at ${result.completed}/${route.steps.length}; completed prefix remains walkable`, details: { routeId: route.id, completed: result.completed, exitOpen: true } },
          });
        }
      } catch (e) {
        if (task.state === 'running') {
          this._finishTask(task, 'failed', { error: { code: e?.code || CODES.INTERNAL_ERROR, reason: e?.details?.reason || 'ROUTE_RESUME_FAILED', message: e?.message || String(e) } });
        }
      }
    })();
    return this.store.waitFor(task, waitMs).then((snap) => this._routeReturn(task, waitMs, snap));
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
        return await this.goto({
          x: fx,
          y: fy,
          z: fz,
          goal: 'invert',
          distance: args.distance ?? 16,
          timeoutMs: args.timeoutMs ?? 60000,
          waitMs: args.waitMs,
          ...(args.allowBreak !== undefined ? { allowBreak: args.allowBreak } : {}),
          ...(args.allowPlace !== undefined ? { allowPlace: args.allowPlace } : {}),
          ...(args.scaffoldMin !== undefined ? { scaffoldMin: args.scaffoldMin } : {}),
          ...(args.scaffoldBudgetMs !== undefined ? { scaffoldBudgetMs: args.scaffoldBudgetMs } : {}),
        });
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
        return await this.goto({
          x: tx,
          z: tz,
          goal: 'xz',
          timeoutMs: args.timeoutMs ?? 90000,
          waitMs: args.waitMs,
          ...(args.allowBreak !== undefined ? { allowBreak: args.allowBreak } : {}),
          ...(args.allowPlace !== undefined ? { allowPlace: args.allowPlace } : {}),
          ...(args.progressive !== undefined ? { progressive: args.progressive } : {}),
        });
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
      case 'route_plan': {
        const planned = planAccessRoute(this._planRouteArgs(args));
        return planned.ok
          ? { ok: true, action: 'route_plan', route: planned, validation: validateRoutePlan(planned), entrance: planned.entrance, exit: planned.exit, shape: planned.shape, direction: planned.direction || null }
          : { ok: false, action: 'route_plan', reason: 'NO_SAFE_ROUTE', rejections: planned.rejections || [] };
      }
      case 'route_build': {
        const target = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
          ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
          : null;
        return await this._startRouteBuildTask(args, { target, actionName: 'route_build', purpose: 'mine_access' });
      }
      case 'route_resume': {
        const routeId = args.routeId || args.id;
        if (!routeId) throw new AgentError(CODES.INVALID_ARGS, 'route_resume requires routeId');
        const route = (this.worldMemory?.findRoutes?.({ scope: this._routeScope(), limit: 256 }) || []).find((r) => r.id === routeId);
        if (!route) throw new AgentError(CODES.INVALID_ARGS, `Unknown route id "${routeId}"`, { reason: 'ROUTE_NOT_FOUND' });
        return await this._startResumeRouteTask(route, args);
      }
      case 'route_list': {
        const routes = this.worldMemory?.findRoutes?.({ scope: this._routeScope(), limit: clampInt(args.limit, 1, 128, 32) }) || [];
        return { ok: true, action: 'route_list', routes: routes.map((r) => ({ id: r.id, shape: r.shape, status: r.status, purpose: r.purpose, entrance: r.entrance, exit: r.exit, completedSteps: r.completedSteps || 0, steps: r.steps?.length || 0, targetLevel: r.targetLevel })) };
      }
      case 'route_forget': {
        const routeId = args.routeId || args.id;
        if (!routeId) throw new AgentError(CODES.INVALID_ARGS, 'route_forget requires routeId');
        return { ok: true, action: 'route_forget', ...(this.worldMemory?.forgetRoute?.({ scope: this._routeScope(), id: routeId }) || { ok: false, removed: false }) };
      }
      case 'staircase_mine': {
        const bot = this.bot;
        const base = floorEntityPos(bot.entity.position);
        const requestedDepth = args.depth ?? args.steps
          ?? (args.toY !== undefined && Number.isFinite(Number(args.toY)) ? base.y - Math.floor(Number(args.toY)) : 10);
        const depth = clampInt(requestedDepth, 1, 48, 10);
        if (this.navConfig?.protectBuilds !== false && this._isLikelyPlayerStructure(base)) {
          throw new AgentError(CODES.ACTION_FAILED, 'Cannot start a staircase mine inside or too close to a protected structure; move away from buildings first', {
            reason: 'PROTECTED_BUILD_ZONE',
            position: posObj(base),
          });
        }
        const shape = String(args.shape || args.layout || 'ramp').toLowerCase();
        return await this._startRouteBuildTask({ ...args, shape }, { base, target: null, depth, actionName: 'staircase_mine', purpose: 'mine_access' });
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
        throw new AgentError(CODES.INVALID_ARGS, `Unknown navAction "${args.action}". Supported: explore, surface, tunnel, staircase_mine, farm, flee, clear_area, pause, resume`);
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
    if (isHazardBlockName(n) || ['water', 'flowing_water'].includes(n)) return false;
    // Never treat tree canopy (leaves/logs/branches) or thin structures as surface ground!
    if (/(leaves|log|wood|stem|hyphae|fence|wall|bamboo|vine|scaffolding|slab|carpet)/.test(n)) return false;
    return true;
  }

  _isPassableSurfaceSpace(block) {
    if (!block) return true;
    const name = String(block.name || '').toLowerCase();
    if (['water', 'flowing_water', 'bubble_column', 'lava', 'flowing_lava'].some((liquid) => name === liquid || name.endsWith(`:${liquid}`))) return false;
    return block.isAir === true
      || block.boundingBox === 'empty'
      || name === 'air'
      || name === 'cave_air'
      || name === 'void_air';
  }

  _surfaceDigTimeoutMs(block, tool = null) {
    // Ordinary mining still refuses to break stone without a harvest tool.
    // The surface action is an escape route, so it gets a slower, bounded
    // bare-hand fallback after all safe pathing options have failed.
    if (tool || !block) return 5000;
    if (String(block.name || '') === 'stone' || /(?:_ore|deepslate|granite|diorite|andesite)$/.test(String(block.name || ''))) {
      return 15000;
    }
    return 8000;
  }

  _isAlreadyOnSurface(base) {
    const current = this.bot?.blockAt?.(base);
    if (this.bot?.entity?.isInWater || isWaterBlockName(current?.name)) return false;
    return this._isSkyOpen(base) && this._isNaturalTerrainGround(this.bot.blockAt(base.offset(0, -1, 0)));
  }

  async _goToSurface(args = {}) {
    const bot = this.bot;
    const startBase = bot.entity.position.floored();
    if (this._isAlreadyOnSurface(startBase)) {
      return { ok: true, action: 'surface', alreadyOnSurface: true, position: posObj(bot.entity.position) };
    }

    // Keep one surface slice below the vanilla server keep-alive window. A
    // long synchronous escape call can otherwise leave a protocol bot with
    // no movement packet while it is waiting on a dig, and the server drops
    // the connection before the fallback can report partial progress.
    const requestedTimeoutMs = clampInt(args.timeoutMs, 5000, 180000, 75000);
    const timeoutMs = Math.min(requestedTimeoutMs, 18000);
    const timeoutCapped = requestedTimeoutMs > timeoutMs;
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
          const clearHead = this._isPassableSurfaceSpace(above1) && this._isPassableSurfaceSpace(above2);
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

    // 2) Try pathfinder without vertical pillaring first when the surface is
    // reasonably close. A buried target can be nearly a hundred blocks above
    // the player. Asking a no-break/no-place pathfinder to solve that route
    // wastes the timeout and can make it drift deeper into the cave. The
    // bounded staircase fallback is the correct first move for that shape.
    const prevAllowPlace = this.navConfig.allowPlace;
    const climbToBest = best ? best.y - startBase.y : Infinity;
    const maxPathfinderClimb = clampInt(args.maxPathfinderClimb, 4, 64, 12);
    if (best && climbToBest <= maxPathfinderClimb) {
      try {
        this.setConfig({ allowPlace: false });
        const go = await this.goto({
          x: best.x,
          y: best.y,
          z: best.z,
          range: 2,
          timeoutMs: Math.min(20000, Math.max(6000, deadline - Date.now())),
          waitMs: args.waitMs,
          allowBreak: false,
          allowPlace: false,
          allowParkour: false,
          allowSprint: false,
          maxFallHeight: 2,
          progressive: true,
        }).catch(() => null);
        // `goto()` returns `{ ok: true, running: true }` when the caller asked
        // for a zero or short wait.  That only means the task was accepted.
        // Surface recovery must wait for a terminal success, otherwise the
        // background pathfinder can keep moving underground while the
        // staircase fallback is already trying to take control.
        const pathFinished = !!go && go.running !== true && go.state !== 'running';
        if ((pathFinished && go.ok) || this._isAlreadyOnSurface(bot.entity.position.floored())) {
          return { ok: true, action: 'surface', method: 'pathfinder', target: best, position: posObj(bot.entity.position), nav: go, requestedTimeoutMs, timeoutMs, timeoutCapped };
        }
        if (go?.running === true && go.taskId) {
          await this.stop({ taskId: go.taskId, cancelReason: 'surface fallback is taking control' }).catch(() => {});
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
        if (b && b.boundingBox === 'block' && (!isSurfaceDiggable(b) || MINING_SKIP_BLOCKS.has(b.name))) return false;
      }
      return true;
    };

    let curDirIdx = 0;
    let stepsClimbed = 0;
    const maxSteps = clampInt(args.maxSteps, 4, 80, 48);
    const staircaseBudgetMs = clampInt(args.staircaseBudgetMs, 2000, 12000, 6000);
    const staircaseDeadline = Math.min(deadline, Date.now() + staircaseBudgetMs);
    const digOne = async (p) => {
      const b = bot.blockAt(p);
      if (!b || b.boundingBox !== 'block' || MINING_SKIP_BLOCKS.has(b.name)) return true;
      if (!isSurfaceDiggable(b) || isHazard(b)) return false;
      // Surface recovery must never chew through the house, farm, pen or a
      // decorative pillar while looking for an exit.
      if (this.navConfig?.protectBuilds !== false && this._isLikelyPlayerStructure(p, b)) return false;
      const tool = this.navConfig?.autoTool !== false ? this._bestTool(b) : null;
      if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand').catch(() => {});
      else if (!tool && this.navConfig?.autoTool !== false) await this._unequipDurabilityTool().catch(() => {});
      const timeoutMs = this._surfaceDigTimeoutMs(b, tool);
      if (!await finishWithin(bot.dig(b, true), timeoutMs).catch(() => false)) bot.stopDigging?.();
      await sleep(60);
      const after = bot.blockAt(p);
      return !after || after.boundingBox !== 'block';
    };

    while (stepsClimbed < maxSteps && Date.now() < staircaseDeadline) {
      const base = bot.entity.position.floored();
      if (this._isAlreadyOnSurface(base)) {
        return { ok: true, action: 'surface', method: 'staircase', stepsClimbed, position: posObj(bot.entity.position), requestedTimeoutMs, timeoutMs, timeoutCapped };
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
    let onSurface = this._isAlreadyOnSurface(endBase);
    let verticalPillars = 0;
    // Some enclosed caves have no safe horizontal staircase slice. Use a
    // bounded vertical recovery only when the caller allows placement and a
    // legitimate scaffold block is available. Every step clears headroom,
    // places one block on the current floor, and verifies that the player rose
    // before continuing.
    if (!onSurface && args.preferVerticalPillar === true && args.allowPillar !== false && this.navConfig.allowPlace !== false && this._scaffoldCount() > 0) {
      const pillarLimit = clampInt(args.maxPillarSteps, 4, 160, 96);
      for (let i = 0; i < pillarLimit && Date.now() < deadline; i++) {
        const base = bot.entity.position.floored();
        if (this._isAlreadyOnSurface(base)) {
          onSurface = true;
          break;
        }
        const floor = bot.blockAt(base.offset(0, -1, 0));
        if (!floor || floor.boundingBox !== 'block' || isHazardBlockName(floor.name)) break;
        const body = bot.blockAt(base);
        if (body && body.boundingBox === 'block') break;
        const headPos = base.offset(0, 1, 0);
        const head = bot.blockAt(headPos);
        if (head && head.boundingBox === 'block') {
          if (!isSurfaceDiggable(head) || MINING_SKIP_BLOCKS.has(head.name) || (this.navConfig?.protectBuilds !== false && this._isLikelyPlayerStructure(headPos, head))) break;
          const tool = this.navConfig?.autoTool !== false ? this._bestTool(head) : null;
          if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand').catch(() => {});
          else if (!tool && this.navConfig?.autoTool !== false) await this._unequipDurabilityTool().catch(() => {});
          if (!await finishWithin(bot.dig(head, true), this._surfaceDigTimeoutMs(head, tool)).catch(() => false)) {
            bot.stopDigging?.();
            break;
          }
          await sleep(80);
        }
        const scaffold = (bot.inventory?.items?.() || []).find((item) => SCAFFOLD_NAME_SET.has(item.name) || /_planks$/.test(item.name));
        if (!scaffold) break;
        await bot.equip(scaffold, 'hand').catch(() => {});
        const beforeY = Number(bot.entity.position.y);
        try { bot.setControlState('jump', true); } catch {}
        const placed = await bot.placeBlock(floor, new Vec3(0, 1, 0)).then(() => true).catch(() => false);
        try { bot.clearControlStates(); } catch {}
        if (!placed) break;
        await sleep(120);
        const afterY = Number(bot.entity.position.y);
        if (!(afterY >= beforeY + 0.55)) break;
        verticalPillars++;
      }
      onSurface = this._isAlreadyOnSurface(bot.entity.position.floored());
      if (verticalPillars) this.logger?.info?.(`surface recovery built ${verticalPillars} vertical block(s)`, { verticalPillars, onSurface });
    }
    let assistedSteps = 0;
    let assistedCandidates = 0;
    let assistedDigAttempts = 0;
    let assistedDigSuccesses = 0;
    let assistedPlaceFailures = 0;
    let assistedStepFailures = 0;
    if (!onSurface && args.allowPillar !== false && this.navConfig.allowPlace !== false && this._scaffoldCount() > 0) {
      const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0]];
      const assistedLimit = clampInt(args.maxPillarSteps, 4, 160, 96);
      for (let i = 0; i < assistedLimit && Date.now() < deadline; i++) {
        const base = bot.entity.position.floored();
        if (this._isAlreadyOnSurface(base)) {
          onSurface = true;
          break;
        }
        let stepped = false;
        for (const [dx, dz] of dirs) {
          assistedCandidates++;
          const support = bot.blockAt(base.offset(dx, -1, dz));
          let target = bot.blockAt(base.offset(dx, 0, dz));
          if (!support || support.boundingBox !== 'block' || isHazardBlockName(support.name)) continue;
          // A safe assisted step may first clear a diggable natural block in
          // the destination. This is what turns a solid cave wall into a
          // verified scaffold step. Structures and hazards still stay
          // protected by digOne's shared safety checks.
          if (target && target.boundingBox === 'block') {
            assistedDigAttempts++;
            if (!isSurfaceDiggable(target) || isPathHazardBlockName(target.name) || !(await digOne(base.offset(dx, 0, dz)))) continue;
            assistedDigSuccesses++;
            target = bot.blockAt(base.offset(dx, 0, dz));
          }
          if (target && (target.boundingBox === 'block' || isPathHazardBlockName(target.name))) continue;
          const scaffold = (bot.inventory?.items?.() || []).find((item) => SCAFFOLD_NAME_SET.has(item.name) || /_planks$/.test(item.name));
          if (!scaffold) break;
          await bot.equip(scaffold, 'hand').catch(() => {});
          const placed = await bot.placeBlock(support, new Vec3(0, 1, 0)).then(() => true).catch(() => false);
          if (!placed) {
            assistedPlaceFailures++;
            continue;
          }
          const targetCenter = new Vec3(base.x + dx + 0.5, base.y + 1, base.z + dz + 0.5);
          await bot.lookAt(targetCenter, true).catch(() => {});
          try {
            bot.setControlState('forward', true);
            bot.setControlState('jump', true);
          } catch {}
          await sleep(180);
          try { bot.setControlState('jump', false); } catch {}
          const stepUntil = Date.now() + 1400;
          while (Date.now() < stepUntil) {
            await sleep(80);
            const cur = bot.entity?.position;
            if (!cur) break;
            if (Math.floor(cur.x) === base.x + dx && Math.floor(cur.z) === base.z + dz && cur.y >= base.y + 0.55) {
              stepped = true;
              break;
            }
          }
          try { bot.clearControlStates(); } catch {}
          if (stepped) {
            assistedSteps++;
            break;
          }
          assistedStepFailures++;
        }
        if (!stepped) break;
      }
      onSurface = this._isAlreadyOnSurface(bot.entity.position.floored());
      if (assistedSteps) this.logger?.info?.(`surface recovery used ${assistedSteps} assisted stair step(s)`, { assistedSteps, onSurface });
    }
    return {
      ok: onSurface,
      action: 'surface',
      method: assistedSteps ? 'assisted_staircase' : verticalPillars ? 'vertical_pillar' : 'staircase',
      stepsClimbed,
      verticalPillars,
      assistedSteps,
      assistedDiagnostics: { candidates: assistedCandidates, digAttempts: assistedDigAttempts, digSuccesses: assistedDigSuccesses, placeFailures: assistedPlaceFailures, stepFailures: assistedStepFailures },
      onSurface,
      requestedTimeoutMs,
      timeoutMs,
      timeoutCapped,
      position: posObj(bot.entity.position),
    };
  }
}

export { NAV_REASONS };
