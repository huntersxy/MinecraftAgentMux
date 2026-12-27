/**
 * Versioned adapter-context port (backed by the optional `compat-mod` HTTP
 * bridge).
 *
 * The adapter mod is the only source of server-side rich context (off-screen
 * player state, full inventory summaries and block attribution events). This
 * port exposes normalized records only; it never makes decisions and works
 * without the mod through explicit degradation:
 *
 * - no endpoint / unreachable endpoint -> `availability()` reports
 *   `available: false` with a machine-readable `reason`, and every read
 *   returns `null` or an empty batch instead of throwing;
 * - capability tokens not declared by the mod -> the related read returns
 *   `null` / an empty batch without issuing a request;
 * - malformed records or unsupported schema versions are rejected, never
 *   coerced into plausible-looking data.
 *
 * Every normalized snapshot, event and event batch carries
 * `source: 'adapter-mod'` and `schemaVersion` so downstream world models can
 * keep provenance and freshness separate from protocol-visible observations.
 * Callers must check declared capability tokens (for example
 * `player.snapshot`, `player.events`, `world.attribution`) before consuming
 * richer fields.
 */

export type AdapterSource = 'adapter-mod';

/** Player identity supplied by or for the adapter mod. At least one of the fields is required. */
export interface AdapterPlayerRef {
  /** Canonical hyphenated lowercase UUID when known. */
  readonly uuid?: string;
  /** Player name when known; allowed to be absent when only a UUID is known. */
  readonly name?: string;
}

/** Block/world coordinates. */
export interface AdapterPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Normalized item stack; empty slots are represented as `null` (or omitted from sparse lists). */
export interface AdapterItemStack {
  /** Registry id, e.g. `minecraft:iron_pickaxe`. */
  readonly id: string;
  readonly count: number;
  /** Inventory slot index when exposed by the mod. */
  readonly slot?: number;
  /** Optional display / registry name supplied by the mod. */
  readonly name?: string;
  /** Remaining durability when exposed. */
  readonly damage?: number;
  readonly maxDamage?: number;
}

export type AdapterArmorSlot = 'feet' | 'legs' | 'chest' | 'head';

/** Non-empty equipped armor piece; empty armor slots are omitted from the list. */
export interface AdapterArmorPiece {
  readonly slot: AdapterArmorSlot;
  readonly id: string;
  readonly count: number;
  readonly name?: string;
  readonly damage?: number;
  readonly maxDamage?: number;
}

/** Vehicle the player is riding, if any. */
export interface AdapterVehicleRef {
  /** Entity type registry id, e.g. `minecraft:oak_boat`. */
  readonly type: string;
  /** Optional entity id/UUID string exposed by the mod. */
  readonly id?: string;
  readonly name?: string;
}

/**
 * Inventory summary. `summaryOnly: true` means the mod deliberately exposes
 * only aggregate counts/usage and `slots` is empty (privacy configuration);
 * callers must not interpret that as an empty inventory.
 */
export interface AdapterInventorySummary {
  readonly summaryOnly: boolean;
  readonly slots: readonly AdapterItemStack[];
  readonly totalSlots?: number;
  readonly usedSlots?: number;
  readonly itemCount?: number;
}

export interface AdapterTimestamp {
  /** Server wall-clock time in epoch milliseconds, when available. */
  readonly serverTime?: number;
  /** Time at which the adapter observed/served the record, in epoch milliseconds. */
  readonly observedAt: number;
}

export type AdapterGameMode = 'survival' | 'creative' | 'adventure' | 'spectator' | 'unknown';

/** Normalized player snapshot (epoch-millisecond timestamps, validated numeric fields). */
export interface PlayerSnapshot {
  readonly schemaVersion: number;
  readonly source: AdapterSource;
  readonly player: AdapterPlayerRef;
  readonly position: AdapterPosition;
  readonly dimension: string;
  readonly health: number;
  readonly maxHealth?: number;
  readonly food: number;
  readonly saturation: number;
  readonly xpLevel: number;
  readonly gameMode: AdapterGameMode;
  readonly sleeping: boolean;
  readonly vehicle: AdapterVehicleRef | null;
  readonly selectedHotbarSlot: number;
  readonly heldItem: AdapterItemStack | null;
  /** Off-hand item when exposed by the mod; `null` when empty/not provided. */
  readonly offhand?: AdapterItemStack | null;
  readonly armor: readonly AdapterArmorPiece[];
  /** `null` when inventory is not exposed; check `summaryOnly` before reading `slots`. */
  readonly inventory: AdapterInventorySummary | null;
  readonly timestamp: AdapterTimestamp;
}

/**
 * Known v1 event types. The wire contract is extensible: `type` is a plain
 * string so newer mods can emit additional tokens (`item_dropped`, sleeping,
 * damage, etc.) with their details in `payload`.
 */
export type KnownPlayerActionEventType =
  | 'block_placed'
  | 'block_broken'
  | 'item_used'
  | 'item_dropped'
  | 'container_opened'
  | 'crafted'
  | 'player_joined'
  | 'player_left'
  | 'dimension_changed'
  | 'death';

