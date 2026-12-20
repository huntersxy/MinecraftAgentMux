/**
 * Shared, registry-aware block classification helpers.
 *
 * Centralizes air, liquid, hazard, unbreakable, replaceable, openable, crop,
 * building-block, and structure-block predicates so navigation, perception,
 * idle autonomy, building, and rendering share one consistent, general model
 * without per-mod or per-case hardcoding.
 */

export const AIR_BLOCK_NAMES = Object.freeze(new Set(['air', 'cave_air', 'void_air']));
export const LAVA_BLOCK_NAMES = Object.freeze(new Set(['lava', 'flowing_lava']));
export const WATER_BLOCK_NAMES = Object.freeze(new Set(['water', 'flowing_water', 'bubble_column']));
export const LIQUID_BLOCK_NAMES = Object.freeze(new Set([...LAVA_BLOCK_NAMES, ...WATER_BLOCK_NAMES]));

export const HAZARD_BLOCK_NAMES = Object.freeze(new Set([
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'campfire',
  'soul_campfire',
  'cactus',
  'magma_block',
  'sweet_berry_bush',
  'powder_snow',
  'pointed_dripstone',
  'wither_rose',
  'cobweb',
  'tnt',
]));

export const UNBREAKABLE_BLOCK_NAMES = Object.freeze(new Set([
  'bedrock',
  'barrier',
  'command_block',
  'chain_command_block',
  'repeating_command_block',
  'structure_block',
  'structure_void',
  'jigsaw',
  'light',
  'end_portal',
  'end_portal_frame',
  'end_gateway',
  'nether_portal',
  'reinforced_deepslate',
]));

const FALLING_BLOCK_RE = /(?:^|:)(?:sand|red_sand|gravel|suspicious_sand|suspicious_gravel|anvil|chipped_anvil|damaged_anvil|dragon_egg|pointed_dripstone|.+_concrete_powder)$/;
const OPENABLE_NAME_RE = /(?:_door|_trapdoor|_fence_gate)$/;
const STRUCTURE_NAME_RE = /(?:_planks|_door|_trapdoor|_fence|_fence_gate|_stairs|_slab|_wall|_button|_pressure_plate|_sign|_hanging_sign|_bed|_wool|_carpet|_banner|_stained_glass|_stained_glass_pane|_terracotta|_concrete|_bricks|_tiles|_lantern|_chest|_shulker_box)$|^(?:glass|glass_pane|tinted_glass|chest|trapped_chest|ender_chest|barrel|furnace|blast_furnace|smoker|crafting_table|cartography_table|fletching_table|smithing_table|loom|stonecutter|grindstone|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|composter|lectern|bookshelf|chiseled_bookshelf|jukebox|note_block|beacon|bell|torch|wall_torch|soul_torch|soul_wall_torch|lantern|soul_lantern|ladder|scaffolding|iron_bars|chain|flower_pot|painting|item_frame|glow_item_frame|armor_stand|hopper|dropper|dispenser|observer|piston|sticky_piston|redstone_lamp|repeater|comparator)$/;
const CONTAINER_WITH_LID_RE = /(?:^|:)(?:(?:trapped_|ender_)?chest|(?:.+_)?shulker_box)$/;
const WORKSTATION_NAME_RE = /(?:^|:)(?:crafting_table|.+_crafting_table|.+_workbench|furnace|blast_furnace|smoker|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|loom|stonecutter|grindstone|cartography_table|fletching_table|smithing_table|composter|lectern|beacon|chest|trapped_chest|ender_chest|barrel|.+_shulker_box|.+_bed)$/;
const BED_NAME_RE = /(?:^|:)(?:.+_)?bed$/;
const LIGHT_SOURCE_NAME_RE = /(?:^|:)(?:torch|wall_torch|soul_torch|soul_wall_torch|lantern|soul_lantern|glowstone|sea_lantern|shroomlight|jack_o_lantern|redstone_lamp|ochre_froglight|verdant_froglight|pearlescent_froglight|end_rod|campfire|soul_campfire|beacon|.+_lantern|.+_torch)$/;
const REPLACEABLE_NAME_RE = /^(?:air|cave_air|void_air|water|flowing_water|lava|flowing_lava|snow|short_grass|tall_grass|grass|fern|large_fern|dead_bush|vine|seagrass|tall_seagrass|kelp|kelp_plant|glow_lichen|hanging_roots|crimson_roots|warped_roots|nether_sprouts|fire|soul_fire|structure_void|light)$/;
const CROP_NAME_RE = /(?:^|:)(?:wheat|carrots|potatoes|beetroots|nether_wart|torchflower_crop|pitcher_crop|melon_stem|pumpkin_stem|sweet_berry_bush|cocoa|.+_crop)$/;
const HAZARD_TOKEN_RE = /(?:^|_)(?:lava|fire|campfire|cactus|magma|berry_bush|powder_snow|dripstone|wither_rose|thorn|thorns|bramble|spike|spikes|barbed|acid|poison|venom|toxic)(?:$|_)/;

