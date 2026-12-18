/**
 * Autonomous Idle Behavior & Presets Controller (`IdleController`).
 *
 * Eliminates "frozen bot vacuum" whenever no explicit command or ActionQueue job
 * is running. Supports one-click curated presets (`mc_idle({ preset: "..." })`)
 * as well as fine-grained custom modes & activity mixes:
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
 * Preemption guarantee:
 *   Tracks its own lightweight idle nav tasks (`_idleTaskId`) and yields
 *   immediately (stopping only its own idle micro-task) the moment any explicit
 *   AI/user command arrives.
 */
import { AgentError, CODES } from './errors.js';
import { clampInt } from './util.js';
import { BED_BLOCKS, CONTAINER_BLOCKS, FURNACE_BLOCKS, isHostileEntityName } from './smelting-data.js';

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
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: true,
      preferSurface: true,
      activities: ['self_defense', 'collect_drops', 'collect_furnace', 'auto_sleep', 'gather_nearby', 'look_around', 'wander'],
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
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: false,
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
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: true,
      preferSurface: true,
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
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: false,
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
      autoEat: true,
      autoRespawn: true,
      autoEquip: true,
      autoSleep: false,
      activities: ['self_defense', 'follow_player', 'look_around'],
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
      autoEat: true,
      autoRespawn: true,
      autoEquip: false,
      autoSleep: false,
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
  'gather_nearby',
  'look_around',
  'wander',
]);

