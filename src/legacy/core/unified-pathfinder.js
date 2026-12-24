/**
 * Project-owned voxel path planner.
 *
 * The shape of this module is intentionally close to the useful ideas in
 * Baritone's pathing code: a calculation context, explicit movement costs,
 * goal predicates and an A* search.  It has no Minecraft client dependency,
 * so Mineflayer and the real client can use the same planning rules.
 */

import {
  AIR_BLOCK_NAMES,
  isHazardBlockName,
  isFallingBlockName,
  isLiquidBlockName,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isStructureBlockName,
  isUnbreakableBlock,
  stripMinecraftNamespace,
} from './block-taxonomy.js';
import {
  eyeDistanceToBlock,
  normalizeBlockPos,
  standingNodeOverlapsFootprint,
} from './placement-geometry.js';
import { isHostileEntityName } from './smelting-data.js';

export const DEFAULT_PATHFINDER_CONFIG = Object.freeze({
  allowBreak: true,
  allowPlace: false,
  allowParkour: true,
  allowSprint: true,
  maxFallHeight: 3,
  avoidHazards: true,
  avoidHostileMobs: true,
  hostileAvoidRadius: 12,
  protectBuilds: true,
  autoTool: true,
  digCost: 3,
  placeCost: 20,
  maxExpansions: 18000,
  timeBudgetMs: 1200,
  segmentLength: 12,
  regionPadding: 4,
  regionMaxBlocks: 28000,
});

function number(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function integer(value, fallback = null) {
  const n = number(value, fallback);
  return n === null ? fallback : Math.floor(n);
}

export function blockKey(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

export function normalizeBlockName(name) {
  return stripMinecraftNamespace(name);
}

export function normalizeBlockRecord(record = {}) {
  const x = integer(record.x ?? record.position?.x);
  const y = integer(record.y ?? record.position?.y);
  const z = integer(record.z ?? record.position?.z);
  if ([x, y, z].some((v) => v === null)) return null;
  const name = normalizeBlockName(record.name ?? record.block ?? record.type);
  const known = record.known !== false && record.loaded !== false && !record.unknown && !record.missing;
  const isAir = known && (record.isAir === true || AIR_BLOCK_NAMES.has(name) || !name);
  const inferredNonSolid = isAir || record.boundingBox === 'empty' || isReplaceableBlock(record) || isSoftObstructionBlock(record);
  return {
    x, y, z, name: name || 'air',
    isAir,
    solid: record.solid === undefined ? !inferredNonSolid : (!!record.solid && !isAir && !isReplaceableBlock(record)),
    known,
    properties: record.properties || null,
  };
}

export function makeBlockMap(records = []) {
  const map = new Map();
  if (records instanceof Map) {
    for (const [key, value] of records) {
      const rec = normalizeBlockRecord(value || {});
      if (rec) map.set(key || blockKey(rec.x, rec.y, rec.z), rec);
    }
    return map;
  }
  if (records && !Array.isArray(records) && Array.isArray(records.blocks)) records = records.blocks;
  for (const value of Array.isArray(records) ? records : []) {
    const rec = normalizeBlockRecord(value);
    if (rec) map.set(blockKey(rec.x, rec.y, rec.z), rec);
  }
  return map;
}

function normalizedPosition(pos) {
  if (!pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.y)) || !Number.isFinite(Number(pos.z))) return null;
  return { x: Math.floor(Number(pos.x)), y: Math.floor(Number(pos.y)), z: Math.floor(Number(pos.z)) };
}

function pointDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function horizontalDistance(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function hostileEntity(entity) {
  if (!entity || entity.type === 'player' || entity.type === 'object') return false;
  if (entity.kind === 'hostile' || entity.hostile === true) return true;
  const name = String(entity.name || entity.typeName || entity.displayName || '');
  return isHostileEntityName(name);
}

function asBounds(bounds, start, target) {
  if (bounds && ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'].every((key) => Number.isFinite(Number(bounds[key])))) {
    return {
      minX: Math.floor(bounds.minX), maxX: Math.floor(bounds.maxX),
      minY: Math.floor(bounds.minY), maxY: Math.floor(bounds.maxY),
      minZ: Math.floor(bounds.minZ), maxZ: Math.floor(bounds.maxZ),
    };
  }
  const pad = 8;
  return {
    minX: Math.min(start.x, target.x) - pad,
    maxX: Math.max(start.x, target.x) + pad,
    minY: Math.min(start.y, target.y) - 4,
    maxY: Math.max(start.y, target.y) + 4,
    minZ: Math.min(start.z, target.z) - pad,
    maxZ: Math.max(start.z, target.z) + pad,
  };
}

function inBounds(pos, bounds) {
  return pos.x >= bounds.minX && pos.x <= bounds.maxX
    && pos.y >= bounds.minY && pos.y <= bounds.maxY
    && pos.z >= bounds.minZ && pos.z <= bounds.maxZ;
}

function goalSatisfied(pos, goal) {
  if (!goal) return false;
  if (goal.requiredY != null && Math.abs(pos.y - goal.requiredY) > goal.verticalTolerance) return false;
  if (Array.isArray(goal.avoidPositions) && goal.avoidPositions.length && standingNodeOverlapsFootprint(pos, goal.avoidPositions)) {
    return false;
  }
  if (Number.isFinite(Number(goal.maxReach)) && Number(goal.maxReach) > 0 && goal.x !== undefined && goal.y !== undefined && goal.z !== undefined) {
    if (eyeDistanceToBlock(pos, goal, { centered: true }) > Number(goal.maxReach)) return false;
  }
  const range = Math.max(0, number(goal.range, goal.kind === 'near' ? 1 : 0));
  switch (goal.kind) {
    case 'y': return Math.abs(pos.y - goal.y) <= range;
    case 'follow': return Math.hypot(pos.x + 0.5 - goal.x, pos.z + 0.5 - goal.z) <= range;
    case 'xz': return Math.hypot(pos.x - goal.x, pos.z - goal.z) <= range;
    case 'flee': return Math.hypot(pos.x - goal.x, pos.z - goal.z) >= Math.max(1, goal.distance || range || 8);
    case 'near': return pointDistance(pos, goal) <= range;
    case 'block':
    default: return pointDistance(pos, goal) <= Math.max(0.5, range);
  }
}

function goalDistance(pos, goal) {
  let base;
  switch (goal.kind) {
    case 'y': base = Math.max(0, Math.abs(pos.y - goal.y) - (goal.range || 0)); break;
    case 'follow': base = Math.max(0, Math.hypot(pos.x + 0.5 - goal.x, pos.z + 0.5 - goal.z) - goal.range); break;
    case 'xz': base = Math.max(0, Math.hypot(pos.x - goal.x, pos.z - goal.z) - (goal.range || 0)); break;
    case 'flee': base = Math.max(0, (goal.distance || goal.range || 8) - Math.hypot(pos.x - goal.x, pos.z - goal.z)); break;
    default: base = Math.max(0, pointDistance(pos, goal) - (goal.range || 0)); break;
  }
  if (Array.isArray(goal.avoidPositions) && goal.avoidPositions.length && standingNodeOverlapsFootprint(pos, goal.avoidPositions)) {
    return Math.max(base, 1.5);
  }
  return base;
}

function isHazard(block) {
  return !!block && isHazardBlockName(block, { includeWater: true, includeTnt: true });
}

function isFree(block) {
  return !!block && block.known !== false && (block.isAir || !block.solid);
}

function isSupport(block, config = null) {
  if (!block || block.known === false || block.isAir || !block.solid) return false;
  if (config?.avoidHazards !== false && isHazard(block)) return false;
  return true;
}

function canBreak(block, config, avoidSet = null) {
  if (!block || block.known === false || block.isAir || !block.solid) return false;
  const name = normalizeBlockName(block.name);
  if (isHazard(block) || isUnbreakableBlock(block)) return false;
  if (config.protectBuilds && isStructureBlockName(block)) return false;
  if (config.isProtected?.(block)) return false;
  if (avoidSet) return !avoidSet.has(name);
  return !(config.blocksToAvoidBreaking || []).some((b) => normalizeBlockName(b) === name);
}

function entityPenalty(pos, entities, config) {
  if (!config.avoidHostileMobs || !Array.isArray(entities) || !entities.length) return 0;
  let penalty = 0;
  const radius = Math.max(0, number(config.hostileAvoidRadius, 12));
  for (const entity of entities) {
    if (!hostileEntity(entity)) continue;
    const ep = normalizedPosition(entity.position || entity);
    if (!ep) continue;
    const d = Math.hypot(pos.x - ep.x, pos.z - ep.z);
    if (d <= Math.max(3, radius * 0.35)) return Infinity;
    if (d < radius) penalty += (radius - d + 1) * 3;
  }
  return penalty;
}

class MinHeap {
  constructor() { this.items = []; }
  get size() { return this.items.length; }
  push(item) {
    this.items.push(item);
    let i = this.items.length - 1;
    while (i > 0) {
      const p = Math.floor((i - 1) / 2);
      if (this.items[p].priority <= item.priority) break;
      this.items[i] = this.items[p];
      i = p;
    }
    this.items[i] = item;
  }
  pop() {
    if (!this.items.length) return null;
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length && last) {
      let i = 0;
      while (true) {
        const left = i * 2 + 1;
        const right = left + 1;
        if (left >= this.items.length) break;
        let child = left;
        if (right < this.items.length && this.items[right].priority < this.items[left].priority) child = right;
        if (this.items[child].priority >= last.priority) break;
        this.items[i] = this.items[child];
        i = child;
      }
      this.items[i] = last;
    }
    return top;
  }
}

