/**
 * Acquisition runtime adapter: bridges a live raw game backend to the
 * dependency-injected acquisition services (`mc_craft`, `mc_smelt`, `mc_get`
 * and the live container scan behind `mc_search`).
 *
 * The adapter is session-scoped. It never imports legacy skill code and never
 * owns backend lifecycle; it only maps narrow raw methods
 * (`inventory/recipes/findBlocks/blocksAt/container/click/interact/...`) to
 * the port shapes consumed by the acquisition module and adds the missing
 * container workflow:
 *
 *   navigate (optional NavigationService.goto) -> close old menu ->
 *   look/interact use_block -> poll `container()` until open -> verified
 *   slot clicks -> re-read inventory -> close menu -> update atlas index.
 *
 * Capability gaps degrade structurally: services that cannot be backed are
 * `null`, and individual port calls raise `UNSUPPORTED_BY_MODE` instead of
 * pretending success. The `mc_get` executor always returns a structured
 * `WithdrawContainerItemOutcome` and never throws.
 */
import type { ActionContext, ClockPort, IdPort, LoggerPort, SessionIdentity } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { normalizeItemName } from '../../modules/knowledge/index.ts';
import {
  containerPositionKey,
  perceptionScopeKey,
  type AtlasRepository,
  type ContainerItemIndexRecord,
  type Vec3,
} from '../../modules/perception/index.ts';
import type { NavigationService, NavigationTaskResult } from '../../modules/navigation/index.ts';
import {
  createCraftService as createCraftServiceFromDeps,
  createObtainService as createObtainServiceFromDeps,
  createSmeltService as createSmeltServiceFromDeps,
  type BlocksAtQuery,
  type BlockFindQuery,
  type ContainerWithdrawPort,
  type CraftAtMenuRequest,
  type CraftBackendPort,
  type CraftDeps,
  type CraftService,
  type GetItemExecutionPort,
  type MemoryChestPort,
  type ObtainService,
  type OpenContainerPort,
  type SmeltBackendPort,
  type SmeltDeps,
  type SmeltMoveToSlotRequest,
  type SmeltOpenContainerOptions,
  type SmeltService,
  type SmeltTakeOutputRequest,
  type WithdrawContainerItemOutcome,
  type WithdrawContainerItemRequest,
  type WorkstationPort,
  type WaitPort,
} from '../../modules/acquisition/index.ts';
import type { RawBackendArgs } from './raw-backend-types.ts';
import { resolveBackend } from './raw-backend-types.ts';
import {
  createLiveContainerScannerPort,
  type ContainerSnapshotReader,
  type LiveContainerScannerPortWithStatus,
} from './search-ports.ts';

/* -------------------------------------------------------------------------- */
/* Public contracts                                                           */
/* -------------------------------------------------------------------------- */

/** Narrow navigation surface needed by the adapter (a NavigationService satisfies it). */
export type AcquisitionNavigationPort = Pick<NavigationService, 'goto'>;

/** Narrow container-index surface updated by the adapter (an AtlasRepository satisfies it). */
export type AcquisitionAtlasIndexPort = Pick<
  AtlasRepository,
  'searchContainerItems' | 'upsertContainerItems' | 'deleteContainerItem'
>;

export interface AcquisitionRuntimeOptions {
  /** Live raw backend (Mineflayer / HeadlessMC / fake); resolved structurally. */
  readonly backend: unknown;
  /** Optional navigation service used for goto-approach before opening containers. */
  readonly navigation?: AcquisitionNavigationPort | null;
  readonly clock: ClockPort;
  readonly ids?: IdPort;
  readonly logger?: LoggerPort;
  /** Session identity (informational; calls carry their own ActionContext). */
  readonly identity?: SessionIdentity;
  /** Optional persistent container index updated after container reads/withdrawals. */
  readonly atlas?: AcquisitionAtlasIndexPort | null;
  /** Injected sleep used between container-open polls (defaults to setTimeout). */
  readonly wait?: (milliseconds: number) => Promise<void>;
  /** Overrides the internal container reader used by the live scanner. */
  readonly readContainer?: ContainerSnapshotReader;
  /** Optional owner-defined protection policy for container withdrawals. */
  readonly isContainerProtected?: (position: Vec3, ctx: ActionContext) => boolean | Promise<boolean>;
  /** Optional legacy chest-memory port accepted for composition symmetry (not consulted by the sync MemoryPort). */
  readonly chestMemory?: MemoryChestPort | null;
  /** Optional workstation port override; defaults to a navigation-backed approach-only port. */
  readonly workstations?: WorkstationPort | null;
  /** Optional workstation placement implementation (building module); default unsupported. */
  readonly placeWorkstation?: (name: string, ctx: ActionContext) => Promise<unknown>;
  /** Per-attempt wait budget for `container()` to become open (default 15000ms). */
  readonly openContainerTimeoutMs?: number;
  /** Delay between container-open polls (default 100ms). */
  readonly pollIntervalMs?: number;
}

export interface AcquisitionRuntimeCapabilities {
  readonly craft: boolean;
  readonly smelt: boolean;
  readonly obtain: boolean;
  readonly get: boolean;
  readonly liveScan: boolean;
}

export interface AcquisitionRuntimeServices {
  /** Craft service when the backend exposes inventory/recipes/findBlocks. */
  readonly craft: CraftService | null;
  /** Smelt service when the backend exposes the furnace menu slot workflow. */
  readonly smelt: SmeltService | null;
  /** Obtain service when the backend exposes crafting/world primitives. */
  readonly obtain: ObtainService | null;
  /** Combined structural service for the legacy `acquisition` service slot. */
  readonly acquisition: (CraftService & SmeltService) | null;
  /** Real `mc_get` execution port; `null` when core container methods are absent. */
  readonly getExecutor: GetItemExecutionPort | null;
  /** Live scanner with an explicit `available` flag. */
  readonly liveScanner: LiveContainerScannerPortWithStatus;
  /** Internal container snapshot reader when the backend can open containers. */
  readonly readContainer: ContainerSnapshotReader | null;
  readonly capabilities: AcquisitionRuntimeCapabilities;
}

/* -------------------------------------------------------------------------- */
/* Internal helpers                                                           */
/* -------------------------------------------------------------------------- */

const DEFAULT_OPEN_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 100;

interface MenuSlot {
  readonly index: number;
  readonly isPlayerSlot: boolean;
  readonly item: { readonly name: string; readonly count: number } | null;
}

