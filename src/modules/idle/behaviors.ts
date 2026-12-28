/**
 * Layer B behavior registry: data-driven building blocks composed by IdlePlans.
 *
 * Every behavior receives an `IdleBehaviorContext` (normalized state, injected
 * frames and narrow ports) and returns whether it started/executed work.
 * Nothing here touches a backend, agent, task runtime or wall clock directly.
 */
import { BED_BLOCKS, FURNACE_BLOCKS } from '../knowledge/index.ts';
import { defaultIdleKnowledgePort } from './adapters.ts';
import { DEFAULT_GATHER_BLOCKS } from './presets.ts';
import type {
  IdleBehaviorContext,
  IdleBehaviorHost,
  IdleKnowledgePort,
  IdleNavigationPort,
} from './ports.ts';
import {
  clampInt,
  entityDistance,
  horizontalDistance,
  isNavigationAccepted,
  isNightOrStorm,
  isOverworldDimension,
  isPlayerEntity,
  isRecord,
  navigationTaskId,
  readBlocks,
  readInventory,
  readRawBlocks,
  readVec3,
  round1,
  toFiniteNumber,
  toText,
} from './state.ts';
import type {
  IdleBehaviorCategory,
  IdleBehaviorId,
  IdleBehaviorSummary,
  IdleBlockView,
  IdleEntityView,
  IdleJsonRecord,
  IdleVec3,
} from './types.ts';

export interface IdleBehaviorDefinition {
  readonly id: IdleBehaviorId;
  readonly category: IdleBehaviorCategory;
  readonly description: string;
  readonly defaultWeight: number;
  readonly defaultCooldownMs: number;
  canRun?(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): boolean;
  run(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean>;
}

async function safeCall<T>(call: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await Promise.resolve(call());
  } catch {
    return fallback;
  }
}

function fallbackNumberParam(params: Readonly<IdleJsonRecord>, key: string, fallback: number): number {
  const value = toFiniteNumber(params[key]);
  return value === null || value === 0 ? fallback : value;
}

function boundedInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function textParam(params: Readonly<IdleJsonRecord>, key: string): string {
  return toText(params[key]).trim();
}

function firstNonEmpty(primary: string, fallback: string): string {
  return primary !== '' ? primary : fallback;
}

function isHazardNear(navigation: IdleNavigationPort, position: IdleVec3): boolean {
  if (!navigation.findHazardNear) return false;
  try {
    return Boolean(navigation.findHazardNear(position));
  } catch {
    return false;
  }
}

function acceptedNavResult(host: IdleBehaviorHost, result: unknown, epoch: number): boolean {
  return isNavigationAccepted(result) && !host.isStale(epoch);
}

/* -------------------------------------------------------------------------- */
/* Pickaxe helpers                                                            */
/* -------------------------------------------------------------------------- */

export function bestPickaxeTier(inv: unknown, knowledge: IdleKnowledgePort = defaultIdleKnowledgePort): number {
  const view = readInventory(inv);
  let best = 0;
  for (const item of view.items) {
    const score = knowledge.scoreEquipmentItem(item.name, 'pickaxe');
    if (score <= 0) continue;
    const name = knowledge.normalizeItemName(item.name);
    let tier = 1;
    if (name.startsWith('netherite_') || name.startsWith('diamond_')) tier = 4;
    else if (name.startsWith('iron_')) tier = 3;
    else if (name.startsWith('stone_')) tier = 2;
    else if (name.startsWith('wooden_') || name.startsWith('golden_')) tier = 1;
    else if (score >= 50) tier = 4;
    else if (score >= 40) tier = 3;
    else if (score >= 20) tier = 2;
    if (tier > best) best = tier;
  }
  return best;
}

export function requiredPickaxeTier(blockName: unknown): number {
  const n = toText(blockName).trim().toLowerCase().replace(/^minecraft:/, '');
  if (/_log$|_stem$|_wood$/.test(n)) return 0;
  if (/^(obsidian|crying_obsidian|ancient_debris)$/.test(n)) return 4;
  if (/^(deepslate_)?(gold|redstone|diamond|emerald)_ore$/.test(n)) return 3;
  if (/^(deepslate_)?(iron|copper|lapis)_ore$/.test(n)) return 2;
  if (/^(deepslate_)?coal_ore$|^nether_(quartz|gold)_ore$|^(stone|cobblestone|deepslate)$/.test(n)) return 1;
  if (n.endsWith('_ore')) return 1;
  return 0;
}

