import { getBackendTraits } from '../backend-registry.js';
import { AgentError, CODES } from '../errors.js';
import { readBackendState } from '../util.js';
import {
  blockPosKey,
  eyeDistanceToBlock,
  normalizeBlockPos,
  playerOverlapsFootprint,
  rankStandCandidates,
} from '../placement-geometry.js';
import { blocksList } from './skill-data.js';

export async function sampleLocalBlockMap(backend, center, { radius = 3, yMin = -3, yMax = 3 } = {}) {
  if (typeof backend.blocksAt !== 'function') return null;
  const base = normalizeBlockPos(center);
  if (!base) return null;
  const positions = [];
  for (let dy = yMin; dy <= yMax; dy++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        positions.push({ x: base.x + dx, y: base.y + dy, z: base.z + dz });
      }
    }
  }
  const map = new Map();
  for (let i = 0; i < positions.length; i += 1024) {
    const res = await backend.blocksAt({ positions: positions.slice(i, i + 1024) }).catch(() => null);
    for (const block of blocksList(res)) {
      const key = blockPosKey(block);
      if (key) map.set(key, block);
    }
  }
  return map.size ? map : null;
}

export async function moveToNonOverlappingStand(skills, backend, pos, {
  footprint = null,
  reach = 4.0,
  timeoutMs = 15000,
  allowPlace = false,
  scaffoldMin = 0,
  scaffoldBudgetMs = 0,
} = {}) {
  const target = normalizeBlockPos(pos);
  const avoid = Array.isArray(footprint) && footprint.length
    ? footprint.map(normalizeBlockPos).filter(Boolean)
    : (target ? [target] : []);
  const stBefore = await readBackendState(backend);
  const blocksMap = await skills._sampleLocalBlockMap(backend, target, { radius: 3, yMin: -3, yMax: 3 });
  let candidates = rankStandCandidates(target, {
    footprint: avoid,
    currentPos: stBefore?.position || null,
    maxReach: reach,
    blocksMap,
  });
  if (!candidates.length && blocksMap) {
    candidates = rankStandCandidates(target, {
      footprint: avoid,
      currentPos: stBefore?.position || null,
      maxReach: reach,
      blocksMap: null,
    });
  }
  if (typeof backend.goto !== 'function') {
    throw new AgentError(CODES.ACTION_FAILED, `Player overlaps placement target at (${target.x},${target.y},${target.z}) and cannot reposition`, {
      reason: 'PLACEMENT_OVERLAPS_PLAYER',
      pos: target,
      footprint: avoid,
    });
  }
  const perCandidateTimeout = Math.min(Math.max(3000, timeoutMs), 8000);
  for (const cand of candidates.slice(0, 8)) {
    const go = await backend.goto({
      x: cand.x,
      y: cand.y,
      z: cand.z,
      goal: 'block',
      range: 0,
      avoidPositions: avoid,
      maxReach: reach,
      noFallback: true,
      timeoutMs: perCandidateTimeout,
      waitMs: perCandidateTimeout,
      allowBreak: false,
      allowPlace,
      allowParkour: false,
      allowSprint: false,
      scaffoldMin,
      scaffoldBudgetMs,
    }).catch(() => null);
    if (!go || go.ok === false || go.running) continue;
    let stAfter = await readBackendState(backend);
    let afterPos = stAfter?.position || null;
    if (afterPos && playerOverlapsFootprint(afterPos, avoid)) {
      // Player reached the non-overlapping integer cell but its 0.6-wide AABB
      // still grazes the target edge: nudge toward the center of `cand`.
      const inCandCell = Math.floor(afterPos.x) === cand.x && Math.floor(afterPos.z) === cand.z;
      if (inCandCell && typeof backend.look === 'function' && typeof backend.move === 'function') {
        await backend.look({ x: cand.x + 0.5, y: cand.y + 1.0, z: cand.z + 0.5 }).catch(() => {});
        await backend.move({ forward: 1, ticks: 4 }).catch(() => {});
        stAfter = await readBackendState(backend);
        afterPos = stAfter?.position || afterPos;
      }
    }
    if (!afterPos || (!playerOverlapsFootprint(afterPos, avoid) && eyeDistanceToBlock(afterPos, target) <= reach + 0.5)) {
      return { ok: true, alreadyInReach: false, repositioned: true, stand: cand, navTaskId: go.taskId };
    }
  }
  throw new AgentError(CODES.ACTION_FAILED, `Could not move to a non-overlapping standing position to place at (${target.x},${target.y},${target.z})`, {
    reason: 'PLACEMENT_OVERLAPS_PLAYER',
    pos: target,
    footprint: avoid,
  });
}

