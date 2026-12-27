/**
 * Pure blueprint planning extracted from the legacy structure builder.
 *
 * This module normalizes blueprint input, evaluates each cell against an
 * injected snapshot of the world, summarizes structural roles/gaps, checks
 * materials/tools/support requirements, and folds paired door cells into one
 * placement target. It performs no reads, writes, placement or timing and
 * never depends on a runtime or backend implementation.
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  blockPathName,
  isAirBlockName,
  isLiquidBlockName,
  isReplaceableBlock,
  isSafeBuildingBlockItem,
  isSoftObstructionBlock,
  isSolidSupportBlock,
  normalizeItemName,
} from '../knowledge/index.ts';
import {
  firstTruthy,
  firstTruthyString,
  isRecord,
  readField,
  scalarText,
} from './guards.ts';
import { validateBlueprint } from './presets.ts';
import type {
  BlockProperties,
  BlueprintBlock,
  Vec3,
} from './types.ts';
import type {
  BlueprintValidation,
  GeneratedBlueprint,
} from './presets.ts';

export interface NormalizedBlueprintBlock extends BlueprintBlock {
  readonly properties: BlockProperties;
  readonly index: number;
}

function propertyValueText(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') return value.toString();
  return '';
}

/** Normalize dynamic block-state properties to lowercase string key/values. */
export function normalizeProperties(properties: unknown): BlockProperties {
  if (!isRecord(properties)) return {};
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(properties)) {
    normalized[key] = propertyValueText(value).toLowerCase();
  }
  return normalized;
}

export function posKey(pos: Vec3): string {
  return `${pos.x},${pos.y},${pos.z}`;
}

/**
 * Normalize a dynamic build request or blueprint into absolute, deduplicated
 * blocks. Relative blocks are offset by `origin`; the last block at a
 * coordinate wins while preserving first-seen map order.
 */
export function normalizeBlueprint(input: unknown = {}): NormalizedBlueprintBlock[] {
  const args: Readonly<Record<string, unknown>> = isRecord(input) ? input : {};
  const nestedBlueprint = args['blueprint'];
  const raw: Readonly<Record<string, unknown>> = isRecord(nestedBlueprint) ? nestedBlueprint : args;
  const rawOrigin = raw['origin'];
  const origin = isRecord(rawOrigin)
    ? {
      x: Number(rawOrigin['x']) || 0,
      y: Number(rawOrigin['y']) || 0,
      z: Number(rawOrigin['z']) || 0,
    }
    : { x: 0, y: 0, z: 0 };
  const list = Array.isArray(raw['blocks']) ? raw['blocks'] : [];
  const blocks: NormalizedBlueprintBlock[] = list.map((entry, index) => {
    const block: Readonly<Record<string, unknown>> = isRecord(entry) ? entry : {};
    const name = normalizeItemName(firstTruthy(block['name'], block['type'], block['block']));
    if (!name) throw new AgentError(CODES.INVALID_ARGS, `Blueprint block ${index} has no name`);
    const relative = block['relative'] === true || raw['relative'] === true;
    const x = Math.floor(Number(block['x']) + (relative ? origin.x : 0));
    const y = Math.floor(Number(block['y']) + (relative ? origin.y : 0));
    const z = Math.floor(Number(block['z']) + (relative ? origin.z : 0));
    if (![x, y, z].every(Number.isFinite)) {
      throw new AgentError(CODES.INVALID_ARGS, `Blueprint block ${index} has invalid coordinates`);
    }
    const baseProperties: Record<string, unknown> = isRecord(block['properties'])
      ? { ...block['properties'] }
      : {};
    if (block['facing']) baseProperties['facing'] = block['facing'];
    const properties = normalizeProperties(baseProperties);
    const rawRole = block['role'];
    const role = rawRole ? scalarText(rawRole) : undefined;
    return {
      x,
      y,
      z,
      name,
      properties,
      index,
      ...(role ? { role } : {}),
    };
  });
  if (!blocks.length) {
    throw new AgentError(CODES.INVALID_ARGS, 'build requires blueprint.blocks[] with x,y,z,name');
  }
  const unique = new Map<string, NormalizedBlueprintBlock>();
  for (const block of blocks) unique.set(posKey(block), block);
  return [...unique.values()];
}

