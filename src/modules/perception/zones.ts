/**
 * Passive and active area/zone marking domain model.
 *
 * Pure module (zero I/O, zero Node built-ins, zero `any`):
 * - Defines zone kinds (`player_build`, `public_building`, `mine`, `base`,
 *   `farm`, `protected`), default policies, conflict resolution, and buffer
 *   enforcement (`evaluateZoneAction`).
 * - Discovers other players' buildings passively from sampled blocks while
 *   excluding natural terrain, leafy trees, and self-placed blocks
 *   (`detectPassiveBuildings`).
 * - Plans organized deep mine shafts inside marked `mine` zones so AI mines
 *   continuously downward in one designated area instead of cratering the map
 *   (`planMineShaftStep`).
 * - Projects zones cleanly to/from `PerceivedPlace` and `AtlasHotspotRecord`
 *   so zones persist across SQLite/memory with zero schema change.
 */
import {
  blockNameOf,
  blockPathName,
  isAirBlockName,
  isContainerWithLid,
  isLightSourceBlockName,
  isLiquidBlockName,
  isOpenableBlock,
  isStructureBlockName,
  isWorkstationBlockName,
  stripMinecraftNamespace,
} from '../knowledge/index.ts';
import {
  atlasEpochMsFromIso,
  atlasIsoFromEpochMs,
  type AtlasHotspotRecord,
} from './atlas-repository.ts';
import {
  boundsGap,
  boundsOfPositions,
  centroidOfPositions,
  clamp01,
  comparePositions,
  compareText,
  copyBounds,
  copyVec3,
  countValues,
  isRecord,
  positionInBounds,
  positionKey,
  roundTo,
  toFiniteNumber,
  unionBounds,
} from './geometry.ts';
import type {
  Affiliation,
  BlockSample,
  Bounds3D,
  OwnershipEvidence,
  PerceivedPlace,
  PlaceType,
  Vec3,
} from './types.ts';

/* -------------------------------------------------------------------------- */
/* Types & defaults                                                           */
/* -------------------------------------------------------------------------- */

export const ZONE_KINDS = [
  'player_build',
  'public_building',
  'mine',
  'base',
  'farm',
  'protected',
] as const;

export type ZoneKind = (typeof ZONE_KINDS)[number];

export type ZoneOrigin = 'active' | 'passive';

export type ZoneAction =
  | 'enter'
  | 'break'
  | 'mine'
  | 'place'
  | 'place_utility'
  | 'interact'
  | 'take'
  | 'store';

export type MineShaftDirection = 'north' | 'south' | 'east' | 'west';
export type MineShaftStyle = 'staircase' | 'quarry' | 'branch';

export interface ZonePolicy {
  /** Enter/walk inside the zone core (false for "闲人勿进 / keep out / no entry" zones). */
  readonly allowEnter: boolean;
  /** Break blocks inside the zone core. */
  readonly allowBreak: boolean;
  /** Mine / excavate terrain inside the zone core or buffer. */
  readonly allowMine: boolean;
  /** Place general blocks inside the zone core. */
  readonly allowPlace: boolean;
  /** Place utility/tool blocks (workstations, chests, torches, beds, ...). */
  readonly allowPlaceUtility: boolean;
  /** Right-click interact with blocks (doors, furnaces, tables, chests, beds). */
  readonly allowInteract: boolean;
  /** Withdraw items from containers in the zone. */
  readonly allowTake: boolean;
  /** Store/deposit items into containers in the zone. */
  readonly allowStore: boolean;
  /** Prefer this zone for sustained mining and deep shaft excavation. */
  readonly miningPreferred: boolean;
}

export type ZonePolicyOverrides = Partial<ZonePolicy>;

export interface MineShaftState {
  readonly entry: Vec3;
  readonly direction: MineShaftDirection;
  readonly style: MineShaftStyle;
  readonly currentY: number;
  readonly targetY: number;
  readonly stepsDug: number;
  readonly lastMinedAt?: number;
}

export interface MarkedZone {
  readonly id: string;
  readonly kind: ZoneKind;
  readonly origin: ZoneOrigin;
  readonly label: string;
  readonly bounds: Bounds3D;
  readonly centroid: Vec3;
  /** Horizontal buffer around `bounds` where mining/terrain damage is blocked for non-mine zones. */
  readonly bufferRadius: number;
  readonly policy: ZonePolicy;
  readonly policyOverrides?: ZonePolicyOverrides;
  readonly affiliation: Affiliation;
  /** Actor that asserted a private zone; ownerRef is only descriptive. */
  readonly selfActorRef?: string;
  readonly ownerRef?: string;
  readonly note?: string;
  readonly signTexts?: readonly string[];
  readonly confidence: number;
  readonly evidence: readonly string[];
  readonly mineShaft?: MineShaftState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastSeenAt: number;
}

export interface ZoneDefaultSpec {
  readonly policy: ZonePolicy;
  readonly bufferRadius: number;
  readonly affiliation: Affiliation;
  readonly defaultLabel: string;
}

export const DEFAULT_ZONE_SPECS: Readonly<Record<ZoneKind, ZoneDefaultSpec>> = Object.freeze({
  player_build: Object.freeze({
    policy: Object.freeze({
      allowEnter: true,
      allowBreak: false,
      allowMine: false,
      allowPlace: false,
      allowPlaceUtility: false,
      allowInteract: false,
      allowTake: false,
      allowStore: false,
      miningPreferred: false,
    }),
    bufferRadius: 4,
    affiliation: 'discovered',
    defaultLabel: '玩家建筑',
  }),
  public_building: Object.freeze({
    policy: Object.freeze({
      allowEnter: true,
      allowBreak: false,
      allowMine: false,
      allowPlace: false,
      allowPlaceUtility: true,
      allowInteract: true,
      allowTake: true,
      allowStore: true,
      miningPreferred: false,
    }),
    bufferRadius: 24,
    affiliation: 'shared',
    defaultLabel: '公共建筑',
  }),
  mine: Object.freeze({
    policy: Object.freeze({
      allowEnter: true,
      allowBreak: true,
      allowMine: true,
      allowPlace: true,
      allowPlaceUtility: true,
      allowInteract: true,
      allowTake: true,
      allowStore: true,
      miningPreferred: true,
    }),
    bufferRadius: 0,
    affiliation: 'self',
    defaultLabel: '矿区',
  }),
  base: Object.freeze({
    policy: Object.freeze({
      allowEnter: true,
      allowBreak: true,
      allowMine: false,
      allowPlace: true,
      allowPlaceUtility: true,
      allowInteract: true,
      allowTake: true,
      allowStore: true,
      miningPreferred: false,
    }),
    bufferRadius: 16,
    affiliation: 'self',
    defaultLabel: '基地',
  }),
  farm: Object.freeze({
    policy: Object.freeze({
      allowEnter: true,
      allowBreak: false,
      allowMine: false,
      allowPlace: false,
      allowPlaceUtility: false,
      allowInteract: true,
      allowTake: true,
      allowStore: true,
      miningPreferred: false,
    }),
    bufferRadius: 12,
    affiliation: 'shared',
    defaultLabel: '农田',
  }),
  protected: Object.freeze({
    policy: Object.freeze({
      allowEnter: false,
      allowBreak: false,
      allowMine: false,
      allowPlace: false,
      allowPlaceUtility: false,
      allowInteract: false,
      allowTake: false,
      allowStore: false,
      miningPreferred: false,
    }),
    bufferRadius: 16,
    affiliation: 'owner',
    defaultLabel: '保护区',
  }),
});

export const ZONE_METADATA_KEY = 'zone';
export const ZONE_SUBTYPE_PREFIX = 'zone:';

/* -------------------------------------------------------------------------- */
/* Block & item classification helpers                                        */
/* -------------------------------------------------------------------------- */

