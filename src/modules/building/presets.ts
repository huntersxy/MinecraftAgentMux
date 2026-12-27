/**
 * Parametric, material-agnostic construction presets and the general
 * structural blueprint validator.
 *
 * All generators are pure: they return an absolute-coordinate blueprint
 * `{ name, kind, origin, bounds, protectionMargin, stations, blocks }` that
 * can be planned, validated, site-prepared and built by injected executors.
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  blockPathName,
  isAirBlockName,
  isBedBlockName,
  isContainerWithLid,
  isFallingBlockName,
  isHazardBlockName,
  isLightSourceBlockName,
  isLiquidBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isUnbreakableBlock,
  isWorkstationBlockName,
  normalizeItemName,
} from '../knowledge/index.ts';
import { clampInt, firstTruthy, isRecord, readField, scalarText } from './guards.ts';
import type { BlueprintBlock, BlockProperties, Vec3 } from './types.ts';

export interface StarterShelterDefaults {
  readonly width: number;
  readonly depth: number;
  readonly interiorHeight: number;
  readonly wall: string;
  readonly floor: string;
  readonly roof: string;
  readonly door: string;
  readonly bed: string;
  readonly torch: string;
  readonly includeStations: boolean;
  readonly facing: string;
}

export interface AnimalPenDefaults {
  readonly width: number;
  readonly depth: number;
  readonly fence: string;
  readonly gate: string;
  readonly torch: string;
  readonly facing: string;
}

export interface CropFarmDefaults {
  readonly radius: number;
  readonly fence: string;
  readonly gate: string;
  readonly torch: string;
  readonly fenced: boolean;
  readonly facing: string;
}

export interface WorkstationHubDefaults {
  readonly floor: string;
  readonly bed: string;
  readonly torch: string;
  readonly includeBed: boolean;
}

export interface BridgeDefaults {
  readonly length: number;
  readonly width: number;
  readonly deck: string;
  readonly railing: string;
  readonly torch: string;
  readonly direction: string;
  readonly includeRailing: boolean;
}

export interface StaircaseEntranceDefaults {
  readonly length: number;
  readonly wall: string;
  readonly roof: string;
  readonly torch: string;
  readonly direction: string;
}

export type BuildPresetDefaults =
  | StarterShelterDefaults
  | AnimalPenDefaults
  | CropFarmDefaults
  | WorkstationHubDefaults
  | BridgeDefaults
  | StaircaseEntranceDefaults;

export interface BuildPresetDefinition<Defaults extends BuildPresetDefaults = BuildPresetDefaults> {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly defaults: Defaults;
  readonly protectionMargin: number;
}

export interface ListedBuildPreset<Defaults extends BuildPresetDefaults = BuildPresetDefaults> {
  readonly id: string;
  readonly aliases: string[];
  readonly summary: string;
  readonly defaults: Defaults;
  readonly protectionMargin: number;
}

const PRESET_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  starter_shelter: 'starter_shelter',
  house: 'starter_shelter',
  shelter: 'starter_shelter',
  cabin: 'starter_shelter',
  animal_pen: 'animal_pen',
  ranch: 'animal_pen',
  pen: 'animal_pen',
  pasture: 'animal_pen',
  crop_farm: 'crop_farm',
  farm: 'crop_farm',
  workstation_hub: 'workstation_hub',
  camp: 'workstation_hub',
  hub: 'workstation_hub',
  bridge: 'bridge',
  staircase_entrance: 'staircase_entrance',
  mine_entrance: 'staircase_entrance',
});

export const BUILD_PRESETS: Readonly<{
  starter_shelter: BuildPresetDefinition<StarterShelterDefaults>;
  animal_pen: BuildPresetDefinition<AnimalPenDefaults>;
  crop_farm: BuildPresetDefinition<CropFarmDefaults>;
  workstation_hub: BuildPresetDefinition<WorkstationHubDefaults>;
  bridge: BuildPresetDefinition<BridgeDefaults>;
  staircase_entrance: BuildPresetDefinition<StaircaseEntranceDefaults>;
}> = Object.freeze({
  starter_shelter: {
    id: 'starter_shelter',
    aliases: ['house', 'shelter', 'cabin'],
    summary: 'Playable survival house (>= 5x5 outer, 3-block interior height) with solid floor, roof, doorway, torches, sleepable 2-block-clear bed, crafting table, furnace, and unobstructed chest.',
    defaults: { width: 7, depth: 7, interiorHeight: 3, wall: 'oak_planks', floor: 'cobblestone', roof: 'oak_planks', door: 'oak_door', bed: 'red_bed', torch: 'torch', includeStations: true, facing: 'south' },
    protectionMargin: 8,
  },
  animal_pen: {
    id: 'animal_pen',
    aliases: ['ranch', 'pen', 'pasture'],
    summary: 'Closed fenced enclosure with properly aligned fence gate (connected to adjacent fences) and corner torches.',
    defaults: { width: 7, depth: 7, fence: 'oak_fence', gate: 'oak_fence_gate', torch: 'torch', facing: 'south' },
    protectionMargin: 6,
  },
  crop_farm: {
    id: 'crop_farm',
    aliases: ['farm'],
    summary: 'Irrigated farmland plot with center water source, hydrated farmland, and optional perimeter fence + aligned gate + torches.',
    defaults: { radius: 3, fence: 'oak_fence', gate: 'oak_fence_gate', torch: 'torch', fenced: true, facing: 'south' },
    protectionMargin: 6,
  },
  workstation_hub: {
    id: 'workstation_hub',
    aliases: ['camp', 'hub'],
    summary: 'Compact organized utility hub (crafting table, furnace, unobstructed chest, bed with clearance, torches) registered in WorldMemory to prevent workstation spam.',
    defaults: { floor: 'cobblestone', bed: 'red_bed', torch: 'torch', includeBed: true },
    protectionMargin: 6,
  },
  bridge: {
    id: 'bridge',
    aliases: [],
    summary: 'Flat deck bridge with optional side railings and periodic torches in any cardinal direction.',
    defaults: { length: 10, width: 3, deck: 'oak_planks', railing: 'oak_fence', torch: 'torch', direction: 'north', includeRailing: true },
    protectionMargin: 3,
  },
  staircase_entrance: {
    id: 'staircase_entrance',
    aliases: ['mine_entrance'],
    summary: 'Covered safe 45-degree mine staircase entrance (never a 1x1 vertical shaft) with headroom and torches.',
    defaults: { length: 6, wall: 'cobblestone', roof: 'oak_planks', torch: 'torch', direction: 'north' },
    protectionMargin: 4,
  },
});

export function listBuildPresets(): ListedBuildPreset[] {
  const shelter = BUILD_PRESETS.starter_shelter;
  const pen = BUILD_PRESETS.animal_pen;
  const farm = BUILD_PRESETS.crop_farm;
  const hub = BUILD_PRESETS.workstation_hub;
  const bridge = BUILD_PRESETS.bridge;
  const stairs = BUILD_PRESETS.staircase_entrance;
  return [
    { id: shelter.id, aliases: [...shelter.aliases], summary: shelter.summary, defaults: { ...shelter.defaults }, protectionMargin: shelter.protectionMargin },
    { id: pen.id, aliases: [...pen.aliases], summary: pen.summary, defaults: { ...pen.defaults }, protectionMargin: pen.protectionMargin },
    { id: farm.id, aliases: [...farm.aliases], summary: farm.summary, defaults: { ...farm.defaults }, protectionMargin: farm.protectionMargin },
    { id: hub.id, aliases: [...hub.aliases], summary: hub.summary, defaults: { ...hub.defaults }, protectionMargin: hub.protectionMargin },
    { id: bridge.id, aliases: [...bridge.aliases], summary: bridge.summary, defaults: { ...bridge.defaults }, protectionMargin: bridge.protectionMargin },
    { id: stairs.id, aliases: [...stairs.aliases], summary: stairs.summary, defaults: { ...stairs.defaults }, protectionMargin: stairs.protectionMargin },
  ];
}

export function resolvePresetId(name: unknown): string | null {
  const key = scalarText(name).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return PRESET_ALIASES[key] ?? null;
}

/*
 * Materials that are valid full-cube blocks in Minecraft but are a poor or
 * unsafe choice for load-bearing/enclosing structural roles. This is a
 * material-property classification, not a per-preset or per-item special case.
 */
