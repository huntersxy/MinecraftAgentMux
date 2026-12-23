/**
 * Dynamic Modded Registry Bridge for Protocol Bots (Mineflayer).
 *
 * Fetches the live NeoForge modded registry snapshot exported by `minecraftagentmux-compat`
 * (blocks with wire stateIds/collision/hardness/harvestTier, items with food/armor/tool metadata,
 * entities, shaped/shapeless crafting recipes, and smelting/blasting/smoking recipes), caches it
 * locally by SHA-256 hash, and hot-injects it into a per-bot cloned `bot.registry` BEFORE
 * Mineflayer's internal plugins (`prismarine-block`, `prismarine-item`, `prismarine-recipe`,
 * `prismarine-physics`, `mineflayer-pathfinder`) initialize.
 *
 * Result: protocol bots natively recognize, walk over, mine, craft, smelt, equip, and eat
 * modded content without mutating global minecraft-data or breaking vanilla sessions.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeItemName } from './smelting-data.js';
import { setDynamicLocalization } from './item-localization.js';

const VANILLA_PICKAXES_BY_TIER = {
  wood: ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'golden_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'],
  stone: ['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'],
  iron: ['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'],
  diamond: ['diamond_pickaxe', 'netherite_pickaxe'],
};
const VANILLA_AXES = ['wooden_axe', 'stone_axe', 'iron_axe', 'golden_axe', 'diamond_axe', 'netherite_axe'];
const VANILLA_SHOVELS = ['wooden_shovel', 'stone_shovel', 'iron_shovel', 'golden_shovel', 'diamond_shovel', 'netherite_shovel'];
const VANILLA_HOES = ['wooden_hoe', 'stone_hoe', 'iron_hoe', 'golden_hoe', 'diamond_hoe', 'netherite_hoe'];

const MAX_RECIPE_VARIANTS = 64;

function shortNameOf(namespaced) {
  const s = String(namespaced || '');
  const i = s.indexOf(':');
  return i >= 0 ? s.slice(i + 1) : s;
}

function safeJsonRead(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.blocks) && Array.isArray(parsed.items)) {
      return parsed;
    }
  } catch {
    /* ignore corrupt cache */
  }
  return null;
}

function safeJsonWrite(filePath, obj) {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(obj), 'utf8');
  } catch {
    /* best effort */
  }
}

