import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { AgentError, CODES } from '../errors.js';
import { clampInt } from '../util.js';
import { analyzeEntrance } from '../world-perception.js';
import { renderStructureSvg } from '../structure-renderer.js';
import { describeScene } from '../scene-observer.js';
import { isOpenableBlock } from '../block-taxonomy.js';
import { BED_BLOCKS, isHostileEntityName, normalizeItemName } from '../smelting-data.js';
import { combatEngage } from './combat.js';
import { placeBlock } from './placement.js';
import { boatDeploy, boatRecover } from './vehicle.js';

export const WORLD_ACTIONS = Object.freeze({
  describe_scene: describeWorld,
  find_blocks: findBlocks,
  blocks_at: blocksAt,
  raycast: raycast,
  region_scan: regionScan,
  inspect_entrance: inspectEntrance,
  render_structure: renderStructure,
  enter_pen: enterPen,
  modded_registry: moddedRegistry,
  mod_guide: ({ skills }, args) => skills.agent.serverMods.guides.read(args),
  find_entities: findEntities,
  sleep: sleepInBed,
  use_block: useBlock,
  place_block: placeBlock,
  combat_engage: combatEngage,
  boat_deploy: boatDeploy,
  boat_recover: boatRecover,
});

export async function world(skills, args = {}) {
  const action = String(args.action || '').toLowerCase();
  const backend = action === 'mod_guide' ? null : skills._backend('state');
  if (!Object.hasOwn(WORLD_ACTIONS, action)) {
    throw new AgentError(CODES.INVALID_ARGS, `Unknown world action "${args.action}". Supported: ${Object.keys(WORLD_ACTIONS).join(', ')}`);
  }
  return WORLD_ACTIONS[action]({ skills, backend, action }, args);
}

async function describeWorld({ skills }, args) {
  return describeScene(skills.agent, args);
}

async function findBlocks({ backend }, args) {
  return await backend.findBlocks({ blocks: args.blocks ?? args.block, radius: args.radius ?? 24, maxCount: args.maxCount ?? 32 });
}

async function blocksAt({ backend }, args) {
  return await backend.blocksAt({ positions: args.positions, x: args.x, y: args.y, z: args.z });
}

async function raycast({ backend }, args) {
  if (typeof backend.raycast !== 'function') throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'raycast is unavailable in the active backend', { capability: 'raycast', supported: false });
  return await backend.raycast({ origin: args.origin, direction: args.direction, yaw: args.yaw, pitch: args.pitch, maxDistance: args.maxDistance });
}

async function regionScan({ backend, action }, args) {
  if (!args.from || !args.to || ![args.from.x, args.from.y, args.from.z, args.to.x, args.to.y, args.to.z].every((n) => Number.isFinite(Number(n)))) {
    throw new AgentError(CODES.INVALID_ARGS, 'region_scan requires from and to coordinates');
  }
  const from = { x: Math.floor(Number(args.from.x)), y: Math.floor(Number(args.from.y)), z: Math.floor(Number(args.from.z)) };
  const to = { x: Math.floor(Number(args.to.x)), y: Math.floor(Number(args.to.y)), z: Math.floor(Number(args.to.z)) };
  const lo = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), z: Math.min(from.z, to.z) };
  const hi = { x: Math.max(from.x, to.x), y: Math.max(from.y, to.y), z: Math.max(from.z, to.z) };
  const total = (hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1);
  const maxBlocks = clampInt(args.maxBlocks, 1, 200000, 32768);
  if (total > maxBlocks) throw new AgentError(CODES.INVALID_ARGS, `region_scan volume ${total} exceeds maxBlocks=${maxBlocks}`, { reason: 'REGION_TOO_LARGE', total, maxBlocks });
  const positions = [];
  for (let y = lo.y; y <= hi.y; y++) for (let z = lo.z; z <= hi.z; z++) for (let x = lo.x; x <= hi.x; x++) positions.push({ x, y, z });
  const blocks = [];
  for (let i = 0; i < positions.length; i += 1024) {
    const res = await backend.blocksAt({ positions: positions.slice(i, i + 1024) });
    blocks.push(...(res.blocks || []));
  }
  return { ok: true, action, from: lo, to: hi, total, truncated: false, blocks: args.includeAir === true ? blocks : blocks.filter((b) => !b.isAir) };
}

