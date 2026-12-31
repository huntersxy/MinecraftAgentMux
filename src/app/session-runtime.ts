/**
 * Session-level composition root for the redesigned runtime.
 *
 * A session runtime owns everything that lives for one game connection:
 *  - the raw-backend adapter and its tool host/navigation/world bridge;
 *  - the in-memory `WorldModel`, `MapService` (live world + preloaded atlas
 *    hotspots), `SearchService`, `PassivePerceptionRuntime` and `ContextBroker`;
 *  - the bound `ToolRuntime` (base 21 tools + dynamic domain entries) with a
 *    deferred `PresetToolInvoker` that resolves to that runtime after binding.
 *
 * Process-wide collaborators (`ProcessCore`: DB/pool, memory, atlas/preset
 * repositories, preset registry/sandbox, compat adapter context) are injected
 * and shared. `dispose()` stops session timers/tasks only; it never closes the
 * process core, its database/pool or the memory module.
 *
 * The factory is async so persisted atlas hotspots and terrain/coverage raster
 * summaries (`atlas_cells` / `atlas_coverage`) can be preloaded before the map
 * service is built (projection: `runtime/adapters/atlas-map-source.ts`).
 */
import type {
  ActionContext,
  AdapterContextPort,
  AdapterPlayerRef,
  LoggerPort,
  PlatformPorts,
  SessionIdentity,
} from '../ports/index.ts';
import { AgentError, CODES } from '../shared/errors.ts';
import type { DroneVoxelSnapshot } from '../runtime/render/drone-png.ts';
import { DroneReplayRecorder } from '../runtime/render/drone-replay.ts';
import { CompatAssetCache } from '../runtime/render/asset-cache.ts';
import {
  VoxelChunkStore,
  type LiveChunkCaptureResult,
  type StoredVoxelEntity,
} from '../runtime/adapters/voxel-chunk-store.ts';
import { AsyncPathPlanner } from '../runtime/navigation/async-path-planner.ts';
import type {
  PresetExecutionDeps,
  PresetRegistry,
  PresetRepository,
  PresetSandboxPort,
  PresetToolInvoker,
} from '../modules/automation/index.ts';
import {
  nextRevision,
  nextTimestampIso,
  worldLocalSyncKey,
  type KnowledgeSyncRepository,
  type MemoryModule,
  type MemoryRepository,
  type ServerModContext,
} from '../modules/memory/index.ts';
import {
  CompatKnowledgeSyncClient,
  type KnowledgeSyncResult,
} from '../runtime/adapters/compat-knowledge-sync.ts';
import {
  createContextBroker,
  createMapService,
  createPassivePerception,
  createZoneManager,
  isNaturalMiningTarget,
  normalizePerceptionScope,
  perceptionScopeKey,
  WorldModel,
  type AtlasRepository,
  type BlockSample,
  type ContextBroker,
  type ContextProvider,
  type MapCoverageInput,
  type MapDataSource,
  type MapHotspot,
  type MapLiveEntity,
  type MapService,
  type MapTerrainInput,
  type NormalizedActionEvent,
  type NormalizedSnapshot,
  type OwnershipEvidence,
  type PassiveIngestResult,
  type PassivePerceptionRuntime,
  type PassiveSchedulerPort,
  type PassiveThreatSource,
  type PassiveTickResult,
  type PerceivedPlace,
  type PlayerIdentityConfig,
  type RawSignObservation,
  type ThreatSignal,
  type Vec3,
  type WorldSignalScope,
  type ZoneManager,
} from '../modules/perception/index.ts';
import {
  createSearchService,
  type GetItemExecutionPort,
  type LiveContainerScannerPort,
  type MemoryChestPort,
  type SearchService,
} from '../modules/acquisition/index.ts';
import type { NavigationToolService } from '../runtime/tools/index.ts';
import type {
  ProtocolPerceptionBridge,
  ProtocolPerceptionScheduler,
  ProtocolPerceptionTickResult,
  ProtocolSelfSnapshot,
  ReflexRuntimeServices,
  CreateReflexRuntimeOptions,
  CreateIdleRuntimeOptions,
  IdleRuntimeServices,
  GameEventBridge,
  GameEventEnvelope,
  GameEventBridgePollScheduler,
  SessionBackendAdapter,
  BackendSleep,
  ContainerSnapshotReader,
  RawGameBackend,
} from '../runtime/backends/index.ts';
import {
  createAcquisitionRuntimeServices,
  createBuildingRuntimeService,
  createIdleRuntimeServices,
  createGameEventBridge,
  createProtocolContextProviders,
  createProtocolPerceptionBridge,
  createReflexRuntimeServices,
  createSessionBackendAdapter,
  resolveBackend,
} from '../runtime/backends/index.ts';
import type { BuildingService } from '../modules/building/index.ts';
import type { ReflexEngine } from '../modules/reflex/index.ts';
import type { IdleController } from '../modules/idle/index.ts';
import { loadAtlasMapData, type AtlasMapData } from '../runtime/adapters/atlas-map-source.ts';
import {
  createMemoryContextProviders,
  type MemoryContextSource,
} from '../runtime/adapters/memory-context-provider.ts';
import { createPerceptionMemorySink } from '../runtime/adapters/perception-memory-sink.ts';
import { createAtlasTerrainWriter } from '../runtime/adapters/atlas-terrain-writer.ts';
import {
  bindToolRuntime,
  createRuntimePresetToolInvoker,
  type BindToolRuntimeOptions,
  type CraftToolService,
  type InventoryToolService,
  type SessionToolHost,
  type SmeltToolService,
  type ToolProfileMap,
} from '../runtime/tools/index.ts';
import { TOOL_ERROR_CODES } from '../tools/core/index.ts';
import { createPresetSandbox } from '../runtime/sandbox/preset-sandbox.ts';
import { SurvivalTask } from '../runtime/tools/survival-task.ts';
import type {
  ToolAudience,
  ToolCallContext,
  ToolCallResult,
  ToolCaller,
  ToolExecutionGate,
  ToolRegistry,
  ToolRuntime,
} from '../tools/core/index.ts';

/* -------------------------------------------------------------------------- */
/* Process/session dependency contracts                                       */
/* -------------------------------------------------------------------------- */

/**
 * Narrow process-core view needed by a session. A full `ProcessCore` is
 * structurally assignable; tests may pass only these fields.
 */
export interface SessionCoreDeps {
  readonly platform: PlatformPorts;
  readonly memory?: MemoryModule | null;
  readonly memoryRepository?: MemoryRepository | null;
  readonly knowledgeSyncRepository?: KnowledgeSyncRepository | null;
  readonly atlasRepository?: AtlasRepository | null;
  readonly presetRepository?: PresetRepository | null;
  readonly presetRegistry?: PresetRegistry | null;
  readonly presetSandbox?: PresetSandboxPort;
  readonly adapterContext?: AdapterContextPort | null;
}

/** Owner player identity used by context snapshots and passive normalization. */
export interface SessionOwnerRef {
  readonly name?: string;
  readonly uuid?: string;
}

/**
 * Narrow navigation surface consumed by the session runtime. A real
 * `NavigationService` satisfies it; tests may inject only `goto`/`follow`
 * (optionally `stop`).
 */
export interface SessionNavigationOverride extends NavigationToolService {
  isBusy?(): Promise<boolean>;
  stop?(taskId?: string, cancelReason?: string): unknown;
  status?(taskId?: string): unknown;
}

/** Optional preset execution services (a real `AcquisitionService` satisfies this). */
export type SessionAcquisitionToolService = CraftToolService & SmeltToolService;

/** Passive perception options accepted by the session composition root. */
export interface SessionPassiveOptions {
  /** Defaults to true: create the runtime (it never polls without an adapter/source). */
  readonly enabled?: boolean;
  readonly scheduler?: PassiveSchedulerPort;
  readonly intervalMs?: number;
  readonly snapshotTargets?: readonly AdapterPlayerRef[];
  readonly threatSource?: PassiveThreatSource;
  readonly onOwnershipEvidence?: (evidence: OwnershipEvidence, placeIds: readonly string[]) => void;
  readonly resolvePlaceIds?: (
    evidence: OwnershipEvidence,
    places: readonly PerceivedPlace[],
  ) => readonly string[];
  readonly onEvent?: (event: NormalizedActionEvent) => void;
  readonly onSnapshot?: (snapshot: NormalizedSnapshot) => void;
  readonly onTick?: (result: PassiveTickResult) => void;
}

/** Optional protocol perception bridge controls accepted by the session composition root. */
export interface SessionProtocolPerceptionOptions {
  /** Defaults to true: a bridge is created whenever a raw backend exists. */
  readonly enabled?: boolean;
  readonly scheduler?: ProtocolPerceptionScheduler;
  readonly stateIntervalMs?: number;
  readonly sampleIntervalMs?: number;
  readonly blockRadius?: number;
  readonly sampleRadius?: number;
  readonly blockVerticalBelow?: number;
  readonly blockVerticalAbove?: number;
  readonly maxBlockSamples?: number;
  readonly hostileRange?: number;
  readonly threatTtlMs?: number;
  readonly stateFreshnessMs?: number;
  readonly includeBlocks?: boolean;
  readonly includeEntities?: boolean;
  readonly onThreat?: (threat: ThreatSignal) => void;
  readonly onSnapshot?: (snapshot: ProtocolSelfSnapshot) => void;
  readonly onBlockSamples?: (samples: readonly BlockSample[]) => void | Promise<void>;
}

/** Optional reflex runtime controls accepted by the session composition root. */
export type SessionReflexOptions = Omit<
  Partial<CreateReflexRuntimeOptions>,
  'backend' | 'adapter' | 'host' | 'navigation' | 'clock' | 'logger' | 'identity'
> & {
  /** Defaults to true: a reflex runtime is created whenever a raw backend exists. */
  readonly enabled?: boolean;
};

/** Optional idle ambient-runtime controls accepted by the session composition root. */
export type SessionIdleOptions = Omit<
  Partial<CreateIdleRuntimeOptions>,
  | 'backend'
  | 'adapter'
  | 'host'
  | 'navigation'
  | 'clock'
  | 'ids'
  | 'logger'
  | 'identity'
  | 'reflexEngine'
  | 'protocolPerception'
  | 'memory'
> & {
  /** Defaults to true: an idle runtime is created whenever a raw backend exists. */
  readonly enabled?: boolean;
  /**
   * Optional initial posture resolver consulted when the session starts.
   * Returning `{ posture: 'off' }` leaves ambient idle disabled (survival
   * reflexes still run); returning a preset name applies it instead of the
   * default preset.
   */
  readonly resolveInitialPosture?: () => { readonly posture: string; readonly owner?: string | null } | null;
};

