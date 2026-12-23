/**
 * Hierarchical semantic perception (L0 regions -> L1 features -> L2 blocks).
 *
 * `SemanticLodIndex` stores a normalized, deduplicated copy of block samples on
 * construction and does not cluster until the first query (`materialized` stays
 * false). L0/L1 summaries contain only derived aggregates; L2 items carry
 * positions/properties/state and are materialized on demand with a block cap.
 * Inputs are never mutated and all ordering/IDs are deterministic.
 */
import {
  boundsGap,
  boundsIntersect,
  boundsOfPositions,
  centroidOfPositions,
  comparePositions,
  compareText,
  copyVec3,
  countValues,
  isRecord,
  positionInBounds,
  positionKey,
  readStringArray,
  roundTo,
  toFiniteNumber,
  unionBounds,
} from './geometry.ts';
import {
  classifyBlock,
  createSemanticRules,
  hasBlockRole,
  isBuildingShellBlock,
  type BlockClassification,
  type BlockRole,
  type CropInfo,
  type SemanticRules,
  type SemanticRulesInput,
} from './rules.ts';
import { isAirBlockName, isLiquidBlockName, stripMinecraftNamespace } from '../knowledge/index.ts';
import type {
  BlockProperties,
  BlockPropertyValue,
  BlockSample,
  Bounds3D,
  FeatureKind,
  PerceivedFeature,
  PerceivedRegion,
  RegionKind,
  Vec3,
} from './types.ts';

export type LodLevel = 'landmark' | 'feature' | 'block';
export type SemanticBuildOptions = SemanticRulesInput;

export interface SemanticQueryOptions {
  readonly bbox?: Bounds3D;
  readonly featureId?: string;
  readonly regionId?: string;
  /** L2 only: maximum blocks returned (default 1000); `total` counts all matches. */
  readonly maxBlocks?: number;
}

export interface SemanticSceneStats {
  readonly inputCount: number;
  readonly sampleCount: number;
  /** Invalid, air, liquid, duplicate positions skipped during normalization. */
  readonly skippedCount: number;
  /** True when the valid sample budget (`clustering.maxSamples`) was exceeded. */
  readonly truncated: boolean;
  /** Sampled spatial extent; `null` when no valid samples were kept. */
  readonly bounds: Bounds3D | null;
}

export interface SemanticScene {
  readonly regions: readonly PerceivedRegion[];
  readonly features: readonly PerceivedFeature[];
  readonly stats: SemanticSceneStats;
}

export interface BlockLodItem {
  readonly position: Vec3;
  readonly name: string;
  readonly properties?: BlockProperties;
  readonly state?: Readonly<Record<string, unknown>>;
  readonly tags?: readonly string[];
  readonly roles: readonly BlockRole[];
  readonly species?: string;
  readonly crop?: CropInfo;
  readonly featureId?: string;
  readonly regionId?: string;
}

export interface BlockLodResult {
  readonly blocks: readonly BlockLodItem[];
  readonly total: number;
  readonly truncated: boolean;
}

export interface LandmarkSummary {
  readonly level: 'landmark';
  readonly label: string;
  readonly regions: readonly PerceivedRegion[];
  readonly featureCount: number;
  readonly sampleCount: number;
  readonly samplingTruncated: boolean;
}

export interface FeatureSummary {
  readonly level: 'feature';
  readonly features: readonly PerceivedFeature[];
  readonly regionCount: number;
  readonly sampleCount: number;
  readonly samplingTruncated: boolean;
}

export interface BlockSummary extends BlockLodResult {
  readonly level: 'block';
  readonly sampleCount: number;
  readonly samplingTruncated: boolean;
}

export type SemanticSummary = LandmarkSummary | FeatureSummary | BlockSummary;

export const DEFAULT_BLOCK_LIMIT = 1000;

interface NormalizedBlock {
  readonly position: Vec3;
  readonly name: string;
  readonly properties?: BlockProperties;
  readonly state?: Readonly<Record<string, unknown>>;
  readonly tags: readonly string[];
}

