/**
 * Mineflayer runtime compatibility helpers:
 *  - modded block physics / open-door passability (`installModdedBlockCompat`)
 *  - play-state protocol diagnostics & transport-wrapper detection (`installProtocolDiagnostics`)
 *  - adaptive keep_alive watchdog (`installKeepAliveWatchdog`)
 *  - crafting slot timeout fallback (`installCraftingSlotTimeoutFix`)
 *  - vehicle/passenger dismount reconciliation (`installVehiclePassengerReconcileFix`)
 *
 * Recipe packet decoding/bypass is shared with `src/runtime/session/compat.ts`.
 */
import { errorMessage, isRecord, type UnknownRecord } from './util.ts';
import type { CompatBlockStateCache } from './compat-block-state-cache.ts';

export {
  declareRecipesPacketId,
  installRecipeDecoder,
  installRecipePacketBypass,
  protocol767Packets,
  unlockRecipesPacketId,
  type RecipeBypassControl,
} from '../runtime/session/compat.ts';

export interface ModdedBlockCompatHandle {
  readonly patchedReads: number;
  dispose(): void;
}

export interface TransportWrapperSuspect {
  readonly channel: string;
  readonly packets: number;
  readonly bytes: number;
  readonly chunkBatchFinished: number;
  readonly mapChunks: number;
}

export interface ParseErrorRecord {
  readonly at: string;
  readonly packetId: string | null;
  readonly length: number | null;
  readonly error: string;
  readonly head: string | null;
}

export interface ProtocolDiagnosticsSummary {
  readonly mapChunks: number;
  readonly chunkBatchFinished: number;
  readonly keepAlives: number;
  readonly totalParseErrors: number;
  readonly recentParseErrors: readonly ParseErrorRecord[];
  readonly topCustomPayloads: readonly {
    readonly channel: string;
    readonly packets: number;
    readonly bytes: number;
  }[];
  readonly transportWrapperSuspected: TransportWrapperSuspect | null;
}

export interface ProtocolDiagnosticsHandle {
  recordParseError(err: unknown): void;
  windowSyncError(windowId: number): ParseErrorRecord | undefined;
  readonly transportWrapperSuspected: TransportWrapperSuspect | null;
  summary(): ProtocolDiagnosticsSummary;
  dispose(): void;
}

export interface KeepAliveAdaptedEvent {
  readonly previousMs: number;
  readonly nextMs: number;
  readonly intervalMs: number;
  readonly reason: string;
}

export interface KeepAliveWatchdogSummary {
  readonly mode: 'auto' | 'disabled' | 'fixed';
  readonly configuredTimeoutMs: number | null;
  readonly effectiveTimeoutMs: number;
  readonly adapted: boolean;
  readonly observedIntervalMs: number | null;
}

export interface KeepAliveWatchdogHandle {
  summary(): KeepAliveWatchdogSummary;
  dispose(): void;
}

export interface KeepAliveWatchdogOptions {
  readonly timeoutMs?: unknown;
  readonly baseTimeoutMs?: number;
  readonly maxAutoTimeoutMs?: number;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
  readonly onAdapted?: ((event: KeepAliveAdaptedEvent) => void) | null;
}

interface BotLikeForModdedCompat {
  blockAt?: (point: unknown, extraInfos?: boolean) => unknown;
  _mcAgentModdedBlockCompat?: ModdedBlockCompatHandle;
}

interface ParserLike {
  parsePacketBuffer?: (this: unknown, buf: unknown) => unknown;
}

interface ClientLike {
  state?: unknown;
  version?: unknown;
  ended?: unknown;
  deserializer?: ParserLike | null;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  emit?: (event: string, ...args: unknown[]) => unknown;
  write?: (name: string, params: UnknownRecord) => unknown;
  end?: (reason?: string) => unknown;
}

/**
 * Wraps `bot.blockAt` so unknown non-zero modded stateIds are treated as solid
 * non-diggable cubes (preventing physics fall-through on modded servers) and
 * open doors are treated as passable.
 */
