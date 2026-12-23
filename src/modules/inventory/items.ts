/**
 * Pure item queries and selection rules (zero I/O).
 *
 * Food/equipment scoring is delegated to the knowledge module so vanilla and
 * modded metadata stay in one place. The dangerous-health boundary and the
 * "prefer normal food unless health is low" rule intentionally mirror the
 * legacy inventory skill.
 */
import { foodScore, normalizeItemName, scoreEquipmentItem } from '../knowledge/index.ts';
import { isRecord, isUnknownArray } from './guards.ts';
import type { FoodEntry, InventoryItemView, ItemSelectionSummary } from './types.ts';

/** A full player inventory (36 stacks of 64); drop/craft requests use deltas. */
export const MAX_INVENTORY_COUNT = 36 * 64;

export const DANGER_HEALTH = 10;

export const EQUIPMENT_CATEGORIES: readonly string[] = ['pickaxe', 'axe', 'shovel', 'hoe', 'sword'];

export interface ArmorSlot {
  readonly category: string;
  readonly destination: string;
}

export const ARMOR_SLOTS: readonly ArmorSlot[] = [
  { category: 'helmet', destination: 'head' },
  { category: 'chestplate', destination: 'torso' },
  { category: 'leggings', destination: 'legs' },
  { category: 'boots', destination: 'feet' },
];

const SMART_EQUIP_CATEGORIES: Readonly<Record<string, string>> = {
  best_pickaxe: 'pickaxe',
  pickaxe: 'pickaxe',
  best_axe: 'axe',
  axe: 'axe',
  best_shovel: 'shovel',
  shovel: 'shovel',
  best_hoe: 'hoe',
  hoe: 'hoe',
  best_sword: 'sword',
  sword: 'sword',
  weapon: 'sword',
  best_food: 'food',
  food: 'food',
  shield: 'shield',
  torch: 'torch',
};

const GOLDEN_APPLE_NAMES: ReadonlySet<string> = new Set([
  'golden_apple',
  'enchanted_golden_apple',
]);

function itemViewOf(raw: unknown): InventoryItemView | null {
  if (!isRecord(raw)) return null;
  const rawName = raw['name'];
  const name = typeof rawName === 'string' ? rawName : normalizeItemName(rawName);
  if (!name) return null;
  const countValue = Number(raw['count'] ?? 0);
  const count = Number.isFinite(countValue) ? countValue : 0;
  const rawDisplayName = raw['displayName'];
  const rawSlot = raw['slot'];
  const slot = typeof rawSlot === 'number' && Number.isFinite(rawSlot) ? rawSlot : undefined;
  return {
    name,
    count,
    ...(typeof rawDisplayName === 'string' ? { displayName: rawDisplayName } : {}),
    ...(slot !== undefined ? { slot } : {}),
  };
}

/** Normalize a backend inventory snapshot into validated item views. */
export function inventoryItems(inventory: unknown): readonly InventoryItemView[] {
  if (!isRecord(inventory)) return [];
  const rawItems = inventory['items'];
  if (!isUnknownArray(rawItems)) return [];
  const items: InventoryItemView[] = [];
  for (const raw of rawItems) {
    const view = itemViewOf(raw);
    if (view) items.push(view);
  }
  return items;
}

/** Read the `counts` map when present; absent/malformed maps yield `{}`. */
export function inventoryCounts(inventory: unknown): Readonly<Record<string, number>> {
  if (!isRecord(inventory)) return {};
  const rawCounts = inventory['counts'];
  if (isRecord(rawCounts)) {
    const counts: Record<string, number> = {};
    for (const [name, value] of Object.entries(rawCounts)) {
      const count = Number(value);
      if (Number.isFinite(count)) counts[name] = count;
    }
    return counts;
  }
  return {};
}

/**
 * Exact legacy count lookup: `counts` wins when it is an object (even an empty
 * one), otherwise matching `items` are summed, otherwise `null` means
 * "unknown". Zero means the inventory is known not to contain the item.
 */
export function inventoryCountOf(inventory: unknown, itemName: string): number | null {
  if (!isRecord(inventory)) return null;
  const counts = inventory['counts'];
  if (counts && typeof counts === 'object') {
    const raw = isRecord(counts) ? counts[itemName] : undefined;
    const count = Number(raw ?? 0);
    return Number.isFinite(count) ? count : 0;
  }
  const rawItems = inventory['items'];
  if (isUnknownArray(rawItems)) {
    let seen = false;
    let total = 0;
    for (const raw of rawItems) {
      if (!isRecord(raw)) continue;
      if (normalizeItemName(raw['name']) !== itemName) continue;
      seen = true;
      total += Number(raw['count'] ?? 0) || 0;
    }
    if (seen) return total;
  }
  return null;
}

/** True when the inventory is known to hold at least `required` of an item. */
export function hasEnoughItem(inventory: unknown, itemName: string, required: number): boolean {
  const count = inventoryCountOf(inventory, itemName);
  return count !== null && count >= required;
}

/** Highest-scoring item for an equipment category (first on ties, like legacy). */
export function bestEquipmentItem(
  items: readonly InventoryItemView[],
  category: string,
): InventoryItemView | null {
  let best: InventoryItemView | null = null;
  let bestScore = 0;
  for (const item of items) {
    const score = scoreEquipmentItem(item.name, category);
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

/** Edible inventory items sorted by food score descending (stable on ties). */
export function foodEntries(items: readonly InventoryItemView[]): readonly FoodEntry[] {
  const entries: FoodEntry[] = [];
  for (const item of items) {
    const score = foodScore(item.name);
    if (score > 0) entries.push({ name: item.name, count: item.count, score });
  }
  entries.sort((a, b) => b.score - a.score);
  return entries;
}

export function summarizeItems(items: readonly InventoryItemView[]): ItemSelectionSummary {
  const bestTools: Record<string, string> = {};
  for (const category of EQUIPMENT_CATEGORIES) {
    const best = bestEquipmentItem(items, category);
    if (best) bestTools[category] = best.name;
  }
  return { bestTools, foods: foodEntries(items) };
}

export function equipmentCategoryOf(selector: string): string | null {
  return SMART_EQUIP_CATEGORIES[selector] ?? null;
}

/**
 * Candidate food names in preference order.
 *
 * Normal food is preferred while health is above the danger threshold; at or
 * below it, or when only golden apples exist, every food (including golden
 * apples) competes by score.
 */
export function foodCandidateNames(
  items: readonly InventoryItemView[],
  health: number,
): readonly string[] {
  const foods = foodEntries(items);
  const normalFoods = foods.filter((entry) => !GOLDEN_APPLE_NAMES.has(normalizeItemName(entry.name)));
  const candidates = health > DANGER_HEALTH && normalFoods.length > 0 ? normalFoods : foods;
  const names: string[] = [];
  for (const entry of candidates) {
    if (!names.includes(entry.name)) names.push(entry.name);
  }
  return names;
}

export function isGoldenAppleFood(name: string): boolean {
  return GOLDEN_APPLE_NAMES.has(normalizeItemName(name));
}
