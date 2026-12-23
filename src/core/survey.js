import { clampInt } from './util.js';
import { AgentError, CODES } from './errors.js';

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

// Stop at a sighting; a structure is not a safe destination or permission to
// break it. Each segment reuses navigation safety, deadline and cancellation.
export async function survey(nav, task) {
  const { args } = task;
  const blocks = [args.blocks ?? args.block].flat().filter(b => typeof b === 'string' && b.trim());
  if (!blocks.length) throw new AgentError(CODES.INVALID_ARGS, 'Provide block ids to survey');
  const radius = clampInt(args.radius, 2, 160, 64);
  const distance = clampInt(args.distance, 1, 96, 48);
  const start = await nav._state();
  const yawDeg = resolveHeadingYaw(args.direction, args.yaw, start.yawDeg);
  const yawRad = yawDeg * Math.PI / 180;
  const origin = start.position;
  const goal = { x: origin.x - Math.sin(yawRad) * distance, z: origin.z + Math.cos(yawRad) * distance };
  const scans = [];
  let failures = 0;
  let lastProbe = null;
  let furthest = 0;
  let stagnant = 0;
  let reason = 'SEARCH_LIMIT';
  for (let leg = 0; leg < 24; leg++) {
    await nav._checkpoint(task);
    const state = await nav._state();
    const { danger } = await nav._safety(state);
    if (danger) return { ok: false, ...danger, scans };
    const p = state.position;
    const moved = !lastProbe || Math.hypot(p.x - lastProbe.x, p.z - lastProbe.z) >= 1;
    const found = moved ? await nav.backend.findBlocks({ blocks, radius, maxCount: 32 }) : { blocks: [] };
    if (found.ok === false || !Array.isArray(found.blocks)) return { ok: false, reason: 'SURVEY_UNAVAILABLE', scans };
    if (moved) {
      scans.push({ position: p, radius: found.radius ?? radius, coverage: found.coverage });
      lastProbe = { ...p };
    }
    const dx = goal.x - p.x, dz = goal.z - p.z;
    const remaining = Math.hypot(dx, dz);
    task.progress = { ...task.progress, scans, position: p, remaining };
    if (found.blocks.length) return { ok: true, hit: true, reason: 'FOUND', found: found.blocks, scans, position: p };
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
    const length = Math.min(remaining, Math.max(4, Math.min(12, radius / 2)));
    task.goal = { kind: 'xz', x: p.x + length * Math.cos(angle), z: p.z + length * Math.sin(angle), range: 1.6 };
    const result = await nav._runToGoal(task, task.goal, {
      allowBreak: false, allowPlace: false, timeoutMs: 10000, progressive: false,
    });
    if (!result.ok && !['NO_PATH','STUCK','TIMEOUT'].includes(result.reason)) {
      return { ...result, scans };
    }
    failures = result.ok ? 0 : failures + 1;
  }
  return { ok: false, reason, scans, position: scans.at(-1)?.position, found: [] };
}