const UTILITY_EXTRA_RE = /(?:^|:)(?:crafting_table|.+_crafting_table|.+_workbench|furnace|blast_furnace|smoker|chest|trapped_chest|ender_chest|barrel|.+_shulker_box|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|loom|stonecutter|grindstone|cartography_table|fletching_table|smithing_table|composter|lectern|cauldron|beacon|bell|.+_bed|torch|wall_torch|soul_torch|soul_wall_torch|lantern|soul_lantern|campfire|soul_campfire|.+_sign|.+_hanging_sign|hopper|jukebox|note_block|lodestone|respawn_anchor|ender_chest|bookshelf|chiseled_bookshelf|ladder|scaffolding)$/;

/**
 * True when a block/item is a utility/tool/station/storage/light block that AI
 * is allowed to place inside a `public_building`.
 */
export function isUtilityBlockItem(blockOrItem: unknown): boolean {
  const name = blockNameOf(blockOrItem);
  if (name === '') return false;
  return isWorkstationBlockName(name)
    || isContainerWithLid(name)
    || isLightSourceBlockName(name)
    || UTILITY_EXTRA_RE.test(name);
}

const NATURAL_TERRAIN_RE = /^(?:stone|deepslate|cobblestone|cobbled_deepslate|dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|sand|red_sand|gravel|clay|granite|diorite|andesite|tuff|calcite|dripstone_block|sandstone|red_sandstone|terracotta|netherrack|basalt|blackstone|soul_sand|soul_soil|end_stone|obsidian|snow_block|ice|packed_ice|blue_ice|moss_block|sculk)$|(?:^|_)(?:ore|log|wood|leaves|dirt|stone|sand|gravel|grass|snow|clay)$/;

/** True when breaking this block represents terrain/resource mining rather than dismantling a built fixture. */
export function isNaturalMiningTarget(blockOrName: unknown): boolean {
  const name = blockNameOf(blockOrName);
  if (name === '') return false;
  if (isStructureBlockName(name)) return false;
  return NATURAL_TERRAIN_RE.test(blockPathName(name));
}

const STRONG_PLAYER_FIXTURE_RE = /(?:^|:)(?:chest|trapped_chest|ender_chest|barrel|.+_shulker_box|furnace|blast_furnace|smoker|crafting_table|.+_bed|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|smithing_table|stonecutter|loom|grindstone|cartography_table|fletching_table|lectern|beacon|bell|.+_door|.+_sign|.+_hanging_sign|.+_banner|lantern|soul_lantern|torch|wall_torch|soul_torch|soul_wall_torch|item_frame|glow_item_frame|armor_stand|bookshelf|chiseled_bookshelf|hopper|jukebox|note_block|respawn_anchor|lodestone)$/;

const BUILDING_SHELL_EXTRA_RE = /(?:^|_)(?:planks|bricks|brick|tiles|glass|glass_pane|stairs|slab|fence|fence_gate|wall|door|trapdoor|wool|carpet|concrete|concrete_powder|glazed_terracotta|terracotta|copper|pillar|polished|chiseled|smooth_stone|cobblestone_wall|stone_brick|stripped_.*_log|stripped_.*_wood)$/;

const LEAF_BLOCK_RE = /(?:^|_)leaves$/;
const LOG_BLOCK_RE = /(?:^|_)(?:log|wood|stem|hyphae)$/;

export function isZoneKind(value: unknown): value is ZoneKind {
  return typeof value === 'string' && (ZONE_KINDS as readonly string[]).includes(value);
}

export function isZoneOrigin(value: unknown): value is ZoneOrigin {
  return value === 'active' || value === 'passive';
}

export function isMineShaftDirection(value: unknown): value is MineShaftDirection {
  return value === 'north' || value === 'south' || value === 'east' || value === 'west';
}

export function isMineShaftStyle(value: unknown): value is MineShaftStyle {
  return value === 'staircase' || value === 'quarry' || value === 'branch';
}

export function sanitizePolicyOverrides(
  kind: ZoneKind,
  overrides?: ZonePolicyOverrides,
): ZonePolicyOverrides | undefined {
  if (overrides === undefined) return undefined;
  if (kind !== 'player_build' && kind !== 'protected') return { ...overrides };
  return { ...overrides, allowBreak: false, allowMine: false };
}

export function resolveZonePolicy(
  kind: ZoneKind,
  overrides?: ZonePolicyOverrides,
): ZonePolicy {
  const base = DEFAULT_ZONE_SPECS[kind].policy;
  const safeOverrides = sanitizePolicyOverrides(kind, overrides);
  const merged: ZonePolicy = {
    allowEnter: safeOverrides?.allowEnter ?? base.allowEnter,
    allowBreak: safeOverrides?.allowBreak ?? base.allowBreak,
    allowMine: safeOverrides?.allowMine ?? base.allowMine,
    allowPlace: safeOverrides?.allowPlace ?? base.allowPlace,
    allowPlaceUtility: safeOverrides?.allowPlaceUtility ?? base.allowPlaceUtility,
    allowInteract: safeOverrides?.allowInteract ?? base.allowInteract,
    allowTake: safeOverrides?.allowTake ?? base.allowTake,
    allowStore: safeOverrides?.allowStore ?? base.allowStore,
    miningPreferred: safeOverrides?.miningPreferred ?? base.miningPreferred,
  };
  return merged;
}

export function defaultBufferRadiusForKind(kind: ZoneKind): number {
  return DEFAULT_ZONE_SPECS[kind].bufferRadius;
}

/** Prefer the server-reported UUID. Exact observed names are the fallback for backends lacking one. */
export function zoneActorRefFromIdentity(uuid?: string, name?: string): string | undefined {
  const normalizedUuid = uuid?.trim().replaceAll('-', '').toLowerCase();
  if (normalizedUuid !== undefined && /^[0-9a-f]{32}$/.test(normalizedUuid)) {
    return `uuid:${normalizedUuid}`;
  }
  const normalizedName = name?.trim();
  return normalizedName !== undefined && normalizedName !== '' ? `name:${normalizedName}` : undefined;
}

/** Persisted identity tokens are tagged; do not conflate case-distinct offline account names. */
export function normalizeZoneActorRef(value: string | undefined): string | undefined {
  if (value?.startsWith('uuid:') === true) return zoneActorRefFromIdentity(value.slice(5));
  if (value?.startsWith('name:') === true) return zoneActorRefFromIdentity(undefined, value.slice(5));
  return undefined;
}

/** Keep the canonical zone unchanged; apply private-zone policy in the viewer's perspective. */
export function projectZoneForActor(zone: MarkedZone, actorRef?: string): MarkedZone {
  if (zone.affiliation !== 'self') return zone;
  const actor = normalizeZoneActorRef(actorRef);
  if (actor !== undefined && normalizeZoneActorRef(zone.selfActorRef) === actor) return zone;
  const policy = { ...DEFAULT_ZONE_SPECS.player_build.policy, allowEnter: zone.policy.allowEnter };
  return { ...zone, affiliation: 'discovered', policy, policyOverrides: policy };
}

/** Projection for persisted fallback views (never write this projection back to the atlas). */
export function projectZoneHotspotForActor(record: AtlasHotspotRecord, actorRef?: string): AtlasHotspotRecord {
  // Archived/resolved records are still visible in historical map views.
  const zone = zoneFromAtlasHotspot({ ...record, status: 'active' });
  if (zone === null) return record;
  const projected = projectZoneForActor(zone, actorRef);
  if (projected === zone) return record;
  return {
    ...record,
    affiliation: projected.affiliation,
    metadata: {
      ...record.metadata,
      [ZONE_METADATA_KEY]: serializeZoneMetadata(projected),
      policySummary: formatZonePolicySummary(projected),
    },
  };
}

export function defaultAffiliationForKind(kind: ZoneKind): Affiliation {
  return DEFAULT_ZONE_SPECS[kind].affiliation;
}

export function defaultLabelForKind(kind: ZoneKind): string {
  return DEFAULT_ZONE_SPECS[kind].defaultLabel;
}

export function zoneKindToPlaceType(kind: ZoneKind): PlaceType {
  switch (kind) {
    case 'mine':
      return 'mine';
    case 'farm':
      return 'farm';
    case 'base':
      return 'home';
    case 'public_building':
    case 'player_build':
      return 'building';
    case 'protected':
      return 'landmark';
  }
}

