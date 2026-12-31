/**
 * Dynamic Modded Registry Bridge for Protocol Bots.
 *
 * Fetches the live NeoForge modded registry snapshot exported by `minecraftagentmux-compat`
 * (blocks with wire stateIds/collision/hardness/harvestTier, items with food/armor/tool metadata,
 * entities, shaped/shapeless crafting recipes, and smelting/blasting/smoking recipes), caches it
 * locally by hash, and hot-injects it into a per-bot cloned `bot.registry`.
 *
 * All I/O is injected through platform ports; the only runtime object is the bot registry
 * passed to `applyModdedRegistry`.
 */
import type { ClockPort, FileStorePort, HttpClientPort, IdPort } from '../../../ports/platform.ts';
import { normalizeItemName } from '../items/data.ts';
import { setDynamicLocalization } from '../localization.ts';
import { firstTruthy, isRecord, isUnknownArray, readField, scalarText } from './util.ts';

const VANILLA_PICKAXES_BY_TIER: Readonly<Record<string, readonly string[]>> = {
  wood: ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'golden_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'],
  stone: ['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'],
  iron: ['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'],
  diamond: ['diamond_pickaxe', 'netherite_pickaxe'],
};

const MAX_RECIPE_VARIANTS = 128;

export type ModdedRegistrySnapshot = Record<string, unknown>;

export interface ModdedRegistryDeps {
  readonly http: HttpClientPort;
  readonly files: FileStorePort;
  readonly clock: ClockPort;
  readonly ids: IdPort;
}

export interface ModdedRegistryLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface FetchModdedRegistryOptions {
  host?: string;
  serverPort?: number;
  registryPort?: number | null;
  registryUrl?: string | null;
  snapshotFile?: string | null;
  cacheDir?: string | null;
  timeoutMs?: number;
  logger?: ModdedRegistryLogger | null;
}

export interface FetchModdedRegistryInput extends FetchModdedRegistryOptions {
  readonly deps: ModdedRegistryDeps;
}

export interface FetchModdedRegistryResult {
  snapshot: ModdedRegistrySnapshot | null;
  source: 'cache' | 'http' | 'file' | null;
  url: string | null;
  hash: string | null;
  fromCache: boolean;
}

export interface ServerModSummary {
  hash: string | null;
  mods: unknown[];
  modListComplete: boolean;
  guidesTruncated: boolean;
}

export interface ServerModInfo {
  summary: ServerModSummary;
  loadedMods: unknown[];
  guides: unknown[];
}

export interface ModdedRecipeChoice {
  choices: string[];
  count: number;
}

export interface ModdedRecipe {
  id: string;
  result: string;
  resultCount: number;
  requiresTable: boolean;
  station?: string;
  processing?: boolean;
  ingredients: ModdedRecipeChoice[];
}

export interface ModdedMiningRecipe {
  inputs: string[];
  station: string;
  id?: string;
  cookingTime?: number;
  resultCount?: number;
  source: 'compat-registry';
  stationVerified: boolean;
  stackStateDependent: boolean;
}

export interface ModdedArmorMeta {
  slot: unknown;
  defense: number;
  toughness: number;
  score: number;
}

export interface ModdedToolMeta {
  kind: string;
  speed: number;
  attackBonus: number;
  score: number;
}

export interface ModdedRegistryCounts {
  mods: number;
  loadedMods: number;
  guides: number;
  blocks: number;
  blockStates: number;
  items: number;
  entities: number;
  craftingRecipes: number;
  smeltingRecipes: number;
}

export interface ModdedRegistrySummary extends ServerModSummary {
  loaded: true;
  source: string;
  url: string | null;
  fromCache: boolean;
  counts: ModdedRegistryCounts;
}

export interface ModdedRegistrySearchArgs {
  query?: string | undefined;
  kind?: string | undefined;
  mod?: string | undefined;
  limit?: unknown;
}

export interface ModdedRegistrySearchResult {
  ok: true;
  summary: ModdedRegistrySummary;
  query: string;
  mod: string | null;
  limit: number;
  blocks?: unknown[];
  items?: unknown[];
  entities?: unknown[];
  craftingRecipes?: unknown[];
  smeltingRecipes?: unknown[];
}

export interface ModdedRegistryHandle extends ServerModInfo {
  summary: ModdedRegistrySummary;
  foods: Record<string, number>;
  armor: Record<string, ModdedArmorMeta>;
  tools: Record<string, ModdedToolMeta>;
  hostiles: Set<string>;
  shortAliases: Record<string, string>;
  smeltingByOutput: Record<string, ModdedMiningRecipe[]>;
  recipesByResult: Record<string, ModdedRecipe[]>;
  expandedRecipes: WeakSet<object>;
  gridRecipeSources: ReadonlyMap<string, RawRecipe>;
  logs: string[];
  planks: string[];
  tags: Record<string, string[]>;
  blocks: Record<string, RawBlock>;
  items: Record<string, RawItem>;
  entities: Record<string, RawEntity>;
  search(args?: ModdedRegistrySearchArgs): ModdedRegistrySearchResult;
}

interface RawItem extends Record<string, unknown> {
  id?: unknown;
  name?: unknown;
  displayName?: unknown;
  zhName?: unknown;
  description?: unknown;
  stackSize?: unknown;
  maxDurability?: unknown;
  food?: unknown;
  armor?: unknown;
  tool?: unknown;
}

interface RawBlock extends Record<string, unknown> {
  id?: unknown;
  name?: unknown;
  displayName?: unknown;
  zhName?: unknown;
  description?: unknown;
  hardness?: unknown;
  material?: unknown;
  transparent?: unknown;
  diggable?: unknown;
  dropItemId?: unknown;
  defaultState?: unknown;
  minStateId?: unknown;
  maxStateId?: unknown;
  stateIds?: unknown;
  boundingBox?: unknown;
  harvestTier?: unknown;
}

interface RawEntity extends Record<string, unknown> {
  id?: unknown;
  name?: unknown;
  displayName?: unknown;
  zhName?: unknown;
  description?: unknown;
  width?: unknown;
  height?: unknown;
  hostile?: unknown;
  category?: unknown;
}

interface RawRecipe extends Record<string, unknown> {
  id?: unknown;
  type?: unknown;
  resultId?: unknown;
  result?: unknown;
  count?: unknown;
  station?: unknown;
  inShape?: unknown;
  ingredients?: unknown;
}

interface RawSmelting extends Record<string, unknown> {
  output?: unknown;
  inputs?: unknown;
  station?: unknown;
}

