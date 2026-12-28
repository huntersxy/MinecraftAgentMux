/**
 * Runtime adapter wiring `BuildingService` (`src/modules/building`) to a live
 * session's raw game backend, `NavigationService`, optional `WorldMemory`, and
 * optional `IdleController` busy preemption.
 */
import type { ActionContext, ClockPort, IdPort, LoggerPort } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  createBuildingService,
  eyeDistanceToBlock,
  playerOverlapsFootprint,
  rankStandCandidates,
  type BuildApproachOptions,
  type BuildApproachPort,
  type BuildBackendPort,
  type BuildExecuteResult,
  type BuildFindBlocksQuery,
  type BuildGotoRequest,
  type BuildHandleResult,
  type BuildInteractParams,
  type BuildLookParams,
  type BuildMemoryPort,
  type BuildPrepareResult,
  type BuildingService,
  type ForgetPlacementInput,
  type RememberPlacementInput,
  type RememberStructureInput,
  type Vec3,
  type WorkstationPlacementOptions,
  type WorkstationPlacementResult,
  type BlueprintPlan,
} from '../../modules/building/index.ts';
import type { GotoArgs } from '../../modules/navigation/index.ts';
import type { MemoryModule } from '../../modules/memory/index.ts';
import { isUtilityBlockItem } from '../../modules/perception/index.ts';
import type { RawGameBackend } from './raw-backend-types.ts';
import type { SessionZoneGuard } from './session-backend-adapter.ts';

export interface BuildingNavigationLike {
  goto(args: GotoArgs, ctx: ActionContext): Promise<unknown>;
}

export interface BuildingIdleBusyPort {
  beginBusy(options?: { readonly preempt?: boolean }): Promise<void>;
  endBusy(): void;
}

export interface CreateBuildingRuntimeOptions {
  readonly backend: RawGameBackend;
  readonly navigation?: BuildingNavigationLike | null;
  readonly memory?: MemoryModule | null;
  readonly idle?: (() => BuildingIdleBusyPort | null) | BuildingIdleBusyPort | null;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly logger?: LoggerPort;
  readonly wait?: (ms: number) => Promise<void>;
  readonly zoneGuard?: SessionZoneGuard | null;
}

