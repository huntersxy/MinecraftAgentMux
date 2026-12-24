/**
 * Backend-neutral executor for structured route plans.
 *
 * Adapters provide fresh block reads, a scheduled single-block dig primitive and
 * a no-dig/no-place walk primitive.  This module owns ordering, supports,
 * cancellation checkpoints and the guarantee that a failed/cancelled build
 * leaves the bot on the last completed tread of a still-open return route.
 */
import { classifyRouteBlock } from './route-planner.js';

const keyOf = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const floorPos = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
const same = (a, b) => !!a && !!b && Math.floor(a.x) === Math.floor(b.x) && Math.floor(a.y) === Math.floor(b.y) && Math.floor(a.z) === Math.floor(b.z);

async function readMap(adapter, positions) {
  if (!positions.length) return new Map();
  const dedup = [...new Map(positions.map((p) => [keyOf(p), floorPos(p)])).values()];
  const rows = await adapter.readBlocks(dedup);
  const map = new Map();
  for (const row of rows || []) {
    if (!row) continue;
    const p = floorPos(row);
    const c = row.kind ? row : { ...row, ...classifyRouteBlock(row) };
    map.set(keyOf(p), { ...c, ...p });
  }
  return map;
}

function isClearCell(cell) {
  return !!cell && (cell.isAir === true || ['air', 'passable'].includes(cell.kind));
}

function isSupportCell(cell) {
  return !!cell && cell.kind === 'solid' && !cell.isAir;
}

export async function verifyRouteOpen({ plan, adapter } = {}) {
  if (!plan?.steps?.length) return { ok: false, reason: 'EMPTY_ROUTE' };
  const clears = [];
  const floors = [];
  const floorKeys = new Set();
  for (const step of plan.steps) {
    for (const c of step.clear || []) clears.push(c);
    const columns = new Map();
    for (const c of step.clear || []) {
      const ck = `${c.x},${c.z}`;
      columns.set(ck, Math.min(columns.get(ck) ?? c.y, c.y));
    }
    for (const [ck, y] of columns) {
      const [x, z] = ck.split(',').map(Number);
      const f = { x, y: y - 1, z };
      if (!floorKeys.has(keyOf(f))) { floors.push(f); floorKeys.add(keyOf(f)); }
    }
  }
  // Only need one sample per unique cell; headroom and floor must still match.
  const map = await readMap(adapter, [...clears, ...floors]);
  for (const c of clears) {
    const live = map.get(keyOf(c));
    if (!isClearCell(live)) return { ok: false, reason: 'ROUTE_BLOCKED', pos: c, block: live?.name || null };
  }
  for (const c of floors) {
    const live = map.get(keyOf(c));
    if (!isSupportCell(live)) return { ok: false, reason: 'ROUTE_FLOOR_MISSING', pos: c, block: live?.name || null };
  }
  return { ok: true };
}

export async function followOpenRoute({ plan, adapter, task = null, onEvent = null } = {}) {
  if (!plan?.steps?.length) return { ok: true, walked: 0 };
  const checked = await verifyRouteOpen({ plan, adapter });
  if (!checked.ok) return { ...checked, walked: 0 };
  let stand;
  try { stand = floorPos(await adapter.getStand()); } catch { stand = null; }
  if (!same(stand, plan.entrance)) {
    const res = await adapter.walkTo(plan.entrance, { task, reason: 'route-entrance', allowBreak: false, allowPlace: false });
    if (!res?.ok) return { ok: false, reason: 'ENTRANCE_UNREACHABLE', stopper: res };
  }
  let walked = 0;
  for (const step of plan.steps) {
    if (await adapter.isCancelled?.()) return { ok: false, reason: 'CANCELLED', walked, exitOpen: true };
    const res = await adapter.walkTo(step.stand, { task, reason: 'follow-route', allowBreak: false, allowPlace: false });
    if (!res?.ok) return { ok: false, reason: 'ROUTE_WALK_FAILED', walked, stopper: res, exitOpen: true };
    walked++;
    onEvent?.('route_walk', `followed route tread ${walked}/${plan.steps.length}`, { step: walked, stand: step.stand });
  }
  const endStand = floorPos(await adapter.getStand());
  return { ok: true, walked, exitOpen: true, stand: endStand };
}

