import { AgentError, CODES } from '../errors.js';
import { clampInt, sleep } from '../util.js';
import { isAirBlockName, isWaterBlockName } from '../block-taxonomy.js';
import { isWaterVehicleName } from '../nav-guard.js';
import { normalizeItemName } from '../smelting-data.js';

const ICE_BLOCKS = new Set(['ice', 'packed_ice', 'blue_ice', 'frosted_ice']);

export function isBoatItemName(name) {
  return isWaterVehicleName(name);
}

export function isBoatEntity(entity) {
  if (!entity || entity.itemName) return false;
  return isWaterVehicleName(entity.name || entity.displayName || entity.type);
}

function countBoatsInInventory(inv) {
  let total = 0;
  for (const item of inv?.items || []) {
    if (isBoatItemName(item?.name)) total += Number(item.count || 0);
  }
  return total;
}

function findBoatInInventory(inv, preferred = null) {
  const items = (inv?.items || []).filter((it) => it && Number(it.count || 0) > 0 && isBoatItemName(it.name));
  if (!items.length) return null;
  if (preferred) {
    const want = normalizeItemName(preferred);
    const exact = items.find((it) => normalizeItemName(it.name) === want);
    if (exact) return exact.name;
  }
  // Prefer plain boats/rafts over chest boats when both are available unless requested
  const plain = items.find((it) => !normalizeItemName(it.name).includes('chest'));
  return (plain || items[0]).name;
}

/** Derive candidate boat/raft item names from planks/logs currently in inventory. */
export function inferCraftableBoatCandidates(inv, preferred = null) {
  const scores = new Map();
  const add = (boatName, weight) => {
    if (!boatName) return;
    scores.set(boatName, (scores.get(boatName) || 0) + weight);
  };
  if (preferred && isBoatItemName(preferred)) add(normalizeItemName(preferred), 10000);
  for (const item of inv?.items || []) {
    const count = Number(item?.count || 0);
    if (count <= 0) continue;
    const raw = normalizeItemName(item.name);
    if (raw.endsWith('_planks')) {
      const wood = raw.slice(0, -'_planks'.length);
      if (wood === 'crimson' || wood === 'warped') continue; // Nether stems do not craft vanilla boats
      add(wood === 'bamboo' ? 'bamboo_raft' : `${wood}_boat`, count);
    } else if (raw.endsWith('_log') || raw.endsWith('_wood')) {
      const wood = raw.replace(/^stripped_/, '').replace(/_(log|wood)$/, '');
      add(`${wood}_boat`, count * 4);
    } else if (raw === 'bamboo_block' || raw === 'stripped_bamboo_block') {
      add('bamboo_raft', count * 2);
    }
  }
  return [...scores.entries()]
    .filter(([, weight]) => weight >= 5)
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);
}

async function listNearbyBoats(backend, radius = 8) {
  const obs = await backend.observe({
    includeBlocks: false,
    includeInventory: false,
    includeEntities: true,
    entityRadius: radius,
    chatLimit: 0,
  });
  return (obs?.nearbyEntities?.entities || []).filter(isBoatEntity);
}

async function findWaterOrIcePlacement(backend, state, args) {
  if ([args.x, args.y, args.z].every((v) => Number.isFinite(Number(v)))) {
    return { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
  }
  const pos = state?.position;
  if (!pos) return null;
  const cx = Math.floor(pos.x);
  const cy = Math.floor(pos.y);
  const cz = Math.floor(pos.z);
  const radius = clampInt(args.radius, 1, 5, 4);
  const positions = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = -2; dy <= 1; dy++) {
        positions.push({ x: cx + dx, y: cy + dy, z: cz + dz });
      }
    }
  }
  const res = await backend.blocksAt({ positions });
  const map = new Map((res?.blocks || []).map((b) => [`${b.x},${b.y},${b.z}`, b]));
  const candidates = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = -2; dy <= 1; dy++) {
        const x = cx + dx, y = cy + dy, z = cz + dz;
        const base = map.get(`${x},${y},${z}`);
        if (!base) continue;
        const name = normalizeItemName(base.name);
        const isWater = isWaterBlockName(name);
        const isIce = ICE_BLOCKS.has(name);
        if (!isWater && !isIce) continue;
        const above1 = map.get(`${x},${y + 1},${z}`);
        const above2 = map.get(`${x},${y + 2},${z}`);
        if (!above1 || !isAirBlockName(above1) || (above2 && !isAirBlockName(above2))) continue;
        const dist = Math.hypot(x + 0.5 - pos.x, y + 0.5 - pos.y, z + 0.5 - pos.z);
        if (dist > 4.5) continue;
        // Prefer water slightly over ice, and moderate reach distance (1.2..3.5)
        const penalty = (isWater ? 0 : 0.8) + Math.abs(dist - 2.0) * 0.25;
        candidates.push({ x, y, z, surface: isWater ? 'water' : 'ice', dist, score: penalty });
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score || a.dist - b.dist);
  return candidates[0] || null;
}