/** Legacy-compatible alias for {@link normalizeBlueprint}. */
export function asBlueprint(input?: unknown): NormalizedBlueprintBlock[] {
  return normalizeBlueprint(input);
}

function propertiesOfBlock(block: BlueprintBlock): BlockProperties {
  return normalizeProperties(block.properties);
}

/** Compare an observed world block against an expected blueprint block. */
export function sameBlock(actual: unknown, expected: BlueprintBlock): boolean {
  const expectedName = normalizeItemName(expected.name);
  const actualName = normalizeItemName(firstTruthy(readField(actual, 'name'), 'air'));
  if (expectedName === 'air') return isAirBlockName(actual);
  if (actualName !== expectedName) return false;
  const wantedEntries = Object.entries(propertiesOfBlock(expected));
  if (wantedEntries.length === 0) return true;
  const actualProps = normalizeProperties(readField(actual, 'properties'));
  // Modded block states injected via registry bridge may not expose parsed
  // property maps; when the backend exposes no properties for the observed
  // block, match on canonical block id instead of failing every placement.
  if (Object.keys(actualProps).length === 0) return true;
  return wantedEntries.every(([key, value]) => actualProps[key] === value);
}

/** Count items needed by a blueprint, collapsing paired door/bed cells. */
export function materialNeeds(blocks: readonly BlueprintBlock[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const block of blocks) {
    if (isAirBlockName(block.name)) continue;
    const item = block.name;
    out[item] = (out[item] ?? 0) + 1;
  }
  // Doors and beds place two blocks from one item.
  for (const suffix of ['_door', '_bed']) {
    for (const [name, count] of Object.entries(out)) {
      if (name.endsWith(suffix)) out[name] = Math.ceil(count / 2);
    }
  }
  return out;
}

/** Descriptive alias for {@link materialNeeds}. */
export function calculateMaterialNeeds(blocks: readonly BlueprintBlock[]): Record<string, number> {
  return materialNeeds(blocks);
}

/*
 * Fallback tool classification for blocks that are dug during repair/clear.
 * Only pickaxe-required mineral/stone-family blocks are gated; wood, dirt,
 * sand, flowers and other hand-breakable blocks are not blocked on tools.
 */
const PICKAXE_HARVEST_NAME_RE = /(?:stone|cobblestone|deepslate|andesite|diorite|granite|tuff|basalt|blackstone|obsidian|terracotta|bricks?|netherrack|end_stone|prismarine|purpur|quartz|calcite|dripstone|amethyst|_ore|(?:iron|gold|diamond|emerald|lapis|redstone|coal|copper|raw_iron|raw_gold|raw_copper)_block)$/;

export function requiredToolFor(blockName: unknown): 'pickaxe' | null {
  const name = normalizeItemName(blockName);
  if (!name || isAirBlockName(name) || isLiquidBlockName(name) || isSoftObstructionBlock(name)) return null;
  const path = blockPathName(name);
  if (/(?:_door|_trapdoor|_fence|_fence_gate|_planks|_log|_wood|_sign|_carpet|_wool|_glass|_pane|_torch|_lantern|_banner|_bed)$/.test(path)) return null;
  return PICKAXE_HARVEST_NAME_RE.test(path) ? 'pickaxe' : null;
}

export interface BlueprintMeta {
  readonly preset?: string | undefined;
  readonly name?: string | null | undefined;
  readonly kind?: string | null | undefined;
  readonly protectionMargin?: number | undefined;
  readonly origin?: Vec3 | undefined;
}

export interface BlockMatchEntry {
  readonly expected: BlueprintBlock;
  readonly actual: unknown;
}

export interface MissingBlockEntry extends BlockMatchEntry {
  readonly replaceable?: boolean | undefined;
  readonly clearable?: boolean | undefined;
}

export interface BlueprintAnalysis {
  readonly blocks: BlueprintBlock[];
  readonly meta: BlueprintMeta;
  readonly matched: BlockMatchEntry[];
  readonly missing: MissingBlockEntry[];
  readonly mismatched: BlockMatchEntry[];
  readonly palette: Record<string, number>;
  readonly validation: BlueprintValidation;
}

