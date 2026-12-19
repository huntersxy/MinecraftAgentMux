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
import { moveStack, transferItems } from './transfer.js';
import { buildAcquirePlan } from './craft-planner.js';
import { buildObtainPlan } from './obtain-planner.js';
import { WaypointStore } from '../waypoints.js';
import {
  BED_BLOCKS,
  CONTAINER_BLOCKS,
  FOOD_SCORES,
  FUEL_ITEMS,
  chooseFuel,
  FURNACE_BLOCKS,
  foodScore,
  isHostileEntityName,
  normalizeItemName,
  scoreEquipmentItem,
} from '../smelting-data.js';
import {
  classifyHostile,
  computeFleeOrigin,
  evaluateCombatReadiness,
  filterReachableHostiles,
  weaponCooldownMs,
} from '../combat-tactics.js';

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

  async _depositToOpenContainer(backend, { items, allExcept }) {
    if (items?.length) return transferItems(backend, items, true);
    const kept = new Set((allExcept || []).map(normalizeItemName));
    const cont = await backend.container();
    const names = new Set(cont.slots.filter((s) => s.isPlayerSlot && s.item).map((s) => normalizeItemName(s.item.name)));
    const requests = [...names].filter((item) => !kept.has(item)).map((item) => ({ item }));
    return transferItems(backend, requests, true);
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
        taken = await transferItems(backend, itemsReq, false);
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
      return { ok: !itemsReq || Object.keys(deposited).length > 0, action: 'deposit', pos, deposited, inventory: await backend.inventory() };
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown container action "${args.action}". Supported: scan, inspect, search, withdraw, deposit`);
  }

  /* ================================ mc_craft =============================== */

  async _gatherCraftContext({ item, radius, inspectUnindexedChests, maxChestsToInspect }) {
    const { backend, serverKey, dimension, origin } = await this._context();
    const targetItem = normalizeItemName(item);
    // Independent reads. Keep separate result limits so a large chest wall
    // cannot crowd a crafting table or furnace out of the nearest hits.
    const [inv, recRes, nearbyContRes, nearbyTableRes, nearbyFurnaceRes] = await Promise.all([
      backend.inventory(), backend.recipes({ item: targetItem }),
      backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 32 }),
      backend.findBlocks({ blocks: ['crafting_table'], radius, maxCount: 1 }),
      backend.findBlocks({ blocks: FURNACE_BLOCKS, radius, maxCount: 16 }),
    ]);

    const seenKeys = new Set();
    const unindexed = [];
    for (const b of nearbyContRes.blocks || []) {
      const k = posKey(b);
      if (seenKeys.has(k)) continue;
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
    const knownContainers = this.chestMemory.listNearby({ serverKey, dimension, origin, radius })
      .filter((c) => nearbyContRes.truncated || seenKeys.has(posKey(c.pos)));

    return {
      backend,
      serverKey,
      dimension,
      origin,
      inv: inspectedNow.length ? await backend.inventory() : inv,
      recRes,
      knownContainers,
      unindexedContainers: remainingUnindexed,
      inspectedNow,
      nearbyWorkstations: {
        craftingTable: nearbyTableRes.blocks?.[0] || null,
        furnace: nearbyFurnaceRes.blocks?.[0] || null,
        furnaces: nearbyFurnaceRes.blocks || [],
      },
    };
  }

  async _placeWorkstationNearby(backend, name) {
    const st = await backend.state();
    const base = st?.blockPosition;
    if (!base) throw new AgentError(CODES.ACTION_FAILED, `Cannot place ${name}: player position unknown`);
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
        await backend.equip({ item: name, destination: 'hand' });
        const placed = await backend.interact({ action: 'place_block', x: target.x, y: target.y, z: target.z, face: 'up' });
        if (placed?.placed) {
          for (let attempt = 0; attempt < 8; attempt++) {
            const check = await backend.blocksAt({ x: target.x, y: target.y, z: target.z });
            if (check.blocks?.[0]?.name === name) return { x: target.x, y: target.y, z: target.z, name };
            await sleep(100);
          }
          throw new AgentError(CODES.ACTION_FAILED, `Placement of ${name} was not confirmed`, { target });
        }
      }
    }
    throw new AgentError(CODES.ACTION_FAILED, `Could not find a free adjacent spot to place ${name}`);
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
      allowPlaceCraftingTable,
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
        ok: afterCount - beforeCount >= count,
        remaining: Math.max(0, count - (afterCount - beforeCount)),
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
      const smelt = plan.smeltPlan;
      if (!smelt?.hasEnoughInput || !smelt.hasFuel || !smelt.nearestFurnace) {
        throw new AgentError(CODES.ACTION_FAILED, 'Smelting requires enough input, fuel and a compatible furnace', { smelt });
      }
      for (const wp of smelt.withdrawPlan) {
        const w = await this.container({ action: 'withdraw', ...wp.pos, items: wp.items });
        steps.push({ step: 'withdraw_materials', pos: wp.pos, requested: wp.items, withdrawn: w.withdrawn });
      }
      const { input, count: inputs, fuel, fuelCount, nearestFurnace: { x, y, z } } = smelt;
      const sm = await this.smelt({ action: 'start', item: targetItem, input, count: inputs, fuel, fuelCount, x, y, z });
      steps.push({ step: 'smelt_start', result: sm });
      return { ok: sm.ok, mode: 'execute', strategy: 'smelt', item: targetItem, requestedCount: count, steps, smelt: sm };
    }

    if (chosenStrategy === 'craft_direct' || chosenStrategy === 'withdraw_and_craft') {
      const recipe = args.recipeIndex !== undefined
        ? plan.recipes.find((r) => r.recipeIndex === Number(args.recipeIndex))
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
        tablePos = await this._placeWorkstationNearby(ctx.backend, 'crafting_table');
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
        if (subRes.craftedCount < sub.produces) throw new AgentError(CODES.ACTION_FAILED, `Incomplete sub-craft of ${sub.item}`, { steps });
      }

      const mainRes = await executeCraftOp(targetItem, recipe.craftOps, recipe.requiresTable, recipe.id);
      steps.push({ step: 'craft', item: targetItem, ops: recipe.craftOps, craftedCount: mainRes.craftedCount, tablePos: recipe.requiresTable ? tablePos : null });

      const afterInv = await ctx.backend.inventory();
      const afterCount = afterInv.counts?.[targetItem] || 0;
      return {
        ok: afterCount - beforeCount >= count,
        remaining: Math.max(0, count - (afterCount - beforeCount)),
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
      recipeProvider: (name) => name === targetItem ? ctx.recRes : ctx.backend.recipes({ item: name }).catch(() => null),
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
      return { ...plan, ok: false, mode: 'execute' };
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
      ok: queued.ok,
      mode: 'execute',
      item: targetItem,
      jobId: queued.jobId,
      state: queued.state,
      ...(queued.error ? { error: queued.error } : {}),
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
    const { backend, serverKey, dimension } = await this._context();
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

    if (!furnacePos && !explicit && action === 'start' && args.allowPlaceFurnace === true && stations.includes('furnace')) {
      furnacePos = await this._placeWorkstationNearby(backend, 'furnace');
    }
    if (!furnacePos) throw new AgentError(CODES.ACTION_FAILED, explicit
      ? 'No compatible furnace at the specified coordinates'
      : `No compatible furnace within ${radius} blocks`, { stations });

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
      await this._openContainerAt(backend, furnacePos, { block: furnacePos.name, serverKey, dimension });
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

  /* =============================== mc_world ================================ */

  async world(args = {}) {
    const action = String(args.action || '').toLowerCase();
    const backend = this._backend('state');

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
      let entityId = args.entityId;
      const autoPickHostile = args.hostile === true && !targetName && entityId === undefined;
      if (!targetName && entityId === undefined && !autoPickHostile) {
        throw new AgentError(CODES.INVALID_ARGS, 'combat_engage requires type/name, entityId, or hostile=true');
      }

      const radius = clampInt(args.radius, 2, 48, 20);
      const maxHits = args.kill ? clampInt(args.maxHits, 1, 40, 15) : clampInt(args.maxHits, 1, 20, 1);
      const dangerHealth = clampInt(args.dangerHealth, 1, 18, 6);
      const autoFlee = args.autoFlee !== false;
      const deadline = Date.now() + clampInt(args.timeoutMs, 2000, 120000, 25000);

      let weaponName = null;
      let shieldReady = false;
      let shieldUsed = false;
      if (args.autoEquip !== false) {
        const eqSword = await this.inventory({ action: 'equip', item: 'best_sword' }).catch(() => null);
        if (eqSword?.item) weaponName = eqSword.item;
        else {
          const eqAxe = await this.inventory({ action: 'equip', item: 'best_axe' }).catch(() => null);
          if (eqAxe?.item) weaponName = eqAxe.item;
        }
        if (args.useShield !== false) {
          const invNow = await backend.inventory().catch(() => null);
          const readiness = evaluateCombatReadiness(invNow);
          if (readiness.hasShield && !readiness.shieldEquipped) {
            const eqShield = await this.inventory({ action: 'equip', item: 'shield', destination: 'offhand' }).catch(() => null);
            shieldReady = !!(eqShield && eqShield.ok !== false);
          } else {
            shieldReady = readiness.shieldEquipped;
          }
        }
      }

      let hits = 0;
      let killed = false;
      let fled = false;
      let abortReason = null;
      let strategy = 'melee';
      let engagedTarget = null;
      let consecutiveMisses = 0;

      while (hits < maxHits && Date.now() < deadline) {
        const st = await backend.state();
        if (!weaponName && st?.heldItem?.name) weaponName = st.heldItem.name;
        const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: Math.max(radius, 20), chatLimit: 0 });
        const entities = obs.nearbyEntities?.entities || [];

        if (typeof st.health === 'number' && st.health <= dangerHealth) {
          abortReason = 'DANGER_LOW_HEALTH';
          if (autoFlee && typeof backend.navAction === 'function') {
            const nearbyThreats = await filterReachableHostiles(entities, st.position, {
              blocksAt: typeof backend.blocksAt === 'function' ? (a) => backend.blocksAt(a) : null,
              maxDistance: 14,
              includeProvoked: true,
            });
            const origin = computeFleeOrigin(st.position, nearbyThreats);
            if (origin) {
              await backend.navAction({ action: 'flee', x: origin.x, y: origin.y, z: origin.z, distance: 12, timeoutMs: 8000, waitMs: 3500 }).catch(() => {});
              fled = true;
            }
          }
          break;
        }

        let match = null;
        if (entityId !== undefined) {
          match = entities.find((e) => e.id === Number(entityId));
        } else if (targetName) {
          const key = normalizeItemName(targetName);
          match = entities.find((e) => normalizeItemName(e.name).includes(key));
        } else if (autoPickHostile) {
          const reachable = await filterReachableHostiles(entities, st.position, {
            blocksAt: typeof backend.blocksAt === 'function' ? (a) => backend.blocksAt(a) : null,
            maxDistance: radius,
          });
          match = reachable[0]?.entity || null;
          if (match) entityId = match.id;
        }

        if (!match) {
          if (hits > 0) killed = true;
          else abortReason = 'TARGET_NOT_FOUND';
          break;
        }

        engagedTarget = { id: match.id, name: match.name };
        const profile = classifyHostile(match.name);
        strategy = profile.archetype === 'explosive'
          ? 'kite_creeper'
          : profile.archetype === 'ranged'
            ? 'shield_approach'
            : 'melee';

        // Raise offhand shield briefly before closing in on ranged enemies
        if (shieldReady && strategy === 'shield_approach' && match.distance > 3.6 && match.distance <= 14 && typeof backend.interact === 'function') {
          if (match.position && typeof backend.look === 'function') {
            await backend.look({ x: match.position.x, y: match.position.y + 1.2, z: match.position.z }).catch(() => {});
          }
          await backend.interact({ action: 'use_item', offhand: true, holdTicks: 8 }).catch(() => {});
          shieldUsed = true;
        }

        const desiredReach = strategy === 'kite_creeper' ? 3.4 : 3.1;
        if (match.distance > desiredReach && match.position) {
          const go = await backend.goto({
            x: match.position.x,
            y: match.position.y,
            z: match.position.z,
            range: strategy === 'kite_creeper' ? 2.6 : 2,
            timeoutMs: 6500,
          }).catch(() => null);
          if (go && go.ok === false && go.error?.reason === 'DANGER_LOW_HEALTH') {
            abortReason = 'DANGER_LOW_HEALTH';
            break;
          }
        }

        try {
          const atk = await backend.interact({ action: 'attack_entity', entityId: match.id, radius: 5 });
          hits++;
          consecutiveMisses = 0;
          if (atk.entityStillPresent === false) {
            killed = true;
            break;
          }
          // Creeper kiting: backstep immediately after each hit to reset explosion fuse!
          if (strategy === 'kite_creeper' && typeof backend.move === 'function') {
            if (match.position && typeof backend.look === 'function') {
              await backend.look({ x: match.position.x, y: match.position.y + 1.0, z: match.position.z }).catch(() => {});
            }
            await backend.move({ forward: -1, ticks: 10 }).catch(() => {});
          }
        } catch {
          consecutiveMisses++;
          if (consecutiveMisses >= 3) {
            abortReason = 'TARGET_UNREACHABLE';
            break;
          }
        }

        const cooldown = weaponCooldownMs(weaponName);
        if (hits < maxHits && Date.now() < deadline) {
          await sleep(Math.min(cooldown, Math.max(100, deadline - Date.now())));
        }
      }
      return {
        ok: hits > 0 && (!abortReason || killed),
        action: 'combat_engage',
        target: engagedTarget,
        strategy,
        weapon: weaponName,
        shieldUsed,
        hits,
        killed,
        fled,
        abortReason,
        state: await backend.state(),
      };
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
        this.agent.idle._anchorDimension = wp.dimension || dimension || null;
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