function toBlockCoordinate(value: number): number {
  const floored = Math.floor(value);
  return floored === 0 ? 0 : floored;
}

function normalizeBlockSample(raw: unknown): NormalizedBlock | null {
  if (!isRecord(raw)) return null;
  const rawName = raw['name'];
  if (typeof rawName !== 'string') return null;
  const name = stripMinecraftNamespace(rawName);
  if (name === '' || isAirBlockName(rawName) || isLiquidBlockName(rawName)) return null;
  const rawPosition = raw['position'];
  if (!isRecord(rawPosition)) return null;
  const rawX = toFiniteNumber(rawPosition['x']);
  const rawY = toFiniteNumber(rawPosition['y']);
  const rawZ = toFiniteNumber(rawPosition['z']);
  if (rawX === undefined || rawY === undefined || rawZ === undefined) return null;
  const position: Vec3 = {
    x: toBlockCoordinate(rawX),
    y: toBlockCoordinate(rawY),
    z: toBlockCoordinate(rawZ),
  };

  const rawProperties = raw['properties'];
  let properties: BlockProperties | undefined;
  if (isRecord(rawProperties)) {
    const copied: Record<string, BlockPropertyValue> = {};
    let hasProperty = false;
    for (const [key, value] of Object.entries(rawProperties)) {
      if (typeof value === 'string' || typeof value === 'boolean') {
        copied[key] = value;
        hasProperty = true;
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        copied[key] = value;
        hasProperty = true;
      }
    }
    if (hasProperty) properties = copied;
  }

  const rawState = raw['state'];
  let state: Readonly<Record<string, unknown>> | undefined;
  if (isRecord(rawState)) {
    const copied: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawState)) copied[key] = value;
    state = copied;
  }

  const rawTags = raw['tags'];
  const tags: string[] = [];
  if (Array.isArray(rawTags)) {
    for (const tag of rawTags) {
      if (typeof tag === 'string') tags.push(tag);
    }
  }

  return {
    position,
    name,
    tags,
    ...(properties !== undefined ? { properties } : {}),
    ...(state !== undefined ? { state } : {}),
  };
}

function compareNormalizedBlocks(a: NormalizedBlock, b: NormalizedBlock): number {
  const byPosition = comparePositions(a.position, b.position);
  if (byPosition !== 0) return byPosition;
  return compareText(a.name, b.name);
}

interface CollectedSamples {
  readonly samples: readonly NormalizedBlock[];
  readonly inputCount: number;
  readonly skippedCount: number;
  readonly truncated: boolean;
}

function collectSamples(rawSamples: readonly unknown[], maxSamples: number): CollectedSamples {
  const valid: NormalizedBlock[] = [];
  let skippedCount = 0;
  for (const raw of rawSamples) {
    const sample = normalizeBlockSample(raw);
    if (sample === null) {
      skippedCount += 1;
      continue;
    }
    valid.push(sample);
  }
  valid.sort(compareNormalizedBlocks);
  const deduped: NormalizedBlock[] = [];
  let previousKey: string | undefined;
  for (const sample of valid) {
    const key = positionKey(sample.position);
    if (key === previousKey) {
      skippedCount += 1;
      continue;
    }
    deduped.push(sample);
    previousKey = key;
  }
  const truncated = deduped.length > maxSamples;
  const kept = truncated ? deduped.slice(0, maxSamples) : deduped;
  return { samples: kept, inputCount: rawSamples.length, skippedCount, truncated };
}

class DisjointSet {
  readonly #parent: number[];
  readonly #rank: number[];

  constructor(size: number) {
    this.#parent = Array.from({ length: size }, (_unused, index) => index);
    this.#rank = new Array<number>(size).fill(0);
  }

  find(index: number): number {
    let root = index;
    for (;;) {
      const parent = this.#parent[root];
      if (parent === undefined || parent === root) break;
      root = parent;
    }
    let current = index;
    while (current !== root) {
      const parent = this.#parent[current];
      if (parent === undefined) break;
      this.#parent[current] = root;
      current = parent;
    }
    return root;
  }

