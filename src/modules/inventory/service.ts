/**
 * Inventory module use cases: inventory actions (summary/equip/eat/drop/
 * collect) and container actions (scan/inspect/search/withdraw/deposit).
 *
 * Every effect is delegated to an injected port. `ActionContext` is required
 * per call and provides both cancellation/deadline checks and the memory
 * scope (`identity.serverKey`/`dimension`/`worldId`).
 */
import type { ActionContext } from '../../ports/session.ts';
import { CODES, AgentError } from '../../shared/errors.ts';
import {
  CONTAINER_BLOCKS,
  isContainerWithLid,
  normalizeItemName,
} from '../knowledge/index.ts';
import {
  asRecord,
  clampInt,
  errorMessage,
  firstTruthy,
  firstTruthyString,
  floorVec3,
  isUnknownArray,
  nonEmptyStringOrNull,
  textOf,
  toVec3,
  truthyNumberOrNull,
} from './guards.ts';
import {
  ARMOR_SLOTS,
  DANGER_HEALTH,
  bestEquipmentItem,
  equipmentCategoryOf,
  foodCandidateNames,
  inventoryCountOf,
  inventoryCounts,
  inventoryItems,
  summarizeItems,
} from './items.ts';
import {
  hasPartialDropProgress,
  normalizeDepositRequests,
  normalizeSearchItems,
  normalizeWithdrawRequests,
  parseBlockPosition,
  parseTimeoutMs,
  planDrop,
  resolveDropOutcome,
  resolveDroppedChunk,
} from './plan.ts';
import type { InventoryDeps } from './ports.ts';
import {
  depositToOpenContainer as depositToOpenContainerWith,
  transferItems as transferItemsWith,
} from './transfer.ts';
import type {
  ActorStateView,
  ArmorEquipmentEntry,
  BlockInfo,
  ChestMemoryFindItemResult,
  ChestMemoryItemInput,
  ChestMemoryRecordView,
  ChestScopeRef,
  CollectAttempt,
  ContainerInspectError,
  ContainerMemoryLocation,
  ContainerResult,
  ContainerScanEntry,
  ContainerSearchEntry,
  ContainerView,
  DepositToOpenContainerOptions,
  FoodDecision,
  InteractResult,
  InteractUseItemParams,
  InventoryResult,
  InventorySnapshot,
  OpenContainerOptions,
  OpenContainerResult,
  TransferRequest,
  Vec3,
} from './types.ts';

export interface InventoryService {
  inventory(args: unknown, ctx: ActionContext): Promise<InventoryResult>;
  container(args: unknown, ctx: ActionContext): Promise<ContainerResult>;
  openContainerAt(
    pos: Vec3,
    options: OpenContainerOptions,
    ctx: ActionContext,
  ): Promise<OpenContainerResult>;
  refreshOpenContainerMemory(
    location: ContainerMemoryLocation,
    ctx: ActionContext,
  ): Promise<unknown>;
  depositToOpenContainer(
    options?: DepositToOpenContainerOptions,
  ): Promise<Record<string, number>>;
  transferItems(
    requests: readonly TransferRequest[],
    fromPlayer: boolean,
  ): Promise<Record<string, number>>;
}

interface InspectTarget {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
}

class DefaultInventoryService implements InventoryService {
  private readonly deps: InventoryDeps;

  constructor(deps: InventoryDeps) {
    this.deps = deps;
  }