export interface AnalyzeBlueprintOptions {
  readonly meta?: BlueprintMeta | undefined;
  readonly kind?: unknown;
  readonly allowUnsuitableMaterials?: boolean | undefined;
}

function actualBlockKey(block: unknown): string | null {
  const x = Number(readField(block, 'x'));
  const y = Number(readField(block, 'y'));
  const z = Number(readField(block, 'z'));
  if (![x, y, z].every(Number.isFinite)) return null;
  return `${x},${y},${z}`;
}

function buildActualMap(
  actualBlocks: ReadonlyMap<string, unknown> | readonly unknown[] | null | undefined,
): ReadonlyMap<string, unknown> {
  if (actualBlocks instanceof Map) return actualBlocks;
  const map = new Map<string, unknown>();
  for (const block of actualBlocks ?? []) {
    const key = actualBlockKey(block);
    if (key) map.set(key, block);
  }
  return map;
}

/**
 * Analyze a blueprint against an observed block snapshot. Soft natural ground
 * cover in planned cells is classified as missing/clearable, not mismatched.
 */
export function analyzeBlueprint(
  blocks: readonly BlueprintBlock[],
  actualBlocks: ReadonlyMap<string, unknown> | readonly unknown[] | null = [],
  options: AnalyzeBlueprintOptions = {},
): BlueprintAnalysis {
  const actual = buildActualMap(actualBlocks);
  const matched: BlockMatchEntry[] = [];
  const missing: MissingBlockEntry[] = [];
  const mismatched: BlockMatchEntry[] = [];
  for (const expected of blocks) {
    const got = actual.get(posKey(expected));
    if (sameBlock(got, expected)) {
      matched.push({ expected, actual: got });
    } else if (isAirBlockName(got)) {
      missing.push({ expected, actual: firstTruthy(got, null) });
    } else if (isSoftObstructionBlock(got) && (!isAirBlockName(expected.name) || !isLiquidBlockName(got))) {
      missing.push({
        expected,
        actual: got,
        replaceable: isReplaceableBlock(got),
        clearable: true,
      });
    } else {
      mismatched.push({ expected, actual: got });
    }
  }
  const palette: Record<string, number> = {};
  for (const block of blocks) palette[block.name] = (palette[block.name] ?? 0) + 1;
  const meta: BlueprintMeta = options.meta ?? {
    name: null,
    kind: scalarText(options.kind) || 'structure',
    protectionMargin: 6,
  };
  const validation = validateBlueprint(blocks, {
    kind: meta.kind ?? null,
    allowUnsuitableMaterials: options.allowUnsuitableMaterials === true,
  });
  return { blocks: [...blocks], meta, matched, missing, mismatched, palette, validation };
}

export interface RoleSummary {
  readonly role: string;
  readonly total: number;
  readonly matched: number;
  readonly missing: number;
  readonly mismatched: number;
  readonly complete: boolean;
}

export interface RoleGapBlock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly expected: string;
  readonly actual: string | null;
  readonly status: 'missing' | 'mismatched';
}

export interface RoleGap {
  readonly role: string;
  readonly total: number;
  readonly missing: number;
  readonly mismatched: number;
  readonly complete: false;
  readonly blocks: RoleGapBlock[];
  readonly truncated: boolean;
}

export interface RoleSummaryResult {
  readonly roles: Record<string, RoleSummary>;
  readonly gaps: Record<string, RoleGap>;
}

interface MutableRoleStat {
  readonly role: string;
  matched: number;
  missing: number;
  mismatched: number;
}

function actualNameOf(actual: unknown): string | null {
  return scalarText(readField(actual, 'name')) || null;
}

function roleOf(block: BlueprintBlock): string {
  return firstTruthyString(block.role, 'other');
}