export class IdleController {
  constructor(agent) {
    this.agent = agent;
    this.config = {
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
      gatherBlocks: [...DEFAULT_GATHER_BLOCKS],
      activities: [],
    };
    this._timer = null;
    this._ticking = false;
    this._lastBusyAt = 0;
    this._lastActionAt = 0;
    this._lastAction = null;
    this._recentActions = [];
    this._activityCooldowns = new Map();
    this._idleTaskId = null;
    this._equippedOnce = false;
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
    }));
  }

  notifyBusy({ preempt = false } = {}) {
    this._lastBusyAt = Date.now();
    if (preempt && this._idleTaskId) {
      const activeId = this.agent.backend?.nav?.store?.active?.taskId || null;
      if (activeId && activeId === this._idleTaskId) {
        this.agent.backend.stop?.({ taskId: activeId, reason: 'Preempted by explicit command' }).catch(() => {});
      }
      this._idleTaskId = null;
    }
  }

  notifyIdle() {
    this._lastBusyAt = Date.now();
  }

  _isActive() {
    return this.config.mode !== 'off' || this.config.autoEat || this.config.autoRespawn;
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

  stop() {
    this.config.preset = null;
    this.config.mode = 'off';
    this.config.autoEat = false;
    this.config.autoRespawn = false;
    this.config.autoEquip = false;
    this.config.autoSleep = false;
    this.config.activities = [];
    this._equippedOnce = false;
    this._idleTaskId = null;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _isAgentBusy() {
    if (!this.agent.backend || !this.agent.backend.connected) return true;
    if (this.agent.queue?.running) return true;
    const activeNav = this.agent.backend.nav?.store?.active;
    if (activeNav && activeNav.state === 'running') return true;
    if (this.agent.backend.driver?.store?.active?.state === 'running') return true;
    if (Date.now() - this._lastBusyAt < 1800) return true;
    return false;
  }

  _onCooldown(activity, cooldownMs) {
    const last = this._activityCooldowns.get(activity) || 0;
    return Date.now() - last < cooldownMs;
  }

  _markActivity(activity) {
    this._activityCooldowns.set(activity, Date.now());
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

  async _resolveAnchor(st) {
    if (this.config.homeWaypoint) {
      try {
        const wp = await this.agent.skills.waypoint({ action: 'get', name: this.config.homeWaypoint });
        if (wp?.waypoint) return { x: wp.waypoint.x, y: wp.waypoint.y, z: wp.waypoint.z };
      } catch {
        /* fallback to saved anchorPos */
      }
    }
    if (!this.config.anchorPos && st?.position) {
      this.config.anchorPos = {
        x: Math.round(st.position.x),
        y: Math.round(st.position.y),
        z: Math.round(st.position.z),
      };
    }
    return this.config.anchorPos || st?.position || null;
  }

  async _tick() {
    if (this._ticking || !this._isActive() || this._isAgentBusy()) return;
    this._ticking = true;
    try {
      const st = await Promise.resolve().then(() => this.agent.backend.state()).catch(() => null);
      if (!st) return;

      // 1) Auto-respawn reflex
      if (this.config.autoRespawn && st.dead) {
        await this.agent.dispatch('interact', { action: 'respawn' }).catch(() => {});
        this._record('auto_respawn');
        return;
      }
      if (!st.inWorld || st.dead) return;

      // 2) Auto-eat reflex when hungry or injured
      if (this.config.autoEat && ((typeof st.food === 'number' && st.food <= 14) || (typeof st.health === 'number' && st.health <= 12 && st.food < 20))) {
        const res = await this.agent.skills.inventory({ action: 'eat' }).catch(() => null);
        if (res?.ok) {
          this._record('auto_eat', { item: res.item, foodAfter: res.foodAfter });
          return;
        }
      }

      // 3) One-time auto-equip best armor on idle start (re-checked every 60s)
      if (this.config.autoEquip && (!this._equippedOnce || !this._onCooldown('auto_equip', 60000))) {
        this._equippedOnce = true;
        this._markActivity('auto_equip');
        const inv = await this.agent.backend.inventory().catch(() => null);
        const wornCount = (inv?.armor || []).length;
        if (inv && wornCount < 4) {
          const eq = await this.agent.skills.inventory({ action: 'equip', item: 'best_armor' }).catch(() => null);
          if (eq?.equipped?.length) {
            this._record('idle_auto_equip', { equipped: eq.equipped.map((e) => e.item) });
            return;
          }
        }
      }

      const acts = this._effectiveActivities();
      if (!acts.length) return;

      const anchor = await this._resolveAnchor(st);
      const pos = st.position;

      // 4) High-priority reactive activities (self_defense, follow_player)
      if (acts.includes('self_defense')) {
        const didDefend = await this._trySelfDefense(st);
        if (didDefend) return;
      }

      if (acts.includes('follow_player')) {
        const didFollow = await this._tryFollowPlayer(st);
        if (didFollow) return;
      }

      // 4.5) Anti-caveman surface preference: if idle underground and preferSurface is on,
      // head back to a surface home (if set) or climb up to open-sky surface instead of living in caves!
      if (this.config.preferSurface && pos && !acts.includes('follow_player') && !this._onCooldown('auto_surface', 25000)) {
        const underground = await this._isUnderground(st);
        if (underground) {
          this._markActivity('auto_surface');
          if (this.config.homeWaypoint && anchor && anchor.y > pos.y + 4) {
            const res = await this.agent.backend.goto({ x: anchor.x, y: anchor.y, z: anchor.z, range: 3, timeoutMs: 25000, waitMs: 0 }).catch(() => null);
            this._idleTaskId = res?.taskId || null;
            this._record('idle_return_surface_home', { home: this.config.homeWaypoint, anchor });
            return;
          }
          if (typeof this.agent.backend.navAction === 'function') {
            const res = await this.agent.backend.navAction({ action: 'surface', radius: 24, timeoutMs: 30000, waitMs: 0 }).catch(() => null);
            if (res?.taskId) {
              this._idleTaskId = res.taskId;
              this.config.anchorPos = null; // re-anchor once we reach the surface
              this._record('idle_go_surface', { fromY: Math.round(pos.y), taskId: res.taskId });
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
          const res = await this.agent.backend.goto({ x: anchor.x, y: anchor.y, z: anchor.z, range: Math.max(3, Math.floor(this.config.radius / 2)), timeoutMs: 12000, waitMs: 0 }).catch(() => null);
          this._idleTaskId = res?.taskId || null;
          this._record('idle_return_home', { distanceFromHome: Math.round(distHome * 10) / 10, anchor });
          return;
        }
      }

      // 6) Respect global ambient action cooldown so the bot looks natural and relaxed
      if (Date.now() - this._lastActionAt < this.config.actionCooldownMs) return;

      // 7) Priority-ordered opportunistic survival chores
      if (acts.includes('auto_sleep') && this.config.autoSleep && st.time?.isDay === false && !this._onCooldown('auto_sleep', 45000)) {
        const slept = await this._trySleep();
        if (slept) return;
      }

      if (acts.includes('collect_drops') && !this._onCooldown('collect_drops', 10000)) {
        const collected = await this._tryCollectDrops();
        if (collected) return;
      }

      if (acts.includes('collect_furnace') && !this._onCooldown('collect_furnace', 25000)) {
        const harvested = await this._tryCollectFurnace();
        if (harvested) return;
      }

      if (acts.includes('inspect_chest') && !this._onCooldown('inspect_chest', 40000)) {
        const indexed = await this._tryInspectUnindexedChest();
        if (indexed) return;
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
        if (act === 'gather_nearby' && !this._onCooldown('gather_nearby', 20000)) {
          const ok = await this._tryGatherNearby();
          if (ok) return;
        } else if (act === 'look_around' && !this._onCooldown('look_around', 6000)) {
          const ok = await this._tryLookAround(st);
          if (ok) return;
        } else if (act === 'wander' && !this._onCooldown('wander', 9000)) {
          const ok = await this._tryWander(st, anchor);
          if (ok) return;
        }
      }
    } finally {
      this._ticking = false;
    }
  }

  async _isUnderground(st) {
    const pos = st?.blockPosition || (st?.position ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) } : null);
    if (!pos || typeof this.agent.backend?.blocksAt !== 'function') return false;
    // Check if perched on a tree canopy (leaves/logs) — should come down to natural terrain!
    const underRes = await Promise.resolve().then(() => this.agent.backend.blocksAt({ positions: [{ x: pos.x, y: pos.y - 1, z: pos.z }] })).catch(() => null);
    const underName = String(underRes?.blocks?.[0]?.name || '');
    if (/(leaves|log)$/.test(underName)) return true;

    const checks = [];
    for (let dy = 2; dy <= 28; dy += 2) {
      checks.push({ x: pos.x, y: pos.y + dy, z: pos.z });
    }
    const res = await Promise.resolve().then(() => this.agent.backend.blocksAt({ positions: checks })).catch(() => null);
    const list = res?.blocks || [];
    if (!list.length) return false;
    // Solid non-leaf ceiling blocks overhead => underground / in a cave
    const solidOverhead = list.filter((b) => b && b.solid && !/leaves|log|planks|slab|stairs|fence|glass/.test(String(b.name || '')));
    return solidOverhead.length >= 2;
  }

  async _trySelfDefense(st) {
    const obs = await this.agent.backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: Math.min(12, this.config.radius), chatLimit: 0 }).catch(() => null);
    const botPos = st?.position || null;
    const candidates = (obs?.nearbyEntities?.entities || []).filter((e) => isHostileEntityName(e.name) && e.distance <= Math.min(7, this.config.radius));
    let hostile = null;
    for (const c of candidates) {
      // Ignore underground/overhead hostiles separated by a solid floor/ceiling (e.g. skeleton in a cave below feet)
      if (botPos && c.position && Math.abs(c.position.y - botPos.y) > 2.2 && typeof this.agent.backend?.blocksAt === 'function') {
        const midY = Math.floor((c.position.y + botPos.y) / 2);
        const between = await Promise.resolve()
          .then(() => this.agent.backend.blocksAt({ positions: [{ x: Math.floor(c.position.x), y: midY, z: Math.floor(c.position.z) }, { x: Math.floor(botPos.x), y: Math.floor(botPos.y) - 1, z: Math.floor(botPos.z) }] }))
          .catch(() => null);
        if ((between?.blocks || []).some((b) => b && b.solid)) continue;
      }
      hostile = c;
      break;
    }
    if (!hostile) return false;
    if (typeof st.health === 'number' && st.health <= 8) {
      if (this._onCooldown('idle_flee', 6000)) return false;
      this._markActivity('idle_flee');
      const res = await this.agent.backend.navAction({ action: 'flee', x: hostile.position?.x, y: hostile.position?.y, z: hostile.position?.z, distance: 12, waitMs: 0 }).catch(() => null);
      this._idleTaskId = res?.taskId || null;
      this._record('idle_flee', { threat: hostile.name, health: st.health });
      return true;
    }
    await this.agent.skills.world({ action: 'combat_engage', entityId: hostile.id, kill: false, maxHits: 2 }).catch(() => {});
    this._record('idle_guard_attack', { target: hostile.name, entityId: hostile.id });
    return true;
  }

  async _tryFollowPlayer(st) {
    const obs = await this.agent.backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 48, chatLimit: 0 }).catch(() => null);
    const entities = obs?.nearbyEntities?.entities || [];
    let match = null;
    if (this.config.target) {
      const key = String(this.config.target).toLowerCase();
      match = entities.find((e) => String(e.username || '').toLowerCase() === key || String(e.name || '').toLowerCase() === key);
    } else {
      // Auto-pick nearest visible player when no explicit target is set
      match = entities.find((e) => (e.player || e.type === 'player') && e.username && e.username !== st.username);
    }
    if (match && match.distance > this.config.stopDistance + 1.5 && match.position) {
      const res = await this.agent.backend.goto({ x: match.position.x, y: match.position.y, z: match.position.z, range: this.config.stopDistance, timeoutMs: 10000, waitMs: 0 }).catch(() => null);
      this._idleTaskId = res?.taskId || null;
      this._record('idle_follow', { target: match.username || match.name, distance: Math.round(match.distance * 10) / 10 });
      return true;
    }
    return false;
  }

  async _tryCollectDrops() {
    this._markActivity('collect_drops');
    const obs = await this.agent.backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: Math.min(10, this.config.radius), chatLimit: 0 }).catch(() => null);
    const drops = (obs?.nearbyEntities?.entities || []).filter((e) => {
      const n = String(e.name || '').toLowerCase();
      return (n === 'item' || e.itemName) && e.distance <= 8;
    });
    if (!drops.length) return false;
    const res = await this.agent.skills.inventory({ action: 'collect', radius: Math.min(10, this.config.radius), max: 3 }).catch(() => null);
    if (res && (res.visited > 0 || Object.keys(res.collected || {}).length > 0)) {
      this._record('idle_collect_drops', { dropsFound: drops.length, collected: res.collected || {} });
      return true;
    }
    return false;
  }

  async _tryCollectFurnace() {
    this._markActivity('collect_furnace');
    const found = await this.agent.backend.findBlocks({ blocks: FURNACE_BLOCKS, radius: Math.min(12, this.config.radius), maxCount: 4 }).catch(() => null);
    const furnaces = found?.blocks || [];
    for (const f of furnaces) {
      const status = await this.agent.skills.smelt({ action: 'status', x: f.x, y: f.y, z: f.z }).catch(() => null);
      if (status?.output && status.output.count > 0) {
        const col = await this.agent.skills.smelt({ action: 'collect', x: f.x, y: f.y, z: f.z }).catch(() => null);
        if (col?.ok) {
          this._record('idle_collect_furnace', { pos: { x: f.x, y: f.y, z: f.z }, collected: col.collected });
          return true;
        }
      }
    }
    return false;
  }

  async _tryInspectUnindexedChest() {
    this._markActivity('inspect_chest');
    const scan = await this.agent.skills.container({ action: 'scan', radius: Math.min(16, this.config.radius), maxCount: 6 }).catch(() => null);
    const unindexed = (scan?.containers || []).find((c) => !c.indexed);
    if (!unindexed) return false;
    const res = await this.agent.skills.container({ action: 'inspect', x: unindexed.pos.x, y: unindexed.pos.y, z: unindexed.pos.z }).catch(() => null);
    if (res?.ok) {
      this._record('idle_inspect_chest', { pos: unindexed.pos, totalItems: res.recorded?.totalItems ?? 0 });
      return true;
    }
    return false;
  }

  async _trySleep() {
    this._markActivity('auto_sleep');
    const found = await this.agent.backend.findBlocks({ blocks: BED_BLOCKS, radius: Math.min(16, this.config.radius), maxCount: 2 }).catch(() => null);
    if (!found?.blocks?.length) return false;
    const res = await this.agent.skills.world({ action: 'sleep', radius: Math.min(16, this.config.radius) }).catch(() => null);
    if (res?.ok) {
      this._record('idle_sleep', { bed: res.bed });
      return true;
    }
    return false;
  }

  async _tryGatherNearby() {
    this._markActivity('gather_nearby');
    const inv = await this.agent.backend.inventory().catch(() => null);
    if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= 3) return false;
    const blocks = Array.isArray(this.config.gatherBlocks) && this.config.gatherBlocks.length ? this.config.gatherBlocks : DEFAULT_GATHER_BLOCKS;
    const found = await this.agent.backend.findBlocks({ blocks, radius: Math.min(14, this.config.radius), maxCount: 6 }).catch(() => null);
    if (!found?.blocks?.length) return false;
    const targetName = found.blocks[0].name;
    const res = await this.agent.backend.mine({
      blocks: [targetName],
      count: 1,
      radius: Math.min(14, this.config.radius),
      legitMine: true,
      timeoutMs: 12000,
      waitMs: 0,
      collect: true,
    }).catch(() => null);
    if (res?.taskId) {
      this._idleTaskId = res.taskId;
      this._record('idle_gather_nearby', { block: targetName, taskId: res.taskId });
      return true;
    }
    return false;
  }

  async _tryLookAround(st) {
    this._markActivity('look_around');
    const obs = await this.agent.backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 12, chatLimit: 0 }).catch(() => null);
    const interesting = (obs?.nearbyEntities?.entities || []).find((e) => e.position && e.distance >= 1.5 && e.distance <= 10 && e.username !== st.username);
    if (interesting) {
      await this.agent.backend.look({ x: interesting.position.x, y: interesting.position.y + 1.2, z: interesting.position.z }).catch(() => {});
      this._record('idle_look_at', { target: interesting.username || interesting.name, distance: Math.round(interesting.distance * 10) / 10 });
      return true;
    }
    const yaw = Math.round((Math.random() * 360 - 180) * 10) / 10;
    const pitch = Math.round((Math.random() * 24 - 12) * 10) / 10;
    await this.agent.backend.look({ yaw, pitch }).catch(() => {});
    this._record('idle_look_around', { yaw, pitch });
    return true;
  }

  async _tryWander(st, anchor) {
    this._markActivity('wander');
    const center = anchor || st?.position;
    if (!center) return false;
    const angle = Math.random() * Math.PI * 2;
    const dist = 2 + Math.random() * Math.min(6, Math.max(2, this.config.radius * 0.6));
    const tx = Math.round(center.x + Math.cos(angle) * dist);
    const tz = Math.round(center.z + Math.sin(angle) * dist);
    const res = await this.agent.backend.goto({ x: tx, z: tz, goal: 'xz', range: 2, timeoutMs: 8000, waitMs: 0 }).catch(() => null);
    this._idleTaskId = res?.taskId || null;
    this._record('idle_wander', { target: { x: tx, z: tz } });
    return true;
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
    if (args.action === 'presets' || args.action === 'list_presets') {
      return {
        ok: true,
        action: 'presets',
        activePreset: this.config.preset,
        presets: this.listPresets(),
      };
    }
    if (args.action === 'set_home') {
      const saved = await this.agent.skills.waypoint({ action: 'set_home', x: args.x, y: args.y, z: args.z, note: args.note });
      return {
        ok: true,
        action: 'set_home',
        waypoint: saved.waypoint,
        config: { ...this.config },
        active: this._isActive(),
      };
    }
    if (!keys.length || args.action === 'status') {
      return {
        ok: true,
        config: { ...this.config },
        active: this._isActive(),
        lastAction: this._lastAction,
        recentActions: this._recentActions.slice(-8),
        availablePresets: Object.keys(IDLE_PRESETS),
      };
    }
    if (args.action === 'stop') {
      this.stop();
      return { ok: true, config: { ...this.config }, active: false };
    }

    // Apply named preset first, then allow any explicit fields to override it
    if (args.preset !== undefined) {
      const pKey = String(args.preset || '').trim().toLowerCase();
      if (pKey === 'off' || pKey === 'none') {
        this.stop();
        return { ok: true, config: { ...this.config }, active: false };
      }
      const preset = IDLE_PRESETS[pKey];
      if (!preset) {
        throw new AgentError(CODES.INVALID_ARGS, `Unknown idle preset "${args.preset}". Supported: ${Object.keys(IDLE_PRESETS).join(', ')}, off`);
      }
      this.config.preset = preset.id;
      this.config.mode = preset.config.mode;
      this.config.radius = preset.config.radius;
      this.config.intervalMs = preset.config.intervalMs;
      this.config.actionCooldownMs = preset.config.actionCooldownMs;
      this.config.autoEat = preset.config.autoEat;
      this.config.autoRespawn = preset.config.autoRespawn;
      this.config.autoEquip = preset.config.autoEquip;
      this.config.autoSleep = preset.config.autoSleep;
      this.config.preferSurface = Boolean(preset.config.preferSurface);
      this.config.activities = [...preset.config.activities];
      if (preset.config.stopDistance !== undefined) this.config.stopDistance = preset.config.stopDistance;
      this.config.anchorPos = null; // re-anchor to current position on next tick
      this._equippedOnce = false;
      this._activityCooldowns.clear();
      // Auto-bind saved "home" waypoint if the user/AI set one and didn't override homeWaypoint
      if (args.homeWaypoint === undefined && !this.config.homeWaypoint && preset.config.mode === 'free') {
        try {
          const wp = await this.agent.skills.waypoint({ action: 'get', name: 'home' });
          if (wp?.waypoint) {
            this.config.homeWaypoint = 'home';
            this.config.anchorPos = { x: wp.waypoint.x, y: wp.waypoint.y, z: wp.waypoint.z };
          }
        } catch {
          /* no home waypoint saved yet */
        }
      }
    }

    if (args.mode !== undefined) {
      const m = String(args.mode).toLowerCase();
      if (!SUPPORTED_MODES.has(m)) {
        throw new AgentError(CODES.INVALID_ARGS, `Invalid idle mode "${args.mode}". Supported: ${[...SUPPORTED_MODES].join(', ')}`);
      }
      this.config.mode = m;
      if (args.preset === undefined) this.config.preset = null;
    }
    if (args.target !== undefined) this.config.target = args.target ? String(args.target) : null;
    if (args.homeWaypoint !== undefined) this.config.homeWaypoint = args.homeWaypoint ? String(args.homeWaypoint) : null;
    if (args.stopDistance !== undefined) this.config.stopDistance = clampInt(args.stopDistance, 1, 24, 4);
    if (args.radius !== undefined) this.config.radius = clampInt(args.radius, 2, 48, 12);
    if (args.autoEat !== undefined) this.config.autoEat = Boolean(args.autoEat);
    if (args.autoRespawn !== undefined) this.config.autoRespawn = Boolean(args.autoRespawn);
    if (args.autoEquip !== undefined) this.config.autoEquip = Boolean(args.autoEquip);
    if (args.autoSleep !== undefined) this.config.autoSleep = Boolean(args.autoSleep);
    if (args.preferSurface !== undefined) this.config.preferSurface = Boolean(args.preferSurface);
    if (args.intervalMs !== undefined) this.config.intervalMs = clampInt(args.intervalMs, 1000, 30000, 2500);
    if (args.actionCooldownMs !== undefined) this.config.actionCooldownMs = clampInt(args.actionCooldownMs, 1000, 120000, 6500);
    if (Array.isArray(args.activities)) {
      const valid = args.activities.map((a) => String(a).trim().toLowerCase()).filter((a) => SUPPORTED_ACTIVITIES.has(a));
      this.config.activities = valid;
    }
    if (Array.isArray(args.gatherBlocks) && args.gatherBlocks.length) {
      this.config.gatherBlocks = args.gatherBlocks.map((b) => String(b).trim().toLowerCase()).filter(Boolean);
    }

    if (this.config.mode === 'follow' && !this.config.target && !this.config.preset) {
      throw new AgentError(CODES.INVALID_ARGS, 'idle mode="follow" requires target (player name), or use preset="companion" to auto-follow the nearest player');
    }
    this._ensureTimer();
    return {
      ok: true,
      config: { ...this.config },
      active: this._isActive(),
      lastAction: this._lastAction,
      availablePresets: Object.keys(IDLE_PRESETS),
    };
  }
}
