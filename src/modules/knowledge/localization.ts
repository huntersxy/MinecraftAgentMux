/**
 * Unified Item / Block / Entity Localization & Description Resolver (zh_CN + metadata).
 *
 * Combines:
 *  1. Dynamic server-exported translations (`zhName`, `description`) from `compat-mod`
 *     (extracted directly from every installed mod JAR's `assets/<ns>/lang/zh_cn.json`).
 *  2. Built-in vanilla Minecraft 1.21.1 Chinese dictionary + compositional rules
 *     (wood types, tool/armor tiers, 16 dye colors, ores, workstations, foods, mobs).
 *
 * Used across Mineflayer/HeadlessMC observations, inventory summaries, WebUI tooltips,
 * and 3D viewport HUD labels so both AI agents and human observers instantly understand
 * vanilla and modded items/blocks/entities.
 */
import { foodScore, isHostileEntityName, normalizeItemName } from './items/data.ts';

export interface LocalizationRecord {
  zhName: string | null;
  description: string | null;
  displayName: string | null;
}

export type LocalizationSource = ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>;

export interface DynamicLocalizationInput {
  items?: LocalizationSource | null;
  blocks?: LocalizationSource | null;
  entities?: LocalizationSource | null;
}

export interface DescriptionOptions {
  displayName?: string | null;
}

export interface DescriptionResult {
  zhName: string | null;
  displayName?: string | null;
  description: string | null;
}

interface DynamicLocalizationState {
  items: Map<string, LocalizationRecord>;
  blocks: Map<string, LocalizationRecord>;
  entities: Map<string, LocalizationRecord>;
}

const DYNAMIC_LOC: DynamicLocalizationState = {
  items: new Map<string, LocalizationRecord>(),
  blocks: new Map<string, LocalizationRecord>(),
  entities: new Map<string, LocalizationRecord>(),
};

function readField(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' && typeof value !== 'function') return undefined;
  const result: unknown = Reflect.get(value, key);
  return result;
}

function isReadonlyMap(value: unknown): value is ReadonlyMap<string, unknown> {
  return value instanceof Map;
}

function stringifyObject(value: object): string {
  const toStringValue: unknown = Reflect.get(value, 'toString');
  if (typeof toStringValue === 'function') {
    const text: unknown = toStringValue.call(value);
    if (typeof text === 'string') return text;
  }
  return Object.prototype.toString.call(value);
}

function textOf(value: unknown): string {
  if (!value) return '';
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    case 'symbol':
      return value.toString();
    case 'object':
    case 'function':
      return stringifyObject(value);
    default:
      return '';
  }
}

function optionalText(value: unknown): string | null {
  const text = textOf(value);
  if (text) return text;
  return null;
}

function ingest(target: Map<string, LocalizationRecord>, src: unknown): void {
  if (!src) return;
  let entries: Iterable<readonly [string, unknown]>;
  if (isReadonlyMap(src)) {
    entries = src.entries();
  } else if (typeof src === 'object' || typeof src === 'function') {
    entries = Object.entries(src);
  } else {
    return;
  }
  for (const [rawKey, val] of entries) {
    if (!val) continue;
    if (typeof val !== 'object' && typeof val !== 'function') continue;
    const key = normalizeItemName(rawKey);
    if (!key) continue;
    const rec: LocalizationRecord = {
      zhName: optionalText(readField(val, 'zhName')),
      description: optionalText(readField(val, 'description')),
      displayName: optionalText(readField(val, 'displayName')),
    };
    if (!rec.zhName && !rec.description) continue;
    target.set(key, rec);
    const colon = key.indexOf(':');
    if (colon >= 0) {
      const short = key.slice(colon + 1);
      if (short && !target.has(short)) target.set(short, rec);
    }
  }
}

