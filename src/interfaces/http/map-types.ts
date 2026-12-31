/**
 * Public contracts for the `/api/map/*` HTTP interface layer.
 *
 * This layer is transport-only: it never imports `McAgent`, legacy servers or
 * global singletons. Callers inject an `AtlasRepository`-compatible read port,
 * a clock, and optionally logger/session/scope/refresh hooks. Responses use
 * the shared `{ ok: true, ... }` / `{ ok: false, error: { code, message } }`
 * envelope.
 */
import type { ClockPort, LoggerPort } from '../../ports/index.ts';
import type {
  Affiliation,
  AtlasHotspotRecord,
  AtlasHotspotStatus,
  AtlasLegendEntry,
  AtlasMapScene,
  AtlasRepository,
  Bounds3D,
  MapHotspotDetail,
  MapHotspotLayerBucket,
  MapHotspotStatus,
  MapHotspotType,
  MapLayerId,
  MapLayerSelector,
  MapProjectionConfig,
  MapService,
  MarkedZone,
  MarkZoneInput,
  ObservedSign,
  PassiveIngestResult,
  UpdateZoneInput,
  Vec2,
  Vec3,
} from '../../modules/perception/index.ts';
import type { MapImageResult } from '../../runtime/render/map-png.ts';
import type { CompatAssetCache } from '../../runtime/render/asset-cache.ts';

/**
 * Minimal read-only atlas surface used by the HTTP layer. A full
 * `AtlasRepository` (e.g. `createSqliteAtlasRepository`) satisfies it, while
 * read-only consumers can implement just `listHotspots` (and
 * optionally `listCells` / `listCoverage` / `ping`). When the cell readers
 * are present, atlas-backed scenes also carry the terrain and coverage
 * layers (see `runtime/adapters/atlas-map-source.ts`).
 */
export type MapAtlasReader = Pick<AtlasRepository, 'listHotspots'>
  & Partial<Pick<AtlasRepository, 'listCells' | 'listCoverage' | 'ping'>>;

/** One scope entry accepted from `listScopes`, session/scope resolvers or a string key. */
export interface MapScopeDescriptor {
  /** Canonical `serverKey|dimension[|worldId]` key. Takes precedence when present. */
  readonly scopeKey?: string;
  readonly serverKey?: string;
  readonly dimension?: string;
  readonly worldId?: string;
  readonly label?: string;
  readonly active?: boolean;
}

export type MapScopeCandidate = string | MapScopeDescriptor | null | undefined;

/** Normalized scope summary returned by `GET /api/map/scopes`. */
export interface MapScopeSummary {
  readonly scopeKey: string;
  readonly serverKey?: string;
  readonly dimension?: string;
  readonly worldId?: string;
  readonly label?: string;
  /** Present (`true`) for the scope resolved as current for this request. */
  readonly active?: boolean;
}

/** Optional session-derived scope provider for the HTTP composition root. */
export interface MapApiSession {
  /** Canonical key or structured scope for the active session. */
  currentScope?(): MapScopeCandidate | Promise<MapScopeCandidate>;
  /** Fallback derived via `perceptionScopeKey(identity)`. */
  identity?(): MapScopeCandidate | Promise<MapScopeCandidate>;
}

export type MapScopeResolver = (
  request: Request,
) => MapScopeCandidate | Promise<MapScopeCandidate>;

export type MapScopeListProvider = () => readonly MapScopeCandidate[] | Promise<readonly MapScopeCandidate[]>;

export interface MapServiceFactoryContext {
  readonly scopeKey: string;
  readonly clock: ClockPort;
  readonly atlas?: MapAtlasReader;
}

/** Builds a scope-bound `MapService` per request (useful for live sources). */
export type MapServiceFactory = (
  context: MapServiceFactoryContext,
) => MapService | Promise<MapService>;

/** Optional refresh capability; without it `POST /api/map/refresh` returns 501. */
export interface MapRefreshRequest {
  readonly scopeKey: string;
  readonly bounds?: Bounds3D;
  readonly layers?: readonly MapLayerSelector[];
}

export interface MapRefreshResult {
  readonly accepted: boolean;
  readonly message?: string;
  readonly reason?: string;
}

export interface MapRefreshPort {
  refresh(request: MapRefreshRequest): MapRefreshResult | Promise<MapRefreshResult>;
}

