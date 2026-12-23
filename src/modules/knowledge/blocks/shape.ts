/** Small, deterministic world-shape checks shared by interaction skills. */

import { isAirBlockName, isHazardBlockName, isOpenableBlock, isSolidSupportBlock } from './taxonomy.ts';

export interface Position3D {
  x: number;
  y: number;
  z: number;
}

export interface StandingColumnInput {
  position?: unknown;
  blocks?: readonly unknown[] | null;
  maxDrop?: unknown;
  scanBelow?: unknown;
}

export interface StandingEntranceInput {
  door?: unknown;
  blocks?: readonly unknown[] | null;
  maxStep?: number;
}

export interface BlockColumnSummary {
  name: string | null;
  solid: boolean | null;
  isAir: boolean;
}

export interface StandingSupport {
  y: number;
  name: string | undefined;
  offset: number;
}

export type StandingColumnReason =
  | 'TARGET_CHUNK_NOT_LOADED'
  | 'STANDING_COLUMN_OCCUPIED'
  | 'NO_SUPPORT_BLOCK'
  | 'STANDING_GAP_TOO_HIGH';

export interface StandingColumnAnalysis {
  ok: boolean;
  position: Position3D;
  feet: BlockColumnSummary;
  head: BlockColumnSummary;
  nearestSupport: StandingSupport | null;
  verticalGap: number | null;
  maxDrop: number;
  loaded: boolean;
  reason: StandingColumnReason | null;
}

export type EntranceDirection = 'north' | 'south' | 'west' | 'east';

export interface EntranceCandidate {
  feetY: number;
  feet: string | null;
  head: string | null;
  support: string | null;
}

export interface EntranceSide {
  name: EntranceDirection;
  dx: number;
  dz: number;
  position: { x: number; z: number };
  standing: EntranceCandidate | null;
  candidates: EntranceCandidate[];
}

export type EntranceReason =
  | 'ENTRANCE_BLOCK_DATA_MISSING'
  | 'DOOR_BLOCK_NOT_FOUND'
  | 'ONE_SIDE_NOT_WALKABLE'
  | 'DOORWAY_OCCUPIED_OR_UNKNOWN'
  | 'LEVEL_GAP_TOO_HIGH';

export interface EntranceAnalysis {
  ok: boolean;
  door: Position3D;
  doorBlocks: { lower: string | undefined; upper: string | undefined };
  isDoor: boolean;
  doorFacing: string | null;
  verticalClearance: boolean;
  requiresDoorOpen: boolean;
  sides: EntranceSide[];
  passageSides: EntranceDirection[];
  levelGap: number | null;
  maxStep: number;
  requiredSteps: number | null;
  reason: EntranceReason | null;
  missingData: boolean;
  recommendation: string | null;
}

function readField(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' && typeof value !== 'function') return undefined;
  const result: unknown = Reflect.get(value, key);
  return result;
}

function textOf(value: unknown): string {
  if (!value) return '';
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    case 'symbol':
      return value.toString();
    case 'object':
    case 'function': {
      const toStringValue: unknown = Reflect.get(value, 'toString');
      if (typeof toStringValue === 'function') {
        const text: unknown = toStringValue.call(value);
        if (typeof text === 'string') return text;
      }
      return Object.prototype.toString.call(value);
    }
    default:
      return '';
  }
}

function optionalName(value: unknown): string | null {
  const text = textOf(value);
  if (text) return text;
  return null;
}

function rawName(value: unknown): string | undefined {
  const name = readField(value, 'name');
  return typeof name === 'string' ? name : undefined;
}

function firstTruthy(primary: unknown, fallback: unknown): unknown {
  if (primary) return primary;
  return fallback;
}

function solidFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return null;
  return Boolean(value);
}

const keyOf = (p: unknown): string => {
  const position = readField(p, 'position');
  let src = p;
  if (position) src = position;
  if (!src) return '';
  return `${Math.floor(Number(readField(src, 'x')))},${Math.floor(Number(readField(src, 'y')))},${Math.floor(Number(readField(src, 'z')))}`;
};

function isEmpty(block: unknown, { allowNonSolid = true }: { allowNonSolid?: boolean } = {}): boolean {
  if (!block) return false;
  if (readField(block, 'missing') || readField(block, 'loaded') === false) return false;
  if (isAirBlockName(block)) return true;
  // Liquids and contact hazards have empty bounding boxes in several
  // registries, but an entity cannot safely stand in them during an entrance
  // check.
  if (isHazardBlockName(block, { includeWater: true })) return false;
  return allowNonSolid && readField(block, 'solid') === false && !isOpenableBlock(block);
}

function isSupport(block: unknown): boolean {
  return isSolidSupportBlock(block);
}