/** Optional service overrides; takes precedence over top-level convenience options. */
export interface SessionServiceOverrides {
  readonly host?: SessionToolHost | null;
  readonly navigation?: SessionNavigationOverride | null;
  readonly search?: SearchService | null;
  readonly acquisition?: SessionAcquisitionToolService | null;
  readonly craft?: CraftToolService | null;
  readonly smelt?: SmeltToolService | null;
  readonly inventory?: InventoryToolService | null;
  readonly presetRegistry?: PresetRegistry | null;
  /** Optional container snapshot reader enabling live container scans. */
  readonly containerReader?: ContainerSnapshotReader;
  readonly liveScanner?: LiveContainerScannerPort | null;
  readonly memoryChests?: MemoryChestPort | null;
  readonly getExecutor?: GetItemExecutionPort | null;
  /** Memory RAG source for context hints; `null` disables memory hints. */
  readonly memoryContext?: MemoryContextSource | null;
  readonly contextProviders?: readonly ContextProvider[];
}

export interface SessionRuntimeOptions {
  /** Process-wide collaborators (a `ProcessCore` or a narrow fake). */
  readonly core: SessionCoreDeps;
  /** Connected raw game backend (Mineflayer/HeadlessMC/fake); omit for headless tests. */
  readonly backend?: unknown;
  /** Session identity used for scope, ActionContext and tool calls. */
  readonly identity: SessionIdentity;
  readonly owner?: SessionOwnerRef;
  /** Alias of `owner`; wins when both are provided. */
  readonly ownerConfig?: SessionOwnerRef;
  /** Optional perception scope override for map scenes and passive signals (defaults to identity). */
  readonly scope?: WorldSignalScope;
  /** Companion/self player name for passive normalization. */
  readonly username?: string;
  /** Server-observed actor token for private zones; independent of display labels. */
  readonly zoneActorRef?: string;
  /** Injected navigation service (overrides the adapter-backed navigation). */
  readonly navigation?: SessionNavigationOverride | null;
  /** Injected search service (overrides the atlas/live-scanner-backed service). */
  readonly searchService?: SearchService | null;
  readonly acquisition?: SessionAcquisitionToolService | null;
  readonly craft?: CraftToolService | null;
  readonly smelt?: SmeltToolService | null;
  readonly inventory?: InventoryToolService | null;
  /** Override/disable the preset registry (defaults to `core.presetRegistry`). */
  readonly presetRegistry?: PresetRegistry | null;
  /** Preset execution overrides (sandbox/budgets/invoker). */
  readonly presetExecution?: PresetExecutionDeps;
  /** Owner label recorded for saved presets (defaults to `owner.name`). */
  readonly presetOwner?: string;
  readonly logger?: LoggerPort;
  /** Injectable sleep primitive for the adapter and navigation (tests/virtual clocks). */
  readonly sleep?: BackendSleep;
  readonly passive?: SessionPassiveOptions;
  /** Protocol state/block/entity polling bridge; default enabled when a backend exists. */
  readonly protocolPerception?: SessionProtocolPerceptionOptions | false;
  /** Reflex survival runtime; default enabled when a backend exists (`false` disables). */
  readonly reflex?: SessionReflexOptions | false;
  /** Idle ambient runtime; default enabled when a backend exists (`false` disables). */
  readonly idle?: SessionIdleOptions | false;
  /** Raw backend event bridge (chat/under_attack/death/respawn/disconnected); default enabled when a backend exists. */
  readonly gameEvents?: SessionGameEventsOptions | false;
  /** Service override bag; takes precedence over top-level convenience fields. */
  readonly services?: SessionServiceOverrides;
  /** Keep recorded frames and video IDs when replacing the runtime in place. */
  readonly droneRecorder?: DroneReplayRecorder;
}

/** Optional overrides for the raw backend -> companion/reflex game event bridge. */
export interface SessionGameEventsOptions {
  readonly enabled?: boolean;
  /** Consumer callback (e.g. companion controller.publishEvent). Runtime reflex/idle intake still runs. */
  readonly onEvent?: (event: GameEventEnvelope) => void | Promise<void>;
  readonly onDisconnected?: (info: unknown) => void | Promise<void>;
  readonly scheduler?: GameEventBridgePollScheduler;
  readonly enablePolling?: boolean;
  readonly pollIntervalMs?: number;
}