/** Summarize matched/missing/mismatched counts and gaps per structural role. */
export function summarizeRoles(
  _blocks: readonly BlueprintBlock[],
  matched: readonly BlockMatchEntry[],
  missing: readonly BlockMatchEntry[],
  mismatched: readonly BlockMatchEntry[],
): RoleSummaryResult {
  const stats = new Map<string, MutableRoleStat>();
  const ensure = (role: string): MutableRoleStat => {
    const existing = stats.get(role);
    if (existing) return existing;
    const created: MutableRoleStat = { role, matched: 0, missing: 0, mismatched: 0 };
    stats.set(role, created);
    return created;
  };
  for (const entry of matched) ensure(roleOf(entry.expected)).matched++;
  for (const entry of missing) ensure(roleOf(entry.expected)).missing++;
  for (const entry of mismatched) ensure(roleOf(entry.expected)).mismatched++;
  const roles: Record<string, RoleSummary> = {};
  const gaps: Record<string, RoleGap> = {};
  for (const [role, stat] of stats) {
    const total = stat.matched + stat.missing + stat.mismatched;
    const complete = stat.missing === 0 && stat.mismatched === 0;
    roles[role] = {
      role,
      total,
      matched: stat.matched,
      missing: stat.missing,
      mismatched: stat.mismatched,
      complete,
    };
    if (complete) continue;
    const gapBlocks: RoleGapBlock[] = [];
    for (const entry of missing) {
      if (roleOf(entry.expected) !== role) continue;
      gapBlocks.push({
        x: entry.expected.x,
        y: entry.expected.y,
        z: entry.expected.z,
        expected: entry.expected.name,
        actual: actualNameOf(entry.actual),
        status: 'missing',
      });
    }
    for (const entry of mismatched) {
      if (roleOf(entry.expected) !== role) continue;
      gapBlocks.push({
        x: entry.expected.x,
        y: entry.expected.y,
        z: entry.expected.z,
        expected: entry.expected.name,
        actual: actualNameOf(entry.actual),
        status: 'mismatched',
      });
    }
    gaps[role] = {
      role,
      total,
      missing: stat.missing,
      mismatched: stat.mismatched,
      complete: false,
      blocks: gapBlocks.slice(0, 64),
      truncated: gapBlocks.length > 64,
    };
  }
  return { roles, gaps };
}

export interface EnclosureSummary {
  readonly floorComplete?: boolean | undefined;
  readonly wallsComplete?: boolean | undefined;
  readonly roofComplete?: boolean | undefined;
  readonly doorsComplete?: boolean | undefined;
}

/** Enclosure completeness booleans for role summaries, or null if no roles. */
export function enclosureSummary(
  roles: Readonly<Record<string, RoleSummary>>,
): EnclosureSummary | null {
  const floor = roles['floor'];
  const wall = roles['wall'];
  const roof = roles['roof'];
  const door = roles['door'];
  if (!floor && !wall && !roof && !door) return null;
  return {
    ...(floor ? { floorComplete: floor.complete } : {}),
    ...(wall ? { wallsComplete: wall.complete } : {}),
    ...(roof ? { roofComplete: roof.complete } : {}),
    ...(door ? { doorsComplete: door.complete } : {}),
  };
}

export interface BlueprintPlan {
  readonly ok: true;
  readonly action: 'plan';
  readonly preset?: string | undefined;
  readonly name?: string | null | undefined;
  readonly kind: string;
  readonly total: number;
  readonly matched: number;
  readonly missing: number;
  readonly mismatched: number;
  readonly complete: boolean;
  readonly completed: boolean;
  readonly status: 'complete' | 'incomplete';
  readonly partial: boolean;
  readonly palette: Record<string, number>;
  readonly materialsNeeded: Record<string, number>;
  readonly validation: BlueprintValidation;
  readonly roles: Record<string, RoleSummary>;
  readonly gaps: Record<string, RoleGap>;
  readonly enclosure?: EnclosureSummary | undefined;
  readonly blocks: BlueprintBlock[];
  readonly missingBlocks: MissingBlockEntry[];
  readonly mismatchedBlocks: BlockMatchEntry[];
  readonly truncated: boolean;
}

export function isBlueprintComplete(
  analysis: Pick<BlueprintAnalysis, 'blocks' | 'matched' | 'missing' | 'mismatched'>,
): boolean {
  return analysis.matched.length === analysis.blocks.length
    && analysis.missing.length === 0
    && analysis.mismatched.length === 0;
}

