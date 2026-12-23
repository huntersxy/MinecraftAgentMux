/**
 * Parametric, material-agnostic construction presets and general structural
 * blueprint validator.
 *
 * Every preset generates an absolute-coordinate blueprint `{ name, kind, origin,
 * bounds, protectionMargin, stations, blocks }` that can be inspected, validated,
 * site-prepared, built, and verified by `StructureBuilder`.
 *
 * `validateBlueprint()` runs on BOTH preset and custom AI-authored blueprints to
 * catch common real-world playability bugs before a single block is placed:
 *   - Beds with < 2 blocks of headroom or no adjacent walkable standing space
 *   - Chests/shulker boxes blocked by a solid block directly above the lid
 *   - Fence gates whose facing does not connect to adjacent fence walls
 *   - Enclosed rooms with interior height < 3 or no interior lighting
 */
import { AgentError, CODES } from '../errors.js';
import { clampInt } from '../util.js';
import { normalizeItemName } from '../smelting-data.js';
import {
  isAirBlockName,
  isBedBlockName,
  blockPathName,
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
} from '../block-taxonomy.js';

const PRESET_ALIASES = Object.freeze({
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

export const BUILD_PRESETS = Object.freeze({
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

export function listBuildPresets() {
  return Object.values(BUILD_PRESETS).map((p) => ({
    id: p.id,
    aliases: [...p.aliases],
    summary: p.summary,
    defaults: { ...p.defaults },
    protectionMargin: p.protectionMargin,
  }));
}

export function resolvePresetId(name) {
  const key = String(name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return PRESET_ALIASES[key] || null;
}

// Materials that are valid full-cube blocks in Minecraft but are a poor or
// unsafe choice for load-bearing/enclosing structural roles. This is a
// material-property classification (loose soil, sand/gravel, foliage, snow/ice),
// not a per-preset or per-item special case: it applies to every structural
// role in every preset via assessStructuralMaterial().
const LOOSE_OR_FRAGILE_STRUCTURAL_RE = /^(?:(?:coarse_|rooted_)?dirt|grass_block|podzol|mycelium|dirt_path|farmland|mud|muddy_mangrove_roots|mangrove_roots|clay|sand|red_sand|suspicious_sand|gravel|suspicious_gravel|soul_sand|soul_soil|snow|snow_block|powder_snow|ice|frosted_ice|packed_ice|blue_ice|(?:.+_)?leaves)$/;
const NON_FULL_CUBE_SUFFIX_RE = /(?:_door|_trapdoor|_fence|_fence_gate|_slab|_stairs|_wall|_button|_pressure_plate|_sign|_hanging_sign|_carpet|_pane|_bars|_sapling|_flower|_seed|_seeds|_coral|_banner|_head|_skull|_rail|_ladder|_chain|_rod|_candle)$/;
export const STRUCTURAL_ROLES = Object.freeze(new Set(['wall', 'roof', 'floor', 'deck']));
const REQUIRED_STRUCTURAL_ROLE_REASONS = Object.freeze(new Set(['empty_material', 'air', 'liquid']));

/**
 * Classify a material for a structural role (wall/roof/floor/deck). Returns
 * `{ material, suitable, reasons }` where `reasons` is empty for durable
 * full-cube building blocks. Shared by presets, blueprint validation and
 * execute preflight so dirt/sand/foliage/doors are never silently accepted as
 * walls or roofs unless the caller explicitly opts in.
 */
export function assessStructuralMaterial(name) {
  const material = normalizeItemName(name);
  const reasons = [];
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

function structuralRoleIssues(roleMaterials, opts = {}) {
  const allow = opts.allowUnsuitableMaterials === true;
  const issues = [];
  for (const { role, material } of roleMaterials) {
    const assessment = assessStructuralMaterial(material);
    if (assessment.suitable) continue;
    const hardBlocked = assessment.reasons.some((reason) => REQUIRED_STRUCTURAL_ROLE_REASONS.has(reason));
    if (allow && !hardBlocked) continue;
    issues.push({
      role,
      material: assessment.material || null,
      reasons: assessment.reasons,
      allowed: allow && !hardBlocked,
    });
  }
  return issues;
}

function assertStructuralRoles(roleMaterials, opts = {}) {
  const issues = structuralRoleIssues(roleMaterials, opts);
  if (!issues.length) return;
  throw new AgentError(
    CODES.INVALID_ARGS,
    `Unsafe structural material: ${issues.map((i) => `${i.role}=${i.material || '(empty)'} (${i.reasons.join(', ')})`).join('; ')}. Use a durable full-cube structural block (planks, logs, cobblestone, stone bricks, bricks, terracotta, concrete, wool, glass), or explicitly pass allowUnsuitableMaterials:true to override.`,
    {
      reason: 'UNSUITABLE_STRUCTURAL_MATERIAL',
      issues,
      hint: 'Choose a durable material before building; no blocks were placed.',
    },
  );
}

function resolveOptionalMaterial(value, fallback) {
  if (value === undefined) return fallback;
  if (value === false || value === null) return null;
  const text = String(value).trim().toLowerCase();
  if (!text || ['none', 'off', 'false', 'disabled', 'air'].includes(text)) return null;
  return normalizeItemName(text) || null;
}

function componentIssues(role, material, predicate, expected) {
  // Optional components (bed, torch, railing) use null for "explicitly disabled".
  if (material === null) return null;
  if (material && predicate(material)) return null;
  return { role, material: material || null, expected };
}

function assertComponents(issues) {
  const list = issues.filter(Boolean);
  if (!list.length) return;
  throw new AgentError(
    CODES.INVALID_ARGS,
    `Invalid building component material: ${list.map((i) => `${i.role}=${i.material || '(empty)'} must be ${i.expected}`).join('; ')}`,
    { reason: 'INVALID_COMPONENT_MATERIAL', issues: list },
  );
}

function resolveRequiredDoor(value, fallback) {
  const raw = value === undefined ? fallback : value;
  const material = normalizeItemName(raw === false || raw === null ? '' : raw);
  assertComponents([componentIssues('door', material, (m) => /_door$/.test(blockPathName(m)), 'an *_door block')]);
  return material;
}

function floorOrigin(origin = {}) {
  const x = Math.floor(Number(origin.x));
  const y = Math.floor(Number(origin.y));
  const z = Math.floor(Number(origin.z));
  if (![x, y, z].every(Number.isFinite)) {
    throw new AgentError(CODES.INVALID_ARGS, 'Build preset requires finite origin {x, y, z}');
  }
  return { x, y, z };
}

function addBlock(map, x, y, z, name, properties = {}, role = null) {
  const norm = normalizeItemName(name);
  if (!norm) return;
  map.set(`${x},${y},${z}`, {
    x, y, z, name: norm,
    ...(Object.keys(properties).length ? { properties } : {}),
    ...(role ? { role } : {}),
  });
}

function finalizeBlueprint({ presetId, name, origin, blocksMap, protectionMargin, allowUnsuitableMaterials = false }) {
  const blocks = [...blocksMap.values()];
  const solidBlocks = blocks.filter((b) => !isAirBlockName(b.name));
  const xs = solidBlocks.map((b) => b.x);
  const ys = solidBlocks.map((b) => b.y);
  const zs = solidBlocks.map((b) => b.z);
  const bounds = solidBlocks.length ? {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
    minZ: Math.min(...zs),
    maxZ: Math.max(...zs),
  } : { minX: origin.x, maxX: origin.x, minY: origin.y, maxY: origin.y, minZ: origin.z, maxZ: origin.z };

  const stations = solidBlocks
    .filter((b) => isWorkstationBlockName(b.name))
    .map((b) => ({ name: b.name, pos: { x: b.x, y: b.y, z: b.z } }));

  const validation = validateBlueprint(blocks, { kind: presetId, allowUnsuitableMaterials });
  return {
    preset: presetId,
    kind: presetId,
    name: name || `${presetId}_${origin.x}_${origin.z}`,
    origin,
    bounds,
    protectionMargin,
    stations,
    blocks,
    validation,
  };
}

function buildStarterShelter(origin, opts = {}) {
  const d = BUILD_PRESETS.starter_shelter.defaults;
  // Minimum 5x5 outer (3x3 interior) and interiorHeight >= 3 so bed + door + standing work cleanly
  const width = clampInt(opts.width, 5, 19, d.width);
  const depth = clampInt(opts.depth, 5, 19, d.depth);
  const interiorHeight = clampInt(opts.interiorHeight ?? (opts.height ? Number(opts.height) - 2 : undefined), 3, 8, d.interiorHeight);
  const wall = normalizeItemName(opts.wall || opts.material || d.wall);
  const floor = normalizeItemName(opts.floor || opts.material || d.floor);
  const roof = normalizeItemName(opts.roof || wall || d.roof);
  assertStructuralRoles([
    { role: 'wall', material: wall },
    { role: 'floor', material: floor },
    { role: 'roof', material: roof },
  ], opts);
  const door = resolveRequiredDoor(opts.door, d.door);
  // A bed or torches may be disabled explicitly (false/null/'air' or
  // includeBed/includeTorches:false); never silently fall back to the default
  // item when the caller asked to omit it.
  const bed = opts.includeBed === false ? null : resolveOptionalMaterial(opts.bed, d.bed);
  const torch = opts.includeTorches === false ? null : resolveOptionalMaterial(opts.torch, d.torch);
  assertComponents([
    componentIssues('bed', bed, (m) => isBedBlockName(m), 'a *_bed block'),
    componentIssues('torch', torch, (m) => isLightSourceBlockName(m), 'a light-source block such as torch or lantern'),
  ]);
  const includeStations = opts.includeStations !== false;
  const facing = ['north', 'south', 'east', 'west'].includes(String(opts.facing || '').toLowerCase())
    ? String(opts.facing).toLowerCase()
    : d.facing;

  const blocks = new Map();
  const x0 = origin.x;
  const y0 = origin.y; // floor level
  const z0 = origin.z;
  const x1 = x0 + width - 1;
  const z1 = z0 + depth - 1;
  const roofY = y0 + interiorHeight + 1;

  // 1) Solid floor + clear interior air + roof
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      addBlock(blocks, x, y0, z, floor, {}, 'floor');
      addBlock(blocks, x, roofY, z, roof, {}, 'roof');
      const isEdge = x === x0 || x === x1 || z === z0 || z === z1;
      for (let dy = 1; dy <= interiorHeight; dy++) {
        if (isEdge) {
          addBlock(blocks, x, y0 + dy, z, wall, {}, 'wall');
        } else {
          addBlock(blocks, x, y0 + dy, z, 'air', {}, 'interior_air');
        }
      }
    }
  }

  // 2) Doorway (2 blocks tall) centered on the chosen facing wall
  const midX = Math.floor((x0 + x1) / 2);
  const midZ = Math.floor((z0 + z1) / 2);
  let doorPos = { x: midX, z: z1 };
  if (facing === 'north') doorPos = { x: midX, z: z0 };
  else if (facing === 'east') doorPos = { x: x1, z: midZ };
  else if (facing === 'west') doorPos = { x: x0, z: midZ };

  // A door item occupies both halves of the doorway. Both cells are part of
  // the blueprint so completion verification checks the full door; the
  // material count still divides paired door cells by two.
  addBlock(blocks, doorPos.x, y0 + 1, doorPos.z, door, { facing, half: 'lower' }, 'door');
  addBlock(blocks, doorPos.x, y0 + 2, doorPos.z, door, { facing, half: 'upper' }, 'door');

  // 3) Interior torches (away from doorway, inside walls at y0 + 2)
  if (torch) {
    addBlock(blocks, x0 + 1, y0 + 2, z0 + 1, torch, {}, 'torch');
    if (width >= 6 && depth >= 6) {
      addBlock(blocks, x1 - 1, y0 + 2, z1 - 1, torch, {}, 'torch');
    }
  }

  // 4) Functional layout: bed with 2-block clearance + adjacent walkable standing tile,
  //    plus crafting_table, furnace, and chest with open air above.
  //    Place along the back wall opposite the door when facing south/north, or east/west.
  const backZ = facing === 'north' ? z1 - 1 : z0 + 1;
  const bedFootX = x0 + 1;
  const bedHeadX = x0 + 2;
  // Place bed (head at x0+2, foot at x0+1; both have y0+2 and y0+3 air, and z = backZ +/- 1 is open walkable floor)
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
        addBlock(blocks, stationX, y0 + 2, chestZ, 'air', {}, 'interior_air'); // guaranteed lid clearance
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
    protectionMargin: opts.protectionMargin ?? BUILD_PRESETS.starter_shelter.protectionMargin,
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildAnimalPen(origin, opts = {}) {
  const d = BUILD_PRESETS.animal_pen.defaults;
  const width = clampInt(opts.width, 5, 25, d.width);
  const depth = clampInt(opts.depth, 5, 25, d.depth);
  const fence = normalizeItemName(opts.fence || d.fence);
  const gate = normalizeItemName(opts.gate || d.gate);
  const torch = opts.includeTorches === false ? null : resolveOptionalMaterial(opts.torch, d.torch);
  assertComponents([
    componentIssues('fence', fence, (m) => /_fence$/.test(blockPathName(m)), 'an *_fence block'),
    componentIssues('gate', gate, (m) => /_fence_gate$/.test(blockPathName(m)), 'an *_fence_gate block'),
    componentIssues('torch', torch, (m) => isLightSourceBlockName(m), 'a light-source block such as torch or lantern'),
  ]);
  const facing = ['north', 'south', 'east', 'west'].includes(String(opts.facing || '').toLowerCase())
    ? String(opts.facing).toLowerCase()
    : d.facing;

  const blocks = new Map();
  const x0 = origin.x;
  const y0 = origin.y; // fence placement level (ground is y0 - 1)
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

  // Gate facing MUST be perpendicular to the wall edge so it connects to both adjacent fences:
  // - On north/south walls (running east-west), gate faces north or south.
  // - On east/west walls (running north-south), gate faces east or west.
  let gatePos = { x: midX, z: z1, facing: 'south' };
  if (facing === 'north') gatePos = { x: midX, z: z0, facing: 'north' };
  else if (facing === 'east') gatePos = { x: x1, z: midZ, facing: 'east' };
  else if (facing === 'west') gatePos = { x: x0, z: midZ, facing: 'west' };
  addBlock(blocks, gatePos.x, y0, gatePos.z, gate, { facing: gatePos.facing, open: 'false' }, 'gate');

  // Corner torches on top of the 4 corner fence posts for safe lighting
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
    protectionMargin: opts.protectionMargin ?? BUILD_PRESETS.animal_pen.protectionMargin,
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildCropFarm(origin, opts = {}) {
  const d = BUILD_PRESETS.crop_farm.defaults;
  const radius = clampInt(opts.radius, 2, 4, d.radius); // 1 water block hydrates up to 4 blocks in every direction
  const fence = normalizeItemName(opts.fence || d.fence);
  const gate = normalizeItemName(opts.gate || d.gate);
  const fenced = opts.fenced !== false;
  const torch = opts.includeTorches === false ? null : resolveOptionalMaterial(opts.torch, d.torch);
  assertComponents([
    ...(fenced ? [
      componentIssues('fence', fence, (m) => /_fence$/.test(blockPathName(m)), 'an *_fence block'),
      componentIssues('gate', gate, (m) => /_fence_gate$/.test(blockPathName(m)), 'an *_fence_gate block'),
    ] : []),
    componentIssues('torch', torch, (m) => isLightSourceBlockName(m), 'a light-source block such as torch or lantern'),
  ]);
  const facing = ['north', 'south', 'east', 'west'].includes(String(opts.facing || '').toLowerCase())
    ? String(opts.facing).toLowerCase()
    : d.facing;

  const blocks = new Map();
  const cx = origin.x;
  const y0 = origin.y; // soil level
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
    protectionMargin: opts.protectionMargin ?? BUILD_PRESETS.crop_farm.protectionMargin,
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildWorkstationHub(origin, opts = {}) {
  const d = BUILD_PRESETS.workstation_hub.defaults;
  const floor = normalizeItemName(opts.floor || d.floor);
  assertStructuralRoles([{ role: 'floor', material: floor }], opts);
  const includeBed = opts.includeBed !== false && opts.bed !== false && opts.bed !== null;
  const bed = includeBed ? resolveOptionalMaterial(opts.bed, d.bed) : null;
  const torch = opts.includeTorches === false ? null : resolveOptionalMaterial(opts.torch, d.torch);
  assertComponents([
    componentIssues('bed', bed, (m) => isBedBlockName(m), 'a *_bed block'),
    componentIssues('torch', torch, (m) => isLightSourceBlockName(m), 'a light-source block such as torch or lantern'),
  ]);

  const blocks = new Map();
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
    protectionMargin: opts.protectionMargin ?? BUILD_PRESETS.workstation_hub.protectionMargin,
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildBridge(origin, opts = {}) {
  const d = BUILD_PRESETS.bridge.defaults;
  const length = clampInt(opts.length, 3, 64, d.length);
  const width = clampInt(opts.width, 1, 7, d.width);
  const deck = normalizeItemName(opts.deck || opts.material || d.deck);
  const railing = normalizeItemName(opts.railing || d.railing);
  const torch = opts.includeTorches === false ? null : resolveOptionalMaterial(opts.torch, d.torch);
  const includeRailing = opts.includeRailing !== false && width >= 3;
  assertStructuralRoles([{ role: 'deck', material: deck }], opts);
  assertComponents([
    componentIssues('railing', railing, (m) => /_fence$/.test(blockPathName(m)), 'an *_fence block'),
    componentIssues('torch', torch, (m) => isLightSourceBlockName(m), 'a light-source block such as torch or lantern'),
  ]);
  const dirMap = { north: { dx: 0, dz: -1 }, south: { dx: 0, dz: 1 }, east: { dx: 1, dz: 0 }, west: { dx: -1, dz: 0 } };
  const dir = dirMap[String(opts.direction || d.direction).toLowerCase()] || dirMap.north;
  const sideX = -dir.dz;
  const sideZ = dir.dx;
  const halfW = Math.floor(width / 2);

  const blocks = new Map();
  for (let i = 0; i < length; i++) {
    for (let w = 0; w < width; w++) {
      const x = origin.x + dir.dx * i + sideX * (w - halfW);
      const z = origin.z + dir.dz * i + sideZ * (w - halfW);
      addBlock(blocks, x, origin.y, z, deck, {}, 'deck');
      if (includeRailing && (w === 0 || w === width - 1)) {
        addBlock(blocks, x, origin.y + 1, z, railing, {}, 'railing');
        if (torch && i % 5 === 0) addBlock(blocks, x, origin.y + 2, z, torch, {}, 'torch');
      }
    }
  }

  return finalizeBlueprint({
    presetId: 'bridge',
    name: opts.name,
    origin,
    blocksMap: blocks,
    protectionMargin: opts.protectionMargin ?? BUILD_PRESETS.bridge.protectionMargin,
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

function buildStaircaseEntrance(origin, opts = {}) {
  const d = BUILD_PRESETS.staircase_entrance.defaults;
  const length = clampInt(opts.length, 4, 24, d.length);
  const wall = normalizeItemName(opts.wall || opts.material || d.wall);
  const roof = normalizeItemName(opts.roof || wall || d.roof);
  const torch = opts.includeTorches === false ? null : resolveOptionalMaterial(opts.torch, d.torch);
  assertStructuralRoles([
    { role: 'wall', material: wall },
    { role: 'roof', material: roof },
  ], opts);
  assertComponents([
    componentIssues('torch', torch, (m) => isLightSourceBlockName(m), 'a light-source block such as torch or lantern'),
  ]);
  const dirMap = { north: { dx: 0, dz: -1 }, south: { dx: 0, dz: 1 }, east: { dx: 1, dz: 0 }, west: { dx: -1, dz: 0 } };
  const dir = dirMap[String(opts.direction || d.direction).toLowerCase()] || dirMap.north;
  const sideX = -dir.dz;
  const sideZ = dir.dx;

  const blocks = new Map();
  for (let step = 0; step < length; step++) {
    const cx = origin.x + dir.dx * step;
    const cy = origin.y - step;
    const cz = origin.z + dir.dz * step;
    // Solid floor step + 3-block air headroom + roof cap + side walls
    addBlock(blocks, cx, cy - 1, cz, wall, {}, 'floor');
    addBlock(blocks, cx, cy, cz, 'air', {}, 'interior_air');
    addBlock(blocks, cx, cy + 1, cz, 'air', {}, 'interior_air');
    addBlock(blocks, cx, cy + 2, cz, 'air', {}, 'interior_air');
    addBlock(blocks, cx, cy + 3, cz, roof, {}, 'roof');
    for (const s of [-1, 1]) {
      for (const dy of [0, 1, 2]) {
        addBlock(blocks, cx + sideX * s, cy + dy, cz + sideZ * s, wall, {}, 'wall');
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
    protectionMargin: opts.protectionMargin ?? BUILD_PRESETS.staircase_entrance.protectionMargin,
    allowUnsuitableMaterials: opts.allowUnsuitableMaterials === true,
  });
}

/**
 * Generate a parametric blueprint from a preset name and options.
 */
export function generateBuildPreset(presetName, options = {}) {
  const presetId = resolvePresetId(presetName);
  if (!presetId) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      `Unknown build preset "${presetName}". Supported: ${Object.keys(BUILD_PRESETS).join(', ')}`,
    );
  }
  const origin = floorOrigin(options.origin || options);
  switch (presetId) {
    case 'starter_shelter': return buildStarterShelter(origin, options);
    case 'animal_pen': return buildAnimalPen(origin, options);
    case 'crop_farm': return buildCropFarm(origin, options);
    case 'workstation_hub': return buildWorkstationHub(origin, options);
    case 'bridge': return buildBridge(origin, options);
    case 'staircase_entrance': return buildStaircaseEntrance(origin, options);
    default:
      throw new AgentError(CODES.INVALID_ARGS, `Unsupported build preset "${presetName}"`);
  }
}

/**
 * General structural blueprint validator.
 * Works on both preset and custom AI-authored blueprints.
 */
export function validateBlueprint(blocks = [], { kind = null, allowUnsuitableMaterials = false } = {}) {
  const issues = [];
  const byPos = new Map();
  for (const b of blocks || []) {
    if (!b) continue;
    const x = Math.floor(Number(b.x));
    const y = Math.floor(Number(b.y));
    const z = Math.floor(Number(b.z));
    if (![x, y, z].every(Number.isFinite)) continue;
    byPos.set(`${x},${y},${z}`, { ...b, x, y, z, name: normalizeItemName(b.name || b.type || b.block || '') });
  }
  const at = (x, y, z) => byPos.get(`${x},${y},${z}`) || null;
  const isSolidInPlan = (b) => b && !isAirBlockName(b.name) && !isLightSourceBlockName(b.name) && !isOpenableBlock(b.name);

  let hasLight = false;
  const solidEntries = [...byPos.values()].filter((b) => !isAirBlockName(b.name));
  const functionalBlock = (b) => isOpenableBlock(b.name)
    || isLightSourceBlockName(b.name)
    || isBedBlockName(b.name)
    || isWorkstationBlockName(b.name)
    || isContainerWithLid(b.name);
  const blockingReasons = new Set(['liquid', 'hazard', 'falling_block', 'unbreakable', 'not_solid', 'loose_or_fragile']);

  // 0) Structural material suitability: dirt/sand/gravel/foliage/snow/ice (and
  // similar loose or fragile blocks) must never silently act as enclosure
  // walls/roofs/floors. Blocks tagged with a non-structural role (farmland,
  // water, fences, stations, ...) and functional blocks are exempt. An explicit
  // allowUnsuitableMaterials:true downgrades this to a visible warning.
  const unsafeMaterials = new Map();
  for (const b of solidEntries) {
    if (b.role && !STRUCTURAL_ROLES.has(b.role)) continue;
    if (functionalBlock(b)) continue;
    const assessment = assessStructuralMaterial(b.name);
    if (!assessment.reasons.some((reason) => blockingReasons.has(reason))) continue;
    const entry = unsafeMaterials.get(assessment.material) || {
      material: assessment.material,
      reasons: assessment.reasons,
      count: 0,
      pos: { x: b.x, y: b.y, z: b.z },
      positions: [],
    };
    entry.count++;
    if (entry.positions.length < 16) entry.positions.push({ x: b.x, y: b.y, z: b.z });
    unsafeMaterials.set(assessment.material, entry);
  }
  for (const entry of unsafeMaterials.values()) {
    const allowed = allowUnsuitableMaterials === true;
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

  for (const b of solidEntries) {
    if (isLightSourceBlockName(b.name)) hasLight = true;

    // 1) Lid container check: solid block directly above chest/shulker blocks opening
    if (isContainerWithLid(b.name)) {
      const above = at(b.x, b.y + 1, b.z);
      if (isSolidInPlan(above)) {
        issues.push({
          severity: 'error',
          code: 'CHEST_BLOCKED_ABOVE',
          pos: { x: b.x, y: b.y, z: b.z },
          message: `${b.name} at (${b.x},${b.y},${b.z}) is blocked above by ${above.name} and cannot open`,
        });
      }
    }

    // 2) Bed playability check: needs 2 blocks of headroom above and at least 1 walkable adjacent tile
    if (isBedBlockName(b.name)) {
      const above1 = at(b.x, b.y + 1, b.z);
      const above2 = at(b.x, b.y + 2, b.z);
      if (isSolidInPlan(above1) || isSolidInPlan(above2)) {
        issues.push({
          severity: 'error',
          code: 'BED_NO_HEADROOM',
          pos: { x: b.x, y: b.y, z: b.z },
          message: `Bed at (${b.x},${b.y},${b.z}) lacks 2-block headroom above; player cannot sleep or respawn safely`,
        });
      }
      const adj = [
        [1, 0], [-1, 0], [0, 1], [0, -1],
      ];
      const hasWalkableSide = adj.some(([dx, dz]) => {
        const feet = at(b.x + dx, b.y, b.z + dz);
        const head = at(b.x + dx, b.y + 1, b.z + dz);
        return (!feet || isAirBlockName(feet.name)) && (!head || isAirBlockName(head.name));
      });
      if (!hasWalkableSide) {
        issues.push({
          severity: 'error',
          code: 'BED_NO_STANDING_SPACE',
          pos: { x: b.x, y: b.y, z: b.z },
          message: `Bed at (${b.x},${b.y},${b.z}) has no open adjacent standing tile`,
        });
      }
    }

    // 3) Fence gate alignment check: gate facing must be perpendicular to adjacent fence wall
    if (b.name.endsWith('_fence_gate')) {
      const facing = String(b.properties?.facing || '').toLowerCase();
      const hasNS = at(b.x, b.y, b.z - 1)?.name?.includes('fence') || at(b.x, b.y, b.z + 1)?.name?.includes('fence');
      const hasEW = at(b.x - 1, b.y, b.z)?.name?.includes('fence') || at(b.x + 1, b.y, b.z)?.name?.includes('fence');
      if (facing) {
        if (hasEW && !hasNS && (facing === 'east' || facing === 'west')) {
          issues.push({
            severity: 'error',
            code: 'GATE_MISALIGNED',
            pos: { x: b.x, y: b.y, z: b.z },
            message: `Fence gate at (${b.x},${b.y},${b.z}) faces ${facing}, which is parallel to the east-west fence wall (should face north or south to connect)`,
          });
        } else if (hasNS && !hasEW && (facing === 'north' || facing === 'south')) {
          issues.push({
            severity: 'error',
            code: 'GATE_MISALIGNED',
            pos: { x: b.x, y: b.y, z: b.z },
            message: `Fence gate at (${b.x},${b.y},${b.z}) faces ${facing}, which is parallel to the north-south fence wall (should face east or west to connect)`,
          });
        }
      }
    }
  }

  // 4) Enclosed house/shelter checks: height >= 4 (interior >= 2..3) and interior lighting
  if (solidEntries.length >= 16) {
    const ys = solidEntries.map((b) => b.y);
    const heightSpan = Math.max(...ys) - Math.min(...ys) + 1;
    const hasDoor = solidEntries.some((b) => b.name.endsWith('_door'));
    const hasBed = solidEntries.some((b) => isBedBlockName(b.name));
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

  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  return {
    ok: errors.length === 0,
    errorCount: errors.length,
    warningCount: warnings.length,
    issues,
  };
}