export function normalizeZoneBounds(bounds: Bounds3D): Bounds3D {
  return {
    min: {
      x: Math.floor(Math.min(bounds.min.x, bounds.max.x)),
      y: Math.floor(Math.min(bounds.min.y, bounds.max.y)),
      z: Math.floor(Math.min(bounds.min.z, bounds.max.z)),
    },
    max: {
      x: Math.floor(Math.max(bounds.min.x, bounds.max.x)),
      y: Math.floor(Math.max(bounds.min.y, bounds.max.y)),
      z: Math.floor(Math.max(bounds.min.z, bounds.max.z)),
    },
  };
}

export function boundsFromCenterRadius(
  center: Vec3,
  radius: number,
  options?: { readonly yMin?: number; readonly yMax?: number; readonly verticalRadius?: number },
): Bounds3D {
  const cx = Math.floor(center.x);
  const cy = Math.floor(center.y);
  const cz = Math.floor(center.z);
  const r = Math.max(0, Math.floor(radius));
  const vr = Math.max(1, Math.floor(options?.verticalRadius ?? Math.min(Math.max(r, 4), 16)));
  const minY = options?.yMin !== undefined && Number.isFinite(options.yMin)
    ? Math.floor(options.yMin)
    : Math.max(-64, cy - Math.min(vr, 4));
  const maxY = options?.yMax !== undefined && Number.isFinite(options.yMax)
    ? Math.floor(options.yMax)
    : Math.min(319, cy + vr);
  return normalizeZoneBounds({
    min: { x: cx - r, y: minY, z: cz - r },
    max: { x: cx + r, y: maxY, z: cz + r },
  });
}

export function boundsCentroid(bounds: Bounds3D): Vec3 {
  return {
    x: Math.round((bounds.min.x + bounds.max.x) / 2),
    y: Math.round((bounds.min.y + bounds.max.y) / 2),
    z: Math.round((bounds.min.z + bounds.max.z) / 2),
  };
}

export function slugifyZoneLabel(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned === '' ? 'area' : cleaned;
}

export function createZoneId(kind: ZoneKind, origin: ZoneOrigin, bounds: Bounds3D, label?: string): string {
  const norm = normalizeZoneBounds(bounds);
  if (origin === 'passive') {
    return `zone:passive:${kind}:${norm.min.x},${norm.min.y},${norm.min.z}`;
  }
  const slug = label !== undefined && label.trim() !== '' ? slugifyZoneLabel(label) : `${norm.min.x}_${norm.min.z}`;
  return `zone:${kind}:${slug}:${norm.min.x},${norm.min.z}`;
}

/* -------------------------------------------------------------------------- */
/* Zone policy evaluation                                                     */
/* -------------------------------------------------------------------------- */

export interface ZoneMatchInfo {
  readonly zone: MarkedZone;
  readonly relation: 'core' | 'buffer';
  readonly horizontalDistance: number;
}

export interface ZoneActionCheckOptions {
  readonly blockName?: string;
  readonly itemName?: string;
}

export interface ZoneCheckResult {
  readonly allowed: boolean;
  readonly action: ZoneAction;
  readonly position: Vec3;
  readonly code?: 'ZONE_NO_ENTRY' | 'ZONE_PROTECTED' | 'ZONE_NO_MINING_BUFFER' | 'ZONE_POLICY_DENIED';
  readonly reason?: string;
  readonly blockingZone?: MarkedZone;
  readonly matchedZones: readonly ZoneMatchInfo[];
  readonly nearestMineZone?: MarkedZone;
  readonly safeAwayDistance?: number;
  readonly safeDirection?: { readonly dx: number; readonly dz: number };
}

/** Horizontal Chebyshev distance from `pos` to `bounds` (0 if inside x/z box). */
export function horizontalDistanceToBounds(pos: Vec3, bounds: Bounds3D): number {
  const dx = pos.x < bounds.min.x ? bounds.min.x - pos.x : pos.x > bounds.max.x ? pos.x - bounds.max.x : 0;
  const dz = pos.z < bounds.min.z ? bounds.min.z - pos.z : pos.z > bounds.max.z ? pos.z - bounds.max.z : 0;
  return Math.max(dx, dz);
}

/** True when `pos` is inside the zone's core 3D box (with small padding for passive buildings). */
export function isPositionInZoneCore(pos: Vec3, zone: MarkedZone): boolean {
  const pad = zone.origin === 'passive' && zone.kind === 'player_build' ? 1 : 0;
  const x = Math.floor(pos.x);
  const y = Math.floor(pos.y);
  const z = Math.floor(pos.z);
  return x >= zone.bounds.min.x - pad
    && x <= zone.bounds.max.x + pad
    && y >= zone.bounds.min.y - pad
    && y <= zone.bounds.max.y + pad
    && z >= zone.bounds.min.z - pad
    && z <= zone.bounds.max.z + pad;
}

/**
 * True when `pos` is outside the zone core yet inside its horizontal
 * no-mining buffer (only extends a limited depth below the foundation so deep
 * underground ores are not locked all the way to bedrock).
 */
export function isPositionInZoneBuffer(pos: Vec3, zone: MarkedZone): boolean {
  if (zone.bufferRadius <= 0) return false;
  if (isPositionInZoneCore(pos, zone)) return false;
  const hDist = horizontalDistanceToBounds(pos, zone.bounds);
  if (hDist > zone.bufferRadius) return false;
  const y = Math.floor(pos.y);
  const below = Math.min(10, Math.max(2, Math.ceil(zone.bufferRadius * 0.75)));
  return y >= zone.bounds.min.y - below && y <= zone.bounds.max.y + Math.max(12, zone.bufferRadius);
}

function policyAllowsAction(policy: ZonePolicy, action: ZoneAction): boolean {
  switch (action) {
    case 'enter':
      return policy.allowEnter;
    case 'break':
      return policy.allowBreak;
    case 'mine':
      return policy.allowMine;
    case 'place':
      return policy.allowPlace;
    case 'place_utility':
      return policy.allowPlaceUtility || policy.allowPlace;
    case 'interact':
      return policy.allowInteract;
    case 'take':
      return policy.allowTake;
    case 'store':
      return policy.allowStore;
  }
}

export function findNearestMineZone(
  zones: readonly MarkedZone[],
  origin?: Vec3,
): MarkedZone | undefined {
  const mines = zones.filter((zone) => zone.kind === 'mine' && zone.policy.allowMine);
  if (mines.length === 0) return undefined;
  if (origin === undefined) {
    return [...mines].sort((a, b) => compareText(a.id, b.id))[0];
  }
  let best: MarkedZone | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const mine of mines) {
    const dx = mine.centroid.x - origin.x;
    const dz = mine.centroid.z - origin.z;
    const dist = Math.hypot(dx, dz);
    if (dist < bestDist || (dist === bestDist && (best === undefined || compareText(mine.id, best.id) < 0))) {
      bestDist = dist;
      best = mine;
    }
  }
  return best;
}

function computeSafeAwayHint(
  pos: Vec3,
  zone: MarkedZone,
): { readonly safeAwayDistance: number; readonly safeDirection: { readonly dx: number; readonly dz: number } } {
  const hDist = horizontalDistanceToBounds(pos, zone.bounds);
  const safeAwayDistance = Math.max(1, Math.ceil(zone.bufferRadius - hDist + 2));
  const rawDx = pos.x - zone.centroid.x;
  const rawDz = pos.z - zone.centroid.z;
  const len = Math.hypot(rawDx, rawDz);
  if (len < 0.001) {
    return { safeAwayDistance, safeDirection: { dx: 1, dz: 0 } };
  }
  return {
    safeAwayDistance,
    safeDirection: {
      dx: roundTo(rawDx / len, 2),
      dz: roundTo(rawDz / len, 2),
    },
  };
}