interface RecipeResult {
  id: unknown;
  count: number;
}

type RecipeVariant =
  | { inShape: unknown[][]; result: RecipeResult }
  | { ingredients: unknown[]; result: RecipeResult };

interface RegistryLike extends Record<string, unknown> {
  _mcAgentIsolated?: unknown;
  blocks?: unknown;
  blocksByName?: unknown;
  blocksByStateId?: unknown;
  blocksArray?: unknown;
  items?: unknown;
  itemsByName?: unknown;
  itemsArray?: unknown;
  foods?: unknown;
  foodsByName?: unknown;
  foodsArray?: unknown;
  entities?: unknown;
  entitiesByName?: unknown;
  entitiesArray?: unknown;
  recipes?: unknown;
  blockCollisionShapes?: unknown;
}

function shortNameOf(namespaced: string): string {
  const index = namespaced.indexOf(':');
  return index >= 0 ? namespaced.slice(index + 1) : namespaced;
}

function displayCount(value: unknown, fallback: number): string | number {
  return typeof value === 'number' || typeof value === 'string' ? value : fallback;
}

function countOf(snapshot: ModdedRegistrySnapshot, key: string): unknown {
  const counts = snapshot['counts'];
  return isRecord(counts) ? counts[key] : undefined;
}

function safeJsonRead(filePath: string | null, files: FileStorePort): ModdedRegistrySnapshot | null {
  try {
    if (!filePath || !files.exists(filePath)) return null;
    const parsed: unknown = JSON.parse(files.readText(filePath));
    if (isRecord(parsed) && isUnknownArray(parsed['blocks']) && isUnknownArray(parsed['items'])) {
      return parsed;
    }
  } catch {
    /* ignore corrupt cache */
  }
  return null;
}

function safeJsonWrite(filePath: string, snapshot: ModdedRegistrySnapshot, deps: ModdedRegistryDeps): void {
  try {
    const files = deps.files;
    const dir = files.dirname(filePath);
    files.ensureDir(dir);
    const tmp = filePath + '.' + deps.ids.uuid() + '.tmp';
    files.writeText(tmp, JSON.stringify(snapshot));
    files.rename(tmp, filePath);
  } catch {
    /* best effort */
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number, deps: ModdedRegistryDeps): Promise<ModdedRegistrySnapshot | null> {
  try {
    const response = await deps.http.fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip' },
      timeoutMs,
    });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * Discover and fetch the modded registry snapshot from a server running `minecraftagentmux-compat`
 * (with disk caching and optional local snapshot file fallback), using injected platform ports.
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
  deps,
}: FetchModdedRegistryInput): Promise<FetchModdedRegistryResult> {
  const regCacheDir = cacheDir ? deps.files.join(cacheDir, 'registries') : null;
  const baseUrls: string[] = [];
  if (registryUrl) {
    baseUrls.push(registryUrl.replace(/\/+$/, ''));
  } else {
    const ports = new Set<number>();
    if (registryPort !== null && Number.isInteger(registryPort) && registryPort > 0) ports.add(registryPort);
    ports.add(25595);
    ports.add(25596);
    const derived30 = serverPort + 30;
    if (Number.isInteger(derived30) && derived30 > 0 && derived30 <= 65535) ports.add(derived30);
    ports.add(25585);
    const derived20 = serverPort + 20;
    if (Number.isInteger(derived20) && derived20 > 0 && derived20 <= 65535) ports.add(derived20);
    for (const port of ports) baseUrls.push(`http://${host}:${port}`);
  }

  for (const base of baseUrls) {
    const summary = await fetchJsonWithTimeout(`${base}/registry/summary`, Math.min(timeoutMs, 1800), deps);
    if (!summary?.['ok'] || !summary['hash']) continue;

    const hash = scalarText(summary['hash']).replace(/[^a-zA-Z0-9_-]/g, '');
    const cacheFile = regCacheDir ? deps.files.join(regCacheDir, `${hash}.json`) : null;
    if (cacheFile) {
      const cached = safeJsonRead(cacheFile, deps.files);
      const cachedHash = cached?.['hash'];
      if (cached && cachedHash === summary['hash']) {
        logger?.info?.(`loaded modded registry from cache (${hash}, ${displayCount(countOf(cached, 'blocks'), 0)} blocks, ${displayCount(countOf(cached, 'items'), 0)} items)`);
        return { snapshot: cached, source: 'cache', url: base, hash, fromCache: true };
      }
    }

    const snapshot = await fetchJsonWithTimeout(`${base}/registry/snapshot`, Math.max(timeoutMs, 12000), deps);
    const blocks = snapshot?.['blocks'];
    const items = snapshot?.['items'];
    if (snapshot?.['ok'] && isUnknownArray(blocks) && isUnknownArray(items)) {
      if (cacheFile) safeJsonWrite(cacheFile, snapshot, deps);
      logger?.info?.(`fetched modded registry from ${base} (${hash}, ${displayCount(countOf(snapshot, 'blocks'), blocks.length)} blocks, ${displayCount(countOf(snapshot, 'items'), items.length)} items)`);
      return { snapshot, source: 'http', url: base, hash, fromCache: false };
    }
  }

  if (snapshotFile) {
    const localSnapshot = safeJsonRead(snapshotFile, deps.files);
    if (localSnapshot) {
      logger?.info?.(`loaded modded registry from local file ${snapshotFile}`);
      return {
        snapshot: localSnapshot,
        source: 'file',
        url: snapshotFile,
        hash: scalarText(localSnapshot['hash']) || 'local',
        fromCache: true,
      };
    }
  }

  return { snapshot: null, source: null, url: null, hash: null, fromCache: false };
}

/**
 * Clone mutable lookup tables on a single `bot.registry` instance so modded entries
 * never leak into global `minecraft-data` caches shared with vanilla sessions.
 */
