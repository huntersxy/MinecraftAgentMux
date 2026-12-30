/**
 * Active melee combat service.
 *
 * Migrated from the legacy combat skill with every effectful dependency
 * injected as a narrow port. Callers pass an explicit `ActionContext` and
 * receive the same `combat_engage` result shape as the legacy tool.
 */
import type { ClockPort } from '../../ports/platform.ts';
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { scoreEquipmentItem } from '../knowledge/index.ts';
import {
  AERIAL_MELEE_RANGE,
  AERIAL_MELEE_VERTICAL,
  MELEE_DIRECT_REACH,
  buildCombatApproachCandidates,
  computeFleeOrigin,
  hasAttackLineOfSight,
} from './combat-tactics.ts';
import type { BarrierPosition } from './combat-tactics.ts';
import type { CombatDamagePolicy } from './damage.ts';
import type {
  CombatAttackOutcome,
  CombatAttackPort,
  CombatBackendPort,
  CombatBlocksQuery,
  CombatEntityListResult,
  CombatEntityRecord,
  CombatEntitySearchResult,
  CombatEquipResponse,
  CombatGotoRequest,
  CombatGotoResult,
  CombatInventoryPort,
  CombatKnowledgePort,
  CombatNavigationPort,
  CombatObserveQuery,
  CombatObserveResult,
  CombatStateView,
} from './ports.ts';

export type CombatEngageStrategy = 'melee' | 'kite_creeper' | 'shield_approach';

export interface CombatEngageArgs {
  readonly type?: string | null;
  readonly name?: string | null;
  readonly entityId?: number | string | null;
  readonly hostile?: boolean;
  readonly radius?: number | string;
  readonly maxHits?: number | string;
  readonly kill?: boolean;
  readonly dangerHealth?: number | string;
  readonly autoFlee?: boolean;
  readonly timeoutMs?: number | string;
  readonly autoEquip?: boolean;
  readonly useShield?: boolean;
  readonly allowTerrainModification?: boolean;
}

export interface CombatTargetIdentity {
  readonly id: unknown;
  readonly name: unknown;
}

export interface CombatNavigationSummary {
  readonly ok: boolean;
  readonly running?: boolean;
  readonly state?: unknown;
  readonly reason?: unknown;
  readonly message?: unknown;
  readonly details?: unknown;
  readonly goal?: unknown;
  readonly elapsedMs?: unknown;
  readonly position?: unknown;
  stopped?: boolean;
}

export interface CombatEngageResult {
  readonly ok: boolean;
  readonly action: 'combat_engage';
  readonly target: CombatTargetIdentity | null;
  readonly strategy: CombatEngageStrategy;
  readonly weapon: string | null;
  readonly shieldUsed: boolean;
  readonly navigation: CombatNavigationSummary | null;
  readonly hits: number;
  readonly killed: boolean;
  readonly fled: boolean;
  readonly abortReason: string | null;
  readonly state: CombatStateView;
}

