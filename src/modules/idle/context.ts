/**
 * Idle context digest (`buildIdleContextDigest`).
 *
 * Produces a compact, token-efficient snapshot of progression (tools/gear),
 * known facilities/chests, environment, owner/online players and optional
 * perception hotspots/threats so the Worker can design a tailored IdlePlan in
 * one reasoning turn. Every input arrives through injected ports.
 */
import { normalizeScope } from '../memory/index.ts';
import type { MemoryScope } from '../memory/index.ts';
import type { IdleContextDeps, IdleContextDigestOptions } from './ports.ts';
import {
  isRecord,
  readIdleState,
  readInventory,
  readVec3,
  toFiniteNumber,
  toText,
} from './state.ts';
import type {
  IdleContextDigest,
  IdleContextFacility,
  IdleContextHotspot,
  IdleContextIdleDigest,
  IdleContextInventoryDigest,
  IdleContextPerceptionDigest,
  IdleContextPlayersDigest,
  IdleContextThreat,
  IdleContextVitalsDigest,
  IdleContextWorldFacilitiesDigest,
  IdleInventoryView,
  IdleVec3,
} from './types.ts';
import { defaultIdleKnowledgePort } from './adapters.ts';

async function safely<T>(call: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await Promise.resolve(call());
  } catch {
    return fallback;
  }
}

function summarizeToolsAndGear(inv: IdleInventoryView, deps: IdleContextDeps): IdleContextInventoryDigest {
  const knowledge = deps.knowledge;
  let bestPickaxe: string | null = null;
  let bestPickScore = 0;
  let bestWeapon: string | null = null;
  let bestWeaponScore = 0;
  let foodCount = 0;
  for (const item of inv.items) {
    const name = item.name;
    const pickScore = knowledge.scoreEquipmentItem(name, 'pickaxe');
    if (pickScore > bestPickScore) {
      bestPickScore = pickScore;
      bestPickaxe = name;
    }
    const weaponScore = knowledge.scoreEquipmentItem(name, 'sword');
    if (weaponScore > bestWeaponScore) {
      bestWeaponScore = weaponScore;
      bestWeapon = name;
    }
    if (knowledge.foodScore(name) > 0) foodCount += item.count;
  }
  const topItems = Object.entries(inv.counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([name, count]) => `${name}x${count}`);
  return {
    emptySlots: inv.emptySlots,
    bestPickaxe,
    bestWeapon,
    armorPieces: inv.armor.filter((piece) => piece.name !== '').length,
    foodCount,
    topItems,
  };
}

function digestFromPerception(
  rawHotspots: unknown,
  rawThreats: unknown,
  ownerPosition: IdleVec3 | null,
): IdleContextPerceptionDigest {
  const hotspots: IdleContextHotspot[] = [];
  if (Array.isArray(rawHotspots)) {
    for (const raw of rawHotspots.slice(0, 12)) {
      if (!isRecord(raw)) continue;
      hotspots.push({
        kind: toText(raw['kind'] ?? raw['type'] ?? raw['preset'], 'place'),
        label: toText(raw['label'] ?? raw['name'], '') || null,
        position: readVec3(raw['position'] ?? raw['origin']),
        affiliation: toText(raw['affiliation'] ?? raw['owner'], '') || null,
      });
    }
  }
  const threats: IdleContextThreat[] = [];
  if (Array.isArray(rawThreats)) {
    for (const raw of rawThreats.slice(0, 12)) {
      if (!isRecord(raw)) continue;
      const targetRaw = raw['target'];
      let target: string | null = null;
      if (isRecord(targetRaw)) target = toText(targetRaw['name'] ?? targetRaw['id'], '') || null;
      else target = toText(targetRaw, '') || null;
      const distance = toFiniteNumber(raw['distance']);
      threats.push({
        target,
        priority: toText(raw['priority'], '') || null,
        distance,
      });
    }
  }
  return { hotspots, threats, ownerPosition };
}

/**
 * Builds the Worker-facing idle context digest from injected world/memory/
 * inventory/perception ports. Never throws on port failures: unavailable
 * sections degrade to empty/default values.
 */
