/**
 * Workstation placement migrated from the legacy workstation skill.
 *
 * Order of preference: a remembered nearby station that still exists, a
 * world-scanned station from `findBlocks`, then a supported free cell on a
 * small ring around the player (soft obstructions are dug, hazards/openables
 * and player-overlapping cells are skipped). Every port call receives the
 * ActionContext and a verified placement is recorded in memory.
 */
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  isHazardBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isSolidSupportBlock,
  normalizeItemName,
} from '../knowledge/index.ts';
import { readField } from './guards.ts';
import { posKey } from './blueprint.ts';
import { placementFootprint, playerOverlapsFootprint } from './placement-geometry.ts';
import type { BuildingDeps, BuildScopeRef } from './ports.ts';
import {
  blockNameText,
  errorMessageOf,
  firstFoundBlock,
  isBlockLoaded,
  normalizeBuildError,
  readBlockAt,
  readBlocksAt,
  readMemoryPlacements,
  readState,
  readStateBlockPosition,
  readStatePosition,
} from './runtime.ts';
import type { Vec3 } from './types.ts';

export interface WorkstationPlacementOptions {
  readonly reuseRadius?: number | undefined;
}

export interface WorkstationPlacementResult extends Record<string, unknown> {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly reused?: boolean | undefined;
  readonly source?: 'memory' | 'world' | undefined;
}

interface RingCandidate extends Vec3 {
  readonly distance: number;
}

async function rememberStation(
  deps: BuildingDeps,
  scope: BuildScopeRef,
  name: string,
  pos: Vec3,
  ctx: ActionContext,
): Promise<void> {
  const memory = deps.memory;
  if (!memory?.rememberPlacement) return;
  try {
    await memory.rememberPlacement({
      scope,
      blockName: name,
      pos: { x: pos.x, y: pos.y, z: pos.z },
      kind: 'station',
    }, ctx);
  } catch (error) {
    deps.logger?.debug('building: workstation memory registration failed', {
      message: errorMessageOf(error),
    });
  }
}

async function reuseRememberedStation(
  deps: BuildingDeps,
  scope: BuildScopeRef,
  name: string,
  base: Vec3,
  reuseRadius: number,
  ctx: ActionContext,
): Promise<WorkstationPlacementResult | null> {
  const memory = deps.memory;
  if (!memory?.findPlacements) return null;
  let raw: unknown = null;
  try {
    raw = await memory.findPlacements({
      scope,
      names: [name],
      near: base,
      maxDistance: reuseRadius,
    }, ctx);
  } catch (error) {
    deps.logger?.debug('building: remembered placements lookup failed', {
      message: errorMessageOf(error),
    });
    return null;
  }
  const remembered = readMemoryPlacements(raw);
  if (remembered.length === 0) return null;
  const positions = remembered.map((entry) => entry.pos);
  let actualMap: ReadonlyMap<string, unknown> | null = null;
  try {
    actualMap = await readBlocksAt(deps.backend, positions, ctx);
  } catch (error) {
    deps.logger?.debug('building: remembered placement verification failed', {
      message: errorMessageOf(error),
    });
  }
  for (const entry of remembered) {
    const actual = actualMap?.get(posKey(entry.pos)) ?? null;
    if (actual && isBlockLoaded(actual)) {
      if (normalizeItemName(blockNameText(actual)) === name) {
        return {
          x: entry.pos.x,
          y: entry.pos.y,
          z: entry.pos.z,
          name,
          reused: true,
          source: 'memory',
        };
      }
      if (memory.forgetPlacementAt) {
        try {
          await memory.forgetPlacementAt({ scope, pos: entry.pos, blockName: name }, ctx);
        } catch (error) {
          deps.logger?.debug('building: stale placement cleanup failed', {
            message: errorMessageOf(error),
          });
        }
      }
    } else {
      // Unloaded/absent memory entries were trusted by the legacy flow so a
      // remote but remembered station is reused without walking into it.
      return {
        x: entry.pos.x,
        y: entry.pos.y,
        z: entry.pos.z,
        name,
        reused: true,
        source: 'memory',
      };
    }
  }
  return null;
}

async function findWorldStation(
  deps: BuildingDeps,
  scope: BuildScopeRef,
  name: string,
  reuseRadius: number,
  ctx: ActionContext,
): Promise<WorkstationPlacementResult | null> {
  if (!deps.backend.findBlocks) return null;
  let raw: unknown = null;
  try {
    raw = await deps.backend.findBlocks({
      blocks: [name],
      radius: reuseRadius,
      maxCount: 4,
    }, ctx);
  } catch (error) {
    deps.logger?.debug('building: world station scan failed', {
      message: errorMessageOf(error),
    });
    return null;
  }
  const found = firstFoundBlock(raw);
  if (!found) return null;
  await rememberStation(deps, scope, name, found, ctx);
  return { x: found.x, y: found.y, z: found.z, name, reused: true, source: 'world' };
}