function describeActionZh(action: ZoneAction): string {
  switch (action) {
    case 'enter':
      return '进入';
    case 'break':
      return '破坏方块';
    case 'mine':
      return '挖矿/破坏地形';
    case 'place':
      return '摆放普通方块';
    case 'place_utility':
      return '摆放工具方块';
    case 'interact':
      return '交互使用';
    case 'take':
      return '拿取物资';
    case 'store':
      return '储存物资';
  }
}

/**
 * Evaluates whether `action` at `pos` is permitted given all marked zones.
 *
 * Precedence rules:
 * 1. Active (manual) core zones supersede passive core zones at the same block.
 * 2. An active `mine` zone core explicitly authorizes `mine`/`break` inside its
 *    own bounds unless an active protective core zone overlaps that exact block.
 * 3. Inside any non-mine zone's `bufferRadius`, `mine` (and natural-terrain
 *    `break`) is denied so AI stays away from public/player buildings when mining.
 */
export function evaluateZoneAction(
  zones: readonly MarkedZone[],
  rawPos: Vec3,
  action: ZoneAction,
  options: ZoneActionCheckOptions = {},
): ZoneCheckResult {
  const pos: Vec3 = {
    x: Math.floor(rawPos.x),
    y: Math.floor(rawPos.y),
    z: Math.floor(rawPos.z),
  };
  const nearestMineZone = findNearestMineZone(zones, pos);
  if (zones.length === 0) {
    return { allowed: true, action, position: pos, matchedZones: [], ...(nearestMineZone ? { nearestMineZone } : {}) };
  }

  const effectiveAction: ZoneAction = action === 'place' && options.itemName !== undefined && isUtilityBlockItem(options.itemName)
    ? 'place_utility'
    : action;

  const coreMatches: ZoneMatchInfo[] = [];
  const bufferMatches: ZoneMatchInfo[] = [];
  for (const zone of zones) {
    const hDist = horizontalDistanceToBounds(pos, zone.bounds);
    if (isPositionInZoneCore(pos, zone)) {
      coreMatches.push({ zone, relation: 'core', horizontalDistance: hDist });
    } else if (isPositionInZoneBuffer(pos, zone)) {
      bufferMatches.push({ zone, relation: 'buffer', horizontalDistance: hDist });
    }
  }

  const matchedZones = [...coreMatches, ...bufferMatches];
  if (matchedZones.length === 0) {
    return {
      allowed: true,
      action: effectiveAction,
      position: pos,
      matchedZones: [],
      ...(nearestMineZone !== undefined ? { nearestMineZone } : {}),
    };
  }

  const activeCore = coreMatches.filter((m) => m.zone.origin === 'active');
  const passiveCore = coreMatches.filter((m) => m.zone.origin === 'passive');
  // Active markings supersede overlapping passive discoveries.
  const effectiveCore = activeCore.length > 0 ? activeCore : passiveCore;
  const insideActiveMine = activeCore.some((m) => m.zone.kind === 'mine' && m.zone.policy.allowMine);

  // Harvesting cobwebs (string resource) never damages a building; allow it inside
  // passively discovered player_build zones (active user-marked protections still apply).
  const isCobwebHarvest = (effectiveAction === 'break' || effectiveAction === 'mine')
    && options.blockName !== undefined
    && stripMinecraftNamespace(options.blockName).toLowerCase() === 'cobweb';

  // 1. Check effective core zones first.
  for (const match of effectiveCore) {
    if (isCobwebHarvest && match.zone.origin === 'passive' && match.zone.kind === 'player_build') continue;
    if (!policyAllowsAction(match.zone.policy, effectiveAction)) {
      const hint = computeSafeAwayHint(pos, match.zone);
      const mineHint = (effectiveAction === 'mine' || effectiveAction === 'break') && nearestMineZone !== undefined
        ? `；可前往已标记矿区「${nearestMineZone.label}」(${nearestMineZone.centroid.x},${nearestMineZone.centroid.y},${nearestMineZone.centroid.z}) 采矿`
        : '';
      const signNote = match.zone.signTexts !== undefined && match.zone.signTexts.length > 0
        ? `（告示牌：${match.zone.signTexts.join('；')}）`
        : '';
      const policyNote = !match.zone.policy.allowEnter && effectiveAction === 'enter'
        ? `（禁入区域${signNote}，请绕行或远离）`
        : match.zone.kind === 'public_building'
          ? '（公共建筑内仅允许交互使用、拿取、储存和摆放工具方块，禁止破坏/挖矿）'
          : match.zone.kind === 'player_build'
            ? `（其他玩家建筑，严格禁止破坏或私自使用${signNote}）`
            : signNote;
      const code = effectiveAction === 'enter'
        ? 'ZONE_NO_ENTRY'
        : effectiveAction === 'place' && match.zone.policy.allowPlaceUtility
          ? 'ZONE_POLICY_DENIED'
          : 'ZONE_PROTECTED';
      return {
        allowed: false,
        action: effectiveAction,
        position: pos,
        code,
        reason: `位置 (${pos.x},${pos.y},${pos.z}) 位于${match.zone.origin === 'passive' ? '自动发现的' : '已标记的'}「${match.zone.label}」(${match.zone.kind}) 区域内，禁止${describeActionZh(effectiveAction)}${policyNote}${mineHint}`,
        blockingZone: match.zone,
        matchedZones,
        ...(nearestMineZone !== undefined ? { nearestMineZone } : {}),
        safeAwayDistance: hint.safeAwayDistance,
        safeDirection: hint.safeDirection,
      };
    }
  }

  // 2. Check no-mining buffer around nearby non-mine zones (unless inside an active mine zone or harvesting cobwebs).
  const isTerrainMiningAction = effectiveAction === 'mine'
    || (effectiveAction === 'break' && options.blockName !== undefined && isNaturalMiningTarget(options.blockName));

  if (isTerrainMiningAction && !insideActiveMine && !isCobwebHarvest) {
    // Active zones checked before passive zones.
    const sortedBuffers = [...bufferMatches].sort((a, b) => {
      if (a.zone.origin !== b.zone.origin) return a.zone.origin === 'active' ? -1 : 1;
      return a.horizontalDistance - b.horizontalDistance;
    });
    for (const match of sortedBuffers) {
      if (!match.zone.policy.allowMine) {
        const hint = computeSafeAwayHint(pos, match.zone);
        const mineHint = nearestMineZone !== undefined
          ? `；请前往已标记矿区「${nearestMineZone.label}」(${nearestMineZone.centroid.x},${nearestMineZone.centroid.y},${nearestMineZone.centroid.z})`
          : `；请至少远离 ${hint.safeAwayDistance} 格后再采矿`;
        return {
          allowed: false,
          action: effectiveAction,
          position: pos,
          code: 'ZONE_NO_MINING_BUFFER',
          reason: `位置 (${pos.x},${pos.y},${pos.z}) 距离「${match.zone.label}」(${match.zone.kind}) 仅 ${Math.round(match.horizontalDistance)} 格，位于 ${match.zone.bufferRadius} 格禁采保护缓冲区内，禁止挖矿或破坏周边地形${mineHint}`,
          blockingZone: match.zone,
          matchedZones,
          ...(nearestMineZone !== undefined ? { nearestMineZone } : {}),
          safeAwayDistance: hint.safeAwayDistance,
          safeDirection: hint.safeDirection,
        };
      }
    }
  }

  return {
    allowed: true,
    action: effectiveAction,
    position: pos,
    matchedZones,
    ...(nearestMineZone !== undefined ? { nearestMineZone } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Passive building discovery                                                 */
/* -------------------------------------------------------------------------- */

export interface PassiveBuildingCandidate {
  readonly bounds: Bounds3D;
  readonly centroid: Vec3;
  readonly blockCount: number;
  readonly fixtureCount: number;
  readonly blockCounts: Readonly<Record<string, number>>;
  readonly label: string;
  readonly confidence: number;
  readonly evidence: readonly string[];
}

export interface PassiveDiscoveryOptions {
  /** Block keys (`"x,y,z"`) known to have been placed by the bot itself. */
  readonly selfPlacedKeys?: ReadonlySet<string>;
  /** Existing zones (active zones suppress passive creation; passive zones merge/expand). */
  readonly existingZones?: readonly MarkedZone[];
  /** Minimum total man-made blocks to classify a shell as a player building (default 8). */
  readonly minShellBlocks?: number;
  /** Minimum strong player fixtures (chests/furnaces/beds/tables/doors) to detect a small camp/house (default 3). */
  readonly minFixtureBlocks?: number;
  /** Optional observed nearby non-self player names to attach as context evidence. */
  readonly nearbyPlayers?: readonly { readonly name: string; readonly position: Vec3 }[];
}

class UnionFind {
  readonly #parent: number[];
  readonly #rank: number[];

  constructor(size: number) {
    this.#parent = Array.from({ length: size }, (_u, i) => i);
    this.#rank = new Array<number>(size).fill(0);
  }

  find(i: number): number {
    let root = i;
    for (;;) {
      const parent = this.#parent[root];
      if (parent === undefined || parent === root) break;
      root = parent;
    }
    let cur = i;
    while (cur !== root) {
      const next = this.#parent[cur];
      if (next === undefined) break;
      this.#parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    const rankA = this.#rank[ra] ?? 0;
    const rankB = this.#rank[rb] ?? 0;
    if (rankA < rankB) {
      this.#parent[ra] = rb;
      return;
    }
    this.#parent[rb] = ra;
    if (rankA === rankB) this.#rank[ra] = rankA + 1;
  }
}

interface NormalizedSample {
  readonly pos: Vec3;
  readonly key: string;
  readonly name: string;
  readonly path: string;
}

const WEATHERED_COPPER_SHELL_RE = /(?:oxidized|weathered)_cut_copper/;
const HABITATION_FIXTURE_RE = /(?:^|:)(?:trapped_chest|chest|barrel|.+_shulker_box|furnace|blast_furnace|smoker|crafting_table|.+_bed|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|smithing_table|stonecutter|loom|grindstone|cartography_table|fletching_table|lectern|.+_door|.+_sign|.+_hanging_sign|beacon|bell|bookshelf|chiseled_bookshelf|respawn_anchor)$/;
const BED_OR_DOOR_FIXTURE_RE = /(?:^|:)(?:.+_bed|.+_door)$/;
const SECONDARY_TRIM_RE = /(?:button|pressure_plate|slab|stairs|trapdoor|lantern|carpet|banner)$/;

function isManMadeShellOrFixture(sample: NormalizedSample): { readonly manMade: boolean; readonly fixture: boolean } {
  const { name, path } = sample;
  if (WEATHERED_COPPER_SHELL_RE.test(path)) return { manMade: false, fixture: false };
  if (STRONG_PLAYER_FIXTURE_RE.test(name) || isWorkstationBlockName(name) || isContainerWithLid(name)) {
    return { manMade: true, fixture: true };
  }
  if (isStructureBlockName(name) || isOpenableBlock(name) || BUILDING_SHELL_EXTRA_RE.test(path)) {
    return { manMade: true, fixture: false };
  }
  return { manMade: false, fixture: false };
}

function clusterPoints(points: readonly NormalizedSample[], radius: number): readonly (readonly number[])[] {
  if (points.length === 0) return [];
  const byKey = new Map<string, number>();
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i];
    if (pt !== undefined) byKey.set(pt.key, i);
  }
  const uf = new UnionFind(points.length);
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i];
    if (pt === undefined) continue;
    const p = pt.pos;
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dz = -radius; dz <= radius; dz += 1) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const neighbor = byKey.get(`${p.x + dx},${p.y + dy},${p.z + dz}`);
          if (neighbor !== undefined && neighbor > i) uf.union(i, neighbor);
        }
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < points.length; i += 1) {
    const r = uf.find(i);
    const list = groups.get(r);
    if (list !== undefined) list.push(i);
    else groups.set(r, [i]);
  }
  return [...groups.values()].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
}

