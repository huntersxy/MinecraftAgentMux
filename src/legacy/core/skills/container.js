import { AgentError, CODES } from '../errors.js';
import { clampInt, sleep } from '../util.js';
import { transferItems } from './transfer.js';
import { isContainerWithLid } from '../block-taxonomy.js';
import { CONTAINER_BLOCKS, normalizeItemName } from '../smelting-data.js';

export async function openContainerAt(skills, backend, pos, { block = 'chest', serverKey, dimension, worldId, timeoutMs = 45000 } = {}) {
  await skills._approachBlock(backend, pos, { reach: 3.8, timeoutMs });
  // Close any previously open container first
  await backend.closeContainer().catch(() => {});
  const useRes = await skills._withLineOfSightRetry(backend, pos, () => backend.interact({ action: 'use_block', x: pos.x, y: pos.y, z: pos.z }));
  await sleep(180);
  const cont = await backend.container();
  if (!cont?.open) {
    const blockName = String(useRes?.block || block || '').toLowerCase();
    let above = [];
    if (isContainerWithLid(blockName)) {
      const sampled = await backend.blocksAt({
        positions: [
          { x: pos.x, y: pos.y + 1, z: pos.z },
          { x: pos.x, y: pos.y + 2, z: pos.z },
        ],
      }).catch(() => null);
      above = (sampled?.blocks || []).filter((b) => b && !b.isAir && b.boundingBox === 'block');
    }
    const blockedAbove = above.length > 0;
    throw new AgentError(
      CODES.ACTION_FAILED,
      blockedAbove
        ? `Container at (${pos.x},${pos.y},${pos.z}) is blocked above by ${above[0].name}`
        : `Container at (${pos.x},${pos.y},${pos.z}) did not open (block=${useRes?.block || block})`,
      {
        pos,
        container: cont,
        reason: blockedAbove ? 'CONTAINER_BLOCKED_ABOVE' : 'CONTAINER_NOT_OPENED',
        ...(blockedAbove ? { blockersAbove: above } : {}),
      },
    );
  }
  const recorded = recordContainer(skills.chestMemory, cont, { serverKey, dimension, worldId, pos, block: useRes?.block || block });
  return { cont, recorded };
}

function recordContainer(memory, cont, { serverKey, dimension, worldId, pos, block }) {
  const items = (cont.slots || [])
    .filter((s) => !s.isPlayerSlot && s.item)
    .map((s) => ({ slot: s.index, name: s.item.name, displayName: s.item.displayName, count: s.item.count }));
  return memory.record({ serverKey, dimension, worldId, pos, block, title: cont.title || null, items });
}

export async function refreshOpenContainerMemory(skills, backend, location) {
  const cont = await backend.container().catch(() => null);
  return cont?.open ? recordContainer(skills.chestMemory, cont, location) : null;
}

export async function depositToOpenContainer(backend, { items, allExcept }) {
  if (items?.length) return transferItems(backend, items, true);
  const kept = new Set((allExcept || []).map(normalizeItemName));
  const cont = await backend.container();
  const names = new Set(cont.slots.filter((s) => s.isPlayerSlot && s.item).map((s) => normalizeItemName(s.item.name)));
  const requests = [...names].filter((item) => !kept.has(item)).map((item) => ({ item }));
  return transferItems(backend, requests, true);
}

export async function container(skills, args = {}) {
  const action = String(args.action || 'scan').toLowerCase();
  const { backend, serverKey, dimension, worldId, origin } = await skills._context();
  const radius = clampInt(args.radius, 2, 48, 24);

  if (action === 'scan') {
    const found = await backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: clampInt(args.maxCount, 1, 64, 32) });
    const containers = (found.blocks || []).map((b) => {
      const mem = skills.chestMemory.get({ serverKey, dimension, worldId, pos: b });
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
        const mem = skills.chestMemory.get({ serverKey, dimension, worldId, pos: b });
        const age = mem?.lastInspectedAt ? Date.now() - Date.parse(mem.lastInspectedAt) : Infinity;
        if (!onlyUnindexed || !mem || age > staleMs) targets.push(b);
      }
    }
    const inspected = [];
    const errors = [];
    for (const t of targets) {
      try {
        const { recorded } = await skills._openContainerAt(backend, t, { block: t.name, serverKey, dimension, worldId, timeoutMs: args.timeoutMs ?? 45000 });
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
      await skills.container({ action: 'inspect', radius, limit: clampInt(args.maxInspect, 1, 12, 4) });
    }
    const inv = await backend.inventory();
    const results = {};
    for (const itemName of wantedList) {
      const memFound = skills.chestMemory.findItem({ serverKey, dimension, worldId, item: itemName, origin, radius });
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
      const found = skills.chestMemory.findItem({ serverKey, dimension, worldId, item: itemsReq[0].item, origin, radius });
      if (!found.matches.length) {
        throw new AgentError(CODES.ACTION_FAILED, `No known nearby container contains "${itemsReq[0].item}". Run mc_container action="inspect" first or pass x,y,z.`);
      }
      pos = found.matches[0].pos;
    }
    const invBefore = (await backend.inventory()).counts || {};
    await skills._openContainerAt(backend, pos, { serverKey, dimension, worldId, timeoutMs: args.timeoutMs ?? 45000 });
    let taken = {};
    try {
      taken = await transferItems(backend, itemsReq, false);
      await skills._refreshOpenContainerMemory(backend, { pos, block: 'chest', serverKey, dimension, worldId });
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
    await skills._openContainerAt(backend, pos, { serverKey, dimension, worldId, timeoutMs: args.timeoutMs ?? 45000 });
    let deposited = {};
    try {
      deposited = await skills._depositToOpenContainer(backend, { items: itemsReq, allExcept: args.allExcept });
      await skills._refreshOpenContainerMemory(backend, { pos, block: 'chest', serverKey, dimension, worldId });
    } finally {
      await backend.closeContainer().catch(() => {});
    }
    return { ok: !itemsReq || Object.keys(deposited).length > 0, action: 'deposit', pos, deposited, inventory: await backend.inventory() };
  }

  throw new AgentError(CODES.INVALID_ARGS, `Unknown container action "${args.action}". Supported: scan, inspect, search, withdraw, deposit`);
}
