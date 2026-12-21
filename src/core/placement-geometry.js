/**
 * Shared spatial geometry helpers for block placement and non-overlapping
 * navigation positioning.
 *
 * Centralizes player AABB <-> block footprint overlap tests, multi-block
 * placement footprints (doors, beds), reachable non-overlapping stand
 * candidate selection, and visible support-face ranking so builder, skills,
 * navigators, and backends all enforce one consistent physical model.
 */
import {
  isAirBlockName,
  isBedBlockName,
  isHazardBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSolidSupportBlock,
  blockPathName,
} from './block-taxonomy.js';

export const PLACEMENT_FACE_OFFSETS = Object.freeze([
  { face: 'up', dx: 0, dy: -1, dz: 0, vec: { x: 0, y: 1, z: 0 } },
  { face: 'north', dx: 0, dy: 0, dz: 1, vec: { x: 0, y: 0, z: -1 } },
  { face: 'south', dx: 0, dy: 0, dz: -1, vec: { x: 0, y: 0, z: 1 } },
  { face: 'east', dx: -1, dy: 0, dz: 0, vec: { x: 1, y: 0, z: 0 } },
  { face: 'west', dx: 1, dy: 0, dz: 0, vec: { x: -1, y: 0, z: 0 } },
  { face: 'down', dx: 0, dy: 1, dz: 0, vec: { x: 0, y: -1, z: 0 } },
]);

const NON_COLLIDING_PLACEABLE_RE = /(?:^|_)(?:torch|wall_torch|button|lever|sign|hanging_sign|rail|pressure_plate|redstone_wire|tripwire|tripwire_hook|string|banner|vine|vines|glow_lichen|ladder|scaffolding|sapling|flower|tulip|mushroom|fungus|petals|sprouts|roots|grass|fern|bush|dandelion|poppy|orchid|allium|bluet|daisy|cornflower|lily|sunflower|lilac|peony)$/;

const FACING_DELTAS = Object.freeze({
  north: { dx: 0, dz: -1 },
  south: { dx: 0, dz: 1 },
  east: { dx: 1, dz: 0 },
  west: { dx: -1, dz: 0 },
});

export function normalizeBlockPos(pos) {
  if (!pos || ![pos.x, pos.y, pos.z].every((n) => Number.isFinite(Number(n)))) return null;
  return {
    x: Math.floor(Number(pos.x)),
    y: Math.floor(Number(pos.y)),
    z: Math.floor(Number(pos.z)),
  };
}

export function blockPosKey(pos) {
  const p = normalizeBlockPos(pos);
  return p ? `${p.x},${p.y},${p.z}` : '';
}

/**
 * Determine whether placing `itemOrBlockName` creates a colliding block whose
 * placement Minecraft rejects if it intersects the player's bounding box.
 * Defaults to `true` for unknown/modded blocks to stay safe.
 */
export function doesBlockCollideOnPlacement(itemOrBlockName) {
  if (!itemOrBlockName) return true;
  if (isAirBlockName(itemOrBlockName)) return false;
  const path = blockPathName(itemOrBlockName);
  if (!path) return true;
  if (/(?:_block|_planks|_bricks|_log|_wood|_stone|_slab|_stairs|_wall|_fence|_fence_gate|_door|_trapdoor|_bed|_chest|_shulker_box|_glass|_pane|_bars|_carpet)$/.test(path)) {
    return true;
  }
  return !NON_COLLIDING_PLACEABLE_RE.test(path);
}

/**
 * Return every voxel coordinate that placing `itemName` at `pos` will occupy.
 * Multi-block items (doors, beds) occupy two voxels.
 */
export function placementFootprint(pos, itemName = '', facing = null, { part = null } = {}) {
  const base = normalizeBlockPos(pos);
  if (!base) return [];
  const cells = [base];
  const path = blockPathName(itemName || '');
  if (path.endsWith('_door')) {
    cells.push({ x: base.x, y: base.y + 1, z: base.z });
  } else if (isBedBlockName(itemName)) {
    const dir = FACING_DELTAS[String(facing || '').toLowerCase()];
    if (dir) {
      const sign = String(part || '').toLowerCase() === 'head' ? -1 : 1;
      cells.push({ x: base.x + dir.dx * sign, y: base.y, z: base.z + dir.dz * sign });
    }
  }
  return cells;
}

/**
 * Exact Minecraft player AABB vs unit-cube block intersection test.
 * Player AABB is [px - width/2, px + width/2] x [py, py + height] x [pz - width/2, pz + width/2].
 * A small horizontal/top margin avoids edge-grazing rejections on the server,
 * while keeping `minY = py` so standing ON top of block `y - 1` never falsely overlaps it.
 */
export function playerAabbIntersectsBlock(playerPos, blockPos, { width = 0.6, height = 1.8, margin = 0.02 } = {}) {
  if (!playerPos || !blockPos) return false;
  const px = Number(playerPos.x);
  const py = Number(playerPos.y);
  const pz = Number(playerPos.z);
  const b = normalizeBlockPos(blockPos);
  if (![px, py, pz].every(Number.isFinite) || !b) return false;
  const half = Math.max(0.1, Number(width) || 0.6) / 2 + Math.max(0, Number(margin) || 0);
  const h = Math.max(0.5, Number(height) || 1.8);
  const topMargin = Math.max(0, Number(margin) || 0);
  const minX = px - half;
  const maxX = px + half;
  const minY = py;
  const maxY = py + h + topMargin;
  const minZ = pz - half;
  const maxZ = pz + half;
  return maxX > b.x && minX < b.x + 1
    && maxY > b.y && minY < b.y + 1
    && maxZ > b.z && minZ < b.z + 1;
}

