/**
 * Runtime guards and pure converters for the acquisition execution layer.
 *
 * Backend/port payloads are validated as `unknown` at the module boundary and
 * converted into the narrow plain-data views used by the services. No effect
 * or platform API is touched here.
 */
import { CODES, AgentError } from '../../shared/errors.ts';
import { normalizeItemName } from '../knowledge/index.ts';
import type { CraftContextBlock } from './craft-context.ts';
import type {
  CraftingRecipe,
  RecipeIngredient,
  RecipeLookup,
  SmeltingRecipeInput,
  Vec3,
} from './types.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error['message'] === 'string') return error['message'];
  if (typeof error === 'string') return error;
  return 'Unknown acquisition operation error';
}

/** Same rounding/clamping semantics as the legacy skill helper. */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

export function textOf(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return fallback;
}

export function toVec3(value: unknown): Vec3 | null {
  if (!isRecord(value)) return null;
  const x = Number(value['x']);
  const y = Number(value['y']);
  const z = Number(value['z']);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

export function floorVec3(pos: Vec3): Vec3 {
  return { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
}

export function toActionError(error: unknown, fallbackCode: string = CODES.ACTION_FAILED): AgentError {
  if (error instanceof AgentError) return error;
  const message = errorMessageOf(error);
  return new AgentError(fallbackCode, message, { cause: message });
}

export interface ParsedInventoryItem {
  readonly name: string;
  readonly count: number;
  readonly slot: number | null;
}

export interface ParsedInventoryView {
  readonly counts: Readonly<Record<string, number>>;
  readonly items: readonly ParsedInventoryItem[];
  readonly emptySlots: number | null;
  readonly raw: unknown;
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function readFiniteInt(value: unknown): number | null {
  const n = readFiniteNumber(value);
  return n === null ? null : Math.floor(n);
}

export function parseCountMap(raw: unknown): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!isRecord(raw)) return counts;
  for (const [key, value] of Object.entries(raw)) {
    const name = normalizeItemName(key);
    if (!name) continue;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) continue;
    counts[name] = (counts[name] ?? 0) + numeric;
  }
  return counts;
}

export function parseInventory(raw: unknown): ParsedInventoryView {
  if (!isRecord(raw)) {
    return { counts: {}, items: [], emptySlots: null, raw };
  }
  const items: ParsedInventoryItem[] = [];
  if (isUnknownArray(raw['items'])) {
    for (const entry of raw['items']) {
      if (!isRecord(entry)) continue;
      const nameRaw = entry['name'];
      if (typeof nameRaw !== 'string') continue;
      const name = normalizeItemName(nameRaw);
      if (!name) continue;
      const countRaw = Number(entry['count']);
      const count = Number.isFinite(countRaw) && countRaw > 0 ? countRaw : 1;
      const slot = readFiniteInt(entry['slot']);
      items.push({ name, count, slot });
    }
  }
  let counts: Record<string, number>;
  if (isRecord(raw['counts'])) {
    counts = parseCountMap(raw['counts']);
  } else {
    counts = {};
    for (const item of items) {
      counts[item.name] = (counts[item.name] ?? 0) + item.count;
    }
  }
  const emptySlots = readFiniteInt(raw['emptySlots']);
  return {
    counts,
    items,
    emptySlots: emptySlots === null ? null : Math.max(0, emptySlots),
    raw,
  };
}

export function inventoryCount(view: ParsedInventoryView, item: string): number {
  return view.counts[normalizeItemName(item)] ?? 0;
}

export function inventorySnapshot(view: ParsedInventoryView): unknown {
  return isRecord(view.raw) ? view.raw : { counts: view.counts };
}

export interface ParsedContainerItem {
  readonly name: string;
  readonly count: number;
  readonly raw: unknown;
}

export interface ParsedContainerSlot {
  readonly index: number;
  readonly isPlayerSlot: boolean;
  readonly item: ParsedContainerItem | null;
}

