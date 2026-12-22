/**
 * One-call world pulse for planning models.
 *
 * It combines a normal backend observation with an exact local block sample.
 * The exact sample includes block properties, so doors, gates, stairs and
 * connected decorative blocks can be reasoned about without trusting pixels.
 */
import { isPlayerSource } from './damage-assessment.js';
import { scopeFromAgent } from './memory/scope.js';
import { clampInt } from './util.js';
import { isHostileEntityName, normalizeItemName } from './smelting-data.js';
import { isHazardBlockName, isOpenableBlock } from './block-taxonomy.js';
import { captureWorldView } from './world-view.js';

const INTERACTABLE_RE = /(door|gate|chest|barrel|shulker|crafting_table|furnace|smoker|blast_furnace|bed|button|lever|trapdoor|anvil|hopper|lectern|stonecutter|grindstone|enchanting_table|composter|brewing_stand)/i;

function distance(a, b) {
  return Math.hypot((a?.x || 0) - (b?.x || 0), (a?.y || 0) - (b?.y || 0), (a?.z || 0) - (b?.z || 0));
}

function compactState(state) {
  if (!state) return null;
  return {
    position: state.position || null,
    blockPosition: state.blockPosition || null,
    yaw: state.yaw ?? state.yawDeg ?? null,
    pitch: state.pitch ?? state.pitchDeg ?? null,
    health: state.health ?? null,
    food: state.food ?? null,
    oxygen: state.oxygen ?? null,
    onGround: state.onGround ?? null,
    dead: !!state.dead,
    heldItem: state.heldItem || null,
    game: state.game || null,
    time: state.time || null,
  };
}

function compactBlock(block) {
  if (!block || typeof block !== 'object') return block;
  const out = {
    x: block.pos?.x ?? block.x,
    y: block.pos?.y ?? block.y,
    z: block.pos?.z ?? block.z,
    name: block.name,
  };
  if (block.properties && typeof block.properties === 'object' && Object.keys(block.properties).length > 0) {
    out.properties = block.properties;
  }
  if (block.boundingBox && block.boundingBox !== 'block') out.boundingBox = block.boundingBox;
  if (block.liquid) out.liquid = true;
  if (block.replaceable) out.replaceable = true;
  return out;
}

