/**
 * Deterministic access-route planner for mining and terrain navigation.
 *
 * TypeScript migration of `core/route-planner.js`. The planner never mutates
 * the world. It turns a safe surface/interior stand cell into a sequence of
 * walkable treads (straight 45-degree ramp, compact spiral staircase around a
 * solid centre pillar, and horizontal drifts) and validates every planned
 * cell before returning it. Every tread preserves its supporting floor and
 * leaves at least two blocks of headroom, so the finished route is reachable
 * in both directions and never relies on a 1x1 vertical pit.
 */
import {
  AIR_BLOCK_NAMES,
  isFallingBlockName,
  isHazardBlockName,
  isLiquidBlockName,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isStructureBlockName,
  isUnbreakableBlock,
  stripMinecraftNamespace,
} from '../knowledge/index.ts';
import {
  firstTruthy,
  isRecord,
  isUnknownArray,
  numberOr,
  readField,
} from './internal.ts';

export type RouteShape = 'auto' | 'ramp' | 'spiral' | 'corridor';
export type GeneratedRouteShape = 'ramp' | 'spiral' | 'corridor';
export type RouteStepKind = 'ramp' | 'spiral' | 'drift';
export type RouteDirectionName = 'north' | 'east' | 'south' | 'west';
export type RouteBlockKind =
  | 'unknown'
  | 'air'
  | 'fluid'
  | 'hazard'
  | 'unbreakable'
  | 'falling'
  | 'structure'
  | 'passable'
  | 'solid';

export interface RoutePosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface RouteCell {
  x: number;
  y: number;
  z: number;
}

export interface RouteCarveCell extends RouteCell {
  expectedName: string;
}

export interface RouteDirection {
  readonly name: RouteDirectionName;
  readonly dx: number;
  readonly dz: number;
}

export interface RouteBlockClassification {
  readonly kind: RouteBlockKind;
  readonly name: string;
}

export interface RouteStep {
  kind: RouteStepKind;
  direction?: RouteDirectionName;
  stand: RouteCell;
  clear: RouteCell[];
  carve: RouteCarveCell[];
  preserve: RouteCell[];
}

export interface RouteBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface RouteStats {
  steps: number;
  treads: number;
  drift: number;
  carve: number;
  preserve: number;
}

export interface RouteWorkface {
  stand: RouteCell;
  target: RouteCell | null;
}

export interface RoutePlan {
  ok: true;
  shape: GeneratedRouteShape;
  direction?: RouteDirectionName;
  entrance: RouteCell;
  target?: RouteCell;
  targetLevel: number;
  width: number;
  headroom: number;
  depth: number;
  steps: RouteStep[];
  preserveCells: RouteCell[];
  carveCells: RouteCarveCell[];
  stands: RouteCell[];
  exit: RouteCell;
  workface: RouteWorkface;
  bounds: RouteBounds;
  stats: RouteStats;
}

export interface RoutePlanSummary {
  shape: GeneratedRouteShape;
  direction: RouteDirectionName | null;
  cost: number;
  carve: number;
  steps: number;
  entrance: RouteCell;
}

export interface RouteShapeChoice {
  readonly selected: GeneratedRouteShape;
  readonly [key: string]: unknown;
}

export interface RouteRejection {
  readonly reason: string;
  readonly shape?: string;
  readonly direction?: string | null;
  readonly pos?: RouteCell;
  readonly name?: string;
  readonly depth?: number;
  readonly maxDepth?: number;
  readonly floorKind?: RouteBlockKind;
  readonly fail?: unknown;
  readonly [key: string]: unknown;
}

export type RouteValidationResult =
  | { ok: true; reason: 'VALID'; totalSteps: number; shape?: string }
  | { ok: false; reason: string; stepIndex?: number; pos?: RouteCell };

export interface RoutePlannerDefaults {
  readonly shape: RouteShape;
  readonly width: number;
  readonly headroom: number;
  readonly maxDepth: number;
  readonly maxDrift: number;
  readonly maxCarveCells: number;
  readonly protectStructures: boolean;
  readonly avoidHazards: boolean;
}

export const DEFAULT_ROUTE_OPTIONS: RoutePlannerDefaults = Object.freeze({
  shape: 'auto',
  width: 1,
  headroom: 3,
  maxDepth: 64,
  maxDrift: 64,
  maxCarveCells: 900,
  protectStructures: true,
  avoidHazards: true,
});

export const DIRS: readonly RouteDirection[] = Object.freeze([
  { name: 'north', dx: 0, dz: -1 },
  { name: 'east', dx: 1, dz: 0 },
  { name: 'south', dx: 0, dz: 1 },
  { name: 'west', dx: -1, dz: 0 },
]);

export const SPIRAL_RING: readonly (readonly [number, number])[] = Object.freeze([
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
] as const);

const UNSAFE_KINDS: ReadonlySet<RouteBlockKind> = new Set<RouteBlockKind>([
  'fluid',
  'hazard',
  'unknown',
  'falling',
  'unbreakable',
  'structure',
]);