export async function approachBlock(skills, backend, pos, {
  reach = 3.6,
  timeoutMs = 45000,
  allowBreak = undefined,
  allowPlace = false,
  scaffoldMin = 0,
  scaffoldBudgetMs = 0,
  avoidPositions = [],
} = {}) {
  const st = await readBackendState(backend);
  const dangerHealth = getBackendTraits(backend).dangerHealth;
  if (typeof st?.health === 'number' && st.health <= dangerHealth && st.dead !== true) {
    throw new AgentError(CODES.ACTION_FAILED, `Refused to approach block at health ${st.health} (<= ${dangerHealth})`, {
      reason: 'DANGER_LOW_HEALTH',
      health: st.health,
      dangerHealth,
      pos,
    });
  }
  const avoid = Array.isArray(avoidPositions) ? avoidPositions.map(normalizeBlockPos).filter(Boolean) : [];
  const cur = st?.position;
  if (cur) {
    const d = eyeDistanceToBlock(cur, pos);
    const overlaps = avoid.length > 0 && playerOverlapsFootprint(cur, avoid);
    if (d <= reach && !overlaps) return { ok: true, alreadyInReach: true, distance: Math.round(d * 100) / 100 };
    if (overlaps) {
      return await skills._moveToNonOverlappingStand(backend, pos, {
        footprint: avoid,
        reach,
        timeoutMs,
        allowPlace,
        scaffoldMin,
        scaffoldBudgetMs,
      });
    }
  }
  // Interactions must approach through existing space. A failed approach is
  // safer than leaving scaffolding around a house or farming area.
  const go = await backend.goto({
    x: pos.x,
    y: pos.y,
    z: pos.z,
    range: Math.max(1, Math.floor(reach - 0.5)),
    timeoutMs,
    ...(allowBreak !== undefined ? { allowBreak } : avoid.length ? { allowBreak: false } : {}),
    allowPlace,
    scaffoldMin,
    scaffoldBudgetMs,
    ...(avoid.length ? { avoidPositions: avoid, maxReach: reach } : {}),
  });
  if (!go?.ok) {
    if (avoid.length) {
      return await skills._moveToNonOverlappingStand(backend, pos, {
        footprint: avoid,
        reach,
        timeoutMs,
        allowPlace,
        scaffoldMin,
        scaffoldBudgetMs,
      });
    }
    throw new AgentError(CODES.ACTION_FAILED, `Could not reach block at (${pos.x},${pos.y},${pos.z}): ${go?.error?.message || go?.error?.reason || 'navigation failed'}`, { pos, navResult: go });
  }
  if (avoid.length) {
    const stAfter = await readBackendState(backend);
    if (stAfter?.position && playerOverlapsFootprint(stAfter.position, avoid)) {
      return await skills._moveToNonOverlappingStand(backend, pos, {
        footprint: avoid,
        reach,
        timeoutMs,
        allowPlace,
        scaffoldMin,
        scaffoldBudgetMs,
      });
    }
  }
  return { ok: true, alreadyInReach: false, navTaskId: go.taskId };
}

/**
 * Execute a block interaction and, if the backend reports LINE_OF_SIGHT_BLOCKED,
 * step to a nearby unobstructed standing tile and retry once per reachable spot.
 * Covers chests, furnaces, crafting tables, beds, doors, and modded workstations uniformly.
 */
export async function withLineOfSightRetry(backend, pos, fn, { maxAttempts = 4, perCandidateTimeout = 6000 } = {}) {
  try {
    return await fn();
  } catch (firstError) {
    if (firstError?.details?.reason !== 'LINE_OF_SIGHT_BLOCKED' || typeof backend?.goto !== 'function') {
      throw firstError;
    }
    const target = normalizeBlockPos(pos);
    if (!target) throw firstError;
    const st = await readBackendState(backend).catch(() => null);
    const cur = st?.position || null;
    const curCell = cur ? { x: Math.floor(cur.x), y: Math.floor(cur.y), z: Math.floor(cur.z) } : null;
    const blocker = normalizeBlockPos(firstError?.details?.blocker);
    const rawCandidates = [];
    const offsets = [
      [1, 0], [-1, 0], [0, 1], [0, -1],
      [1, 1], [1, -1], [-1, 1], [-1, -1],
    ];
    for (const [dx, dz] of offsets) {
      const cx = target.x + dx;
      const cz = target.z + dz;
      if (blocker && cx === blocker.x && cz === blocker.z) continue;
      if (curCell && cx === curCell.x && cz === curCell.z && target.y === curCell.y) continue;
      const dist = cur ? Math.hypot(cx + 0.5 - cur.x, cz + 0.5 - cur.z) : 0;
      const cardinal = dx === 0 || dz === 0 ? 0 : 1;
      rawCandidates.push({ x: cx, y: target.y, z: cz, sortKey: cardinal * 100 + dist });
    }
    rawCandidates.sort((a, b) => a.sortKey - b.sortKey);
    let tried = 0;
    let lastError = firstError;
    for (const cand of rawCandidates) {
      if (tried >= maxAttempts) break;
      const go = await backend.goto({
        x: cand.x,
        y: cand.y,
        z: cand.z,
        range: 0,
        timeoutMs: perCandidateTimeout,
        waitMs: perCandidateTimeout,
        allowBreak: false,
        allowPlace: false,
        allowParkour: false,
        allowSprint: false,
      }).catch(() => null);
      if (!go || go.ok === false || go.running) continue;
      tried += 1;
      try {
        return await fn();
      } catch (retryError) {
        if (retryError?.details?.reason !== 'LINE_OF_SIGHT_BLOCKED') throw retryError;
        lastError = retryError;
      }
    }
    throw lastError;
  }
}
