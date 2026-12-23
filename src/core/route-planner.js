/**
 * Deterministic access-route planner for mining and terrain navigation.
 *
 * The planner never mutates the world.  It turns a safe surface/interior stand
 * cell into a sequence of walkable treads (straight 45-degree ramp, compact
 * spiral staircase around a solid centre pillar, and horizontal drifts) and
 * validates every planned cell before returning it.  Every tread preserves its
 * supporting floor and leaves at least two blocks of headroom, so the finished
 * route is reachable in both directions and never relies on a 1x1 vertical pit.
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
} from './block-taxonomy.js';

export const DEFAULT_ROUTE_OPTIONS = Object.freeze({
  shape: 'auto',
  width: 1,
  headroom: 3,
  maxDepth: 64,
  maxDrift: 64,
  maxCarveCells: 900,
  protectStructures: true,
  avoidHazards: true,
});

const DIRS = Object.freeze([
  { name: 'north', dx: 0, dz: -1 },
  { name: 'east', dx: 1, dz: 0 },
  { name: 'south', dx: 0, dz: 1 },
  { name: 'west', dx: -1, dz: 0 },
]);

const SPIRAL_RING = Object.freeze([
  [1, 0], [1, 1], [0, 1], [-1, 1],
  [-1, 0], [-1, -1], [0, -1], [1, -1],
]);

const keyOf = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const floorPos = (p) => ({ x: Math.floor(Number(p.x)), y: Math.floor(Number(p.y)), z: Math.floor(Number(p.z)) });
const samePos = (a, b) => !!a && !!b && Math.floor(a.x) === Math.floor(b.x) && Math.floor(a.y) === Math.floor(b.y) && Math.floor(a.z) === Math.floor(b.z);

function recordPos(pos, extra = {}) {
  return { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z), ...extra };
}

function blockNameOfCell(block) {
  if (!block) return '';
  return stripMinecraftNamespace(block.name ?? block.block ?? block.type ?? '');
}

function widthOffsets(width) {
  if (width >= 3) return [-1, 0, 1];
  if (width === 2) return [0, 1];
  return [0];
}

function directionByName(name) {
  const wanted = stripMinecraftNamespace(name || '').toLowerCase();
  return DIRS.find((d) => d.name === wanted) || null;
}

function classify(block) {
  if (!block || block.unknown || block.missing || block.loaded === false || block.known === false) return { kind: 'unknown', name: '' };
  const name = blockNameOfCell(block);
  if (!name) return { kind: 'unknown', name: '' };
  const air = block.isAir === true || AIR_BLOCK_NAMES.has(name);
  if (air) return { kind: 'air', name: name || 'air' };
  if (isLiquidBlockName(name) || block.liquid === true || block.isLiquid === true) return { kind: 'fluid', name };
  if (isHazardBlockName(name, { includeTnt: true })) return { kind: 'hazard', name };
  if (isUnbreakableBlock(block) || (block.hardness === -1 && block.diggable !== true)) return { kind: 'unbreakable', name };
  if (isFallingBlockName(name)) return { kind: 'falling', name };
  if (isStructureBlockName(name)) return { kind: 'structure', name };
  const passable = block.isAir === false && (
    (block.boundingBox && block.boundingBox !== 'block' && block.solid !== true)
    || isReplaceableBlock(block)
    || isSoftObstructionBlock?.(block)
  );
  if (passable) return { kind: 'passable', name };
  return { kind: 'solid', name };
}

export function classifyRouteBlock(block) {
  return classify(block);
}

function isAirKind(kind) {
  return kind === 'air' || kind === 'passable';
}

function isUnsafeKind(record) {
  return ['fluid', 'hazard', 'unknown', 'falling', 'unbreakable', 'structure'].includes(record.kind);
}

/**
 * Static route validator.  It deliberately checks geometry, supports and the
 * return path without touching a live client, so it is usable from tests and
 * from any backend after loading a persisted plan.
 */