  union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) return;
    const rankA = this.#rank[rootA] ?? 0;
    const rankB = this.#rank[rootB] ?? 0;
    if (rankA < rankB) {
      this.#parent[rootA] = rootB;
      return;
    }
    this.#parent[rootB] = rootA;
    if (rankA === rankB) this.#rank[rootA] = rankA + 1;
  }
}

function mustGet<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`perception: index ${index} out of range`);
  return value;
}

/** Connected components over eligible sample indices using Chebyshev radius. */
function clusterIndices(
  samples: readonly NormalizedBlock[],
  indices: readonly number[],
  radius: number,
): readonly (readonly number[])[] {
  if (indices.length === 0) return [];
  const eligible = new Map<string, number>();
  for (const index of indices) eligible.set(positionKey(mustGet(samples, index).position), index);
  const set = new DisjointSet(samples.length);
  for (const index of indices) {
    const position = mustGet(samples, index).position;
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dz = -radius; dz <= radius; dz += 1) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const neighbor = eligible.get(positionKey({
            x: position.x + dx,
            y: position.y + dy,
            z: position.z + dz,
          }));
          if (neighbor !== undefined && neighbor > index) set.union(index, neighbor);
        }
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (const index of indices) {
    const root = set.find(index);
    const existing = groups.get(root);
    if (existing !== undefined) existing.push(index);
    else groups.set(root, [index]);
  }
  return [...groups.values()].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
}

interface FeatureGeometry {
  readonly bounds: Bounds3D;
  readonly anchor: Vec3;
  readonly sampleCount: number;
  readonly blockCounts: Readonly<Record<string, number>>;
}

function featureGeometry(
  samples: readonly NormalizedBlock[],
  classifications: readonly BlockClassification[],
  indices: readonly number[],
): FeatureGeometry | null {
  const positions = indices.map((index) => mustGet(samples, index).position);
  const bounds = boundsOfPositions(positions);
  const anchor = centroidOfPositions(positions);
  if (bounds === null || anchor === null) return null;
  const names = indices.map((index) => mustGet(classifications, index).name);
  return { bounds, anchor, sampleCount: indices.length, blockCounts: countValues(names) };
}

interface DraftFeature extends FeatureGeometry {
  readonly id: string;
  readonly kind: FeatureKind;
  readonly label: string;
  readonly memberIndices: readonly number[];
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly confidence: number;
}

function featureId(kind: FeatureKind, bounds: Bounds3D): string {
  return `feature:${kind}:${bounds.min.x},${bounds.min.y},${bounds.min.z}`;
}

function buildTreeFeature(
  samples: readonly NormalizedBlock[],
  classifications: readonly BlockClassification[],
  group: readonly number[],
  rules: SemanticRules,
): DraftFeature | null {
  if (group.length < rules.clustering.minTreeBlocks) return null;
  const logIndices: number[] = [];
  const leafIndices: number[] = [];
  const speciesSet = new Set<string>();
  for (const index of group) {
    const classification = mustGet(classifications, index);
    if (hasBlockRole(classification, 'log')) logIndices.push(index);
    if (hasBlockRole(classification, 'leaves')) leafIndices.push(index);
    if (classification.species !== undefined) speciesSet.add(classification.species);
  }
  const geometry = featureGeometry(samples, classifications, group);
  if (geometry === null) return null;
  const treeCount = clusterIndices(samples, logIndices, rules.clustering.treeRadius).length;
  const kind: FeatureKind = treeCount >= 2 ? 'forest' : 'tree';
  const species = [...speciesSet].sort(compareText);
  let trunkBase: Vec3 | undefined;
  if (treeCount <= 1) {
    for (const index of logIndices) {
      const position = mustGet(samples, index).position;
      if (trunkBase === undefined
        || position.y < trunkBase.y
        || (position.y === trunkBase.y && comparePositions(position, trunkBase) < 0)) {
        trunkBase = position;
      }
    }
  }
  let speciesLabel = 'unknown';
  if (species.length === 1) speciesLabel = species[0] ?? 'unknown';
  else if (species.length > 1) speciesLabel = 'mixed';
  const attributes: Record<string, unknown> = {
    species,
    treeCount,
    logCount: logIndices.length,
    leafCount: leafIndices.length,
  };
  if (trunkBase !== undefined) attributes['trunkBase'] = copyVec3(trunkBase);
  return {
    id: featureId(kind, geometry.bounds),
    kind,
    label: `${speciesLabel} ${kind}`,
    ...geometry,
    memberIndices: group,
    attributes,
    confidence: logIndices.length > 0 ? 0.9 : 0.7,
  };
}

