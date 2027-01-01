/**
 * Default session backend connector built on the new session runtime modules
 * (config / probe / router / adapters / cache / backend-registry).
 *
 * Legacy backend class construction is injected by `src/app/session-manager.ts`
 * through the transition factories; this module has no legacy imports.
 */
import type { EnvPort, LoggerPort } from '../../ports/index.ts';
import { AgentError, CODES, toAgentError } from '../../shared/errors.ts';
import { AdapterRegistry, genericMarkerAdapter, type AdapterMatchContext } from './adapters.ts';
import { createDefaultBackendRegistry } from './backend-registry.ts';
import { ServerCache } from './cache.ts';
import { loadConfig, serverConfigFor } from './config.ts';
import { buildIdentity } from './identity.ts';
import { probeServer } from './probe.ts';
import { decideMode } from './router.ts';
import {
  normalizeConnectRequest,
  parseOwner,
} from './request.ts';
import {
  asRecord,
  booleanField,
  errorMessage,
  isObjectLike,
  isRecord,
  numberField,
  readProp,
  stringField,
  type ConnectedBackend,
  type ConnectRequest,
  type SessionOwnerRef,
  type UnknownRecord,
} from './types.ts';

/* -------------------------------------------------------------------------- */
/* Injectable seams (kept for compatibility with existing SessionManager tests) */
/* -------------------------------------------------------------------------- */

export interface LegacyAdapterRegistryLike {
  get?(id: string): unknown;
  pickForProbe?(ctx: UnknownRecord): unknown;
}

export interface LegacyBackendRegistryLike {
  connect(backend: unknown, context: UnknownRecord): Promise<unknown>;
}

export interface LegacyServerCacheLike {
  get(
    host: string,
    port: number,
    options?: { readonly ttlMs?: number; readonly now?: number; readonly ignoreExpiry?: boolean },
  ): unknown;
  set(
    host: string,
    port: number,
    options: { readonly probe: unknown; readonly decision: unknown; readonly source?: string; readonly ttlMs?: number },
  ): unknown;
  invalidate(host: string, port: number): boolean;
}

export interface LegacyProbeOptions {
  readonly host: string;
  readonly port: number;
  readonly version?: string;
  readonly timeoutMs?: number;
  readonly loginProbe?: boolean;
  readonly probeTimeoutMs?: number;
  readonly username?: string;
  readonly logger?: LoggerPort;
  readonly adapterForProbe?: (ctx: UnknownRecord) => unknown;
}

export interface LegacyDecideOptions {
  readonly probe: unknown;
  readonly registry: unknown;
  readonly requestedMode?: string;
  readonly config?: unknown;
  readonly auth?: string;
}

export interface LegacyMineflayerBackendOptions {
  readonly config: unknown;
  readonly logger: LoggerPort;
  readonly mode: string;
  readonly adapter: unknown;
  readonly decision: unknown;
}

export interface LegacyHeadlessMcBackendOptions {
  readonly config: unknown;
  readonly logger: LoggerPort;
  readonly decision: unknown;
  readonly serverConfig: UnknownRecord;
}

export interface LegacyRoutingOverrides {
  readonly loadConfig?: (overrides?: UnknownRecord) => unknown;
  readonly serverConfigFor?: (config: unknown, host: string, port: number) => unknown;
  readonly probeServer?: (options: LegacyProbeOptions) => Promise<unknown>;
  readonly decideMode?: (options: LegacyDecideOptions) => unknown;
  readonly createAdapterRegistry?: () => LegacyAdapterRegistryLike;
  readonly createBackendRegistry?: () => LegacyBackendRegistryLike;
  readonly createServerCache?: (
    file: string,
    options?: { readonly ttlMs?: number },
  ) => LegacyServerCacheLike;
  readonly createMineflayerBackend?: (options: LegacyMineflayerBackendOptions) => unknown;
  readonly createHeadlessMcBackend?: (options: LegacyHeadlessMcBackendOptions) => unknown;
  readonly genericMarkerAdapter?: (id: string) => unknown;
}