export function validateRoutePlan(plan) {
  if (!plan || !plan.entrance || !Array.isArray(plan.steps) || !plan.steps.length) {
    return { ok: false, reason: 'EMPTY_ROUTE' };
  }
  const preserve = new Set((plan.preserveCells || []).map(keyOf));
  const seenCarve = new Set();
  let previous = floorPos(plan.entrance);
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    const stand = floorPos(step.stand);
    const dx = Math.abs(stand.x - previous.x);
    const dz = Math.abs(stand.z - previous.z);
    const dy = stand.y - previous.y;
    if (dx + dz !== 1 || Math.abs(dy) > 1) return { ok: false, reason: 'NON_ADJACENT_TREAD', stepIndex: i };
    if (!Array.isArray(step.carve) || !Array.isArray(step.clear)) return { ok: false, reason: 'INVALID_STEP', stepIndex: i };
    if (step.clear.length < 2) return { ok: false, reason: 'INSUFFICIENT_HEADROOM', stepIndex: i };
    for (const cell of step.carve) {
      const k = keyOf(cell);
      if (seenCarve.has(k)) return { ok: false, reason: 'DUPLICATE_CARVE_CELL', stepIndex: i, pos: cell };
      if (preserve.has(k)) return { ok: false, reason: 'CARVE_CONFLICTS_PRESERVE', stepIndex: i, pos: cell };
      seenCarve.add(k);
    }
    for (const cell of step.preserve || []) {
      const k = keyOf(cell);
      if (seenCarve.has(k)) return { ok: false, reason: 'PRESERVE_WOULD_BE_CARVED', stepIndex: i, pos: cell };
      preserve.add(k);
    }
    const dxz = Math.abs(stand.x - previous.x) + Math.abs(stand.z - previous.z);
    if (dxz !== 1) return { ok: false, reason: 'VERTICAL_ONLY_STEP', stepIndex: i };
    previous = stand;
  }
  return { ok: true, reason: 'VALID', totalSteps: plan.steps.length, shape: plan.shape };
}

export function routePreserveKeys(plan) {
  return new Set((plan?.preserveCells || []).map(keyOf));
}

export function routeCarveKeys(plan) {
  return new Set((plan?.steps || []).flatMap((step) => (step.carve || []).map(keyOf)));
}

/**
 * Generate every valid route candidate for one entrance cell, target and
 * requested shape family.  The caller chooses using `planAccessRoute` or can
 * inspect rejections directly.
 */