function neighbors(node, context) {
  const out = [];
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const { blocks, config, bounds, entities, blockedNodes, avoidSet } = context;
  const maxFall = Math.max(0, integer(config.maxFallHeight, 3));
  const dySteps = [0, 1];
  for (let d = 1; d <= maxFall; d++) dySteps.push(-d);
  for (const [dx, dz] of dirs) {
    for (const dy of dySteps) {
      const next = { x: node.x + dx, y: node.y + dy, z: node.z + dz };
      if (!inBounds(next, bounds) || blockedNodes?.has(blockKey(next.x, next.y, next.z))) continue;
      // Stepping up requires headroom above current node before jumping.
      if (dy === 1) {
        const currentHeadroom = blocks.get(blockKey(node.x, node.y + 2, node.z));
        if (!isFree(currentHeadroom)) continue;
      }
      // Dropping down requires intermediate vertical clearance above the landing column.
      if (dy < 0) {
        let dropClear = true;
        for (let cy = next.y + 2; cy <= node.y + 1; cy++) {
          if (!isFree(blocks.get(blockKey(next.x, cy, next.z)))) {
            dropClear = false;
            break;
          }
        }
        if (!dropClear) continue;
      }
      const sideA = blocks.get(blockKey(next.x, next.y, next.z));
      const sideB = blocks.get(blockKey(next.x, next.y + 1, next.z));
      const support = blocks.get(blockKey(next.x, next.y - 1, next.z));
      // Only bridge a sampled, empty cell beside an existing support. Unknown
      // chunks must never turn into hypothetical floors.
      let place = null;
      if (!isSupport(support, config)) {
        if (!config.allowPlace || !config.scaffold || !support?.known || !support.isAir
          || dy < 0 || config.isProtected?.(support)) continue;
        const reference = dy === 0 ? blocks.get(blockKey(node.x, node.y - 1, node.z))
          : blocks.get(blockKey(next.x, next.y - 2, next.z));
        if (!isSupport(reference, config)) continue;
        // An unrecorded house can still be recognized from its frame.
        // Never fill a passage in a built floor or between built walls.
        if (config.protectBuilds && (isStructureBlockName(reference) ||
          dirs.some(([sx, sz]) => isStructureBlockName(blocks.get(blockKey(support.x + sx, support.y, support.z + sz)))))) continue;
        const face = dy > 0 ? 'up' : dx > 0 ? 'east' : dx < 0 ? 'west' : dz > 0 ? 'south' : 'north';
        place = { x: support.x, y: support.y, z: support.z, face, item: config.scaffold };
      }
      if (config.isRisky?.(next)) continue;
      const breakPositions = [];
      if (!isFree(sideA)) {
        if (!config.allowBreak || !canBreak(sideA, config, avoidSet)) continue;
        breakPositions.push({ x: next.x, y: next.y, z: next.z, name: sideA.name });
      }
      if (!isFree(sideB)) {
        if (!config.allowBreak || !canBreak(sideB, config, avoidSet)) continue;
        breakPositions.push({ x: next.x, y: next.y + 1, z: next.z, name: sideB.name });
      }
      if (breakPositions.length && (place || breakPositions.some((cell) => {
        const above = blocks.get(blockKey(cell.x, cell.y + 1, cell.z));
        if (config.dontMineUnderFallingBlock && isFallingBlockName(above)) return true;
        return config.dontCreateFlow && (isLiquidBlockName(above) ||
          dirs.some(([sx, sz]) => isLiquidBlockName(blocks.get(blockKey(cell.x + sx, cell.y, cell.z + sz)))));
      }))) continue;
      if (config.avoidHazards && (isHazard(support) || isHazard(sideA) || isHazard(sideB))) continue;
      const drop = node.y - next.y;
      const mobPenalty = entityPenalty(next, entities, config);
      if (!Number.isFinite(mobPenalty)) continue;
      const cost = 1 + (dy > 0 ? 0.8 : 0) + Math.max(0, drop - 1) * 0.7
        + breakPositions.length * Math.max(0.1, number(config.digCost, 3)) + mobPenalty;
      out.push({ node: next, cost: cost + (place ? config.placeCost : 0), breakPositions, place });
    }
  }
  return out;
}

