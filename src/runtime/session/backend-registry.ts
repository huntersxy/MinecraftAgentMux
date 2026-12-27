/**
 * Unified backend & connection provider registry for the session runtime.
 *
 * Centralizes backend traits, provider selection, connection readiness,
 * version resolution and process-model descriptions. Concrete backend class
 * construction is injected via factories so this module has no dependency on
 * legacy backend implementations.
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import { genericMarkerAdapter } from './adapters.ts';
import { isMineflayerSupported } from './probe.ts';
import {
  asRecord,
  firstTruthy,
  invokeMethod,
  isObjectLike,
  isRecord,
  readProp,
  safeWarn,
  stringField,
  toText,
  toTextOr,
  warningMessage,
  type LoggerLike,
  type UnknownRecord,
} from './types.ts';

export interface BackendTraits {
  readonly launchesGameClient: boolean;
  readonly dangerHealth: number;
  readonly requiresManualWorkstationMenu: boolean;
  readonly retryFoodUse: boolean;
  readonly pollsBridgeEvents: boolean;
  readonly [key: string]: unknown;
}

export const DEFAULT_BACKEND_TRAITS: BackendTraits = Object.freeze({
  launchesGameClient: false,
  dangerHealth: 6,
  requiresManualWorkstationMenu: false,
  retryFoodUse: false,
  pollsBridgeEvents: false,
});

const BUILTIN_TRAITS: Readonly<Record<string, BackendTraits>> = Object.freeze({
  mineflayer: Object.freeze({
    ...DEFAULT_BACKEND_TRAITS,
    launchesGameClient: false,
    dangerHealth: 6,
    requiresManualWorkstationMenu: false,
    retryFoodUse: false,
    pollsBridgeEvents: false,
  }),
  headlessmc: Object.freeze({
    ...DEFAULT_BACKEND_TRAITS,
    launchesGameClient: true,
    dangerHealth: 10,
    requiresManualWorkstationMenu: true,
    retryFoodUse: true,
    pollsBridgeEvents: true,
  }),
});

/** Declarative behavioral traits for any backend instance. */
export function getBackendTraits(backend: unknown): BackendTraits {
  if (!backend) return DEFAULT_BACKEND_TRAITS;
  const traits = readProp(backend, 'traits');
  if (traits && typeof traits === 'object') {
    return { ...DEFAULT_BACKEND_TRAITS, ...asRecord(traits) };
  }
  const name = readProp(backend, 'name');
  if (typeof name === 'string') return BUILTIN_TRAITS[name] ?? DEFAULT_BACKEND_TRAITS;
  return DEFAULT_BACKEND_TRAITS;
}

export interface BackendProvider {
  readonly traits?: UnknownRecord;
  readonly create: (ctx: UnknownRecord) => unknown;
  readonly connect: (ctx: UnknownRecord) => unknown;
  readonly isSessionReady?: (backend: unknown) => unknown;
  readonly resolveVersion?: (ctx: UnknownRecord) => unknown;
  readonly describeProcessModel?: (ctx: UnknownRecord) => unknown;
  readonly [key: string]: unknown;
}

export interface RegisteredBackendProvider {
  readonly [key: string]: unknown;
  readonly name: string;
  readonly traits: BackendTraits;
  readonly create: (ctx: UnknownRecord) => unknown;
  readonly connect: (ctx: UnknownRecord) => unknown;
  readonly isSessionReady?: (backend: unknown) => unknown;
  readonly resolveVersion?: (ctx: UnknownRecord) => unknown;
  readonly describeProcessModel?: (ctx: UnknownRecord) => unknown;
}

export interface MineflayerBackendCreateOptions {
  readonly config: unknown;
  readonly logger: LoggerLike;
  readonly mode: string;
  readonly adapter: unknown;
  readonly decision: unknown;
}

export interface HeadlessMcBackendCreateOptions {
  readonly config: unknown;
  readonly logger: LoggerLike;
  readonly decision: unknown;
  readonly serverConfig: UnknownRecord;
}

export interface DefaultBackendFactories {
  readonly createMineflayerBackend?: (options: MineflayerBackendCreateOptions) => unknown;
  readonly createHeadlessMcBackend?: (options: HeadlessMcBackendCreateOptions) => unknown;
}

const noopLogger: LoggerLike = Object.freeze({
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
});

function providerKey(name: unknown): string {
  if (typeof name === 'string') return name.trim().toLowerCase();
  if (typeof name === 'number' || typeof name === 'boolean') return String(name).trim().toLowerCase();
  return '';
}