export function generateRouteCandidates({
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
  isProtected = () => false,
  protectStructures = true,
  avoidHazards = true,
  rules = {},
} = {}) {
  if (!entrance || typeof blockAt !== 'function') {
    return { ok: false, candidates: [], rejections: [{ reason: 'INVALID_ARGUMENTS' }] };
  }
  const start = floorPos(entrance);
  const safeWidth = Math.max(1, Math.min(3, Math.floor(Number(width) || 1)));
  const safeHeadroom = Math.max(2, Math.min(3, Math.floor(Number(headroom) || 3)));
  const requestedShape = String(shape || 'auto').toLowerCase();
  const targetPos = target ? floorPos(target) : null;
  let computedDepth;
  if (depth !== null && depth !== undefined) computedDepth = Math.max(0, Math.floor(Number(depth)));
  else if (toY !== null && toY !== undefined) computedDepth = start.y - Math.floor(Number(toY));
  else if (targetPos) computedDepth = start.y - targetPos.y;
  else computedDepth = 0;
  if (!Number.isFinite(computedDepth) || computedDepth < 0) {
    return { ok: false, candidates: [], rejections: [{ reason: 'TARGET_ABOVE_ENTRANCE' }] };
  }
  if (computedDepth > maxDepth) {
    return { ok: false, candidates: [], rejections: [{ reason: 'DEPTH_LIMIT', depth: computedDepth, maxDepth }] };
  }

  const dirList = direction ? [directionByName(direction)].filter(Boolean) : DIRS;
  if (direction && !dirList.length) return { ok: false, candidates: [], rejections: [{ reason: 'INVALID_DIRECTION', direction }] };

  const blockCache = new Map();
  const read = (x, y, z) => {
    const k = `${x},${y},${z}`;
    if (!blockCache.has(k)) {
      let raw = null;
      try { raw = blockAt(x, y, z); } catch { raw = null; }
      blockCache.set(k, raw ? classify(raw) : { kind: 'unknown', name: '' });
    }
    return blockCache.get(k);
  };
  const protectedAt = (x, y, z) => {
    try { return Boolean(isProtected?.({ x, y, z })); } catch { return true; }
  };

  const candidates = [];
  const rejections = [];
  const shapes = requestedShape === 'auto'
    ? (computedDepth > 0 ? ['ramp', 'spiral'] : ['corridor'])
    : [requestedShape];
  if (!shapes.every((s) => ['ramp', 'spiral', 'corridor'].includes(s))) {
    return { ok: false, candidates: [], rejections: [{ reason: 'UNKNOWN_SHAPE', shape: requestedShape }] };
  }

  const addRejection = (candidateShape, dirName, reason, extra = {}) => {
    rejections.push({ shape: candidateShape, direction: dirName, reason, ...extra });
  };

  const targetStandMode = targetMode === 'stand';
  const appendColumnStep = (stand, cells, { kind, direction }) => {
    const carve = [];
    const preserve = [];
    const clear = [];
    const columns = new Map();
    for (const cell of cells) {
      const c = floorPos(cell);
      const rec = read(c.x, c.y, c.z);
      if (targetPos && !targetStandMode && (keyOf(c) === keyOf(targetPos) ||
          (harvestMaterial && rec.name === harvestMaterial))) {
        return { reason: 'WOULD_CARVE_HARVEST_TARGET', pos: c };
      }
      if (isUnsafeKind(rec)) return { reason: `BLOCKED_${rec.kind.toUpperCase()}`, pos: c, name: rec.name };
      clear.push(c);
      if (protectStructures && rec.kind === 'structure') return { reason: 'PROTECTED_STRUCTURE', pos: c, name: rec.name };
      // Existing corridors are protected from edits, not from walking.
      // Reusing known air is safe; a changed cell still fails the executor's
      // clearance check, and every actual dig rechecks protection.
      if (!isAirKind(rec.kind) && protectedAt(c.x, c.y, c.z)) return { reason: 'PROTECTED_ZONE', pos: c };
      if (!isAirKind(rec.kind)) carve.push({ ...c, expectedName: rec.name });
      const ck = `${c.x},${c.z}`;
      if (!columns.has(ck)) columns.set(ck, c.y);
      else columns.set(ck, Math.min(columns.get(ck), c.y));
    }
    // Only the bottom block of each vertical column needs a solid support
    // directly beneath it; upper headroom blocks naturally have air below.
    for (const [ck, minY] of columns) {
      const [x, z] = ck.split(',').map(Number);
      const floor = { x, y: minY - 1, z };
      const floorRec = read(floor.x, floor.y, floor.z);
      if (targetPos && !targetStandMode && (keyOf(floor) === keyOf(targetPos) ||
          (harvestMaterial && floorRec.name === harvestMaterial))) {
        return { reason: 'HARVEST_WOULD_REMOVE_SUPPORT', pos: floor };
      }
      if (floorRec.kind !== 'solid') return { reason: 'MISSING_FLOOR_SUPPORT', pos: floor, floorKind: floorRec.kind, name: floorRec.name };
      preserve.push(floor);
    }
    // Check the safety envelope around every cleared cell.  A liquid or
    // hazard immediately beside/above/below the shaft invalidates the path.
    const checked = new Set();
    for (const cell of clear) {
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const np = { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz };
        const nk = keyOf(np);
        if (checked.has(nk)) continue;
        checked.add(nk);
        const rec = read(np.x, np.y, np.z);
        if (rec.kind === 'fluid' || (avoidHazards && rec.kind === 'hazard')) {
          return { reason: rec.kind === 'fluid' ? 'FLUID_NEARBY' : 'HAZARD_NEARBY', pos: np, name: rec.name };
        }
        if (rec.kind === 'falling') return { reason: 'FALLING_BLOCK_NEARBY', pos: np, name: rec.name };
      }
    }
    // The ceiling immediately above the top cleared block must not be a
    // falling or fluid block that could collapse into the corridor.
    const topY = Math.max(...clear.map((c) => c.y));
    for (const cell of clear.filter((c) => c.y === topY)) {
      const ceil = read(cell.x, cell.y + 1, cell.z);
      if (['fluid', 'hazard', 'falling', 'unknown'].includes(ceil.kind)) {
        return { reason: ceil.kind === 'unknown' ? 'UNKNOWN_CEILING' : `UNSAFE_CEILING_${ceil.kind.toUpperCase()}`, pos: { x: cell.x, y: cell.y + 1, z: cell.z }, name: ceil.name };
      }
      if (ceil.kind === 'structure' && protectStructures) return { reason: 'PROTECTED_CEILING', pos: { x: cell.x, y: cell.y + 1, z: cell.z } };
    }
    return { ok: true, step: { kind, ...(direction ? { direction } : {}), stand: floorPos(stand), clear, carve, preserve } };
  };

  const validateAndBuild = ({ candidateShape, dirName = null, descentSteps, landing, targetPos: tgt, driftChoices }) => {
    const steps = descentSteps.map((s) => ({ ...s, carve: [...s.carve], preserve: [...s.preserve], clear: [...s.clear] }));
    const preserveSet = new Set();
    for (const step of steps) for (const p of step.preserve) preserveSet.add(keyOf(p));

    // Ensure every preserve cell across the whole plan stays intact.
    for (const step of steps) {
      for (const p of step.carve) {
        if (preserveSet.has(keyOf(p))) return { reason: 'CARVE_CONFLICTS_PRESERVE', pos: p };
      }
    }

    let current = floorPos(landing);
    if (tgt) {
      let lastDriftFail = null;
      for (const choice of driftChoices) {
        // Each choice is a list of horizontal steps from landing towards a
        // workface neighbour of the target.
        let localSteps = steps.map((s) => ({ ...s, carve: [...s.carve], preserve: [...s.preserve], clear: [...s.clear] }));
        let localPreserve = new Set(preserveSet);
        let from = floorPos(landing);
        let ok = true;
        let fail = null;
        for (const point of choice) {
          const direction = Math.abs(point.x - from.x) >= Math.abs(point.z - from.z)
            ? { name: point.x >= from.x ? 'east' : 'west', dx: Math.sign(point.x - from.x), dz: 0 }
            : { name: point.z >= from.z ? 'south' : 'north', dx: 0, dz: Math.sign(point.z - from.z) };
          const cells = [];
          const offsets = widthOffsets(safeWidth);
          const sideX = -direction.dz;
          const sideZ = direction.dx;
          for (const o of offsets) {
            for (let h = 0; h < safeHeadroom; h++) {
              cells.push({ x: point.x + sideX * o, y: point.y + h, z: point.z + sideZ * o });
            }
          }
          const built = appendColumnStep(point, cells, { kind: 'drift', direction: direction.name });
          if (!built.ok) { ok = false; fail = built; break; }
          if (!targetStandMode && (built.step.clear.some((p) => p.x === tgt.x && p.y === tgt.y && p.z === tgt.z)
            || built.step.carve.some((p) => p.x === tgt.x && p.y === tgt.y && p.z === tgt.z))) {
            ok = false;
            fail = { reason: 'DRIFT_WOULD_CARVE_TARGET' };
            break;
          }
          for (const p of built.step.preserve) localPreserve.add(keyOf(p));
          const conflicts = built.step.carve.filter((p) => localPreserve.has(keyOf(p)));
          if (conflicts.length) { ok = false; fail = { reason: 'CARVE_CONFLICTS_PRESERVE', pos: conflicts[0] }; break; }
          localSteps.push(built.step);
          from = floorPos(point);
        }
        if (!ok) { lastDriftFail = fail; continue; }
        const allPreserve = new Map();
        for (const s of localSteps) for (const p of s.preserve) allPreserve.set(keyOf(p), floorPos(p));
        const carveCount = localSteps.reduce((n, s) => n + s.carve.length, 0);
        if (carveCount > maxCarveCells) { lastDriftFail = { reason: 'CARVE_LIMIT' }; continue; }
        const bounds = computeBounds(localSteps, start);
        const workface = from;
        const plan = {
          ok: true,
          shape: candidateShape,
          ...(dirName ? { direction: dirName } : {}),
          entrance: start,
          ...(tgt ? { target: tgt } : {}),
          targetLevel: current.y,
          width: safeWidth,
          headroom: safeHeadroom,
          depth: computedDepth,
          steps: localSteps,
          preserveCells: [...allPreserve.values()],
          carveCells: localSteps.flatMap((s) => s.carve),
          stands: [start, ...localSteps.map((s) => floorPos(s.stand))],
          exit: floorPos(localSteps.at(-1).stand),
          workface: tgt ? { stand: floorPos(workface), target: tgt } : { stand: floorPos(localSteps.at(-1).stand), target: null },
          bounds,
          stats: { steps: localSteps.length, treads: computedDepth, drift: localSteps.length - steps.length, carve: carveCount, preserve: allPreserve.size },
        };
        return { ok: true, plan };
      }
      return { ok: false, reason: 'NO_DRIFT_PATH', fail: lastDriftFail || { reason: 'NO_DRIFT_CANDIDATE' } };
    }
    const allPreserve = new Map();
    for (const s of steps) for (const p of s.preserve) allPreserve.set(keyOf(p), floorPos(p));
    const carveCount = steps.reduce((n, s) => n + s.carve.length, 0);
    if (carveCount > maxCarveCells) return { ok: false, reason: 'CARVE_LIMIT' };
    const plan = {
      ok: true,
      shape: candidateShape,
      ...(dirName ? { direction: dirName } : {}),
      entrance: start,
      ...(tgt ? { target: tgt } : {}),
      targetLevel: computedDepth ? start.y - computedDepth : start.y,
      width: safeWidth,
      headroom: safeHeadroom,
      depth: computedDepth,
      steps,
      preserveCells: [...allPreserve.values()],
      carveCells: steps.flatMap((s) => s.carve),
      stands: [start, ...steps.map((s) => floorPos(s.stand))],
      exit: steps.length ? floorPos(steps.at(-1).stand) : start,
      workface: tgt ? { stand: floorPos(steps.at(-1)?.stand || start), target: tgt } : { stand: floorPos(steps.at(-1)?.stand || start), target: null },
      bounds: computeBounds(steps, start),
      stats: { steps: steps.length, treads: computedDepth, drift: 0, carve: carveCount, preserve: allPreserve.size },
    };
    return { ok: true, plan };
  };

  // Ramp candidates.
  if (requestedShape === 'auto' || requestedShape === 'ramp' || requestedShape === 'corridor') {
    if (computedDepth === 0) {
      const choices = targetPos ? driftPathChoices(start, targetPos, maxDrift, start, targetMode) : [[]];
      const built = validateAndBuild({ candidateShape: 'corridor', descentSteps: [], landing: start, targetPos, driftChoices: choices });
      if (built.ok) candidates.push(built.plan);
      else addRejection('corridor', null, built.reason, built);
    } else if (requestedShape !== 'corridor') {
      for (const dir of dirList) {
        let steps = [];
        let landing = start;
        let fail = null;
        for (let k = 1; k <= computedDepth; k++) {
          const y = start.y - k;
          const x = start.x + dir.dx * k;
          const z = start.z + dir.dz * k;
          const sideX = -dir.dz;
          const sideZ = dir.dx;
          const cells = [];
          for (const o of widthOffsets(safeWidth)) for (let h = 0; h < safeHeadroom; h++) {
            cells.push({ x: x + sideX * o, y: y + h, z: z + sideZ * o });
          }
          const built = appendColumnStep({ x, y, z }, cells, { kind: 'ramp', direction: dir.name });
          if (!built.ok) { fail = built; break; }
          const preserveSet = new Set(steps.flatMap((s) => s.preserve).map(keyOf));
          const conflict = built.step.carve.find((p) => preserveSet.has(keyOf(p)));
          if (conflict) { fail = { reason: 'CARVE_CONFLICTS_PRESERVE', pos: conflict }; break; }
          steps.push(built.step);
          landing = { x, y, z };
        }
        if (fail) { addRejection('ramp', dir.name, fail.reason, fail); continue; }
        const choices = targetPos ? driftPathChoices(landing, targetPos, maxDrift, start, targetMode) : [[]];
        const built = validateAndBuild({ candidateShape: 'ramp', dirName: dir.name, descentSteps: steps, landing, targetPos, driftChoices: choices });
        if (built.ok) candidates.push(built.plan);
        else addRejection('ramp', dir.name, built.reason, built);
      }
    }
  }

  // Spiral candidates.  A 3x3 ring around a preserved 1x1 centre pillar; every
  // quarter-turn descends one block while the pillar stays solid.
  if ((requestedShape === 'auto' || requestedShape === 'spiral') && computedDepth > 0) {
    for (let startOffsetIndex = 0; startOffsetIndex < SPIRAL_RING.length; startOffsetIndex++) {
      const first = SPIRAL_RING[startOffsetIndex];
      const center = { x: start.x - first[0], z: start.z - first[1] };
      let steps = [];
      let landing = start;
      let fail = null;
      for (let k = 1; k <= computedDepth; k++) {
        const offset = SPIRAL_RING[(startOffsetIndex + k) % SPIRAL_RING.length];
        const x = center.x + offset[0];
        const y = start.y - k;
        const z = center.z + offset[1];
        const cells = [];
        for (let h = 0; h < safeHeadroom; h++) cells.push({ x, y: y + h, z });
        const built = appendColumnStep({ x, y, z }, cells, { kind: 'spiral' });
        if (!built.ok) { fail = built; break; }
        // The centre column must remain untouched by every carve.
        if (built.step.carve.some((p) => p.x === center.x && p.z === center.z) || built.step.clear.some((p) => p.x === center.x && p.z === center.z)) {
          fail = { reason: 'CENTER_PILLAR_CONFLICT' }; break;
        }
        const preserveSet = new Set(steps.flatMap((s) => s.preserve).map(keyOf));
        const conflict = built.step.carve.find((p) => preserveSet.has(keyOf(p)));
        if (conflict) { fail = { reason: 'CARVE_CONFLICTS_PRESERVE', pos: conflict }; break; }
        // Preserve the centre pillar explicitly at every tread layer.
        for (let h = 0; h < safeHeadroom; h++) built.step.preserve.push({ x: center.x, y: y + h, z: center.z });
        steps.push(built.step);
        landing = { x, y, z };
      }
      if (fail) { addRejection('spiral', null, fail.reason, fail); continue; }
      const choices = targetPos ? driftPathChoices(landing, targetPos, maxDrift, start, targetMode) : [[]];
      const built = validateAndBuild({ candidateShape: 'spiral', dirName: null, descentSteps: steps, landing, targetPos, driftChoices: choices });
      if (built.ok) candidates.push(built.plan);
      else addRejection('spiral', null, built.reason, built);
    }
  }

  return { ok: candidates.length > 0, candidates, rejections };
}