async function fetchJsonWithTimeout(url, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Discover and fetch the modded registry snapshot from a server running `minecraftagentmux-compat`
 * (with SHA-256 disk caching and optional local snapshot file fallback).
 */
export async function fetchModdedRegistry({
  host = '127.0.0.1',
  serverPort = 25565,
  registryPort = null,
  registryUrl = null,
  snapshotFile = null,
  cacheDir = null,
  timeoutMs = 2200,
  logger = null,
} = {}) {
  const regCacheDir = cacheDir ? path.join(cacheDir, 'registries') : null;
  const baseUrls = [];
  if (registryUrl) {
    baseUrls.push(String(registryUrl).replace(/\/+$/, ''));
  } else {
    const ports = new Set();
    if (Number.isInteger(Number(registryPort)) && Number(registryPort) > 0) ports.add(Number(registryPort));
    ports.add(25595);
    ports.add(25596);
    const derived30 = Number(serverPort) + 30;
    if (Number.isInteger(derived30) && derived30 > 0 && derived30 <= 65535) ports.add(derived30);
    ports.add(25585);
    const derived20 = Number(serverPort) + 20;
    if (Number.isInteger(derived20) && derived20 > 0 && derived20 <= 65535) ports.add(derived20);
    for (const p of ports) baseUrls.push(`http://${host}:${p}`);
  }

  for (const base of baseUrls) {
    const summary = await fetchJsonWithTimeout(`${base}/registry/summary`, Math.min(timeoutMs, 1800));
    if (!summary || !summary.ok || !summary.hash) continue;

    const hash = String(summary.hash).replace(/[^a-zA-Z0-9_-]/g, '');
    const cacheFile = regCacheDir ? path.join(regCacheDir, `${hash}.json`) : null;
    if (cacheFile) {
      const cached = safeJsonRead(cacheFile);
      if (cached && cached.hash === summary.hash) {
        logger?.info?.(`loaded modded registry from cache (${hash}, ${cached.counts?.blocks ?? 0} blocks, ${cached.counts?.items ?? 0} items)`);
        return { snapshot: cached, source: 'cache', url: base, hash, fromCache: true };
      }
    }

    const snap = await fetchJsonWithTimeout(`${base}/registry/snapshot`, Math.max(timeoutMs, 12000));
    if (snap && snap.ok && Array.isArray(snap.blocks) && Array.isArray(snap.items)) {
      if (cacheFile) safeJsonWrite(cacheFile, snap);
      logger?.info?.(`fetched modded registry from ${base} (${hash}, ${snap.counts?.blocks ?? snap.blocks.length} blocks, ${snap.counts?.items ?? snap.items.length} items)`);
      return { snapshot: snap, source: 'http', url: base, hash, fromCache: false };
    }
  }

  if (snapshotFile) {
    const localSnap = safeJsonRead(snapshotFile);
    if (localSnap) {
      logger?.info?.(`loaded modded registry from local file ${snapshotFile}`);
      return { snapshot: localSnap, source: 'file', url: snapshotFile, hash: localSnap.hash || 'local', fromCache: true };
    }
  }

  return { snapshot: null, source: null, url: null, hash: null, fromCache: false };
}

/**
 * Clone mutable lookup tables on a single `bot.registry` instance so modded entries
 * never leak into global `minecraft-data` caches shared with vanilla sessions.
 */
function ensureIsolatedRegistryTables(reg) {
  if (!reg || reg._mcAgentIsolated) return;
  reg.blocks = { ...(reg.blocks || {}) };
  reg.blocksByName = { ...(reg.blocksByName || {}) };
  reg.blocksByStateId = { ...(reg.blocksByStateId || {}) };
  reg.blocksArray = Array.isArray(reg.blocksArray) ? [...reg.blocksArray] : [];
  reg.items = { ...(reg.items || {}) };
  reg.itemsByName = { ...(reg.itemsByName || {}) };
  reg.itemsArray = Array.isArray(reg.itemsArray) ? [...reg.itemsArray] : [];
  reg.foods = { ...(reg.foods || {}) };
  reg.foodsByName = { ...(reg.foodsByName || {}) };
  reg.foodsArray = Array.isArray(reg.foodsArray) ? [...reg.foodsArray] : [];
  reg.entities = { ...(reg.entities || {}) };
  reg.entitiesByName = { ...(reg.entitiesByName || {}) };
  reg.entitiesArray = Array.isArray(reg.entitiesArray) ? [...reg.entitiesArray] : [];
  reg.recipes = { ...(reg.recipes || {}) };
  if (reg.blockCollisionShapes) {
    reg.blockCollisionShapes = {
      ...reg.blockCollisionShapes,
      blocks: { ...(reg.blockCollisionShapes.blocks || {}) },
      shapes: { ...(reg.blockCollisionShapes.shapes || {}) },
    };
  }
  reg._mcAgentIsolated = true;
}

function resolveToolIdsByName(reg, names) {
  const out = {};
  for (const n of names) {
    const def = reg.itemsByName?.[n];
    if (def && def.id !== undefined) out[String(def.id)] = true;
  }
  return out;
}

function buildHarvestTools(reg, blockDef, moddedToolsByKind) {
  const mat = blockDef.material || null;
  const tier = blockDef.harvestTier || null;
  if (!tier && !mat) return undefined;
  let tools = {};
  if (mat === 'mineable/pickaxe' || tier) {
    const names = VANILLA_PICKAXES_BY_TIER[tier || 'wood'] || VANILLA_PICKAXES_BY_TIER.wood;
    tools = { ...resolveToolIdsByName(reg, names) };
    for (const tid of moddedToolsByKind.pickaxe || []) tools[String(tid)] = true;
  } else if (mat === 'mineable/axe') {
    tools = { ...resolveToolIdsByName(reg, VANILLA_AXES) };
    for (const tid of moddedToolsByKind.axe || []) tools[String(tid)] = true;
  } else if (mat === 'mineable/shovel') {
    tools = { ...resolveToolIdsByName(reg, VANILLA_SHOVELS) };
    for (const tid of moddedToolsByKind.shovel || []) tools[String(tid)] = true;
  } else if (mat === 'mineable/hoe') {
    tools = { ...resolveToolIdsByName(reg, VANILLA_HOES) };
    for (const tid of moddedToolsByKind.hoe || []) tools[String(tid)] = true;
  }
  return Object.keys(tools).length ? tools : undefined;
}

/**
 * Expand a shaped recipe whose cells contain arrays of alternative item ids into
 * up to MAX_RECIPE_VARIANTS concrete Mineflayer recipe objects (keeping first choice +
 * common alternatives so `bot.recipesFor` & `bot.craft` match reliably).
 */
function expandShapedRecipe(rec) {
  const shape = rec.inShape;
  if (!Array.isArray(shape) || !shape.length) return [];
  // Primary concrete shape using first choice per cell
  const base = shape.map((row) =>
    (Array.isArray(row) ? row : []).map((cell) => (Array.isArray(cell) && cell.length ? cell[0] : null)),
  );
  const variants = [{ inShape: base, result: { id: rec.resultId, count: rec.count || 1 } }];

  // Find the first multi-choice cell to generate a few tag variants (e.g. different planks/ingots)
  let multiPos = null;
  for (let r = 0; r < shape.length && !multiPos; r++) {
    for (let c = 0; c < (shape[r]?.length || 0); c++) {
      if (Array.isArray(shape[r][c]) && shape[r][c].length > 1) {
        multiPos = { r, c, choices: shape[r][c] };
        break;
      }
    }
  }
  if (multiPos) {
    const keySet = new Set(multiPos.choices);
    for (let k = 1; k < multiPos.choices.length && variants.length < MAX_RECIPE_VARIANTS; k++) {
      const altId = multiPos.choices[k];
      const altShape = shape.map((row) =>
        (Array.isArray(row) ? row : []).map((cell) => {
          if (!Array.isArray(cell) || !cell.length) return null;
          // Substitute matching tag slots consistently (e.g. all planks in a recipe use the same alt plank)
          if (cell.length > 1 && cell.includes(altId) && cell.some((x) => keySet.has(x))) return altId;
          return cell[0];
        }),
      );
      variants.push({ inShape: altShape, result: { id: rec.resultId, count: rec.count || 1 } });
    }
  }
  return variants;
}

function expandShapelessRecipe(rec) {
  const ings = rec.ingredients;
  if (!Array.isArray(ings) || !ings.length) return [];
  const base = ings.map((choices) => (Array.isArray(choices) && choices.length ? choices[0] : choices)).filter((x) => x !== null && x !== undefined);
  if (!base.length) return [];
  const variants = [{ ingredients: base, result: { id: rec.resultId, count: rec.count || 1 } }];
  const multiIdx = ings.findIndex((c) => Array.isArray(c) && c.length > 1);
  if (multiIdx >= 0) {
    const choices = ings[multiIdx];
    for (let k = 1; k < choices.length && variants.length < MAX_RECIPE_VARIANTS; k++) {
      const alt = base.slice();
      alt[multiIdx] = choices[k];
      variants.push({ ingredients: alt, result: { id: rec.resultId, count: rec.count || 1 } });
    }
  }
  return variants;
}

// The server loader list and embedded guide pages do not depend on a
// protocol bot. A real client can use them without mutating its registry.
export function serverModInfo(snapshot) {
  return {
    summary: {
      hash: snapshot.hash || null, mods: Array.isArray(snapshot.mods) ? snapshot.mods : [],
      modListComplete: snapshot.modListComplete === true && Array.isArray(snapshot.loadedMods),
      guidesTruncated: snapshot.guidesTruncated === true,
    },
    loadedMods: Array.isArray(snapshot.loadedMods) ? snapshot.loadedMods : [],
    guides: Array.isArray(snapshot.guides) ? snapshot.guides : [],
  };
}

/**
 * Hot-inject a modded registry snapshot into a Mineflayer bot's `bot.registry` instance.
 * Returns structured metadata (`bot._moddedRegistry`) for use by skills, pathfinder, and tools.
 */
export function applyModdedRegistry(bot, snapshot, { source = 'http', url = null, fromCache = false } = {}) {
  const reg = bot?.registry;
  if (!reg || !snapshot || typeof snapshot !== 'object') return null;

  ensureIsolatedRegistryTables(reg);

  const moddedToolsByKind = { pickaxe: [], axe: [], shovel: [], hoe: [], sword: [], shield: [] };
  const foodScores = {};
  const armorMeta = {};
  const toolMeta = {};
  const hostileNames = new Set();
  const shortAliasMap = {};
  const itemsByNameLocal = {};
  const blocksByNameLocal = {};
  const entitiesByNameLocal = {};

  // 1) Inject modded items first so block drops & harvestTools can reference modded item ids
  let itemsInjected = 0;
  for (const raw of snapshot.items || []) {
    const id = Number(raw.id);
    const name = normalizeItemName(raw.name);
    if (!Number.isInteger(id) || id <= 0 || !name) continue;
    const itemDef = {
      id,
      name,
      displayName: raw.displayName || name,
      ...(raw.zhName ? { zhName: raw.zhName } : {}),
      ...(raw.description ? { description: raw.description } : {}),
      stackSize: Number(raw.stackSize) || 64,
      ...(raw.maxDurability ? { maxDurability: Number(raw.maxDurability) } : {}),
    };
    reg.items[id] = itemDef;
    reg.itemsByName[name] = itemDef;
    const short = shortNameOf(name);
    if (short && short !== name && !reg.itemsByName[short]) {
      reg.itemsByName[short] = itemDef;
      shortAliasMap[short] = name;
    }
    reg.itemsArray.push(itemDef);
    itemsByNameLocal[name] = raw;
    itemsInjected++;

    if (raw.food && Number(raw.food.nutrition) > 0) {
      const nutrition = Number(raw.food.nutrition);
      const saturation = Number(raw.food.saturation) || 0;
      const foodDef = {
        id,
        name,
        stackSize: itemDef.stackSize,
        displayName: itemDef.displayName,
        foodPoints: nutrition,
        saturation,
        effectiveQuality: Math.round((nutrition + saturation) * 100) / 100,
      };
      reg.foods[id] = foodDef;
      reg.foodsByName[name] = foodDef;
      if (short && !reg.foodsByName[short]) reg.foodsByName[short] = foodDef;
      reg.foodsArray.push(foodDef);
      const score = Math.max(1, Math.round(nutrition * 1.4 + saturation));
      foodScores[name] = score;
      if (short && !foodScores[short]) foodScores[short] = score;
    }

    if (raw.armor && raw.armor.slot) {
      const score = Math.max(10, Math.round((Number(raw.armor.defense) || 1) * 10 + (Number(raw.armor.toughness) || 0) * 5));
      armorMeta[name] = { slot: raw.armor.slot, defense: Number(raw.armor.defense) || 0, toughness: Number(raw.armor.toughness) || 0, score };
      if (short && !armorMeta[short]) armorMeta[short] = armorMeta[name];
    }

    if (raw.tool && raw.tool.kind) {
      const kind = String(raw.tool.kind);
      if (moddedToolsByKind[kind]) moddedToolsByKind[kind].push(id);
      const speed = Number(raw.tool.speed) || 4;
      const atk = Number(raw.tool.attackBonus) || 0;
      const score = kind === 'sword'
        ? Math.max(15, Math.round(atk * 10 + 15))
        : kind === 'shield'
          ? 100
          : Math.max(15, Math.round(speed * 8 + atk * 4));
      toolMeta[name] = { kind, speed, attackBonus: atk, score };
      if (short && !toolMeta[short]) toolMeta[short] = toolMeta[name];
    }
  }

  // 2) Inject modded blocks (with exact wire stateIds, collision shapes, hardness, harvestTools)
  let blocksInjected = 0;
  let statesInjected = 0;
  for (const raw of snapshot.blocks || []) {
    const id = Number(raw.id);
    const name = normalizeItemName(raw.name);
    const minStateId = Number(raw.minStateId);
    const maxStateId = Number(raw.maxStateId);
    if (!Number.isInteger(id) || id <= 0 || !name || !Number.isInteger(minStateId)) continue;

    const boundingBox = raw.boundingBox === 'empty' ? 'empty' : 'block';
    const harvestTools = buildHarvestTools(reg, raw, moddedToolsByKind);
    const blockDef = {
      id,
      name,
      displayName: raw.displayName || name,
      ...(raw.zhName ? { zhName: raw.zhName } : {}),
      ...(raw.description ? { description: raw.description } : {}),
      hardness: typeof raw.hardness === 'number' ? raw.hardness : 1.5,
      resistance: typeof raw.hardness === 'number' && raw.hardness >= 0 ? raw.hardness * 2 : 6,
      stackSize: 64,
      diggable: raw.diggable !== false,
      material: raw.material || 'default',
      transparent: Boolean(raw.transparent),
      emitLight: 0,
      filterLight: raw.transparent ? 0 : 15,
      defaultState: Number.isInteger(Number(raw.defaultState)) ? Number(raw.defaultState) : minStateId,
      minStateId,
      maxStateId: Number.isInteger(maxStateId) && maxStateId >= minStateId ? maxStateId : minStateId,
      states: [],
      drops: raw.dropItemId ? [Number(raw.dropItemId)] : [],
      boundingBox,
      ...(harvestTools ? { harvestTools } : {}),
    };

    reg.blocks[id] = blockDef;
    reg.blocksByName[name] = blockDef;
    const short = shortNameOf(name);
    if (short && short !== name && !reg.blocksByName[short]) {
      reg.blocksByName[short] = blockDef;
    }
    reg.blocksArray.push(blockDef);
    blocksByNameLocal[name] = raw;

    if (Array.isArray(raw.stateIds) && raw.stateIds.length) {
      for (const sid of raw.stateIds) {
        if (Number.isInteger(sid) && sid > 0) {
          reg.blocksByStateId[sid] = blockDef;
          statesInjected++;
        }
      }
    } else {
      for (let sid = blockDef.minStateId; sid <= blockDef.maxStateId; sid++) {
        reg.blocksByStateId[sid] = blockDef;
        statesInjected++;
      }
    }

    if (reg.blockCollisionShapes?.blocks) {
      const shapeId = boundingBox === 'empty' ? 0 : 1;
      reg.blockCollisionShapes.blocks[name] = shapeId;
      if (short && reg.blockCollisionShapes.blocks[short] === undefined) {
        reg.blockCollisionShapes.blocks[short] = shapeId;
      }
    }
    blocksInjected++;
  }

  // 3) Inject modded entities
  let entitiesInjected = 0;
  for (const raw of snapshot.entities || []) {
    const id = Number(raw.id);
    const name = normalizeItemName(raw.name);
    if (!Number.isInteger(id) || id < 0 || !name) continue;
    const entDef = {
      id,
      internalId: id,
      name,
      displayName: raw.displayName || name,
      ...(raw.zhName ? { zhName: raw.zhName } : {}),
      ...(raw.description ? { description: raw.description } : {}),
      width: Number(raw.width) || 0.6,
      height: Number(raw.height) || 1.8,
      type: raw.hostile ? 'hostile' : raw.category === 'creature' ? 'animal' : 'mob',
      category: raw.category || 'misc',
    };
    reg.entities[id] = entDef;
    reg.entitiesByName[name] = entDef;
    const short = shortNameOf(name);
    if (short && short !== name && !reg.entitiesByName[short]) reg.entitiesByName[short] = entDef;
    reg.entitiesArray.push(entDef);
    entitiesByNameLocal[name] = raw;
    if (raw.hostile || raw.category === 'monster') {
      hostileNames.add(name);
      if (short) hostileNames.add(short);
    }
    entitiesInjected++;
  }

  // 4) Inject modded crafting recipes into bot.registry.recipes[resultId]
  //    AND keep full tag-preserving multi-choice recipes in recipesByResult for craft-planner!
  let craftingRecipesInjected = 0;
  const recipesByResult = {};
  const expandedRecipes = new WeakSet();
  const idToName = (id) => {
    const def = reg.items?.[id];
    return def?.name ? normalizeItemName(def.name) : null;
  };
  for (const rec of snapshot.craftingRecipes || []) {
    const resId = Number(rec.resultId);
    if (!Number.isInteger(resId) || resId <= 0) continue;
    // Machine recipes expose ingredients for discovery, but do not describe
    // a grid. Only vanilla grid shapes can be handed to Mineflayer's crafter.
    if (rec.type === 'shaped' || rec.type === 'shapeless') {
      const variants = rec.type === 'shaped' ? expandShapedRecipe(rec) : expandShapelessRecipe(rec);
      if (!variants.length) continue;
      const existing = Array.isArray(reg.recipes[resId]) ? [...reg.recipes[resId]] : [];
      for (const v of variants) {
        expandedRecipes.add(v);
        existing.push(v);
      }
      reg.recipes[resId] = existing;
      craftingRecipesInjected++;
    } else if (rec.type !== 'processing') continue;

    // Build full multi-choice planner entry (preserving every plank/log/tag alternative!)
    const resName = normalizeItemName(rec.result || idToName(resId));
    if (resName) {
      const grouped = new Map();
      let requiresTable = false;
      const addChoiceList = (idList) => {
        if (!Array.isArray(idList) || !idList.length) return;
        const names = [...new Set(idList.map(idToName).filter(Boolean))];
        if (!names.length) return;
        const key = names.join('|');
        const cur = grouped.get(key);
        if (cur) cur.count += 1;
        else grouped.set(key, { choices: names, count: 1 });
      };
      if (rec.type === 'shaped' && Array.isArray(rec.inShape)) {
        const h = rec.inShape.length;
        const w = Math.max(0, ...rec.inShape.map((row) => (Array.isArray(row) ? row.length : 0)));
        requiresTable = h > 2 || w > 2;
        for (const row of rec.inShape) {
          for (const cell of row || []) addChoiceList(cell);
        }
      } else if (Array.isArray(rec.ingredients)) {
        requiresTable = rec.ingredients.length > 4;
        for (const cell of rec.ingredients) addChoiceList(cell);
      }
      const ingredients = [...grouped.values()];
      if (ingredients.length) {
        if (!recipesByResult[resName]) recipesByResult[resName] = [];
        recipesByResult[resName].push({
          id: `modded:${rec.id || `${resName}:${recipesByResult[resName].length}`}`,
          result: resName,
          resultCount: Number(rec.count) || 1,
          requiresTable,
          ...(rec.station ? { station: normalizeItemName(rec.station) } : {}),
          ...(rec.type === 'processing' ? { processing: true } : {}),
          ingredients,
        });
      }
    }
  }

  // Extract modded tags + dynamic planks/logs so craft/obtain planners natively recognize all modded woods
  const tags = {};
  if (snapshot.tags && typeof snapshot.tags === 'object') {
    for (const [k, list] of Object.entries(snapshot.tags)) {
      if (Array.isArray(list)) {
        tags[String(k).toLowerCase().replace(/^#/, '')] = [...new Set(list.map(normalizeItemName).filter(Boolean))];
      }
    }
  }
  const moddedPlanks = new Set(tags['minecraft:planks'] || []);
  const moddedLogs = new Set([...(tags['minecraft:logs'] || []), ...(tags['minecraft:logs_that_burn'] || [])]);
  for (const name of Object.keys(itemsByNameLocal)) {
    if (/_planks$/.test(name)) moddedPlanks.add(name);
    if (/_log$|_stem$/.test(name) && !/^stripped_/.test(shortNameOf(name))) moddedLogs.add(name);
  }

  // Ensure all vanilla #minecraft:planks recipes (stick, crafting_table, wooden_axe, chest, shield, etc.)
  // also have concrete Mineflayer variants for every modded plank — even against legacy v1 snapshots!
  const oakPlanksId = reg.itemsByName?.oak_planks?.id;
  const sprucePlanksId = reg.itemsByName?.spruce_planks?.id;
  const moddedPlankIds = [...moddedPlanks]
    .filter((n) => n.includes(':'))
    .map((n) => reg.itemsByName?.[n]?.id)
    .filter((id) => Number.isInteger(id) && id > 0);
  if (oakPlanksId && sprucePlanksId && moddedPlankIds.length) {
    const replaceIdInShape = (shape, fromId, toId) =>
      shape.map((row) => (Array.isArray(row) ? row.map((c) => (c === fromId ? toId : c)) : row));
    const recipeHasId = (r, targetId) => {
      if (Array.isArray(r.inShape)) return r.inShape.some((row) => Array.isArray(row) && row.includes(targetId));
      if (Array.isArray(r.ingredients)) return r.ingredients.includes(targetId);
      return false;
    };
    for (const [resIdStr, list] of Object.entries(reg.recipes || {})) {
      if (!Array.isArray(list) || list.length < 2) continue;
      const oakTemplate = list.find((r) => recipeHasId(r, oakPlanksId));
      const hasSpruce = list.some((r) => recipeHasId(r, sprucePlanksId));
      if (!oakTemplate || !hasSpruce) continue;
      const existingSig = new Set(list.map((r) => JSON.stringify(r.inShape || r.ingredients)));
      const extended = [...list];
      for (const mpId of moddedPlankIds) {
        const clone = Array.isArray(oakTemplate.inShape)
          ? { inShape: replaceIdInShape(oakTemplate.inShape, oakPlanksId, mpId), result: oakTemplate.result }
          : { ingredients: oakTemplate.ingredients.map((c) => (c === oakPlanksId ? mpId : c)), result: oakTemplate.result };
        const sig = JSON.stringify(clone.inShape || clone.ingredients);
        if (!existingSig.has(sig)) {
          existingSig.add(sig);
          extended.push(clone);
        }
      }
      if (extended.length > list.length) {
        reg.recipes[resIdStr] = extended;
      }
    }
  }

  // Populate unified Chinese/English localization overlay from compat-mod snapshot
  setDynamicLocalization({
    items: itemsByNameLocal,
    blocks: blocksByNameLocal,
    entities: entitiesByNameLocal,
  });

  // 5) Index modded smelting/blasting/smoking recipes
  const smeltingByOutput = {};
  let smeltingRecipesInjected = 0;
  for (const sm of snapshot.smeltingRecipes || []) {
    const out = normalizeItemName(sm.output);
    const inputs = (sm.inputs || []).map(normalizeItemName).filter(Boolean);
    if (!out || !inputs.length) continue;
    const entry = { inputs, station: sm.station || 'furnace' };
    if (!smeltingByOutput[out]) smeltingByOutput[out] = [];
    smeltingByOutput[out].push(entry);
    const shortOut = shortNameOf(out);
    if (shortOut && shortOut !== out) {
      if (!smeltingByOutput[shortOut]) smeltingByOutput[shortOut] = [];
      smeltingByOutput[shortOut].push(entry);
    }
    smeltingRecipesInjected++;
  }

  const meta = serverModInfo(snapshot);
  const summary = {
    ...meta.summary,
    loaded: true,
    source,
    url,
    fromCache,
    counts: {
      mods: meta.summary.mods.length,
      loadedMods: meta.loadedMods.length, guides: meta.guides.length,
      blocks: blocksInjected,
      blockStates: statesInjected,
      items: itemsInjected,
      entities: entitiesInjected,
      craftingRecipes: craftingRecipesInjected,
      smeltingRecipes: smeltingRecipesInjected,
    },
  };

  const handle = {
    ...meta,
    summary,
    foods: foodScores,
    armor: armorMeta,
    tools: toolMeta,
    hostiles: hostileNames,
    shortAliases: shortAliasMap,
    smeltingByOutput,
    recipesByResult,
    expandedRecipes,
    logs: [...moddedLogs],
    planks: [...moddedPlanks],
    tags,
    blocks: blocksByNameLocal,
    items: itemsByNameLocal,
    entities: entitiesByNameLocal,
    search({ query = '', kind = 'all', mod = '', limit = 100 } = {}) {
      const q = String(query || '').trim().toLowerCase();
      const modPrefix = String(mod || '').trim().toLowerCase();
      const lim = Math.max(1, Math.min(200, Number(limit) || 100));
      const matches = (entry) => {
        const n = String(entry.name || '').toLowerCase();
        const dn = String(entry.displayName || '').toLowerCase();
        const zh = String(entry.zhName || '').toLowerCase();
        const desc = String(entry.description || '').toLowerCase();
        if (modPrefix && !n.startsWith(`${modPrefix}:`)) return false;
        if (q && !n.includes(q) && !dn.includes(q) && !zh.includes(q) && !desc.includes(q)) return false;
        return true;
      };
      const result = { ok: true, summary, query: q, mod: modPrefix || null, limit: lim };
      if (kind === 'all' || kind === 'blocks') {
        result.blocks = Object.values(blocksByNameLocal).filter(matches).slice(0, lim);
      }
      if (kind === 'all' || kind === 'items') {
        result.items = Object.values(itemsByNameLocal).filter(matches).slice(0, lim);
      }
      if (kind === 'all' || kind === 'entities') {
        result.entities = Object.values(entitiesByNameLocal).filter(matches).slice(0, lim);
      }
      if (kind === 'all' || kind === 'recipes') {
        result.craftingRecipes = (snapshot.craftingRecipes || [])
          .filter((r) => {
            const rn = String(r.result || '').toLowerCase();
            if (modPrefix && !rn.startsWith(`${modPrefix}:`) && !String(r.id || '').toLowerCase().startsWith(`${modPrefix}:`)) return false;
            if (q && !rn.includes(q) && !String(r.id || '').toLowerCase().includes(q)) return false;
            return true;
          })
          .slice(0, lim);
        result.smeltingRecipes = (snapshot.smeltingRecipes || [])
          .filter((r) => {
            const rn = String(r.output || '').toLowerCase();
            const ins = (r.inputs || []).join(',').toLowerCase();
            if (modPrefix && !rn.startsWith(`${modPrefix}:`) && !ins.includes(`${modPrefix}:`)) return false;
            if (q && !rn.includes(q) && !ins.includes(q)) return false;
            return true;
          })
          .slice(0, lim);
      }
      return result;
    },
  };

  bot._moddedRegistry = handle;
  return handle;
}
