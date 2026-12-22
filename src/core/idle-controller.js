/**
 * Autonomous Idle Behavior & Presets Controller (`IdleController`).
 *
 * Eliminates "frozen bot vacuum" whenever no explicit command or ActionQueue job
 * is running, while giving the AI a clean master switch (`enabled: true|false`,
 * `action: "enable"|"disable"|"on"|"off"|"toggle"|"pause"|"resume"|"stop"`) that
 * can turn idle autonomy off and back on without losing saved configuration.
 *
 * Presets:
 *   - `survival_chill`  : Casual survival autonomy around home/anchor — rotates
 *                         between collecting drops, checking furnaces, lightly
 *                         gathering nearby wood/exposed coal/iron, sleeping at
 *                         night, looking around, wandering, and self-defense.
 *   - `companion`       : Follows owner (or nearest player), guards against nearby
 *                         hostiles, collects drops, looks at players, auto-eats.
 *   - `camp_caretaker`  : Stays near home/camp, harvests finished furnaces,
 *                         collects drops, indexes nearby chests into ChestMemory,
 *                         defends camp, sleeps at night.
 *   - `gatherer`        : Casually harvests nearby wood/coal/iron/exposed ores &
 *                         drops around anchor while inventory has room.
 *   - `bodyguard`       : Sticks close to owner/nearest player, auto-equips best
 *                         armor & weapon, actively intercepts nearby hostiles.
 *   - `explorer`        : Safely roams a wider radius around anchor, looks at
 *                         entities/players, collects drops, avoids danger.
 *   - `statue_safe`     : Stays put without walking away, but keeps survival
 *                         reflexes (autoEat, autoRespawn, look_around, flee danger).
 *
 * Preemption & concurrency guarantee:
 *   Tracks active explicit tool calls via refcount (`beginBusy`/`endBusy`),
 *   a monotonic preemption epoch (`_epoch`), and its own lightweight idle nav
 *   tasks (`_idleTaskId`). Yields immediately and cancels only its own idle
 *   micro-task the moment any explicit AI/user command arrives or idle is disabled.
 */
import { AgentError, CODES } from './errors.js';
import { clampInt, readBackendState } from './util.js';
import {
  BED_BLOCKS,
  FURNACE_BLOCKS,
  foodScore,
  isHostileEntityName,
  normalizeItemName,
  scoreEquipmentItem,
} from './smelting-data.js';
import {
  decideEncounterAction,
  evaluateCombatReadiness,
  filterReachableHostiles,
} from './combat-tactics.js';
import {
  isAirBlockName,
  isHazardBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSafeBuildingBlockItem,
  isSolidSupportBlock,
} from './block-taxonomy.js';
import { playerOverlapsFootprint } from './placement-geometry.js';

export const DEFAULT_IDLE_PRESET = 'survival_chill';

const DEFAULT_GATHER_BLOCKS = Object.freeze([
  'oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log',
  'coal_ore', 'iron_ore', 'copper_ore',
]);

export const IDLE_PRESETS = Object.freeze({
  survival_chill: Object.freeze({
    id: 'survival_chill',
    title: '悠闲生存（随便干点什么）',
    description: '围绕营地/当前位置轮换做安全小活：捡掉落、收熔炉成品、顺手砍点木头/挖露头矿、天黑找床睡觉、遇怪自卫、偶尔逛逛和转头观察。',
    config: {
      mode: 'free',
      radius: 16,
      intervalMs: 3500,
      actionCooldownMs: 7000,
      idleDelayMs: 3000,
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: true,
      preferSurface: true,
      activities: ['self_defense', 'collect_drops', 'collect_furnace', 'auto_sleep', 'look_around'],
    },
  }),
  companion: Object.freeze({
    id: 'companion',
    title: '贴身搭子（跟随互动）',
    description: '自动跟随指定玩家（未指定则跟随最近在线玩家），帮清靠近的怪、顺手捡掉落物、停下时自然地看人/张望。',
    config: {
      mode: 'follow',
      stopDistance: 4,
      radius: 12,
      intervalMs: 2500,
      actionCooldownMs: 4500,
      idleDelayMs: 2500,
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: false,
      preferSurface: false,
      activities: ['self_defense', 'follow_player', 'collect_drops', 'look_around'],
    },
  }),
  camp_caretaker: Object.freeze({
    id: 'camp_caretaker',
    title: '营地管家（守家收炉）',
    description: '固定守在营地附近不乱跑：自动收烧好的熔炉成品、捡地面掉落物、顺便清点附近箱子记入 ChestMemory、守家防怪、天黑睡觉。',
    config: {
      mode: 'free',
      radius: 12,
      intervalMs: 4000,
      actionCooldownMs: 8000,
      idleDelayMs: 3000,
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: true,
      preferSurface: false,
      activities: ['self_defense', 'collect_drops', 'collect_furnace', 'inspect_chest', 'auto_sleep', 'look_around', 'wander'],
    },
  }),
  gatherer: Object.freeze({
    id: 'gatherer',
    title: '勤劳采集（顺手囤资源）',
    description: '空闲时在安全范围内顺手砍树、挖露头煤/铁/铜矿并捡掉落物，背包快满时自动停采并回锚点待命。',
    config: {
      mode: 'free',
      radius: 20,
      intervalMs: 3500,
      actionCooldownMs: 6000,
      idleDelayMs: 3000,
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: false,
      preferSurface: false,
      activities: ['self_defense', 'collect_drops', 'gather_nearby', 'collect_furnace', 'wander'],
    },
  }),
  bodyguard: Object.freeze({
    id: 'bodyguard',
    title: '专职保镖（护主清怪）',
    description: '自动穿最优护甲和武器，贴身跟随主人/最近玩家，主动迎击靠近的敌对怪（含模组怪物），残血自动吃东西或拉扯。',
    config: {
      mode: 'guard',
      stopDistance: 3,
      radius: 10,
      intervalMs: 2000,
      actionCooldownMs: 3000,
      idleDelayMs: 2000,
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: false,
      preferSurface: false,
      activities: ['self_defense', 'follow_player', 'night_safety', 'look_around'],
    },
  }),
  explorer: Object.freeze({
    id: 'explorer',
    title: '好奇漫游（四周溜达）',
    description: '在安全范围内自由溜达、观察附近生物和玩家、顺手捡掉落物与查看未记录箱子、遇危险自动规避。',
    config: {
      mode: 'free',
      radius: 28,
      intervalMs: 3500,
      actionCooldownMs: 6500,
      idleDelayMs: 3000,
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: false,
      preferSurface: true,
      activities: ['self_defense', 'collect_drops', 'inspect_chest', 'wander', 'look_around'],
    },
  }),
  statue_safe: Object.freeze({
    id: 'statue_safe',
    title: '原地保命（挂机不乱走）',
    description: '原地待命不乱走动，但保持自动进食、自动重生、残血避险和偶尔自然转头张望。',
    config: {
      mode: 'free',
      radius: 6,
      intervalMs: 3500,
      actionCooldownMs: 9000,
      idleDelayMs: 3000,
      autoEat: true,
      autoRespawn: true,
      autoEquip: false,
      autoSleep: false,
      preferSurface: false,
      activities: ['self_defense', 'look_around'],
    },
  }),
});

const SUPPORTED_MODES = new Set(['off', 'follow', 'guard', 'wander', 'free']);
const SUPPORTED_ACTIVITIES = new Set([
  'self_defense',
  'follow_player',
  'collect_drops',
  'collect_furnace',
  'inspect_chest',
  'auto_sleep',
  'night_safety',
  'gather_nearby',
  'look_around',
  'wander',
]);
const SUPPORTED_ACTIONS = new Set([
  'status',
  'enable',
  'disable',
  'on',
  'off',
  'toggle',
  'start',
  'stop',
  'pause',
  'resume',
  'presets',
  'list_presets',
  'set_home',
]);

const ARMOR_SLOTS = Object.freeze([
  ['helmet', 'head'],
  ['chestplate', 'torso'],
  ['leggings', 'legs'],
  ['boots', 'feet'],
]);

const BUILDING_BLOCK_RE = /leaves|log|planks|slab|stairs|fence|glass|brick|terracotta|concrete|wool|quartz|door|trapdoor|lantern|carpet|torch|bed|chest|barrel|bookshelf|wall$/i;
const HAZARDOUS_BLOCK_RE = /lava|fire|magma|cactus|sweet_berry_bush|wither_rose|powder_snow|water/i;

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function getDimension(st) {
  return String(st?.game?.dimension || st?.dimension || '').toLowerCase();
}

function isOverworldDimension(dim) {
  if (!dim) return true;
  if (dim.includes('nether') || dim.includes('the_end') || dim === 'end') return false;
  return true;
}

function isNonSurvivalMode(st) {
  const gm = String(st?.game?.gameMode || st?.gameMode || '').toLowerCase();
  return gm === 'creative' || gm === 'spectator';
}

function bestPickaxeTier(inv) {
  let best = 0;
  for (const it of inv?.items || []) {
    const sc = scoreEquipmentItem(it.name, 'pickaxe');
    if (sc <= 0) continue;
    // TIER_SCORES * 10: wooden=10, stone=20, golden=30 (cannot mine iron!), iron=40, diamond=50, netherite=60
    const name = normalizeItemName(it.name);
    let tier = 1;
    if (name.startsWith('netherite_') || name.startsWith('diamond_')) tier = 4;
    else if (name.startsWith('iron_')) tier = 3;
    else if (name.startsWith('stone_')) tier = 2;
    else if (name.startsWith('wooden_') || name.startsWith('golden_')) tier = 1;
    else if (sc >= 50) tier = 4;
    else if (sc >= 40) tier = 3;
    else if (sc >= 20) tier = 2;
    if (tier > best) best = tier;
  }
  return best;
}