export function installModdedBlockCompat(botValue: unknown, stateCache?: CompatBlockStateCache): ModdedBlockCompatHandle | null {
  if (!isRecord(botValue)) return null;
  const bot = botValue as unknown as BotLikeForModdedCompat;
  if (typeof bot.blockAt !== 'function' || bot._mcAgentModdedBlockCompat !== undefined) return null;
  const origBlockAt = bot.blockAt.bind(bot);
  let patchedReads = 0;

  bot.blockAt = (point: unknown, extraInfos = true): unknown => {
    const b = origBlockAt(point, extraInfos);
    if (!isRecord(b)) return b;
    const stateId = typeof b['stateId'] === 'number' ? b['stateId'] : 0;
    const rawName = typeof b['name'] === 'string' ? b['name'] : '';
    if (stateId > 0 && (rawName === '' || b['type'] === undefined)) {
      patchedReads += 1;
      b['type'] = -1;
      b['name'] = `modded_block_${stateId}`;
      b['displayName'] = `Modded Block #${stateId}`;
      b['boundingBox'] = 'block';
      b['shapes'] = [[0, 0, 0, 1, 1, 1]];
      b['diggable'] = false;
    } else if (
      b['boundingBox'] === 'block'
      && (!Array.isArray(b['shapes']) || b['shapes'].length === 0)
    ) {
      b['shapes'] = [[0, 0, 0, 1, 1, 1]];
    }
    const blockName = typeof b['name'] === 'string' ? b['name'] : '';
    // The bridge resolves the exact wire ID, not the default block state.
    // Only the already-supported openable family needs automatic discovery
    // during physics. Arbitrary mod states resolve through explicit detailed
    // observations and interactions; terrain scans never queue all their IDs.
    const openable = /(?:_door|_fence_gate|_trapdoor)$/i.test(blockName);
    const resolved = stateCache?.lookup(stateId, blockName, openable) ?? null;
    if (resolved !== null) {
      b['_properties'] = { ...resolved };
      b['properties'] = resolved;
      b['_mcAgentStateProperties'] = resolved;
      if (resolved['waterlogged'] !== undefined) b['isWaterlogged'] = resolved['waterlogged'] === 'true';
    }
    if (/(?:_door|_fence_gate)$/i.test(blockName)) {
      let properties: unknown = null;
      const getProps = b['getProperties'];
      try {
        properties = typeof getProps === 'function'
          ? (getProps as (this: unknown) => unknown).call(b)
          : b['properties'];
      } catch {
        properties = b['properties'];
      }
      // Modded properties must be authoritative; missing state data keeps the
      // conservative collision. Preserve native decoded vanilla properties.
      const modded = blockName.includes(':') && !blockName.startsWith('minecraft:');
      const open = modded ? resolved?.['open'] : isRecord(properties) ? properties['open'] : undefined;
      if (open === true || open === 'true') {
        b['boundingBox'] = 'empty';
        // Vanilla doors retain their genuine thin open-leaf collision. A
        // client pretending the swung leaf is empty can move along a line
        // that the server rejects. Keep the existing modded gate fallback.
        if (modded || !/_door$/i.test(blockName)) b['shapes'] = [];
        b['diggable'] = false;
      }
    }
    return b;
  };

  const handle: ModdedBlockCompatHandle = {
    get patchedReads(): number {
      return patchedReads;
    },
    dispose(): void {
      bot.blockAt = origBlockAt;
      delete bot._mcAgentModdedBlockCompat;
    },
  };
  bot._mcAgentModdedBlockCompat = handle;
  return handle;
}

const IGNORED_BUILTIN_CHANNELS = new Set([
  'minecraft:register',
  'minecraft:unregister',
  'minecraft:brand',
]);
const MAX_RECORDED_PARSE_ERRORS = 20;

