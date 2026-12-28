/**
 * Idle runtime wiring: binds the migrated `IdleController` (Layer B ambient
 * autonomy) to the session's raw backend / tool host / navigation service /
 * reflex engine / memory / protocol perception bridge through the idle
 * module's narrow ports.
 *
 * Defaults are honest: capabilities that the session does not expose are
 * wired as explicit `{ ok: false, reason: 'UNSUPPORTED' }` ports (or omitted
 * where the controller treats the port as optional) instead of fabricated
 * success. Timers are injectable for tests and always cleaned up by
 * `stop()` / `dispose()`. This adapter never closes the backend, memory
 * module or process core.
 */
import type {
  ActionContext,
  ClockPort,
  IdPort,
  LoggerPort,
  SessionIdentity,
} from '../../ports/index.ts';
import {
  createIdleController,
  createIdleReflexAdapter,
  defaultIdleKnowledgePort,
  DEFAULT_IDLE_PRESET,
  InMemoryIdlePlanRepository,
  readVec3,
  type IdleAcquisitionPort,
  type IdleActiveTask,
  type IdleBehaviorId,
  type IdleContainerPort,
  type IdleController,
  type IdleControllerDeps,
  type IdleCustomToolPort,
  type IdleEventPort,
  type IdleFindBlocksQuery,
  type IdleFurnacePort,
  type IdleGotoRequest,
  type IdleInventoryPort,
  type IdleJsonRecord,
  type IdleKnowledgePort,
  type IdleLookRequest,
  type IdleMineRequest,
  type IdleNavigationPort,
  type IdleOpportunity,
  type IdlePerceptionPort,
  type IdlePlanRepositoryPort,
  type IdleReflexPort,
  type IdleRestPort,
  type IdleSchedulerPort,
  type IdleScriptPort,
  type IdleSessionPort,
  type IdleStopRequest,
  type IdleSummary,
  type IdleThreatRef,
  type IdleVec3,
  type IdleWaypointPort,
  type IdleWorldMemoryPort,
  type IdleWorldReadPort,
  type IdleChestMemoryPort,
} from '../../modules/idle/index.ts';
import type { GotoArgs } from '../../modules/navigation/index.ts';
import type { MemoryScope } from '../../modules/memory/index.ts';
import type { ReflexEngine } from '../../modules/reflex/index.ts';
import type { ProtocolPerceptionBridge } from './protocol-perception-bridge.ts';
import type { SessionBackendAdapter, SessionZoneGuard } from './session-backend-adapter.ts';
import type { SessionToolHost } from '../../runtime/tools/index.ts';
import type { ContainerSnapshotReader } from './search-ports.ts';
import { BED_BLOCKS, CONTAINER_BLOCKS } from '../../modules/knowledge/index.ts';
import {
  createSandboxToolGateway,
  runDeclarativePreset,
  type PresetSandboxPort,
  type PresetToolInvoker,
} from '../../modules/automation/index.ts';

/* -------------------------------------------------------------------------- */
/* Public contracts                                                           */
/* -------------------------------------------------------------------------- */

/** Timer surface accepted by the idle runtime (all methods optional). */
export interface IdleRuntimeTimerScheduler {
  schedule?(delayMs: number, callback: () => void): () => void;
  setTimeout?(delayMs: number, callback: () => void): () => void;
  every?(intervalMs: number, callback: () => void): () => void;
}

/** Structural view of the injected `NavigationService` (real service or fake). */
export interface IdleNavigationServiceLike {
  goto(args: GotoArgs, ctx: ActionContext): unknown;
  stop?(taskId?: string, cancelReason?: string): unknown;
  status?(taskId?: string): unknown;
}

/** Narrow world-memory view (a real `WorldMemory` is structurally assignable). */
export interface IdleRuntimeWorldMemoryLike {
  findStructures(options: { readonly scope?: Partial<MemoryScope> | null; readonly limit?: number }): Promise<readonly unknown[]> | readonly unknown[];
  findPlacements?(options: { readonly scope?: Partial<MemoryScope> | null; readonly limit?: number }): Promise<readonly unknown[]> | readonly unknown[];
}

/** Narrow chest-memory view (a real `ChestMemory` is structurally assignable). */
export interface IdleRuntimeChestMemoryLike {
  listNearby(query: {
    readonly serverKey?: string;
    readonly dimension?: string;
    readonly worldId?: string;
    readonly origin?: unknown;
    readonly radius?: unknown;
  }): Promise<readonly unknown[]> | readonly unknown[];
}

/** Narrow process-memory view needed for idle world/chest memory ports. */
export interface IdleRuntimeMemoryLike {
  readonly world?: IdleRuntimeWorldMemoryLike | null;
  readonly chests?: IdleRuntimeChestMemoryLike | null;
}

/**
 * Per-port overrides for tests / custom wiring. `undefined` keeps the default
 * adapter; `null` disables an optional port explicitly.
 */
export interface IdleRuntimeOverrides {
  readonly session?: IdleSessionPort;
  readonly world?: IdleWorldReadPort;
  readonly inventory?: IdleInventoryPort;
  readonly navigation?: IdleNavigationPort;
  readonly acquisition?: IdleAcquisitionPort | null;
  readonly containers?: IdleContainerPort | null;
  readonly furnaces?: IdleFurnacePort | null;
  readonly rest?: IdleRestPort | null;
  readonly scripts?: IdleScriptPort | null;
  readonly tools?: IdleCustomToolPort | null;
  readonly waypoints?: IdleWaypointPort | null;
  readonly knowledge?: IdleKnowledgePort;
  readonly worldMemory?: IdleWorldMemoryPort | null;
  readonly chestMemory?: IdleChestMemoryPort | null;
  readonly perception?: IdlePerceptionPort | null;
  readonly planRepository?: IdlePlanRepositoryPort;
  readonly reflex?: IdleReflexPort | null;
  readonly scheduler?: IdleSchedulerPort;
  readonly events?: IdleEventPort;
}

export interface CreateIdleRuntimeOptions {
  /** Connected raw game backend (Mineflayer / HeadlessMC / fake). */
  readonly backend?: unknown;
  /** Session backend adapter; its raw backend/host are used when not passed directly. */
  readonly adapter?: SessionBackendAdapter | null;
  /** Session tool host (fallback for observe/look/look/inventory). */
  readonly host?: SessionToolHost | null;
  /** NavigationService (or structural fake) for goto/stop/status. */
  readonly navigation?: IdleNavigationServiceLike | null;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly logger?: LoggerPort;
  readonly identity: SessionIdentity;
  /** Shared reflex engine; wrapped with `createIdleReflexAdapter`. */
  readonly reflexEngine?: ReflexEngine | null;
  /** Protocol perception bridge used for the perception threat port. */
  readonly protocolPerception?: ProtocolPerceptionBridge | null;
  /** Optional owner player name used for `perception.owner()`. */
  readonly owner?: string | null;
  /** Optional world model supplying live hotspots for `perception.hotspots()`. */
  readonly worldModel?: {
    hotspots(atMs: number): readonly unknown[];
  } | null;
  /** Process memory module or a narrow `{ world, chests }` view. */
  readonly memory?: IdleRuntimeMemoryLike | null;
  /** Preset to enable on `start()` (defaults to the controller's own default preset). */
  readonly preset?: string;
  /** Plan repository override; defaults to an in-memory repository (no file I/O). */
  readonly planRepository?: IdlePlanRepositoryPort;
  /** Timer scheduler override; defaults to unref'ed Node timers. */
  readonly scheduler?: IdleRuntimeTimerScheduler;
  /** Optional sink for controller events (`idle_state`, `idle_replan_needed`, ...). */
  readonly onEvent?: (type: string, data: Readonly<Record<string, unknown>>) => void;
  /** Waypoint port override; omitted by default (no fabricated home coordinates). */
  readonly waypoints?: IdleWaypointPort | null;
  /** Optional real container snapshot reader (from acquisition runtime) enabling inspect_chest. */
  readonly readContainer?: ContainerSnapshotReader | null;
  /** Canonical scope key passed to the container reader (defaults from identity). */
  readonly scopeKey?: string;
  /** Optional smelt service (e.g. acquisition SmeltService) enabling collect_furnace. */
  readonly smelt?: IdleFurnaceCollector | null;
  /** Optional automation sandbox + tool invoker enabling idle script behaviors. */
  readonly scriptSandbox?: PresetSandboxPort | null;
  readonly scriptInvoker?: PresetToolInvoker | null;
  /** Public tool names the idle script sandbox may call; empty disables runScript. */
  readonly scriptAllowedTools?: readonly string[];
  /** Optional wait primitive for the rest/sleep confirmation poll (tests/virtual clocks). */
  readonly restWait?: (ms: number) => Promise<void>;
  /** Optional wait primitive between mined blocks (tests/virtual clocks). */
  readonly miningWait?: (ms: number) => Promise<void>;
  /** Optional zone policy guard to keep idle mining/rest out of protected/no-mining areas. */
  readonly zoneGuard?: SessionZoneGuard | null;
  /** Worker-facing replan opportunity callback. */
  readonly onOpportunity?: (opportunity: IdleOpportunity) => void;
  /** Random source override (deterministic tests). */
  readonly random?: () => number;
  readonly overrides?: IdleRuntimeOverrides;
}

