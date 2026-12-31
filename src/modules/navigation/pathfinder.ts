/**
 * Project-owned voxel path planner.
 *
 * TypeScript migration of `core/unified-pathfinder.js`. The algorithm is pure:
 * world samples, configuration, entities and time are injected explicitly and
 * no backend/session object is retained. World data is accepted as `unknown`
 * and normalized through record guards before planning.
 */
import type { ClockPort } from '../../ports/index.ts';
import {
  AIR_BLOCK_NAMES,
  isBlockOpen,
  isFallingBlockName,
  isHandOpenablePassage,
  isHazardBlockName,
  isHostileEntityName,
  isLiquidBlockName,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isStructureBlockName,
  isUnbreakableBlock,
  isWaterBlockName,
  stripMinecraftNamespace,
} from '../knowledge/index.ts';
import {
  finiteNumberFrom,
  firstTruthy,
  integerOr,
  isRecord,
  isUnknownArray,
  normalizeBlockPosition,
  numberOr,
  readField,
  toFiniteNumber,
} from './internal.ts';

export type PathClock = Pick<ClockPort, 'nowMs'>;

const ZERO_CLOCK: PathClock = Object.freeze({ nowMs: (): number => 0 });

export interface PathPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface PathBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface NormalizedBlockRecord {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly isAir: boolean;
  readonly solid: boolean;
  readonly known: boolean;
  readonly properties: unknown;
  readonly standingHeight?: number;
  readonly nativeDoorShapes?: readonly (readonly number[])[];
}

/** A proven dry cell for strictly water-avoiding internal actions. */
export function isKnownDryBlock(block: NormalizedBlockRecord | undefined): boolean {
  const waterlogged = readField(block?.properties, 'waterlogged');
  return block?.known === true && !isWaterBlockName(block.name) && waterlogged !== true && waterlogged !== 'true';
}

export type PathBlockMap = Map<string, NormalizedBlockRecord>;

export type PlacementFace = 'up' | 'east' | 'west' | 'south' | 'north';

export interface PathPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly face: PlacementFace;
  readonly item: string;
}

export interface PathBreakPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
}

export interface PathOpenPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
}

export interface PathEdge {
  readonly cost: number;
  readonly breakPositions: PathBreakPosition[];
  readonly openPositions?: PathOpenPosition[];
  readonly doorway?: true;
  readonly place?: PathPlacement;
}

export interface PathNode {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly edge?: PathEdge;
}

export interface PathfinderConfig {
  readonly allowBreak: boolean;
  readonly allowPlace: boolean;
  readonly allowWater?: boolean;
  /** Internal pickup policy: even shallow-water cells are excluded. */
  readonly dryOnly?: boolean;
  readonly allowParkour: boolean;
  readonly allowSprint: boolean;
  readonly canOpenDoors: boolean;
  readonly openDoorCost?: number;
  readonly maxFallHeight: number;
  readonly avoidHazards: boolean;
  readonly avoidHostileMobs: boolean;
  readonly hostileAvoidRadius: number;
  readonly protectBuilds: boolean;
  readonly autoTool: boolean;
  readonly digCost: number;
  readonly placeCost: number;
  readonly maxExpansions: number;
  readonly timeBudgetMs: number;
  readonly segmentLength: number;
  readonly regionPadding: number;
  readonly regionMaxBlocks: number;
  /** Building material item used when `allowPlace` permits bridging a sampled gap. */
  readonly scaffold?: string | null;
  readonly isProtected?: (block: NormalizedBlockRecord) => unknown;
  readonly isPlaceProtected?: (block: NormalizedBlockRecord) => unknown;
  readonly isRisky?: (position: PathPosition) => unknown;
  readonly dontMineUnderFallingBlock?: boolean;
  readonly dontCreateFlow?: boolean;
  readonly blocksToAvoidBreaking?: readonly string[];
  /** Exploration mode: allow returning the best safe prefix as `SURVEY_PREFIX`. */
  readonly survey?: boolean;
  /** Return the best executable prefix when bounded planning cannot reach a distant goal. */
  readonly allowPartialPath?: boolean;
}

export type PathfinderConfigInput = Partial<PathfinderConfig>;

export const DEFAULT_PATHFINDER_CONFIG: Readonly<PathfinderConfig> = Object.freeze({
  allowBreak: true,
  allowPlace: false,
  allowParkour: true,
  allowSprint: true,
  canOpenDoors: true,
  openDoorCost: 1.5,
  maxFallHeight: 3,
  avoidHazards: true,
  avoidHostileMobs: true,
  hostileAvoidRadius: 12,
  protectBuilds: true,
  autoTool: true,
  digCost: 3,
  placeCost: 20,
  maxExpansions: 18000,
  timeBudgetMs: 1200,
  segmentLength: 12,
  regionPadding: 4,
  regionMaxBlocks: 28000,
});

export interface PathResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly path: readonly PathNode[];
  readonly expanded?: number;
  readonly durationMs?: number;
  readonly bounds?: PathBounds;
  readonly sampled?: number;
  readonly cost?: number;
  readonly closest?: PathPosition;
  readonly closestDistance?: number;
  readonly partial?: boolean;
  readonly startBreakPositions?: readonly PathBreakPosition[];
  readonly startOpenPositions?: readonly PathOpenPosition[];
  readonly startPlace?: PathPlacement;
}

export interface PlanUnifiedPathOptions {
  readonly start?: unknown;
  readonly goal?: unknown;
  readonly blocks?: unknown;
  readonly entities?: unknown;
  readonly config?: PathfinderConfigInput | null;
  readonly bounds?: unknown;
  readonly blockedNodes?: ReadonlySet<string> | null;
  /** Cells that may be traversed but were rejected as live arrival endpoints. */
  readonly excludedGoalNodes?: ReadonlySet<string> | null;
  /**
   * Time source for `durationMs` and `timeBudgetMs`. Defaults to a zero clock,
   * which keeps planning deterministic and never expires the time budget;
   * production callers should inject the session `ClockPort`.
   */
  readonly clock?: PathClock | null;
  /** Cooperative cancellation hook checked at bounded search checkpoints. */
  readonly shouldCancel?: () => boolean;
}

interface ResolvedGoal {
  readonly kind: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly range: number;
  readonly distance: number | null;
  readonly requiredY: number | null;
  readonly verticalTolerance: number;
  readonly avoidPositions: readonly PathPosition[];
  readonly maxReach: number | null;
}

interface NeighborContext {
  readonly blocks: ReadonlyMap<string, NormalizedBlockRecord>;
  readonly config: PathfinderConfig;
  readonly bounds: PathBounds;
  readonly entities: unknown;
  readonly blockedNodes: ReadonlySet<string> | null;
  readonly avoidSet: ReadonlySet<string>;
}

interface PathEdgeCandidate {
  readonly node: PathPosition;
  readonly cost: number;
  readonly breakPositions: PathBreakPosition[];
  readonly openPositions: PathOpenPosition[];
  readonly doorway?: true;
  readonly place: PathPlacement | null;
}

interface CameFromEntry {
  readonly parent: string | null;
  readonly node: PathPosition;
  readonly edge?: PathEdge;
}

interface OpenEntry {
  readonly key: string;
  readonly node: PathPosition;
  readonly priority: number;
}