export function playerOverlapsFootprint(playerPos, footprint = [], opts = {}) {
  if (!playerPos || !Array.isArray(footprint) || !footprint.length) return false;
  return footprint.some((cell) => playerAabbIntersectsBlock(playerPos, cell, opts));
}

/**
 * Integer standing-node overlap check used by pathfinding goals.
 * Standing at integer cell `node` occupies feet `(node.x, node.y, node.z)` and
 * head `(node.x, node.y + 1, node.z)`.
 */
export function standingNodeOverlapsFootprint(node, footprint = []) {
  const n = normalizeBlockPos(node);
  if (!n || !Array.isArray(footprint) || !footprint.length) return false;
  for (const raw of footprint) {
    const cell = normalizeBlockPos(raw);
    if (!cell) continue;
    if (cell.x === n.x && cell.z === n.z && (cell.y === n.y || cell.y === n.y + 1)) {
      return true;
    }
  }
  return false;
}

export function eyeDistanceToBlock(playerPos, blockPos, { eyeHeight = 1.62, centered = false } = {}) {
  if (!playerPos || !blockPos) return Infinity;
  const b = normalizeBlockPos(blockPos);
  if (!b) return Infinity;
  const px = Number(playerPos.x) + (centered ? 0.5 : 0);
  const py = Number(playerPos.y) + eyeHeight;
  const pz = Number(playerPos.z) + (centered ? 0.5 : 0);
  if (![px, py, pz].every(Number.isFinite)) return Infinity;
  return Math.hypot(px - (b.x + 0.5), py - (b.y + 0.5), pz - (b.z + 0.5));
}

function isPassableStandingCell(block) {
  if (!block || block.missing || block.loaded === false) return false;
  if (isHazardBlockName(block, { includeWater: true })) return false;
  if (isOpenableBlock(block)) return false;
  if (isAirBlockName(block) || isReplaceableBlock(block)) return true;
  return block.solid === false || block.boundingBox === 'empty';
}

/**
 * Generate and rank reachable, non-overlapping standing positions around
 * `targetPos`. When `blocksMap` is provided, candidates are strictly filtered
 * to verified walkable standing columns (solid floor below, clear feet & head).
 */
export function rankStandCandidates(targetPos, {
  footprint = null,
  currentPos = null,
  maxReach = 4.0,
  blocksMap = null,
  maxHorizontalRadius = 3,
} = {}) {
  const target = normalizeBlockPos(targetPos);
  if (!target) return [];
  const avoid = Array.isArray(footprint) && footprint.length ? footprint : [target];
  const radius = Math.max(1, Math.min(4, Math.floor(Number(maxHorizontalRadius) || 3)));
  const candidates = [];
  for (let dy = -2; dy <= 2; dy++) {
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
        const horiz = Math.hypot(dx, dz);
        const moveDist = currentPos && Number.isFinite(Number(currentPos.x))
          ? Math.hypot(Number(currentPos.x) - (cand.x + 0.5), Number(currentPos.y) - cand.y, Number(currentPos.z) - (cand.z + 0.5))
          : horiz;
        // Prefer minimal movement, comfortable side/adjacent floor standing (dy 0 or +1), and clear reach.
        const dyPenalty = dy === 0 ? 0 : dy === 1 ? 0.25 : dy === -1 ? 0.35 : 1.0;
        const distPenalty = horiz < 1 ? 1.5 : Math.abs(horiz - 1.5) * 0.2;
        const score = moveDist + dyPenalty + distPenalty;
        candidates.push({ ...cand, eyeDist: Math.round(eyeDist * 100) / 100, moveDist: Math.round(moveDist * 100) / 100, score });
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score || a.eyeDist - b.eyeDist);
  return candidates;
}

/**
 * Select the best valid solid support face for placing a block at `targetPos`.
 * `neighbors` is an array aligned with `PLACEMENT_FACE_OFFSETS`.
 */
export function selectPlacementFace(targetPos, neighbors = [], { eyePos = null, allowHazards = false } = {}) {
  const target = normalizeBlockPos(targetPos);
  if (!target || !Array.isArray(neighbors)) return null;
  const center = { x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 };
  const valid = [];
  for (let i = 0; i < PLACEMENT_FACE_OFFSETS.length; i++) {
    const def = PLACEMENT_FACE_OFFSETS[i];
    const block = neighbors[i];
    if (!isSolidSupportBlock(block, { allowHazards })) continue;
    let visibility = 0;
    if (eyePos && [eyePos.x, eyePos.y, eyePos.z].every((n) => Number.isFinite(Number(n)))) {
      const toEye = {
        x: Number(eyePos.x) - center.x,
        y: Number(eyePos.y) - center.y,
        z: Number(eyePos.z) - center.z,
      };
      const len = Math.hypot(toEye.x, toEye.y, toEye.z) || 1;
      visibility = (toEye.x * def.vec.x + toEye.y * def.vec.y + toEye.z * def.vec.z) / len;
    }
    // Prefer visible faces (dot > -0.05) and prefer placing on top of ground/floor ('up') when visible.
    const visibleBonus = visibility > 0.05 ? 2 : visibility > -0.1 ? 0.5 : -2;
    const upBonus = def.face === 'up' ? 0.6 : def.face === 'down' ? -0.2 : 0.2;
    valid.push({ face: def.face, score: visibleBonus + upBonus + visibility, visibility });
  }
  if (!valid.length) return null;
  valid.sort((a, b) => b.score - a.score);
  return valid[0].face;
}