/* -------------------------------------------------------------------------- */
/* Behaviors                                                                  */
/* -------------------------------------------------------------------------- */

function matchesTarget(entity: IdleEntityView, key: string): boolean {
  return entity.username.toLowerCase() === key || entity.name.toLowerCase() === key;
}

/**
 * Shared owner-entity selection: explicit target first, otherwise nearest
 * online player that is not self.
 */
function selectPlayer(entities: readonly IdleEntityView[], selfName: string, targetName: string): IdleEntityView | null {
  if (targetName !== '') {
    const key = targetName.toLowerCase();
    return entities.find((entity) => matchesTarget(entity, key)) ?? null;
  }
  return entities.find((entity) => {
    if (!isPlayerEntity(entity)) return false;
    const label = firstNonEmpty(entity.username, entity.name).toLowerCase();
    return label !== '' && label !== selfName;
  }) ?? null;
}

function nextExploreTarget(
  ctx: IdleBehaviorContext,
  center: IdleVec3,
  botPos: IdleVec3,
  radius: number,
): { sector: number; target: { x: number; z: number } } | null {
  const host = ctx.host;
  const sector = host.nextExploreSector();
  const angle = (sector * Math.PI) / 4 + (host.random() - 0.5) * 0.35;
  const dist = Math.max(8, Math.min(radius, 10 + host.random() * (radius * 0.55)));
  const tx = Math.round(center.x + Math.cos(angle) * dist);
  const tz = Math.round(center.z + Math.sin(angle) * dist);
  if (Math.hypot(tx - botPos.x, tz - botPos.z) < 4) return null;
  if (isHazardNear(ctx.ports.navigation, { x: tx, y: Math.floor(botPos.y), z: tz })) return null;
  return { sector, target: { x: tx, z: tz } };
}

async function runFollowPlayer(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  if (host.onCooldown('follow_player', fallbackNumberParam(params, 'cooldownMs', 2000))) return false;
  const entities = await ctx.getEntities(48);
  const targetName = firstNonEmpty(textParam(params, 'target'), host.config.target ?? '');
  const match = selectPlayer(entities, ctx.state.username.toLowerCase(), targetName);
  const stopDistance = fallbackNumberParam(params, 'stopDistance', host.config.stopDistance);
  const targetPos = match?.position ?? null;
  if (match && targetPos) {
    const distance = entityDistance(match, ctx.state.position);
    if (distance > stopDistance + 1.5) {
      if (host.isStale(ctx.epoch)) return false;
      host.markActivity('follow_player');
      const res = await safeCall(() => Promise.resolve(ctx.ports.navigation.goto({
        x: targetPos.x,
        y: targetPos.y,
        z: targetPos.z,
        range: stopDistance,
        timeoutMs: 10000,
        waitMs: 0,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      })), null);
      const taskId = await host.adoptTask(res, ctx.epoch);
      if (taskId !== null || acceptedNavResult(host, res, ctx.epoch)) {
        host.record('idle_follow', {
          target: firstNonEmpty(match.username, match.name),
          distance: round1(distance),
        });
        return true;
      }
    }
  }
  return false;
}

async function runAutoSleep(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('auto_sleep');
  const rest = ctx.ports.rest;
  if (!rest) return false;
  const radius = Math.min(20, fallbackNumberParam(params, 'radius', Math.min(16, host.config.radius)));
  const found = await safeCall(() => Promise.resolve(ctx.ports.world.findBlocks({
    blocks: BED_BLOCKS,
    radius,
    maxCount: 2,
  })), null);
  if (host.isStale(ctx.epoch)) return false;
  const beds = readRawBlocks(found);
  if (beds.length === 0) return false;
  const res = await safeCall(() => Promise.resolve(rest.sleep({ radius })), null);
  const record = isRecord(res) ? res : {};
  if (record['ok'] === true) {
    const firstBed = beds[0];
    const bed = record['bed'] ?? (firstBed ? { x: firstBed.x, y: firstBed.y, z: firstBed.z, name: firstBed.name } : null);
    host.record('idle_sleep', { bed });
    return true;
  }
  return false;
}

