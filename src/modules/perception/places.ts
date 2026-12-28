/**
 * Pure mapping from perceived features + ownership evidence to place records.
 *
 * Ownership is evidence-based and never hardcoded per player or block:
 * - runtime/protocol-self constructive actions -> self
 * - adapter-mod/observed owner actions -> owner
 * - conflicting self+owner evidence -> shared
 * - mere discovery (or no evidence) -> discovered, never pretending ownership
 */
import { clamp01, copyBounds, copyVec3, roundTo } from './geometry.ts';
import type {
  Affiliation,
  FeatureKind,
  MapHotspot,
  OwnershipEvidence,
  PerceivedFeature,
  PerceivedPlace,
  PlaceType,
} from './types.ts';

const AFFILIATION_ACTIONS: ReadonlySet<string> = new Set([
  'place',
  'plant',
  'build',
  'craft',
  'use',
  'harvest',
  'claim',
]);

function isFiniteTimestamp(value: number): boolean {
  return Number.isFinite(value);
}

function sortEvidence(evidence: readonly OwnershipEvidence[]): readonly OwnershipEvidence[] {
  return [...evidence].sort((a, b) => a.at - b.at);
}

/** Infers affiliation from normalized evidence; defaults to `discovered`. */
export function deriveAffiliation(evidence: readonly OwnershipEvidence[]): Affiliation {
  let sawSelf = false;
  let sawOwner = false;
  let sawShared = false;
  for (const item of evidence) {
    if (item.affiliation === 'shared') {
      sawShared = true;
      continue;
    }
    if (item.affiliation === 'self') {
      sawSelf = true;
      continue;
    }
    if (item.affiliation === 'owner') {
      sawOwner = true;
      continue;
    }
    if (item.affiliation === 'discovered') continue;
    if (!AFFILIATION_ACTIONS.has(item.action)) continue;
    if (item.actorRole === 'self') sawSelf = true;
    else if (item.actorRole === 'owner') sawOwner = true;
    else if (item.actorRole === 'other') continue;
    else if (item.source === 'runtime' || item.source === 'protocol-self') sawSelf = true;
  }
  if (sawShared || (sawSelf && sawOwner)) return 'shared';
  if (sawSelf) return 'self';
  if (sawOwner) return 'owner';
  return 'discovered';
}

/** Combines non-discovered affiliations; self+owner conflicts become shared. */
export function mergeAffiliations(a: Affiliation, b: Affiliation): Affiliation {
  if (a === b) return a;
  if (a === 'discovered') return b;
  if (b === 'discovered') return a;
  return 'shared';
}

function ownerRefFromEvidence(evidence: readonly OwnershipEvidence[]): string | undefined {
  for (const item of evidence) {
    const ownerLike = item.actorRole === 'owner' || item.affiliation === 'owner';
    if (ownerLike && item.actorRef !== undefined && item.actorRef !== '') return item.actorRef;
  }
  return undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  return value;
}

export function featureKindToPlaceType(kind: FeatureKind): PlaceType {
  switch (kind) {
    case 'tree':
    case 'forest':
      return 'landmark';
    case 'crop_field':
      return 'farm';
    case 'workstation_cluster':
      return 'workstation_cluster';
    case 'building':
      return 'building';
    case 'village':
      return 'village';
    case 'other':
      return 'other';
  }
}