export function setDynamicLocalization({ items = null, blocks = null, entities = null }: DynamicLocalizationInput = {}): void {
  DYNAMIC_LOC.items.clear();
  DYNAMIC_LOC.blocks.clear();
  DYNAMIC_LOC.entities.clear();
  ingest(DYNAMIC_LOC.items, items);
  ingest(DYNAMIC_LOC.blocks, blocks);
  ingest(DYNAMIC_LOC.entities, entities);
}

export function clearDynamicLocalization(): void {
  DYNAMIC_LOC.items.clear();
  DYNAMIC_LOC.blocks.clear();
  DYNAMIC_LOC.entities.clear();
}

const WOOD_ZH: Readonly<Record<string, string>> = {
  oak: '橡木',
  spruce: '云杉木',
  birch: '白桦木',
  jungle: '丛林木',
  acacia: '金合欢木',
  dark_oak: '深色橡木',
  mangrove: '红树木',
  cherry: '樱花木',
  bamboo: '竹',
  crimson: '绯红',
  warped: '诡异',
  // Common modded woods (fallback if compat-mod lang missing)
  mahogany: '红木',
  fir: '冷杉木',
  pine: '松木',
  maple: '枫木',
  redwood: '红杉木',
  palm: '棕榈木',
  willow: '柳木',
  jacaranda: '蓝花楹木',
  archwood: '至高木',
  twilight_oak: '暮色橡木',
};

const TIER_ZH: Readonly<Record<string, string>> = {
  wooden: '木',
  stone: '石',
  iron: '铁',
  golden: '金',
  diamond: '钻石',
  netherite: '下界合金',
  leather: '皮革',
  chainmail: '锁链',
  turtle: '海龟',
  copper: '铜',
};

const COLOR_ZH: Readonly<Record<string, string>> = {
  white: '白色', orange: '橙色', magenta: '品红色', light_blue: '淡蓝色',
  yellow: '黄色', lime: '黄绿色', pink: '粉红色', gray: '灰色',
  light_gray: '淡灰色', cyan: '青色', purple: '紫色', blue: '蓝色',
  brown: '棕色', green: '绿色', red: '红色', black: '黑色',
};