async function runCollectDrops(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('collect_drops');
  const inv = await ctx.getInventory();
  if (host.isStale(ctx.epoch)) return false;
  if (inv && inv.emptySlots !== null && inv.emptySlots <= 0) return false;

  const maxDist = Math.min(16, fallbackNumberParam(params, 'radius', Math.min(10, host.config.radius)));
  const entities = await ctx.getEntities(maxDist);
  if (host.isStale(ctx.epoch)) return false;

  const botPos = ctx.state.position;
  const anchor = ctx.anchor;
  const drop = entities.find((entity) => {
    if (!entity.position || host.isEntityBlacklisted(entity.id)) return false;
    const name = entity.name.toLowerCase();
    if (name !== 'item' && entity.itemName === null) return false;
    if (entityDistance(entity, botPos) > maxDist) return false;
    if (botPos && Math.abs(entity.position.y - botPos.y) > 4) return false;
    if (anchor && horizontalDistance(entity.position, anchor) > host.config.radius + 4) return false;
    return true;
  });
  const dropPos = drop?.position ?? null;
  if (!drop || !dropPos) return false;

  const attempts = host.registerDropAttempt(drop.id, host.nowMs());
  if (attempts > 2) {
    host.blacklistEntity(drop.id, 60000);
    return false;
  }

  const res = await safeCall(() => Promise.resolve(ctx.ports.navigation.goto({
    x: dropPos.x,
    y: dropPos.y,
    z: dropPos.z,
    range: 1,
    timeoutMs: 5000,
    stuckMs: 2500,
    waitMs: 0,
    allowBreak: false,
    allowPlace: false,
    scaffoldMin: 0,
    scaffoldBudgetMs: 0,
  })), null);
  const taskId = await host.adoptTask(res, ctx.epoch);
  if (taskId !== null || acceptedNavResult(host, res, ctx.epoch)) {
    host.record('idle_collect_drops', {
      dropId: drop.id,
      item: drop.itemName ?? drop.name,
      distance: round1(entityDistance(drop, botPos)),
      ...(taskId !== null ? { taskId } : {}),
    });
    return true;
  }
  host.blacklistEntity(drop.id, 45000);
  return false;
}

async function runCollectFurnace(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('collect_furnace');
  const furnaces = ctx.ports.furnaces;
  if (!furnaces) return false;
  const inv = await ctx.getInventory();
  if (host.isStale(ctx.epoch)) return false;
  if (inv && inv.emptySlots !== null && inv.emptySlots <= 0) return false;

  const radius = Math.min(20, fallbackNumberParam(params, 'radius', Math.min(12, host.config.radius)));
  const found = await safeCall(() => Promise.resolve(ctx.ports.world.findBlocks({
    blocks: FURNACE_BLOCKS,
    radius,
    maxCount: 6,
  })), null);
  if (host.isStale(ctx.epoch)) return false;
  const candidates: IdleVec3[] = [];
  for (const block of readRawBlocks(found)) {
    if (block.x === null || block.y === null || block.z === null) continue;
    const pos = { x: block.x, y: block.y, z: block.z };
    if (host.isPosOnCooldown(pos)) continue;
    candidates.push(pos);
  }
  const pos = candidates[0];
  if (!pos) return false;

  const col = await safeCall(() => Promise.resolve(furnaces.collect({ x: pos.x, y: pos.y, z: pos.z })), null);
  const record = isRecord(col) ? col : {};
  const collectedRaw = record['collected'];
  const collected: IdleJsonRecord = isRecord(collectedRaw) ? { ...collectedRaw } : {};
  if (record['ok'] === true && Object.keys(collected).length > 0) {
    host.markPosCooldown(pos, 20000);
    host.record('idle_collect_furnace', { pos: { ...pos }, collected });
    return true;
  }
  host.markPosCooldown(pos, 60000);
  return false;
}

