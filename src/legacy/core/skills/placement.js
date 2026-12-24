import { AgentError, CODES } from '../errors.js';
import { readBackendState } from '../util.js';
import {
  isAirBlockName,
  isLiquidBlockName,
  isReplaceableBlock,
  isSoftObstructionBlock,
  isWorkstationBlockName,
} from '../block-taxonomy.js';
import {
  PLACEMENT_FACE_OFFSETS,
  doesBlockCollideOnPlacement,
  placementFootprint,
  playerOverlapsFootprint,
  selectPlacementFace,
} from '../placement-geometry.js';
import { normalizeItemName } from '../smelting-data.js';
import { blocksList } from './skill-data.js';

export async function placeBlock({ skills, backend }, args) {
  if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y)) || !Number.isFinite(Number(args.z))) {
    throw new AgentError(CODES.INVALID_ARGS, 'place_block requires x, y, z');
  }
  const pos = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
  const itemName = normalizeItemName(args.item || args.block || '');
  const collides = doesBlockCollideOnPlacement(itemName);
  const footprint = collides ? placementFootprint(pos, itemName, args.facing) : [];
  const checkCells = footprint.length ? footprint : [pos];

  // Clear non-replaceable soft obstructions (flowers, snow layers > 1,
  // mushrooms, moss carpets, modded flora) or explicitly replaced blocks
  // across the placement footprint before equipping and placing.
  if (typeof backend.blocksAt === 'function' && (args.autoClear !== false || args.replaceExisting === true)) {
    const currentCells = blocksList(await backend.blocksAt({ positions: checkCells }).catch(() => null));
    let dugAny = false;
    for (let i = 0; i < checkCells.length; i++) {
      const cell = checkCells[i];
      let existing = currentCells[i];
      if (dugAny) {
        existing = blocksList(await backend.blocksAt({ positions: [cell] }).catch(() => null))[0] || null;
      }
      if (!existing || isAirBlockName(existing) || isReplaceableBlock(existing)) continue;
      const shouldClear = args.replaceExisting === true
        || (args.autoClear !== false && isSoftObstructionBlock(existing));
      if (!shouldClear) continue;
      if (args.skipApproach !== true) {
        await skills._approachBlock(backend, cell, { reach: 4.0, allowBreak: false, avoidPositions: footprint });
      }
      await backend.interact({ action: 'dig_block', x: cell.x, y: cell.y, z: cell.z, timeoutMs: 15000 });
      dugAny = true;
    }
  }

  if (itemName) {
    await backend.equip({ item: itemName, destination: 'hand' });
  }
  if (args.skipApproach !== true) {
    await skills._approachBlock(backend, pos, { reach: 4.0, allowBreak: false, avoidPositions: footprint });
  } else if (footprint.length) {
    const stNow = await readBackendState(backend);
    if (stNow?.position && playerOverlapsFootprint(stNow.position, footprint)) {
      throw new AgentError(CODES.ACTION_FAILED, `Cannot place ${itemName || 'block'} at (${pos.x},${pos.y},${pos.z}): player overlaps placement footprint`, {
        reason: 'PLACEMENT_OVERLAPS_PLAYER',
        target: pos,
        footprint,
        playerPosition: stNow.position,
      });
    }
  }
  if (Number.isFinite(Number(args.yaw)) || Number.isFinite(Number(args.pitch))) {
    await backend.look({ yaw: args.yaw, pitch: args.pitch ?? 0 });
  } else if (args.facing) {
    // Mineflayer places directional blocks opposite the view direction
    // on this protocol path.  Use the inverse yaw so the read-back state
    // matches the requested facing property.
    const facingYaw = { south: 180, west: 270, north: 0, east: 90 }[String(args.facing).toLowerCase()];
    if (facingYaw !== undefined) await backend.look({ yaw: facingYaw, pitch: args.pitch ?? 0 });
  }
  let face = args.face || null;
  if (!face) {
    const neighborPositions = PLACEMENT_FACE_OFFSETS.map((f) => ({ x: pos.x + f.dx, y: pos.y + f.dy, z: pos.z + f.dz }));
    const checked = await backend.blocksAt({ positions: neighborPositions });
    const stForFace = await readBackendState(backend);
    const eyePos = stForFace?.position
      ? { x: Number(stForFace.position.x), y: Number(stForFace.position.y) + 1.62, z: Number(stForFace.position.z) }
      : null;
    face = selectPlacementFace(pos, blocksList(checked), { eyePos }) || 'up';
  }
  let placed;
  try {
    placed = await backend.interact({ action: 'place_block', x: pos.x, y: pos.y, z: pos.z, face, ...(args.facing ? { facing: args.facing } : {}) });
  } catch (firstErr) {
    if (args.autoClear === false || typeof backend.blocksAt !== 'function') throw firstErr;
    const live = blocksList(await backend.blocksAt({ positions: [pos] }).catch(() => null))[0] || null;
    const clearableLive = live && !isAirBlockName(live) && !isLiquidBlockName(live) && (isSoftObstructionBlock(live) || isReplaceableBlock(live));
    if (!clearableLive) throw firstErr;
    await backend.interact({ action: 'dig_block', x: pos.x, y: pos.y, z: pos.z, timeoutMs: 15000 });
    if (itemName) await backend.equip({ item: itemName, destination: 'hand' });
    placed = await backend.interact({ action: 'place_block', x: pos.x, y: pos.y, z: pos.z, face, ...(args.facing ? { facing: args.facing } : {}) });
  }
  if (placed && placed.placed === false && args.autoClear !== false && typeof backend.blocksAt === 'function') {
    const live = blocksList(await backend.blocksAt({ positions: [pos] }).catch(() => null))[0] || null;
    if (live && !isAirBlockName(live) && !isLiquidBlockName(live) && (isSoftObstructionBlock(live) || isReplaceableBlock(live))) {
      await backend.interact({ action: 'dig_block', x: pos.x, y: pos.y, z: pos.z, timeoutMs: 15000 }).catch(() => {});
      if (itemName) await backend.equip({ item: itemName, destination: 'hand' }).catch(() => {});
      placed = await backend.interact({ action: 'place_block', x: pos.x, y: pos.y, z: pos.z, face, ...(args.facing ? { facing: args.facing } : {}) });
    }
  }
  const placedBlockName = normalizeItemName(
    (typeof placed?.blockAfter === 'string' ? placed.blockAfter : placed?.blockAfter?.name)
    || args.item || args.block || ''
  );
  if (placed?.placed && isWorkstationBlockName(placedBlockName)) {
    const stNow = placed.state || await readBackendState(backend);
    const scope = skills.agent.memory?.scopeFromAgent?.(skills.agent, stNow) || { serverKey: 'local', dimension: 'overworld' };
    skills.agent.memory?.rememberPlacement?.({ scope, blockName: placedBlockName, pos, kind: 'station' });
  }
  if (args.facing) {
    const after = blocksList(await backend.blocksAt({ positions: [pos] }))[0];
    const actualFacing = after?.properties?.facing ? String(after.properties.facing).toLowerCase() : null;
    if (actualFacing && actualFacing !== String(args.facing).toLowerCase()) {
      throw new AgentError(CODES.ACTION_FAILED, `Placed block facing=${actualFacing}, expected=${String(args.facing).toLowerCase()}`, {
        reason: 'PLACED_WRONG_FACING',
        target: pos,
        expectedFacing: String(args.facing).toLowerCase(),
        actualFacing,
        block: after?.name || null,
        placement: placed,
      });
    }
    return { ...placed, verifiedFacing: actualFacing || String(args.facing).toLowerCase(), blockAfter: after || placed.blockAfter };
  }
  return placed;
}
