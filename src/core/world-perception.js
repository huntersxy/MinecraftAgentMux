/** Small, deterministic world-shape checks shared by interaction skills. */

import { isAirBlockName, isHazardBlockName, isOpenableBlock } from './block-taxonomy.js';

const keyOf = (p) => {
  const src = p?.position || p;
  if (!src) return '';
  return `${Math.floor(Number(src.x))},${Math.floor(Number(src.y))},${Math.floor(Number(src.z))}`;
};

function isEmpty(block, { allowNonSolid = true } = {}) {
  if (!block) return false;
  if (block.missing || block.loaded === false) return false;
  if (isAirBlockName(block)) return true;
  // Liquids and contact hazards have empty bounding boxes in several
  // registries, but an entity cannot safely stand in them during an entrance
  // check.
  if (isHazardBlockName(block, { includeWater: true })) return false;
  return allowNonSolid && block.solid === false && !isOpenableBlock(block);
}

function isSupport(block) {
  if (!block || block.missing || block.loaded === false || block.solid !== true) return false;
  return !isHazardBlockName(block, { includeWater: true });
}

function normalizePosition(position) {
  if (!position || ![position.x, position.y, position.z].every((n) => Number.isFinite(Number(n)))) return null;
  return { x: Math.floor(Number(position.x)), y: Math.floor(Number(position.y)), z: Math.floor(Number(position.z)) };
}

/**
 * Check whether a coordinate describes an actual two-block-high standing
 * column. The helper is shared by waypoint preflight and structure audits so
 * an unloaded chunk is distinguishable from a real air block.
 */
