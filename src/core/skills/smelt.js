import { AgentError, CODES } from '../errors.js';
import { clampInt } from '../util.js';
import { moveStack } from './transfer.js';
import { FUEL_ITEMS, chooseFuel, FURNACE_BLOCKS, normalizeItemName } from '../smelting-data.js';

export async function smelt(skills, args = {}) {
  const action = String(args.action || 'plan').toLowerCase();
  const { backend, serverKey, dimension, worldId, origin } = await skills._context();
  const radius = clampInt(args.radius, 4, 48, 24);
  const explicit = ['x', 'y', 'z'].some((k) => args[k] !== undefined);
  if (explicit && ![args.x, args.y, args.z].every(Number.isFinite)) {
    throw new AgentError(CODES.INVALID_ARGS, 'Furnace selection requires x,y,z');
  }
  const rec = args.item && ['start', 'plan'].includes(action)
    ? await backend.recipes({ item: normalizeItemName(args.item) }) : null;
  const input = normalizeItemName(args.input);
  const compatible = (rec?.smelting || []).filter((r) => !input || r.inputs?.includes(input));
  const stations = compatible.length ? [...new Set(compatible.map((r) => r.station || 'furnace'))] : FURNACE_BLOCKS;
  const furnaces = explicit
    ? (await backend.blocksAt({ positions: [{ x: args.x, y: args.y, z: args.z }] })).blocks.filter((b) => stations.includes(b.name))
    : (await backend.findBlocks({ blocks: stations, radius, maxCount: 16 })).blocks || [];
  let furnacePos = furnaces[0] || null;

  if (action === 'plan') {
    const inv = await backend.inventory();
    const fuelsInInv = Object.keys(FUEL_ITEMS).filter((f) => (inv.counts?.[f] || 0) > 0).map((f) => ({ item: f, count: inv.counts[f] }));
    return {
      ok: true,
      action: 'plan',
      item: args.item ? normalizeItemName(args.item) : null,
      furnacesFound: furnaces.length,
      nearestFurnace: furnacePos,
      smeltingRecipes: rec?.smelting || [],
      fuelsInInventory: fuelsInInv,
    };
  }

  // A furnace that was placed by the bot can be broken by terrain updates,
  // an accidental cleanup or a server-side block event while it is cooking.
  // Its contents then become item entities. Recover those entities before
  // reporting that the furnace is simply missing. This keeps smelting from
  // silently losing iron or fuel and also repairs stale ChestMemory entries.
  if (!furnacePos && action === 'collect') {
    const remembered = skills.chestMemory.listNearby({ serverKey, dimension, worldId, origin, radius })
      .filter((entry) => stations.includes(entry.block))
      .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))[0] || null;
    if (remembered) {
      const checked = await backend.blocksAt({ positions: [remembered.pos] }).catch(() => ({ blocks: [] }));
      const actual = checked.blocks?.[0];
      if (actual && stations.includes(actual.name)) {
        furnacePos = actual;
      } else {
        skills.chestMemory.remove({ serverKey, dimension, worldId, pos: remembered.pos });
      }
    }
    if (!furnacePos) {
      const recovered = await skills.inventory({ action: 'collect', radius: Math.min(radius, 16), max: 16 }).catch(() => null);
      const collected = recovered?.collected || {};
      const wanted = args.item ? normalizeItemName(args.item) : null;
      const matched = !wanted || Object.prototype.hasOwnProperty.call(collected, wanted);
      if (Object.keys(collected).length && matched) {
        return {
          ok: true,
          action: 'collect',
          pos: remembered?.pos || null,
          collected,
          recoveredFromDroppedStation: true,
          stationMissing: true,
          inventory: recovered.inventory,
        };
      }
    }
  }

  if (!furnacePos && !explicit && action === 'start' && args.allowPlaceFurnace === true && stations.includes('furnace')) {
    furnacePos = await skills._placeWorkstationNearby(backend, 'furnace');
  }
  if (!furnacePos) throw new AgentError(CODES.ACTION_FAILED, explicit
    ? 'No compatible furnace at the specified coordinates'
    : `No compatible furnace within ${radius} blocks`, { stations });

  if (action === 'status') {
    await skills._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension, worldId });
    try {
      const cont = await backend.container();
      return {
        ok: true,
        action: 'status',
        pos: furnacePos,
        input: cont.slots?.[0]?.item || null,
        fuel: cont.slots?.[1]?.item || null,
        output: cont.slots?.[2]?.item || null,
      };
    } finally {
      await backend.closeContainer().catch(() => {});
    }
  }

  if (action === 'collect') {
    const invBefore = (await backend.inventory()).counts || {};
    await skills._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension, worldId });
    try {
      const cont = await backend.container();
      if (cont.slots?.[2]?.item && (!args.item || normalizeItemName(cont.slots[2].item.name) === normalizeItemName(args.item))) {
        await backend.click({ slot: 2, button: 0, mode: 'quick_move' });
      }
    } finally {
      await backend.closeContainer().catch(() => {});
    }
    const invAfter = await backend.inventory();
    const collected = {};
    for (const [k, v] of Object.entries(invAfter.counts || {})) {
      const d = v - (invBefore[k] || 0);
      if (d > 0) collected[k] = d;
    }
    return { ok: Object.keys(collected).length > 0, action: 'collect', pos: furnacePos, collected, inventory: invAfter };
  }

  if (action === 'start') {
    const inv = await backend.inventory();
    const inputs = compatible.filter((r) => (r.station || 'furnace') === furnacePos.name).flatMap((r) => r.inputs || []);
    const inputItem = input || inputs.sort((a, b) => (inv.counts?.[b] || 0) - (inv.counts?.[a] || 0))[0];
    if (!inputItem) throw new AgentError(CODES.INVALID_ARGS, 'start requires input or an item with a known smelting recipe');
    const available = inv.counts?.[inputItem] || 0;
    if (!available) throw new AgentError(CODES.ACTION_FAILED, `Input "${inputItem}" not found in inventory`);
    const count = Math.min(available, clampInt(args.count, 1, 64, 64));
    const spare = { ...inv.counts, [inputItem]: available - count };
    const fuel = chooseFuel(count, spare);
    const fuelItem = normalizeItemName(args.fuel) || fuel?.fuel || Object.keys(FUEL_ITEMS).find((f) => spare[f] > 0);
    const fuelCount = clampInt(args.fuelCount, 1, 64, Math.ceil(count / (FUEL_ITEMS[fuelItem] || 1)));
    await skills._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension, worldId });
    try {
      let cont = await backend.container();
      const load = async (item, slot, amount) => {
        let moved = 0;
        while (moved < amount) {
          const source = cont.slots.find((s) => s.isPlayerSlot && s.item && normalizeItemName(s.item.name) === item);
          if (!source) break;
          const n = await moveStack(backend, cont, source, amount - moved, cont.slots[slot]);
          if (!n) break;
          moved += n;
          cont = await backend.container();
        }
        return moved;
      };
      if (!cont.slots[1]?.item && !spare[fuelItem]) {
        throw new AgentError(CODES.ACTION_FAILED, 'No available fuel in inventory or furnace');
      }
      const inputLoaded = await load(inputItem, 0, count);
      const existingFuel = !!cont.slots[1]?.item;
      const fuelLoaded = inputLoaded && fuelItem && (!existingFuel || args.fuelCount !== undefined || args.fuel)
        ? await load(fuelItem, 1, fuelCount) : 0;
      const loadedInput = inputLoaded === count;
      const loadedFuel = existingFuel || fuelLoaded > 0;
      return {
        ok: loadedInput && loadedFuel, action: 'start', pos: furnacePos,
        inputItem, fuelItem, loadedInput, loadedFuel, inputLoaded, fuelLoaded,
        furnace: { input: cont.slots[0]?.item || null, fuel: cont.slots[1]?.item || null, output: cont.slots[2]?.item || null },
      };
    } finally {
      await backend.closeContainer().catch(() => {});
    }
  }

  throw new AgentError(CODES.INVALID_ARGS, `Unknown smelt action "${args.action}". Supported: plan, start, status, collect`);
}
