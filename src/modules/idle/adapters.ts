/**
 * Default adapters that bind idle ports to sibling module public APIs.
 *
 * These are the only places where the idle module touches other modules:
 *  - knowledge/capability scoring comes from the knowledge and building
 *    modules' public index files;
 *  - Layer A survival policy is delegated to `ReflexEngine` through a narrow
 *    facade instead of copying reflex rules into idle.
 */
import { assessStructuralMaterial } from '../building/index.ts';
import {
  foodScore,
  isHazardBlockName,
  isHostileEntityName,
  isOpenableBlock,
  isReplaceableBlock,
  isSolidSupportBlock,
  normalizeItemName,
  scoreEquipmentItem,
} from '../knowledge/index.ts';
import type { ReflexDecision, ReflexEngine } from '../reflex/index.ts';
import type {
  IdleKnowledgePort,
  IdleReflexCycleOptions,
  IdleReflexDefenseOptions,
  IdleReflexNightOptions,
  IdleReflexOptions,
  IdleReflexPort,
} from './ports.ts';

/** Knowledge port backed by the sibling knowledge/building modules. */
export const defaultIdleKnowledgePort: IdleKnowledgePort = Object.freeze({
  normalizeItemName: (name: unknown): string => normalizeItemName(name),
  scoreEquipmentItem: (itemName: unknown, category: string): number => scoreEquipmentItem(itemName, category),
  foodScore: (itemName: unknown): number => foodScore(itemName),
  isHostileEntityName: (name: unknown): boolean => isHostileEntityName(name),
  isHazardBlockName: (blockOrName: unknown, options?: { readonly includeWater?: boolean; readonly includeTnt?: boolean }): boolean =>
    isHazardBlockName(blockOrName, options ?? {}),
  isReplaceableBlock: (blockOrName: unknown): boolean => isReplaceableBlock(blockOrName),
  isOpenableBlock: (blockOrName: unknown): boolean => isOpenableBlock(blockOrName),
  isSolidSupportBlock: (blockOrName: unknown, options?: { readonly allowHazards?: boolean }): boolean =>
    isSolidSupportBlock(blockOrName, options ?? {}),
  isStructuralMaterialSuitable: (name: unknown): boolean => assessStructuralMaterial(name).suitable,
});

function decisionHandled(decision: ReflexDecision): boolean {
  return decision.action !== 'none';
}

function defenseOptions(options: IdleReflexDefenseOptions | undefined): {
  reflexOnly: boolean;
  followPlayer?: boolean;
  ownerName?: string | null;
} {
  const base: {
    reflexOnly: boolean;
    followPlayer?: boolean;
    ownerName?: string | null;
  } = { reflexOnly: options?.reflexOnly ?? false };
  if (options?.followPlayer !== undefined) base.followPlayer = options.followPlayer;
  if (options?.ownerName !== undefined) base.ownerName = options.ownerName;
  return base;
}

function nightOptions(options: IdleReflexNightOptions | undefined): {
  ownerName?: string | null;
  ignoreOwnerOnline?: boolean;
} {
  const base: { ownerName?: string | null; ignoreOwnerOnline?: boolean } = {};
  if (options?.ownerName !== undefined) base.ownerName = options.ownerName;
  if (options?.ignoreOwnerOnline !== undefined) base.ignoreOwnerOnline = options.ignoreOwnerOnline;
  return base;
}

function cycleOptions(options: IdleReflexCycleOptions | undefined): {
  reflexOnly: boolean;
  includeNightSafety: boolean;
  followPlayer: boolean;
} {
  return {
    reflexOnly: options?.reflexOnly ?? true,
    includeNightSafety: options?.includeNightSafety === true,
    followPlayer: options?.followPlayer === true,
  };
}

function eatOptions(options: IdleReflexOptions | undefined): { reflexOnly: boolean } {
  return { reflexOnly: options?.reflexOnly ?? false };
}

/**
 * Adapts the public `ReflexEngine` API to the idle module's narrow reflex
 * port. Layer A rules stay entirely inside the reflex module.
 */
export function createIdleReflexAdapter(engine: ReflexEngine): IdleReflexPort {
  return {
    isEnabled: (): boolean => engine.isEnabled(),
    isSafetyLocked: (): boolean => engine.isSafetyLocked(),
    isDefenseActive: (): boolean => engine.isDefenseActive(),
    safetyLockSummary: (): unknown => engine.safetyLockSummary(),
    summary: (): unknown => engine.summary(),
    configure: (patch: unknown): unknown => engine.configure(patch),
    runCycle: (options?: IdleReflexCycleOptions): Promise<boolean> =>
      engine.runCycle(cycleOptions(options)).then(decisionHandled),
    runVitals: async (): Promise<'none' | 'handled' | 'safety_lock'> => {
      const decision = await engine.runVitals();
      if (decision.action === 'none') return 'none';
      if (decision.action === 'wait' && decision.reason === 'death_safety_lock') return 'safety_lock';
      return 'handled';
    },
    runHazard: (): Promise<boolean> =>
      engine.runHazardEscape().then(decisionHandled),
    runAutoEat: (options?: IdleReflexOptions): Promise<boolean> =>
      engine.runAutoEat(eatOptions(options)).then(decisionHandled),
    runSelfDefense: (options?: IdleReflexDefenseOptions): Promise<boolean> =>
      engine.runSelfDefense(undefined, defenseOptions(options)).then(decisionHandled),
    runNightSafety: (options?: IdleReflexNightOptions): Promise<boolean> =>
      engine.runNightSafety(undefined, nightOptions(options)).then(decisionHandled),
    refreshDeathSafetyLock: (): Promise<readonly unknown[]> => engine.refreshDeathSafetyLock(),
    tryRespawnSafety: (): Promise<boolean> => engine.tryRespawnSafety(),
    noteUnderAttack: (data: unknown): Promise<ReflexDecision> => engine.noteUnderAttack(data),
    clearDefense: (reason?: string): void => {
      engine.clearDefense(reason ?? '');
    },
    resetDefenseState: (): void => {
      engine.resetDefenseState();
    },
    pruneTransientMaps: (): void => {
      engine.pruneTransientMaps();
    },
  };
}