function inferPassiveBuildingLabel(blockCounts: Readonly<Record<string, number>>): string {
  const names = Object.keys(blockCounts);
  const hasBed = names.some((n) => /(?:^|:)(?:.+_)?bed$/.test(n));
  const hasChest = names.some((n) => /(?:^|:)(?:trapped_|ender_)?chest$|barrel$|shulker_box$/.test(n));
  const hasDoor = names.some((n) => /(?:^|:).+_door$/.test(n));
  const hasPlanks = names.some((n) => n.endsWith('_planks'));
  const hasBricks = names.some((n) => /bricks?$/.test(n));
  if (hasBed || (hasDoor && (hasPlanks || hasBricks))) return '发现的玩家房屋';
  if (hasChest && !hasDoor) return '发现的玩家仓库/营地';
  if (hasBricks) return '发现的玩家砖石建筑';
  if (hasPlanks) return '发现的玩家木质建筑';
  return '发现的玩家建筑';
}

function summarizeTopBlocks(blockCounts: Readonly<Record<string, number>>, max = 5): string {
  return Object.entries(blockCounts)
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .slice(0, max)
    .map(([name, count]) => `${name}×${count}`)
    .join(', ');
}

/**
 * Pure passive discovery: extracts non-natural man-made building clusters from
 * block samples while filtering out natural trees and self-placed structures.
 */