export function analyzeStandingColumn({ position, blocks = [], maxDrop = 1, scanBelow = 6 } = {}) {
  const p = normalizePosition(position);
  if (!p) throw new TypeError('standing position x, y and z are required');
  const byPos = new Map((blocks || []).map((b) => [keyOf(b), b]));
  const missing = { x: p.x, y: p.y, z: p.z, name: 'unknown', isAir: false, solid: false, missing: true };
  const at = (x, y, z) => byPos.get(`${x},${y},${z}`) || missing;
  const feet = at(p.x, p.y, p.z);
  const head = at(p.x, p.y + 1, p.z);
  const parsedMaxDrop = Number(maxDrop);
  const effectiveMaxDrop = Number.isFinite(parsedMaxDrop) ? Math.max(0, Math.floor(parsedMaxDrop)) : 1;
  const parsedScanBelow = Number(scanBelow);
  const effectiveScanBelow = Number.isFinite(parsedScanBelow) && parsedScanBelow >= 1 ? Math.floor(parsedScanBelow) : 6;
  const supports = [];
  let missingBeforeSupport = false;
  for (let offset = 1; offset <= effectiveScanBelow; offset++) {
    const block = at(p.x, p.y - offset, p.z);
    if (block?.missing || block?.loaded === false) {
      if (!supports.length) missingBeforeSupport = true;
      continue;
    }
    if (isSupport(block)) supports.push({ y: p.y - offset, name: block.name, offset });
  }
  const nearestSupport = supports[0] || null;
  const verticalGap = nearestSupport ? nearestSupport.offset - 1 : null;
  const hasMissing = Boolean(feet?.missing || feet?.loaded === false || head?.missing || head?.loaded === false || (!nearestSupport && missingBeforeSupport));
  let reason = null;
  if (hasMissing) reason = 'TARGET_CHUNK_NOT_LOADED';
  else if (!isEmpty(feet) || !isEmpty(head)) reason = 'STANDING_COLUMN_OCCUPIED';
  else if (!nearestSupport) reason = 'NO_SUPPORT_BLOCK';
  else if (verticalGap > effectiveMaxDrop) reason = 'STANDING_GAP_TOO_HIGH';
  return {
    ok: !reason,
    position: p,
    feet: { name: feet.name || null, solid: feet.solid ?? null, isAir: !!feet.isAir },
    head: { name: head.name || null, solid: head.solid ?? null, isAir: !!head.isAir },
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
export function analyzeEntrance({ door, blocks = [], maxStep = 1 } = {}) {
  if (!door || ![door.x, door.y, door.z].every((n) => Number.isFinite(Number(n)))) {
    throw new TypeError('door x, y and z are required');
  }
  const d = { x: Math.floor(Number(door.x)), y: Math.floor(Number(door.y)), z: Math.floor(Number(door.z)) };
  const byPos = new Map((blocks || []).map((b) => [keyOf(b), b]));
  const at = (x, y, z) => byPos.get(`${x},${y},${z}`) || { x, y, z, name: 'unknown', isAir: false, solid: false, missing: true };
  const doorLower = at(d.x, d.y, d.z);
  const doorUpper = at(d.x, d.y + 1, d.z);
  const directions = [
    { name: 'north', dx: 0, dz: -1 },
    { name: 'south', dx: 0, dz: 1 },
    { name: 'west', dx: -1, dz: 0 },
    { name: 'east', dx: 1, dz: 0 },
  ];
  const sides = directions.map((dir) => {
    const x = d.x + dir.dx;
    const z = d.z + dir.dz;
    const candidates = [];
    for (let y = d.y - 4; y <= d.y + 3; y++) {
      const feet = at(x, y, z);
      const head = at(x, y + 1, z);
      const support = at(x, y - 1, z);
      if (isEmpty(feet) && isEmpty(head) && isSupport(support)) {
        candidates.push({ feetY: y, feet: feet.name, head: head.name, support: support.name });
      }
    }
    candidates.sort((a, b) => Math.abs(a.feetY - d.y) - Math.abs(b.feetY - d.y));
    const standing = candidates[0] || null;
    return { ...dir, position: { x, z }, standing, candidates };
  });

  const doorName = String(doorLower.name || '');
  const isDoor = /_door$/.test(doorName) || /_door$/.test(String(doorUpper.name || ''));
  const doorFacing = String(doorLower.properties?.facing || doorUpper.properties?.facing || '').toLowerCase() || null;
  const passageNames = doorFacing === 'north' || doorFacing === 'south'
    ? new Set(['north', 'south'])
    : doorFacing === 'east' || doorFacing === 'west'
      ? new Set(['east', 'west'])
      : null;
  const passageSides = passageNames ? sides.filter((side) => passageNames.has(side.name)) : sides;
  const passageUsable = passageSides.filter((side) => side.standing);
  const passageLevels = passageUsable.map((side) => side.standing.feetY);
  const passageLow = passageLevels.length ? Math.min(...passageLevels) : null;
  const passageHigh = passageLevels.length ? Math.max(...passageLevels) : null;
  const passageLevelGap = passageLow === null || passageHigh === null ? null : passageHigh - passageLow;
  const passageRequiredSteps = passageLevelGap === null ? null : Math.max(0, passageLevelGap - maxStep);
  // A closed door is an intentional passage block. Its open/closed property is
  // not included in the compact blocks_at response, so report that it must be
  // opened instead of misclassifying a valid doorway as solid construction.
  const verticalClearance = isDoor || (isEmpty(doorLower, { allowNonSolid: false }) && isEmpty(doorUpper, { allowNonSolid: false }));
  const missingData = doorLower.missing || doorUpper.missing || doorLower.loaded === false || doorUpper.loaded === false;

  let reason = null;
  if (doorLower.missing || doorUpper.missing) reason = 'ENTRANCE_BLOCK_DATA_MISSING';
  else if (!isDoor) reason = 'DOOR_BLOCK_NOT_FOUND';
  else if (!passageUsable.length || passageUsable.length < 2) reason = 'ONE_SIDE_NOT_WALKABLE';
  else if (!verticalClearance) reason = 'DOORWAY_OCCUPIED_OR_UNKNOWN';
  else if (passageLevelGap > maxStep) reason = 'LEVEL_GAP_TOO_HIGH';

  return {
    ok: !reason,
    door: d,
    doorBlocks: { lower: doorLower.name, upper: doorUpper.name },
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
      ? `Add ${passageRequiredSteps} step block(s) on the lower side before attempting to enter.`
      : reason === 'DOORWAY_OCCUPIED_OR_UNKNOWN'
        ? 'Open or clear both door blocks, then re-scan the entrance.'
        : reason === 'ONE_SIDE_NOT_WALKABLE'
          ? 'Clear a two-block-high standing column on both sides of the doorway.'
          : null,
  };
}

