/**
 * Unified 3D World View & Live Dashboard Snapshot Builders.
 *
 * `captureWorldView(agent, opts)` extracts a compact, surface-culled 3D voxel
 * volume around the bot + live bot pose + nearby entities + active navigation
 * path + home waypoint. Works across both Mineflayer (direct in-memory world
 * reads) and HeadlessMC / mock backends (batched `blocksAt` fallback).
 */
import { scopeFromAgent } from './memory/scope.js';
import { Vec3 } from 'vec3';
import { clampInt } from './util.js';
import { isHostileEntityName, normalizeItemName } from './smelting-data.js';
import { describeBlock, describeEntity, describeItem } from './item-localization.js';

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air', '']);

const TRANSPARENT_BLOCK_RE = /(water|lava|leaves|glass|ice|torch|lantern|chest|bed|fence|wall$|slab|stairs|door|trapdoor|sign|flower|poppy|dandelion|tulip|orchid|allium|daisy|cornflower|lily|rose|fern|short_grass|tall_grass|seagrass|kelp|wheat|carrots|potatoes|beetroots|nether_wart|carpet|rail|vine|snow$|sapling|mushroom|sugar_cane|bamboo|fire|cobweb|bars|chain|campfire|button|lever|pressure_plate|redstone_wire|repeater|comparator|brewing_stand|cauldron|anvil|hopper|ladder|scaffolding|banner|skull|head|candle|amethyst_cluster|pointed_dripstone|spore_blossom|azalea|moss_carpet|lily_pad|cactus|farmland|dirt_path|enchanting_table|lectern|stonecutter|grindstone|bell)/i;

function isAirName(name) {
  return !name || AIR_NAMES.has(name);
}

function isOpaqueName(name) {
  if (isAirName(name)) return false;
  return !TRANSPARENT_BLOCK_RE.test(name);
}

function compactBlockState(block) {
  if (!block) return null;
  let rawProperties = block.properties;
  if ((!rawProperties || typeof rawProperties !== 'object') && typeof block.getProperties === 'function') {
    try {
      rawProperties = block.getProperties();
    } catch {
      rawProperties = null;
    }
  }
  const properties = rawProperties && typeof rawProperties === 'object'
    ? Object.fromEntries(Object.entries(rawProperties).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)))
    : null;
  const result = {};
  if (Number.isInteger(block.stateId)) result.stateId = block.stateId;
  if (properties && Object.keys(properties).length) result.properties = properties;
  return Object.keys(result).length ? result : null;
}

function classifyEntity(e) {
  if (e.player || e.type === 'player') return 'player';
  const n = normalizeItemName(e.name);
  if (n === 'item' || e.itemName) return 'item';
  if (isHostileEntityName(n)) return 'hostile';
  return 'passive';
}

function extractActivePath(backend) {
  const nav = backend?.nav?.store?.active || backend?.driver?.store?.active || null;
  if (!nav || nav.state !== 'running') return { path: [], goal: null, taskType: null };
  const next = nav._lastPath?.next || nav.progress?.path?.next || [];
  const path = Array.isArray(next)
    ? next
        .filter((n) => n && Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.z))
        .slice(0, 48)
        .map((n) => ({ x: n.x, y: n.y, z: n.z }))
    : [];
  const g = nav.goal || nav._goal || null;
  const goal = g && Number.isFinite(g.x) && Number.isFinite(g.z)
    ? { x: g.x, y: Number.isFinite(g.y) ? g.y : null, z: g.z }
    : null;
  return { path, goal, taskType: nav.type || null };
}

function extractHomeWaypoint(agent, dimension) {
  try {
    if (!agent?.skills?.waypoints || !agent?.session) return null;
    const scope = scopeFromAgent(agent, { dimension });
    const wp = agent.skills.waypoints.get({ ...scope, worldId: scope.worldId || null, name: 'home' });
    return wp ? { x: wp.x, y: wp.y, z: wp.z, name: wp.name } : null;
  } catch {
    return null;
  }
}