function ensureIsolatedRegistryTables(reg: RegistryLike): void {
  if (reg._mcAgentIsolated) return;
  const cloneTable = (value: unknown): Record<string, unknown> => ({ ...(isRecord(value) ? value : {}) });
  reg.blocks = cloneTable(reg.blocks);
  reg.blocksByName = cloneTable(reg.blocksByName);
  reg.blocksByStateId = cloneTable(reg.blocksByStateId);
  reg.blocksArray = isUnknownArray(reg.blocksArray) ? [...reg.blocksArray] : [];
  reg.items = cloneTable(reg.items);
  reg.itemsByName = cloneTable(reg.itemsByName);
  reg.itemsArray = isUnknownArray(reg.itemsArray) ? [...reg.itemsArray] : [];
  reg.foods = cloneTable(reg.foods);
  reg.foodsByName = cloneTable(reg.foodsByName);
  reg.foodsArray = isUnknownArray(reg.foodsArray) ? [...reg.foodsArray] : [];
  reg.entities = cloneTable(reg.entities);
  reg.entitiesByName = cloneTable(reg.entitiesByName);
  reg.entitiesArray = isUnknownArray(reg.entitiesArray) ? [...reg.entitiesArray] : [];
  reg.recipes = cloneTable(reg.recipes);
  if (reg.blockCollisionShapes) {
    const shapes = isRecord(reg.blockCollisionShapes) ? reg.blockCollisionShapes : {};
    reg.blockCollisionShapes = {
      ...shapes,
      blocks: cloneTable(shapes['blocks']),
      shapes: cloneTable(shapes['shapes']),
    };
  }
  reg._mcAgentIsolated = true;
}

function resolveToolIdsByName(itemsByName: Record<string, unknown>, names: readonly string[]): Record<string, true> {
  const out: Record<string, true> = {};
  for (const name of names) {
    const def = itemsByName[name];
    if (isRecord(def) && def['id'] !== undefined) out[scalarText(def['id'])] = true;
  }
  return out;
}

function buildHarvestTools(
  itemsByName: Record<string, unknown>,
  blockDef: RawBlock,
  moddedToolsByKind: Record<string, number[]>,
): Record<string, true> | undefined {
  // The Compat exporter emits harvestTier only for a required drop tool
  // (NEEDS_*_TOOL or requiresCorrectToolForDrops). The mineable/* material
  // tag describes break speed, not whether a bare hand can collect drops.
  const tier = blockDef.harvestTier;
  if (tier === undefined || tier === null || tier === '') return undefined;
  const material = /^(?:mineable\/)(pickaxe|axe|shovel|hoe)$/.exec(scalarText(blockDef.material ?? ''));
  const kind = material?.[1];
  const tierKey = scalarText(tier);
  const tierTools = Object.hasOwn(VANILLA_PICKAXES_BY_TIER, tierKey) ? VANILLA_PICKAXES_BY_TIER[tierKey] : undefined;
  // An explicit requirement without a recognized category/tier is not a
  // bare-hand block. An empty required-tool table fails closed rather than
  // inventing a pickaxe requirement; live server evidence may resolve it.
  if (!kind || !tierTools) return {};
  const names = tierTools.map((name) => name.replace(/_pickaxe$/, '_' + kind));
  const tools = resolveToolIdsByName(itemsByName, names);
  // Legacy registry snapshots do not export modded tool tiers. Retain the
  // existing kind-based candidates; the server checks the actual held tool
  // before harvesting when live dig-speed data is available.
  for (const toolId of moddedToolsByKind[kind] ?? []) tools[String(toolId)] = true;
  return tools;
}

/** The native recipe shape consumed by Mineflayer's normal craft operation. */
export interface ConcreteGridRecipe {
  readonly result: { readonly id: number; readonly count: number; readonly metadata: null };
  readonly inShape?: { id: number; metadata: null; count: number }[][];
  readonly ingredients?: { id: number; metadata: null; count: number }[];
  readonly delta: { id: number; count: number }[];
  readonly requiresTable: boolean;
}

/**
 * Match item-stock capacities to the original ≤9 grid cells using a small
 * residual graph. Cell demand is the remaining number of craft operations.
 * Choose one assignment from a feasible full allocation and materialize
 * only that operation; the next call re-reads live stock. No Cartesian
 * product of alternatives is needed. The server remains authoritative for
 * metadata/component conditions not represented by ID-only snapshots.
 */
export function materializeGridRecipe(
  source: RawRecipe,
  stock: ReadonlyMap<number, number>,
  operations: number,
): ConcreteGridRecipe | null {
  const resultId = Number(source.resultId);
  const resultCount = Number(source.count);
  if (!Number.isInteger(resultId) || resultId <= 0 || !Number.isInteger(resultCount) || resultCount <= 0
    || !Number.isInteger(operations) || operations < 1 || operations > 64) return null;
  const choices: number[][] = [];
  const layout: number[][] = [];
  const addCell = (raw: unknown, optionalEmpty: boolean): number | null => {
    if (optionalEmpty && (raw === null || (isUnknownArray(raw) && raw.length === 0))) return -1;
    if (!isUnknownArray(raw) || raw.length === 0) return null;
    const ids = [...new Set(raw.filter((id): id is number =>
      typeof id === 'number' && Number.isInteger(id) && id > 0 && (stock.get(id) ?? 0) > 0))];
    if (ids.length === 0) return null;
    const index = choices.length;
    choices.push(ids);
    return index;
  };
  if (source.type === 'shaped' && isUnknownArray(source.inShape)) {
    if (source.inShape.length < 1 || source.inShape.length > 3) return null;
    for (const row of source.inShape) {
      if (!isUnknownArray(row) || row.length < 1 || row.length > 3) return null;
      const cells: number[] = [];
      for (const cell of row) {
        const index = addCell(cell, true);
        if (index === null) return null;
        cells.push(index);
      }
      layout.push(cells);
    }
  } else if (source.type === 'shapeless' && isUnknownArray(source.ingredients)) {
    if (source.ingredients.length < 1 || source.ingredients.length > 9) return null;
    for (const cell of source.ingredients) {
      if (addCell(cell, false) === null) return null;
    }
  } else return null;
  if (choices.length === 0 || choices.length > 9) return null;

  const ids = [...new Set(choices.flat())];
  const itemNodes = new Map(ids.map((id, index) => [id, index + 1]));
  const firstCell = ids.length + 1;
  const sink = firstCell + choices.length;
  interface Edge { to: number; rev: number; remaining: number }
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  const addEdge = (from: number, to: number, cap: number): Edge => {
    const f: Edge = { to, rev: graph[to]?.length ?? 0, remaining: cap };
    const r: Edge = { to: from, rev: graph[from]?.length ?? 0, remaining: 0 };
    graph[from]?.push(f);
    graph[to]?.push(r);
    return f;
  };
  for (const [id, node] of itemNodes) addEdge(0, node, Math.min(stock.get(id) ?? 0, operations * choices.length));
  const cellEdges = choices.map((idsForCell, cell) => {
    addEdge(firstCell + cell, sink, operations);
    return idsForCell.flatMap((id) => {
      const node = itemNodes.get(id);
      return node === undefined ? [] : [{ id, edge: addEdge(node, firstCell + cell, operations) }];
    });
  });
  const demand = operations * choices.length;
  let flow = 0;
  while (flow < demand) {
    const previous: number[] = Array.from({ length: graph.length }, () => -1);
    const edgeIndex: number[] = Array.from({ length: graph.length }, () => -1);
    previous[0] = 0;
    const queue = [0];
    for (let read = 0; read < queue.length && previous[sink] === -1; read++) {
      const from = queue[read];
      if (from === undefined) break;
      for (const [i, edge] of (graph[from] ?? []).entries()) {
        if (edge.remaining <= 0 || previous[edge.to] !== -1) continue;
        previous[edge.to] = from;
        edgeIndex[edge.to] = i;
        queue.push(edge.to);
      }
    }
    if (previous[sink] === -1) return null;
    let amount = demand - flow;
    for (let node = sink; node !== 0;) {
      const from = previous[node];
      const index = edgeIndex[node];
      if (from === undefined || index === undefined) return null;
      const edge = graph[from]?.[index];
      if (!edge) return null;
      amount = Math.min(amount, edge.remaining);
      node = from;
    }
    for (let node = sink; node !== 0;) {
      const from = previous[node];
      const index = edgeIndex[node];
      if (from === undefined || index === undefined) return null;
      const edge = graph[from]?.[index];
      const reverse = edge ? graph[node]?.[edge.rev] : undefined;
      if (!edge || !reverse) return null;
      edge.remaining -= amount;
      reverse.remaining += amount;
      node = from;
    }
    flow += amount;
  }
  const assigned: number[] = [];
  for (const list of cellEdges) {
    const picked = list.find(({ edge }) => edge.remaining < operations);
    if (!picked) return null;
    assigned.push(picked.id);
  }
  const consumed = new Map<number, number>();
  for (const id of assigned) consumed.set(id, (consumed.get(id) ?? 0) + 1);
  const delta = [...consumed].map(([id, count]) => ({ id, count: -count }));
  const resultDelta = delta.find((entry) => entry.id === resultId);
  if (resultDelta) resultDelta.count += resultCount;
  else delta.push({ id: resultId, count: resultCount });
  const result = { id: resultId, count: resultCount, metadata: null };
  if (source.type === 'shaped') {
    return {
      result,
      inShape: layout.map((row) => row.map((index) => ({
        id: index === -1 ? -1 : assigned[index] ?? -1, metadata: null, count: 1,
      }))),
      delta, requiresTable: layout.length > 2 || layout.some((row) => row.length > 2),
    };
  }
  return {
    result, ingredients: assigned.map((id) => ({ id, metadata: null, count: -1 })),
    delta, requiresTable: assigned.length > 4,
  };
}