const LOOSE_OR_FRAGILE_STRUCTURAL_RE = /^(?:(?:coarse_|rooted_)?dirt|grass_block|podzol|mycelium|dirt_path|farmland|mud|muddy_mangrove_roots|mangrove_roots|clay|sand|red_sand|suspicious_sand|gravel|suspicious_gravel|soul_sand|soul_soil|snow|snow_block|powder_snow|ice|frosted_ice|packed_ice|blue_ice|(?:.+_)?leaves)$/;
const NON_FULL_CUBE_SUFFIX_RE = /(?:_door|_trapdoor|_fence|_fence_gate|_slab|_stairs|_wall|_button|_pressure_plate|_sign|_hanging_sign|_carpet|_pane|_bars|_sapling|_flower|_seed|_seeds|_coral|_banner|_head|_skull|_rail|_ladder|_chain|_rod|_candle)$/;

export const STRUCTURAL_ROLES: ReadonlySet<string> = Object.freeze(
  new Set(['wall', 'roof', 'floor', 'deck']),
);
const REQUIRED_STRUCTURAL_ROLE_REASONS: ReadonlySet<string> = Object.freeze(
  new Set(['empty_material', 'air', 'liquid']),
);

export interface StructuralMaterialAssessment {
  readonly material: string;
  readonly suitable: boolean;
  readonly reasons: string[];
}

/**
 * Classify a material for a structural role (wall/roof/floor/deck). `reasons`
 * is empty only for durable full-cube building blocks.
 */
export function assessStructuralMaterial(name: unknown): StructuralMaterialAssessment {
  const material = normalizeItemName(name);
  const reasons: string[] = [];
  if (!material) {
    reasons.push('empty_material');
  } else {
    if (isAirBlockName(material)) reasons.push('air');
    if (isLiquidBlockName(material)) reasons.push('liquid');
    if (isHazardBlockName(material, { includeTnt: true })) reasons.push('hazard');
    if (isFallingBlockName(material)) reasons.push('falling_block');
    if (isUnbreakableBlock(material)) reasons.push('unbreakable');
    if (isReplaceableBlock(material) || isSoftObstructionBlock(material)) reasons.push('not_solid');
    if (
      isOpenableBlock(material)
      || isLightSourceBlockName(material)
      || isBedBlockName(material)
      || isWorkstationBlockName(material)
      || isContainerWithLid(material)
    ) {
      reasons.push('not_structural');
    }
    const path = blockPathName(material);
    if (LOOSE_OR_FRAGILE_STRUCTURAL_RE.test(path)) reasons.push('loose_or_fragile');
    if (NON_FULL_CUBE_SUFFIX_RE.test(path)) reasons.push('not_full_cube');
  }
  return { material, suitable: reasons.length === 0, reasons };
}

export interface StructuralRoleMaterial {
  readonly role: string;
  readonly material: unknown;
}

export interface StructuralRoleCheckOptions {
  readonly allowUnsuitableMaterials?: unknown;
}

export interface StructuralRoleIssue {
  readonly role: string;
  readonly material: string | null;
  readonly reasons: string[];
  readonly allowed: boolean;
}

export function structuralRoleIssues(
  roleMaterials: readonly StructuralRoleMaterial[],
  opts: StructuralRoleCheckOptions = {},
): StructuralRoleIssue[] {
  const allow = opts.allowUnsuitableMaterials === true;
  const issues: StructuralRoleIssue[] = [];
  for (const { role, material } of roleMaterials) {
    const assessment = assessStructuralMaterial(material);
    if (assessment.suitable) continue;
    const hardBlocked = assessment.reasons.some((reason) => REQUIRED_STRUCTURAL_ROLE_REASONS.has(reason));
    if (allow && !hardBlocked) continue;
    issues.push({
      role,
      material: assessment.material ? assessment.material : null,
      reasons: assessment.reasons,
      allowed: allow && !hardBlocked,
    });
  }
  return issues;
}

function assertStructuralRoles(
  roleMaterials: readonly StructuralRoleMaterial[],
  opts: StructuralRoleCheckOptions = {},
): void {
  const issues = structuralRoleIssues(roleMaterials, opts);
  if (!issues.length) return;
  throw new AgentError(
    CODES.INVALID_ARGS,
    `Unsafe structural material: ${issues.map((issue) => `${issue.role}=${issue.material ?? '(empty)'} (${issue.reasons.join(', ')})`).join('; ')}. Use a durable full-cube structural block (planks, logs, cobblestone, stone bricks, bricks, terracotta, concrete, wool, glass), or explicitly pass allowUnsuitableMaterials:true to override.`,
    {
      reason: 'UNSUITABLE_STRUCTURAL_MATERIAL',
      issues,
      hint: 'Choose a durable material before building; no blocks were placed.',
    },
  );
}

function resolveOptionalMaterial(value: unknown, fallback: string): string | null {
  if (value === undefined) return fallback;
  if (value === false || value === null) return null;
  const text = scalarText(value).trim().toLowerCase();
  if (!text || ['none', 'off', 'false', 'disabled', 'air'].includes(text)) return null;
  const normalized = normalizeItemName(text);
  return normalized ? normalized : null;
}

interface ComponentIssue {
  readonly role: string;
  readonly material: string | null;
  readonly expected: string;
}

function componentIssues(
  role: string,
  material: string | null,
  predicate: (name: string) => boolean,
  expected: string,
): ComponentIssue | null {
  // Optional components (bed, torch, railing) use null for explicitly disabled.
  if (material === null) return null;
  if (material && predicate(material)) return null;
  return { role, material: material ? material : null, expected };
}

function assertComponents(issues: readonly (ComponentIssue | null)[]): void {
  const list = issues.filter((issue): issue is ComponentIssue => issue !== null);
  if (!list.length) return;
  throw new AgentError(
    CODES.INVALID_ARGS,
    `Invalid building component material: ${list.map((issue) => `${issue.role}=${issue.material ?? '(empty)'} must be ${issue.expected}`).join('; ')}`,
    { reason: 'INVALID_COMPONENT_MATERIAL', issues: list },
  );
}

function resolveRequiredDoor(value: unknown, fallback: string): string {
  const raw = value === undefined ? fallback : value;
  const material = normalizeItemName(raw === false || raw === null ? '' : raw);
  assertComponents([
    componentIssues('door', material, (name) => blockPathName(name).endsWith('_door'), 'an *_door block'),
  ]);
  return material;
}

function floorOrigin(origin: unknown = {}): Vec3 {
  const x = Math.floor(Number(readField(origin, 'x')));
  const y = Math.floor(Number(readField(origin, 'y')));
  const z = Math.floor(Number(readField(origin, 'z')));
  if (![x, y, z].every(Number.isFinite)) {
    throw new AgentError(CODES.INVALID_ARGS, 'Build preset requires finite origin {x, y, z}');
  }
  return { x, y, z };
}