interface BestNode {
  readonly key: string;
  readonly node: PathPosition;
  readonly heuristic: number;
}

const CARDINAL_DIRECTIONS: readonly (readonly [number, number])[] = Object.freeze([
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const);

const PARTIAL_PATH_BACKOFF_COEFFICIENTS: readonly number[] = Object.freeze([1.5, 2, 2.5, 3, 4, 5, 10]);

export function blockKey(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

export function normalizeBlockName(name: unknown): string {
  return stripMinecraftNamespace(name);
}

function normalizeAvoidPosition(value: unknown): PathPosition | null {
  const p = normalizeBlockPosition(value);
  return p ? { x: p.x, y: p.y, z: p.z } : null;
}

function normalizedPosition(value: unknown): PathPosition | null {
  return normalizeAvoidPosition(value);
}

export function normalizeBlockRecord(record: unknown = {}): NormalizedBlockRecord | null {
  if (!isRecord(record)) return null;
  const position = readField(record, 'position');
  const rawX = readField(record, 'x') ?? readField(position, 'x');
  const rawY = readField(record, 'y') ?? readField(position, 'y');
  const rawZ = readField(record, 'z') ?? readField(position, 'z');
  const x = finiteNumberFrom(rawX, null);
  const y = finiteNumberFrom(rawY, null);
  const z = finiteNumberFrom(rawZ, null);
  if (x === null || y === null || z === null) return null;
  const rawName = readField(record, 'name') ?? readField(record, 'block') ?? readField(record, 'type');
  const name = normalizeBlockName(rawName);
  const known = readField(record, 'known') !== false
    && readField(record, 'loaded') !== false
    && !readField(record, 'unknown')
    && !readField(record, 'missing');
  const isAir = known && (readField(record, 'isAir') === true || AIR_BLOCK_NAMES.has(name) || name === '');
  const isOpenDoorOrGate = /(?:_door|_fence_gate)$/.test(name) && isBlockOpen(record);
  const inferredNonSolid = isAir
    || readField(record, 'boundingBox') === 'empty'
    || isOpenDoorOrGate
    || isReplaceableBlock(record)
    || isSoftObstructionBlock(record);
  const rawSolid = readField(record, 'solid');
  const properties = readField(record, 'properties');
  const standingHeight = finiteNumberFrom(readField(record, 'standingHeight'), null);
  // Only backend-supplied native door boxes, not inferred render/model
  // geometry. Reject malformed/unknown data rather than approximating it.
  const rawDoorShapes = readField(record, 'nativeDoorShapes');
  const nativeDoorShapes = !name.includes(':') && name.endsWith('_door')
    && isUnknownArray(rawDoorShapes) && rawDoorShapes.length > 0 && rawDoorShapes.length <= 8
    && rawDoorShapes.every((shape) => isUnknownArray(shape) && shape.length === 6
      && shape.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1))
    ? rawDoorShapes as readonly (readonly number[])[] : undefined;
  const solid = isOpenDoorOrGate
    ? false
    : rawSolid === undefined
      ? !inferredNonSolid
      : Boolean(rawSolid) && !isAir && !isReplaceableBlock(record);
  return {
    x: Math.floor(x),
    y: Math.floor(y),
    z: Math.floor(z),
    name: name !== '' ? name : 'air',
    isAir,
    solid,
    known,
    properties: firstTruthy(properties) ?? null,
    ...(standingHeight !== null && standingHeight > 0 ? { standingHeight } : {}),
    ...(nativeDoorShapes !== undefined ? { nativeDoorShapes } : {}),
  };
}

/**
 * Choose a body-width horizontal lane for one flat cardinal doorway edge.
 * The player radius is 0.3; reserve a small additional clearance to avoid
 * server/client friction drift. The lane stays in the existing voxel column.
 * No new A* node dimensions or shape scans on ordinary edges.
 */
export function doorwayLane(
  from: PathPosition,
  next: PathPosition,
  doors: readonly NormalizedBlockRecord[],
): number | null {
  const alongX = from.x !== next.x;
  const radius = 0.325;
  const lateralBase = alongX ? from.z : from.x;
  const alongMin = Math.min(alongX ? from.x : from.z, alongX ? next.x : next.z) + 0.5 - radius;
  const alongMax = Math.max(alongX ? from.x : from.z, alongX ? next.x : next.z) + 0.5 + radius;
  let intervals: { min: number; max: number }[] = [{ min: lateralBase + radius, max: lateralBase + 1 - radius }];
  for (const door of doors) {
    if (!door.known || !isBlockOpen(door) || door.nativeDoorShapes === undefined) return null;
    for (const shape of door.nativeDoorShapes) {
      const [minX, minY, minZ, maxX, maxY, maxZ] = shape;
      if (minX === undefined || minY === undefined || minZ === undefined
        || maxX === undefined || maxY === undefined || maxZ === undefined
        || minX >= maxX || minY >= maxY || minZ >= maxZ) return null;
      if (door.y + maxY <= from.y || door.y + minY >= from.y + 1.8) continue;
      const slabMin = (alongX ? door.x + minX : door.z + minZ);
      const slabMax = (alongX ? door.x + maxX : door.z + maxZ);
      if (slabMax <= alongMin || slabMin >= alongMax) continue;
      const blockedMin = (alongX ? door.z + minZ : door.x + minX) - radius;
      const blockedMax = (alongX ? door.z + maxZ : door.x + maxX) + radius;
      intervals = intervals.flatMap(({ min, max }) => {
        if (blockedMax <= min || blockedMin >= max) return [{ min, max }];
        return [
          ...(blockedMin > min ? [{ min, max: blockedMin }] : []),
          ...(blockedMax < max ? [{ min: blockedMax, max }] : []),
        ];
      });
    }
  }
  const lane = intervals.sort((a, b) => (b.max - b.min) - (a.max - a.min))[0];
  return lane !== undefined && lane.max - lane.min >= 0.02 ? (lane.min + lane.max) / 2 : null;
}

export function makeBlockMap(records: unknown = []): PathBlockMap {
  const map: PathBlockMap = new Map();
  if (records instanceof Map) {
    for (const [key, value] of records) {
      const rec = normalizeBlockRecord(value);
      if (!rec) continue;
      map.set(typeof key === 'string' && key !== '' ? key : blockKey(rec.x, rec.y, rec.z), rec);
    }
    return map;
  }
  const blocks = isUnknownArray(records) ? records : readField(records, 'blocks');
  if (!isUnknownArray(blocks)) return map;
  for (const value of blocks) {
    const rec = normalizeBlockRecord(value);
    if (rec) map.set(blockKey(rec.x, rec.y, rec.z), rec);
  }
  return map;
}

function pointDistance(a: PathPosition, b: PathPosition): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/** A voxel node denotes a standable cell, not its northwest floor corner. */
function standingDistance(node: PathPosition, target: PathPosition, blocks?: PathBlockMap): number {
  const support = blocks?.get(blockKey(node.x, node.y - 1, node.z));
  const y = support?.standingHeight !== undefined ? support.y + support.standingHeight : node.y;
  return Math.hypot(node.x + 0.5 - target.x, y - target.y, node.z + 0.5 - target.z);
}

function entityHostile(entity: unknown): boolean {
  if (!isRecord(entity)) return false;
  if (entity['type'] === 'player' || entity['type'] === 'object') return false;
  if (entity['kind'] === 'hostile' || entity['hostile'] === true) return true;
  const rawName = firstTruthy(entity['name'], entity['typeName'], entity['displayName']);
  const name = typeof rawName === 'string'
    ? rawName
    : typeof rawName === 'number' || typeof rawName === 'boolean'
      ? String(rawName)
      : '';
  return isHostileEntityName(name);
}

export function isHostileEntity(entity: unknown): boolean {
  return entityHostile(entity);
}

function asBounds(bounds: unknown, start: PathPosition, target: PathPosition): PathBounds {
  const keys = ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'] as const;
  if (isRecord(bounds) && keys.every((key) => Number.isFinite(Number(bounds[key])))) {
    return {
      minX: Math.floor(Number(bounds['minX'])),
      maxX: Math.floor(Number(bounds['maxX'])),
      minY: Math.floor(Number(bounds['minY'])),
      maxY: Math.floor(Number(bounds['maxY'])),
      minZ: Math.floor(Number(bounds['minZ'])),
      maxZ: Math.floor(Number(bounds['maxZ'])),
    };
  }
  const pad = 8;
  return {
    minX: Math.min(start.x, target.x) - pad,
    maxX: Math.max(start.x, target.x) + pad,
    minY: Math.min(start.y, target.y) - 4,
    maxY: Math.max(start.y, target.y) + 4,
    minZ: Math.min(start.z, target.z) - pad,
    maxZ: Math.max(start.z, target.z) + pad,
  };
}

function inBounds(pos: PathPosition, bounds: PathBounds): boolean {
  return pos.x >= bounds.minX && pos.x <= bounds.maxX
    && pos.y >= bounds.minY && pos.y <= bounds.maxY
    && pos.z >= bounds.minZ && pos.z <= bounds.maxZ;
}

function standingNodeOverlapsFootprint(node: PathPosition, footprint: readonly PathPosition[]): boolean {
  for (const cell of footprint) {
    if (cell.x === node.x && cell.z === node.z && (cell.y === node.y || cell.y === node.y + 1)) {
      return true;
    }
  }
  return false;
}

function eyeDistanceToBlock(
  player: PathPosition,
  block: PathPosition,
  options: { readonly eyeHeight?: number; readonly centered?: boolean } = {},
): number {
  const eyeHeight = options.eyeHeight ?? 1.62;
  const centered = options.centered ?? false;
  const bx = Math.floor(block.x);
  const by = Math.floor(block.y);
  const bz = Math.floor(block.z);
  if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)) return Infinity;
  const px = player.x + (centered ? 0.5 : 0);
  const py = player.y + eyeHeight;
  const pz = player.z + (centered ? 0.5 : 0);
  if (![px, py, pz].every((n) => Number.isFinite(n))) return Infinity;
  return Math.hypot(px - (bx + 0.5), py - (by + 0.5), pz - (bz + 0.5));
}

