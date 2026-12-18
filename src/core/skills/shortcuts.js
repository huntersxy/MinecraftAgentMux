/**
 * High-level unified shortcut skills (`AgentSkills`) operating purely on the
 * unified backend interface (works identically in Mineflayer, adapted:<id>,
 * and HeadlessMC modes).
 *
 * Provides:
 *   - craft(args):     Plan -> Inspect chests/recipes -> Choose -> Execute
 *   - container(args): scan / inspect / search / withdraw / deposit with ChestMemory
 *   - inventory(args): summary / equip (smart best_pickaxe/best_armor/etc.) / eat / drop / collect
 *   - smelt(args):     plan / start / status / collect
 *   - world(args):     find_blocks / find_entities / sleep / combat_engage / place_block / use_block
 *   - waypoint(args):  save / list / get / delete / goto
 */
import path from 'node:path';
import { AgentError, CODES } from '../errors.js';
import { clampInt, sleep } from '../util.js';
import { ChestMemory, posKey } from './chest-memory.js';
import { buildAcquirePlan } from './craft-planner.js';
import { buildObtainPlan } from './obtain-planner.js';
import { WaypointStore } from '../waypoints.js';
import {
  BED_BLOCKS,
  CONTAINER_BLOCKS,
  FOOD_SCORES,
  FUEL_ITEMS,
  FURNACE_BLOCKS,
  foodScore,
  isHostileEntityName,
  normalizeItemName,
  scoreEquipmentItem,
} from '../smelting-data.js';

const FACE_OFFSETS = [
  { face: 'up', dx: 0, dy: -1, dz: 0 },
  { face: 'north', dx: 0, dy: 0, dz: 1 },
  { face: 'south', dx: 0, dy: 0, dz: -1 },
  { face: 'east', dx: -1, dy: 0, dz: 0 },
  { face: 'west', dx: 1, dy: 0, dz: 0 },
  { face: 'down', dx: 0, dy: 1, dz: 0 },
];

export class AgentSkills {
  constructor(agent) {
    this.agent = agent;
    this.chestMemory = new ChestMemory(path.join(agent.config.stateDir, 'container-memory.json'));
    this.waypoints = new WaypointStore(path.join(agent.config.stateDir, 'waypoints.json'));
  }

  _backend(cap = 'state') {
    return this.agent._requireCapability(cap);
  }

