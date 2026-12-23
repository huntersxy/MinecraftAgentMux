/**
 * Data-driven block classification for semantic clustering.
 *
 * Recognition is driven by:
 * 1. The knowledge module's tag/name classifiers (air/liquid, crops, stations,
 *    openables, structure blocks, containers, lights);
 * 2. Generic path-suffix families (`*_log`, `*_leaves`, `*_planks`, `*_glass`,
 *    `*_bricks`) and optional block tags (`minecraft:logs`, `mymod:planks`,
 *    ...), which work for vanilla and modded namespaces alike;
 * 3. Extensible rule tables (`extraRoleRules`, `cropMaxAge`, building/region
 *    thresholds) so new block families can be added as data, not branches.
 *
 * No individual block coordinate or mod id is special-cased. The small
 * `DEFAULT_CROP_MAX_AGE` table supplies maturity metadata only; it is never
 * used to decide whether something is a crop (that comes from `isCropBlock`).
 */
import {
  blockPathName,
  isContainerWithLid,
  isCropBlock,
  isLightSourceBlockName,
  isOpenableBlock,
  isStructureBlockName,
  isWorkstationBlockName,
  stripMinecraftNamespace,
} from '../knowledge/index.ts';
import { clamp01, readStringArray, roundTo, toFiniteNumber } from './geometry.ts';
import type { BlockProperties, BlockSample } from './types.ts';

export type BlockRole =
  | 'log'
  | 'leaves'
  | 'crop'
  | 'workstation'
  | 'planks'
  | 'brick'
  | 'glass'
  | 'door'
  | 'container'
  | 'light'
  | 'structure'
  | 'other';

export type BuildingShellRole = 'log' | 'planks' | 'brick' | 'glass' | 'door' | 'structure';

export type CropStage = 'growing' | 'mature' | 'unknown';

export interface CropInfo {
  /** Normalized crop block name (`wheat`, `mod:tomato_crop`, ...). */
  readonly crop: string;
  readonly age?: number;
  readonly maxAge?: number;
  /** Growth ratio in [0, 1] when both age and maxAge are known. */
  readonly maturity?: number;
  readonly stage: CropStage;
}

export interface BlockClassification {
  readonly name: string;
  readonly namespace: string;
  readonly path: string;
  readonly roles: readonly BlockRole[];
  readonly species?: string;
  readonly crop?: CropInfo;
  readonly tags: readonly string[];
}

export interface BlockRuleContext {
  readonly sample: BlockSample;
  readonly path: string;
  readonly tags: readonly string[];
}

export interface BlockRoleRule {
  readonly role: BlockRole;
  /** Tag names without namespace/`#` requirement, e.g. `logs`, `planks`. */
  readonly tags?: readonly string[];
  readonly pathPatterns?: readonly RegExp[];
  readonly test?: (context: BlockRuleContext) => boolean;
}

export interface BuildingRuleOptions {
  readonly minBlocks: number;
  /** Require at least one door/openable or glass/window block. */
  readonly requireOpening: boolean;
  readonly shellRoles: readonly BuildingShellRole[];
}

export interface RegionRuleOptions {
  /** Maximum Chebyshev gap between feature bounds inside one L0 region. */
  readonly linkDistance: number;
}

export interface ClusteringRuleOptions {
  readonly treeRadius: number;
  readonly cropRadius: number;
  readonly buildingRadius: number;
  readonly workstationRadius: number;
  readonly minTreeBlocks: number;
  /** Hard cap on valid deduplicated block samples kept for clustering. */
  readonly maxSamples: number;
}

export interface SemanticRules {
  readonly roleRules: readonly BlockRoleRule[];
  readonly cropMaxAge: Readonly<Record<string, number>>;
  readonly defaultCropMaxAge: number;
  readonly building: BuildingRuleOptions;
  readonly region: RegionRuleOptions;
  readonly clustering: ClusteringRuleOptions;
}

export interface SemanticRulesInput {
  /** Replaces the default role rule table. */
  readonly roleRules?: readonly BlockRoleRule[];
  /** Appended after the default (or replaced) role rule table. */
  readonly extraRoleRules?: readonly BlockRoleRule[];
  readonly cropMaxAge?: Readonly<Record<string, number>>;
  readonly defaultCropMaxAge?: number;
  readonly building?: Partial<BuildingRuleOptions>;
  readonly region?: Partial<RegionRuleOptions>;
  readonly clustering?: Partial<ClusteringRuleOptions>;
}

export const DEFAULT_MAX_SAMPLES = 50_000;

/** Growth-stage metadata; recognition itself is taxonomy-driven. */
export const DEFAULT_CROP_MAX_AGE: Readonly<Record<string, number>> = Object.freeze({
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
  nether_wart: 3,
  torchflower_crop: 7,
  pitcher_crop: 7,
  melon_stem: 7,
  pumpkin_stem: 7,
  sweet_berry_bush: 3,
  cocoa: 2,
});

