/**
 * Core perception contracts shared by sensors, the world model, context
 * projection and the atlas/map data layer.
 *
 * Conventions:
 * - Coordinates are block coordinates (`Vec3`).
 * - Timestamps (at, observedAt, firstSeenAt, lastSeenAt, expiresAt, generatedAt)
 *   are epoch milliseconds supplied by injected clocks/adapters; this module
 *   never calls Date.now() itself.
 * - Records are immutable by contract (`readonly`); constructors return fresh
 *   objects instead of mutating inputs.
 */
import type { SessionIdentity } from '../../ports/session.ts';

export interface Vec2 {
  readonly x: number;
  readonly z: number;
}

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Bounds3D {
  readonly min: Vec3;
  readonly max: Vec3;
}

export type BlockPropertyValue = string | number | boolean;
export type BlockProperties = Readonly<Record<string, BlockPropertyValue>>;

/** A single block observation supplied by a sensor/adapter. */
export interface BlockSample {
  readonly position: Vec3;
  readonly name: string;
  readonly properties?: BlockProperties;
  /** Raw adapter/mod block-state payload; opaque and forward compatible. */
  readonly state?: Readonly<Record<string, unknown>>;
  /** Optional registry/mod tags (e.g. `minecraft:logs`, `mymod:planks`). */
  readonly tags?: readonly string[];
}

/**
 * Scope accepted by perception records. Both `SessionIdentity` (ports/session)
 * and the memory module's `MemoryScope` are structurally assignable to this
 * shape without perception importing either consumer.
 */
export interface PerceptionScope {
  readonly serverKey: string;
  readonly dimension: string;
  readonly worldId?: string;
  readonly host?: string;
  readonly port?: number;
}

export type WorldSignalScope = SessionIdentity | PerceptionScope;

export type WorldSignalSource =
  | 'protocol-self'
  | 'protocol-observed'
  | 'adapter-mod'
  | 'memory-prior'
  | 'runtime';

/**
 * Unified envelope for every passive-perception input.
 *
 * `freshnessMs` is a relative TTL from `at`; `expiresAt` is an absolute
 * epoch-ms deadline and wins when both are present.
 */