function resultOf(rec: RawRecipe): RecipeResult {
  return { id: rec.resultId, count: Number(rec.count) || 1 };
}

/**
 * Expand a shaped recipe whose cells contain arrays of alternative item ids into
 * up to MAX_RECIPE_VARIANTS concrete Mineflayer recipe objects (keeping first choice +
 * common alternatives so `bot.recipesFor` & `bot.craft` match reliably).
 */
function expandShapedRecipe(rec: RawRecipe): RecipeVariant[] {
  const rawShape = rec.inShape;
  if (!isUnknownArray(rawShape) || !rawShape.length) return [];
  const shape: unknown[][] = rawShape.map((row) => (isUnknownArray(row) ? [...row] : []));
  const result = resultOf(rec);
  const firstChoice = (cell: unknown): unknown => (isUnknownArray(cell) && cell.length ? cell[0] : null);
  const base = shape.map((row) => row.map(firstChoice));
  const variants: RecipeVariant[] = [{ inShape: base, result }];

  let choices: unknown[] | null = null;
  for (const row of shape) {
    for (const cell of row) {
      if (isUnknownArray(cell) && cell.length > 1) {
        choices = [...cell];
        break;
      }
    }
    if (choices) break;
  }
  if (choices) {
    const keySet = new Set(choices);
    for (let k = 1; k < choices.length && variants.length < MAX_RECIPE_VARIANTS; k++) {
      const altId = choices[k];
      const altShape = shape.map((row) => row.map((cell) => {
        if (!isUnknownArray(cell) || !cell.length) return null;
        if (cell.length > 1 && cell.includes(altId) && cell.some((value) => keySet.has(value))) return altId;
        return cell[0];
      }));
      variants.push({ inShape: altShape, result });
    }
  }
  return variants;
}

function expandShapelessRecipe(rec: RawRecipe): RecipeVariant[] {
  const rawIngredients = rec.ingredients;
  if (!isUnknownArray(rawIngredients) || !rawIngredients.length) return [];
  const base: unknown[] = rawIngredients
    .map((choices) => (isUnknownArray(choices) && choices.length ? choices[0] : choices))
    .filter((value) => value !== null && value !== undefined);
  if (!base.length) return [];
  const result = resultOf(rec);
  const variants: RecipeVariant[] = [{ ingredients: base, result }];
  const multiIdx = rawIngredients.findIndex((choices) => isUnknownArray(choices) && choices.length > 1);
  const choices = rawIngredients[multiIdx];
  if (multiIdx >= 0 && isUnknownArray(choices)) {
    for (let k = 1; k < choices.length && variants.length < MAX_RECIPE_VARIANTS; k++) {
      const alt = [...base];
      alt[multiIdx] = choices[k];
      variants.push({ ingredients: alt, result });
    }
  }
  return variants;
}

// The server loader list and embedded guide pages do not depend on a
// protocol bot. A real client can use them without mutating its registry.
export function serverModInfo(snapshot: unknown): ServerModInfo {
  const rawHash = readField(snapshot, 'hash');
  const mods = readField(snapshot, 'mods');
  const loadedMods = readField(snapshot, 'loadedMods');
  const guides = readField(snapshot, 'guides');
  return {
    summary: {
      hash: typeof rawHash === 'string' && rawHash ? rawHash : null,
      mods: isUnknownArray(mods) ? mods : [],
      modListComplete: readField(snapshot, 'modListComplete') === true && isUnknownArray(loadedMods),
      guidesTruncated: readField(snapshot, 'guidesTruncated') === true,
    },
    loadedMods: isUnknownArray(loadedMods) ? loadedMods : [],
    guides: isUnknownArray(guides) ? guides : [],
  };
}

function recipeInputOf(recipe: unknown): unknown {
  if (!isRecord(recipe)) return undefined;
  return recipe['inShape'] ?? recipe['ingredients'];
}

