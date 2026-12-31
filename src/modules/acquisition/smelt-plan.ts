/**
 * Pure planning helpers extracted from the legacy smelt skill: recipe
 * filtering, station selection, start-input selection and the `plan` action
 * payload. Furnace discovery, menus and item movement stay outside this file.
 */
import { FURNACE_BLOCKS, FUEL_ITEMS, normalizeItemName } from '../knowledge/index.ts';
import type { CountMap, RecipeLookup, SmeltingRecipeInput, WorkstationRef } from './types.ts';

export interface SmeltInventoryFuel {
  readonly item: string;
  readonly count: number;
}

export interface SmeltPlanResult {
  readonly ok: true;
  readonly action: 'plan';
  readonly item: string | null;
  readonly furnacesFound: number;
  readonly nearestFurnace: WorkstationRef | null;
  readonly smeltingRecipes: readonly SmeltingRecipeInput[];
  readonly fuelsInInventory: SmeltInventoryFuel[];
  readonly automaticRecipeCount: number;
  readonly recipeHint?: string;
}

export interface BuildSmeltPlanInput {
  readonly item?: string | null | undefined;
  readonly input?: string | null | undefined;
  readonly recipes?: RecipeLookup | null | undefined;
  readonly furnaces?: readonly WorkstationRef[] | null | undefined;
  readonly inventoryCounts?: CountMap | null | undefined;
}

export interface SelectSmeltInputArgs {
  readonly recipes?: RecipeLookup | null | undefined;
  readonly input?: string | null | undefined;
  readonly station: string;
  readonly inventoryCounts?: CountMap | null | undefined;
}

function firstNonEmpty(value: string | null | undefined, fallback: string): string {
  if (value) return value;
  return fallback;
}

/** Smelting recipes compatible with an optional normalized input item. */
export function selectSmeltRecipes(
  recipes: RecipeLookup | null | undefined,
  input?: string | null,
): SmeltingRecipeInput[] {
  const wanted = normalizeItemName(input);
  return [...(recipes?.smelting ?? [])].filter(
    (recipe) => !wanted || (recipe.inputs?.includes(wanted) ?? false),
  );
}

/** Name/count-only acquisition cannot choose a stateful stack or use a campfire menu. */
export function isAutomaticSmeltRecipe(recipe: SmeltingRecipeInput): boolean {
  const result = normalizeItemName(recipe.result);
  return recipe.stackStateDependent !== true
    && (!result || !(recipe.inputs ?? []).some((input) => normalizeItemName(input) === result))
    && FURNACE_BLOCKS.includes(firstNonEmpty(recipe.station, 'furnace'));
}

/**
 * Stations compatible with the requested item/input; falls back to every
 * furnace-class block when no recipe narrows the selection.
 */
export function smeltStations(
  recipes: RecipeLookup | null | undefined,
  input?: string | null,
): string[] {
  const compatible = selectSmeltRecipes(recipes, input).filter(isAutomaticSmeltRecipe);
  if (compatible.length > 0) {
    return [...new Set(compatible.map((recipe) => firstNonEmpty(recipe.station, 'furnace')))];
  }
  return [...FURNACE_BLOCKS];
}

/**
 * Pick the smelt start input: explicit input wins, otherwise the compatible
 * station input with the largest inventory stock (stable for ties).
 */
export function selectSmeltInput(args: SelectSmeltInputArgs): string | null {
  const explicit = normalizeItemName(args.input);
  const compatible = selectSmeltRecipes(args.recipes, explicit).filter(isAutomaticSmeltRecipe);
  const inputs = compatible
    .filter((recipe) => firstNonEmpty(recipe.station, 'furnace') === args.station)
    .flatMap((recipe) => (recipe.inputs ?? []).filter((value): value is string => typeof value === 'string'));
  if (explicit) return explicit;
  const counts = args.inventoryCounts ?? {};
  const sorted = [...inputs].sort((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0));
  return sorted[0] ?? null;
}

/** Build the legacy `smelt` `plan` action result from snapshots. */
export function buildSmeltPlan(input: BuildSmeltPlanInput): SmeltPlanResult {
  const requestedItem = input.item ? normalizeItemName(input.item) : null;
  const baseRecipes = input.recipes ?? null;
  const filtered = input.input ? selectSmeltRecipes(baseRecipes, input.input) : (baseRecipes?.smelting ?? []);
  const furnaces = input.furnaces ?? [];
  const counts = input.inventoryCounts ?? {};
  const fuelsInInventory: SmeltInventoryFuel[] = [];
  for (const fuel of Object.keys(FUEL_ITEMS)) {
    const count = counts[fuel] ?? 0;
    if (count > 0) fuelsInInventory.push({ item: fuel, count });
  }
  const automaticRecipeCount = filtered.filter(isAutomaticSmeltRecipe).length;
  const recipeHint = filtered.length === 0
    ? 'No indexed recipe. Server recipes may be unavailable; check the actual furnace menu.'
    : automaticRecipeCount !== filtered.length
      ? 'Some recipes require stack state/component selection or a non-furnace station. Item IDs alone cannot verify a transformation; use the appropriate actual menu and select the known input stack. Legacy compatibility data may not verify the station.'
      : undefined;
  return {
    ok: true,
    action: 'plan',
    item: requestedItem,
    furnacesFound: furnaces.length,
    nearestFurnace: furnaces[0] ?? null,
    smeltingRecipes: filtered,
    automaticRecipeCount,
    ...(recipeHint !== undefined ? { recipeHint } : {}),
    fuelsInInventory,
  };
}