function resolveGoal(goal: unknown, start: PathPosition): ResolvedGoal | null {
  if (!isRecord(goal)) return null;
  const rawX = readField(goal, 'x');
  const rawY = readField(goal, 'y');
  const rawZ = readField(goal, 'z');
  const effectiveX = rawX ?? start.x;
  const effectiveY = rawY ?? start.y;
  const effectiveZ = rawZ ?? start.z;
  if (!Number.isFinite(Number(effectiveX)) || !Number.isFinite(Number(effectiveY)) || !Number.isFinite(Number(effectiveZ))) {
    return null;
  }
  const rawKind = readField(goal, 'kind');
  const kind = typeof rawKind === 'string' && rawKind !== '' ? rawKind : 'near';
  const rawAvoid = readField(goal, 'avoidPositions');
  const avoidPositions: PathPosition[] = [];
  if (isUnknownArray(rawAvoid)) {
    for (const candidate of rawAvoid) {
      const pos = normalizeAvoidPosition(candidate);
      if (pos) avoidPositions.push(pos);
    }
  }
  const rawMaxReach = readField(goal, 'maxReach');
  const numericMaxReach = Number(rawMaxReach);
  const maxReach = Number.isFinite(numericMaxReach) && numericMaxReach > 0 ? numericMaxReach : null;
  const rawTolerance = readField(goal, 'verticalTolerance');
  return {
    kind,
    x: numberOr(rawX, start.x),
    y: numberOr(rawY, start.y),
    z: numberOr(rawZ, start.z),
    range: Math.max(0, numberOr(readField(goal, 'range'), 0)),
    distance: finiteNumberFrom(readField(goal, 'distance'), null),
    requiredY: toFiniteNumber(readField(goal, 'requiredY')),
    verticalTolerance: rawTolerance === null || rawTolerance === undefined ? 2 : Number(rawTolerance),
    avoidPositions,
    maxReach,
  };
}

function goalSatisfied(pos: PathPosition, goal: ResolvedGoal, blocks: PathBlockMap): boolean {
  if (goal.requiredY !== null && Math.abs(pos.y - goal.requiredY) > goal.verticalTolerance) return false;
  if (goal.avoidPositions.length > 0 && standingNodeOverlapsFootprint(pos, goal.avoidPositions)) return false;
  if (goal.maxReach !== null && eyeDistanceToBlock(pos, goal, { centered: true }) > goal.maxReach) return false;
  switch (goal.kind) {
    case 'y':
      return Math.abs(pos.y - goal.y) <= goal.range;
    case 'follow':
      return Math.hypot(pos.x + 0.5 - goal.x, pos.z + 0.5 - goal.z) <= goal.range;
    case 'xz':
      return Math.hypot(pos.x - goal.x, pos.z - goal.z) <= goal.range;
    case 'flee': {
      const wanted = goal.distance !== null && goal.distance !== 0
        ? goal.distance
        : goal.range !== 0 ? goal.range : 8;
      return Math.hypot(pos.x - goal.x, pos.z - goal.z) >= Math.max(1, wanted);
    }
    case 'cell':
      return pos.x === goal.x && pos.y === goal.y && pos.z === goal.z;
    case 'near':
      return standingDistance(pos, goal, blocks) <= goal.range;
    default:
      return pointDistance(pos, goal) <= Math.max(0.5, goal.range);
  }
}

function goalDistance(pos: PathPosition, goal: ResolvedGoal, blocks: PathBlockMap): number {
  let base: number;
  switch (goal.kind) {
    case 'y':
      base = Math.max(0, Math.abs(pos.y - goal.y) - (goal.range || 0));
      break;
    case 'follow':
      base = Math.max(0, Math.hypot(pos.x + 0.5 - goal.x, pos.z + 0.5 - goal.z) - goal.range);
      break;
    case 'xz':
      base = Math.max(0, Math.hypot(pos.x - goal.x, pos.z - goal.z) - (goal.range || 0));
      break;
    case 'flee': {
      const wanted = goal.distance !== null && goal.distance !== 0
        ? goal.distance
        : goal.range !== 0 ? goal.range : 8;
      base = Math.max(0, wanted - Math.hypot(pos.x - goal.x, pos.z - goal.z));
      break;
    }
    case 'near':
      base = Math.max(0, standingDistance(pos, goal, blocks) - goal.range);
      break;
    default:
      base = Math.max(0, pointDistance(pos, goal) - (goal.range || 0));
      break;
  }
  if (goal.avoidPositions.length > 0 && standingNodeOverlapsFootprint(pos, goal.avoidPositions)) {
    return Math.max(base, 1.5);
  }
  return base;
}

