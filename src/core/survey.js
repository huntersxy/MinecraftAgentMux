import { clampInt } from './util.js';
import { AgentError, CODES } from './errors.js';
import { isWaterVehicleName } from './nav-guard.js';

export const COMPASS_DIRECTIONS = [
  'south', 'south-southwest', 'southwest', 'west-southwest',
  'west', 'west-northwest', 'northwest', 'north-northwest',
  'north', 'north-northeast', 'northeast', 'east-northeast',
  'east', 'east-southeast', 'southeast', 'south-southeast',
];

const COMPASS_YAW = Object.fromEntries(
  COMPASS_DIRECTIONS.map((name, sector) => [name, (sector > 8 ? sector - 16 : sector) * 22.5]),
);

const DIRECTION_ALIASES = {
  s: 'south', ssw: 'south-southwest', sw: 'southwest', wsw: 'west-southwest',
  w: 'west', wnw: 'west-northwest', nw: 'northwest', nnw: 'north-northwest',
  n: 'north', nne: 'north-northeast', ne: 'northeast', ene: 'east-northeast',
  e: 'east', ese: 'east-southeast', se: 'southeast', sse: 'south-southeast',
};

const EIGHT_WINDS = ['south', 'southwest', 'west', 'northwest', 'north', 'northeast', 'east', 'southeast'];

export function headingNameForYaw(yawDeg = 0) {
  const sector = (((Math.round(Number(yawDeg || 0) / 22.5)) % 16) + 16) % 16;
  return COMPASS_DIRECTIONS[sector];
}

/** Resolve a Minecraft yaw (0=south, 90=west, 180=north, -90=east) from a
 * 16-wind direction name, explicit numeric yaw, or fallback yaw. */
export function resolveHeadingYaw(direction, yaw, fallbackYawDeg = 0) {
  if (yaw !== undefined && yaw !== null && yaw !== '' && Number.isFinite(Number(yaw))) {
    return Number(yaw);
  }
  if (typeof direction === 'string' && direction.trim()) {
    const normalized = direction.trim().toLowerCase().replace(/[_\s]+/g, '-');
    const canonical = DIRECTION_ALIASES[normalized] || normalized;
    if (canonical in COMPASS_YAW) return COMPASS_YAW[canonical];
  }
  return Number(fallbackYawDeg || 0);
}

function angularDiffDeg(a, b) {
  let diff = ((a - b) % 360 + 540) % 360 - 180;
  return Math.abs(diff);
}

/** Rank 8 compass headings by how many unvisited 32x32 sectors lie along them. */
export function chooseUnvisitedHeading(origin, distance, sectors = [], fallbackYawDeg = 0, { sectorSize = 32 } = {}) {
  const visited = new Set(
    (sectors || [])
      .filter((s) => Number.isInteger(s?.sx) && Number.isInteger(s?.sz))
      .map((s) => `${s.sectorSize || sectorSize}:${s.sx},${s.sz}`),
  );
  const probes = [0.4, 0.75, 1.0].map((f) => Math.max(sectorSize * 0.5, distance * f));
  const ranked = EIGHT_WINDS.map((name) => {
    const yaw = COMPASS_YAW[name];
    const rad = yaw * Math.PI / 180;
    let hits = 0;
    for (const step of probes) {
      const x = origin.x - Math.sin(rad) * step;
      const z = origin.z + Math.cos(rad) * step;
      const key = `${sectorSize}:${Math.floor(x / sectorSize)},${Math.floor(z / sectorSize)}`;
      if (visited.has(key)) hits++;
    }
    return { name, yaw, hits, align: angularDiffDeg(yaw, fallbackYawDeg) };
  }).sort((a, b) => a.hits - b.hits || a.align - b.align);
  return {
    direction: ranked[0].name,
    yaw: ranked[0].yaw,
    suggestedNextDirections: ranked.filter((r) => r.hits === ranked[0].hits).slice(0, 3).map((r) => r.name),
  };
}

function recordSector(nav, pos, radius) {
  try {
    const scope = typeof nav._routeScope === 'function' ? nav._routeScope() : undefined;
    nav.worldMemory?.recordSurveySector?.({ scope, pos, radius });
  } catch { /* non-fatal */ }
}

function readSectors(nav) {
  try {
    const scope = typeof nav._routeScope === 'function' ? nav._routeScope() : undefined;
    return nav.worldMemory?.listSurveySectors?.({ scope, limit: 256 }) || [];
  } catch {
    return [];
  }
}

async function advanceBoatLeg(nav, task, angleRad, currentPos) {
  // angleRad is standard atan2(dz, dx); convert to Minecraft yaw (0=south, 90=west)
  const yawDeg = Math.atan2(-Math.cos(angleRad), Math.sin(angleRad)) * 180 / Math.PI;
  await nav._control(task, 'look', { yaw: yawDeg, pitch: 0 });
  const moved = await nav._control(task, 'move', {
    signal: task._abort?.signal,
    forward: 1,
    allowWater: true,
    durationMs: 1400,
  });
  if (moved?.ok === false) return { ok: false, reason: moved.reason || 'STUCK', state: moved.state || null };
  const after = moved?.state?.position ? moved.state : await nav._state();
  const dist = Math.hypot((after.position?.x ?? currentPos.x) - currentPos.x, (after.position?.z ?? currentPos.z) - currentPos.z);
  if (dist < 0.75) return { ok: false, reason: 'STUCK', state: after };
  return { ok: true, state: after };
}