export interface IdleRuntimeSnapshot {
  readonly running: boolean;
  readonly disposed: boolean;
  readonly enabled: boolean;
  readonly active: boolean;
  readonly preset: string | null;
  readonly lifecycleState: IdleSummary['lifecycleState'];
  readonly ticks: number;
  readonly errors: number;
  readonly stateReads: number;
  readonly stateErrors: number;
  readonly activeTimers: number;
  readonly lastError: string | null;
  readonly summary: IdleSummary;
}

/** Narrow structural view of a smelting service used by the idle furnace port. */
export interface IdleFurnaceCollector {
  smelt(args: unknown, ctx: ActionContext): unknown;
}

/** Dependencies for the idle scripts port (sandboxed JS + declarative steps). */
export interface IdleScriptRunnerOptions {
  readonly identity: SessionIdentity;
  readonly sandbox: PresetSandboxPort;
  readonly invoker: PresetToolInvoker;
  readonly allowedTools: readonly string[];
}

/**
 * Builds the idle `scripts` port from the automation preset sandbox and a tool
 * invoker. JavaScript runs only inside the sandbox (allowlisted tools, step
 * budget, timeout); declarative steps run through the declarative runner.
 * Returns null when the sandbox or invoker is missing.
 */
export function createIdleScriptsPort(options: IdleScriptRunnerOptions): IdleScriptPort | null {
  const { sandbox, invoker } = options;
  const allowedTools = options.allowedTools;
  let activeAbort: AbortController | null = null;

  return {
    runScript: async (request): Promise<unknown> => {
      if (allowedTools.length === 0) return unsupported('UNSUPPORTED_SCRIPT_SANDBOX', { error: 'no allowlisted tools' });
      const abort = new AbortController();
      activeAbort = abort;
      try {
        const gateway = createSandboxToolGateway({
          invoker,
          allowedTools,
          maxCalls: Math.max(1, Math.trunc(request.maxCalls)),
        });
        const result = await sandbox.run({
          source: request.code,
          apiVersion: 1,
          params: request.params,
          ctx: { identity: options.identity, signal: abort.signal },
          timeoutMs: request.timeoutMs,
          maxSteps: request.maxCalls,
          gateway,
        });
        if (result.ok) return { ok: true, value: result.value ?? null, stats: result.stats ?? null };
        return {
          ok: false,
          reason: result.error?.code ?? 'SCRIPT_FAILED',
          error: result.error?.message ?? 'sandbox script failed',
        };
      } catch (error: unknown) {
        return unsupported('SCRIPT_FAILED', { error: reasonOf(error) });
      } finally {
        if (activeAbort === abort) activeAbort = null;
      }
    },
    runSteps: async (request): Promise<unknown> => {
      const abort = new AbortController();
      activeAbort = abort;
      const timeoutMs = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? request.timeoutMs : 0;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            abort.abort('timeout');
          }, timeoutMs)
        : null;
      timer?.unref();
      try {
        const stepCtx: ActionContext = {
          identity: options.identity,
          signal: abort.signal,
          ...(timeoutMs > 0 ? { deadlineMs: Date.now() + timeoutMs } : {}),
        };
        const result = await runDeclarativePreset(
          [...request.steps] as Parameters<typeof runDeclarativePreset>[0],
          {
            invoker,
            ctx: stepCtx,
            maxStepExecutions: Math.max(1, Math.min(200, request.steps.length * 4)),
          },
        );
        if (result.ok) return { ok: true, result: result.result ?? null, steps: result.steps };
        return {
          ok: false,
          reason: result.error?.code ?? 'SCRIPT_STEPS_FAILED',
          error: result.error?.message ?? 'declarative steps failed',
          steps: result.steps,
        };
      } catch (error: unknown) {
        return unsupported('SCRIPT_STEPS_FAILED', { error: reasonOf(error) });
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (activeAbort === abort) activeAbort = null;
      }
    },
    cancelActive: (reason: string): void => {
      if (activeAbort !== null) activeAbort.abort(reason);
      activeAbort = null;
    },
  };
}

/**
 * Builds the idle `rest` port (auto_sleep): find a nearby bed via raw
 * `findBlocks`, walk to it through the injected navigation service, right-click
 * it with `use_block`, then confirm the sleeping state from raw `state()`.
 * Never reports success unless the backend confirms sleeping.
 */