function pathDistanceFrom(start: PathPosition, end: PathPosition): number {
  return Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z);
}

function isHazard(block: NormalizedBlockRecord | undefined): boolean {
  return isHazardBlockName(block, { includeWater: true, includeTnt: true });
}

function isFree(block: NormalizedBlockRecord | undefined): boolean {
  if (!block) return false;
  return block.known && (block.isAir || !block.solid);
}

function isSupport(block: NormalizedBlockRecord | undefined, config: PathfinderConfig | null = null): boolean {
  if (!block || !block.known || block.isAir || !block.solid) return false;
  if (config?.avoidHazards !== false && isHazard(block)) return false;
  return true;
}

function canOpenDoor(block: NormalizedBlockRecord | undefined, config: PathfinderConfig): boolean {
  if (!config.canOpenDoors || !block || !block.known || block.isAir) return false;
  return isHandOpenablePassage(block) && !isBlockOpen(block);
}

function addOpenPosition(list: PathOpenPosition[], block: NormalizedBlockRecord): void {
  // Collapse upper/lower halves of the same double-block door so execution only toggles it once.
  const isTwoBlockDoor = block.name.endsWith('_door');
  if (isTwoBlockDoor) {
    const existing = list.findIndex((item) => item.x === block.x && item.z === block.z && item.name === block.name && Math.abs(item.y - block.y) === 1);
    if (existing !== -1) {
      const prev = list[existing];
      if (prev && block.y < prev.y) list[existing] = { x: block.x, y: block.y, z: block.z, name: block.name };
      return;
    }
  }
  list.push({ x: block.x, y: block.y, z: block.z, name: block.name });
}

function isPlaceBlocked(block: NormalizedBlockRecord, config: PathfinderConfig): boolean {
  const fn = config.isPlaceProtected ?? config.isProtected;
  return fn ? Boolean(fn(block)) : false;
}

function isFarmlandOrCropName(name: string): boolean {
  const n = normalizeBlockName(name);
  return n === 'farmland' || n === 'wheat' || n === 'carrots' || n === 'potatoes' || n === 'beetroots' || n.endsWith('_crop');
}

function canBreak(
  block: NormalizedBlockRecord | undefined,
  config: PathfinderConfig,
  avoidSet: ReadonlySet<string> | null = null,
): boolean {
  if (!block || !block.known || block.isAir || !block.solid) return false;
  const name = normalizeBlockName(block.name);
  if (isHazard(block) || isUnbreakableBlock(block)) return false;
  if (config.protectBuilds && isStructureBlockName(block)) return false;
  if (config.isProtected?.(block)) return false;
  if (avoidSet) return !avoidSet.has(name);
  return !(config.blocksToAvoidBreaking ?? []).some((item) => normalizeBlockName(item) === name);
}

function entityPenalty(
  pos: PathPosition,
  entities: unknown,
  config: PathfinderConfig,
  fromNode?: PathPosition,
): number {
  if (!config.avoidHostileMobs || !isUnknownArray(entities) || entities.length === 0) return 0;
  let penalty = 0;
  const radius = Math.max(0, numberOr(config.hostileAvoidRadius, 12));
  const minSafe = Math.max(3, radius * 0.35);
  for (const entity of entities) {
    if (!entityHostile(entity)) continue;
    const ep = normalizeAvoidPosition(readField(entity, 'position') ?? entity);
    if (!ep) continue;
    const dy = Math.abs(pos.y - ep.y);
    // Ignore hostiles separated by 5+ blocks vertically (e.g. cave/underwater mobs
    // below a solid surface) so underground mobs do not create an invisible wall above.
    if (dy >= 5) continue;
    const d = Math.hypot(pos.x - ep.x, dy, pos.z - ep.z);
    if (d <= minSafe) {
      // If we are already inside a hostile mob's exclusion radius, allow steps
      // that strictly increase distance away from the mob (with a high finite
      // cost) so the planner can retreat instead of freezing with NO_PATH.
      if (fromNode) {
        const prevDist = Math.hypot(fromNode.x - ep.x, Math.abs(fromNode.y - ep.y), fromNode.z - ep.z);
        if (prevDist <= minSafe && d > prevDist + 0.05) {
          penalty += (minSafe - d + 1) * 20;
          continue;
        }
      }
      return Infinity;
    }
    if (d < radius) penalty += (radius - d + 1) * 3;
  }
  return penalty;
}

class MinHeap {
  private readonly items: OpenEntry[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: OpenEntry): void {
    this.items.push(item);
    let i = this.items.length - 1;
    while (i > 0) {
      const p = Math.floor((i - 1) / 2);
      const parent = this.items[p];
      if (!parent || parent.priority <= item.priority) break;
      this.items[i] = parent;
      i = p;
    }
    this.items[i] = item;
  }

  pop(): OpenEntry | null {
    if (this.items.length === 0) return null;
    const top = this.items[0];
    const last = this.items.pop();
    if (!top) return null;
    if (this.items.length > 0 && last) {
      let i = 0;
      for (;;) {
        const leftIndex = i * 2 + 1;
        const left = this.items[leftIndex];
        if (!left) break;
        const rightIndex = leftIndex + 1;
        const right = this.items[rightIndex];
        let childIndex = leftIndex;
        if (right && right.priority < left.priority) childIndex = rightIndex;
        const child = this.items[childIndex];
        if (!child || child.priority >= last.priority) break;
        this.items[i] = child;
        i = childIndex;
      }
      this.items[i] = last;
    }
    return top;
  }
}