// Stop at a sighting; a structure is not a safe destination or permission to
// break it. Each segment reuses navigation safety, deadline and cancellation.
export async function survey(nav, task) {
  const { args } = task;
  const blocks = [args.blocks ?? args.block].flat().filter(b => typeof b === 'string' && b.trim());
  if (!blocks.length) throw new AgentError(CODES.INVALID_ARGS, 'Provide block ids to survey');
  const radius = clampInt(args.radius, 2, 160, 64);
  const distance = clampInt(args.distance, 1, 96, 48);
  const start = await nav._state();
  const origin = start.position;
  const explicitHeading = Boolean((typeof args.direction === 'string' && args.direction.trim()) || (args.yaw !== undefined && args.yaw !== null && args.yaw !== ''));
  const sectorsBefore = readSectors(nav);
  let yawDeg;
  if (explicitHeading || args.avoidVisited === false) {
    yawDeg = resolveHeadingYaw(args.direction, args.yaw, start.yawDeg);
  } else {
    yawDeg = chooseUnvisitedHeading(origin, distance, sectorsBefore, start.yawDeg).yaw;
  }
  const heading = headingNameForYaw(yawDeg);
  const yawRad = yawDeg * Math.PI / 180;
  const goal = { x: origin.x - Math.sin(yawRad) * distance, z: origin.z + Math.cos(yawRad) * distance };
  const scans = [];
  let failures = 0;
  let lastProbe = null;
  let furthest = 0;
  let stagnant = 0;
  let reason = 'SEARCH_LIMIT';
  let mode = isWaterVehicleName(start.vehicle?.name || start.vehicle?.type) ? 'boat' : 'foot';
  for (let leg = 0; leg < 24; leg++) {
    await nav._checkpoint(task);
    const state = await nav._state();
    const { danger } = await nav._safety(state);
    if (danger) return { ok: false, ...danger, heading, mode, scans };
    const p = state.position;
    const inBoat = isWaterVehicleName(state.vehicle?.name || state.vehicle?.type);
    mode = inBoat ? 'boat' : 'foot';
    const moved = !lastProbe || Math.hypot(p.x - lastProbe.x, p.z - lastProbe.z) >= 1;
    const found = moved ? await nav.backend.findBlocks({ blocks, radius, maxCount: 32 }) : { blocks: [] };
    if (found.ok === false || !Array.isArray(found.blocks)) return { ok: false, reason: 'SURVEY_UNAVAILABLE', heading, mode, scans };
    if (moved) {
      scans.push({ position: p, radius: found.radius ?? radius, coverage: found.coverage });
      recordSector(nav, p, found.radius ?? radius);
      lastProbe = { ...p };
    }
    const dx = goal.x - p.x, dz = goal.z - p.z;
    const remaining = Math.hypot(dx, dz);
    task.progress = { ...task.progress, scans, position: p, remaining, heading, mode };
    if (found.blocks.length) {
      return { ok: true, hit: true, reason: 'FOUND', heading, mode, found: found.blocks, scans, position: p };
    }
    if (leg === 23) break;
    if (remaining < 3) { reason = 'NOT_FOUND'; break; }
    const nightStop = args.allowNight !== true && state.time?.isDay === false;
    const lowFood = typeof state.food === 'number' && state.food <= 6;
    if (nightStop || lowFood) {
      reason = nightStop ? 'NIGHTFALL' : 'LOW_FOOD';
      break;
    }
    if (distance - remaining > furthest + 1) { furthest = distance - remaining; stagnant = 0; }
    else if (++stagnant > 8) break;
    const turn = [0, 35, -35, 65, -65, 90, -90][failures];
    if (turn === undefined) { reason = 'NO_SAFE_ROUTE'; break; }
    const angle = Math.atan2(dz, dx) + turn * Math.PI / 180;
    let result;
    if (inBoat && typeof nav._control === 'function') {
      result = await advanceBoatLeg(nav, task, angle, p);
    } else {
      const length = Math.min(remaining, Math.max(4, Math.min(12, radius / 2)));
      task.goal = { kind: 'xz', x: p.x + length * Math.cos(angle), z: p.z + length * Math.sin(angle), range: 1.6 };
      result = await nav._runToGoal(task, task.goal, {
        allowBreak: false, allowPlace: false, timeoutMs: 10000, progressive: false,
      });
    }
    if (!result.ok && !['NO_PATH','STUCK','TIMEOUT'].includes(result.reason)) {
      return { ...result, heading, mode, scans };
    }
    failures = result.ok ? 0 : failures + 1;
  }
  const endPos = scans.at(-1)?.position || origin;
  const { suggestedNextDirections } = chooseUnvisitedHeading(endPos, distance, readSectors(nav), yawDeg);
  return { ok: false, reason, heading, mode, scans, position: endPos, found: [], suggestedNextDirections };
}