function resolveLogger(value: unknown): LoggerLike {
  if (isObjectLike(value) && typeof readProp(value, 'warn') === 'function' && typeof readProp(value, 'info') === 'function') {
    return value as unknown as LoggerLike;
  }
  return noopLogger;
}

function resolveAdapterForCreate(registrySource: unknown, decision: UnknownRecord, probe: unknown, logger: LoggerLike): unknown {
  const adapterId = stringField(decision, 'adapter');
  if (adapterId === undefined) return null;
  let adapter: unknown = null;
  const get = readProp(registrySource, 'get');
  if (typeof get === 'function') {
    const registered = (get as unknown as (this: unknown, id: string) => unknown).call(registrySource, adapterId);
    if (registered) adapter = registered;
  }
  if (adapter === null) adapter = genericMarkerAdapter(adapterId);
  const prepare = readProp(adapter, 'prepare');
  if (typeof prepare === 'function') {
    try {
      const prepared = (prepare as unknown as (this: unknown, ctx: UnknownRecord) => unknown).call(adapter, {
        classification: readProp(probe, 'classification'),
        ping: readProp(probe, 'ping'),
        probe,
      });
      if (isRecord(prepared)) adapter = { ...asRecord(adapter), ...prepared };
    } catch (error: unknown) {
      safeWarn(logger, 'adapter prepare failed', warningMessage(error));
    }
  }
  return adapter;
}

export class BackendRegistry {
  private readonly _providers: Map<string, RegisteredBackendProvider>;

  constructor() {
    this._providers = new Map<string, RegisteredBackendProvider>();
  }

  /**
   * Register a connection backend provider.
   *
   * @param name Provider key (`mineflayer`, `headlessmc`, ...)
   * @param provider Provider with `create` and `connect`.
   */
  register(name: unknown, provider: unknown): this {
    const key = providerKey(name);
    if (key === '') throw new AgentError(CODES.INVALID_ARGS, 'Backend provider name must be non-empty');
    const providerRecord = asRecord(provider);
    const create = providerRecord['create'];
    const connect = providerRecord['connect'];
    if (typeof create !== 'function' || typeof connect !== 'function') {
      throw new AgentError(CODES.INVALID_ARGS, `Backend provider "${key}" must implement create() and connect()`);
    }
    const traits = asRecord(providerRecord['traits']);
    this._providers.set(key, {
      ...providerRecord,
      create,
      connect,
      name: key,
      traits: { ...DEFAULT_BACKEND_TRAITS, ...traits },
    } as unknown as RegisteredBackendProvider);
    return this;
  }

  get(name: unknown): RegisteredBackendProvider | null {
    return this._providers.get(providerKey(name)) ?? null;
  }

  has(name: unknown): boolean {
    return this._providers.has(providerKey(name));
  }

  list(): string[] {
    return [...this._providers.keys()];
  }

  getTraits(nameOrBackend: unknown): BackendTraits {
    if (typeof nameOrBackend === 'object' && nameOrBackend !== null) {
      const traits = readProp(nameOrBackend, 'traits');
      if (traits && typeof traits === 'object') return { ...DEFAULT_BACKEND_TRAITS, ...asRecord(traits) };
      const provider = this.get(readProp(nameOrBackend, 'name'));
      if (provider !== null) return provider.traits;
      return getBackendTraits(nameOrBackend);
    }
    const provider = this.get(nameOrBackend);
    if (provider !== null) return provider.traits;
    const builtin = BUILTIN_TRAITS[providerKey(nameOrBackend)];
    return builtin ?? DEFAULT_BACKEND_TRAITS;
  }

  create(backendName: unknown, ctx: UnknownRecord = {}): unknown {
    const provider = this.get(backendName);
    if (provider === null) {
      const decision = asRecord(ctx['decision']);
      throw new AgentError(
        CODES.MODE_UNSUPPORTED,
        `Unsupported backend "${String(backendName)}" for mode "${String(decision['mode'])}"`,
      );
    }
    const backend = provider.create(ctx);
    if (backend && isObjectLike(backend) && !readProp(backend, 'traits')) {
      backend['traits'] = provider.traits;
    }
    return backend;
  }

  async connect(backend: unknown, ctx: UnknownRecord): Promise<unknown> {
    const provider = this.get(readProp(backend, 'name'));
    if (provider === null) {
      throw new AgentError(CODES.MODE_UNSUPPORTED, `Unsupported backend ${String(readProp(backend, 'name'))}`);
    }
    const result: unknown = await provider.connect({ ...ctx, backend });
    return result;
  }