const OUTER_NEIGHBOR_OFFSETS: readonly (readonly [number, number, number])[] = Object.freeze([
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
] as const);

export function routeBlockKey(pos: RoutePosition | RouteCell): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function floorPos(pos: unknown): RouteCell {
  return {
    x: Math.floor(Number(readField(pos, 'x'))),
    y: Math.floor(Number(readField(pos, 'y'))),
    z: Math.floor(Number(readField(pos, 'z'))),
  };
}

function blockNameOfCell(block: unknown): string {
  const raw = readField(block, 'name') ?? readField(block, 'block') ?? readField(block, 'type') ?? '';
  return stripMinecraftNamespace(raw);
}

function widthOffsets(width: number): readonly number[] {
  if (width >= 3) return [-1, 0, 1];
  if (width === 2) return [0, 1];
  return [0];
}

function directionByName(name: unknown): RouteDirection | null {
  const wanted = typeof name === 'string' ? stripMinecraftNamespace(name).toLowerCase() : '';
  return DIRS.find((dir) => dir.name === wanted) ?? null;
}

function classify(block: unknown): RouteBlockClassification {
  if (!block || readField(block, 'unknown') || readField(block, 'missing')
    || readField(block, 'loaded') === false || readField(block, 'known') === false) {
    return { kind: 'unknown', name: '' };
  }
  const name = blockNameOfCell(block);
  if (name === '') return { kind: 'unknown', name: '' };
  const air = readField(block, 'isAir') === true || AIR_BLOCK_NAMES.has(name);
  if (air) return { kind: 'air', name };
  if (isLiquidBlockName(name) || readField(block, 'liquid') === true || readField(block, 'isLiquid') === true) {
    return { kind: 'fluid', name };
  }
  if (isHazardBlockName(name, { includeTnt: true })) return { kind: 'hazard', name };
  if (isUnbreakableBlock(block) || (readField(block, 'hardness') === -1 && readField(block, 'diggable') !== true)) {
    return { kind: 'unbreakable', name };
  }
  if (isFallingBlockName(name)) return { kind: 'falling', name };
  if (isStructureBlockName(name)) return { kind: 'structure', name };
  const boundingBox = readField(block, 'boundingBox');
  const passable = readField(block, 'isAir') === false && (
    (Boolean(boundingBox) && boundingBox !== 'block' && readField(block, 'solid') !== true)
    || isReplaceableBlock(block)
    || isSoftObstructionBlock(block)
  );
  if (passable) return { kind: 'passable', name };
  return { kind: 'solid', name };
}

export function classifyRouteBlock(block: unknown): RouteBlockClassification {
  return classify(block);
}

function isAirKind(kind: RouteBlockKind): boolean {
  return kind === 'air' || kind === 'passable';
}

/**
 * Static route validator. It deliberately checks geometry, supports and the
 * return path without touching a live client, so it is usable from tests and
 * from any backend after loading a persisted plan.
 */
export function validateRoutePlan(plan: unknown): RouteValidationResult {
  if (!isRecord(plan) || !isRecord(plan['entrance']) || !isUnknownArray(plan['steps']) || plan['steps'].length === 0) {
    return { ok: false, reason: 'EMPTY_ROUTE' };
  }
  const steps = plan['steps'];
  const preserve = new Set<string>();
  const rawPreserve = plan['preserveCells'];
  if (isUnknownArray(rawPreserve)) {
    for (const cell of rawPreserve) preserve.add(routeBlockKey(floorPos(cell)));
  }
  const seenCarve = new Set<string>();
  let previous = floorPos(plan['entrance']);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!isRecord(step)) return { ok: false, reason: 'INVALID_STEP', stepIndex: i };
    const stand = floorPos(step['stand']);
    const dx = Math.abs(stand.x - previous.x);
    const dz = Math.abs(stand.z - previous.z);
    const dy = stand.y - previous.y;
    if (dx + dz !== 1 || Math.abs(dy) > 1) return { ok: false, reason: 'NON_ADJACENT_TREAD', stepIndex: i };
    const carve = step['carve'];
    const clear = step['clear'];
    if (!isUnknownArray(carve) || !isUnknownArray(clear)) return { ok: false, reason: 'INVALID_STEP', stepIndex: i };
    if (clear.length < 2) return { ok: false, reason: 'INSUFFICIENT_HEADROOM', stepIndex: i };
    for (const cell of carve) {
      const pos = floorPos(cell);
      const key = routeBlockKey(pos);
      if (seenCarve.has(key)) return { ok: false, reason: 'DUPLICATE_CARVE_CELL', stepIndex: i, pos };
      if (preserve.has(key)) return { ok: false, reason: 'CARVE_CONFLICTS_PRESERVE', stepIndex: i, pos };
      seenCarve.add(key);
    }
    const stepPreserve = step['preserve'];
    if (isUnknownArray(stepPreserve)) {
      for (const cell of stepPreserve) {
        const pos = floorPos(cell);
        const key = routeBlockKey(pos);
        if (seenCarve.has(key)) return { ok: false, reason: 'PRESERVE_WOULD_BE_CARVED', stepIndex: i, pos };
        preserve.add(key);
      }
    }
    const dxz = Math.abs(stand.x - previous.x) + Math.abs(stand.z - previous.z);
    if (dxz !== 1) return { ok: false, reason: 'VERTICAL_ONLY_STEP', stepIndex: i };
    previous = stand;
  }
  const shape = typeof plan['shape'] === 'string' ? plan['shape'] : undefined;
  return {
    ok: true,
    reason: 'VALID',
    totalSteps: steps.length,
    ...(shape !== undefined ? { shape } : {}),
  };
}

