/**
 * Idle v2 Presets, Reflex Defaults, and Worker-Designed IdlePlan Normalization.
 *
 * Presets are starter templates compiled into the same unified IdlePlan shape
 * that the Worker model produces dynamically via `mc_idle({ action: "set_plan", plan })`.
 */
import vm from 'node:vm';
import { AgentError, CODES } from '../errors.js';
import { clampInt } from '../util.js';

export const DEFAULT_IDLE_PRESET = 'survival_chill';

export const DEFAULT_GATHER_BLOCKS = Object.freeze([
  'oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log',
  'coal_ore', 'iron_ore', 'copper_ore',
]);

export const DEFAULT_REFLEX_CONFIG = Object.freeze({
  enabled: true,
  autoRespawn: true,
  respawnSafety: true,
  drowningEscape: true,
  autoEat: true,
  hazardEscape: true,
  underAttackDefense: true,
});

export const SUPPORTED_MODES = Object.freeze(new Set(['off', 'follow', 'guard', 'wander', 'free']));

export const SUPPORTED_ACTIVITIES = Object.freeze(new Set([
  'self_defense',
  'follow_player',
  'collect_drops',
  'collect_furnace',
  'inspect_chest',
  'tend_farm',
  'auto_sleep',
  'night_safety',
  'gather_nearby',
  'explore',
  'look_around',
  'wander',
  'script',
  'custom_tool',
]));

export const SUPPORTED_ACTIONS = Object.freeze(new Set([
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
  'set_plan',
  'save_plan',
  'list_plans',
  'load_plan',
  'delete_plan',
  'plan_context',
  'behaviors',
  'reflexes',
]));