/** Format analysis into the read-only `plan` response shape. */
export function formatPlan(analysis: BlueprintAnalysis): BlueprintPlan {
  const { blocks, meta, matched, missing, mismatched, palette, validation } = analysis;
  const complete = isBlueprintComplete(analysis);
  const { roles, gaps } = summarizeRoles(blocks, matched, missing, mismatched);
  const enclosure = enclosureSummary(roles);
  return {
    ok: true,
    action: 'plan',
    ...(meta.preset ? { preset: meta.preset } : {}),
    ...(meta.name ? { name: meta.name } : {}),
    kind: firstTruthyString(meta.kind, 'structure'),
    total: blocks.length,
    matched: matched.length,
    missing: missing.length,
    mismatched: mismatched.length,
    complete,
    completed: complete,
    status: complete ? 'complete' : 'incomplete',
    partial: !complete && matched.length > 0,
    palette,
    materialsNeeded: materialNeeds(missing.map((entry) => entry.expected)),
    validation,
    roles,
    gaps,
    ...(enclosure ? { enclosure } : {}),
    blocks,
    missingBlocks: missing.slice(0, 512),
    mismatchedBlocks: mismatched.slice(0, 512),
    truncated: missing.length > 512 || mismatched.length > 512,
  };
}

export interface CompletionSummary {
  readonly total: number;
  readonly matched: number;
  readonly missing: number;
  readonly mismatched: number;
  readonly remaining: number;
  readonly percent: number;
  readonly complete: boolean;
}

export function summarizeCompletion(
  analysis: Pick<BlueprintAnalysis, 'blocks' | 'matched' | 'missing' | 'mismatched'>,
): CompletionSummary {
  const total = analysis.blocks.length;
  const remaining = analysis.missing.length + analysis.mismatched.length;
  const complete = isBlueprintComplete(analysis);
  return {
    total,
    matched: analysis.matched.length,
    missing: analysis.missing.length,
    mismatched: analysis.mismatched.length,
    remaining,
    percent: total ? Math.round((analysis.matched.length / total) * 100) : 100,
    complete,
  };
}

export interface MaterialRequirement {
  readonly item: string;
  readonly need: number;
  readonly have: number;
  readonly missing: number;
}

export interface MaterialPreflight {
  readonly ok: boolean;
  readonly required: Record<string, number>;
  readonly items: MaterialRequirement[];
  readonly missingMaterials: MaterialRequirement[];
  readonly checked: boolean;
  readonly creative: boolean;
}

export interface MaterialPreflightOptions {
  readonly creative?: boolean | undefined;
  readonly requireMaterials?: boolean | undefined;
}

/**
 * Check complete material coverage before the first placement. A shortfall
 * reports every missing item; creative mode records the same gap list without
 * blocking the build.
 */
export function preflightMaterials(
  targets: readonly BlueprintBlock[],
  counts: unknown,
  options: MaterialPreflightOptions = {},
): MaterialPreflight {
  const creative = options.creative === true;
  const checked = options.requireMaterials !== false;
  if (!checked) {
    return {
      ok: true,
      required: {},
      items: [],
      missingMaterials: [],
      checked: false,
      creative,
    };
  }
  const countRecord = isRecord(counts) ? counts : {};
  const required = materialNeeds(targets);
  const items: MaterialRequirement[] = Object.entries(required).map(([item, need]) => {
    const have = Number(countRecord[item]) || 0;
    return { item, need, have, missing: Math.max(0, need - have) };
  });
  const missingMaterials = items.filter((entry) => entry.missing > 0);
  return {
    ok: missingMaterials.length === 0 || creative,
    required,
    items,
    missingMaterials,
    checked: true,
    creative,
  };
}

/** Choose an explicit fill item or the most plentiful safe building block. */
export function selectFillMaterial(
  counts: unknown,
  preferred?: unknown,
  registry: unknown = null,
): string | null {
  const explicit = normalizeItemName(firstTruthy(preferred, ''));
  if (explicit) return explicit;
  const countRecord = isRecord(counts) ? counts : {};
  const candidates = Object.entries(countRecord)
    .filter(([name, count]) => Number(count) > 0 && isSafeBuildingBlockItem(name, registry))
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  const best = candidates[0];
  return best ? best[0] : null;
}

export interface BuildTargetEntry {
  expected: BlueprintBlock;
  actual: unknown;
  fromMismatched: boolean;
  pairRebuild?: boolean;
  partner?: BlueprintBlock;
}

