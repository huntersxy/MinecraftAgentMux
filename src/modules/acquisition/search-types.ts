/**
 * Plain-data contracts for the container search / retrieval services
 * (`mc_search` and `mc_get` domain layer).
 *
 * Everything here is deterministic, synchronous shape-only data. Scope is
 * always derived from the injected `ActionContext.identity`; callers never
 * choose another session's scope.
 */
import type { Vec3 } from './types.ts';

/**
 * Origin of one search hit:
 * - `live`: confirmed by a live scan of nearby loaded containers in this call.
 * - `indexed`: from the persistent container index or legacy chest-memory
 *   cache. Cached rows are invalidated only by overwrite, never by time.
 */
export type SearchItemStatus = 'live' | 'indexed';

/** Which layer produced (or last confirmed) a search hit. */
export type SearchItemSource = 'live' | 'indexed' | 'memory' | 'mixed';

/** Canonical, normalized scope derived from `ctx.identity`. */
export interface SearchScope {
  readonly serverKey: string;
  readonly dimension: string;
  readonly worldId?: string | undefined;
}

/**
 * Arguments accepted by `SearchService.search` (validated from `unknown`).
 *
 * - `item`: item name (namespaced names are normalized, e.g. `minecraft:iron_ingot`).
 * - `count`: minimum stock per container candidate (default `1`).
 * - `near` / `center`: optional origin around which distance is computed and
 *   the live scan is performed. Without an origin no live scan happens.
 * - `radius`: search radius in blocks when an origin is given (default `32`).
 *   Applies to live, indexed and memory candidates.
 * - `includeUnloaded`: default `true`: all cached candidates (persistent
 *   index + legacy memory) are returned regardless of age or load state.
 *   When `false`, cached candidates that were not confirmed by a successful
 *   live scan in this same call are omitted (a current-load preference).
 *   Without a successful live scan the preference has no effect and cached
 *   candidates are retained. Time/age never filters any candidate.
 * - `includeIndexed`: query the persistent container item index and the
 *   optional legacy chest-memory supplement (default `true`).
 * - `includeLive`: run the nearby loaded-container live scan when an origin
 *   and a scanner port are available (default `true`). Set to `false` for an
 *   index-only search.
 * - `limit`: maximum returned results (default `20`, clamped to the
 *   service's configured maximum).
 * - `scope`: optional declaration that must match the scope derived from
 *   `ctx.identity`; it cannot widen or override the session scope.
 */
export interface SearchArgs {
  readonly item: string;
  readonly count?: number | undefined;
  readonly near?: Vec3 | undefined;
  readonly center?: Vec3 | undefined;
  readonly radius?: number | undefined;
  readonly includeUnloaded?: boolean | undefined;
  readonly includeIndexed?: boolean | undefined;
  readonly includeLive?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly scope?: SearchScope | string | undefined;
}

/** One located container holding the requested item. */
export interface SearchResultItem {
  /** Stable unique id within this service session; accepted by `mc_get({id})`. */
  readonly id: string;
  readonly item: string;
  readonly count: number;
  readonly containerType?: string | undefined;
  readonly position: Vec3;
  readonly dimension?: string | undefined;
  readonly scopeKey: string;
  readonly distance?: number | undefined;
  readonly source: SearchItemSource;
  /** Derived from layer merge (`live` scan beats `indexed` cache); never age-based. */
  readonly status: SearchItemStatus;
  /** Display/sorting metadata only; old timestamps never hide or expire a row. */
  readonly confidence?: number | undefined;
  readonly lastVerifiedAt?: string | undefined;
  /** Canonical container key (`containerPositionKey`, floored `x,y,z`). */
  readonly containerPosKey: string;
  /** Provenance label from the producing layer (index row `source`, memory key, `live_scan`). */
  readonly sourceId?: string | undefined;
  /** Optional diagnostic note; age-based expiry is never reported here. */
  readonly reason?: string | undefined;
}

/** Result of one `search` call. Always `ok: true` for valid invocations. */
export interface SearchResult {
  readonly ok: true;
  readonly action: 'search';
  readonly item: string;
  /** Effective minimum per-container count. */
  readonly count: number;
  readonly results: readonly SearchResultItem[];
  /** Number of merged candidates before `limit` was applied. */
  readonly total: number;
  /** Sum of `count` across returned `results`. */
  readonly matchedCount: number;
  /** Raw rows returned by the persistent index lookup (`0` when skipped/failed). */
  readonly indexedCandidates: number;
  /** Distinct loaded containers represented in the live scan payload. */
  readonly liveScanned: number;
  /** Canonical scope key derived from `ctx.identity`. */
  readonly scope: string;
  readonly dimension: string;
  readonly origin?: Vec3 | undefined;
  readonly radius?: number | undefined;
  readonly limit: number;
  readonly truncated: boolean;
  readonly warnings: readonly string[];
  readonly searchedAt: string;
}