interface MenuView {
  readonly open: boolean;
  readonly windowId: unknown;
  readonly carried: boolean;
  readonly slots: readonly MenuSlot[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message;
  if (isRecord(error) && typeof error['message'] === 'string' && error['message'] !== '') {
    return error['message'];
  }
  return String(error);
}

function normalizeOperationError(action: string, error: unknown): AgentError {
  if (error instanceof AgentError) return error;
  return new AgentError(CODES.BACKEND_ERROR, `${action} failed: ${errorText(error)}`, { action });
}

function missingCapability(action: string, capability: string): AgentError {
  return new AgentError(
    CODES.UNSUPPORTED_BY_MODE,
    `Raw backend does not support "${capability}" required by ${action}`,
    { action, capability, reason: 'UNSUPPORTED_BY_MODE', supported: false },
  );
}

function assertActive(action: string, ctx: ActionContext, clock: ClockPort): void {
  if (ctx.signal?.aborted === true) {
    throw new AgentError(CODES.CANCELLED, `${action} was cancelled`, { action, reason: 'CANCELLED' });
  }
  if (ctx.deadlineMs !== undefined && clock.nowMs() >= ctx.deadlineMs) {
    throw new AgentError(CODES.TIMEOUT, `${action} exceeded its deadline`, {
      action,
      reason: 'TIMEOUT',
      deadlineMs: ctx.deadlineMs,
    });
  }
}

function contextArgs(ctx: ActionContext): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (ctx.signal !== undefined) fields['signal'] = ctx.signal;
  if (ctx.deadlineMs !== undefined) fields['deadlineMs'] = ctx.deadlineMs;
  if (ctx.traceId !== undefined) fields['traceId'] = ctx.traceId;
  return fields;
}

async function runGuarded<T>(
  action: string,
  ctx: ActionContext,
  clock: ClockPort,
  operation: () => T | Promise<T>,
): Promise<T> {
  assertActive(action, ctx, clock);
  try {
    const value = await operation();
    assertActive(action, ctx, clock);
    return value;
  } catch (error: unknown) {
    throw normalizeOperationError(action, error);
  }
}

function inactiveReason(ctx: ActionContext, clock: ClockPort): 'CANCELLED' | 'TIMEOUT' | null {
  if (ctx.signal?.aborted === true) return 'CANCELLED';
  if (ctx.deadlineMs !== undefined && clock.nowMs() >= ctx.deadlineMs) return 'TIMEOUT';
  return null;
}

function failureOutcome(reason: string, message: string): WithdrawContainerItemOutcome {
  return { ok: false, withdrawn: 0, verified: false, reason, error: reason, message };
}

function outcomeFromError(error: unknown): WithdrawContainerItemOutcome {
  if (error instanceof AgentError) {
    const details = isRecord(error.details) ? error.details : undefined;
    const detailReason = details !== undefined && typeof details['reason'] === 'string'
      ? details['reason']
      : undefined;
    let reason = detailReason ?? error.code;
    if (error.code === CODES.CANCELLED) reason = 'CANCELLED';
    else if (error.code === CODES.TIMEOUT) reason = 'TIMEOUT';
    else if (error.code === CODES.UNSUPPORTED_BY_MODE) reason = 'BACKEND_ERROR';
    else if (detailReason === 'CONTAINER_NOT_OPENED' || detailReason === 'CONTAINER_BLOCKED_ABOVE') {
      reason = 'TARGET_NOT_FOUND';
    } else if (detailReason === 'NAVIGATION_FAILED') {
      reason = 'NO_PATH';
    }
    return {
      ok: false,
      withdrawn: 0,
      verified: false,
      reason,
      error: error.code,
      message: error.message,
    };
  }
  return {
    ok: false,
    withdrawn: 0,
    verified: false,
    reason: 'BACKEND_ERROR',
    error: 'BACKEND_ERROR',
    message: errorText(error),
  };
}