  isSessionReady(backend: unknown): boolean {
    if (!backend || !readProp(backend, 'connected') || !readProp(backend, 'inWorld')) return false;
    const provider = this.get(readProp(backend, 'name'));
    if (provider !== null && typeof provider.isSessionReady === 'function') return Boolean(provider.isSessionReady(backend));
    const method = readProp(backend, 'isSessionReady');
    if (typeof method === 'function') return Boolean((method as unknown as (this: unknown) => unknown).call(backend));
    return true;
  }

  resolveVersion(options: {
    readonly backend?: unknown;
    readonly info?: unknown;
    readonly config?: unknown;
  }): unknown {
    const { backend, info, config } = options;
    const infoRecord = asRecord(info);
    if (infoRecord['version']) return infoRecord['version'];
    const stateVersion = asRecord(infoRecord['state'])['clientVersion'];
    if (stateVersion) return stateVersion;
    const provider = this.get(readProp(backend, 'name'));
    if (provider !== null && typeof provider.resolveVersion === 'function') {
      const resolved = provider.resolveVersion({ backend, info, config });
      if (resolved) return resolved;
    }
    const backendVersion = readProp(backend, 'version');
    return firstTruthy(backendVersion) ?? null;
  }

  describeProcessModel(options: { readonly backend?: unknown; readonly info?: unknown }): UnknownRecord {
    const { backend, info } = options;
    const provider = this.get(readProp(backend, 'name'));
    if (provider !== null && typeof provider.describeProcessModel === 'function') {
      return asRecord(provider.describeProcessModel({ backend, info }));
    }
    const traits = this.getTraits(backend);
    return {
      launchesGameClient: traits.launchesGameClient,
      description: `Custom connection backend "${toTextOr(readProp(backend, 'name'), 'unknown')}".`,
      childGameProcesses: [],
    };
  }
}