export async function buildIdleContextDigest(
  deps: IdleContextDeps,
  options: IdleContextDigestOptions = {},
): Promise<IdleContextDigest> {
  const scope: MemoryScope = normalizeScope(deps.scope);
  const rawState = await safely<unknown>(() => deps.world.readState(), null);
  const state = rawState === null || rawState === undefined ? null : readIdleState(rawState);
  const rawInventory = await safely<unknown>(() => deps.inventory.snapshot(), null);
  const inventory = readInventory(rawInventory);
  const inventoryDigest = summarizeToolsAndGear(inventory, deps);

  const structures = deps.worldMemory
    ? await safely<readonly unknown[]>(
      () => Promise.resolve(deps.worldMemory?.findStructures({ scope, limit: 16 }) ?? []),
      [],
    )
    : [];
  const placements = deps.worldMemory?.findPlacements
    ? await safely<readonly unknown[]>(
      () => Promise.resolve(deps.worldMemory?.findPlacements?.({ scope, limit: 16 }) ?? []),
      [],
    )
    : [];

  const facilityKinds = new Set<string>();
  const facilities: IdleContextFacility[] = [];
  for (const raw of structures) {
    if (!isRecord(raw)) continue;
    const kind = toText(raw['preset'] ?? raw['kind'] ?? raw['name'], 'structure') || 'structure';
    facilityKinds.add(kind);
    facilities.push({
      kind,
      origin: readVec3(raw['origin']) ?? readVec3(raw['center']),
    });
  }
  const stations: Record<string, number> = {};
  for (const raw of placements) {
    if (!isRecord(raw)) continue;
    const kind = toText(raw['kind'] ?? raw['block'], 'station') || 'station';
    stations[kind] = (stations[kind] ?? 0) + 1;
  }

  let indexedChests: number | null = null;
  if (deps.chestMemory) {
    const count = await safely<number | null>(
      () => Promise.resolve(deps.chestMemory?.countNearby({ scope, radius: null }) ?? null),
      null,
    );
    indexedChests = count;
  }
  const hasFarm = facilityKinds.has('crop_farm') || facilities.some((facility) => /farm/i.test(facility.kind));
  const hasShelter = facilityKinds.has('starter_shelter')
    || facilities.some((facility) => /shelter|house|base/i.test(facility.kind));
  const hasAnimalPen = facilityKinds.has('animal_pen')
    || facilities.some((facility) => /pen|barn/i.test(facility.kind));
  const homeWaypoint = options.homeWaypoint ?? null;
  const worldFacilities: IdleContextWorldFacilitiesDigest = {
    hasHomeWaypoint: homeWaypoint !== null && homeWaypoint !== '',
    homeWaypoint: homeWaypoint === '' ? null : homeWaypoint,
    hasFarm,
    hasShelter,
    hasAnimalPen,
    facilities: facilities.slice(0, 8),
    stations,
    indexedChests,
  };

  const selfName = state ? state.username.toLowerCase() : '';
  const onlinePlayers = state
    ? state.players.filter((player) => player.toLowerCase() !== selfName)
    : [];

  const ownerInfo = deps.perception?.owner
    ? await safely<unknown>(() => Promise.resolve(deps.perception?.owner?.() ?? null), null)
    : null;
  let owner: string | null = null;
  let ownerOnline = onlinePlayers.length > 0;
  let ownerPosition: IdleVec3 | null = null;
  if (isRecord(ownerInfo)) {
    owner = toText(ownerInfo['name'], '') || null;
    ownerPosition = readVec3(ownerInfo['position']);
    const explicit = ownerInfo['online'];
    if (typeof explicit === 'boolean') ownerOnline = explicit;
    else {
      const ownerKey = owner;
      if (ownerKey !== null) {
        ownerOnline = onlinePlayers.some((player) => player.toLowerCase() === ownerKey.toLowerCase());
      }
    }
  }
  const players: IdleContextPlayersDigest = {
    online: onlinePlayers.slice(0, 12),
    owner,
    ownerOnline,
  };

  const rawHotspots = deps.perception?.hotspots
    ? await safely<unknown>(() => Promise.resolve(deps.perception?.hotspots?.() ?? []), [])
    : [];
  const rawThreats = deps.perception?.threats
    ? await safely<unknown>(() => Promise.resolve(deps.perception?.threats?.() ?? []), [])
    : [];
  const perception = digestFromPerception(rawHotspots, rawThreats, ownerPosition);

  const vitals: IdleContextVitalsDigest | null = state
    ? {
      inWorld: state.inWorld,
      position: state.position
        ? { x: Math.round(state.position.x), y: Math.round(state.position.y), z: Math.round(state.position.z) }
        : null,
      dimension: state.dimension === '' ? null : state.dimension,
      gameMode: state.gameMode === '' ? null : state.gameMode,
      health: Math.round(state.health * 10) / 10,
      food: state.food,
      isDay: state.isDay,
      raining: state.isRaining,
      thundering: state.thundering,
    }
    : null;

  const idleSummary = options.idleSummary ?? null;
  const idle: IdleContextIdleDigest | null = idleSummary
    ? {
      enabled: idleSummary.enabled,
      active: idleSummary.active,
      preset: idleSummary.preset,
      lifecycleState: idleSummary.lifecycleState,
      reflexes: idleSummary.reflexes,
      currentPlan: options.currentPlan ?? idleSummary.plan,
    }
    : null;

  const savedPlans = options.savedPlans ?? [];
  const savedIdleTools = options.savedIdleTools ?? [];
  const availableBehaviors = options.availableBehaviors ?? [];
  return {
    generatedAt: deps.clock.nowIso(),
    reason: options.reason ?? null,
    vitals,
    inventory: inventoryDigest,
    worldFacilities,
    players,
    perception,
    idle,
    savedPlans,
    savedIdleTools,
    availableBehaviors,
  };
}

/** Small helper used by adapters/tests to keep the default knowledge import explicit. */
export function idleContextKnowledgePort(): typeof defaultIdleKnowledgePort {
  return defaultIdleKnowledgePort;
}