/** Whether a block is one half of a two-cell door. */
export function isDoorCell(
  block: BlueprintBlock | null | undefined,
  half: 'lower' | 'upper',
): block is BlueprintBlock {
  if (!block?.name.endsWith('_door')) return false;
  return block.properties?.['half'] === half;
}

/** Find and validate the upper half paired with a lower door cell. */
export function findDoorPartner(
  lower: BlueprintBlock,
  blockIndex: ReadonlyMap<string, BlueprintBlock>,
): BlueprintBlock | null {
  if (!isDoorCell(lower, 'lower')) return null;
  const upper = blockIndex.get(`${lower.x},${lower.y + 1},${lower.z}`);
  if (!upper || !isDoorCell(upper, 'upper') || upper.name !== lower.name) return null;
  const lowerFacing = lower.properties?.['facing'];
  const upperFacing = upper.properties?.['facing'];
  if (lowerFacing && upperFacing && lowerFacing !== upperFacing) return null;
  return upper;
}

/**
 * Derive executable block targets from an analysis. Missing cells and
 * optionally mismatched cells are selected; paired door halves collapse into
 * the lower cell (with `partner`) so one door item rebuilds both cells.
 */
export function buildExecutionTargets(
  analysis: BlueprintAnalysis,
  options: { readonly replaceMismatched?: boolean | undefined } = {},
): BuildTargetEntry[] {
  const selected = new Map<string, BuildTargetEntry>();
  for (const entry of analysis.missing) {
    selected.set(posKey(entry.expected), {
      expected: entry.expected,
      actual: firstTruthy(entry.actual, null),
      fromMismatched: false,
    });
  }
  if (options.replaceMismatched === true) {
    for (const entry of analysis.mismatched) {
      selected.set(posKey(entry.expected), {
        expected: entry.expected,
        actual: firstTruthy(entry.actual, null),
        fromMismatched: true,
      });
    }
  }
  const blockIndex = new Map<string, BlueprintBlock>();
  for (const block of analysis.blocks) blockIndex.set(posKey(block), block);
  for (const lower of analysis.blocks) {
    const upper = findDoorPartner(lower, blockIndex);
    if (!upper) continue;
    const lowerKey = posKey(lower);
    const upperKey = posKey(upper);
    const upperEntry = selected.get(upperKey);
    if (upperEntry) selected.delete(upperKey);
    if (upperEntry && !selected.has(lowerKey)) {
      const matchedLower = analysis.matched.find((entry) => posKey(entry.expected) === lowerKey);
      selected.set(lowerKey, {
        expected: lower,
        actual: firstTruthy(matchedLower?.actual, null),
        fromMismatched: true,
        pairRebuild: true,
      });
    }
    const lowerEntry = selected.get(lowerKey);
    if (lowerEntry) lowerEntry.partner = upper;
  }
  // Order bottom-to-top (y ascending); within each y layer, order by support-first
  // BFS wavefront so cells supported from below (y - 1) or horizontally adjacent to
  // already-matched blocks are placed before cantilevered/overhanging eaves.
  const entries = [...selected.values()];
  const solidKnown = new Set<string>();
  for (const block of analysis.blocks) {
    if (!isAirBlockName(block.name)) solidKnown.add(posKey(block));
  }
  const byY = new Map<number, BuildTargetEntry[]>();
  for (const entry of entries) {
    const layer = byY.get(entry.expected.y);
    if (layer) layer.push(entry);
    else byY.set(entry.expected.y, [entry]);
  }
  const ordered: BuildTargetEntry[] = [];
  const ys = [...byY.keys()].sort((a, b) => a - b);
  const minLayerY = ys[0] ?? 0;
  for (const y of ys) {
    const layer = byY.get(y) ?? [];
    const layerByKey = new Map<string, BuildTargetEntry>();
    for (const entry of layer) layerByKey.set(posKey(entry.expected), entry);
    const waveDepth = new Map<string, number>();
    const queue: BuildTargetEntry[] = [];
    for (const entry of layer) {
      const k = posKey(entry.expected);
      const belowKey = `${entry.expected.x},${y - 1},${entry.expected.z}`;
      const hasBelowSupport = y === minLayerY
        || isAirBlockName(entry.expected.name)
        || solidKnown.has(belowKey);
      const hasMatchedSideSupport = !hasBelowSupport && (
        (solidKnown.has(`${entry.expected.x - 1},${y},${entry.expected.z}`) && !layerByKey.has(`${entry.expected.x - 1},${y},${entry.expected.z}`))
        || (solidKnown.has(`${entry.expected.x + 1},${y},${entry.expected.z}`) && !layerByKey.has(`${entry.expected.x + 1},${y},${entry.expected.z}`))
        || (solidKnown.has(`${entry.expected.x},${y},${entry.expected.z - 1}`) && !layerByKey.has(`${entry.expected.x},${y},${entry.expected.z - 1}`))
        || (solidKnown.has(`${entry.expected.x},${y},${entry.expected.z + 1}`) && !layerByKey.has(`${entry.expected.x},${y},${entry.expected.z + 1}`))
      );
      if (hasBelowSupport || hasMatchedSideSupport) {
        waveDepth.set(k, 0);
        queue.push(entry);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const current = queue[head];
      head += 1;
      if (!current) continue;
      const depth = waveDepth.get(posKey(current.expected)) ?? 0;
      const neighbors = [
        `${current.expected.x - 1},${y},${current.expected.z}`,
        `${current.expected.x + 1},${y},${current.expected.z}`,
        `${current.expected.x},${y},${current.expected.z - 1}`,
        `${current.expected.x},${y},${current.expected.z + 1}`,
      ];
      for (const nk of neighbors) {
        if (waveDepth.has(nk)) continue;
        const neighbor = layerByKey.get(nk);
        if (!neighbor) continue;
        waveDepth.set(nk, depth + 1);
        queue.push(neighbor);
      }
    }
    layer.sort((a, b) => {
      const da = waveDepth.get(posKey(a.expected)) ?? Number.MAX_SAFE_INTEGER;
      const db = waveDepth.get(posKey(b.expected)) ?? Number.MAX_SAFE_INTEGER;
      return da - db || a.expected.z - b.expected.z || a.expected.x - b.expected.x;
    });
    ordered.push(...layer);
  }
  return ordered;
}

export interface ToolClearTarget {
  readonly pos: Vec3;
  readonly block: string;
  readonly tool: 'pickaxe';
}

export interface ToolPreflight {
  readonly ok: boolean;
  readonly requiredTools: string[];
  readonly missingTools: string[];
  readonly blocks: ToolClearTarget[];
}

/** Check tools needed to dig mismatched/clearable solid blocks. */
export function preflightTools(
  targetEntries: readonly BuildTargetEntry[],
  counts: unknown,
): ToolPreflight {
  const countRecord = isRecord(counts) ? counts : {};
  const clearTargets: ToolClearTarget[] = [];
  for (const entry of targetEntries) {
    if (!entry.actual) continue;
    const actualName = readField(entry.actual, 'name');
    if (isAirBlockName(actualName)) continue;
    const expectedName = entry.expected.name;
    const willDig = isAirBlockName(expectedName) || entry.fromMismatched;
    if (!willDig) continue;
    const tool = requiredToolFor(actualName);
    if (!tool) continue;
    clearTargets.push({
      pos: { x: entry.expected.x, y: entry.expected.y, z: entry.expected.z },
      block: scalarText(actualName),
      tool,
    });
  }
  const requiredTools = [...new Set(clearTargets.map((entry) => entry.tool))];
  const hasTool = (tool: string): boolean =>
    Object.entries(countRecord).some(([name, count]) =>
      Number(count) > 0 && name.endsWith(`_${tool}`));
  const missingTools = requiredTools.filter((tool) => !hasTool(tool));
  return {
    ok: missingTools.length === 0,
    requiredTools,
    missingTools,
    blocks: clearTargets.slice(0, 32),
  };
}

export interface FootprintBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly minY: number;
}