function floorPosition(position: Vec3): Vec3 {
  return { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
}

function toMenuView(rawValue: unknown, action: string): MenuView {
  if (!isRecord(rawValue)) {
    throw new AgentError(CODES.BACKEND_ERROR, `${action}: raw container() returned a non-object result`, {
      action,
    });
  }
  const slots: MenuSlot[] = [];
  const rawSlots = rawValue['slots'];
  if (Array.isArray(rawSlots)) {
    for (let index = 0; index < rawSlots.length; index += 1) {
      const entry: unknown = rawSlots[index];
      if (!isRecord(entry)) continue;
      const slotIndex = toFiniteNumber(entry['index']);
      const rawItem = entry['item'];
      let item: MenuSlot['item'] = null;
      if (isRecord(rawItem) && typeof rawItem['name'] === 'string') {
        const name = normalizeItemName(rawItem['name']);
        if (name !== '') {
          const rawCount = toFiniteNumber(rawItem['count']);
          item = { name, count: rawCount !== null && rawCount > 0 ? Math.floor(rawCount) : 1 };
        }
      }
      slots.push({
        index: slotIndex !== null ? Math.floor(slotIndex) : index,
        isPlayerSlot: entry['isPlayerSlot'] === true,
        item,
      });
    }
  }
  const carriedValue = rawValue['carried'];
  const carried = carriedValue !== null
    && carriedValue !== undefined
    && carriedValue !== false
    && (typeof carriedValue !== 'object' || isRecord(carriedValue));
  return {
    open: rawValue['open'] === true,
    windowId: rawValue['windowId'],
    carried,
    slots,
  };
}

function countOnSide(view: MenuView, isPlayerSlot: boolean, itemName: string): number {
  let total = 0;
  for (const slot of view.slots) {
    if (slot.isPlayerSlot !== isPlayerSlot) continue;
    if (slot.item?.name !== itemName) continue;
    total += slot.item.count;
  }
  return total;
}

function isAirLikeName(name: unknown): boolean {
  if (typeof name !== 'string') return true;
  const normalized = name.trim().toLowerCase();
  return normalized === '' || normalized === 'air' || normalized === 'cave_air' || normalized === 'void_air';
}

function normalizeSmeltSlot(slot: number): 0 | 1 | 2 | null {
  return slot === 0 || slot === 1 || slot === 2 ? slot : null;
}

function inventoryCountOfRaw(rawValue: unknown, itemName: string): number {
  if (!isRecord(rawValue)) return 0;
  const counts = rawValue['counts'];
  if (isRecord(counts)) {
    for (const [key, value] of Object.entries(counts)) {
      if (normalizeItemName(key) !== itemName) continue;
      const count = toFiniteNumber(value);
      return count !== null && count > 0 ? Math.floor(count) : 0;
    }
    return 0;
  }
  const items = rawValue['items'];
  if (!Array.isArray(items)) return 0;
  let total = 0;
  for (const entry of items) {
    if (!isRecord(entry) || typeof entry['name'] !== 'string') continue;
    if (normalizeItemName(entry['name']) !== itemName) continue;
    const count = toFiniteNumber(entry['count']);
    total += count !== null && count > 0 ? Math.floor(count) : 1;
  }
  return total;
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Builds acquisition runtime services for one live raw backend.
 *
 * The returned services hold no timers or subscriptions. Every call receives
 * its own ActionContext; cancellation and deadline are checked before and
 * after each raw step and inside every poll loop.
 */
export function createAcquisitionRuntimeServices(
  options: AcquisitionRuntimeOptions,
): AcquisitionRuntimeServices {
  const raw = resolveBackend(options.backend);
  const clock = options.clock;
  const logger = options.logger;
  const navigation = options.navigation ?? null;
  const atlas = options.atlas ?? null;
  const openTimeoutMs = options.openContainerTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const wait = options.wait
    ?? ((milliseconds: number): Promise<void> => new Promise<void>((resolve) => {
      setTimeout(resolve, Math.max(0, milliseconds));
    }));

  const hasInventory = typeof raw.inventory === 'function';
  const hasRecipes = typeof raw.recipes === 'function';
  const hasFindBlocks = typeof raw.findBlocks === 'function';
  const hasBlocksAt = typeof raw.blocksAt === 'function';
  const hasContainer = typeof raw.container === 'function';
  const hasClick = typeof raw.click === 'function';
  const hasInteract = typeof raw.interact === 'function';
  const canCraft = hasInventory && hasRecipes && hasFindBlocks;
  const canSmelt = canCraft && hasBlocksAt && hasContainer && hasClick && hasInteract;
  const canGet = hasInventory && hasContainer && hasClick && hasInteract;
  const canReadContainer = hasContainer && hasInteract;

  const warnLog = (message: string, extra?: unknown): void => {
    try {
      logger?.warn(message, extra);
    } catch {
      // Logging must never break an acquisition operation.
    }
  };
  const debugLog = (message: string, extra?: unknown): void => {
    try {
      logger?.debug(message, extra);
    } catch {
      // Logging must never break an acquisition operation.
    }
  };

  /* ------------------------------ raw calls ------------------------------ */

  const callInventory = async (ctx: ActionContext): Promise<unknown> => {
    const fn = raw.inventory;
    if (fn === undefined) throw missingCapability('acquisition.inventory', 'inventory');
    return await runGuarded('acquisition.inventory', ctx, clock, () => fn.call(raw));
  };

  const callRecipes = async (item: string, ctx: ActionContext): Promise<unknown> => {
    const fn = raw.recipes;
    if (fn === undefined) throw missingCapability('acquisition.recipes', 'recipes');
    const args: RawBackendArgs = { item, ...contextArgs(ctx) };
    return await runGuarded('acquisition.recipes', ctx, clock, () => fn.call(raw, args));
  };

  const callFindBlocks = async (query: BlockFindQuery, ctx: ActionContext): Promise<unknown> => {
    const fn = raw.findBlocks;
    if (fn === undefined) throw missingCapability('acquisition.findBlocks', 'findBlocks');
    const args: RawBackendArgs = {
      blocks: [...query.blocks],
      radius: query.radius,
      maxCount: query.maxCount,
      ...contextArgs(ctx),
    };
    return await runGuarded('acquisition.findBlocks', ctx, clock, () => fn.call(raw, args));
  };

  const callBlocksAt = async (query: BlocksAtQuery, ctx: ActionContext): Promise<unknown> => {
    const fn = raw.blocksAt;
    if (fn === undefined) throw missingCapability('acquisition.blocksAt', 'blocksAt');
    const args: RawBackendArgs = {
      positions: query.positions.map((position) => ({ ...position })),
      ...contextArgs(ctx),
    };
    return await runGuarded('acquisition.blocksAt', ctx, clock, () => fn.call(raw, args));
  };

  const callState = async (ctx: ActionContext): Promise<unknown> => {
    const fn = raw.state;
    if (fn === undefined) throw missingCapability('acquisition.state', 'state');
    return await runGuarded('acquisition.state', ctx, clock, () => fn.call(raw));
  };

  const callObserve = async (ctx: ActionContext): Promise<unknown> => {
    const fn = raw.observe;
    if (fn === undefined) throw missingCapability('acquisition.observe', 'observe');
    return await runGuarded('acquisition.observe', ctx, clock, () => fn.call(raw, contextArgs(ctx)));
  };

  const callCraftAtMenu = async (request: CraftAtMenuRequest, ctx: ActionContext): Promise<unknown> => {
    const fn = raw.craftAtMenu;
    if (fn === undefined) throw missingCapability('craft.craftAtMenu', 'craftAtMenu');
    const args: RawBackendArgs = {
      item: request.item,
      count: request.count,
      tablePos: request.tablePos,
      recipeId: request.recipeId,
      ...(request.expectedResultCount !== undefined ? { expectedResultCount: request.expectedResultCount } : {}),
      ...(request.preferredIngredients !== undefined ? { preferredIngredients: [...request.preferredIngredients] } : {}),
      ...contextArgs(ctx),
    };
    return await runGuarded('craft.craftAtMenu', ctx, clock, () => fn.call(raw, args));
  };

  const callEquip = async (item: string, ctx: ActionContext): Promise<unknown> => {
    const fn = raw.equip;
    if (fn === undefined) throw missingCapability('acquisition.equip', 'equip');
    return await runGuarded('acquisition.equip', ctx, clock, () => fn.call(raw, { item, ...contextArgs(ctx) }));
  };

  const callInteract = async (args: RawBackendArgs, ctx: ActionContext): Promise<unknown> => {
    const fn = raw.interact;
    if (fn === undefined) throw missingCapability('acquisition.interact', 'interact');
    return await runGuarded('acquisition.interact', ctx, clock, () => fn.call(raw, { ...args, ...contextArgs(ctx) }));
  };

  const callClick = async (
    request: { readonly slot: number; readonly mode: string; readonly button: number },
    ctx: ActionContext,
  ): Promise<unknown> => {
    const fn = raw.click;
    if (fn === undefined) throw missingCapability('acquisition.click', 'click');
    const args: RawBackendArgs = {
      slot: request.slot,
      mode: request.mode,
      button: request.button,
      ...contextArgs(ctx),
    };
    return await runGuarded('acquisition.click', ctx, clock, () => fn.call(raw, args));
  };

  const callContainer = async (ctx: ActionContext): Promise<unknown> => {
    const fn = raw.container;
    if (fn === undefined) throw missingCapability('acquisition.container', 'container');
    return await runGuarded('acquisition.container', ctx, clock, () => fn.call(raw));
  };

  const closeQuietly = async (ctx: ActionContext): Promise<void> => {
    const fn = raw.closeContainer;
    if (fn === undefined) return;
    try {
      await runGuarded('acquisition.closeContainer', ctx, clock, () => fn.call(raw));
    } catch (error: unknown) {
      debugLog('acquisition adapter: closeContainer failed (ignored)', { message: errorText(error) });
    }
  };

  const lookToward = async (position: Vec3, ctx: ActionContext): Promise<void> => {
    const fn = raw.look;
    if (fn === undefined) return;
    try {
      await runGuarded('acquisition.look', ctx, clock, () => fn.call(raw, {
        x: position.x + 0.5,
        y: position.y + 0.5,
        z: position.z + 0.5,
        ...contextArgs(ctx),
      }));
    } catch (error: unknown) {
      debugLog('acquisition adapter: look before container open failed (ignored)', {
        message: errorText(error),
      });
    }
  };

  /* ------------------------------ navigation ----------------------------- */

  const gotoPosition = async (
    position: Vec3,
    ctx: ActionContext,
    timeoutMs?: number,
  ): Promise<NavigationTaskResult | null> => {
    if (navigation === null) return null;
    assertActive('acquisition.goto', ctx, clock);
    const target = {
      kind: 'position' as const,
      x: Math.floor(position.x),
      y: Math.floor(position.y),
      z: Math.floor(position.z),
    };
    let result: NavigationTaskResult;
    try {
      result = await navigation.goto(
        {
          target,
          range: 3,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        ctx,
      );
      // Fall back to zone-protected break/scaffold so hilly or enclosed stations
      // remain reachable from pits and lower ledges.
      if (!result.ok && result.reason !== 'CANCELLED' && result.state !== 'cancelled') {
        result = await navigation.goto(
          {
            target,
            range: 3,
            allowBreak: true,
            allowPlace: true,
            timeoutMs: Math.max(timeoutMs ?? 0, 20000),
          },
          ctx,
        );
      }
    } catch (error: unknown) {
      throw normalizeOperationError('acquisition.goto', error);
    }
    if (!result.ok) {
      const reason = result.reason ?? result.error?.reason ?? 'NAVIGATION_FAILED';
      const code = result.state === 'cancelled'
        ? CODES.CANCELLED
        : result.state === 'timeout'
          ? CODES.TIMEOUT
          : CODES.ACTION_FAILED;
      throw new AgentError(code, result.message ?? `Navigation to container failed: ${reason}`, {
        action: 'acquisition.goto',
        reason,
        navResult: result,
      });
    }
    return result;
  };

  /* --------------------------- container menus --------------------------- */

  const readMenu = async (ctx: ActionContext): Promise<MenuView> => {
    const rawValue = await callContainer(ctx);
    return toMenuView(rawValue, 'acquisition.container');
  };

  const waitForOpen = async (timeoutMs: number, ctx: ActionContext): Promise<MenuView | null> => {
    const startedAt = clock.nowMs();
    const attempts = Math.max(1, Math.ceil(Math.max(1, timeoutMs) / pollIntervalMs));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      assertActive('acquisition.waitForContainer', ctx, clock);
      const view = await readMenu(ctx);
      if (view.open) return view;
      if (attempt === attempts - 1) break;
      if (clock.nowMs() - startedAt >= timeoutMs) break;
      await wait(pollIntervalMs);
    }
    return null;
  };

  const blockedAbove = async (position: Vec3, ctx: ActionContext): Promise<string | null> => {
    const fn = raw.blocksAt;
    if (fn === undefined) return null;
    try {
      const value = await runGuarded('acquisition.blocksAbove', ctx, clock, () => fn.call(raw, {
        positions: [
          { x: position.x, y: position.y + 1, z: position.z },
          { x: position.x, y: position.y + 2, z: position.z },
        ],
        ...contextArgs(ctx),
      }));
      if (!isRecord(value) || !Array.isArray(value['blocks'])) return null;
      for (const entry of value['blocks']) {
        if (!isRecord(entry)) continue;
        const name = entry['name'];
        if (isAirLikeName(name)) continue;
        if (entry['isAir'] === true || entry['loaded'] === false) continue;
        return typeof name === 'string' ? name : 'block';
      }
    } catch (error: unknown) {
      debugLog('acquisition adapter: blocked-above probe failed (ignored)', { message: errorText(error) });
    }
    return null;
  };

  const openContainerAtPosition = async (
    rawPosition: Vec3,
    openOptions: SmeltOpenContainerOptions,
    ctx: ActionContext,
  ): Promise<MenuView> => {
    const position = floorPosition(rawPosition);
    const timeoutMs = openOptions.timeoutMs ?? openTimeoutMs;
    assertActive('acquisition.openContainerAt', ctx, clock);
    const openOnce = async (): Promise<{ view: MenuView | null; useResult: unknown; error?: unknown }> => {
      await closeQuietly(ctx);
      await lookToward(position, ctx);
      try {
        const useResult = await callInteract(
          { action: 'use_block', x: position.x, y: position.y, z: position.z },
          ctx,
        );
        const view = await waitForOpen(Math.min(timeoutMs, 4000), ctx);
        return { view, useResult };
      } catch (error: unknown) {
        return { view: null, useResult: null, error };
      }
    };

    let lastError: unknown = null;
    let lastUseResult: unknown = null;
    let approachedFirst = false;
    try {
      await gotoPosition(position, ctx, Math.min(timeoutMs, 25000));
      approachedFirst = true;
    } catch (error: unknown) {
      lastError = error;
    }
    if (approachedFirst) {
      const first = await openOnce();
      if (first.view !== null) return first.view;
      lastError = first.error ?? lastError;
      lastUseResult = first.useResult;
    }

    if (navigation !== null) {
      const bx = position.x;
      const by = position.y;
      const bz = position.z;
      const offsets: readonly (readonly [number, number])[] = [
        [0, 2], [0, -2], [2, 0], [-2, 0],
        [2, 2], [-2, 2], [2, -2], [-2, -2],
        [1, 2], [-1, 2], [1, -2], [-1, -2],
      ];
      for (const [dx, dz] of offsets) {
        assertActive('acquisition.openContainerAt', ctx, clock);
        let navOk = false;
        try {
          const navRes = await navigation.goto(
            {
              target: { kind: 'position', x: bx + dx, y: by, z: bz + dz },
              range: 1.5,
              allowBreak: false,
              allowPlace: false,
              timeoutMs: 7000,
            },
            ctx,
          );
          navOk = navRes.ok;
        } catch {
          navOk = false;
        }
        if (!navOk) continue;
        const attempt = await openOnce();
        if (attempt.view !== null) return attempt.view;
        lastError = attempt.error ?? lastError;
        lastUseResult = attempt.useResult ?? lastUseResult;
      }
    }

    const blocker = await blockedAbove(position, ctx);
    if (lastError instanceof AgentError) throw lastError;
    const useBlockName = isRecord(lastUseResult) && typeof lastUseResult['block'] === 'string'
      ? lastUseResult['block']
      : openOptions.block;
    throw new AgentError(
      CODES.ACTION_FAILED,
      lastError instanceof Error && lastError.message !== ''
        ? `Could not open container at (${position.x},${position.y},${position.z}): ${lastError.message}`
        : blocker !== null
          ? `Container at (${position.x},${position.y},${position.z}) is blocked above by ${blocker}`
          : `Container at (${position.x},${position.y},${position.z}) did not open (block=${useBlockName ?? 'unknown'})`,
      {
        action: 'acquisition.openContainerAt',
        reason: blocker !== null ? 'CONTAINER_BLOCKED_ABOVE' : 'CONTAINER_NOT_OPENED',
        pos: position,
        ...(blocker !== null ? { blockersAbove: [blocker] } : {}),
      },
    );
  };

  /* ------------------------------ atlas sync ----------------------------- */

  const aggregateContainerItems = (view: MenuView): ReadonlyMap<string, number> => {
    const counts = new Map<string, number>();
    for (const slot of view.slots) {
      if (slot.isPlayerSlot || slot.item === null) continue;
      counts.set(slot.item.name, (counts.get(slot.item.name) ?? 0) + slot.item.count);
    }
    return counts;
  };

  const indexedRecord = (
    scopeKey: string,
    itemId: string,
    position: Vec3,
    count: number,
    containerType: string | undefined,
  ): ContainerItemIndexRecord => ({
    scopeKey,
    itemId,
    containerPosKey: containerPositionKey(position),
    count,
    ...(containerType !== undefined && containerType !== '' ? { containerType } : {}),
    containerPos: { ...position },
    lastVerifiedAt: clock.nowIso(),
    source: 'acquisition_adapter',
    confidence: 1,
  });

  const syncAtlasFromView = async (
    view: MenuView,
    position: Vec3,
    containerType: string | undefined,
    ctx: ActionContext,
  ): Promise<void> => {
    if (atlas === null) return;
    const scopeKey = perceptionScopeKey(ctx.identity);
    try {
      const counts = aggregateContainerItems(view);
      const records: ContainerItemIndexRecord[] = [];
      for (const [itemId, count] of counts) {
        if (count > 0) {
          records.push(indexedRecord(scopeKey, itemId, position, count, containerType));
        }
      }
      if (records.length > 0) await atlas.upsertContainerItems(records);
    } catch (error: unknown) {
      warnLog('acquisition adapter: atlas container index update failed (ignored)', {
        message: errorText(error),
      });
    }
  };

  const syncAtlasAfterWithdraw = async (
    scopeKey: string,
    itemId: string,
    position: Vec3,
    containerType: string | undefined,
    remaining: number,
  ): Promise<void> => {
    if (atlas === null) return;
    try {
      const posKey = containerPositionKey(position);
      if (remaining > 0) {
        await atlas.upsertContainerItems([
          indexedRecord(scopeKey, itemId, position, remaining, containerType),
        ]);
      } else {
        await atlas.deleteContainerItem(scopeKey, itemId, posKey);
      }
    } catch (error: unknown) {
      warnLog('acquisition adapter: atlas container index update after withdraw failed (ignored)', {
        message: errorText(error),
      });
    }
  };

  /* ------------------------------ slot moves ----------------------------- */

  const moveStack = async (
    cont: MenuView,
    source: MenuSlot,
    limit: number,
    destination: MenuSlot | null,
    ctx: ActionContext,
  ): Promise<number> => {
    if (!cont.open || cont.carried) {
      throw new AgentError(CODES.ACTION_FAILED, 'Expected an open menu with an empty cursor');
    }
    const sourceItem = source.item;
    if (sourceItem === null) return 0;
    const name = sourceItem.name;
    const before = countOnSide(cont, source.isPlayerSlot, name);
    const amount = Math.min(sourceItem.count, limit);
    if (amount <= 0) return 0;
    const click = async (slot: MenuSlot, mode: string): Promise<void> => {
      await callClick({ slot: slot.index, mode, button: mode === 'right' ? 1 : 0 }, ctx);
    };
    if (destination === null && amount === sourceItem.count) {
      await click(source, 'quick_move');
    } else {
      const opposite = cont.slots.filter((slot) => slot.isPlayerSlot !== source.isPlayerSlot);
      const dest = destination
        ?? opposite.find((slot) => slot.item === null)
        ?? opposite.find((slot) => slot.item?.name === name && slot.item.count < 64);
      if (dest === undefined || (dest.item !== null && dest.item.name !== name)) return 0;
      const remainder = sourceItem.count - amount;
      const reverse = dest.item === null && remainder < amount;
      await click(source, 'left');
      try {
        if (reverse || remainder === 0) {
          for (let i = 0; i < remainder; i += 1) await click(source, 'right');
          await click(dest, 'left');
        } else {
          for (let i = 0; i < amount; i += 1) await click(dest, 'right');
        }
      } finally {
        const current = await readMenu(ctx);
        if (current.open && current.windowId === cont.windowId && current.carried) {
          await click(source, 'left');
        }
      }
    }
    const after = await readMenu(ctx);
    if (!after.open || after.windowId !== cont.windowId || after.carried) {
      throw new AgentError(
        CODES.ACTION_FAILED,
        'Container changed or the cursor remained occupied during item transfer',
      );
    }
    return Math.max(0, before - countOnSide(after, source.isPlayerSlot, name));
  };

  /* ----------------------------- get executor ---------------------------- */

  const readInventoryCount = async (itemName: string, ctx: ActionContext): Promise<number> => {
    const rawValue = await callInventory(ctx);
    return inventoryCountOfRaw(rawValue, itemName);
  };

  const isProtected = async (position: Vec3, ctx: ActionContext): Promise<boolean> => {
    const hook = options.isContainerProtected;
    if (hook === undefined) return false;
    try {
      return await hook(position, ctx);
    } catch (error: unknown) {
      warnLog('acquisition adapter: container protection probe failed (treated as not protected)', {
        message: errorText(error),
      });
      return false;
    }
  };

  const withdrawContainerItem = async (
    request: WithdrawContainerItemRequest,
    ctx: ActionContext,
  ): Promise<WithdrawContainerItemOutcome> => {
    const item = normalizeItemName(request.item);
    const requested = Number.isFinite(request.count) ? Math.floor(request.count) : 0;
    if (item === '' || requested < 1) {
      return failureOutcome('INVALID_ARGS', 'withdrawContainerItem requires an item and count >= 1');
    }
    const inactive = inactiveReason(ctx, clock);
    if (inactive !== null) {
      return {
        ok: false,
        withdrawn: 0,
        verified: false,
        reason: inactive,
        error: inactive,
        message: inactive === 'CANCELLED' ? 'Get request was cancelled' : 'Get request exceeded its deadline',
      };
    }
    if (await isProtected(request.container.position, ctx)) {
      return {
        ...failureOutcome('CONTAINER_PROTECTED', 'Container is protected from automated withdrawals'),
      };
    }

    let before = 0;
    try {
      before = await readInventoryCount(item, ctx);
    } catch (error: unknown) {
      return outcomeFromError(error);
    }

    try {
      const position = floorPosition(request.container.position);
      const view = await openContainerAtPosition(
        position,
        { block: request.container.type, timeoutMs: openTimeoutMs },
        ctx,
      );
      await syncAtlasFromView(view, position, request.container.type, ctx);

      const available = countOnSide(view, false, item);
      if (available <= 0) {
        await syncAtlasAfterWithdraw(
          perceptionScopeKey(ctx.identity),
          item,
          position,
          request.container.type,
          0,
        );
        return {
          ok: false,
          withdrawn: 0,
          verified: false,
          remaining: 0,
          reason: 'QUANTITY_SHORTFALL',
          error: 'QUANTITY_SHORTFALL',
          message: `Container does not hold any ${item}`,
          container: { position, ...(request.container.type !== undefined ? { type: request.container.type } : {}) },
        };
      }

      let withdrawn = 0;
      let currentView: MenuView = view;
      while (withdrawn < requested) {
        assertActive('acquisition.withdraw', ctx, clock);
        currentView = await readMenu(ctx);
        if (!currentView.open) break;
        const source = currentView.slots.find(
          (slot) => !slot.isPlayerSlot && slot.item?.name === item && slot.item.count > 0,
        );
        if (source === undefined) break;
        const moved = await moveStack(currentView, source, requested - withdrawn, null, ctx);
        if (moved <= 0) break;
        withdrawn += moved;
      }

      currentView = await readMenu(ctx);
      const remaining = countOnSide(currentView, false, item);
      await syncAtlasAfterWithdraw(
        perceptionScopeKey(ctx.identity),
        item,
        position,
        request.container.type,
        remaining,
      );
      const after = await readInventoryCount(item, ctx);
      const gained = Math.max(0, after - before);
      const verified = withdrawn > 0 && gained >= withdrawn;
      const ok = withdrawn >= requested && verified;
      const reason = ok
        ? undefined
        : withdrawn < requested
          ? 'QUANTITY_SHORTFALL'
          : 'UNVERIFIED_WITHDRAWAL';
      const message = ok
        ? undefined
        : withdrawn < requested
          ? `Requested ${requested} ${item} but only withdrew ${withdrawn}`
          : `Withdrew ${withdrawn} ${item} but the inventory increase could not be verified`;
      return {
        ok,
        withdrawn,
        verified,
        remaining,
        ...(reason !== undefined ? { reason, error: reason } : {}),
        ...(message !== undefined ? { message } : {}),
        container: { position, ...(request.container.type !== undefined ? { type: request.container.type } : {}) },
      };
    } catch (error: unknown) {
      return outcomeFromError(error);
    } finally {
      await closeQuietly(ctx);
    }
  };

  const getExecutor: GetItemExecutionPort | null = canGet
    ? { withdrawContainerItem }
    : null;

  /* --------------------------- container withdraw ------------------------ */

  const containerWithdraw: ContainerWithdrawPort | null = getExecutor === null
    ? null
    : {
      async withdraw(request, ctx): Promise<unknown> {
        const withdrawn: Record<string, number> = {};
        let allOk = true;
        for (const entry of request.items) {
          const outcome = await withdrawContainerItem(
            {
              container: {
                position: request.pos,
                containerPosKey: containerPositionKey(request.pos),
              },
              item: entry.item,
              count: entry.count,
            },
            ctx,
          );
          if (outcome.withdrawn > 0) {
            withdrawn[entry.item] = (withdrawn[entry.item] ?? 0) + outcome.withdrawn;
          }
          if (!outcome.ok) allOk = false;
        }
        return { ok: allOk, withdrawn };
      },
    };

  /* ---------------------------- workstation port ------------------------- */

  const isLineOfSightBlocked = (error: unknown): boolean => {
    if (!error || typeof error !== 'object') return false;
    const err = error as { readonly reason?: unknown; readonly details?: unknown; readonly message?: unknown };
    if (err.reason === 'LINE_OF_SIGHT_BLOCKED') return true;
    if (err.details && typeof err.details === 'object' && (err.details as { reason?: unknown }).reason === 'LINE_OF_SIGHT_BLOCKED') return true;
    return typeof err.message === 'string' && err.message.includes('LINE_OF_SIGHT_BLOCKED');
  };

  const lineOfSight = async <T>(
    position: Vec3,
    interact: () => Promise<T>,
    ctx: ActionContext,
  ): Promise<T> => {
    let lastError: unknown = null;
    try {
      return await interact();
    } catch (error: unknown) {
      lastError = error;
    }
    assertActive('acquisition.withLineOfSightRetry', ctx, clock);
    await lookToward(floorPosition(position), ctx);
    await wait(100);
    if (!isLineOfSightBlocked(lastError)) {
      try {
        return await interact();
      } catch (error: unknown) {
        lastError = error;
      }
    }
    if (navigation !== null && isLineOfSightBlocked(lastError)) {
      const bx = Math.floor(position.x);
      const by = Math.floor(position.y);
      const bz = Math.floor(position.z);
      const offsets: readonly (readonly [number, number])[] = [
        [2, 0], [-2, 0], [0, 2], [0, -2],
        [2, 2], [-2, 2], [2, -2], [-2, -2],
        [3, 0], [-3, 0], [0, 3], [0, -3],
      ];
      for (const [dx, dz] of offsets) {
        assertActive('acquisition.withLineOfSightRetry', ctx, clock);
        let navOk = false;
        try {
          const navRes = await navigation.goto(
            {
              target: { kind: 'position', x: bx + dx, y: by, z: bz + dz },
              range: 1.6,
              allowBreak: false,
              allowPlace: false,
              timeoutMs: 7000,
            },
            ctx,
          );
          navOk = navRes.ok;
        } catch {
          navOk = false;
        }
        if (!navOk) continue;
        await lookToward(floorPosition(position), ctx);
        await wait(120);
        try {
          return await interact();
        } catch (error: unknown) {
          lastError = error;
          if (!isLineOfSightBlocked(error)) throw error;
        }
      }
    }
    throw lastError instanceof AgentError
      ? lastError
      : new AgentError(CODES.ACTION_FAILED, `Block interaction failed: ${errorText(lastError)}`);
  };

  const generatedWorkstationPort: WorkstationPort | null =
    navigation !== null || options.placeWorkstation !== undefined
      ? {
        async placeNearby(name, ctx): Promise<unknown> {
          const place = options.placeWorkstation;
          if (place !== undefined) return await place(name, ctx);
          throw new AgentError(
            CODES.UNSUPPORTED_BY_MODE,
            `Workstation placement for "${name}" is not available in the acquisition runtime adapter`,
            { reason: 'WORKSTATION_PLACEMENT_UNSUPPORTED', capability: 'placeWorkstation' },
          );
        },
        ...(navigation !== null
          ? {
            async approachBlock(
              position: Vec3,
              approachOptions: { readonly reach: number; readonly allowPlace?: boolean | undefined },
              ctx: ActionContext,
            ): Promise<unknown> {
              const range = Math.max(1, Math.min(8, Math.floor(approachOptions.reach)));
              const target = {
                kind: 'position' as const,
                x: Math.floor(position.x),
                y: Math.floor(position.y),
                z: Math.floor(position.z),
              };
              let result = await navigation.goto(
                {
                  target,
                  range,
                  allowPlace: approachOptions.allowPlace === true,
                  allowBreak: false,
                  timeoutMs: 15000,
                },
                ctx,
              );
              if (!result.ok && result.reason !== 'CANCELLED' && result.state !== 'cancelled') {
                result = await navigation.goto(
                  {
                    target,
                    range,
                    allowPlace: true,
                    allowBreak: true,
                    timeoutMs: 20000,
                  },
                  ctx,
                );
              }
              if (!result.ok) {
                throw new AgentError(CODES.ACTION_FAILED, result.message ?? 'Could not approach workstation', {
                  reason: result.reason ?? 'NO_PATH',
                  navResult: result,
                });
              }
              return result;
            },
          }
          : {}),
        withLineOfSightRetry: lineOfSight,
      }
      : null;
  const workstationPort: WorkstationPort | null = options.workstations ?? generatedWorkstationPort;

  /* ------------------------------ craft port ----------------------------- */

  const craftBackend: CraftBackendPort = {
    inventory: async (ctx) => await callInventory(ctx),
    recipes: async (input, ctx) => await callRecipes(input.item, ctx),
    findBlocks: async (input, ctx) => await callFindBlocks(input, ctx),
    ...(hasBlocksAt ? { blocksAt: async (input: BlocksAtQuery, ctx: ActionContext): Promise<unknown> => await callBlocksAt(input, ctx) } : {}),
    closeContainer: async (ctx: ActionContext): Promise<unknown> => {
      await closeQuietly(ctx);
      return { ok: true };
    },
    craftAtMenu: async (request, ctx) => await callCraftAtMenu(request, ctx),
    ...(typeof raw.state === 'function' ? { state: callState } : {}),
    ...(typeof raw.observe === 'function' ? { observe: callObserve } : {}),
    ...(typeof raw.equip === 'function' ? { equip: callEquip } : {}),
    ...(hasInteract
      ? {
        interact: async (request: { readonly action: 'use_block'; readonly x: number; readonly y: number; readonly z: number }, ctx: ActionContext): Promise<unknown> =>
          await callInteract(
            { action: request.action, x: request.x, y: request.y, z: request.z },
            ctx,
          ),
        useItem: async (request: { readonly action: 'use_item'; readonly holdTicks?: number; readonly offhand?: boolean }, ctx: ActionContext): Promise<unknown> =>
          await callInteract(
            {
              action: request.action,
              ...(request.holdTicks !== undefined ? { holdTicks: request.holdTicks } : {}),
              ...(request.offhand !== undefined ? { offhand: request.offhand } : {}),
            },
            ctx,
          ),
        dropItem: async (request: { readonly action: 'drop_item'; readonly all?: boolean; readonly count?: number }, ctx: ActionContext): Promise<unknown> =>
          await callInteract(
            {
              action: request.action,
              ...(request.all !== undefined ? { all: request.all } : {}),
              ...(request.count !== undefined ? { count: request.count } : {}),
            },
            ctx,
          ),
      }
      : {}),
  };

  const openContainerPort: OpenContainerPort | null = canReadContainer
    ? {
      async openContainerAt(request, ctx): Promise<unknown> {
        const view = await openContainerAtPosition(
          request.pos,
          { block: request.block, timeoutMs: request.timeoutMs ?? openTimeoutMs },
          ctx,
        );
        try {
          await syncAtlasFromView(view, request.pos, request.block, ctx);
          return { pos: request.pos, block: request.block ?? null, slots: view.slots.length };
        } finally {
          await closeQuietly(ctx);
        }
      },
    }
    : null;

  /* ------------------------------ smelt port ----------------------------- */

  const smeltBackend: SmeltBackendPort = {
    inventory: async (ctx) => await callInventory(ctx),
    recipes: async (input, ctx) => await callRecipes(input.item, ctx),
    findBlocks: async (input, ctx) => await callFindBlocks(input, ctx),
    blocksAt: async (input, ctx) => await callBlocksAt(input, ctx),
    closeContainer: async (ctx): Promise<unknown> => {
      await closeQuietly(ctx);
      return { ok: true };
    },
    openContainerAt: async (position, openOptions, ctx) =>
      await openContainerAtPosition(position, openOptions, ctx),
    container: async (ctx): Promise<unknown> => await callContainer(ctx),
    moveToSlot: async (request: SmeltMoveToSlotRequest, ctx: ActionContext): Promise<unknown> => {
      const targetSlot = normalizeSmeltSlot(request.slot);
      if (targetSlot === null) {
        throw new AgentError(CODES.INVALID_ARGS, `Invalid smelt slot: ${String(request.slot)}`);
      }
      const item = normalizeItemName(request.item);
      const amount = Math.max(0, Math.floor(request.count));
      if (item === '' || amount <= 0) return { ok: false, moved: 0 };
      const view = await readMenu(ctx);
      if (!view.open) throw new AgentError(CODES.ACTION_FAILED, 'Furnace menu is not open');
      const source = view.slots.find(
        (slot) => slot.isPlayerSlot && slot.item?.name === item && slot.item.count > 0,
      );
      if (source === undefined) return { ok: false, moved: 0 };
      const destination = view.slots.find((slot) => slot.index === targetSlot);
      if (destination === undefined) return { ok: false, moved: 0 };
      const moved = await moveStack(view, source, amount, destination, ctx);
      return { ok: moved > 0, moved };
    },
    takeOutput: async (request: SmeltTakeOutputRequest, ctx: ActionContext): Promise<unknown> => {
      const view = await readMenu(ctx);
      if (!view.open) throw new AgentError(CODES.ACTION_FAILED, 'Furnace menu is not open');
      const slot = view.slots.find((candidate) => candidate.index === request.slot);
      if (slot === undefined || slot.item === null) return { ok: false, moved: 0 };
      if (request.item !== undefined && slot.item.name !== normalizeItemName(request.item)) {
        return { ok: false, moved: 0 };
      }
      const beforeCount = slot.item.count;
      await callClick({ slot: request.slot, mode: 'quick_move', button: 0 }, ctx);
      const after = await readMenu(ctx);
      const afterSlot = after.slots.find((candidate) => candidate.index === request.slot);
      const afterCount = afterSlot?.item?.count ?? 0;
      const moved = Math.max(0, beforeCount - afterCount);
      return { ok: moved > 0, moved };
    },
    ...(typeof raw.state === 'function' ? { state: callState } : {}),
  };

  /* ------------------------------ services ------------------------------- */

  let smeltService: SmeltService | null = null;
  if (canSmelt) {
    const smeltDeps: SmeltDeps = {
      backend: smeltBackend,
      clock,
      ...(options.ids !== undefined ? { ids: options.ids } : {}),
      ...(logger !== undefined ? { logger } : {}),
      ...(workstationPort !== null ? { workstations: workstationPort } : {}),
    };
    smeltService = createSmeltServiceFromDeps(smeltDeps);
  }

  let craftService: CraftService | null = null;
  let obtainService: ObtainService | null = null;
  if (canCraft) {
    const waitPort: WaitPort = { sleep: wait };
    const craftDeps: CraftDeps = {
      backend: craftBackend,
      clock,
      ...(options.ids !== undefined ? { ids: options.ids } : {}),
      ...(logger !== undefined ? { logger } : {}),
      ...(workstationPort !== null ? { workstations: workstationPort } : {}),
      ...(containerWithdraw !== null ? { container: containerWithdraw } : {}),
      ...(openContainerPort !== null ? { openContainer: openContainerPort } : {}),
      wait: waitPort,
      ...(smeltService !== null
        ? { smelt: { start: (request, ctx) => smeltService.smelt({ action: 'start', ...request }, ctx) } }
        : {}),
    };
    craftService = createCraftServiceFromDeps(craftDeps);
    const activeCraft = craftService;
    obtainService = createObtainServiceFromDeps({
      backend: craftBackend,
      clock,
      ...(options.ids !== undefined ? { ids: options.ids } : {}),
      ...(logger !== undefined ? { logger } : {}),
      ...(containerWithdraw !== null ? { container: containerWithdraw } : {}),
      ...(openContainerPort !== null ? { openContainer: openContainerPort } : {}),
      wait: waitPort,
      craft: {
        craft: (args, ctx) => activeCraft.craft(args, ctx),
      },
      ...(smeltService !== null
        ? {
            smelt: {
              smelt: (args, ctx) => smeltService.smelt(args, ctx),
            },
          }
        : {}),
    });
  }

  const acquisition: (CraftService & SmeltService) | null =
    craftService !== null && smeltService !== null
      ? {
        craft: (args, ctx) => craftService.craft(args, ctx),
        smelt: (args, ctx) => smeltService.smelt(args, ctx),
      }
      : null;

  /* --------------------------- live scanner ------------------------------ */

  const internalReadContainer: ContainerSnapshotReader | null = canReadContainer
    ? async (request, ctx): Promise<unknown> => {
      assertActive('acquisition.readContainer', ctx, clock);
      const view = await openContainerAtPosition(
        request.position,
        { block: request.block, timeoutMs: openTimeoutMs },
        ctx,
      );
      try {
        await syncAtlasFromView(view, request.position, request.block, ctx);
        return {
          open: view.open,
          windowId: view.windowId,
          slots: view.slots.map((slot) => ({
            index: slot.index,
            isPlayerSlot: slot.isPlayerSlot,
            ...(slot.item !== null
              ? { item: { name: slot.item.name, count: slot.item.count } }
              : { empty: true }),
          })),
        };
      } finally {
        await closeQuietly(ctx);
      }
    }
    : null;

  const readContainer: ContainerSnapshotReader | null = options.readContainer ?? internalReadContainer;
  const liveScanner = createLiveContainerScannerPort(raw, clock, {
    ...(readContainer !== null ? { readContainer } : {}),
    ...(logger !== undefined ? { logger } : {}),
  });

  const capabilities: AcquisitionRuntimeCapabilities = {
    craft: craftService !== null,
    smelt: smeltService !== null,
    obtain: obtainService !== null,
    get: getExecutor !== null,
    liveScan: liveScanner.available,
  };

  return {
    craft: craftService,
    smelt: smeltService,
    obtain: obtainService,
    acquisition,
    getExecutor,
    liveScanner,
    readContainer,
    capabilities,
  };
}