export interface WorldSignal<TPayload = unknown> {
  readonly id?: string;
  readonly kind?: string;
  readonly source: WorldSignalSource;
  readonly at: number;
  readonly seq?: number;
  readonly scope?: WorldSignalScope;
  readonly confidence: number;
  readonly freshnessMs?: number;
  readonly expiresAt?: number;
  readonly payload: TPayload;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type FeatureKind =
  | 'tree'
  | 'forest'
  | 'crop_field'
  | 'workstation_cluster'
  | 'building'
  | 'village'
  | 'other';

/** L1 feature: a clustered object/area with summary attributes only. */
export interface PerceivedFeature {
  readonly id: string;
  readonly kind: FeatureKind;
  readonly label: string;
  readonly bounds: Bounds3D;
  /** Representative integer anchor (rounded centroid of member blocks). */
  readonly anchor: Vec3;
  /** Only materialized for L2 queries; omitted from L0/L1 summaries. */
  readonly positions?: readonly Vec3[];
  readonly sampleCount: number;
  readonly blockCounts: Readonly<Record<string, number>>;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly confidence: number;
  readonly regionId?: string;
  readonly evidence?: readonly string[];
}

export type RegionKind =
  | 'forest'
  | 'farmland'
  | 'built_area'
  | 'settlement'
  | 'work_area'
  | 'mixed';

/** L0 region/landmark: groups one or more features spatially. */
export interface PerceivedRegion {
  readonly id: string;
  readonly kind: RegionKind;
  readonly label: string;
  readonly bounds: Bounds3D;
  readonly anchor: Vec3;
  readonly featureIds: readonly string[];
  readonly sampleCount: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly confidence: number;
}

export type Affiliation = 'self' | 'owner' | 'shared' | 'discovered';

export type PlaceType =
  | 'home'
  | 'farm'
  | 'building'
  | 'storage'
  | 'mine'
  | 'village'
  | 'workstation_cluster'
  | 'owner_dwell'
  | 'landmark'
  | 'other';

export type ActorRole = 'self' | 'owner' | 'other' | 'unknown';

/**
 * Event/adapter/mod evidence supporting ownership or use of a thing or place.
 * `actorRole` is filled by the normalizing boundary that knows whether the
 * actor is the companion itself, the owner, or someone else.
 */
export interface OwnershipEvidence {
  readonly id?: string;
  readonly at: number;
  readonly source: WorldSignalSource;
  /** e.g. place, plant, build, craft, use, break, harvest, claim, visit, discover. */
  readonly action: string;
  readonly actorRef?: string;
  readonly actorName?: string;
  readonly actorRole?: ActorRole;
  /** Explicit affiliation asserted by a trusted normalized source. */
  readonly affiliation?: Affiliation;
  readonly position?: Vec3;
  readonly blockName?: string;
  readonly featureId?: string;
  readonly placeId?: string;
  readonly confidence: number;
  readonly scope?: WorldSignalScope;
  readonly detail?: Readonly<Record<string, unknown>>;
}

/** Persisted/derived place record with attribution and evidence trail. */
export interface PerceivedPlace {
  readonly id: string;
  readonly type: PlaceType;
  readonly label: string;
  readonly affiliation: Affiliation;
  readonly ownerRef?: string;
  readonly bounds: Bounds3D;
  readonly centroid: Vec3;
  readonly evidence: readonly OwnershipEvidence[];
  readonly confidence: number;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly memoryRef?: string;
  readonly featureIds?: readonly string[];
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export type ThreatPriority = 'low' | 'medium' | 'high' | 'critical';

export interface ThreatTarget {
  readonly id?: string;
  readonly name: string;
  /** e.g. hostile, hazard, player, unknown. */
  readonly category?: string;
}

/**
 * A perception fact ("something dangerous is here"), never a tactical decision.
 * Reflex/combat layers subscribe to these and choose what to do.
 */
export interface ThreatSignal {
  readonly id?: string;
  /** e.g. hostile-entity, hazard-block, owner-attacked. */
  readonly kind: string;
  readonly priority: ThreatPriority;
  readonly target: ThreatTarget;
  readonly position?: Vec3;
  readonly distance?: number;
  /** What the distance is relative to: self, owner, home, ... */
  readonly relativeTo?: string;
  readonly confidence: number;
  readonly observedAt: number;
  readonly expiresAt?: number;
  readonly source: WorldSignalSource;
  readonly scope?: WorldSignalScope;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export type ContextAudience = 'chat' | 'worker' | 'reflex' | 'plugin';

export interface ContextProvenance {
  /** Source identifier (a `WorldSignalSource` or a provider-specific name). */
  readonly source: string;
  readonly confidence: number;
  readonly observedAt: number;
  readonly expiresAt?: number;
}

export interface ContextItem {
  readonly id?: string;
  /** e.g. self, owner, threat, place, event, memory, hint. */
  readonly kind: string;
  readonly summary: string;
  readonly priority?: number;
  readonly data?: unknown;
  readonly provenance: ContextProvenance;
}

export interface ContextBudget {
  readonly maxItems?: number;
  readonly maxChars?: number;
  readonly usedItems?: number;
  readonly usedChars?: number;
  readonly truncated?: boolean;
  readonly droppedKinds?: readonly string[];
}

/** Audience-trimmed context payload assembled by a future ContextBroker. */
export interface ContextPacket {
  readonly audience: ContextAudience;
  readonly scope?: WorldSignalScope;
  readonly generatedAt: number;
  readonly items: readonly ContextItem[];
  readonly truncated: boolean;
  readonly budget?: ContextBudget;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type MapLayerId =
  | 'terrain'
  | 'places'
  | 'threats'
  | 'routes'
  | 'realtime'
  | 'grid'
  | 'overlay';

export type MapHotspotType =
  | 'place'
  | 'feature'
  | 'threat'
  | 'entity'
  | 'hazard'
  | 'route'
  | 'marker'
  | 'other';

/** Map-facing projection of a place/feature/threat/entity. */
export interface MapHotspot {
  readonly id: string;
  readonly type: MapHotspotType;
  readonly subtype?: string;
  readonly label: string;
  readonly layer: MapLayerId;
  readonly affiliation?: Affiliation;
  readonly bounds?: Bounds3D;
  readonly position?: Vec3;
  /** Optional 2D footprint polygon in world (x,z) coordinates. */
  readonly polygon?: readonly Vec2[];
  readonly priority?: number;
  readonly confidence: number;
  readonly source?: string;
  readonly observedAt?: number;
  /** Realtime-only deadline (threats/live entities); persistent map-cache hotspots never set it. */
  readonly expiresAt?: number;
  readonly placeId?: string;
  readonly memoryRef?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MapLayer {
  readonly id: string;
  readonly kind: MapLayerId;
  readonly label: string;
  readonly visible: boolean;
  readonly hotspots: readonly MapHotspot[];
  readonly style?: Readonly<Record<string, unknown>>;
}

export interface MapLegendEntry {
  readonly id: string;
  readonly label: string;
  readonly color?: string;
  readonly icon?: string;
}

/** World (block x,z) to pixel transform consumed by renderers. */
export interface MapTransform {
  readonly worldOrigin: Vec2;
  readonly pixelOrigin: Vec2;
  readonly pixelsPerBlock: number;
  readonly rotationDeg?: number;
}

/** Structured map description; rendering (PNG/canvas) stays outside the module. */
export interface MapScene {
  readonly scope?: WorldSignalScope;
  readonly generatedAt: number;
  readonly bounds: Bounds3D | null;
  readonly center: Vec2;
  readonly zoom: number;
  readonly layers: readonly MapLayer[];
  readonly hotspots: readonly MapHotspot[];
  readonly legend: readonly MapLegendEntry[];
  readonly transform?: MapTransform;
  readonly truncated?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}