export async function boatDeploy({ skills, backend, action }, args = {}) {
  const state = await backend.state();
  if (state?.vehicle && isWaterVehicleName(state.vehicle.name || state.vehicle.type)) {
    return { ok: true, action, alreadyMounted: true, deployed: false, mounted: true, vehicle: state.vehicle, state };
  }
  let inv = await backend.inventory();
  let boatItem = findBoatInInventory(inv, args.item);
  let crafted = false;
  if (!boatItem && args.autoCraft !== false && typeof skills.craft === 'function') {
    const candidates = inferCraftableBoatCandidates(inv, args.item);
    for (const candidate of candidates) {
      const craftRes = await skills.craft({ item: candidate, count: 1, timeoutMs: args.timeoutMs }).catch(() => null);
      if (craftRes?.ok) {
        crafted = true;
        inv = await backend.inventory();
        boatItem = findBoatInInventory(inv, candidate);
        if (boatItem) break;
      }
    }
  }
  if (!boatItem) {
    return {
      ok: false,
      action,
      reason: 'NO_BOAT_AVAILABLE',
      message: 'No boat/raft in inventory and insufficient planks/logs to craft one',
      crafted,
    };
  }
  const target = await findWaterOrIcePlacement(backend, state, args);
  if (!target) {
    return {
      ok: false,
      action,
      reason: 'NO_WATER_SURFACE',
      message: 'No open water or ice surface found within reach (4.5 blocks) to deploy boat',
      boatItem,
      crafted,
    };
  }
  const beforeIds = new Set((await listNearbyBoats(backend, 8)).map((e) => e.id));
  await backend.interact({ action: 'equip', item: boatItem, destination: 'hand' });
  await backend.look({ x: target.x + 0.5, y: target.y + 0.9, z: target.z + 0.5 }).catch(() => {});
  await backend.interact({ action: 'use_block', x: target.x, y: target.y, z: target.z, face: 'up' }).catch(() => null);
  await sleep(150);
  let boatsAfter = await listNearbyBoats(backend, 8);
  let deployedEntity = boatsAfter.find((e) => !beforeIds.has(e.id)) || null;
  if (!deployedEntity) {
    await backend.look({ x: target.x + 0.5, y: target.y + 0.9, z: target.z + 0.5 }).catch(() => {});
    await backend.interact({ action: 'use_item', holdTicks: 2 }).catch(() => null);
    await sleep(150);
    boatsAfter = await listNearbyBoats(backend, 8);
    deployedEntity = boatsAfter.find((e) => !beforeIds.has(e.id)) || boatsAfter[0] || null;
  }
  if (!deployedEntity) {
    return {
      ok: false,
      action,
      reason: 'BOAT_DEPLOY_UNCONFIRMED',
      message: `Attempted to deploy ${boatItem} at (${target.x},${target.y},${target.z}) but no boat entity appeared`,
      boatItem,
      crafted,
      target,
    };
  }
  let mounted = false;
  let vehicle = null;
  if (args.mount !== false) {
    const mountRes = await backend.interact({ action: 'mount', entityId: deployedEntity.id }).catch(() => null);
    mounted = Boolean(mountRes?.mounted || mountRes?.vehicle);
    vehicle = mountRes?.vehicle || null;
  }
  const endState = await backend.state();
  return {
    ok: args.mount === false ? true : mounted,
    action,
    deployed: true,
    mounted,
    crafted,
    boatItem,
    target,
    entityId: deployedEntity.id,
    vehicle: vehicle || endState?.vehicle || null,
    state: endState,
  };
}

export async function boatRecover({ skills, backend, action }, args = {}) {
  let state = await backend.state();
  let dismounted = false;
  let targetEntityId = Number.isInteger(args.entityId) ? args.entityId : null;
  if (state?.vehicle) {
    if (!targetEntityId && isWaterVehicleName(state.vehicle.name || state.vehicle.type)) {
      targetEntityId = state.vehicle.id;
    }
    const disRes = await backend.interact({ action: 'dismount' });
    dismounted = Boolean(disRes?.dismounted);
    await sleep(150);
    state = await backend.state();
  }
  const invBefore = await backend.inventory();
  const boatsBefore = countBoatsInInventory(invBefore);
  const boats = await listNearbyBoats(backend, clampInt(args.radius, 2, 12, 6));
  const boat = (targetEntityId !== null ? boats.find((e) => e.id === targetEntityId) : null) || boats[0] || null;
  if (!boat) {
    return {
      ok: false,
      action,
      reason: 'BOAT_NOT_FOUND',
      message: 'No nearby boat entity found to recover',
      dismounted,
      boatsBefore,
      state,
    };
  }
  if (boat.position && state?.position) {
    const dist = Math.hypot(boat.position.x - state.position.x, boat.position.z - state.position.z);
    if (dist > 4.2 && typeof backend.goto === 'function') {
      await backend.goto({
        x: boat.position.x,
        y: boat.position.y,
        z: boat.position.z,
        range: 2.5,
        allowBreak: false,
        allowPlace: false,
        timeoutMs: 5000,
      }).catch(() => null);
    }
  }
  let broken = false;
  const maxHits = clampInt(args.maxHits, 1, 10, 6);
  for (let hit = 0; hit < maxHits; hit++) {
    const res = await backend.interact({ action: 'attack_entity', entityId: boat.id, radius: 6 }).catch(() => null);
    if (!res || res.entityStillPresent === false) {
      broken = true;
      break;
    }
    await sleep(150);
  }
  await sleep(200);
  let invAfter = await backend.inventory();
  let boatsAfter = countBoatsInInventory(invAfter);
  if (boatsAfter <= boatsBefore && typeof skills.inventory === 'function') {
    await skills.inventory({ action: 'pickup', max: 4 }).catch(() => null);
    await sleep(150);
    invAfter = await backend.inventory();
    boatsAfter = countBoatsInInventory(invAfter);
  }
  const recovered = boatsAfter > boatsBefore;
  return {
    ok: recovered,
    action,
    dismounted,
    broken,
    recovered,
    boatsBefore,
    boatsAfter,
    entityId: boat.id,
    ...(recovered ? {} : { reason: broken ? 'BOAT_DROP_NOT_COLLECTED' : 'BOAT_NOT_BROKEN' }),
    state: await backend.state(),
  };
}
