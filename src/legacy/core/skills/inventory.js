import { scopeFromAgent } from '../memory/scope.js';
import { DANGER_HEALTH } from '../damage-assessment.js';
import { getBackendTraits } from '../backend-registry.js';
import { AgentError, CODES } from '../errors.js';
import { clampInt, sleep } from '../util.js';
import { foodScore, normalizeItemName, scoreEquipmentItem } from '../smelting-data.js';
import { inventoryCountOf, MAX_INVENTORY_COUNT } from './skill-data.js';

export async function inventory(skills, args = {}) {
  const action = String(args.action || 'summary').toLowerCase();
  const { backend } = await skills._context();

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
    let decision;
    let foodItem = args.item ? normalizeItemName(args.item) : null;
    if (!foodItem) {
      const foods = (inv.items || [])
        .filter((it) => foodScore(it.name) > 0)
        .sort((a, b) => foodScore(b.name) - foodScore(a.name));
      if (!foods.length) throw new AgentError(CODES.ACTION_FAILED, 'No food items found in inventory');
      // Prefer normal food over golden_apple unless health is low or only golden_apple exists
      const normal = foods.filter(f => !['golden_apple', 'enchanted_golden_apple'].includes(f.name));
      const candidates = (stBefore.health ?? 20) > DANGER_HEALTH && normal.length ? normal : foods;
      const names = [...new Set(candidates.map(f => f.name))];
      if (names.length > 1 && (stBefore.health ?? 20) > DANGER_HEALTH) {
        decision = skills.agent?.memoryHub?.learning?.choose(scopeFromAgent(skills.agent, stBefore), 'inventory', 'food', names);
      }
      foodItem = decision?.selected || names[0];
    }
    const beforeCount = inv.counts?.[foodItem] || 0;
    if (beforeCount <= 0) throw new AgentError(CODES.ACTION_FAILED, `Food item "${foodItem}" not in inventory`);
    await backend.equip({ item: foodItem, destination: 'hand' });
    const holdTicks = clampInt(args.holdTicks, 10, 100, 38);
    let useResult = await backend.interact({ action: 'use_item', holdTicks, offhand: false });
    await sleep(350);
    let stAfter = await backend.state();
    let invAfter = await backend.inventory();
    let afterCount = invAfter.counts?.[foodItem] || 0;
    // HeadlessMC can deliver the food update before its inventory mirror
    // removes the consumed stack. Prefer the authoritative hunger change and
    // make one retry only when neither hunger nor inventory changed.
    const firstUseChanged = (stAfter.food ?? 0) > (stBefore.food ?? 0) || afterCount < beforeCount;
    if (!firstUseChanged && getBackendTraits(backend).retryFoodUse && (stAfter.health ?? 20) > DANGER_HEALTH && (stAfter.food ?? 20) < 20) {
      useResult = await backend.interact({ action: 'use_item', holdTicks, offhand: false }).catch(() => useResult);
      await sleep(350);
      stAfter = await backend.state();
      invAfter = await backend.inventory();
      afterCount = invAfter.counts?.[foodItem] || 0;
    }
    return {
      ok: afterCount < beforeCount || (stAfter.food ?? 0) > (stBefore.food ?? 0),
      action: 'eat',
      item: foodItem,
      ...(decision && { strategyDecision: decision }),
      consumed: Math.max(0, beforeCount - afterCount),
      foodBefore: stBefore.food ?? null,
      foodAfter: stAfter.food ?? null,
      healthBefore: stBefore.health ?? null,
      healthAfter: stAfter.health ?? null,
      ...(useResult?.interactionResult ? { interactionResult: useResult.interactionResult } : {}),
    };
  }

  if (action === 'drop') {
    const itemName = normalizeItemName(args.item || '');
    if (!itemName) throw new AgentError(CODES.INVALID_ARGS, 'drop requires item');
    const invBefore = await backend.inventory?.().catch(() => null);
    const beforeKnown = inventoryCountOf(invBefore, itemName);
    if (beforeKnown !== null && beforeKnown <= 0) {
      throw new AgentError(CODES.ACTION_FAILED, `Item "${itemName}" is not in the inventory`);
    }
    const hasExplicitCount = args.count !== undefined && args.count !== null && args.count !== '';
    const requestedCount = hasExplicitCount ? clampInt(args.count, 1, MAX_INVENTORY_COUNT, 1) : null;
    const dropAll = !hasExplicitCount && args.all !== false;
    const targetCount = hasExplicitCount
      ? Math.min(requestedCount, beforeKnown ?? requestedCount)
      : (dropAll ? null : 1);
    if (hasExplicitCount && targetCount <= 0) {
      throw new AgentError(CODES.ACTION_FAILED, `Item "${itemName}" is not in the inventory`);
    }
    let droppedCount = 0;
    let previousCount = beforeKnown;
    let lastResult = null;
    const maxIterations = hasExplicitCount ? Math.min(64, Math.max(1, targetCount)) : 1;
    for (let i = 0; i < maxIterations; i++) {
      if (hasExplicitCount && droppedCount >= targetCount) break;
      await backend.equip({ item: itemName, destination: 'hand' });
      const chunkRequest = hasExplicitCount ? Math.max(1, targetCount - droppedCount) : null;
      const res = await backend.interact({
        action: 'drop_item',
        all: dropAll,
        ...(chunkRequest !== null ? { count: chunkRequest } : {}),
      });
      lastResult = res;
      const reportedDropped = Number(res?.droppedCount ?? res?.count);
      const invNow = await backend.inventory?.().catch(() => null);
      const nowKnown = inventoryCountOf(invNow, itemName);
      const observedDelta = previousCount !== null && nowKnown !== null
        ? Math.max(0, previousCount - nowKnown)
        : null;
      let chunkDropped;
      if (Number.isFinite(reportedDropped) && reportedDropped > 0) chunkDropped = reportedDropped;
      else if (observedDelta !== null && observedDelta > 0) chunkDropped = observedDelta;
      else if (res?.ok === false || res?.dropped === false) chunkDropped = 0;
      else chunkDropped = hasExplicitCount ? chunkRequest : (dropAll ? (beforeKnown ?? 1) : 1);
      droppedCount += Math.max(0, chunkDropped);
      if (nowKnown !== null) previousCount = nowKnown;
      if (!hasExplicitCount || droppedCount >= targetCount) break;
      if (chunkDropped <= 0) break;
      if (nowKnown !== null && nowKnown <= 0) break;
      // Only repeat when the backend actually made measurable progress
      // through a partial stack/batch instead of ignoring the request.
      const partialReported = Number.isFinite(reportedDropped) && reportedDropped > 0 && reportedDropped < chunkRequest;
      const partialObserved = observedDelta !== null && observedDelta > 0 && observedDelta < chunkRequest;
      if (!partialReported && !partialObserved) break;
    }
    const invAfter = await backend.inventory?.().catch(() => null);
    const afterKnown = inventoryCountOf(invAfter, itemName);
    const beforeCount = beforeKnown ?? (lastResult?.itemBefore?.count ?? null);
    const afterCount = beforeCount !== null
      ? Math.max(0, beforeCount - droppedCount)
      : afterKnown;
    const effectiveRequested = hasExplicitCount
      ? requestedCount
      : (dropAll ? (beforeCount ?? droppedCount) : 1);
    return {
      ...lastResult,
      ok: lastResult?.ok !== false,
      action: 'drop',
      item: itemName,
      all: dropAll,
      ...(hasExplicitCount ? { count: targetCount } : {}),
      requestedCount: effectiveRequested,
      beforeCount,
      afterCount,
      droppedCount,
      remaining: Math.max(0, effectiveRequested - droppedCount),
    };
  }

  if (action === 'collect') {
    const radius = clampInt(args.radius, 2, 32, 12);
    const invBefore = (await backend.inventory()).counts || {};
    const obs = await backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: radius, chatLimit: 0 });
    const drops = (obs.nearbyEntities?.entities || []).filter((e) => normalizeItemName(e.name) === 'item' || e.itemName);
    let visited = 0;
    const attempts = [];
    for (const drop of drops.slice(0, clampInt(args.max, 1, 16, 8))) {
      if (!drop.position) continue;
      attempts.push({ id: drop.id ?? null, itemName: drop.itemName || null, itemCount: drop.itemCount || null, position: drop.position });
      await backend.goto({ ...drop.position, goal: 'block', range: 0, allowBreak: false, allowPlace: false, timeoutMs: 3500, stuckMs: 2500 }).catch(() => {});
      visited++;
      await sleep(150);
    }
    const invAfter = await backend.inventory();
    const collected = {};
    for (const [k, v] of Object.entries(invAfter.counts || {})) {
      const d = v - (invBefore[k] || 0);
      if (d > 0) collected[k] = d;
    }
    return { ok: true, action: 'collect', dropsFound: drops.length, visited, attempts, collected, inventory: invAfter };
  }

  throw new AgentError(CODES.INVALID_ARGS, `Unknown inventory action "${args.action}". Supported: summary, equip, eat, drop, collect`);
}
