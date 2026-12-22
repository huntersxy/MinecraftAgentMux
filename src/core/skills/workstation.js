import { AgentError, CODES } from '../errors.js';
import { sleep } from '../util.js';
import {
  isHazardBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isSolidSupportBlock,
} from '../block-taxonomy.js';
import { placementFootprint, playerOverlapsFootprint } from '../placement-geometry.js';
import { normalizeItemName } from '../smelting-data.js';
import { blocksList } from './skill-data.js';

export async function placeWorkstationNearby(agent, backend, name, { reuseRadius = 24 } = {}) {
  const normName = normalizeItemName(name);
  const st = await backend.state();
  const base = st?.blockPosition;
  if (!base) throw new AgentError(CODES.ACTION_FAILED, `Cannot place ${normName}: player position unknown`);
  const scope = agent.memory?.scopeFromAgent?.(agent, st) || { serverKey: 'local', dimension: 'overworld' };

  // Memory-assisted deduplication: before placing a new workstation, check
  // live nearby blocks and remembered placements within `reuseRadius` so we
  // don't litter crafting tables / furnaces every few meters.
  if (reuseRadius > 0) {
    const remembered = agent.memory?.findPlacements?.({ scope, names: [normName], near: base, maxDistance: reuseRadius }) || [];
    if (remembered.length && typeof backend.blocksAt === 'function') {
      const read = await backend.blocksAt({ positions: remembered.map((r) => ({ x: r.x, y: r.y, z: r.z })) }).catch(() => null);
      for (let i = 0; i < remembered.length; i++) {
        const r = remembered[i];
        const actual = read?.blocks?.[i] || null;
        if (actual && actual.loaded !== false && actual.missing !== true) {
          if (normalizeItemName(actual.name || '') === normName) {
            return { x: r.x, y: r.y, z: r.z, name: normName, reused: true, source: 'memory' };
          }
          agent.memory?.forgetPlacementAt?.({ scope, pos: r, blockName: normName });
        } else {
          return { x: r.x, y: r.y, z: r.z, name: normName, reused: true, source: 'memory' };
        }
      }
    }
    if (typeof backend.findBlocks === 'function') {
      const existing = await backend.findBlocks({ blocks: [normName], radius: reuseRadius, maxCount: 4 }).catch(() => null);
      const found = existing?.blocks?.[0] || null;
      if (found) {
        agent.memory?.rememberPlacement?.({ scope, blockName: normName, pos: found, kind: 'station' });
        return { x: found.x, y: found.y, z: found.z, name: normName, reused: true, source: 'world' };
      }
    }
  }

  // Search a small supported ring instead of only six adjacent cells. A tree
  // trunk, slope or hazard field can occupy every immediate placement spot.
  const candidates = [];
  for (let radius = 1; radius <= 4; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
        for (const dy of [-1, 0, 1]) candidates.push({ x: base.x + dx, y: base.y + dy, z: base.z + dz, distance: radius + Math.abs(dy) * 0.25 });
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);
  const belows = candidates.map((c) => ({ x: c.x, y: c.y - 1, z: c.z }));
  const check = await backend.blocksAt({ positions: [...candidates, ...belows] });
  const list = check.blocks || [];
  for (let i = 0; i < candidates.length; i++) {
    const target = list[i];
    const below = list[candidates.length + i];
    if (!target) continue;
    if (st?.position && playerOverlapsFootprint(st.position, placementFootprint(target, normName))) continue;
    const directlyReplaceable = isReplaceableBlock(target);
    const softObstruction = !directlyReplaceable && isSoftObstructionBlock(target);
    const targetFree = directlyReplaceable || softObstruction;
    const safeTarget = !isHazardBlockName(target, { includeWater: true }) && !isOpenableBlock(target);
    const supported = isSolidSupportBlock(below);
    const fieldHazard = backend.nav?.findHazardNear?.(target);
    if (targetFree && safeTarget && supported && !fieldHazard) {
      if (softObstruction) {
        await backend.interact({ action: 'dig_block', x: target.x, y: target.y, z: target.z, timeoutMs: 10000 }).catch(() => {});
      }
      await backend.equip({ item: normName, destination: 'hand' });
      const placed = await backend.interact({ action: 'place_block', x: target.x, y: target.y, z: target.z, face: 'up' });
      if (placed?.placed) {
        for (let attempt = 0; attempt < 8; attempt++) {
          const confirmed = await backend.blocksAt({ positions: [{ x: target.x, y: target.y, z: target.z }] });
          if (normalizeItemName(blocksList(confirmed)?.[0]?.name || '') === normName) {
            agent.memory?.rememberPlacement?.({ scope, blockName: normName, pos: target, kind: 'station' });
            return { x: target.x, y: target.y, z: target.z, name: normName };
          }
          await sleep(100);
        }
        throw new AgentError(CODES.ACTION_FAILED, `Placement of ${normName} was not confirmed`, { target });
      }
    }
  }
  throw new AgentError(CODES.ACTION_FAILED, `Could not find a free adjacent spot to place ${normName}`);
}