async function inspectEntrance({ backend, action }, args) {
  if (![args.x, args.y, args.z].every((n) => Number.isFinite(Number(n)))) {
    throw new AgentError(CODES.INVALID_ARGS, 'inspect_entrance requires the lower door block coordinates x, y, z');
  }
  const door = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
  const positions = [];
  for (const { dx, dz } of [{ dx: 0, dz: -1 }, { dx: 0, dz: 1 }, { dx: -1, dz: 0 }, { dx: 1, dz: 0 }]) {
    for (let y = door.y - 5; y <= door.y + 4; y++) {
      positions.push({ x: door.x + dx, y, z: door.z + dz });
    }
  }
  positions.push(
    { x: door.x, y: door.y, z: door.z },
    { x: door.x, y: door.y + 1, z: door.z },
  );
  const sampled = await backend.blocksAt({ positions });
  return { action, ...analyzeEntrance({ door, blocks: sampled.blocks || [], maxStep: clampInt(args.maxStep, 0, 2, 1) }) };
}

async function renderStructure({ skills, backend, action }, args) {
  const state = await backend.state();
  const center = {
    x: Number.isFinite(Number(args.x)) ? Number(args.x) : state.blockPosition?.x ?? 0,
    y: Number.isFinite(Number(args.y)) ? Number(args.y) : state.blockPosition?.y ?? 0,
    z: Number.isFinite(Number(args.z)) ? Number(args.z) : state.blockPosition?.z ?? 0,
  };
  const style = args.style === 'plan' ? 'plan' : 'line3d';
  const radius = clampInt(args.radius, 1, 16, style === 'line3d' ? 10 : 6);
  const minY = Number.isFinite(Number(args.minY)) ? Math.floor(Number(args.minY)) : Math.floor(center.y) - (style === 'line3d' ? 6 : 1);
  const maxY = Number.isFinite(Number(args.maxY)) ? Math.floor(Number(args.maxY)) : Math.floor(center.y) + (style === 'line3d' ? 6 : 3);
  const positions = [];
  for (let x = Math.floor(center.x) - radius; x <= Math.floor(center.x) + radius; x++) {
    for (let z = Math.floor(center.z) - radius; z <= Math.floor(center.z) + radius; z++) {
      for (let y = minY; y <= maxY; y++) positions.push({ x, y, z });
    }
  }
  const sampledBlocks = [];
  for (let i = 0; i < positions.length; i += 1024) {
    const chunk = await backend.blocksAt({ positions: positions.slice(i, i + 1024) });
    sampledBlocks.push(...(Array.isArray(chunk) ? chunk : (chunk?.blocks || [])));
  }
  const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: Math.max(8, radius * 2), chatLimit: 0 });
  const rendered = renderStructureSvg({ style, center, radius, minY, maxY, blocks: sampledBlocks, entities: obs.nearbyEntities?.entities || [] });
  const evidenceDir = skills.agent.config.evidenceDir || path.join(skills.agent.config.root || process.cwd(), 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  const file = path.join(evidenceDir, `structure-${Date.now()}.svg`);
  writeFileSync(file, rendered.svg, 'utf8');
  return { ok: true, action, path: file, mimeType: 'image/svg+xml', ...rendered };
}