const EXACT_ZH: Readonly<Record<string, string>> = {
  // Basics & terrain
  air: '空气',
  stone: '石头',
  cobblestone: '圆石',
  mossy_cobblestone: '苔石',
  smooth_stone: '平滑石头',
  deepslate: '深板岩',
  cobbled_deepslate: '深板岩圆石',
  granite: '花岗岩',
  diorite: '闪长岩',
  andesite: '安山岩',
  tuff: '凝灰岩',
  calcite: '方解石',
  dirt: '泥土',
  coarse_dirt: '砂土',
  grass_block: '草方块',
  podzol: '灰化土',
  mycelium: '菌丝体',
  farmland: '耕地',
  dirt_path: '土径',
  mud: '泥巴',
  clay: '黏土块',
  clay_ball: '黏土球',
  sand: '沙子',
  red_sand: '红沙',
  sandstone: '砂岩',
  gravel: '沙砾',
  flint: '燧石',
  obsidian: '黑曜石',
  crying_obsidian: '哭泣的黑曜石',
  bedrock: '基岩',
  water: '水',
  lava: '熔岩',
  ice: '冰',
  packed_ice: '浮冰',
  blue_ice: '蓝冰',
  snow: '雪',
  snow_block: '雪块',
  netherrack: '下界岩',
  soul_sand: '灵魂沙',
  soul_soil: '灵魂土',
  basalt: '玄武岩',
  blackstone: '黑石',
  glowstone: '荧石',
  glowstone_dust: '荧石粉',
  end_stone: '末地石',
  glass: '玻璃',
  glass_pane: '玻璃板',
  bricks: '红砖块',
  brick: '红砖',
  stone_bricks: '石砖',
  // Ores & minerals
  coal: '煤炭',
  charcoal: '木炭',
  coal_ore: '煤矿石',
  deepslate_coal_ore: '深层煤矿石',
  coal_block: '煤炭块',
  raw_iron: '粗铁',
  iron_ore: '铁矿石',
  deepslate_iron_ore: '深层铁矿石',
  iron_ingot: '铁锭',
  iron_nugget: '铁粒',
  iron_block: '铁块',
  raw_copper: '粗铜',
  copper_ore: '铜矿石',
  deepslate_copper_ore: '深层铜矿石',
  copper_ingot: '铜锭',
  copper_block: '铜块',
  raw_gold: '粗金',
  gold_ore: '金矿石',
  deepslate_gold_ore: '深层金矿石',
  nether_gold_ore: '下界金矿石',
  gold_ingot: '金锭',
  gold_nugget: '金粒',
  gold_block: '金块',
  diamond: '钻石',
  diamond_ore: '钻石矿石',
  deepslate_diamond_ore: '深层钻石矿石',
  diamond_block: '钻石块',
  emerald: '绿宝石',
  emerald_ore: '绿宝石矿石',
  deepslate_emerald_ore: '深层绿宝石矿石',
  emerald_block: '绿宝石块',
  redstone: '红石粉',
  redstone_ore: '红石矿石',
  deepslate_redstone_ore: '深层红石矿石',
  redstone_block: '红石块',
  lapis_lazuli: '青金石',
  lapis_ore: '青金石矿石',
  deepslate_lapis_ore: '深层青金石矿石',
  lapis_block: '青金石块',
  quartz: '下界石英',
  nether_quartz_ore: '下界石英矿石',
  ancient_debris: '远古残骸',
  netherite_scrap: '下界合金碎片',
  netherite_ingot: '下界合金锭',
  // Workstations, storage & lighting
  stick: '木棍',
  crafting_table: '工作台',
  furnace: '熔炉',
  blast_furnace: '高炉',
  smoker: '烟熏炉',
  chest: '箱子',
  trapped_chest: '陷阱箱',
  ender_chest: '末影箱',
  barrel: '木桶',
  shulker_box: '潜影盒',
  anvil: '铁砧',
  enchanting_table: '附魔台',
  brewing_stand: '酿造台',
  grindstone: '砂轮',
  smithing_table: '锻造台',
  stonecutter: '切石机',
  cartography_table: '制图台',
  loom: '织布机',
  bookshelf: '书架',
  torch: '火把',
  soul_torch: '灵魂火把',
  lantern: '灯笼',
  soul_lantern: '灵魂灯笼',
  campfire: '营火',
  ladder: '梯子',
  // Gear & combat
  shield: '盾牌',
  bow: '弓',
  crossbow: '弩',
  arrow: '箭',
  trident: '三叉戟',
  mace: '重锤',
  bucket: '铁桶',
  water_bucket: '水桶',
  lava_bucket: '熔岩桶',
  flint_and_steel: '打火石',
  shears: '剪刀',
  fishing_rod: '钓鱼竿',
  compass: '指南针',
  clock: '时钟',
  map: '地图',
  lead: '拴绳',
  spyglass: '望远镜',
  elytra: '鞘翅',
  totem_of_undying: '不死图腾',
  ender_pearl: '末影珍珠',
  blaze_rod: '烈焰棒',
  blaze_powder: '烈焰粉',
  gunpowder: '火药',
  string: '线',
  feather: '羽毛',
  leather: '皮革',
  bone: '骨头',
  bone_meal: '骨粉',
  slime_ball: '黏液球',
  spider_eye: '蜘蛛眼',
  paper: '纸',
  book: '书',
  sugar: '糖',
  wheat_seeds: '小麦种子',
  wheat: '小麦',
  hay_block: '干草块',
  sugar_cane: '甘蔗',
  cactus: '仙人掌',
  pumpkin: '南瓜',
  melon: '西瓜',
  // Foods
  apple: '苹果',
  golden_apple: '金苹果',
  enchanted_golden_apple: '附魔金苹果',
  bread: '面包',
  beef: '生牛肉',
  cooked_beef: '牛排',
  porkchop: '生猪排',
  cooked_porkchop: '熟猪排',
  mutton: '生羊肉',
  cooked_mutton: '熟羊肉',
  chicken: '生鸡肉',
  cooked_chicken: '熟鸡肉',
  rabbit: '生兔肉',
  cooked_rabbit: '熟兔肉',
  cod: '生鳕鱼',
  cooked_cod: '熟鳕鱼',
  salmon: '生鲑鱼',
  cooked_salmon: '熟鲑鱼',
  carrot: '胡萝卜',
  golden_carrot: '金胡萝卜',
  potato: '马铃薯',
  baked_potato: '烤马铃薯',
  beetroot: '甜菜根',
  melon_slice: '西瓜片',
  sweet_berries: '甜浆果',
  glow_berries: '发光浆果',
  cookie: '曲奇',
  pumpkin_pie: '南瓜派',
  mushroom_stew: '蘑菇煲',
  rabbit_stew: '兔肉煲',
  dried_kelp: '干海带',
  dried_kelp_block: '干海带块',
  rotten_flesh: '腐肉',
};