export interface ParsedContainerView {
  readonly open: boolean;
  readonly slots: readonly ParsedContainerSlot[];
}

function parseSlotItem(raw: unknown): ParsedContainerItem | null {
  if (!isRecord(raw)) return null;
  const nameRaw = raw['name'];
  if (typeof nameRaw !== 'string') return null;
  const name = normalizeItemName(nameRaw);
  if (!name) return null;
  const countRaw = Number(raw['count']);
  const count = Number.isFinite(countRaw) && countRaw > 0 ? countRaw : 1;
  return { name, count, raw };
}

export function parseContainerView(raw: unknown): ParsedContainerView {
  if (!isRecord(raw)) return { open: false, slots: [] };
  const slots: ParsedContainerSlot[] = [];
  if (isUnknownArray(raw['slots'])) {
    for (const [index, rawSlot] of raw['slots'].entries()) {
      if (!isRecord(rawSlot)) continue;
      const slotIndex = readFiniteInt(rawSlot['index']) ?? index;
      slots.push({
        index: slotIndex,
        isPlayerSlot: rawSlot['isPlayerSlot'] === true,
        item: parseSlotItem(rawSlot['item']),
      });
    }
  }
  return { open: raw['open'] === true, slots };
}

export function parseMovedCount(raw: unknown): number {
  const direct = readFiniteNumber(raw);
  if (direct !== null) return Math.max(0, Math.floor(direct));
  if (!isRecord(raw)) return 0;
  const moved = readFiniteNumber(raw['moved']) ?? readFiniteNumber(raw['count']);
  return moved === null ? 0 : Math.max(0, Math.floor(moved));
}

export function parseWithdrawn(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(raw) || !isRecord(raw['withdrawn'])) return out;
  for (const [key, value] of Object.entries(raw['withdrawn'])) {
    const name = normalizeItemName(key);
    if (!name) continue;
    const count = Number(value);
    if (!Number.isFinite(count) || count <= 0) continue;
    out[name] = (out[name] ?? 0) + count;
  }
  return out;
}

export function parseWorkstationPosition(raw: unknown): Vec3 | null {
  const pos = toVec3(raw);
  return pos === null ? null : floorVec3(pos);
}

export function parseWorkstationName(raw: unknown, fallback: string): string {
  if (isRecord(raw) && typeof raw['name'] === 'string') {
    const name = normalizeItemName(raw['name']);
    if (name) return name;
  }
  return fallback;
}

export function readOk(value: unknown): boolean | undefined {
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') return undefined;
  return value['ok'];
}

/* ----------------------------- recipe lookup ----------------------------- */

function parseStringList(value: unknown): string[] {
  if (!isUnknownArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const name = normalizeItemName(entry);
    if (name) out.push(name);
  }
  return out;
}

function parseRecipeIngredient(value: unknown): RecipeIngredient | null {
  if (!isRecord(value)) return null;
  const choices = parseStringList(value['choices']);
  const rawCount = Number(value['count']);
  const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;
  return { choices, count };
}

function parseCraftingRecipe(value: unknown): CraftingRecipe | null {
  if (!isRecord(value)) return null;
  const rawResult = value['result'];
  if (typeof rawResult !== 'string') return null;
  const result = normalizeItemName(rawResult);
  if (!result) return null;
  const ingredients: RecipeIngredient[] = [];
  if (isUnknownArray(value['ingredients'])) {
    for (const rawIngredient of value['ingredients']) {
      const ingredient = parseRecipeIngredient(rawIngredient);
      if (ingredient !== null) ingredients.push(ingredient);
    }
  }
  const rawResultCount = Number(value['resultCount']);
  const resultCount = Number.isFinite(rawResultCount) && rawResultCount > 0 ? rawResultCount : 1;
  const rawStation = value['station'];
  const rawId = value['id'];
  return {
    id: typeof rawId === 'string' ? rawId : null,
    result,
    resultCount,
    station: typeof rawStation === 'string' && normalizeItemName(rawStation)
      ? normalizeItemName(rawStation)
      : null,
    processing: value['processing'] === true,
    requiresTable: value['requiresTable'] === true,
    ingredients,
  };
}