export interface MapZonePort {
  listZones(scopeKey: string): readonly MarkedZone[] | Promise<readonly MarkedZone[]>;
  markZone(
    scopeKey: string,
    input: MarkZoneInput,
  ): Promise<{
    readonly zone: MarkedZone;
    readonly promotedFromPassive: boolean;
    readonly supersededPassiveIds: readonly string[];
  }>;
  updateZone(scopeKey: string, id: string, patch: UpdateZoneInput): Promise<MarkedZone | null>;
  deleteZone(scopeKey: string, id: string): Promise<boolean>;
  scanZones?(
    scopeKey: string,
    options?: { readonly center?: Vec3; readonly radius?: number },
  ): Promise<PassiveIngestResult>;
  listSigns?(scopeKey: string): readonly ObservedSign[] | Promise<readonly ObservedSign[]>;
}

/**
 * Injected services for the map HTTP layer.
 *
 * Scope precedence: explicit `?scopeKey=` / `X-Map-Scope-Key` (or
 * `X-Map-Scope`) header, then `resolveScope(request)`, then
 * `session.currentScope()`, then `session.identity()`. Missing scope is a 400.
 *
 * Data source precedence: a `mapService` factory is called per request; a
 * prebuilt `MapService` is reused only when its bound `scope` matches;
 * otherwise persisted hotspots are composed from `atlas` for the requested
 * scope. When neither source is configured, scoped routes return 503
 * `MAP_UNAVAILABLE`.
 */
export interface MapApiServices {
  /** Read-only atlas reader (typically the composed `AtlasRepository`). */
  readonly atlas?: MapAtlasReader;
  /** Prebuilt scope-bound service or per-request factory. */
  readonly mapService?: MapService | MapServiceFactory;
  /**
   * Dynamic resolver evaluated per request (e.g. the active session runtime's
   * live map service); wins over `mapService` when it returns a service.
   */
  readonly getMapService?: () => MapService | undefined;
  readonly projectZoneHotspot?: (record: AtlasHotspotRecord) => AtlasHotspotRecord;
  /** Optional compat-mod texture cache for textured 2D map PNG rendering. */
  readonly getAssetCache?: () => CompatAssetCache | null | undefined;
  readonly clock: ClockPort;
  readonly logger?: LoggerPort;
  readonly session?: MapApiSession;
  /** Optional resolver invoked for data routes when no explicit scope is given. */
  readonly resolveScope?: MapScopeResolver;
  /** Optional scope registry for `GET /api/map/scopes`. */
  readonly listScopes?: MapScopeListProvider;
  /** Optional refresh implementation for `POST /api/map/refresh`. */
  readonly refresh?: MapRefreshPort;
  /** Optional active/passive zone management port for `/api/map/zones*`. */
  readonly zones?: MapZonePort;
  /** Optional projection config used when building the atlas-backed service. */
  readonly mapConfig?: Partial<MapProjectionConfig>;
}

/* -------------------------------------------------------------------------- */
/* Response shapes                                                            */
/* -------------------------------------------------------------------------- */

export interface MapApiErrorResponse {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}

export interface MapApiScopesResponse {
  readonly ok: true;
  readonly scopes: readonly MapScopeSummary[];
}

export interface MapApiSceneResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly scene: AtlasMapScene;
}

export interface MapApiImageMetaResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly image: MapImageResult;
}

/** Structured hotspot item returned by `GET /api/map/hotspots`. */
export interface MapHotspotSummary {
  readonly id: string;
  /** 1-based position in the filtered hotspot list. */
  readonly marker: number;
  readonly type: MapHotspotType;
  readonly subtype?: string;
  readonly label: string;
  readonly layer: MapLayerId;
  readonly layerId: MapHotspotLayerBucket;
  readonly affiliation?: Affiliation;
  readonly center: Vec2;
  readonly bounds?: Bounds3D;
  readonly position?: Vec3;
  readonly polygon?: readonly Vec2[];
  readonly priority?: number;
  /** Projection status from `MapService` (`active` | `live`). */
  readonly status: MapHotspotStatus;
  /** Explicit persisted atlas lifecycle status when backed by atlas data. */
  readonly lifecycleStatus?: AtlasHotspotStatus;
  readonly confidence: number;
  readonly observedAt?: number;
  readonly source?: string;
  readonly placeId?: string;
  readonly memoryRef?: string;
}

export interface MapApiHotspotsResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly hotspots: readonly MapHotspotSummary[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly truncated: boolean;
}

export interface MapApiHotspotResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly hotspot: MapHotspotDetail;
}

export interface MapApiLegendResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly legend: readonly AtlasLegendEntry[];
}

export interface MapApiHealthResponse {
  readonly ok: true;
  readonly status: 'ok';
  readonly atlas: 'ok' | 'unchecked' | 'not_configured';
}

export interface MapApiRefreshResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly accepted: boolean;
  readonly message?: string;
  readonly reason?: string;
}