/**
 * Arguments accepted by `SearchService.get` (validated from `unknown`).
 *
 * Either `id` (a `search` result id from this session) or `item` must be
 * given. With `item`, `from` optionally pins the source container (position
 * object/array or `"x,y,z"` key); without `from`, the best matching candidate
 * is resolved through the same search pipeline.
 */
export interface GetArgs {
  readonly id?: string | undefined;
  readonly item?: string | undefined;
  readonly count?: number | undefined;
  readonly from?: Vec3 | readonly number[] | string | undefined;
  readonly scope?: SearchScope | string | undefined;
}

/** Resolved container target referenced by `get` requests and results. */
export interface GetContainerRef {
  readonly position: Vec3;
  readonly containerPosKey: string;
  readonly type?: string | undefined;
  readonly dimension?: string | undefined;
}

/** Known machine-readable failure reasons returned in `GetResult.reason`. */
export const GET_REASONS = Object.freeze({
  INVALID_ARGS: 'INVALID_ARGS',
  SEARCH_RESULT_NOT_FOUND: 'SEARCH_RESULT_NOT_FOUND',
  SEARCH_RESULT_STALE: 'SEARCH_RESULT_STALE',
  TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
  STALE_TARGET: 'STALE_TARGET',
  CONTAINER_PROTECTED: 'CONTAINER_PROTECTED',
  NO_PATH: 'NO_PATH',
  CANCELLED: 'CANCELLED',
  TIMEOUT: 'TIMEOUT',
  QUANTITY_SHORTFALL: 'QUANTITY_SHORTFALL',
  UNVERIFIED_WITHDRAWAL: 'UNVERIFIED_WITHDRAWAL',
  GET_PORT_UNAVAILABLE: 'GET_PORT_UNAVAILABLE',
  ACTION_FAILED: 'ACTION_FAILED',
} as const);

/** Machine-readable ids of warnings attached to search/get results. */
export const SEARCH_WARNINGS = Object.freeze({
  INDEX_PORT_UNAVAILABLE: 'INDEX_PORT_UNAVAILABLE',
  INDEX_LOOKUP_FAILED: 'INDEX_LOOKUP_FAILED',
  INDEX_UPSERT_FAILED: 'INDEX_UPSERT_FAILED',
  INDEX_DELETE_FAILED: 'INDEX_DELETE_FAILED',
  LIVE_SCANNER_UNAVAILABLE: 'LIVE_SCANNER_UNAVAILABLE',
  LIVE_SCAN_FAILED: 'LIVE_SCAN_FAILED',
  MEMORY_LOOKUP_FAILED: 'MEMORY_LOOKUP_FAILED',
} as const);

/** Warning id union (open for future additive warnings). */
export type SearchWarning = string;

/**
 * Result of one `get` call. Never thrown: failures are structured with
 * `ok: false`, a machine-readable `reason`/`error` and a human `message`.
 * Success requires the execution port to report `ok`, `verified` and
 * `withdrawn >= requested`; anything else is reported as a failure.
 */
export interface GetResult {
  readonly ok: boolean;
  readonly action: 'get';
  readonly id?: string | undefined;
  /** Normalized item name (`''` only when arguments were invalid). */
  readonly item: string;
  readonly requested: number;
  readonly withdrawn: number;
  readonly verified: boolean;
  readonly remaining?: number | undefined;
  readonly container?: GetContainerRef | undefined;
  /** Canonical `containerPosKey` of the resolved source container. */
  readonly from?: string | undefined;
  /** Candidate origin at resolution time (`live` or `indexed`). */
  readonly status?: SearchItemStatus | undefined;
  readonly source?: SearchItemSource | undefined;
  /** Machine-readable failure reason (absent on success). */
  readonly reason?: string | undefined;
  /** Machine-readable failure code (absent on success). */
  readonly error?: string | undefined;
  /** Human-readable failure description (absent on success). */
  readonly message?: string | undefined;
  readonly indexUpdated?: boolean | undefined;
  readonly warnings?: readonly string[] | undefined;
}