function buildCropFeature(
  samples: readonly NormalizedBlock[],
  classifications: readonly BlockClassification[],
  group: readonly number[],
): DraftFeature | null {
  const geometry = featureGeometry(samples, classifications, group);
  if (geometry === null) return null;
  const cropNames: string[] = [];
  let mature = 0;
  let growing = 0;
  let unknown = 0;
  for (const index of group) {
    const classification = mustGet(classifications, index);
    const crop = classification.crop;
    if (crop === undefined) {
      cropNames.push(classification.path);
      unknown += 1;
      continue;
    }
    cropNames.push(crop.crop);
    if (crop.stage === 'mature') mature += 1;
    else if (crop.stage === 'growing') growing += 1;
    else unknown += 1;
  }
  const crops = countValues(cropNames);
  const cropKeys = Object.keys(crops);
  const aged = mature + growing;
  const maturity = aged > 0 ? roundTo(mature / aged, 3) : null;
  let label = 'mixed crop field';
  if (cropKeys.length === 1) label = `${cropKeys[0] ?? 'crop'} field`;
  else if (cropKeys.length === 0) label = 'crop field';
  return {
    id: featureId('crop_field', geometry.bounds),
    kind: 'crop_field',
    label,
    ...geometry,
    memberIndices: group,
    attributes: {
      cropCount: group.length,
      crops,
      stages: { mature, growing, unknown },
      maturity,
    },
    confidence: 0.95,
  };
}

function buildWorkstationFeature(
  samples: readonly NormalizedBlock[],
  classifications: readonly BlockClassification[],
  group: readonly number[],
): DraftFeature | null {
  const geometry = featureGeometry(samples, classifications, group);
  if (geometry === null) return null;
  return {
    id: featureId('workstation_cluster', geometry.bounds),
    kind: 'workstation_cluster',
    label: group.length === 1 ? 'workstation' : 'workstation cluster',
    ...geometry,
    memberIndices: group,
    attributes: { stationCount: group.length, workstations: geometry.blockCounts },
    confidence: 0.95,
  };
}

function buildBuildingFeature(
  samples: readonly NormalizedBlock[],
  classifications: readonly BlockClassification[],
  group: readonly number[],
  rules: SemanticRules,
): DraftFeature | null {
  if (group.length < rules.building.minBlocks) return null;
  const geometry = featureGeometry(samples, classifications, group);
  if (geometry === null) return null;
  let doorCount = 0;
  let glassCount = 0;
  const materialRoles: string[] = [];
  for (const index of group) {
    const classification = mustGet(classifications, index);
    if (hasBlockRole(classification, 'door')) doorCount += 1;
    if (hasBlockRole(classification, 'glass')) glassCount += 1;
    for (const role of classification.roles) {
      if (role === 'log' || role === 'planks' || role === 'brick' || role === 'glass' || role === 'door' || role === 'structure') {
        materialRoles.push(role);
      }
    }
  }
  const hasOpening = doorCount > 0 || glassCount > 0;
  if (rules.building.requireOpening && !hasOpening) return null;
  return {
    id: featureId('building', geometry.bounds),
    kind: 'building',
    label: 'building',
    ...geometry,
    memberIndices: group,
    attributes: {
      shellBlockCount: group.length,
      doorCount,
      glassCount,
      materials: countValues(materialRoles),
    },
    confidence: 0.85,
  };
}

