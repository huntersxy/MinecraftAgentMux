/**
 * Deterministic placement engine migrated from the legacy structure builder
 * and placement skill.
 *
 * It reads back every placed/cleared cell through the injected backend, clears
 * soft obstructions and replaced blocks, retries from ranked side viewpoints,
 * and records stations through the memory port. No timers or globals are used;
 * all progress/event data stays in blueprint space.
 */
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  isAirBlockName,
  isLiquidBlockName,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isWorkstationBlockName,
  normalizeItemName,
} from '../knowledge/index.ts';
import { firstTruthy, readField, scalarText } from './guards.ts';
import { posKey, sameBlock } from './blueprint.ts';
import type { BuildTargetEntry } from './blueprint.ts';
import type { BlueprintBlock } from './types.ts';
import {
  PLACEMENT_FACE_OFFSETS,
  doesBlockCollideOnPlacement,
  placementFootprint,
  playerOverlapsFootprint,
  rankStandCandidates,
  selectPlacementFace,
} from './placement-geometry.ts';
import type { BuildingDeps, BuildGotoRequest, BuildPlaceBlockAction } from './ports.ts';
import {
  errorMessageOf,
  gotoViewValid,
  isBlockAir,
  normalizeBuildError,
  readBlockAt,
  readBlocksAt,
  readState,
  readStatePosition,
  scopeOf,
} from './runtime.ts';
import type { Vec3 } from './types.ts';

const FACING_YAW: Readonly<Record<string, number>> = Object.freeze({
  south: 180,
  west: 270,
  north: 0,
  east: 90,
});

const CLEAR_TIMEOUT_MS = 15000;
const REACH = 4.0;

export interface PlacementBlockOptions {
  readonly replaceExisting: boolean;
  readonly skipApproach?: boolean | undefined;
}

export interface PlacementRunInput {
  readonly targets: readonly BuildTargetEntry[];
  readonly maxBlocks: number;
  readonly stopOnError: boolean;
  readonly total: number;
  readonly initialMatched: readonly BlueprintBlock[];
  readonly ctx: ActionContext;
}

export interface PlacementRunResult {
  readonly placed: readonly Record<string, unknown>[];
  readonly failed: readonly Record<string, unknown>[];
  readonly attempted: number;
  readonly alreadyPresent: number;
}

export interface ClearBlockResult {
  readonly ok: boolean;
  readonly after: unknown;
  readonly error?: string | undefined;
}

interface VerifyResult {
  readonly after: unknown;
  readonly matches: boolean;
}

interface PairVerifyResult {
  readonly matches: boolean;
  readonly after: unknown;
  readonly partnerActual: unknown;
}

interface RawPlaceResult {
  readonly placed: unknown;
  readonly raw: unknown;
}

/**
 * One execution pass. Instantiate a new runner per execute call; internal
 * counters are reset at the start of `run` so the runner is also reusable for
 * single-block placement helpers.
 */
export class PlacementRunner {
  private readonly deps: BuildingDeps;
  private readonly placed: Record<string, unknown>[] = [];
  private readonly failed: Record<string, unknown>[] = [];
  private readonly verifiedKeys = new Set<string>();
  private total = 0;
  private stopOnError = true;
  private alreadyPresentCount = 0;

  constructor(deps: BuildingDeps) {
    this.deps = deps;
  }

  async run(input: PlacementRunInput): Promise<PlacementRunResult> {
    const { targets, ctx } = input;
    this.placed.length = 0;
    this.failed.length = 0;
    this.verifiedKeys.clear();
    this.total = input.total;
    this.stopOnError = input.stopOnError;
    this.alreadyPresentCount = 0;
    for (const entry of input.initialMatched) this.verifiedKeys.add(posKey(entry));
    for (const entry of targets.slice(0, input.maxBlocks)) {
      this.assertActive(ctx);
      const keepGoing = await this.runEntry(entry, ctx);
      if (!keepGoing) break;
    }
    return {
      placed: [...this.placed],
      failed: [...this.failed],
      attempted: Math.min(targets.length, input.maxBlocks),
      alreadyPresent: this.alreadyPresentCount,
    };
  }