function addBlock(
  map: Map<string, BlueprintBlock>,
  x: number,
  y: number,
  z: number,
  name: unknown,
  properties: BlockProperties = {},
  role: string | null = null,
): void {
  const normalized = normalizeItemName(name);
  if (!normalized) return;
  const block: BlueprintBlock = {
    x,
    y,
    z,
    name: normalized,
    ...(Object.keys(properties).length ? { properties } : {}),
    ...(role ? { role } : {}),
  };
  map.set(`${x},${y},${z}`, block);
}

export interface BlueprintBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface BlueprintStation {
  readonly name: string;
  readonly pos: Vec3;
}

export type BlueprintValidationSeverity = 'error' | 'warning';

export interface BlueprintValidationIssue {
  readonly severity: BlueprintValidationSeverity;
  readonly code: string;
  readonly message: string;
  readonly material?: string | undefined;
  readonly reasons?: readonly string[] | undefined;
  readonly count?: number | undefined;
  readonly pos?: Vec3 | undefined;
  readonly positions?: readonly Vec3[] | undefined;
}

export interface BlueprintValidation {
  readonly ok: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly issues: BlueprintValidationIssue[];
}

export interface GeneratedBlueprint {
  readonly preset: string;
  readonly kind: string;
  readonly name: string;
  readonly origin: Vec3;
  readonly bounds: BlueprintBounds;
  readonly protectionMargin: number;
  readonly stations: BlueprintStation[];
  readonly blocks: BlueprintBlock[];
  readonly validation: BlueprintValidation;
}

interface FinalizeBlueprintInput {
  readonly presetId: string;
  readonly name?: unknown;
  readonly origin: Vec3;
  readonly blocksMap: ReadonlyMap<string, BlueprintBlock>;
  readonly protectionMargin: number;
  readonly allowUnsuitableMaterials?: boolean;
}

function finalizeBlueprint({
  presetId,
  name,
  origin,
  blocksMap,
  protectionMargin,
  allowUnsuitableMaterials = false,
}: FinalizeBlueprintInput): GeneratedBlueprint {
  const blocks = [...blocksMap.values()];
  const solidBlocks = blocks.filter((block) => !isAirBlockName(block.name));
  const xs = solidBlocks.map((block) => block.x);
  const ys = solidBlocks.map((block) => block.y);
  const zs = solidBlocks.map((block) => block.z);
  const bounds: BlueprintBounds = solidBlocks.length
    ? {
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
      minZ: Math.min(...zs),
      maxZ: Math.max(...zs),
    }
    : {
      minX: origin.x,
      maxX: origin.x,
      minY: origin.y,
      maxY: origin.y,
      minZ: origin.z,
      maxZ: origin.z,
    };
  const stations: BlueprintStation[] = solidBlocks
    .filter((block) => isWorkstationBlockName(block.name))
    .map((block) => ({ name: block.name, pos: { x: block.x, y: block.y, z: block.z } }));
  const validation = validateBlueprint(blocks, { kind: presetId, allowUnsuitableMaterials });
  const candidateName = scalarText(name);
  const resolvedName = candidateName ? candidateName : `${presetId}_${origin.x}_${origin.z}`;
  return {
    preset: presetId,
    kind: presetId,
    name: resolvedName,
    origin,
    bounds,
    protectionMargin,
    stations,
    blocks,
    validation,
  };
}

export interface BuildPresetOptions {
  readonly origin?: unknown;
  readonly name?: unknown;
  readonly width?: unknown;
  readonly depth?: unknown;
  readonly height?: unknown;
  readonly interiorHeight?: unknown;
  readonly wall?: unknown;
  readonly floor?: unknown;
  readonly roof?: unknown;
  readonly roofStyle?: unknown;
  readonly roofStairs?: unknown;
  readonly roofSlab?: unknown;
  readonly plinth?: unknown;
  readonly pillar?: unknown;
  readonly window?: unknown;
  readonly overhang?: unknown;
  readonly material?: unknown;
  readonly door?: unknown;
  readonly bed?: unknown;
  readonly torch?: unknown;
  readonly includeStations?: unknown;
  readonly includeBed?: unknown;
  readonly includeTorches?: unknown;
  readonly facing?: unknown;
  readonly fence?: unknown;
  readonly gate?: unknown;
  readonly radius?: unknown;
  readonly fenced?: unknown;
  readonly length?: unknown;
  readonly deck?: unknown;
  readonly railing?: unknown;
  readonly direction?: unknown;
  readonly includeRailing?: unknown;
  readonly protectionMargin?: unknown;
  readonly allowUnsuitableMaterials?: unknown;
  readonly [key: string]: unknown;
}

function resolveFacing(value: unknown, fallback: string): string {
  const facing = scalarText(firstTruthy(value, '')).toLowerCase();
  return ['north', 'south', 'east', 'west'].includes(facing) ? facing : fallback;
}

interface DirectionDelta {
  readonly dx: number;
  readonly dz: number;
}

const DIRECTION_DELTAS: Readonly<Record<string, DirectionDelta>> = Object.freeze({
  north: { dx: 0, dz: -1 },
  south: { dx: 0, dz: 1 },
  east: { dx: 1, dz: 0 },
  west: { dx: -1, dz: 0 },
});
const NORTH_DELTA: DirectionDelta = { dx: 0, dz: -1 };

function resolveDirection(value: unknown, fallback: string): DirectionDelta {
  const key = scalarText(firstTruthy(value, fallback)).toLowerCase();
  return DIRECTION_DELTAS[key] ?? NORTH_DELTA;
}

function resolveProtectionMargin(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  return Number(value);
}

