/**
 * Idle Context Digest (`buildIdleContextDigest`).
 *
 * Produces a compact, token-efficient snapshot of the bot's current progression,
 * inventory/tools, known WorldMemory facilities (farms, shelters, stations),
 * indexed chests, and environment so the Worker model can design a tailored
 * IdlePlan in a single reasoning turn.
 */
import { scopeFromAgent } from '../memory/scope.js';
import { readBackendState } from '../util.js';
import { foodScore, scoreEquipmentItem } from '../smelting-data.js';

function summarizeToolsAndGear(inv) {
  const items = Array.isArray(inv?.items) ? inv.items : [];
  const armor = Array.isArray(inv?.armor) ? inv.armor : [];
  let bestPickaxe = null;
  let bestPickScore = 0;
  let bestWeapon = null;
  let bestWeaponScore = 0;
  let foodCount = 0;
  for (const it of items) {
    const name = String(it?.name || '');
    const count = Number(it?.count) || 1;
    const pickSc = scoreEquipmentItem(name, 'pickaxe');
    if (pickSc > bestPickScore) {
      bestPickScore = pickSc;
      bestPickaxe = name;
    }
    const wepSc = scoreEquipmentItem(name, 'sword');
    if (wepSc > bestWeaponScore) {
      bestWeaponScore = wepSc;
      bestWeapon = name;
    }
    if (foodScore(name) > 0) foodCount += count;
  }
  const counts = inv?.counts && typeof inv.counts === 'object'
    ? Object.entries(inv.counts)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 12)
      .map(([name, count]) => `${name}x${count}`)
    : [];

  return {
    emptySlots: typeof inv?.emptySlots === 'number' ? inv.emptySlots : null,
    bestPickaxe,
    bestWeapon,
    armorPieces: armor.filter((a) => a?.name).length,
    foodCount,
    topItems: counts,
  };
}

function summarizeWorldFacilities(agent, st) {
  const scope = scopeFromAgent(agent, st);
  const memory = agent?.memory;
  const structures = memory?.findStructures?.({ scope, limit: 16 }) ?? memory?.listStructures?.({ scope, limit: 16 }) ?? [];
  const stations = memory?.findPlacements?.({ scope, limit: 16 }) ?? memory?.listStations?.({ scope, limit: 16 }) ?? [];

  const structureKinds = new Set();
  const facilities = [];
  for (const s of structures) {
    const kind = String(s?.preset || s?.kind || s?.name || 'structure');
    structureKinds.add(kind);
    facilities.push({
      kind,
      origin: s?.origin || s?.center || null,
    });
  }

  const stationSummary = {};
  for (const st of stations) {
    const kind = String(st?.kind || st?.block || 'station');
    stationSummary[kind] = (stationSummary[kind] || 0) + 1;
  }

  const chestMemory = agent?.skills?.chestMemory;
  const indexedChests = chestMemory?.listNearby?.({ ...scope, radius: null })?.length
    ?? chestMemory?.list?.()?.length ?? chestMemory?.entries?.size ?? null;

  return {
    hasHomeWaypoint: Boolean(agent?.idle?.config?.homeWaypoint),
    homeWaypoint: agent?.idle?.config?.homeWaypoint || null,
    hasFarm: structureKinds.has('crop_farm') || facilities.some((f) => /farm/i.test(f.kind)),
    hasShelter: structureKinds.has('starter_shelter') || facilities.some((f) => /shelter|house|base/i.test(f.kind)),
    hasAnimalPen: structureKinds.has('animal_pen') || facilities.some((f) => /pen|barn/i.test(f.kind)),
    facilities: facilities.slice(0, 8),
    stations: stationSummary,
    indexedChests,
  };
}

export async function buildIdleContextDigest(agent, { reason = null, availableBehaviors = [] } = {}) {
  const backend = agent?.backend;
  const st = backend?.connected ? await readBackendState(backend).catch(() => null) : null;
  const inv = backend?.connected && typeof backend?.inventory === 'function'
    ? await backend.inventory().catch(() => null)
    : null;

  const pos = st?.position
    ? { x: Math.round(st.position.x), y: Math.round(st.position.y), z: Math.round(st.position.z) }
    : null;
  const selfName = String(st?.username || agent?.session?.username || '').toLowerCase();
  const onlinePlayers = Array.isArray(st?.players)
    ? st.players.filter((p) => String(p || '').toLowerCase() !== selfName)
    : [];
  const owner = agent?.companion?.config?.owner || null;
  const ownerOnline = owner
    ? onlinePlayers.some((p) => String(p || '').toLowerCase() === owner.toLowerCase())
    : onlinePlayers.length > 0;

  const idleSummary = agent?.idle?.summary?.() || null;
  const currentPlan = agent?.idle?.activePlanSummary?.() || null;
  const savedPlans = typeof agent?.idle?.planStore?.list === 'function'
    ? agent.idle.planStore.list().slice(0, 12)
    : [];
  const savedIdleTools = typeof agent?.tools?.listCustomTools === 'function'
    ? agent.tools.listCustomTools()
      .filter((t) => t.enabled !== false)
      .slice(0, 12)
      .map((t) => ({ name: t.name, title: t.title || t.name, kind: t.kind, tags: t.tags || [] }))
    : [];

  return {
    generatedAt: new Date().toISOString(),
    reason,
    vitals: st ? {
      inWorld: Boolean(st.inWorld),
      position: pos,
      dimension: st.game?.dimension || st.dimension || null,
      gameMode: st.game?.gameMode || st.gameMode || null,
      health: typeof st.health === 'number' ? Math.round(st.health * 10) / 10 : null,
      food: typeof st.food === 'number' ? st.food : null,
      isDay: st.time?.isDay ?? null,
      raining: Boolean(st.weather?.isRaining),
      thundering: (st.weather?.thunderState ?? 0) > 0,
    } : null,
    inventory: summarizeToolsAndGear(inv),
    worldFacilities: summarizeWorldFacilities(agent, st),
    players: {
      online: onlinePlayers.slice(0, 12),
      owner,
      ownerOnline,
    },
    idle: idleSummary ? {
      enabled: idleSummary.enabled,
      active: idleSummary.active,
      preset: idleSummary.preset,
      lifecycleState: idleSummary.lifecycleState,
      reflexes: idleSummary.reflexes,
      currentPlan,
    } : null,
    savedPlans,
    savedIdleTools,
    availableBehaviors,
  };
}