export async function describeScene(agent, args = {}) {
  const backend = agent._requireCapability('state');
  const radius = clampInt(args.radius, 2, 10, 4);
  const yDown = clampInt(args.yDown, 1, 6, 2);
  const yUp = clampInt(args.yUp, 1, 8, 4);
  const state = await backend.state();
  if (!state?.position || state.inWorld === false) return { ok: true, action: 'describe_scene', inWorld: false, state: compactState(state), blocks: [], entities: [], hazards: [] };
  const origin = state.blockPosition || { x: Math.floor(state.position.x), y: Math.floor(state.position.y), z: Math.floor(state.position.z) };
  const scope = agent.session ? scopeFromAgent(agent, state) : agent.incidents?.activeScope;
  const rememberedHazardsRaw = typeof agent.incidents?.activeHazards === 'function'
    ? (agent.incidents.activeHazards({ scope, limit: 100 }) || [])
    : typeof agent.incidents?.recent === 'function'
      ? (agent.incidents.recent({ scope, limit: 100 }).hazards || [])
      : [];
  const rememberedHazards = rememberedHazardsRaw
    .map((hazard) => ({
      ...hazard,
      distance: distance(hazard.position, origin),
    }))
    .filter((hazard) => hazard.position
      && Math.hypot(
        Number(hazard.position.x) - origin.x,
        Number(hazard.position.z) - origin.z,
      ) <= radius + 2
      && Math.abs(hazard.position.y - origin.y) <= Math.max(yDown, yUp) + 3)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 64);
  const positions = [];
  for (let y = origin.y - yDown; y <= origin.y + yUp; y++) {
    for (let z = origin.z - radius; z <= origin.z + radius; z++) {
      for (let x = origin.x - radius; x <= origin.x + radius; x++) positions.push({ x, y, z });
    }
  }
  const exact = [];
  for (let i = 0; i < positions.length; i += 1024) {
    const res = await backend.blocksAt({ positions: positions.slice(i, i + 1024) });
    exact.push(...(Array.isArray(res) ? res : (res?.blocks || [])));
  }
  const nonAir = exact.filter((b) => !b?.isAir && normalizeItemName(b?.name || '') !== 'air');
  const blockCounts = {};
  for (const block of nonAir) {
    const name = normalizeItemName(block.name);
    blockCounts[name] = (blockCounts[name] || 0) + 1;
  }
  const entitiesObs = await backend.observe({ radius, entityRadius: Math.max(12, radius * 3), includeBlocks: false, includeEntities: true, includeInventory: args.includeInventory !== false, chatLimit: clampInt(args.chatLimit, 0, 20, 5) }).catch(() => null);
  const entities = (entitiesObs?.nearbyEntities?.entities || []).slice(0, 64);
  const interactables = nonAir.filter((b) => isOpenableBlock(b) || INTERACTABLE_RE.test(normalizeItemName(b.name))).sort((a, b) => distance(a, origin) - distance(b, origin)).slice(0, 64).map(compactBlock);
  const hazards = nonAir.filter((b) => isHazardBlockName(b) || normalizeItemName(b.name) === 'void').sort((a, b) => distance(a, origin) - distance(b, origin)).slice(0, 64).map(compactBlock);
  const hostileEntities = entities.filter((e) => !isPlayerSource(e) && (isHostileEntityName(e.name) || agent.incidents?.isKnownEntityHostile?.(e.name, scope))).slice(0, 16);
  let lineOfSight = null;
  if (typeof backend.raycast === 'function') {
    lineOfSight = await backend.raycast({ yaw: state.yaw ?? state.yawDeg, pitch: state.pitch ?? state.pitchDeg, maxDistance: Number(args.maxDistance) || 32 }).catch((error) => ({ ok: false, error: error.message }));
  }
  const exactBlocks = args.includeBlocks === false
    ? []
    : nonAir
      .sort((a, b) => distance(a, origin) - distance(b, origin))
      .slice(0, clampInt(args.maxBlocks, 1, 1000, 80))
      .map(compactBlock);
  const result = {
    ok: true,
    action: 'describe_scene',
    capturedAt: new Date().toISOString(),
    origin,
    state: compactState(state),
    serverMods: agent.serverMods?.summary(),
    inventory: args.includeInventory === false ? null : (entitiesObs?.inventory || null),
    chat: entitiesObs?.chat || [],
    blocks: exactBlocks,
    blockCounts,
    blockSample: { total: nonAir.length, scanned: positions.length, radius, yDown, yUp, truncated: nonAir.length > exactBlocks.length },
    interactables,
    hazards,
    rememberedHazards,
    entities,
    hostileEntities,
    warnings: [
      ...(typeof state.health === 'number' && state.health <= 10 ? [{ code: 'LOW_HEALTH', message: `health=${state.health}` }] : []),
      ...(typeof state.food === 'number' && state.food <= 8 ? [{ code: 'LOW_FOOD', message: `food=${state.food}` }] : []),
      ...(hostileEntities.length ? [{ code: 'HOSTILES_NEARBY', count: hostileEntities.length }] : []),
      ...(hazards.length ? [{ code: 'HAZARDS_NEARBY', count: hazards.length }] : []),
      ...(rememberedHazards.length ? [{ code: 'REMEMBERED_HAZARDS_NEARBY', count: rememberedHazards.length }] : []),
    ],
    lineOfSight,
  };
  if (args.includeView === true) result.view = await captureWorldView(agent, { radius: Math.min(radius + 2, 12), yDown, yUp });
  return result;
}

