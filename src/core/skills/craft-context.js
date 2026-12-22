import { clampInt } from '../util.js';
import { posKey } from './chest-memory.js';
import { CONTAINER_BLOCKS, FURNACE_BLOCKS, normalizeItemName } from '../smelting-data.js';

export async function gatherCraftContext(skills, { item, radius, inspectUnindexedChests, maxChestsToInspect }) {
  const { backend, serverKey, dimension, worldId, origin } = await skills._context();
  const targetItem = normalizeItemName(item);
  // Independent reads. Keep separate result limits so a large chest wall
  // cannot crowd a crafting table or furnace out of the nearest hits.
  const [inv, recRes, nearbyContRes, nearbyTableRes, nearbyFurnaceRes] = await Promise.all([
    backend.inventory(), backend.recipes({ item: targetItem }),
    backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 32 }),
    backend.findBlocks({ blocks: ['crafting_table'], radius, maxCount: 16 }),
    backend.findBlocks({ blocks: FURNACE_BLOCKS, radius, maxCount: 16 }),
  ]);

  const seenKeys = new Set();
  const unindexed = [];
  for (const b of nearbyContRes.blocks || []) {
    const k = posKey(b);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    if (!skills.chestMemory.get({ serverKey, dimension, worldId, pos: b })) {
      unindexed.push({ x: b.x, y: b.y, z: b.z, block: b.name, distance: b.distance });
    }
  }

  const inspectedNow = [];
  if (inspectUnindexedChests && unindexed.length) {
    const limit = clampInt(maxChestsToInspect, 1, 12, 4);
    for (const u of unindexed.slice(0, limit)) {
      try {
        const { recorded } = await skills._openContainerAt(backend, u, { block: u.block, serverKey, dimension, worldId, timeoutMs: 30000 });
        await backend.closeContainer().catch(() => {});
        inspectedNow.push(recorded);
      } catch {
        await backend.closeContainer().catch(() => {});
      }
    }
  }

  const remainingUnindexed = unindexed.filter((u) => !skills.chestMemory.get({ serverKey, dimension, worldId, pos: u }));
  const knownContainers = skills.chestMemory.listNearby({ serverKey, dimension, worldId, origin, radius })
    .filter((c) => nearbyContRes.truncated || seenKeys.has(posKey(c.pos)));

  const scope = { serverKey, dimension, worldId };
  const mergeRememberedStations = async (liveBlocks, names, maxRememberedDistance = Math.max(radius, 64)) => {
    const merged = [...(liveBlocks || [])];
    const seen = new Set(merged.map((b) => posKey(b)));
    const remembered = skills.agent.memory?.findPlacements?.({ scope, names, near: origin, maxDistance: maxRememberedDistance }) || [];
    if (!remembered.length) return merged;
    // Verify loaded remembered stations and prune any that were broken.
    const toCheck = remembered.filter((r) => !seen.has(posKey(r)));
    if (!toCheck.length) return merged;
    const checked = typeof backend.blocksAt === 'function'
      ? await backend.blocksAt({ positions: toCheck.map((r) => ({ x: r.x, y: r.y, z: r.z })) }).catch(() => null)
      : null;
    const nameSet = new Set((Array.isArray(names) ? names : [names]).map(normalizeItemName));
    for (let i = 0; i < toCheck.length; i++) {
      const r = toCheck[i];
      const actual = checked?.blocks?.[i] || null;
      if (actual && actual.loaded !== false && actual.missing !== true) {
        const actualName = normalizeItemName(actual.name || '');
        if (!nameSet.has(actualName)) {
          skills.agent.memory?.forgetPlacementAt?.({ scope, pos: r, blockName: r.name });
          continue;
        }
      }
      seen.add(posKey(r));
      merged.push({ x: r.x, y: r.y, z: r.z, name: r.name, distance: r.distance, remembered: true });
    }
    merged.sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999));
    return merged;
  };

  const allTables = await mergeRememberedStations(nearbyTableRes.blocks || [], ['crafting_table']);
  const allFurnaces = await mergeRememberedStations(nearbyFurnaceRes.blocks || [], FURNACE_BLOCKS);

  return {
    backend,
    scope,
    serverKey,
    dimension,
    origin,
    inv: inspectedNow.length ? await backend.inventory() : inv,
    recRes,
    knownContainers,
    unindexedContainers: remainingUnindexed,
    inspectedNow,
    nearbyWorkstations: {
      craftingTable: allTables[0] || null,
      craftingTables: allTables,
      furnace: allFurnaces[0] || null,
      furnaces: allFurnaces,
    },
  };
}