async function findFarmOrigin(ctx: IdleBehaviorContext): Promise<IdleVec3 | null> {
  const memory = ctx.ports.worldMemory;
  if (!memory) return null;
  const rawStructures = await safeCall(
    () => Promise.resolve(memory.findStructures({ scope: ctx.ports.memoryScope, limit: 16 })),
    [],
  );
  const position = ctx.state.position;
  if (!position) return null;
  const farms: IdleVec3[] = [];
  for (const raw of rawStructures) {
    if (!isRecord(raw)) continue;
    const kind = toText(raw['preset'] ?? raw['kind'] ?? raw['name']);
    if (!/farm/i.test(kind)) continue;
    const origin = readVec3(raw['origin']) ?? readVec3(raw['center']);
    if (origin) farms.push(origin);
  }
  if (farms.length === 0) return null;
  farms.sort((a, b) => horizontalDistance(a, position) - horizontalDistance(b, position));
  return farms[0] ?? null;
}

async function runTendFarm(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('tend_farm');
  const navigation = ctx.ports.navigation;
  if (!navigation.navAction) return false;
  const inv = await ctx.getInventory();
  if (host.isStale(ctx.epoch)) return false;
  if (inv && inv.emptySlots !== null && inv.emptySlots <= 1) return false;

  const radius = Math.min(32, fallbackNumberParam(params, 'radius', Math.max(16, host.config.radius)));
  const farmOrigin: IdleVec3 | null = readVec3(params['origin']) ?? await findFarmOrigin(ctx);
  if (host.isStale(ctx.epoch)) return false;

  const position = ctx.state.position;
  if (farmOrigin && position && horizontalDistance(farmOrigin, position) > radius) {
    const goRes = await safeCall(() => Promise.resolve(navigation.goto({
      x: farmOrigin.x,
      y: farmOrigin.y,
      z: farmOrigin.z,
      range: Math.max(4, Math.floor(radius / 2)),
      timeoutMs: 15000,
      waitMs: 0,
      allowBreak: false,
      allowPlace: false,
      scaffoldMin: 0,
      scaffoldBudgetMs: 0,
    })), null);
    const goTaskId = await host.adoptTask(goRes, ctx.epoch);
    if (goTaskId !== null) {
      host.record('idle_goto_farm', { origin: farmOrigin, taskId: goTaskId });
      return true;
    }
  }

  const res = await safeCall(() => Promise.resolve(navigation.navAction?.({
    action: 'farm',
    radius,
    replant: params['replant'] !== false,
    timeoutMs: 18000,
    waitMs: 0,
  })), null);
  const taskId = await host.adoptTask(res, ctx.epoch);
  const record = isRecord(res) ? res : {};
  const harvested = toFiniteNumber(record['harvested']);
  const planted = toFiniteNumber(record['planted']);
  if (taskId !== null || (isNavigationAccepted(res) && ((harvested ?? 0) > 0 || (planted ?? 0) > 0))) {
    host.record('idle_tend_farm', {
      radius,
      origin: farmOrigin,
      ...(taskId !== null ? { taskId } : {}),
      ...(harvested !== null ? { harvested } : {}),
    });
    return true;
  }
  return false;
}

async function runInspectChest(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('inspect_chest');
  const containers = ctx.ports.containers;
  if (!containers) return false;
  const radius = Math.min(20, fallbackNumberParam(params, 'radius', Math.min(16, host.config.radius)));
  const scan = await safeCall(() => Promise.resolve(containers.scan({ radius, maxCount: 8 })), null);
  if (host.isStale(ctx.epoch)) return false;
  let unindexed: IdleVec3 | null = null;
  if (isRecord(scan) && Array.isArray(scan['containers'])) {
    for (const raw of scan['containers']) {
      if (!isRecord(raw)) continue;
      if (raw['indexed'] === true) continue;
      const pos = readVec3(raw['pos']);
      if (!pos || host.isPosOnCooldown(pos)) continue;
      unindexed = pos;
      break;
    }
  }
  if (!unindexed) return false;

  const res = await safeCall(() => Promise.resolve(containers.inspect({
    x: unindexed.x,
    y: unindexed.y,
    z: unindexed.z,
    timeoutMs: 12000,
  })), null);
  const record = isRecord(res) ? res : {};
  const inspectedList = Array.isArray(record['inspected']) ? record['inspected'] : [];
  const inspectedCount = toFiniteNumber(record['inspectedCount']) ?? inspectedList.length;
  const firstInspected = isRecord(inspectedList[0]) ? inspectedList[0] : {};
  const recorded = isRecord(record['recorded']) ? record['recorded'] : {};
  const totalItems = toFiniteNumber(firstInspected['totalItems'])
    ?? toFiniteNumber(recorded['totalItems'])
    ?? 0;
  if (record['ok'] === true && inspectedCount > 0) {
    host.markPosCooldown(unindexed, 180000);
    host.record('idle_inspect_chest', { pos: { ...unindexed }, totalItems });
    return true;
  }
  host.markPosCooldown(unindexed, 180000);
  return false;
}