function neighbors(node: PathPosition, context: NeighborContext): PathEdgeCandidate[] {
  const out: PathEdgeCandidate[] = [];
  const { blocks, config, bounds, entities, blockedNodes, avoidSet } = context;
  const maxFall = Math.max(0, integerOr(config.maxFallHeight, 3));
  const dySteps: number[] = [0, 1];
  for (let d = 1; d <= maxFall; d++) dySteps.push(-d);
  const currentFoot = blocks.get(blockKey(node.x, node.y, node.z));
  const currentHead = blocks.get(blockKey(node.x, node.y + 1, node.z));
  for (const [dx, dz] of CARDINAL_DIRECTIONS) {
    for (const dy of dySteps) {
      const next: PathPosition = { x: node.x + dx, y: node.y + dy, z: node.z + dz };
      if (!inBounds(next, bounds) || blockedNodes?.has(blockKey(next.x, next.y, next.z))) continue;
      // Stepping up requires headroom above current node before jumping (or breakable ceiling in tunnels).
      const headroomBreak: PathBreakPosition[] = [];
      if (dy === 1) {
        const currentHeadroom = blocks.get(blockKey(node.x, node.y + 2, node.z));
        if (!isFree(currentHeadroom)) {
          if (!currentHeadroom || !config.allowBreak || !canBreak(currentHeadroom, config, avoidSet)) continue;
          headroomBreak.push({ x: node.x, y: node.y + 2, z: node.z, name: currentHeadroom.name });
        }
      }
      // Dropping down requires intermediate vertical clearance above the landing column.
      if (dy < 0) {
        let dropClear = true;
        for (let cy = next.y + 2; cy <= node.y + 1; cy++) {
          if (!isFree(blocks.get(blockKey(next.x, cy, next.z)))) {
            dropClear = false;
            break;
          }
        }
        if (!dropClear) continue;
      }
      const sideA = blocks.get(blockKey(next.x, next.y, next.z));
      const sideB = blocks.get(blockKey(next.x, next.y + 1, next.z));
      const support = blocks.get(blockKey(next.x, next.y - 1, next.z));
      if (config.dryOnly === true && ![sideA, sideB, support].every(isKnownDryBlock)) continue;
      // Only bridge a sampled, empty cell beside an existing support. Unknown
      // chunks must never turn into hypothetical floors.
      let place: PathPlacement | null = null;
      const scaffold = config.scaffold;
      const supportIsWater = support !== undefined
        && isWaterBlockName(support.name)
        && !isHazardBlockName(support, { includeWater: false, includeTnt: true });
      const swimStep = config.allowWater === true
        && ((sideA !== undefined && isWaterBlockName(sideA.name) && !isHazardBlockName(sideA, { includeWater: false, includeTnt: true }))
          || supportIsWater);
      if (!isSupport(support, config) && !swimStep) {
        if (!config.allowPlace || scaffold === null || scaffold === undefined || scaffold === ''
          || !support?.known || !support.isAir || dy < 0 || isPlaceBlocked(support, config)) continue;
        // Never bridge through or over farmland/crop rows (bridges crush crops and clutter fields).
        if (isFarmlandOrCropName(support.name) || CARDINAL_DIRECTIONS.some(([sx, sz]) => {
          const adjacent = blocks.get(blockKey(support.x + sx, support.y, support.z + sz));
          return adjacent !== undefined && isFarmlandOrCropName(adjacent.name);
        })) continue;
        const reference = dy === 0
          ? blocks.get(blockKey(node.x, node.y - 1, node.z))
          : blocks.get(blockKey(next.x, next.y - 2, next.z));
        if (!isSupport(reference, config)) continue;
        // An unrecorded house can still be recognized from its frame.
        // Never fill a passage in a built floor or between built walls.
        if (config.protectBuilds && (isStructureBlockName(reference)
          || CARDINAL_DIRECTIONS.some(([sx, sz]) => isStructureBlockName(blocks.get(blockKey(support.x + sx, support.y, support.z + sz)))))) continue;
        const face: PlacementFace = dy > 0 ? 'up' : dx > 0 ? 'east' : dx < 0 ? 'west' : dz > 0 ? 'south' : 'north';
        place = { x: support.x, y: support.y, z: support.z, face, item: scaffold };
      }
      if (config.isRisky?.(next)) continue;
      const breakPositions: PathBreakPosition[] = [...headroomBreak];
      const openPositions: PathOpenPosition[] = [];
      if (!isFree(sideA) && !(swimStep && sideA !== undefined && isWaterBlockName(sideA.name))) {
        if (sideA && canOpenDoor(sideA, config)) {
          addOpenPosition(openPositions, sideA);
        } else {
          if (!sideA || !config.allowBreak || !canBreak(sideA, config, avoidSet)) continue;
          breakPositions.push({ x: next.x, y: next.y, z: next.z, name: sideA.name });
        }
      }
      if (!isFree(sideB) && !(swimStep && sideB !== undefined && isWaterBlockName(sideB.name))) {
        if (sideB && canOpenDoor(sideB, config)) {
          addOpenPosition(openPositions, sideB);
        } else {
          if (!sideB || !config.allowBreak || !canBreak(sideB, config, avoidSet)) continue;
          breakPositions.push({ x: next.x, y: next.y + 1, z: next.z, name: sideB.name });
        }
      }
      if (breakPositions.length > 0 && (place !== null || breakPositions.some((cell) => {
        const above = blocks.get(blockKey(cell.x, cell.y + 1, cell.z));
        if (config.dontMineUnderFallingBlock === true && isFallingBlockName(above)) return true;
        return config.dontCreateFlow === true && (isLiquidBlockName(above)
          || CARDINAL_DIRECTIONS.some(([sx, sz]) => isLiquidBlockName(blocks.get(blockKey(cell.x + sx, cell.y, cell.z + sz)))));
      }))) continue;
      const shallowWaterStep = dy >= -1
        && dy <= 0
        && sideA !== undefined
        && isWaterBlockName(sideA.name)
        && sideB?.known === true
        && !isWaterBlockName(sideB.name)
        && (sideB.isAir || !sideB.solid)
        && isSupport(support, config);
      const nonWaterHazard = isHazardBlockName(support, { includeWater: false, includeTnt: true })
        || isHazardBlockName(sideA, { includeWater: false, includeTnt: true })
        || isHazardBlockName(sideB, { includeWater: false, includeTnt: true });
      if (config.avoidHazards && (swimStep ? nonWaterHazard : (isHazard(support) || (!shallowWaterStep && isHazard(sideA)) || isHazard(sideB)))) continue;
      const drop = node.y - next.y;
      const mobPenalty = entityPenalty(next, entities, config, node);
      if (!Number.isFinite(mobPenalty)) continue;
      const openDoorCost = Math.max(0.1, numberOr(config.openDoorCost, 1.5));
      const waterCost = swimStep ? (sideB !== undefined && isWaterBlockName(sideB.name) ? 4.5 : 1.8) : 0;
      const doorway = currentFoot?.nativeDoorShapes !== undefined || currentHead?.nativeDoorShapes !== undefined
        || sideA?.nativeDoorShapes !== undefined || sideB?.nativeDoorShapes !== undefined;
      if (doorway) {
        if (dy !== 0 || swimStep || place !== null || breakPositions.length > 0) continue;
        const doors = [currentFoot, currentHead, sideA, sideB]
          .filter((b): b is NormalizedBlockRecord => b?.nativeDoorShapes !== undefined);
        if (doors.every(isBlockOpen) && doorwayLane(node, next, doors) === null) continue;
      }
      const cost = 1 + (dy > 0 ? 0.8 : 0) + Math.max(0, drop - 1) * 0.7 + waterCost
        + breakPositions.length * Math.max(0.1, numberOr(config.digCost, 3))
        + openPositions.length * openDoorCost
        + mobPenalty;
      out.push({ node: next, cost: cost + (place ? config.placeCost : 0), breakPositions, openPositions, place, ...(doorway ? { doorway: true as const } : {}) });
    }
  }
  // Vertical pillar-up (jump and place scaffold directly underfoot) when allowPlace + scaffold are enabled.
  const scaffold = config.scaffold;
  if (config.allowPlace && scaffold !== null && scaffold !== undefined && scaffold !== '') {
    const upNext: PathPosition = { x: node.x, y: node.y + 1, z: node.z };
    if (inBounds(upNext, bounds) && !blockedNodes?.has(blockKey(upNext.x, upNext.y, upNext.z))) {
      const currentSupport = blocks.get(blockKey(node.x, node.y - 1, node.z));
      const feetCell = blocks.get(blockKey(node.x, node.y, node.z));
      const headCell = blocks.get(blockKey(node.x, node.y + 1, node.z));
      const headroom = blocks.get(blockKey(node.x, node.y + 2, node.z));
      // Strictly pure air: wheat/water/tall grass/flowers have solid=false and must NEVER be replaced.
      const feetSafeToPlace = feetCell !== undefined
        && Boolean(feetCell.known && feetCell.isAir)
        && !isPlaceBlocked(feetCell, config)
        && normalizeBlockName(currentSupport?.name) !== 'farmland'
        && !(config.protectBuilds && isStructureBlockName(currentSupport));
      if (isSupport(currentSupport, config) && feetSafeToPlace && isFree(headCell) && !config.isRisky?.(upNext)) {
        const upBreaks: PathBreakPosition[] = [];
        let headroomOk = isFree(headroom);
        if (!headroomOk && headroom && config.allowBreak && canBreak(headroom, config, avoidSet)) {
          const aboveHead = blocks.get(blockKey(node.x, node.y + 3, node.z));
          const safeBreak = !(config.dontMineUnderFallingBlock === true && isFallingBlockName(aboveHead))
            && !(config.dontCreateFlow === true && (isLiquidBlockName(aboveHead)
              || CARDINAL_DIRECTIONS.some(([sx, sz]) => isLiquidBlockName(blocks.get(blockKey(node.x + sx, node.y + 2, node.z + sz))))));
          if (safeBreak) {
            upBreaks.push({ x: node.x, y: node.y + 2, z: node.z, name: headroom.name });
            headroomOk = true;
          }
        }
        const upHazard = config.avoidHazards && (isHazard(headCell) || isHazard(headroom));
        const upMobPenalty = entityPenalty(upNext, entities, config, node);
        if (headroomOk && !upHazard && Number.isFinite(upMobPenalty)) {
          const cost = 1.8 + config.placeCost
            + upBreaks.length * Math.max(0.1, numberOr(config.digCost, 3))
            + upMobPenalty;
          out.push({
            node: upNext,
            cost,
            breakPositions: upBreaks,
            openPositions: [],
            place: { x: node.x, y: node.y, z: node.z, face: 'up', item: scaffold },
          });
        }
      }
    }
  }
  return out;
}