const MUTATING_BUILD_ACTIONS = new Set([
  'prepare_site',
  'level',
  'flatten',
  'execute',
  'build',
  'repair',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPosition(state: unknown): Vec3 | null {
  if (!isRecord(state)) return null;
  const pos = state['position'];
  if (!isRecord(pos)) return null;
  const x = Number(pos['x']);
  const y = Number(pos['y']);
  const z = Number(pos['z']);
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y, z };
}

function normalizeBlockMap(raw: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw['blocks'])
      ? (raw['blocks'] as unknown[])
      : [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const x = Number(item['x']);
    const y = Number(item['y']);
    const z = Number(item['z']);
    if (![x, y, z].every(Number.isFinite)) continue;
    map.set(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`, item);
  }
  return map;
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref();
  });
}

function resolveIdlePort(
  idle: CreateBuildingRuntimeOptions['idle'],
): BuildingIdleBusyPort | null {
  if (idle === undefined || idle === null) return null;
  return typeof idle === 'function' ? idle() : idle;
}

function assertNotAborted(ctx: ActionContext): void {
  if (ctx.signal?.aborted) {
    throw new AgentError(CODES.CANCELLED, 'Building operation was cancelled');
  }
}

function buildBackendPort(raw: RawGameBackend, zoneGuard?: SessionZoneGuard | null): BuildBackendPort {
  let lastEquippedItem: string | undefined;
  const port: BuildBackendPort = {
    async state(ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      if (typeof raw.state !== 'function') {
        throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Backend does not support state()');
      }
      return await Promise.resolve(raw.state());
    },
    async blocksAt(positions: readonly Vec3[], ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      if (typeof raw.blocksAt !== 'function') {
        throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Backend does not support blocksAt()');
      }
      return await Promise.resolve(raw.blocksAt({ positions }));
    },
    async inventory(ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      if (typeof raw.inventory !== 'function') {
        throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Backend does not support inventory()');
      }
      return await Promise.resolve(raw.inventory());
    },
    async interact(params: BuildInteractParams, ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      if (typeof raw.interact !== 'function') {
        throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Backend does not support interact()');
      }
      const pos: Vec3 = { x: Math.floor(params.x), y: Math.floor(params.y), z: Math.floor(params.z) };
      if (zoneGuard !== undefined && zoneGuard !== null) {
        const actionType: string = params.action;
        if (actionType === 'dig_block') {
          const decision = zoneGuard.checkAction(pos, 'break');
          if (!decision.allowed) {
            throw new AgentError(
              CODES.ACTION_FAILED,
              decision.reason ?? `Building dig blocked by zone policy at ${pos.x},${pos.y},${pos.z}`,
              { reason: decision.code ?? 'ZONE_PROTECTED', position: pos, blockingZone: decision.blockingZone },
            );
          }
        } else if (actionType === 'place_block') {
          const actionKind = lastEquippedItem !== undefined && isUtilityBlockItem(lastEquippedItem)
            ? 'place_utility'
            : 'place';
          const decision = zoneGuard.checkAction(pos, actionKind, {
            ...(lastEquippedItem !== undefined ? { itemName: lastEquippedItem } : {}),
          });
          if (!decision.allowed) {
            throw new AgentError(
              CODES.ACTION_FAILED,
              decision.reason ?? `Building place blocked by zone policy at ${pos.x},${pos.y},${pos.z}`,
              { reason: decision.code ?? 'ZONE_PROTECTED', position: pos, item: lastEquippedItem, blockingZone: decision.blockingZone },
            );
          }
        }
      }
      const result = await Promise.resolve(raw.interact({ ...params }));
      if (params.action === 'place_block' && isRecord(result) && (result['placed'] === true || result['ok'] === true)) {
        zoneGuard?.recordSelfPlacement?.(pos);
      }
      return result;
    },
    async equip(item: string, ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      if (typeof raw.equip !== 'function') {
        throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Backend does not support equip()');
      }
      lastEquippedItem = item;
      return await Promise.resolve(raw.equip({ item, destination: 'hand' }));
    },
    ...(typeof raw.look === 'function'
      ? {
          async look(params: BuildLookParams, ctx: ActionContext): Promise<unknown> {
            assertNotAborted(ctx);
            return await Promise.resolve(raw.look?.({ ...params }));
          },
        }
      : {}),
    ...(typeof raw.findBlocks === 'function'
      ? {
          async findBlocks(query: BuildFindBlocksQuery, ctx: ActionContext): Promise<unknown> {
            assertNotAborted(ctx);
            return await Promise.resolve(raw.findBlocks?.({
              blocks: query.blocks,
              radius: query.radius,
              maxCount: query.maxCount,
            }));
          },
        }
      : {}),
  };
  return port;
}

function buildApproachPort(
  raw: RawGameBackend,
  navigation: BuildingNavigationLike,
  waitFn: (ms: number) => Promise<void>,
  logger: LoggerPort | undefined,
): BuildApproachPort {
  const readCurrentPos = async (): Promise<Vec3 | null> => {
    if (typeof raw.state !== 'function') return null;
    try {
      return readPosition(await Promise.resolve(raw.state()));
    } catch {
      return null;
    }
  };

  const sampleBlocks = async (center: Vec3): Promise<Map<string, unknown> | null> => {
    if (typeof raw.blocksAt !== 'function') return null;
    const positions: Vec3[] = [];
    for (let dy = -4; dy <= 2; dy += 1) {
      for (let dz = -3; dz <= 3; dz += 1) {
        for (let dx = -3; dx <= 3; dx += 1) {
          positions.push({ x: center.x + dx, y: center.y + dy, z: center.z + dz });
        }
      }
    }
    try {
      const map = normalizeBlockMap(await Promise.resolve(raw.blocksAt({ positions })));
      return map.size > 0 ? map : null;
    } catch {
      return null;
    }
  };

  return {
    async approachBlock(pos: Vec3, options: BuildApproachOptions, ctx: ActionContext): Promise<unknown> {
      const avoid = options.avoidPositions ?? [];
      const current = await readCurrentPos();
      if (
        current !== null
        && eyeDistanceToBlock(current, pos) <= options.reach
        && !playerOverlapsFootprint(current, avoid)
      ) {
        return { ok: true, alreadyInReach: true };
      }
      const blocksMap = await sampleBlocks(pos);
      const candidates = rankStandCandidates(pos, {
        footprint: avoid,
        currentPos: current,
        maxReach: options.reach,
        blocksMap,
      });
      for (const candidate of candidates.slice(0, 2)) {
        try {
          const moved = await navigation.goto({
            target: { kind: 'position', x: candidate.x, y: candidate.y, z: candidate.z },
            range: 0,
            timeoutMs: 4_500,
            allowBreak: false,
            allowPlace: false,
            background: false,
          }, ctx);
          const after = await readCurrentPos();
          if (
            after !== null
            && eyeDistanceToBlock(after, pos) <= options.reach + 0.35
            && !playerOverlapsFootprint(after, avoid)
          ) {
            return moved;
          }
          if (isRecord(moved) && typeof moved['reason'] === 'string' && moved['reason'].startsWith('DANGER_')) {
            return moved;
          }
        } catch (error: unknown) {
          logger?.debug('building-runtime: stand candidate goto failed', {
            candidate,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // Fallback: approach within reach of the target position itself.
      const fallbackRange = Math.max(1, Math.min(4, Math.floor(options.reach)));
      return await navigation.goto({
        target: { kind: 'position', x: pos.x, y: pos.y, z: pos.z },
        range: fallbackRange,
        timeoutMs: 5_000,
        allowBreak: false,
        allowPlace: false,
        background: false,
      }, ctx);
    },

    async goto(request: BuildGotoRequest, ctx: ActionContext): Promise<unknown> {
      return await navigation.goto({
        target: { kind: 'position', x: request.x, y: request.y, z: request.z },
        range: request.range ?? 1,
        timeoutMs: request.timeoutMs ?? 12_000,
        allowBreak: request.allowBreak === true,
        allowPlace: request.allowPlace === true,
        background: false,
      }, ctx);
    },

    async withLineOfSightRetry<T>(
      pos: Vec3,
      interact: () => Promise<T>,
      ctx: ActionContext,
    ): Promise<T> {
      assertNotAborted(ctx);
      try {
        return await interact();
      } catch (firstError: unknown) {
        const details = firstError instanceof AgentError && isRecord(firstError.details)
          ? firstError.details
          : null;
        if (details?.['reason'] !== 'LINE_OF_SIGHT_BLOCKED' || typeof raw.look !== 'function') {
          throw firstError;
        }
        assertNotAborted(ctx);
        await Promise.resolve(raw.look({ x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 })).catch(() => undefined);
        await waitFn(80);
        return await interact();
      }
    },
  };
}

function toMemoryScope(scope: RememberStructureInput['scope']): {
  readonly serverKey: string;
  readonly dimension: string;
  readonly worldId?: string;
} {
  return scope.worldId !== undefined
    ? { serverKey: scope.serverKey, dimension: scope.dimension, worldId: scope.worldId }
    : { serverKey: scope.serverKey, dimension: scope.dimension };
}

function buildMemoryPort(memory: MemoryModule): BuildMemoryPort {
  const world = memory.world;
  return {
    async rememberStructure(input: RememberStructureInput, ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      return await world.rememberStructure({
        scope: toMemoryScope(input.scope),
        name: input.name,
        kind: input.kind,
        bounds: input.bounds,
        margin: input.margin,
        origin: input.origin,
        stations: [...input.stations],
      });
    },
    async rememberPlacement(input: RememberPlacementInput, ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      return await world.rememberPlacement({
        scope: toMemoryScope(input.scope),
        blockName: input.blockName,
        pos: input.pos,
        kind: input.kind,
      });
    },
    async forgetPlacementAt(input: ForgetPlacementInput, ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      return await world.forgetPlacementAt({
        scope: toMemoryScope(input.scope),
        pos: input.pos,
        blockName: input.blockName,
      });
    },
    async findPlacements(query, ctx: ActionContext): Promise<unknown> {
      assertNotAborted(ctx);
      return await world.findPlacements({
        scope: toMemoryScope(query.scope),
        names: [...query.names],
        near: query.near,
        maxDistance: query.maxDistance,
      });
    },
  };
}

/**
 * Builds a session-bound `BuildingService` wired to the live backend,
 * navigation service, optional world memory and idle busy preemption.
 */
export function createBuildingRuntimeService(
  options: CreateBuildingRuntimeOptions,
): BuildingService {
  const waitFn = options.wait ?? defaultWait;
  const backend = buildBackendPort(options.backend, options.zoneGuard);
  const approach = options.navigation !== undefined && options.navigation !== null
    ? buildApproachPort(options.backend, options.navigation, waitFn, options.logger)
    : undefined;
  const memory = options.memory !== undefined && options.memory !== null
    ? buildMemoryPort(options.memory)
    : undefined;

  const base = createBuildingService({
    backend,
    clock: options.clock,
    ids: options.ids,
    ...(approach !== undefined ? { approach } : {}),
    ...(memory !== undefined ? { memory } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    wait: { sleep: waitFn },
  });

  const withIdlePreempt = async <T>(run: () => Promise<T>): Promise<T> => {
    const idlePort = resolveIdlePort(options.idle);
    if (idlePort === null) return await run();
    await idlePort.beginBusy({ preempt: true });
    try {
      return await run();
    } finally {
      idlePort.endBusy();
    }
  };

  return {
    plan(args: unknown, ctx: ActionContext): Promise<BlueprintPlan> {
      return base.plan(args, ctx);
    },
    execute(args: unknown, ctx: ActionContext): Promise<BuildExecuteResult> {
      return withIdlePreempt(() => base.execute(args, ctx));
    },
    prepareSite(args: unknown, ctx: ActionContext): Promise<BuildPrepareResult> {
      return withIdlePreempt(() => base.prepareSite(args, ctx));
    },
    placeWorkstation(
      name: string,
      workstationOptions: WorkstationPlacementOptions | undefined,
      ctx: ActionContext,
    ): Promise<WorkstationPlacementResult> {
      return withIdlePreempt(() => base.placeWorkstation(name, workstationOptions, ctx));
    },
    handle(args: unknown, ctx: ActionContext): Promise<BuildHandleResult> {
      const actionRaw = isRecord(args) && typeof args['action'] === 'string'
        ? args['action'].trim().toLowerCase()
        : 'plan';
      if (MUTATING_BUILD_ACTIONS.has(actionRaw)) {
        return withIdlePreempt(() => base.handle(args, ctx));
      }
      return base.handle(args, ctx);
    },
  };
}