async function runGatherNearby(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('gather_nearby');
  const acquisition = ctx.ports.acquisition;
  if (!acquisition) return false;
  const inv = await ctx.getInventory();
  if (host.isStale(ctx.epoch)) return false;
  const minFreeSlots = toFiniteNumber(params['minFreeSlots']) ?? 3;
  if (inv && inv.emptySlots !== null && inv.emptySlots <= minFreeSlots) return false;

  const pickTier = inv ? bestPickaxeTier(inv, ctx.ports.knowledge) : 4;
  const rawBlocks = (() => {
    const paramBlocks = params['blocks'];
    if (Array.isArray(paramBlocks) && paramBlocks.length > 0) {
      return paramBlocks
        .map((block) => toText(block).trim().toLowerCase())
        .filter((block) => block !== '');
    }
    if (host.config.gatherBlocks.length > 0) return [...host.config.gatherBlocks];
    return [...DEFAULT_GATHER_BLOCKS];
  })();
  const harvestable = rawBlocks.filter((block) => requiredPickaxeTier(block) <= pickTier);
  if (harvestable.length === 0) return false;

  const radius = Math.min(24, fallbackNumberParam(params, 'radius', Math.min(14, host.config.radius)));
  const found = await safeCall(() => Promise.resolve(ctx.ports.world.findBlocks({
    blocks: harvestable,
    radius,
    maxCount: 6,
  })), null);
  if (host.isStale(ctx.epoch)) return false;
  const foundBlocks = readRawBlocks(found);
  if (foundBlocks.length === 0) return false;
  const uniqueFound = [...new Set(foundBlocks.map((block) => block.name).filter((name) => name !== ''))];
  if (uniqueFound.length === 0) return false;
  const count = clampInt(fallbackNumberParam(params, 'maxPerRun', 1), 1, 6, 1);
  const res = await safeCall(() => Promise.resolve(acquisition.mine({
    blocks: uniqueFound,
    count,
    radius,
    legitMine: true,
    timeoutMs: 12000,
    waitMs: 0,
    collect: true,
  })), null);
  const taskId = await host.adoptTask(res, ctx.epoch);
  if (taskId !== null) {
    host.record('idle_gather_nearby', {
      block: uniqueFound[0] ?? null,
      blocks: uniqueFound,
      count,
      taskId,
    });
    return true;
  }
  return false;
}

async function runExplore(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('explore');
  const center = ctx.anchor ?? ctx.state.position;
  if (!center) return false;
  const botPos = ctx.state.position ?? center;
  const exploreRadius = Math.min(64, Math.max(12, fallbackNumberParam(params, 'radius', Math.max(24, host.config.radius))));
  const plan = nextExploreTarget(ctx, center, botPos, exploreRadius);
  if (!plan) return false;
  if (host.isStale(ctx.epoch)) return false;
  const res = await safeCall(() => Promise.resolve(ctx.ports.navigation.goto({
    x: plan.target.x,
    z: plan.target.z,
    goal: 'xz',
    range: 3,
    timeoutMs: 14000,
    waitMs: 0,
    allowBreak: false,
    allowPlace: false,
    scaffoldMin: 0,
    scaffoldBudgetMs: 0,
  })), null);
  const taskId = await host.adoptTask(res, ctx.epoch);
  if (taskId !== null || acceptedNavResult(host, res, ctx.epoch)) {
    host.record('idle_explore', {
      sector: plan.sector,
      target: { x: plan.target.x, z: plan.target.z },
      radius: exploreRadius,
    });
    return true;
  }
  return false;
}

