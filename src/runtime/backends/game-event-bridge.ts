/**
 * Bridges raw game backend events (Mineflayer EventEmitter `gameEvent` /
 * `disconnected`, or HeadlessMC client-bridge polling) into normalized
 * `{ type, at, data }` envelopes for the companion/chat layer and reflex/idle
 * event intake.
 *
 * The bridge never imports legacy code: raw backends are accessed through
 * narrow structural guards and every listener/poller is removed on stop().
 */
import type { ClockPort, LoggerPort } from '../../ports/platform.ts';

export interface GameEventEnvelope {
  readonly type: string;
  readonly at: string;
  readonly data?: unknown;
}

export interface GameEventBridgePollScheduler {
  every(intervalMs: number, callback: () => void): () => void;
}

export interface GameEventBridgeOptions {
  readonly backend: unknown;
  readonly clock: ClockPort;
  readonly logger?: LoggerPort;
  readonly onEvent?: (event: GameEventEnvelope) => void | Promise<void>;
  readonly onDisconnected?: (info: unknown) => void | Promise<void>;
  readonly scheduler?: GameEventBridgePollScheduler;
  /** Poll the HeadlessMC client bridge for chat/health transitions. Default true when available. */
  readonly enablePolling?: boolean;
  readonly pollIntervalMs?: number;
}

export interface GameEventBridgeStats {
  readonly events: number;
  readonly errors: number;
  readonly lastEventAt: number | null;
  readonly polled: number;
}

export interface GameEventBridge {
  start(): boolean;
  stop(): void;
  dispose(): void;
  isRunning(): boolean;
  stats(): GameEventBridgeStats;
}