function ringCandidates(base: Vec3): RingCandidate[] {
  const candidates: RingCandidate[] = [];
  for (let radius = 1; radius <= 4; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
        for (const dy of [-1, 0, 1]) {
          candidates.push({
            x: base.x + dx,
            y: base.y + dy,
            z: base.z + dz,
            distance: radius + Math.abs(dy) * 0.25,
          });
        }
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates;
}

async function placeWorkstationImpl(
  deps: BuildingDeps,
  rawName: unknown,
  options: WorkstationPlacementOptions | undefined,
  ctx: ActionContext,
): Promise<WorkstationPlacementResult> {
  if (ctx.signal?.aborted) {
    throw new AgentError(CODES.CANCELLED, 'Workstation placement was cancelled');
  }
  const normName = normalizeItemName(rawName);
  if (!normName) {
    throw new AgentError(CODES.INVALID_ARGS, 'placeWorkstation requires a workstation block name');
  }
  const state = await readState(deps.backend, ctx);
  const base = readStateBlockPosition(state);
  if (!base) {
    throw new AgentError(CODES.ACTION_FAILED, `Cannot place ${normName}: player position unknown`);
  }
  const scope: BuildScopeRef = {
    serverKey: ctx.identity.serverKey,
    dimension: ctx.identity.dimension,
    ...(ctx.identity.worldId !== undefined ? { worldId: ctx.identity.worldId } : {}),
  };
  const reuseRadius = options?.reuseRadius ?? 24;
  if (reuseRadius > 0) {
    const remembered = await reuseRememberedStation(deps, scope, normName, base, reuseRadius, ctx);
    if (remembered) return remembered;
    const fromWorld = await findWorldStation(deps, scope, normName, reuseRadius, ctx);
    if (fromWorld) return fromWorld;
  }
  const candidates = ringCandidates(base);
  const checkPositions: Vec3[] = [
    ...candidates.map((candidate) => ({ x: candidate.x, y: candidate.y, z: candidate.z })),
    ...candidates.map((candidate) => ({ x: candidate.x, y: candidate.y - 1, z: candidate.z })),
  ];
  const checked = await readBlocksAt(deps.backend, checkPositions, ctx);
  const statePos = readStatePosition(state);
  for (const candidate of candidates) {
    const targetPos = { x: candidate.x, y: candidate.y, z: candidate.z };
    const target = checked.get(posKey(targetPos));
    const belowPos = { x: candidate.x, y: candidate.y - 1, z: candidate.z };
    const below = checked.get(posKey(belowPos)) ?? null;
    if (!target) continue;
    if (statePos && playerOverlapsFootprint(statePos, placementFootprint(targetPos, normName))) {
      continue;
    }
    const directlyReplaceable = isReplaceableBlock(target);
    const softObstruction = !directlyReplaceable && isSoftObstructionBlock(target);
    const targetFree = directlyReplaceable || softObstruction;
    const safeTarget = !isHazardBlockName(target, { includeWater: true }) && !isOpenableBlock(target);
    const supported = isSolidSupportBlock(below);
    let fieldHazard: unknown = null;
    if (deps.backend.findHazardNear) {
      try {
        fieldHazard = await deps.backend.findHazardNear(targetPos, ctx);
      } catch (error) {
        deps.logger?.debug('building: workstation hazard lookup failed', {
          message: errorMessageOf(error),
        });
        fieldHazard = null;
      }
    }
    if (!targetFree || !safeTarget || !supported || fieldHazard) continue;
    if (softObstruction) {
      try {
        await deps.backend.interact({
          action: 'dig_block',
          x: targetPos.x,
          y: targetPos.y,
          z: targetPos.z,
          timeoutMs: 10000,
        }, ctx);
      } catch (error) {
        deps.logger?.debug('building: workstation obstruction clear failed', {
          message: errorMessageOf(error),
        });
      }
    }
    await deps.backend.equip(normName, ctx);
    const placed = await deps.backend.interact({
      action: 'place_block',
      x: targetPos.x,
      y: targetPos.y,
      z: targetPos.z,
      face: 'up',
    }, ctx);
    if (!readField(placed, 'placed')) continue;
    const wait = deps.wait;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (ctx.signal?.aborted) {
        throw new AgentError(CODES.CANCELLED, 'Workstation placement was cancelled');
      }
      if (ctx.deadlineMs !== undefined && deps.clock.nowMs() > ctx.deadlineMs) {
        throw new AgentError(CODES.TIMEOUT, 'Workstation placement exceeded its deadline');
      }
      const confirmed = await readBlockAt(deps.backend, targetPos, ctx);
      if (normalizeItemName(blockNameText(confirmed)) === normName) {
        await rememberStation(deps, scope, normName, targetPos, ctx);
        return { x: targetPos.x, y: targetPos.y, z: targetPos.z, name: normName };
      }
      if (!wait || attempt >= 7) break;
      await wait.sleep(100);
    }
    throw new AgentError(CODES.ACTION_FAILED, `Placement of ${normName} was not confirmed`, {
      target: targetPos,
    });
  }
  throw new AgentError(CODES.ACTION_FAILED, `Could not find a free adjacent spot to place ${normName}`);
}

/** Place (or reuse) a workstation near the current player position. */
export async function placeWorkstationNearby(
  deps: BuildingDeps,
  rawName: unknown,
  options: WorkstationPlacementOptions | undefined,
  ctx: ActionContext,
): Promise<WorkstationPlacementResult> {
  try {
    return await placeWorkstationImpl(deps, rawName, options, ctx);
  } catch (error) {
    throw normalizeBuildError(error, CODES.ACTION_FAILED);
  }
}