function buildFeatures(
  samples: readonly NormalizedBlock[],
  classifications: readonly BlockClassification[],
  rules: SemanticRules,
): readonly DraftFeature[] {
  const treeIndices: number[] = [];
  const cropIndices: number[] = [];
  const workstationIndices: number[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    const classification = mustGet(classifications, index);
    if (hasBlockRole(classification, 'log') || hasBlockRole(classification, 'leaves')) treeIndices.push(index);
    if (hasBlockRole(classification, 'crop')) cropIndices.push(index);
    if (hasBlockRole(classification, 'workstation')) workstationIndices.push(index);
  }
  const treeComponents = clusterIndices(samples, treeIndices, rules.clustering.treeRadius);
  // Logs that belong to a leafy tree component are vegetation, not construction
  // material; this keeps log cabins recognizable as buildings and trees that
  // touch a house recognizable as trees.
  const vegetationLogs = new Set<number>();
  for (const group of treeComponents) {
    const hasLeaves = group.some((index) => hasBlockRole(mustGet(classifications, index), 'leaves'));
    if (!hasLeaves) continue;
    for (const index of group) {
      if (hasBlockRole(mustGet(classifications, index), 'log')) vegetationLogs.add(index);
    }
  }
  const buildingIndices: number[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    const classification = mustGet(classifications, index);
    if (isBuildingShellBlock(classification, rules) && !vegetationLogs.has(index)) buildingIndices.push(index);
  }
  const drafts: DraftFeature[] = [];
  const buildingMembers = new Set<number>();
  for (const group of clusterIndices(samples, buildingIndices, rules.clustering.buildingRadius)) {
    const draft = buildBuildingFeature(samples, classifications, group, rules);
    if (draft !== null) {
      drafts.push(draft);
      for (const index of group) buildingMembers.add(index);
    }
  }
  for (const component of treeComponents) {
    const group = buildingMembers.size === 0
      ? component
      : component.filter((index) => !buildingMembers.has(index));
    const draft = buildTreeFeature(samples, classifications, group, rules);
    if (draft !== null) drafts.push(draft);
  }
  for (const group of clusterIndices(samples, cropIndices, rules.clustering.cropRadius)) {
    const draft = buildCropFeature(samples, classifications, group);
    if (draft !== null) drafts.push(draft);
  }
  for (const group of clusterIndices(samples, workstationIndices, rules.clustering.workstationRadius)) {
    const draft = buildWorkstationFeature(samples, classifications, group);
    if (draft !== null) drafts.push(draft);
  }
  drafts.sort((a, b) => {
    const byPosition = comparePositions(a.bounds.min, b.bounds.min);
    if (byPosition !== 0) return byPosition;
    return compareText(a.id, b.id);
  });
  return drafts;
}

function deriveRegionKind(kinds: ReadonlySet<FeatureKind>): RegionKind {
  if (kinds.size === 0) return 'mixed';
  if (kinds.size === 1) {
    const only = kinds.values().next().value;
    switch (only) {
      case 'building':
        return 'built_area';
      case 'tree':
      case 'forest':
        return 'forest';
      case 'crop_field':
        return 'farmland';
      case 'workstation_cluster':
        return 'work_area';
      case 'village':
        return 'settlement';
      default:
        return 'mixed';
    }
  }
  if (kinds.has('building') || kinds.has('village')) {
    let settlementOnly = true;
    for (const kind of kinds) {
      if (kind !== 'building' && kind !== 'village' && kind !== 'workstation_cluster') {
        settlementOnly = false;
        break;
      }
    }
    if (settlementOnly) return 'settlement';
  }
  return 'mixed';
}

function collectRegionSpecies(features: readonly DraftFeature[]): readonly string[] {
  const species = new Set<string>();
  for (const feature of features) {
    for (const name of readStringArray(feature.attributes['species'])) species.add(name);
  }
  return [...species].sort(compareText);
}

function collectRegionCrops(features: readonly DraftFeature[]): readonly string[] {
  const crops = new Set<string>();
  for (const feature of features) {
    const value = feature.attributes['crops'];
    if (isRecord(value)) {
      for (const key of Object.keys(value)) crops.add(key);
    }
  }
  return [...crops].sort(compareText);
}