type Listener = (...args: unknown[]) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFunction(value: unknown): ((...args: unknown[]) => unknown) | null {
  return typeof value === 'function' ? (value as (...args: unknown[]) => unknown) : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function defaultPollScheduler(): GameEventBridgePollScheduler {
  return {
    every: (intervalMs: number, callback: () => void): (() => void) => {
      const timer = setInterval(callback, intervalMs);
      timer.unref();
      return (): void => {
        clearInterval(timer);
      };
    },
  };
}

export function createGameEventBridge(options: GameEventBridgeOptions): GameEventBridge {
  const raw = isRecord(options.backend) ? options.backend : null;
  const logger = options.logger;
  const pollIntervalMs = Math.max(250, Math.trunc(options.pollIntervalMs ?? 1500));
  let running = false;
  let disposed = false;
  let attachedOn = false;
  let cancelPoll: (() => void) | null = null;
  let events = 0;
  let errors = 0;
  let lastEventAt: number | null = null;
  let polled = 0;
  let polling = false;
  let lastChatAt: string | null = null;
  let seenAtLastTime = 0;
  let previousHealth: number | null = null;
  let dead = false;
  let lowHealth = false;

  const onGameEventListener: Listener = (payload: unknown): void => {
    if (!isRecord(payload) || typeof payload['type'] !== 'string') return;
    const type = payload['type'];
    if (type === 'chat') {
      // Chat echoes are filtered later by the companion router using bot username/outgoing text.
    }
    dispatch({ type, at: options.clock.nowIso(), data: payload['data'] });
  };
  const onDisconnectedListener: Listener = (info: unknown): void => {
    dispatch({ type: 'disconnected', at: options.clock.nowIso(), data: info });
    if (options.onDisconnected !== undefined) {
      void Promise.resolve()
        .then(() => options.onDisconnected?.(info))
        .catch((error: unknown) => {
          errors += 1;
          logger?.warn('game-event bridge: onDisconnected failed', { error: errorText(error) });
        });
    }
  };

  function dispatch(event: GameEventEnvelope): void {
    events += 1;
    lastEventAt = options.clock.nowMs();
    if (options.onEvent === undefined) return;
    try {
      const result = options.onEvent(event);
      if (result !== undefined && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch((error: unknown) => {
          errors += 1;
          logger?.warn('game-event bridge: onEvent failed', { type: event.type, error: errorText(error) });
        });
      }
    } catch (error: unknown) {
      errors += 1;
      logger?.warn('game-event bridge: onEvent threw', { type: event.type, error: errorText(error) });
    }
  }

  function attachEmitter(): boolean {
    if (raw === null) return false;
    const on = asFunction(raw['on']);
    if (on === null) return false;
    on.call(raw, 'gameEvent', onGameEventListener);
    on.call(raw, 'disconnected', onDisconnectedListener);
    attachedOn = true;
    return true;
  }

  function detachEmitter(): void {
    if (!attachedOn || raw === null) return;
    attachedOn = false;
    const off = asFunction(raw['off']) ?? asFunction(raw['removeListener']);
    if (off === null) return;
    try {
      off.call(raw, 'gameEvent', onGameEventListener);
      off.call(raw, 'disconnected', onDisconnectedListener);
    } catch (error: unknown) {
      logger?.debug('game-event bridge: detach failed', { error: errorText(error) });
    }
  }

  function headlessBridge(): Record<string, unknown> | null {
    if (raw === null) return null;
    const bridge = raw['bridge'];
    return isRecord(bridge) ? bridge : null;
  }

  async function pollOnce(): Promise<void> {
    if (polling || !running) return;
    const bridge = headlessBridge();
    if (bridge === null) return;
    const chatFn = asFunction(bridge['chat']);
    const stateFn = asFunction(bridge['state']);
    if (chatFn === null && stateFn === null) return;
    polling = true;
    polled += 1;
    try {
      const [chatResult, stateResult] = await Promise.all([
        chatFn !== null ? Promise.resolve(chatFn.call(bridge, { lines: 50 })).catch((): unknown => null) : Promise.resolve(null),
        stateFn !== null ? Promise.resolve(stateFn.call(bridge, {})).catch((): unknown => null) : Promise.resolve(null),
      ]);
      const stillActive = (): boolean => running && !disposed;
      if (!stillActive()) return;
      if (isRecord(stateResult)) {
        const inWorld = stateResult['inWorld'];
        const isDead = stateResult['dead'] === true;
        const health = finiteNumber(stateResult['health']);
        if (inWorld === false && !isDead && (previousHealth !== null || dead)) {
          dispatch({ type: 'disconnected', at: options.clock.nowIso(), data: { reason: 'HeadlessMC left the world' } });
          previousHealth = null;
          dead = false;
          return;
        }
        if (inWorld === true) {
          if (!dead && !isDead && previousHealth !== null && health !== null && health > 0 && health < previousHealth) {
            dispatch({
              type: 'under_attack',
              at: options.clock.nowIso(),
              data: {
                damage: previousHealth - health,
                health,
                food: stateResult['food'],
                position: stateResult['position'],
                attacker: stateResult['lastDamageSource'] ?? null,
              },
            });
          }
          previousHealth = isDead ? null : health;
          if (isDead && !dead) {
            dispatch({
              type: 'death',
              at: options.clock.nowIso(),
              data: {
                position: stateResult['position'],
                lastDeath: stateResult['lastDeath'] ?? null,
                lastDamage: stateResult['lastDamage'] ?? null,
              },
            });
          }
          if (!isDead && dead) dispatch({ type: 'respawn', at: options.clock.nowIso(), data: { position: stateResult['position'] } });
          dead = isDead;
          const low = health !== null && health > 0 && health <= 10;
          if (low && !lowHealth) dispatch({ type: 'health_low', at: options.clock.nowIso(), data: { health, food: stateResult['food'] } });
          lowHealth = low;
        }
      }
      if (isRecord(chatResult) && Array.isArray(chatResult['chatLog'])) {
        const isBaseline = lastChatAt === null;
        let skip = seenAtLastTime;
        for (const entry of chatResult['chatLog'] as unknown[]) {
          if (!isRecord(entry)) continue;
          const at = typeof entry['at'] === 'string' ? entry['at'] : null;
          if (at === null) continue;
          if (lastChatAt !== null && at < lastChatAt) continue;
          if (lastChatAt !== null && at === lastChatAt && skip > 0) {
            skip -= 1;
            continue;
          }
          if (at !== lastChatAt) {
            lastChatAt = at;
            seenAtLastTime = 0;
            skip = 0;
          }
          seenAtLastTime += 1;
          if (!isBaseline) dispatch({ type: 'chat', at: options.clock.nowIso(), data: entry });
        }
      }
    } catch (error: unknown) {
      errors += 1;
      logger?.debug('game-event bridge: poll failed', { error: errorText(error) });
    } finally {
      polling = false;
    }
  }

  function startPolling(): boolean {
    if (options.enablePolling === false) return false;
    if (cancelPoll !== null) return true;
    const bridge = headlessBridge();
    if (bridge === null) return false;
    const hasChat = asFunction(bridge['chat']) !== null;
    const hasState = asFunction(bridge['state']) !== null;
    if (!hasChat && !hasState) return false;
    const scheduler = options.scheduler ?? defaultPollScheduler();
    cancelPoll = scheduler.every(pollIntervalMs, (): void => {
      void pollOnce();
    });
    return true;
  }

  function stopPolling(): void {
    const cancel = cancelPoll;
    cancelPoll = null;
    if (cancel === null) return;
    try {
      cancel();
    } catch (error: unknown) {
      logger?.debug('game-event bridge: poll cancel failed', { error: errorText(error) });
    }
  }

  function start(): boolean {
    if (disposed) return false;
    if (running) return true;
    running = true;
    const attached = attachEmitter();
    const pollingStarted = startPolling();
    return attached || pollingStarted;
  }

  function stop(): void {
    running = false;
    detachEmitter();
    stopPolling();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stop();
  }

  return {
    start,
    stop,
    dispose,
    isRunning: (): boolean => running && !disposed,
    stats: (): GameEventBridgeStats => ({ events, errors, lastEventAt, polled }),
  };
}