  async _context() {
    const backend = this._backend('state');
    const st = await backend.state();
    const host = this.agent.session?.host || 'local';
    const port = this.agent.session?.port || 25565;
    const serverKey = `${host}:${port}`;
    const dimension = st?.game?.dimension || st?.dimension || 'overworld';
    const origin = st?.blockPosition || (st?.position ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) } : null);
    return { backend, state: st, serverKey, dimension, origin };
  }

  async _approachBlock(backend, pos, { reach = 3.6, timeoutMs = 45000 } = {}) {
    const st = await backend.state();
    const cur = st?.position;
    if (cur) {
      const d = Math.hypot(cur.x - (pos.x + 0.5), (cur.y + 1.4) - (pos.y + 0.5), cur.z - (pos.z + 0.5));
      if (d <= reach) return { ok: true, alreadyInReach: true, distance: Math.round(d * 100) / 100 };
    }
    const go = await backend.goto({ x: pos.x, y: pos.y, z: pos.z, range: Math.max(1, Math.floor(reach - 0.5)), timeoutMs });
    if (!go?.ok) {
      throw new AgentError(CODES.ACTION_FAILED, `Could not reach block at (${pos.x},${pos.y},${pos.z}): ${go?.error?.message || go?.error?.reason || 'navigation failed'}`, { pos, navResult: go });
    }
    return { ok: true, alreadyInReach: false, navTaskId: go.taskId };
  }

  async _openContainerAt(backend, pos, { block = 'chest', serverKey, dimension, timeoutMs = 45000 } = {}) {
    await this._approachBlock(backend, pos, { reach: 3.8, timeoutMs });
    // Close any previously open container first
    await backend.closeContainer().catch(() => {});
    const useRes = await backend.interact({ action: 'use_block', x: pos.x, y: pos.y, z: pos.z });
    await sleep(180);
    const cont = await backend.container();
    if (!cont?.open) {
      throw new AgentError(CODES.ACTION_FAILED, `Container at (${pos.x},${pos.y},${pos.z}) did not open (block=${useRes?.block || block})`, { pos, container: cont });
    }
    const containerItems = (cont.slots || [])
      .filter((s) => !s.isPlayerSlot && s.item)
      .map((s) => ({ slot: s.index, name: s.item.name, displayName: s.item.displayName, count: s.item.count }));
    const recorded = this.chestMemory.record({
      serverKey,
      dimension,
      pos,
      block: useRes?.block || block,
      title: cont.title || null,
      items: containerItems,
    });
    return { cont, recorded };
  }

  async _refreshOpenContainerMemory(backend, { pos, block, serverKey, dimension }) {
    const cont = await backend.container().catch(() => null);
    if (!cont?.open) return null;
    const containerItems = (cont.slots || [])
      .filter((s) => !s.isPlayerSlot && s.item)
      .map((s) => ({ slot: s.index, name: s.item.name, displayName: s.item.displayName, count: s.item.count }));
    return this.chestMemory.record({ serverKey, dimension, pos, block, title: cont.title || null, items: containerItems });
  }

  async _withdrawFromOpenContainer(backend, itemsWanted) {
    const taken = {};
    for (const req of itemsWanted) {
      const wantedName = normalizeItemName(req.item);
      let remaining = Math.max(1, Math.floor(Number(req.count) || 1));
      for (let guard = 0; guard < 40 && remaining > 0; guard++) {
        const cont = await backend.container();
        if (!cont?.open) break;
        const matchSlot = (cont.slots || []).find(
          (s) => !s.isPlayerSlot && s.item && normalizeItemName(s.item.name) === wantedName && s.item.count > 0,
        );
        if (!matchSlot) break;
        const slotCount = matchSlot.item.count;
        if (slotCount <= remaining) {
          // Shift-click whole stack into player inventory
          await backend.click({ slot: matchSlot.index, button: 0, mode: 'quick_move' });
          taken[wantedName] = (taken[wantedName] || 0) + slotCount;
          remaining -= slotCount;
        } else {
          // Pick up stack, place needed items into an empty player slot or split cleanly
          const emptyPlayerSlot = (cont.slots || []).find((s) => s.isPlayerSlot && s.empty);
          if (!emptyPlayerSlot) {
            // Fallback: shift-click stack even if slightly over
            await backend.click({ slot: matchSlot.index, button: 0, mode: 'quick_move' });
            taken[wantedName] = (taken[wantedName] || 0) + slotCount;
            remaining = 0;
            break;
          }
          // Left-click container slot to pick up full stack onto cursor
          await backend.click({ slot: matchSlot.index, button: 0, mode: 'left' });
          // Right-click empty player slot `remaining` times (each places 1 item)
          for (let k = 0; k < remaining; k++) {
            await backend.click({ slot: emptyPlayerSlot.index, button: 1, mode: 'right' });
          }
          // Put remaining cursor items back into original container slot
          await backend.click({ slot: matchSlot.index, button: 0, mode: 'left' });
          taken[wantedName] = (taken[wantedName] || 0) + remaining;
          remaining = 0;
        }
      }
    }
    return taken;
  }

  async _depositToOpenContainer(backend, { items = null, allExcept = null } = {}) {
    const deposited = {};
    const keepSet = new Set((allExcept || []).map(normalizeItemName));
    if (Array.isArray(items) && items.length) {
      for (const req of items) {
        const wantedName = normalizeItemName(req.item);
        let remaining = req.count !== undefined ? Math.max(1, Math.floor(Number(req.count))) : 9999;
        for (let guard = 0; guard < 40 && remaining > 0; guard++) {
          const cont = await backend.container();
          if (!cont?.open) break;
          const matchSlot = (cont.slots || []).find(
            (s) => s.isPlayerSlot && s.item && normalizeItemName(s.item.name) === wantedName && s.item.count > 0,
          );
          if (!matchSlot) break;
          const slotCount = matchSlot.item.count;
          if (slotCount <= remaining) {
            await backend.click({ slot: matchSlot.index, button: 0, mode: 'quick_move' });
            deposited[wantedName] = (deposited[wantedName] || 0) + slotCount;
            remaining -= slotCount;
          } else {
            const emptyContSlot = (cont.slots || []).find((s) => !s.isPlayerSlot && s.empty);
            if (!emptyContSlot) break;
            await backend.click({ slot: matchSlot.index, button: 0, mode: 'left' });
            for (let k = 0; k < remaining; k++) {
              await backend.click({ slot: emptyContSlot.index, button: 1, mode: 'right' });
            }
            await backend.click({ slot: matchSlot.index, button: 0, mode: 'left' });
            deposited[wantedName] = (deposited[wantedName] || 0) + remaining;
            remaining = 0;
          }
        }
      }
    } else {
      // Deposit all player items not in allExcept
      for (let guard = 0; guard < 40; guard++) {
        const cont = await backend.container();
        if (!cont?.open) break;
        const matchSlot = (cont.slots || []).find(
          (s) => s.isPlayerSlot && s.item && !keepSet.has(normalizeItemName(s.item.name)),
        );
        if (!matchSlot) break;
        const name = normalizeItemName(matchSlot.item.name);
        const count = matchSlot.item.count;
        const beforeEmpty = (cont.slots || []).filter((s) => !s.isPlayerSlot && s.empty).length;
        await backend.click({ slot: matchSlot.index, button: 0, mode: 'quick_move' });
        const after = await backend.container();
        const stillThere = after?.slots?.[matchSlot.index]?.item;
        const moved = stillThere && normalizeItemName(stillThere.name) === name ? count - stillThere.count : count;
        if (moved <= 0 && beforeEmpty === 0) break;
        if (moved > 0) deposited[name] = (deposited[name] || 0) + moved;
        else break;
      }
    }
    return deposited;
  }

  /* ============================== mc_container ============================= */

  async container(args = {}) {
    const action = String(args.action || 'scan').toLowerCase();
    const { backend, serverKey, dimension, origin } = await this._context();
    const radius = clampInt(args.radius, 2, 48, 24);

    if (action === 'scan') {
      const found = await backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: clampInt(args.maxCount, 1, 64, 32) });
      const containers = (found.blocks || []).map((b) => {
        const mem = this.chestMemory.get({ serverKey, dimension, pos: b });
        const ageMs = mem?.lastInspectedAt ? Math.max(0, Date.now() - Date.parse(mem.lastInspectedAt)) : null;
        return {
          pos: { x: b.x, y: b.y, z: b.z },
          block: b.name,
          distance: b.distance,
          indexed: !!mem,
          ageMs,
          lastInspectedAt: mem?.lastInspectedAt || null,
          counts: mem?.counts || null,
          totalItems: mem?.totalItems ?? null,
        };
      });
      return {
        ok: true,
        action: 'scan',
        radius,
        total: containers.length,
        indexedCount: containers.filter((c) => c.indexed).length,
        unindexedCount: containers.filter((c) => !c.indexed).length,
        containers,
      };
    }

    if (action === 'inspect') {
      const targets = [];
      if (Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))) {
        targets.push({ x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)), name: args.block || 'chest' });
      } else {
        const found = await backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 32 });
        const staleMs = clampInt(args.staleMs, 0, 86400000, 300000);
        const onlyUnindexed = args.force !== true;
        const limit = clampInt(args.limit, 1, 16, 4);
        for (const b of found.blocks || []) {
          if (targets.length >= limit) break;
          const mem = this.chestMemory.get({ serverKey, dimension, pos: b });
          const age = mem?.lastInspectedAt ? Date.now() - Date.parse(mem.lastInspectedAt) : Infinity;
          if (!onlyUnindexed || !mem || age > staleMs) targets.push(b);
        }
      }
      const inspected = [];
      const errors = [];
      for (const t of targets) {
        try {
          const { recorded } = await this._openContainerAt(backend, t, { block: t.name, serverKey, dimension, timeoutMs: args.timeoutMs ?? 45000 });
          await backend.closeContainer().catch(() => {});
          inspected.push(recorded);
        } catch (e) {
          await backend.closeContainer().catch(() => {});
          errors.push({ pos: { x: t.x, y: t.y, z: t.z }, error: e.message });
        }
      }
      return { ok: errors.length === 0 || inspected.length > 0, action: 'inspect', inspectedCount: inspected.length, inspected, errors };
    }

    if (action === 'search') {
      const wantedList = Array.isArray(args.items)
        ? args.items.map(normalizeItemName).filter(Boolean)
        : args.item
          ? [normalizeItemName(args.item)]
          : [];
      if (!wantedList.length) throw new AgentError(CODES.INVALID_ARGS, 'search requires item or items[]');
      if (args.inspectUnindexed) {
        await this.container({ action: 'inspect', radius, limit: clampInt(args.maxInspect, 1, 12, 4) });
      }
      const inv = await backend.inventory();
      const results = {};
      for (const itemName of wantedList) {
        const memFound = this.chestMemory.findItem({ serverKey, dimension, item: itemName, origin, radius });
        results[itemName] = {
          inInventory: inv.counts?.[itemName] || 0,
          inContainers: memFound.totalCount,
          total: (inv.counts?.[itemName] || 0) + memFound.totalCount,
          containers: memFound.matches,
        };
      }
      return { ok: true, action: 'search', radius, results };
    }

    if (action === 'withdraw' || action === 'take') {
      const itemsReq = Array.isArray(args.items) && args.items.length
        ? args.items.map((x) => ({ item: normalizeItemName(x.item || x.name), count: Math.max(1, Number(x.count) || 1) }))
        : args.item
          ? [{ item: normalizeItemName(args.item), count: Math.max(1, Number(args.count) || 1) }]
          : [];
      if (!itemsReq.length) throw new AgentError(CODES.INVALID_ARGS, 'withdraw requires item (+ count) or items:[{item,count}]');

      let pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) }
        : null;
      if (!pos) {
        // Auto-select nearest remembered container holding the first requested item
        const found = this.chestMemory.findItem({ serverKey, dimension, item: itemsReq[0].item, origin, radius });
        if (!found.matches.length) {
          throw new AgentError(CODES.ACTION_FAILED, `No known nearby container contains "${itemsReq[0].item}". Run mc_container action="inspect" first or pass x,y,z.`);
        }
        pos = found.matches[0].pos;
      }
      const invBefore = (await backend.inventory()).counts || {};
      await this._openContainerAt(backend, pos, { serverKey, dimension, timeoutMs: args.timeoutMs ?? 45000 });
      let taken = {};
      try {
        taken = await this._withdrawFromOpenContainer(backend, itemsReq);
        await this._refreshOpenContainerMemory(backend, { pos, block: 'chest', serverKey, dimension });
      } finally {
        await backend.closeContainer().catch(() => {});
      }
      const invAfter = await backend.inventory();
      const delta = {};
      for (const [k, v] of Object.entries(invAfter.counts || {})) {
        const d = v - (invBefore[k] || 0);
        if (d > 0) delta[k] = d;
      }
      return { ok: Object.keys(delta).length > 0, action: 'withdraw', pos, requested: itemsReq, withdrawn: delta, takenClicks: taken, inventory: invAfter };
    }

    if (action === 'deposit' || action === 'store') {
      let pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) }
        : null;
      if (!pos) {
        const found = await backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 1 });
        if (!found.blocks?.length) throw new AgentError(CODES.ACTION_FAILED, `No container found within ${radius} blocks`);
        pos = found.blocks[0];
      }
      const itemsReq = Array.isArray(args.items) && args.items.length
        ? args.items.map((x) => ({ item: normalizeItemName(x.item || x.name), count: x.count }))
        : args.item
          ? [{ item: normalizeItemName(args.item), count: args.count }]
          : null;
      await this._openContainerAt(backend, pos, { serverKey, dimension, timeoutMs: args.timeoutMs ?? 45000 });
      let deposited = {};
      try {
        deposited = await this._depositToOpenContainer(backend, { items: itemsReq, allExcept: args.allExcept });
        await this._refreshOpenContainerMemory(backend, { pos, block: 'chest', serverKey, dimension });
      } finally {
        await backend.closeContainer().catch(() => {});
      }
      return { ok: true, action: 'deposit', pos, deposited, inventory: await backend.inventory() };
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown container action "${args.action}". Supported: scan, inspect, search, withdraw, deposit`);
  }

  /* ================================ mc_craft =============================== */

  async _gatherCraftContext({ item, radius, inspectUnindexedChests, maxChestsToInspect }) {
    const { backend, serverKey, dimension, origin } = await this._context();
    const targetItem = normalizeItemName(item);
    const inv = await backend.inventory();
    const recRes = await backend.recipes({ item: targetItem });

    // Scan nearby containers and workstations in one go
    const nearbyContRes = await backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 32 });
    const nearbyTableRes = await backend.findBlocks({ blocks: ['crafting_table'], radius, maxCount: 4 });
    const nearbyFurnaceRes = await backend.findBlocks({ blocks: FURNACE_BLOCKS, radius, maxCount: 4 });

    const seenKeys = new Set();
    const unindexed = [];
    for (const b of nearbyContRes.blocks || []) {
      const k = posKey(b);
      seenKeys.add(k);
      if (!this.chestMemory.get({ serverKey, dimension, pos: b })) {
        unindexed.push({ x: b.x, y: b.y, z: b.z, block: b.name, distance: b.distance });
      }
    }

    const inspectedNow = [];
    if (inspectUnindexedChests && unindexed.length) {
      const limit = clampInt(maxChestsToInspect, 1, 12, 4);
      for (const u of unindexed.slice(0, limit)) {
        try {
          const { recorded } = await this._openContainerAt(backend, u, { block: u.block, serverKey, dimension, timeoutMs: 30000 });
          await backend.closeContainer().catch(() => {});
          inspectedNow.push(recorded);
        } catch {
          await backend.closeContainer().catch(() => {});
        }
      }
    }

    const remainingUnindexed = unindexed.filter((u) => !this.chestMemory.get({ serverKey, dimension, pos: u }));
    const knownContainers = this.chestMemory.listNearby({ serverKey, dimension, origin, radius });

    return {
      backend,
      serverKey,
      dimension,
      origin,
      inv,
      recRes,
      knownContainers,
      unindexedContainers: remainingUnindexed,
      inspectedNow,
      nearbyWorkstations: {
        craftingTable: nearbyTableRes.blocks?.[0] || null,
        furnace: nearbyFurnaceRes.blocks?.[0] || null,
      },
    };
  }

  async _placeCraftingTableNearby(backend) {
    const st = await backend.state();
    const base = st?.blockPosition;
    if (!base) throw new AgentError(CODES.ACTION_FAILED, 'Cannot place crafting_table: player position unknown');
    // Look for an adjacent air block with solid support below
    const candidates = [
      { x: base.x + 1, y: base.y, z: base.z },
      { x: base.x - 1, y: base.y, z: base.z },
      { x: base.x, y: base.y, z: base.z + 1 },
      { x: base.x, y: base.y, z: base.z - 1 },
      { x: base.x + 1, y: base.y, z: base.z + 1 },
      { x: base.x - 1, y: base.y, z: base.z - 1 },
    ];
    const belows = candidates.map((c) => ({ x: c.x, y: c.y - 1, z: c.z }));
    const check = await backend.blocksAt({ positions: [...candidates, ...belows] });
    const list = check.blocks || [];
    for (let i = 0; i < candidates.length; i++) {
      const target = list[i];
      const below = list[candidates.length + i];
      if (target?.isAir && below?.solid) {
        await backend.equip({ item: 'crafting_table', destination: 'hand' });
        const placed = await backend.interact({ action: 'place_block', x: target.x, y: target.y, z: target.z, face: 'up' });
        if (placed?.placed) {
          // Wait briefly for server blockUpdate and resolve the actual placed crafting_table coordinates
          for (let attempt = 0; attempt < 8; attempt++) {
            const found = await backend.findBlocks({ blocks: ['crafting_table'], radius: 6, maxCount: 2 }).catch(() => ({ blocks: [] }));
            if (found?.blocks?.[0]) {
              return { x: found.blocks[0].x, y: found.blocks[0].y, z: found.blocks[0].z, name: 'crafting_table' };
            }
            await sleep(100);
          }
          const pos = placed.placedPosition || placed.target || target;
          return { x: pos.x, y: pos.y, z: pos.z, name: 'crafting_table' };
        }
      }
    }
    throw new AgentError(CODES.ACTION_FAILED, 'Could not find a free adjacent spot to place crafting_table');
  }

  async craft(args = {}) {
    const targetItem = normalizeItemName(args.item);
    if (!targetItem) throw new AgentError(CODES.INVALID_ARGS, 'item is required (e.g. "golden_apple", "iron_pickaxe")');
    const count = clampInt(args.count, 1, 64, 1);
    const mode = String(args.mode || (args.strategy && args.strategy !== 'plan' ? 'execute' : 'plan')).toLowerCase();
    const strategy = String(args.strategy || 'auto').toLowerCase();
    const radius = clampInt(args.searchRadius ?? args.radius, 4, 48, 24);
    const inspectUnindexedChests = args.inspectUnindexedChests === true || args.inspectChests === true;
    const maxChestsToInspect = clampInt(args.maxChestsToInspect, 1, 12, 4);
    const allowSubCraft = args.allowSubCraft !== false;
    const allowPlaceCraftingTable = args.allowPlaceCraftingTable !== false;

    if (mode === 'execute' && strategy === 'cancel') {
      return { ok: true, mode: 'execute', strategy: 'cancel', item: targetItem, cancelled: true };
    }

    const ctx = await this._gatherCraftContext({ item: targetItem, radius, inspectUnindexedChests, maxChestsToInspect });
    const plan = buildAcquirePlan({
      item: targetItem,
      count,
      inventoryCounts: ctx.inv.counts || {},
      containerEntries: ctx.knownContainers,
      unindexedContainers: ctx.unindexedContainers,
      craftingRecipes: ctx.recRes.crafting || [],
      smeltingRecipes: ctx.recRes.smelting || [],
      nearbyWorkstations: ctx.nearbyWorkstations,
      allowSubCraft,
    });

    if (mode === 'plan') {
      return {
        ...plan,
        inspectedChestsNow: ctx.inspectedNow.length,
      };
    }

    // EXECUTE mode
    const chosenStrategy = strategy === 'auto' ? plan.recommendedOption : strategy;
    const steps = [];
    const beforeCount = ctx.inv.counts?.[targetItem] || 0;

    if (chosenStrategy === 'already_have') {
      return { ok: true, mode: 'execute', strategy: 'already_have', item: targetItem, requestedCount: count, beforeCount, afterCount: beforeCount, acquiredCount: 0, alreadyHadEnough: true, steps };
    }

    if (chosenStrategy === 'take_ready') {
      if (!plan.containers.readyMatches.length) {
        throw new AgentError(CODES.ACTION_FAILED, `No ready-made ${targetItem} found in nearby known chests`, { plan });
      }
      let remaining = count;
      for (const m of plan.containers.readyMatches) {
        if (remaining <= 0) break;
        const takeN = Math.min(remaining, m.count);
        const w = await this.container({ action: 'withdraw', x: m.pos.x, y: m.pos.y, z: m.pos.z, item: targetItem, count: takeN });
        const got = w.withdrawn?.[targetItem] || 0;
        steps.push({ step: 'withdraw_ready', pos: m.pos, requested: takeN, got });
        remaining -= got;
      }
      const afterInv = await ctx.backend.inventory();
      const afterCount = afterInv.counts?.[targetItem] || 0;
      return {
        ok: afterCount > beforeCount,
        mode: 'execute',
        strategy: 'take_ready',
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount,
        acquiredCount: Math.max(0, afterCount - beforeCount),
        steps,
        inventory: afterInv,
      };
    }

    if (chosenStrategy === 'smelt') {
      const sm = await this.smelt({ action: 'start', item: targetItem, count, radius });
      steps.push({ step: 'smelt_start', result: sm });
      return { ok: sm.ok, mode: 'execute', strategy: 'smelt', item: targetItem, requestedCount: count, steps, smelt: sm };
    }

    if (chosenStrategy === 'craft_direct' || chosenStrategy === 'withdraw_and_craft') {
      const recipe = args.recipeIndex !== undefined
        ? plan.recipes.find((r) => r.recipeIndex === Number(args.recipeIndex)) || plan.bestRecipe
        : plan.bestRecipe;
      if (!recipe) {
        throw new AgentError(CODES.ACTION_FAILED, `No crafting recipe found for "${targetItem}"`, { plan });
      }
      if (chosenStrategy === 'withdraw_and_craft' && recipe.withdrawPlan?.length) {
        for (const wp of recipe.withdrawPlan) {
          const w = await this.container({ action: 'withdraw', x: wp.pos.x, y: wp.pos.y, z: wp.pos.z, items: wp.items });
          steps.push({ step: 'withdraw_materials', pos: wp.pos, requested: wp.items, withdrawn: w.withdrawn });
        }
      }
      // Run intermediate sub-crafts first (e.g., gold_block -> gold_ingot, log -> planks -> stick)
      let tablePos = ctx.nearbyWorkstations.craftingTable;
      const needsTable = recipe.requiresTable || (recipe.subCraftSteps || []).some((s) => s.requiresTable);
      if (needsTable && !tablePos && allowPlaceCraftingTable && (ctx.inv.counts?.crafting_table || 0) > 0) {
        tablePos = await this._placeCraftingTableNearby(ctx.backend);
        steps.push({ step: 'place_crafting_table', pos: tablePos });
      }
      if (needsTable && !tablePos) {
        throw new AgentError(CODES.ACTION_FAILED, `Crafting "${targetItem}" requires a crafting_table, but none was found within ${radius} blocks or in inventory`, { plan });
      }

      const executeCraftOp = async (craftItem, craftOps, needsTbl, recipeId = null) => {
        if (needsTbl && tablePos) {
          await this._approachBlock(ctx.backend, tablePos, { reach: 3.8 });
          if (ctx.backend.name === 'headlessmc') {
            await ctx.backend.closeContainer().catch(() => {});
            await ctx.backend.interact({ action: 'use_block', x: tablePos.x, y: tablePos.y, z: tablePos.z });
            await sleep(200);
          }
        }
        try {
          return await ctx.backend.craftAtMenu({ item: craftItem, count: craftOps, tablePos: needsTbl ? tablePos : null, recipeId });
        } finally {
          if (needsTbl && ctx.backend.name === 'headlessmc') {
            await ctx.backend.closeContainer().catch(() => {});
          }
        }
      };

      for (const sub of recipe.subCraftSteps || []) {
        const subRes = await executeCraftOp(sub.item, sub.craftOps, sub.requiresTable);
        steps.push({ step: 'sub_craft', item: sub.item, ops: sub.craftOps, craftedCount: subRes.craftedCount });
      }

      const mainRes = await executeCraftOp(targetItem, recipe.craftOps, recipe.requiresTable, recipe.id);
      steps.push({ step: 'craft', item: targetItem, ops: recipe.craftOps, craftedCount: mainRes.craftedCount, tablePos: recipe.requiresTable ? tablePos : null });

      const afterInv = await ctx.backend.inventory();
      const afterCount = afterInv.counts?.[targetItem] || 0;
      return {
        ok: afterCount > beforeCount,
        mode: 'execute',
        strategy: chosenStrategy,
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount,
        acquiredCount: Math.max(0, afterCount - beforeCount),
        steps,
        inventory: afterInv,
      };
    }

    // Fallback when strategy is gather_missing / inspect_more_chests / unfeasible
    return {
      ok: false,
      mode: 'execute',
      strategy: chosenStrategy,
      item: targetItem,
      message: `Cannot automatically complete "${targetItem}" with strategy="${chosenStrategy}". Inspect the returned plan/options to gather missing materials or inspect unindexed chests.`,
      plan,
    };
  }

  /* =============================== mc_obtain =============================== */

  async obtain(args = {}) {
    const targetItem = normalizeItemName(args.item);
    if (!targetItem) throw new AgentError(CODES.INVALID_ARGS, 'item is required (e.g. "furnace", "iron_pickaxe", "golden_apple")');
    const count = clampInt(args.count, 1, 64, 1);
    const mode = String(args.mode || 'plan').toLowerCase();
    const radius = clampInt(args.searchRadius ?? args.radius, 4, 48, 24);
    const ctx = await this._gatherCraftContext({
      item: targetItem,
      radius,
      inspectUnindexedChests: args.inspectChests === true,
      maxChestsToInspect: clampInt(args.maxChestsToInspect, 1, 12, 4),
    });
    const plan = await buildObtainPlan({
      item: targetItem,
      count,
      inventoryCounts: ctx.inv.counts || {},
      containerEntries: ctx.knownContainers,
      nearbyWorkstations: ctx.nearbyWorkstations,
      recipeProvider: (name) => ctx.backend.recipes({ item: name }).catch(() => null),
    });

    if (mode === 'plan') {
      return {
        ...plan,
        workstations: ctx.nearbyWorkstations,
        unindexedChestsCount: ctx.unindexedContainers.length,
        suggestedExecute: plan.feasible && plan.steps.length
          ? { tool: 'mc_obtain', args: { item: targetItem, count, mode: 'execute', waitMs: 0 } }
          : null,
      };
    }

    if (!plan.feasible) {
      return { ok: false, mode: 'execute', ...plan };
    }
    if (plan.alreadyHave || !plan.steps.length) {
      return { ok: true, mode: 'execute', alreadyHave: true, item: targetItem, requestedCount: count, steps: [] };
    }

    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, 0) : 0;
    const queued = await this.agent.queue.handle({
      action: 'enqueue',
      steps: plan.steps,
      waitMs,
    });
    return {
      ok: true,
      mode: 'execute',
      item: targetItem,
      requestedCount: count,
      summary: plan.summary,
      plannedSteps: plan.steps.length,
      queue: queued,
    };
  }

  /* ============================== mc_inventory ============================= */

  async inventory(args = {}) {
    const action = String(args.action || 'summary').toLowerCase();
    const { backend } = await this._context();

    if (action === 'summary' || action === 'list') {
      const inv = await backend.inventory();
      const tools = {};
      for (const cat of ['pickaxe', 'axe', 'shovel', 'hoe', 'sword']) {
        let best = null;
        let bestScore = 0;
        for (const it of inv.items || []) {
          const sc = scoreEquipmentItem(it.name, cat);
          if (sc > bestScore) {
            bestScore = sc;
            best = it;
          }
        }
        if (best) tools[cat] = best.name;
      }
      const foods = (inv.items || [])
        .filter((it) => foodScore(it.name) > 0)
        .map((it) => ({ name: it.name, count: it.count, score: foodScore(it.name) }))
        .sort((a, b) => b.score - a.score);
      return { ok: true, action: 'summary', ...inv, bestTools: tools, foods };
    }

    if (action === 'equip') {
      const inv = await backend.inventory();
      const selector = normalizeItemName(args.item || args.selector || '');
      if (!selector && args.slot === undefined) {
        throw new AgentError(CODES.INVALID_ARGS, 'equip requires item/selector (e.g. "diamond_pickaxe", "best_pickaxe", "best_sword", "best_armor", "shield", "food") or slot');
      }
      if (selector === 'best_armor' || selector === 'armor') {
        const equipped = [];
        for (const [cat, dest] of [['helmet', 'head'], ['chestplate', 'torso'], ['leggings', 'legs'], ['boots', 'feet']]) {
          let best = null;
          let bestScore = 0;
          for (const it of inv.items || []) {
            const sc = scoreEquipmentItem(it.name, cat);
            if (sc > bestScore) {
              bestScore = sc;
              best = it;
            }
          }
          if (best) {
            await backend.equip({ item: best.name, destination: dest }).catch(() => {});
            equipped.push({ item: best.name, destination: dest });
          }
        }
        return { ok: equipped.length > 0, action: 'equip', selector, equipped, inventory: await backend.inventory() };
      }
      const smartMap = {
        best_pickaxe: 'pickaxe', pickaxe: 'pickaxe',
        best_axe: 'axe', axe: 'axe',
        best_shovel: 'shovel', shovel: 'shovel',
        best_hoe: 'hoe', hoe: 'hoe',
        best_sword: 'sword', sword: 'sword', weapon: 'sword',
        best_food: 'food', food: 'food',
        shield: 'shield', torch: 'torch',
      };
      let chosenItem = selector;
      if (smartMap[selector]) {
        const cat = smartMap[selector];
        let best = null;
        let bestScore = 0;
        for (const it of inv.items || []) {
          const sc = scoreEquipmentItem(it.name, cat);
          if (sc > bestScore) {
            bestScore = sc;
            best = it;
          }
        }
        if (!best) throw new AgentError(CODES.ACTION_FAILED, `No ${cat} found in inventory`);
        chosenItem = best.name;
      }
      const dest = args.destination || (selector === 'shield' ? 'offhand' : 'hand');
      return await backend.equip({ item: chosenItem || undefined, slot: args.slot, destination: dest });
    }

    if (action === 'eat') {
      const stBefore = await backend.state();
      const inv = await backend.inventory();
      let foodItem = args.item ? normalizeItemName(args.item) : null;
      if (!foodItem) {
        const foods = (inv.items || [])
          .filter((it) => foodScore(it.name) > 0)
          .sort((a, b) => foodScore(b.name) - foodScore(a.name));
        if (!foods.length) throw new AgentError(CODES.ACTION_FAILED, 'No food items found in inventory');
        // Prefer normal food over golden_apple unless health is low or only golden_apple exists
        const nonGap = foods.find((f) => f.name !== 'golden_apple' && f.name !== 'enchanted_golden_apple');
        foodItem = ((stBefore.health ?? 20) > 10 && nonGap) ? nonGap.name : foods[0].name;
      }
      const beforeCount = inv.counts?.[foodItem] || 0;
      if (beforeCount <= 0) throw new AgentError(CODES.ACTION_FAILED, `Food item "${foodItem}" not in inventory`);
      await backend.equip({ item: foodItem, destination: 'hand' });
      const holdTicks = clampInt(args.holdTicks, 10, 100, 38);
      await backend.interact({ action: 'use_item', holdTicks, offhand: false });
      await sleep(150);
      const stAfter = await backend.state();
      const invAfter = await backend.inventory();
      const afterCount = invAfter.counts?.[foodItem] || 0;
      return {
        ok: afterCount < beforeCount || (stAfter.food ?? 0) > (stBefore.food ?? 0),
        action: 'eat',
        item: foodItem,
        consumed: Math.max(0, beforeCount - afterCount),
        foodBefore: stBefore.food ?? null,
        foodAfter: stAfter.food ?? null,
        healthBefore: stBefore.health ?? null,
        healthAfter: stAfter.health ?? null,
      };
    }

    if (action === 'drop') {
      const itemName = normalizeItemName(args.item || '');
      if (!itemName) throw new AgentError(CODES.INVALID_ARGS, 'drop requires item');
      await backend.equip({ item: itemName, destination: 'hand' });
      return await backend.interact({ action: 'drop_item', all: args.all !== false });
    }

    if (action === 'collect') {
      const radius = clampInt(args.radius, 2, 32, 12);
      const invBefore = (await backend.inventory()).counts || {};
      const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: radius, chatLimit: 0 });
      const drops = (obs.nearbyEntities?.entities || []).filter((e) => normalizeItemName(e.name) === 'item' || e.itemName);
      let visited = 0;
      for (const drop of drops.slice(0, clampInt(args.max, 1, 16, 8))) {
        if (!drop.position) continue;
        await backend.goto({ x: drop.position.x, y: drop.position.y, z: drop.position.z, range: 1, timeoutMs: 3500, stuckMs: 2500 }).catch(() => {});
        visited++;
        await sleep(150);
      }
      const invAfter = await backend.inventory();
      const collected = {};
      for (const [k, v] of Object.entries(invAfter.counts || {})) {
        const d = v - (invBefore[k] || 0);
        if (d > 0) collected[k] = d;
      }
      return { ok: true, action: 'collect', dropsFound: drops.length, visited, collected, inventory: invAfter };
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown inventory action "${args.action}". Supported: summary, equip, eat, drop, collect`);
  }

  /* =============================== mc_smelt ================================ */

  async smelt(args = {}) {
    const action = String(args.action || 'plan').toLowerCase();
    const { backend, serverKey, dimension, origin } = await this._context();
    const radius = clampInt(args.radius, 4, 48, 24);
    const furnaces = (await backend.findBlocks({ blocks: FURNACE_BLOCKS, radius, maxCount: 6 })).blocks || [];
    const furnacePos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
      ? { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)), name: 'furnace' }
      : furnaces[0] || null;

    if (action === 'plan') {
      const inv = await backend.inventory();
      const rec = args.item ? await backend.recipes({ item: normalizeItemName(args.item) }) : null;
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

    if (!furnacePos) throw new AgentError(CODES.ACTION_FAILED, `No furnace/blast_furnace/smoker found within ${radius} blocks`);

    if (action === 'status') {
      await this._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension });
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
      await this._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension });
      try {
        const cont = await backend.container();
        if (cont.slots?.[2]?.item) {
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
      let inputItem = args.input ? normalizeItemName(args.input) : null;
      if (!inputItem && args.item) {
        const rec = await backend.recipes({ item: normalizeItemName(args.item) });
        const candidates = (rec.smelting || []).flatMap((r) => r.inputs || []);
        inputItem = candidates.find((c) => (inv.counts?.[c] || 0) > 0) || candidates[0] || null;
      }
      if (!inputItem) throw new AgentError(CODES.INVALID_ARGS, 'start requires input (e.g. "raw_gold") or item (e.g. "gold_ingot")');
      const requestedCount = args.count !== undefined ? clampInt(args.count, 1, 64, 64) : null;
      const requestedFuelCount = args.fuelCount !== undefined ? clampInt(args.fuelCount, 1, 64, 64) : null;
      const fuelItem = args.fuel ? normalizeItemName(args.fuel) : Object.keys(FUEL_ITEMS).find((f) => (inv.counts?.[f] || 0) > 0) || null;
      if ((inv.counts?.[inputItem] || 0) <= 0) throw new AgentError(CODES.ACTION_FAILED, `Input "${inputItem}" not found in inventory`);

      await this._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension });
      let loadedInput = false;
      let loadedFuel = false;
      let finalState = null;
      const placeIntoSlot = async (sourceSlotIdx, targetSlotIdx, countLimit) => {
        const beforeCont = await backend.container();
        const existingTarget = beforeCont.slots?.[targetSlotIdx]?.item || null;
        const srcItem = beforeCont.slots?.[sourceSlotIdx]?.item || null;
        if (!srcItem) return false;
        if (existingTarget && normalizeItemName(existingTarget.name) !== normalizeItemName(srcItem.name)) {
          return false;
        }
        await backend.click({ slot: sourceSlotIdx, button: 0, mode: 'left' });
        if (countLimit && countLimit < srcItem.count) {
          for (let i = 0; i < countLimit; i++) {
            await backend.click({ slot: targetSlotIdx, button: 1, mode: 'right' });
          }
          // Return remaining cursor stack back to original slot
          await backend.click({ slot: sourceSlotIdx, button: 0, mode: 'left' });
        } else {
          await backend.click({ slot: targetSlotIdx, button: 0, mode: 'left' });
          // If target was full and left remainder on cursor, put it back
          const after = await backend.container();
          if (after.carried) {
            await backend.click({ slot: sourceSlotIdx, button: 0, mode: 'left' }).catch(() => {});
          }
        }
        return true;
      };
      try {
        // Put input into furnace slot 0
        let cont = await backend.container();
        const inSlot = (cont.slots || []).find((s) => s.isPlayerSlot && s.item && normalizeItemName(s.item.name) === inputItem);
        if (inSlot) {
          loadedInput = await placeIntoSlot(inSlot.index, 0, requestedCount);
        }
        // Put fuel into furnace slot 1 (or accept already-loaded fuel)
        cont = await backend.container();
        if (cont.slots?.[1]?.item) {
          loadedFuel = true;
        }
        if (fuelItem && (!loadedFuel || requestedFuelCount !== null || args.fuel)) {
          const fSlot = (cont.slots || []).find((s) => s.isPlayerSlot && s.item && normalizeItemName(s.item.name) === fuelItem);
          if (fSlot) {
            const placedFuel = await placeIntoSlot(fSlot.index, 1, requestedFuelCount);
            if (placedFuel) loadedFuel = true;
          }
        }
        cont = await backend.container();
        finalState = {
          input: cont.slots?.[0]?.item || null,
          fuel: cont.slots?.[1]?.item || null,
          output: cont.slots?.[2]?.item || null,
        };
      } finally {
        await backend.closeContainer().catch(() => {});
      }
      if (!loadedFuel && !fuelItem) {
        throw new AgentError(CODES.ACTION_FAILED, 'No fuel item (coal/charcoal/planks/logs/lava_bucket) found in inventory or furnace');
      }
      return { ok: loadedInput && loadedFuel, action: 'start', pos: furnacePos, inputItem, fuelItem, loadedInput, loadedFuel, furnace: finalState };
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown smelt action "${args.action}". Supported: plan, start, status, collect`);
  }

  /* =============================== mc_world ================================ */

  async world(args = {}) {
    const action = String(args.action || '').toLowerCase();
    const { backend } = await this._context();

    if (action === 'find_blocks') {
      return await backend.findBlocks({ blocks: args.blocks ?? args.block, radius: args.radius ?? 24, maxCount: args.maxCount ?? 32 });
    }

    if (action === 'blocks_at') {
      return await backend.blocksAt({ positions: args.positions, x: args.x, y: args.y, z: args.z });
    }

    if (action === 'modded_registry') {
      const reg = backend.moddedRegistry || backend.bot?._moddedRegistry || null;
      if (!reg) {
        return {
          ok: true,
          action: 'modded_registry',
          loaded: false,
          note: 'No modded registry snapshot loaded for this session (either vanilla server or compat-mod < 0.3.0 without registry bridge).',
        };
      }
      return {
        action: 'modded_registry',
        ...reg.search({ query: args.query, kind: args.kind || 'all', mod: args.mod, limit: args.maxCount ?? args.limit ?? 30 }),
      };
    }

    if (action === 'find_entities') {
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

    if (action === 'sleep') {
      const radius = clampInt(args.radius, 2, 48, 24);
      const beds = (await backend.findBlocks({ blocks: BED_BLOCKS, radius, maxCount: 4 })).blocks || [];
      if (!beds.length) throw new AgentError(CODES.ACTION_FAILED, `No bed found within ${radius} blocks`);
      const bed = beds[0];
      await this._approachBlock(backend, bed, { reach: 3.2 });
      const res = await backend.interact({ action: 'use_block', x: bed.x, y: bed.y, z: bed.z });
      return { ok: true, action: 'sleep', bed, interaction: res };
    }

    if (action === 'use_block') {
      if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y)) || !Number.isFinite(Number(args.z))) {
        throw new AgentError(CODES.INVALID_ARGS, 'use_block requires x, y, z');
      }
      const pos = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
      await this._approachBlock(backend, pos, { reach: 3.8 });
      return await backend.interact({ action: 'use_block', x: pos.x, y: pos.y, z: pos.z, face: args.face });
    }

    if (action === 'place_block') {
      if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y)) || !Number.isFinite(Number(args.z))) {
        throw new AgentError(CODES.INVALID_ARGS, 'place_block requires x, y, z');
      }
      const pos = { x: Math.floor(Number(args.x)), y: Math.floor(Number(args.y)), z: Math.floor(Number(args.z)) };
      if (args.item || args.block) {
        await backend.equip({ item: normalizeItemName(args.item || args.block), destination: 'hand' });
      }
      await this._approachBlock(backend, pos, { reach: 4.0 });
      let face = args.face || null;
      if (!face) {
        const neighborPositions = FACE_OFFSETS.map((f) => ({ x: pos.x + f.dx, y: pos.y + f.dy, z: pos.z + f.dz }));
        const checked = await backend.blocksAt({ positions: neighborPositions });
        const idx = (checked.blocks || []).findIndex((b) => b.solid);
        face = idx >= 0 ? FACE_OFFSETS[idx].face : 'up';
      }
      return await backend.interact({ action: 'place_block', x: pos.x, y: pos.y, z: pos.z, face });
    }

    if (action === 'combat_engage') {
      const targetName = args.type || args.name || null;
      const entityId = args.entityId;
      if (!targetName && entityId === undefined) throw new AgentError(CODES.INVALID_ARGS, 'combat_engage requires type/name or entityId');
      if (args.autoEquip !== false) {
        await this.inventory({ action: 'equip', item: 'best_sword' }).catch(() => this.inventory({ action: 'equip', item: 'best_axe' }).catch(() => {}));
      }
      const maxHits = args.kill ? clampInt(args.maxHits, 1, 40, 15) : clampInt(args.maxHits, 1, 20, 1);
      const dangerHealth = clampInt(args.dangerHealth, 1, 18, 6);
      const deadline = Date.now() + clampInt(args.timeoutMs, 2000, 120000, 25000);
      let hits = 0;
      let killed = false;
      let abortReason = null;
      while (hits < maxHits && Date.now() < deadline) {
        const st = await backend.state();
        if (typeof st.health === 'number' && st.health <= dangerHealth) {
          abortReason = 'DANGER_LOW_HEALTH';
          break;
        }
        const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 24, chatLimit: 0 });
        const entities = obs.nearbyEntities?.entities || [];
        const match = entityId !== undefined
          ? entities.find((e) => e.id === Number(entityId))
          : entities.find((e) => normalizeItemName(e.name).includes(normalizeItemName(targetName)));
        if (!match) {
          if (hits > 0) killed = true;
          else abortReason = 'TARGET_NOT_FOUND';
          break;
        }
        if (match.distance > 3.2 && match.position) {
          await backend.goto({ x: match.position.x, y: match.position.y, z: match.position.z, range: 2, timeoutMs: 8000 }).catch(() => {});
        }
        try {
          const atk = await backend.interact({ action: 'attack_entity', entityId: match.id, radius: 5 });
          hits++;
          if (atk.entityStillPresent === false) {
            killed = true;
            break;
          }
        } catch {
          /* target moved out of reach, retry */
        }
        await sleep(550);
      }
      return { ok: hits > 0 && !abortReason, action: 'combat_engage', hits, killed, abortReason, state: await backend.state() };
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown world action "${args.action}". Supported: find_blocks, find_entities, sleep, use_block, place_block, combat_engage`);
  }

  /* ============================= mc_waypoint =============================== */

  async waypoint(args = {}) {
    const action = String(args.action || 'list').toLowerCase();
    const { backend, state, serverKey, dimension } = await this._context();

    if (action === 'list') {
      const list = this.waypoints.list({ serverKey, dimension: args.allDimensions ? null : dimension, tag: args.tag });
      return { ok: true, action: 'list', serverKey, dimension, count: list.length, waypoints: list };
    }
    if (action === 'set_home') {
      const pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
        : state.blockPosition || state.position;
      if (!pos) throw new AgentError(CODES.ACTION_FAILED, 'Cannot determine coordinates to set home');
      const wp = this.waypoints.save({ serverKey, dimension, name: 'home', x: pos.x, y: pos.y, z: pos.z, tag: 'home', note: args.note || 'Home base' });
      if (this.agent?.idle) {
        this.agent.idle.config.homeWaypoint = 'home';
        this.agent.idle.config.anchorPos = { x: wp.x, y: wp.y, z: wp.z };
      }
      return { ok: true, action: 'set_home', waypoint: wp };
    }
    if (action === 'home') {
      const wp = this.waypoints.get({ serverKey, dimension, name: 'home' });
      if (!wp) throw new AgentError(CODES.ACTION_FAILED, 'No "home" waypoint set yet. Call mc_waypoint({ action: "set_home" }) first.');
      const navRes = await backend.goto({
        x: wp.x,
        y: wp.y,
        z: wp.z,
        range: args.range ?? 2,
        timeoutMs: args.timeoutMs,
        waitMs: args.waitMs,
      });
      return { ok: navRes?.ok !== false, action: 'home', waypoint: wp, nav: navRes };
    }
    if (action === 'save') {
      if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'save requires name');
      const pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
        ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
        : state.blockPosition || state.position;
      if (!pos) throw new AgentError(CODES.ACTION_FAILED, 'Cannot determine coordinates to save waypoint');
      const wp = this.waypoints.save({ serverKey, dimension, name: args.name, x: pos.x, y: pos.y, z: pos.z, tag: args.tag || 'user', note: args.note || null });
      return { ok: true, action: 'save', waypoint: wp };
    }
    if (action === 'get') {
      if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'get requires name');
      const wp = this.waypoints.get({ serverKey, dimension, name: args.name });
      if (!wp) throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${args.name}" not found in ${dimension}`);
      return { ok: true, action: 'get', waypoint: wp };
    }
    if (action === 'delete' || action === 'remove') {
      if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'delete requires name');
      const deleted = this.waypoints.delete({ serverKey, dimension, name: args.name });
      return { ok: deleted, action: 'delete', name: args.name, deleted };
    }
    if (action === 'goto') {
      if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'goto requires name');
      const wp = this.waypoints.get({ serverKey, dimension, name: args.name });
      if (!wp) throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${args.name}" not found in ${dimension}`);
      return await backend.goto({ x: wp.x, y: wp.y, z: wp.z, range: args.range ?? 1, timeoutMs: args.timeoutMs, waitMs: args.waitMs });
    }
    throw new AgentError(CODES.INVALID_ARGS, `Unknown waypoint action "${args.action}". Supported: save, list, get, delete, goto`);
  }
}