export interface BaseSupportPlan {
  readonly applicable: boolean;
  readonly checkWholeBase: boolean;
  readonly baseLayer: BlueprintBlock[];
  readonly supportPositions: Vec3[];
  readonly bounds: FootprintBounds | null;
  readonly perimeterLike: boolean;
}

/**
 * Decide whether a blueprint's ground-contact base requires support checks:
 * any floor-role structure checks its whole base; floorless single-layer
 * perimeters (fences/walls/planks) also check every base cell.
 */
export function planBaseSupport(
  blocks: readonly BlueprintBlock[],
  options: { readonly checkSupport?: boolean | undefined } = {},
): BaseSupportPlan {
  const solidPlanBlocks = blocks.filter((block) => !isAirBlockName(block.name));
  if (solidPlanBlocks.length < 4 || options.checkSupport === false) {
    return {
      applicable: false,
      checkWholeBase: false,
      baseLayer: [],
      supportPositions: [],
      bounds: null,
      perimeterLike: false,
    };
  }
  const minY = Math.min(...solidPlanBlocks.map((block) => block.y));
  const baseLayer = solidPlanBlocks.filter((block) => block.y === minY);
  const minX = Math.min(...baseLayer.map((block) => block.x));
  const maxX = Math.max(...baseLayer.map((block) => block.x));
  const minZ = Math.min(...baseLayer.map((block) => block.z));
  const maxZ = Math.max(...baseLayer.map((block) => block.z));
  const perimeterLike = baseLayer.length >= 4
    && maxX - minX >= 2
    && maxZ - minZ >= 2
    && baseLayer.every((block) =>
      block.x === minX || block.x === maxX || block.z === minZ || block.z === maxZ);
  const isFenceLike = baseLayer.some((block) =>
    /(?:fence|fence_gate|wall)$/.test(normalizeItemName(block.name)));
  const checkWholeBase = blocks.some((block) => block.role === 'floor');
  const applicable = checkWholeBase || perimeterLike || (isFenceLike && baseLayer.length >= 4);
  return {
    applicable,
    checkWholeBase,
    baseLayer,
    supportPositions: applicable
      ? baseLayer.map((block) => ({ x: block.x, y: block.y - 1, z: block.z }))
      : [],
    bounds: { minX, maxX, minZ, maxZ, minY },
    perimeterLike,
  };
}