export function detectPassiveBuildings(
  rawSamples: readonly BlockSample[],
  options: PassiveDiscoveryOptions = {},
): readonly PassiveBuildingCandidate[] {
  const minShellBlocks = Math.max(3, Math.floor(options.minShellBlocks ?? 8));
  const minFixtureBlocks = Math.max(2, Math.floor(options.minFixtureBlocks ?? 3));
  const selfPlaced = options.selfPlacedKeys;

  // Deduplicate samples and separate vegetation logs from construction logs.
  const dedup = new Map<string, NormalizedSample>();
  for (const raw of rawSamples) {
    const name = stripMinecraftNamespace(raw.name);
    if (name === '' || isAirBlockName(name) || isLiquidBlockName(name)) continue;
    const pos: Vec3 = {
      x: Math.floor(raw.position.x),
      y: Math.floor(raw.position.y),
      z: Math.floor(raw.position.z),
    };
    const key = positionKey(pos);
    if (!dedup.has(key)) {
      dedup.set(key, { pos, key, name, path: blockPathName(name) });
    }
  }
  const all = [...dedup.values()].sort((a, b) => comparePositions(a.pos, b.pos));
  if (all.length === 0) return [];

  // Identify natural tree logs (logs connected to leaves).
  const treeSamples = all.filter((s) => LOG_BLOCK_RE.test(s.path) || LEAF_BLOCK_RE.test(s.path));
  const vegetationLogKeys = new Set<string>();
  for (const group of clusterPoints(treeSamples, 1)) {
    const hasLeaves = group.some((idx) => {
      const item = treeSamples[idx];
      return item !== undefined && LEAF_BLOCK_RE.test(item.path);
    });
    if (!hasLeaves) continue;
    for (const idx of group) {
      const item = treeSamples[idx];
      if (item !== undefined && LOG_BLOCK_RE.test(item.path)) vegetationLogKeys.add(item.key);
    }
  }

  // Filter candidate man-made blocks.
  const manMadeSamples: NormalizedSample[] = [];
  const fixtureFlags: boolean[] = [];
  for (const sample of all) {
    if (vegetationLogKeys.has(sample.key)) continue;
    if (sample.path === 'cobweb' || sample.path === 'rail' || sample.path === 'powered_rail'
      || sample.path === 'detector_rail' || sample.path === 'activator_rail') continue;
    const check = isManMadeShellOrFixture(sample);
    if (check.manMade) {
      manMadeSamples.push(sample);
      fixtureFlags.push(check.fixture);
      continue;
    }
    // Non-leafy logs can be structural beams/corners of a cabin.
    if (LOG_BLOCK_RE.test(sample.path)) {
      manMadeSamples.push(sample);
      fixtureFlags.push(false);
    }
  }
  if (manMadeSamples.length === 0) return [];

  const clusters = clusterPoints(manMadeSamples, 2);
  const candidates: PassiveBuildingCandidate[] = [];

  for (const group of clusters) {
    let fixtureCount = 0;
    let habitationFixtureCount = 0;
    let strongShellCount = 0;
    let selfPlacedCount = 0;
    let hasBedOrDoor = false;
    const positions: Vec3[] = [];
    const names: string[] = [];

    for (const idx of group) {
      const sample = manMadeSamples[idx];
      if (sample === undefined) continue;
      positions.push(sample.pos);
      names.push(sample.name);
      if (fixtureFlags[idx] === true) {
        fixtureCount += 1;
        if (HABITATION_FIXTURE_RE.test(sample.name)) {
          habitationFixtureCount += 1;
          if (BED_OR_DOOR_FIXTURE_RE.test(sample.name)) hasBedOrDoor = true;
        }
      } else if (!LOG_BLOCK_RE.test(sample.path) && !SECONDARY_TRIM_RE.test(sample.path)) {
        strongShellCount += 1;
      }
      if (selfPlaced?.has(sample.key) === true) selfPlacedCount += 1;
    }

    // Skip if mostly placed by the AI itself.
    if (selfPlacedCount > 0 && selfPlacedCount / group.length >= 0.5) continue;

    // Require a substantial wall/floor shell (not bare stairs/buttons/torches) or genuine habitation fixtures
    // (torches/hoppers alone must not turn a small machine setup into a protected house).
    const meetsShell = group.length >= minShellBlocks && strongShellCount >= Math.min(8, minShellBlocks);
    const meetsFixtureCamp = fixtureCount >= minFixtureBlocks
      && (habitationFixtureCount >= minFixtureBlocks || (hasBedOrDoor && habitationFixtureCount >= 2));
    if (!meetsShell && !meetsFixtureCamp) continue;

    const bounds = boundsOfPositions(positions);
    const centroid = centroidOfPositions(positions);
    if (bounds === null || centroid === null) continue;

    // Generated ruins / abandoned mineshafts (e.g. Structory taiga ruins, Repurposed
    // Structures mineshafts) are full of stairs, planks, fences, chests and banners that
    // otherwise masquerade as player houses. Clusters embedded in dense cobweb or rail
    // pockets are natural structure loot targets, not player homes.
    let nearbyCobwebs = 0;
    let nearbyRails = 0;
    for (const s of all) {
      if (s.pos.x < bounds.min.x - 3 || s.pos.x > bounds.max.x + 3
        || s.pos.y < bounds.min.y - 3 || s.pos.y > bounds.max.y + 3
        || s.pos.z < bounds.min.z - 3 || s.pos.z > bounds.max.z + 3) continue;
      if (s.path === 'cobweb') nearbyCobwebs += 1;
      else if (s.path.endsWith('rail') || s.path === 'rail') nearbyRails += 1;
    }
    if (nearbyCobwebs >= 3 || nearbyRails >= 5) continue;

    const spanX = bounds.max.x - bounds.min.x + 1;
    const spanY = bounds.max.y - bounds.min.y + 1;
    const spanZ = bounds.max.z - bounds.min.z + 1;
    const nonTrivialAxes = (spanX >= 2 ? 1 : 0) + (spanY >= 2 ? 1 : 0) + (spanZ >= 2 ? 1 : 0);
    if (!meetsFixtureCamp && nonTrivialAxes < 2) continue;

    const blockCounts = countValues(names);
    const confidence = clamp01(roundTo(
      0.6
      + Math.min(0.2, group.length / 80)
      + Math.min(0.15, fixtureCount * 0.05),
      3,
    ));
    const evidence: string[] = [
      `检测到 ${group.length} 个建筑/设施方块（${summarizeTopBlocks(blockCounts)}）`,
    ];
    if (fixtureCount > 0) {
      evidence.push(`包含 ${fixtureCount} 个玩家设施方块（容器/工作站/床/门/照明）`);
    }
    if (options.nearbyPlayers !== undefined) {
      for (const player of options.nearbyPlayers) {
        if (horizontalDistanceToBounds(player.position, bounds) <= 16) {
          evidence.push(`附近观测到玩家 ${player.name}`);
        }
      }
    }

    candidates.push({
      bounds,
      centroid,
      blockCount: group.length,
      fixtureCount,
      blockCounts,
      label: inferPassiveBuildingLabel(blockCounts),
      confidence,
      evidence,
    });
  }

  return candidates;
}

/* -------------------------------------------------------------------------- */
/* Deep mine shaft planner inside a marked mine zone                          */
/* -------------------------------------------------------------------------- */

const DIRECTION_VECTORS: Readonly<Record<MineShaftDirection, readonly [number, number]>> = Object.freeze({
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
});

const TURN_RIGHT: Readonly<Record<MineShaftDirection, MineShaftDirection>> = Object.freeze({
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
});

export interface MineShaftStepBlock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly role: 'head' | 'body' | 'foot' | 'step';
}

export interface MineShaftPlanStep {
  readonly stepIndex: number;
  readonly standPos: Vec3;
  readonly nextPos: Vec3;
  readonly direction: MineShaftDirection;
  readonly digBlocks: readonly MineShaftStepBlock[];
  readonly placeTorchPos?: Vec3;
}

export interface MineShaftPlan {
  readonly zoneId: string;
  readonly zoneLabel: string;
  readonly style: MineShaftStyle;
  readonly entry: Vec3;
  readonly currentY: number;
  readonly targetY: number;
  readonly remainingVertical: number;
  readonly reachedTarget: boolean;
  readonly steps: readonly MineShaftPlanStep[];
  readonly nextState: MineShaftState;
}

export function createInitialMineShaftState(
  bounds: Bounds3D,
  options?: {
    readonly entry?: Vec3;
    readonly direction?: MineShaftDirection;
    readonly style?: MineShaftStyle;
    readonly targetY?: number;
  },
): MineShaftState {
  const norm = normalizeZoneBounds(bounds);
  const entry: Vec3 = options?.entry !== undefined
    ? {
        x: Math.floor(options.entry.x),
        y: Math.floor(options.entry.y),
        z: Math.floor(options.entry.z),
      }
    : {
        x: Math.round((norm.min.x + norm.max.x) / 2),
        y: norm.max.y,
        z: Math.round((norm.min.z + norm.max.z) / 2),
      };
  const direction: MineShaftDirection = options?.direction ?? 'north';
  const style: MineShaftStyle = options?.style ?? 'staircase';
  const rawTargetY = options?.targetY ?? 16;
  const targetY = Math.max(-58, Math.min(entry.y - 1, Math.floor(rawTargetY)));
  return {
    entry,
    direction,
    style,
    currentY: entry.y,
    targetY,
    stepsDug: 0,
  };
}

/**
 * Generates an organized descending staircase (turning along the mine zone
 * perimeter so the shaft stays strictly inside the marked `mine` zone bounds)
 * down to `targetY`. Every step clears 3 vertical headroom blocks so the bot
 * can walk smoothly back up and down without trapping itself.
 */