export interface PlaceFromFeatureInput {
  readonly feature: Pick<
    PerceivedFeature,
    'id' | 'kind' | 'label' | 'bounds' | 'anchor' | 'confidence' | 'attributes'
  >;
  readonly id: string;
  /** Reference time used for default first/last seen timestamps. */
  readonly nowMs: number;
  readonly affiliation?: Affiliation;
  readonly ownerRef?: string;
  readonly label?: string;
  readonly type?: PlaceType;
  readonly evidence?: readonly OwnershipEvidence[];
  readonly firstSeenAt?: number;
  readonly lastSeenAt?: number;
  readonly memoryRef?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

/** Pure projection: feature summary + evidence -> place record. */
export function placeFromFeature(input: PlaceFromFeatureInput): PerceivedPlace {
  const evidence = sortEvidence(input.evidence ?? []);
  const affiliation = input.affiliation ?? deriveAffiliation(evidence);
  const featureConfidence = clamp01(input.feature.confidence);
  let confidence = featureConfidence;
  if (evidence.length > 0) {
    let bestEvidence = 0;
    for (const item of evidence) bestEvidence = Math.max(bestEvidence, clamp01(item.confidence));
    confidence = clamp01(roundTo((featureConfidence + bestEvidence) / 2, 3));
  }
  let firstSeenAt = input.firstSeenAt ?? input.nowMs;
  let lastSeenAt = input.lastSeenAt ?? input.nowMs;
  for (const item of evidence) {
    if (!isFiniteTimestamp(item.at)) continue;
    if (input.firstSeenAt === undefined && item.at < firstSeenAt) firstSeenAt = item.at;
    if (input.lastSeenAt === undefined && item.at > lastSeenAt) lastSeenAt = item.at;
  }
  const ownerRef = nonEmpty(input.ownerRef) ?? ownerRefFromEvidence(evidence);
  return {
    id: input.id,
    type: input.type ?? featureKindToPlaceType(input.feature.kind),
    label: input.label ?? input.feature.label,
    affiliation,
    bounds: copyBounds(input.feature.bounds),
    centroid: copyVec3(input.feature.anchor),
    evidence,
    confidence,
    firstSeenAt,
    lastSeenAt,
    featureIds: [input.feature.id],
    attributes: {
      featureKind: input.feature.kind,
      ...input.feature.attributes,
      ...(input.attributes ?? {}),
    },
    ...(ownerRef !== undefined ? { ownerRef } : {}),
    ...(input.memoryRef !== undefined ? { memoryRef: input.memoryRef } : {}),
  };
}

/**
 * Returns a new place with appended evidence, merged affiliation, refreshed
 * last-seen time and confidence raised to the strongest incoming evidence.
 */
export function mergePlaceEvidence(
  place: PerceivedPlace,
  evidence: readonly OwnershipEvidence[],
  nowMs: number,
): PerceivedPlace {
  const incoming = sortEvidence(evidence);
  const seenIds = new Set<string>();
  for (const item of place.evidence) {
    if (item.id !== undefined && item.id !== '') seenIds.add(item.id);
  }
  const additions: OwnershipEvidence[] = [];
  for (const item of incoming) {
    if (item.id !== undefined && item.id !== '') {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
    }
    additions.push(item);
  }
  const combined = sortEvidence([...place.evidence, ...additions]);
  const affiliation = mergeAffiliations(place.affiliation, deriveAffiliation(combined));
  const existingOwnerRef = nonEmpty(place.ownerRef);
  const ownerRef = existingOwnerRef ?? ownerRefFromEvidence(additions);
  let confidence = clamp01(place.confidence);
  for (const item of additions) confidence = Math.max(confidence, clamp01(item.confidence));
  let firstSeenAt = Math.min(place.firstSeenAt, nowMs);
  let lastSeenAt = Math.max(place.lastSeenAt, nowMs);
  for (const item of additions) {
    if (!isFiniteTimestamp(item.at)) continue;
    firstSeenAt = Math.min(firstSeenAt, item.at);
    lastSeenAt = Math.max(lastSeenAt, item.at);
  }
  return {
    ...place,
    evidence: combined,
    affiliation,
    confidence,
    firstSeenAt,
    lastSeenAt,
    ...(ownerRef !== undefined ? { ownerRef } : {}),
  };
}

/** Projects a place into a map hotspot (without duplicating mutable state). */
export function placeHotspot(place: PerceivedPlace): MapHotspot {
  const metadata: Record<string, unknown> = {};
  if (place.ownerRef !== undefined) metadata['ownerRef'] = place.ownerRef;
  if (place.attributes !== undefined) {
    metadata['attributes'] = place.attributes;
    if (typeof place.attributes['zoneKind'] === 'string') {
      metadata['zoneKind'] = place.attributes['zoneKind'];
      metadata['zoneOrigin'] = place.attributes['zoneOrigin'];
      metadata['bufferRadius'] = place.attributes['bufferRadius'];
      metadata['policySummary'] = place.attributes['policySummary'];
      if (place.attributes['zone'] !== undefined) metadata['zone'] = place.attributes['zone'];
    }
  }
  const zoneKind = typeof place.attributes?.['zoneKind'] === 'string'
    ? place.attributes['zoneKind']
    : undefined;
  return {
    id: place.id,
    type: 'place',
    subtype: zoneKind !== undefined ? `zone:${zoneKind}` : place.type,
    label: place.label,
    layer: 'places',
    affiliation: place.affiliation,
    bounds: copyBounds(place.bounds),
    position: copyVec3(place.centroid),
    confidence: place.confidence,
    observedAt: place.lastSeenAt,
    placeId: place.id,
    ...(place.memoryRef !== undefined ? { memoryRef: place.memoryRef } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}