export function routePreserveKeys(plan: unknown): Set<string> {
  const keys = new Set<string>();
  if (!isRecord(plan)) return keys;
  const raw = plan['preserveCells'];
  if (!isUnknownArray(raw)) return keys;
  for (const cell of raw) keys.add(routeBlockKey(floorPos(cell)));
  return keys;
}

export function routeCarveKeys(plan: unknown): Set<string> {
  const keys = new Set<string>();
  if (!isRecord(plan) || !isUnknownArray(plan['steps'])) return keys;
  for (const step of plan['steps']) {
    if (!isRecord(step) || !isUnknownArray(step['carve'])) continue;
    for (const cell of step['carve']) keys.add(routeBlockKey(floorPos(cell)));
  }
  return keys;
}

export interface GenerateRouteOptions {
  readonly entrance?: unknown;
  readonly target?: unknown;
  readonly depth?: unknown;
  readonly toY?: unknown;
  readonly shape?: string;
  readonly width?: unknown;
  readonly headroom?: unknown;
  readonly maxDepth?: unknown;
  readonly maxDrift?: unknown;
  readonly maxCarveCells?: unknown;
  readonly direction?: string | null;
  readonly targetMode?: string;
  readonly harvestMaterial?: string | null;
  readonly blockAt?: (x: number, y: number, z: number) => unknown;
  readonly isProtected?: (pos: RouteCell) => unknown;
  readonly protectStructures?: boolean;
  readonly avoidHazards?: boolean;
  readonly rules?: Readonly<Record<string, unknown>>;
}

export interface RouteCandidatesResult {
  ok: boolean;
  candidates: RoutePlan[];
  rejections: RouteRejection[];
}

export interface PlanAccessRouteOptions extends GenerateRouteOptions {
  readonly entrances?: readonly unknown[];
  readonly chooseShape?: (shapes: readonly GeneratedRouteShape[]) => RouteShapeChoice | null | undefined;
}

export interface SelectedRoutePlan extends RoutePlan {
  selected: RoutePlanSummary;
  alternatives: RoutePlanSummary[];
  strategyDecision?: RouteShapeChoice;
}

export interface PlanAccessRouteFailure {
  ok: false;
  reason: string;
  rejections: RouteRejection[];
  candidates: RoutePlan[];
}

export type PlanAccessRouteResult = SelectedRoutePlan | PlanAccessRouteFailure;

interface StepFailure {
  readonly ok: false;
  readonly reason: string;
  readonly pos?: RouteCell;
  readonly name?: string;
  readonly floorKind?: RouteBlockKind;
}

type StepBuildResult = { readonly ok: true; readonly step: RouteStep } | StepFailure;

interface BuildFailure {
  readonly ok: false;
  readonly reason: string;
  readonly pos?: RouteCell;
  readonly fail?: unknown;
}

type BuildResult = { readonly ok: true; readonly plan: RoutePlan } | BuildFailure;

interface ColumnStepMeta {
  readonly kind: RouteStepKind;
  readonly direction?: RouteDirectionName;
}

interface ValidateAndBuildInput {
  readonly candidateShape: GeneratedRouteShape;
  readonly dirName?: RouteDirectionName | null;
  readonly descentSteps: readonly RouteStep[];
  readonly landing: RouteCell;
  readonly targetPos: RouteCell | null;
  readonly driftChoices: readonly (readonly RouteCell[])[];
}

/**
 * Generate every valid route candidate for one entrance cell, target and
 * requested shape family. The caller chooses using `planAccessRoute` or can
 * inspect rejections directly.
 */