export function findUnsupportedBasePositions(
  plan: BaseSupportPlan,
  actualBlocks: ReadonlyMap<string, unknown> | readonly unknown[] | null = [],
): Vec3[] {
  if (!plan.applicable) return [];
  const actual = buildActualMap(actualBlocks);
  // A base block is supported either vertically from below (y - 1) or horizontally
  // by an existing solid neighbor in the world (e.g. overhanging roof eaves or
  // cantilevered balconies attached to existing walls).
  const hasAnyWorldSupport = (baseBlock: Vec3): boolean => {
    if (isSolidSupportBlock(actual.get(posKey({ x: baseBlock.x, y: baseBlock.y - 1, z: baseBlock.z })))) {
      return true;
    }
    if (plan.checkWholeBase) return false;
    const horizontalNeighbors: readonly Vec3[] = [
      { x: baseBlock.x + 1, y: baseBlock.y, z: baseBlock.z },
      { x: baseBlock.x - 1, y: baseBlock.y, z: baseBlock.z },
      { x: baseBlock.x, y: baseBlock.y, z: baseBlock.z + 1 },
      { x: baseBlock.x, y: baseBlock.y, z: baseBlock.z - 1 },
    ];
    return horizontalNeighbors.some((neighbor) => isSolidSupportBlock(actual.get(posKey(neighbor))));
  };
  return plan.baseLayer
    .filter((block) => !hasAnyWorldSupport(block))
    .map((block) => ({ x: block.x, y: block.y - 1, z: block.z }));
}

/** Whether a player position is strictly inside the build's outer walls. */
export function isInsideEnclosureFootprint(
  position: unknown,
  bounds: FootprintBounds | null,
): boolean {
  if (!bounds) return false;
  const rawX = Number(readField(position, 'x'));
  const rawZ = Number(readField(position, 'z'));
  if (!Number.isFinite(rawX) || !Number.isFinite(rawZ)) return false;
  const x = Math.floor(rawX);
  const z = Math.floor(rawZ);
  return x > bounds.minX && x < bounds.maxX && z > bounds.minZ && z < bounds.maxZ;
}

/** Pure description of a generated blueprint for callers that only have data. */
export function blueprintMeta(blueprint: GeneratedBlueprint): BlueprintMeta {
  return {
    preset: blueprint.preset,
    name: blueprint.name,
    kind: blueprint.kind,
    protectionMargin: blueprint.protectionMargin,
    origin: blueprint.origin,
  };
}