function reconstruct(cameFrom, endKey, start) {
  const reversed = [];
  let key = endKey;
  while (key) {
    const entry = cameFrom.get(key);
    if (!entry) break;
    reversed.push({ ...entry.node, ...(entry.edge ? { edge: entry.edge } : {}) });
    key = entry.parent;
  }
  reversed.reverse();
  if (!reversed.length || reversed[0].x !== start.x || reversed[0].y !== start.y || reversed[0].z !== start.z) {
    reversed.unshift({ ...start });
  }
  return reversed;
}

/**
 * Plan a path through a sampled voxel region.
 * Unknown cells are blocked. This is deliberate because a real client must
 * never treat an unread wall as empty space and then interact through it.
 */
export function planUnifiedPath({ start, goal, blocks, entities = [], config = {}, bounds = null, blockedNodes = null } = {}) {
  const startedAt = Date.now();
  const s = normalizedPosition(start);
  if (!s) return { ok: false, reason: 'INVALID_START', expanded: 0, path: [] };
  if (!goal || !Number.isFinite(Number(goal.x ?? s.x)) || !Number.isFinite(Number(goal.y ?? s.y)) || !Number.isFinite(Number(goal.z ?? s.z))) {
    return { ok: false, reason: 'INVALID_GOAL', expanded: 0, path: [] };
  }
  const avoidPositions = Array.isArray(goal.avoidPositions)
    ? goal.avoidPositions.map(normalizeBlockPos).filter(Boolean)
    : [];
  const g = {
    kind: goal.kind || 'near',
    requiredY: goal.requiredY, verticalTolerance: goal.verticalTolerance ?? 2,
    x: number(goal.x, s.x), y: number(goal.y, s.y), z: number(goal.z, s.z),
    range: Math.max(0, number(goal.range, 0)), distance: number(goal.distance, null),
    ...(avoidPositions.length ? { avoidPositions } : {}),
    ...(Number.isFinite(Number(goal.maxReach)) && Number(goal.maxReach) > 0 ? { maxReach: Number(goal.maxReach) } : {}),
  };
  const cfg = { ...DEFAULT_PATHFINDER_CONFIG, ...(config || {}) };
  const map = makeBlockMap(blocks);
  const box = asBounds(bounds, s, { x: Math.floor(g.x), y: Math.floor(g.y), z: Math.floor(g.z) });
  const startFeet = map.get(blockKey(s.x, s.y, s.z));
  const startHead = map.get(blockKey(s.x, s.y + 1, s.z));
  const startSupport = map.get(blockKey(s.x, s.y - 1, s.z));
  if (!startFeet || !startHead || !startSupport) {
    return { ok: false, reason: 'WORLD_SAMPLE_INCOMPLETE', expanded: 0, path: [], bounds: box, sampled: map.size };
  }
  const avoidSet = new Set((cfg.blocksToAvoidBreaking || []).map(normalizeBlockName));
  if (!isFree(startFeet) || !isFree(startHead) || !isSupport(startSupport, cfg)) {
    return { ok: false, reason: 'START_BLOCKED', expanded: 0, path: [], bounds: box, sampled: map.size };
  }
  if (goalSatisfied(s, g)) return { ok: true, reason: 'ARRIVED', path: [{ ...s }], cost: 0, expanded: 0, durationMs: Date.now() - startedAt, bounds: box, sampled: map.size };

  const maxExpansions = Math.max(100, integer(cfg.maxExpansions, 18000));
  const budgetMs = Math.max(10, integer(cfg.timeBudgetMs, 1200));
  const open = new MinHeap();
  const gScore = new Map([[blockKey(s.x, s.y, s.z), 0]]);
  const cameFrom = new Map([[blockKey(s.x, s.y, s.z), { parent: null, node: s }]]);
  const closed = new Set();
  open.push({ priority: goalDistance(s, g), key: blockKey(s.x, s.y, s.z), node: s });
  let expanded = 0;
  let best = { key: blockKey(s.x, s.y, s.z), node: s, heuristic: goalDistance(s, g) };
  while (open.size && expanded < maxExpansions && Date.now() - startedAt <= budgetMs) {
    const current = open.pop();
    if (!current || closed.has(current.key)) continue;
    closed.add(current.key);
    expanded++;
    const h = goalDistance(current.node, g);
    if (h < best.heuristic) best = { key: current.key, node: current.node, heuristic: h };
    if (goalSatisfied(current.node, g)) {
      const path = reconstruct(cameFrom, current.key, s);
      return { ok: true, reason: 'FOUND', path, cost: gScore.get(current.key), expanded, durationMs: Date.now() - startedAt, bounds: box, sampled: map.size };
    }
    for (const edge of neighbors(current.node, { blocks: map, config: cfg, bounds: box, entities, blockedNodes, avoidSet })) {
      const key = blockKey(edge.node.x, edge.node.y, edge.node.z);
      if (closed.has(key)) continue;
      const tentative = gScore.get(current.key) + edge.cost;
      if (tentative >= (gScore.get(key) ?? Infinity)) continue;
      gScore.set(key, tentative);
      cameFrom.set(key, { parent: current.key, node: edge.node, edge: { cost: edge.cost, breakPositions: edge.breakPositions || [], ...(edge.place && { place: edge.place }) } });
      open.push({ priority: tentative + goalDistance(edge.node, g), key, node: edge.node });
    }
  }
  // Exploration can use a safe prefix even when a sampled waypoint is
  // obstructed. Never report that prefix as arrival at the original goal.
  if (cfg.survey && goalDistance(s, g) - best.heuristic >= 2) {
    const path = reconstruct(cameFrom, best.key, s);
    return { ok: true, reason: 'SURVEY_PREFIX', path, cost: gScore.get(best.key),
      expanded, durationMs: Date.now() - startedAt, bounds: box, sampled: map.size };
  }
  return {
    ok: false,
    reason: Date.now() - startedAt > budgetMs ? 'TIME_BUDGET' : expanded >= maxExpansions ? 'EXPANSION_LIMIT' : 'NO_PATH',
    expanded,
    durationMs: Date.now() - startedAt,
    bounds: box,
    sampled: map.size,
    closest: best.node,
    closestDistance: best.heuristic,
    path: [],
  };
}

export function goalIsSatisfied(position, goal) {
  const p = normalizedPosition(position);
  if (!p || !goal) return false;
  return goalSatisfied(p, goal);
}

export function isHostileEntity(entity) {
  return hostileEntity(entity);
}