function recipeHasId(recipe: unknown, targetId: unknown): boolean {
  if (!isRecord(recipe)) return false;
  const shape = recipe['inShape'];
  if (isUnknownArray(shape)) {
    return shape.some((row) => isUnknownArray(row) && row.includes(targetId));
  }
  const ingredients = recipe['ingredients'];
  if (isUnknownArray(ingredients)) return ingredients.includes(targetId);
  return false;
}

function plankVariant(recipe: unknown, fromId: unknown, toId: number): { variant: unknown; part: unknown } | null {
  if (!isRecord(recipe)) return null;
  const result = recipe['result'];
  const shape = recipe['inShape'];
  if (isUnknownArray(shape)) {
    const nextShape = shape.map((row) =>
      (isUnknownArray(row) ? row.map((cell) => (cell === fromId ? toId : cell)) : row));
    return { variant: { inShape: nextShape, result }, part: nextShape };
  }
  const ingredients = recipe['ingredients'];
  if (isUnknownArray(ingredients)) {
    const nextIngredients = ingredients.map((cell) => (cell === fromId ? toId : cell));
    return { variant: { ingredients: nextIngredients, result }, part: nextIngredients };
  }
  return null;
}

export interface ApplyModdedRegistryOptions {
  source?: string | undefined;
  url?: string | null | undefined;
  fromCache?: boolean | undefined;
}

/**
 * Hot-inject a modded registry snapshot into a bot's `bot.registry` instance.
 * Returns structured metadata (`bot._moddedRegistry`) for use by skills, pathfinder, and tools.
 */