/** Per-call options accepted by `invokeTool`/`invoke`. */
export interface SessionToolCallOptions {
  /** Defaults to `caller.audience`, then to `worker`. */
  readonly audience?: ToolAudience;
  readonly caller?: ToolCaller;
  readonly traceId?: string;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

/** Resolved session-scoped services exposed for entry points and tests. */
export interface SessionRuntimeServices {
  readonly host: SessionToolHost | null;
  readonly navigation: SessionNavigationOverride | null;
  readonly building: BuildingService | null;
  readonly search: SearchService | null;
  readonly acquisition: SessionAcquisitionToolService | null;
  readonly craft: CraftToolService | null;
  readonly smelt: SmeltToolService | null;
  readonly inventory: InventoryToolService | null;
  readonly context: ContextBroker;
  readonly passive: PassivePerceptionRuntime | null;
  readonly protocolPerception: ProtocolPerceptionBridge | null;
  readonly reflex: ReflexRuntimeServices | null;
  readonly idle: IdleRuntimeServices | null;
  readonly gameEvents: GameEventBridge | null;
  readonly presetRegistry: PresetRegistry | null;
  readonly atlas: AtlasRepository | null;
  readonly memoryContextProviders: readonly ContextProvider[];
  readonly liveScanner: LiveContainerScannerPort | null;
  readonly getExecutor?: GetItemExecutionPort | null;
  readonly world: WorldModel;
  readonly map: MapService;
  readonly zones: ZoneManager;
}

/** One connection-scoped runtime assembled by {@link createSessionRuntime}. */
export interface SessionRuntime {
  readonly identity: SessionIdentity;
  /** Canonical scope key from the identity (`serverKey|dimension[|worldId]`). */
  readonly scopeKey: string;
  readonly backend: RawGameBackend | null;
  readonly backendAdapter: SessionBackendAdapter | null;
  readonly buildingService: BuildingService | null;
  readonly worldModel: WorldModel;
  readonly mapService: MapService;
  readonly zoneManager: ZoneManager;
  readonly assetCache: CompatAssetCache;
  readonly voxelChunkStore: VoxelChunkStore;
  /** Triggers an immediate passive building scan around the current position (or center). */
  scanZones(options?: { readonly center?: Vec3; readonly radius?: number }): Promise<PassiveIngestResult>;
  readonly passiveRuntime: PassivePerceptionRuntime | null;
  /** Protocol state/block/entity -> WorldModel bridge (null without a raw backend). */
  readonly protocolPerceptionBridge: ProtocolPerceptionBridge | null;
  /** Reflex runtime wired to raw backend/host/navigation/threat feed (null without a raw backend or when disabled). */
  readonly reflexRuntime: ReflexRuntimeServices | null;
  /** Convenience alias of `reflexRuntime.engine` (null when no reflex runtime exists). */
  readonly reflexEngine: ReflexEngine | null;
  /** Idle ambient runtime wired to raw backend/host/navigation/reflex (null without a raw backend or when disabled). */
  readonly idleRuntime: IdleRuntimeServices | null;
  /** Convenience alias of `idleRuntime.controller` (null when no idle runtime exists). */
  readonly idleController: IdleController | null;
  /** Raw backend event bridge for chat/combat/death/disconnect (null without a raw backend or when disabled). */
  readonly gameEvents: GameEventBridge | null;
  /** Scans loaded chunk surface terrain bounded by the server's view-distance limit. */
  refreshSurfaceMap(): number;
  /** Session-scoped 3D drone replay recorder. */
  readonly droneRecorder: DroneReplayRecorder;
  /** Captures a live 3D voxel snapshot from the active backend (null when unavailable). */
  captureDroneSnapshot(options?: { readonly radius?: number; readonly yBelow?: number; readonly yAbove?: number; readonly label?: string; readonly includeInterior?: boolean }): DroneVoxelSnapshot | null;
  readonly contextBroker: ContextBroker;
  readonly toolRegistry: ToolRegistry;
  readonly toolRuntime: ToolRuntime;
  readonly services: SessionRuntimeServices;
  readonly profiles: ToolProfileMap;
  /** True after `dispose()` has been called. */
  readonly disposed: boolean;
  /** Invoke one tool through the `ToolRuntime` (audience defaults to worker). */
  invokeTool(name: string, rawArgs?: unknown, callCtx?: SessionToolCallOptions): Promise<ToolCallResult>;
  /** Alias of `invokeTool`. */
  invoke(name: string, rawArgs?: unknown, callCtx?: SessionToolCallOptions): Promise<ToolCallResult>;
  listProfiles(): ToolProfileMap;
  getToolProfiles(): ToolProfileMap;
  /** Start passive polling when a scheduler + adapter/threat source exist. */
  start(options?: { readonly startIdle?: boolean }): boolean;
  /** Run one manual protocol perception tick (null without a raw backend bridge). */
  refreshPerception(ctx?: ActionContext): Promise<ProtocolPerceptionTickResult | null>;
  /** Stop passive polling, navigation tasks and adapter waits (idempotent). */
  stop(): Promise<void>;
  isBusyForReload(): Promise<boolean>;
  /** Prepare an idle runtime for replacement. Returns false while game work is active. */
  stopForReload(): Promise<boolean>;
  /** Dispose an unactivated replacement without touching the shared backend controls. */
  discardForReload(): Promise<void>;
  /** Idempotent teardown; never closes the process core, DB/pool or memory module. */
  dispose(): Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}

function logWarning(logger: LoggerPort | undefined, message: string, extra?: unknown): void {
  try {
    logger?.warn(message, extra);
  } catch {
    // Logging must never break session lifecycle.
  }
}

function logDebug(logger: LoggerPort | undefined, message: string, extra?: unknown): void {
  try {
    logger?.debug(message, extra);
  } catch {
    // Logging must never break session lifecycle.
  }
}

function nonEmptyText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function buildPlayerIdentityConfig(
  username: string | undefined,
  owner: SessionOwnerRef | undefined,
): PlayerIdentityConfig | undefined {
  const selfName = nonEmptyText(username);
  const ownerName = nonEmptyText(owner?.name);
  const ownerUuid = nonEmptyText(owner?.uuid);
  const self: AdapterPlayerRef | undefined = selfName !== undefined ? { name: selfName } : undefined;
  const ownerRef: AdapterPlayerRef | undefined = ownerName !== undefined || ownerUuid !== undefined
    ? {
      ...(ownerName !== undefined ? { name: ownerName } : {}),
      ...(ownerUuid !== undefined ? { uuid: ownerUuid } : {}),
    }
    : undefined;
  if (self === undefined && ownerRef === undefined) return undefined;
  return {
    ...(self !== undefined ? { self } : {}),
    ...(ownerRef !== undefined ? { owner: ownerRef } : {}),
  };
}

async function loadPersistedAtlasMapData(
  atlas: AtlasRepository | null,
  scopeKey: string,
  logger: LoggerPort | undefined,
): Promise<AtlasMapData | null> {
  if (atlas === null) return null;
  try {
    return await loadAtlasMapData(atlas, scopeKey);
  } catch (error: unknown) {
    logWarning(
      logger,
      'session-runtime: failed to preload persisted atlas map data; continuing with the live world model only',
      { scopeKey, error: errorMessage(error) },
    );
    return null;
  }
}

function extractSelfLiveEntity(
  world: WorldModel,
  nowMs: number,
  username: string | undefined,
): MapLiveEntity | null {
  const signals = world.signals(nowMs);
  for (let i = signals.length - 1; i >= 0; i -= 1) {
    const signal = signals[i];
    if (signal?.kind !== 'player-state') continue;
    const payload = signal.payload;
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue;
    const posRaw = (payload as Record<string, unknown>)['position'];
    if (typeof posRaw !== 'object' || posRaw === null || Array.isArray(posRaw)) continue;
    const pos = posRaw as Record<string, unknown>;
    const x = pos['x'];
    const y = pos['y'];
    const z = pos['z'];
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') continue;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const label = username !== undefined && username !== '' ? username : 'AgentBot';
    const yawDeg = (payload as Record<string, unknown>)['yawDeg'];
    return {
      id: `self:${label}`,
      kind: 'self',
      label,
      position: { x, y, z },
      ...(typeof yawDeg === 'number' && Number.isFinite(yawDeg) ? { yawDeg } : {}),
      confidence: signal.confidence,
      observedAt: signal.at,
      source: signal.source,
    };
  }
  return null;
}

function createSessionMapSource(
  world: WorldModel,
  persistedHotspots: readonly MapHotspot[],
  atlasTerrain?: MapTerrainInput | (() => MapTerrainInput | undefined),
  atlasCoverage?: MapCoverageInput,
  clock?: { nowMs(): number },
  selfUsername?: string,
): MapDataSource {
  const nowMs = (): number => clock?.nowMs() ?? Date.now();
  return {
    places: (): readonly PerceivedPlace[] => world.places(),
    hotspots: (atMs: number): readonly MapHotspot[] => [
      ...world.hotspots(atMs),
      ...persistedHotspots,
    ],
    threats: (atMs: number): readonly ThreatSignal[] => world.threats(atMs),
    entities: (): readonly MapLiveEntity[] => {
      const selfEntity = extractSelfLiveEntity(world, nowMs(), selfUsername);
      return selfEntity === null ? [] : [selfEntity];
    },
    getPlace: (id: string): PerceivedPlace | undefined => world.getPlace(id),
    ...(atlasTerrain !== undefined
      ? {
          terrain: (): MapTerrainInput | undefined => (typeof atlasTerrain === 'function' ? atlasTerrain() : atlasTerrain),
        }
      : {}),
    ...(atlasCoverage !== undefined ? { coverage: (): MapCoverageInput => atlasCoverage } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Assembles one session runtime for an already-connected raw backend (or none
 * for headless/tests). Does not connect/disconnect the game backend and does
 * not start passive polling until `start()` is called.
 */
export async function createSessionRuntime(options: SessionRuntimeOptions): Promise<SessionRuntime> {
  const { core, identity } = options;
  const platform: PlatformPorts = core.platform;
  const clock = platform.clock;
  const logger = options.logger;
  const overrides = options.services ?? {};

  // Canonical scope key, normalized exactly like perception/memory/atlas use.
  const normalizedScope = normalizePerceptionScope(identity);
  const scopeKey = perceptionScopeKey(normalizedScope);
  const perceptionScope: WorldSignalScope = options.scope ?? identity;

  /* 0. Session world model + zone manager (hydrated before backend/nav/tools). */
  const atlasRepository: AtlasRepository | null = core.atlasRepository ?? null;
  const memory: MemoryModule | null = core.memory ?? null;
  const memoryRepository: MemoryRepository | null = core.memoryRepository ?? null;
  const knowledgeSyncRepository: KnowledgeSyncRepository | null = core.knowledgeSyncRepository ?? null;
  const presetRepository = core.presetRepository ?? null;

  /* 0b. Cross-bot incremental knowledge sync client (gracefully degrades on old/non-compat servers). */
  let knowledgeSyncTimer: ReturnType<typeof setInterval> | null = null;
  let lastSyncResult: KnowledgeSyncResult | null = null;
  let knowledgeSyncClient: CompatKnowledgeSyncClient | null = null;
  let syncBaseUrlHint: string | undefined;
  const readBackendModContext = (): Partial<ServerModContext> => {
    const raw = options.backend as {
      moddedRegistry?: {
        loadedMods?: unknown[];
        summary?: { loadedMods?: unknown[]; modListComplete?: boolean; mods?: unknown[]; hash?: string | null };
      } | null;
      bot?: {
        _moddedRegistry?: {
          loadedMods?: unknown[];
          summary?: { loadedMods?: unknown[]; modListComplete?: boolean; mods?: unknown[]; hash?: string | null };
        } | null;
      };
    } | null | undefined;
    const reg = raw?.moddedRegistry ?? raw?.bot?._moddedRegistry ?? null;
    const loadedRaw = reg?.loadedMods ?? reg?.summary?.loadedMods;
    const nsRaw = reg?.summary?.mods;
    let loadedMods: ReadonlySet<string> | null = null;
    let modListComplete = false;
    if (Array.isArray(loadedRaw) && loadedRaw.length > 0) {
      const ids = new Set<string>();
      for (const item of loadedRaw) {
        if (typeof item === 'string') {
          const id = item.split('@')[0]?.trim().toLowerCase();
          if (id) ids.add(id);
        } else if (typeof item === 'object' && item !== null) {
          const rec = item as { id?: unknown; modId?: unknown };
          const id = typeof rec.id === 'string' ? rec.id : typeof rec.modId === 'string' ? rec.modId : '';
          if (id.trim()) ids.add(id.trim().toLowerCase());
        }
      }
      if (ids.size > 0) {
        loadedMods = ids;
        modListComplete = reg?.summary?.modListComplete === true;
      }
    } else if (Array.isArray(nsRaw) && nsRaw.length > 0) {
      const ids = new Set<string>();
      for (const item of nsRaw) {
        if (typeof item === 'string' && item.trim()) ids.add(item.trim().toLowerCase());
      }
      if (ids.size > 0) {
        loadedMods = ids;
        modListComplete = false;
      }
    }
    const caps = knowledgeSyncClient?.capabilities;
    return {
      serverKey: identity.serverKey,
      ...(caps?.serverId ? { serverId: caps.serverId } : {}),
      ...(caps?.worldId ?? identity.worldId ? { worldId: caps?.worldId ?? identity.worldId } : {}),
      dimension: identity.dimension,
      ...(caps?.mcVersion ? { mcVersion: caps.mcVersion } : {}),
      ...(caps?.modpackFingerprint ? { modpackFingerprint: caps.modpackFingerprint } : {}),
      loadedMods,
      modListComplete: modListComplete || caps?.modListComplete === true,
    };
  };
  const resolveKnowledgeBridgeUrl = async (): Promise<string | null> => {
    if (syncBaseUrlHint) return syncBaseUrlHint;
    const raw = options.backend as { registryOptions?: { url?: unknown; port?: unknown } | null } | null | undefined;
    const regUrl = raw?.registryOptions?.url;
    if (typeof regUrl === 'string' && regUrl.trim() !== '') {
      syncBaseUrlHint = regUrl.trim();
      return syncBaseUrlHint;
    }
    const regPort = raw?.registryOptions?.port;
    if (typeof regPort === 'number' && Number.isInteger(regPort) && regPort >= 1 && regPort <= 65_535) {
      syncBaseUrlHint = `http://${identity.host}:${regPort}`;
      return syncBaseUrlHint;
    }
    if (core.adapterContext) {
      const status = await core.adapterContext.availability().catch(() => null);
      if (status?.endpoint) {
        syncBaseUrlHint = status.endpoint;
        return syncBaseUrlHint;
      }
    }
    return null;
  };
  if (memoryRepository !== null && knowledgeSyncRepository !== null) {
    knowledgeSyncClient = new CompatKnowledgeSyncClient({
      http: platform.http,
      clock,
      env: platform.env,
      ...(logger !== undefined ? { logger } : {}),
      discover: resolveKnowledgeBridgeUrl,
      clientId: options.username ?? 'AgentBot',
      serverKey: identity.serverKey,
      dimension: identity.dimension,
      ...(identity.worldId !== undefined ? { worldId: identity.worldId } : {}),
      memoryRepository,
      syncRepository: knowledgeSyncRepository,
      atlasRepository,
      presetRepository,
      getModContext: readBackendModContext,
      onApplied: (collection, count) => {
        if (collection === 'atlas_hotspots' && count > 0) {
          void zoneManager.hydrateFromAtlas().catch(() => undefined);
        }
      },
    });
  }
  const runKnowledgeSync = async (): Promise<Record<string, unknown>> => {
    if (!knowledgeSyncClient) {
      return { ok: true, status: 'disabled', reason: 'knowledge_sync_unavailable', collections: [] };
    }
    const res = await knowledgeSyncClient.syncOnce();
    lastSyncResult = res;
    if (res.status === 'synced') {
      const totalApplied = res.collections.reduce((s, c) => s + c.appliedItems + c.mergedItems + c.appliedTombstones, 0);
      const totalPushed = res.collections.reduce((s, c) => s + c.pushedItems + c.pushedTombstones, 0);
      if (totalApplied > 0 || totalPushed > 0) {
        logDebug(logger, 'session-runtime: knowledge sync completed', {
          serverId: res.serverId,
          worldId: res.worldId,
          pushed: totalPushed,
          applied: totalApplied,
        });
      }
    }
    return res as unknown as Record<string, unknown>;
  };
  const getKnowledgeSyncStatus = (): Record<string, unknown> => ({
    enabled: knowledgeSyncClient !== null,
    unsupported: knowledgeSyncClient?.isUnsupported ?? false,
    serverId: knowledgeSyncClient?.capabilities?.serverId ?? null,
    worldId: knowledgeSyncClient?.capabilities?.worldId ?? null,
    modpackFingerprint: knowledgeSyncClient?.capabilities?.modpackFingerprint ?? null,
    lastResult: lastSyncResult,
  });
  const worldModel = new WorldModel({ clock });
  const zoneManager = createZoneManager({
    clock,
    world: worldModel,
    atlas: atlasRepository,
    scopeKey,
    ...(options.zoneActorRef !== undefined ? { selfActorRef: options.zoneActorRef } : {}),
    ...(logger !== undefined ? { logger } : {}),
  });
  await zoneManager.hydrateFromAtlas();
  // Shared world placement entries do not identify the actor; only actor-scoped
  // zone metadata may suppress discovery as a self-placement.

  /* 1. Raw backend guard + adapter (never imports legacy, never owns lifecycle). */
  let rawBackend: RawGameBackend | null = null;
  let backendAdapter: SessionBackendAdapter | null = null;
  let stopAmbientAutonomy: ((reason: string) => Promise<void>) | null = null;
  if (options.backend !== undefined && options.backend !== null) {
    rawBackend = resolveBackend(options.backend);
    backendAdapter = createSessionBackendAdapter({
      backend: rawBackend,
      clock,
      ids: platform.ids,
      identity,
      zoneGuard: zoneManager,
      onStopAll: async (reason: string): Promise<void> => {
        await stopAmbientAutonomy?.(reason);
      },
      ...(logger !== undefined ? { logger } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    });
  }

  const asyncPlanner = backendAdapter !== null ? new AsyncPathPlanner() : null;

  /* 1c. Navigation: override or adapter-backed real NavigationService. */
  let navigation: SessionNavigationOverride | null;
  if (overrides.navigation !== undefined) {
    navigation = overrides.navigation;
  } else if (options.navigation !== undefined) {
    navigation = options.navigation;
  } else if (backendAdapter !== null) {
    const placeResolver = {
      resolve: (query: { readonly placeId?: string; readonly placeType?: string; readonly label?: string; readonly dimension?: string }) => {
        const direct = query.placeId !== undefined ? worldModel.getPlace(query.placeId) : undefined;
        let match = direct;
        if (match === undefined) {
          const wantedType = query.placeType?.trim().toLowerCase();
          const wantedLabel = query.label?.trim().toLowerCase();
          const candidates = worldModel.places().filter((place) => {
            if (wantedType !== undefined && wantedType !== '' && place.type.toLowerCase() !== wantedType) return false;
            if (wantedLabel !== undefined && wantedLabel !== '' && !place.label.toLowerCase().includes(wantedLabel)) return false;
            return true;
          });
          match = candidates[0];
        }
        if (match === undefined) return null;
        return {
          position: { x: match.centroid.x, y: match.centroid.y, z: match.centroid.z },
          label: match.label,
          ...(query.dimension !== undefined ? { dimension: query.dimension } : {}),
          info: { placeId: match.id, type: match.type, confidence: match.confidence },
        };
      },
    };
    navigation = backendAdapter.createNavigationService({
      ...(asyncPlanner !== null ? { planner: asyncPlanner } : {}),
      places: placeResolver,
      protectedBlocks: (pos, blockName) => {
        const action = blockName !== undefined && isNaturalMiningTarget(blockName) ? 'mine' : 'break';
        return !zoneManager.checkAction(pos, action, blockName !== undefined ? { blockName } : {}).allowed;
      },
      protectedPlaceBlocks: (pos, blockName) =>
        !zoneManager.checkAction(pos, 'place', blockName !== undefined ? { blockName } : {}).allowed,
      checkEnter: (pos) => {
        const res = zoneManager.checkAction(pos, 'enter');
        return res.allowed ? { allowed: true } : { allowed: false, ...(res.reason !== undefined ? { reason: res.reason } : {}) };
      },
      hasForbiddenEnter: () => zoneManager.hasNoEntryZones(),
    });
  } else {
    navigation = null;
  }

  /* 2. Map service (live world + persisted atlas hotspots) + asset cache + 3D chunk store. */
  const assetCache = new CompatAssetCache({
    resolveBridgeUrl: resolveKnowledgeBridgeUrl,
    ...(logger !== undefined ? { logger } : {}),
  });
  const voxelChunkStore = new VoxelChunkStore({
    atlas: atlasRepository,
    scopeKey,
    clock,
    ...(logger !== undefined ? { logger } : {}),
  });
  const atlasTerrainWriter = atlasRepository !== null
    ? createAtlasTerrainWriter({ atlas: atlasRepository, scopeKey, clock, ...(logger !== undefined ? { logger } : {}) })
    : null;
  const persistedAtlasMap = await loadPersistedAtlasMapData(atlasRepository, scopeKey, logger);
  // Zone hotspots are owned live by zoneManager -> worldModel so mark/update/delete apply immediately.
  const persistedHotspots = (persistedAtlasMap?.hotspots ?? []).filter((h) => !h.id.startsWith('zone:') && !h.subtype?.startsWith('zone:'));
  const liveSurfaceCells = new Map<string, MapTerrainInput['cells'][number]>();
  const captureLiveChunkColumn = (cx: number, cz: number, minY: number, maxY: number): LiveChunkCaptureResult | null => {
    if (rawBackend === null) return null;
    const fn = (rawBackend as { captureChunkColumn?: unknown }).captureChunkColumn;
    if (typeof fn !== 'function') return null;
    try {
      const raw = (fn as (args?: Record<string, unknown>) => unknown).call(rawBackend, {
        chunkX: cx,
        chunkZ: cz,
        minY,
        maxY,
      });
      if (typeof raw !== 'object' || raw === null) return null;
      return raw as LiveChunkCaptureResult;
    } catch {
      return null;
    }
  };
  const listLiveEntitiesForRender = (): readonly StoredVoxelEntity[] => {
    if (rawBackend === null) return [];
    const fn = (rawBackend as { listLiveEntitiesForRender?: unknown }).listLiveEntitiesForRender;
    if (typeof fn !== 'function') return [];
    try {
      const raw = (fn as () => unknown).call(rawBackend);
      return Array.isArray(raw) ? (raw as readonly StoredVoxelEntity[]) : [];
    } catch {
      return [];
    }
  };
  const sweepLoadedVoxelChunks = async (chunkRadius = 4): Promise<number> => {
    if (rawBackend === null) return 0;
    const fn = (rawBackend as { captureLoadedChunks?: unknown }).captureLoadedChunks;
    if (typeof fn !== 'function') return 0;
    try {
      const raw = (fn as (args?: Record<string, unknown>) => unknown).call(rawBackend, {
        chunkRadius,
        maxChunks: 49,
      });
      if (!Array.isArray(raw) || raw.length === 0) return 0;
      return await voxelChunkStore.ingestLiveChunks(raw as readonly LiveChunkCaptureResult[], {
        minIntervalMs: 25_000,
      });
    } catch (error: unknown) {
      logDebug(logger, 'session-runtime: loaded chunk sweep failed', { error: errorMessage(error) });
      return 0;
    }
  };
  const refreshSurfaceMap = (): number => {
    if (rawBackend === null) return 0;
    const fn = (rawBackend as { surfaceMap?: unknown }).surfaceMap;
    if (typeof fn !== 'function') return 0;
    try {
      const raw = (fn as (args?: Record<string, unknown>) => unknown).call(rawBackend, {});
      if (typeof raw !== 'object' || raw === null) return 0;
      const record = raw as Record<string, unknown>;
      const cellsRaw = record['cells'];
      if (!Array.isArray(cellsRaw) || cellsRaw.length === 0) return 0;
      const cells = cellsRaw as MapTerrainInput['cells'];
      for (const cell of cells) {
        liveSurfaceCells.set(`${String(cell.x)},${String(cell.z)}`, cell);
      }
      if (atlasTerrainWriter !== null) {
        const samples: BlockSample[] = [];
        for (const cell of cells) {
          const name = cell.blockName ?? cell.kind;
          if (!name) continue;
          samples.push({
            position: { x: cell.x, y: cell.height ?? 64, z: cell.z },
            name,
          });
        }
        if (samples.length > 0) {
          void atlasTerrainWriter.recordBlockSamples(samples).catch(() => undefined);
        }
      }
      return cells.length;
    } catch (error: unknown) {
      logWarning(logger, 'session-runtime: surface map scan failed', { error: errorMessage(error) });
      return 0;
    }
  };
  const droneRecorder = options.droneRecorder ?? new DroneReplayRecorder({ maxFrames: 360 });
  let droneTimer: ReturnType<typeof setInterval> | null = null;
  let zoneScanTimer: ReturnType<typeof setInterval> | null = null;
  let surfaceMapTimer: ReturnType<typeof setInterval> | null = null;
  let voxelSweepTimer: ReturnType<typeof setInterval> | null = null;
  let lastSurfaceMapAt = 0;
  const captureDroneSnapshot = (options?: {
    readonly radius?: number;
    readonly yBelow?: number;
    readonly yAbove?: number;
    readonly label?: string;
    readonly includeInterior?: boolean;
    readonly x?: number;
    readonly y?: number;
    readonly z?: number;
  }): DroneVoxelSnapshot | null => {
    if (rawBackend === null) return null;
    const fn = (rawBackend as { voxelRegion?: unknown }).voxelRegion;
    if (typeof fn !== 'function') return null;
    try {
      const raw = (fn as (args?: Record<string, unknown>) => unknown).call(rawBackend, {
        ...(options?.radius !== undefined ? { radius: options.radius } : {}),
        ...(options?.yBelow !== undefined ? { yBelow: options.yBelow } : {}),
        ...(options?.yAbove !== undefined ? { yAbove: options.yAbove } : {}),
        ...(options?.includeInterior !== undefined ? { includeInterior: options.includeInterior } : {}),
        ...(options?.x !== undefined ? { x: options.x } : {}),
        ...(options?.y !== undefined ? { y: options.y } : {}),
        ...(options?.z !== undefined ? { z: options.z } : {}),
      });
      if (typeof raw !== 'object' || raw === null) return null;
      const snap = raw as DroneVoxelSnapshot;
      return options?.label !== undefined ? { ...snap, label: options.label } : snap;
    } catch (error: unknown) {
      logWarning(logger, 'session-runtime: drone voxel capture failed', { error: errorMessage(error) });
      return null;
    }
  };
  const scanLiveBlockSamples = async (
    scanOptions: { readonly center?: Vec3; readonly radius?: number } = {},
    ctx: ActionContext = { identity },
  ): Promise<readonly BlockSample[]> => {
    const clampedRadius = Math.max(4, Math.min(24, Math.floor(scanOptions.radius ?? 18)));
    const snap = captureDroneSnapshot({
      radius: clampedRadius,
      yBelow: 6,
      yAbove: 12,
      ...(scanOptions.center !== undefined
        ? { x: scanOptions.center.x, y: scanOptions.center.y, z: scanOptions.center.z }
        : {}),
    });
    if (snap !== null) {
      const samples: BlockSample[] = [];
      for (const [vx, vy, vz, pIdx] of snap.voxels) {
        const name = snap.palette[pIdx];
        if (typeof name !== 'string' || name === '') continue;
        samples.push({
          position: { x: vx, y: vy, z: vz },
          name,
        });
      }
      return samples;
    }
    if (backendAdapter !== null) {
      let center = scanOptions.center;
      if (center === undefined) {
        const obs = await backendAdapter.world.observeState(ctx);
        center = obs.state?.position ?? undefined;
      }
      if (center !== undefined) {
        const r = Math.min(8, clampedRadius);
        const obs = await backendAdapter.world.readBlockSamples({
          bounds: {
            min: { x: Math.floor(center.x) - r, y: Math.floor(center.y) - 4, z: Math.floor(center.z) - r },
            max: { x: Math.floor(center.x) + r, y: Math.floor(center.y) + 8, z: Math.floor(center.z) + r },
          },
        }, ctx);
        return obs.samples;
      }
    }
    return [];
  };
  const scanLiveSigns = async (
    scanOptions: { readonly center?: Vec3; readonly radius?: number } = {},
  ): Promise<readonly RawSignObservation[]> => {
    if (rawBackend === null) return [];
    const fn = rawBackend.nearbySigns;
    if (typeof fn !== 'function') return [];
    try {
      const raw = await Promise.resolve(fn.call(rawBackend, {
        ...(scanOptions.center !== undefined
          ? { x: scanOptions.center.x, y: scanOptions.center.y, z: scanOptions.center.z }
          : {}),
        radius: Math.max(8, Math.min(64, Math.floor(scanOptions.radius ?? 32))),
      }));
      if (typeof raw !== 'object' || raw === null) return [];
      const signsRaw = (raw as Record<string, unknown>)['signs'];
      if (!Array.isArray(signsRaw)) return [];
      const observations: RawSignObservation[] = [];
      for (const entry of signsRaw) {
        if (typeof entry !== 'object' || entry === null) continue;
        const row = entry as Record<string, unknown>;
        const x = Number(row['x']);
        const y = Number(row['y']);
        const z = Number(row['z']);
        if (![x, y, z].every(Number.isFinite)) continue;
        const frontLines = Array.isArray(row['frontLines'])
          ? (row['frontLines'] as unknown[]).filter((s): s is string => typeof s === 'string')
          : undefined;
        const backLines = Array.isArray(row['backLines'])
          ? (row['backLines'] as unknown[]).filter((s): s is string => typeof s === 'string')
          : undefined;
        const text = typeof row['text'] === 'string' ? row['text'] : undefined;
        const block = typeof row['block'] === 'string' ? row['block'] : undefined;
        observations.push({
          position: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) },
          ...(block !== undefined ? { block } : {}),
          ...(frontLines !== undefined ? { frontLines } : {}),
          ...(backLines !== undefined ? { backLines } : {}),
          ...(text !== undefined ? { text } : {}),
        });
      }
      return observations;
    } catch (error: unknown) {
      logDebug(logger, 'session-runtime: nearbySigns scan failed', { error: errorMessage(error) });
      return [];
    }
  };
  const scanZones = async (
    scanOptions: { readonly center?: Vec3; readonly radius?: number } = {},
  ): Promise<PassiveIngestResult> => {
    const samples = await scanLiveBlockSamples(scanOptions, { identity });
    const blocksResult = await zoneManager.ingestBlockSamples(samples);
    const rawSigns = await scanLiveSigns({
      ...(scanOptions.center !== undefined ? { center: scanOptions.center } : {}),
      radius: Math.max(24, scanOptions.radius ?? 32),
    });
    const signResult = await zoneManager.ingestSigns(rawSigns);
    return {
      created: [...blocksResult.created, ...signResult.createdZones],
      updated: [...blocksResult.updated, ...signResult.updatedZones],
      skippedByActive: blocksResult.skippedByActive,
      totalZones: zoneManager.listZones().length,
    };
  };
  const sessionTerrain = (): MapTerrainInput | undefined => {
    const base = persistedAtlasMap?.terrain;
    const writerLive = atlasTerrainWriter?.terrainSnapshot();
    if (liveSurfaceCells.size === 0 && writerLive === undefined) return base;
    const merged = new Map<string, MapTerrainInput['cells'][number]>();
    if (base !== undefined) {
      for (const cell of base.cells) merged.set(`${String(cell.x)},${String(cell.z)}`, cell);
    }
    if (writerLive !== undefined) {
      for (const cell of writerLive.cells) merged.set(`${String(cell.x)},${String(cell.z)}`, cell);
    }
    for (const [k, cell] of liveSurfaceCells) merged.set(k, cell);
    return {
      ...(base ?? {}),
      cells: [...merged.values()],
      cellSize: 1,
    };
  };
  const mapService = createMapService({
    clock,
    source: createSessionMapSource(
      worldModel,
      persistedHotspots,
      sessionTerrain,
      persistedAtlasMap?.coverage,
      clock,
      options.username,
    ),
    scope: perceptionScope,
  });

  /* 2b. Acquisition runtime services from the raw backend (craft/smelt/get/live scan). */
  let buildingServiceRef: BuildingService | null = null;
  const acquisitionRuntime = rawBackend === null
    ? null
    : createAcquisitionRuntimeServices({
      backend: rawBackend,
      navigation,
      clock,
      ids: platform.ids,
      ...(logger !== undefined ? { logger } : {}),
      identity,
      atlas: atlasRepository,
      ...(options.sleep !== undefined ? { wait: options.sleep } : {}),
      ...(overrides.containerReader !== undefined ? { readContainer: overrides.containerReader } : {}),
      isContainerProtected: (pos: Vec3): boolean => !zoneManager.checkAction(pos, 'take').allowed,
      placeWorkstation: async (name: string, ctx: ActionContext): Promise<unknown> => {
        if (buildingServiceRef === null) {
          throw new AgentError(
            TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
            `Workstation placement for "${name}" requires an active building service`,
            { reason: 'WORKSTATION_PLACEMENT_UNSUPPORTED', capability: 'placeWorkstation' },
          );
        }
        // A distant table may be behind a wall or on the surface above a mine.
        return await buildingServiceRef.placeWorkstation(name, { reuseRadius: 3 }, ctx);
      },
    });

  /* 3. Process-level collaborators resolved through the narrow core view. */
  const adapterContext: AdapterContextPort | null = core.adapterContext ?? null;
  const presetRegistry: PresetRegistry | null = overrides.presetRegistry !== undefined
    ? overrides.presetRegistry
    : options.presetRegistry !== undefined
      ? options.presetRegistry
      : core.presetRegistry ?? null;
  const owner: SessionOwnerRef | undefined = options.ownerConfig ?? options.owner;
  const presetOwner = nonEmptyText(options.presetOwner) ?? nonEmptyText(owner?.name);

  /* 3b. Protocol perception bridge: protocol state/blocks/entities -> WorldModel. */
  const protocolPerceptionOptions = typeof options.protocolPerception === 'object'
    ? options.protocolPerception
    : undefined;
  const protocolPerceptionBridge: ProtocolPerceptionBridge | null =
    backendAdapter !== null
    && options.protocolPerception !== false
    && protocolPerceptionOptions?.enabled !== false
      ? createProtocolPerceptionBridge({
        ...protocolPerceptionOptions,
        adapter: backendAdapter,
        world: worldModel,
        clock,
        identity,
        scope: perceptionScope,
        ...(logger !== undefined ? { logger } : {}),
        ...(owner !== undefined ? { owner } : {}),
        onBlockSamples: async (samples: Parameters<NonNullable<SessionProtocolPerceptionOptions['onBlockSamples']>>[0]): Promise<void> => {
          if (protocolPerceptionOptions?.onBlockSamples !== undefined) {
            await protocolPerceptionOptions.onBlockSamples(samples);
          }
          if (atlasTerrainWriter !== null) {
            await atlasTerrainWriter.recordBlockSamples(samples);
          }
          await zoneManager.ingestBlockSamples(samples);
        },
      })
      : null;

  /* 4. Passive perception runtime (safe without adapter: ticks stay unavailable). */
  let passiveRuntime: PassivePerceptionRuntime | null = null;
  if (options.passive?.enabled !== false) {
    const passive = options.passive ?? {};
    const playerIdentity = buildPlayerIdentityConfig(options.username, owner);
    const memorySink = memory !== null
      ? createPerceptionMemorySink({
        memory,
        ...(logger !== undefined ? { logger } : {}),
      })
      : undefined;
    passiveRuntime = createPassivePerception({
      world: worldModel,
      clock,
      ...(adapterContext !== null ? { adapter: adapterContext } : {}),
      ...(logger !== undefined ? { logger } : {}),
      scope: perceptionScope,
      ...(playerIdentity !== undefined ? { identity: playerIdentity } : {}),
      ...(memorySink !== undefined ? { memory: memorySink } : {}),
      ...(passive.scheduler !== undefined ? { scheduler: passive.scheduler } : {}),
      ...(passive.intervalMs !== undefined ? { intervalMs: passive.intervalMs } : {}),
      ...(passive.snapshotTargets !== undefined ? { snapshotTargets: passive.snapshotTargets } : {}),
      ...(passive.threatSource !== undefined ? { threatSource: passive.threatSource } : {}),
      onOwnershipEvidence: (evidence, placeIds): void => {
        passive.onOwnershipEvidence?.(evidence, placeIds);
        void zoneManager.ingestOwnershipEvidence(evidence);
      },
      ...(passive.resolvePlaceIds !== undefined ? { resolvePlaceIds: passive.resolvePlaceIds } : {}),
      ...(passive.onEvent !== undefined ? { onEvent: passive.onEvent } : {}),
      ...(passive.onSnapshot !== undefined ? { onSnapshot: passive.onSnapshot } : {}),
      ...(passive.onTick !== undefined ? { onTick: passive.onTick } : {}),
    });
  }

  /* 5. Context broker: built-in perception providers + memory hints (+ overrides). */
  const memoryContextSource: MemoryContextSource | null = overrides.memoryContext !== undefined
    ? overrides.memoryContext
    : (memory?.hub ?? null);
  const memoryContextProviders: readonly ContextProvider[] = memoryContextSource !== null
    ? createMemoryContextProviders({
      memory: memoryContextSource,
      ...(logger !== undefined ? { logger } : {}),
    })
    : [];
  const zoneContextProvider = zoneManager.createContextProvider();
  const extraContextProviders = overrides.contextProviders ?? [];
  const protocolContextProviders: readonly ContextProvider[] = protocolPerceptionBridge === null
    ? []
    : createProtocolContextProviders(protocolPerceptionBridge).filter(
      (provider) => !extraContextProviders.some((existing) => existing.id === provider.id),
    );
  const allContextProviders = [
    ...extraContextProviders,
    ...protocolContextProviders,
    ...(!extraContextProviders.some((existing) => existing.id === zoneContextProvider.id) ? [zoneContextProvider] : []),
  ];
  const contextBroker: ContextBroker = createContextBroker({
    clock,
    ...(logger !== undefined ? { logger } : {}),
    world: worldModel,
    ...(passiveRuntime !== null ? { snapshots: passiveRuntime } : {}),
    ...(memoryContextProviders.length > 0 ? { memoryHints: memoryContextProviders } : {}),
    ...(allContextProviders.length > 0 ? { providers: allContextProviders } : {}),
  });

  /* 6. Search service: persistent atlas index + optional live scanner/chests/get. */
  let liveScanner: LiveContainerScannerPort | null = null;
  if (overrides.liveScanner !== undefined) {
    liveScanner = overrides.liveScanner;
  } else if (acquisitionRuntime !== null) {
    if (acquisitionRuntime.liveScanner.available) {
      liveScanner = acquisitionRuntime.liveScanner;
    } else {
      logDebug(logger, 'session-runtime: live container scanner unavailable; search uses persistent index only', {
        reason: acquisitionRuntime.liveScanner.reason ?? 'unknown',
      });
    }
  }
  const getExecutor: GetItemExecutionPort | null = overrides.getExecutor !== undefined
    ? overrides.getExecutor
    : acquisitionRuntime?.getExecutor ?? null;
  let searchService: SearchService | null;
  if (overrides.search !== undefined) {
    searchService = overrides.search;
  } else if (options.searchService !== undefined) {
    searchService = options.searchService;
  } else {
    const resolveOrigin = rawBackend === null
      ? undefined
      : async (): Promise<{ x: number; y: number; z: number } | null> => {
          const stateFn = (rawBackend as { state?: unknown }).state;
          if (typeof stateFn !== 'function') return null;
          const st = await Promise.resolve((stateFn as () => unknown).call(rawBackend));
          if (typeof st !== 'object' || st === null) return null;
          const pos = (st as Record<string, unknown>)['position'];
          if (typeof pos !== 'object' || pos === null) return null;
          const p = pos as Record<string, unknown>;
          const x = p['x'];
          const y = p['y'];
          const z = p['z'];
          if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return null;
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
          return { x, y, z };
        };
    const resolvedMemoryChests: MemoryChestPort | null = overrides.memoryChests !== undefined
      ? overrides.memoryChests
      : (memory !== null
          ? {
              listMemoryChests: async (query) => {
                const rows = await memory.chests.listNearby({
                  serverKey: query.scope.serverKey,
                  dimension: query.scope.dimension,
                  ...(query.scope.worldId !== undefined ? { worldId: query.scope.worldId } : {}),
                  radius: null,
                });
                return rows.map((entry) => ({
                  scopeKey: query.scopeKey,
                  position: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
                  ...(entry.block ? { containerType: entry.block } : {}),
                  counts: entry.counts,
                  ...(entry.lastInspectedAt ? { lastInspectedAt: entry.lastInspectedAt } : {}),
                  ...(entry.title ? { sourceId: entry.title } : {}),
                }));
              },
            }
          : null);
    searchService = createSearchService({
      clock,
      ids: platform.ids,
      ...(logger !== undefined ? { logger } : {}),
      ...(atlasRepository !== null ? { index: atlasRepository } : {}),
      ...(liveScanner !== null ? { liveScanner } : {}),
      ...(resolveOrigin !== undefined ? { resolveOrigin } : {}),
      ...(resolvedMemoryChests !== null ? { memoryChests: resolvedMemoryChests } : {}),
      ...(getExecutor !== null ? { getExecutor } : {}),
    });
  }

  /* 8. Host and optional acquisition-style services. */
  const host: SessionToolHost | null = overrides.host !== undefined
    ? overrides.host
    : backendAdapter?.host ?? null;
  const acquisition: SessionAcquisitionToolService | null = overrides.acquisition !== undefined
    ? overrides.acquisition
    : options.acquisition !== undefined
      ? options.acquisition
      : acquisitionRuntime?.acquisition ?? null;
  const craft: CraftToolService | null = overrides.craft !== undefined
    ? overrides.craft
    : options.craft !== undefined
      ? options.craft
      : overrides.acquisition !== undefined
        ? overrides.acquisition
        : options.acquisition !== undefined
          ? options.acquisition
          : acquisitionRuntime?.craft ?? null;
  const smelt: SmeltToolService | null = overrides.smelt !== undefined
    ? overrides.smelt
    : options.smelt !== undefined
      ? options.smelt
      : overrides.acquisition !== undefined
        ? overrides.acquisition
        : options.acquisition !== undefined
          ? options.acquisition
          : acquisitionRuntime?.smelt ?? null;
  const inventory: InventoryToolService | null = overrides.inventory !== undefined
    ? overrides.inventory
    : options.inventory ?? null;

  /* 8b. Explicit-work busy tracker shared across tool gate, building and reflex. */
  const EXPLICIT_WORK_BUSY_GRACE_MS = 45_000;
  const survivalTask = new SurvivalTask(() => platform.ids.uuid());
  let explicitWorkCount = 0;
  let lastExplicitWorkAt = -Infinity;
  let retiring = false;
  let activeCalls = 0;
  const isExplicitWorkBusy = (): boolean => (
    survivalTask.running || explicitWorkCount > 0 || (clock.nowMs() - lastExplicitWorkAt) < EXPLICIT_WORK_BUSY_GRACE_MS
  );

  /* 8c. Idle ambient runtime handle (wired below once ToolRuntime is bound). */
  const idleOptions = typeof options.idle === 'object' ? options.idle : undefined;
  let idleRuntime: IdleRuntimeServices | null = null;
  let reflexRuntime: ReflexRuntimeServices | null = null;

  const beginExplicitWork = async (busyOptions?: { readonly preempt?: boolean }): Promise<void> => {
    if (retiring) throw new AgentError(CODES.CANCELLED, 'Session runtime is switching to a new revision');
    explicitWorkCount += 1;
    lastExplicitWorkAt = clock.nowMs();
    const isOuterPreempt = explicitWorkCount === 1 && !survivalTask.running && busyOptions?.preempt !== false;
    if (isOuterPreempt) {
      await reflexRuntime?.cancelActiveTask('Preempted by explicit work');
    }
    const controller = idleRuntime?.controller ?? null;
    if (controller !== null) {
      // Explicit work owns the session until the caller explicitly enables idle
      // again. Merely incrementing the busy counter used to let the saved idle
      // plan resume as soon as the tool released its gate, which repeatedly
      // pulled workers back to their home waypoint during mining/building.
      if (busyOptions?.preempt !== false) {
        await controller.disable({ reason: 'Idle disabled for explicit work' });
      }
      await controller.beginBusy(busyOptions);
    }
  };
  const endExplicitWork = (): void => {
    explicitWorkCount = Math.max(0, explicitWorkCount - 1);
    lastExplicitWorkAt = clock.nowMs();
    idleRuntime?.controller.endBusy();
  };

  /* 8b2. Reflex survival runtime: default on whenever a raw backend exists. */
  const reflexOptions = typeof options.reflex === 'object' ? options.reflex : undefined;
  const externalReflexBusy = reflexOptions?.isBusy;
  const isReflexAmbientBusy = (): boolean => isExplicitWorkBusy() || externalReflexBusy?.() === true;
  if (rawBackend !== null && options.reflex !== false && reflexOptions?.enabled !== false) {
    const threatSource = reflexOptions?.threatSource ?? protocolPerceptionBridge;
    const reflexWait = reflexOptions?.wait ?? options.sleep;
    try {
      reflexRuntime = createReflexRuntimeServices({
        ...reflexOptions,
        backend: rawBackend,
        ...(backendAdapter !== null ? { adapter: backendAdapter } : {}),
        host,
        navigation,
        clock,
        ids: platform.ids,
        ...(logger !== undefined ? { logger } : {}),
        identity,
        ...(threatSource !== null ? { threatSource } : {}),
        ...(reflexWait !== undefined ? { wait: reflexWait } : {}),
        isBusy: isReflexAmbientBusy,
      });
    } catch (error: unknown) {
      logWarning(logger, 'session-runtime: reflex runtime creation failed', {
        error: errorMessage(error),
      });
    }
  }

  /* 8d. Raw backend event bridge: chat/under_attack/death/respawn/disconnected. */
  const gameEventsOptions = typeof options.gameEvents === 'object' ? options.gameEvents : undefined;
  let gameEventBridge: GameEventBridge | null = null;
  if (rawBackend !== null && options.gameEvents !== false && gameEventsOptions?.enabled !== false) {
    const userOnEvent = gameEventsOptions?.onEvent;
    const handleRuntimeEvent = async (event: GameEventEnvelope): Promise<void> => {
      try {
        if (protocolPerceptionBridge !== null) {
          protocolPerceptionBridge.ingestGameEvent(event);
        }
        if (event.type === 'under_attack') {
          if (idleRuntime !== null) await idleRuntime.controller.notifyUnderAttack(event.data);
          else if (reflexRuntime !== null) await reflexRuntime.engine.noteUnderAttack(event.data);
        } else if (event.type === 'respawn' && idleRuntime !== null) {
          await idleRuntime.controller.notifyRespawn();
        }
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: game event intake failed', {
          type: event.type,
          error: errorMessage(error),
        });
      }
    };
    try {
      gameEventBridge = createGameEventBridge({
        backend: rawBackend,
        clock,
        ...(logger !== undefined ? { logger } : {}),
        onEvent: async (event: GameEventEnvelope): Promise<void> => {
          if (event.type === 'death' && memory !== null) {
            try {
              await memory.incidents.recordObservedSelfDeath(event.data, {
                scope: normalizedScope,
                ...(options.username !== undefined ? { username: options.username } : {}),
              });
            } catch (error: unknown) {
              logWarning(logger, 'session-runtime: own death memory write failed', {
                error: errorMessage(error),
              });
            }
          }
          if (userOnEvent !== undefined) {
            try {
              await userOnEvent(event);
            } catch (error: unknown) {
              logWarning(logger, 'session-runtime: game event consumer failed', {
                type: event.type,
                error: errorMessage(error),
              });
            }
          }
          await handleRuntimeEvent(event);
        },
        ...(gameEventsOptions?.onDisconnected !== undefined
          ? { onDisconnected: gameEventsOptions.onDisconnected }
          : {}),
        ...(gameEventsOptions?.scheduler !== undefined ? { scheduler: gameEventsOptions.scheduler } : {}),
        ...(gameEventsOptions?.enablePolling !== undefined
          ? { enablePolling: gameEventsOptions.enablePolling }
          : {}),
        ...(gameEventsOptions?.pollIntervalMs !== undefined
          ? { pollIntervalMs: gameEventsOptions.pollIntervalMs }
          : {}),
      });
    } catch (error: unknown) {
      logWarning(logger, 'session-runtime: game event bridge creation failed', {
        error: errorMessage(error),
      });
    }
  }

  /* 9. Tool bindings. The deferred invoker breaks the preset<->runtime cycle,
   * and the tool execution gate preempts IdleController during explicit mutating
   * tool calls so background idle (collect_drops / look_around / wander) never
   * aborts active digging, placing or building. */
  const toolExecutionGate: ToolExecutionGate = {
    async acquire(params): Promise<() => void> {
      if (!params.preemptsIdle) {
        return (): void => undefined;
      }
      await beginExplicitWork({ preempt: true });
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        endExplicitWork();
      };
    },
  };
  const runtimeInvoker: { current: PresetToolInvoker | null } = { current: null };
  const deferredInvoker: PresetToolInvoker = {
    async invoke(
      toolName: string,
      args: Readonly<Record<string, unknown>>,
      ctx: ActionContext,
    ): Promise<unknown> {
      const invoker = runtimeInvoker.current;
      if (invoker === null) {
        throw new AgentError(
          TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
          `Preset tool runtime is not bound yet (tool: ${toolName})`,
          { tool: toolName, reason: 'PRESET_RUNTIME_NOT_BOUND' },
        );
      }
      return await invoker.invoke(toolName, args, ctx);
    },
  };
  const presetExecutionBase = options.presetExecution;
  // A ProcessCore-built registry already carries its configured execution
  // sandbox (possibly a custom one); do not override it. Only fall back to the
  // core sandbox when the registry was injected separately.
  const registryFromCore = overrides.presetRegistry === undefined
    && options.presetRegistry === undefined
    && core.presetRegistry !== undefined
    && core.presetRegistry !== null;
  const fallbackSandbox = registryFromCore ? undefined : core.presetSandbox;
  const sandboxForExecution = presetExecutionBase?.sandbox ?? fallbackSandbox;
  const backendName = rawBackend !== null
    ? (typeof (rawBackend as { name?: unknown }).name === 'string' ? (rawBackend as { name: string }).name : undefined)
    : undefined;
  const presetExecution: PresetExecutionDeps | undefined = presetRegistry !== null
    ? {
      ...(presetExecutionBase ?? {}),
      ...(sandboxForExecution !== undefined ? { sandbox: sandboxForExecution } : {}),
      ...(backendName !== undefined && presetExecutionBase?.backend === undefined ? { backend: backendName } : {}),
      invoker: presetExecutionBase?.invoker ?? deferredInvoker,
    }
    : undefined;
  const capabilitiesResolver = {
    check: (requirements: { readonly backendCapabilities?: readonly string[]; readonly adapterCapabilities?: readonly string[] }) => {
      const requiredCaps = requirements.backendCapabilities ?? [];
      if (requiredCaps.length === 0 || backendAdapter === null) return { ok: true, missing: [] };
      const caps = (rawBackend as { capabilities?: (() => Record<string, unknown>) } | null)?.capabilities?.();
      if (caps === undefined) return { ok: true, missing: [] };
      const missing = requiredCaps.filter((cap) => caps[cap] === false);
      return { ok: missing.length === 0, missing };
    },
  };
  const bindOptions: BindToolRuntimeOptions = {
    survivalTask,
    host,
    navigation,
    search: searchService,
    dropPickup: backendAdapter,
    craft,
    smelt,
    inventory,
    observe: {
      world: worldModel,
      mapService,
      zoneManager,
      assetCache,
      voxelChunkStore,
      captureLiveChunk: captureLiveChunkColumn,
      listLiveEntities: listLiveEntitiesForRender,
      ...(atlasRepository !== null ? { atlas: atlasRepository } : {}),
      clock,
      ...(typeof (rawBackend as { voxelRegion?: unknown } | null)?.voxelRegion === 'function'
        ? {
            captureDrone: (droneOpts?: Parameters<typeof captureDroneSnapshot>[0]): DroneVoxelSnapshot | null => {
              if (rawBackend === null) return null;
              const fn = (rawBackend as { voxelRegion?: unknown }).voxelRegion;
              if (typeof fn !== 'function') return null;
              // Propagate real errors (e.g. NOT_IN_WORLD during reconnect) instead of
              // collapsing them into null and misreporting CAPABILITY_UNAVAILABLE.
              return (fn as (args?: Record<string, unknown>) => unknown).call(rawBackend, {
                ...(droneOpts?.radius !== undefined ? { radius: droneOpts.radius } : {}),
                ...(droneOpts?.yBelow !== undefined ? { yBelow: droneOpts.yBelow } : {}),
                ...(droneOpts?.yAbove !== undefined ? { yAbove: droneOpts.yAbove } : {}),
                ...(droneOpts?.includeInterior !== undefined ? { includeInterior: droneOpts.includeInterior } : {}),
                ...(droneOpts?.x !== undefined ? { x: droneOpts.x } : {}),
                ...(droneOpts?.y !== undefined ? { y: droneOpts.y } : {}),
                ...(droneOpts?.z !== undefined ? { z: droneOpts.z } : {}),
              }) as DroneVoxelSnapshot | null;
            },
          }
        : {}),
    },
    zone: {
      zoneManager,
      ...(rawBackend !== null ? { scanBlocks: scanLiveBlockSamples, scanSigns: scanLiveSigns } : {}),
      ...(knowledgeSyncRepository !== null
        ? {
          onZoneDeleted: async (zoneId: string): Promise<void> => {
            const syncKey = worldLocalSyncKey(identity.dimension, zoneId);
            const existingTomb = await knowledgeSyncRepository.getTombstone('atlas_hotspots', syncKey);
            const caps = knowledgeSyncClient?.capabilities;
            await knowledgeSyncRepository.upsertTombstone({
              collection: 'atlas_hotspots',
              key: syncKey,
              scopeKey,
              sourceServer: caps?.serverId ?? identity.serverKey,
              ...(caps?.worldId ?? identity.worldId ? { sourceWorldId: caps?.worldId ?? identity.worldId } : {}),
              portability: 'world',
              revision: nextRevision(1, existingTomb?.revision),
              deletedAt: nextTimestampIso(clock.nowMs(), existingTomb?.deletedAt),
              deletedBy: options.username ?? 'AgentBot',
              reason: 'zone_delete',
            });
          },
        }
        : {}),
    },
    ...(memory !== null
      ? {
        memory,
        getIdentity: () => identity,
        zoneManager,
        syncNow: runKnowledgeSync,
        getSyncStatus: getKnowledgeSyncStatus,
        getModContext: readBackendModContext,
        readPosition: async () => {
          const stateFn = (rawBackend as { state?: unknown } | null)?.state;
          if (typeof stateFn !== 'function') return null;
          const st: unknown = await (stateFn as () => Promise<unknown>).call(rawBackend).catch(() => null);
          const pos = st && typeof st === 'object' && 'position' in st ? (st as { position?: unknown }).position : null;
          if (!pos || typeof pos !== 'object') return null;
          const rec = pos as { x?: unknown; y?: unknown; z?: unknown };
          const x = Number(rec.x);
          const y = Number(rec.y);
          const z = Number(rec.z);
          return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
        },
      }
      : {}),
    presetRegistry,
    gate: toolExecutionGate,
    capabilities: capabilitiesResolver,
    ...(presetExecution !== undefined ? { presetExecution } : {}),
    ...(presetOwner !== undefined ? { presetOwner } : {}),
    ...(logger !== undefined ? { logger } : {}),
  };
  const bound = bindToolRuntime(bindOptions);
  runtimeInvoker.current = createRuntimePresetToolInvoker(bound.runtime);
  if (rawBackend !== null && options.idle !== false && idleOptions?.enabled !== false) {
    try {
      idleRuntime = createIdleRuntimeServices({
        ...idleOptions,
        backend: rawBackend,
        ...(backendAdapter !== null ? { adapter: backendAdapter } : {}),
        host,
        navigation,
        clock,
        ids: platform.ids,
        ...(logger !== undefined ? { logger } : {}),
        identity,
        reflexEngine: reflexRuntime?.engine ?? null,
        protocolPerception: protocolPerceptionBridge,
        owner: owner?.name ?? null,
        worldModel,
        memory,
        readContainer: acquisitionRuntime?.readContainer ?? null,
        scopeKey,
        smelt,
        zoneGuard: zoneManager,
        scriptSandbox: core.presetSandbox ?? createPresetSandbox({}),
        scriptInvoker: deferredInvoker,
        scriptAllowedTools: bound.registry.list()
          .filter((definition) => (
            definition.category !== 'domain'
            && definition.audiences.includes('worker')
            && definition.mcpName !== 'mc_connect'
            && definition.mcpName !== 'mc_disconnect'
            && definition.mcpName !== 'mc_chat'
            && definition.mcpName !== 'mc_stop'
          ))
          .map((definition) => definition.mcpName),
      });
    } catch (error: unknown) {
      logWarning(logger, 'session-runtime: idle runtime creation failed', {
        error: errorMessage(error),
      });
    }
  }
  stopAmbientAutonomy = async (reason: string): Promise<void> => {
    lastExplicitWorkAt = clock.nowMs();
    await reflexRuntime?.cancelActiveTask(reason);
    if (idleRuntime !== null) {
      await idleRuntime.controller.disable({ reason });
    }
  };
  const buildingService: BuildingService | null = rawBackend === null
    ? null
    : createBuildingRuntimeService({
      backend: rawBackend,
      navigation,
      memory,
      idle: {
        beginBusy: beginExplicitWork,
        endBusy: endExplicitWork,
      },
      clock,
      ids: platform.ids,
      zoneGuard: zoneManager,
      ...(logger !== undefined ? { logger } : {}),
      ...(options.sleep !== undefined ? { wait: options.sleep } : {}),
    });
  buildingServiceRef = buildingService;
  const profiles: ToolProfileMap = bound.profiles;