function encodeSurfaceGrid({ grid, stateGrid, sizeX, sizeY, sizeZ, radius, yDown }) {
  const palette = [];
  const paletteIndex = new Map();
  const voxels = [];
  const voxelStates = [];
  const idx = (ix, iy, iz) => (iy * sizeZ + iz) * sizeX + ix;

  const isNeighborOpaque = (ix, iy, iz) => {
    if (ix < 0 || ix >= sizeX || iy < 0 || iy >= sizeY || iz < 0 || iz >= sizeZ) return false;
    const name = grid[idx(ix, iy, iz)];
    return isOpaqueName(name);
  };

  for (let iy = 0; iy < sizeY; iy++) {
    for (let iz = 0; iz < sizeZ; iz++) {
      for (let ix = 0; ix < sizeX; ix++) {
        const name = grid[idx(ix, iy, iz)];
        if (isAirName(name)) continue;

        // Keep transparent/special blocks and any solid block with at least one non-opaque neighbor
        const exposed = !isOpaqueName(name)
          || !isNeighborOpaque(ix + 1, iy, iz)
          || !isNeighborOpaque(ix - 1, iy, iz)
          || !isNeighborOpaque(ix, iy + 1, iz)
          || !isNeighborOpaque(ix, iy - 1, iz)
          || !isNeighborOpaque(ix, iy, iz + 1)
          || !isNeighborOpaque(ix, iy, iz - 1);

        if (!exposed) continue;

        let pi = paletteIndex.get(name);
        if (pi === undefined) {
          pi = palette.length;
          palette.push(name);
          paletteIndex.set(name, pi);
        }
        voxels.push(ix - radius, iy - yDown, iz - radius, pi);
        const blockState = stateGrid?.[idx(ix, iy, iz)];
        if (blockState) {
          voxelStates.push({
            x: ix - radius,
            y: iy - yDown,
            z: iz - radius,
            name,
            ...blockState,
          });
        }
      }
    }
  }
  return { palette, voxels, voxelStates };
}