  private assertActive(ctx: ActionContext): void {
    if (ctx.signal?.aborted) {
      throw new AgentError(CODES.CANCELLED, 'Inventory operation was cancelled');
    }
    if (ctx.deadlineMs !== undefined && this.deps.clock.nowMs() > ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, 'Inventory operation exceeded its deadline');
    }
  }

  private scopeOf(ctx: ActionContext): ChestScopeRef {
    const { serverKey, dimension, worldId } = ctx.identity;
    return worldId === undefined
      ? { serverKey, dimension }
      : { serverKey, dimension, worldId };
  }

  private async safeClose(ctx: ActionContext): Promise<void> {
    try {
      await this.deps.backend.closeContainer();
    } catch (error) {
      this.deps.logger?.debug('inventory: closeContainer failed', {
        message: errorMessage(error),
        ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
      });
    }
  }

  private async getChestMemory(
    pos: Vec3,
    ctx: ActionContext,
  ): Promise<ChestMemoryRecordView | null> {
    const memory = this.deps.chestMemory;
    if (!memory) return null;
    return (await memory.get({ ...this.scopeOf(ctx), pos })) ?? null;
  }

  private async recordContainer(
    cont: ContainerView,
    location: { readonly pos: Vec3; readonly block: string },
    ctx: ActionContext,
  ): Promise<unknown> {
    const memory = this.deps.chestMemory;
    if (!memory) return null;
    const items: ChestMemoryItemInput[] = [];
    for (const slot of cont.slots ?? []) {
      if (slot.isPlayerSlot || !slot.item) continue;
      const item = slot.item;
      items.push({
        slot: slot.index,
        name: item.name,
        ...(item.displayName !== undefined ? { displayName: item.displayName } : {}),
        count: item.count,
      });
    }
    return await memory.record({
      ...this.scopeOf(ctx),
      pos: location.pos,
      block: location.block,
      title: nonEmptyStringOrNull(cont.title),
      items,
    });
  }

  private async resolveOrigin(): Promise<Vec3 | null> {
    const st: ActorStateView = (await this.deps.backend.state().catch(() => null)) ?? {};
    const blockPosition = toVec3(st.blockPosition);
    if (blockPosition) return blockPosition;
    const position = toVec3(st.position);
    return position ? floorVec3(position) : null;
  }

  async inventory(args: unknown, ctx: ActionContext): Promise<InventoryResult> {
    this.assertActive(ctx);
    const input = asRecord(args);
    const rawAction = firstTruthy(input['action'], 'summary');
    const action = textOf(rawAction, 'summary').toLowerCase();
    switch (action) {
      case 'summary':
      case 'list':
        return await this.inventorySummary();
      case 'equip':
        return await this.equip(input);
      case 'eat':
        return await this.eat(input, ctx);
      case 'drop':
        return await this.drop(input, ctx);
      case 'collect':
        return await this.collect(input, ctx);
      default:
        throw new AgentError(
          CODES.INVALID_ARGS,
          `Unknown inventory action "${textOf(input['action'])}". Supported: summary, equip, eat, drop, collect`,
        );
    }
  }

  private async inventorySummary(): Promise<InventoryResult> {
    const snapshot: InventorySnapshot = (await this.deps.backend.inventory()) ?? {};
    const summary = summarizeItems(inventoryItems(snapshot));
    return {
      ok: true,
      action: 'summary',
      ...snapshot,
      bestTools: summary.bestTools,
      foods: summary.foods,
    };
  }

  private async equip(args: Readonly<Record<string, unknown>>): Promise<InventoryResult> {
    const inv: InventorySnapshot = (await this.deps.backend.inventory()) ?? {};
    const items = inventoryItems(inv);
    const rawSelector = firstTruthy(args['item'], args['selector'], '');
    const selector = normalizeItemName(rawSelector);
    const rawSlot = args['slot'];
    const slot = typeof rawSlot === 'number' && Number.isFinite(rawSlot) ? rawSlot : undefined;
    if (!selector && rawSlot === undefined) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'equip requires item/selector (e.g. "diamond_pickaxe", "best_pickaxe", "best_sword", "best_armor", "shield", "food") or slot',
      );
    }
    if (selector === 'best_armor' || selector === 'armor') {
      const equipped: ArmorEquipmentEntry[] = [];
      for (const armorSlot of ARMOR_SLOTS) {
        const best = bestEquipmentItem(items, armorSlot.category);
        if (!best) continue;
        try {
          await this.deps.backend.equip({
            item: best.name,
            destination: armorSlot.destination,
          });
        } catch (error) {
          this.deps.logger?.debug('inventory: armor equip failed', {
            item: best.name,
            destination: armorSlot.destination,
            message: errorMessage(error),
          });
        }
        equipped.push({ item: best.name, destination: armorSlot.destination });
      }
      return {
        ok: equipped.length > 0,
        action: 'equip',
        selector,
        equipped,
        inventory: await this.deps.backend.inventory(),
      };
    }
    let chosenItem = selector;
    const category = equipmentCategoryOf(selector);
    if (category !== null) {
      const best = bestEquipmentItem(items, category);
      if (!best) {
        throw new AgentError(CODES.ACTION_FAILED, `No ${category} found in inventory`);
      }
      chosenItem = best.name;
    }
    const rawDestination = args['destination'];
    const destination = typeof rawDestination === 'string' && rawDestination
      ? rawDestination
      : (selector === 'shield' ? 'offhand' : 'hand');
    return await this.deps.backend.equip({
      ...(chosenItem ? { item: chosenItem } : {}),
      ...(slot !== undefined ? { slot } : {}),
      destination,
    });
  }

  private async eat(
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<InventoryResult> {
    const stBefore: ActorStateView = (await this.deps.backend.state()) ?? {};
    const invBefore: InventorySnapshot = (await this.deps.backend.inventory()) ?? {};
    const items = inventoryItems(invBefore);
    let foodItem: string | null = args['item'] ? normalizeItemName(args['item']) : null;
    let decision: FoodDecision | undefined;
    if (!foodItem) {
      const healthBefore = stBefore.health ?? 20;
      const names = foodCandidateNames(items, healthBefore);
      const first = names[0];
      if (!first) {
        throw new AgentError(CODES.ACTION_FAILED, 'No food items found in inventory');
      }
      if (names.length > 1 && healthBefore > DANGER_HEALTH && this.deps.foodChoice) {
        const chosen = await this.deps.foodChoice.chooseFood({ ctx, candidates: names });
        decision = chosen ?? undefined;
      }
      foodItem = firstTruthyString(decision?.selected, first);
    }
    const itemToEat = foodItem;
    const beforeCount = inventoryCounts(invBefore)[itemToEat] ?? 0;
    if (beforeCount <= 0) {
      throw new AgentError(CODES.ACTION_FAILED, `Food item "${itemToEat}" not in inventory`);
    }
    await this.deps.backend.equip({ item: itemToEat, destination: 'hand' });
    const holdTicks = clampInt(args['holdTicks'], 10, 100, 38);
    const useParams: InteractUseItemParams = { action: 'use_item', holdTicks, offhand: false };
    let useResult: InteractResult = await this.deps.backend.interact(useParams);
    await this.deps.wait.sleep(350);
    let stAfter: ActorStateView = (await this.deps.backend.state()) ?? {};
    let invAfter: InventorySnapshot = (await this.deps.backend.inventory()) ?? {};
    let afterCount = inventoryCounts(invAfter)[itemToEat] ?? 0;
    // HeadlessMC can deliver the food update before its inventory mirror
    // removes the consumed stack. Prefer the authoritative hunger change and
    // make one retry only when neither hunger nor inventory changed.
    const firstUseChanged = (stAfter.food ?? 0) > (stBefore.food ?? 0) || afterCount < beforeCount;
    const retryFoodUse = this.deps.backendTraits?.retryFoodUse ?? false;
    if (
      !firstUseChanged
      && retryFoodUse
      && (stAfter.health ?? 20) > DANGER_HEALTH
      && (stAfter.food ?? 20) < 20
    ) {
      try {
        useResult = await this.deps.backend.interact(useParams);
      } catch (error) {
        this.deps.logger?.debug('inventory: food-use retry failed', {
          message: errorMessage(error),
        });
      }
      await this.deps.wait.sleep(350);
      stAfter = (await this.deps.backend.state()) ?? {};
      invAfter = (await this.deps.backend.inventory()) ?? {};
      afterCount = inventoryCounts(invAfter)[itemToEat] ?? 0;
    }
    return {
      ok: afterCount < beforeCount || (stAfter.food ?? 0) > (stBefore.food ?? 0),
      action: 'eat',
      item: itemToEat,
      ...(decision ? { strategyDecision: decision } : {}),
      consumed: Math.max(0, beforeCount - afterCount),
      foodBefore: stBefore.food ?? null,
      foodAfter: stAfter.food ?? null,
      healthBefore: stBefore.health ?? null,
      healthAfter: stAfter.health ?? null,
      ...(useResult.interactionResult
        ? { interactionResult: useResult.interactionResult }
        : {}),
    };
  }

  private async drop(
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<InventoryResult> {
    const itemName = normalizeItemName(firstTruthy(args['item'], ''));
    if (!itemName) {
      throw new AgentError(CODES.INVALID_ARGS, 'drop requires item');
    }
    const invBefore = await this.deps.backend.inventory().catch(() => null);
    const beforeKnown = inventoryCountOf(invBefore, itemName);
    if (beforeKnown !== null && beforeKnown <= 0) {
      throw new AgentError(CODES.ACTION_FAILED, `Item "${itemName}" is not in the inventory`);
    }
    const plan = planDrop(args, beforeKnown);
    const targetCount = plan.targetCount;
    if (plan.hasExplicitCount && (targetCount ?? 0) <= 0) {
      throw new AgentError(CODES.ACTION_FAILED, `Item "${itemName}" is not in the inventory`);
    }
    let droppedCount = 0;
    let previousCount = beforeKnown;
    let lastResult: InteractResult | null = null;
    for (let i = 0; i < plan.maxIterations; i++) {
      this.assertActive(ctx);
      if (plan.hasExplicitCount && targetCount !== null && droppedCount >= targetCount) break;
      await this.deps.backend.equip({ item: itemName, destination: 'hand' });
      const chunkRequest = plan.hasExplicitCount && targetCount !== null
        ? Math.max(1, targetCount - droppedCount)
        : null;
      const res = await this.deps.backend.interact({
        action: 'drop_item',
        all: plan.dropAll,
        ...(chunkRequest !== null ? { count: chunkRequest } : {}),
      });
      lastResult = res;
      const reportedDropped = Number(res.droppedCount ?? res.count);
      const invNow = await this.deps.backend.inventory().catch(() => null);
      const nowKnown = inventoryCountOf(invNow, itemName);
      const observedDelta = previousCount !== null && nowKnown !== null
        ? Math.max(0, previousCount - nowKnown)
        : null;
      const chunkDropped = resolveDroppedChunk({
        reportedDropped,
        observedDelta,
        resultOk: res.ok,
        resultDropped: res.dropped,
        hasExplicitCount: plan.hasExplicitCount,
        chunkRequest,
        dropAll: plan.dropAll,
        beforeKnown,
      });
      droppedCount += Math.max(0, chunkDropped);
      if (nowKnown !== null) previousCount = nowKnown;
      if (!plan.hasExplicitCount || (targetCount !== null && droppedCount >= targetCount)) break;
      if (chunkDropped <= 0) break;
      if (nowKnown !== null && nowKnown <= 0) break;
      // Only repeat when the backend actually made measurable progress
      // through a partial stack/batch instead of ignoring the request.
      if (!hasPartialDropProgress({ reportedDropped, observedDelta, chunkRequest })) break;
    }
    const invAfter = await this.deps.backend.inventory().catch(() => null);
    const afterKnown = inventoryCountOf(invAfter, itemName);
    const outcome = resolveDropOutcome({
      beforeKnown,
      afterKnown,
      droppedCount,
      itemBeforeCount: lastResult?.itemBefore?.count ?? null,
      hasExplicitCount: plan.hasExplicitCount,
      requestedCount: plan.requestedCount,
      dropAll: plan.dropAll,
    });
    return {
      ...(lastResult ?? {}),
      ok: lastResult?.ok !== false,
      action: 'drop',
      item: itemName,
      all: plan.dropAll,
      ...(plan.hasExplicitCount ? { count: targetCount } : {}),
      requestedCount: outcome.effectiveRequested,
      beforeCount: outcome.beforeCount,
      afterCount: outcome.afterCount,
      droppedCount,
      remaining: Math.max(0, outcome.effectiveRequested - droppedCount),
    };
  }

  private async collect(
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<InventoryResult> {
    const radius = clampInt(args['radius'], 2, 32, 12);
    const invBefore: InventorySnapshot = (await this.deps.backend.inventory()) ?? {};
    const beforeCounts = inventoryCounts(invBefore);
    const obs = await this.deps.backend.observe({
      includeBlocks: false,
      includeInventory: false,
      includeEntities: true,
      entityRadius: radius,
      chatLimit: 0,
    });
    const entities = obs?.nearbyEntities?.entities ?? [];
    const drops = entities.filter(
      (entity) => normalizeItemName(entity.name) === 'item' || Boolean(entity.itemName),
    );
    const attempts: CollectAttempt[] = [];
    let visited = 0;
    const maxCount = clampInt(args['max'], 1, 16, 8);
    for (const drop of drops.slice(0, maxCount)) {
      this.assertActive(ctx);
      const position = toVec3(drop.position);
      if (!position) continue;
      attempts.push({
        id: drop.id ?? null,
        itemName: nonEmptyStringOrNull(drop.itemName),
        itemCount: truthyNumberOrNull(drop.itemCount),
        position,
      });
      try {
        await this.deps.navigation.gotoDrop(position, ctx);
      } catch (error) {
        this.deps.logger?.debug('inventory: drop collection walk failed', {
          message: errorMessage(error),
        });
      }
      visited++;
      await this.deps.wait.sleep(150);
    }
    const invAfter: InventorySnapshot = (await this.deps.backend.inventory()) ?? {};
    const afterCounts = inventoryCounts(invAfter);
    const collected: Record<string, number> = {};
    for (const [name, count] of Object.entries(afterCounts)) {
      const delta = count - (beforeCounts[name] ?? 0);
      if (delta > 0) collected[name] = delta;
    }
    return {
      ok: true,
      action: 'collect',
      dropsFound: drops.length,
      visited,
      attempts,
      collected,
      inventory: invAfter,
    };
  }

  async container(args: unknown, ctx: ActionContext): Promise<ContainerResult> {
    this.assertActive(ctx);
    const input = asRecord(args);
    const rawAction = firstTruthy(input['action'], 'scan');
    const action = textOf(rawAction, 'scan').toLowerCase();
    const radius = clampInt(input['radius'], 2, 48, 24);
    switch (action) {
      case 'scan':
        return await this.scanContainers(input, radius, ctx);
      case 'inspect':
        return await this.inspectContainers(input, radius, ctx);
      case 'search':
        return await this.searchContainers(input, radius, ctx);
      case 'withdraw':
      case 'take':
        return await this.withdrawFromContainer(input, radius, ctx);
      case 'deposit':
      case 'store':
        return await this.depositToContainer(input, radius, ctx);
      default:
        throw new AgentError(
          CODES.INVALID_ARGS,
          `Unknown container action "${textOf(input['action'])}". Supported: scan, inspect, search, withdraw, deposit`,
        );
    }
  }

  private async scanContainers(
    args: Readonly<Record<string, unknown>>,
    radius: number,
    ctx: ActionContext,
  ): Promise<ContainerResult> {
    const found = await this.deps.backend.findBlocks({
      blocks: CONTAINER_BLOCKS,
      radius,
      maxCount: clampInt(args['maxCount'], 1, 64, 32),
    });
    const containers: ContainerScanEntry[] = [];
    for (const block of found?.blocks ?? []) {
      this.assertActive(ctx);
      const pos = { x: block.x, y: block.y, z: block.z };
      const mem = await this.getChestMemory(pos, ctx);
      const rawLastInspectedAt = mem?.lastInspectedAt;
      const lastInspectedAt = typeof rawLastInspectedAt === 'string' && rawLastInspectedAt
        ? rawLastInspectedAt
        : null;
      const inspectedAtMs = lastInspectedAt === null ? Number.NaN : Date.parse(lastInspectedAt);
      const ageMs = Number.isFinite(inspectedAtMs)
        ? Math.max(0, this.deps.clock.nowMs() - inspectedAtMs)
        : null;
      containers.push({
        pos,
        block: block.name,
        distance: block.distance,
        indexed: Boolean(mem),
        ageMs,
        lastInspectedAt,
        counts: mem?.counts ?? null,
        totalItems: mem?.totalItems ?? null,
      });
    }
    const indexedCount = containers.filter((entry) => entry.indexed).length;
    return {
      ok: true,
      action: 'scan',
      radius,
      total: containers.length,
      indexedCount,
      unindexedCount: containers.length - indexedCount,
      containers,
    };
  }

  private async inspectContainers(
    args: Readonly<Record<string, unknown>>,
    radius: number,
    ctx: ActionContext,
  ): Promise<ContainerResult> {
    const targets: InspectTarget[] = [];
    const explicitPos = parseBlockPosition(args);
    if (explicitPos) {
      const blockName = typeof args['block'] === 'string' && args['block']
        ? args['block']
        : 'chest';
      targets.push({ ...explicitPos, name: blockName });
    } else {
      const found = await this.deps.backend.findBlocks({
        blocks: CONTAINER_BLOCKS,
        radius,
        maxCount: 32,
      });
      const staleMs = clampInt(args['staleMs'], 0, 86400000, 300000);
      const onlyUnindexed = args['force'] !== true;
      const limit = clampInt(args['limit'], 1, 16, 4);
      for (const block of found?.blocks ?? []) {
        if (targets.length >= limit) break;
        this.assertActive(ctx);
        const mem = await this.getChestMemory({ x: block.x, y: block.y, z: block.z }, ctx);
        const inspectedAt = mem?.lastInspectedAt;
        const age = typeof inspectedAt === 'string' && inspectedAt
          ? this.deps.clock.nowMs() - Date.parse(inspectedAt)
          : Number.POSITIVE_INFINITY;
        if (!onlyUnindexed || !mem || age > staleMs) {
          targets.push({
            x: block.x,
            y: block.y,
            z: block.z,
            name: block.name ?? 'chest',
          });
        }
      }
    }
    const timeoutMs = parseTimeoutMs(args['timeoutMs']);
    const inspected: unknown[] = [];
    const errors: ContainerInspectError[] = [];
    for (const target of targets) {
      this.assertActive(ctx);
      const targetPos = { x: target.x, y: target.y, z: target.z };
      try {
        const { recorded } = await this.openContainerAt(
          targetPos,
          { block: target.name, timeoutMs },
          ctx,
        );
        await this.safeClose(ctx);
        inspected.push(recorded);
      } catch (error) {
        await this.safeClose(ctx);
        errors.push({
          pos: targetPos,
          error: errorMessage(error),
        });
      }
    }
    return {
      ok: errors.length === 0 || inspected.length > 0,
      action: 'inspect',
      inspectedCount: inspected.length,
      inspected,
      errors,
    };
  }

  private async searchContainers(
    args: Readonly<Record<string, unknown>>,
    radius: number,
    ctx: ActionContext,
  ): Promise<ContainerResult> {
    const wantedList = normalizeSearchItems(args);
    if (!wantedList.length) {
      throw new AgentError(CODES.INVALID_ARGS, 'search requires item or items[]');
    }
    if (args['inspectUnindexed']) {
      await this.container(
        { action: 'inspect', radius, limit: clampInt(args['maxInspect'], 1, 12, 4) },
        ctx,
      );
    }
    const inv: InventorySnapshot = (await this.deps.backend.inventory()) ?? {};
    const counts = inventoryCounts(inv);
    const origin = await this.resolveOrigin();
    const results: Record<string, ContainerSearchEntry> = {};
    for (const itemName of wantedList) {
      this.assertActive(ctx);
      const memory = this.deps.chestMemory;
      const found: ChestMemoryFindItemResult = memory
        ? await memory.findItem({ ...this.scopeOf(ctx), item: itemName, origin, radius })
        : { totalCount: 0, matches: [] };
      const inInventory = counts[itemName] ?? 0;
      results[itemName] = {
        inInventory,
        inContainers: found.totalCount,
        total: inInventory + found.totalCount,
        containers: found.matches,
      };
    }
    return { ok: true, action: 'search', radius, results };
  }

  private async withdrawFromContainer(
    args: Readonly<Record<string, unknown>>,
    radius: number,
    ctx: ActionContext,
  ): Promise<ContainerResult> {
    const requests = normalizeWithdrawRequests(args);
    const firstRequest = requests[0];
    if (!firstRequest) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'withdraw requires item (+ count) or items:[{item,count}]',
      );
    }
    let pos = parseBlockPosition(args);
    if (!pos) {
      const memory = this.deps.chestMemory;
      const origin = await this.resolveOrigin();
      const found = memory
        ? await memory.findItem({
          ...this.scopeOf(ctx),
          item: firstRequest.item,
          origin,
          radius,
        })
        : null;
      const match = found?.matches[0];
      if (!match) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `No known nearby container contains "${firstRequest.item}". Run mc_container action="inspect" first or pass x,y,z.`,
        );
      }
      pos = match.pos;
    }
    const invBefore: InventorySnapshot = (await this.deps.backend.inventory()) ?? {};
    const beforeCounts = inventoryCounts(invBefore);
    const timeoutMs = parseTimeoutMs(args['timeoutMs']);
    await this.openContainerAt(pos, { timeoutMs }, ctx);
    let taken: Record<string, number> = {};
    try {
      taken = await transferItemsWith(this.deps.backend, requests, false);
      await this.refreshOpenContainerMemory({ pos, block: 'chest' }, ctx);
    } finally {
      await this.safeClose(ctx);
    }
    const invAfter = await this.deps.backend.inventory();
    const afterCounts = inventoryCounts(invAfter ?? {});
    const delta: Record<string, number> = {};
    for (const [name, count] of Object.entries(afterCounts)) {
      const change = count - (beforeCounts[name] ?? 0);
      if (change > 0) delta[name] = change;
    }
    return {
      ok: Object.keys(delta).length > 0,
      action: 'withdraw',
      pos,
      requested: requests,
      withdrawn: delta,
      takenClicks: taken,
      inventory: invAfter,
    };
  }

  private async depositToContainer(
    args: Readonly<Record<string, unknown>>,
    radius: number,
    ctx: ActionContext,
  ): Promise<ContainerResult> {
    let pos = parseBlockPosition(args);
    if (!pos) {
      const found = await this.deps.backend.findBlocks({
        blocks: CONTAINER_BLOCKS,
        radius,
        maxCount: 1,
      });
      const first = found?.blocks?.[0];
      if (!first) {
        throw new AgentError(CODES.ACTION_FAILED, `No container found within ${radius} blocks`);
      }
      pos = { x: first.x, y: first.y, z: first.z };
    }
    const requests = normalizeDepositRequests(args);
    const timeoutMs = parseTimeoutMs(args['timeoutMs']);
    await this.openContainerAt(pos, { timeoutMs }, ctx);
    let deposited: Record<string, number> = {};
    try {
      const allExcept = isUnknownArray(args['allExcept'])
        ? args['allExcept']
        : undefined;
      deposited = await this.depositToOpenContainer({ items: requests, allExcept });
      await this.refreshOpenContainerMemory({ pos, block: 'chest' }, ctx);
    } finally {
      await this.safeClose(ctx);
    }
    return {
      ok: !requests || Object.keys(deposited).length > 0,
      action: 'deposit',
      pos,
      deposited,
      inventory: await this.deps.backend.inventory(),
    };
  }

  async openContainerAt(
    pos: Vec3,
    options: OpenContainerOptions = {},
    ctx: ActionContext,
  ): Promise<OpenContainerResult> {
    this.assertActive(ctx);
    const requestedBlock = options.block ?? 'chest';
    const timeoutMs = parseTimeoutMs(options.timeoutMs);
    await this.deps.navigation.approachBlock(pos, { reach: 3.8, timeoutMs }, ctx);
    // Close any previously open container first.
    await this.safeClose(ctx);
    const useRes = await this.deps.navigation.withLineOfSightRetry(
      pos,
      () => this.deps.backend.interact({ action: 'use_block', x: pos.x, y: pos.y, z: pos.z }),
      ctx,
    );
    await this.deps.wait.sleep(180);
    const cont = await this.deps.backend.container();
    if (!cont?.open) {
      const blockName = firstTruthyString(useRes.block, requestedBlock).toLowerCase();
      let above: readonly BlockInfo[] = [];
      if (isContainerWithLid(blockName)) {
        const sampled = await this.deps.backend.blocksAt({
          positions: [
            { x: pos.x, y: pos.y + 1, z: pos.z },
            { x: pos.x, y: pos.y + 2, z: pos.z },
          ],
        }).catch(() => null);
        above = (sampled?.blocks ?? []).filter(
          (block) => !block.isAir && block.boundingBox === 'block',
        );
      }
      const blockedAbove = above.length > 0;
      const blocker = above[0];
      const blockerName = blocker?.name ?? 'unknown block';
      throw new AgentError(
        CODES.ACTION_FAILED,
        blockedAbove
          ? `Container at (${pos.x},${pos.y},${pos.z}) is blocked above by ${blockerName}`
          : `Container at (${pos.x},${pos.y},${pos.z}) did not open (block=${firstTruthyString(useRes.block, requestedBlock)})`,
        {
          pos,
          container: cont,
          reason: blockedAbove ? 'CONTAINER_BLOCKED_ABOVE' : 'CONTAINER_NOT_OPENED',
          ...(blockedAbove ? { blockersAbove: above } : {}),
        },
      );
    }
    const recorded = await this.recordContainer(
      cont,
      { pos, block: firstTruthyString(useRes.block, requestedBlock) },
      ctx,
    );
    return { cont, recorded };
  }

  async refreshOpenContainerMemory(
    location: ContainerMemoryLocation,
    ctx: ActionContext,
  ): Promise<unknown> {
    const cont = await this.deps.backend.container().catch(() => null);
    if (!cont?.open) return null;
    return await this.recordContainer(
      cont,
      { pos: location.pos, block: location.block ?? 'chest' },
      ctx,
    );
  }

  depositToOpenContainer(
    options: DepositToOpenContainerOptions = {},
  ): Promise<Record<string, number>> {
    return depositToOpenContainerWith(this.deps.backend, options);
  }

  transferItems(
    requests: readonly TransferRequest[],
    fromPlayer: boolean,
  ): Promise<Record<string, number>> {
    return transferItemsWith(this.deps.backend, requests, fromPlayer);
  }
}

export function createInventoryService(deps: InventoryDeps): InventoryService {
  return new DefaultInventoryService(deps);
}
