/** Inventory-only joint allocation for fixed, executable grid recipes.
 * It intentionally does not solve the recursive recipe graph or flexible tags.
 * Search operates on batch counts against one reversible stock ledger.
 */
import { normalizeItemName } from '../knowledge/index.ts';
import type { CraftingRecipe, CountMap, CraftCombinationPlan, CraftCombinationStep, EvaluatedRecipe, MaterialUse } from './types.ts';

const MAX_CANDIDATES = 24;
const MAX_STATES = 768;

export interface FixedGridCandidate {
  readonly recipeIndex: number;
  readonly recipeId: string;
  readonly resultCount: number;
  readonly requiresTable: boolean;
  readonly materials: MaterialUse[];
  readonly unitsPerOperation: number;
}

interface Cost {
  readonly ops: number;
  readonly excess: number;
  readonly materials: number;
}

function compareCost(a: Cost, b: Cost): number {
  return a.ops - b.ops || a.excess - b.excess || a.materials - b.materials;
}

export function fixedCandidate(recipe: CraftingRecipe, recipeIndex: number, item: string, tableReady: boolean): FixedGridCandidate | null {
  const id = recipe.id;
  const yieldCount = recipe.resultCount;
  if (typeof id !== 'string'
      || !(id.startsWith('mineflayer:') || id.startsWith('modded:'))
      || recipe.processing || normalizeItemName(recipe.result) !== item
      || typeof yieldCount !== 'number' || !Number.isSafeInteger(yieldCount) || yieldCount < 1 || yieldCount > 64
      || (recipe.requiresTable && !tableReady) || !recipe.ingredients?.length) return null;
  const counts = new Map<string, number>();
  for (const ingredient of recipe.ingredients) {
    const choices = [...new Set((ingredient.choices ?? []).map(normalizeItemName).filter(Boolean))];
    const choice = choices[0];
    const count = ingredient.count;
    // A preferred list is not a hard slot assignment. Don't speculate about
    // tags or recipes that consume their own target in this direct solver.
    if (choices.length !== 1 || choice === undefined || choice === item
        || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 9) return null;
    counts.set(choice, (counts.get(choice) ?? 0) + count);
  }
  const materials = [...counts].map(([name, count]) => ({ item: name, count }));
  const unitsPerOperation = materials.reduce((sum, m) => sum + m.count, 0);
  if (unitsPerOperation > 9) return null;
  return { recipeIndex, recipeId: id, resultCount: yieldCount, requiresTable: recipe.requiresTable === true, materials, unitsPerOperation };
}

function maximumOps(candidate: FixedGridCandidate, stock: ReadonlyMap<string, number>): number {
  let ops = Infinity;
  for (const { item, count } of candidate.materials) ops = Math.min(ops, Math.floor((stock.get(item) ?? 0) / count));
  return ops;
}