export const DEFAULT_ROLE_RULES: readonly BlockRoleRule[] = Object.freeze([
  { role: 'log', tags: ['logs'], pathPatterns: [/(?:^|_)(?:log|wood|stem|hyphae)$/] },
  { role: 'leaves', tags: ['leaves'], pathPatterns: [/(?:^|_)leaves$/] },
  { role: 'planks', tags: ['planks'], pathPatterns: [/(?:^|_)planks?$/] },
  { role: 'brick', tags: ['bricks', 'brick'], pathPatterns: [/(?:^|_)bricks?$/] },
  { role: 'glass', tags: ['glass', 'glass_panes'], pathPatterns: [/(?:^|_)glass(?:_pane)?$/] },
  { role: 'crop', tags: ['crops'], test: ({ sample }) => isCropBlock(sample) },
  { role: 'workstation', tags: ['workstations'], test: ({ sample }) => isWorkstationBlockName(sample) },
  { role: 'container', test: ({ sample }) => isContainerWithLid(sample) },
  { role: 'light', test: ({ sample }) => isLightSourceBlockName(sample) },
  { role: 'door', tags: ['doors'], pathPatterns: [/(?:^|_)door$/], test: ({ sample }) => isOpenableBlock(sample) },
  { role: 'structure', test: ({ sample }) => isStructureBlockName(sample) },
]);

const DEFAULT_BUILDING: BuildingRuleOptions = {
  minBlocks: 8,
  requireOpening: true,
  shellRoles: ['log', 'planks', 'brick', 'glass', 'door', 'structure'],
};

const DEFAULT_REGION: RegionRuleOptions = Object.freeze({ linkDistance: 4 });

const DEFAULT_CLUSTERING: ClusteringRuleOptions = Object.freeze({
  treeRadius: 1,
  cropRadius: 1,
  buildingRadius: 1,
  workstationRadius: 2,
  minTreeBlocks: 2,
  maxSamples: DEFAULT_MAX_SAMPLES,
});

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 1 ? fallback : floored;
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 0 ? fallback : floored;
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return value < 0 ? fallback : value;
}

export function createSemanticRules(input: SemanticRulesInput = {}): SemanticRules {
  const baseRoleRules = input.roleRules ?? DEFAULT_ROLE_RULES;
  const roleRules = input.extraRoleRules === undefined ? baseRoleRules : [...baseRoleRules, ...input.extraRoleRules];
  const defaultAge = positiveInt(input.defaultCropMaxAge, 7);
  const buildingInput = input.building;
  const regionInput = input.region;
  const clusteringInput = input.clustering;
  const building: BuildingRuleOptions = {
    minBlocks: positiveInt(buildingInput?.minBlocks, DEFAULT_BUILDING.minBlocks),
    requireOpening: buildingInput?.requireOpening ?? DEFAULT_BUILDING.requireOpening,
    shellRoles: buildingInput?.shellRoles ?? DEFAULT_BUILDING.shellRoles,
  };
  const region: RegionRuleOptions = {
    linkDistance: nonNegativeNumber(regionInput?.linkDistance, DEFAULT_REGION.linkDistance),
  };
  const clustering: ClusteringRuleOptions = {
    treeRadius: nonNegativeInt(clusteringInput?.treeRadius, DEFAULT_CLUSTERING.treeRadius),
    cropRadius: nonNegativeInt(clusteringInput?.cropRadius, DEFAULT_CLUSTERING.cropRadius),
    buildingRadius: nonNegativeInt(clusteringInput?.buildingRadius, DEFAULT_CLUSTERING.buildingRadius),
    workstationRadius: nonNegativeInt(clusteringInput?.workstationRadius, DEFAULT_CLUSTERING.workstationRadius),
    minTreeBlocks: positiveInt(clusteringInput?.minTreeBlocks, DEFAULT_CLUSTERING.minTreeBlocks),
    maxSamples: positiveInt(clusteringInput?.maxSamples, DEFAULT_CLUSTERING.maxSamples),
  };
  return {
    roleRules,
    cropMaxAge: input.cropMaxAge === undefined ? DEFAULT_CROP_MAX_AGE : { ...DEFAULT_CROP_MAX_AGE, ...input.cropMaxAge },
    defaultCropMaxAge: defaultAge,
    building,
    region,
    clustering,
  };
}

export const DEFAULT_SEMANTIC_RULES: SemanticRules = createSemanticRules();