function parseSmeltingRecipe(value: unknown): SmeltingRecipeInput | null {
  if (!isRecord(value)) return null;
  const inputs = parseStringList(value['inputs']);
  if (inputs.length === 0) return null;
  const rawResult = value['result'];
  const rawStation = value['station'];
  const rawId = value['id'];
  const rawResultCount = Number(value['resultCount']);
  const resultCount = Number.isFinite(rawResultCount) && rawResultCount > 0 ? rawResultCount : 1;
  return {
    inputs,
    station: typeof rawStation === 'string' && normalizeItemName(rawStation)
      ? normalizeItemName(rawStation)
      : null,
    result: typeof rawResult === 'string' ? normalizeItemName(rawResult) : null,
    resultCount,
    id: typeof rawId === 'string' ? rawId : null,
    ...(typeof value['cookingTime'] === 'number' && Number.isFinite(value['cookingTime']) && value['cookingTime'] > 0
      ? { cookingTime: value['cookingTime'] } : {}),
    ...(typeof value['source'] === 'string' ? { source: value['source'] } : {}),
    ...(typeof value['stationVerified'] === 'boolean' ? { stationVerified: value['stationVerified'] } : {}),
    stackStateDependent: value['stackStateDependent'] === true
      || (typeof rawResult === 'string' && inputs.includes(normalizeItemName(rawResult))),
  };
}

export function parseRecipeLookup(raw: unknown): RecipeLookup {
  if (!isRecord(raw)) return { crafting: [], smelting: [] };
  const crafting: CraftingRecipe[] = [];
  if (isUnknownArray(raw['crafting'])) {
    for (const entry of raw['crafting']) {
      const recipe = parseCraftingRecipe(entry);
      if (recipe !== null) crafting.push(recipe);
    }
  }
  const smelting: SmeltingRecipeInput[] = [];
  if (isUnknownArray(raw['smelting'])) {
    for (const entry of raw['smelting']) {
      const recipe = parseSmeltingRecipe(entry);
      if (recipe !== null) smelting.push(recipe);
    }
  }
  return { crafting, smelting };
}

/* --------------------------- block / entity views -------------------------- */

export function parseCraftContextBlocks(
  raw: unknown,
  fallbackPositions?: readonly Vec3[],
): CraftContextBlock[] {
  const rawList: readonly unknown[] = isUnknownArray(raw)
    ? raw
    : isRecord(raw) && isUnknownArray(raw['blocks'])
      ? raw['blocks']
      : [];
  const blocks: CraftContextBlock[] = [];
  const length = Math.max(rawList.length, fallbackPositions?.length ?? 0);
  for (let i = 0; i < length; i++) {
    const entry = rawList[i];
    if (isRecord(entry)) {
      const pos = toVec3(entry);
      if (pos !== null) {
        const nameRaw = entry['name'];
        const name = typeof nameRaw === 'string' ? normalizeItemName(nameRaw) : '';
        const distance = readFiniteNumber(entry['distance']);
        blocks.push({
          x: Math.floor(pos.x),
          y: Math.floor(pos.y),
          z: Math.floor(pos.z),
          ...(name ? { name } : {}),
          distance,
          ...(typeof entry['loaded'] === 'boolean' ? { loaded: entry['loaded'] } : {}),
          ...(typeof entry['missing'] === 'boolean' ? { missing: entry['missing'] } : {}),
          ...(typeof entry['remembered'] === 'boolean' ? { remembered: entry['remembered'] } : {}),
        });
        continue;
      }
    }
    const fallback = fallbackPositions?.[i];
    if (fallback) {
      blocks.push({
        x: Math.floor(fallback.x),
        y: Math.floor(fallback.y),
        z: Math.floor(fallback.z),
        loaded: false,
      });
    }
  }
  return blocks;
}