export async function captureWorldView(agent, args = {}) {
  const backend = agent?.backend;
  if (!backend || !backend.connected) {
    return {
      ok: true,
      connected: false,
      inWorld: false,
      bot: null,
      origin: null,
      palette: [],
      voxels: [],
      voxelCount: 0,
      voxelStates: [],
      entities: [],
      hazards: [],
      path: [],
      goal: null,
      home: null,
    };
  }

  const st = await Promise.resolve().then(() => backend.state()).catch(() => null);
  if (!st || !st.inWorld || !st.position) {
    return {
      ok: true,
      connected: !!backend.connected,
      inWorld: false,
      bot: null,
      origin: null,
      palette: [],
      voxels: [],
      voxelCount: 0,
      voxelStates: [],
      entities: [],
      hazards: [],
      path: [],
      goal: null,
      home: null,
    };
  }

  const isDirectMineflayer = backend.name === 'mineflayer' && typeof backend.bot?.blockAt === 'function';
  const maxRadius = isDirectMineflayer ? 14 : 8;
  const defaultRadius = isDirectMineflayer ? 9 : 6;
  const radius = clampInt(args.radius, 3, maxRadius, defaultRadius);
  const yDown = clampInt(args.yDown, 2, isDirectMineflayer ? 10 : 5, isDirectMineflayer ? 5 : 4);
  const yUp = clampInt(args.yUp, 3, isDirectMineflayer ? 12 : 7, isDirectMineflayer ? 7 : 5);

  const ox = Math.floor(st.position.x);
  const oy = Math.floor(st.position.y);
  const oz = Math.floor(st.position.z);
  const sizeX = radius * 2 + 1;
  const sizeY = yDown + yUp + 1;
  const sizeZ = radius * 2 + 1;
  const grid = new Array(sizeX * sizeY * sizeZ).fill('');
  const stateGrid = new Array(sizeX * sizeY * sizeZ).fill(null);
  const idx = (ix, iy, iz) => (iy * sizeZ + iz) * sizeX + ix;

  if (isDirectMineflayer) {
    const bot = backend.bot;
    const cursor = new Vec3(0, 0, 0);
    for (let dy = -yDown; dy <= yUp; dy++) {
      const wy = oy + dy;
      const iy = dy + yDown;
      for (let dz = -radius; dz <= radius; dz++) {
        const wz = oz + dz;
        const iz = dz + radius;
        for (let dx = -radius; dx <= radius; dx++) {
          cursor.x = ox + dx;
          cursor.y = wy;
          cursor.z = wz;
          const b = bot.blockAt(cursor, false);
          if (!b || !b.name) continue;
          const name = normalizeItemName(b.name);
          if (!isAirName(name)) {
            const cell = idx(dx + radius, iy, dz + radius);
            grid[cell] = name;
            stateGrid[cell] = compactBlockState(b);
          }
        }
      }
    }
  } else if (typeof backend.blocksAt === 'function') {
    const positions = [];
    for (let dy = -yDown; dy <= yUp; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
          positions.push({ x: ox + dx, y: oy + dy, z: oz + dz });
        }
      }
    }
    const chunkSize = 1024;
    for (let i = 0; i < positions.length; i += chunkSize) {
      const slice = positions.slice(i, i + chunkSize);
      const res = await Promise.resolve().then(() => backend.blocksAt({ positions: slice })).catch(() => null);
      for (const b of res?.blocks || []) {
        if (!b || b.isAir) continue;
        const name = normalizeItemName(b.name);
        if (isAirName(name)) continue;
        const ix = b.x - ox + radius;
        const iy = b.y - oy + yDown;
        const iz = b.z - oz + radius;
        if (ix >= 0 && ix < sizeX && iy >= 0 && iy < sizeY && iz >= 0 && iz < sizeZ) {
          const cell = idx(ix, iy, iz);
          grid[cell] = name;
          stateGrid[cell] = compactBlockState(b);
        }
      }
    }
  }

  const { palette, voxels, voxelStates } = encodeSurfaceGrid({ grid, stateGrid, sizeX, sizeY, sizeZ, radius, yDown });

  // Entities around the bot
  const entityRadius = Math.max(radius + 6, 18);
  let entities = [];
  if (typeof backend.observe === 'function') {
    const obs = await Promise.resolve()
      .then(() => backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius, chatLimit: 0 }))
      .catch(() => null);
    const selfName = String(st.username || '').toLowerCase();
    entities = (obs?.nearbyEntities?.entities || [])
      .filter((e) => e?.position && String(e.username || '').toLowerCase() !== selfName)
      .slice(0, 64)
      .map((e) => {
        const kind = classifyEntity(e);
        const info = kind === 'player' ? null : describeEntity(e.name);
        return {
          id: e.id,
          name: e.username || e.displayName || e.name || 'entity',
          rawName: e.name || null,
          zhName: kind === 'player' ? null : (e.zhName || info?.zhName || null),
          description: kind === 'player' ? null : (e.description || info?.description || null),
          kind,
          position: e.position,
          distance: e.distance ?? null,
          health: e.health ?? null,
        };
      });
  }

  const paletteLabels = {};
  for (const name of palette) {
    const info = describeBlock(name);
    if (info?.zhName) paletteLabels[name] = info.zhName;
  }

  const heldName = st.heldItem?.name || null;
  const heldInfo = heldName ? describeItem(heldName) : null;
  const dimension = st.game?.dimension || st.dimension || 'overworld';
  const { path, goal, taskType } = extractActivePath(backend);
  const home = extractHomeWaypoint(agent, dimension);
  const incidentScope = backend._worldMemoryScope?.() || agent.incidents?.activeScope || null;
  const rememberedHazards = typeof agent.incidents?.activeHazards === 'function'
    ? agent.incidents.activeHazards({ scope: incidentScope, limit: 100 }) || []
    : typeof agent.incidents?.recent === 'function'
      ? agent.incidents.recent({ scope: incidentScope, limit: 100 }).hazards || []
    : [];
  const hazards = rememberedHazards
    .map((hazard) => ({
      ...hazard,
      distance: Math.hypot(
        Number(hazard.position?.x || 0) - st.position.x,
        Number(hazard.position?.y || 0) - st.position.y,
        Number(hazard.position?.z || 0) - st.position.z,
      ),
    }))
    .filter((hazard) => hazard.position
      && Math.hypot(
        Number(hazard.position.x) - st.position.x,
        Number(hazard.position.z) - st.position.z,
      ) <= radius + 2
      && Math.abs(hazard.position.y - st.position.y) <= Math.max(yDown, yUp) + 3)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 64);

  return {
    ok: true,
    connected: true,
    inWorld: true,
    capturedAt: new Date().toISOString(),
    backend: backend.name,
    origin: { x: ox, y: oy, z: oz },
    radius,
    yDown,
    yUp,
    bot: {
      username: st.username || st.playerName || 'AgentBot',
      position: st.position,
      yawDeg: st.yawDeg ?? 0,
      pitchDeg: st.pitchDeg ?? 0,
      health: st.health ?? null,
      food: st.food ?? null,
      oxygen: st.oxygen ?? null,
      onGround: st.onGround ?? null,
      heldItem: heldName,
      heldItemZh: st.heldItem?.zhName || heldInfo?.zhName || null,
      heldItemDesc: st.heldItem?.description || heldInfo?.description || null,
      dimension,
      gameMode: st.game?.gameMode || st.gameMode || null,
      timeOfDay: st.time?.timeOfDay ?? null,
      isDay: st.time?.isDay ?? true,
      isRaining: st.weather?.isRaining ?? false,
    },
    palette,
    paletteLabels,
    voxels,
    voxelCount: voxels.length / 4,
    voxelStates,
    entities,
    hazards,
    path,
    goal,
    taskType,
    home,
  };
}

