/** Request-local, on-demand lookup of authoritative, fixed grid subrecipes. */
import { fixedCandidate, type FixedGridCandidate } from './direct-combination.ts';
import type { CraftRecipeProvider } from './types.ts';

export const MAX_REAL_SUB_RECIPE_LOOKUPS = 48;
export const MAX_REAL_SUB_RECIPE_CHOICES = 12;
export const MAX_REAL_SUB_RECIPES_PER_ITEM = 16;

export class RealSubRecipeResolver {
  private readonly cache = new Map<string, readonly FixedGridCandidate[]>();
  private readonly provider: CraftRecipeProvider;
  private readonly tableReady: boolean;
  limited = false;

  constructor(provider: CraftRecipeProvider, tableReady: boolean) {
    this.provider = provider;
    this.tableReady = tableReady;
  }

  async lookup(item: string): Promise<readonly FixedGridCandidate[]> {
    const cached = this.cache.get(item);
    if (cached !== undefined) return cached;
    if (this.cache.size >= MAX_REAL_SUB_RECIPE_LOOKUPS) {
      this.limited = true;
      return [];
    }
    // Only fixed recipes with a real ID and a confirmed output are executable
    // by the strict inventory-verifying sub-craft path.
    const result = await this.provider(item);
    if (result === null || result === undefined) this.limited = true;
    const recipes = result?.crafting ?? [];
    const ids = new Map<string, number>();
    for (const recipe of recipes) if (recipe.id) ids.set(recipe.id, (ids.get(recipe.id) ?? 0) + 1);
    const candidates = recipes.flatMap((recipe, index) => {
      const candidate = fixedCandidate(recipe, index, item, this.tableReady);
      return candidate !== null && ids.get(candidate.recipeId) === 1 ? [candidate] : [];
    });
    this.cache.set(item, candidates);
    return candidates;
  }
}