function buildStarterShelter(origin: Vec3, opts: BuildPresetOptions): GeneratedBlueprint {
  const defaults = BUILD_PRESETS.starter_shelter.defaults;
  const width = clampInt(opts.width, 5, 19, defaults.width);
  const depth = clampInt(opts.depth, 5, 19, defaults.depth);
  const interiorHeight = clampInt(
    opts.interiorHeight ?? (opts.height ? Number(opts.height) - 2 : undefined),
    3,
    8,
    defaults.interiorHeight,
  );
  const wall = normalizeItemName(firstTruthy(opts.wall, opts.material, defaults.wall));
  const floor = normalizeItemName(firstTruthy(opts.floor, opts.material, defaults.floor));
  const roof = normalizeItemName(firstTruthy(opts.roof, wall, defaults.roof));
  const roofStyleRaw = scalarText(firstTruthy(opts.roofStyle, 'flat')).trim().toLowerCase();
  const roofStyle = roofStyleRaw === 'gable' || roofStyleRaw === 'pitched' ? 'gable' : 'flat';
  const plinth = opts.plinth !== undefined ? resolveOptionalMaterial(opts.plinth, floor) : null;
  const pillar = opts.pillar !== undefined ? resolveOptionalMaterial(opts.pillar, wall) : null;
  const windowOpt = opts.window;
  const windowBlock = windowOpt === true
    ? 'air'
    : windowOpt === false || windowOpt === undefined || windowOpt === null
      ? null
      : normalizeItemName(windowOpt) || 'air';
  const roofStairs = roofStyle === 'gable'
    ? normalizeItemName(firstTruthy(opts.roofStairs, wall.replace(/_planks$/, '_stairs'), 'oak_stairs'))
    : null;
  const roofSlab = roofStyle === 'gable'
    ? resolveOptionalMaterial(opts.roofSlab, wall.replace(/_planks$/, '_slab'))
    : null;
  const overhang = roofStyle === 'gable' && opts.overhang !== false ? 1 : 0;
  assertStructuralRoles([
    { role: 'wall', material: wall },
    { role: 'floor', material: floor },
    { role: 'roof', material: roof },
    ...(plinth !== null ? [{ role: 'wall', material: plinth }] : []),
    ...(pillar !== null ? [{ role: 'wall', material: pillar }] : []),
  ], opts);
  const door = resolveRequiredDoor(opts.door, defaults.door);
  // A bed or torches may be disabled explicitly; never silently fall back to
  // the default item when the caller asked to omit it.
  const bed = opts.includeBed === false ? null : resolveOptionalMaterial(opts.bed, defaults.bed);
  const torch = opts.includeTorches === false ? null : resolveOptionalMaterial(opts.torch, defaults.torch);
  assertComponents([
    componentIssues('bed', bed, (material) => isBedBlockName(material), 'a *_bed block'),
    componentIssues('torch', torch, (material) => isLightSourceBlockName(material), 'a light-source block such as torch or lantern'),
    ...(roofStairs !== null
      ? [componentIssues('roofStairs', roofStairs, (material) => blockPathName(material).endsWith('_stairs'), 'an *_stairs block')]
      : []),
    ...(roofSlab !== null
      ? [componentIssues('roofSlab', roofSlab, (material) => blockPathName(material).endsWith('_slab'), 'an *_slab block')]
      : []),
  ]);
  const includeStations = opts.includeStations !== false;
  const facing = resolveFacing(opts.facing, defaults.facing);

  const blocks = new Map<string, BlueprintBlock>();
  const x0 = origin.x;
  const y0 = origin.y;
  const z0 = origin.z;
  const x1 = x0 + width - 1;
  const z1 = z0 + depth - 1;
  const roofY = y0 + interiorHeight + 1;

  // 1) Solid floor + walls (with optional stone plinth & vertical corner pillars) + clear interior air
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      addBlock(blocks, x, y0, z, floor, {}, 'floor');
      if (roofStyle === 'flat') {
        addBlock(blocks, x, roofY, z, roof, {}, 'roof');
      }
      const isEdge = x === x0 || x === x1 || z === z0 || z === z1;
      const isCorner = (x === x0 || x === x1) && (z === z0 || z === z1);
      for (let dy = 1; dy <= interiorHeight; dy++) {
        if (isEdge) {
          if (isCorner && pillar !== null) {
            const pillarProps: BlockProperties = /(?:_log|_wood|_stem|_hyphae)$/.test(blockPathName(pillar))
              ? { axis: 'y' }
              : {};
            addBlock(blocks, x, y0 + dy, z, pillar, pillarProps, 'wall');
          } else if (dy === 1 && plinth !== null) {
            addBlock(blocks, x, y0 + dy, z, plinth, {}, 'wall');
          } else {
            addBlock(blocks, x, y0 + dy, z, wall, {}, 'wall');
          }
        } else {
          addBlock(blocks, x, y0 + dy, z, 'air', {}, 'interior_air');
        }
      }
    }
  }

  // 1b) Optional overhanging pitched A-frame gable roof (sloping along the axis perpendicular to doorway)
  if (roofStyle === 'gable' && roofStairs !== null) {
    const ridgeAlongZ = facing === 'north' || facing === 'south';
    if (ridgeAlongZ) {
      const halfSpan = Math.floor((width - 1) / 2);
      const midLeft = x0 + halfSpan;
      const midRight = x1 - halfSpan;
      // Optional lower eave overhang outside east/west walls at y = roofY - 1
      if (overhang > 0) {
        for (let z = z0 - overhang; z <= z1 + overhang; z++) {
          addBlock(blocks, x0 - 1, roofY - 1, z, roofStairs, { facing: 'east', half: 'bottom' }, 'roof_slope');
          addBlock(blocks, x1 + 1, roofY - 1, z, roofStairs, { facing: 'west', half: 'bottom' }, 'roof_slope');
        }
      }
      for (let step = 0; step <= halfSpan; step++) {
        const y = roofY + step;
        const lx = x0 + step;
        const rx = x1 - step;
        // Fill front/back gable wall triangles underneath this slope tier
        for (let gx = lx + 1; gx <= rx - 1; gx++) {
          addBlock(blocks, gx, y, z0, wall, {}, 'wall');
          addBlock(blocks, gx, y, z1, wall, {}, 'wall');
        }
        for (let z = z0 - overhang; z <= z1 + overhang; z++) {
          if (lx < rx) {
            addBlock(blocks, lx, y, z, roofStairs, { facing: 'east', half: 'bottom' }, 'roof_slope');
            addBlock(blocks, rx, y, z, roofStairs, { facing: 'west', half: 'bottom' }, 'roof_slope');
          } else {
            // Odd-width peak: solid ridge plank topped with optional slab cap (or ridge slab)
            addBlock(blocks, lx, y, z, roof, {}, 'roof');
            if (roofSlab !== null) {
              addBlock(blocks, lx, y + 1, z, roofSlab, { type: 'bottom' }, 'roof_slope');
            }
          }
        }
      }
      // Even-width peak cap
      if (midLeft < midRight && roofSlab !== null) {
        const capY = roofY + halfSpan + 1;
        for (let z = z0 - overhang; z <= z1 + overhang; z++) {
          addBlock(blocks, midLeft, capY, z, roofSlab, { type: 'bottom' }, 'roof_slope');
          addBlock(blocks, midRight, capY, z, roofSlab, { type: 'bottom' }, 'roof_slope');
        }
      }
    } else {
      const halfSpan = Math.floor((depth - 1) / 2);
      const midLow = z0 + halfSpan;
      const midHigh = z1 - halfSpan;
      if (overhang > 0) {
        for (let x = x0 - overhang; x <= x1 + overhang; x++) {
          addBlock(blocks, x, roofY - 1, z0 - 1, roofStairs, { facing: 'south', half: 'bottom' }, 'roof_slope');
          addBlock(blocks, x, roofY - 1, z1 + 1, roofStairs, { facing: 'north', half: 'bottom' }, 'roof_slope');
        }
      }
      for (let step = 0; step <= halfSpan; step++) {
        const y = roofY + step;
        const lz = z0 + step;
        const rz = z1 - step;
        for (let gz = lz + 1; gz <= rz - 1; gz++) {
          addBlock(blocks, x0, y, gz, wall, {}, 'wall');
          addBlock(blocks, x1, y, gz, wall, {}, 'wall');
        }
        for (let x = x0 - overhang; x <= x1 + overhang; x++) {
          if (lz < rz) {
            addBlock(blocks, x, y, lz, roofStairs, { facing: 'south', half: 'bottom' }, 'roof_slope');
            addBlock(blocks, x, y, rz, roofStairs, { facing: 'north', half: 'bottom' }, 'roof_slope');
          } else {
            addBlock(blocks, x, y, lz, roof, {}, 'roof');
            if (roofSlab !== null) {
              addBlock(blocks, x, y + 1, lz, roofSlab, { type: 'bottom' }, 'roof_slope');
            }
          }
        }
      }
      if (midLow < midHigh && roofSlab !== null) {
        const capY = roofY + halfSpan + 1;
        for (let x = x0 - overhang; x <= x1 + overhang; x++) {
          addBlock(blocks, x, capY, midLow, roofSlab, { type: 'bottom' }, 'roof_slope');
          addBlock(blocks, x, capY, midHigh, roofSlab, { type: 'bottom' }, 'roof_slope');
        }
      }
    }
  }

  // 2) Doorway (two blocks tall) centered on the chosen facing wall
  const midX = Math.floor((x0 + x1) / 2);
  const midZ = Math.floor((z0 + z1) / 2);
  let doorPos = { x: midX, z: z1 };
  if (facing === 'north') doorPos = { x: midX, z: z0 };
  else if (facing === 'east') doorPos = { x: x1, z: midZ };
  else if (facing === 'west') doorPos = { x: x0, z: midZ };

  // A door item occupies both halves of the doorway.
  addBlock(blocks, doorPos.x, y0 + 1, doorPos.z, door, { facing, half: 'lower' }, 'door');
  addBlock(blocks, doorPos.x, y0 + 2, doorPos.z, door, { facing, half: 'upper' }, 'door');

  // 2b) Optional symmetric 1x1 windows on the 3 non-door walls at y0 + 2
  if (windowBlock !== null) {
    const windowCells: readonly Vec3[] = [
      { x: x0, y: y0 + 2, z: midZ },
      { x: x1, y: y0 + 2, z: midZ },
      { x: midX, y: y0 + 2, z: z0 },
      { x: midX, y: y0 + 2, z: z1 },
    ];
    for (const cell of windowCells) {
      if (cell.x === doorPos.x && cell.z === doorPos.z) continue;
      addBlock(blocks, cell.x, cell.y, cell.z, windowBlock, {}, windowBlock === 'air' ? 'window_air' : 'window');
    }
  }

  // 3) Interior torches (away from doorway, inside walls at y0 + 2)
  if (torch) {
    addBlock(blocks, x0 + 1, y0 + 2, z0 + 1, torch, {}, 'torch');
    if (width >= 6 && depth >= 6) {
      addBlock(blocks, x1 - 1, y0 + 2, z1 - 1, torch, {}, 'torch');
    }
  }

  // 4) Functional layout: bed with clearance, adjacent walkable tile and
  //    stations with open air above the chest lid.
  const backZ = facing === 'north' ? z1 - 1 : z0 + 1;
  const bedFootX = x0 + 1;
  const bedHeadX = x0 + 2;
  if (bed) {
    addBlock(blocks, bedFootX, y0 + 1, backZ, bed, { facing: 'east', part: 'foot' }, 'bed');
    addBlock(blocks, bedHeadX, y0 + 1, backZ, bed, { facing: 'east', part: 'head' }, 'bed');
  }

  if (includeStations) {
    const stationX = x1 - 1;
    addBlock(blocks, stationX, y0 + 1, backZ, 'crafting_table', {}, 'station');
    if (depth >= 6) {
      const sideZ = facing === 'north' ? backZ - 1 : backZ + 1;
      addBlock(blocks, stationX, y0 + 1, sideZ, 'furnace', {}, 'station');
      const chestZ = facing === 'north' ? sideZ - 1 : sideZ + 1;
      if (chestZ > z0 && chestZ < z1) {
        addBlock(blocks, stationX, y0 + 1, chestZ, 'chest', {}, 'station');
        addBlock(blocks, stationX, y0 + 2, chestZ, 'air', {}, 'interior_air');
      }
    } else if (width >= 6) {
      addBlock(blocks, stationX - 1, y0 + 1, backZ, 'furnace', {}, 'station');
    }
  }

  return finalizeBlueprint({
    presetId: 'starter_shelter',
    name: opts.name,
    origin,
    blocksMap: blocks,
    protectionMargin: resolveProtectionMargin(
      opts.protectionMargin,
      BUILD_PRESETS.starter_shelter.protectionMargin,
    ),
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildAnimalPen(origin: Vec3, opts: BuildPresetOptions): GeneratedBlueprint {
  const defaults = BUILD_PRESETS.animal_pen.defaults;
  const width = clampInt(opts.width, 5, 25, defaults.width);
  const depth = clampInt(opts.depth, 5, 25, defaults.depth);
  const fence = normalizeItemName(firstTruthy(opts.fence, defaults.fence));
  const gate = normalizeItemName(firstTruthy(opts.gate, defaults.gate));
  const torch = opts.includeTorches === false
    ? null
    : resolveOptionalMaterial(opts.torch, defaults.torch);
  assertComponents([
    componentIssues('fence', fence, (material) => blockPathName(material).endsWith('_fence'), 'an *_fence block'),
    componentIssues('gate', gate, (material) => blockPathName(material).endsWith('_fence_gate'), 'an *_fence_gate block'),
    componentIssues('torch', torch, (material) => isLightSourceBlockName(material), 'a light-source block such as torch or lantern'),
  ]);
  const facing = resolveFacing(opts.facing, defaults.facing);

  const blocks = new Map<string, BlueprintBlock>();
  const x0 = origin.x;
  const y0 = origin.y;
  const z0 = origin.z;
  const x1 = x0 + width - 1;
  const z1 = z0 + depth - 1;
  const midX = Math.floor((x0 + x1) / 2);
  const midZ = Math.floor((z0 + z1) / 2);

  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      const isEdge = x === x0 || x === x1 || z === z0 || z === z1;
      if (!isEdge) continue;
      addBlock(blocks, x, y0, z, fence, {}, 'fence');
    }
  }

  // Gate facing is perpendicular to the wall edge so it connects to both
  // adjacent fences.
  let gatePos = { x: midX, z: z1, facing: 'south' };
  if (facing === 'north') gatePos = { x: midX, z: z0, facing: 'north' };
  else if (facing === 'east') gatePos = { x: x1, z: midZ, facing: 'east' };
  else if (facing === 'west') gatePos = { x: x0, z: midZ, facing: 'west' };
  addBlock(blocks, gatePos.x, y0, gatePos.z, gate, { facing: gatePos.facing, open: 'false' }, 'gate');

  if (torch) {
    addBlock(blocks, x0, y0 + 1, z0, torch, {}, 'torch');
    addBlock(blocks, x1, y0 + 1, z0, torch, {}, 'torch');
    addBlock(blocks, x0, y0 + 1, z1, torch, {}, 'torch');
    addBlock(blocks, x1, y0 + 1, z1, torch, {}, 'torch');
  }

  return finalizeBlueprint({
    presetId: 'animal_pen',
    name: opts.name,
    origin,
    blocksMap: blocks,
    protectionMargin: resolveProtectionMargin(
      opts.protectionMargin,
      BUILD_PRESETS.animal_pen.protectionMargin,
    ),
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildCropFarm(origin: Vec3, opts: BuildPresetOptions): GeneratedBlueprint {
  const defaults = BUILD_PRESETS.crop_farm.defaults;
  const radius = clampInt(opts.radius, 2, 4, defaults.radius);
  const fence = normalizeItemName(firstTruthy(opts.fence, defaults.fence));
  const gate = normalizeItemName(firstTruthy(opts.gate, defaults.gate));
  const fenced = opts.fenced !== false;
  const torch = opts.includeTorches === false
    ? null
    : resolveOptionalMaterial(opts.torch, defaults.torch);
  assertComponents([
    ...(fenced ? [
      componentIssues('fence', fence, (material) => blockPathName(material).endsWith('_fence'), 'an *_fence block'),
      componentIssues('gate', gate, (material) => blockPathName(material).endsWith('_fence_gate'), 'an *_fence_gate block'),
    ] : []),
    componentIssues('torch', torch, (material) => isLightSourceBlockName(material), 'a light-source block such as torch or lantern'),
  ]);
  const facing = resolveFacing(opts.facing, defaults.facing);

  const blocks = new Map<string, BlueprintBlock>();
  const cx = origin.x;
  const y0 = origin.y;
  const cz = origin.z;

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      if (dx === 0 && dz === 0) {
        addBlock(blocks, cx, y0, cz, 'water', {}, 'water');
      } else {
        addBlock(blocks, cx + dx, y0, cz + dz, 'farmland', {}, 'farmland');
      }
    }
  }

  if (fenced) {
    const fr = radius + 1;
    const x0 = cx - fr;
    const x1 = cx + fr;
    const z0 = cz - fr;
    const z1 = cz + fr;
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        if (x !== x0 && x !== x1 && z !== z0 && z !== z1) continue;
        addBlock(blocks, x, y0 + 1, z, fence, {}, 'fence');
      }
    }
    let gatePos = { x: cx, z: z1, facing: 'south' };
    if (facing === 'north') gatePos = { x: cx, z: z0, facing: 'north' };
    else if (facing === 'east') gatePos = { x: x1, z: cz, facing: 'east' };
    else if (facing === 'west') gatePos = { x: x0, z: cz, facing: 'west' };
    addBlock(blocks, gatePos.x, y0 + 1, gatePos.z, gate, { facing: gatePos.facing, open: 'false' }, 'gate');
    if (torch) {
      addBlock(blocks, x0, y0 + 2, z0, torch, {}, 'torch');
      addBlock(blocks, x1, y0 + 2, z0, torch, {}, 'torch');
      addBlock(blocks, x0, y0 + 2, z1, torch, {}, 'torch');
      addBlock(blocks, x1, y0 + 2, z1, torch, {}, 'torch');
    }
  }

  return finalizeBlueprint({
    presetId: 'crop_farm',
    name: opts.name,
    origin,
    blocksMap: blocks,
    protectionMargin: resolveProtectionMargin(
      opts.protectionMargin,
      BUILD_PRESETS.crop_farm.protectionMargin,
    ),
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildWorkstationHub(origin: Vec3, opts: BuildPresetOptions): GeneratedBlueprint {
  const defaults = BUILD_PRESETS.workstation_hub.defaults;
  const floor = normalizeItemName(firstTruthy(opts.floor, defaults.floor));
  assertStructuralRoles([{ role: 'floor', material: floor }], opts);
  const includeBed = opts.includeBed !== false && opts.bed !== false && opts.bed !== null;
  const bed = includeBed ? resolveOptionalMaterial(opts.bed, defaults.bed) : null;
  const torch = opts.includeTorches === false
    ? null
    : resolveOptionalMaterial(opts.torch, defaults.torch);
  assertComponents([
    componentIssues('bed', bed, (material) => isBedBlockName(material), 'a *_bed block'),
    componentIssues('torch', torch, (material) => isLightSourceBlockName(material), 'a light-source block such as torch or lantern'),
  ]);

  const blocks = new Map<string, BlueprintBlock>();
  const x0 = origin.x;
  const y0 = origin.y;
  const z0 = origin.z;

  // 5x5 solid pad
  for (let dx = 0; dx < 5; dx++) {
    for (let dz = 0; dz < 5; dz++) {
      addBlock(blocks, x0 + dx, y0, z0 + dz, floor, {}, 'floor');
      addBlock(blocks, x0 + dx, y0 + 1, z0 + dz, 'air', {}, 'interior_air');
      addBlock(blocks, x0 + dx, y0 + 2, z0 + dz, 'air', {}, 'interior_air');
    }
  }
  addBlock(blocks, x0 + 1, y0 + 1, z0 + 1, 'crafting_table', {}, 'station');
  addBlock(blocks, x0 + 2, y0 + 1, z0 + 1, 'furnace', {}, 'station');
  addBlock(blocks, x0 + 3, y0 + 1, z0 + 1, 'chest', {}, 'station');
  addBlock(blocks, x0 + 3, y0 + 2, z0 + 1, 'air', {}, 'interior_air');
  if (bed) {
    addBlock(blocks, x0 + 1, y0 + 1, z0 + 3, bed, { facing: 'east', part: 'foot' }, 'bed');
    addBlock(blocks, x0 + 2, y0 + 1, z0 + 3, bed, { facing: 'east', part: 'head' }, 'bed');
  }
  if (torch) {
    addBlock(blocks, x0, y0 + 1, z0, torch, {}, 'torch');
    addBlock(blocks, x0 + 4, y0 + 1, z0 + 4, torch, {}, 'torch');
  }

  return finalizeBlueprint({
    presetId: 'workstation_hub',
    name: opts.name,
    origin,
    blocksMap: blocks,
    protectionMargin: resolveProtectionMargin(
      opts.protectionMargin,
      BUILD_PRESETS.workstation_hub.protectionMargin,
    ),
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildBridge(origin: Vec3, opts: BuildPresetOptions): GeneratedBlueprint {
  const defaults = BUILD_PRESETS.bridge.defaults;
  const length = clampInt(opts.length, 3, 64, defaults.length);
  const width = clampInt(opts.width, 1, 7, defaults.width);
  const deck = normalizeItemName(firstTruthy(opts.deck, opts.material, defaults.deck));
  const railing = normalizeItemName(firstTruthy(opts.railing, defaults.railing));
  const torch = opts.includeTorches === false
    ? null
    : resolveOptionalMaterial(opts.torch, defaults.torch);
  const includeRailing = opts.includeRailing !== false && width >= 3;
  assertStructuralRoles([{ role: 'deck', material: deck }], opts);
  assertComponents([
    componentIssues('railing', railing, (material) => blockPathName(material).endsWith('_fence'), 'an *_fence block'),
    componentIssues('torch', torch, (material) => isLightSourceBlockName(material), 'a light-source block such as torch or lantern'),
  ]);
  const direction = resolveDirection(opts.direction, defaults.direction);
  const sideX = -direction.dz;
  const sideZ = direction.dx;
  const halfWidth = Math.floor(width / 2);

  const blocks = new Map<string, BlueprintBlock>();
  for (let index = 0; index < length; index++) {
    for (let w = 0; w < width; w++) {
      const x = origin.x + direction.dx * index + sideX * (w - halfWidth);
      const z = origin.z + direction.dz * index + sideZ * (w - halfWidth);
      addBlock(blocks, x, origin.y, z, deck, {}, 'deck');
      if (includeRailing && (w === 0 || w === width - 1)) {
        addBlock(blocks, x, origin.y + 1, z, railing, {}, 'railing');
        if (torch && index % 5 === 0) addBlock(blocks, x, origin.y + 2, z, torch, {}, 'torch');
      }
    }
  }

  return finalizeBlueprint({
    presetId: 'bridge',
    name: opts.name,
    origin,
    blocksMap: blocks,
    protectionMargin: resolveProtectionMargin(
      opts.protectionMargin,
      BUILD_PRESETS.bridge.protectionMargin,
    ),
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildStaircaseEntrance(origin: Vec3, opts: BuildPresetOptions): GeneratedBlueprint {
  const defaults = BUILD_PRESETS.staircase_entrance.defaults;
  const length = clampInt(opts.length, 4, 24, defaults.length);
  const wall = normalizeItemName(firstTruthy(opts.wall, opts.material, defaults.wall));
  const roof = normalizeItemName(firstTruthy(opts.roof, wall, defaults.roof));
  const torch = opts.includeTorches === false
    ? null
    : resolveOptionalMaterial(opts.torch, defaults.torch);
  assertStructuralRoles([
    { role: 'wall', material: wall },
    { role: 'roof', material: roof },
  ], opts);
  assertComponents([
    componentIssues('torch', torch, (material) => isLightSourceBlockName(material), 'a light-source block such as torch or lantern'),
  ]);
  const direction = resolveDirection(opts.direction, defaults.direction);
  const sideX = -direction.dz;
  const sideZ = direction.dx;

  const blocks = new Map<string, BlueprintBlock>();
  for (let step = 0; step < length; step++) {
    const cx = origin.x + direction.dx * step;
    const cy = origin.y - step;
    const cz = origin.z + direction.dz * step;
    // Solid floor step + 3-block air headroom + roof cap + side walls
    addBlock(blocks, cx, cy - 1, cz, wall, {}, 'floor');
    addBlock(blocks, cx, cy, cz, 'air', {}, 'interior_air');
    addBlock(blocks, cx, cy + 1, cz, 'air', {}, 'interior_air');
    addBlock(blocks, cx, cy + 2, cz, 'air', {}, 'interior_air');
    addBlock(blocks, cx, cy + 3, cz, roof, {}, 'roof');
    for (const side of [-1, 1]) {
      for (const dy of [0, 1, 2]) {
        addBlock(blocks, cx + sideX * side, cy + dy, cz + sideZ * side, wall, {}, 'wall');
      }
    }
    if (torch && step % 4 === 1) {
      addBlock(blocks, cx, cy + 2, cz, torch, {}, 'torch');
    }
  }

  return finalizeBlueprint({
    presetId: 'staircase_entrance',
    name: opts.name,
    origin,
    blocksMap: blocks,
    protectionMargin: resolveProtectionMargin(
      opts.protectionMargin,
      BUILD_PRESETS.staircase_entrance.protectionMargin,
    ),
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

/** Generate a parametric blueprint from a preset name and options. */
export function generateBuildPreset(
  presetName: unknown,
  options: BuildPresetOptions = {},
): GeneratedBlueprint {
  const presetId = resolvePresetId(presetName);
  if (!presetId) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      `Unknown build preset "${scalarText(presetName)}". Supported: ${Object.keys(BUILD_PRESETS).join(', ')}`,
    );
  }
  const rawOptions: BuildPresetOptions = isRecord(options) ? options : {};
  const origin = floorOrigin(firstTruthy(rawOptions.origin, rawOptions));
  switch (presetId) {
    case 'starter_shelter':
      return buildStarterShelter(origin, rawOptions);
    case 'animal_pen':
      return buildAnimalPen(origin, rawOptions);
    case 'crop_farm':
      return buildCropFarm(origin, rawOptions);
    case 'workstation_hub':
      return buildWorkstationHub(origin, rawOptions);
    case 'bridge':
      return buildBridge(origin, rawOptions);
    case 'staircase_entrance':
      return buildStaircaseEntrance(origin, rawOptions);
    default:
      throw new AgentError(CODES.INVALID_ARGS, `Unsupported build preset "${scalarText(presetName)}"`);
  }
}

export interface ValidateBlueprintOptions {
  readonly kind?: unknown;
  readonly allowUnsuitableMaterials?: unknown;
}

interface ValidationBlock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly role?: unknown;
  readonly properties?: unknown;
}

function validationProperties(block: ValidationBlock): Record<string, unknown> {
  return isRecord(block.properties) ? block.properties : {};
}

function isSolidInPlan(block: ValidationBlock | null): boolean {
  if (!block) return false;
  return !isAirBlockName(block.name)
    && !isLightSourceBlockName(block.name)
    && !isOpenableBlock(block.name);
}

function validationFunctionalBlock(name: string): boolean {
  return isOpenableBlock(name)
    || isLightSourceBlockName(name)
    || isBedBlockName(name)
    || isWorkstationBlockName(name)
    || isContainerWithLid(name);
}

/** General structural blueprint validator, for presets and custom blueprints. */
export function validateBlueprint(
  blocks: readonly unknown[] | null = [],
  options: ValidateBlueprintOptions = {},
): BlueprintValidation {
  const kind = options.kind === undefined ? null : options.kind;
  const allowUnsuitableMaterials = options.allowUnsuitableMaterials === true;
  const issues: BlueprintValidationIssue[] = [];
  const byPos = new Map<string, ValidationBlock>();
  for (const candidate of blocks ?? []) {
    if (!candidate) continue;
    const x = Math.floor(Number(readField(candidate, 'x')));
    const y = Math.floor(Number(readField(candidate, 'y')));
    const z = Math.floor(Number(readField(candidate, 'z')));
    if (![x, y, z].every(Number.isFinite)) continue;
    const name = normalizeItemName(
      firstTruthy(
        readField(candidate, 'name'),
        readField(candidate, 'type'),
        readField(candidate, 'block'),
        '',
      ),
    );
    const role = readField(candidate, 'role');
    const properties = readField(candidate, 'properties');
    byPos.set(`${x},${y},${z}`, {
      x,
      y,
      z,
      name,
      ...(role ? { role } : {}),
      ...(properties !== undefined ? { properties } : {}),
    });
  }
  const at = (x: number, y: number, z: number): ValidationBlock | null =>
    byPos.get(`${x},${y},${z}`) ?? null;

  let hasLight = false;
  const solidEntries = [...byPos.values()].filter((block) => !isAirBlockName(block.name));
  const blockingReasons: ReadonlySet<string> = new Set([
    'liquid',
    'hazard',
    'falling_block',
    'unbreakable',
    'not_solid',
    'loose_or_fragile',
  ]);

  // 0) Structural material suitability. Blocks with a non-structural role and
  // functional blocks are exempt; an explicit allow downgrades to a warning.
  const unsafeMaterials = new Map<string, {
    material: string;
    reasons: string[];
    count: number;
    pos: Vec3;
    positions: Vec3[];
  }>();
  for (const block of solidEntries) {
    if (block.role && (typeof block.role !== 'string' || !STRUCTURAL_ROLES.has(block.role))) continue;
    if (validationFunctionalBlock(block.name)) continue;
    const assessment = assessStructuralMaterial(block.name);
    if (!assessment.reasons.some((reason) => blockingReasons.has(reason))) continue;
    const existing = unsafeMaterials.get(assessment.material);
    const entry = existing ?? {
      material: assessment.material,
      reasons: assessment.reasons,
      count: 0,
      pos: { x: block.x, y: block.y, z: block.z },
      positions: [],
    };
    entry.count++;
    if (entry.positions.length < 16) entry.positions.push({ x: block.x, y: block.y, z: block.z });
    unsafeMaterials.set(assessment.material, entry);
  }
  for (const entry of unsafeMaterials.values()) {
    const allowed = allowUnsuitableMaterials;
    issues.push({
      severity: allowed ? 'warning' : 'error',
      code: allowed ? 'UNSUITABLE_STRUCTURAL_MATERIAL_ALLOWED' : 'UNSUITABLE_STRUCTURAL_MATERIAL',
      material: entry.material,
      reasons: entry.reasons,
      count: entry.count,
      pos: entry.pos,
      positions: entry.positions,
      message: `${entry.count} structural block(s) use ${entry.material} (${entry.reasons.join(', ')}), which is not a durable structural material for walls/roofs/floors`,
    });
  }

  for (const block of solidEntries) {
    if (isLightSourceBlockName(block.name)) hasLight = true;

    // 1) Lid container check: solid block directly above chest/shulker blocks opening.
    if (isContainerWithLid(block.name)) {
      const above = at(block.x, block.y + 1, block.z);
      if (above && isSolidInPlan(above)) {
        issues.push({
          severity: 'error',
          code: 'CHEST_BLOCKED_ABOVE',
          pos: { x: block.x, y: block.y, z: block.z },
          message: `${block.name} at (${block.x},${block.y},${block.z}) is blocked above by ${above.name} and cannot open`,
        });
      }
    }

    // 2) Bed playability: two blocks of headroom and one walkable adjacent tile.
    if (isBedBlockName(block.name)) {
      const above1 = at(block.x, block.y + 1, block.z);
      const above2 = at(block.x, block.y + 2, block.z);
      if (isSolidInPlan(above1) || isSolidInPlan(above2)) {
        issues.push({
          severity: 'error',
          code: 'BED_NO_HEADROOM',
          pos: { x: block.x, y: block.y, z: block.z },
          message: `Bed at (${block.x},${block.y},${block.z}) lacks 2-block headroom above; player cannot sleep or respawn safely`,
        });
      }
      const adjacent = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const;
      const hasWalkableSide = adjacent.some(([dx, dz]) => {
        const feet = at(block.x + dx, block.y, block.z + dz);
        const head = at(block.x + dx, block.y + 1, block.z + dz);
        return (!feet || isAirBlockName(feet.name)) && (!head || isAirBlockName(head.name));
      });
      if (!hasWalkableSide) {
        issues.push({
          severity: 'error',
          code: 'BED_NO_STANDING_SPACE',
          pos: { x: block.x, y: block.y, z: block.z },
          message: `Bed at (${block.x},${block.y},${block.z}) has no open adjacent standing tile`,
        });
      }
    }

    // 3) Fence gate facing must be perpendicular to an adjacent fence wall.
    if (block.name.endsWith('_fence_gate')) {
      const facing = scalarText(firstTruthy(validationProperties(block)['facing'], '')).toLowerCase();
      const hasNS = Boolean(at(block.x, block.y, block.z - 1)?.name.includes('fence'))
        || Boolean(at(block.x, block.y, block.z + 1)?.name.includes('fence'));
      const hasEW = Boolean(at(block.x - 1, block.y, block.z)?.name.includes('fence'))
        || Boolean(at(block.x + 1, block.y, block.z)?.name.includes('fence'));
      if (facing) {
        if (hasEW && !hasNS && (facing === 'east' || facing === 'west')) {
          issues.push({
            severity: 'error',
            code: 'GATE_MISALIGNED',
            pos: { x: block.x, y: block.y, z: block.z },
            message: `Fence gate at (${block.x},${block.y},${block.z}) faces ${facing}, which is parallel to the east-west fence wall (should face north or south to connect)`,
          });
        } else if (hasNS && !hasEW && (facing === 'north' || facing === 'south')) {
          issues.push({
            severity: 'error',
            code: 'GATE_MISALIGNED',
            pos: { x: block.x, y: block.y, z: block.z },
            message: `Fence gate at (${block.x},${block.y},${block.z}) faces ${facing}, which is parallel to the north-south fence wall (should face east or west to connect)`,
          });
        }
      }
    }
  }

  // 4) Enclosed shelter checks: height span and interior lighting.
  if (solidEntries.length >= 16) {
    const ys = solidEntries.map((block) => block.y);
    const heightSpan = Math.max(...ys) - Math.min(...ys) + 1;
    const hasDoor = solidEntries.some((block) => block.name.endsWith('_door'));
    const hasBed = solidEntries.some((block) => isBedBlockName(block.name));
    if ((kind === 'starter_shelter' || (hasDoor && hasBed)) && heightSpan < 5) {
      issues.push({
        severity: 'warning',
        code: 'INTERIOR_TOO_LOW',
        message: `Enclosed shelter height span is only ${heightSpan} blocks (recommend >= 5 outer / >= 3 interior headroom for bed & door)`,
      });
    }
    if ((kind === 'starter_shelter' || hasDoor || hasBed) && !hasLight) {
      issues.push({
        severity: 'warning',
        code: 'NO_LIGHT_SOURCE',
        message: 'Enclosed shelter has no torch/lantern; hostile mobs can spawn inside at night',
      });
    }
  }

  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  return {
    ok: errors.length === 0,
    errorCount: errors.length,
    warningCount: warnings.length,
    issues,
  };
}

export interface BuildHelpAction {
  readonly action: string;
  readonly aliases?: readonly string[] | undefined;
  readonly description: string;
}

export interface BuildHelpPreset {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly summary: string;
}

export interface BuildHelpData {
  readonly ok: true;
  readonly action: 'help';
  readonly summary: string;
  readonly actions: BuildHelpAction[];
  readonly guidance: string[];
  readonly presets: BuildHelpPreset[];
  readonly examples: Readonly<Record<string, unknown>>[];
}

const BUILD_HELP_SUMMARY = 'Plan, validate, prepare, build, verify or repair parametric presets and custom blueprints. Start with action="presets" to inspect available presets and action="plan" for a read-only site check.';

const BUILD_HELP_GUIDANCE: readonly string[] = Object.freeze([
  'For a preset, pass action plus preset and origin, plus top-level overrides such as width, depth, height, interiorHeight, facing, wall, floor, roof, door, bed, torch. Omit origin to build near the bot.',
  'Structural roles (wall/floor/roof/deck) require durable full-cube blocks; dirt, sand, gravel, leaves, snow, ice and other loose/fragile blocks are rejected unless allowUnsuitableMaterials=true is explicitly passed. A shelter door cannot be disabled; bed/torch can be disabled with false/null/air or includeBed/includeTorches:false.',
  'For a custom structure, pass blueprint or blocks using block names plus absolute coordinates, or coordinates relative to origin.',
  'execute defaults to rememberStructure=true so ONLY a fully verified structure is registered as protected in WorldMemory; incomplete builds return status="incomplete" with gaps by role and are never remembered as a finished shelter. Missing materials/tools are rejected before placing any block. Use strictValidation=true before real builds.',
]);

const BUILD_HELP_EXAMPLES: readonly Readonly<Record<string, unknown>>[] = Object.freeze([
  Object.freeze({ action: 'presets' }),
  Object.freeze({ action: 'plan', preset: 'starter_shelter', width: 5, depth: 5, wall: 'spruce_planks', floor: 'cobblestone', facing: 'west', strictValidation: true }),
  Object.freeze({ action: 'execute', preset: 'animal_pen', origin: { x: 10, y: 64, z: -4 }, strictValidation: true }),
]);

/** Structured help text and examples preserved from the legacy build command. */
export function buildHelp(): BuildHelpData {
  return {
    ok: true,
    action: 'help',
    summary: BUILD_HELP_SUMMARY,
    actions: [
      { action: 'help', description: 'Show this build command reference.' },
      { action: 'presets', aliases: ['list_presets'], description: 'List parametric presets with aliases, defaults and protection margins.' },
      { action: 'plan', aliases: ['verify', 'inspect'], description: 'Read-only blueprint generation and structural validation against the current world. Supply preset (plus optional origin and overrides) or blueprint/blocks.' },
      { action: 'prepare_site', aliases: ['level', 'flatten'], description: 'Clear and level the building footprint before construction.' },
      { action: 'execute', aliases: ['build', 'repair'], description: 'Prepare and place the blueprint block by block with read-back verification; repair also replaces mismatched blocks. Use strictValidation=true to refuse structurally invalid blueprints first.' },
    ],
    guidance: [...BUILD_HELP_GUIDANCE],
    presets: listBuildPresets().map(({ id, aliases, summary }) => ({ id, aliases, summary })),
    examples: BUILD_HELP_EXAMPLES.map((example) => ({ ...example })),
  };
}