export interface AdapterBlockRef extends AdapterPosition {
  /** Block type registry id when provided by the mod. */
  readonly id?: string;
  readonly dimension?: string;
}

/** Normalized incremental player action event. */
export interface PlayerActionEvent {
  readonly schemaVersion: number;
  readonly source: AdapterSource;
  /** Monotonic sequence number per server lifecycle (starts at 1). */
  readonly seq: number;
  /** Event time in epoch milliseconds. */
  readonly at: number;
  /** Event token, e.g. `block_placed`, `container_opened`; future tokens are allowed. */
  readonly type: string;
  readonly player: AdapterPlayerRef;
  readonly dimension?: string;
  readonly position?: AdapterPosition;
  readonly block?: AdapterBlockRef;
  readonly item?: AdapterItemStack;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/**
 * Incremental event page.
 *
 * Cursor semantics (v1): `since` is inclusive and denotes the next expected
 * sequence number. The returned `nextSeq` is the cursor to pass as `since` on
 * the following call (last returned `seq + 1`, or the echoed `since` for an
 * empty page). `epoch` identifies one server lifecycle; callers must reset
 * their cursor to `eventCursor.firstSeq` when the epoch changes.
 */
export interface AdapterEventBatch {
  readonly schemaVersion: number;
  readonly source: AdapterSource;
  readonly events: readonly PlayerActionEvent[];
  /** Inclusive cursor for the next `getPlayerEvents({ since })` call. */
  readonly nextSeq: number;
  readonly hasMore?: boolean;
  /** Server lifecycle id; changes on server restart. */
  readonly epoch?: string;
  /** Newest sequence assigned by the server, when reported. */
  readonly latestSeq?: number;
  /** Earliest sequence still retained in the ring buffer, when reported. */
  readonly earliestSeq?: number;
  /** True when the requested `since` predates the retained buffer (events were lost). */
  readonly truncated?: boolean;
}

/** Cursor metadata advertised by the mod. */
export interface AdapterEventCursorOptions {
  /** Earliest readable sequence number (inclusive); 1 when the buffer is empty. */
  readonly firstSeq: number;
  /** Newest assigned sequence number; 0 when no event has been assigned yet. */
  readonly latestSeq?: number;
  /** Maximum page size accepted by the events endpoint (default 500 in v1). */
  readonly maxLimit?: number;
}

export interface AdapterContextSupports {
  readonly snapshot?: boolean;
  readonly events?: boolean;
  readonly inventory?: boolean;
  readonly exposeInventory?: boolean;
  readonly worldAttribution?: boolean;
  readonly allowlistConfigured?: boolean;
  readonly eventBufferSize?: number;
}

/**
 * Versioned capabilities response. `protocolVersion` is normalized to a number
 * even though the wire value is the string `"1"`; `capabilities` holds tokens
 * such as `player.snapshot`, `player.events`, `world.attribution`.
 */
export interface AdapterCapabilities {
  readonly schemaVersion: number;
  readonly source: AdapterSource;
  readonly protocolVersion: number;
  readonly modVersion: string;
  readonly adapter?: string;
  readonly capabilities: readonly string[];
  /** Server lifecycle id used to detect event-cursor resets after restarts. */
  readonly eventEpoch?: string;
  readonly eventCursor: AdapterEventCursorOptions;
  readonly eventTypes?: readonly string[];
  readonly supports?: AdapterContextSupports;
}

export type AdapterContextUnavailableReason =
  | 'not-configured'
  | 'invalid-endpoint'
  | 'discovery-failed'
  | 'unreachable'
  | 'http-error'
  | 'invalid-response'
  | 'unsupported-version'
  | 'no-capabilities';

/** Availability snapshot for callers deciding whether to poll/consume rich context. */
export interface AdapterContextStatus {
  readonly available: boolean;
  /** Stable reason code when `available` is false. */
  readonly reason?: AdapterContextUnavailableReason;
  /** Declared capability tokens (empty when unavailable). */
  readonly capabilities: readonly string[];
  /** Resolved adapter base URL (no `/context/v1` suffix), when known. */
  readonly endpoint?: string;
  readonly schemaVersion?: number;
  readonly protocolVersion?: number;
  readonly modVersion?: string;
}

export interface AdapterPlayerEventsQuery {
  /** Inclusive cursor (next expected sequence number); defaults to `eventCursor.firstSeq`. */
  readonly since?: number;
  /** Page size (default 100, clamped to `eventCursor.maxLimit`). */
  readonly limit?: number;
}

/**
 * Optional server-context capability consumed by perception/runtime adapters.
 *
 * All reads are asynchronous and return normalized records only. Unavailable
 * or unsupported reads resolve to `null` or an empty batch (with the input
 * cursor preserved) rather than rejecting.
 */
export interface AdapterContextPort {
  availability(): Promise<AdapterContextStatus>;
  getCapabilities(): Promise<AdapterCapabilities | null>;
  getPlayerSnapshot(player: AdapterPlayerRef): Promise<PlayerSnapshot | null>;
  getPlayerEvents(query?: AdapterPlayerEventsQuery): Promise<AdapterEventBatch>;
  ping?(): Promise<boolean>;
}