function regionLabel(kind: RegionKind, features: readonly DraftFeature[]): string {
  switch (kind) {
    case 'forest': {
      const species = collectRegionSpecies(features);
      if (species.length === 1) return `${species[0] ?? 'mixed'} forest`;
      return 'mixed forest';
    }
    case 'farmland': {
      const crops = collectRegionCrops(features);
      if (crops.length === 1) return `${crops[0] ?? 'mixed'} field`;
      return 'mixed crop field';
    }
    case 'built_area': {
      const buildings = features.filter((feature) => feature.kind === 'building').length;
      return buildings <= 1 ? 'building' : `${buildings} buildings`;
    }
    case 'work_area':
      return 'workstation cluster';
    case 'settlement':
      return 'settlement';
    case 'mixed': {
      const kinds = countValues(features.map((feature) => feature.kind));
      const description = Object.keys(kinds).join('+');
      return description === '' ? 'mixed area' : `mixed area (${description})`;
    }
  }
}

interface BuiltRegions {
  readonly regions: readonly PerceivedRegion[];
  readonly regionOfFeature: ReadonlyMap<string, string>;
}

function buildRegions(drafts: readonly DraftFeature[], rules: SemanticRules): BuiltRegions {
  const count = drafts.length;
  const set = new DisjointSet(count);
  for (let left = 0; left < count; left += 1) {
    for (let right = left + 1; right < count; right += 1) {
      const gap = boundsGap(mustGet(drafts, left).bounds, mustGet(drafts, right).bounds);
      if (gap <= rules.region.linkDistance) set.union(left, right);
    }
  }
  const groups = new Map<number, number[]>();
  for (let index = 0; index < count; index += 1) {
    const root = set.find(index);
    const existing = groups.get(root);
    if (existing !== undefined) existing.push(index);
    else groups.set(root, [index]);
  }
  const orderedGroups = [...groups.values()].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
  const regions: PerceivedRegion[] = [];
  const regionOfFeature = new Map<string, string>();
  for (const memberIndices of orderedGroups) {
    const features = memberIndices.map((index) => mustGet(drafts, index));
    const first = features[0];
    if (first === undefined) continue;
    const kinds = new Set<FeatureKind>(features.map((feature) => feature.kind));
    const kind = deriveRegionKind(kinds);
    let bounds = first.bounds;
    for (let index = 1; index < features.length; index += 1) {
      bounds = unionBounds(bounds, mustGet(features, index).bounds);
    }
    const anchor = centroidOfPositions(features.map((feature) => feature.anchor)) ?? first.anchor;
    const sampleCount = features.reduce((sum, feature) => sum + feature.sampleCount, 0);
    const confidence = roundTo(features.reduce((sum, feature) => sum + feature.confidence, 0) / features.length, 2);
    const id = `region:${kind}:${bounds.min.x},${bounds.min.y},${bounds.min.z}:${first.id}`;
    regions.push({
      id,
      kind,
      label: regionLabel(kind, features),
      bounds,
      anchor,
      featureIds: features.map((feature) => feature.id),
      sampleCount,
      attributes: {
        featureCount: features.length,
        featureKinds: countValues(features.map((feature) => feature.kind)),
        sampleCount,
      },
      confidence,
    });
    for (const feature of features) regionOfFeature.set(feature.id, id);
  }
  return { regions, regionOfFeature };
}

interface MaterializedModel {
  readonly features: readonly PerceivedFeature[];
  readonly regions: readonly PerceivedRegion[];
  readonly regionOfFeature: ReadonlyMap<string, string>;
  readonly featureOfSample: ReadonlyMap<number, string>;
  readonly classifications: readonly BlockClassification[];
}

function blockLodItem(
  sample: NormalizedBlock,
  classification: BlockClassification,
  featureOfSample: string | undefined,
  regionId: string | undefined,
): BlockLodItem {
  return {
    position: copyVec3(sample.position),
    name: classification.name,
    roles: classification.roles,
    ...(sample.properties !== undefined ? { properties: { ...sample.properties } } : {}),
    ...(sample.state !== undefined ? { state: { ...sample.state } } : {}),
    ...(classification.tags.length > 0 ? { tags: classification.tags } : {}),
    ...(classification.species !== undefined ? { species: classification.species } : {}),
    ...(classification.crop !== undefined ? { crop: classification.crop } : {}),
    ...(featureOfSample !== undefined ? { featureId: featureOfSample } : {}),
    ...(regionId !== undefined ? { regionId } : {}),
  };
}

