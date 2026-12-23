/**
 * Unified backend & connection registry.
 *
 * Centralizes how McAgent instantiates, connects, checks readiness, describes
 * process models, and queries behavioral traits across connection backends
 * (Mineflayer protocol bot, adapted protocol bots, HeadlessMC real client,
 * and any future backend registered via `register()`).
 *
 * Skills and orchestration code should read `getBackendTraits(backend)` instead
 * of branching on `backend.name === '...'`.
 */
import { genericMarkerAdapter } from './adapters.js';
import { isMineflayerSupported } from './probe.js';
import { MineflayerBackend } from '../backends/mineflayer.js';
import { HeadlessMcBackend } from '../backends/headlessmc.js';
import { AgentError, CODES } from './errors.js';

export const DEFAULT_BACKEND_TRAITS = Object.freeze({
  launchesGameClient: false,
  dangerHealth: 6,
  requiresManualWorkstationMenu: false,
  retryFoodUse: false,
  pollsBridgeEvents: false,
});

const BUILTIN_TRAITS = Object.freeze({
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

/**
 * Return declarative behavioral traits for any backend instance.
 * Custom backends may expose `backend.traits` directly; otherwise built-in
 * defaults are resolved by `backend.name`.
 */
export function getBackendTraits(backend) {
  if (!backend) return DEFAULT_BACKEND_TRAITS;
  if (backend.traits && typeof backend.traits === 'object') {
    return { ...DEFAULT_BACKEND_TRAITS, ...backend.traits };
  }
  return BUILTIN_TRAITS[backend.name] || DEFAULT_BACKEND_TRAITS;
}

export class BackendRegistry {
  constructor() {
    this._providers = new Map();
  }

  /**
   * Register a connection backend provider.
   *
   * @param {string} name
   * @param {object} provider
   * @param {object} [provider.traits]
   * @param {function} provider.create
   * @param {function} provider.connect
   * @param {function} [provider.isSessionReady]
   * @param {function} [provider.resolveVersion]
   * @param {function} [provider.describeProcessModel]
   */
  register(name, provider) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) throw new AgentError(CODES.INVALID_ARGS, 'Backend provider name must be non-empty');
    if (!provider || typeof provider.create !== 'function' || typeof provider.connect !== 'function') {
      throw new AgentError(CODES.INVALID_ARGS, `Backend provider "${key}" must implement create() and connect()`);
    }
    this._providers.set(key, {
      ...provider,
      name: key,
      traits: { ...DEFAULT_BACKEND_TRAITS, ...(provider.traits || {}) },
    });
    return this;
  }

  get(name) {
    return this._providers.get(String(name || '').trim().toLowerCase()) || null;
  }

  has(name) {
    return this._providers.has(String(name || '').trim().toLowerCase());
  }

  list() {
    return [...this._providers.keys()];
  }

  getTraits(nameOrBackend) {
    if (nameOrBackend && typeof nameOrBackend === 'object') {
      if (nameOrBackend.traits && typeof nameOrBackend.traits === 'object') {
        return { ...DEFAULT_BACKEND_TRAITS, ...nameOrBackend.traits };
      }
      const p = this.get(nameOrBackend.name);
      return p?.traits || getBackendTraits(nameOrBackend);
    }
    return this.get(nameOrBackend)?.traits || BUILTIN_TRAITS[String(nameOrBackend || '').toLowerCase()] || DEFAULT_BACKEND_TRAITS;
  }

  create(backendName, ctx) {
    const provider = this.get(backendName);
    if (!provider) {
      throw new AgentError(CODES.MODE_UNSUPPORTED, `Unsupported backend "${backendName}" for mode "${ctx?.decision?.mode}"`);
    }
    const backend = provider.create(ctx);
    if (backend && !backend.traits) {
      backend.traits = provider.traits;
    }
    return backend;
  }

  async connect(backend, ctx) {
    const provider = this.get(backend?.name);
    if (!provider) {
      throw new AgentError(CODES.MODE_UNSUPPORTED, `Unsupported backend ${backend?.name}`);
    }
    return await provider.connect({ ...ctx, backend });
  }

  isSessionReady(backend) {
    if (!backend || !backend.connected || !backend.inWorld) return false;
    const provider = this.get(backend.name);
    if (typeof provider?.isSessionReady === 'function') return !!provider.isSessionReady(backend);
    if (typeof backend.isSessionReady === 'function') return !!backend.isSessionReady();
    return true;
  }

  resolveVersion({ backend, info, config }) {
    const provider = this.get(backend?.name);
    return (
      info?.version
      || info?.state?.clientVersion
      || provider?.resolveVersion?.({ backend, info, config })
      || backend?.version
      || null
    );
  }

  describeProcessModel({ backend, info }) {
    const provider = this.get(backend?.name);
    if (typeof provider?.describeProcessModel === 'function') {
      return provider.describeProcessModel({ backend, info });
    }
    const traits = this.getTraits(backend);
    return {
      launchesGameClient: !!traits.launchesGameClient,
      description: `Custom connection backend "${backend?.name || 'unknown'}".`,
      childGameProcesses: [],
    };
  }
}