export function generateRouteCandidates(options: GenerateRouteOptions = {}): RouteCandidatesResult {
  const {
    entrance,
    target = null,
    depth = null,
    toY = null,
    shape = 'auto',
    width = 1,
    headroom = 3,
    maxDepth = DEFAULT_ROUTE_OPTIONS.maxDepth,
    maxDrift = DEFAULT_ROUTE_OPTIONS.maxDrift,
    maxCarveCells = DEFAULT_ROUTE_OPTIONS.maxCarveCells,
    direction = null,
    targetMode = 'adjacent',
    harvestMaterial = null,
    blockAt,
    isProtected = (): boolean => false,
    protectStructures = true,
    avoidHazards = true,
  } = options;
  if (!entrance || typeof blockAt !== 'function') {
    return { ok: false, candidates: [], rejections: [{ reason: 'INVALID_ARGUMENTS' }] };
  }
  const start = floorPos(entrance);
  const safeWidth = Math.max(1, Math.min(3, Math.floor(Number(width) || 1)));
  const safeHeadroom = Math.max(2, Math.min(3, Math.floor(Number(headroom) || 3)));
  const requestedShape = (typeof shape === 'string' && shape !== '' ? shape : 'auto').toLowerCase();
  const targetPos = target ? floorPos(target) : null;
  let computedDepth: number;
  if (depth !== null && depth !== undefined) computedDepth = Math.max(0, Math.floor(Number(depth)));
  else if (toY !== null && toY !== undefined) computedDepth = start.y - Math.floor(Number(toY));
  else if (targetPos) computedDepth = start.y - targetPos.y;
  else computedDepth = 0;
  if (!Number.isFinite(computedDepth) || computedDepth < 0) {
    return { ok: false, candidates: [], rejections: [{ reason: 'TARGET_ABOVE_ENTRANCE' }] };
  }
  const depthLimit = numberOr(maxDepth, DEFAULT_ROUTE_OPTIONS.maxDepth);
  if (computedDepth > depthLimit) {
    return {
      ok: false,
      candidates: [],
      rejections: [{ reason: 'DEPTH_LIMIT', depth: computedDepth, maxDepth: depthLimit }],
    };
  }
  const driftLimit = numberOr(maxDrift, DEFAULT_ROUTE_OPTIONS.maxDrift);
  const carveLimit = numberOr(maxCarveCells, DEFAULT_ROUTE_OPTIONS.maxCarveCells);

  const requestedDirection = direction !== null && direction !== '' ? direction : null;
  const onlyDirection = requestedDirection !== null ? directionByName(requestedDirection) : null;
  if (requestedDirection !== null && !onlyDirection) {
    return { ok: false, candidates: [], rejections: [{ reason: 'INVALID_DIRECTION', direction: requestedDirection }] };
  }
  const dirList: readonly RouteDirection[] = onlyDirection ? [onlyDirection] : DIRS;

  const blockCache = new Map<string, RouteBlockClassification>();
  const read = (x: number, y: number, z: number): RouteBlockClassification => {
    const key = `${x},${y},${z}`;
    const cached = blockCache.get(key);
    if (cached) return cached;
    let record: RouteBlockClassification;
    try {
      const raw = blockAt(x, y, z);
      record = raw ? classify(raw) : { kind: 'unknown', name: '' };
    } catch {
      record = { kind: 'unknown', name: '' };
    }
    blockCache.set(key, record);
    return record;
  };
  const protectedAt = (x: number, y: number, z: number): boolean => {
    try {
      return Boolean(isProtected({ x, y, z }));
    } catch {
      return true;
    }
  };

  const candidates: RoutePlan[] = [];
  const rejections: RouteRejection[] = [];
  const shapes: readonly string[] = requestedShape === 'auto'
    ? (computedDepth > 0 ? ['ramp', 'spiral'] : ['corridor'])
    : [requestedShape];
  if (!shapes.every((item) => item === 'ramp' || item === 'spiral' || item === 'corridor')) {
    return { ok: false, candidates: [], rejections: [{ reason: 'UNKNOWN_SHAPE', shape: requestedShape }] };
  }

  const addRejection = (
    candidateShape: GeneratedRouteShape,
    dirName: RouteDirectionName | null,
    reason: string,
    extra: Readonly<Record<string, unknown>> = {},
  ): void => {
    rejections.push({ shape: candidateShape, direction: dirName, reason, ...extra });
  };

  const targetStandMode = targetMode === 'stand';
  const harvestKey = typeof harvestMaterial === 'string' && harvestMaterial !== '' ? harvestMaterial : null;

  const appendColumnStep = (
    stand: RouteCell,
    cells: readonly RouteCell[],
    meta: ColumnStepMeta,
  ): StepBuildResult => {
    const carve: RouteCarveCell[] = [];
    const preserve: RouteCell[] = [];
    const clear: RouteCell[] = [];
    const columns = new Map<string, number>();
    for (const cell of cells) {
      const c = floorPos(cell);
      const rec = read(c.x, c.y, c.z);
      if (targetPos && !targetStandMode && (routeBlockKey(c) === routeBlockKey(targetPos)
        || (harvestKey !== null && rec.name === harvestKey))) {
        return { ok: false, reason: 'WOULD_CARVE_HARVEST_TARGET', pos: c };
      }
      if (UNSAFE_KINDS.has(rec.kind)) {
        return { ok: false, reason: `BLOCKED_${rec.kind.toUpperCase()}`, pos: c, name: rec.name };
      }
      clear.push(c);
      if (protectStructures && rec.kind === 'structure') {
        return { ok: false, reason: 'PROTECTED_STRUCTURE', pos: c, name: rec.name };
      }
      // Existing corridors are protected from edits, not from walking.
      // Reusing known air is safe; a changed cell still fails the executor's
      // clearance check, and every actual dig rechecks protection.
      if (!isAirKind(rec.kind) && protectedAt(c.x, c.y, c.z)) {
        return { ok: false, reason: 'PROTECTED_ZONE', pos: c };
      }
      if (!isAirKind(rec.kind)) carve.push({ x: c.x, y: c.y, z: c.z, expectedName: rec.name });
      const columnKey = `${c.x},${c.z}`;
      const existing = columns.get(columnKey);
      if (existing === undefined) columns.set(columnKey, c.y);
      else columns.set(columnKey, Math.min(existing, c.y));
    }
    // Only the bottom block of each vertical column needs a solid support
    // directly beneath it; upper headroom blocks naturally have air below.
    for (const [columnKey, minY] of columns) {
      const [rawX, rawZ] = columnKey.split(',');
      const x = Number(rawX);
      const z = Number(rawZ);
      const floor = { x, y: minY - 1, z };
      const floorRec = read(floor.x, floor.y, floor.z);
      if (targetPos && !targetStandMode && (routeBlockKey(floor) === routeBlockKey(targetPos)
        || (harvestKey !== null && floorRec.name === harvestKey))) {
        return { ok: false, reason: 'HARVEST_WOULD_REMOVE_SUPPORT', pos: floor };
      }
      if (floorRec.kind !== 'solid') {
        return { ok: false, reason: 'MISSING_FLOOR_SUPPORT', pos: floor, floorKind: floorRec.kind, name: floorRec.name };
      }
      preserve.push(floor);
    }
    // Check the safety envelope around every cleared cell. A liquid or
    // hazard immediately beside/above/below the shaft invalidates the path.
    const checked = new Set<string>();
    for (const cell of clear) {
      for (const [dx, dy, dz] of OUTER_NEIGHBOR_OFFSETS) {
        const np = { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz };
        const nk = routeBlockKey(np);
        if (checked.has(nk)) continue;
        checked.add(nk);
        const rec = read(np.x, np.y, np.z);
        if (rec.kind === 'fluid' || (avoidHazards && rec.kind === 'hazard')) {
          return {
            ok: false,
            reason: rec.kind === 'fluid' ? 'FLUID_NEARBY' : 'HAZARD_NEARBY',
            pos: np,
            name: rec.name,
          };
        }
        if (rec.kind === 'falling') return { ok: false, reason: 'FALLING_BLOCK_NEARBY', pos: np, name: rec.name };
      }
    }
    // The ceiling immediately above the top cleared block must not be a
    // falling or fluid block that could collapse into the corridor.
    let topY = Number.NEGATIVE_INFINITY;
    for (const cell of clear) topY = Math.max(topY, cell.y);
    for (const cell of clear) {
      if (cell.y !== topY) continue;
      const ceil = read(cell.x, cell.y + 1, cell.z);
      if (ceil.kind === 'fluid' || ceil.kind === 'hazard' || ceil.kind === 'falling' || ceil.kind === 'unknown') {
        return {
          ok: false,
          reason: ceil.kind === 'unknown' ? 'UNKNOWN_CEILING' : `UNSAFE_CEILING_${ceil.kind.toUpperCase()}`,
          pos: { x: cell.x, y: cell.y + 1, z: cell.z },
          name: ceil.name,
        };
      }
      if (ceil.kind === 'structure' && protectStructures) {
        return { ok: false, reason: 'PROTECTED_CEILING', pos: { x: cell.x, y: cell.y + 1, z: cell.z } };
      }
    }
    return {
      ok: true,
      step: {
        kind: meta.kind,
        ...(meta.direction !== undefined ? { direction: meta.direction } : {}),
        stand: floorPos(stand),
        clear,
        carve,
        preserve,
      },
    };
  };

  const validateAndBuild = (input: ValidateAndBuildInput): BuildResult => {
    const { candidateShape, dirName = null, descentSteps, landing, targetPos: tgt, driftChoices } = input;
    const steps = descentSteps.map((step) => ({
      ...step,
      carve: [...step.carve],
      preserve: [...step.preserve],
      clear: [...step.clear],
    }));
    const preserveSet = new Set<string>();
    for (const step of steps) for (const p of step.preserve) preserveSet.add(routeBlockKey(p));

    // Ensure every preserve cell across the whole plan stays intact.
    for (const step of steps) {
      for (const p of step.carve) {
        if (preserveSet.has(routeBlockKey(p))) return { ok: false, reason: 'CARVE_CONFLICTS_PRESERVE', pos: p };
      }
    }

    const current = floorPos(landing);
    if (tgt) {
      let lastDriftFail: BuildFailure | null = null;
      for (const choice of driftChoices) {
        // Each choice is a list of horizontal steps from landing towards a
        // workface neighbour of the target.
        const localSteps = steps.map((step) => ({
          ...step,
          carve: [...step.carve],
          preserve: [...step.preserve],
          clear: [...step.clear],
        }));
        const localPreserve = new Set(preserveSet);
        let from = floorPos(landing);
        let ok = true;
        let fail: BuildFailure | null = null;
        for (const point of choice) {
          const pointCell = floorPos(point);
          const direction: RouteDirection = Math.abs(pointCell.x - from.x) >= Math.abs(pointCell.z - from.z)
            ? { name: pointCell.x >= from.x ? 'east' : 'west', dx: Math.sign(pointCell.x - from.x), dz: 0 }
            : { name: pointCell.z >= from.z ? 'south' : 'north', dx: 0, dz: Math.sign(pointCell.z - from.z) };
          const cells: RouteCell[] = [];
          const offsets = widthOffsets(safeWidth);
          const sideX = -direction.dz;
          const sideZ = direction.dx;
          for (const o of offsets) {
            for (let h = 0; h < safeHeadroom; h++) {
              cells.push({ x: pointCell.x + sideX * o, y: pointCell.y + h, z: pointCell.z + sideZ * o });
            }
          }
          const built = appendColumnStep(pointCell, cells, { kind: 'drift', direction: direction.name });
          if (!built.ok) { ok = false; fail = built; break; }
          if (!targetStandMode && (built.step.clear.some((p) => p.x === tgt.x && p.y === tgt.y && p.z === tgt.z)
            || built.step.carve.some((p) => p.x === tgt.x && p.y === tgt.y && p.z === tgt.z))) {
            ok = false;
            fail = { ok: false, reason: 'DRIFT_WOULD_CARVE_TARGET' };
            break;
          }
          for (const p of built.step.preserve) localPreserve.add(routeBlockKey(p));
          const conflicts = built.step.carve.filter((p) => localPreserve.has(routeBlockKey(p)));
          const conflict = conflicts[0];
          if (conflict) { ok = false; fail = { ok: false, reason: 'CARVE_CONFLICTS_PRESERVE', pos: conflict }; break; }
          localSteps.push(built.step);
          from = floorPos(pointCell);
        }
        if (!ok) {
          lastDriftFail = fail ?? { ok: false, reason: 'UNKNOWN_DRIFT_FAILURE' };
          continue;
        }
        const allPreserve = new Map<string, RouteCell>();
        for (const s of localSteps) for (const p of s.preserve) allPreserve.set(routeBlockKey(p), floorPos(p));
        const carveCount = localSteps.reduce((n, s) => n + s.carve.length, 0);
        if (carveCount > carveLimit) { lastDriftFail = { ok: false, reason: 'CARVE_LIMIT' }; continue; }
        const bounds = computeBounds(localSteps, start);
        const workface = from;
        const plan: RoutePlan = {
          ok: true,
          shape: candidateShape,
          ...(dirName !== null ? { direction: dirName } : {}),
          entrance: start,
          target: tgt,
          targetLevel: current.y,
          width: safeWidth,
          headroom: safeHeadroom,
          depth: computedDepth,
          steps: localSteps,
          preserveCells: [...allPreserve.values()],
          carveCells: localSteps.flatMap((s) => s.carve),
          stands: [start, ...localSteps.map((s) => floorPos(s.stand))],
          exit: floorPos(localSteps.at(-1)?.stand ?? start),
          workface: { stand: floorPos(workface), target: tgt },
          bounds,
          stats: {
            steps: localSteps.length,
            treads: computedDepth,
            drift: localSteps.length - steps.length,
            carve: carveCount,
            preserve: allPreserve.size,
          },
        };
        return { ok: true, plan };
      }
      return { ok: false, reason: 'NO_DRIFT_PATH', fail: lastDriftFail ?? { ok: false, reason: 'NO_DRIFT_CANDIDATE' } };
    }
    const allPreserve = new Map<string, RouteCell>();
    for (const s of steps) for (const p of s.preserve) allPreserve.set(routeBlockKey(p), floorPos(p));
    const carveCount = steps.reduce((n, s) => n + s.carve.length, 0);
    if (carveCount > carveLimit) return { ok: false, reason: 'CARVE_LIMIT' };
    const lastStand = steps.at(-1)?.stand ?? start;
    const plan: RoutePlan = {
      ok: true,
      shape: candidateShape,
      ...(dirName !== null ? { direction: dirName } : {}),
      entrance: start,
      targetLevel: computedDepth !== 0 ? start.y - computedDepth : start.y,
      width: safeWidth,
      headroom: safeHeadroom,
      depth: computedDepth,
      steps,
      preserveCells: [...allPreserve.values()],
      carveCells: steps.flatMap((s) => s.carve),
      stands: [start, ...steps.map((s) => floorPos(s.stand))],
      exit: floorPos(lastStand),
      workface: { stand: floorPos(lastStand), target: null },
      bounds: computeBounds(steps, start),
      stats: { steps: steps.length, treads: computedDepth, drift: 0, carve: carveCount, preserve: allPreserve.size },
    };
    return { ok: true, plan };
  };

  // Ramp candidates.
  if (requestedShape === 'auto' || requestedShape === 'ramp' || requestedShape === 'corridor') {
    if (computedDepth === 0) {
      const choices = targetPos ? driftPathChoices(start, targetPos, driftLimit, targetMode) : [[]];
      const built = validateAndBuild({
        candidateShape: 'corridor',
        descentSteps: [],
        landing: start,
        targetPos,
        driftChoices: choices,
      });
      if (built.ok) candidates.push(built.plan);
      else addRejection('corridor', null, built.reason, { ...built });
    } else if (requestedShape !== 'corridor') {
      for (const dir of dirList) {
        const steps: RouteStep[] = [];
        let landing: RouteCell = start;
        let fail: StepFailure | null = null;
        for (let k = 1; k <= computedDepth; k++) {
          const y = start.y - k;
          const x = start.x + dir.dx * k;
          const z = start.z + dir.dz * k;
          const sideX = -dir.dz;
          const sideZ = dir.dx;
          const cells: RouteCell[] = [];
          for (const o of widthOffsets(safeWidth)) {
            for (let h = 0; h < safeHeadroom; h++) {
              cells.push({ x: x + sideX * o, y: y + h, z: z + sideZ * o });
            }
          }
          const built = appendColumnStep({ x, y, z }, cells, { kind: 'ramp', direction: dir.name });
          if (!built.ok) { fail = built; break; }
          const preserveSet = new Set(steps.flatMap((s) => s.preserve).map(routeBlockKey));
          const conflict = built.step.carve.find((p) => preserveSet.has(routeBlockKey(p)));
          if (conflict) { fail = { ok: false, reason: 'CARVE_CONFLICTS_PRESERVE', pos: conflict }; break; }
          steps.push(built.step);
          landing = { x, y, z };
        }
        if (fail) { addRejection('ramp', dir.name, fail.reason, { ...fail }); continue; }
        const choices = targetPos ? driftPathChoices(landing, targetPos, driftLimit, targetMode) : [[]];
        const built = validateAndBuild({
          candidateShape: 'ramp',
          dirName: dir.name,
          descentSteps: steps,
          landing,
          targetPos,
          driftChoices: choices,
        });
        if (built.ok) candidates.push(built.plan);
        else addRejection('ramp', dir.name, built.reason, { ...built });
      }
    }
  }

  // Spiral candidates. A 3x3 ring around a preserved 1x1 centre pillar; every
  // quarter-turn descends one block while the pillar stays solid.
  if ((requestedShape === 'auto' || requestedShape === 'spiral') && computedDepth > 0) {
    for (let startOffsetIndex = 0; startOffsetIndex < SPIRAL_RING.length; startOffsetIndex++) {
      const first = SPIRAL_RING[startOffsetIndex];
      if (!first) continue;
      const center = { x: start.x - first[0], z: start.z - first[1] };
      const steps: RouteStep[] = [];
      let landing: RouteCell = start;
      let fail: StepFailure | null = null;
      for (let k = 1; k <= computedDepth; k++) {
        const offset = SPIRAL_RING[(startOffsetIndex + k) % SPIRAL_RING.length];
        if (!offset) { fail = { ok: false, reason: 'INVALID_SPIRAL_OFFSET' }; break; }
        const x = center.x + offset[0];
        const y = start.y - k;
        const z = center.z + offset[1];
        const cells: RouteCell[] = [];
        for (let h = 0; h < safeHeadroom; h++) cells.push({ x, y: y + h, z });
        const built = appendColumnStep({ x, y, z }, cells, { kind: 'spiral' });
        if (!built.ok) { fail = built; break; }
        // The centre column must remain untouched by every carve.
        if (built.step.carve.some((p) => p.x === center.x && p.z === center.z)
          || built.step.clear.some((p) => p.x === center.x && p.z === center.z)) {
          fail = { ok: false, reason: 'CENTER_PILLAR_CONFLICT' };
          break;
        }
        const preserveSet = new Set(steps.flatMap((s) => s.preserve).map(routeBlockKey));
        const conflict = built.step.carve.find((p) => preserveSet.has(routeBlockKey(p)));
        if (conflict) { fail = { ok: false, reason: 'CARVE_CONFLICTS_PRESERVE', pos: conflict }; break; }
        // Preserve the centre pillar explicitly at every tread layer.
        for (let h = 0; h < safeHeadroom; h++) built.step.preserve.push({ x: center.x, y: y + h, z: center.z });
        steps.push(built.step);
        landing = { x, y, z };
      }
      if (fail) { addRejection('spiral', null, fail.reason, { ...fail }); continue; }
      const choices = targetPos ? driftPathChoices(landing, targetPos, driftLimit, targetMode) : [[]];
      const built = validateAndBuild({
        candidateShape: 'spiral',
        dirName: null,
        descentSteps: steps,
        landing,
        targetPos,
        driftChoices: choices,
      });
      if (built.ok) candidates.push(built.plan);
      else addRejection('spiral', null, built.reason, { ...built });
    }
  }

  return { ok: candidates.length > 0, candidates, rejections };
}