function pickWanderCandidates(
  ctx: IdleBehaviorContext,
  center: IdleVec3,
  botPos: IdleVec3,
  radius: number,
): { x: number; z: number }[] {
  const host = ctx.host;
  const maxOffset = Math.min(8, Math.max(2, radius * 0.6));
  const candidates: { x: number; z: number }[] = [];
  for (let i = 0; i < 4; i++) {
    const angle = host.random() * Math.PI * 2;
    const dist = 2 + host.random() * maxOffset;
    const tx = Math.round(center.x + Math.cos(angle) * dist);
    const tz = Math.round(center.z + Math.sin(angle) * dist);
    if (Math.hypot(tx - botPos.x, tz - botPos.z) < 2) continue;
    if (ctx.anchor && Math.hypot(tx - ctx.anchor.x, tz - ctx.anchor.z) > radius) continue;
    candidates.push({ x: tx, z: tz });
  }
  return candidates;
}

async function runWander(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('wander');
  const center = ctx.anchor ?? ctx.state.position;
  if (!center) return false;
  const botPos = ctx.state.position ?? center;
  const radius = Math.min(48, fallbackNumberParam(params, 'radius', host.config.radius));
  const candidates = pickWanderCandidates(ctx, center, botPos, radius);
  const initial = candidates[0];
  if (!initial) return false;
  let chosen = initial;

  if (Number.isFinite(botPos.y)) {
    const y = Math.floor(botPos.y);
    const probes: IdleVec3[] = [];
    for (const candidate of candidates) {
      probes.push({ x: candidate.x, y, z: candidate.z }, { x: candidate.x, y: y - 1, z: candidate.z });
    }
    const blocks = await ctx.getBlocks(probes);
    if (host.isStale(ctx.epoch)) return false;
    if (blocks.length === probes.length) {
      const knowledge = ctx.ports.knowledge;
      const safe = candidates.find((candidate, idx) => {
        const feet = blocks[idx * 2];
        const floor = blocks[idx * 2 + 1];
        if (!feet || !floor) return false;
        if (knowledge.isHazardBlockName(feet.name, { includeWater: true })
          || knowledge.isHazardBlockName(floor.name, { includeWater: true })) return false;
        if (isHazardNear(ctx.ports.navigation, { x: candidate.x, y, z: candidate.z })) return false;
        return true;
      });
      if (!safe) return false;
      chosen = safe;
    }
  }

  if (host.isStale(ctx.epoch)) return false;
  const res = await safeCall(() => Promise.resolve(ctx.ports.navigation.goto({
    x: chosen.x,
    z: chosen.z,
    goal: 'xz',
    range: 2,
    timeoutMs: 8000,
    waitMs: 0,
    allowBreak: false,
    allowPlace: false,
    scaffoldMin: 0,
    scaffoldBudgetMs: 0,
  })), null);
  const taskId = await host.adoptTask(res, ctx.epoch);
  if (taskId !== null || acceptedNavResult(host, res, ctx.epoch)) {
    host.record('idle_wander', { target: { x: chosen.x, z: chosen.z } });
    return true;
  }
  return false;
}

async function runLookAround(ctx: IdleBehaviorContext): Promise<boolean> {
  const host = ctx.host;
  host.markActivity('look_around');
  if (!ctx.ports.world.look) return false;
  const entities = await ctx.getEntities(12);
  if (host.isStale(ctx.epoch)) return false;

  const selfName = ctx.state.username.toLowerCase();
  const candidates = entities.filter((entity) => {
    if (!entity.position) return false;
    const dist = entityDistance(entity, ctx.state.position);
    if (dist < 1.5 || dist > 10) return false;
    if (entity.username !== '' && entity.username.toLowerCase() === selfName) return false;
    const name = entity.name.toLowerCase();
    if (name === 'item' || entity.itemName !== null) return false;
    return true;
  });
  const interesting = candidates.find((entity) => isPlayerEntity(entity)) ?? candidates[0] ?? null;
  const interestingPos = interesting?.position ?? null;
  if (interesting && interestingPos) {
    try {
      await Promise.resolve(ctx.ports.world.look({ x: interestingPos.x, y: interestingPos.y + 1.2, z: interestingPos.z }));
    } catch {
      /* look is best-effort */
    }
    host.record('idle_look_at', {
      target: firstNonEmpty(interesting.username, interesting.name),
      distance: round1(entityDistance(interesting, ctx.state.position)),
    });
    return true;
  }
  const yaw = Math.round((host.random() * 360 - 180) * 10) / 10;
  const pitch = Math.round((host.random() * 24 - 12) * 10) / 10;
  try {
    await Promise.resolve(ctx.ports.world.look({ yaw, pitch }));
  } catch {
    /* look is best-effort */
  }
  host.record('idle_look_around', { yaw, pitch });
  return true;
}