function resolveBlockLimit(maxBlocks: number | undefined): number {
  if (maxBlocks === undefined || !Number.isFinite(maxBlocks)) return DEFAULT_BLOCK_LIMIT;
  const floored = Math.floor(maxBlocks);
  return floored < 0 ? 0 : floored;
}

/**
 * Lazy hierarchical index over block samples. Construction only normalizes and
 * sorts data; the first L0/L1/L2 query builds features and regions once.
 */
export class SemanticLodIndex {
  readonly #samples: readonly NormalizedBlock[];
  readonly #rules: SemanticRules;
  readonly #inputCount: number;
  readonly #skippedCount: number;
  readonly #truncated: boolean;
  #model: MaterializedModel | null = null;

  constructor(samples: readonly BlockSample[], options: SemanticBuildOptions = {}) {
    this.#rules = createSemanticRules(options);
    const collected = collectSamples(samples, this.#rules.clustering.maxSamples);
    this.#samples = collected.samples;
    this.#inputCount = collected.inputCount;
    this.#skippedCount = collected.skippedCount;
    this.#truncated = collected.truncated;
  }

  /** False until the first clustering query has been executed. */
  get materialized(): boolean {
    return this.#model !== null;
  }

  get stats(): SemanticSceneStats {
    const bounds = boundsOfPositions(this.#samples.map((sample) => sample.position));
    return {
      inputCount: this.#inputCount,
      sampleCount: this.#samples.length,
      skippedCount: this.#skippedCount,
      truncated: this.#truncated,
      bounds,
    };
  }

  #ensureModel(): MaterializedModel {
    const existing = this.#model;
    if (existing !== null) return existing;
    const classifications = this.#samples.map((sample) => classifyBlock(sample, this.#rules));
    const drafts = buildFeatures(this.#samples, classifications, this.#rules);
    const built = buildRegions(drafts, this.#rules);
    const featureOfSample = new Map<number, string>();
    const features: PerceivedFeature[] = drafts.map((draft) => {
      const regionId = built.regionOfFeature.get(draft.id);
      for (const member of draft.memberIndices) featureOfSample.set(member, draft.id);
      return {
        id: draft.id,
        kind: draft.kind,
        label: draft.label,
        bounds: draft.bounds,
        anchor: draft.anchor,
        sampleCount: draft.sampleCount,
        blockCounts: draft.blockCounts,
        attributes: draft.attributes,
        confidence: draft.confidence,
        ...(regionId !== undefined ? { regionId } : {}),
      };
    });
    const model: MaterializedModel = {
      features,
      regions: built.regions,
      regionOfFeature: built.regionOfFeature,
      featureOfSample,
      classifications,
    };
    this.#model = model;
    return model;
  }

  /** L0 regions filtered by bbox intersection and/or feature/region id. */
  regions(options: SemanticQueryOptions = {}): readonly PerceivedRegion[] {
    const model = this.#ensureModel();
    return model.regions.filter((region) => {
      if (options.bbox !== undefined && !boundsIntersect(region.bounds, options.bbox)) return false;
      if (options.regionId !== undefined && region.id !== options.regionId) return false;
      if (options.featureId !== undefined && !region.featureIds.includes(options.featureId)) return false;
      return true;
    });
  }

  /** L1 feature summaries (no block positions). */
  features(options: SemanticQueryOptions = {}): readonly PerceivedFeature[] {
    const model = this.#ensureModel();
    return model.features.filter((feature) => {
      if (options.bbox !== undefined && !boundsIntersect(feature.bounds, options.bbox)) return false;
      if (options.featureId !== undefined && feature.id !== options.featureId) return false;
      if (options.regionId !== undefined && feature.regionId !== options.regionId) return false;
      return true;
    });
  }

  /** L2 blocks materialized on demand, filtered and capped by `maxBlocks`. */
  blocks(options: SemanticQueryOptions = {}): BlockLodResult {
    const model = this.#ensureModel();
    const limit = resolveBlockLimit(options.maxBlocks);
    const blocks: BlockLodItem[] = [];
    let total = 0;
    for (let index = 0; index < this.#samples.length; index += 1) {
      const sample = mustGet(this.#samples, index);
      if (options.bbox !== undefined && !positionInBounds(sample.position, options.bbox)) continue;
      const featureOfSample = model.featureOfSample.get(index);
      const regionId = featureOfSample === undefined ? undefined : model.regionOfFeature.get(featureOfSample);
      if (options.featureId !== undefined && featureOfSample !== options.featureId) continue;
      if (options.regionId !== undefined && regionId !== options.regionId) continue;
      total += 1;
      if (blocks.length >= limit) continue;
      const classification = mustGet(model.classifications, index);
      blocks.push(blockLodItem(sample, classification, featureOfSample, regionId));
    }
    return { blocks, total, truncated: total > blocks.length };
  }

  summarize(level: 'landmark', options?: SemanticQueryOptions): LandmarkSummary;
  summarize(level: 'feature', options?: SemanticQueryOptions): FeatureSummary;
  summarize(level: 'block', options?: SemanticQueryOptions): BlockSummary;
  summarize(level: LodLevel, options: SemanticQueryOptions = {}): SemanticSummary {
    const stats = this.stats;
    switch (level) {
      case 'landmark': {
        const regions = this.regions(options);
        const featureIds = new Set<string>();
        for (const region of regions) {
          for (const id of region.featureIds) featureIds.add(id);
        }
        const label = regions.length === 0
          ? 'no notable regions'
          : regions.map((region) => `${region.kind}: ${region.label}`).join('; ');
        return {
          level: 'landmark',
          label,
          regions,
          featureCount: featureIds.size,
          sampleCount: stats.sampleCount,
          samplingTruncated: stats.truncated,
        };
      }
      case 'feature': {
        const features = this.features(options);
        const regionIds = new Set<string>();
        for (const feature of features) {
          if (feature.regionId !== undefined) regionIds.add(feature.regionId);
        }
        return {
          level: 'feature',
          features,
          regionCount: regionIds.size,
          sampleCount: stats.sampleCount,
          samplingTruncated: stats.truncated,
        };
      }
      case 'block': {
        const result = this.blocks(options);
        return {
          level: 'block',
          blocks: result.blocks,
          total: result.total,
          truncated: result.truncated,
          sampleCount: stats.sampleCount,
          samplingTruncated: stats.truncated,
        };
      }
    }
  }
}

export function createSemanticLod(
  samples: readonly BlockSample[],
  options: SemanticBuildOptions = {},
): SemanticLodIndex {
  return new SemanticLodIndex(samples, options);
}

/** Eagerly builds L0/L1 summaries (L2 remains available via the index). */
export function buildSemanticScene(
  samples: readonly BlockSample[],
  options: SemanticBuildOptions = {},
): SemanticScene {
  const index = createSemanticLod(samples, options);
  return { regions: index.regions(), features: index.features(), stats: index.stats };
}

export function summarize(
  scene: SemanticLodIndex,
  level: 'landmark',
  options?: SemanticQueryOptions,
): LandmarkSummary;
export function summarize(
  scene: SemanticLodIndex,
  level: 'feature',
  options?: SemanticQueryOptions,
): FeatureSummary;
export function summarize(
  scene: SemanticLodIndex,
  level: 'block',
  options?: SemanticQueryOptions,
): BlockSummary;
export function summarize(
  scene: SemanticLodIndex,
  level: LodLevel,
  options: SemanticQueryOptions = {},
): SemanticSummary {
  switch (level) {
    case 'landmark':
      return scene.summarize('landmark', options);
    case 'feature':
      return scene.summarize('feature', options);
    case 'block':
      return scene.summarize('block', options);
  }
}