/**
 * Normalize a block or item ID by lowercasing and stripping only the default
 * `minecraft:` namespace, preserving third-party mod namespaces (`modid:name`).
 */
export function stripMinecraftNamespace(name) {
  return String(name || '').trim().toLowerCase().replace(/^minecraft:/, '');
}

/**
 * Extract the path segment (after `:`) for generic suffix/token matching while
 * keeping `stripMinecraftNamespace` for identity comparisons.
 */
export function blockPathName(name) {
  const norm = stripMinecraftNamespace(name);
  const idx = norm.indexOf(':');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function blockNameOf(blockOrName) {
  if (!blockOrName) return '';
  if (typeof blockOrName === 'string') return stripMinecraftNamespace(blockOrName);
  return stripMinecraftNamespace(blockOrName.name ?? blockOrName.block ?? blockOrName.type ?? '');
}

export function isAirBlockName(blockOrName) {
  if (blockOrName && typeof blockOrName === 'object' && blockOrName.isAir === true) return true;
  const name = blockNameOf(blockOrName);
  return !name || AIR_BLOCK_NAMES.has(name);
}

export function isLavaBlockName(blockOrName) {
  return LAVA_BLOCK_NAMES.has(blockNameOf(blockOrName));
}

export function isWaterBlockName(blockOrName) {
  return WATER_BLOCK_NAMES.has(blockNameOf(blockOrName));
}

export function isLiquidBlockName(blockOrName) {
  return LIQUID_BLOCK_NAMES.has(blockNameOf(blockOrName));
}

/**
 * Determine whether a block is an environmental hazard.
 * Avoids naive `.includes()` false positives (e.g. `fire_coral`, `lavastone`).
 */
export function isHazardBlockName(blockOrName, { includeWater = false, includeTnt = false } = {}) {
  const name = blockNameOf(blockOrName);
  if (!name) return false;
  if (includeWater && WATER_BLOCK_NAMES.has(name)) return true;
  if (name === 'tnt') return !!includeTnt;
  if (HAZARD_BLOCK_NAMES.has(name)) return true;
  const path = blockPathName(name);
  if (HAZARD_BLOCK_NAMES.has(path)) return true;
  // Avoid false positives on decorative/mineral blocks like fire_coral, magma_cream, etc.
  if (/(?:coral|ore|brick|bricks|plank|planks|slab|stairs|wall|lamp|lantern|glass|carpet|banner|wool|bed|door|sign|glazed|terracotta|concrete)$/.test(path)) {
    return false;
  }
  return HAZARD_TOKEN_RE.test(path);
}

export function isUnbreakableBlock(blockOrName) {
  if (!blockOrName) return false;
  if (typeof blockOrName === 'object') {
    if (typeof blockOrName.hardness === 'number' && blockOrName.hardness < 0) return true;
  }
  const name = blockNameOf(blockOrName);
  return UNBREAKABLE_BLOCK_NAMES.has(name) || UNBREAKABLE_BLOCK_NAMES.has(blockPathName(name));
}

export function isFallingBlockName(blockOrName) {
  const name = blockNameOf(blockOrName);
  return !!name && FALLING_BLOCK_RE.test(name);
}

export function isOpenableBlock(blockOrName) {
  if (!blockOrName) return false;
  if (typeof blockOrName === 'object' && blockOrName.properties && blockOrName.properties.open !== undefined) {
    return true;
  }
  const path = blockPathName(blockNameOf(blockOrName));
  return OPENABLE_NAME_RE.test(path);
}

export function isCropBlock(blockOrName) {
  if (!blockOrName) return false;
  const name = blockNameOf(blockOrName);
  if (typeof blockOrName === 'object' && blockOrName.properties && blockOrName.properties.age !== undefined) {
    // Exclude fire / kelp / ice / non-crop aged blocks where possible, keep all aged flora/crops
    if (!isHazardBlockName(name) && !isLiquidBlockName(name) && !/(?:^|_)(?:fire|frosted_ice|tnt|sculk|chorus|bamboo|cactus|sugar_cane)(?:$|_)/.test(blockPathName(name))) {
      return true;
    }
  }
  return CROP_NAME_RE.test(name);
}

export function isReplaceableBlock(blockOrName) {
  if (!blockOrName) return true;
  if (typeof blockOrName === 'object') {
    if (blockOrName.isAir === true || blockOrName.replaceable === true) return true;
    if (blockOrName.boundingBox === 'empty' && !isOpenableBlock(blockOrName)) {
      const n = blockNameOf(blockOrName);
      if (n && !n.includes('torch') && !n.includes('sign') && !n.includes('button') && !n.includes('pressure_plate') && !n.includes('rail')) {
        return true;
      }
    }
  }
  const path = blockPathName(blockNameOf(blockOrName));
  return !path || REPLACEABLE_NAME_RE.test(path);
}

export function isContainerWithLid(blockOrName) {
  const name = blockNameOf(blockOrName);
  return !!name && CONTAINER_WITH_LID_RE.test(name);
}

export function isWorkstationBlockName(blockOrName) {
  const name = blockNameOf(blockOrName);
  return !!name && WORKSTATION_NAME_RE.test(name);
}

export function isBedBlockName(blockOrName) {
  const name = blockNameOf(blockOrName);
  return !!name && BED_NAME_RE.test(name);
}

export function isLightSourceBlockName(blockOrName) {
  const name = blockNameOf(blockOrName);
  return !!name && LIGHT_SOURCE_NAME_RE.test(name);
}

export function isStructureBlockName(blockOrName, { extraPatterns = [] } = {}) {
  const name = blockNameOf(blockOrName);
  if (!name) return false;
  const path = blockPathName(name);
  if (STRUCTURE_NAME_RE.test(path)) return true;
  if (typeof blockOrName === 'object') {
    if (blockOrName.isBlockEntity || blockOrName.blockEntity) return true;
    if (isOpenableBlock(blockOrName)) return true;
  }
  for (const pat of extraPatterns || []) {
    if (!pat) continue;
    if (pat instanceof RegExp && (pat.test(name) || pat.test(path))) return true;
    if (typeof pat === 'string' && (name === pat || path === pat)) return true;
  }
  return false;
}

/**
 * Determine whether an inventory item is a safe, solid full-cube building block
 * suitable for scaffolding or emergency cover (works for both vanilla and modded blocks).
 */
export function isSafeBuildingBlockItem(item, registry = null) {
  const name = blockNameOf(item);
  if (!name) return false;
  if (isAirBlockName(name) || isLiquidBlockName(name) || isHazardBlockName(name, { includeTnt: true }) || isFallingBlockName(name) || isUnbreakableBlock(name)) {
    return false;
  }
  const path = blockPathName(name);
  if (/(?:_door|_trapdoor|_fence|_fence_gate|_slab|_stairs|_wall|_button|_pressure_plate|_sign|_bed|_carpet|_pane|_bars|_torch|_lantern|_sapling|_leaves|_flower|_seed|_seeds|_chest|_shulker_box|_ore|glass|ice|spawner|tnt|hopper|piston)$/.test(path)) {
    return false;
  }
  const blockDef = registry?.blocksByName?.[name] || registry?.blocksByName?.[path] || null;
  if (blockDef) {
    return blockDef.boundingBox === 'block' && blockDef.diggable !== false && (blockDef.hardness === undefined || blockDef.hardness >= 0);
  }
  // Fallback when registry is unavailable: recognize common solid terrain/building suffixes
  return /^(?:dirt|coarse_dirt|rooted_dirt|cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff|netherrack|blackstone|basalt|end_stone|sandstone|red_sandstone|terracotta|clay|mud|packed_mud|bricks|stone_bricks|deepslate_bricks)$/.test(path)
    || /(?:_planks|_bricks|_terracotta|_concrete|_wool|_stone|cobblestone|deepslate)$/.test(path);
}