export function installProtocolDiagnostics(
  clientValue: unknown,
  options: { readonly onTransportWrapperDetected?: ((info: TransportWrapperSuspect) => void) | null } = {},
): ProtocolDiagnosticsHandle | null {
  if (!isRecord(clientValue)) return null;
  const client = clientValue as unknown as ClientLike;
  if (typeof client.on !== 'function') return null;
  const onTransportWrapperDetected = options.onTransportWrapperDetected ?? null;

  let disposed = false;
  let notifiedWrapper = false;
  let mapChunkCount = 0;
  let chunkBatchFinishedCount = 0;
  let keepAliveCount = 0;
  let loginSeen = false;
  const customPayloads = new Map<string, { count: number; bytes: number }>();
  const parseErrors: ParseErrorRecord[] = [];
  const windowSyncErrors = new Map<number, ParseErrorRecord>();
  let totalParseErrors = 0;
  const wrappedParsers = new Map<
    ParserLike,
    { original: (this: unknown, buf: unknown) => unknown; wrapped: (this: unknown, buf: unknown) => unknown }
  >();

  const suspectedWrapper = (): TransportWrapperSuspect | null => {
    if (mapChunkCount > 0 || !loginSeen) return null;
    let top: { channel: string; packets: number; bytes: number } | null = null;
    for (const [channel, stats] of customPayloads) {
      if (IGNORED_BUILTIN_CHANNELS.has(channel)) continue;
      if (!top || stats.bytes > top.bytes || (stats.bytes === top.bytes && stats.count > top.packets)) {
        top = { channel, packets: stats.count, bytes: stats.bytes };
      }
    }
    if (!top) return null;
    const chunkMismatch = chunkBatchFinishedCount > 0 && top.packets >= 3;
    const heavyPayloadNoChunks = top.bytes >= 8192 && top.packets >= 3;
    if (!chunkMismatch && !heavyPayloadNoChunks) return null;
    return {
      ...top,
      chunkBatchFinished: chunkBatchFinishedCount,
      mapChunks: mapChunkCount,
    };
  };

  const checkWrapper = (): void => {
    if (notifiedWrapper || disposed) return;
    const suspect = suspectedWrapper();
    if (!suspect) return;
    notifiedWrapper = true;
    try {
      onTransportWrapperDetected?.(suspect);
    } catch {
      /* diagnostics must never disrupt a connection */
    }
  };

  const onPacket = (data: unknown, meta: unknown): void => {
    if (disposed || !isRecord(meta) || meta['state'] !== 'play') return;
    const name = meta['name'];
    if (isRecord(data) && typeof data['windowId'] === 'number') {
      const id = data['windowId'];
      if (name === 'window_items' || (name === 'close_window' && id !== 0)) windowSyncErrors.delete(id);
    }
    if (name === 'login') {
      loginSeen = true;
    } else if (name === 'map_chunk') {
      mapChunkCount += 1;
    } else if (name === 'chunk_batch_finished') {
      chunkBatchFinishedCount += 1;
      checkWrapper();
    } else if (name === 'keep_alive') {
      keepAliveCount += 1;
    } else if (name === 'custom_payload') {
      const payload = isRecord(data) ? data : {};
      const ch = typeof payload['channel'] === 'string' && payload['channel'] !== '' ? payload['channel'] : 'unknown';
      const rawData = payload['data'];
      const len = Buffer.isBuffer(rawData)
        ? rawData.length
        : isRecord(rawData) && typeof rawData['byteLength'] === 'number'
          ? rawData['byteLength']
          : 0;
      const cur = customPayloads.get(ch) ?? { count: 0, bytes: 0 };
      cur.count += 1;
      cur.bytes += len;
      customPayloads.set(ch, cur);
      checkWrapper();
    }
  };

  const attachParser = (): void => {
    if (disposed || client.state !== 'play') return;
    const parser = client.deserializer;
    if (!parser || typeof parser.parsePacketBuffer !== 'function' || wrappedParsers.has(parser)) return;
    const original = parser.parsePacketBuffer;
    const wrapped = function (this: unknown, buf: unknown): unknown {
      try {
        return original.call(this, buf);
      } catch (err: unknown) {
        totalParseErrors += 1;
        if (parseErrors.length >= MAX_RECORDED_PARSE_ERRORS) parseErrors.shift();
        const firstByte = Buffer.isBuffer(buf) && buf.length > 0 ? buf[0] : undefined;
        const packetId = firstByte !== undefined ? `0x${firstByte.toString(16)}` : null;
        const record: ParseErrorRecord = {
          at: new Date().toISOString(),
          packetId,
          length: Buffer.isBuffer(buf) ? buf.length : null,
          error: errorMessage(err).slice(0, 240),
          head: Buffer.isBuffer(buf) ? buf.subarray(0, 24).toString('hex') : null,
        };
        parseErrors.push(record);
        // The protocol 767 packet id and container id are both one byte.
        // Do not infer a window id from a different protocol's header.
        if ((client.version === '1.21' || client.version === '1.21.1')
          && (firstByte === 0x13 || firstByte === 0x15) && Buffer.isBuffer(buf)) {
          const id = buf[1];
          if (id !== undefined && id !== 255) windowSyncErrors.set(id === 254 ? 0 : id, record);
        }
        throw err;
      }
    };
    wrappedParsers.set(parser, { original, wrapped });
    parser.parsePacketBuffer = wrapped;
  };

  const onState = (): void => {
    attachParser();
  };

  const summary = (): ProtocolDiagnosticsSummary => {
    const topChannels = [...customPayloads.entries()]
      .filter(([ch]): boolean => !IGNORED_BUILTIN_CHANNELS.has(ch))
      .map(([channel, s]) => ({ channel, packets: s.count, bytes: s.bytes }))
      .sort((a, b): number => b.bytes - a.bytes || b.packets - a.packets)
      .slice(0, 5);
    return {
      mapChunks: mapChunkCount,
      chunkBatchFinished: chunkBatchFinishedCount,
      keepAlives: keepAliveCount,
      totalParseErrors,
      recentParseErrors: parseErrors.slice(-5),
      topCustomPayloads: topChannels,
      transportWrapperSuspected: suspectedWrapper(),
    };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    client.off?.('packet', onPacket);
    client.off?.('state', onState);
    client.off?.('end', dispose);
    for (const [parser, { original, wrapped }] of wrappedParsers) {
      if (parser.parsePacketBuffer === wrapped) parser.parsePacketBuffer = original;
    }
    wrappedParsers.clear();
  };

  client.on('packet', onPacket);
  client.on('state', onState);
  client.once?.('end', dispose);
  attachParser();

  return {
    windowSyncError: (windowId) => windowSyncErrors.get(windowId),
    recordParseError(err: unknown): void {
      totalParseErrors += 1;
      if (parseErrors.length >= MAX_RECORDED_PARSE_ERRORS) parseErrors.shift();
      parseErrors.push({
        at: new Date().toISOString(),
        packetId: null,
        length: null,
        error: errorMessage(err).slice(0, 240),
        head: null,
      });
    },
    get transportWrapperSuspected(): TransportWrapperSuspect | null {
      return suspectedWrapper();
    },
    summary,
    dispose,
  };
}