export interface ConnectBackendOptions {
  readonly config?: unknown;
  readonly configPath?: string;
  readonly env?: EnvPort;
  readonly logger?: LoggerPort;
  readonly legacy?: LegacyRoutingOverrides;
  readonly createMineflayerBackend?: (options: LegacyMineflayerBackendOptions) => unknown;
  readonly createHeadlessMcBackend?: (options: LegacyHeadlessMcBackendOptions) => unknown;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const DEFAULT_CONNECT_TIMEOUT_MS = 45_000;
const DEFAULT_SPAWN_WAIT_MS = 30_000;
const DEFAULT_PING_TIMEOUT_MS = 5000;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const fallbackLogger: LoggerPort = Object.freeze({
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
});

function safeLog(logger: LoggerPort | undefined, level: LogLevel, message: string, extra?: unknown): void {
  if (logger === undefined) return;
  try {
    logger[level](message, extra);
  } catch {
    // A logging sink must never break the session lifecycle.
  }
}

function decisionUsable(decision: UnknownRecord): boolean {
  return (
    stringField(decision, 'mode') !== undefined
    && stringField(decision, 'backend') !== undefined
    && !isRecord(decision['error'])
  );
}

function ownerFromConfigRecord(config: UnknownRecord): SessionOwnerRef | undefined {
  const companion = asRecord(config['companion']);
  const fromCompanion = parseOwner(companion['owner'], false);
  if (fromCompanion !== undefined) return fromCompanion;
  return parseOwner(config['owner'], false);
}

async function readBackendStateSafe(backend: unknown): Promise<UnknownRecord | null> {
  const stateFn = readProp(backend, 'state');
  if (typeof stateFn !== 'function') return null;
  try {
    const raw: unknown = (stateFn as unknown as (this: unknown) => unknown).call(backend);
    const value: unknown = await Promise.resolve(raw);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

async function disconnectBackendSafely(
  backend: unknown,
  payload: UnknownRecord,
  logger: LoggerPort | undefined,
): Promise<string | undefined> {
  const disconnectFn = readProp(backend, 'disconnect');
  if (typeof disconnectFn !== 'function') return undefined;
  try {
    await Promise.resolve(
      (disconnectFn as unknown as (this: unknown, options: UnknownRecord) => unknown).call(backend, payload),
    );
    return undefined;
  } catch (error: unknown) {
    const message = errorMessage(error);
    safeLog(logger, 'warn', 'session-manager: backend disconnect failed', { error: message });
    return message;
  }
}

async function cleanupFailedBackend(backend: unknown, logger: LoggerPort | undefined): Promise<void> {
  if (backend === null || backend === undefined) return;
  const cleanupFn = readProp(backend, 'cleanupFailedConnect');
  try {
    if (typeof cleanupFn === 'function') {
      await Promise.resolve((cleanupFn as unknown as (this: unknown) => unknown).call(backend));
      return;
    }
  } catch (error: unknown) {
    safeLog(logger, 'warn', 'session-manager: backend cleanupFailedConnect failed', {
      error: errorMessage(error),
    });
    return;
  }
  const message = await disconnectBackendSafely(backend, {}, logger);
  if (message !== undefined) {
    safeLog(logger, 'warn', 'session-manager: cleanup after failed connect did not finish cleanly', {
      error: message,
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Default connector                                                          */
/* -------------------------------------------------------------------------- */

export function createDefaultConnectBackend(
  options: ConnectBackendOptions,
): (request: ConnectRequest) => Promise<ConnectedBackend> {
  const legacy = options.legacy ?? {};
  const logger = options.logger;
  const loadConfigFn: (overrides?: UnknownRecord) => unknown = legacy.loadConfig ?? loadConfig;
  const serverConfigForFn: (config: unknown, host: string, port: number) => unknown = legacy.serverConfigFor
    ?? serverConfigFor;
  const probeServerFn: (options: LegacyProbeOptions) => Promise<unknown> = legacy.probeServer
    ?? (probeServer as unknown as (options: LegacyProbeOptions) => Promise<unknown>);
  const decideModeFn: (options: LegacyDecideOptions) => unknown = legacy.decideMode
    ?? (decideMode as unknown as (options: LegacyDecideOptions) => unknown);
  const createAdapterRegistryFn = legacy.createAdapterRegistry
    ?? ((): LegacyAdapterRegistryLike => new AdapterRegistry());
  const markerAdapterFn = legacy.genericMarkerAdapter ?? genericMarkerAdapter;
  const createMineflayerBackendFn = legacy.createMineflayerBackend ?? options.createMineflayerBackend;
  const createHeadlessMcBackendFn = legacy.createHeadlessMcBackend ?? options.createHeadlessMcBackend;
  const createBackendRegistryFn = legacy.createBackendRegistry
    ?? ((): LegacyBackendRegistryLike => createDefaultBackendRegistry({
      ...(createMineflayerBackendFn !== undefined
        ? { createMineflayerBackend: (backendOptions: Parameters<typeof createMineflayerBackendFn>[0]): unknown => createMineflayerBackendFn(backendOptions) }
        : {}),
      ...(createHeadlessMcBackendFn !== undefined
        ? { createHeadlessMcBackend: (backendOptions: Parameters<typeof createHeadlessMcBackendFn>[0]): unknown => createHeadlessMcBackendFn(backendOptions) }
        : {}),
    }));
  const createCacheFn = legacy.createServerCache
    ?? ((file: string, cacheOptions?: { readonly ttlMs?: number }): LegacyServerCacheLike => {
      const cache = cacheOptions !== undefined ? new ServerCache(file, cacheOptions) : new ServerCache(file);
      return cache;
    });

  let resolvedConfig: unknown;
  let configLoaded = false;
  const resolveConfig = (): unknown => {
    if (configLoaded) return resolvedConfig;
    if (options.config !== undefined) {
      resolvedConfig = options.config;
    } else {
      const override = options.configPath ?? options.env?.get('MC_AGENT_SERVERS_FILE');
      const trimmed = typeof override === 'string' ? override.trim() : '';
      try {
        resolvedConfig = loadConfigFn(trimmed !== '' ? { serversConfigFile: trimmed } : {});
      } catch (error: unknown) {
        throw toAgentError(error, CODES.INVALID_ARGS);
      }
    }
    configLoaded = true;
    return resolvedConfig;
  };

  let adapterRegistryHandle: LegacyAdapterRegistryLike | null = null;
  const resolveAdapterRegistry = (): LegacyAdapterRegistryLike => {
    adapterRegistryHandle ??= createAdapterRegistryFn();
    return adapterRegistryHandle;
  };
  let backendRegistryHandle: LegacyBackendRegistryLike | null = null;
  const resolveBackendRegistry = (): LegacyBackendRegistryLike => {
    backendRegistryHandle ??= createBackendRegistryFn();
    return backendRegistryHandle;
  };
  let cacheHandle: LegacyServerCacheLike | null | undefined;
  const resolveServerCache = (config: UnknownRecord): LegacyServerCacheLike | null => {
    if (cacheHandle !== undefined) return cacheHandle;
    const file = stringField(config, 'cacheFile');
    if (file === undefined) {
      cacheHandle = null;
      return null;
    }
    const ttlMs = numberField(config, 'cacheTtlMs');
    cacheHandle = createCacheFn(file, ttlMs !== undefined ? { ttlMs } : {});
    return cacheHandle;
  };

  const createBackendForDecision = (context: {
    readonly decision: UnknownRecord;
    readonly mode: string;
    readonly backendKind: string;
    readonly adapterId: string | undefined;
    readonly probe: unknown;
    readonly configValue: unknown;
    readonly config: UnknownRecord;
    readonly serverCfg: UnknownRecord;
    readonly adapterRegistry: LegacyAdapterRegistryLike;
    readonly backendLogger: LoggerPort;
  }): unknown => {
    const {
      backendKind, mode, adapterId, probe, configValue, config, serverCfg, adapterRegistry, backendLogger,
    } = context;
    let backend: unknown;
    if (backendKind === 'mineflayer') {
      let adapter: unknown = null;
      if (adapterId !== undefined) {
        const registered = typeof adapterRegistry.get === 'function' ? adapterRegistry.get(adapterId) : null;
        adapter = registered ?? markerAdapterFn(adapterId);
        const prepare = readProp(adapter, 'prepare');
        if (typeof prepare === 'function') {
          try {
            const prepared: unknown = (prepare as unknown as (this: unknown, ctx: UnknownRecord) => unknown).call(
              adapter,
              {
                classification: readProp(probe, 'classification'),
                ping: readProp(probe, 'ping'),
                probe,
              },
            );
            if (isRecord(prepared)) {
              adapter = { ...asRecord(adapter), ...prepared };
            }
          } catch (error: unknown) {
            safeLog(backendLogger, 'warn', 'session-manager: adapter prepare failed', {
              adapter: adapterId,
              error: errorMessage(error),
            });
          }
        }
      }
      if (createMineflayerBackendFn === undefined) {
        throw new AgentError(CODES.MODE_UNSUPPORTED, 'No Mineflayer backend factory configured for the session connector');
      }
      backend = createMineflayerBackendFn({
        config: configValue,
        logger: backendLogger,
        mode,
        adapter,
        decision: context.decision,
      });
    } else if (backendKind === 'headlessmc') {
      if (createHeadlessMcBackendFn === undefined) {
        throw new AgentError(CODES.MODE_UNSUPPORTED, 'No HeadlessMC backend factory configured for the session connector');
      }
      backend = createHeadlessMcBackendFn({
        config: configValue,
        logger: backendLogger,
        decision: context.decision,
        serverConfig: serverCfg,
      });
    } else {
      throw new AgentError(
        CODES.MODE_UNSUPPORTED,
        `Unsupported backend "${backendKind}" for mode "${mode}"`,
        { mode, backend: backendKind },
      );
    }

    // Modded registry snapshot/bridge port hint, mirroring the legacy routing layer.
    const registryOptions: UnknownRecord = {
      ...asRecord(serverCfg['moddedRegistry'] ?? config['moddedRegistry']),
    };
    const classification = asRecord(readProp(probe, 'classification'));
    const bridgePort = numberField(classification, 'bridgePort');
    const hasUrl = registryOptions['url'] !== undefined && registryOptions['url'] !== null;
    const hasPort = registryOptions['port'] !== undefined && registryOptions['port'] !== null;
    if (!hasUrl && !hasPort && bridgePort !== undefined && Number.isInteger(bridgePort) && bridgePort >= 1 && bridgePort <= 65_535) {
      registryOptions['port'] = bridgePort;
    }
    if (isObjectLike(backend)) {
      try {
        backend['registryOptions'] = registryOptions;
      } catch (error: unknown) {
        safeLog(backendLogger, 'warn', 'session-manager: cannot attach registry options to backend', {
          error: errorMessage(error),
        });
      }
    }
    return backend;
  };

  const connectDefault = async (rawRequest: ConnectRequest): Promise<ConnectedBackend> => {
    const request = normalizeConnectRequest(rawRequest);
    const configValue = resolveConfig();
    if (!isRecord(configValue)) throw new AgentError(CODES.INVALID_ARGS, 'Configuration must be an object');
    const config = configValue;
    const serverCfg = asRecord(serverConfigForFn(configValue, request.host, request.port));
    const defaults = asRecord(config['defaults']);
    const probeConfig = asRecord(config['probe']);
    const requestedMode = request.mode;
    const auth = request.auth ?? stringField(serverCfg, 'auth') ?? stringField(defaults, 'auth') ?? 'offline';
    if (auth !== 'offline' && auth !== 'microsoft') {
      throw new AgentError(CODES.INVALID_ARGS, 'auth must be offline or microsoft');
    }
    const username = request.username ?? stringField(serverCfg, 'username') ?? stringField(defaults, 'username') ?? 'AgentBot';
    const version = request.version ?? stringField(serverCfg, 'version') ?? stringField(defaults, 'version') ?? null;
    const loginProbe = request.loginProbe ?? booleanField(probeConfig, 'loginProbe') ?? true;
    const pingTimeoutMs = request.pingTimeoutMs ?? numberField(probeConfig, 'timeoutMs') ?? DEFAULT_PING_TIMEOUT_MS;
    const probeTimeoutMs = request.probeTimeoutMs ?? numberField(probeConfig, 'probeTimeoutMs') ?? DEFAULT_PROBE_TIMEOUT_MS;
    const timeoutMs = request.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const spawnWaitMs = request.spawnWaitMs ?? DEFAULT_SPAWN_WAIT_MS;
    const keepAliveTimeoutMs = request.keepAliveTimeoutMs !== undefined
      ? request.keepAliveTimeoutMs
      : (numberField(serverCfg, 'keepAliveTimeoutMs') ?? numberField(defaults, 'keepAliveTimeoutMs') ?? null);
    const owner = request.owner ?? ownerFromConfigRecord(config);
    const autoMode = request.modeKind === 'auto';
    const cache = autoMode && request.useCache !== false ? resolveServerCache(config) : null;
    const backendLogger: LoggerPort = logger ?? fallbackLogger;

    const decide = (probe: unknown): UnknownRecord => asRecord(decideModeFn({
      probe,
      registry: resolveAdapterRegistry(),
      requestedMode,
      config: configValue,
      auth,
    }));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let probe: unknown = null;
      let decision: UnknownRecord | null = null;
      let fromCache = false;

      if (cache !== null && request.forceProbe !== true) {
        try {
          const entry = asRecord(cache.get(request.host, request.port, {
            ignoreExpiry: request.ignoreCacheExpiry === true,
          }));
          const entryProbe = isRecord(entry['probe']) ? entry['probe'] : null;
          const clientVersion = entryProbe !== null && isRecord(entryProbe['clientVersion'])
            ? entryProbe['clientVersion']
            : null;
          const versionMatches = version !== null
            ? clientVersion?.['version'] === version
            : clientVersion?.['source'] !== 'requested';
          const fresh = Object.keys(entry).length > 0 && entry['expired'] !== true;
          if (fresh && versionMatches && entryProbe !== null && isRecord(entryProbe['loginProbe'])) {
            const cachedDecision = decide(entryProbe);
            if (decisionUsable(cachedDecision)) {
              probe = entryProbe;
              decision = { ...cachedDecision, fromCache: true, checkedAt: entry['checkedAt'] };
              fromCache = true;
            }
          }
        } catch (error: unknown) {
          safeLog(logger, 'debug', 'session-manager: cached route lookup failed; probing again', {
            error: errorMessage(error),
          });
        }
      }

      if (!fromCache) {
        const adapterRegistry = resolveAdapterRegistry();
        const probeOptions: LegacyProbeOptions = {
          host: request.host,
          port: request.port,
          ...(version !== null ? { version } : {}),
          timeoutMs: pingTimeoutMs,
          loginProbe,
          probeTimeoutMs,
          ...(auth !== 'microsoft' ? { username } : {}),
          ...(logger !== undefined ? { logger } : {}),
          adapterForProbe: (ctx: UnknownRecord): unknown =>
            typeof adapterRegistry.pickForProbe === 'function'
              ? adapterRegistry.pickForProbe.call(adapterRegistry, ctx as AdapterMatchContext)
              : null,
        };
        probe = await probeServerFn(probeOptions);
        const loginResult = asRecord(readProp(probe, 'loginProbe'));
        if (loginResult['transportClosed'] === false) {
          throw new AgentError(CODES.CONNECT_FAILED, 'Protocol probe transport did not close before the cleanup deadline', {
            probe,
          });
        }
        decision = decide(probe);
        const probeRecord = asRecord(probe);
        const classification = asRecord(probeRecord['classification']);
        safeLog(logger, 'info', `session-manager: probe ${request.host}:${request.port}`, {
          family: stringField(classification, 'family') ?? 'unreachable',
          login: stringField(asRecord(probeRecord['loginProbe']), 'outcome') ?? 'n/a',
          decision: stringField(decision, 'mode') ?? stringField(asRecord(decision['error']), 'code') ?? 'none',
        });
        if (autoMode && isRecord(probeRecord['loginProbe']) && decisionUsable(decision) && cache !== null) {
          try {
            cache.set(request.host, request.port, {
              probe,
              decision,
              source: attempt > 0 ? 'auto-reprobe' : 'auto',
            });
          } catch (error: unknown) {
            safeLog(logger, 'debug', 'session-manager: route cache write failed', {
              error: errorMessage(error),
            });
          }
        }
      }

      if (decision === null) throw new AgentError(CODES.CONNECT_FAILED, 'Routing produced no decision');
      const decisionError = decision['error'];
      if (isRecord(decisionError)) {
        const code = typeof decisionError['code'] === 'string' ? decisionError['code'] : CODES.CONNECT_FAILED;
        const message = typeof decisionError['message'] === 'string' ? decisionError['message'] : 'Routing failed';
        throw new AgentError(code, message, decisionError['details']);
      }
      const mode = stringField(decision, 'mode');
      const backendKind = stringField(decision, 'backend');
      if (mode === undefined || backendKind === undefined) {
        throw new AgentError(CODES.MODE_NOT_AVAILABLE, 'Routing produced no usable mode', {
          decision,
          host: request.host,
          port: request.port,
        });
      }
      const adapterId = stringField(decision, 'adapter');

      let backend: unknown = null;
      try {
        backend = createBackendForDecision({
          decision,
          mode,
          backendKind,
          adapterId,
          probe,
          configValue,
          config,
          serverCfg,
          adapterRegistry: resolveAdapterRegistry(),
          backendLogger,
        });

        const legacyRequest: UnknownRecord = {
          serverCfg,
          parsedMode: {
            kind: request.modeKind,
            raw: requestedMode,
            ...(request.adapter !== undefined ? { adapter: request.adapter } : {}),
          },
          requestedMode,
          username,
          version,
          auth,
          keepAliveTimeoutMs,
        };
        const legacyArgs: UnknownRecord = {
          ...(request.clientMods !== undefined ? { clientMods: [...request.clientMods] } : {}),
          timeoutMs,
          spawnWaitMs,
        };
        await resolveBackendRegistry().connect(backend, {
          target: { host: request.host, port: request.port },
          req: legacyRequest,
          probe,
          args: legacyArgs,
          decision,
        });

        const state = await readBackendStateSafe(backend) ?? {};
        if (state['inWorld'] === false || readProp(backend, 'connected') === false) {
          throw new AgentError(
            CODES.CONNECT_FAILED,
            'Connection ended before the player entered the world',
            { host: request.host, port: request.port },
          );
        }

        const identity = buildIdentity(request, undefined, backend, state);
        const actualUsername = stringField(state, 'username')
          ?? stringField(state, 'playerName')
          ?? stringField(asRecord(readProp(backend, 'bot')), 'username')
          ?? username;
        const resolvedVersion = stringField(asRecord(backend), 'version')
          ?? stringField(state, 'clientVersion')
          ?? version
          ?? undefined;
        return {
          backend,
          identity,
          ...(owner !== undefined ? { owner } : {}),
          username: actualUsername,
          requestedUsername: username,
          mode,
          backendKind,
          auth,
          ...(resolvedVersion !== undefined ? { version: resolvedVersion } : {}),
          ...(probe !== null ? { probe } : {}),
          decision,
          fromCache,
        };
      } catch (error: unknown) {
        await cleanupFailedBackend(backend, logger);
        if (attempt === 0 && fromCache && cache !== null) {
          try {
            cache.invalidate(request.host, request.port);
          } catch (invalidateError: unknown) {
            safeLog(logger, 'debug', 'session-manager: route cache invalidation failed', {
              error: errorMessage(invalidateError),
            });
          }
          continue;
        }
        throw error;
      }
    }
    throw new AgentError(CODES.CONNECT_FAILED, 'Connection failed after refreshing the cached route');
  };

  return connectDefault;
}
