/**
 * Dependency-injection ports for the container search / retrieval service.
 *
 * Every port receives the per-call `ActionContext` explicitly (except the
 * persistent container index, whose shape intentionally mirrors
 * `AtlasRepository` so the composition root can inject the PostgreSQL atlas
 * repository directly without an adapter). All methods are async and
 * failures reject; the service isolates non-critical port failures.
 */
import type { ActionContext } from '../../ports/session.ts';
import type {
  AtlasRepository,
  ContainerItemIndexRecord,
} from '../perception/index.ts';
import type {
  GetContainerRef,
  SearchItemSource,
  SearchItemStatus,
  SearchScope,
} from './search-types.ts';
import type { Vec3 } from './types.ts';

/* ------------------------- persistent container index ---------------------- */

/**
 * Narrow structural subset of `AtlasRepository` used by the search service,
 * derived with `Pick` so `PostgresAtlasRepository` is assignable without an
 * adapter.
 */
export type ContainerIndexPort = Pick<
  AtlasRepository,
  'searchContainerItems' | 'upsertContainerItems' | 'deleteContainerItem'
>;

/* ------------------------------ live scanning ----------------------------- */

/** Request handed to the live scanner for nearby loaded containers. */
export interface LiveContainerScanRequest {
  readonly scopeKey: string;
  readonly scope: SearchScope;
  readonly item: string;
  readonly minCount: number;
  readonly origin: Vec3;
  readonly radius: number;
  readonly limit: number;
}

/**
 * Scans nearby **loaded** containers (chests, barrels, furnaces, modded
 * containers, ...) at runtime and returns their current contents as container
 * item index rows (one record per itemId per container, all items found).
 * Rows must carry the current `scopeKey`; the service ignores foreign scopes.
 */
export interface LiveContainerScannerPort {
  scanLoadedContainers(
    request: LiveContainerScanRequest,
    ctx: ActionContext,
  ): Promise<readonly ContainerItemIndexRecord[]>;
}

/* --------------------------- legacy chest memory -------------------------- */

/** Snapshot of one persisted legacy `memory_chests` record. */
export interface MemoryChestRecord {
  readonly scopeKey: string;
  readonly position: Vec3;
  readonly containerType?: string | undefined;
  /** Item name -> stock count; raw/unnormalized names are normalized by the service. */
  readonly counts: Readonly<Record<string, number | undefined>>;
  readonly lastInspectedAt?: string | undefined;
  /** Optional provenance id (e.g. memory key/title). */
  readonly sourceId?: string | undefined;
}

/** Query for the optional legacy chest-memory supplement. */
export interface MemoryChestQuery {
  readonly scopeKey: string;
  readonly scope: SearchScope;
  readonly item: string;
  readonly minCount: number;
}

/** Read-only adapter over persisted `memory_chests` records for one scope. */
export interface MemoryChestPort {
  listMemoryChests(query: MemoryChestQuery, ctx: ActionContext): Promise<readonly MemoryChestRecord[]>;
}

/* ------------------------------ get execution ----------------------------- */

/** Request to navigate to a container, open it, withdraw items and verify. */
export interface WithdrawContainerItemRequest {
  readonly container: GetContainerRef;
  readonly item: string;
  readonly count: number;
  readonly searchId?: string | undefined;
  /** Stock reported by the search candidate, when known. */
  readonly expectedCount?: number | undefined;
  /** Candidate origin at resolution time (`live` or `indexed`). */
  readonly status?: SearchItemStatus | undefined;
  readonly source?: SearchItemSource | undefined;
}

/**
 * Outcome reported by the execution adapter after approaching and opening the
 * container, moving items out, closing it and reading back the inventory.
 */
export interface WithdrawContainerItemOutcome {
  readonly ok: boolean;
  readonly withdrawn: number;
  readonly verified: boolean;
  /** Items of this type left in the container after the withdrawal, if observed. */
  readonly remaining?: number | null | undefined;
  /** Machine-readable failure reason (e.g. `STALE_TARGET`, `QUANTITY_SHORTFALL`). */
  readonly reason?: string | undefined;
  /** Machine-readable error code (or legacy human error text). */
  readonly error?: string | undefined;
  readonly message?: string | undefined;
  /** Updated container position/type if the adapter observed a different one. */
  readonly container?: {
    readonly position?: Vec3 | undefined;
    readonly type?: string | undefined;
  } | undefined;
}

/**
 * Adapter that performs the full retrieval: pathfind, approach/load the
 * chunk, open the container, withdraw the requested count, close it on
 * failure/completion and read back the inventory to verify the withdrawal.
 */
export interface GetItemExecutionPort {
  withdrawContainerItem(
    request: WithdrawContainerItemRequest,
    ctx: ActionContext,
  ): Promise<WithdrawContainerItemOutcome>;
}