function requiredPickaxeTier(blockName) {
  const n = normalizeItemName(blockName);
  if (/_log$|_stem$|_wood$/.test(n)) return 0;
  if (/^(obsidian|crying_obsidian|ancient_debris)$/.test(n)) return 4;
  if (/^(deepslate_)?(gold|redstone|diamond|emerald)_ore$/.test(n)) return 3;
  if (/^(deepslate_)?(iron|copper|lapis)_ore$/.test(n)) return 2;
  if (/^(deepslate_)?coal_ore$|^nether_(quartz|gold)_ore$|^(stone|cobblestone|deepslate)$/.test(n)) return 1;
  if (/_ore$/.test(n)) return 1;
  return 0;
}

export class IdleController {
  constructor(agent) {
    this.agent = agent;
    this.config = {
      enabled: false,
      preset: null,
      mode: 'off', // off | follow | guard | wander | free
      target: null, // player name for follow/companion/bodyguard (null => auto nearest player in companion/bodyguard)
      homeWaypoint: null,
      anchorPos: null,
      stopDistance: 4,
      radius: 12,
      autoEat: false,
      autoRespawn: false,
      autoEquip: false,
      autoSleep: false,
      preferSurface: false,
      intervalMs: 2500,
      actionCooldownMs: 6500,
      idleDelayMs: 3000,
      gatherBlocks: [...DEFAULT_GATHER_BLOCKS],
      activities: [],
    };
    this._savedConfig = null;
    this._anchorDimension = null;
    this._reanchorOnSurface = false;
    this._timer = null;
    this._ticking = false;
    this._pendingUnderAttack = null;
    this._safetyLockUntil = 0;
    this._lastSafetyLockRecordAt = 0;
    this._hazardFieldCooldowns = new Map();
    this._hazardFieldDirections = new Map();
    this._respawnSafetyPromise = null;
    this._busyCount = 0;
    this._epoch = 0;
    this._lastBusyAt = 0;
    this._lastActionAt = 0;
    this._lastAction = null;
    this._recentActions = [];
    this._activityCooldowns = new Map();
    this._entityBlacklist = new Map();
    this._provokedIds = new Map();
    this._dropAttempts = new Map();
    this._posCooldowns = new Map();
    this._idleTaskId = null;
    this._equippedOnce = false;
    this._lastEatFailed = false;
  }