function reconstruct(cameFrom: ReadonlyMap<string, CameFromEntry>, endKey: string, start: PathPosition): PathNode[] {
  const reversed: PathNode[] = [];
  let key: string | null = endKey;
  while (key) {
    const entry = cameFrom.get(key);
    if (!entry) break;
    reversed.push({ x: entry.node.x, y: entry.node.y, z: entry.node.z, ...(entry.edge ? { edge: entry.edge } : {}) });
    key = entry.parent;
  }
  reversed.reverse();
  const first = reversed[0];
  if (first?.x !== start.x || first.y !== start.y || first.z !== start.z) {
    reversed.unshift({ x: start.x, y: start.y, z: start.z });
  }
  return reversed;
}

/**
 * Plan a path through a sampled voxel region.
 * Unknown cells are blocked. This is deliberate because a real client must
 * never treat an unread wall as empty space and then interact through it.
 */
export function planUnifiedPath(options: PlanUnifiedPathOptions = {}): PathResult {
  const { start, goal, blocks, config, bounds = null } = options;
  const entities = options.entities ?? [];
  const blockedNodes = options.blockedNodes ?? null;
  const clock = options.clock ?? ZERO_CLOCK;
  const shouldCancel = options.shouldCancel ?? (() => false);
  const startedAt = clock.nowMs();
  const rawStartX = isRecord(start) ? Number(start['x']) : NaN;
  const rawStartY = isRecord(start) ? Number(start['y']) : NaN;
  const rawStartZ = isRecord(start) ? Number(start['z']) : NaN;
  let s = normalizedPosition(start);
  if (!s) return { ok: false, reason: 'INVALID_START', expanded: 0, path: [] };
  if (shouldCancel()) return { ok: false, reason: 'CANCELLED', expanded: 0, path: [] };
  const g = resolveGoal(goal, s);
  if (!g) return { ok: false, reason: 'INVALID_GOAL', expanded: 0, path: [] };
  const cfg: PathfinderConfig = { ...DEFAULT_PATHFINDER_CONFIG, ...(config ?? {}) };
  const map = makeBlockMap(blocks);
  const box = asBounds(bounds, s, { x: Math.floor(g.x), y: Math.floor(g.y), z: Math.floor(g.z) });
  let startFeet = map.get(blockKey(s.x, s.y, s.z));
  let startHead = map.get(blockKey(s.x, s.y + 1, s.z));
  let startSupport = map.get(blockKey(s.x, s.y - 1, s.z));
  if (!startFeet || !startHead || !startSupport) {
    return { ok: false, reason: 'WORLD_SAMPLE_INCOMPLETE', expanded: 0, path: [], bounds: box, sampled: map.size };
  }
  if (cfg.dryOnly && ![startFeet, startHead, startSupport].every(isKnownDryBlock)) {
    return { ok: false, reason: 'START_BLOCKED', expanded: 0, path: [], bounds: box, sampled: map.size };
  }
  const avoidSet = new Set((cfg.blocksToAvoidBreaking ?? []).map((name) => normalizeBlockName(name)));
  // 1) Sub-block-height supports (farmland 0.9375, dirt_path 0.9375, slabs 0.5, soul_sand/mud/chests 0.875):
  //    entity.y has a fractional part > 0.25 inside the support voxel, so floor(y) lands on the solid
  //    support block itself while (y + 1, y + 2) are open air. Promote start by +1 Y.
  const yFrac = Number.isFinite(rawStartY) ? rawStartY - Math.floor(rawStartY) : 0;
  if (yFrac > 0.25 && !isFree(startFeet) && isSupport(startFeet, cfg)) {
    const promotedHead = map.get(blockKey(s.x, s.y + 2, s.z));
    if (isFree(startHead) && promotedHead && isFree(promotedHead)) {
      s = { x: s.x, y: s.y + 1, z: s.z };
      startSupport = startFeet;
      startFeet = startHead;
      startHead = promotedHead;
    }
  }
  // 2) Ledge overhang: a player's 0.6x0.6 horizontal AABB can rest on a neighboring solid block
  //    while the center point (floor(x), floor(y) - 1, floor(z)) hangs over air. If raw fractional
  //    X/Z coordinates overlap a standable neighbor cell, snap the start node to that cell.
  if ((!isFree(startFeet) || !isFree(startHead) || !isSupport(startSupport, cfg)) && Number.isFinite(rawStartX) && Number.isFinite(rawStartZ) && Number.isFinite(rawStartY)) {
    // Also covers fractional Y on slabs/stairs where standable cells sit at s.y±1.
    const minCx = Math.floor(rawStartX - 1);
    const maxCx = Math.floor(rawStartX + 1);
    const minCz = Math.floor(rawStartZ - 1);
    const maxCz = Math.floor(rawStartZ + 1);
    let best: { x: number; y: number; z: number; dist: number; feet: NormalizedBlockRecord; head: NormalizedBlockRecord; support: NormalizedBlockRecord } | null = null;
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        if (cx === s.x && cz === s.z) continue;
        for (const cy of [s.y, s.y + 1, s.y - 1]) {
          const cFeet = map.get(blockKey(cx, cy, cz));
          const cHead = map.get(blockKey(cx, cy + 1, cz));
          const cSupport = map.get(blockKey(cx, cy - 1, cz));
          if (!cFeet || !cHead || !cSupport) continue;
          if (cfg.dryOnly && ![cFeet, cHead, cSupport].every(isKnownDryBlock)) continue;
          if (!isFree(cFeet) || !isFree(cHead) || !isSupport(cSupport, cfg)) continue;
          if (cfg.isProtected?.(cFeet)) continue;
          const dist = Math.hypot(rawStartX - (cx + 0.5), cy - rawStartY, rawStartZ - (cz + 0.5)) + Math.abs(cy - s.y) * 0.5;
          if (dist > 3.5) continue;
          if (!best || dist < best.dist) {
            best = { x: cx, y: cy, z: cz, dist, feet: cFeet, head: cHead, support: cSupport };
          }
        }
      }
    }
    if (best) {
      s = { x: best.x, y: best.y, z: best.z };
      startFeet = best.feet;
      startHead = best.head;
      startSupport = best.support;
    }
  }
  if (cfg.dryOnly && ![startFeet, startHead, startSupport].every(isKnownDryBlock)) {
    return { ok: false, reason: 'START_BLOCKED', expanded: 0, path: [], bounds: box, sampled: map.size };
  }
  const inShallowWater = (isWaterBlockName(startFeet) || isWaterBlockName(startSupport))
    && (cfg.allowWater === true || (isFree(startHead) && !isWaterBlockName(startHead)))
    && !isHazardBlockName(startFeet, { includeWater: false })
    && !isHazardBlockName(startSupport, { includeWater: false });
  const startBreakPositions: PathBreakPosition[] = [];
  const startOpenPositions: PathOpenPosition[] = [];
  let startPlace: PathPlacement | undefined;
  if (!isFree(startFeet) || !isFree(startHead)) {
    for (const block of [startFeet, startHead]) {
      if (isFree(block)) continue;
      if (canOpenDoor(block, cfg)) {
        addOpenPosition(startOpenPositions, block);
        continue;
      }
      if (!cfg.allowBreak || !canBreak(block, cfg, avoidSet)) {
        return {
          ok: false,
          reason: 'START_BLOCKED',
          expanded: 0,
          path: [],
          bounds: box,
          sampled: map.size,
          closest: s,
          closestDistance: goalDistance(s, g, map),
        };
      }
      startBreakPositions.push({ x: block.x, y: block.y, z: block.z, name: block.name });
    }
    if (startBreakPositions.length > 0 && startBreakPositions.some((cell) => {
      const above = map.get(blockKey(cell.x, cell.y + 1, cell.z));
      return (cfg.dontMineUnderFallingBlock === true && isFallingBlockName(above))
        || (cfg.dontCreateFlow === true && (isLiquidBlockName(above)
          || CARDINAL_DIRECTIONS.some(([dx, dz]) => isLiquidBlockName(map.get(blockKey(cell.x + dx, cell.y, cell.z + dz))))));
    })) {
      return { ok: false, reason: 'START_BLOCKED', expanded: 0, path: [], bounds: box, sampled: map.size };
    }
    for (const position of [s, { x: s.x, y: s.y + 1, z: s.z }]) {
      const block = map.get(blockKey(position.x, position.y, position.z));
      if (!block || isFree(block)) continue;
      map.set(blockKey(position.x, position.y, position.z), { ...block, isAir: true, solid: false });
    }
    startFeet = map.get(blockKey(s.x, s.y, s.z));
    startHead = map.get(blockKey(s.x, s.y + 1, s.z));
  }
  if (!inShallowWater && (!isFree(startFeet) || !isFree(startHead) || !isSupport(startSupport, cfg))) {
    const clearStandingSpace = isFree(startFeet) && isFree(startHead);
    const scaffold = cfg.scaffold;
    const lowerSupport = map.get(blockKey(s.x, s.y - 2, s.z));
    const supportCanBePlaced = cfg.allowPlace
      && typeof scaffold === 'string'
      && scaffold !== ''
      && clearStandingSpace
      && startSupport.known
      && startSupport.isAir
      && isSupport(lowerSupport, cfg)
      && !Boolean(cfg.isPlaceProtected ? cfg.isPlaceProtected(startSupport) : cfg.isProtected?.(startSupport))
      && normalizeBlockName(startSupport.name) !== 'farmland'
      && !(cfg.protectBuilds && (isStructureBlockName(lowerSupport)
        || CARDINAL_DIRECTIONS.some(([dx, dz]) => isStructureBlockName(map.get(blockKey(s.x + dx, s.y - 1, s.z + dz))))));
    if (supportCanBePlaced && scaffold) {
      startPlace = { x: s.x, y: s.y - 1, z: s.z, face: 'up', item: scaffold };
      startSupport = { ...startSupport, name: scaffold, isAir: false, solid: true };
      map.set(blockKey(startSupport.x, startSupport.y, startSupport.z), startSupport);
    } else if (!clearStandingSpace || !isSupport(startSupport, cfg)) {
      return {
        ok: false,
        reason: 'START_BLOCKED',
        expanded: 0,
        path: [],
        bounds: box,
        sampled: map.size,
        closest: s,
        closestDistance: goalDistance(s, g, map),
      };
    }
  }
  const isGoal = (node: PathPosition): boolean =>
    !options.excludedGoalNodes?.has(blockKey(node.x, node.y, node.z)) && goalSatisfied(node, g, map);
  if (isGoal(s)) {
    return {
      ok: true,
      reason: 'ARRIVED',
      path: [{ x: s.x, y: s.y, z: s.z }],
      cost: 0,
      expanded: 0,
      durationMs: clock.nowMs() - startedAt,
      bounds: box,
      sampled: map.size,
      ...(startBreakPositions.length > 0 ? { startBreakPositions } : {}),
      ...(startOpenPositions.length > 0 ? { startOpenPositions } : {}),
      ...(startPlace !== undefined ? { startPlace } : {}),
    };
  }

  const maxExpansions = Math.max(100, integerOr(cfg.maxExpansions, 18000));
  const budgetMs = Math.max(10, integerOr(cfg.timeBudgetMs, 1200));
  const open = new MinHeap();
  const startKey = blockKey(s.x, s.y, s.z);
  const gScore = new Map<string, number>([[startKey, 0]]);
  const cameFrom = new Map<string, CameFromEntry>([[startKey, { parent: null, node: s }]]);
  const closed = new Set<string>();
  open.push({ priority: goalDistance(s, g, map), key: startKey, node: s });
  let expanded = 0;
  let best: BestNode = { key: startKey, node: s, heuristic: goalDistance(s, g, map) };
  const partialCandidates = PARTIAL_PATH_BACKOFF_COEFFICIENTS.map((coefficient) => ({
    coefficient,
    score: best.heuristic,
    candidate: null as BestNode | null,
  }));
  while (open.size > 0 && expanded < maxExpansions && clock.nowMs() - startedAt <= budgetMs) {
    if (shouldCancel()) {
      return {
        ok: false,
        reason: 'CANCELLED',
        path: [],
        expanded,
        durationMs: clock.nowMs() - startedAt,
        bounds: box,
        sampled: map.size,
      };
    }
    const current = open.pop();
    if (!current || closed.has(current.key)) continue;
    closed.add(current.key);
    expanded++;
    const h = goalDistance(current.node, g, map);
    const currentScore = gScore.get(current.key) ?? 0;
    if (h < best.heuristic) best = { key: current.key, node: current.node, heuristic: h };
    const distanceFromStart = pathDistanceFrom(s, current.node);
    if (distanceFromStart >= 2) {
      for (const candidate of partialCandidates) {
        const score = h + currentScore / candidate.coefficient;
        if (candidate.score - score > 0.01) {
          candidate.score = score;
          candidate.candidate = { key: current.key, node: current.node, heuristic: h };
        }
      }
    }
    if (isGoal(current.node)) {
      const path = reconstruct(cameFrom, current.key, s);
      return {
        ok: true,
        reason: 'FOUND',
        path,
        cost: currentScore,
        expanded,
        durationMs: clock.nowMs() - startedAt,
        bounds: box,
        sampled: map.size,
        ...(startBreakPositions.length > 0 ? { startBreakPositions } : {}),
        ...(startOpenPositions.length > 0 ? { startOpenPositions } : {}),
        ...(startPlace !== undefined ? { startPlace } : {}),
      };
    }
    for (const edge of neighbors(current.node, { blocks: map, config: cfg, bounds: box, entities, blockedNodes, avoidSet })) {
      const key = blockKey(edge.node.x, edge.node.y, edge.node.z);
      if (closed.has(key)) continue;
      const tentative = currentScore + edge.cost;
      if (tentative >= (gScore.get(key) ?? Infinity)) continue;
      gScore.set(key, tentative);
      cameFrom.set(key, {
        parent: current.key,
        node: edge.node,
        edge: {
          cost: edge.cost,
          breakPositions: edge.breakPositions,
          ...(edge.openPositions.length > 0 ? { openPositions: edge.openPositions } : {}),
          ...(edge.doorway === true ? { doorway: true as const } : {}),
          ...(edge.place ? { place: edge.place } : {}),
        },
      });
      open.push({ priority: tentative + goalDistance(edge.node, g, map), key, node: edge.node });
    }
  }
  // Baritone executes the best safe segment when the loaded-world or time
  // budget ends before a long-distance goal. Replan from that segment end.
  // Keep this opt-in so local callers still receive a precise no-path result.
  if (Boolean(cfg.survey) && !Boolean(cfg.allowPartialPath) && goalDistance(s, g, map) - best.heuristic >= 2) {
    const path = reconstruct(cameFrom, best.key, s);
    return {
      ok: true,
      reason: 'SURVEY_PREFIX',
      partial: true,
      path,
      cost: gScore.get(best.key) ?? 0,
      expanded,
      durationMs: clock.nowMs() - startedAt,
      bounds: box,
      sampled: map.size,
      ...(startBreakPositions.length > 0 ? { startBreakPositions } : {}),
      ...(startOpenPositions.length > 0 ? { startOpenPositions } : {}),
      ...(startPlace !== undefined ? { startPlace } : {}),
    };
  }
  if (Boolean(cfg.allowPartialPath)) {
    const candidates = partialCandidates
      .map((partial) => partial.candidate)
      .filter((candidate): candidate is BestNode => candidate !== null);
    if (!candidates.some((candidate) => candidate.key === best.key) && best.key !== startKey) {
      candidates.push(best);
    }
    for (const candidate of candidates) {
      const path = reconstruct(cameFrom, candidate.key, s);
      if (path.length <= 1) continue;
      return {
        ok: true,
        reason: 'PARTIAL_PATH',
        partial: true,
        path,
        cost: gScore.get(candidate.key) ?? 0,
        expanded,
        durationMs: clock.nowMs() - startedAt,
        bounds: box,
        sampled: map.size,
        closest: best.node,
        closestDistance: best.heuristic,
        ...(startBreakPositions.length > 0 ? { startBreakPositions } : {}),
        ...(startOpenPositions.length > 0 ? { startOpenPositions } : {}),
        ...(startPlace !== undefined ? { startPlace } : {}),
      };
    }
  }
  const elapsed = clock.nowMs() - startedAt;
  return {
    ok: false,
    reason: elapsed > budgetMs ? 'TIME_BUDGET' : expanded >= maxExpansions ? 'EXPANSION_LIMIT' : 'NO_PATH',
    expanded,
    durationMs: elapsed,
    bounds: box,
    sampled: map.size,
    closest: best.node,
    closestDistance: best.heuristic,
    ...(startBreakPositions.length > 0 ? { startBreakPositions } : {}),
    ...(startOpenPositions.length > 0 ? { startOpenPositions } : {}),
    ...(startPlace !== undefined ? { startPlace } : {}),
    path: [],
  };
}