function driftPathChoices(
  landing: RouteCell,
  target: RouteCell,
  maxDrift: number,
  targetMode: string,
): RouteCell[][] {
  const at = floorPos(landing);
  const tgt = floorPos(target);
  const neighbours: readonly RouteCell[] = targetMode === 'stand'
    ? [{ x: tgt.x, y: tgt.y, z: tgt.z }]
    : [
      { x: tgt.x + 1, y: tgt.y, z: tgt.z },
      { x: tgt.x - 1, y: tgt.y, z: tgt.z },
      { x: tgt.x, y: tgt.y, z: tgt.z + 1 },
      { x: tgt.x, y: tgt.y, z: tgt.z - 1 },
    ];
  const choices: RouteCell[][] = [];
  for (const end of neighbours) {
    if (Math.abs(end.y - at.y) > 0) continue; // same-level workface only
    const dx = end.x - at.x;
    const dz = end.z - at.z;
    if (Math.abs(dx) + Math.abs(dz) > maxDrift) continue;
    const make = (xFirst: boolean): RouteCell[] | null => {
      const path: RouteCell[] = [];
      let x = at.x;
      let z = at.z;
      if (xFirst) {
        while (x !== end.x) { x += Math.sign(end.x - x); path.push({ x, y: at.y, z }); }
        while (z !== end.z) { z += Math.sign(end.z - z); path.push({ x, y: at.y, z }); }
      } else {
        while (z !== end.z) { z += Math.sign(end.z - z); path.push({ x, y: at.y, z }); }
        while (x !== end.x) { x += Math.sign(end.x - x); path.push({ x, y: at.y, z }); }
      }
      // Never carve through the target block itself: it is extracted after the
      // workface is reachable, and may need line-of-sight / drops.
      if (targetMode !== 'stand' && path.some((p) => p.x === tgt.x && p.y === tgt.y && p.z === tgt.z)) return null;
      return path;
    };
    for (const xFirst of [true, false]) {
      const path = make(xFirst);
      if (path) choices.push(path);
    }
  }
  // Prefer shorter drifts, then stable x-first ordering.
  choices.sort((a, b) => a.length - b.length);
  return choices;
}