  listPresets() {
    return Object.values(IDLE_PRESETS).map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      mode: p.config.mode,
      radius: p.config.radius,
      activities: [...p.config.activities],
      autoEat: p.config.autoEat,
      autoRespawn: p.config.autoRespawn,
      autoEquip: p.config.autoEquip,
      autoSleep: p.config.autoSleep,
      preferSurface: Boolean(p.config.preferSurface),
    }));
  }

  _hasBehaviorConfigured(cfg = this.config) {
    return cfg.mode !== 'off' || Boolean(cfg.autoEat) || Boolean(cfg.autoRespawn);
  }

  _isActive() {
    return Boolean(this.config.enabled) && this._hasBehaviorConfigured(this.config);
  }

  _snapshotConfig() {
    return {
      preset: this.config.preset,
      mode: this.config.mode,
      target: this.config.target,
      homeWaypoint: this.config.homeWaypoint,
      stopDistance: this.config.stopDistance,
      radius: this.config.radius,
      autoEat: this.config.autoEat,
      autoRespawn: this.config.autoRespawn,
      autoEquip: this.config.autoEquip,
      autoSleep: this.config.autoSleep,
      preferSurface: this.config.preferSurface,
      intervalMs: this.config.intervalMs,
      actionCooldownMs: this.config.actionCooldownMs,
      idleDelayMs: this.config.idleDelayMs,
      gatherBlocks: [...this.config.gatherBlocks],
      activities: [...this.config.activities],
    };
  }

  _saveConfigIfMeaningful() {
    if (this._hasBehaviorConfigured(this.config)) {
      this._savedConfig = this._snapshotConfig();
    }
  }

  _restoreConfig(snap) {
    if (!snap) return;
    this.config.preset = snap.preset ?? null;
    this.config.mode = snap.mode ?? 'off';
    this.config.target = snap.target ?? null;
    if (snap.homeWaypoint !== undefined) this.config.homeWaypoint = snap.homeWaypoint;
    if (snap.stopDistance !== undefined) this.config.stopDistance = snap.stopDistance;
    if (snap.radius !== undefined) this.config.radius = snap.radius;
    this.config.autoEat = Boolean(snap.autoEat);
    this.config.autoRespawn = Boolean(snap.autoRespawn);
    this.config.autoEquip = Boolean(snap.autoEquip);
    this.config.autoSleep = Boolean(snap.autoSleep);
    this.config.preferSurface = Boolean(snap.preferSurface);
    if (snap.intervalMs !== undefined) this.config.intervalMs = snap.intervalMs;
    if (snap.actionCooldownMs !== undefined) this.config.actionCooldownMs = snap.actionCooldownMs;
    if (snap.idleDelayMs !== undefined) this.config.idleDelayMs = snap.idleDelayMs;
    if (Array.isArray(snap.gatherBlocks) && snap.gatherBlocks.length) {
      this.config.gatherBlocks = [...snap.gatherBlocks];
    }
    this.config.activities = Array.isArray(snap.activities) ? [...snap.activities] : [];
  }

  _applyPresetFields(preset) {
    this.config.preset = preset.id;
    this.config.mode = preset.config.mode;
    this.config.radius = preset.config.radius;
    this.config.intervalMs = preset.config.intervalMs;
    this.config.actionCooldownMs = preset.config.actionCooldownMs;
    if (preset.config.idleDelayMs !== undefined) this.config.idleDelayMs = preset.config.idleDelayMs;
    this.config.autoEat = preset.config.autoEat;
    this.config.autoRespawn = preset.config.autoRespawn;
    this.config.autoEquip = preset.config.autoEquip;
    this.config.autoSleep = preset.config.autoSleep;
    this.config.preferSurface = Boolean(preset.config.preferSurface);
    this.config.activities = [...preset.config.activities];
    if (preset.config.stopDistance !== undefined) this.config.stopDistance = preset.config.stopDistance;
    this.config.anchorPos = null; // re-anchor cleanly on next tick
    this._anchorDimension = null;
    this._reanchorOnSurface = false;
    this._equippedOnce = false;
    this._lastEatFailed = false;
    this._activityCooldowns.clear();
  }

  _getActiveBackendNav() {
    const backend = this.agent.backend;
    return backend?.nav?.store?.active || backend?.driver?.store?.active || null;
  }

  _getOwnedActiveTaskId() {
    if (!this._idleTaskId) return null;
    const active = this._getActiveBackendNav();
    if (active && active.taskId === this._idleTaskId && active.state === 'running') {
      return this._idleTaskId;
    }
    return null;
  }

  _preemptIdleTask(reason = 'Preempted by explicit command') {
    const taskId = this._idleTaskId;
    this._idleTaskId = null;
    if (!taskId) return;
    const backend = this.agent.backend;
    const active = this._getActiveBackendNav();
    const activeId = active?.taskId;
    const owned = activeId && activeId === taskId;
    if (owned && typeof backend?.stop === 'function') {
      return Promise.resolve(backend.stop({ taskId: activeId, cancelReason: reason })).catch(() => {});
    }
  }

  async beginBusy({ preempt = true } = {}) {
    this._busyCount++;
    this._epoch++;
    this._lastBusyAt = Date.now();
    if (preempt) {
      await this._preemptIdleTask('Preempted by explicit command');
    }
  }

  endBusy() {
    this._busyCount = Math.max(0, this._busyCount - 1);
    this._lastBusyAt = Date.now();
  }

  notifyBusy({ preempt = false } = {}) {
    this._lastBusyAt = Date.now();
    if (preempt) {
      this._epoch++;
      return this._preemptIdleTask('Preempted by explicit command');
    }
  }

  notifyIdle() {
    this._lastBusyAt = Date.now();
  }

  notifyUnderAttack(data = {}) {
    if (data?.attacker?.id !== undefined && data.attacker.id !== null) {
      this._provokedIds.set(data.attacker.id, Date.now() + 45000);
    }
    if (!this._isActive()) return;
    const acts = this._effectiveActivities();
    if (!acts.includes('self_defense')) return;
    if (this._ticking) {
      this._pendingUnderAttack = data;
      const active = this._getActiveBackendNav();
      const owned = this._getOwnedActiveTaskId();
      if (owned) {
        this._preemptIdleTask('Preempted by under_attack self-defense');
      } else if (active?.taskId && typeof this.agent.backend?.stop === 'function') {
        Promise.resolve(this.agent.backend.stop({ taskId: active.taskId, cancelReason: 'Preempted by under_attack self-defense' })).catch(() => {});
      }
      this._epoch++;
      this._lastBusyAt = 0;
      return;
    }
    const reason = this._busyReason();
    // If idle is only in post-command cooldown (e.g. right after a DANGER_LOW_HEALTH abort)
    // or running its own casual micro-task, bypass cooldown and react immediately!
    if (reason === 'idle_task_running') {
      this._preemptIdleTask('Preempted by under_attack self-defense');
      this._lastBusyAt = 0;
      this._tick().catch(() => {});
    } else if (reason === 'nav_active') {
      const active = this._getActiveBackendNav();
      const backend = this.agent.backend;
      this._idleTaskId = null;
      this._epoch++;
      this._lastBusyAt = 0;
      Promise.resolve(
        active?.taskId && typeof backend?.stop === 'function'
          ? backend.stop({ taskId: active.taskId, cancelReason: 'Preempted by under_attack self-defense' })
          : null,
      ).catch(() => {}).finally(() => this._tick().catch(() => {}));
    } else if (reason === 'cooldown' || reason === null) {
      this._lastBusyAt = 0;
      this._tick().catch(() => {});
    }
  }

  notifyRespawn() {
    this._refreshDeathSafetyLock();
    // Respawn safety is allowed even when idle autonomy is paused.  A death
    // can return the bot onto a cactus or another contact hazard, and waiting
    // in place would immediately repeat the incident.
    if (this._safetyLockUntil > Date.now()) this._tryRespawnSafety().catch(() => {});
    if (!this._isActive() || this._ticking) return;
    const acts = this._effectiveActivities();
    if (!acts.includes('self_defense')) return;
    const reason = this._busyReason();
    if (reason === 'cooldown' || reason === null) {
      // Immediately check spawn area for spawn-camping hostiles after respawn!
      this._lastBusyAt = 0;
      this._tick().catch(() => {});
    }
  }

  /**
   * Build a tiny two-block-high emergency cover when respawn has no safe
   * column to walk to. This is deliberately local and bounded. It uses only a
   * block already in the inventory and leaves the side opposite the nearest
   * hostile open so the bot can escape later.
   */
  async _buildEmergencyRespawnCover(st, base, nearbyHostiles = []) {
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
    this._record('idle_respawn_cover', { material, blocks: built, base: { x: base.x, y: base.y, z: base.z }, hostile: nearest ? { x: nearest.x, z: nearest.z } : null });
    this.agent.events?.emitEvent?.('idle_action', { action: 'idle_respawn_cover', material, blocks: built, position: base });
    return true;
  }

  async _tryRespawnSafety() {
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
      if (recentCombatDeath && await this._buildEmergencyRespawnCover(st, base, nearbyHostiles)) return true;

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
        // A remembered incident is a reason to wait for a different plan.
        // Re-entering the same column after a respawn caused repeated deaths
        // from skeletons and modded contact blocks.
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
      // A roof is the preferred respawn refuge.  When terrain has no nearby
      // cover, leaving contact hazards is still safer than waiting on spawn.
      if (!chosen) chosen = openFallback;
      if (!chosen) {
        return await this._buildEmergencyRespawnCover(st, base, nearbyHostiles);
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

  _activeProvokedSet() {
    const now = Date.now();
    const set = new Set();
    for (const [id, exp] of this._provokedIds) {
      if (now < exp) set.add(id);
      else this._provokedIds.delete(id);
    }
    return set;
  }

  _busyReason() {
    const backend = this.agent.backend;
    if (!backend || !backend.connected) return 'disconnected';
    if (this._busyCount > 0) return 'explicit_command';
    if (this.agent._activeScriptCancel) return 'script_running';
    if (this.agent.queue?.running) return 'queue_running';
    const activeNav = backend.nav?.store?.active;
    if (activeNav && activeNav.state === 'running') {
      return activeNav.taskId && activeNav.taskId === this._idleTaskId ? 'idle_task_running' : 'nav_active';
    }
    const activeDriver = backend.driver?.store?.active;
    if (activeDriver && activeDriver.state === 'running') {
      return activeDriver.taskId && activeDriver.taskId === this._idleTaskId ? 'idle_task_running' : 'nav_active';
    }
    if (backend.bot?.currentWindow) return 'container_open';
    const delayMs = this.config.idleDelayMs ?? 3000;
    if (delayMs > 0 && Date.now() - this._lastBusyAt < delayMs) return 'cooldown';
    return null;
  }

  _refreshDeathSafetyLock() {
    const incidents = this.agent.incidents;
    if (typeof incidents?.recentDeaths !== 'function') return [];
    const deaths = incidents.recentDeaths({ scope: incidents.activeScope, withinMs: 120000, limit: 20 });
    if (!deaths.length) return deaths;
    const now = Date.now();
    if (this._safetyLockUntil <= now) {
      this._safetyLockUntil = now + 120000;
      if (this._lastSafetyLockRecordAt < now - 5000) {
        this._lastSafetyLockRecordAt = now;
        this._record('idle_safety_lock', {
          durationMs: 120000,
          deaths: deaths.length,
          latestSource: deaths[0]?.sourceName || 'unknown',
        });
      }
    }
    return deaths;
  }

  _isAgentBusy() {
    return this._busyReason() !== null;
  }

  _isStale(epoch) {
    return epoch !== this._epoch || !this._isActive() || this._isAgentBusy();
  }

  _statusState() {
    if (!this.config.enabled) {
      return this._hasBehaviorConfigured() || this._savedConfig ? 'disabled' : 'off';
    }
    if (!this._isActive()) return 'off';
    const reason = this._busyReason();
    if (reason === 'idle_task_running') return 'running_task';
    if (reason) return 'paused_busy';
    if (this._safetyLockUntil > Date.now()) return 'safety_lock';
    return 'watching';
  }

  _safetyLockSummary() {
    const remainingMs = Math.max(0, this._safetyLockUntil - Date.now());
    return {
      active: remainingMs > 0,
      until: remainingMs > 0 ? new Date(this._safetyLockUntil).toISOString() : null,
      remainingMs,
    };
  }

  summary() {
    const busyReason = this._busyReason();
    return {
      enabled: Boolean(this.config.enabled),
      active: this._isActive(),
      state: this._statusState(),
      preset: this.config.preset,
      mode: this.config.mode,
      homeWaypoint: this.config.homeWaypoint,
      busy: busyReason !== null,
      busyReason,
      activeIdleTaskId: this._getOwnedActiveTaskId(),
      safetyLock: this._safetyLockSummary(),
      hasSavedConfig: Boolean(this._savedConfig || this._hasBehaviorConfigured()),
      lastAction: this._lastAction,
    };
  }

  /** Whether a background navigation task belongs to idle autonomy (not the Worker). */
  ownsTask(taskId) {
    return Boolean(taskId && this._idleTaskId && String(taskId) === String(this._idleTaskId));
  }

  _statusPayload(extra = {}) {
    const busyReason = this._busyReason();
    return {
      ok: true,
      enabled: Boolean(this.config.enabled),
      active: this._isActive(),
      state: this._statusState(),
      busy: busyReason !== null,
      busyReason,
      safetyLock: this._safetyLockSummary(),
      activeIdleTaskId: this._getOwnedActiveTaskId(),
      hasSavedConfig: Boolean(this._savedConfig || this._hasBehaviorConfigured()),
      config: { ...this.config },
      lastAction: this._lastAction,
      recentActions: this._recentActions.slice(-8),
      availablePresets: Object.keys(IDLE_PRESETS),
      ...extra,
    };
  }

  _ensureTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (!this._isActive()) return;
    this._timer = setInterval(() => {
      this._tick().catch(() => {});
    }, this.config.intervalMs);
    this._timer.unref?.();
  }

  async disable({ reason = 'Idle disabled' } = {}) {
    this._saveConfigIfMeaningful();
    const wasActive = this._isActive();
    this.config.enabled = false;
    this._epoch++;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    await this._preemptIdleTask(reason);
    if (wasActive) {
      this.agent.events?.emitEvent?.('idle_state', {
        enabled: false,
        active: false,
        preset: this.config.preset,
        mode: this.config.mode,
        reason,
      });
    }
  }

  async enable({ autoBindHome = true } = {}) {
    let usedDefaultPreset = false;
    let restoredSavedConfig = false;
    if (!this._hasBehaviorConfigured(this.config)) {
      if (this._savedConfig && this._hasBehaviorConfigured(this._savedConfig)) {
        this._restoreConfig(this._savedConfig);
        restoredSavedConfig = true;
      } else {
        this._applyPresetFields(IDLE_PRESETS[DEFAULT_IDLE_PRESET]);
        usedDefaultPreset = true;
      }
    }
    if (this.config.mode === 'follow' && !this.config.target && !this.config.preset) {
      throw new AgentError(CODES.INVALID_ARGS, 'idle mode="follow" requires target (player name), or use preset="companion" to auto-follow the nearest player');
    }
    if (autoBindHome && !this.config.homeWaypoint && this.config.mode === 'free') {
      await this._tryAutoBindHomeWaypoint();
    }
    const wasActive = this._isActive();
    this.config.enabled = true;
    this._saveConfigIfMeaningful();
    this._ensureTimer();
    if (!wasActive && this._isActive()) {
      this.agent.events?.emitEvent?.('idle_state', {
        enabled: true,
        active: true,
        preset: this.config.preset,
        mode: this.config.mode,
        restoredSavedConfig,
        usedDefaultPreset,
      });
    }
    return { restoredSavedConfig, usedDefaultPreset };
  }

  stop() {
    this._saveConfigIfMeaningful();
    const wasActive = this._isActive();
    this._epoch++;
    const preemptPromise = this._preemptIdleTask('Idle stopped');
    this.config.enabled = false;
    this.config.preset = null;
    this.config.mode = 'off';
    this.config.autoEat = false;
    this.config.autoRespawn = false;
    this.config.autoEquip = false;
    this.config.autoSleep = false;
    this.config.preferSurface = false;
    this.config.activities = [];
    this._equippedOnce = false;
    this._lastEatFailed = false;
    this._reanchorOnSurface = false;
    this._idleTaskId = null;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (wasActive) {
      this.agent.events?.emitEvent?.('idle_state', {
        enabled: false,
        active: false,
        preset: null,
        mode: 'off',
        reason: 'stopped',
      });
    }
    return preemptPromise;
  }

  _onCooldown(activity, cooldownMs) {
    const last = this._activityCooldowns.get(activity) || 0;
    return Date.now() - last < cooldownMs;
  }

  _markActivity(activity) {
    this._activityCooldowns.set(activity, Date.now());
  }

  _isEntityBlacklisted(id) {
    if (id === undefined || id === null) return false;
    const exp = this._entityBlacklist.get(id);
    if (!exp) return false;
    if (Date.now() >= exp) {
      this._entityBlacklist.delete(id);
      return false;
    }
    return true;
  }

  _blacklistEntity(id, durationMs = 20000) {
    if (id === undefined || id === null) return;
    this._entityBlacklist.set(id, Date.now() + durationMs);
  }

  _isPosOnCooldown(pos) {
    const exp = this._posCooldowns.get(posKey(pos));
    if (!exp) return false;
    if (Date.now() >= exp) {
      this._posCooldowns.delete(posKey(pos));
      return false;
    }
    return true;
  }

  _markPosCooldown(pos, durationMs = 60000) {
    this._posCooldowns.set(posKey(pos), Date.now() + durationMs);
  }

  _pruneTransientMaps() {
    const now = Date.now();
    if (this._entityBlacklist.size > 64) {
      for (const [k, exp] of this._entityBlacklist) {
        if (now >= exp) this._entityBlacklist.delete(k);
      }
    }
    if (this._posCooldowns.size > 128) {
      for (const [k, exp] of this._posCooldowns) {
        if (now >= exp) this._posCooldowns.delete(k);
      }
    }
    if (this._hazardFieldDirections.size > 64) {
      for (const key of this._hazardFieldDirections.keys()) {
        if (!this._hazardFieldCooldowns.has(key)) this._hazardFieldDirections.delete(key);
      }
    }
    if (this._dropAttempts.size > 64) {
      for (const [k, v] of this._dropAttempts) {
        if (now - v.lastAt > 60000) this._dropAttempts.delete(k);
      }
    }
  }

  async _adoptIdleTask(res, epoch) {
    if (!res || res.ok === false) return null;
    const taskId = res.taskId || null;
    if (!taskId) return null;
    if (epoch !== this._epoch || !this._isActive() || this._busyCount > 0) {
      const backend = this.agent.backend;
      if (typeof backend?.stop === 'function') {
        await Promise.resolve(backend.stop({ taskId, cancelReason: 'Preempted before idle task settled' })).catch(() => {});
      }
      return null;
    }
    this._idleTaskId = taskId;
    return taskId;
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
        this._record('idle_hazard_field_route_blocked', {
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
        /* The navigation task may have been superseded or the backend may be gone. */
      }
    }, 17000);
    timer.unref?.();
  }

  _effectiveActivities() {
    if (Array.isArray(this.config.activities) && this.config.activities.length) {
      return this.config.activities;
    }
    if (this.config.mode === 'follow') return ['follow_player'];
    if (this.config.mode === 'guard') return ['self_defense'];
    if (this.config.mode === 'wander') return ['wander', 'look_around'];
    if (this.config.mode === 'free') return ['self_defense', 'collect_drops', 'look_around', 'wander'];
    return [];
  }

  async _tryAutoBindHomeWaypoint() {
    try {
      const wp = await this.agent.skills.waypoint({ action: 'get', name: 'home' });
      if (wp?.waypoint) {
        this.config.homeWaypoint = 'home';
        this.config.anchorPos = { x: wp.waypoint.x, y: wp.waypoint.y, z: wp.waypoint.z };
        this._anchorDimension = wp.waypoint.dimension || null;
      }
    } catch {
      /* no home waypoint saved yet or not connected */
    }
  }

  async _resolveAnchor(st) {
    const dim = getDimension(st) || null;
    if (this._anchorDimension && dim && this._anchorDimension !== dim) {
      this.config.anchorPos = null;
      this._anchorDimension = dim;
    }
    if (this.config.homeWaypoint) {
      try {
        const wp = await this.agent.skills.waypoint({ action: 'get', name: this.config.homeWaypoint });
        if (wp?.waypoint) {
          const validation = await this.agent.skills.validateWaypointTarget(wp.waypoint).catch(() => ({ ok: true, checked: false }));
          if (validation.ok === false) {
            this._record('idle_home_waypoint_invalid', {
              name: this.config.homeWaypoint,
              reason: validation.reason || validation.analysis?.reason || 'WAYPOINT_TARGET_INVALID',
              analysis: validation.analysis || null,
            });
            this.config.homeWaypoint = null;
            this.config.anchorPos = null;
            return st?.position || null;
          }
          this._anchorDimension = dim || wp.waypoint.dimension || null;
          return { x: wp.waypoint.x, y: wp.waypoint.y, z: wp.waypoint.z, fromWaypoint: true };
        }
      } catch (error) {
        const reason = error?.details?.reason;
        if (reason === 'WAYPOINT_WORLD_MISMATCH' || reason === 'WAYPOINT_WORLD_UNVERIFIED') {
          this._record('idle_home_waypoint_unusable', {
            name: this.config.homeWaypoint,
            reason,
            waypoint: error.details?.waypoint || null,
          });
          this.config.homeWaypoint = null;
          this.config.anchorPos = null;
          return st?.position || null;
        }
        /* waypoint missing in this dimension; fall back to dimension-local anchorPos */
      }
    }
    if (!this.config.anchorPos && st?.position) {
      this.config.anchorPos = {
        x: Math.round(st.position.x),
        y: Math.round(st.position.y),
        z: Math.round(st.position.z),
      };
      this._anchorDimension = dim;
    }
    return this.config.anchorPos || st?.position || null;
  }

  _createTickContext(acts) {
    let entitiesPromise = null;
    let entitiesRadius = 0;
    let invPromise = null;
    const maxNeededRadius = acts.includes('follow_player')
      ? 48
      : Math.max(12, Math.min(20, this.config.radius));

    return {
      getEntities: async (radius = 12) => {
        if (!entitiesPromise || radius > entitiesRadius) {
          entitiesRadius = Math.max(radius, maxNeededRadius);
          entitiesPromise = this.agent.backend
            .observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: entitiesRadius, chatLimit: 0 })
            .then((obs) => {
              const list = Array.isArray(obs?.nearbyEntities?.entities) ? obs.nearbyEntities.entities.slice() : [];
              list.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
              return list;
            })
            .catch(() => []);
        }
        return entitiesPromise;
      },
      getInventory: async () => {
        if (!invPromise) {
          invPromise = this.agent.backend.inventory().catch(() => null);
        }
        return invPromise;
      },
    };
  }

  async _tick() {
    if (this._ticking || !this._isActive() || this._isAgentBusy()) return;
    this._ticking = true;
    const epoch = this._epoch;
    try {
      this._pruneTransientMaps();
      // Clear stale _idleTaskId if our previous idle task already finished
      if (this._idleTaskId && !this._getOwnedActiveTaskId()) {
        this._idleTaskId = null;
      }

      const st = await readBackendState(this.agent.backend);
      if (!st || this._isStale(epoch)) return;

      // 1) Auto-respawn reflex
      if (this.config.autoRespawn && st.dead) {
        if (!this._onCooldown('auto_respawn', 5000)) {
          this._markActivity('auto_respawn');
          await this.agent.backend.interact({ action: 'respawn' }).catch(() => {});
          this._record('auto_respawn');
        }
        return;
      }
      if (!st.inWorld || st.dead) return;

      this._refreshDeathSafetyLock();

      // A recent death is a hard stop for all ambient movement.  Keep only
      // respawn above this point.  Hazard escape and follow logic used to run
      // before the safety lock, which could send a freshly respawned bot back
      // into the same hostile area.
      if (this._safetyLockUntil > Date.now()) {
        await this._tryRespawnSafety().catch(() => {});
        return;
      }

      const acts = this._effectiveActivities();
      const tickCtx = this._createTickContext(acts);
      const nonSurvival = isNonSurvivalMode(st);

      // 1.5) Drowning survival reflex (when underwater with low oxygen)
      if (!nonSurvival && typeof st.oxygen === 'number' && st.oxygen <= 8 && !this._onCooldown('auto_oxygen', 8000)) {
        this._markActivity('auto_oxygen');
        if (typeof this.agent.backend.navAction === 'function') {
          const res = await this.agent.backend.navAction({ action: 'surface', radius: 12, timeoutMs: 12000, waitMs: 0 }).catch(() => null);
          const taskId = await this._adoptIdleTask(res, epoch);
          if (taskId) {
            this._record('idle_avoid_drowning', { oxygen: st.oxygen, taskId });
            return;
          }
        } else if (typeof this.agent.backend.move === 'function') {
          await this.agent.backend.move({ jump: true, ticks: 12 }).catch(() => {});
          this._record('idle_avoid_drowning', { oxygen: st.oxygen });
          return;
        }
      }

      // 2) Auto-eat reflex when hungry or injured (with cooldown & inventory food check)
      if (
        !nonSurvival
        && this.config.autoEat
        && ((typeof st.food === 'number' && st.food <= 14) || (typeof st.health === 'number' && st.health <= 12 && (st.food ?? 20) < 20))
        && !this._onCooldown('auto_eat', this._lastEatFailed ? 15000 : 4000)
      ) {
        const inv = await tickCtx.getInventory();
        if (this._isStale(epoch)) return;
        const hasFood = !inv || (inv.items || []).some((it) => foodScore(it.name) > 0);
        if (!hasFood) {
          this._lastEatFailed = true;
          this._markActivity('auto_eat');
        } else {
          const res = await this.agent.skills.inventory({ action: 'eat' }).catch(() => null);
          this._markActivity('auto_eat');
          if (res?.ok) {
            this._lastEatFailed = false;
            this._record('auto_eat', { item: res.item, foodAfter: res.foodAfter });
            return;
          }
          this._lastEatFailed = true;
        }
      }

      // 3) Auto-equip best armor / upgrades on idle start (re-checked every 60s)
      if (this.config.autoEquip && (!this._equippedOnce || !this._onCooldown('auto_equip', 60000))) {
        this._equippedOnce = true;
        this._markActivity('auto_equip');
        const inv = await tickCtx.getInventory();
        if (this._isStale(epoch)) return;
        if (inv && this._hasArmorUpgrade(inv)) {
          const eq = await this._equipArmorUpgrades(inv, epoch);
          if (eq.length) {
            this._record('idle_auto_equip', { equipped: eq.map((e) => e.item) });
            return;
          }
        }
      }

      if (!acts.length) return;

      const anchor = await this._resolveAnchor(st);
      if (this._isStale(epoch)) return;
      const pos = st.position;
      const dim = getDimension(st);
      const nightOrStorm = st.time?.isDay === false || (typeof st.weather?.thunderState === 'number' && st.weather.thunderState > 0);

      // Seek cover before any night-time hazard escape or combat decision.
      // Open-ground fleeing is especially unsafe against phantoms because the
      // next pass can arrive before the bot reaches a second waypoint.
      if (!nonSurvival && acts.includes('night_safety') && nightOrStorm && !this._onCooldown('night_safety', 20000)) {
        const didSeekCover = await this._tryNightSafety(st, epoch, tickCtx);
        if (didSeekCover || this._isStale(epoch)) return;
      }

      // 4) Move away from a remembered or currently visible contact hazard
      // before following a player or engaging a mob. The navigator performs
      // the exact same block-ring and incident-memory check for planned paths.
      if (!nonSurvival && pos && !this._onCooldown('hazard_escape', 2500)) {
        const hazard = this.agent.backend.nav?.findHazardNear?.(pos);
        if (hazard) {
          this._markActivity('hazard_escape');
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
          const taskId = await this._adoptIdleTask(res, epoch);
          if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
            this._record('idle_escape_hazard', {
              hazard: hazard.name || 'environmental hazard',
              position: hazard.pos || null,
              remembered: Boolean(hazard.remembered),
              taskId: taskId || null,
            });
            return;
          }
        }
      }

      // Leave a dense contact-hazard field before ordinary follow/defense
      // logic pulls the bot through it. The path still cannot dig or place.
      if (!nonSurvival && pos && !this._onCooldown('hazard_field_escape', 10000)) {
        const field = this.agent.backend.nav?.findHazardFieldNear?.(pos, 8);
        const fieldKey = field ? this._hazardFieldKey(field) : null;
        const fieldBlockedUntil = fieldKey ? (this._hazardFieldCooldowns.get(fieldKey) || 0) : 0;
        if (field && fieldBlockedUntil <= Date.now()) {
          this._markActivity('hazard_field_escape');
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
          const taskId = await this._adoptIdleTask(res, epoch);
          if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
            if (taskId) this._watchHazardFieldEscape(taskId, fieldKey);
            this._record('idle_escape_hazard_field', {
              count: field.count,
              center: field.center,
              fieldKey,
              nearest: field.nearest || null,
              target: escapeTarget,
              taskId: taskId || null,
            });
            return;
          }
        }
      }

      // 4.5) High-priority reactive activities (self_defense, follow_player)
      if (!nonSurvival && acts.includes('self_defense')) {
        const didDefend = await this._trySelfDefense(st, epoch, tickCtx);
        if (didDefend || this._isStale(epoch)) return;
      }

      // After a recent death, keep the bot in place after the reactive safety
      // checks. This prevents follow, night travel, and ambient movement from
      // immediately returning to a spawn-camping hazard.
      if (this._safetyLockUntil > Date.now()) return;

      if (acts.includes('follow_player')) {
        const didFollow = await this._tryFollowPlayer(st, epoch, tickCtx);
        if (didFollow || this._isStale(epoch)) return;
      }

      // 4.5) Anti-caveman surface preference (Overworld only): if idle underground
      // and preferSurface is on, head back to surface home or climb up to open sky!
      if (this.config.preferSurface && pos && isOverworldDimension(dim) && !acts.includes('follow_player') && !this._onCooldown('auto_surface', 25000)) {
        const underground = await this._isUnderground(st, anchor);
        if (this._isStale(epoch)) return;
        if (!underground && this._reanchorOnSurface) {
          this._reanchorOnSurface = false;
          if (!this.config.homeWaypoint) {
            this.config.anchorPos = { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) };
            this._anchorDimension = dim || null;
          }
        }
        if (underground) {
          this._markActivity('auto_surface');
          if (this.config.homeWaypoint && anchor?.fromWaypoint && anchor.y > pos.y + 4) {
            const res = await this.agent.backend.goto({ x: anchor.x, y: anchor.y, z: anchor.z, requiredY: anchor.y, verticalTolerance: 2, range: 3, timeoutMs: 25000, waitMs: 0, allowBreak: false, allowPlace: false, scaffoldMin: 0, scaffoldBudgetMs: 0 }).catch(() => null);
            const taskId = await this._adoptIdleTask(res, epoch);
            if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
              this._record('idle_return_surface_home', { home: this.config.homeWaypoint, anchor });
              return;
            }
          }
          if (typeof this.agent.backend.navAction === 'function') {
            const res = await this.agent.backend.navAction({ action: 'surface', radius: 24, timeoutMs: 30000, waitMs: 0 }).catch(() => null);
            const taskId = await this._adoptIdleTask(res, epoch);
            if (taskId) {
              this._reanchorOnSurface = !this.config.homeWaypoint;
              this._record('idle_go_surface', { fromY: Math.round(pos.y), taskId });
              return;
            }
          }
        }
      }

      // 5) Gentle leash back to anchor/home if drifted far outside radius
      if (anchor && pos && this.config.mode !== 'follow' && !acts.includes('follow_player')) {
        const distHome = Math.hypot(pos.x - anchor.x, pos.z - anchor.z);
        if (distHome > this.config.radius + 6 && !this._onCooldown('return_home', 15000)) {
          this._markActivity('return_home');
          const res = await this.agent.backend.goto({
            x: anchor.x,
            y: anchor.y,
            z: anchor.z,
            requiredY: anchor.y,
            verticalTolerance: 2,
            range: Math.max(3, Math.floor(this.config.radius / 2)),
            timeoutMs: 12000,
            waitMs: 0,
            allowBreak: false,
            allowPlace: false,
            scaffoldMin: 0,
            scaffoldBudgetMs: 0,
          }).catch(() => null);
          const taskId = await this._adoptIdleTask(res, epoch);
          if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
            this._record('idle_return_home', { distanceFromHome: Math.round(distHome * 10) / 10, anchor });
            return;
          }
        }
      }

      // 6) Respect global ambient action cooldown so the bot looks natural and relaxed
      if (Date.now() - this._lastActionAt < this.config.actionCooldownMs) return;

      // 7) Priority-ordered opportunistic survival chores
      const canSleepNow = st.time?.isDay === false || (typeof st.weather?.thunderState === 'number' && st.weather.thunderState > 0);
      if (
        acts.includes('auto_sleep')
        && this.config.autoSleep
        && canSleepNow
        && !st.isSleeping
        && isOverworldDimension(dim)
        && !this._onCooldown('auto_sleep', 45000)
      ) {
        const slept = await this._trySleep(epoch);
        if (slept || this._isStale(epoch)) return;
      }

      if (acts.includes('collect_drops') && !this._onCooldown('collect_drops', 10000)) {
        const collected = await this._tryCollectDrops(st, anchor, epoch, tickCtx);
        if (collected || this._isStale(epoch)) return;
      }

      if (acts.includes('collect_furnace') && !this._onCooldown('collect_furnace', 25000)) {
        const harvested = await this._tryCollectFurnace(epoch, tickCtx);
        if (harvested || this._isStale(epoch)) return;
      }

      if (acts.includes('inspect_chest') && !this._onCooldown('inspect_chest', 40000)) {
        const indexed = await this._tryInspectUnindexedChest(epoch);
        if (indexed || this._isStale(epoch)) return;
      }

      // 8) Casual variety rotation among ambient activities (gather_nearby, look_around, wander)
      const ambientPool = ['gather_nearby', 'look_around', 'wander'].filter((a) => acts.includes(a));
      if (!ambientPool.length) return;

      // Prefer an ambient activity not done most recently for lively variety
      const lastAct = this._recentActions[this._recentActions.length - 1]?.action || '';
      const ordered = ambientPool.slice().sort((a, b) => {
        const aRecent = lastAct.includes(a) ? 1 : 0;
        const bRecent = lastAct.includes(b) ? 1 : 0;
        if (aRecent !== bRecent) return aRecent - bRecent;
        return Math.random() - 0.5;
      });

      for (const act of ordered) {
        if (this._isStale(epoch)) return;
        if (act === 'gather_nearby' && !this._onCooldown('gather_nearby', 20000)) {
          const ok = await this._tryGatherNearby(epoch, tickCtx);
          if (ok) return;
        } else if (act === 'look_around' && !this._onCooldown('look_around', 6000)) {
          const ok = await this._tryLookAround(st, epoch, tickCtx);
          if (ok) return;
        } else if (act === 'wander' && !this._onCooldown('wander', 9000)) {
          const ok = await this._tryWander(st, anchor, epoch);
          if (ok) return;
        }
      }
    } finally {
      this._ticking = false;
      if (this._pendingUnderAttack) {
        const pending = this._pendingUnderAttack;
        this._pendingUnderAttack = null;
        queueMicrotask(() => this.notifyUnderAttack(pending));
      }
    }
  }

  _findArmorUpgrades(inv) {
    const upgrades = [];
    const worn = inv?.armor || [];
    const items = inv?.items || [];
    for (const [cat, dest] of ARMOR_SLOTS) {
      let wornBest = 0;
      for (const w of worn) {
        const sc = scoreEquipmentItem(w?.name, cat);
        if (sc > wornBest) wornBest = sc;
      }
      let invBest = null;
      let invBestScore = wornBest;
      for (const it of items) {
        const sc = scoreEquipmentItem(it?.name, cat);
        if (sc > invBestScore) {
          invBestScore = sc;
          invBest = it;
        }
      }
      if (invBest) {
        upgrades.push({ item: invBest.name, destination: dest, category: cat, score: invBestScore });
      }
    }
    // Also equip a shield into offhand when offhand is empty
    const offName = normalizeItemName(inv?.offHand?.name);
    if (!offName) {
      const shield = items.find((it) => scoreEquipmentItem(it?.name, 'shield') > 0);
      if (shield) {
        upgrades.push({ item: shield.name, destination: 'offhand', category: 'shield', score: 100 });
      }
    }
    return upgrades;
  }

  _hasArmorUpgrade(inv) {
    return this._findArmorUpgrades(inv).length > 0;
  }

  async _equipArmorUpgrades(inv, epoch) {
    const upgrades = this._findArmorUpgrades(inv);
    if (!upgrades.length) return [];
    const equipped = [];
    for (const u of upgrades) {
      if (this._isStale(epoch)) break;
      const res = await this.agent.backend.equip({ item: u.item, destination: u.destination }).catch(() => null);
      if (res && res.ok !== false) {
        equipped.push(u);
      }
    }
    return equipped;
  }

  async _isUnderground(st, anchor = null) {
    const pos = st?.blockPosition || (st?.position ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) } : null);
    if (!pos || typeof this.agent.backend?.blocksAt !== 'function') return false;

    // If a home waypoint is set and we're right at home (e.g. inside a house), don't treat roof as a cave!
    if (this.config.homeWaypoint && anchor?.fromWaypoint) {
      const distHome = Math.hypot(pos.x - anchor.x, pos.z - anchor.z);
      if (distHome <= this.config.radius && Math.abs(pos.y - anchor.y) <= 4) {
        return false;
      }
    }

    // Single combined blocksAt call: index 0 is block underfoot, 1..N are overhead column
    const checks = [{ x: pos.x, y: pos.y - 1, z: pos.z }];
    for (let dy = 2; dy <= 28; dy += 2) {
      checks.push({ x: pos.x, y: pos.y + dy, z: pos.z });
    }
    const res = await Promise.resolve().then(() => this.agent.backend.blocksAt({ positions: checks })).catch(() => null);
    const list = res?.blocks || [];
    if (!list.length) return false;

    // Perched on tree canopy leaves => descend to natural ground
    const underName = String(list[0]?.name || '');
    if (/leaves$/i.test(underName)) return true;

    // Solid non-building ceiling blocks overhead => underground / in a cave
    const overhead = list.slice(1);
    const solidOverhead = overhead.filter((b) => b && b.solid && !BUILDING_BLOCK_RE.test(String(b.name || '')));
    return solidOverhead.length >= 2;
  }

  async _trySelfDefense(st, epoch = this._epoch, tickCtx = null) {
    const isBodyguard = this.config.mode === 'guard' || this.config.preset === 'bodyguard';
    const night = st?.time?.isDay === false || (typeof st?.weather?.thunderState === 'number' && st.weather.thunderState > 0);
    const guardRange = isBodyguard
      ? Math.min(night ? 24 : 12, Math.max(12, this.config.radius))
      : Math.min(8, this.config.radius);
    const scanRange = isBodyguard && night ? Math.max(32, guardRange) : Math.max(14, Math.min(20, this.config.radius));
    const entities = tickCtx
      ? await tickCtx.getEntities(scanRange)
      : await this.agent.backend
        .observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: scanRange, chatLimit: 0 })
        .then((obs) => (obs?.nearbyEntities?.entities || []).slice().sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)))
        .catch(() => []);

    const botPos = st?.position || null;
    const nonBlacklisted = entities.filter((e) => !this._isEntityBlacklisted(e.id));
    const provokedIds = this._activeProvokedSet();
    const threats = await filterReachableHostiles(nonBlacklisted, botPos, {
      blocksAt: typeof this.agent.backend?.blocksAt === 'function' ? (a) => this.agent.backend.blocksAt(a) : null,
      maxDistance: guardRange,
      provokedIds,
      knownHostile: (name) => this.agent.backend?.hazardMemory?.isKnownEntityHostile?.(name),
      includeBlocked: true,
    });
    if (!threats.length) return false;
    if (epoch !== this._epoch) return false;

    // Locate protected owner position in companion/bodyguard mode
    let ownerPos = null;
    if (this._effectiveActivities().includes('follow_player')) {
      const selfName = String(st?.username || '').toLowerCase();
      const owner = this.config.target
        ? entities.find((e) => String(e.username || e.name || '').toLowerCase() === String(this.config.target).toLowerCase())
        : entities.find((e) => (e.player || e.type === 'player') && String(e.username || e.name || '').toLowerCase() !== selfName);
      ownerPos = owner?.position || null;
    }

    const inv = tickCtx ? await tickCtx.getInventory() : await this.agent.backend.inventory?.().catch(() => null);
    if (epoch !== this._epoch) return false;
    const readiness = evaluateCombatReadiness(inv);

    const decision = decideEncounterAction({
      state: st,
      threats,
      readiness,
      mode: this.config.mode,
      preset: this.config.preset,
      ownerPos,
      allowFight: true,
      guardRadius: guardRange,
    });

    if (decision.action === 'none') return false;

    if (decision.action === 'flee') {
      if (this._onCooldown('idle_flee', 5000)) return false;
      if (typeof this.agent.backend?.navAction !== 'function') return false;
      this._markActivity('idle_flee');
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
      const taskId = await this._adoptIdleTask(res, epoch);
      if (taskId || (res && res.ok !== false && epoch === this._epoch)) {
        const threatName = decision.primaryThreat?.entity?.name || 'hostile';
        this.agent.events?.emitEvent?.('hostile_encounter', {
          action: 'flee',
          reason: decision.reason,
          threat: threatName,
          threatCount: threats.length,
          health: st.health,
        });
        this._record('idle_flee', {
          threat: threatName,
          reason: decision.reason,
          threatCount: threats.length,
          health: st.health,
        });
        return true;
      }
      return false;
    }

    // Engage with tailored tactical strategy (melee / kite_creeper / shield_approach)
    const target = decision.target;
    const res = await this.agent.skills.world({
      action: 'combat_engage',
      entityId: target.id,
      kill: false,
      maxHits: isBodyguard ? 4 : 2,
      useShield: decision.useShield,
      autoFlee: true,
      dangerHealth: 10,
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
      this._record(res.fled ? 'idle_flee' : 'idle_guard_attack', {
        target: target.name,
        entityId: target.id,
        strategy: res.strategy || decision.strategy,
        hits: res.hits ?? 1,
        killed: !!res.killed,
      });
      return true;
    }
    // Back off temporarily on unreachable hostiles (e.g. behind a wall) so other idle tasks aren't starved
    this._blacklistEntity(target.id, 20000);
    return false;
  }

  async _tryFollowPlayer(st, epoch = this._epoch, tickCtx = null) {
    if (this._onCooldown('follow_player', 2000)) return false;
    const entities = tickCtx
      ? await tickCtx.getEntities(48)
      : await this.agent.backend
        .observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 48, chatLimit: 0 })
        .then((obs) => (obs?.nearbyEntities?.entities || []).slice().sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)))
        .catch(() => []);

    const selfName = String(st?.username || '').toLowerCase();
    let match = null;
    if (this.config.target) {
      const key = String(this.config.target).toLowerCase();
      match = entities.find((e) => String(e.username || '').toLowerCase() === key || String(e.name || '').toLowerCase() === key);
    } else {
      // Auto-pick nearest visible player when no explicit target is set
      match = entities.find((e) =>
        (e.player || e.type === 'player')
        && (e.username || e.name)
        && String(e.username || e.name).toLowerCase() !== selfName);
    }
    if (match && match.distance > this.config.stopDistance + 1.5 && match.position) {
      if (this._isStale(epoch)) return false;
      this._markActivity('follow_player');
      const res = await this.agent.backend.goto({
        x: match.position.x,
        y: match.position.y,
        z: match.position.z,
        range: this.config.stopDistance,
        timeoutMs: 10000,
        waitMs: 0,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      const taskId = await this._adoptIdleTask(res, epoch);
      if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
        this._record('idle_follow', { target: match.username || match.name, distance: Math.round(match.distance * 10) / 10 });
        return true;
      }
    }
    return false;
  }

  async _tryCollectDrops(st, anchor, epoch, tickCtx) {
    this._markActivity('collect_drops');
    const inv = await tickCtx.getInventory();
    if (this._isStale(epoch)) return false;
    if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= 0) return false;

    const maxDist = Math.min(10, this.config.radius);
    const entities = await tickCtx.getEntities(maxDist);
    if (this._isStale(epoch)) return false;

    const botPos = st?.position || null;
    const drop = entities.find((e) => {
      if (!e.position || this._isEntityBlacklisted(e.id)) return false;
      const n = String(e.name || '').toLowerCase();
      if (n !== 'item' && !e.itemName) return false;
      if ((e.distance ?? Infinity) > maxDist) return false;
      if (botPos && Math.abs(e.position.y - botPos.y) > 4) return false;
      if (anchor && Math.hypot(e.position.x - anchor.x, e.position.z - anchor.z) > this.config.radius + 4) return false;
      return true;
    });
    if (!drop) return false;

    // Prevent endless retries on an unreachable drop
    const prev = this._dropAttempts.get(drop.id);
    const attempts = prev && (Date.now() - prev.lastAt < 30000) ? prev.count + 1 : 1;
    this._dropAttempts.set(drop.id, { count: attempts, lastAt: Date.now() });
    if (attempts > 2) {
      this._blacklistEntity(drop.id, 60000);
      return false;
    }

    // Non-blocking goto tracked via _idleTaskId so preemption is instantaneous!
    const res = await this.agent.backend.goto({
      x: drop.position.x,
      y: drop.position.y,
      z: drop.position.z,
      range: 1,
      timeoutMs: 5000,
      stuckMs: 2500,
      waitMs: 0,
      allowBreak: false,
      allowPlace: false,
      scaffoldMin: 0,
      scaffoldBudgetMs: 0,
    }).catch(() => null);
    const taskId = await this._adoptIdleTask(res, epoch);
    if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
      this._record('idle_collect_drops', {
        dropId: drop.id,
        item: drop.itemName || drop.name,
        distance: Math.round((drop.distance ?? 0) * 10) / 10,
        ...(taskId ? { taskId } : {}),
      });
      return true;
    }
    this._blacklistEntity(drop.id, 45000);
    return false;
  }

  async _tryCollectFurnace(epoch, tickCtx) {
    this._markActivity('collect_furnace');
    const inv = await tickCtx.getInventory();
    if (this._isStale(epoch)) return false;
    if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= 0) return false;

    const found = await this.agent.backend.findBlocks({ blocks: FURNACE_BLOCKS, radius: Math.min(12, this.config.radius), maxCount: 6 }).catch(() => null);
    if (this._isStale(epoch)) return false;
    const furnaces = (found?.blocks || []).filter((f) => !this._isPosOnCooldown(f));
    if (!furnaces.length) return false;

    // Check at most 1 furnace per tick and open it only once (collect directly)
    const f = furnaces[0];
    const col = await this.agent.skills.smelt({ action: 'collect', x: f.x, y: f.y, z: f.z }).catch(() => null);
    if (col?.ok && Object.keys(col.collected || {}).length > 0) {
      this._markPosCooldown(f, 20000);
      this._record('idle_collect_furnace', { pos: { x: f.x, y: f.y, z: f.z }, collected: col.collected });
      return true;
    }
    // Empty or failed furnace: back off for 60s so we rotate to other furnaces
    this._markPosCooldown(f, 60000);
    return false;
  }

  async _tryInspectUnindexedChest(epoch) {
    this._markActivity('inspect_chest');
    const scan = await this.agent.skills.container({ action: 'scan', radius: Math.min(16, this.config.radius), maxCount: 8 }).catch(() => null);
    if (this._isStale(epoch)) return false;
    const unindexed = (scan?.containers || []).find((c) => !c.indexed && !this._isPosOnCooldown(c.pos));
    if (!unindexed) return false;

    const res = await this.agent.skills.container({ action: 'inspect', x: unindexed.pos.x, y: unindexed.pos.y, z: unindexed.pos.z, timeoutMs: 12000 }).catch(() => null);
    if (res?.ok && (res.inspectedCount ?? 0) > 0) {
      this._record('idle_inspect_chest', { pos: unindexed.pos, totalItems: res.inspected?.[0]?.totalItems ?? res.recorded?.totalItems ?? 0 });
      return true;
    }
    // Blocked/unreachable chest: back off for 3 minutes so we try other chests instead
    this._markPosCooldown(unindexed.pos, 180000);
    return false;
  }

  async _trySleep(epoch) {
    this._markActivity('auto_sleep');
    const found = await this.agent.backend.findBlocks({ blocks: BED_BLOCKS, radius: Math.min(16, this.config.radius), maxCount: 2 }).catch(() => null);
    if (this._isStale(epoch) || !found?.blocks?.length) return false;
    const res = await this.agent.skills.world({ action: 'sleep', radius: Math.min(16, this.config.radius) }).catch(() => null);
    if (res?.ok) {
      this._record('idle_sleep', { bed: res.bed });
      return true;
    }
    return false;
  }

  async _tryNightSafety(st, epoch = this._epoch, tickCtx = null) {
    const entities = tickCtx
      ? await tickCtx.getEntities(48)
      : await this.agent.backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 48, chatLimit: 0 })
        .then((obs) => (obs?.nearbyEntities?.entities || []))
        .catch(() => []);
    if (this._isStale(epoch)) return false;
    const selfName = String(st?.username || '').toLowerCase();
    const ownerKey = String(this.config.target || '').toLowerCase();
    const ownerOnline = entities.some((entity) => {
      if (!(entity?.player || entity?.type === 'player' || entity?.username)) return false;
      const name = String(entity.username || entity.name || '').toLowerCase();
      if (!name || name === selfName) return false;
      return ownerKey ? name === ownerKey : true;
    });
    if (ownerOnline) return false;
    // Rate-limit the world scan even when no covered position is available.
    this._markActivity('night_safety');

    if (!this._onCooldown('auto_sleep', 45000)) {
      const slept = await this._trySleep(epoch);
      if (slept || this._isStale(epoch)) return slept;
    }

    const base = st?.blockPosition || (st?.position
      ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) }
      : null);
    if (!base || typeof this.agent.backend?.blocksAt !== 'function') return false;
    const candidates = [];
    for (let radius = 0; radius <= 8; radius++) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
          for (const dy of [-2, -1, 0, 1, 2]) {
            candidates.push({ x: base.x + dx, y: base.y + dy, z: base.z + dz, distance: Math.hypot(dx, dz) + Math.abs(dy) * 0.25 });
          }
        }
      }
    }
    candidates.sort((a, b) => a.distance - b.distance);
    // Include nearby tree canopies and shallow overhangs. The scan is batched
    // and rate-limited by `night_safety`, so a wider read avoids missing cover
    // that is several blocks away without causing a per-tick world query.
    const selected = candidates.slice(0, 600);
    const positions = [];
    for (const candidate of selected) {
      positions.push(
        { x: candidate.x, y: candidate.y - 1, z: candidate.z },
        { x: candidate.x, y: candidate.y, z: candidate.z },
        { x: candidate.x, y: candidate.y + 1, z: candidate.z },
        { x: candidate.x, y: candidate.y + 2, z: candidate.z },
      );
    }
    const res = await Promise.resolve(this.agent.backend.blocksAt({ positions })).catch(() => null);
    if (this._isStale(epoch)) return false;
    const blocks = res?.blocks || [];
    const isAirLike = (block) => !block || block.isAir || isReplaceableBlock(block) || block.solid === false || block.boundingBox === 'empty';
    const isPassable = (block) => isAirLike(block) && !isOpenableBlock(block) && !isHazardBlockName(block, { includeWater: true });
    const isSolidSafe = (block) => isSolidSupportBlock(block);
    let chosen = null;
    for (let i = 0; i + 3 < blocks.length; i += 4) {
      const candidate = selected[i / 4];
      const floor = blocks[i];
      const feet = blocks[i + 1];
      const head = blocks[i + 2];
      const roof = blocks[i + 3];
      if (!candidate || !isSolidSafe(floor) || !isPassable(feet) || !isPassable(head) || !isSolidSafe(roof)) continue;
      const localHazard = this.agent.backend.nav?.findHazardNear?.({ x: candidate.x, y: candidate.y, z: candidate.z });
      if (localHazard) continue;
      chosen = candidate;
      break;
    }
    if (!chosen) return false;
    const current = st?.position;
    if (current && Math.hypot(current.x - (chosen.x + 0.5), current.z - (chosen.z + 0.5)) <= 1.5
      && Math.abs(current.y - chosen.y) <= 1.5) {
      this._record('idle_cover_already_safe', { position: { x: chosen.x, y: chosen.y, z: chosen.z } });
      return true;
    }
    const gotoResult = await this.agent.backend.goto({
      x: chosen.x,
      y: chosen.y,
      z: chosen.z,
      range: 1,
      requiredY: chosen.y,
      verticalTolerance: 1,
      timeoutMs: 12000,
      waitMs: 0,
      allowBreak: false,
      allowPlace: false,
      scaffoldMin: 0,
      scaffoldBudgetMs: 0,
    }).catch(() => null);
    const taskId = await this._adoptIdleTask(gotoResult, epoch);
    if (taskId || (gotoResult && gotoResult.ok !== false && !this._isStale(epoch))) {
      this._record('idle_seek_cover', { position: { x: chosen.x, y: chosen.y, z: chosen.z }, taskId: taskId || null });
      return true;
    }
    return false;
  }

  async _tryGatherNearby(epoch, tickCtx) {
    this._markActivity('gather_nearby');
    if (typeof this.agent.backend?.mine !== 'function' || typeof this.agent.backend?.findBlocks !== 'function') return false;
    const inv = await tickCtx.getInventory();
    if (this._isStale(epoch)) return false;
    if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= 3) return false;

    const pickTier = inv ? bestPickaxeTier(inv) : 4;
    const rawBlocks = Array.isArray(this.config.gatherBlocks) && this.config.gatherBlocks.length ? this.config.gatherBlocks : DEFAULT_GATHER_BLOCKS;
    const harvestableBlocks = rawBlocks.filter((b) => requiredPickaxeTier(b) <= pickTier);
    if (!harvestableBlocks.length) return false;

    const found = await this.agent.backend.findBlocks({ blocks: harvestableBlocks, radius: Math.min(14, this.config.radius), maxCount: 6 }).catch(() => null);
    if (this._isStale(epoch) || !found?.blocks?.length) return false;

    const uniqueFound = [...new Set(found.blocks.map((b) => b.name).filter(Boolean))];
    const res = await this.agent.backend.mine({
      blocks: uniqueFound,
      count: 1,
      radius: Math.min(14, this.config.radius),
      legitMine: true,
      timeoutMs: 12000,
      waitMs: 0,
      collect: true,
    }).catch(() => null);
    const taskId = await this._adoptIdleTask(res, epoch);
    if (taskId) {
      this._record('idle_gather_nearby', { block: uniqueFound[0], blocks: uniqueFound, taskId });
      return true;
    }
    return false;
  }

  async _tryLookAround(st, epoch, tickCtx) {
    this._markActivity('look_around');
    if (typeof this.agent.backend?.look !== 'function') return false;
    const entities = await tickCtx.getEntities(12);
    if (this._isStale(epoch)) return false;

    const selfName = String(st?.username || '').toLowerCase();
    const candidates = entities.filter((e) => {
      if (!e.position) return false;
      const dist = e.distance ?? Infinity;
      if (dist < 1.5 || dist > 10) return false;
      if (e.username && String(e.username).toLowerCase() === selfName) return false;
      const n = String(e.name || '').toLowerCase();
      if (n === 'item' || e.itemName) return false;
      return true;
    });

    // Prefer looking at players over random mobs/entities
    const interesting = candidates.find((e) => e.player || e.type === 'player') || candidates[0] || null;
    if (interesting) {
      await this.agent.backend.look({ x: interesting.position.x, y: interesting.position.y + 1.2, z: interesting.position.z }).catch(() => {});
      this._record('idle_look_at', { target: interesting.username || interesting.name, distance: Math.round((interesting.distance ?? 0) * 10) / 10 });
      return true;
    }
    const yaw = Math.round((Math.random() * 360 - 180) * 10) / 10;
    const pitch = Math.round((Math.random() * 24 - 12) * 10) / 10;
    await this.agent.backend.look({ yaw, pitch }).catch(() => {});
    this._record('idle_look_around', { yaw, pitch });
    return true;
  }

  async _tryWander(st, anchor, epoch) {
    this._markActivity('wander');
    const center = anchor || st?.position;
    if (!center) return false;
    const botPos = st?.position || center;
    const maxOffset = Math.min(8, Math.max(2, this.config.radius * 0.6));

    // Pick a sensible candidate within leash radius and at least 2 blocks from current position
    const candidates = [];
    for (let i = 0; i < 4; i++) {
      const angle = Math.random() * Math.PI * 2;
      const dist = 2 + Math.random() * maxOffset;
      const tx = Math.round(center.x + Math.cos(angle) * dist);
      const tz = Math.round(center.z + Math.sin(angle) * dist);
      if (Math.hypot(tx - botPos.x, tz - botPos.z) < 2) continue;
      if (anchor && Math.hypot(tx - anchor.x, tz - anchor.z) > this.config.radius) continue;
      candidates.push({ x: tx, z: tz });
    }
    if (!candidates.length) return false;

    let chosen = candidates[0];
    // Quick hazard avoidance if blocksAt is available
    if (typeof this.agent.backend?.blocksAt === 'function' && Number.isFinite(botPos.y)) {
      const y = Math.floor(botPos.y);
      const probes = [];
      for (const c of candidates) {
        probes.push({ x: c.x, y, z: c.z }, { x: c.x, y: y - 1, z: c.z });
      }
      const res = await Promise.resolve().then(() => this.agent.backend.blocksAt({ positions: probes })).catch(() => null);
      if (this._isStale(epoch)) return false;
      const blocks = res?.blocks || [];
      if (blocks.length === probes.length) {
        const safe = candidates.find((c, idx) => {
          const feet = blocks[idx * 2];
          const floor = blocks[idx * 2 + 1];
          if (isHazardBlockName(feet, { includeWater: true }) || isHazardBlockName(floor, { includeWater: true })) return false;
          if (this.agent.backend.nav?.findHazardNear?.({ x: c.x, y, z: c.z })) return false;
          return true;
        });
        if (!safe) return false;
        chosen = safe;
      }
    }

    if (this._isStale(epoch)) return false;
    const res = await this.agent.backend.goto({ x: chosen.x, z: chosen.z, goal: 'xz', range: 2, timeoutMs: 8000, waitMs: 0, allowBreak: false, allowPlace: false, scaffoldMin: 0, scaffoldBudgetMs: 0 }).catch(() => null);
    const taskId = await this._adoptIdleTask(res, epoch);
    if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
      this._record('idle_wander', { target: { x: chosen.x, z: chosen.z } });
      return true;
    }
    return false;
  }

  _record(action, data = {}) {
    this._lastActionAt = Date.now();
    const entry = { at: new Date().toISOString(), action, ...data };
    this._lastAction = entry;
    this._recentActions.push(entry);
    if (this._recentActions.length > 25) this._recentActions.shift();
    this.agent.events?.emitEvent?.('idle_action', { action, ...data });
  }

  async handle(args = {}) {
    const keys = Object.keys(args || {}).filter((k) => args[k] !== undefined);
    const action = args.action !== undefined ? String(args.action).trim().toLowerCase() : null;
    if (action && !SUPPORTED_ACTIONS.has(action)) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown idle action "${args.action}". Supported: ${[...SUPPORTED_ACTIONS].join(', ')}`);
    }

    if (action === 'presets' || action === 'list_presets') {
      return {
        ok: true,
        action: 'presets',
        enabled: Boolean(this.config.enabled),
        active: this._isActive(),
        activePreset: this.config.preset,
        presets: this.listPresets(),
      };
    }

    if (action === 'set_home') {
      const saved = await this.agent.skills.waypoint({ action: 'set_home', x: args.x, y: args.y, z: args.z, note: args.note });
      this._anchorDimension = saved?.waypoint?.dimension || this._anchorDimension;
      return this._statusPayload({
        action: 'set_home',
        waypoint: saved.waypoint,
      });
    }

    if (!keys.length || action === 'status') {
      return this._statusPayload({ action: 'status' });
    }

    if (action === 'stop') {
      await this.stop();
      return this._statusPayload({ action: 'stop' });
    }

    // Handle preset="off" / "none" shorthand
    if (args.preset !== undefined) {
      const pKey = String(args.preset || '').trim().toLowerCase();
      if (pKey === 'off' || pKey === 'none') {
        await this.stop();
        return this._statusPayload({ action: 'stop' });
      }
    }

    // Toggle fast-path when turning OFF (before mutating config)
    const isToggleOff = action === 'toggle' && (this.config.enabled || this._isActive());
    if (isToggleOff) {
      await this.disable({ reason: 'Idle toggled off by AI' });
      return this._statusPayload({ action: 'toggle', toggledTo: false });
    }

    // Apply named preset first, then allow any explicit fields to override it
    if (args.preset !== undefined) {
      const pKey = String(args.preset || '').trim().toLowerCase();
      const preset = IDLE_PRESETS[pKey];
      if (!preset) {
        throw new AgentError(CODES.INVALID_ARGS, `Unknown idle preset "${args.preset}". Supported: ${Object.keys(IDLE_PRESETS).join(', ')}, off`);
      }
      this._applyPresetFields(preset);
      if (args.homeWaypoint === undefined && !this.config.homeWaypoint && preset.config.mode === 'free') {
        await this._tryAutoBindHomeWaypoint();
      }
    }

    if (args.mode !== undefined) {
      const m = String(args.mode).trim().toLowerCase();
      if (!SUPPORTED_MODES.has(m)) {
        throw new AgentError(CODES.INVALID_ARGS, `Invalid idle mode "${args.mode}". Supported: ${[...SUPPORTED_MODES].join(', ')}`);
      }
      this.config.mode = m;
      if (args.preset === undefined) this.config.preset = null;
    }
    if (args.target !== undefined) this.config.target = args.target ? String(args.target) : null;
    if (args.homeWaypoint !== undefined) {
      this.config.homeWaypoint = args.homeWaypoint ? String(args.homeWaypoint) : null;
      this.config.anchorPos = null;
    }
    if (args.stopDistance !== undefined) this.config.stopDistance = clampInt(args.stopDistance, 1, 24, 4);
    if (args.radius !== undefined) this.config.radius = clampInt(args.radius, 2, 48, 12);
    if (args.autoEat !== undefined) this.config.autoEat = Boolean(args.autoEat);
    if (args.autoRespawn !== undefined) this.config.autoRespawn = Boolean(args.autoRespawn);
    if (args.autoEquip !== undefined) this.config.autoEquip = Boolean(args.autoEquip);
    if (args.autoSleep !== undefined) this.config.autoSleep = Boolean(args.autoSleep);
    if (args.preferSurface !== undefined) this.config.preferSurface = Boolean(args.preferSurface);
    if (args.intervalMs !== undefined) this.config.intervalMs = clampInt(args.intervalMs, 1000, 30000, 2500);
    if (args.actionCooldownMs !== undefined) this.config.actionCooldownMs = clampInt(args.actionCooldownMs, 1000, 120000, 6500);
    if (args.idleDelayMs !== undefined) this.config.idleDelayMs = clampInt(args.idleDelayMs, 0, 60000, 3000);
    if (Array.isArray(args.activities)) {
      const normalized = args.activities.map((a) => String(a).trim().toLowerCase());
      const invalid = normalized.filter((a) => !SUPPORTED_ACTIVITIES.has(a));
      if (invalid.length) {
        throw new AgentError(CODES.INVALID_ARGS, `Unknown idle activity(s): ${invalid.join(', ')}. Supported: ${[...SUPPORTED_ACTIVITIES].join(', ')}`);
      }
      this.config.activities = normalized;
    }
    if (Array.isArray(args.gatherBlocks) && args.gatherBlocks.length) {
      this.config.gatherBlocks = args.gatherBlocks.map((b) => String(b).trim().toLowerCase()).filter(Boolean);
    }

    if (this.config.mode === 'follow' && !this.config.target && !this.config.preset) {
      throw new AgentError(CODES.INVALID_ARGS, 'idle mode="follow" requires target (player name), or use preset="companion" to auto-follow the nearest player');
    }

    // Master AI switch resolution
    const wantsDisable = action === 'disable' || action === 'off' || action === 'pause' || args.enabled === false;
    const wantsEnable = action === 'enable' || action === 'on' || action === 'start' || action === 'resume' || action === 'toggle' || args.enabled === true;

    if (wantsDisable) {
      await this.disable({ reason: action === 'pause' ? 'Idle paused by AI' : 'Idle disabled by AI' });
      return this._statusPayload({ action: action || 'disable' });
    }

    if (wantsEnable) {
      const meta = await this.enable({ autoBindHome: args.homeWaypoint === undefined });
      return this._statusPayload({
        action: action || 'enable',
        ...(action === 'toggle' ? { toggledTo: true } : {}),
        ...meta,
      });
    }

    // Implicit mode="off" without explicit enabled=true or reflex activation turns idle off
    if (args.mode !== undefined && this.config.mode === 'off' && args.autoEat !== true && args.autoRespawn !== true) {
      await this.disable({ reason: 'Idle mode set to off' });
      return this._statusPayload({ action: 'disable' });
    }

    // Backward-compatible implicit activation when configuring preset/mode/reflexes
    const implicitActivate = args.preset !== undefined
      || (args.mode !== undefined && this.config.mode !== 'off')
      || args.autoEat === true
      || args.autoRespawn === true;

    if (implicitActivate) {
      this.config.enabled = true;
    }
    this._saveConfigIfMeaningful();
    this._ensureTimer();
    return this._statusPayload();
  }
}