export function findDirectCombination(
  recipes: readonly CraftingRecipe[],
  item: string,
  desiredCount: number,
  inventory: CountMap,
  tableReady: boolean,
  directSingles: readonly EvaluatedRecipe[],
): { readonly plan: CraftCombinationPlan | null; readonly searchLimited: boolean } {
  const stock = new Map<string, number>();
  for (const [name, count] of Object.entries(inventory)) {
    if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) stock.set(name, count);
  }
  const idCounts = new Map<string, number>();
  for (const recipe of recipes) if (recipe.id) idCounts.set(recipe.id, (idCounts.get(recipe.id) ?? 0) + 1);
  const candidates = recipes.flatMap((recipe, i) => {
    const candidate = fixedCandidate(recipe, i, item, tableReady);
    return candidate !== null && idCounts.get(candidate.recipeId) === 1 && maximumOps(candidate, stock) > 0 ? [candidate] : [];
  }).sort((a, b) => b.resultCount - a.resultCount || a.unitsPerOperation - b.unitsPerOperation || a.recipeIndex - b.recipeIndex);
  if (candidates.length < 2) return { plan: null, searchLimited: false };
  // A complete direct single is preferred on a cost tie. It may support a
  // real flexible tag that this deliberately narrower solver cannot allocate.
  let incumbent: Cost | null = null;
  for (const single of directSingles) {
    const cost = {
      ops: single.craftOps,
      excess: single.willProduce - desiredCount,
      materials: single.ingredients.reduce((sum, ing) => sum + ing.need, 0),
    };
    if (incumbent === null || compareCost(cost, incumbent) < 0) incumbent = cost;
  }
  const top = candidates[0];
  if (!top) return { plan: null, searchLimited: false };
  // Fast path: a single already proves the three primary lower bounds.
  const minimumUnits = candidates.reduce((minimum, candidate) => Math.min(minimum, candidate.unitsPerOperation), Infinity);
  if (incumbent !== null && (incumbent.ops < 2
      || incumbent.ops < Math.ceil(desiredCount / top.resultCount)
      || (incumbent.ops === Math.ceil(desiredCount / top.resultCount)
        && incumbent.excess === 0 && incumbent.materials <= incumbent.ops * minimumUnits))) {
    return { plan: null, searchLimited: false };
  }

  let limited = candidates.length > MAX_CANDIDATES;
  const active = candidates.slice(0, MAX_CANDIDATES);
  let states = 0;
  let best: CraftCombinationPlan | null = null;
  const steps: CraftCombinationStep[] = [];
  const betterTie = (left: readonly CraftCombinationStep[], right: readonly CraftCombinationStep[]): boolean => {
    const a = [...left].sort((x, y) => x.recipeIndex - y.recipeIndex);
    const b = [...right].sort((x, y) => x.recipeIndex - y.recipeIndex);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const x = a[i];
      const y = b[i];
      if (!x || !y) break;
      if (x.recipeIndex !== y.recipeIndex) return x.recipeIndex < y.recipeIndex;
      if (x.craftOps !== y.craftOps) return x.craftOps > y.craftOps;
    }
    return a.length < b.length;
  };

  function visit(i: number, produced: number, ops: number, units: number): void {
    if (states >= MAX_STATES) { limited = true; return; }
    states += 1;
    if (produced >= desiredCount) {
      if (steps.length < 2) return;
      const cost = { ops, excess: produced - desiredCount, materials: units };
      const difference = incumbent === null ? -1 : compareCost(cost, incumbent);
      if (difference > 0 || (difference === 0 && (best === null || !betterTie(steps, best.steps)))) return;
      incumbent = cost;
      const total = new Map<string, number>();
      for (const step of steps) {
        for (const material of step.materialsPerOperation) {
          total.set(material.item, (total.get(material.item) ?? 0) + material.count * step.craftOps);
        }
      }
      best = {
        craftOps: ops,
        willProduce: produced,
        requiresTable: steps.some((step) => step.requiresTable),
        steps: [...steps],
        materials: [...total].map(([name, count]) => ({ item: name, count })),
      };
      return;
    }
    const candidate = active[i];
    if (!candidate) return;
    const need = desiredCount - produced;
    if (incumbent !== null && ops + Math.ceil(need / candidate.resultCount) > incumbent.ops) return;
    // Independent capacities deliberately overestimate achievable output.
    // They are only an admissible pruning upper bound, never a feasibility
    // allocation. Actual branches debit the aggregate shared stock.
    let optimistic = 0;
    for (let j = i; j < active.length; j++) {
      const next = active[j];
      if (!next) break;
      optimistic += maximumOps(next, stock) * next.resultCount;
      if (optimistic >= need) break;
    }
    if (optimistic < need) return;
    const max = Math.min(maximumOps(candidate, stock), Math.ceil(need / candidate.resultCount),
      incumbent === null ? Infinity : incumbent.ops - ops);
    // Explore large batches and the skip branch early. Then vary allocations
    // from alternating ends under one global state budget (no unit-op graph).
    for (let choice = 0; choice <= max; choice++) {
      if (states >= MAX_STATES) { limited = true; return; }
      const n = choice % 2 === 0 ? max - choice / 2 : (choice - 1) / 2;
      if (n > 0) {
        for (const { item: name, count } of candidate.materials) stock.set(name, (stock.get(name) ?? 0) - n * count);
        steps.push({ recipeIndex: candidate.recipeIndex, recipeId: candidate.recipeId, resultCount: candidate.resultCount,
          craftOps: n, produces: n * candidate.resultCount, requiresTable: candidate.requiresTable, materialsPerOperation: candidate.materials });
      }
      visit(i + 1, produced + n * candidate.resultCount, ops + n, units + n * candidate.unitsPerOperation);
      if (n > 0) {
        steps.pop();
        for (const { item: name, count } of candidate.materials) stock.set(name, (stock.get(name) ?? 0) + n * count);
      }
    }
  }
  visit(0, 0, 0, 0);
  return { plan: best, searchLimited: limited };
}