async function runScript(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  const label = firstNonEmpty(firstNonEmpty(textParam(params, 'saveAs'), textParam(params, 'name')), 'inline');
  host.markActivity(`script:${label}`);
  const scripts = ctx.ports.scripts;
  if (!scripts) return false;
  const timeoutMs = boundedInt(fallbackNumberParam(params, 'timeoutMs', 12000), 1000, 30000);
  const maxCalls = boundedInt(fallbackNumberParam(params, 'maxCalls', 12), 1, 40);
  const code = typeof params['code'] === 'string' ? params['code'] : '';
  const stepsRaw = params['steps'];
  const steps: readonly unknown[] = Array.isArray(stepsRaw) ? stepsRaw : [];
  if (code.trim() === '' && steps.length === 0) return false;
  const rawArgs = params['args'] ?? params['params'];
  const scriptParams: IdleJsonRecord = isRecord(rawArgs) ? { ...rawArgs } : {};

  const res = await safeCall(() => host.runExclusiveScript(async (): Promise<unknown> => {
    if (code.trim() !== '' && scripts.runScript) {
      return await Promise.resolve(scripts.runScript({
        code,
        params: scriptParams,
        timeoutMs,
        maxCalls,
      }));
    }
    if (steps.length > 0 && scripts.runSteps) {
      return await Promise.resolve(scripts.runSteps({ steps, timeoutMs }));
    }
    return null;
  }), null);
  if (host.isStale(ctx.epoch)) return false;
  if (res !== null && isNavigationAccepted(res)) {
    host.record('idle_script', { name: label, persisted: Boolean(params['persistedAs']) });
    return true;
  }
  return false;
}

