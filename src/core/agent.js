/**
 * McAgent: the unified entry point behind the CLI and the MCP server.
 *
 * Owns the single active session, the adapter registry, the per-server cache
 * and the mode router. Exposes probe/connect/disconnect/status plus unified
 * capability calls that are dispatched to the active backend.
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { loadConfig, serverConfigFor } from '../config.js';
import { Logger } from './logger.js';
import { AdapterRegistry, genericMarkerAdapter } from './adapters.js';
import { ServerCache } from './cache.js';
import { probeServer, isMineflayerSupported } from './probe.js';
import { decideMode, describeDecision, parseRequestedMode } from './router.js';
import { MineflayerBackend } from '../backends/mineflayer.js';
import { HeadlessMcBackend } from '../backends/headlessmc.js';
import { AgentError, CODES, toAgentError } from './errors.js';
import { parseHostPort, nowIso, readBackendState } from './util.js';
import { AgentSkills } from './skills/shortcuts.js';
import { runSequence, runScript } from './skills/pipeline.js';
import { ActionQueue } from './skills/queue.js';
import { EventHub } from './event-hub.js';
import { IdleController } from './idle-controller.js';
import { ToolMonitor } from './tool-monitor.js';
import { normalizeChatArgs } from './text-encoding.js';
import { WorldMemory } from './world-memory.js';
import { GoalManager } from './goal-manager.js';
import { dispatchAssistant } from './assistant.js';
import { IncidentMemory } from './incident-memory.js';

function normalizeTarget(args = {}) {
  const endpoints = [args?.host, args?.hostPort].filter((v) => v != null && v !== '').map((v) => parseHostPort(v, null));
  if (!endpoints.length || endpoints.some((e) => !e)) {
    throw new AgentError(CODES.INVALID_ARGS, 'Use a valid host and port, host:port or [IPv6]:port');
  }
  const host = endpoints[0].host.toLowerCase();
  if (endpoints.some((e) => e.host.toLowerCase() !== host)) {
    throw new AgentError(CODES.INVALID_ARGS, 'host and hostPort refer to different servers');
  }
  const ports = endpoints.map((e) => e.port).filter((p) => p !== null);
  if (args.port != null && args.port !== '') {
    if (!/^\d+$/.test(String(args.port))) throw new AgentError(CODES.INVALID_ARGS, 'Expected a numeric port');
    ports.push(Number(args.port));
  }
  const port = ports[0] ?? 25565;
  if (port < 1 || port > 65535 || ports.some((p) => p !== port)) {
    throw new AgentError(CODES.INVALID_ARGS, 'Provide one consistent port in the range 1..65535');
  }
  return { host, port };
}

export class McAgent extends EventEmitter {
  constructor({ config = loadConfig(), registry = null, logger = null } = {}) {
    super();
    this.config = config;
    this.logger = logger || new Logger({ file: path.join(config.logsDir, 'minecraft-agent-mux.log'), level: process.env.MC_AGENT_LOG_LEVEL || 'info' });
    this.registry = registry || new AdapterRegistry();
    this.cache = new ServerCache(config.cacheFile, { ttlMs: config.cacheTtlMs });
    this.backend = null;
    this.session = null;
    this._sessionTail = Promise.resolve();
    this._keptClients = new Map();
    this.lastProbe = null;
    this.lastDecision = null;
    this.lastConnectError = null;
    this.history = [];
    this.skills = new AgentSkills(this);
    this.events = new EventHub({ logger: this.logger });
    this.queue = new ActionQueue(this);
    this.idle = new IdleController(this);
    this.tools = new ToolMonitor(this);
    this.memory = new WorldMemory(path.join(config.stateDir, 'world-memory.json'));
    this.incidents = new IncidentMemory(path.join(config.stateDir, 'incident-memory.json'));
    this.goals = new GoalManager(this, path.join(config.stateDir, 'goals.json'));
    this._activeScriptCancel = null;
    this._hmcEventPoller = null;
  }

  _bindBackendEvents(backend) {
    this._unbindBackendEvents();
    if (!backend) return;
    const currentScope = () => ({
      serverKey: this.session?.host ? `${this.session.host}:${this.session.port || 25565}` : 'local',
      dimension: backend.bot?.game?.dimension || 'overworld',
    });
    this.incidents.setActiveScope(currentScope());
    backend.hazardMemory = this.incidents;
    backend.worldMemory = this.memory;
    if (backend.nav) {
      backend.nav.hazardMemory = this.incidents;
      backend.nav.worldMemory = this.memory;
      backend.nav.worldMemoryScope = currentScope;
    }
    this._disconnectNotified = false;
    const onDisc = (info) => {
      if (this.backend !== backend || this._disconnectNotified) return;
      this._disconnectNotified = true;
      this.idle.stop();
      this._activeScriptCancel?.('Connection lost');
      if (this.queue.running || this.queue.pending.length) this.queue.handle({ action: 'cancel', reason: 'Connection lost' }).catch(() => {});
      this.events.emitEvent('disconnected', info || {});
    };
    if (typeof backend.on === 'function') {
      const onGameEvent = ({ type, data }) => {
        this.events.emitEvent(type, data);
        const scope = currentScope();
        this.incidents.setActiveScope(scope);
        const botName = this.session?.username || backend.username || this.config?.defaults?.username || 'AgentBot';
        if (type === 'chat') this.incidents.observeChat(data, { username: botName, scope, position: backend.bot?.entity?.position });
        if (type === 'under_attack') this.incidents.recordDamage(data, { scope });
        if (type === 'death') this.incidents.recordDeath(data, { scope });
        if (type === 'under_attack') {
          this.idle?.notifyUnderAttack?.(data);
        } else if (type === 'respawn') {
          this.idle?.notifyRespawn?.();
        }
      };
      backend.on('gameEvent', onGameEvent);
      backend.on('disconnected', onDisc);
      this._boundBackendCleanup = () => {
        backend.off?.('gameEvent', onGameEvent);
        backend.off?.('disconnected', onDisc);
      };
    }
    if (backend.name === 'headlessmc') {
      let polling = false;
      let lastAt = null;
      let seenAtLastTime = 0;
      let dead = false;
      let lowHealth = false;
      this._hmcEventPoller = setInterval(async () => {
        if (polling || this.backend !== backend || !backend.bridge?.available) return;
        polling = true;
        try {
          const [ch, st] = await Promise.all([
            backend.bridge.chat({ lines: 50 }).catch(() => null),
            backend.bridge.state().catch(() => null),
          ]);
          if (this.backend !== backend || !this._hmcEventPoller) return;
          if (st?.inWorld === false && !st.dead) {
            backend.connected = backend.inWorld = false;
            onDisc({ reason: 'HeadlessMC left the world' });
            this._unbindBackendEvents();
            return;
          }
          if (st?.inWorld) {
            if (st.dead && !dead) this.events.emitEvent('death', { position: st.position });
            if (!st.dead && dead) this.events.emitEvent('respawn', { position: st.position });
            dead = !!st.dead;
            const low = st.health > 0 && st.health <= 10;
            if (low && !lowHealth) this.events.emitEvent('health_low', { health: st.health, food: st.food });
            lowHealth = low;
          }
          let skip = seenAtLastTime;
          for (const entry of ch?.chatLog || []) {
            if (!entry?.at || entry.at < lastAt) continue;
            if (entry.at === lastAt && skip > 0) { skip--; continue; }
            if (entry.at !== lastAt) {
              lastAt = entry.at;
              seenAtLastTime = skip = 0;
            }
            seenAtLastTime++;
            this.events.emitEvent('chat', entry);
          }
        } catch {
          /* a transient bridge error should not stop polling */
        } finally {
          polling = false;
        }
      }, 1500);
      this._hmcEventPoller.unref?.();
    }

    // Local shared-play servers can opt into a persistent survival reflex. The
    // preset is applied after the world is ready, so it resumes after an MCP
    // restart without making public or explicitly configured servers wander.
    const idleDefaults = this._serverCfg(this.session?.host, this.session?.port)?.idle || this.config.idle;
    if (idleDefaults?.enabled) {
      const timer = setTimeout(() => {
        if (this.backend !== backend || !backend.connected || !backend.inWorld) return;
        this.idle.handle({ ...idleDefaults, action: 'enable' }).catch((error) => this.logger.debug?.(`default idle enable failed: ${error.message}`));
      }, 700);
      timer.unref?.();
    }
  }

  _unbindBackendEvents() {
    if (this._boundBackendCleanup) {
      try {
        this._boundBackendCleanup();
      } catch {}
      this._boundBackendCleanup = null;
    }
    if (this._hmcEventPoller) {
      clearInterval(this._hmcEventPoller);
      this._hmcEventPoller = null;
    }
  }

  _serverCfg(host, port) {
    return serverConfigFor(this.config, host, port) || {};
  }

  _requested({ mode, host, port, username, version, args = {} } = {}) {
    const serverCfg = this._serverCfg(host, port);
    const requestedMode = mode ?? serverCfg.mode ?? this.config.defaults.mode ?? 'auto';
    const parsed = parseRequestedMode(requestedMode);
    if (parsed.kind === 'invalid') throw new AgentError(CODES.INVALID_ARGS, parsed.message);
    const auth = args.auth ?? serverCfg.auth ?? this.config.defaults.auth ?? 'offline';
    const user = username ?? serverCfg.username ?? this.config.defaults.username ?? 'AgentBot';
    if (!['offline', 'microsoft'].includes(auth)) throw new AgentError(CODES.INVALID_ARGS, 'auth must be offline or microsoft');
    if (typeof user !== 'string' || !user.trim()) throw new AgentError(CODES.INVALID_ARGS, 'username must be a non-empty string');
    if (args.clientMods !== undefined && (!Array.isArray(args.clientMods) || args.clientMods.some((p) => typeof p !== 'string' || !p.trim()))) {
      throw new AgentError(CODES.INVALID_ARGS, 'clientMods must be an array of jar paths');
    }
    return {
      serverCfg,
      requestedMode: parsed.kind === 'auto' ? 'auto' : parsed.raw,
      parsedMode: parsed,
      username: user.trim(),
      version: version ?? serverCfg.version ?? this.config.defaults.version ?? null,
      auth,
    };
  }

  // All entry points (including the single retry) use the same probe options.
  // Re-evaluate cached evidence against the current adapter registry and config.
  async _route(target, req, args, { useCache = false, retry = false } = {}) {
    const { host, port } = target;
    const auto = req.parsedMode.kind === 'auto';
    const decide = (probe) => decideMode({
      probe, registry: this.registry, requestedMode: req.requestedMode, config: this.config, auth: req.auth,
    });
    if (auto && useCache && !args.forceProbe && !retry) {
      const entry = this.cache.get(host, port, { ignoreExpiry: !!(args.ignoreExpiry ?? args.ignoreCacheExpiry) });
      const cv = entry?.probe?.clientVersion;
      const versionMatches = req.version ? req.version === cv?.version : cv?.source !== 'requested';
      if (entry && !entry.expired && versionMatches && entry.probe?.loginProbe) {
        const decision = decide(entry.probe);
        if (decision.mode && !decision.error) {
          return { probe: entry.probe, decision: { ...decision, fromCache: true, checkedAt: entry.checkedAt } };
        }
      }
    }
    const probe = await probeServer({
      host, port, version: req.version,
      timeoutMs: args.pingTimeoutMs ?? this.config.probe.timeoutMs,
      loginProbe: args.loginProbe ?? this.config.probe.loginProbe,
      probeTimeoutMs: args.probeTimeoutMs ?? this.config.probe.probeTimeoutMs,
      username: req.auth === 'microsoft' ? undefined : req.username,
      logger: this.logger,
      adapterForProbe: (ctx) => this.registry.pickForProbe(ctx),
    });
    const decision = decide(probe);
    this.logger.info(`probe ${host}:${port} -> family=${probe.classification?.family} login=${probe.loginProbe?.outcome || 'n/a'} decision=${decision.mode || decision.error?.code}`, { ms: probe.durationMs });
    // A ping-only guess must not replace a verified route.
    if (auto && probe.loginProbe && decision.mode && !decision.error) {
      this.cache.set(host, port, { probe, decision, source: retry ? 'auto-reprobe' : 'auto' });
    }
    return { probe, decision };
  }

  async probe(args = {}) {
    const target = normalizeTarget(args);
    const req = this._requested({ ...args, ...target, args });
    const t0 = Date.now();
    const { probe, decision } = await this._route(target, req, args, { useCache: args.useCache === true });
    this.lastProbe = probe;
    this.lastDecision = decision;
    return {
      ...target, cached: !!decision.fromCache, requestedMode: req.requestedMode,
      mode: decision.mode, backend: decision.backend, adapter: decision.adapter,
      decision: describeDecision(decision), probe, probeDurationMs: Date.now() - t0,
    };
  }

  _makeBackend(decision, req, probe) {
    const mode = decision.mode;
    const backendName = decision.backend;
    if (backendName === 'mineflayer') {
      let adapter = null;
      if (decision.adapter) {
        const reg = this.registry.get(decision.adapter);
        adapter = reg || genericMarkerAdapter(decision.adapter);
        if (adapter.prepare) {
          try {
            const prep = adapter.prepare({ classification: probe?.classification, ping: probe?.ping, probe });
            if (prep) adapter = { ...adapter, ...prep };
          } catch (e) {
            this.logger.warn('adapter prepare failed', e.message);
          }
        }
      }
      return new MineflayerBackend({ config: this.config, logger: this.logger, mode, adapter, decision });
    }
    if (backendName === 'headlessmc') {
      const profile = (req.serverCfg.headlessmcProfile || this.config.headlessmc.profile).toLowerCase();
      const retained = this._keptClients.get(profile);
      if (retained) {
        this._keptClients.delete(profile);
        retained.prepareRejoin(decision, req.serverCfg);
        return retained;
      }
      return new HeadlessMcBackend({ config: this.config, logger: this.logger, decision, serverConfig: req.serverCfg });
    }
    throw new AgentError(CODES.MODE_UNSUPPORTED, `Unsupported backend "${backendName}" for mode "${mode}"`);
  }

  async _connectBackend(backend, decision, req, probe, args) {
    const { host, port } = normalizeTarget(args);
    if (backend.name === 'mineflayer') {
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
        host,
        port,
        username: req.username,
        version,
        auth: req.auth,
        timeoutMs: args.timeoutMs ?? 45000,
        spawnWaitMs: args.spawnWaitMs ?? 30000,
      });
      return { ...info, version: backend.version || version, state: await backend.state() };
    }
    if (backend.name === 'headlessmc') {
      const info = await backend.connect({ host, port, clientMods: args.clientMods, timeoutMs: args.timeoutMs });
      return info;
    }
    throw new AgentError(CODES.MODE_UNSUPPORTED, `Unsupported backend ${backend.name}`);
  }

  _canReuseActiveSession({ host, port, req, args }) {
    if (!this.backend || !this.session) return false;
    if (args.reconnect === true || args.forceReconnect === true || args.forceProbe === true) return false;
    if (args.clientMods && JSON.stringify(args.clientMods) !== JSON.stringify(this.session.clientMods || [])) return false;
    if (String(this.session.host || '').toLowerCase() !== String(host).toLowerCase()) return false;
    if (Number(this.session.port) !== Number(port)) return false;
    if (req.parsedMode.kind !== 'auto' && req.requestedMode !== this.session.mode) return false;
    if (args.username && (req.username ?? args.username) !== (this.session.requestedUsername ?? this.session.username)) return false;
    if (args.version && args.version !== (this.session.requestedVersion ?? this.session.version)) return false;
    if (args.auth && args.auth !== (this.session.auth ?? 'offline')) return false;
    if (!this.backend.connected || !this.backend.inWorld) return false;
    if (this.backend.name === 'mineflayer' && !this.backend.bot?.entity) return false;
    if (this.backend.name === 'headlessmc' && !this.backend.instance) return false;
    return true;
  }

  // Multiple HTTP/MCP clients share one game session. Serialize mutations only;
  // status, events and other tools stay responsive during a long client launch.
  _changeSession(operation) {
    const next = this._sessionTail.then(operation);
    this._sessionTail = next.catch(() => {});
    return next;
  }

  connect(args = {}) {
    return this._changeSession(() => this._connect(args));
  }

  async _connect(args) {
    const target = normalizeTarget(args);
    const { host, port } = target;
    const req = this._requested({ ...args, ...target, args });
    const t0 = Date.now();
    if (this._canReuseActiveSession({ ...target, req, args })) {
      const state = await readBackendState(this.backend);
      if (state?.inWorld && state.connected !== false && this.backend.connected) {
        this.lastConnectError = null;
        return this._connectResult({ reused: true, info: { state }, duration: Date.now() - t0 });
      }
    }

    let decision, probe, backend, info;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        ({ probe, decision } = await this._route(target, req, args, { useCache: args.useCache !== false, retry: attempt > 0 }));
        this.lastProbe = probe;
        this.lastDecision = decision;
        if (decision.error) throw new AgentError(decision.error.code, decision.error.message, decision.error.details);
        if (!decision.mode || !decision.backend) {
          throw new AgentError(CODES.MODE_NOT_AVAILABLE, 'Routing produced no usable mode', { decision: describeDecision(decision) });
        }
        // Do not evict a working session on an invalid/unreachable target.
        if (this.backend) await this._disconnect({ silent: true });
        backend = this._makeBackend(decision, req, probe);
        info = await this._connectBackend(backend, decision, req, probe, args);
        if (info?.state?.inWorld === false || backend.connected === false) {
          throw new AgentError(CODES.CONNECT_FAILED, 'Connection ended before the player entered the world');
        }
        break;
      } catch (error) {
        if (backend) {
          try {
            if (backend.cleanupFailedConnect) await backend.cleanupFailedConnect();
            else await backend.disconnect();
          } catch (cleanupError) {
            this.logger.warn('cleanup after failed connect', cleanupError.message);
          }
          backend = null;
        }
        if (attempt === 0 && decision?.fromCache) {
          this.logger.warn(`Cached connection failed, refreshing route: ${error.message}`);
          this.cache.invalidate(host, port);
          decision = probe = null;
          continue;
        }
        const err = this._decorateConnectError(error, { ...target, decision });
        this.lastConnectError = err.toJSON();
        throw err;
      }
    }

    this.lastConnectError = null;
    this.backend = backend;
    const usedCache = !!decision.fromCache;
    this.session = {
      mode: decision.mode,
      backend: decision.backend,
      adapter: decision.adapter || null,
      host,
      port,
      requestedUsername: req.username,
      username: info?.state?.username || backend.bot?.username || req.username,
      auth: req.auth,
      requestedVersion: req.version,
      version: info?.version || info?.state?.clientVersion || (backend.name === 'mineflayer' ? backend.version : this.config.headlessmc.mcVersion),
      connectedAt: new Date().toISOString(),
      decision,
      fromCache: usedCache,
      instance: info?.instance || null,
      pid: info?.pid || null,
      profile: info?.profile || null,
      clientMods: args.clientMods || null,
    };
    this._bindBackendEvents(backend);
    this.events.emitEvent('connected', { host, port, mode: decision.mode, backend: decision.backend, username: this.session.username });
    const result = this._connectResult({ reused: false, info, duration: Date.now() - t0 });
    this.history.push({ at: nowIso(), event: 'connect', host, port, mode: decision.mode, fromCache: usedCache, ok: true });
    if (this.history.length > 100) this.history.shift();
    this.emit('connected', result);
    return result;
  }

  _connectResult({ reused, info, duration }) {
    const { backend, session } = this;
    const { host, port, username, decision, fromCache } = session;
    return {
      ok: true,
      reused,
      inWorld: !!backend.inWorld,
      state: info?.state ?? null,
      ...(reused ? { note: 'Reused the active session. Pass reconnect=true to rejoin.' } : {}),
      connected: true,
      mode: decision.mode,
      backend: decision.backend,
      adapter: decision.adapter || null,
      host,
      port,
      username,
      version: session.version,
      fromCache: !!fromCache,
      connectDurationMs: duration,
      processModel:
        backend.name === 'mineflayer'
          ? {
              launchesGameClient: false,
              description: 'Pure protocol bot inside the MinecraftAgentMux Node process (Mineflayer/minecraft-protocol over TCP). No Minecraft client, JVM or game window is started.',
              childGameProcesses: [],
            }
          : {
              launchesGameClient: true,
              description: 'Real Minecraft client JVM launched headlessly by HeadlessMC and controlled through headlessmc-mcp (hmc-mcp-bridge + HMC-Specifics).',
              gamePid: info?.pid ?? backend.gamePid ?? null,
              instance: info?.instance ?? backend.instance ?? null,
              hmcMcpPid: backend.transport?.pid ?? null,
            },
      session,
      decision: describeDecision(decision),
      capabilities: backend.capabilities(),
      info,
      diagnostics: {
        probeDigest: decision.probeDigest,
        evidence: decision.evidence,
        warning: decision.warning || null,
      },
    };
  }

  _decorateConnectError(err, { host, port, decision }) {
    const base = toAgentError(err, CODES.CONNECT_FAILED);
    if (!base.details) base.details = {};
    if (typeof base.details === 'object') {
      base.details = {
        ...base.details,
        host,
        port,
        routing: {
          mode: decision?.mode,
          backend: decision?.backend,
          adapter: decision?.adapter,
          reason: decision?.reason,
          evidence: decision?.evidence,
          probeDigest: decision?.probeDigest,
        },
      };
    }
    base.mode = decision?.mode || base.mode;
    base.backend = decision?.backend || base.backend;
    return base;
  }

  disconnect(args = {}) {
    return this._changeSession(() => this._disconnect(args));
  }

  async _disconnect({ keepClient = false, silent = false } = {}) {
    const backend = this.backend;
    const session = this.session;
    this.idle?.stop?.();
    this._unbindBackendEvents();
    this._activeScriptCancel?.('Session disconnecting');
    if (this.queue?.running || this.queue?.pending.length) {
      await this.queue.handle({ action: 'cancel', reason: 'Session disconnecting' }).catch(() => {});
    }
    // Do not expose the old world's interpolated step results to a new job.
    if (backend) this.queue = new ActionQueue(this);
    if (!backend) {
      return { ok: true, disconnected: true, wasConnected: false, mode: null, backend: null };
    }
    let res;
    try {
      res = await backend.disconnect({ keepClient });
      // list_instances is scoped to the controlling headlessmc-mcp process.
      // Keep that controller with its profile so the next join finds the JVM.
      if (res?.clientKeptRunning && backend.instance) {
        this._keptClients.set(backend.profile.toLowerCase(), backend);
      }
    } catch (e) {
      this.logger.warn('backend disconnect failed', e.message);
      res = { backend: backend.name, disconnected: true, wasConnected: !!session, error: e.message };
    }
    this.backend = null;
    this.session = null;
    const out = { ok: true, ...res, backend: backend.name, mode: session?.mode || null, previousSession: session ? { mode: session.mode, backend: session.backend, host: session.host, port: session.port, username: session.username, connectedAt: session.connectedAt, adapter: session.adapter } : null };
    if (!silent) this.history.push({ at: nowIso(), event: 'disconnect', mode: session?.mode, host: session?.host, port: session?.port });
    if (this.history.length > 100) this.history.shift();
    if (!this._disconnectNotified) this.events.emitEvent('disconnected', { mode: session?.mode, host: session?.host, port: session?.port });
    this.emit('disconnected', out);
    return out;
  }

  async shutdown() {
    return this._changeSession(async () => {
      await this.goals?.shutdown?.().catch?.(() => {});
      const res = await this._disconnect({ silent: true });
      const retained = [...this._keptClients.values()];
      this._keptClients.clear();
      await Promise.allSettled(retained.map((backend) => backend.disconnect({ shutdown: true })));
      return res;
    });
  }

  _requireBackend(capability) {
    if (!this.backend || (this.backend.connected === false && !['state', 'logs', 'screen', 'stop', 'path', 'rawGameCommand'].includes(capability))) {
      throw new AgentError(CODES.NOT_CONNECTED, `No active session. Call mc_connect first. (requested capability: ${capability || 'action'})`, {
        capability: capability || null,
        hint: 'Use mc_status / mc_probe to inspect modes and server routing.',
      });
    }
    return this.backend;
  }

  _requireCapability(capability) {
    const backend = this._requireBackend(capability);
    const caps = backend.capabilities();
    // screenshot is always delegated to the backend: mineflayer throws a structured
    // UNSUPPORTED_BY_MODE error, headlessmc actually attempts HMC-Specifics `screenshot`
    // so callers get the real diagnostic (HeadlessMC headless mode disables rendering).
    if (capability !== 'screenshot' && caps && caps[capability] === false) {
      throw new AgentError(
        CODES.UNSUPPORTED_BY_MODE,
        `Capability "${capability}" is not supported by the active mode (${this.session?.mode}, backend=${backend.name}).`,
        { mode: this.session?.mode, backend: backend.name, capability, supported: false, capabilities: caps },
      );
    }
    return backend;
  }

  async runCustomTool(name, params = {}, { allowDisabled = false } = {}) {
    const def = this.tools.getCustomTool(name);
    if (!def) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown custom tool "${name}"`);
    }
    if (def.enabled === false && !allowDisabled) {
      throw new AgentError(CODES.ACTION_FAILED, `Custom tool "${def.name}" is disabled; enable it before running`, { name: def.name, enabled: false });
    }
    const stackStore = this._customToolStackStore || (this._customToolStackStore = new AsyncLocalStorage());
    const stack = stackStore.getStore() || [];
    if (stack.includes(def.name)) {
      throw new AgentError(CODES.ACTION_FAILED, `Circular custom tool invocation detected: ${[...stack, def.name].join(' -> ')}`);
    }
    if (stack.length >= 4) {
      throw new AgentError(CODES.ACTION_FAILED, `Custom tool nesting depth limit (4) exceeded: ${[...stack, def.name].join(' -> ')}`);
    }
    const mergedParams = this.tools.resolveCustomToolParams(def, params);
    const nextStack = [...stack, def.name];
    return await stackStore.run(nextStack, async () => await this.tools.track(
      def.name,
      mergedParams,
      async () => {
        let busyAcquired = false;
        const isTopLevel = stack.length === 0;
        if (isTopLevel && this.idle?.beginBusy) {
          await this.idle.beginBusy({ preempt: true });
          busyAcquired = true;
        }
        try {
          if (def.kind === 'script') {
            return await runScript(this, {
              code: def.code,
              params: mergedParams,
              timeoutMs: mergedParams.timeoutMs ?? def.timeoutMs,
              maxCalls: mergedParams.maxCalls ?? def.maxCalls,
            });
          }
          return await runSequence(this, {
            steps: def.steps,
            params: mergedParams,
            background: mergedParams.background,
            waitMs: mergedParams.waitMs,
            dryRun: mergedParams.dryRun,
            stopOnDanger: mergedParams.stopOnDanger,
            dangerHealth: mergedParams.dangerHealth,
          });
        } finally {
          if (busyAcquired) this.idle?.endBusy?.();
        }
      },
      { kind: 'custom', source: 'custom' },
    ));
  }

  async handleCustomTool(args = {}) {
    const action = String(args.action || 'list').trim().toLowerCase();
    if (action === 'list') {
      let list = this.tools.listCustomTools();
      if (args.tag) {
        const tag = String(args.tag).trim().toLowerCase();
        list = list.filter((t) => (t.tags || []).some((x) => x.toLowerCase() === tag));
      }
      if (args.kind) {
        const kind = String(args.kind).trim().toLowerCase();
        list = list.filter((t) => t.kind === kind);
      }
      if (args.enabled !== undefined) {
        const want = typeof args.enabled === 'string'
          ? !['false', '0', 'no', 'off'].includes(args.enabled.trim().toLowerCase())
          : Boolean(args.enabled);
        list = list.filter((t) => (t.enabled !== false) === want);
      }
      if (args.search || args.q) {
        const q = String(args.search || args.q).trim().toLowerCase();
        list = list.filter((t) => (
          t.name.toLowerCase().includes(q)
          || (t.title || '').toLowerCase().includes(q)
          || (t.description || '').toLowerCase().includes(q)
          || (t.tags || []).some((g) => g.toLowerCase().includes(q))
        ));
      }
      return { ok: true, action: 'list', count: list.length, tools: list };
    }
    if (action === 'get' || action === 'inspect') {
      const def = this.tools.getCustomTool(args.name);
      if (!def) throw new AgentError(CODES.INVALID_ARGS, `Unknown custom tool "${args.name}"`);
      const snap = this.tools.snapshot().custom.find((c) => c.name === def.name) || null;
      return { ok: true, action: 'get', tool: def, metrics: snap };
    }
    if (action === 'register' || action === 'save' || action === 'create') {
      const tool = this.tools.registerCustomTool(args.tool && typeof args.tool === 'object' ? args.tool : args);
      return { ok: true, action: 'register', tool };
    }
    if (action === 'update') {
      const patch = args.patch && typeof args.patch === 'object' ? args.patch : args;
      const tool = this.tools.updateCustomTool(args.name, patch);
      return { ok: true, action: 'update', tool };
    }
    if (action === 'enable' || action === 'disable') {
      const tool = this.tools.setCustomToolEnabled(args.name, action === 'enable');
      return { ok: true, action, tool };
    }
    if (action === 'delete' || action === 'unregister' || action === 'remove') {
      const deleted = this.tools.unregisterCustomTool(args.name);
      return { ok: deleted, action: 'delete', name: String(args.name || '').trim(), deleted };
    }
    if (action === 'validate' || action === 'dry_run') {
      const hasInlineSpec = args.tool !== undefined || args.code !== undefined || args.steps !== undefined;
      let def;
      if (args.name && !hasInlineSpec) {
        def = this.tools.getCustomTool(args.name);
        if (!def) throw new AgentError(CODES.INVALID_ARGS, `Unknown custom tool "${args.name}"`);
      } else {
        const base = args.name ? (this.tools.getCustomTool(args.name) || {}) : {};
        def = { ...base, ...(args.tool && typeof args.tool === 'object' ? args.tool : args) };
      }
      const check = this.tools.validateCustomToolDefinition(def);
      const mergedParams = this.tools.resolveCustomToolParams(def, args.params || {});
      if (check.kind === 'sequence') {
        const preview = await runSequence(this, { steps: def.steps, params: mergedParams, dryRun: true });
        const warnings = [];
        const checkRefs = (steps) => {
          for (const s of steps || []) {
            if (typeof s.tool === 'string' && s.tool.startsWith('custom:')) {
              const refName = s.tool.slice('custom:'.length).trim();
              const target = this.tools.getCustomTool(refName);
              if (!target) warnings.push(`Referenced custom tool "${s.tool}" is not registered yet`);
              else if (target.enabled === false) warnings.push(`Referenced custom tool "${s.tool}" is currently disabled`);
            }
            if (Array.isArray(s.parallel)) checkRefs(s.parallel);
            if (Array.isArray(s.lookahead)) checkRefs(s.lookahead);
          }
        };
        checkRefs(def.steps);
        return {
          ok: true,
          action: 'validate',
          name: def.name || null,
          kind: check.kind,
          params: mergedParams,
          preview,
          ...(warnings.length ? { warnings } : {}),
        };
      }
      return { ok: true, action: 'validate', name: def.name || null, kind: check.kind, params: mergedParams, syntaxOk: true };
    }
    if (action === 'run' || action === 'execute') {
      return await this.runCustomTool(args.name, args.params || {}, { allowDisabled: args.allowDisabled === true });
    }
    if (action === 'export') {
      return { ok: true, action: 'export', ...this.tools.exportCustomTools(args.names || null) };
    }
    if (action === 'import') {
      return { action: 'import', ...this.tools.importCustomTools(args.payload ?? args.tools ?? args, { overwrite: args.overwrite !== false }) };
    }
    throw new AgentError(CODES.INVALID_ARGS, `Unknown custom_tool action "${args.action}". Supported: list, get, register, update, enable, disable, delete, validate, run, export, import`);
  }

  async dispatch(tool, args = {}) {
    const rawTool = String(tool || '').trim();
    if (rawTool.startsWith('custom:')) {
      return await this.runCustomTool(rawTool.slice('custom:'.length), args);
    }
    tool = rawTool.replace(/^mc_/, '');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new AgentError(CODES.INVALID_ARGS, 'Tool args must be an object');
    if (tool === 'backend_raw') tool = 'raw';
    if (tool === 'get_state') tool = 'state';

    return await this.tools.track(
      tool,
      args,
      async () => this._dispatchInner(tool, args),
      { kind: 'builtin', source: 'dispatch' },
    );
  }

  async _dispatchInner(tool, args = {}) {
    if (tool === 'probe') return this.probe(args);
    if (tool === 'connect') return this.connect(args);
    if (tool === 'disconnect') return this.disconnect({ keepClient: args.keepClient === true });
    if (tool === 'adapters') return this.listAdapters();
    if (tool === 'cache') {
      if (args.action && !['list', 'clear'].includes(args.action)) throw new AgentError(CODES.INVALID_ARGS, 'cache action must be list or clear');
      const cleared = args.clear === true || args.action === 'clear';
      if (cleared) this.clearServerCache();
      return { cleared, ...this.serverCache() };
    }
    if (tool === 'observe' && args.radius === undefined && args.blockRadius !== undefined) args = { ...args, radius: args.blockRadius };
    if (tool === 'stop' && args.reason && !args.cancelReason) args = { ...args, cancelReason: args.reason };
    const session = this.session;
    const attachCtx = (result) => {
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        if (result.mode === undefined && session?.mode !== undefined) result.mode = session.mode;
        if (result.backend === undefined && session?.backend) result.backend = session.backend;
        if (result.adapter === undefined && session?.adapter !== undefined) result.adapter = session.adapter;
      }
      return result;
    };

    if (tool === 'status') return this.status();
    if (tool === 'assist') return dispatchAssistant(this, args);
    if (tool === 'goals') return this.goals.handle(args);
    if (tool === 'memory') {
      const scope = await this._memoryScope();
      if (['incidents', 'deaths', 'candidates', 'risks', 'risk_at'].includes(String(args.action || '').toLowerCase())) return this.incidents.handle(args, scope);
      return this.memory.handle(args, scope);
    }

    // Track explicit physical/skill tool execution with refcount & preempt any background idle micro-task
    const action = String(args.action || '').toLowerCase();
    const isBusyTool = ['goto', 'mine', 'follow', 'stop', 'move', 'interact', 'look', 'click', 'set_text', 'press_key', 'nav_action', 'sequence', 'script', 'game_command', 'raw', 'build'].includes(tool)
      || (tool === 'queue' && action && !['status', 'wait'].includes(action))
      || (tool === 'craft' && (args.mode === 'execute' || (!args.mode && args.strategy && args.strategy !== 'plan') || args.inspectChests || args.inspectUnindexedChests))
      || (tool === 'obtain' && (args.mode === 'execute' || args.inspectChests))
      || (tool === 'container' && (args.inspectUnindexed || (action && !['scan', 'search'].includes(action))))
      || (tool === 'inventory' && action && !['summary', 'list'].includes(action))
      || (tool === 'world' && ['sleep', 'use_block', 'place_block', 'combat_engage'].includes(action))
      || (tool === 'waypoint' && ['goto', 'home'].includes(action))
      || (tool === 'smelt' && action && action !== 'plan');

    let busyAcquired = false;
    if (isBusyTool && this.idle) {
      if (typeof this.idle.beginBusy === 'function') {
        await this.idle.beginBusy({ preempt: tool !== 'stop' });
        busyAcquired = true;
      } else {
        await this.idle.notifyBusy?.({ preempt: tool !== 'stop' });
      }
    }

    try {
      // High-level unified shortcut & orchestration tools (mode-agnostic)
      if (tool === 'events') return attachCtx(await this.events.handle(args));
      if (tool === 'idle') return attachCtx(await this.idle.handle(args));
      if (tool === 'queue') return attachCtx(await this.queue.handle(args));
      if (tool === 'craft') return attachCtx(await this.skills.craft(args));
      if (tool === 'obtain') return attachCtx(await this.skills.obtain(args));
      if (tool === 'container') return attachCtx(await this.skills.container(args));
      if (tool === 'inventory') return attachCtx(await this.skills.inventory(args));
      if (tool === 'recipes') {
        const backend = this._requireCapability('recipes');
        return attachCtx(await backend.recipes(args));
      }
      if (tool === 'smelt') return attachCtx(await this.skills.smelt(args));
      if (tool === 'world') return attachCtx(await this.skills.world(args));
      if (tool === 'build') return attachCtx(await this.skills.build(args));
      if (tool === 'waypoint') return attachCtx(await this.skills.waypoint(args));
      if (tool === 'sequence') return attachCtx(await runSequence(this, args));
      if (tool === 'script') return attachCtx(await runScript(this, args));
      if (tool === 'custom_tool') return attachCtx(await this.handleCustomTool(args));

      // Resolve named waypoint in goto transparently across all backends
      let effectiveArgs = args;
      if (tool === 'chat') {
        effectiveArgs = normalizeChatArgs(args);
      }
      if (tool === 'goto' && typeof args?.waypoint === 'string' && args.waypoint.trim()) {
        const wpRes = await this.skills.waypoint({ action: 'get', name: args.waypoint });
        await this.skills.validateWaypointTarget(wpRes.waypoint);
        effectiveArgs = {
          ...args,
          x: wpRes.waypoint.x,
          y: wpRes.waypoint.y,
          z: wpRes.waypoint.z,
          requiredY: wpRes.waypoint.y,
          verticalTolerance: args.verticalTolerance ?? 2,
        };
      }
      if (tool === 'stop' && typeof this._activeScriptCancel === 'function') {
        try {
          this._activeScriptCancel(args?.cancelReason || 'Cancelled by mc_stop');
        } catch {
          /* ignore */
        }
      }

      const map = {
        state: ['state', 'state'],
        observe: ['observe', 'observe'],
        screen: ['screen', 'screen'],
        screenshot: ['screenshot', 'screenshot'],
        chat: ['chat', 'chat'],
        move: ['move', 'move'],
        look: ['look', 'look'],
        interact: ['interact', 'interact'],
        click: ['click', 'click'],
        set_text: ['setText', 'setText'],
        press_key: ['pressKey', 'pressKey'],
        wait: ['wait', 'wait'],
        logs: ['logs', 'logs'],
        game_command: ['gameCommand', 'rawGameCommand'],
        raw: ['rawTool', 'rawGameCommand'],
        goto: ['goto', 'goto'],
        mine: ['mine', 'mine'],
        follow: ['follow', 'follow'],
        stop: ['stop', 'stop'],
        path: ['path', 'path'],
        nav_config: ['navConfig', 'navConfig'],
        nav_action: ['navAction', 'navAction'],
      };
      const entry = map[tool];
      if (!Object.hasOwn(map, tool)) throw new AgentError(CODES.INVALID_ARGS, `Unknown dispatch tool "${tool}"`);
      const [method, capability] = entry;
      const backend = this._requireCapability(capability);
      if (typeof backend[method] !== 'function') {
        throw new AgentError(CODES.UNSUPPORTED_BY_MODE, `Capability "${capability}" is not implemented by backend ${backend.name}`, { mode: this.session?.mode, backend: backend.name, capability, supported: false });
      }
      // Food, potions and other consumables are the recovery path when health
      // is low. Keep that action available while blocking world mutation and
      // attacks until the bot has recovered.
      if (tool === 'interact' && !['respawn', 'switch_hotbar', 'equip', 'drop_item'].includes(action)
        && ['use_block', 'dig_block', 'break_block', 'place_block', 'attack_entity'].includes(action)) {
        const safetyState = await readBackendState(backend);
        const dangerHealth = 10;
        if (typeof safetyState?.health === 'number' && safetyState.health <= dangerHealth && safetyState.dead !== true) {
          throw new AgentError(CODES.ACTION_FAILED, `Refused ${action} at health ${safetyState.health} (<= ${dangerHealth})`, {
            reason: 'DANGER_LOW_HEALTH',
            health: safetyState.health,
            dangerHealth,
            action,
          });
        }
      }
      const result = await backend[method](effectiveArgs);
      if (tool === 'stop' && this.idle && (!args.taskId || args.taskId === this.idle._idleTaskId)) {
        this.idle._idleTaskId = null;
      }
      return attachCtx(result);
    } finally {
      if (busyAcquired) this.idle?.endBusy?.();
    }
  }

  async status() {
    const entries = this.cache.list();
    const base = {
      agent: { name: 'minecraft-agent-mux', version: this.config.version, root: this.config.root, pid: process.pid, time: nowIso() },
      connected: false,
      inWorld: false,
      mode: null,
      backend: null,
      session: null,
      adapters: this.registry.list(),
      cache: { file: this.config.cacheFile, entries: entries.length, servers: entries.map((c) => ({ key: c.key, mode: c.mode, backend: c.backend, checkedAt: c.checkedAt, expiresAt: c.expiresAt, reason: c.reason })) },
      headlessmc: {
        enabled: this.config.headlessmc.enabled,
        runtime: this.config.headlessmc.runtime,
        binaryExists: { exe: this._exists(this.config.headlessmc.command), jar: this._exists(this.config.headlessmc.jar), java: this.config.headlessmc.java },
        mcVersion: this.config.headlessmc.mcVersion,
        loader: this.config.headlessmc.loader,
        profile: this.config.headlessmc.profile,
        homeDir: this.config.headlessmc.homeDir,
      },
      lastConnectError: this.lastConnectError || null,
      idle: this.idle?.summary?.() || null,
      goals: this.goals?.summary?.() || null,
      memory: this.memory?.summary?.() || null,
      incidents: this.incidents?.summary?.() || null,
    };
    const { backend, session } = this;
    if (!backend || !session) return base;
    let bs;
    try {
      bs = typeof backend.status === 'function' ? await backend.status() : await backend.state();
    } catch (e) {
      bs = { statusError: e.message };
    }
    if (this.backend !== backend || this.session !== session) return this.status();
    const connected = !this._disconnectNotified && backend.connected !== false && !!(bs.connected ?? backend.connected ?? bs.inWorld);
    const warnings = [];
    const gm = String(bs?.game?.gameMode || bs?.gameMode || '').toLowerCase();
    if (connected && !!(bs.inWorld ?? backend.inWorld) && gm !== 'creative' && gm !== 'spectator') {
      if (typeof bs.health === 'number' && bs.health <= 10) {
        warnings.push({ code: 'LOW_HEALTH', level: 'critical', message: `Health is critically low (${bs.health}/20)` });
      }
      if (typeof bs.food === 'number' && bs.food <= 8) {
        warnings.push({ code: 'LOW_FOOD', level: 'warning', message: `Hunger is low (${bs.food}/20)` });
      }
      if (bs.time?.isDay === false) {
        warnings.push({ code: 'NIGHT_TIME', level: 'warning', message: 'It is currently night — hostile mobs spawn outdoors' });
      }
    }
    return {
      ...base,
      ...bs,
      connected,
      inWorld: connected && !!(bs.inWorld ?? backend.inWorld),
      ...(warnings.length ? { warnings } : {}),
      mode: this.session.mode,
      backend: this.session.backend,
      adapter: this.session.adapter,
      session: this.session,
      decision: this.session.decision ? describeDecision(this.session.decision) : null,
      capabilities: this.backend.capabilities(),
      lastProbeDigest: session.decision?.probeDigest || null,
      idle: this.idle?.summary?.() || null,
    };
  }

  async _memoryScope(state = null) {
    let st = state;
    if (!st && this.backend?.state) {
      try {
        const result = this.backend.state();
        st = result && typeof result.then === 'function' ? await result : result;
      } catch {
        st = null;
      }
    }
    return this.memory.scopeFromAgent(this, st);
  }

  _exists(p) {
    try {
      return !!p && existsSync(p);
    } catch {
      return false;
    }
  }

  listAdapters() {
    return {
      adapters: this.registry.list(),
      modes: [
        { mode: 'auto', description: 'probe the server and choose mineflayer / adapted:<id> / headlessmc automatically' },
        { mode: 'mineflayer', description: 'force the Mineflayer protocol bot (no game client)' },
        { mode: 'adapted:<id>', description: `force a protocol-bot adapter; available ids: ${this.registry.list().map((a) => a.id).join(', ')}` },
        { mode: 'headlessmc', description: 'force a real headless Minecraft client launched by HeadlessMC (controlled through hmc-mcp / HMC-Specifics)' },
      ],
    };
  }

  serverCache() {
    return { file: this.config.cacheFile, ttlMs: this.config.cacheTtlMs, entries: this.cache.list(), lastDecision: this.lastDecision ? describeDecision(this.lastDecision) : null };
  }

  clearServerCache() {
    this.cache.clear();
    return { ok: true, cleared: true };
  }
}
