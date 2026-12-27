/**
 * Spatial geometry helpers shared by blueprint planning, placement and
 * navigation-adjacent stand selection.
 *
 * The rules are pure and deterministic: player AABB checks, multi-block
 * footprints, reachable non-overlapping stand ranking and support-face choice.
 */
import {
  blockPathName,
  isAirBlockName,
  isBedBlockName,
  isHazardBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSolidSupportBlock,
} from '../knowledge/index.ts';
import { firstTruthy, isRecord, readField, scalarText } from './guards.ts';
import type { Vec3 } from './types.ts';

export interface PlacementFaceOffset {
  readonly face: 'up' | 'north' | 'south' | 'east' | 'west' | 'down';
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
  readonly vec: Vec3;
}

export const PLACEMENT_FACE_OFFSETS: readonly PlacementFaceOffset[] = Object.freeze([
  { face: 'up', dx: 0, dy: -1, dz: 0, vec: { x: 0, y: 1, z: 0 } },
  { face: 'north', dx: 0, dy: 0, dz: 1, vec: { x: 0, y: 0, z: -1 } },
  { face: 'south', dx: 0, dy: 0, dz: -1, vec: { x: 0, y: 0, z: 1 } },
  { face: 'east', dx: -1, dy: 0, dz: 0, vec: { x: 1, y: 0, z: 0 } },
  { face: 'west', dx: 1, dy: 0, dz: 0, vec: { x: -1, y: 0, z: 0 } },
  { face: 'down', dx: 0, dy: 1, dz: 0, vec: { x: 0, y: -1, z: 0 } },
]);

const NON_COLLIDING_PLACEABLE_RE = /(?:^|_)(?:torch|wall_torch|button|lever|sign|hanging_sign|rail|pressure_plate|redstone_wire|tripwire|tripwire_hook|string|banner|vine|vines|glow_lichen|ladder|scaffolding|sapling|flower|tulip|mushroom|fungus|petals|sprouts|roots|grass|fern|bush|dandelion|poppy|orchid|allium|bluet|daisy|cornflower|lily|sunflower|lilac|peony)$/;

const FACING_DELTAS: Readonly<Record<string, { readonly dx: number; readonly dz: number }>> = Object.freeze({
  north: { dx: 0, dz: -1 },
  south: { dx: 0, dz: 1 },
  east: { dx: 1, dz: 0 },
  west: { dx: -1, dz: 0 },
});

export function normalizeBlockPos(pos: unknown): Vec3 | null {
  if (!isRecord(pos)) return null;
  const rawX = pos['x'];
  const rawY = pos['y'];
  const rawZ = pos['z'];
  if (![rawX, rawY, rawZ].every((value) => Number.isFinite(Number(value)))) return null;
  return {
    x: Math.floor(Number(rawX)),
    y: Math.floor(Number(rawY)),
    z: Math.floor(Number(rawZ)),
  };
}

export function blockPosKey(pos: unknown): string {
  const normalized = normalizeBlockPos(pos);
  return normalized ? `${normalized.x},${normalized.y},${normalized.z}` : '';
}

/**
 * Whether placing `itemOrBlockName` creates a colliding block whose placement
 * Minecraft rejects if it intersects the player's bounding box. Unknown or
 * modded blocks default to colliding to stay safe.
 */
export function doesBlockCollideOnPlacement(itemOrBlockName: unknown): boolean {
  if (!itemOrBlockName) return true;
  if (isAirBlockName(itemOrBlockName)) return false;
  const path = blockPathName(itemOrBlockName);
  if (!path) return true;
  if (/(?:_block|_planks|_bricks|_log|_wood|_stone|_slab|_stairs|_wall|_fence|_fence_gate|_door|_trapdoor|_bed|_chest|_shulker_box|_glass|_pane|_bars|_carpet)$/.test(path)) {
    return true;
  }
  return !NON_COLLIDING_PLACEABLE_RE.test(path);
}

/** Every voxel coordinate occupied by placing `itemName` at `pos`. */
export function placementFootprint(
  pos: unknown,
  itemName: unknown = '',
  facing: unknown = null,
  { part = null }: { readonly part?: unknown } = {},
): Vec3[] {
  const base = normalizeBlockPos(pos);
  if (!base) return [];
  const cells: Vec3[] = [base];
  const path = blockPathName(firstTruthy(itemName, ''));
  if (path.endsWith('_door')) {
    cells.push({ x: base.x, y: base.y + 1, z: base.z });
  } else if (isBedBlockName(itemName)) {
    const direction = FACING_DELTAS[scalarText(firstTruthy(facing, '')).toLowerCase()];
    if (direction) {
      const sign = scalarText(firstTruthy(part, '')).toLowerCase() === 'head' ? -1 : 1;
      cells.push({ x: base.x + direction.dx * sign, y: base.y, z: base.z + direction.dz * sign });
    }
  }
  return cells;
}

export interface PlayerAabbOptions {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly margin?: number | undefined;
}

/**
 * Exact player AABB vs unit-cube block intersection. `minY` stays at the
 * player's feet so standing on top of block `y - 1` never overlaps it.
 */