function normalizeTags(tags: readonly string[] | undefined): readonly string[] {
  if (tags === undefined || tags.length === 0) return [];
  const normalized: string[] = [];
  for (const tag of tags) {
    const clean = tag.trim().toLowerCase().replace(/^#/, '');
    if (clean !== '') normalized.push(clean);
  }
  return normalized;
}

function tagMatches(tags: readonly string[], wanted: string): boolean {
  const target = wanted.trim().toLowerCase();
  if (target === '') return false;
  for (const tag of tags) {
    if (tag === target || tag.endsWith(`/${target}`) || tag.endsWith(`:${target}`) || tag.endsWith(`_${target}`)) {
      return true;
    }
  }
  return false;
}

function ruleMatches(rule: BlockRoleRule, context: BlockRuleContext): boolean {
  if (rule.tags !== undefined) {
    for (const tag of rule.tags) {
      if (tagMatches(context.tags, tag)) return true;
    }
  }
  if (rule.pathPatterns !== undefined) {
    for (const pattern of rule.pathPatterns) {
      if (pattern.test(context.path)) return true;
    }
  }
  if (rule.test !== undefined) return rule.test(context);
  return false;
}

function speciesFromPath(path: string): string {
  const withoutStripped = path.startsWith('stripped_') ? path.slice('stripped_'.length) : path;
  const withoutSuffix = withoutStripped.replace(/(?:_log|_wood|_stem|_hyphae|_leaves)$/, '');
  return withoutSuffix === '' ? path : withoutSuffix;
}

function readNumberField(
  record: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): number | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const parsed = toFiniteNumber(record[key]);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function readCropInfo(
  sample: BlockSample,
  path: string,
  cropKey: string,
  rules: SemanticRules,
): CropInfo {
  const properties: BlockProperties | undefined = sample.properties;
  const age = readNumberField(properties, ['age']) ?? readNumberField(sample.state, ['age']);
  const statedMaxAge = readNumberField(properties, ['max_age', 'maxAge'])
    ?? readNumberField(sample.state, ['max_age', 'maxAge']);
  const configuredMaxAge = rules.cropMaxAge[cropKey] ?? rules.cropMaxAge[path];
  const maxAge = statedMaxAge ?? configuredMaxAge ?? rules.defaultCropMaxAge;
  const hasMaxAge = Number.isFinite(maxAge) && maxAge > 0;
  let stage: CropStage = 'unknown';
  let maturity: number | undefined;
  if (age !== undefined && hasMaxAge) {
    const ratio = age / maxAge;
    maturity = roundTo(clamp01(ratio), 3);
    stage = ratio >= 1 ? 'mature' : 'growing';
  }
  return {
    crop: cropKey,
    stage,
    ...(age !== undefined ? { age } : {}),
    ...(hasMaxAge ? { maxAge } : {}),
    ...(maturity !== undefined ? { maturity } : {}),
  };
}

/** Pure classifier; never mutates the sample. */
export function classifyBlock(
  sample: BlockSample,
  rules: SemanticRules = DEFAULT_SEMANTIC_RULES,
): BlockClassification {
  const normalizedName = stripMinecraftNamespace(sample.name);
  const separator = normalizedName.indexOf(':');
  const namespace = separator >= 0 ? normalizedName.slice(0, separator) : 'minecraft';
  const path = blockPathName(normalizedName);
  const tags = normalizeTags(sample.tags);
  const context: BlockRuleContext = { sample, path, tags };
  const roles: BlockRole[] = [];
  for (const rule of rules.roleRules) {
    if (!roles.includes(rule.role) && ruleMatches(rule, context)) roles.push(rule.role);
  }
  if (roles.length === 0) roles.push('other');

  const hasLog = roles.includes('log');
  const hasLeaves = roles.includes('leaves');
  let species: string | undefined;
  if (hasLog || hasLeaves) {
    const base = speciesFromPath(path);
    species = namespace === 'minecraft' ? base : `${namespace}:${base}`;
  }

  let crop: CropInfo | undefined;
  if (roles.includes('crop')) {
    const cropKey = namespace === 'minecraft' ? path : normalizedName;
    crop = readCropInfo(sample, path, cropKey, rules);
  }

  return {
    name: normalizedName,
    namespace,
    path,
    roles,
    tags,
    ...(species !== undefined ? { species } : {}),
    ...(crop !== undefined ? { crop } : {}),
  };
}

export function hasBlockRole(classification: BlockClassification, role: BlockRole): boolean {
  return classification.roles.includes(role);
}

function isShellRole(role: BlockRole, shellRoles: readonly BuildingShellRole[]): boolean {
  switch (role) {
    case 'log':
    case 'planks':
    case 'brick':
    case 'glass':
    case 'door':
    case 'structure':
      return shellRoles.includes(role);
    default:
      return false;
  }
}

/**
 * Whether a classified block can belong to a building shell. Pure furniture
 * (workstations, containers, lights, crops, leaves) is excluded even when the
 * general structure classifier also matches it.
 */
export function isBuildingShellBlock(
  classification: BlockClassification,
  rules: SemanticRules = DEFAULT_SEMANTIC_RULES,
): boolean {
  const shellRoles = rules.building.shellRoles;
  const roles = classification.roles;
  const furnitureLike = roles.includes('workstation')
    || roles.includes('container')
    || roles.includes('light')
    || roles.includes('crop')
    || roles.includes('leaves');
  for (const role of roles) {
    if (role === 'structure') {
      if (!furnitureLike && shellRoles.includes('structure')) return true;
      continue;
    }
    if (role === 'other') continue;
    if (isShellRole(role, shellRoles)) return true;
  }
  return false;
}

/** Normalizes a raw tag list (exported for adapters/tests). */
export function normalizeBlockTags(tags: unknown): readonly string[] {
  return normalizeTags(readStringArray(tags));
}