const ENTITY_ZH: Readonly<Record<string, string>> = {
  zombie: '僵尸',
  husk: '尸壳',
  drowned: '溺尸',
  zombie_villager: '僵尸村民',
  skeleton: '骷髅',
  stray: '流浪者',
  bogged: '沼骸',
  creeper: '苦力怕',
  spider: '蜘蛛',
  cave_spider: '洞穴蜘蛛',
  enderman: '末影人',
  witch: '女巫',
  slime: '史莱姆',
  magma_cube: '岩浆怪',
  phantom: '幻翼',
  blaze: '烈焰人',
  ghast: '恶魂',
  hoglin: '疣猪兽',
  zoglin: '僵尸疣猪兽',
  piglin: '猪灵',
  piglin_brute: '猪灵蛮兵',
  zombified_piglin: '僵尸猪灵',
  wither_skeleton: '凋灵骷髅',
  pillager: '掠夺者',
  vindicator: '卫道士',
  evoker: '唤魔者',
  ravager: '劫掠兽',
  vex: '恼鬼',
  guardian: '守卫者',
  elder_guardian: '远古守卫者',
  shulker: '潜影贝',
  silverfish: '蠹虫',
  endermite: '末影螨',
  warden: '监守者',
  breeze: '旋风人',
  wither: '凋灵',
  ender_dragon: '末影龙',
  cow: '牛',
  pig: '猪',
  sheep: '绵羊',
  chicken: '鸡',
  rabbit: '兔子',
  horse: '马',
  donkey: '驴',
  wolf: '狼',
  cat: '猫',
  fox: '狐狸',
  bee: '蜜蜂',
  villager: '村民',
  iron_golem: '铁傀儡',
  wandering_trader: '流浪商人',
  squid: '鱿鱼',
  glow_squid: '发光鱿鱼',
  cod: '鳕鱼',
  salmon: '鲑鱼',
  bat: '蝙蝠',
  item: '掉落物',
  arrow: '箭矢',
  experience_orb: '经验球',
};