export async function buildDashboardSnapshot(agent) {
  const status = await agent.status().catch((e) => ({ connected: false, inWorld: false, statusError: e.message }));
  const backend = agent.backend;
  const connected = !!status.connected;
  const inWorld = !!status.inWorld;

  let inventory = null;
  if (connected && inWorld && typeof backend?.inventory === 'function') {
    const rawInv = await Promise.resolve().then(() => backend.inventory()).catch(() => null);
    if (rawInv) {
      const enrich = (it) => {
        if (!it || !it.name) return it;
        if (it.zhName && it.description) return it;
        const info = describeItem(it.name);
        return {
          ...it,
          ...(it.zhName || info.zhName ? { zhName: it.zhName || info.zhName } : {}),
          ...(it.description || info.description ? { description: it.description || info.description } : {}),
        };
      };
      const items = Array.isArray(rawInv.items) ? rawInv.items.map(enrich) : rawInv.items;
      const armor = Array.isArray(rawInv.armor) ? rawInv.armor.map(enrich) : rawInv.armor;
      const itemMeta = {};
      for (const it of [...(items || []), ...(armor || [])]) {
        if (!it?.name || itemMeta[it.name]) continue;
        if (it.zhName || it.description) {
          itemMeta[it.name] = { zhName: it.zhName || null, description: it.description || null };
        }
      }
      for (const name of Object.keys(rawInv.counts || {})) {
        if (itemMeta[name]) continue;
        const info = describeItem(name);
        if (info.zhName || info.description) {
          itemMeta[name] = { zhName: info.zhName || null, description: info.description || null };
        }
      }
      inventory = { ...rawInv, items, armor, itemMeta };
    }
  }

  let nav = { active: false, paused: false, task: null, recent: [], config: null };
  if (connected && backend) {
    const navObj = backend.nav || backend.driver || null;
    if (navObj?.status) {
      const ns = await Promise.resolve()
        .then(() => navObj.status({ probe: false }))
        .catch(() => null);
      if (ns) {
        nav = {
          active: !!ns.active,
          paused: !!ns.paused,
          task: ns.task || null,
          recent: ns.recent || [],
          config: ns.config || null,
          state: ns.state || null,
        };
      }
    }
  }

  const idleStatus = await agent.idle.handle({ action: 'status' }).catch(() => agent.idle.summary());
  const idlePresets = agent.idle.listPresets();
  const queueStatus = await agent.queue.handle({ action: 'status' }).catch(() => ({
    state: 'idle', running: false, paused: false, pendingCount: 0, completedCount: 0, pendingSteps: [], completedSteps: [],
  }));
  const tools = agent.tools.snapshot({ capabilities: status.capabilities || null });

  const serverKey = agent.session ? `${agent.session.host || 'local'}:${agent.session.port || 25565}` : null;
  const memoryScope = scopeFromAgent(agent, status);
  let memoryHub = null;
  try {
    const stats = agent.memoryHub?.stats?.({ scope: memoryScope });
    if (stats) {
      memoryHub = {
        scope: memoryScope,
        world: stats.domains?.world?.entries ?? 0,
        experiences: stats.domains?.experience?.entries ?? 0,
        embedded: stats.domains?.experience?.embedded ?? 0,
        hazards: stats.domains?.incidents?.hazards ?? 0,
        incidents: stats.domains?.incidents?.incidents ?? 0,
        chests: stats.domains?.chests?.containers ?? 0,
        episodes: stats.episodes?.entries ?? 0,
        rag: {
          mode: stats.rag?.mode || 'local_bm25',
          remoteConfigured: Boolean(stats.rag?.remoteConfigured),
          embeddingModel: stats.rag?.embeddingModel || null,
          cachedVectors: stats.rag?.cachedVectors ?? 0,
        },
      };
    }
  } catch {
    memoryHub = null;
  }
  const waypoints = serverKey && agent.skills?.waypoints
    ? agent.skills.waypoints.list(memoryScope)
    : [];
  const chestMemoryCount = serverKey && agent.skills?.chestMemory
    ? agent.skills.chestMemory.listNearby({ ...memoryScope, origin: status.blockPosition || { x: 0, y: 64, z: 0 }, radius: 10000 }).length
    : 0;
  const moddedReg = backend?.moddedRegistry || backend?.bot?._moddedRegistry || null;
  const moddedSummary = moddedReg
    ? {
        loaded: true,
        blocks: moddedReg.blocks?.length ?? moddedReg.summary?.blocks ?? null,
        items: moddedReg.items?.length ?? moddedReg.summary?.items ?? null,
        entities: moddedReg.entities?.length ?? moddedReg.summary?.entities ?? null,
        recipes: moddedReg.recipes?.length ?? moddedReg.summary?.recipes ?? null,
        mods: moddedReg.mods?.slice?.(0, 20) || [],
      }
    : { loaded: false };

  const webhooks = agent.events?.handle
    ? await Promise.resolve().then(() => agent.events.handle({ action: 'list_webhooks' })).catch(() => ({ webhooks: [] }))
    : { webhooks: [] };
  const eventsPoll = agent.events.poll({ sinceId: 0, limit: 60 });

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    status,
    inventory,
    nav,
    idle: {
      ...idleStatus,
      presets: idlePresets,
    },
    queue: queueStatus,
    companion: agent.companion?.summary?.() || null,
    tools,
    extensions: {
      adapters: agent.registry.list(),
      webhooks: webhooks.webhooks || [],
      companionWebhooks: agent.companion?.listWebhooks?.()?.webhooks || [],
      waypoints,
      chestMemoryCount,
      memoryHub,
      cacheEntries: status.cache?.entries ?? 0,
      moddedRegistry: moddedSummary,
      sseClients: agent.events?._sseListeners?.size ?? 0,
      companionStreamClients: agent.companion?._wakeupListeners?.size ?? 0,
    },
    events: {
      lastId: eventsPoll.lastId,
      items: eventsPoll.events.slice(-40),
    },
  };
}