export function planMineShaftSteps(
  zone: MarkedZone,
  options?: { readonly maxSteps?: number; readonly targetY?: number; readonly nowMs?: number },
): MineShaftPlan {
  const norm = normalizeZoneBounds(zone.bounds);
  const base = zone.mineShaft ?? createInitialMineShaftState(norm);
  const targetY = options?.targetY !== undefined && Number.isFinite(options.targetY)
    ? Math.max(-58, Math.floor(options.targetY))
    : base.targetY;
  const maxSteps = Math.max(1, Math.min(32, Math.floor(options?.maxSteps ?? 8)));

  // Reconstruct current shaft tip by replaying stepsDug deterministically inside bounds.
  let cur: Vec3 = copyVec3(base.entry);
  let dir: MineShaftDirection = base.direction;

  const advance = (from: Vec3, currentDir: MineShaftDirection): { readonly next: Vec3; readonly dir: MineShaftDirection } => {
    let tryDir = currentDir;
    for (let turns = 0; turns < 4; turns += 1) {
      const [dx, dz] = DIRECTION_VECTORS[tryDir];
      const nx = from.x + dx;
      const nz = from.z + dz;
      const insideXZ = nx >= norm.min.x && nx <= norm.max.x && nz >= norm.min.z && nz <= norm.max.z;
      if (insideXZ) {
        return { next: { x: nx, y: from.y - 1, z: nz }, dir: tryDir };
      }
      tryDir = TURN_RIGHT[tryDir];
    }
    // Single-column mine fallback: descend in place (caller should use a wider mine >= 3x3).
    return { next: { x: from.x, y: from.y - 1, z: from.z }, dir: currentDir };
  };

  for (let i = 0; i < base.stepsDug; i += 1) {
    const moved = advance(cur, dir);
    cur = moved.next;
    dir = moved.dir;
  }

  const steps: MineShaftPlanStep[] = [];
  let currentY = cur.y;
  let stepsDug = base.stepsDug;

  for (let i = 0; i < maxSteps && currentY > targetY; i += 1) {
    const moved = advance(cur, dir);
    const next = moved.next;
    dir = moved.dir;
    const stepIndex = stepsDug + 1;
    // Clear 3 blocks high above the next step so descending/ascending never hits head.
    const digBlocks: MineShaftStepBlock[] = [
      { x: next.x, y: next.y + 2, z: next.z, role: 'head' },
      { x: next.x, y: next.y + 1, z: next.z, role: 'body' },
      { x: next.x, y: next.y, z: next.z, role: 'foot' },
    ];
    const placeTorchPos = stepIndex % 6 === 0 ? { x: next.x, y: next.y + 1, z: next.z } : undefined;
    steps.push({
      stepIndex,
      standPos: copyVec3(cur),
      nextPos: copyVec3(next),
      direction: dir,
      digBlocks,
      ...(placeTorchPos !== undefined ? { placeTorchPos } : {}),
    });
    cur = next;
    currentY = cur.y;
    stepsDug = stepIndex;
  }

  const nextState: MineShaftState = {
    entry: copyVec3(base.entry),
    direction: base.direction,
    style: base.style,
    currentY,
    targetY,
    stepsDug,
    ...(options?.nowMs !== undefined ? { lastMinedAt: options.nowMs } : base.lastMinedAt !== undefined ? { lastMinedAt: base.lastMinedAt } : {}),
  };

  return {
    zoneId: zone.id,
    zoneLabel: zone.label,
    style: base.style,
    entry: copyVec3(base.entry),
    currentY: base.currentY,
    targetY,
    remainingVertical: Math.max(0, base.currentY - targetY),
    reachedTarget: base.currentY <= targetY,
    steps,
    nextState,
  };
}

/* -------------------------------------------------------------------------- */
/* Projections: MarkedZone <-> PerceivedPlace <-> AtlasHotspotRecord          */
/* -------------------------------------------------------------------------- */

export function formatZonePolicySummary(zone: MarkedZone): string {
  const parts: string[] = [];
  if ((zone.kind === 'base' || zone.kind === 'mine') && zone.affiliation === 'discovered') {
    parts.push('其他角色或归属未确认，仅观察');
  }
  const p = zone.policy;
  if (!p.allowEnter) parts.push('禁止进入');
  if (p.miningPreferred) parts.push('优先采矿/深矿井');
  if (p.allowInteract) parts.push('可用');
  if (p.allowTake) parts.push('可拿取');
  if (p.allowStore) parts.push('可储存');
  if (p.allowPlaceUtility && !p.allowPlace) parts.push('可放工具方块');
  else if (p.allowPlace) parts.push('可放置');
  if (!p.allowBreak) parts.push('禁破坏');
  if (!p.allowMine) {
    parts.push(zone.bufferRadius > 0 ? `周边${zone.bufferRadius}格禁采矿` : '禁采矿');
  }
  return parts.join('/');
}

export function zoneToPerceivedPlace(zone: MarkedZone): PerceivedPlace {
  const ownershipEvidence: OwnershipEvidence[] = zone.evidence.map((text, index) => ({
    id: `${zone.id}:ev:${index}`,
    at: zone.updatedAt,
    source: zone.origin === 'active' ? 'runtime' : 'protocol-observed',
    action: zone.origin === 'active' ? 'claim' : 'discover',
    affiliation: zone.affiliation,
    position: copyVec3(zone.centroid),
    confidence: zone.confidence,
    ...(zone.selfActorRef !== undefined ? { actorRef: zone.selfActorRef } : {}),
    detail: { text, zoneKind: zone.kind, zoneOrigin: zone.origin },
  }));
  return {
    id: zone.id,
    type: zone.kind === 'base' && zone.affiliation !== 'self' ? 'building' : zoneKindToPlaceType(zone.kind),
    label: zone.label,
    affiliation: zone.affiliation,
    bounds: copyBounds(zone.bounds),
    centroid: copyVec3(zone.centroid),
    evidence: ownershipEvidence,
    confidence: zone.confidence,
    firstSeenAt: zone.createdAt,
    lastSeenAt: zone.lastSeenAt,
    ...(zone.ownerRef !== undefined ? { ownerRef: zone.ownerRef } : {}),
    attributes: {
      [ZONE_METADATA_KEY]: serializeZoneMetadata(zone),
      zoneKind: zone.kind,
      zoneOrigin: zone.origin,
      bufferRadius: zone.bufferRadius,
      policySummary: formatZonePolicySummary(zone),
    },
  };
}

export function serializeZoneMetadata(zone: MarkedZone): Readonly<Record<string, unknown>> {
  return {
    version: 1,
    id: zone.id,
    kind: zone.kind,
    origin: zone.origin,
    label: zone.label,
    bounds: copyBounds(zone.bounds),
    centroid: copyVec3(zone.centroid),
    bufferRadius: zone.bufferRadius,
    policy: { ...zone.policy },
    ...(zone.policyOverrides !== undefined ? { policyOverrides: { ...zone.policyOverrides } } : {}),
    affiliation: zone.affiliation,
    ...(zone.selfActorRef !== undefined ? { selfActorRef: zone.selfActorRef } : {}),
    ...(zone.ownerRef !== undefined ? { ownerRef: zone.ownerRef } : {}),
    ...(zone.note !== undefined ? { note: zone.note } : {}),
    ...(zone.signTexts !== undefined && zone.signTexts.length > 0 ? { signTexts: [...zone.signTexts] } : {}),
    confidence: zone.confidence,
    evidence: [...zone.evidence],
    ...(zone.mineShaft !== undefined ? { mineShaft: { ...zone.mineShaft, entry: copyVec3(zone.mineShaft.entry) } } : {}),
    createdAt: zone.createdAt,
    updatedAt: zone.updatedAt,
    lastSeenAt: zone.lastSeenAt,
  };
}

export function zoneToAtlasHotspot(zone: MarkedZone, scopeKey: string): AtlasHotspotRecord {
  const zoneMeta = serializeZoneMetadata(zone);
  return {
    scopeKey,
    id: zone.id,
    type: 'place',
    subtype: `${ZONE_SUBTYPE_PREFIX}${zone.kind}`,
    label: zone.label,
    affiliation: zone.affiliation,
    ...(zone.ownerRef !== undefined ? { ownerRef: zone.ownerRef } : {}),
    bounds: copyBounds(zone.bounds),
    centroid: copyVec3(zone.centroid),
    confidence: zone.confidence,
    source: zone.origin === 'active' ? 'zone-active' : 'zone-passive',
    status: 'active',
    evidence: zone.evidence.map((text) => ({
      at: zone.updatedAt,
      action: zone.origin === 'active' ? 'mark_zone' : 'discover_zone',
      text,
      zoneKind: zone.kind,
      zoneOrigin: zone.origin,
    })),
    metadata: {
      [ZONE_METADATA_KEY]: zoneMeta,
      zoneKind: zone.kind,
      zoneOrigin: zone.origin,
      bufferRadius: zone.bufferRadius,
      policySummary: formatZonePolicySummary(zone),
    },
    firstSeen: atlasIsoFromEpochMs(zone.createdAt),
    lastSeen: atlasIsoFromEpochMs(zone.lastSeenAt),
    updatedAt: atlasIsoFromEpochMs(zone.updatedAt),
  };
}