export interface CombatServiceDeps {
  readonly backend: CombatBackendPort;
  readonly attack: CombatAttackPort;
  readonly inventory: CombatInventoryPort;
  readonly navigation: CombatNavigationPort;
  readonly knowledge: CombatKnowledgePort;
  readonly damage: CombatDamagePolicy;
  readonly clock: ClockPort;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isCombatEntityRecord(value: unknown): value is CombatEntityRecord {
  return isRecord(value);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function truthyOrNull(value: unknown): unknown {
  if (value) return value;
  return null;
}

function pickTargetName(typeName: string | null | undefined, name: string | null | undefined): string | null {
  if (typeName) return typeName;
  if (name) return name;
  return null;
}

function ignoreError(): void {
  // Best-effort calls intentionally ignore look/move/stop/flee failures.
}

function equipItemName(response: CombatEquipResponse | null | undefined): string | null {
  if (!response) return null;
  return typeof response.item === 'string' && response.item ? response.item : null;
}

function readEntitiesField(value: unknown): readonly CombatEntityRecord[] {
  if (!isRecord(value)) return [];
  const entities = value['entities'];
  return isUnknownArray(entities) ? entities.filter(isCombatEntityRecord) : [];
}

function readEntityList(result: CombatEntityListResult): readonly CombatEntityRecord[] {
  if (result === null || result === undefined) return [];
  const candidate: unknown = result;
  if (isUnknownArray(candidate)) return candidate.filter(isCombatEntityRecord);
  return readEntitiesField(candidate);
}

function readObservedEntities(result: CombatObserveResult | null | undefined): readonly CombatEntityRecord[] {
  return result?.nearbyEntities?.entities ?? [];
}

function readFoundEntities(result: CombatEntitySearchResult | null | undefined): readonly CombatEntityRecord[] {
  return result?.entities ?? [];
}

function readFailureReason(error: unknown): string {
  if (isRecord(error)) {
    const details = error['details'];
    if (isRecord(details)) {
      const detailReason = details['reason'];
      if (typeof detailReason === 'string' && detailReason) return detailReason;
    }
    const reason = error['reason'];
    if (typeof reason === 'string' && reason) return reason;
  }
  return 'NAVIGATION_FAILED';
}

function readFailureMessage(error: unknown): string {
  if (isRecord(error)) {
    const message = error['message'];
    if (typeof message === 'string' && message) return message;
    if (typeof message === 'number' || typeof message === 'boolean' || typeof message === 'bigint') {
      return String(message);
    }
  }
  return String(error);
}

function isAborted(ctx: ActionContext): boolean {
  return ctx.signal?.aborted === true;
}

const ARMOR_SLOTS: readonly { kind: string; destination: 'head' | 'torso' | 'legs' | 'feet' }[] = [
  { kind: 'helmet', destination: 'head' },
  { kind: 'chestplate', destination: 'torso' },
  { kind: 'leggings', destination: 'legs' },
  { kind: 'boots', destination: 'feet' },
];

function armorRowName(row: unknown): string {
  if (!row || typeof row !== 'object') return '';
  const r = row as Record<string, unknown>;
  const raw = r['name'] ?? r['item'] ?? r['type'];
  return typeof raw === 'string' ? raw.replace(/^[^:]+:/, '') : '';
}

async function equipBetterArmor(inventory: CombatInventoryPort): Promise<void> {
  try {
    const snap = await inventory.snapshot();
    if (!snap || typeof snap !== 'object') return;
    const s = snap as Record<string, unknown>;
    const items = Array.isArray(s['items']) ? s['items'] : [];
    const worn = Array.isArray(s['armor']) ? s['armor'] : [];
    for (const slot of ARMOR_SLOTS) {
      let bestName: string | null = null;
      let bestScore = 0;
      for (const it of items) {
        const nm = armorRowName(it);
        const sc = scoreEquipmentItem(nm, slot.kind);
        if (sc > bestScore) { bestScore = sc; bestName = nm; }
      }
      if (!bestName) continue;
      let wornScore = 0;
      for (const w of worn) {
        const sc = scoreEquipmentItem(armorRowName(w), slot.kind);
        if (sc > wornScore) wornScore = sc;
      }
      if (bestScore > wornScore) {
        await inventory.equip({ selector: 'best_armor', item: bestName, destination: slot.destination }).catch(() => null);
      }
    }
  } catch {
    /* armor auto-equip is best-effort */
  }
}

const NON_RECOVERABLE_NAV_REASONS: ReadonlySet<string> = new Set([
  'ZONE_NO_ENTRY',
  'CANCELLED',
  'DEATH',
  'DANGER_LAVA',
  'DANGER_LOW_HEALTH',
  'DISCONNECTED',
]);

const MAX_FALLBACK_STEPS = 12;
const MAX_STALLED_FALLBACK_STEPS = 8;

const DEFAULT_FLANK_PATTERN: { readonly strafe: number; readonly jump: boolean; readonly ticks: number } = {
  strafe: 0,
  jump: false,
  ticks: 8,
};

const FLANK_PATTERNS: readonly { readonly strafe: number; readonly jump: boolean; readonly ticks: number }[] = [
  DEFAULT_FLANK_PATTERN,
  { strafe: 1, jump: false, ticks: 9 },
  { strafe: -1, jump: false, ticks: 9 },
  { strafe: 0, jump: true, ticks: 9 },
  { strafe: 1, jump: true, ticks: 10 },
  { strafe: -1, jump: true, ticks: 10 },
];

function calcDistance3D(
  a: { readonly x: number; readonly y: number; readonly z: number } | null | undefined,
  b: { readonly x: number; readonly y: number; readonly z: number } | null | undefined,
): number {
  if (!a || !b) return Number.POSITIVE_INFINITY;
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function normalizeBlockShortName(block: unknown): string {
  if (!isRecord(block)) return '';
  const raw = block['name'];
  return typeof raw === 'string' ? raw.trim().toLowerCase().replace(/^minecraft:/, '') : '';
}

function isWaterBlock(block: unknown): boolean {
  const n = normalizeBlockShortName(block);
  return n === 'water' || n === 'flowing_water' || n === 'bubble_column';
}

function isHazardBlock(block: unknown): boolean {
  const n = normalizeBlockShortName(block);
  return n === 'lava'
    || n === 'flowing_lava'
    || n === 'fire'
    || n === 'soul_fire'
    || n === 'campfire'
    || n === 'soul_campfire'
    || n === 'cactus'
    || n === 'magma_block'
    || n === 'sweet_berry_bush'
    || n === 'powder_snow'
    || n === 'wither_rose';
}

function isFreeBodyBlock(block: unknown): boolean {
  if (!isRecord(block)) return false;
  if (block['isAir'] === true) return true;
  if (isHazardBlock(block) || isWaterBlock(block)) return false;
  if (block['solid'] === false || block['boundingBox'] === 'empty') return true;
  return false;
}

function isStandableSupportBlock(block: unknown): boolean {
  if (!isRecord(block)) return false;
  if (block['isAir'] === true) return false;
  if (isHazardBlock(block) || isWaterBlock(block)) return false;
  return block['solid'] === true || block['boundingBox'] === 'block';
}

async function selectApproachGoals(
  botPos: BarrierPosition,
  targetPos: BarrierPosition,
  blocksAt: ((query: CombatBlocksQuery) => unknown) | null,
): Promise<{ readonly x: number; readonly y: number; readonly z: number; readonly range: number }[]> {
  const candidates = buildCombatApproachCandidates(botPos, targetPos);
  if (!candidates.length || !blocksAt) {
    return [];
  }
  const positions: BarrierPosition[] = [];
  for (const c of candidates) {
    positions.push({ x: c.x, y: c.y - 1, z: c.z });
    positions.push({ x: c.x, y: c.y, z: c.z });
    positions.push({ x: c.x, y: c.y + 1, z: c.z });
  }
  const res: unknown = await Promise.resolve()
    .then(() => blocksAt({ positions }))
    .catch(() => null);
  const blocks = isRecord(res) && isUnknownArray(res['blocks']) ? res['blocks'] : null;
  if (!blocks || blocks.length < positions.length) {
    return [];
  }
  const scored: { readonly spot: BarrierPosition; readonly tier: number; readonly dist: number }[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const spot = candidates[i];
    if (!spot) continue;
    const support = blocks[i * 3];
    const feet = blocks[i * 3 + 1];
    const head = blocks[i * 3 + 2];
    if (isHazardBlock(support) || isHazardBlock(feet) || isHazardBlock(head)) continue;
    const feetFree = isFreeBodyBlock(feet);
    const headFree = isFreeBodyBlock(head);
    const supportSolid = isStandableSupportBlock(support);
    let tier = -1;
    if (feetFree && headFree && supportSolid) {
      const supportName = normalizeBlockShortName(support);
      tier = supportName === 'farmland' ? 1 : 0;
    } else if (isWaterBlock(feet) && headFree && supportSolid) {
      tier = 2;
    }
    if (tier < 0) continue;
    const dist = Math.hypot((spot.x + 0.5) - botPos.x, spot.y - botPos.y, (spot.z + 0.5) - botPos.z);
    scored.push({ spot, tier, dist });
  }
  scored.sort((a, b) => a.tier - b.tier || a.dist - b.dist);
  return scored.slice(0, 2).map((entry) => ({
    x: entry.spot.x + 0.5,
    y: entry.spot.y,
    z: entry.spot.z + 0.5,
    range: 1.5,
  }));
}

async function waitForShieldOrCooldown(
  attack: CombatAttackPort,
  sleep: (ms: number) => Promise<void>,
  waitMs: number,
  useShield: boolean,
  shieldedRef: { used: boolean },
): Promise<void> {
  if (waitMs <= 0) return;
  if (useShield) {
    // Hold shield for the bulk of the wait window, leaving ~80ms to drop guard cleanly before swinging.
    const shieldMs = Math.max(0, waitMs - 80);
    const holdTicks = Math.min(12, Math.floor(shieldMs / 50));
    if (holdTicks >= 2) {
      await attack.useOffhandItem({ holdTicks }).catch(ignoreError);
      shieldedRef.used = true;
      const remain = waitMs - holdTicks * 50;
      if (remain > 0) await sleep(remain);
      return;
    }
  }
  await sleep(waitMs);
}

function buildNavSummary(go: CombatGotoResult | null | undefined): CombatNavigationSummary {
  if (go) {
    return {
      ok: go.ok !== false,
      running: Boolean(go.running),
      state: truthyOrNull(go.state),
      reason: truthyOrNull(go.error?.reason),
      message: truthyOrNull(go.error?.message),
      details: truthyOrNull(go.error?.details),
      goal: firstTruthyOrNull(go.goal, go.result?.goal),
      elapsedMs: go.elapsedMs ?? go.result?.elapsedMs ?? null,
      position: truthyOrNull(go.position),
    };
  }
  return {
    ok: false,
    running: false,
    state: null,
    reason: 'NAVIGATION_FAILED',
    message: null,
    position: null,
  };
}

let activeCombatEngageCount = 0;

/** Returns true while an explicit `combatEngage` (`mc_attack`) call is actively executing. */
export function isCombatEngageActive(): boolean {
  return activeCombatEngageCount > 0;
}

/**
 * Run one bounded melee engagement (`combat_engage`).
 */
export async function combatEngage(
  deps: CombatServiceDeps,
  args: CombatEngageArgs,
  ctx: ActionContext,
): Promise<CombatEngageResult> {
  activeCombatEngageCount += 1;
  try {
    return await combatEngageInner(deps, args, ctx);
  } finally {
    activeCombatEngageCount = Math.max(0, activeCombatEngageCount - 1);
  }
}

async function combatEngageInner(
  deps: CombatServiceDeps,
  args: CombatEngageArgs,
  ctx: ActionContext,
): Promise<CombatEngageResult> {
  const { backend, attack, inventory, navigation, knowledge, clock, sleep } = deps;
  const targetName = pickTargetName(args.type, args.name);
  let entityId: unknown = args.entityId;
  const autoPickHostile = args.hostile === true && !targetName && entityId === undefined;
  if (!targetName && entityId === undefined && !autoPickHostile) {
    throw new AgentError(CODES.INVALID_ARGS, 'combat_engage requires type/name, entityId, or hostile=true');
  }

  // Keep combat discovery in step with entity search. A mob can be returned
  // by the shared world search at the maximum supported radius, so narrowing
  // this value here would make a visible target look missing.
  const radius = clampInt(args.radius, 2, 64, 20);
  const maxHits = args.kill ? clampInt(args.maxHits, 1, 64, 25) : clampInt(args.maxHits, 1, 64, 1);
  const readinessForHp = knowledge.evaluateCombatReadiness(await inventory.snapshot().catch(() => null));
  const equipmentFleeHp = readinessForHp.bestWeapon || readinessForHp.shieldEquipped ? 5 : 8;
  const dangerHealth = args.dangerHealth !== undefined
    ? clampInt(args.dangerHealth, 0, 18, equipmentFleeHp)
    : equipmentFleeHp;
  const autoFlee = args.autoFlee !== false;
  const timeoutDeadline = clock.nowMs() + clampInt(args.timeoutMs, 2000, 120000, 25000);
  const deadline = ctx.deadlineMs !== undefined
    ? Math.min(timeoutDeadline, ctx.deadlineMs)
    : timeoutDeadline;

  let weaponName: string | null = null;
  let shieldReady = false;
  let shieldUsed = false;

  if (args.autoEquip !== false) {
    const eqSword = await inventory.equip({ selector: 'best_sword' }).catch(() => null);
    const swordItem = equipItemName(eqSword);
    if (swordItem) {
      weaponName = swordItem;
    } else {
      const eqAxe = await inventory.equip({ selector: 'best_axe' }).catch(() => null);
      const axeItem = equipItemName(eqAxe);
      if (axeItem) {
        weaponName = axeItem;
      } else {
        // A pickaxe is an emergency melee weapon when survival has not
        // produced a sword or axe yet.
        const eqPickaxe = await inventory.equip({ selector: 'best_pickaxe' }).catch(() => null);
        const pickaxeItem = equipItemName(eqPickaxe);
        if (pickaxeItem) weaponName = pickaxeItem;
      }
    }
    if (args.useShield !== false) {
      const inventoryNow = await inventory.snapshot().catch(() => null);
      const readiness = knowledge.evaluateCombatReadiness(inventoryNow);
      if (readiness.hasShield && !readiness.shieldEquipped) {
        const eqShield = await inventory
          .equip({ selector: 'shield', destination: 'offhand' })
          .catch(() => null);
        shieldReady = eqShield !== null && eqShield !== undefined && eqShield.ok !== false;
      } else {
        shieldReady = readiness.shieldEquipped;
      }
    }
    await equipBetterArmor(inventory);
  }

  const blocksAtReader = backend.blocksAt
    ? (query: CombatBlocksQuery) => backend.blocksAt?.(query)
    : null;
  const allowTerrainMod = args.allowTerrainModification === true;
  let hits = 0;
  let killed = false;
  let fled = false;
  let abortReason: string | null = null;
  let strategy: CombatEngageStrategy = 'melee';
  let engagedTarget: CombatTargetIdentity | null = null;
  let navigationResult: CombatNavigationSummary | null = null;
  let consecutiveMisses = 0;
  let fallbackSteps = 0;
  let stalledFallbackSteps = 0;
  let lastProgressDist = Number.POSITIVE_INFINITY;
  let lastAttackAtMs = 0;
  const shieldState = { used: false };

  while (hits < maxHits && clock.nowMs() < deadline) {
    if (isAborted(ctx)) {
      abortReason = 'CANCELLED';
      break;
    }
    const state = await backend.state();
    if (!weaponName && state.heldItem?.name) {
      weaponName = state.heldItem.name;
    }
    const observeQuery: CombatObserveQuery = {
      includeBlocks: false,
      includeInventory: false,
      includeEntities: true,
      entityRadius: Math.max(radius, 20),
      chatLimit: 0,
    };
    const observation = await backend.observe(observeQuery);
    const observedEntities = readObservedEntities(observation);
    // The observe snapshot may be capped or arrive before a distant entity
    // update. Merge its direct loaded-entity index when the backend exposes
    // it, so target discovery and engagement share identity and position data.
    const directEntityResult = backend.listEntities
      ? await backend.listEntities(Math.max(radius, 20), 128)
      : null;
    const directEntities = readEntityList(directEntityResult);
    const byId = new Map<unknown, CombatEntityRecord>();
    for (const entity of [...observedEntities, ...directEntities]) {
      if (entity.id !== undefined && entity.id !== null) byId.set(entity.id, entity);
    }
    const entities = [...byId.values()];

    // A distant mob can be present in the backend entity search while the
    // immediate observe snapshot is still catching up.
    if (
      (targetName || entityId !== undefined)
      && !entities.some((entity) => (
        entityId !== undefined
          ? Number(entity.id) === Number(entityId)
          : knowledge.normalizeItemName(entity.name).includes(knowledge.normalizeItemName(targetName))
      ))
    ) {
      const searched = backend.findEntities
        ? await backend.findEntities({
            ...(targetName ? { type: targetName } : {}),
            radius,
            maxCount: 128,
          }).catch(() => null)
        : null;
      for (const entity of readFoundEntities(searched)) {
        if (entity.id !== undefined && entity.id !== null) byId.set(entity.id, entity);
      }
      entities.splice(0, entities.length, ...byId.values());
    }

    if (dangerHealth > 0 && typeof state.health === 'number' && state.health <= dangerHealth) {
      abortReason = 'DANGER_LOW_HEALTH';
      if (autoFlee && navigation.flee) {
        const nearbyThreats = await knowledge.filterReachableHostiles(entities, state.position, {
          blocksAt: blocksAtReader,
          maxDistance: 14,
          includeProvoked: true,
        });
        const origin = computeFleeOrigin(state.position, nearbyThreats);
        if (origin) {
          await navigation.flee({
            x: origin.x,
            y: origin.y,
            z: origin.z,
            distance: 12,
            timeoutMs: 8000,
            waitMs: 3500,
          }).catch(ignoreError);
          fled = true;
        }
      }
      break;
    }

    let match: CombatEntityRecord | null = null;
    if (entityId !== undefined) {
      match = entities.find((entity) => Number(entity.id) === Number(entityId)) ?? null;
    } else if (targetName) {
      const key = knowledge.normalizeItemName(targetName);
      match = entities.find((entity) => knowledge.normalizeItemName(entity.name).includes(key)) ?? null;
    } else if (autoPickHostile) {
      const reachable = await knowledge.filterReachableHostiles(entities, state.position, {
        blocksAt: blocksAtReader,
        maxDistance: radius,
      });
      const picked = reachable[0];
      match = picked ? picked.entity : null;
      if (match) entityId = match.id;
    }

    if (!match) {
      if (hits > 0) killed = true;
      else abortReason = 'TARGET_NOT_FOUND';
      break;
    }

    engagedTarget = { id: match.id, name: match.name };
    const profile = knowledge.classifyHostile(match.name);
    strategy = profile.archetype === 'explosive'
      ? 'kite_creeper'
      : profile.archetype === 'ranged'
        ? 'shield_approach'
        : 'melee';
    const euclidDistance = calcDistance3D(match.position, state.position);
    const rawDistance = Number(match.distance);
    const matchDistance = Number.isFinite(euclidDistance)
      ? euclidDistance
      : (Number.isFinite(rawDistance) ? rawDistance : Number.POSITIVE_INFINITY);

    if (matchDistance + 0.55 < lastProgressDist) {
      lastProgressDist = matchDistance;
      stalledFallbackSteps = 0;
    }

    const desiredReach = MELEE_DIRECT_REACH;
    const shieldEnabled = shieldReady && args.useShield !== false;
    const hasDirectLos = !profile.aerial && matchDistance <= desiredReach && match.position && state.position
      ? await hasAttackLineOfSight(state.position, match.position, blocksAtReader)
      : false;
    const canStrikeNow = !profile.aerial && matchDistance <= desiredReach && hasDirectLos;

    // Raise offhand shield while closing in on ranged enemies beyond melee reach.
    if (
      shieldEnabled
      && strategy === 'shield_approach'
      && !canStrikeNow
      && matchDistance <= 18
    ) {
      if (match.position && attack.lookAt) {
        await attack.lookAt({
          x: match.position.x,
          y: match.position.y + 1.2,
          z: match.position.z,
        }).catch(ignoreError);
      }
      await attack.useOffhandItem({ holdTicks: 6 }).catch(ignoreError);
      shieldState.used = true;
      shieldUsed = true;
    }

    if (profile.aerial) {
      const verticalGap = match.position && state.position
        ? Math.abs(match.position.y - state.position.y)
        : 0;
      // A flying target can only be struck during a low pass. Never walk the
      // route toward its airborne hover point; wait for or evade a real swoop.
      if (
        matchDistance > AERIAL_MELEE_RANGE
        || (Number.isFinite(verticalGap) && verticalGap > AERIAL_MELEE_VERTICAL)
      ) {
        abortReason = 'TARGET_OUT_OF_REACH';
        break;
      }
    } else if (!canStrikeNow && match.position) {
      const approachGoals = state.position
        ? await selectApproachGoals(state.position, match.position, blocksAtReader)
        : [];
      if (approachGoals.length === 0) {
        approachGoals.push({
          x: match.position.x,
          y: match.position.y,
          z: match.position.z,
          range: strategy === 'kite_creeper' ? 2.8 : 2.6,
        });
      }

      let navSucceeded = false;
      let lastReason: string | null = null;
      const perAttemptTimeoutMs = Math.min(5500, Math.max(2500, Math.round(matchDistance * 320)));
      const remainingBudgetMs = Math.max(0, deadline - clock.nowMs());

      if (remainingBudgetMs > 600 && stalledFallbackSteps === 0) {
        for (const goalSpot of approachGoals) {
          if (isAborted(ctx) || clock.nowMs() >= deadline) break;
          const gotoRequest: CombatGotoRequest = {
            x: goalSpot.x,
            y: goalSpot.y,
            z: goalSpot.z,
            range: goalSpot.range,
            timeoutMs: Math.min(perAttemptTimeoutMs, Math.max(1500, deadline - clock.nowMs())),
            allowBreak: allowTerrainMod,
            allowPlace: allowTerrainMod,
            allowWater: true,
            avoidHostileMobs: false,
            ...(!allowTerrainMod
              ? {
                  scaffoldMin: 0,
                  scaffoldBudgetMs: 0,
                }
              : {}),
          };
          const go: CombatGotoResult | null | undefined = await navigation
            .goto(gotoRequest)
            .catch((error: unknown) => ({
              ok: false,
              error: {
                reason: readFailureReason(error),
                message: readFailureMessage(error),
              },
            }));
          const navSummary = buildNavSummary(go);
          navigationResult = navSummary;
          if (go?.ok && !go.running) {
            navSucceeded = true;
            break;
          }
          if (go?.running && navigation.stop) {
            await navigation.stop({
              taskId: go.taskId,
              cancelReason: 'combat navigation did not arrive',
            }).catch(ignoreError);
            navSummary.stopped = true;
          }
          lastReason = go?.error?.reason ?? (go?.running ? 'NAVIGATION_TIMEOUT' : 'TARGET_UNREACHABLE');
          if (NON_RECOVERABLE_NAV_REASONS.has(lastReason)) break;

          // Target may have moved into melee reach while pathfinding was running.
          const afterNavState = await backend.state().catch(() => state);
          const afterNavDist = calcDistance3D(match.position, afterNavState.position);
          if (afterNavDist <= desiredReach && afterNavState.position) {
            const losAfterNav = await hasAttackLineOfSight(afterNavState.position, match.position, blocksAtReader);
            if (losAfterNav) {
              navSucceeded = true;
              break;
            }
          }
        }
      }

      if (!navSucceeded) {
        if (lastReason && NON_RECOVERABLE_NAV_REASONS.has(lastReason)) {
          abortReason = lastReason;
          break;
        }
        // Fallback: short-step direct approach / left-right flank cut-angle + auto jump/allowWater
        // so Create partial blocks, farmland, shallow water or unreachable feet cells never deadlock combat.
        if (attack.move && fallbackSteps < MAX_FALLBACK_STEPS && stalledFallbackSteps < MAX_STALLED_FALLBACK_STEPS && clock.nowMs() < deadline) {
          const pattern = FLANK_PATTERNS[fallbackSteps % FLANK_PATTERNS.length] ?? DEFAULT_FLANK_PATTERN;
          const targetHigher = state.position ? (match.position.y - state.position.y) > 0.35 : false;
          const needsJump = pattern.jump || targetHigher || stalledFallbackSteps >= 1;
          if (attack.lookAt) {
            await attack.lookAt({
              x: match.position.x,
              y: match.position.y + 1.0,
              z: match.position.z,
            }).catch(ignoreError);
          }
          await attack.move({
            forward: 1,
            strafe: pattern.strafe,
            jump: needsJump,
            allowWater: true,
            ticks: pattern.ticks,
          }).catch(ignoreError);
          fallbackSteps += 1;
          stalledFallbackSteps += 1;
          if (shieldEnabled && strategy === 'shield_approach' && clock.nowMs() + 300 < deadline) {
            await attack.useOffhandItem({ holdTicks: 5 }).catch(ignoreError);
            shieldState.used = true;
            shieldUsed = true;
          }
          continue;
        }
        abortReason = lastReason ?? 'TARGET_UNREACHABLE';
        break;
      }
    }

    // Honor weapon cooldown before swinging to avoid weak partial-charge hits,
    // raising the shield against ranged mobs during the remaining wait window.
    const cooldown = knowledge.weaponCooldownMs(weaponName);
    if (lastAttackAtMs > 0 && clock.nowMs() < deadline) {
      const elapsedSinceSwing = clock.nowMs() - lastAttackAtMs;
      const preSwingWait = Math.min(Math.max(0, cooldown - elapsedSinceSwing), Math.max(0, deadline - clock.nowMs()));
      if (preSwingWait > 0) {
        await waitForShieldOrCooldown(
          attack,
          sleep,
          preSwingWait,
          shieldEnabled && strategy === 'shield_approach',
          shieldState,
        );
        if (shieldState.used) shieldUsed = true;
      }
    }

    if (match.position && attack.lookAt) {
      await attack.lookAt({
        x: match.position.x,
        y: match.position.y + 1.0,
        z: match.position.z,
      }).catch(ignoreError);
    }

    try {
      lastAttackAtMs = clock.nowMs();
      const outcome: CombatAttackOutcome = await attack.attackEntity({
        entityId: match.id,
        radius: 5,
      });
      hits++;
      consecutiveMisses = 0;
      fallbackSteps = 0;
      stalledFallbackSteps = 0;
      lastProgressDist = Number.POSITIVE_INFINITY;
      if (outcome.entityStillPresent === false) {
        killed = true;
        break;
      }
      // Creeper kiting: backstep immediately after each hit to reset fuse.
      if (strategy === 'kite_creeper' && attack.move) {
        if (match.position && attack.lookAt) {
          await attack.lookAt({
            x: match.position.x,
            y: match.position.y + 1.0,
            z: match.position.z,
          }).catch(ignoreError);
        }
        await attack.move({ forward: -1, allowWater: true, ticks: 10 }).catch(ignoreError);
      }
    } catch {
      consecutiveMisses++;
      // Try to close gap with alternating flank/jump on a whiff instead of giving up.
      if (match.position && attack.lookAt) {
        await attack.lookAt({ x: match.position.x, y: match.position.y + 1.0, z: match.position.z }).catch(ignoreError);
      }
      if (attack.move) {
        const whiffPattern = FLANK_PATTERNS[consecutiveMisses % FLANK_PATTERNS.length] ?? DEFAULT_FLANK_PATTERN;
        await attack.move({
          forward: 1,
          strafe: consecutiveMisses >= 2 ? whiffPattern.strafe : 0,
          jump: consecutiveMisses >= 2 || whiffPattern.jump,
          allowWater: true,
          ticks: 6,
        }).catch(ignoreError);
      }
      if (consecutiveMisses >= 6) {
        abortReason = 'TARGET_UNREACHABLE';
        break;
      }
    }

    if (hits < maxHits && clock.nowMs() < deadline) {
      // Hold offhand shield during the weapon cooldown window to block counter-hits/arrows,
      // then lower it in time for the next swing.
      const elapsedSinceSwing = clock.nowMs() - lastAttackAtMs;
      const remainCooldown = Math.min(Math.max(0, cooldown - elapsedSinceSwing), Math.max(0, deadline - clock.nowMs()));
      if (remainCooldown > 0) {
        await waitForShieldOrCooldown(
          attack,
          sleep,
          remainCooldown,
          shieldEnabled,
          shieldState,
        );
        if (shieldState.used) shieldUsed = true;
      }
    }
  }

  return {
    ok: hits > 0 && (!abortReason || killed),
    action: 'combat_engage',
    target: engagedTarget,
    strategy,
    weapon: weaponName,
    shieldUsed,
    navigation: navigationResult,
    hits,
    killed,
    fled,
    abortReason,
    state: await backend.state(),
  };
}

function firstTruthyOrNull(first: unknown, second: unknown): unknown {
  if (first) return first;
  if (second) return second;
  return null;
}

export class CombatService {
  private readonly deps: CombatServiceDeps;

  constructor(deps: CombatServiceDeps) {
    this.deps = deps;
  }

  engage(args: CombatEngageArgs, ctx: ActionContext): Promise<CombatEngageResult> {
    return combatEngage(this.deps, args, ctx);
  }
}

export function createCombatService(deps: CombatServiceDeps): CombatService {
  return new CombatService(deps);
}
