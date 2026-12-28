/**
 * In-memory, single-scope world model for the first perception batch.
 *
 * Pure data structure: no I/O, no wall-clock access, no persistence. Time comes
 * from the injected `ClockPort`; persistence/restore, multi-scope indexing and
 * the passive perception loop are later wiring layers.
 */
import type { ClockPort } from '../../ports/platform.ts';
import { clamp01, copyVec3, isRecord } from './geometry.ts';
import {
  createSemanticLod,
  type BlockSummary,
  type FeatureSummary,
  type LandmarkSummary,
  type LodLevel,
  type SemanticBuildOptions,
  type SemanticLodIndex,
  type SemanticQueryOptions,
  type SemanticScene,
  type SemanticSummary,
} from './lod.ts';
import { mergePlaceEvidence, placeHotspot } from './places.ts';
import { isWorldSignalFresh } from './scope.ts';
import type {
  BlockSample,
  MapHotspot,
  OwnershipEvidence,
  PerceivedPlace,
  ThreatPriority,
  ThreatSignal,
  WorldSignal,
  WorldSignalSource,
} from './types.ts';

export const DEFAULT_MAX_SIGNALS = 512;
export const DEFAULT_MAX_PLACES = 1024;
export const DEFAULT_MAX_THREATS = 256;

const SIGNAL_SOURCES: ReadonlySet<string> = new Set<WorldSignalSource>([
  'protocol-self',
  'protocol-observed',
  'adapter-mod',
  'memory-prior',
  'runtime',
]);

const THREAT_PRIORITIES: ReadonlySet<string> = new Set<ThreatPriority>(['low', 'medium', 'high', 'critical']);

const PRIORITY_SCORE: Readonly<Record<ThreatPriority, number>> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export interface WorldModelOptions {
  readonly clock: ClockPort;
  readonly maxSignals?: number;
  readonly maxPlaces?: number;
  readonly maxThreats?: number;
  readonly semantic?: SemanticBuildOptions;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 1 ? fallback : floored;
}

function isWorldSignal(value: unknown): value is WorldSignal {
  if (!isRecord(value)) return false;
  const source = value['source'];
  const at = value['at'];
  const confidence = value['confidence'];
  return typeof source === 'string'
    && SIGNAL_SOURCES.has(source)
    && typeof at === 'number'
    && Number.isFinite(at)
    && typeof confidence === 'number'
    && Number.isFinite(confidence)
    && 'payload' in value;
}

function isThreatSignal(value: unknown): value is ThreatSignal {
  if (!isRecord(value)) return false;
  const kind = value['kind'];
  const priority = value['priority'];
  const observedAt = value['observedAt'];
  const confidence = value['confidence'];
  const target = value['target'];
  return typeof kind === 'string'
    && typeof priority === 'string'
    && THREAT_PRIORITIES.has(priority)
    && typeof observedAt === 'number'
    && Number.isFinite(observedAt)
    && typeof confidence === 'number'
    && Number.isFinite(confidence)
    && isRecord(target)
    && typeof target['name'] === 'string';
}

function isEvidenceList(value: OwnershipEvidence | readonly OwnershipEvidence[]): value is readonly OwnershipEvidence[] {
  return Array.isArray(value);
}

function isThreatExpired(threat: ThreatSignal, nowMs: number): boolean {
  return threat.expiresAt !== undefined && nowMs >= threat.expiresAt;
}

function threatHotspot(threat: ThreatSignal, index: number): MapHotspot {
  const metadata: Record<string, unknown> = { target: threat.target };
  if (threat.relativeTo !== undefined) metadata['relativeTo'] = threat.relativeTo;
  if (threat.detail !== undefined) metadata['detail'] = threat.detail;
  return {
    id: threat.id ?? `threat:${threat.kind}:${index}`,
    type: 'threat',
    subtype: threat.kind,
    label: `${threat.priority} ${threat.target.name}`,
    layer: 'threats',
    priority: PRIORITY_SCORE[threat.priority],
    confidence: clamp01(threat.confidence),
    source: threat.source,
    observedAt: threat.observedAt,
    metadata,
    ...(threat.position !== undefined ? { position: copyVec3(threat.position) } : {}),
    ...(threat.expiresAt !== undefined ? { expiresAt: threat.expiresAt } : {}),
  };
}

export class WorldModel {
  readonly #clock: ClockPort;
  readonly #maxSignals: number;
  readonly #maxPlaces: number;
  readonly #maxThreats: number;
  readonly #semanticOptions: SemanticBuildOptions;
  readonly #signals: WorldSignal[] = [];
  readonly #places = new Map<string, PerceivedPlace>();
  readonly #threats: ThreatSignal[] = [];
  #semantic: SemanticLodIndex | null = null;

  constructor(options: WorldModelOptions) {
    this.#clock = options.clock;
    this.#maxSignals = positiveLimit(options.maxSignals, DEFAULT_MAX_SIGNALS);
    this.#maxPlaces = positiveLimit(options.maxPlaces, DEFAULT_MAX_PLACES);
    this.#maxThreats = positiveLimit(options.maxThreats, DEFAULT_MAX_THREATS);
    this.#semanticOptions = options.semantic ?? {};
  }