/**
 * Goal predicate for a raw goal record (used by executors to confirm arrival).
 * Contrary to `planUnifiedPath`, missing goal coordinates are not filled from
 * the position, matching the legacy helper's semantics.
 */
export function goalIsSatisfied(position: unknown, goal: unknown): boolean {
  const pos = normalizeAvoidPosition(position);
  if (!pos || !isRecord(goal)) return false;
  const rawRequiredY = readField(goal, 'requiredY');
  if (rawRequiredY !== null && rawRequiredY !== undefined) {
    const tolerance = Number(readField(goal, 'verticalTolerance'));
    if (Math.abs(pos.y - Number(rawRequiredY)) > tolerance) return false;
  }
  const rawAvoid = readField(goal, 'avoidPositions');
  if (isUnknownArray(rawAvoid) && rawAvoid.length > 0) {
    const avoid: PathPosition[] = [];
    for (const candidate of rawAvoid) {
      const cell = normalizeAvoidPosition(candidate);
      if (cell) avoid.push(cell);
    }
    if (standingNodeOverlapsFootprint(pos, avoid)) return false;
  }
  const maxReach = Number(readField(goal, 'maxReach'));
  if (Number.isFinite(maxReach) && maxReach > 0) {
    const gx = readField(goal, 'x');
    const gy = readField(goal, 'y');
    const gz = readField(goal, 'z');
    if (gx !== undefined && gy !== undefined && gz !== undefined) {
      if (eyeDistanceToBlock(pos, { x: Number(gx), y: Number(gy), z: Number(gz) }, { centered: true }) > maxReach) return false;
    }
  }
  const rawKind = readField(goal, 'kind');
  const kind = typeof rawKind === 'string' ? rawKind : '';
  const range = Math.max(0, numberOr(readField(goal, 'range'), kind === 'near' ? 1 : 0));
  const goalX = Number(readField(goal, 'x'));
  const goalY = Number(readField(goal, 'y'));
  const goalZ = Number(readField(goal, 'z'));
  const point: PathPosition = { x: goalX, y: goalY, z: goalZ };
  switch (kind) {
    case 'y':
      return Math.abs(pos.y - goalY) <= range;
    case 'follow':
      return Math.hypot(pos.x + 0.5 - goalX, pos.z + 0.5 - goalZ) <= range;
    case 'xz':
      return Math.hypot(pos.x - goalX, pos.z - goalZ) <= range;
    case 'flee': {
      const rawDistance = Number(readField(goal, 'distance'));
      const distance = Number.isFinite(rawDistance) && rawDistance !== 0
        ? rawDistance
        : range !== 0 ? range : 8;
      return Math.hypot(pos.x - goalX, pos.z - goalZ) >= Math.max(1, distance);
    }
    case 'cell':
      return pos.x === goalX && pos.y === goalY && pos.z === goalZ;
    case 'near':
      return standingDistance(pos, point) <= range;
    default:
      return pointDistance(pos, point) <= Math.max(0.5, range);
  }
}