export function playerAabbIntersectsBlock(
  playerPos: unknown,
  blockPos: unknown,
  { width = 0.6, height = 1.8, margin = 0.02 }: PlayerAabbOptions = {},
): boolean {
  if (!isRecord(playerPos)) return false;
  const block = normalizeBlockPos(blockPos);
  if (!block) return false;
  const px = Number(playerPos['x']);
  const py = Number(playerPos['y']);
  const pz = Number(playerPos['z']);
  if (![px, py, pz].every(Number.isFinite)) return false;
  const half = Math.max(0.1, width ? width : 0.6) / 2 + Math.max(0, margin ? margin : 0);
  const playerHeight = Math.max(0.5, height ? height : 1.8);
  const topMargin = Math.max(0, margin ? margin : 0);
  const minX = px - half;
  const maxX = px + half;
  const minY = py;
  const maxY = py + playerHeight + topMargin;
  const minZ = pz - half;
  const maxZ = pz + half;
  return maxX > block.x && minX < block.x + 1
    && maxY > block.y && minY < block.y + 1
    && maxZ > block.z && minZ < block.z + 1;
}

export function playerOverlapsFootprint(
  playerPos: unknown,
  footprint: readonly unknown[] | null = [],
  opts: PlayerAabbOptions = {},
): boolean {
  if (!playerPos || !footprint?.length) return false;
  return footprint.some((cell) => playerAabbIntersectsBlock(playerPos, cell, opts));
}

/** Integer standing-node overlap used by pathfinding goals. */
export function standingNodeOverlapsFootprint(
  node: unknown,
  footprint: readonly unknown[] | null = [],
): boolean {
  const normalized = normalizeBlockPos(node);
  if (!normalized || !footprint?.length) return false;
  for (const raw of footprint) {
    const cell = normalizeBlockPos(raw);
    if (!cell) continue;
    if (cell.x === normalized.x && cell.z === normalized.z
      && (cell.y === normalized.y || cell.y === normalized.y + 1)) {
      return true;
    }
  }
  return false;
}

export interface EyeDistanceOptions {
  readonly eyeHeight?: number | undefined;
  readonly centered?: boolean | undefined;
}

export function eyeDistanceToBlock(
  playerPos: unknown,
  blockPos: unknown,
  { eyeHeight = 1.62, centered = false }: EyeDistanceOptions = {},
): number {
  if (!isRecord(playerPos)) return Infinity;
  const block = normalizeBlockPos(blockPos);
  if (!block) return Infinity;
  const px = Number(playerPos['x']) + (centered ? 0.5 : 0);
  const py = Number(playerPos['y']) + eyeHeight;
  const pz = Number(playerPos['z']) + (centered ? 0.5 : 0);
  if (![px, py, pz].every(Number.isFinite)) return Infinity;
  return Math.hypot(px - (block.x + 0.5), py - (block.y + 0.5), pz - (block.z + 0.5));
}

function isPassableStandingCell(block: unknown): boolean {
  if (!block || readField(block, 'missing') === true || readField(block, 'loaded') === false) return false;
  if (isHazardBlockName(block, { includeWater: true })) return false;
  if (isOpenableBlock(block)) return false;
  if (isAirBlockName(block) || isReplaceableBlock(block)) return true;
  return readField(block, 'solid') === false || readField(block, 'boundingBox') === 'empty';
}

export interface RankStandOptions {
  readonly footprint?: readonly unknown[] | null | undefined;
  readonly currentPos?: unknown;
  readonly maxReach?: number | undefined;
  readonly blocksMap?: ReadonlyMap<string, unknown> | null | undefined;
  readonly maxHorizontalRadius?: number | undefined;
}

export interface StandCandidate extends Vec3 {
  readonly eyeDist: number;
  readonly moveDist: number;
  readonly score: number;
}

/**
 * Generate and rank reachable, non-overlapping standing positions around
 * `targetPos`. With `blocksMap`, candidates are strictly filtered to verified
 * walkable columns (solid floor below, clear feet and head).
 */