  /** Stores a fresh signal (bounded FIFO). Returns false for invalid/expired input. */
  applySignal(signal: WorldSignal): boolean {
    if (!isWorldSignal(signal)) return false;
    if (!isWorldSignalFresh(signal, this.#clock.nowMs())) return false;
    this.#signals.push(signal);
    if (this.#signals.length > this.#maxSignals) {
      this.#signals.splice(0, this.#signals.length - this.#maxSignals);
    }
    return true;
  }

  signals(nowMs: number = this.#clock.nowMs()): readonly WorldSignal[] {
    return this.#signals.filter((signal) => isWorldSignalFresh(signal, nowMs));
  }

  observeThreat(threat: ThreatSignal): boolean {
    if (!isThreatSignal(threat)) return false;
    if (isThreatExpired(threat, this.#clock.nowMs())) return false;
    const existingIndex = threat.id === undefined
      ? -1
      : this.#threats.findIndex((item) => item.id === threat.id);
    if (existingIndex >= 0) this.#threats.splice(existingIndex, 1, threat);
    else this.#threats.push(threat);
    if (this.#threats.length > this.#maxThreats) {
      this.#threats.splice(0, this.#threats.length - this.#maxThreats);
    }
    return true;
  }

  threats(nowMs: number = this.#clock.nowMs()): readonly ThreatSignal[] {
    return this.#threats.filter((threat) => !isThreatExpired(threat, nowMs));
  }

  /** Inserts or replaces a full place record; use `applyOwnership` to append evidence. */
  upsertPlace(place: PerceivedPlace): PerceivedPlace {
    if (!this.#places.has(place.id) && this.#places.size >= this.#maxPlaces) this.#evictOldestPlace();
    this.#places.set(place.id, place);
    return place;
  }

  #evictOldestPlace(): void {
    let oldestId: string | undefined;
    let oldestSeen = Number.POSITIVE_INFINITY;
    for (const [id, place] of this.#places) {
      if (place.lastSeenAt < oldestSeen
        || (place.lastSeenAt === oldestSeen && (oldestId === undefined || id < oldestId))) {
        oldestSeen = place.lastSeenAt;
        oldestId = id;
      }
    }
    if (oldestId !== undefined) this.#places.delete(oldestId);
  }

  getPlace(id: string): PerceivedPlace | undefined {
    return this.#places.get(id);
  }

  removePlace(id: string): boolean {
    return this.#places.delete(id);
  }

  places(): readonly PerceivedPlace[] {
    return [...this.#places.values()].sort((a, b) => {
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });
  }

  /** Appends ownership evidence to a known place and re-derives affiliation. */
  applyOwnership(
    placeId: string,
    evidence: OwnershipEvidence | readonly OwnershipEvidence[],
    nowMs: number = this.#clock.nowMs(),
  ): PerceivedPlace | undefined {
    const existing = this.#places.get(placeId);
    if (existing === undefined) return undefined;
    const list: readonly OwnershipEvidence[] = isEvidenceList(evidence) ? evidence : [evidence];
    const updated = mergePlaceEvidence(existing, list, nowMs);
    this.#places.set(placeId, updated);
    return updated;
  }

  /** Replaces the block-semantic layer from a fresh local sample scan. */
  ingestBlockSamples(samples: readonly BlockSample[]): SemanticScene {
    const index = createSemanticLod(samples, this.#semanticOptions);
    const scene: SemanticScene = {
      regions: index.regions(),
      features: index.features(),
      stats: index.stats,
    };
    this.#semantic = index;
    return scene;
  }

  clearBlockSamples(): void {
    this.#semantic = null;
  }

  query(level: 'landmark', options?: SemanticQueryOptions): LandmarkSummary;
  query(level: 'feature', options?: SemanticQueryOptions): FeatureSummary;
  query(level: 'block', options?: SemanticQueryOptions): BlockSummary;
  query(level: LodLevel, options: SemanticQueryOptions = {}): SemanticSummary {
    const index = this.#semanticIndex();
    switch (level) {
      case 'landmark':
        return index.summarize('landmark', options);
      case 'feature':
        return index.summarize('feature', options);
      case 'block':
        return index.summarize('block', options);
    }
  }

  #semanticIndex(): SemanticLodIndex {
    const existing = this.#semantic;
    if (existing !== null) return existing;
    const index = createSemanticLod([], this.#semanticOptions);
    this.#semantic = index;
    return index;
  }

  /** Place + active-threat hotspots for a future MapService. */
  hotspots(nowMs: number = this.#clock.nowMs()): readonly MapHotspot[] {
    const hotspots: MapHotspot[] = this.places().map((place) => placeHotspot(place));
    const threats = this.threats(nowMs);
    for (let index = 0; index < threats.length; index += 1) {
      const threat = threats[index];
      if (threat !== undefined) hotspots.push(threatHotspot(threat, index));
    }
    return hotspots;
  }

  /** Drops expired signals/threats; returns how many records were removed. */
  prune(nowMs: number = this.#clock.nowMs()): number {
    let removed = 0;
    for (let index = this.#signals.length - 1; index >= 0; index -= 1) {
      const signal = this.#signals[index];
      if (signal === undefined) continue;
      if (!isWorldSignalFresh(signal, nowMs)) {
        this.#signals.splice(index, 1);
        removed += 1;
      }
    }
    for (let index = this.#threats.length - 1; index >= 0; index -= 1) {
      const threat = this.#threats[index];
      if (threat === undefined) continue;
      if (isThreatExpired(threat, nowMs)) {
        this.#threats.splice(index, 1);
        removed += 1;
      }
    }
    return removed;
  }
}