export function createIdleRestPort(options: {
  readonly backend: unknown;
  readonly navigation?: IdleNavigationServiceLike | null;
  readonly identity: SessionIdentity;
  readonly wait?: (ms: number) => Promise<void>;
  readonly zoneGuard?: SessionZoneGuard | null;
}): IdleRestPort | null {
  const raw = isRecord(options.backend) ? options.backend : null;
  if (raw === null) return null;
  const findFn = asFunction(raw['findBlocks']);
  if (findFn === null) return null;
  const navigation = options.navigation ?? null;
  const actionCtx: ActionContext = { identity: options.identity };
  const wait = options.wait ?? ((ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  return {
    sleep: async (request): Promise<unknown> => {
      try {
        const found: unknown = await findFn.call(raw, { blocks: [...BED_BLOCKS], radius: request.radius, maxCount: 6 });
        const rows: readonly unknown[] = isRecord(found) && Array.isArray(found['blocks'])
          ? found['blocks']
          : (Array.isArray(found) ? found : []);
        let bed: { readonly x: number; readonly y: number; readonly z: number } | null = null;
        for (const row of rows) {
          const posSource = isRecord(row) && isRecord(row['pos']) ? row['pos'] : row;
          if (!isRecord(posSource)) continue;
          const x = Number(posSource['x']);
          const y = Number(posSource['y']);
          const z = Number(posSource['z']);
          if (![x, y, z].every((n) => Number.isFinite(n))) continue;
          const candidate = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
          if (options.zoneGuard !== undefined && options.zoneGuard !== null) {
            if (!options.zoneGuard.checkAction(candidate, 'enter').allowed) continue;
            if (!options.zoneGuard.checkAction(candidate, 'interact').allowed) continue;
          }
          bed = candidate;
          break;
        }
        if (bed === null) return unsupported('BED_NOT_FOUND');
        if (navigation !== null && typeof navigation.goto === 'function') {
          const navResult: unknown = await navigation.goto({
            target: { kind: 'position', x: bed.x, y: bed.y, z: bed.z },
            range: 2,
            timeoutMs: 10000,
            allowBreak: false,
            allowPlace: false,
            background: true,
          }, actionCtx);
          if (isRecord(navResult) && navResult['ok'] === false) {
            return unsupported('NAVIGATION_FAILED', { bed, reason: typeof navResult['reason'] === 'string' ? navResult['reason'] : undefined });
          }
        }
        const interactFn = asFunction(raw['interact']);
        if (interactFn === null) return unsupported('SLEEP_UNSUPPORTED', { bed });
        const interactResult: unknown = await interactFn.call(raw, { action: 'use_block', x: bed.x, y: bed.y, z: bed.z });
        if (isRecord(interactResult) && interactResult['ok'] === false) {
          return unsupported(
            typeof interactResult['reason'] === 'string' ? interactResult['reason'] : 'SLEEP_INTERACT_FAILED',
            { bed },
          );
        }
        if (isRecord(interactResult) && (interactResult['sleeping'] === true || interactResult['slept'] === true)) {
          return { ok: true, bed };
        }
        await wait(350);
        const stateFn = asFunction(raw['state']);
        if (stateFn !== null) {
          const state: unknown = await stateFn.call(raw);
          if (isRecord(state) && (state['sleeping'] === true || state['isSleeping'] === true || state['inBed'] === true)) {
            return { ok: true, bed };
          }
        }
        return unsupported('SLEEP_NOT_CONFIRMED', { bed });
      } catch (error: unknown) {
        return unsupported('SLEEP_FAILED', { error: reasonOf(error) });
      }
    },
  };
}

/** Idle mining port with test/lifecycle inspection helpers. */
export interface IdleMiningPort extends IdleAcquisitionPort {
  whenIdle(): Promise<void>;
  lastResult(): unknown;
  isMining(): boolean;
}

/**
 * Builds the idle `acquisition` port (gather_nearby): find requested blocks via
 * raw `findBlocks`, walk to each with the navigation service, dig with raw
 * `interact({ action: 'dig_block' })`, and report the number of blocks actually
 * broken. The initial call returns a task-like `{ ok, taskId }` immediately so
 * the idle controller can adopt it; mining continues asynchronously and the
 * final outcome is observable through `lastResult()` / `whenIdle()`.
 */
export function createIdleMiningPort(options: {
  readonly backend: unknown;
  readonly navigation?: IdleNavigationServiceLike | null;
  readonly identity: SessionIdentity;
  readonly wait?: (ms: number) => Promise<void>;
  readonly zoneGuard?: SessionZoneGuard | null;
}): IdleMiningPort | null {
  const raw = isRecord(options.backend) ? options.backend : null;
  if (raw === null) return null;
  const findFn = asFunction(raw['findBlocks']);
  const interactFn = asFunction(raw['interact']);
  if (findFn === null || interactFn === null) return null;
  const navigation = options.navigation ?? null;
  const wait = options.wait ?? ((ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  let sequence = 0;
  let active: Promise<void> | null = null;
  let activeController: AbortController | null = null;
  let activeTaskId: string | null = null;
  let running = false;
  let last: unknown = null;

  function positionOf(row: unknown): { readonly x: number; readonly y: number; readonly z: number; readonly name: string } | null {
    if (!isRecord(row)) return null;
    const source = isRecord(row['pos']) ? row['pos'] : row;
    const x = Number(source['x']);
    const y = Number(source['y']);
    const z = Number(source['z']);
    if (![x, y, z].every((n) => Number.isFinite(n))) return null;
    const name = typeof row['name'] === 'string' ? row['name'] : (typeof row['block'] === 'string' ? row['block'] : '');
    return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), name };
  }

  return {
    isMining: (): boolean => running,
    lastResult: (): unknown => last,
    whenIdle: async (): Promise<void> => {
      if (active !== null) await active;
    },
    cancelActive: async (reason = 'IDLE_MINE_CANCELLED'): Promise<{ ok: boolean; cancelled: boolean; taskId: string | null }> => {
      const controller = activeController;
      const taskId = activeTaskId;
      if (!running || controller === null) {
        return { ok: true, cancelled: false, taskId: null };
      }
      if (!controller.signal.aborted) controller.abort(reason);
      if (navigation !== null && typeof navigation.stop === 'function') {
        try {
          await Promise.resolve(navigation.stop(undefined, reason));
        } catch {
          // ignore mining navigation stop failure
        }
      }
      return { ok: true, cancelled: true, taskId };
    },
    mine: async (request: IdleMineRequest): Promise<unknown> => {
      if (running) return { ok: false, reason: 'MINE_BUSY' };
      let found: unknown;
      try {
        found = await findFn.call(raw, {
          blocks: [...request.blocks],
          radius: request.radius,
          maxCount: Math.max(1, request.count * 3),
        });
      } catch (error: unknown) {
        return unsupported('FIND_BLOCKS_FAILED', { error: reasonOf(error) });
      }
      const rows: readonly unknown[] = isRecord(found) && Array.isArray(found['blocks'])
        ? found['blocks']
        : (Array.isArray(found) ? found : []);
      const targets: { readonly x: number; readonly y: number; readonly z: number; readonly name: string }[] = [];
      for (const row of rows) {
        const pos = positionOf(row);
        if (pos === null) continue;
        if (options.zoneGuard !== undefined && options.zoneGuard !== null) {
          if (!options.zoneGuard.checkAction(pos, 'enter').allowed) continue;
          if (!options.zoneGuard.checkAction(pos, 'mine', { blockName: pos.name }).allowed) continue;
        }
        targets.push(pos);
      }
      if (targets.length === 0) {
        last = { ok: false, reason: 'NO_BLOCKS_FOUND', blocks: [...request.blocks] };
        return last;
      }
      sequence += 1;
      const taskId = `idle-mine-${String(sequence)}`;
      const controller = new AbortController();
      const isAborted = (): boolean => controller.signal.aborted;
      const abortReason = (): string => (
        typeof controller.signal.reason === 'string' ? controller.signal.reason : 'CANCELLED'
      );
      const mineCtx: ActionContext = { identity: options.identity, signal: controller.signal };
      activeController = controller;
      activeTaskId = taskId;
      running = true;
      active = (async (): Promise<void> => {
        let mined = 0;
        const minedBlocks: { readonly x: number; readonly y: number; readonly z: number; readonly name: string }[] = [];
        let failure: string | null = null;
        try {
          for (const target of targets.slice(0, Math.max(1, request.count))) {
            if (isAborted()) {
              failure = abortReason();
              break;
            }
            if (navigation !== null && typeof navigation.goto === 'function') {
              try {
                const nav: unknown = await navigation.goto({
                  target: { kind: 'position', x: target.x, y: target.y, z: target.z },
                  range: 2,
                  timeoutMs: Math.max(1000, Math.min(request.timeoutMs, 8000)),
                  allowBreak: false,
                  allowPlace: false,
                  background: false,
                }, mineCtx);
                if (isAborted()) {
                  failure = abortReason();
                  break;
                }
                if (isRecord(nav) && nav['ok'] === false) {
                  failure = typeof nav['reason'] === 'string' ? nav['reason'] : 'NAVIGATION_FAILED';
                  break;
                }
              } catch (error: unknown) {
                failure = isAborted() ? abortReason() : reasonOf(error);
                break;
              }
            }
            if (isAborted()) {
              failure = abortReason();
              break;
            }
            try {
              const result: unknown = await interactFn.call(raw, {
                action: 'dig_block',
                x: target.x,
                y: target.y,
                z: target.z,
                ...(target.name !== '' ? { expectedBlock: target.name } : {}),
                timeoutMs: Math.max(1000, Math.min(request.timeoutMs, 10000)),
                signal: controller.signal,
              });
              if (isRecord(result) && result['ok'] === true) {
                mined += 1;
                minedBlocks.push(target);
              } else {
                failure = isRecord(result) && typeof result['reason'] === 'string' ? result['reason'] : 'DIG_FAILED';
                break;
              }
            } catch (error: unknown) {
              failure = isAborted() ? abortReason() : reasonOf(error);
              break;
            }
            if (request.waitMs > 0 && !isAborted()) await wait(request.waitMs);
          }
        } finally {
          running = false;
          if (activeController === controller) activeController = null;
          if (activeTaskId === taskId) activeTaskId = null;
          last = {
            ok: mined > 0,
            taskId,
            mined,
            blocks: minedBlocks,
            requested: request.count,
            collectRequested: request.collect,
            ...(failure !== null ? { reason: failure } : {}),
          };
        }
      })();
      return { ok: true, taskId, state: 'running', target: targets[0], targets: targets.length };
    },
  };
}

/**
 * Builds the idle `furnaces` port from an injected smelting service. The
 * service performs navigation/opening/collection/verification; this adapter
 * only maps the idle request to `{ action: 'collect', x, y, z }` and normalizes
 * the structured result. Returns null when no service is available.
 */
export function createIdleFurnacesPort(options: {
  readonly smelt: IdleFurnaceCollector | null | undefined;
  readonly identity: SessionIdentity;
}): IdleFurnacePort | null {
  const smelt = options.smelt ?? null;
  if (smelt === null) return null;
  const actionCtx: ActionContext = { identity: options.identity };
  return {
    collect: async (request): Promise<unknown> => {
      try {
        const result: unknown = await smelt.smelt(
          { action: 'collect', x: request.x, y: request.y, z: request.z },
          actionCtx,
        );
        const record = isRecord(result) ? result : {};
        if (record['ok'] === true) {
          return {
            ok: true,
            collected: isRecord(record['collected']) ? record['collected'] : {},
            ...(record['pos'] !== undefined ? { pos: record['pos'] } : {}),
            ...(record['action'] !== undefined ? { action: record['action'] } : {}),
          };
        }
        return {
          ok: false,
          reason: typeof record['reason'] === 'string' ? record['reason'] : 'FURNACE_COLLECT_FAILED',
        };
      } catch (error: unknown) {
        return unsupported('FURNACE_COLLECT_FAILED', { error: reasonOf(error) });
      }
    },
  };
}

export interface IdleRuntimeServices {
  readonly controller: IdleController;
  /** Enable the controller (starts its timer). Idempotent; resolves false on failure. */
  start(): Promise<boolean>;
  /** Disable the controller, preempt idle work and cancel runtime timers. */
  stop(): Promise<void>;
  /** Permanent idempotent teardown; never touches the backend/memory lifecycle. */
  dispose(): Promise<void>;
  isRunning(): boolean;
  isDisposed(): boolean;
  snapshot(): IdleRuntimeSnapshot;
  /** Refresh the cached world state used by the synchronous session port. */
  refreshState(): Promise<boolean>;
}

/**
 * Builds the idle `containers` port from a raw backend (`findBlocks`/`blocksAt`)
 * and an injected container snapshot reader (normally the acquisition runtime's
 * `readContainer`). Returns `null` when either capability is missing so the
 * controller reports the behavior as unavailable rather than fabricating data.
 */
export function createIdleContainersPort(options: {
  readonly backend: unknown;
  readonly readContainer: ContainerSnapshotReader;
  readonly identity: SessionIdentity;
  readonly scopeKey?: string;
}): IdleContainerPort | null {
  const raw = isRecord(options.backend) ? options.backend : null;
  if (raw === null) return null;
  const findFn = asFunction(raw['findBlocks']);
  if (findFn === null) return null;
  const reader = options.readContainer;
  const identity = options.identity;
  const actionCtx: ActionContext = { identity };
  const scopeKey = options.scopeKey
    ?? `${identity.serverKey}|${identity.dimension}${identity.worldId !== undefined ? `|${encodeURIComponent(identity.worldId)}` : ''}`;
  const scope = {
    serverKey: identity.serverKey,
    dimension: identity.dimension,
    ...(identity.worldId !== undefined ? { worldId: identity.worldId } : {}),
  };

  function blockPosOf(value: unknown): IdleVec3 | null {
    if (!isRecord(value)) return null;
    const nested = isRecord(value['pos']) ? value['pos'] : value;
    const x = Number(nested['x']);
    const y = Number(nested['y']);
    const z = Number(nested['z']);
    if (![x, y, z].every((n) => Number.isFinite(n))) return null;
    return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
  }

  return {
    scan: async (request): Promise<unknown> => {
      try {
        const result: unknown = await findFn.call(raw, {
          blocks: [...CONTAINER_BLOCKS],
          radius: request.radius,
          maxCount: request.maxCount,
        });
        const rows: readonly unknown[] = isRecord(result) && Array.isArray(result['blocks'])
          ? result['blocks']
          : (Array.isArray(result) ? result : []);
        const containers: { readonly pos: IdleVec3; readonly name: string; readonly indexed: boolean }[] = [];
        for (const row of rows) {
          const pos = blockPosOf(row);
          if (pos === null) continue;
          const name = isRecord(row) && typeof row['name'] === 'string' && row['name'] !== '' ? row['name'] : 'chest';
          containers.push({ pos, name, indexed: false });
        }
        return { ok: true, containers };
      } catch (error: unknown) {
        return unsupported('CONTAINER_SCAN_FAILED', { error: reasonOf(error) });
      }
    },
    inspect: async (request): Promise<unknown> => {
      try {
        const pos: IdleVec3 = {
          x: Math.floor(request.x),
          y: Math.floor(request.y),
          z: Math.floor(request.z),
        };
        let blockName = 'chest';
        const blocksFn = asFunction(raw['blocksAt']);
        if (blocksFn !== null) {
          try {
            const result: unknown = await blocksFn.call(raw, { positions: [pos] });
            const rows: readonly unknown[] = isRecord(result) && Array.isArray(result['blocks'])
              ? result['blocks']
              : (Array.isArray(result) ? result : []);
            const first = rows[0];
            if (isRecord(first) && typeof first['name'] === 'string' && first['name'] !== '') blockName = first['name'];
          } catch {
            // Block name is only a hint for the reader; opening still uses the position.
          }
        }
        const view: unknown = await reader({ position: pos, block: blockName, scopeKey, scope }, actionCtx);
        const slots: readonly unknown[] = isRecord(view) && Array.isArray(view['slots']) ? view['slots'] : [];
        const items: { readonly name: string; readonly count: number }[] = [];
        let totalItems = 0;
        for (const slot of slots) {
          if (!isRecord(slot)) continue;
          const item = isRecord(slot['item']) ? slot['item'] : null;
          if (item === null) continue;
          const name = typeof item['name'] === 'string' ? item['name'] : null;
          const count = Number(item['count']);
          if (name === null || name === '' || !Number.isFinite(count) || count <= 0) continue;
          items.push({ name, count });
          totalItems += count;
        }
        return {
          ok: true,
          inspected: [{ pos, block: blockName, totalItems, items }],
          inspectedCount: 1,
          recorded: { totalItems, block: blockName, pos },
        };
      } catch (error: unknown) {
        return unsupported('CONTAINER_INSPECT_FAILED', { error: reasonOf(error) });
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Small guards and helpers                                                   */
/* -------------------------------------------------------------------------- */

type UnknownFn = (...args: unknown[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFunction(value: unknown): UnknownFn | null {
  return typeof value === 'function' ? (value as UnknownFn) : null;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof value['then'] === 'function';
}

function reasonOf(error: unknown): string {
  if (isRecord(error)) {
    const details = isRecord(error['details']) ? error['details'] : null;
    const detailReason = details !== null ? details['reason'] : undefined;
    if (typeof detailReason === 'string' && detailReason !== '') return detailReason;
    if (typeof error['reason'] === 'string' && error['reason'] !== '') return error['reason'];
    if (typeof error['code'] === 'string' && error['code'] !== '') return error['code'];
  }
  if (error instanceof Error && error.message !== '') return error.message;
  if (typeof error === 'string' && error !== '') return error;
  return 'UNKNOWN_ERROR';
}

function unsupported(reason = 'UNSUPPORTED', extra: Readonly<Record<string, unknown>> = {}): IdleJsonRecord {
  return { ok: false, reason, ...extra };
}

function unwrapState(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const hasFlatState = ['health', 'food', 'oxygen', 'position', 'inWorld', 'dead', 'connected', 'game']
    .some((key) => key in value);
  if (!hasFlatState && isRecord(value['state'])) return value['state'];
  return value;
}

function extractEntityRows(value: unknown): readonly unknown[] | null {
  if (Array.isArray(value)) return value as readonly unknown[];
  if (!isRecord(value)) return null;
  const nearby = value['nearbyEntities'];
  if (Array.isArray(nearby)) return nearby as readonly unknown[];
  if (isRecord(nearby) && Array.isArray(nearby['entities'])) {
    return nearby['entities'] as readonly unknown[];
  }
  const entities = value['entities'];
  if (Array.isArray(entities)) return entities as readonly unknown[];
  if (isRecord(entities) && Array.isArray(entities['entities'])) {
    return entities['entities'] as readonly unknown[];
  }
  if (isRecord(value['result'])) return extractEntityRows(value['result']);
  if (isRecord(value['data'])) return extractEntityRows(value['data']);
  return null;
}

function readStatePosition(value: unknown): IdleVec3 | null {
  if (!isRecord(value)) return null;
  return readVec3(value['position']);
}

function defaultTimerScheduler(): IdleRuntimeTimerScheduler {
  return {
    schedule(delayMs: number, callback: () => void): () => void {
      const timer = setTimeout(callback, Math.max(0, delayMs));
      timer.unref();
      return (): void => {
        clearTimeout(timer);
      };
    },
    every(intervalMs: number, callback: () => void): () => void {
      const timer = setInterval(callback, Math.max(1, intervalMs));
      timer.unref();
      return (): void => {
        clearInterval(timer);
      };
    },
  };
}

function normalizeEquipDestination(destination: string): 'hand' | 'offhand' | 'head' | 'torso' | 'legs' | 'feet' | undefined {
  switch (destination) {
    case 'hand':
    case 'offhand':
    case 'head':
    case 'torso':
    case 'legs':
    case 'feet':
      return destination;
    default:
      return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createIdleRuntimeServices(options: CreateIdleRuntimeOptions): IdleRuntimeServices {
  const clock = options.clock;
  const logger = options.logger;
  const identity = options.identity;
  const overrides = options.overrides ?? {};
  const actionCtx: ActionContext = { identity };
  const raw: Record<string, unknown> | null = isRecord(options.backend)
    ? options.backend
    : (options.adapter !== undefined && options.adapter !== null && isRecord(options.adapter.backend)
      ? options.adapter.backend
      : null);
  const host: SessionToolHost | null = options.host ?? options.adapter?.host ?? null;
  const navigationService: IdleNavigationServiceLike | null = options.navigation ?? null;

  /* ------------------------------- counters ------------------------------- */

  let running = false;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let ticks = 0;
  let errors = 0;
  let stateReads = 0;
  let stateErrors = 0;
  let lastError: string | null = null;
  const stateCache: { has: boolean; value: unknown } = { has: false, value: null };

  function safeDebug(message: string, extra?: unknown): void {
    try {
      logger?.debug(message, extra);
    } catch {
      // Logging must never break idle ticks or lifecycle.
    }
  }

  function safeWarn(message: string, extra?: unknown): void {
    try {
      logger?.warn(message, extra);
    } catch {
      // Logging must never break idle ticks or lifecycle.
    }
  }

  /* ------------------------------ scheduler ------------------------------- */

  const baseScheduler: IdleRuntimeTimerScheduler = options.scheduler ?? defaultTimerScheduler();
  const pendingCancels = new Set<() => void>();
  let timersDisposed = false;

  function trackCancel(factory: () => () => void, onCancel?: () => void): () => void {
    if (timersDisposed) return (): void => undefined;
    let rawCancel: (() => void) | null = null;
    let cancelled = false;
    const cancel = (): void => {
      if (cancelled) return;
      cancelled = true;
      pendingCancels.delete(cancel);
      onCancel?.();
      if (rawCancel !== null) {
        try {
          rawCancel();
        } catch (error: unknown) {
          safeDebug('idle-runtime: timer cancel failed', { error: reasonOf(error) });
        }
      }
    };
    try {
      rawCancel = factory();
    } catch (error: unknown) {
      safeDebug('idle-runtime: timer schedule failed', { error: reasonOf(error) });
      return cancel;
    }
    pendingCancels.add(cancel);
    return cancel;
  }

  const scheduler: IdleSchedulerPort = {
    schedule(delayMs: number, callback: () => void): () => void {
      const delay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
      let cancel = (): void => undefined;
      const wrapped = (): void => {
        pendingCancels.delete(cancel);
        ticks += 1;
        try {
          callback();
        } catch (error: unknown) {
          errors += 1;
          lastError = reasonOf(error);
          safeWarn('idle-runtime: scheduled tick callback failed', { error: lastError });
        }
      };
      cancel = trackCancel((): (() => void) => {
        if (typeof baseScheduler.schedule === 'function') return baseScheduler.schedule(delay, wrapped);
        if (typeof baseScheduler.setTimeout === 'function') return baseScheduler.setTimeout(delay, wrapped);
        const timer = setTimeout(wrapped, delay);
        timer.unref();
        return (): void => {
          clearTimeout(timer);
        };
      });
      return cancel;
    },
    every(intervalMs: number, callback: () => void): () => void {
      const interval = Number.isFinite(intervalMs) ? Math.max(1, intervalMs) : 1;
      const wrapped = (): void => {
        try {
          callback();
        } catch (error: unknown) {
          errors += 1;
          lastError = reasonOf(error);
          safeWarn('idle-runtime: scheduled interval callback failed', { error: lastError });
        }
      };
      return trackCancel((): (() => void) => {
        if (typeof baseScheduler.every === 'function') return baseScheduler.every(interval, wrapped);
        const timer = setInterval(wrapped, interval);
        timer.unref();
        return (): void => {
          clearInterval(timer);
        };
      });
    },
  };

  function cancelAllTimers(): void {
    for (const cancel of [...pendingCancels]) {
      try {
        cancel();
      } catch (error: unknown) {
        safeDebug('idle-runtime: pending timer cancel failed', { error: reasonOf(error) });
      }
    }
    pendingCancels.clear();
  }

  /* ------------------------------ state/world ----------------------------- */

  async function readStateFromSource(): Promise<unknown> {
    if (raw !== null) {
      const stateFn = asFunction(raw['state']);
      if (stateFn !== null) return await stateFn.call(raw);
    }
    if (host !== null) return await host.observe({ action: 'state' }, actionCtx);
    return null;
  }

  let containerOpen = false;
  let screenRefreshInFlight = false;

  function refreshContainerOpen(): void {
    if (raw === null || screenRefreshInFlight) return;
    const screenFn = asFunction(raw['screen']);
    if (screenFn === null) return;
    try {
      const value: unknown = screenFn.call(raw);
      if (isPromiseLike(value)) {
        screenRefreshInFlight = true;
        void Promise.resolve(value)
          .then((resolved: unknown) => {
            containerOpen = isRecord(resolved) && resolved['open'] === true;
          })
          .catch((error: unknown) => {
            safeDebug('idle-runtime: screen read failed', { error: reasonOf(error) });
          })
          .finally(() => {
            screenRefreshInFlight = false;
          });
      } else {
        containerOpen = isRecord(value) && value['open'] === true;
      }
    } catch {
      containerOpen = false;
    }
  }

  async function refreshState(): Promise<boolean> {
    stateReads += 1;
    try {
      const value = await readStateFromSource();
      if (value === null || value === undefined) {
        stateErrors += 1;
        safeDebug('idle-runtime: state unavailable');
        return stateCache.has;
      }
      stateCache.value = unwrapState(value);
      stateCache.has = true;
      if (isRecord(stateCache.value) && typeof stateCache.value['containerOpen'] === 'boolean') {
        containerOpen = stateCache.value['containerOpen'];
      } else {
        refreshContainerOpen();
      }
      return true;
    } catch (error: unknown) {
      stateErrors += 1;
      lastError = reasonOf(error);
      safeDebug('idle-runtime: state refresh failed', { error: lastError });
      return stateCache.has;
    }
  }

  function cachedPosition(): IdleVec3 | null {
    return stateCache.has ? readStatePosition(stateCache.value) : null;
  }

  function defaultSessionPort(): IdleSessionPort {
    return {
      isConnected: (): boolean => {
        if (!stateCache.has || !isRecord(stateCache.value)) return true;
        return stateCache.value['connected'] !== false && stateCache.value['inWorld'] !== false;
      },
      hasOpenContainer: (): boolean => {
        if (stateCache.has && isRecord(stateCache.value) && typeof stateCache.value['containerOpen'] === 'boolean') {
          return stateCache.value['containerOpen'];
        }
        refreshContainerOpen();
        return containerOpen;
      },
      isScriptRunning: (): boolean => false,
      isQueueRunning: (): boolean => false,
      activeNavigationTask: (): IdleActiveTask | null => {
        if (navigationService === null || typeof navigationService.status !== 'function') return null;
        try {
          const value: unknown = navigationService.status();
          if (isPromiseLike(value) || !isRecord(value)) return null;
          if (value['running'] !== true) return null;
          const taskId = value['activeTaskId'] ?? value['taskId'];
          if (taskId === null || taskId === undefined || taskId === '') return null;
          return { taskId, state: 'running' };
        } catch (error: unknown) {
          safeDebug('idle-runtime: navigation status failed', { error: reasonOf(error) });
          return null;
        }
      },
      activeDriverTask: (): IdleActiveTask | null => null,
    };
  }

  function defaultWorldPort(): IdleWorldReadPort {
    return {
      readState: async (): Promise<unknown> => {
        await refreshState();
        return stateCache.has ? stateCache.value : null;
      },
      observeEntities: async (radius: number): Promise<unknown> => {
        if (raw === null) return null;
        const observeFn = asFunction(raw['observe']);
        if (observeFn !== null) {
          try {
            const result: unknown = await observeFn.call(raw, {
              includeBlocks: false,
              includeInventory: false,
              includeEntities: true,
              entityRadius: radius,
              chatLimit: 0,
            });
            const rows = extractEntityRows(result);
            if (rows !== null) return { nearbyEntities: { entities: rows } };
          } catch (error: unknown) {
            safeDebug('idle-runtime: observeEntities failed', { error: reasonOf(error) });
          }
        }
        const entitiesFn = asFunction(raw['entities']);
        if (entitiesFn !== null) {
          try {
            const result: unknown = await entitiesFn.call(raw, { radius });
            const rows = extractEntityRows(result);
            if (rows !== null) return { nearbyEntities: { entities: rows } };
          } catch (error: unknown) {
            safeDebug('idle-runtime: entities failed', { error: reasonOf(error) });
          }
        }
        return null;
      },
      findBlocks: async (query: IdleFindBlocksQuery): Promise<unknown> => {
        if (raw === null) return null;
        const findFn = asFunction(raw['findBlocks']);
        if (findFn === null) return null;
        try {
          return await findFn.call(raw, {
            blocks: [...query.blocks],
            radius: query.radius,
            maxCount: query.maxCount,
          });
        } catch (error: unknown) {
          safeDebug('idle-runtime: findBlocks failed', { error: reasonOf(error) });
          return null;
        }
      },
      blocksAt: async (positions: readonly IdleVec3[]): Promise<unknown> => {
        if (raw === null) return null;
        const blocksFn = asFunction(raw['blocksAt']);
        if (blocksFn === null) return null;
        try {
          return await blocksFn.call(raw, { positions: positions.map((pos) => ({ x: pos.x, y: pos.y, z: pos.z })) });
        } catch (error: unknown) {
          safeDebug('idle-runtime: blocksAt failed', { error: reasonOf(error) });
          return null;
        }
      },
      look: async (request: IdleLookRequest): Promise<unknown> => {
        if (raw !== null) {
          const lookFn = asFunction(raw['look']);
          if (lookFn !== null) {
            const args: Record<string, unknown> = {};
            if (request.yaw !== undefined) args['yaw'] = request.yaw;
            if (request.pitch !== undefined) args['pitch'] = request.pitch;
            if (args['yaw'] === undefined && args['pitch'] === undefined) {
              const angles = angleTowards(request);
              if (angles !== null) {
                args['yaw'] = angles.yaw;
                args['pitch'] = angles.pitch;
              }
            }
            if (args['yaw'] !== undefined || args['pitch'] !== undefined) {
              try {
                return await lookFn.call(raw, args);
              } catch (error: unknown) {
                safeDebug('idle-runtime: look failed', { error: reasonOf(error) });
              }
            }
          }
        }
        if (host !== null) {
          try {
            return await host.look({
              ...(request.yaw !== undefined ? { yaw: request.yaw } : {}),
              ...(request.pitch !== undefined ? { pitch: request.pitch } : {}),
              ...(request.x !== undefined && request.y !== undefined && request.z !== undefined
                ? { target: { kind: 'position' as const, x: request.x, y: request.y, z: request.z } }
                : {}),
            }, actionCtx);
          } catch (error: unknown) {
            safeDebug('idle-runtime: host look failed', { error: reasonOf(error) });
          }
        }
        return unsupported('LOOK_UNAVAILABLE');
      },
    };
  }

  function angleTowards(request: IdleLookRequest): { readonly yaw: number; readonly pitch: number } | null {
    if (request.x === undefined || request.y === undefined || request.z === undefined) return null;
    const position = cachedPosition();
    if (position === null) return null;
    const dx = request.x - position.x;
    const dy = request.y - position.y;
    const dz = request.z - position.z;
    const horizontal = Math.hypot(dx, dz);
    if (horizontal < 1e-6 && Math.abs(dy) < 1e-6) return null;
    return {
      yaw: (Math.atan2(dz, dx) * 180) / Math.PI - 90,
      pitch: (-Math.atan2(dy, horizontal) * 180) / Math.PI,
    };
  }

  function defaultNavigationPort(): IdleNavigationPort {
    return {
      goto: async (request: IdleGotoRequest): Promise<unknown> => {
        if (navigationService === null) return unsupported('NAVIGATION_UNAVAILABLE');
        const y = request.y ?? request.requiredY ?? cachedPosition()?.y;
        if (y === undefined || !Number.isFinite(y)) return unsupported('POSITION_UNAVAILABLE');
        const args: GotoArgs = {
          target: { kind: 'position', x: request.x, y, z: request.z },
          range: request.range ?? 1,
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
          allowBreak: request.allowBreak === true,
          allowPlace: request.allowPlace === true,
          background: true,
        };
        try {
          return await navigationService.goto(args, actionCtx);
        } catch (error: unknown) {
          safeDebug('idle-runtime: navigation goto failed', { error: reasonOf(error) });
          return unsupported(reasonOf(error));
        }
      },
      stop: async (request: IdleStopRequest): Promise<unknown> => {
        if (navigationService === null || typeof navigationService.stop !== 'function') {
          return unsupported('NAVIGATION_UNAVAILABLE');
        }
        try {
          return await navigationService.stop(request.taskId, request.cancelReason);
        } catch (error: unknown) {
          safeDebug('idle-runtime: navigation stop failed', { error: reasonOf(error) });
          return unsupported(reasonOf(error));
        }
      },
    };
  }

  /* ------------------------------ inventory ------------------------------- */

  function defaultInventoryPort(): IdleInventoryPort {
    return {
      snapshot: async (): Promise<unknown> => {
        try {
          if (raw !== null) {
            const inventoryFn = asFunction(raw['inventory']);
            if (inventoryFn !== null) return await inventoryFn.call(raw);
          }
          if (host !== null) return await host.inventory({ action: 'summary' }, actionCtx);
        } catch (error: unknown) {
          safeDebug('idle-runtime: inventory snapshot failed', { error: reasonOf(error) });
        }
        return null;
      },
      equip: async (request): Promise<unknown> => {
        try {
          if (raw !== null) {
            const equipFn = asFunction(raw['equip']);
            if (equipFn !== null) {
              return await equipFn.call(raw, { item: request.item, destination: request.destination });
            }
          }
          if (host !== null) {
            const destination = normalizeEquipDestination(request.destination);
            return await host.inventory({
              action: 'equip',
              item: request.item,
              ...(destination !== undefined ? { destination } : {}),
            }, actionCtx);
          }
        } catch (error: unknown) {
          safeDebug('idle-runtime: equip failed', { error: reasonOf(error) });
          return unsupported(reasonOf(error));
        }
        return unsupported('UNSUPPORTED');
      },
    };
  }

  /* ------------------------- memory / perception ports -------------------- */

  const memory: IdleRuntimeMemoryLike | null = options.memory ?? null;

  function defaultWorldMemoryPort(): IdleWorldMemoryPort | null {
    const world = memory?.world ?? null;
    if (world === null) return null;
    return {
      findStructures: (query): Promise<readonly unknown[]> | readonly unknown[] =>
        world.findStructures({ scope: query.scope, limit: query.limit }),
      ...(typeof world.findPlacements === 'function'
        ? {
          findPlacements: (query: { readonly scope: MemoryScope; readonly limit: number }): Promise<readonly unknown[]> | readonly unknown[] =>
            world.findPlacements?.({ scope: query.scope, limit: query.limit }) ?? [],
        }
        : {}),
    };
  }

  function defaultChestMemoryPort(): IdleChestMemoryPort | null {
    const chests = memory?.chests ?? null;
    if (chests === null) return null;
    return {
      countNearby: async (query): Promise<number | null> => {
        const origin = cachedPosition();
        const entries = await chests.listNearby({
          serverKey: query.scope.serverKey,
          dimension: query.scope.dimension,
          ...(query.scope.worldId !== undefined ? { worldId: query.scope.worldId } : {}),
          ...(origin !== null ? { origin } : {}),
          ...(query.radius !== undefined && query.radius !== null ? { radius: query.radius } : {}),
        });
        return entries.length;
      },
    };
  }

  function threatRefs(rows: readonly unknown[]): readonly IdleThreatRef[] {
    const selfPos = cachedPosition();
    const out: IdleThreatRef[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const targetRec = isRecord(row['target']) ? row['target'] : null;
      const targetName = targetRec !== null && typeof targetRec['name'] === 'string'
        ? targetRec['name']
        : (typeof row['id'] === 'string' ? row['id'] : null);
      const priority = typeof row['priority'] === 'string' ? row['priority'] : null;
      const pos = readVec3(row['position']);
      const distance = pos !== null && selfPos !== null
        ? Math.hypot(pos.x - selfPos.x, pos.y - selfPos.y, pos.z - selfPos.z)
        : null;
      out.push({ target: targetName, priority, distance });
    }
    return out;
  }

  function defaultWaypointsPort(): IdleWaypointPort {
    const store = new Map<string, { readonly name: string; readonly position: IdleVec3; readonly dimension?: string }>();
    return {
      get: (name: string): unknown => {
        const key = name.trim().toLowerCase();
        return store.get(key) ?? null;
      },
      setHome: (request): unknown => {
        const pos = request.x !== undefined && request.y !== undefined && request.z !== undefined
          ? { x: request.x, y: request.y, z: request.z }
          : cachedPosition();
        if (pos === null) return unsupported('POSITION_UNAVAILABLE');
        const entry = {
          name: 'home',
          position: { ...pos },
          ...(request.note !== undefined ? { note: request.note } : {}),
        };
        store.set('home', entry);
        return { ok: true, waypoint: entry };
      },
    };
  }

  function defaultPerceptionPort(): IdlePerceptionPort | null {
    const bridge = options.protocolPerception ?? null;
    const worldModel = options.worldModel ?? null;
    const ownerName = typeof options.owner === 'string' && options.owner.trim() !== '' ? options.owner.trim() : null;
    if (bridge === null && worldModel === null && ownerName === null) return null;
    return {
      ...(ownerName !== null
        ? {
            owner: () => ({
              name: ownerName,
              position: null,
              present: true,
              trust: 'owner' as const,
            }),
          }
        : {}),
      ...(worldModel !== null
        ? {
            hotspots: () => {
              try {
                const rows = worldModel.hotspots(clock.nowMs());
                return rows
                  .filter((row): row is Record<string, unknown> => isRecord(row))
                  .map((row) => ({
                    kind: typeof row['type'] === 'string' ? row['type'] : 'hotspot',
                    label: typeof row['label'] === 'string' ? row['label'] : null,
                    position: readVec3(row['position'] ?? row['centroid'] ?? row['pos']),
                    affiliation: typeof row['affiliation'] === 'string' ? row['affiliation'] : null,
                  }))
                  .filter((item) => item.position !== null);
              } catch (error: unknown) {
                safeDebug('idle-runtime: world hotspots failed', { error: reasonOf(error) });
                return [];
              }
            },
          }
        : {}),
      ...(bridge !== null
        ? {
            threats: (): readonly IdleThreatRef[] => {
              try {
                return threatRefs(bridge.threats(clock.nowMs()));
              } catch (error: unknown) {
                safeDebug('idle-runtime: protocol threats failed', { error: reasonOf(error) });
                return [];
              }
            },
          }
        : {}),
    };
  }

  /* -------------------------- default unsupported ------------------------- */

  const unsupportedAcquisition: IdleAcquisitionPort = {
    mine: (): unknown => unsupported('UNSUPPORTED_ACQUISITION'),
  };
  const unsupportedContainers: IdleContainerPort = {
    scan: (): unknown => unsupported('UNSUPPORTED_CONTAINER_SCAN'),
    inspect: (): unknown => unsupported('UNSUPPORTED_CONTAINER_INSPECT'),
  };
  const unsupportedFurnaces: IdleFurnacePort = {
    collect: (): unknown => unsupported('UNSUPPORTED_FURNACE_COLLECT'),
  };
  const unsupportedRest: IdleRestPort = {
    sleep: (): unknown => unsupported('UNSUPPORTED_SLEEP'),
  };
  const unsupportedScripts: IdleScriptPort = {
    runScript: (): unknown => unsupported('UNSUPPORTED_SCRIPT_SANDBOX'),
    runSteps: (): unknown => unsupported('UNSUPPORTED_SCRIPT_SANDBOX'),
    runCustomTool: (): unknown => unsupported('UNSUPPORTED_CUSTOM_TOOL'),
  };

  /* ------------------------------ resolve ports --------------------------- */

  const sessionPort: IdleSessionPort = overrides.session ?? defaultSessionPort();
  const worldPort: IdleWorldReadPort = overrides.world ?? defaultWorldPort();
  const inventoryPort: IdleInventoryPort = overrides.inventory ?? defaultInventoryPort();
  const navigationPort: IdleNavigationPort = overrides.navigation ?? defaultNavigationPort();
  const knowledgePort: IdleKnowledgePort = overrides.knowledge ?? defaultIdleKnowledgePort;
  const planRepository: IdlePlanRepositoryPort = overrides.planRepository
    ?? options.planRepository
    ?? new InMemoryIdlePlanRepository();

  function resolveOptional<T>(override: T | null | undefined, fallback: T | null): T | null {
    if (override !== undefined) return override;
    return fallback;
  }

  const defaultAcquisition = createIdleMiningPort({
    backend: raw,
    navigation: navigationService,
    identity,
    ...(options.miningWait !== undefined ? { wait: options.miningWait } : {}),
    ...(options.zoneGuard !== undefined ? { zoneGuard: options.zoneGuard } : {}),
  });
  const acquisitionPort = resolveOptional(overrides.acquisition, defaultAcquisition ?? unsupportedAcquisition);
  const defaultContainers = options.readContainer !== undefined && options.readContainer !== null
    ? createIdleContainersPort({
        backend: raw,
        readContainer: options.readContainer,
        identity,
        ...(options.scopeKey !== undefined ? { scopeKey: options.scopeKey } : {}),
      })
    : null;
  const containersPort = resolveOptional(overrides.containers, defaultContainers ?? unsupportedContainers);
  const defaultFurnaces = createIdleFurnacesPort({ smelt: options.smelt ?? null, identity });
  const furnacesPort = resolveOptional(overrides.furnaces, defaultFurnaces ?? unsupportedFurnaces);
  const defaultRest = createIdleRestPort({
    backend: raw,
    navigation: navigationService,
    identity,
    ...(options.restWait !== undefined ? { wait: options.restWait } : {}),
    ...(options.zoneGuard !== undefined ? { zoneGuard: options.zoneGuard } : {}),
  });
  const restPort = resolveOptional(overrides.rest, defaultRest ?? unsupportedRest);
  const defaultScripts = options.scriptSandbox !== undefined && options.scriptSandbox !== null
    && options.scriptInvoker !== undefined && options.scriptInvoker !== null
    ? createIdleScriptsPort({
        identity,
        sandbox: options.scriptSandbox,
        invoker: options.scriptInvoker,
        allowedTools: options.scriptAllowedTools ?? [],
      })
    : null;
  const scriptsPort = resolveOptional(overrides.scripts, defaultScripts ?? unsupportedScripts);
  const customToolsPort: IdleCustomToolPort | null = overrides.tools ?? null;
  const waypointsPort: IdleWaypointPort | null = overrides.waypoints !== undefined
    ? overrides.waypoints
    : (options.waypoints ?? defaultWaypointsPort());
  const worldMemoryPort = resolveOptional(overrides.worldMemory, defaultWorldMemoryPort());
  const chestMemoryPort = resolveOptional(overrides.chestMemory, defaultChestMemoryPort());
  const perceptionPort = resolveOptional(overrides.perception, defaultPerceptionPort());
  const reflexPort = overrides.reflex !== undefined
    ? overrides.reflex
    : (options.reflexEngine !== undefined && options.reflexEngine !== null
      ? createIdleReflexAdapter(options.reflexEngine)
      : null);

  const eventSink = options.onEvent;
  const eventsPort: IdleEventPort = overrides.events ?? {
    emit(type: string, data: Readonly<Record<string, unknown>>): void {
      try {
        eventSink?.(type, data);
      } catch (error: unknown) {
        safeDebug('idle-runtime: event sink failed', { error: reasonOf(error) });
      }
      safeDebug(`idle-runtime: event ${type}`, data);
    },
  };

  /** Capability probe used when listing presets (honest about degraded ports). */
  const capabilities = {
    hasBehavior(behavior: IdleBehaviorId): boolean {
      switch (behavior) {
        case 'self_defense':
        case 'night_safety':
          return reflexPort !== null;
        case 'gather_nearby':
          return acquisitionPort !== null && acquisitionPort !== unsupportedAcquisition && navigationService !== null;
        case 'inspect_chest':
          return containersPort !== null && containersPort !== unsupportedContainers;
        case 'collect_furnace':
          return furnacesPort !== null && furnacesPort !== unsupportedFurnaces;
        case 'auto_sleep':
          return restPort !== null && restPort !== unsupportedRest;
        case 'tend_farm':
          return overrides.navigation?.navAction !== undefined;
        case 'script':
          return scriptsPort !== null && scriptsPort !== unsupportedScripts;
        case 'custom_tool':
          return customToolsPort !== null && typeof scriptsPort?.runCustomTool === 'function';
        case 'follow_player':
        case 'collect_drops':
        case 'explore':
        case 'wander':
          return navigationService !== null || overrides.navigation !== undefined;
        case 'look_around':
          return true;
        default:
          return true;
      }
    },
  };

  /* ------------------------------ controller ------------------------------ */

  const deps: IdleControllerDeps = {
    clock,
    ids: options.ids,
    scheduler,
    session: sessionPort,
    world: worldPort,
    inventory: inventoryPort,
    navigation: navigationPort,
    identity,
    ...(logger !== undefined ? { logger } : {}),
    events: eventsPort,
    knowledge: knowledgePort,
    planRepository,
    capabilities,
    ...(reflexPort !== null ? { reflex: reflexPort } : {}),
    ...(acquisitionPort !== null ? { acquisition: acquisitionPort } : {}),
    ...(containersPort !== null ? { containers: containersPort } : {}),
    ...(restPort !== null ? { rest: restPort } : {}),
    ...(furnacesPort !== null ? { furnaces: furnacesPort } : {}),
    ...(scriptsPort !== null ? { scripts: scriptsPort } : {}),
    ...(customToolsPort !== null ? { tools: customToolsPort } : {}),
    ...(waypointsPort !== null ? { waypoints: waypointsPort } : {}),
    ...(worldMemoryPort !== null ? { worldMemory: worldMemoryPort } : {}),
    ...(chestMemoryPort !== null ? { chestMemory: chestMemoryPort } : {}),
    ...(perceptionPort !== null ? { perception: perceptionPort } : {}),
    ...(options.onOpportunity !== undefined ? { onOpportunity: options.onOpportunity } : {}),
    ...(options.random !== undefined ? { random: options.random } : {}),
  };
  const controller: IdleController = createIdleController(deps);

  /* ------------------------------- lifecycle ------------------------------ */

  async function start(): Promise<boolean> {
    if (disposed) return false;
    if (running) return true;
    try {
      if (options.preset !== undefined) {
        await controller.handle({ preset: options.preset, enabled: true });
      } else {
        await controller.start();
      }
      if (isDisposed()) {
        await controller.stop().catch((error: unknown) => {
          safeDebug('idle-runtime: rollback stop failed', { error: reasonOf(error) });
        });
        return false;
      }
      running = true;
      return true;
    } catch (error: unknown) {
      errors += 1;
      lastError = reasonOf(error);
      running = false;
      safeWarn('idle-runtime: start failed', { error: lastError, preset: options.preset ?? DEFAULT_IDLE_PRESET });
      return false;
    }
  }

  async function stop(): Promise<void> {
    if (disposed) return;
    running = false;
    try {
      await controller.stop();
    } catch (error: unknown) {
      errors += 1;
      lastError = reasonOf(error);
      safeWarn('idle-runtime: stop failed', { error: lastError });
    }
    cancelAllTimers();
  }

  function dispose(): Promise<void> {
    if (disposePromise !== null) return disposePromise;
    disposePromise = (async (): Promise<void> => {
      await stop();
      timersDisposed = true;
      cancelAllTimers();
      disposed = true;
      running = false;
      stateCache.has = false;
      stateCache.value = null;
    })();
    return disposePromise;
  }

  function snapshot(): IdleRuntimeSnapshot {
    const summary = controller.summary();
    return {
      running: running && !disposed,
      disposed,
      enabled: summary.enabled,
      active: summary.active,
      preset: summary.preset,
      lifecycleState: summary.lifecycleState,
      ticks,
      errors,
      stateReads,
      stateErrors,
      activeTimers: pendingCancels.size,
      lastError,
      summary,
    };
  }

  function isDisposed(): boolean {
    return disposed;
  }

  return {
    controller,
    start,
    stop,
    dispose,
    isRunning: (): boolean => running && !disposed,
    isDisposed: (): boolean => disposed,
    snapshot,
    refreshState,
  };
}