  /* 10. Resolved service bundle + lifecycle closures. */
  const services: SessionRuntimeServices = {
    host,
    navigation,
    building: buildingService,
    search: searchService,
    acquisition,
    craft,
    smelt,
    inventory,
    context: contextBroker,
    passive: passiveRuntime,
    protocolPerception: protocolPerceptionBridge,
    reflex: reflexRuntime,
    idle: idleRuntime,
    gameEvents: gameEventBridge,
    presetRegistry,
    atlas: atlasRepository,
    memoryContextProviders,
    liveScanner,
    getExecutor,
    world: worldModel,
    map: mapService,
    zones: zoneManager,
  };

  const hostsToStop: SessionToolHost[] = [];
  if (host !== null) hostsToStop.push(host);
  if (backendAdapter !== null && backendAdapter.host !== host) hostsToStop.push(backendAdapter.host);

  let disposed = false;
  let stopPromise: Promise<void> | null = null;
  let stopIncludesBackend = false;
  let disposePromise: Promise<void> | null = null;

  const stop = (keepBackend = false): Promise<void> => {
    survivalTask.stop();
    if (droneTimer !== null) {
      clearInterval(droneTimer);
      droneTimer = null;
    }
    if (zoneScanTimer !== null) {
      clearInterval(zoneScanTimer);
      zoneScanTimer = null;
    }
    if (surfaceMapTimer !== null) {
      clearInterval(surfaceMapTimer);
      surfaceMapTimer = null;
    }
    if (voxelSweepTimer !== null) {
      clearInterval(voxelSweepTimer);
      voxelSweepTimer = null;
    }
    if (knowledgeSyncTimer !== null) {
      clearInterval(knowledgeSyncTimer);
      knowledgeSyncTimer = null;
    }
    if (stopPromise !== null && (keepBackend || stopIncludesBackend)) return stopPromise;
    const previousStop = stopPromise;
    if (!keepBackend) stopIncludesBackend = true;
    stopPromise = (async (): Promise<void> => {
      if (previousStop !== null) await previousStop;
      try {
        passiveRuntime?.stop();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: passive runtime stop failed', {
          error: errorMessage(error),
        });
      }
      try {
        protocolPerceptionBridge?.stop();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: protocol perception stop failed', {
          error: errorMessage(error),
        });
      }
      try {
        reflexRuntime?.stop();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: reflex runtime stop failed', {
          error: errorMessage(error),
        });
      }
      try {
        gameEventBridge?.stop();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: game event bridge stop failed', {
          error: errorMessage(error),
        });
      }
      if (idleRuntime !== null) {
        try {
          await idleRuntime.stop();
        } catch (error: unknown) {
          logWarning(logger, 'session-runtime: idle runtime stop failed', {
            error: errorMessage(error),
          });
        }
      }
      if (keepBackend) return;
      if (navigation?.stop !== undefined) {
        try {
          await navigation.stop(undefined, 'session runtime stopped');
        } catch (error: unknown) {
          logWarning(logger, 'session-runtime: navigation stop failed', {
            error: errorMessage(error),
          });
        }
      }
      for (const target of hostsToStop) {
        try {
          await target.stop({ reason: 'session runtime stopped' }, { identity });
        } catch (error: unknown) {
          logWarning(logger, 'session-runtime: host stop failed', {
            error: errorMessage(error),
          });
        }
      }
    })();
    return stopPromise;
  };

  const isBusyForReload = async (): Promise<boolean> => {
    const navigating = await navigation?.isBusy?.() ?? false;
    return survivalTask.running || navigating || activeCalls > 0 || explicitWorkCount > 0;
  };

  const stopForReload = async (): Promise<boolean> => {
    retiring = true;
    try {
      if (await isBusyForReload()) {
        retiring = false;
        return false;
      }
      await stop(true);
      return true;
    } catch (error: unknown) {
      retiring = false;
      throw error;
    }
  };

  const dispose = (keepBackend = false): Promise<void> => {
    disposed = true;
    if (droneTimer !== null) {
      clearInterval(droneTimer);
      droneTimer = null;
    }
    if (zoneScanTimer !== null) {
      clearInterval(zoneScanTimer);
      zoneScanTimer = null;
    }
    if (surfaceMapTimer !== null) {
      clearInterval(surfaceMapTimer);
      surfaceMapTimer = null;
    }
    if (voxelSweepTimer !== null) {
      clearInterval(voxelSweepTimer);
      voxelSweepTimer = null;
    }
    if (knowledgeSyncTimer !== null) {
      clearInterval(knowledgeSyncTimer);
      knowledgeSyncTimer = null;
    }
    disposePromise ??= (async (): Promise<void> => {
      await stop(keepBackend);
      try {
        await asyncPlanner?.dispose();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: async planner dispose failed', { error: errorMessage(error) });
      }
      try {
        protocolPerceptionBridge?.dispose();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: protocol perception dispose failed', {
          error: errorMessage(error),
        });
      }
      try {
        reflexRuntime?.dispose();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: reflex runtime dispose failed', {
          error: errorMessage(error),
        });
      }
      try {
        gameEventBridge?.dispose();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: game event bridge dispose failed', {
          error: errorMessage(error),
        });
      }
      if (idleRuntime !== null) {
        try {
          await idleRuntime.dispose();
        } catch (error: unknown) {
          logWarning(logger, 'session-runtime: idle runtime dispose failed', {
            error: errorMessage(error),
          });
        }
      }
      try {
        await zoneManager.flushPersistence();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: zone persistence flush failed', {
          error: errorMessage(error),
        });
      }
    })();
    return disposePromise;
  };

  const start = (startOptions?: { readonly startIdle?: boolean }): boolean => {
    if (disposed) return false;
    retiring = false;
    stopPromise = null;
    let passiveStarted = false;
    if (passiveRuntime !== null) {
      try {
        passiveStarted = passiveRuntime.start();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: passive runtime start failed', {
          error: errorMessage(error),
        });
      }
    }
    let protocolStarted = false;
    if (protocolPerceptionBridge !== null) {
      try {
        protocolStarted = protocolPerceptionBridge.start({ identity });
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: protocol perception start failed', {
          error: errorMessage(error),
        });
      }
    }
    if (rawBackend !== null) {
      setTimeout(() => {
        if (!disposed) {
          refreshSurfaceMap();
          void sweepLoadedVoxelChunks(4).catch(() => undefined);
          void scanZones({ radius: 18 }).catch((error: unknown) => {
            logDebug(logger, 'session-runtime: initial passive zone scan failed', { error: errorMessage(error) });
          });
        }
      }, 1500).unref();
      if (droneTimer === null) {
        droneTimer = setInterval(() => {
          if (disposed) return;
          const snap = captureDroneSnapshot({ radius: 12, yBelow: 6, yAbove: 8, label: 'FOLLOW' });
          if (snap) droneRecorder.recordIfChanged(snap, 10_000);
        }, 1500);
        droneTimer.unref();
      }
      if (zoneScanTimer === null) {
        zoneScanTimer = setInterval(() => {
          if (disposed) return;
          void scanZones({ radius: 18 }).catch((error: unknown) => {
            logDebug(logger, 'session-runtime: periodic passive zone scan failed', { error: errorMessage(error) });
          });
        }, 15_000);
        zoneScanTimer.unref();
      }
      if (surfaceMapTimer === null) {
        surfaceMapTimer = setInterval(() => {
          if (disposed) return;
          const now = Date.now();
          const needFast = liveSurfaceCells.size < 500;
          if (!needFast && now - lastSurfaceMapAt < 30_000) return;
          lastSurfaceMapAt = now;
          refreshSurfaceMap();
        }, 5_000);
        surfaceMapTimer.unref();
      }
      if (voxelSweepTimer === null) {
        voxelSweepTimer = setInterval(() => {
          if (disposed) return;
          void sweepLoadedVoxelChunks(4).catch(() => undefined);
        }, 20_000);
        voxelSweepTimer.unref();
      }
    }
    if (knowledgeSyncClient !== null) {
      setTimeout(() => {
        if (!disposed) {
          void runKnowledgeSync().catch((error: unknown) => {
            logDebug(logger, 'session-runtime: initial knowledge sync failed', { error: errorMessage(error) });
          });
        }
      }, 2_500).unref();
      if (knowledgeSyncTimer === null) {
        knowledgeSyncTimer = setInterval(() => {
          if (disposed) return;
          void runKnowledgeSync().catch((error: unknown) => {
            logDebug(logger, 'session-runtime: periodic knowledge sync failed', { error: errorMessage(error) });
          });
        }, 60_000);
        knowledgeSyncTimer.unref();
      }
    }
    if (reflexRuntime !== null) {
      try {
        reflexRuntime.start();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: reflex runtime start failed', {
          error: errorMessage(error),
        });
      }
    }
    if (idleRuntime !== null && startOptions?.startIdle !== false) {
      try {
        const initialPosture = idleOptions?.resolveInitialPosture?.() ?? null;
        const normalizedPosture = initialPosture?.posture.trim().toLowerCase() ?? '';
        if (normalizedPosture === 'off' || normalizedPosture === 'none') {
          // Companion explicitly turned ambient idle off (e.g. active owner directive);
          // keep survival reflexes active without re-enabling ambient idle on reconnect.
        } else if (normalizedPosture !== '') {
          const ownerName = typeof initialPosture?.owner === 'string' && initialPosture.owner.trim() !== ''
            ? initialPosture.owner.trim()
            : undefined;
          const idleApply = idleRuntime.controller.handle({
            preset: normalizedPosture,
            ...(ownerName !== undefined ? { target: ownerName } : {}),
            enabled: true,
          });
          void idleApply.catch((error: unknown) => {
            logWarning(logger, 'session-runtime: initial idle posture apply failed', {
              posture: normalizedPosture,
              error: errorMessage(error),
            });
          });
        } else {
          // IdleController.start() is async (waypoint binding); the adapter
          // kicks it off without blocking the synchronous session start().
          const idleStart = idleRuntime.start();
          void idleStart.catch((error: unknown) => {
            logWarning(logger, 'session-runtime: idle runtime start failed', {
              error: errorMessage(error),
            });
          });
        }
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: idle runtime start failed', {
          error: errorMessage(error),
        });
      }
    }
    if (gameEventBridge !== null) {
      try {
        gameEventBridge.start();
      } catch (error: unknown) {
        logWarning(logger, 'session-runtime: game event bridge start failed', {
          error: errorMessage(error),
        });
      }
    }
    return passiveRuntime !== null ? passiveStarted : protocolStarted;
  };

  const invoke = async (
    name: string,
    rawArgs: unknown = {},
    callCtx: SessionToolCallOptions = {},
  ): Promise<ToolCallResult> => {
    if (disposed) {
      throw new AgentError(
        TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `Session runtime has been disposed (tool: ${name})`,
        { tool: name, reason: 'SESSION_RUNTIME_DISPOSED' },
      );
    }
    if (retiring) throw new AgentError(CODES.CANCELLED, 'Session runtime is switching to a new revision');
    if (name !== 'status') {
      lastExplicitWorkAt = clock.nowMs();
    }
    const audience: ToolAudience = callCtx.audience ?? callCtx.caller?.audience ?? 'worker';
    const callContext: ToolCallContext = {
      audience,
      session: identity,
      ...(callCtx.caller !== undefined ? { caller: callCtx.caller } : {}),
      ...(callCtx.traceId !== undefined ? { traceId: callCtx.traceId } : {}),
      ...(callCtx.deadlineMs !== undefined ? { deadlineMs: callCtx.deadlineMs } : {}),
      ...(callCtx.signal !== undefined ? { signal: callCtx.signal } : {}),
    };
    activeCalls += 1;
    try {
      return await bound.runtime.invoke(name, rawArgs, callContext);
    } finally {
      activeCalls -= 1;
    }
  };

  const refreshPerception = async (
    ctx?: ActionContext,
  ): Promise<ProtocolPerceptionTickResult | null> => {
    if (disposed || protocolPerceptionBridge === null) return null;
    return await protocolPerceptionBridge.tick(ctx);
  };

  return {
    identity,
    scopeKey,
    backend: rawBackend,
    backendAdapter,
    buildingService,
    worldModel,
    mapService,
    zoneManager,
    assetCache,
    voxelChunkStore,
    scanZones,
    passiveRuntime,
    protocolPerceptionBridge,
    reflexRuntime,
    reflexEngine: reflexRuntime?.engine ?? null,
    idleRuntime,
    idleController: idleRuntime?.controller ?? null,
    gameEvents: gameEventBridge,
    refreshSurfaceMap,
    droneRecorder,
    captureDroneSnapshot,
    contextBroker,
    toolRegistry: bound.registry,
    toolRuntime: bound.runtime,
    services,
    profiles,
    get disposed(): boolean {
      return disposed;
    },
    invokeTool: invoke,
    invoke,
    listProfiles: (): ToolProfileMap => profiles,
    getToolProfiles: (): ToolProfileMap => profiles,
    start,
    refreshPerception,
    stop: () => stop(),
    isBusyForReload,
    stopForReload,
    discardForReload: () => dispose(true),
    dispose: () => dispose(),
  };
}