  /** Place one block with the same clear/approach/read-back flow as execute. */
  placeBlock(
    target: BlueprintBlock,
    options: PlacementBlockOptions,
    ctx: ActionContext,
  ): Promise<unknown> {
    return this.placeAt(target, options, ctx);
  }

  private assertActive(ctx: ActionContext): void {
    if (ctx.signal?.aborted) {
      throw new AgentError(CODES.CANCELLED, 'Building operation was cancelled');
    }
    if (ctx.deadlineMs !== undefined && this.deps.clock.nowMs() > ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, 'Building operation exceeded its deadline');
    }
  }

  private logDebug(message: string, extra?: unknown): void {
    this.deps.logger?.debug(`building: ${message}`, extra);
  }

  private emitProgress(ctx: ActionContext, extra: Readonly<Record<string, unknown>> = {}): void {
    const verified = this.verifiedKeys.size;
    const total = this.total;
    this.deps.events?.emit({
      type: 'build_progress',
      data: {
        eventId: this.deps.ids.uuid(),
        placed: this.placed.length,
        total,
        verified,
        remaining: Math.max(0, total - verified),
        percent: total > 0 ? Math.round((verified / total) * 100) : 100,
        ...extra,
      },
    }, ctx);
  }

  private recordVerified(
    ctx: ActionContext,
    blocks: readonly Vec3[],
    extra: Readonly<Record<string, unknown>>,
  ): void {
    for (const block of blocks) this.verifiedKeys.add(posKey(block));
    this.emitProgress(ctx, extra);
  }

  private recordFailure(
    ctx: ActionContext,
    failure: Record<string, unknown>,
    event: Readonly<Record<string, unknown>>,
  ): boolean {
    this.failed.push(failure);
    this.deps.events?.emit({
      type: 'build_block_failed',
      data: { eventId: this.deps.ids.uuid(), ...event },
    }, ctx);
    return this.stopOnError;
  }

  private async verifyAt(pos: Vec3, expected: BlueprintBlock, ctx: ActionContext): Promise<VerifyResult> {
    const after = await readBlockAt(this.deps.backend, pos, ctx);
    return { after, matches: sameBlock(after, expected) };
  }

  private async verifyPair(
    target: BlueprintBlock,
    partner: BlueprintBlock,
    ctx: ActionContext,
  ): Promise<PairVerifyResult> {
    const [first, second] = await Promise.all([
      this.verifyAt(target, target, ctx),
      this.verifyAt(partner, partner, ctx),
    ]);
    return {
      matches: first.matches && second.matches,
      after: first.after,
      partnerActual: second.after,
    };
  }

  private async clearBlock(pos: Vec3, ctx: ActionContext): Promise<ClearBlockResult> {
    const approach = this.deps.approach;
    if (approach) {
      try {
        await approach.approachBlock(pos, { reach: REACH, allowBreak: false }, ctx);
      } catch (error) {
        this.logDebug('approach before clear failed', error);
      }
    }
    try {
      await this.deps.backend.interact({
        action: 'dig_block',
        x: pos.x,
        y: pos.y,
        z: pos.z,
        timeoutMs: CLEAR_TIMEOUT_MS,
      }, ctx);
      const after = await readBlockAt(this.deps.backend, pos, ctx);
      return { ok: isBlockAir(after), after };
    } catch (error) {
      return { ok: false, after: null, error: errorMessageOf(error) };
    }
  }

  /** Live cell is non-air, non-liquid soft obstruction or directly replaceable. */
  private async clearReplaceableLive(pos: Vec3, ctx: ActionContext): Promise<boolean> {
    const live = await readBlockAt(this.deps.backend, pos, ctx).catch(() => null);
    if (!live || isAirBlockName(live) || isLiquidBlockName(live)) return false;
    if (!isSoftObstructionBlock(live) && !isReplaceableBlock(live)) return false;
    await this.deps.backend.interact({
      action: 'dig_block',
      x: pos.x,
      y: pos.y,
      z: pos.z,
      timeoutMs: CLEAR_TIMEOUT_MS,
    }, ctx).catch(() => null);
    return true;
  }

  private async rememberStation(name: string, pos: Vec3, ctx: ActionContext): Promise<void> {
    const memory = this.deps.memory;
    if (!memory?.rememberPlacement) return;
    try {
      await memory.rememberPlacement({
        scope: scopeOf(ctx),
        blockName: name,
        pos: { x: pos.x, y: pos.y, z: pos.z },
        kind: 'station',
      }, ctx);
    } catch (error) {
      this.logDebug('rememberPlacement failed', { message: errorMessageOf(error) });
    }
  }

  /**
   * Clear soft obstructions (and replaced solid blocks when requested) across
   * the whole placement footprint before equipping/placing.
   */
  private async clearPlacementCells(
    target: Vec3,
    footprint: readonly Vec3[],
    replaceExisting: boolean,
    skipApproach: boolean,
    ctx: ActionContext,
  ): Promise<void> {
    const cells = footprint.length > 0 ? footprint : [{ x: target.x, y: target.y, z: target.z }];
    const current = await readBlocksAt(this.deps.backend, cells, ctx);
    let dugAny = false;
    for (const cell of cells) {
      let existing = current.get(posKey(cell));
      if (dugAny) {
        existing = await readBlockAt(this.deps.backend, cell, ctx).catch(() => null);
      }
      if (!existing || isAirBlockName(existing) || isReplaceableBlock(existing)) continue;
      const shouldClear = replaceExisting || isSoftObstructionBlock(existing);
      if (!shouldClear) continue;
      const approach = this.deps.approach;
      if (approach && !skipApproach) {
        try {
          await approach.approachBlock(cell, {
            reach: REACH,
            allowBreak: false,
            ...(footprint.length > 0 ? { avoidPositions: footprint } : {}),
          }, ctx);
        } catch (error) {
          this.logDebug('approach before footprint clear failed', error);
        }
      }
      await this.deps.backend.interact({
        action: 'dig_block',
        x: cell.x,
        y: cell.y,
        z: cell.z,
        timeoutMs: CLEAR_TIMEOUT_MS,
      }, ctx);
      dugAny = true;
    }
  }

  private async lookForFacing(
    facing: string | undefined,
    pitch: number | undefined,
    ctx: ActionContext,
  ): Promise<void> {
    const backend = this.deps.backend;
    if (!backend.look) return;
    const yaw = facing ? FACING_YAW[facing] : undefined;
    if (yaw !== undefined) {
      await backend.look({ yaw, pitch: pitch ?? 0 }, ctx);
      return;
    }
    if (pitch !== undefined) await backend.look({ pitch }, ctx);
  }

  private async chooseFace(target: Vec3, ctx: ActionContext): Promise<string> {
    const neighborPositions = PLACEMENT_FACE_OFFSETS.map((offset) => ({
      x: target.x + offset.dx,
      y: target.y + offset.dy,
      z: target.z + offset.dz,
    }));
    const neighborMap = await readBlocksAt(this.deps.backend, neighborPositions, ctx);
    const neighbors = neighborPositions.map((pos) => neighborMap.get(posKey(pos)) ?? null);
    const state = await readState(this.deps.backend, ctx);
    const eye = readStatePosition(state);
    const eyePos = eye ? { x: eye.x, y: eye.y + 1.62, z: eye.z } : null;
    return selectPlacementFace(target, neighbors, { eyePos }) ?? 'up';
  }

  private async performPlace(
    target: Vec3,
    params: BuildPlaceBlockAction,
    ctx: ActionContext,
  ): Promise<RawPlaceResult> {
    const approach = this.deps.approach;
    const call = (): Promise<unknown> => this.deps.backend.interact(params, ctx);
    let raw: unknown;
    if (approach?.withLineOfSightRetry) {
      raw = await approach.withLineOfSightRetry(target, call, ctx);
    } else {
      raw = await call();
    }
    return { placed: readField(raw, 'placed'), raw };
  }

  private async placeAt(
    target: BlueprintBlock,
    options: PlacementBlockOptions,
    ctx: ActionContext,
  ): Promise<unknown> {
    const name = normalizeItemName(target.name);
    const properties = target.properties ?? {};
    const facingRaw = scalarText(properties['facing']).toLowerCase();
    const facing = facingRaw || undefined;
    const half = scalarText(properties['half']).toLowerCase();
    const pitch = half === 'top' ? -60 : half === 'bottom' ? 60 : undefined;
    const footprint = doesBlockCollideOnPlacement(name)
      ? placementFootprint(target, name, facing ?? null)
      : [];
    await this.clearPlacementCells(target, footprint, options.replaceExisting, options.skipApproach === true, ctx);
    await this.deps.backend.equip(name, ctx);
    if (options.skipApproach !== true) {
      const approach = this.deps.approach;
      if (approach) {
        await approach.approachBlock(target, {
          reach: REACH,
          allowBreak: false,
          ...(footprint.length > 0 ? { avoidPositions: footprint } : {}),
        }, ctx);
      }
    } else if (footprint.length > 0) {
      const state = await readState(this.deps.backend, ctx);
      const position = readStatePosition(state);
      if (position && playerOverlapsFootprint(position, footprint)) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `Cannot place ${name} at (${target.x},${target.y},${target.z}): player overlaps placement footprint`,
          {
            reason: 'PLACEMENT_OVERLAPS_PLAYER',
            target: { x: target.x, y: target.y, z: target.z },
            footprint,
            playerPosition: position,
          },
        );
      }
    }
    await this.lookForFacing(facing, pitch, ctx);
    const face = await this.chooseFace(target, ctx);
    const params: BuildPlaceBlockAction = {
      action: 'place_block',
      x: target.x,
      y: target.y,
      z: target.z,
      item: name,
      face,
      ...(facing !== undefined ? { facing } : {}),
      ...(pitch !== undefined ? { pitch } : {}),
      ...(options.skipApproach === true ? { skipApproach: true } : {}),
      ...(options.replaceExisting ? { replaceExisting: true } : {}),
    };
    let result: RawPlaceResult;
    try {
      result = await this.performPlace(target, params, ctx);
    } catch (firstError) {
      if (await this.clearReplaceableLive(target, ctx)) {
        await this.deps.backend.equip(name, ctx);
        result = await this.performPlace(target, params, ctx);
      } else {
        throw normalizeBuildError(firstError, CODES.ACTION_FAILED);
      }
    }
    if (result.placed === false) {
      if (await this.clearReplaceableLive(target, ctx)) {
        await this.deps.backend.equip(name, ctx).catch(() => null);
        result = await this.performPlace(target, params, ctx);
      }
    }
    if (result.placed) {
      const rawAfter = readField(result.raw, 'blockAfter');
      const afterName = typeof rawAfter === 'string' ? rawAfter : readField(rawAfter, 'name');
      const placedName = normalizeItemName(firstTruthy(afterName, name));
      if (isWorkstationBlockName(placedName)) {
        await this.rememberStation(placedName, target, ctx);
      }
    }
    return result.raw;
  }

  private async sampleStandMap(
    target: Vec3,
    ctx: ActionContext,
  ): Promise<ReadonlyMap<string, unknown> | null> {
    const positions: Vec3[] = [];
    for (let dy = -3; dy <= 3; dy++) {
      for (let dz = -3; dz <= 3; dz++) {
        for (let dx = -3; dx <= 3; dx++) {
          positions.push({ x: target.x + dx, y: target.y + dy, z: target.z + dz });
        }
      }
    }
    try {
      const map = await readBlocksAt(this.deps.backend, positions, ctx);
      return map.size > 0 ? map : null;
    } catch (error) {
      this.logDebug('stand map sampling failed', error);
      return null;
    }
  }

  private async retryFromSideViewpoints(
    entry: BuildTargetEntry,
    replaceExisting: boolean,
    ctx: ActionContext,
  ): Promise<boolean> {
    const target = entry.expected;
    const partner = entry.partner ?? null;
    const approach = this.deps.approach;
    if (!approach) return false;
    const facing = scalarText(target.properties?.['facing']).toLowerCase();
    const footprint = doesBlockCollideOnPlacement(target.name)
      ? placementFootprint(target, target.name, facing || null)
      : [];
    const stateNow = await readState(this.deps.backend, ctx).catch(() => null);
    const currentPos = readStatePosition(stateNow);
    const blocksMap = await this.sampleStandMap(target, ctx);
    let candidates = rankStandCandidates(target, {
      footprint,
      currentPos,
      maxReach: REACH,
      blocksMap,
    });
    if (candidates.length === 0 && blocksMap) {
      candidates = rankStandCandidates(target, {
        footprint,
        currentPos,
        maxReach: REACH,
        blocksMap: null,
      });
    }
    for (const candidate of candidates.slice(0, 8)) {
      this.assertActive(ctx);
      const request: BuildGotoRequest = {
        x: candidate.x,
        y: candidate.y,
        z: candidate.z,
        goal: 'block',
        range: 0,
        avoidPositions: footprint,
        maxReach: REACH,
        noFallback: true,
        timeoutMs: 8000,
        waitMs: 8000,
        allowBreak: false,
        allowPlace: false,
        allowParkour: false,
        allowSprint: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      };
      const view = await approach.goto(request, ctx).catch(() => null);
      if (!gotoViewValid(view)) continue;
      const stateAfter = await readState(this.deps.backend, ctx).catch(() => null);
      const positionAfter = readStatePosition(stateAfter);
      if (positionAfter && footprint.length > 0 && playerOverlapsFootprint(positionAfter, footprint)) {
        continue;
      }
      try {
        await this.placeAt(target, { replaceExisting, skipApproach: true }, ctx);
        const checked = partner
          ? await this.verifyPair(target, partner, ctx)
          : await this.verifyAt(target, target, ctx);
        if (checked.matches) {
          const retriedFrom = { x: candidate.x, y: candidate.y, z: candidate.z };
          this.placed.push({
            target,
            actual: checked.after,
            retriedFrom,
            ...(partner ? { partner } : {}),
          });
          this.recordVerified(
            ctx,
            partner ? [target, partner] : [target],
            { target, actual: checked.after, recovered: true },
          );
          return true;
        }
      } catch (error) {
        this.logDebug('placement from side viewpoint failed', errorMessageOf(error));
      }
    }
    return false;
  }

  private async runEntry(entry: BuildTargetEntry, ctx: ActionContext): Promise<boolean> {
    const target = entry.expected;
    const partner = entry.partner;
    const shouldReplaceExisting = entry.fromMismatched;
    if (partner) {
      const current = await this.verifyPair(target, partner, ctx);
      if (current.matches) {
        this.recordVerified(ctx, [target, partner], { target, actual: current.after, recovered: true });
        return true;
      }
      let cleared = true;
      for (const pos of [target, partner]) {
        const existing = await readBlockAt(this.deps.backend, pos, ctx);
        if (isBlockAir(existing)) continue;
        const res = await this.clearBlock(pos, ctx);
        if (!res.ok) {
          const failure: Record<string, unknown> = {
            target: pos,
            actual: res.after,
            reason: 'DOOR_CLEAR_NOT_VERIFIED',
            ...(res.error !== undefined ? { error: res.error } : {}),
          };
          const stop = this.recordFailure(ctx, failure, failure);
          cleared = false;
          if (stop) return false;
          break;
        }
      }
      if (!cleared) return true;
      try {
        const placement = await this.placeAt(target, { replaceExisting: true, skipApproach: false }, ctx);
        const checked = await this.verifyPair(target, partner, ctx);
        if (checked.matches) {
          this.placed.push({ target, partner, actual: checked.after });
          this.recordVerified(ctx, [target, partner], { target, actual: checked.after });
          return true;
        }
        if (await this.retryFromSideViewpoints(entry, true, ctx)) return true;
        const failure: Record<string, unknown> = {
          target,
          actual: checked.after,
          partnerActual: checked.partnerActual,
          reason: 'PLACEMENT_NOT_VERIFIED',
          placement,
        };
        if (this.recordFailure(ctx, failure, {
          target,
          actual: checked.after,
          reason: 'PLACEMENT_NOT_VERIFIED',
        })) return false;
        return true;
      } catch (error) {
        if (await this.retryFromSideViewpoints(entry, true, ctx)) return true;
        const message = errorMessageOf(error);
        const failure: Record<string, unknown> = { target, reason: 'PLACEMENT_ERROR', error: message };
        if (this.recordFailure(ctx, failure, { target, reason: 'PLACEMENT_ERROR', error: message })) return false;
        return true;
      }
    }
    if (isAirBlockName(target.name)) {
      const res = await this.clearBlock(target, ctx);
      if (res.ok) {
        this.placed.push({ target, actual: res.after });
        this.recordVerified(ctx, [target], { target, actual: res.after });
        return true;
      }
      const failure: Record<string, unknown> = {
        target,
        actual: res.after ?? null,
        reason: 'CLEAR_NOT_VERIFIED',
        ...(res.error !== undefined ? { error: res.error } : {}),
      };
      if (this.recordFailure(ctx, failure, {
        target,
        actual: failure['actual'],
        reason: 'CLEAR_NOT_VERIFIED',
        ...(res.error !== undefined ? { error: res.error } : {}),
      })) return false;
      return true;
    }
    // Another blueprint cell (bed head, door half) may already be satisfied by
    // an earlier placement; re-read before acting and never count it as placed.
    const pre = await this.verifyAt(target, target, ctx);
    if (pre.matches) {
      this.alreadyPresentCount += 1;
      this.recordVerified(ctx, [target], { target, actual: pre.after, recovered: true });
      return true;
    }
    try {
      const placement = await this.placeAt(target, {
        replaceExisting: shouldReplaceExisting,
        skipApproach: false,
      }, ctx);
      const checked = await this.verifyAt(target, target, ctx);
      if (checked.matches) {
        this.placed.push({ target, actual: checked.after });
        this.recordVerified(ctx, [target], { target, actual: checked.after });
        return true;
      }
      if (await this.retryFromSideViewpoints(entry, shouldReplaceExisting, ctx)) return true;
      const failure: Record<string, unknown> = {
        target,
        actual: checked.after,
        reason: 'PLACEMENT_NOT_VERIFIED',
        placement,
      };
      if (this.recordFailure(ctx, failure, {
        target,
        actual: checked.after,
        reason: 'PLACEMENT_NOT_VERIFIED',
      })) return false;
      return true;
    } catch (error) {
      if (await this.retryFromSideViewpoints(entry, shouldReplaceExisting, ctx)) return true;
      const message = errorMessageOf(error);
      const failure: Record<string, unknown> = { target, reason: 'PLACEMENT_ERROR', error: message };
      if (this.recordFailure(ctx, failure, { target, reason: 'PLACEMENT_ERROR', error: message })) return false;
      return true;
    }
  }
}
