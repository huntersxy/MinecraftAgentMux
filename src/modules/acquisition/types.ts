/**
 * Plain-data contracts shared by the acquisition planning modules.
 *
 * Everything in this module is deterministic, synchronous and free of I/O.
 * Callers pass snapshots (inventory counts, indexed containers, recipes and
 * nearby workstations); ports for live reads live in `craft-context.ts`.
 */
import type { GatherHintResult } from '../knowledge/index.ts';

/** Block/item/world position. */
export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Sparse item-name -> count map (names are normalized at plan boundaries). */
export type CountMap = Readonly<Record<string, number | undefined>>;

/** Snapshot of an indexed container (chest/barrel/shulker/furnace/...). */
export interface ContainerEntry {
  readonly pos: Vec3;
  readonly block?: string | undefined;
  readonly title?: string | null | undefined;
  readonly distance?: number | null | undefined;
  readonly counts?: CountMap | null | undefined;
  readonly lastInspectedAt?: string | number | null | undefined;
}

/** A located workstation block such as a crafting table or furnace. */
export interface WorkstationRef extends Vec3 {
  readonly name?: string | null | undefined;
  readonly block?: string | undefined;
  readonly distance?: number | null | undefined;
}

/** Nearby workstation snapshot consumed by the planners. */
export interface NearbyWorkstations {
  readonly craftingTable?: WorkstationRef | null | undefined;
  readonly craftingTables?: readonly WorkstationRef[] | null | undefined;
  readonly furnace?: WorkstationRef | null | undefined;
  readonly furnaces?: readonly WorkstationRef[] | null | undefined;
}

/** One recipe ingredient: any of `choices` satisfies `count` units. */
export interface RecipeIngredient {
  readonly choices?: readonly unknown[] | null | undefined;
  readonly count?: number | null | undefined;
}

/** Recipe shape accepted from registry/backend snapshots or fixtures. */
export interface CraftingRecipe {
  readonly id?: string | null | undefined;
  readonly result?: string | null | undefined;
  readonly resultCount?: number | null | undefined;
  readonly station?: string | null | undefined;
  readonly processing?: boolean | null | undefined;
  readonly requiresTable?: boolean | null | undefined;
  readonly ingredients?: readonly RecipeIngredient[] | null | undefined;
}

/** Smelting recipe shape accepted from registry/backend snapshots. */
export interface SmeltingRecipeInput {
  readonly inputs?: readonly unknown[] | null | undefined;
  readonly station?: string | null | undefined;
  readonly resultCount?: number | null | undefined;
  readonly result?: string | null | undefined;
  readonly id?: string | null | undefined;
  readonly cookingTime?: number | undefined;
  readonly stackStateDependent?: boolean | undefined;
  readonly stationVerified?: boolean | undefined;
  readonly source?: string | undefined;
}

/** Recipe lookup result (`crafting` and `smelting` lists are optional). */
export interface RecipeLookup {
  readonly crafting?: readonly CraftingRecipe[] | null | undefined;
  readonly smelting?: readonly SmeltingRecipeInput[] | null | undefined;
}

/** Lightweight intermediate decomposition recipe (e.g. gold_block -> ingots). */
export interface SubRecipeIngredient {
  readonly choices: readonly unknown[];
  readonly count?: number | null | undefined;
}

export interface SubRecipe {
  readonly resultCount?: number | null | undefined;
  readonly requiresTable?: boolean | null | undefined;
  readonly ingredients?: readonly SubRecipeIngredient[] | null | undefined;
}

export type SubRecipesMap = Readonly<Record<string, readonly SubRecipe[] | undefined>>;

/** Material allocated from inventory/containers during one evaluation. */
export interface MaterialUse {
  readonly item: string;
  readonly count: number;
}

export interface ContainerMaterialUse extends MaterialUse {
  readonly pos: Vec3;
  readonly block: string;
  readonly distance: number | null;
}

export interface WithdrawPlanItem {
  readonly item: string;
  readonly count: number;
}

/** Grouped container withdrawals for one chest position. */
export interface WithdrawPlanEntry {
  readonly pos: Vec3;
  readonly block: string;
  readonly distance: number | null;
  readonly items: WithdrawPlanItem[];
}

export interface SubCraftStep {
  readonly recipeId?: string | undefined;
  readonly resultCount?: number | undefined;
  readonly materialsPerOperation?: readonly MaterialUse[] | undefined;
  readonly preferredIngredients?: readonly string[];
  readonly item: string;
  readonly craftOps: number;
  readonly produces: number;
  readonly requiresTable: boolean;
}

export interface IngredientBreakdown {
  readonly item: string;
  readonly choices: string[];
  readonly need: number;
  readonly fromInventory: number;
  readonly fromContainers: number;
  readonly missing: number;
}

export interface MissingMaterial {
  readonly item: string;
  readonly choices: string[];
  readonly need: number;
  readonly haveInInventory: number;
  readonly haveInContainers: number;
  readonly missing: number;
  readonly gatherHint: GatherHintResult;
}