async function enterPen({ skills, backend, action }, args) {
  if (![args.x, args.y, args.z, args.insideX, args.insideY, args.insideZ].every((n) => Number.isFinite(Number(n)))) {
    throw new AgentError(CODES.INVALID_ARGS, 'enter_pen requires gate x,y,z and insideX,insideY,insideZ');
  }
  const gate = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
  const inside = { x: Number(args.insideX), y: Number(args.insideY), z: Number(args.insideZ) };
  const beforeGate = (await backend.blocksAt({ positions: [gate] })).blocks?.[0];
  if (!beforeGate || !isOpenableBlock(beforeGate)) {
    throw new AgentError(CODES.ACTION_FAILED, `No openable gate or door at (${gate.x},${gate.y},${gate.z})`, { reason: 'PEN_GATE_MISSING', gate, block: beforeGate?.name || null });
  }
  const expectedFacing = args.expectedFacing ? String(args.expectedFacing).toLowerCase() : null;
  const beforeFacing = String(beforeGate.properties?.facing || '').toLowerCase() || null;
  if (expectedFacing && beforeFacing && beforeFacing !== expectedFacing) {
    throw new AgentError(CODES.ACTION_FAILED, `Fence gate faces ${beforeFacing}, expected ${expectedFacing}`, { reason: 'PEN_GATE_WRONG_FACING', gate, expectedFacing, actualFacing: beforeFacing });
  }
  await skills._approachBlock(backend, gate, { reach: 3.6, timeoutMs: args.timeoutMs ?? 30000 });
  let currentGate = (await backend.blocksAt({ positions: [gate] })).blocks?.[0] || beforeGate;
  if (currentGate.properties?.open !== true && currentGate.properties?.open !== 'true') {
    await backend.interact({ action: 'use_block', x: gate.x, y: gate.y, z: gate.z });
  }
  await backend.look({ x: inside.x + 0.5, y: inside.y + 1.0, z: inside.z + 0.5 });
  const move = await backend.move({ forward: 1, jump: true, ticks: clampInt(args.ticks, 6, 120, 24) });
  const afterMove = await backend.state();
  const pos = afterMove.position || {};
  const insideDistance = Math.hypot(Number(pos.x) - (inside.x + 0.5), Number(pos.y) - inside.y, Number(pos.z) - (inside.z + 0.5));
  const entered = insideDistance <= Number(args.insideTolerance ?? 2.0);
  if (!entered) {
    throw new AgentError(CODES.ACTION_FAILED, `Manual pen entry did not reach the inside point, distance=${Math.round(insideDistance * 100) / 100}`, { reason: 'PEN_ENTRY_FAILED', gate, inside, position: pos, move });
  }
  await backend.interact({ action: 'use_block', x: gate.x, y: gate.y, z: gate.z });
  const afterGate = (await backend.blocksAt({ positions: [gate] })).blocks?.[0] || null;
  const closed = afterGate?.properties?.open === false || afterGate?.properties?.open === 'false';
  return { ok: closed, action, gate, inside, entered, insideDistance, gateBefore: beforeGate, gateAfter: afterGate, move, state: afterMove, gateClosed: closed };
}

async function moddedRegistry({ backend, skills }, args) {
  if (args.kind === 'mods') return skills.agent.serverMods.handle({ ...args, action: 'mods' });
  const reg = backend.moddedRegistry || backend.bot?._moddedRegistry || null;
  const serverMods = skills.agent?.serverMods?.summary();
  if (!reg) {
    return {
      ok: true,
      action: 'modded_registry',
      loaded: false,
      serverMods,
      note: 'No modded registry snapshot loaded for this session (either vanilla server or compat-mod < 0.3.0 without registry bridge).',
    };
  }
  return {
    action: 'modded_registry',
    serverMods,
    ...reg.search({ query: args.query, kind: args.kind || 'all', mod: args.mod, limit: args.maxCount ?? args.limit ?? 100 }),
  };
}

async function findEntities({ backend }, args) {
  const radius = clampInt(args.radius, 1, 64, 24);
  const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: radius, chatLimit: 0 });
  let list = obs.nearbyEntities?.entities || [];
  if (args.hostile === true) list = list.filter((e) => isHostileEntityName(e.name));
  if (args.player === true) list = list.filter((e) => e.player || e.type === 'player');
  if (args.item === true) list = list.filter((e) => normalizeItemName(e.name) === 'item' || e.itemName);
  if (args.type || args.name) {
    const key = normalizeItemName(args.type || args.name);
    list = list.filter((e) => normalizeItemName(e.name).includes(key) || normalizeItemName(e.username) === key || normalizeItemName(e.type) === key);
  }
  return { ok: true, action: 'find_entities', radius, total: list.length, entities: list.slice(0, clampInt(args.maxCount, 1, 64, 25)) };
}

async function sleepInBed({ skills, backend }, args) {
  const radius = clampInt(args.radius, 2, 48, 24);
  const beds = (await backend.findBlocks({ blocks: BED_BLOCKS, radius, maxCount: 4 })).blocks || [];
  if (!beds.length) throw new AgentError(CODES.ACTION_FAILED, `No bed found within ${radius} blocks`);
  const bed = beds[0];
  await skills._approachBlock(backend, bed, { reach: 3.2 });
  const res = await skills._withLineOfSightRetry(backend, bed, () => backend.interact({ action: 'use_block', x: bed.x, y: bed.y, z: bed.z }));
  return { ok: true, action: 'sleep', bed, interaction: res };
}

async function useBlock({ skills, backend }, args) {
  if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y)) || !Number.isFinite(Number(args.z))) {
    throw new AgentError(CODES.INVALID_ARGS, 'use_block requires x, y, z');
  }
  const pos = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
  await skills._approachBlock(backend, pos, { reach: 3.8 });
  return await skills._withLineOfSightRetry(backend, pos, () => backend.interact({ action: 'use_block', x: pos.x, y: pos.y, z: pos.z, face: args.face }));
}