export function createDefaultBackendRegistry() {
  const registry = new BackendRegistry();

  registry.register('mineflayer', {
    traits: BUILTIN_TRAITS.mineflayer,
    create({ agent, decision, probe }) {
      let adapter = null;
      if (decision.adapter) {
        const reg = agent.registry.get(decision.adapter);
        adapter = reg || genericMarkerAdapter(decision.adapter);
        if (adapter.prepare) {
          try {
            const prep = adapter.prepare({ classification: probe?.classification, ping: probe?.ping, probe });
            if (prep) adapter = { ...adapter, ...prep };
          } catch (e) {
            agent.logger.warn('adapter prepare failed', e.message);
          }
        }
      }
      return new MineflayerBackend({ config: agent.config, logger: agent.logger, mode: decision.mode, adapter, decision });
    },
    async connect({ backend, target, req, probe, args, decision }) {
      let version = req.version || probe?.clientVersion?.version || null;
      if (!version && probe?.ping?.version?.name) version = probe.ping.version.name;
      if (!version) {
        throw new AgentError(CODES.MODE_NOT_AVAILABLE, 'Could not determine a Mineflayer-compatible Minecraft version for this server; pass version explicitly.', {
          mode: decision.mode,
          backend: 'mineflayer',
          probeDigest: decision.probeDigest,
        });
      }
      if (!isMineflayerSupported(version)) {
        throw new AgentError(CODES.MODE_NOT_AVAILABLE, `Mineflayer/minecraft-protocol has no data for Minecraft version "${version}". Try mode="headlessmc" or pass a supported version.`, {
          mode: decision.mode,
          backend: 'mineflayer',
          version,
          supportedVersions: undefined,
        });
      }
      const info = await backend.connect({
        host: target.host,
        port: target.port,
        username: req.username,
        version,
        auth: req.auth,
        timeoutMs: args.timeoutMs ?? 45000,
        spawnWaitMs: args.spawnWaitMs ?? 30000,
        keepAliveTimeoutMs: req.keepAliveTimeoutMs ?? null,
      });
      return { ...info, version: backend.version || version, state: await backend.state() };
    },
    isSessionReady(backend) {
      return !!backend.bot?.entity;
    },
    resolveVersion({ backend }) {
      return backend?.version || null;
    },
    describeProcessModel() {
      return {
        launchesGameClient: false,
        description: 'Pure protocol bot inside the MinecraftAgentMux Node process (Mineflayer/minecraft-protocol over TCP). No Minecraft client, JVM or game window is started.',
        childGameProcesses: [],
      };
    },
  });

  registry.register('headlessmc', {
    traits: BUILTIN_TRAITS.headlessmc,
    create({ agent, decision, req }) {
      const profile = (req.serverCfg.headlessmcProfile || agent.config.headlessmc.profile).toLowerCase();
      const retained = agent._keptClients.get(profile);
      if (retained) {
        agent._keptClients.delete(profile);
        retained.prepareRejoin(decision, req.serverCfg);
        return retained;
      }
      return new HeadlessMcBackend({ config: agent.config, logger: agent.logger, decision, serverConfig: req.serverCfg });
    },
    async connect({ backend, target, args }) {
      return await backend.connect({
        host: target.host,
        port: target.port,
        clientMods: args.clientMods,
        timeoutMs: args.timeoutMs,
      });
    },
    isSessionReady(backend) {
      return !!backend.instance;
    },
    resolveVersion({ config }) {
      return config?.headlessmc?.mcVersion || null;
    },
    describeProcessModel({ backend, info }) {
      return {
        launchesGameClient: true,
        description: 'Real Minecraft client JVM launched headlessly by HeadlessMC and controlled through headlessmc-mcp (hmc-mcp-bridge + HMC-Specifics).',
        gamePid: info?.pid ?? backend.gamePid ?? null,
        instance: info?.instance ?? backend.instance ?? null,
        hmcMcpPid: backend.transport?.pid ?? null,
      };
    },
  });

  return registry;
}