function ruleTranslateItemOrBlock(name: string): string | null {
  const short = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
  const exact = EXACT_ZH[short];
  if (exact) return exact;

  // Tool / armor composition: <tier>_<part>
  const partMap: Readonly<Record<string, string>> = {
    _pickaxe: '镐', _axe: '斧', _shovel: '锹', _hoe: '锄', _sword: '剑',
    _helmet: '头盔', _chestplate: '胸甲', _leggings: '护腿', _boots: '靴子',
  };
  for (const [suf, zhPart] of Object.entries(partMap)) {
    if (short.endsWith(suf)) {
      const prefix = short.slice(0, -suf.length);
      const tier = TIER_ZH[prefix];
      if (tier) return `${tier}${zhPart}`;
    }
  }

  // Wood composition: [stripped_]<wood>_<kind>
  const stripped = short.startsWith('stripped_');
  const core = stripped ? short.slice('stripped_'.length) : short;
  const woodParts: Readonly<Record<string, string>> = {
    _log: '原木', _wood: '木', _stem: '菌柄', _planks: '木板', _leaves: '树叶',
    _sapling: '树苗', _slab: '台阶', _stairs: '楼梯', _fence: '栅栏',
    _fence_gate: '栅栏门', _door: '门', _trapdoor: '活板门', _boat: '船',
    _sign: '告示牌', _button: '按钮', _pressure_plate: '压力板',
  };
  for (const [suf, zhPart] of Object.entries(woodParts)) {
    if (core.endsWith(suf)) {
      const w = core.slice(0, -suf.length);
      const wood = WOOD_ZH[w];
      if (wood) {
        const base = wood.endsWith('木') && zhPart.startsWith('木')
          ? `${wood}${zhPart.slice(1)}`
          : `${wood}${zhPart}`;
        return stripped ? `去皮${base}` : base;
      }
    }
  }

  // Dyed blocks: <color>_<kind>
  const dyeParts: Readonly<Record<string, string>> = {
    _bed: '床', _wool: '羊毛', _carpet: '地毯', _concrete: '混凝土',
    _concrete_powder: '混凝土粉末', _terracotta: '陶瓦', _stained_glass: '染色玻璃',
    _stained_glass_pane: '染色玻璃板', _shulker_box: '潜影盒', _banner: '旗帜',
    _candle: '蜡烛', _dye: '染料',
  };
  for (const [suf, zhPart] of Object.entries(dyeParts)) {
    if (short.endsWith(suf)) {
      const c = short.slice(0, -suf.length);
      const color = COLOR_ZH[c];
      if (color) return `${color}${zhPart}`;
    }
  }
  return null;
}

function synthesizeVanillaItemDesc(name: string): string | null {
  const short = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
  const fs = foodScore(name);
  if (fs > 0) return `食物（营养评分 ${fs}）`;
  if (short.endsWith('_pickaxe')) return '采矿工具（用于高效开采石头、圆石与矿石）';
  if (short.endsWith('_axe')) return '伐木/近战工具（砍伐原木与木质方块，也可破盾）';
  if (short.endsWith('_shovel')) return '挖掘工具（用于快速挖掘泥土、沙子、沙砾与雪）';
  if (short.endsWith('_hoe')) return '农用工具（耕地以及快速采集树叶、干草块等）';
  if (short.endsWith('_sword')) return '近战武器（高攻速近战攻击生物）';
  if (short === 'bow' || short === 'crossbow') return '远程武器（需配合箭使用）';
  if (short === 'arrow' || short.endsWith('_arrow')) return '远程弹药（用于弓或弩射击）';
  if (short.endsWith('_helmet') || short.endsWith('_chestplate') || short.endsWith('_leggings') || short.endsWith('_boots')) {
    return '护甲装备（穿戴后提供防御减伤）';
  }
  if (short.endsWith('_planks')) return '木板（可用于合成木棍、工作台、箱子与木制工具）';
  if (short.endsWith('_log') || short.endsWith('_stem')) return '原木（可合成 4 块木板或烧制木炭）';
  if (short.endsWith('_ore')) return '矿石（可用合适等级的镐采集）';
  if (short.endsWith('_ingot') || short === 'diamond' || short === 'emerald') return '金属/宝石材料（用于锻造高阶工具与护甲）';
  if (short === 'crafting_table') return '工作台（解锁 3×3 合成配方）';
  if (short === 'furnace' || short === 'blast_furnace' || short === 'smoker') return '熔炉（用于烧炼矿石或烹饪食物）';
  if (short === 'chest' || short === 'barrel' || short === 'shulker_box') return '储物容器（存放物品）';
  if (short.endsWith('_bed')) return '床（夜晚跳过黑夜并设置重生点）';
  if (short === 'shield') return '盾牌（装备副手可格挡弓箭与近战伤害）';
  if (short === 'torch' || short === 'lantern' || short === 'soul_torch' || short === 'soul_lantern') return '照明光源（放置可照亮并防止刷怪）';
  if (short === 'water_bucket') return '水桶（灭火、落地水或浇灌农田）';
  if (short === 'bucket') return '铁桶（可盛装水、熔岩或牛奶）';
  if (short === 'cobblestone' || short === 'cobbled_deepslate') return '圆石（用于合成石制工具、熔炉与建筑）';
  if (short === 'stick') return '基础材料（合成工具柄、火把与栅栏）';
  return null;
}