/**
 * Execute a route plan from step `startStep` (default 0).  Every tread is
 * carved only from the already-reached previous stand, verified, walked, and
 * checkpointed.  Returned failure objects always report `exitOpen: true`
 * because the bot is never advanced beyond a verified tread.
 */
export async function executeRoutePlan({
  plan,
  adapter,
  task = null,
  memory = null,
  scope = null,
  startStep = 0,
  onProgress = null,
  onEvent = null,
} = {}) {
  if (!plan?.steps?.length) return { ok: false, reason: 'EMPTY_ROUTE', completed: 0, exitOpen: true };
  const routeId = plan.id || null;
  let completed = Math.max(0, Math.min(plan.steps.length, Math.floor(Number(startStep) || 0)));
  let lastCheckpoint = completed;
  let lastSaved = Date.now();
  let persisted = plan.purpose !== 'mine_access' || completed > 0;
  const checkpoint = (status = null, force = false) => {
    if (!memory || !scope || !routeId) return;
    if (!persisted) {
      if (!completed) return;
      memory.rememberRoute?.({ scope, route: { ...plan, completedSteps: completed, status: status || 'partial' } });
      persisted = true;
      lastSaved = Date.now();
      lastCheckpoint = completed;
      return;
    }
    if (!force && Math.abs(completed - lastCheckpoint) < 4 && Date.now() - lastSaved < 1000) return;
    lastSaved = Date.now();
    lastCheckpoint = completed;
    memory.updateRouteProgress({
      scope,
      id: routeId,
      patch: {
        completedSteps: completed,
        ...(status ? { status } : {}),
        updatedAt: new Date().toISOString(),
      },
    });
  };
  const cancelled = async () => Boolean(await adapter.isCancelled?.(task));
  const fail = (reason, extra = {}) => {
    checkpoint(completed > 0 ? 'partial' : 'planned', true);
    return { ok: false, reason, completed, exitOpen: true, routeId, ...extra };
  };

  if (completed >= plan.steps.length) {
    checkpoint('complete', true);
    return { ok: true, completed, stepsBuilt: 0, exitOpen: true, routeId, plan };
  }

  // Verify the return segment up to the current checkpoint is physically open
  // before extending it.  On a fresh build only the entrance exists.
  let stand = null;
  try { stand = floorPos(await adapter.getStand()); } catch { stand = null; }
  const previousStand = completed > 0 ? plan.steps[completed - 1].stand : plan.entrance;
  if (!same(stand, previousStand)) {
    if (completed > 0) {
      const prefix = { ...plan, steps: plan.steps.slice(0, completed) };
      const check = await verifyRouteOpen({ plan: prefix, adapter });
      if (!check.ok) return fail(check.reason, check);
      const leave = await adapter.walkTo(plan.steps[completed - 1].stand, { task, reason: 'route-resume', allowBreak: false, allowPlace: false });
      if (!leave?.ok) return fail('RESUME_STAND_UNREACHABLE', { stopper: leave });
    } else {
      const leave = await adapter.walkTo(plan.entrance, { task, reason: 'route-entrance', allowBreak: false, allowPlace: false });
      if (!leave?.ok) return fail('ENTRANCE_UNREACHABLE', { stopper: leave });
    }
  }

  const builtThisRun = [];
  for (let index = completed; index < plan.steps.length; index++) {
    if (await cancelled()) return fail('CANCELLED', { cancelled: true });
    const step = plan.steps[index];
    const prevStand = index === 0 ? plan.entrance : plan.steps[index - 1].stand;
    let liveStand = null;
    try { liveStand = floorPos(await adapter.getStand()); } catch { liveStand = null; }
    if (!same(liveStand, prevStand)) {
      const go = await adapter.walkTo(prevStand, { task, reason: 'return-to-tread', allowBreak: false, allowPlace: false });
      if (!go?.ok) return fail('PREVIOUS_TREAD_UNREACHABLE', { stopper: go, stepIndex: index });
    }

    // Re-read carved cells plus their planned floors and headroom right before
    // touching anything.  Any unexpected block/fluid/structure aborts safely.
    const carveCells = (step.carve || []).map(c => ({ ...floorPos(c), expectedName: c.expectedName })).sort((a, b) => b.y - a.y || a.x - b.x || a.z - b.z);
    const clearCells = (step.clear || []).map(floorPos);
    const columns = new Map();
    for (const c of clearCells) {
      const ck = `${c.x},${c.z}`;
      columns.set(ck, Math.min(columns.get(ck) ?? c.y, c.y));
    }
    const supportCells = [...columns.entries()].map(([ck, y]) => {
      const [x, z] = ck.split(',').map(Number);
      return { x, y: y - 1, z };
    });
    const beforeMap = await readMap(adapter, [...carveCells, ...clearCells, ...supportCells]);
    for (const cell of carveCells) {
      const live = beforeMap.get(keyOf(cell));
      if (!live || live.kind === 'unknown') return fail('ROUTE_BLOCK_UNKNOWN', { stepIndex: index, pos: cell });
      if (isClearCell(live)) continue;
      if (live.kind !== 'solid' || (cell.expectedName && live.name !== cell.expectedName)) {
        return fail('ROUTE_BLOCK_CHANGED', { stepIndex: index, pos: cell, expected: cell.expectedName || 'solid', actual: live.name, kind: live.kind });
      }
    }
    for (const cell of supportCells) {
      const live = beforeMap.get(keyOf(cell));
      if (!isSupportCell(live)) return fail('MISSING_FLOOR_SUPPORT', { stepIndex: index, pos: cell, block: live?.name || null, kind: live?.kind || 'unknown' });
    }

    // Carve top-down so falling/suffocating debris cannot trap the bot.
    for (const cell of carveCells) {
      if (await cancelled()) return fail('CANCELLED', { cancelled: true, stepIndex: index });
      const liveRow = (await readMap(adapter, [cell])).get(keyOf(cell));
      if (isClearCell(liveRow)) continue;
      if (!liveRow || liveRow.kind !== 'solid' || (cell.expectedName && liveRow.name !== cell.expectedName)) {
        return fail('ROUTE_BLOCK_CHANGED', { stepIndex: index, pos: cell, expected: cell.expectedName || 'solid', actual: liveRow?.name || null });
      }
      const dig = await adapter.dig({ ...cell, expectedName: cell.expectedName || liveRow.name }, { task, stepIndex: index, expectedName: cell.expectedName || liveRow.name, routeId });
      if (!dig?.ok) return fail('ROUTE_DIG_FAILED', { stepIndex: index, pos: cell, details: dig });
      builtThisRun.push({ ...cell, block: dig.blockBefore || dig.block || liveRow.name });
    }

    // Verify the freshly opened headroom and untouched support columns before
    // stepping onto the new tread.
    const afterMap = await readMap(adapter, [...clearCells, ...supportCells]);
    for (const cell of clearCells) {
      const live = afterMap.get(keyOf(cell));
      if (!isClearCell(live)) return fail('TREAD_NOT_CLEAR', { stepIndex: index, pos: cell, block: live?.name || null });
    }
    for (const cell of supportCells) {
      const live = afterMap.get(keyOf(cell));
      if (!isSupportCell(live)) return fail('TREAD_SUPPORT_LOST', { stepIndex: index, pos: cell, block: live?.name || null });
    }
    if (await cancelled()) return fail('CANCELLED', { cancelled: true, stepIndex: index });
    const walk = await adapter.walkTo(step.stand, { task, stepIndex: index, reason: 'next-tread', allowBreak: false, allowPlace: false });
    if (!walk?.ok) return fail('TREAD_STEP_FAILED', { stepIndex: index, stand: step.stand, stopper: walk });
    const reached = floorPos(await adapter.getStand());
    if (!same(reached, step.stand)) return fail('TREAD_NOT_REACHED', { stepIndex: index, expected: step.stand, actual: reached });
    completed = index + 1;
    checkpoint();
    onProgress?.({ completed, total: plan.steps.length, step, routeId });
    onEvent?.('route_tread', `built route tread ${completed}/${plan.steps.length} (${plan.shape})`, { completed, total: plan.steps.length, stand: step.stand, shape: plan.shape, routeId });
  }

  checkpoint('complete', true);
  return {
    ok: true,
    completed,
    stepsBuilt: completed - Math.min(startStep, completed),
    exitOpen: true,
    routeId,
    builtCells: builtThisRun,
    exit: plan.exit,
  };
}