export function applyModdedRegistry(
  bot: unknown,
  snapshot: unknown,
  { source = 'http', url = null, fromCache = false }: ApplyModdedRegistryOptions = {},
): ModdedRegistryHandle | null {
  const registryValue = readField(bot, 'registry');
  if (!isRecord(registryValue) || !isRecord(snapshot)) return null;
  const reg = registryValue as RegistryLike;

  ensureIsolatedRegistryTables(reg);

  const blocks = reg.blocks as Record<string, unknown>;
  const blocksByName = reg.blocksByName as Record<string, unknown>;
  const blocksByStateId = reg.blocksByStateId as Record<string, unknown>;
  const blocksArray = reg.blocksArray as unknown[];
  const items = reg.items as Record<string, unknown>;
  const itemsByName = reg.itemsByName as Record<string, unknown>;
  const itemsArray = reg.itemsArray as unknown[];
  const foods = reg.foods as Record<string, unknown>;
  const foodsByName = reg.foodsByName as Record<string, unknown>;
  const foodsArray = reg.foodsArray as unknown[];
  const entities = reg.entities as Record<string, unknown>;
  const entitiesByName = reg.entitiesByName as Record<string, unknown>;
  const entitiesArray = reg.entitiesArray as unknown[];
  const recipes = reg.recipes as Record<string, unknown>;
  const collisionShapes = isRecord(reg.blockCollisionShapes) ? reg.blockCollisionShapes : null;
  const shapeBlocks = collisionShapes && isRecord(collisionShapes['blocks']) ? collisionShapes['blocks'] : null;

  const moddedToolsByKind: Record<string, number[]> = { pickaxe: [], axe: [], shovel: [], hoe: [], sword: [], shield: [] };
  const foodScores: Record<string, number> = {};
  const armorMeta: Record<string, ModdedArmorMeta> = {};
  const toolMeta: Record<string, ModdedToolMeta> = {};
  const hostileNames = new Set<string>();
  const shortAliasMap: Record<string, string> = {};
  const itemsByNameLocal: Record<string, RawItem> = {};
  const blocksByNameLocal: Record<string, RawBlock> = {};
  const entitiesByNameLocal: Record<string, RawEntity> = {};

  // 1) Inject modded items first so block drops & harvestTools can reference modded item ids
  let itemsInjected = 0;
  const rawItems = snapshot['items'];
  for (const rawValue of isUnknownArray(rawItems) ? rawItems : []) {
    if (!isRecord(rawValue)) continue;
    const raw = rawValue as RawItem;
    const id = Number(raw.id);
    const name = normalizeItemName(raw.name);
    if (!Number.isInteger(id) || id <= 0 || !name) continue;
    const itemDef = {
      id,
      name,
      displayName: firstTruthy(raw.displayName, name),
      ...(raw.zhName ? { zhName: raw.zhName } : {}),
      ...(raw.description ? { description: raw.description } : {}),
      stackSize: Number(raw.stackSize) || 64,
      ...(raw.maxDurability ? { maxDurability: Number(raw.maxDurability) } : {}),
    };
    items[id] = itemDef;
    itemsByName[name] = itemDef;
    const short = shortNameOf(name);
    if (short && short !== name && !itemsByName[short]) {
      itemsByName[short] = itemDef;
      shortAliasMap[short] = name;
    }
    itemsArray.push(itemDef);
    itemsByNameLocal[name] = raw;
    itemsInjected++;

    const food = isRecord(raw.food) ? raw.food : null;
    if (food && Number(food['nutrition']) > 0) {
      const nutrition = Number(food['nutrition']);
      const saturation = Number(food['saturation']) || 0;
      const foodDef = {
        id,
        name,
        stackSize: itemDef.stackSize,
        displayName: itemDef.displayName,
        foodPoints: nutrition,
        saturation,
        effectiveQuality: Math.round((nutrition + saturation) * 100) / 100,
      };
      foods[id] = foodDef;
      foodsByName[name] = foodDef;
      if (short && !foodsByName[short]) foodsByName[short] = foodDef;
      foodsArray.push(foodDef);
      const score = Math.max(1, Math.round(nutrition * 1.4 + saturation));
      foodScores[name] = score;
      if (short && !foodScores[short]) foodScores[short] = score;
    }

    const armor = isRecord(raw.armor) ? raw.armor : null;
    if (armor) {
      const slot = armor['slot'];
      if (slot) {
        const score = Math.max(10, Math.round((Number(armor['defense']) || 1) * 10 + (Number(armor['toughness']) || 0) * 5));
        const armorDef: ModdedArmorMeta = {
          slot,
          defense: Number(armor['defense']) || 0,
          toughness: Number(armor['toughness']) || 0,
          score,
        };
        armorMeta[name] = armorDef;
        if (short && !armorMeta[short]) armorMeta[short] = armorDef;
      }
    }

    const tool = isRecord(raw.tool) ? raw.tool : null;
    if (tool) {
      const kindValue = tool['kind'];
      if (kindValue) {
        const kind = scalarText(kindValue);
        const bucket = moddedToolsByKind[kind];
        if (bucket) bucket.push(id);
        const speed = Number(tool['speed']) || 4;
        const attackBonus = Number(tool['attackBonus']) || 0;
        const score = kind === 'sword'
          ? Math.max(15, Math.round(attackBonus * 10 + 15))
          : kind === 'shield'
            ? 100
            : Math.max(15, Math.round(speed * 8 + attackBonus * 4));
        const toolDef: ModdedToolMeta = { kind, speed, attackBonus, score };
        toolMeta[name] = toolDef;
        if (short && !toolMeta[short]) toolMeta[short] = toolDef;
      }
    }
  }

  // 2) Inject modded blocks (with exact wire stateIds, collision shapes, hardness, harvestTools)
  let blocksInjected = 0;
  let statesInjected = 0;
  const rawBlocks = snapshot['blocks'];
  for (const rawValue of isUnknownArray(rawBlocks) ? rawBlocks : []) {
    if (!isRecord(rawValue)) continue;
    const raw = rawValue as RawBlock;
    const id = Number(raw.id);
    const name = normalizeItemName(raw.name);
    const minStateId = Number(raw.minStateId);
    const maxStateId = Number(raw.maxStateId);
    if (!Number.isInteger(id) || id <= 0 || !name || !Number.isInteger(minStateId)) continue;

    const boundingBox = raw.boundingBox === 'empty' ? 'empty' : 'block';
    const harvestTools = buildHarvestTools(itemsByName, raw, moddedToolsByKind);
    const blockDef = {
      id,
      name,
      displayName: firstTruthy(raw.displayName, name),
      ...(raw.zhName ? { zhName: raw.zhName } : {}),
      ...(raw.description ? { description: raw.description } : {}),
      hardness: typeof raw.hardness === 'number' ? raw.hardness : 1.5,
      resistance: typeof raw.hardness === 'number' && raw.hardness >= 0 ? raw.hardness * 2 : 6,
      stackSize: 64,
      diggable: raw.diggable !== false,
      material: firstTruthy(raw.material, 'default'),
      transparent: Boolean(raw.transparent),
      emitLight: 0,
      filterLight: raw.transparent ? 0 : 15,
      defaultState: Number.isInteger(Number(raw.defaultState)) ? Number(raw.defaultState) : minStateId,
      minStateId,
      maxStateId: Number.isInteger(maxStateId) && maxStateId >= minStateId ? maxStateId : minStateId,
      states: [] as unknown[],
      drops: raw.dropItemId ? [Number(raw.dropItemId)] : [],
      boundingBox,
      ...(harvestTools ? { harvestTools } : {}),
    };

    blocks[id] = blockDef;
    blocksByName[name] = blockDef;
    const short = shortNameOf(name);
    if (short && short !== name && !blocksByName[short]) blocksByName[short] = blockDef;
    blocksArray.push(blockDef);
    blocksByNameLocal[name] = raw;

    if (isUnknownArray(raw.stateIds) && raw.stateIds.length) {
      for (const stateId of raw.stateIds) {
        if (typeof stateId === 'number' && Number.isInteger(stateId) && stateId > 0) {
          blocksByStateId[stateId] = blockDef;
          statesInjected++;
        }
      }
    } else {
      for (let stateId = minStateId; stateId <= blockDef.maxStateId; stateId++) {
        blocksByStateId[stateId] = blockDef;
        statesInjected++;
      }
    }

    if (shapeBlocks) {
      const shapeId = boundingBox === 'empty' ? 0 : 1;
      shapeBlocks[name] = shapeId;
      if (short && shapeBlocks[short] === undefined) shapeBlocks[short] = shapeId;
    }
    blocksInjected++;
  }

  // 2b) Realign vanilla block stateId mappings when server mods shift Block.BLOCK_STATE_REGISTRY
  // (e.g. hopper drifting into quartz_stairs' unshifted stateId range).
  const rawVanillaStates = snapshot['vanillaBlockStates'];
  if (isUnknownArray(rawVanillaStates) && rawVanillaStates.length > 0) {
    for (const rawValue of rawVanillaStates) {
      if (!isRecord(rawValue)) continue;
      const name = normalizeItemName(rawValue['name']);
      const short = shortNameOf(name);
      const minStateId = Number(rawValue['minStateId']);
      const maxStateId = Number(rawValue['maxStateId']);
      const defaultState = Number(rawValue['defaultState']);
      if (!name || !Number.isInteger(minStateId) || !Number.isInteger(maxStateId) || maxStateId < minStateId) continue;
      const existing = blocksByName[name] ?? (short ? blocksByName[short] : undefined);
      if (!isRecord(existing)) continue;
      const updated = {
        ...existing,
        minStateId,
        maxStateId,
        defaultState: Number.isInteger(defaultState) ? defaultState : minStateId,
      };
      if (blocksByName[name]) blocksByName[name] = updated;
      if (short && blocksByName[short] === existing) blocksByName[short] = updated;
      const rawId = Number(existing['id']);
      if (Number.isInteger(rawId) && blocks[rawId] === existing) blocks[rawId] = updated;
      const stateIds = rawValue['stateIds'];
      if (isUnknownArray(stateIds) && stateIds.length > 0) {
        for (const stateId of stateIds) {
          if (typeof stateId === 'number' && Number.isInteger(stateId) && stateId >= 0) {
            blocksByStateId[stateId] = updated;
          }
        }
      } else {
        for (let stateId = minStateId; stateId <= maxStateId; stateId++) {
          blocksByStateId[stateId] = updated;
        }
      }
    }
  }

  // 3) Inject modded entities
  let entitiesInjected = 0;
  const rawEntities = snapshot['entities'];
  for (const rawValue of isUnknownArray(rawEntities) ? rawEntities : []) {
    if (!isRecord(rawValue)) continue;
    const raw = rawValue as RawEntity;
    const id = Number(raw.id);
    const name = normalizeItemName(raw.name);
    if (!Number.isInteger(id) || id < 0 || !name) continue;
    const entityDef = {
      id,
      internalId: id,
      name,
      displayName: firstTruthy(raw.displayName, name),
      ...(raw.zhName ? { zhName: raw.zhName } : {}),
      ...(raw.description ? { description: raw.description } : {}),
      width: Number(raw.width) || 0.6,
      height: Number(raw.height) || 1.8,
      type: raw.hostile ? 'hostile' : raw.category === 'creature' ? 'animal' : 'mob',
      category: firstTruthy(raw.category, 'misc'),
    };
    entities[id] = entityDef;
    entitiesByName[name] = entityDef;
    const short = shortNameOf(name);
    if (short && short !== name && !entitiesByName[short]) entitiesByName[short] = entityDef;
    entitiesArray.push(entityDef);
    entitiesByNameLocal[name] = raw;
    if (raw.hostile || raw.category === 'monster') {
      hostileNames.add(name);
      if (short) hostileNames.add(short);
    }
    entitiesInjected++;
  }

  // 4) Inject modded crafting recipes into bot.registry.recipes[resultId]
  //    AND keep full tag-preserving multi-choice recipes in recipesByResult for craft-planner.
  let craftingRecipesInjected = 0;
  const recipesByResult: Record<string, ModdedRecipe[]> = {};
  const expandedRecipes = new WeakSet<object>();
  // Reuse original snapshot references instead of duplicating tag combinations.
  const gridRecipeSources = new Map<string, RawRecipe>();
  const idToName = (id: unknown): string | null => {
    const def = items[scalarText(id)];
    if (isRecord(def)) {
      const defName = def['name'];
      if (defName) return normalizeItemName(defName);
    }
    return null;
  };
  const rawCrafting = snapshot['craftingRecipes'];
  for (const rawValue of isUnknownArray(rawCrafting) ? rawCrafting : []) {
    if (!isRecord(rawValue)) continue;
    const rec = rawValue as RawRecipe;
    const resId = Number(rec.resultId);
    if (!Number.isInteger(resId) || resId <= 0) continue;
    // Machine recipes expose ingredients for discovery, but do not describe
    // a grid. Only vanilla grid shapes can be handed to Mineflayer's crafter.
    if (rec.type === 'shaped' || rec.type === 'shapeless') {
      const variants = rec.type === 'shaped' ? expandShapedRecipe(rec) : expandShapelessRecipe(rec);
      if (!variants.length) continue;
      const existingRaw = recipes[String(resId)];
      const existing: unknown[] = isUnknownArray(existingRaw) ? [...existingRaw] : [];
      for (const variant of variants) {
        expandedRecipes.add(variant);
        existing.push(variant);
      }
      recipes[String(resId)] = existing;
      craftingRecipesInjected++;
    } else if (rec.type !== 'processing') continue;

    // Build full multi-choice planner entry (preserving every plank/log/tag alternative).
    const resName = normalizeItemName(firstTruthy(rec.result, idToName(resId)));
    if (resName) {
      const grouped = new Map<string, ModdedRecipeChoice>();
      let requiresTable = false;
      const addChoiceList = (idList: unknown): void => {
        if (!isUnknownArray(idList) || !idList.length) return;
        const names = [...new Set(idList
          .map((id) => idToName(id))
          .filter((name): name is string => Boolean(name)))];
        if (!names.length) return;
        const key = names.join('|');
        const current = grouped.get(key);
        if (current) current.count += 1;
        else grouped.set(key, { choices: names, count: 1 });
      };
      const inShape = rec.inShape;
      const ingredients = rec.ingredients;
      if (rec.type === 'shaped' && isUnknownArray(inShape)) {
        const height = inShape.length;
        const width = Math.max(0, ...inShape.map((row) => (isUnknownArray(row) ? row.length : 0)));
        requiresTable = height > 2 || width > 2;
        for (const row of inShape) {
          if (!isUnknownArray(row)) continue;
          for (const cell of row) addChoiceList(cell);
        }
      } else if (isUnknownArray(ingredients)) {
        requiresTable = ingredients.length > 4;
        for (const cell of ingredients) addChoiceList(cell);
      }
      if (grouped.size) {
        const recipeList = recipesByResult[resName] ?? [];
        const rawId = rec.id;
        const idPart = typeof rawId === 'string' && rawId
          ? rawId
          : typeof rawId === 'number' ? String(rawId) : `${resName}:${recipeList.length}`;
        const rawStation = rec.station;
        const entry: ModdedRecipe = {
          id: `modded:${idPart}`,
          result: resName,
          resultCount: Number(rec.count) || 1,
          requiresTable,
          ...(rawStation ? { station: normalizeItemName(rawStation) } : {}),
          ...(rec.type === 'processing' ? { processing: true } : {}),
          ingredients: [...grouped.values()],
        };
        recipesByResult[resName] = [...recipeList, entry];
        if (rec.type === 'shaped' || rec.type === 'shapeless') gridRecipeSources.set(entry.id, rec);
      }
    }
  }

  // Extract modded tags + dynamic planks/logs so craft/obtain planners natively recognize all modded woods.
  const tags: Record<string, string[]> = {};
  const rawTags = snapshot['tags'];
  if (isRecord(rawTags)) {
    for (const [key, list] of Object.entries(rawTags)) {
      if (!isUnknownArray(list)) continue;
      tags[key.toLowerCase().replace(/^#/, '')] = [...new Set(list
        .map(normalizeItemName)
        .filter((name) => Boolean(name)))];
    }
  }
  const moddedPlanks = new Set<string>(tags['minecraft:planks'] ?? []);
  const moddedLogs = new Set<string>([...(tags['minecraft:logs'] ?? []), ...(tags['minecraft:logs_that_burn'] ?? [])]);
  for (const name of Object.keys(itemsByNameLocal)) {
    if (name.endsWith('_planks')) moddedPlanks.add(name);
    if ((name.endsWith('_log') || name.endsWith('_stem')) && !shortNameOf(name).startsWith('stripped_')) moddedLogs.add(name);
  }

  // Ensure all vanilla #minecraft:planks recipes (stick, crafting_table, wooden_axe, chest, shield, etc.)
  // also have concrete Mineflayer variants for every modded plank — even against legacy v1 snapshots.
  const oakDef = itemsByName['oak_planks'];
  const spruceDef = itemsByName['spruce_planks'];
  const oakPlanksId = isRecord(oakDef) ? oakDef['id'] : undefined;
  const sprucePlanksId = isRecord(spruceDef) ? spruceDef['id'] : undefined;
  const moddedPlankIds = [...moddedPlanks]
    .filter((name) => name.includes(':'))
    .map((name) => {
      const def = itemsByName[name];
      return isRecord(def) ? def['id'] : undefined;
    })
    .filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0);
  if (oakPlanksId && sprucePlanksId && moddedPlankIds.length) {
    for (const [resIdStr, list] of Object.entries(recipes)) {
      if (!isUnknownArray(list) || list.length < 2) continue;
      const oakTemplate = list.find((entry) => recipeHasId(entry, oakPlanksId));
      const hasSpruce = list.some((entry) => recipeHasId(entry, sprucePlanksId));
      if (!oakTemplate || !hasSpruce) continue;
      const existingSig = new Set(list.map((entry) => JSON.stringify(recipeInputOf(entry))));
      const extended: unknown[] = [...list];
      for (const plankId of moddedPlankIds) {
        const variant = plankVariant(oakTemplate, oakPlanksId, plankId);
        if (!variant) continue;
        const signature = JSON.stringify(variant.part);
        if (!existingSig.has(signature)) {
          existingSig.add(signature);
          extended.push(variant.variant);
        }
      }
      if (extended.length > list.length) recipes[resIdStr] = extended;
    }
  }

  // Populate unified Chinese/English localization overlay from compat-mod snapshot.
  setDynamicLocalization({
    items: itemsByNameLocal,
    blocks: blocksByNameLocal,
    entities: entitiesByNameLocal,
  });

  // 5) Index modded smelting/blasting/smoking recipes
  const smeltingByOutput: Record<string, ModdedMiningRecipe[]> = {};
  let smeltingRecipesInjected = 0;
  const rawSmelting = snapshot['smeltingRecipes'];
  for (const rawValue of isUnknownArray(rawSmelting) ? rawSmelting : []) {
    if (!isRecord(rawValue)) continue;
    const raw = rawValue as RawSmelting;
    const output = normalizeItemName(raw.output);
    const rawInputs = raw.inputs;
    const inputs = (isUnknownArray(rawInputs) ? rawInputs : [])
      .map(normalizeItemName)
      .filter((name) => Boolean(name));
    if (!output || !inputs.length) continue;
    const rawStation = raw.station;
    const entry: ModdedMiningRecipe = {
      inputs,
      station: typeof rawStation === 'string' && rawStation ? rawStation : 'furnace',
      ...(typeof raw['id'] === 'string' ? { id: raw['id'] } : {}),
      ...(typeof raw['cookingTime'] === 'number' && Number.isFinite(raw['cookingTime']) && raw['cookingTime'] > 0
        ? { cookingTime: raw['cookingTime'] } : {}),
      ...(typeof raw['resultCount'] === 'number' && Number.isFinite(raw['resultCount']) && raw['resultCount'] > 0
        ? { resultCount: raw['resultCount'] } : {}),
      source: 'compat-registry',
      // Old bridge only exports a name and treats unsupported cooking
      // types as furnace. Retain it as a hint instead of claiming verified.
      stationVerified: raw['stationVerified'] === true,
      stackStateDependent: raw['stackStateDependent'] === true || inputs.includes(output),
    };
    smeltingByOutput[output] = [...(smeltingByOutput[output] ?? []), entry];
    const shortOutput = shortNameOf(output);
    if (shortOutput && shortOutput !== output) {
      smeltingByOutput[shortOutput] = [...(smeltingByOutput[shortOutput] ?? []), entry];
    }
    smeltingRecipesInjected++;
  }

  const meta = serverModInfo(snapshot);
  const summary: ModdedRegistrySummary = {
    ...meta.summary,
    loaded: true,
    source,
    url,
    fromCache,
    counts: {
      mods: meta.summary.mods.length,
      loadedMods: meta.loadedMods.length,
      guides: meta.guides.length,
      blocks: blocksInjected,
      blockStates: statesInjected,
      items: itemsInjected,
      entities: entitiesInjected,
      craftingRecipes: craftingRecipesInjected,
      smeltingRecipes: smeltingRecipesInjected,
    },
  };

  const handle: ModdedRegistryHandle = {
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
    gridRecipeSources,
    logs: [...moddedLogs],
    planks: [...moddedPlanks],
    tags,
    blocks: blocksByNameLocal,
    items: itemsByNameLocal,
    entities: entitiesByNameLocal,
    search({ query = '', kind = 'all', mod = '', limit = 100 }: ModdedRegistrySearchArgs = {}): ModdedRegistrySearchResult {
      const q = scalarText(firstTruthy(query, '')).trim().toLowerCase();
      const modPrefix = scalarText(firstTruthy(mod, '')).trim().toLowerCase();
      const lim = Math.max(1, Math.min(200, Number(limit) || 100));
      const matches = (entry: unknown): boolean => {
        if (!isRecord(entry)) return false;
        const n = scalarText(entry['name']).toLowerCase();
        const displayName = scalarText(entry['displayName']).toLowerCase();
        const zhName = scalarText(entry['zhName']).toLowerCase();
        const description = scalarText(entry['description']).toLowerCase();
        if (modPrefix && !n.startsWith(`${modPrefix}:`)) return false;
        if (q && !n.includes(q) && !displayName.includes(q) && !zhName.includes(q) && !description.includes(q)) return false;
        return true;
      };
      const result: ModdedRegistrySearchResult = { ok: true, summary, query: q, mod: modPrefix || null, limit: lim };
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
        result.craftingRecipes = (isUnknownArray(rawCrafting) ? rawCrafting : [])
          .filter((recipe) => {
            if (!isRecord(recipe)) return false;
            const resultName = scalarText(recipe['result']).toLowerCase();
            const recipeId = scalarText(recipe['id']).toLowerCase();
            if (modPrefix && !resultName.startsWith(`${modPrefix}:`) && !recipeId.startsWith(`${modPrefix}:`)) return false;
            if (q && !resultName.includes(q) && !recipeId.includes(q)) return false;
            return true;
          })
          .slice(0, lim);
        result.smeltingRecipes = (isUnknownArray(rawSmelting) ? rawSmelting : [])
          .filter((recipe) => {
            if (!isRecord(recipe)) return false;
            const resultName = scalarText(recipe['output']).toLowerCase();
            const rawInputList = recipe['inputs'];
            const inputs = (isUnknownArray(rawInputList) ? rawInputList : [])
              .map(scalarText)
              .join(',')
              .toLowerCase();
            if (modPrefix && !resultName.startsWith(`${modPrefix}:`) && !inputs.includes(`${modPrefix}:`)) return false;
            if (q && !resultName.includes(q) && !inputs.includes(q)) return false;
            return true;
          })
          .slice(0, lim);
      }
      return result;
    },
  };

  if ((typeof bot === 'object' && bot !== null) || typeof bot === 'function') {
    Reflect.set(bot, '_moddedRegistry', handle);
  }
  return handle;
}