export function rankStandCandidates(
  targetPos: unknown,
  {
    footprint = null,
    currentPos = null,
    maxReach = 4.0,
    blocksMap = null,
    maxHorizontalRadius = 3,
  }: RankStandOptions = {},
): StandCandidate[] {
  const target = normalizeBlockPos(targetPos);
  if (!target) return [];
  const avoid: readonly unknown[] = footprint?.length ? footprint : [target];
  const radius = Math.max(1, Math.min(4, Math.floor(maxHorizontalRadius ? maxHorizontalRadius : 3)));
  const candidates: StandCandidate[] = [];
  for (let dy = -4; dy <= 2; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const cand = { x: target.x + dx, y: target.y + dy, z: target.z + dz };
        if (standingNodeOverlapsFootprint(cand, avoid)) continue;
        const eyeDist = eyeDistanceToBlock(cand, target, { centered: true });
        if (eyeDist > maxReach) continue;
        if (blocksMap) {
          const floor = blocksMap.get(blockPosKey({ x: cand.x, y: cand.y - 1, z: cand.z }));
          const feet = blocksMap.get(blockPosKey(cand));
          const head = blocksMap.get(blockPosKey({ x: cand.x, y: cand.y + 1, z: cand.z }));
          if (!isSolidSupportBlock(floor) || !isPassableStandingCell(feet) || !isPassableStandingCell(head)) {
            continue;
          }
        }
        const horizontal = Math.hypot(dx, dz);
        const currentX = Number(readField(currentPos, 'x'));
        const currentY = Number(readField(currentPos, 'y'));
        const currentZ = Number(readField(currentPos, 'z'));
        const moveDist = currentPos && Number.isFinite(currentX)
          ? Math.hypot(currentX - (cand.x + 0.5), currentY - cand.y, currentZ - (cand.z + 0.5))
          : horizontal;
        const dyPenalty = dy === 0 ? 0 : dy === 1 ? 0.25 : dy === -1 ? 0.35 : Math.abs(dy) * 0.5;
        const distPenalty = horizontal < 1 ? 1.5 : Math.abs(horizontal - 1.5) * 0.2;
        const score = moveDist + dyPenalty + distPenalty;
        candidates.push({
          ...cand,
          eyeDist: Math.round(eyeDist * 100) / 100,
          moveDist: Math.round(moveDist * 100) / 100,
          score,
        });
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score || a.eyeDist - b.eyeDist);
  return candidates;
}

export interface SelectPlacementFaceOptions {
  readonly eyePos?: unknown;
  readonly allowHazards?: boolean | undefined;
  readonly half?: 'top' | 'bottom' | undefined;
  readonly axis?: 'x' | 'y' | 'z' | undefined;
}

function faceMatchesAxis(face: PlacementFaceOffset['face'], axis: 'x' | 'y' | 'z'): boolean {
  if (axis === 'y') return face === 'up' || face === 'down';
  if (axis === 'x') return face === 'east' || face === 'west';
  return face === 'north' || face === 'south';
}

/**
 * Rank all valid solid support faces for placing a block at `targetPos` from
 * best to worst. Respects slab/stair `half` (e.g. `top` cannot be produced by
 * clicking an `up` face) and log/pillar `axis` (clicked face axis determines
 * block orientation in Minecraft).
 */
export function rankPlacementFaces(
  targetPos: unknown,
  neighbors: readonly unknown[] = [],
  { eyePos = null, allowHazards = false, half, axis }: SelectPlacementFaceOptions = {},
): PlacementFaceOffset['face'][] {
  const target = normalizeBlockPos(targetPos);
  if (!target) return [];
  const center = { x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 };
  const valid: { face: PlacementFaceOffset['face']; score: number; visibility: number }[] = [];
  for (let index = 0; index < PLACEMENT_FACE_OFFSETS.length; index++) {
    const def = PLACEMENT_FACE_OFFSETS[index];
    if (!def) continue;
    const block = neighbors[index];
    if (!isSolidSupportBlock(block, { allowHazards })) continue;
    let visibility = 0;
    if (isRecord(eyePos)) {
      const eyeX = Number(eyePos['x']);
      const eyeY = Number(eyePos['y']);
      const eyeZ = Number(eyePos['z']);
      if ([eyeX, eyeY, eyeZ].every(Number.isFinite)) {
        const toEye = {
          x: eyeX - center.x,
          y: eyeY - center.y,
          z: eyeZ - center.z,
        };
        const len = Math.hypot(toEye.x, toEye.y, toEye.z) || 1;
        visibility = (toEye.x * def.vec.x + toEye.y * def.vec.y + toEye.z * def.vec.z) / len;
      }
    }
    const visibleBonus = visibility > 0.05 ? 2 : visibility > -0.1 ? 0.5 : -2;
    const upBonus = def.face === 'up' ? 0.6 : def.face === 'down' ? -0.2 : 0.2;
    let halfBonus = 0;
    if (half === 'top') {
      if (def.face === 'up') halfBonus = -6;
      else if (def.face === 'down') halfBonus = 1.5;
      else halfBonus = 1.0;
    } else if (half === 'bottom') {
      if (def.face === 'down') halfBonus = -6;
      else if (def.face === 'up') halfBonus = 1.5;
      else halfBonus = 0.5;
    }
    let axisBonus = 0;
    if (axis !== undefined) {
      axisBonus = faceMatchesAxis(def.face, axis) ? 5 : -5;
    }
    valid.push({
      face: def.face,
      score: visibleBonus + upBonus + halfBonus + axisBonus + visibility,
      visibility,
    });
  }
  if (!valid.length) return [];
  valid.sort((a, b) => b.score - a.score);
  return valid.map((entry) => entry.face);
}

/**
 * Select the best valid solid support face for placing a block at `targetPos`.
 * `neighbors` is aligned with `PLACEMENT_FACE_OFFSETS`.
 */
export function selectPlacementFace(
  targetPos: unknown,
  neighbors: readonly unknown[] = [],
  options: SelectPlacementFaceOptions = {},
): string | null {
  return rankPlacementFaces(targetPos, neighbors, options)[0] ?? null;
}