export function describeItem(rawName: unknown, { displayName = null }: DescriptionOptions = {}): DescriptionResult {
  const name = normalizeItemName(rawName);
  if (!name) return { zhName: null, description: null };
  const dyn = DYNAMIC_LOC.items.get(name) ?? DYNAMIC_LOC.blocks.get(name);
  let zhName: string | null = null;
  const dynamicZhName = dyn?.zhName ?? null;
  if (dynamicZhName) zhName = dynamicZhName;
  else zhName = ruleTranslateItemOrBlock(name);
  let description: string | null = null;
  const dynamicDescription = dyn?.description ?? null;
  if (dynamicDescription) description = dynamicDescription;
  else description = synthesizeVanillaItemDesc(name);
  let resolvedDisplayName: string | null = null;
  if (displayName) resolvedDisplayName = displayName;
  else if (dyn?.displayName) resolvedDisplayName = dyn.displayName;
  return {
    zhName,
    displayName: resolvedDisplayName,
    description,
  };
}

export function describeBlock(rawName: unknown, { displayName = null }: DescriptionOptions = {}): DescriptionResult {
  const name = normalizeItemName(rawName);
  if (!name) return { zhName: null, description: null };
  const dyn = DYNAMIC_LOC.blocks.get(name) ?? DYNAMIC_LOC.items.get(name);
  let zhName: string | null = null;
  const dynamicZhName = dyn?.zhName ?? null;
  if (dynamicZhName) zhName = dynamicZhName;
  else zhName = ruleTranslateItemOrBlock(name);
  let description: string | null = null;
  const dynamicDescription = dyn?.description ?? null;
  if (dynamicDescription) description = dynamicDescription;
  else description = synthesizeVanillaItemDesc(name);
  let resolvedDisplayName: string | null = null;
  if (displayName) resolvedDisplayName = displayName;
  else if (dyn?.displayName) resolvedDisplayName = dyn.displayName;
  return {
    zhName,
    displayName: resolvedDisplayName,
    description,
  };
}

export function describeEntity(rawName: unknown, { displayName = null }: DescriptionOptions = {}): DescriptionResult {
  const name = normalizeItemName(rawName);
  if (!name) return { zhName: null, description: null };
  const dyn = DYNAMIC_LOC.entities.get(name);
  const short = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
  let zhName: string | null = null;
  const dynamicZhName = dyn?.zhName ?? null;
  if (dynamicZhName) zhName = dynamicZhName;
  else {
    const staticZhName = ENTITY_ZH[short];
    if (staticZhName) zhName = staticZhName;
  }
  let description: string | null = null;
  const dynamicDescription = dyn?.description ?? null;
  if (dynamicDescription) description = dynamicDescription;
  else if (isHostileEntityName(name)) description = '敌对生物';
  let resolvedDisplayName: string | null = null;
  if (displayName) resolvedDisplayName = displayName;
  else if (dyn?.displayName) resolvedDisplayName = dyn.displayName;
  return {
    zhName,
    displayName: resolvedDisplayName,
    description,
  };
}
