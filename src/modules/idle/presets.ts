/**
 * Built-in idle presets, defaults and action/behavior vocabularies.
 *
 * Presets are data-driven starter templates that compile into the same unified
 * `IdlePlan` shape the Worker model designs dynamically. Nothing here reads
 * session state or touches I/O; `listIdlePresets` accepts an optional
 * capability port so callers can mark presets that need unavailable tools.
 */
import type {
  IdleBehaviorId,
  IdleCapabilityPort,
  IdleMode,
  IdlePlanActivity,
  IdlePreset,
  IdlePresetConfig,
  IdlePresetSummary,
} from './types.ts';

export const DEFAULT_IDLE_PRESET = 'survival_chill';

export const DEFAULT_GATHER_BLOCKS: readonly string[] = Object.freeze([
  'oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log',
  'coal_ore', 'iron_ore', 'copper_ore',
]);

export const SUPPORTED_MODES: ReadonlySet<IdleMode> = new Set<IdleMode>([
  'off', 'follow', 'guard', 'wander', 'free',
]);

export const SUPPORTED_ACTIVITIES: ReadonlySet<IdleBehaviorId> = new Set<IdleBehaviorId>([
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
]);

export const SUPPORTED_ACTIONS: ReadonlySet<string> = new Set<string>([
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
]);

function presetConfig(config: IdlePresetConfig): IdlePresetConfig {
  return Object.freeze({ ...config, activities: Object.freeze([...config.activities]) });
}

function preset(
  id: string,
  title: string,
  description: string,
  config: IdlePresetConfig,
): IdlePreset {
  return Object.freeze({ id, title, description, config: presetConfig(config) });
}

export const IDLE_PRESETS: Readonly<Record<string, IdlePreset>> = Object.freeze({
  survival_chill: preset(
    'survival_chill',
    '悠闲生存（随便干点什么）',
    '围绕营地/当前位置轮换做安全小活：捡掉落、收熔炉成品、天黑找床睡觉、遇怪自卫、偶尔转头观察。',
    {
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
  ),
  companion: preset(
    'companion',
    '贴身搭子（跟随互动）',
    '自动跟随指定玩家（未指定则跟随最近在线玩家），帮清靠近的怪、顺手捡掉落物、停下时自然地看人/张望。',
    {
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
  ),
  camp_caretaker: preset(
    'camp_caretaker',
    '营地管家（守家收炉维护农田）',
    '固定守在营地附近：收熔炉成品、维护农田、捡掉落物、清点附近箱子记入 ChestMemory、守家防怪、天黑睡觉。',
    {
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
      activities: [
        'self_defense', 'collect_drops', 'collect_furnace', 'tend_farm',
        'inspect_chest', 'auto_sleep', 'look_around', 'wander',
      ],
    },
  ),
  gatherer: preset(
    'gatherer',
    '勤劳采集（顺手囤资源）',
    '空闲时在安全范围内顺手砍树、挖露头煤/铁/铜矿并捡掉落物，背包快满时自动停采并回锚点待命。',
    {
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
  ),
  bodyguard: preset(
    'bodyguard',
    '专职保镖（护主清怪）',
    '自动穿最优护甲和武器，贴身跟随主人/最近玩家，主动迎击靠近的敌对怪（含模组怪物），残血自动吃东西或拉扯。',
    {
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
  ),
  explorer: preset(
    'explorer',
    '好奇漫游（四周探索）',
    '在较大安全半径内定向探索周边地形、观察生物和玩家、顺手捡掉落物与查看未记录箱子、遇危险自动规避。',
    {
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
  ),
  statue_safe: preset(
    'statue_safe',
    '原地保命（挂机不乱走）',
    '原地待命不乱走动，但保持自动进食、自动重生、残血避险和偶尔自然转头张望。',
    {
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
  ),
});

const ACTIVITY_KEYS: ReadonlySet<string> = new Set<string>(SUPPORTED_ACTIVITIES);

export function isIdleBehaviorId(value: unknown): value is IdleBehaviorId {
  return typeof value === 'string' && ACTIVITY_KEYS.has(value);
}

export function isIdleMode(value: unknown): value is IdleMode {
  return typeof value === 'string' && (SUPPORTED_MODES as ReadonlySet<string>).has(value);
}

export function getIdlePreset(presetId: unknown): IdlePreset | null {
  const key = typeof presetId === 'string' ? presetId.trim().toLowerCase() : '';
  if (key === '') return null;
  return Object.prototype.hasOwnProperty.call(IDLE_PRESETS, key) ? IDLE_PRESETS[key] ?? null : null;
}

export function listIdlePresets(capabilities?: IdleCapabilityPort): IdlePresetSummary[] {
  return Object.values(IDLE_PRESETS).map((item) => {
    const unavailable = capabilities
      ? item.config.activities.filter((behavior) => !capabilities.hasBehavior(behavior))
      : [];
    return {
      id: item.id,
      title: item.title,
      description: item.description,
      mode: item.config.mode,
      radius: item.config.radius,
      activities: [...item.config.activities],
      autoEat: item.config.autoEat,
      autoRespawn: item.config.autoRespawn,
      autoEquip: item.config.autoEquip,
      autoSleep: item.config.autoSleep,
      preferSurface: item.config.preferSurface,
      available: unavailable.length === 0,
      unavailableActivities: unavailable,
    };
  });
}

/** Preset activities compiled to plan activity blocks (preset-plan fallback). */
export function presetPlanActivities(preset: IdlePreset): IdlePlanActivity[] {
  return preset.config.activities.map((behavior) => ({ behavior, weight: 1, params: {} }));
}