export const IDLE_PRESETS = Object.freeze({
  survival_chill: Object.freeze({
    id: 'survival_chill',
    title: '悠闲生存（随便干点什么）',
    description: '围绕营地/当前位置轮换做安全小活：捡掉落、收熔炉成品、天黑找床睡觉、遇怪自卫、偶尔转头观察。',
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
    title: '营地管家（守家收炉维护农田）',
    description: '固定守在营地附近：收熔炉成品、维护农田、捡掉落物、清点附近箱子记入 ChestMemory、守家防怪、天黑睡觉。',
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
      activities: ['self_defense', 'collect_drops', 'collect_furnace', 'tend_farm', 'inspect_chest', 'auto_sleep', 'look_around', 'wander'],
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
    title: '好奇漫游（四周探索）',
    description: '在较大安全半径内定向探索周边地形、观察生物和玩家、顺手捡掉落物与查看未记录箱子、遇危险自动规避。',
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
      activities: ['self_defense', 'collect_drops', 'inspect_chest', 'explore', 'wander', 'look_around'],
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

/**
 * Normalize a Worker-designed (or preset-derived) IdlePlan into a validated,
 * deterministic structure consumed by IdleController v2.
 */
export function normalizeIdlePlan(rawPlan, { source = 'worker' } = {}) {
  if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
    throw new AgentError(CODES.INVALID_ARGS, 'idle plan must be an object with an activities array');
  }
  const rawActivities = Array.isArray(rawPlan.activities) ? rawPlan.activities : [];
  if (!rawActivities.length) {
    throw new AgentError(CODES.INVALID_ARGS, 'idle plan requires at least one activity in plan.activities');
  }

  const activities = [];
  for (const item of rawActivities) {
    const entry = typeof item === 'string' ? { behavior: item } : item;
    if (!entry || typeof entry !== 'object') {
      throw new AgentError(CODES.INVALID_ARGS, 'each idle plan activity must be a behavior string or { behavior, weight?, cooldownMs?, params? }');
    }
    const behavior = String(entry.behavior || entry.id || entry.activity || '').trim().toLowerCase();
    if (!SUPPORTED_ACTIVITIES.has(behavior)) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown idle behavior "${behavior}". Supported: ${[...SUPPORTED_ACTIVITIES].join(', ')}`);
    }
    const weight = entry.weight !== undefined ? Math.max(1, Math.min(10, Number(entry.weight) || 1)) : 1;
    const cooldownMs = entry.cooldownMs !== undefined ? clampInt(entry.cooldownMs, 1000, 600000, 10000) : null;
    const params = entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params)
      ? { ...entry.params }
      : {};
    // Validate inline ad-hoc script/sequence definitions upfront so syntax errors fail fast
    if (behavior === 'script') {
      const code = typeof params.code === 'string' ? params.code : (typeof entry.code === 'string' ? entry.code : '');
      const steps = Array.isArray(params.steps) ? params.steps : (Array.isArray(entry.steps) ? entry.steps : null);
      if (!code.trim() && (!steps || !steps.length)) {
        throw new AgentError(CODES.INVALID_ARGS, 'idle behavior "script" requires params.code (JS async body) or params.steps (sequence array)');
      }
      if (code.trim()) {
        if (code.length > 32768) {
          throw new AgentError(CODES.INVALID_ARGS, 'idle script code exceeds 32KB limit');
        }
        try {
          // Syntax preflight only (not executed here)
          new vm.Script(`(async () => {\n${code}\n})`);
        } catch (err) {
          throw new AgentError(CODES.INVALID_ARGS, `Idle script syntax error: ${err.message}`);
        }
        params.code = code;
      }
      if (steps?.length) params.steps = steps;
      if (entry.name && !params.name) params.name = String(entry.name);
      if (entry.saveAs && !params.saveAs) params.saveAs = String(entry.saveAs);
      if (entry.persist !== undefined && params.persist === undefined) params.persist = Boolean(entry.persist);
    }
    activities.push({
      behavior,
      weight,
      ...(cooldownMs !== null ? { cooldownMs } : {}),
      params,
    });
  }

  const rawAnchor = rawPlan.anchor && typeof rawPlan.anchor === 'object' ? rawPlan.anchor : {};
  const anchorType = String(rawAnchor.type || 'home_or_current').trim().toLowerCase();
  const anchor = {
    type: ['home', 'current', 'home_or_current', 'player', 'position'].includes(anchorType) ? anchorType : 'home_or_current',
    homeWaypoint: rawAnchor.homeWaypoint ? String(rawAnchor.homeWaypoint).trim() : null,
    target: rawAnchor.target ? String(rawAnchor.target).trim() : null,
    radius: rawAnchor.radius !== undefined ? clampInt(rawAnchor.radius, 2, 64, 20) : null,
    preferSurface: rawAnchor.preferSurface !== undefined ? Boolean(rawAnchor.preferSurface) : null,
    position: rawAnchor.position && Number.isFinite(Number(rawAnchor.position.x)) && Number.isFinite(Number(rawAnchor.position.z))
      ? { x: Math.round(Number(rawAnchor.position.x)), y: Math.round(Number(rawAnchor.position.y ?? 64)), z: Math.round(Number(rawAnchor.position.z)) }
      : null,
  };

  const rawReplan = rawPlan.replanWhen && typeof rawPlan.replanWhen === 'object' ? rawPlan.replanWhen : {};
  const replanWhen = {
    inventoryFreeSlotsLte: rawReplan.inventoryFreeSlotsLte !== undefined
      ? clampInt(rawReplan.inventoryFreeSlotsLte, 0, 35, 3)
      : 3,
    maxDurationMs: rawReplan.maxDurationMs !== undefined
      ? clampInt(rawReplan.maxDurationMs, 60000, 7200000, 1800000)
      : 1800000,
    maxNoopTicks: rawReplan.maxNoopTicks !== undefined
      ? clampInt(rawReplan.maxNoopTicks, 3, 120, 12)
      : 12,
  };

  return {
    id: rawPlan.id ? String(rawPlan.id) : `idle-plan-${Date.now().toString(36)}`,
    ...(rawPlan.name ? { name: String(rawPlan.name).trim() } : {}),
    source,
    summary: String(rawPlan.summary || rawPlan.goal || 'Dynamic idle plan').trim().slice(0, 200),
    createdAt: new Date().toISOString(),
    anchor,
    activities,
    replanWhen,
  };
}

export function buildPlanFromPreset(presetId) {
  const preset = IDLE_PRESETS[presetId];
  if (!preset) return null;
  return normalizeIdlePlan({
    id: `preset:${preset.id}`,
    summary: preset.title,
    anchor: {
      type: preset.config.mode === 'follow' || preset.config.mode === 'guard' ? 'player' : 'home_or_current',
      radius: preset.config.radius,
      preferSurface: Boolean(preset.config.preferSurface),
    },
    activities: preset.config.activities.map((behavior) => ({ behavior, weight: 1 })),
    replanWhen: {
      inventoryFreeSlotsLte: 0, // Static presets do not auto-trigger Worker replan unless configured
      maxDurationMs: 7200000,
      maxNoopTicks: 120,
    },
  }, { source: 'preset' });
}