function driftPathChoices(landing, target, maxDrift, start = null, targetMode = 'adjacent') {
  const at = floorPos(landing);
  const tgt = floorPos(target);
  const neighbours = targetMode === 'stand' ? [{ ...tgt }] : [
    { x: tgt.x + 1, y: tgt.y, z: tgt.z },
    { x: tgt.x - 1, y: tgt.y, z: tgt.z },
    { x: tgt.x, y: tgt.y, z: tgt.z + 1 },
    { x: tgt.x, y: tgt.y, z: tgt.z - 1 },
  ];
  const choices = [];
  for (const end of neighbours) {
    if (Math.abs(end.y - at.y) > 0) continue; // same-level workface only
    const dx = end.x - at.x;
    const dz = end.z - at.z;
    if (Math.abs(dx) + Math.abs(dz) > maxDrift) continue;
    const make = (xFirst) => {
      const path = [];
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
      const p = make(xFirst);
      if (p) choices.push(p);
    }
  }
  // Prefer shorter drifts, then stable x-first ordering.
  choices.sort((a, b) => a.length - b.length);
  return choices;
}

function computeBounds(steps, start) {
  const all = [start, ...steps.flatMap((s) => [...s.clear, ...s.preserve])];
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
 * Plan and choose the best valid access route.  `entrance` may be a single
 * stand cell or `entrances` an array of candidates; the cheapest valid plan is
 * selected deterministically (ramps win ties over spirals).
 */
export function planAccessRoute(options = {}) {
  const opts = { ...DEFAULT_ROUTE_OPTIONS, ...options };
  const entrances = Array.isArray(options.entrances) && options.entrances.length
    ? options.entrances
    : [options.entrance];
  const results = [];
  let sample;
  for (const entrance of entrances) {
    if (!entrance) continue;
    const generated = generateRouteCandidates({ ...opts, entrance });
    sample ??= generated;
    for (const plan of generated.candidates || []) {
      const validation = validateRoutePlan(plan);
      if (!validation.ok) continue;
      const cost = plan.stats.carve + plan.stats.drift * 2 + plan.stats.treads * 0.5 + (plan.shape === 'spiral' ? 2 : 0);
      results.push({ plan, cost, summary: { shape: plan.shape, direction: plan.direction || null, cost, carve: plan.stats.carve, steps: plan.stats.steps, entrance: plan.entrance } });
    }
  }
  results.sort((a, b) => a.cost - b.cost || Number(a.plan.shape === 'spiral') - Number(b.plan.shape === 'spiral') || a.plan.entrance.x - b.plan.entrance.x || a.plan.entrance.z - b.plan.entrance.z);
  if (!results.length) {
    sample ??= generateRouteCandidates({ ...opts, entrance: entrances[0] || options.entrance });
    return { ok: false, reason: 'NO_SAFE_ROUTE', rejections: sample.rejections || [], candidates: [] };
  }
  // Strategy history only breaks ties among validated routes of comparable
  // cost. A pinned layout or an unsafe candidate never enters the choice.
  let chosen = results[0];
  let decision;
  if (opts.shape === 'auto' && typeof opts.chooseShape === 'function') {
    const comparable = results.filter((r) => r.cost <= chosen.cost * 1.25);
    decision = opts.chooseShape([...new Set(comparable.map((r) => r.plan.shape))]);
    chosen = comparable.find((r) => r.plan.shape === decision?.selected) || chosen;
  }
  return { ok: true, ...chosen.plan, selected: chosen.summary, alternatives: results.slice(0, 8).map((r) => r.summary),
    ...(decision && { strategyDecision: decision }) };
}

export { DIRS, SPIRAL_RING, keyOf as routeBlockKey };