function normalizePosition(position: unknown): Position3D | null {
  if (!position) return null;
  const x = Number(readField(position, 'x'));
  const y = Number(readField(position, 'y'));
  const z = Number(readField(position, 'z'));
  if (![x, y, z].every((n) => Number.isFinite(n))) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

/**
 * Check whether a coordinate describes an actual two-block-high standing
 * column. The helper is shared by waypoint preflight and structure audits so
 * an unloaded chunk is distinguishable from a real air block.
 */
export function analyzeStandingColumn({
  position,
  blocks = [],
  maxDrop = 1,
  scanBelow = 6,
}: StandingColumnInput = {}): StandingColumnAnalysis {
  const p = normalizePosition(position);
  if (!p) throw new TypeError('standing position x, y and z are required');
  const byPos = new Map<string, unknown>();
  for (const block of blocks ?? []) byPos.set(keyOf(block), block);
  const missing: Record<string, unknown> = { x: p.x, y: p.y, z: p.z, name: 'unknown', isAir: false, solid: false, missing: true };
  const at = (x: number, y: number, z: number): unknown => firstTruthy(byPos.get(`${x},${y},${z}`), missing);
  const feet = at(p.x, p.y, p.z);
  const head = at(p.x, p.y + 1, p.z);
  const parsedMaxDrop = Number(maxDrop);
  const effectiveMaxDrop = Number.isFinite(parsedMaxDrop) ? Math.max(0, Math.floor(parsedMaxDrop)) : 1;
  const parsedScanBelow = Number(scanBelow);
  const effectiveScanBelow = Number.isFinite(parsedScanBelow) && parsedScanBelow >= 1 ? Math.floor(parsedScanBelow) : 6;
  const supports: StandingSupport[] = [];
  let missingBeforeSupport = false;
  for (let offset = 1; offset <= effectiveScanBelow; offset++) {
    const block = at(p.x, p.y - offset, p.z);
    if (readField(block, 'missing') || readField(block, 'loaded') === false) {
      if (!supports.length) missingBeforeSupport = true;
      continue;
    }
    if (isSupport(block)) supports.push({ y: p.y - offset, name: rawName(block), offset });
  }
  const nearestSupport = supports[0] ?? null;
  const verticalGap = nearestSupport ? nearestSupport.offset - 1 : null;
  const hasMissing = Boolean(readField(feet, 'missing'))
    || readField(feet, 'loaded') === false
    || Boolean(readField(head, 'missing'))
    || readField(head, 'loaded') === false
    || (!nearestSupport && missingBeforeSupport);
  let reason: StandingColumnReason | null = null;
  if (hasMissing) reason = 'TARGET_CHUNK_NOT_LOADED';
  else if (!isEmpty(feet) || !isEmpty(head)) reason = 'STANDING_COLUMN_OCCUPIED';
  else if (!nearestSupport) reason = 'NO_SUPPORT_BLOCK';
  else if (verticalGap !== null && verticalGap > effectiveMaxDrop) reason = 'STANDING_GAP_TOO_HIGH';
  return {
    ok: !reason,
    position: p,
    feet: {
      name: optionalName(readField(feet, 'name')),
      solid: solidFlag(readField(feet, 'solid')),
      isAir: Boolean(readField(feet, 'isAir')),
    },
    head: {
      name: optionalName(readField(head, 'name')),
      solid: solidFlag(readField(head, 'solid')),
      isAir: Boolean(readField(head, 'isAir')),
    },
    nearestSupport,
    verticalGap,
    maxDrop: effectiveMaxDrop,
    loaded: !hasMissing,
    reason,
  };
}

/**
 * Inspect a two-block doorway and the walkable columns immediately outside it.
 * The result deliberately reports the actual sampled blocks so callers can
 * explain a bad entrance instead of guessing from a screenshot.
 */
export function analyzeEntrance({ door, blocks = [], maxStep = 1 }: StandingEntranceInput = {}): EntranceAnalysis {
  const rawX = readField(door, 'x');
  const rawY = readField(door, 'y');
  const rawZ = readField(door, 'z');
  if (!door || !Number.isFinite(Number(rawX)) || !Number.isFinite(Number(rawY)) || !Number.isFinite(Number(rawZ))) {
    throw new TypeError('door x, y and z are required');
  }
  const d: Position3D = { x: Math.floor(Number(rawX)), y: Math.floor(Number(rawY)), z: Math.floor(Number(rawZ)) };
  const byPos = new Map<string, unknown>();
  for (const block of blocks ?? []) byPos.set(keyOf(block), block);
  const at = (x: number, y: number, z: number): unknown =>
    firstTruthy(byPos.get(`${x},${y},${z}`), { x, y, z, name: 'unknown', isAir: false, solid: false, missing: true });
  const doorLower = at(d.x, d.y, d.z);
  const doorUpper = at(d.x, d.y + 1, d.z);
  const dirs: readonly { name: EntranceDirection; dx: number; dz: number }[] = [
    { name: 'north', dx: 0, dz: -1 },
    { name: 'south', dx: 0, dz: 1 },
    { name: 'west', dx: -1, dz: 0 },
    { name: 'east', dx: 1, dz: 0 },
  ];
  const sides: EntranceSide[] = dirs.map((dir) => {
    const x = d.x + dir.dx;
    const z = d.z + dir.dz;
    const candidates: EntranceCandidate[] = [];
    for (let y = d.y - 4; y <= d.y + 3; y++) {
      const feet = at(x, y, z);
      const head = at(x, y + 1, z);
      const support = at(x, y - 1, z);
      if (isEmpty(feet) && isEmpty(head) && isSupport(support)) {
        candidates.push({
          feetY: y,
          feet: optionalName(readField(feet, 'name')),
          head: optionalName(readField(head, 'name')),
          support: optionalName(readField(support, 'name')),
        });
      }
    }
    candidates.sort((a, b) => Math.abs(a.feetY - d.y) - Math.abs(b.feetY - d.y));
    const standing = candidates[0] ?? null;
    return { ...dir, position: { x, z }, standing, candidates };
  });

  const doorName = textOf(readField(doorLower, 'name'));
  const doorUpperName = textOf(readField(doorUpper, 'name'));
  const isDoor = doorName.endsWith('_door') || doorUpperName.endsWith('_door');
  const facingRaw = firstTruthy(
    readField(readField(doorLower, 'properties'), 'facing'),
    readField(readField(doorUpper, 'properties'), 'facing'),
  );
  const facingText = textOf(facingRaw).toLowerCase();
  const doorFacing = facingText ? facingText : null;
  const passageNames = doorFacing === 'north' || doorFacing === 'south'
    ? new Set<EntranceDirection>(['north', 'south'])
    : doorFacing === 'east' || doorFacing === 'west'
      ? new Set<EntranceDirection>(['east', 'west'])
      : null;
  const passageSides = passageNames ? sides.filter((side) => passageNames.has(side.name)) : sides;
  const passageUsable = passageSides.filter(
    (side): side is EntranceSide & { standing: EntranceCandidate } => side.standing !== null,
  );
  const passageLevels = passageUsable.map((side) => side.standing.feetY);
  const passageLow = passageLevels.length ? Math.min(...passageLevels) : null;
  const passageHigh = passageLevels.length ? Math.max(...passageLevels) : null;
  const passageLevelGap = passageLow === null || passageHigh === null ? null : passageHigh - passageLow;
  const passageRequiredSteps = passageLevelGap === null ? null : Math.max(0, passageLevelGap - maxStep);
  // A closed door is an intentional passage block. Its open/closed property is
  // not included in the compact blocks_at response, so report that it must be
  // opened instead of misclassifying a valid doorway as solid construction.
  const verticalClearance = isDoor || (isEmpty(doorLower, { allowNonSolid: false }) && isEmpty(doorUpper, { allowNonSolid: false }));
  const missingData = Boolean(readField(doorLower, 'missing'))
    || Boolean(readField(doorUpper, 'missing'))
    || readField(doorLower, 'loaded') === false
    || readField(doorUpper, 'loaded') === false;

  let reason: EntranceReason | null = null;
  if (Boolean(readField(doorLower, 'missing')) || Boolean(readField(doorUpper, 'missing'))) reason = 'ENTRANCE_BLOCK_DATA_MISSING';
  else if (!isDoor) reason = 'DOOR_BLOCK_NOT_FOUND';
  else if (!passageUsable.length || passageUsable.length < 2) reason = 'ONE_SIDE_NOT_WALKABLE';
  else if (!verticalClearance) reason = 'DOORWAY_OCCUPIED_OR_UNKNOWN';
  else if ((passageLevelGap ?? 0) > maxStep) reason = 'LEVEL_GAP_TOO_HIGH';

  return {
    ok: !reason,
    door: d,
    doorBlocks: { lower: rawName(doorLower), upper: rawName(doorUpper) },
    isDoor,
    doorFacing,
    verticalClearance,
    requiresDoorOpen: isDoor,
    sides,
    passageSides: passageSides.map((side) => side.name),
    levelGap: passageLevelGap,
    maxStep,
    requiredSteps: passageRequiredSteps,
    reason,
    missingData,
    recommendation: reason === 'LEVEL_GAP_TOO_HIGH'
      ? `Add ${String(passageRequiredSteps)} step block(s) on the lower side before attempting to enter.`
      : reason === 'DOORWAY_OCCUPIED_OR_UNKNOWN'
        ? 'Open or clear both door blocks, then re-scan the entrance.'
        : reason === 'ONE_SIDE_NOT_WALKABLE'
          ? 'Clear a two-block-high standing column on both sides of the doorway.'
          : null,
  };
}