export function createDefaultBackendRegistry(factories: DefaultBackendFactories = {}): BackendRegistry {
  const registry = new BackendRegistry();

  registry.register('mineflayer', {
    traits: BUILTIN_TRAITS['mineflayer'],
    create(ctx: UnknownRecord): unknown {
      const agent = readProp(ctx, 'agent');
      const decisionRaw = readProp(ctx, 'decision');
      const decision = asRecord(decisionRaw);
      const probe = readProp(ctx, 'probe');
      const config = readProp(ctx, 'config') ?? readProp(agent, 'config');
      const logger = resolveLogger(readProp(ctx, 'logger') ?? readProp(agent, 'logger'));
      const registrySource = readProp(ctx, 'registry') ?? readProp(agent, 'registry');
      const adapter = resolveAdapterForCreate(registrySource, decision, probe, logger);
      const mode = stringField(decision, 'mode') ?? 'mineflayer';
      if (factories.createMineflayerBackend === undefined) {
        throw new AgentError(CODES.MODE_UNSUPPORTED, 'Mineflayer backend factory is not configured');
      }
      return factories.createMineflayerBackend({
        config,
        logger,
        mode,
        adapter,
        decision: decisionRaw,
      });
    },
    async connect(ctx: UnknownRecord): Promise<unknown> {
      const backend = ctx['backend'];
      const target = asRecord(ctx['target']);
      const req = asRecord(ctx['req']);
      const probe = ctx['probe'];
      const args = asRecord(ctx['args']);
      const decision = asRecord(ctx['decision']);
      const probeClientVersion = asRecord(readProp(probe, 'clientVersion'));
      const probePingVersion = asRecord(readProp(asRecord(readProp(probe, 'ping')), 'version'));
      let versionRaw: unknown = req['version'] ?? probeClientVersion['version'] ?? null;
      if (!versionRaw && probePingVersion['name']) versionRaw = probePingVersion['name'];
      if (!versionRaw) {
        throw new AgentError(
          CODES.MODE_NOT_AVAILABLE,
          'Could not determine a Mineflayer-compatible Minecraft version for this server; pass version explicitly.',
          { mode: decision['mode'], backend: 'mineflayer', probeDigest: decision['probeDigest'] },
        );
      }
      const version = toText(versionRaw);
      if (!isMineflayerSupported(version)) {
        throw new AgentError(
          CODES.MODE_NOT_AVAILABLE,
          `Mineflayer/minecraft-protocol has no data for Minecraft version "${version}". Try mode="headlessmc" or pass a supported version.`,
          { mode: decision['mode'], backend: 'mineflayer', version, supportedVersions: undefined },
        );
      }
      const info = await invokeMethod(backend, 'connect', [{
        host: target['host'],
        port: target['port'],
        username: req['username'],
        version,
        auth: req['auth'],
        timeoutMs: args['timeoutMs'] ?? 45_000,
        spawnWaitMs: args['spawnWaitMs'] ?? 30_000,
        keepAliveTimeoutMs: req['keepAliveTimeoutMs'] ?? null,
      }]);
      const infoRecord = isRecord(info) ? info : {};
      const backendVersion = readProp(backend, 'version');
      return {
        ...infoRecord,
        version: firstTruthy(backendVersion, version),
        state: await invokeMethod(backend, 'state', []),
      };
    },
    isSessionReady(backend: unknown): boolean {
      return Boolean(readProp(readProp(backend, 'bot'), 'entity'));
    },
    resolveVersion({ backend }: UnknownRecord): unknown {
      const version = readProp(backend, 'version');
      return firstTruthy(version) ?? null;
    },
    describeProcessModel(): UnknownRecord {
      return {
        launchesGameClient: false,
        description: 'Pure protocol bot inside the MinecraftAgentMux Node process (Mineflayer/minecraft-protocol over TCP). No Minecraft client, JVM or game window is started.',
        childGameProcesses: [],
      };
    },
  });

  registry.register('headlessmc', {
    traits: BUILTIN_TRAITS['headlessmc'],
    create(ctx: UnknownRecord): unknown {
      const agent = readProp(ctx, 'agent');
      const decisionRaw = readProp(ctx, 'decision');
      const req = asRecord(readProp(ctx, 'req'));
      const serverCfgRaw = req['serverCfg'];
      const serverCfg = asRecord(serverCfgRaw);
      const configRaw = readProp(ctx, 'config') ?? readProp(agent, 'config');
      const config = asRecord(configRaw);
      const headless = asRecord(config['headlessmc']);
      const profile = toTextOr(serverCfg['headlessmcProfile'], toTextOr(headless['profile'], '')).toLowerCase();
      const keptClients = readProp(agent, '_keptClients');
      if (isObjectLike(keptClients)) {
        const get = readProp(keptClients, 'get');
        let retained: unknown = null;
        if (typeof get === 'function') {
          const candidate = (get as unknown as (this: unknown, profileKey: string) => unknown).call(keptClients, profile);
          if (candidate) retained = candidate;
        }
        if (retained) {
          const del = readProp(keptClients, 'delete');
          if (typeof del === 'function') {
            (del as unknown as (this: unknown, profileKey: string) => unknown).call(keptClients, profile);
          }
          const prepareRejoin = readProp(retained, 'prepareRejoin');
          if (typeof prepareRejoin === 'function') {
            (prepareRejoin as unknown as (this: unknown, nextDecision: unknown, nextServerConfig: unknown) => unknown)
              .call(retained, decisionRaw, serverCfgRaw ?? serverCfg);
          }
          return retained;
        }
      }
      const logger = resolveLogger(readProp(ctx, 'logger') ?? readProp(agent, 'logger'));
      if (factories.createHeadlessMcBackend === undefined) {
        throw new AgentError(CODES.MODE_UNSUPPORTED, 'HeadlessMC backend factory is not configured');
      }
      return factories.createHeadlessMcBackend({
        config: configRaw,
        logger,
        decision: decisionRaw,
        serverConfig: serverCfg,
      });
    },
    async connect(ctx: UnknownRecord): Promise<unknown> {
      const backend = ctx['backend'];
      const target = asRecord(ctx['target']);
      const args = asRecord(ctx['args']);
      const result: unknown = await invokeMethod(backend, 'connect', [{
        host: target['host'],
        port: target['port'],
        clientMods: args['clientMods'],
        timeoutMs: args['timeoutMs'],
      }]);
      return result;
    },
    isSessionReady(backend: unknown): boolean {
      return Boolean(readProp(backend, 'instance'));
    },
    resolveVersion({ config }: UnknownRecord): unknown {
      const headless = asRecord(asRecord(config)['headlessmc']);
      const mcVersion = headless['mcVersion'];
      return firstTruthy(mcVersion) ?? null;
    },
    describeProcessModel({ backend, info }: UnknownRecord): UnknownRecord {
      return {
        launchesGameClient: true,
        description: 'Real Minecraft client JVM launched headlessly by HeadlessMC and controlled through headlessmc-mcp (hmc-mcp-bridge + HMC-Specifics).',
        gamePid: readProp(info, 'pid') ?? readProp(backend, 'gamePid') ?? null,
        instance: readProp(info, 'instance') ?? readProp(backend, 'instance') ?? null,
        hmcMcpPid: readProp(readProp(backend, 'transport'), 'pid') ?? null,
      };
    },
  });

  return registry;
}