export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 30000;
export const MIN_KEEP_ALIVE_TIMEOUT_MS = 1000;
export const MAX_KEEP_ALIVE_TIMEOUT_MS = 600000;
export const MAX_AUTO_KEEP_ALIVE_TIMEOUT_MS = 300000;

export function normalizeKeepAliveTimeoutMs(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') {
    throw new RangeError(
      `keepAliveTimeoutMs must be 0 (disable) or an integer in ${MIN_KEEP_ALIVE_TIMEOUT_MS}..${MAX_KEEP_ALIVE_TIMEOUT_MS} ms`,
    );
  }
  const n = Number(value);
  if (!Number.isInteger(n) || (n !== 0 && (n < MIN_KEEP_ALIVE_TIMEOUT_MS || n > MAX_KEEP_ALIVE_TIMEOUT_MS))) {
    throw new RangeError(
      `keepAliveTimeoutMs must be 0 (disable) or an integer in ${MIN_KEEP_ALIVE_TIMEOUT_MS}..${MAX_KEEP_ALIVE_TIMEOUT_MS} ms`,
    );
  }
  return n;
}

export function installKeepAliveWatchdog(
  clientValue: unknown,
  options: KeepAliveWatchdogOptions = {},
): KeepAliveWatchdogHandle | null {
  if (!isRecord(clientValue)) return null;
  const client = clientValue as unknown as ClientLike;
  if (typeof client.on !== 'function') return null;

  const baseTimeoutMs = options.baseTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  const maxAutoTimeoutMs = options.maxAutoTimeoutMs ?? MAX_AUTO_KEEP_ALIVE_TIMEOUT_MS;
  const now = options.now ?? ((): number => Date.now());
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((t: unknown): void => {
    clearTimeout(t as ReturnType<typeof setTimeout>);
  });
  const onAdapted = options.onAdapted ?? null;

  const configured = normalizeKeepAliveTimeoutMs(options.timeoutMs);
  const autoAdapt = configured === null;
  const initialTimeoutMs = autoAdapt ? Math.max(MIN_KEEP_ALIVE_TIMEOUT_MS, baseTimeoutMs) : configured;
  const cap = Math.max(initialTimeoutMs, maxAutoTimeoutMs);
  let effectiveTimeoutMs = initialTimeoutMs;
  let timer: unknown = null;
  let disposed = false;
  let adapted = false;
  let playEnteredAt: number | null = client.state === 'play' ? now() : null;
  let lastPlayKeepAliveAt: number | null = null;
  let observedIntervalMs: number | null = null;

  const stopTimer = (): void => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const armTimer = (): void => {
    stopTimer();
    if (disposed || effectiveTimeoutMs === 0) return;
    const waitMs = effectiveTimeoutMs;
    timer = setTimer((): void => {
      timer = null;
      if (disposed || Boolean(client.ended)) return;
      client.emit?.('error', new Error(`client timed out after ${waitMs} milliseconds`));
      client.end?.('keepAliveError');
    }, waitMs);
  };

  const maybeAdapt = (intervalMs: number, reason: string): void => {
    if (!autoAdapt || !Number.isFinite(intervalMs) || intervalMs <= 0) return;
    if (observedIntervalMs === null || intervalMs > observedIntervalMs) {
      observedIntervalMs = intervalMs;
    }
    if (intervalMs <= baseTimeoutMs * 0.75) return;
    const candidate = Math.min(cap, Math.max(effectiveTimeoutMs, Math.ceil(intervalMs * 1.5 + 15000)));
    if (candidate <= effectiveTimeoutMs) return;
    const previousMs = effectiveTimeoutMs;
    effectiveTimeoutMs = candidate;
    adapted = true;
    try {
      onAdapted?.({ previousMs, nextMs: candidate, intervalMs, reason });
    } catch {
      /* callbacks must never disrupt keep_alive handling */
    }
  };

  const onState = (newState: unknown): void => {
    const st = newState ?? client.state;
    if (st === 'play' && playEnteredAt === null) {
      playEnteredAt = now();
    }
  };

  const onLogin = (): void => {
    if (client.state === 'play' && playEnteredAt === null) {
      playEnteredAt = now();
    }
  };

  const onKeepAlive = (packet: unknown): void => {
    if (disposed) return;
    const ts = now();
    if (client.state === 'play') {
      if (lastPlayKeepAliveAt === null) {
        if (playEnteredAt !== null) maybeAdapt(ts - playEnteredAt, 'initial_play_interval');
      } else {
        maybeAdapt(ts - lastPlayKeepAliveAt, 'play_interval');
      }
      lastPlayKeepAliveAt = ts;
    }
    armTimer();
    if (!client.ended && typeof client.write === 'function') {
      const keepAliveId = isRecord(packet) ? packet['keepAliveId'] : undefined;
      client.write('keep_alive', { keepAliveId });
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    client.off?.('state', onState);
    client.off?.('login', onLogin);
    client.off?.('keep_alive', onKeepAlive);
    client.off?.('end', dispose);
  };

  client.on('state', onState);
  client.on('login', onLogin);
  client.on('keep_alive', onKeepAlive);
  client.once?.('end', dispose);

  return {
    summary(): KeepAliveWatchdogSummary {
      return {
        mode: autoAdapt ? 'auto' : configured === 0 ? 'disabled' : 'fixed',
        configuredTimeoutMs: configured,
        effectiveTimeoutMs,
        adapted,
        observedIntervalMs,
      };
    },
    dispose,
  };
}

interface CraftingWindowLike {
  type?: string;
  slots?: unknown[];
  emit?: (event: string, ...args: unknown[]) => boolean;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  listenerCount?: (event: string) => number;
}

interface CraftingFixClientLike {
  write?: (name: string, data?: unknown) => unknown;
}

interface CraftingFixBotLike {
  _client?: CraftingFixClientLike;
  inventory?: CraftingWindowLike;
  currentWindow?: CraftingWindowLike | null;
  clickWindow?: (slot: number, mouseButton: number, mode: number) => Promise<void>;
  _mcAgentCraftingSlotFixInstalled?: boolean;
}

/**
 * Prevents Mineflayer 4.39.1's `clickWindow` and internal `bot.craft` closure
 * from deadlocking for 20s when a modded 1.21.1 server (NeoForge / ModernFix /
 * FastSuite) skips sending a redundant `set_slot(0, empty)` packet after a
 * crafting-grid click.
 */
export function installCraftingSlotTimeoutFix(
  botInput: unknown,
  options: { readonly inputTimeoutMs?: number; readonly outputTimeoutMs?: number } = {},
): boolean {
  if (!isRecord(botInput)) return false;
  const bot = botInput as unknown as CraftingFixBotLike;
  if (bot._mcAgentCraftingSlotFixInstalled === true) return true;
  const originalClick = bot.clickWindow;
  const client = bot._client;
  const originalWrite = client?.write;
  if (typeof originalClick !== 'function' && typeof originalWrite !== 'function') return false;
  const inputTimeoutMs = typeof options.inputTimeoutMs === 'number' && options.inputTimeoutMs > 0
    ? Math.floor(options.inputTimeoutMs)
    : 350;
  const outputTimeoutMs = typeof options.outputTimeoutMs === 'number' && options.outputTimeoutMs > 0
    ? Math.floor(options.outputTimeoutMs)
    : 800;

  const armFallback = (slot: number, windowId?: number): (() => void) => {
    const win = windowId === 0
      ? bot.inventory
      : (bot.currentWindow ?? bot.inventory);
    const isInvCraft = win?.type === 'minecraft:inventory' && slot >= 0 && slot <= 4;
    const isTableCraft = win?.type === 'minecraft:crafting' && slot >= 0 && slot <= 9;
    if ((!isInvCraft && !isTableCraft) || typeof win.emit !== 'function') {
      return (): void => undefined;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clear = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      win.off?.('updateSlot:0', clear);
    };
    const delayMs = slot === 0 ? outputTimeoutMs : inputTimeoutMs;
    win.once?.('updateSlot:0', clear);
    timer = setTimeout((): void => {
      timer = null;
      win.off?.('updateSlot:0', clear);
      if ((win.listenerCount?.('updateSlot:0') ?? 0) > 0) {
        const current0 = Array.isArray(win.slots) ? win.slots[0] ?? null : null;
        win.emit?.('updateSlot:0', current0, current0);
      }
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    return clear;
  };

  if (typeof originalClick === 'function') {
    bot.clickWindow = async function patchedClickWindow(
      slot: number,
      mouseButton: number,
      mode: number,
    ): Promise<void> {
      const clear = armFallback(slot);
      try {
        await originalClick.call(this, slot, mouseButton, mode);
      } finally {
        clear();
      }
    };
  }

  if (client && typeof originalWrite === 'function') {
    const activeWriteClears = new Map<string, () => void>();
    client.write = function patchedClientWrite(name: string, data?: unknown): unknown {
      let key: string | null = null;
      let clear: (() => void) | null = null;
      if (name === 'window_click' && isRecord(data)) {
        const slot = data['slot'];
        const windowId = data['windowId'];
        if (typeof slot === 'number' && Number.isInteger(slot)) {
          const normalizedWindowId = typeof windowId === 'number' ? windowId : -1;
          key = `${String(normalizedWindowId)}:${String(slot)}`;
          activeWriteClears.get(key)?.();
          clear = armFallback(slot, typeof windowId === 'number' ? windowId : undefined);
          activeWriteClears.set(key, clear);
        }
      }
      try {
        return originalWrite.call(this, name, data);
      } catch (error: unknown) {
        if (key !== null) activeWriteClears.delete(key);
        clear?.();
        throw error;
      }
    };
  }

  bot._mcAgentCraftingSlotFixInstalled = true;
  return true;
}

interface VehicleEntityLike {
  id: number;
  vehicle?: VehicleEntityLike | null;
  passengers?: VehicleEntityLike[];
}

interface VehicleFixClientLike {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

interface VehicleFixBotLike {
  _client?: VehicleFixClientLike;
  entity?: VehicleEntityLike | null;
  entities?: Record<string, VehicleEntityLike | undefined>;
  vehicle?: VehicleEntityLike | null;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  emit?: (event: string, ...args: unknown[]) => boolean;
  _mcAgentVehicleReconcileInstalled?: boolean;
}

/**
 * Reconciles stale `bot.vehicle` and entity passenger links in Mineflayer 4.39.1.
 *
 * Upstream Mineflayer's `set_passengers` handler only updates `bot.vehicle` when
 * `bot.entity.id` appears in the incoming passenger list; when a vehicle sends a
 * replacement list omitting the bot (e.g. dismount or being released by another
 * player), `bot.vehicle` remains stale. Upstream also subscribes to `entityGone`
 * on `bot._client` instead of `bot`, so despawned vehicles are never cleared.
 */
export function installVehiclePassengerReconcileFix(botInput: unknown): boolean {
  if (!isRecord(botInput)) return false;
  const bot = botInput as unknown as VehicleFixBotLike;
  if (bot._mcAgentVehicleReconcileInstalled === true) return true;
  const client = bot._client;
  if (!client || typeof client.on !== 'function') return false;

  const detachPassengerFromVehicle = (
    vehicle: VehicleEntityLike | null | undefined,
    passengerId: number,
  ): void => {
    if (!vehicle || !Array.isArray(vehicle.passengers)) return;
    for (let i = vehicle.passengers.length - 1; i >= 0; i -= 1) {
      if (vehicle.passengers[i]?.id === passengerId) {
        vehicle.passengers.splice(i, 1);
      }
    }
  };

  const clearBotVehicle = (expectedVehicleId?: number): void => {
    const currentVehicle = bot.vehicle;
    const botEntity = bot.entity ?? null;
    if (currentVehicle && (expectedVehicleId === undefined || currentVehicle.id === expectedVehicleId)) {
      bot.vehicle = null;
      if (botEntity) {
        detachPassengerFromVehicle(currentVehicle, botEntity.id);
        if (botEntity.vehicle === currentVehicle || botEntity.vehicle?.id === currentVehicle.id) {
          botEntity.vehicle = null;
        }
      }
      bot.emit?.('dismount', currentVehicle);
      return;
    }
    if (
      botEntity?.vehicle
      && (expectedVehicleId === undefined || botEntity.vehicle.id === expectedVehicleId)
    ) {
      detachPassengerFromVehicle(botEntity.vehicle, botEntity.id);
      botEntity.vehicle = null;
    }
  };

  const onSetPassengers = (packet: unknown): void => {
    if (!isRecord(packet)) return;
    const entityId = packet['entityId'];
    const rawPassengers = packet['passengers'];
    if (typeof entityId !== 'number' || !Array.isArray(rawPassengers)) return;

    const passengerIds = new Set<number>();
    for (const id of rawPassengers) {
      if (typeof id === 'number') passengerIds.add(id);
    }

    const vehicle: VehicleEntityLike | null = entityId === -1
      ? null
      : (bot.entities?.[String(entityId)] ?? (bot.vehicle?.id === entityId ? bot.vehicle : null));

    if (vehicle && Array.isArray(vehicle.passengers)) {
      const seen = new Set<number>();
      for (let i = vehicle.passengers.length - 1; i >= 0; i -= 1) {
        const passenger: VehicleEntityLike | undefined = vehicle.passengers[i];
        if (!passenger || !passengerIds.has(passenger.id) || seen.has(passenger.id)) {
          vehicle.passengers.splice(i, 1);
          if (passenger && !passengerIds.has(passenger.id)) {
            if (passenger.vehicle === vehicle || passenger.vehicle?.id === entityId) {
              passenger.vehicle = null;
            }
          }
        } else {
          seen.add(passenger.id);
        }
      }
    }

    if (bot.entities && entityId !== -1) {
      for (const ent of Object.values(bot.entities)) {
        if (!ent || passengerIds.has(ent.id)) continue;
        if (ent.vehicle?.id === entityId) {
          ent.vehicle = null;
        }
      }
    }

    const botId = bot.entity?.id;
    if (typeof botId === 'number' && !passengerIds.has(botId)) {
      clearBotVehicle(entityId);
    }
  };

  const onEntityGone = (entityInput: unknown): void => {
    if (!isRecord(entityInput)) return;
    const entity = entityInput as unknown as VehicleEntityLike;
    if (typeof entity.id !== 'number') return;
    if (Array.isArray(entity.passengers)) {
      for (const passenger of entity.passengers) {
        if (passenger.vehicle === entity || passenger.vehicle?.id === entity.id) {
          passenger.vehicle = null;
        }
      }
      entity.passengers.length = 0;
    }
    if (entity.vehicle) {
      detachPassengerFromVehicle(entity.vehicle, entity.id);
      entity.vehicle = null;
    }
    clearBotVehicle(entity.id);
  };

  const onResetLifecycle = (): void => {
    clearBotVehicle();
  };

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    client.off?.('set_passengers', onSetPassengers);
    client.off?.('end', dispose);
    bot.off?.('entityGone', onEntityGone);
    bot.off?.('death', onResetLifecycle);
    bot.off?.('respawn', onResetLifecycle);
    bot.off?.('end', dispose);
  };

  client.on('set_passengers', onSetPassengers);
  bot.on?.('entityGone', onEntityGone);
  bot.on?.('death', onResetLifecycle);
  bot.on?.('respawn', onResetLifecycle);
  client.once?.('end', dispose);
  bot.once?.('end', dispose);

  bot._mcAgentVehicleReconcileInstalled = true;
  return true;
}