function computeBounds(steps: readonly RouteStep[], start: RouteCell): RouteBounds {
  const all: RouteCell[] = [start, ...steps.flatMap((step) => [...step.clear, ...step.preserve])];
  return {
    minX: Math.min(...all.map((p) => p.x)),
    maxX: Math.max(...all.map((p) => p.x)),
    minY: Math.min(...all.map((p) => p.y)),
    maxY: Math.max(...all.map((p) => p.y)),
    minZ: Math.min(...all.map((p) => p.z)),
    maxZ: Math.max(...all.map((p) => p.z)),
  };
}

/**
 * Plan and choose the best valid access route. `entrance` may be a single
 * stand cell or `entrances` an array of candidates; the cheapest valid plan is
 * selected deterministically (ramps win ties over spirals).
 */
export function planAccessRoute(options: PlanAccessRouteOptions = {}): PlanAccessRouteResult {
  const opts: PlanAccessRouteOptions = { ...DEFAULT_ROUTE_OPTIONS, ...options };
  const entrances: readonly unknown[] = isUnknownArray(options.entrances) && options.entrances.length > 0
    ? options.entrances
    : [options.entrance];
  const results: { plan: RoutePlan; cost: number; summary: RoutePlanSummary }[] = [];
  let sample: RouteCandidatesResult | undefined;
  for (const entrance of entrances) {
    if (!entrance) continue;
    const generated = generateRouteCandidates({ ...opts, entrance });
    sample ??= generated;
    for (const plan of generated.candidates) {
      const validation = validateRoutePlan(plan);
      if (!validation.ok) continue;
      const cost = plan.stats.carve + plan.stats.drift * 2 + plan.stats.treads * 0.5 + (plan.shape === 'spiral' ? 2 : 0);
      results.push({
        plan,
        cost,
        summary: {
          shape: plan.shape,
          direction: plan.direction ?? null,
          cost,
          carve: plan.stats.carve,
          steps: plan.stats.steps,
          entrance: plan.entrance,
        },
      });
    }
  }
  results.sort((a, b) => a.cost - b.cost
    || Number(a.plan.shape === 'spiral') - Number(b.plan.shape === 'spiral')
    || a.plan.entrance.x - b.plan.entrance.x
    || a.plan.entrance.z - b.plan.entrance.z);
  const first = results[0];
  if (!first) {
    const firstEntrance = entrances[0];
    sample ??= generateRouteCandidates({ ...opts, entrance: firstTruthy(firstEntrance, options.entrance) });
    return { ok: false, reason: 'NO_SAFE_ROUTE', rejections: sample.rejections, candidates: [] };
  }
  // Strategy history only breaks ties among validated routes of comparable
  // cost. A pinned layout or an unsafe candidate never enters the choice.
  let chosen = first;
  let decision: RouteShapeChoice | null | undefined;
  if (opts.shape === 'auto' && typeof opts.chooseShape === 'function') {
    const comparable = results.filter((r) => r.cost <= chosen.cost * 1.25);
    decision = opts.chooseShape([...new Set(comparable.map((r) => r.plan.shape))]);
    const selectedShape = decision?.selected;
    chosen = comparable.find((r) => r.plan.shape === selectedShape) ?? chosen;
  }
  return {
    ...chosen.plan,
    selected: chosen.summary,
    alternatives: results.slice(0, 8).map((r) => r.summary),
    ...(decision !== null && decision !== undefined ? { strategyDecision: decision } : {}),
  };
}