async function runCustomTool(ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> {
  const host = ctx.host;
  const toolName = textParam(params, 'name');
  const scripts = ctx.ports.scripts;
  if (toolName === '' || !scripts?.runCustomTool) return false;
  host.markActivity(`custom_tool:${toolName}`);
  const rawArgs = params['args'];
  const args: IdleJsonRecord = isRecord(rawArgs) ? { ...rawArgs } : {};
  const res = await safeCall(
    () => host.runExclusiveScript(async (): Promise<unknown> =>
      await Promise.resolve(scripts.runCustomTool?.({ name: toolName, args }))),
    null,
  );
  if (host.isStale(ctx.epoch)) return false;
  if (res !== null && isNavigationAccepted(res)) {
    host.record('idle_custom_tool', { name: toolName });
    return true;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Registry                                                                   */
/* -------------------------------------------------------------------------- */

export const BEHAVIOR_REGISTRY: Readonly<Record<IdleBehaviorId, IdleBehaviorDefinition>> = Object.freeze({
  self_defense: {
    id: 'self_defense',
    category: 'reactive',
    description: '遇怪自卫或护主迎击/拉扯（受击与靠近敌对实体）',
    defaultWeight: 5,
    defaultCooldownMs: 0,
    run: (ctx: IdleBehaviorContext): Promise<boolean> => {
      const reflex = ctx.ports.reflex;
      if (!reflex) return Promise.resolve(false);
      return reflex.runSelfDefense({
        reflexOnly: false,
        followPlayer: ctx.host.config.mode === 'guard' || ctx.host.config.mode === 'follow',
        ownerName: ctx.host.config.target,
      });
    },
  },

  night_safety: {
    id: 'night_safety',
    category: 'reactive',
    description: '主人离线且夜间/雷暴时优先寻床或天然遮蔽（禁挖禁放）',
    defaultWeight: 5,
    defaultCooldownMs: 20000,
    run: (ctx: IdleBehaviorContext, params: Readonly<IdleJsonRecord>): Promise<boolean> => {
      const reflex = ctx.ports.reflex;
      if (!reflex) return Promise.resolve(false);
      const paramTarget = textParam(params, 'target');
      const ownerName: string | null = paramTarget !== '' ? paramTarget : ctx.host.config.target;
      return reflex.runNightSafety(ownerName === null ? {} : { ownerName });
    },
  },

  follow_player: {
    id: 'follow_player',
    category: 'reactive',
    description: '跟随指定玩家或最近在线玩家',
    defaultWeight: 4,
    defaultCooldownMs: 2000,
    run: runFollowPlayer,
  },

  auto_sleep: {
    id: 'auto_sleep',
    category: 'chore',
    description: '主世界夜间或雷暴时自动找附近床睡觉',
    defaultWeight: 4,
    defaultCooldownMs: 45000,
    canRun: (ctx: IdleBehaviorContext): boolean =>
      isNightOrStorm(ctx.state)
      && !ctx.state.sleeping
      && isOverworldDimension(ctx.dim),
    run: runAutoSleep,
  },

  collect_drops: {
    id: 'collect_drops',
    category: 'chore',
    description: '拾取周边地面掉落物',
    defaultWeight: 3,
    defaultCooldownMs: 10000,
    run: runCollectDrops,
  },

  collect_furnace: {
    id: 'collect_furnace',
    category: 'chore',
    description: '收取附近熔炉/高炉/烟熏炉成品',
    defaultWeight: 2,
    defaultCooldownMs: 25000,
    run: runCollectFurnace,
  },

  tend_farm: {
    id: 'tend_farm',
    category: 'chore',
    description: '维护附近或已记忆的农田（收割成熟作物并自动补种，适配原版与模组作物）',
    defaultWeight: 3,
    defaultCooldownMs: 45000,
    run: runTendFarm,
  },

  inspect_chest: {
    id: 'inspect_chest',
    category: 'chore',
    description: '盘点附近未记录箱子并写入 ChestMemory',
    defaultWeight: 1,
    defaultCooldownMs: 40000,
    run: runInspectChest,
  },

  gather_nearby: {
    id: 'gather_nearby',
    category: 'ambient',
    description: '安全采集附近木材或露头矿石（自动按镐子等级过滤并避开建筑保护区）',
    defaultWeight: 2,
    defaultCooldownMs: 20000,
    run: runGatherNearby,
  },

  explore: {
    id: 'explore',
    category: 'ambient',
    description: '围绕锚点按扇区轮换向外探索周边安全地表区域',
    defaultWeight: 1,
    defaultCooldownMs: 18000,
    run: runExplore,
  },

  wander: {
    id: 'wander',
    category: 'ambient',
    description: '在锚点安全半径内小范围轻松漫步',
    defaultWeight: 1,
    defaultCooldownMs: 9000,
    run: runWander,
  },

  look_around: {
    id: 'look_around',
    category: 'ambient',
    description: '自然转头观察附近玩家、生物或风景',
    defaultWeight: 1,
    defaultCooldownMs: 6000,
    run: (ctx: IdleBehaviorContext): Promise<boolean> => runLookAround(ctx),
  },

  script: {
    id: 'script',
    category: 'ambient',
    description: 'AI 临时编写的沙盒 JS 脚本或步骤流水线（支持 params.persist=true / params.saveAs 持久化为可复用工具）',
    defaultWeight: 2,
    defaultCooldownMs: 25000,
    run: runScript,
  },

  custom_tool: {
    id: 'custom_tool',
    category: 'ambient',
    description: '在闲置轮换中调用已持久化注册的自定义工具（params: { name, args }）',
    defaultWeight: 1,
    defaultCooldownMs: 30000,
    run: runCustomTool,
  },
});

export function listBehaviors(): IdleBehaviorSummary[] {
  return Object.values(BEHAVIOR_REGISTRY).map((behavior) => ({
    id: behavior.id,
    category: behavior.category,
    description: behavior.description,
    defaultWeight: behavior.defaultWeight,
    defaultCooldownMs: behavior.defaultCooldownMs,
  }));
}

/** Narrow helper: returns the taskId of an accepted navigation result. */
export function navigationResultTaskId(result: unknown): string | null {
  return navigationTaskId(result);
}

/** Unused helper retained for adapters that want to read block views directly. */
export function normalizeBlockList(raw: unknown): (IdleBlockView | null)[] {
  return readBlocks(raw);
}