export interface RecipeEvaluation {
  readonly id: string | null;
  readonly result: string;
  readonly resultCount: number;
  readonly craftOps: number;
  readonly station: string | null;
  readonly processing: boolean;
  readonly willProduce: number;
  readonly requiresTable: boolean;
  readonly canCraftFromInventory: boolean;
  readonly canCraftWithContainers: boolean;
  readonly withdrawPlan: WithdrawPlanEntry[];
  readonly subCraftSteps: SubCraftStep[];
  readonly ingredients: IngredientBreakdown[];
  readonly missingMaterials: MissingMaterial[];
  readonly subCraftSearchLimited?: boolean;
}

export interface EvaluatedRecipe extends RecipeEvaluation {
  readonly recipeIndex: number;
}

/** A fully funded inventory-only combination of explicit fixed grid recipes. */
export interface CraftCombinationStep {
  readonly recipeIndex: number;
  readonly recipeId: string;
  readonly resultCount: number;
  readonly craftOps: number;
  readonly produces: number;
  readonly requiresTable: boolean;
  readonly materialsPerOperation: readonly MaterialUse[];
}

export interface CraftCombinationPlan {
  readonly craftOps: number;
  readonly willProduce: number;
  readonly requiresTable: boolean;
  readonly steps: readonly CraftCombinationStep[];
  readonly materials: readonly MaterialUse[];
}

export interface SmeltingOption {
  readonly station: string;
  readonly inputs: string[];
  readonly input: string;
  readonly count: number;
  readonly fuel?: string | undefined;
  readonly fuelCount?: number | undefined;
  readonly hasEnoughInput: boolean;
  readonly inputMissing: number;
  readonly hasFuel: boolean;
  readonly hasNearbyFurnace: boolean;
  readonly nearestFurnace: WorkstationRef | null;
  readonly withdrawPlan: WithdrawPlanEntry[];
}

export interface ReadyContainerMatch {
  readonly pos: Vec3;
  readonly block: string | undefined;
  readonly title: string | null;
  readonly count: number;
  readonly distance: number | null;
  readonly lastInspectedAt: string | number | null;
}

export interface SuggestedCall {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface AcquireOption {
  readonly id: string;
  readonly label: string;
  readonly feasible: boolean;
  readonly partial?: boolean | undefined;
  readonly summary: string;
  readonly station?: string | undefined;
  readonly withdrawPlan?: WithdrawPlanEntry[] | undefined;
  readonly missingMaterials?: MissingMaterial[] | undefined;
  readonly suggestedCall?: SuggestedCall | null | undefined;
}

export interface AcquirePlan {
  readonly ok: true;
  readonly mode: 'plan';
  readonly item: string;
  readonly requestedCount: number;
  readonly inventory: {
    readonly readyCount: number;
    readonly shortfall: number;
    readonly countMode: 'delta';
  };
  readonly containers: {
    readonly knownCount: number;
    readonly unindexedCount: number;
    readonly unindexedPositions: readonly unknown[];
    readonly readyTotalCount: number;
    readonly readyMatches: ReadyContainerMatch[];
  };
  readonly workstations: {
    readonly nearestCraftingTable: WorkstationRef | null;
    readonly hasCraftingTableInInventory: boolean;
    readonly nearestFurnace: WorkstationRef | null;
  };
  readonly bestRecipe: EvaluatedRecipe | null;
  readonly combinationPlan?: CraftCombinationPlan | undefined;
  readonly combinationSearchLimited?: boolean | undefined;
  readonly recipes: EvaluatedRecipe[];
  readonly smeltPlan: SmeltingOption | null;
  readonly recommendedOption: string;
  readonly options: AcquireOption[];
}

export type CraftRecipeProvider = (item: string) => Promise<RecipeLookup | null | undefined>;

export interface BuildAcquirePlanInput {
  readonly recipeProvider?: CraftRecipeProvider | undefined;
  readonly prioritizeRecipeIndex?: number | undefined;
  readonly recipeIndex?: number | undefined;
  readonly allowDirectCombination?: boolean | undefined;
  readonly item: string;
  readonly count?: number | null | undefined;
  readonly inventoryCounts?: CountMap | null | undefined;
  readonly containerEntries?: readonly ContainerEntry[] | null | undefined;
  readonly unindexedContainers?: readonly unknown[] | null | undefined;
  readonly craftingRecipes?: readonly CraftingRecipe[] | null | undefined;
  readonly smeltingRecipes?: readonly SmeltingRecipeInput[] | null | undefined;
  readonly nearbyWorkstations?: NearbyWorkstations | null | undefined;
  readonly allowSubCraft?: boolean | null | undefined;
  readonly allowPlaceCraftingTable?: boolean | null | undefined;
  readonly subRecipesMap?: SubRecipesMap | null | undefined;
}