/* ------------------------------ error details ----------------------------- */

export function approachFailureReason(error: unknown): string {
  if (error instanceof AgentError) {
    const details = error.details;
    if (isRecord(details)) {
      if (typeof details['reason'] === 'string' && details['reason']) return details['reason'];
      const navResult = details['navResult'];
      if (isRecord(navResult)) {
        const navError = navResult['error'];
        if (isRecord(navError) && typeof navError['reason'] === 'string' && navError['reason']) {
          return navError['reason'];
        }
      }
    }
    if (error.code) return error.code;
  }
  if (isRecord(error) && typeof error['code'] === 'string' && error['code']) return error['code'];
  return 'NAVIGATION_FAILED';
}

export interface StepFailureView {
  readonly code: string;
  readonly message: string;
  readonly reason?: string | undefined;
  readonly details?: unknown;
}

/** Parse a failed step result (`{ ok: false, error?: {...} }`). */
export function stepFailureOf(result: unknown, stepId: string): StepFailureView | null {
  if (!isRecord(result) || result['ok'] !== false) return null;
  const rawError = result['error'];
  const errorRecord = isRecord(rawError) ? rawError : null;
  const rawCode = errorRecord?.['code'];
  const code = typeof rawCode === 'string' && rawCode ? rawCode : CODES.ACTION_FAILED;
  const rawMessage = errorRecord?.['message'];
  const message = typeof rawMessage === 'string' && rawMessage
    ? rawMessage
    : typeof result['message'] === 'string' && result['message']
      ? result['message']
      : `Step "${stepId}" returned ok=false`;
  const details = errorRecord?.['details'];
  const rawReason = errorRecord?.['reason'];
  const reason = typeof rawReason === 'string'
    ? rawReason
    : isRecord(details) && typeof details['reason'] === 'string'
      ? details['reason']
      : undefined;
  return {
    code,
    message,
    ...(reason !== undefined ? { reason } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

/* ------------------------- $steps / $prev interpolation -------------------- */

export interface StepInterpolationContext {
  readonly steps: Readonly<Record<string, unknown>>;
  readonly prev: unknown;
}

const EXACT_REFERENCE = /^\$(prev|steps)(\.[A-Za-z0-9_-]+)*$/;
const INLINE_REFERENCE = /\$(?:prev|steps)(?:\.[A-Za-z0-9_-]+)+/g;

function getByPath(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function resolveReference(reference: string, context: StepInterpolationContext): unknown {
  if (reference === '$prev') return context.prev;
  if (reference.startsWith('$prev.')) {
    return getByPath(context.prev, reference.slice('$prev.'.length).split('.'));
  }
  if (reference.startsWith('$steps.')) {
    const rest = reference.slice('$steps.'.length);
    const dot = rest.indexOf('.');
    if (dot < 0) return context.steps[rest];
    const stepId = rest.slice(0, dot);
    return getByPath(context.steps[stepId], rest.slice(dot + 1).split('.'));
  }
  return undefined;
}

function referenceText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

/** Resolve legacy `$steps.<id>.<path>` and `$prev.<path>` references in args. */
export function interpolateStepArgs(value: unknown, context: StepInterpolationContext): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (EXACT_REFERENCE.test(trimmed)) {
      const resolved = resolveReference(trimmed, context);
      return resolved !== undefined ? resolved : value;
    }
    return value.replace(INLINE_REFERENCE, (match) => {
      const resolved = resolveReference(match, context);
      return referenceText(resolved) ?? match;
    });
  }
  if (isUnknownArray(value)) {
    return value.map((entry) => interpolateStepArgs(entry, context));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = interpolateStepArgs(entry, context);
    }
    return out;
  }
  return value;
}
