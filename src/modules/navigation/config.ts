/**
 * Navigation configuration defaults, validation and merging.
 * TypeScript migration of `core/nav-config.js`. Pure data in/out; the combat
 * module supplies the shared low-health threshold.
 */
import { DANGER_HEALTH } from '../combat/index.ts';
import { isRecord, isUnknownArray, primitiveText } from './internal.ts';

/** Both protocol and client backends use the project-owned voxel planner. */
export const NAV_ENGINE = 'mcagent-a-star';

export type NavRouteShape = 'auto' | 'ramp' | 'spiral';

export interface NavConfig {
  allowBreak: boolean;
  allowPlace: boolean;
  allow1by1towers: boolean;
  allowParkour: boolean;
  allowSprint: boolean;
  canOpenDoors: boolean;
  maxFallHeight: number;
  avoidHazards: boolean;
  avoidHostileMobs: boolean;
  hostileAvoidRadius: number;
  dontCreateFlow: boolean;
  dontMineUnderFallingBlock: boolean;
  protectBuilds: boolean;
  buildProtectionMargin: number;
  noVerticalShaft: boolean;
  routeShape: NavRouteShape;
  routeWidth: number;
  routeHeadroom: number;
  routeSearchRadius: number;
  protectRoutes: boolean;
  legitMine: boolean;
  autoTool: boolean;
  digCost: number;
  placeCost: number;
  dangerHealth: number;
  stuckMs: number;
  maxStuckRecoveries: number;
  blocksToAvoidBreaking: string[];
}

/** Patch values are accepted as unknown runtime data and validated while merging. */
export type NavConfigPatch = { readonly [K in keyof NavConfig]?: unknown };

export interface MergeNavConfigResult {
  config: NavConfig;
  changed: Partial<NavConfig>;
}

export const DEFAULT_NAV_CONFIG: Readonly<NavConfig> = Object.freeze({
  allowBreak: true,
  allowPlace: true,
  allow1by1towers: false, // mineflayer-pathfinder 1x1 tower placement often places before centering, blocking itself
  allowParkour: true,
  allowSprint: true,
  canOpenDoors: true,
  maxFallHeight: 3,
  avoidHazards: true,
  avoidHostileMobs: true,
  // Give ranged mobs enough space to be detected before they start firing.
  hostileAvoidRadius: 12,
  dontCreateFlow: true,
  dontMineUnderFallingBlock: true,
  protectBuilds: true, // protect player houses/structures (planks/doors/glass/chests/non-tree logs) and remembered build zones from mining & pathfinder digging
  buildProtectionMargin: 6, // horizontal exclusion margin (blocks) around remembered houses/pens/farms
  noVerticalShaft: true, // deprecated compatibility field; structured routes are always enforced now
  routeShape: 'auto', // auto | ramp | spiral for access routes (auto chooses the cheapest safe ramp/spiral)
  routeWidth: 1, // 1..3 blocks wide ramp/drift treads
  routeHeadroom: 3, // 2..3 blocks of vertical clearance above each tread
  routeSearchRadius: 24, // maximum horizontal search for a safe surface/route entrance
  protectRoutes: true, // never mine or carve through a remembered route's floor/pillar/headroom
  legitMine: false,
  autoTool: true,
  digCost: 3,
  placeCost: 20,
  // Keep the navigation default aligned with the direct-interaction guard.
  dangerHealth: DANGER_HEALTH,
  stuckMs: 6000,
  maxStuckRecoveries: 3,
  blocksToAvoidBreaking: [],
});

const BOOL_KEYS: ReadonlySet<string> = new Set<string>([
  'allowBreak',
  'allowPlace',
  'allow1by1towers',
  'allowParkour',
  'allowSprint',
  'canOpenDoors',
  'avoidHazards',
  'avoidHostileMobs',
  'dontCreateFlow',
  'dontMineUnderFallingBlock',
  'protectBuilds',
  'noVerticalShaft',
  'protectRoutes',
  'legitMine',
  'autoTool',
]);

const NUM_LIMITS: Readonly<Record<string, readonly [low: number, high: number]>> = {
  maxFallHeight: [1, 20],
  hostileAvoidRadius: [0, 32],
  digCost: [0.1, 100],
  placeCost: [0.1, 100],
  dangerHealth: [0, 19],
  buildProtectionMargin: [0, 32],
  stuckMs: [2000, 120000],
  maxStuckRecoveries: [0, 10],
  routeWidth: [1, 3],
  routeHeadroom: [2, 3],
  routeSearchRadius: [4, 64],
};

function parseBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === '') return false;
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  }
  return Boolean(value);
}

function isRouteShapeSetting(value: string): value is NavRouteShape {
  return value === 'auto' || value === 'ramp' || value === 'spiral';
}

function cleanBlockListEntry(value: unknown): string {
  return primitiveText(value).trim().toLowerCase().replace(/^minecraft:/, '');
}

export function createNavConfig(overrides: unknown = {}): NavConfig {
  return mergeNavConfig(DEFAULT_NAV_CONFIG, overrides).config;
}

export function mergeNavConfig(
  current: Partial<NavConfig> | null | undefined = DEFAULT_NAV_CONFIG,
  patch: unknown = {},
): MergeNavConfigResult {
  const values: Record<string, unknown> = { ...DEFAULT_NAV_CONFIG, ...(current ?? {}) };
  const changedValues: Record<string, unknown> = {};
  const patchRecord = isRecord(patch) ? patch : null;
  if (patchRecord) {
    for (const [key, value] of Object.entries(patchRecord)) {
      if (value === undefined) continue;
      if (BOOL_KEYS.has(key)) {
        const parsed = parseBool(value);
        if (values[key] !== parsed) changedValues[key] = parsed;
        values[key] = parsed;
      } else if (Object.hasOwn(NUM_LIMITS, key)) {
        const limits = NUM_LIMITS[key];
        if (!limits) continue;
        const n = Number(value);
        if (Number.isFinite(n)) {
          const clamped = Math.max(limits[0], Math.min(limits[1], n));
          if (values[key] !== clamped) changedValues[key] = clamped;
          values[key] = clamped;
        }
      } else if (key === 'blocksToAvoidBreaking' && isUnknownArray(value)) {
        const cleaned = [...new Set(value.map(cleanBlockListEntry).filter((item) => item !== ''))];
        const previous = isUnknownArray(values[key]) ? values[key] : [];
        if (previous.length !== cleaned.length || previous.some((item, index) => item !== cleaned[index])) {
          changedValues[key] = cleaned;
        }
        values[key] = cleaned;
      } else if (key === 'routeShape') {
        const shape = primitiveText(value).trim().toLowerCase();
        if (isRouteShapeSetting(shape)) {
          if (values[key] !== shape) changedValues[key] = shape;
          values[key] = shape;
        }
      }
    }
  }
  return {
    config: values as unknown as NavConfig,
    changed: changedValues,
  };
}

/**
 * Translate unified nav config fields into Baritone `#set` commands so
 * real-client Baritone stays in sync with Mineflayer's Movements settings.
 */
export function toBaritoneSetCommands(patch: NavConfigPatch = {}): string[] {
  const cmds: string[] = [];
  if (patch.allowBreak !== undefined) cmds.push(`#set allowBreak ${patch.allowBreak ? 'true' : 'false'}`);
  if (patch.allowPlace !== undefined) cmds.push(`#set allowPlace ${patch.allowPlace ? 'true' : 'false'}`);
  if (patch.allowParkour !== undefined) cmds.push(`#set allowParkour ${patch.allowParkour ? 'true' : 'false'}`);
  if (patch.allowSprint !== undefined) cmds.push(`#set allowSprint ${patch.allowSprint ? 'true' : 'false'}`);
  if (patch.maxFallHeight !== undefined) {
    cmds.push(`#set maxFallHeightNoWater ${Math.round(Number(patch.maxFallHeight))}`);
  }
  if (patch.avoidHostileMobs !== undefined) cmds.push(`#set avoidance ${patch.avoidHostileMobs ? 'true' : 'false'}`);
  if (patch.legitMine !== undefined) cmds.push(`#set legitMine ${patch.legitMine ? 'true' : 'false'}`);
  if (patch.autoTool !== undefined) cmds.push(`#set autoTool ${patch.autoTool ? 'true' : 'false'}`);
  if (patch.digCost !== undefined) {
    cmds.push(`#set blockBreakAdditionalPenalty ${Math.max(0, Math.round((Number(patch.digCost) - 1) * 5))}`);
  }
  if (patch.placeCost !== undefined) {
    cmds.push(`#set blockPlacementPenalty ${Math.max(1, Math.round(Number(patch.placeCost) * 20))}`);
  }
  return cmds;
}