function readVec3Obj(value: unknown): Vec3 | null {
  if (!isRecord(value)) return null;
  const x = toFiniteNumber(value['x']);
  const y = toFiniteNumber(value['y']);
  const z = toFiniteNumber(value['z']);
  if (x === undefined || y === undefined || z === undefined) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function readBoundsObj(value: unknown): Bounds3D | null {
  if (!isRecord(value)) return null;
  const min = readVec3Obj(value['min']);
  const max = readVec3Obj(value['max']);
  if (min === null || max === null) return null;
  return normalizeZoneBounds({ min, max });
}

function readPolicyOverrides(value: unknown): ZonePolicyOverrides | undefined {
  if (!isRecord(value)) return undefined;
  const out: {
    allowEnter?: boolean;
    allowBreak?: boolean;
    allowMine?: boolean;
    allowPlace?: boolean;
    allowPlaceUtility?: boolean;
    allowInteract?: boolean;
    allowTake?: boolean;
    allowStore?: boolean;
    miningPreferred?: boolean;
  } = {};
  let hasAny = false;
  const keys = [
    'allowEnter',
    'allowBreak',
    'allowMine',
    'allowPlace',
    'allowPlaceUtility',
    'allowInteract',
    'allowTake',
    'allowStore',
    'miningPreferred',
  ] as const;
  for (const key of keys) {
    if (typeof value[key] === 'boolean') {
      out[key] = value[key];
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function readMineShaft(value: unknown): MineShaftState | undefined {
  if (!isRecord(value)) return undefined;
  const entry = readVec3Obj(value['entry']);
  if (entry === null) return undefined;
  const direction = isMineShaftDirection(value['direction']) ? value['direction'] : 'north';
  const style = isMineShaftStyle(value['style']) ? value['style'] : 'staircase';
  const currentY = toFiniteNumber(value['currentY']) ?? entry.y;
  const targetY = toFiniteNumber(value['targetY']) ?? 16;
  const stepsDug = Math.max(0, Math.floor(toFiniteNumber(value['stepsDug']) ?? 0));
  const lastMinedAt = toFiniteNumber(value['lastMinedAt']);
  return {
    entry,
    direction,
    style,
    currentY: Math.floor(currentY),
    targetY: Math.floor(targetY),
    stepsDug,
    ...(lastMinedAt !== undefined ? { lastMinedAt } : {}),
  };
}

/** Rehydrates a `MarkedZone` from a persisted `AtlasHotspotRecord`, or returns null if not a zone. */
export function zoneFromAtlasHotspot(record: AtlasHotspotRecord): MarkedZone | null {
  if (record.status === 'archived' || record.status === 'resolved') return null;
  const rawZone = isRecord(record.metadata[ZONE_METADATA_KEY]) ? record.metadata[ZONE_METADATA_KEY] : null;
  const subtypeKind = record.subtype?.startsWith(ZONE_SUBTYPE_PREFIX)
    ? record.subtype.slice(ZONE_SUBTYPE_PREFIX.length)
    : undefined;
  const rawKind = rawZone?.['kind'] ?? record.metadata['zoneKind'] ?? subtypeKind;
  if (!isZoneKind(rawKind)) return null;

  const bounds = readBoundsObj(rawZone?.['bounds']) ?? (record.bounds !== undefined ? normalizeZoneBounds(record.bounds) : null);
  if (bounds === null) return null;
  const centroid = readVec3Obj(rawZone?.['centroid']) ?? (record.centroid !== undefined ? copyVec3(record.centroid) : boundsCentroid(bounds));
  const rawOrigin = rawZone?.['origin'] ?? record.metadata['zoneOrigin'] ?? (record.source === 'zone-passive' ? 'passive' : 'active');
  const origin: ZoneOrigin = isZoneOrigin(rawOrigin) ? rawOrigin : 'active';
  const policyOverrides = sanitizePolicyOverrides(rawKind, readPolicyOverrides(rawZone?.['policyOverrides']));
  const policy = resolveZonePolicy(rawKind, policyOverrides);
  const rawBuffer = toFiniteNumber(rawZone?.['bufferRadius']) ?? toFiniteNumber(record.metadata['bufferRadius']);
  const bufferRadius = rawBuffer !== undefined && rawBuffer >= 0 ? Math.floor(rawBuffer) : defaultBufferRadiusForKind(rawKind);
  const createdAt = toFiniteNumber(rawZone?.['createdAt']) ?? atlasEpochMsFromIso(record.firstSeen) ?? 0;
  const lastSeenAt = toFiniteNumber(rawZone?.['lastSeenAt']) ?? atlasEpochMsFromIso(record.lastSeen) ?? createdAt;
  const updatedAt = toFiniteNumber(rawZone?.['updatedAt']) ?? atlasEpochMsFromIso(record.updatedAt) ?? lastSeenAt;
  const mineShaft = readMineShaft(rawZone?.['mineShaft']);
  const rawEvidence = rawZone?.['evidence'];
  const evidence: string[] = [];
  if (Array.isArray(rawEvidence)) {
    for (const item of rawEvidence) {
      if (typeof item === 'string' && item.trim() !== '') evidence.push(item);
    }
  } else {
    for (const item of record.evidence) {
      if (typeof item === 'string' && item.trim() !== '') evidence.push(item);
      else if (isRecord(item) && typeof item['text'] === 'string' && item['text'].trim() !== '') {
        evidence.push(item['text']);
      }
    }
  }
  const ownerRef = typeof rawZone?.['ownerRef'] === 'string' && rawZone['ownerRef'].trim() !== ''
    ? rawZone['ownerRef'].trim()
    : record.ownerRef;
  const note = typeof rawZone?.['note'] === 'string' && rawZone['note'].trim() !== ''
    ? rawZone['note'].trim()
    : undefined;
  const rawSignTexts = rawZone?.['signTexts'];
  const signTexts: string[] = [];
  if (Array.isArray(rawSignTexts)) {
    for (const item of rawSignTexts) {
      if (typeof item === 'string' && item.trim() !== '') signTexts.push(item.trim());
    }
  }
  const affiliation = record.affiliation ?? defaultAffiliationForKind(rawKind);
  const selfActorRef = typeof rawZone?.['selfActorRef'] === 'string'
    ? normalizeZoneActorRef(rawZone['selfActorRef'])
    : undefined;

  return {
    id: record.id,
    kind: rawKind,
    origin,
    label: record.label.trim() !== '' ? record.label.trim() : defaultLabelForKind(rawKind),
    bounds,
    centroid,
    bufferRadius,
    policy,
    ...(policyOverrides !== undefined ? { policyOverrides } : {}),
    affiliation,
    ...(selfActorRef !== undefined ? { selfActorRef } : {}),
    ...(ownerRef !== undefined ? { ownerRef } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(signTexts.length > 0 ? { signTexts } : {}),
    confidence: clamp01(record.confidence),
    evidence,
    ...(mineShaft !== undefined ? { mineShaft } : {}),
    createdAt,
    updatedAt,
    lastSeenAt,
  };
}

/** True when two zones overlap or touch within `gap` blocks in 3D. */
export function zonesOverlap(a: Bounds3D, b: Bounds3D, gap = 0): boolean {
  return boundsGap(a, b) <= gap;
}

/** Expands `existing` bounds to include `incoming`, preserving integer bounds. */
export function mergeZoneBounds(a: Bounds3D, b: Bounds3D): Bounds3D {
  return normalizeZoneBounds(unionBounds(a, b));
}

/** True when `pos` is strictly inside `bounds`. */
export function posInsideBounds(pos: Vec3, bounds: Bounds3D): boolean {
  return positionInBounds(pos, bounds);
}
