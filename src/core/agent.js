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
import { loadConfig, serverConfigFor } from '../config.js';
import { Logger } from './logger.js';
import { AdapterRegistry, genericMarkerAdapter, protocolOk } from './adapters.js';
import { ServerCache } from './cache.js';
import { probeServer, classifyPing, resolveClientVersion, isMineflayerSupported } from './probe.js';
import { decideMode, describeDecision, parseRequestedMode } from './router.js';
import { MineflayerBackend } from '../backends/mineflayer.js';
import { HeadlessMcBackend } from '../backends/headlessmc.js';
import { AgentError, CODES, toAgentError } from './errors.js';
import { parseHostPort, nowIso, truncate } from './util.js';

function normalizeTarget(args = {}) {
  let host = args.host;
  let port = args.port;
  if ((!host || port === undefined || port === null) && args.hostPort) {
    const hp = parseHostPort(args.hostPort);
    if (hp) {
      host = host || hp.host;
      port = port ?? hp.port;
    }
  }
  if (!host || typeof host !== 'string') {
    throw new AgentError(CODES.INVALID_ARGS, 'host (or hostPort like "127.0.0.1:25565") is required');
  }
  const p = port === undefined || port === null || port === '' ? 25565 : Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) throw new AgentError(CODES.INVALID_ARGS, `Invalid port: ${port}`);
  return { host: host.trim(), port: p };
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
    this.lastProbe = null;
    this.lastDecision = null;
    this.lastConnectError = null;
    this.history = [];
  }

  _serverCfg(host, port) {
    return serverConfigFor(this.config, host, port) || {};
  }

  _requested({ mode, host, port, username, version, args = {} } = {}) {
    const serverCfg = this._serverCfg(host, port);
    const requestedMode = mode ?? serverCfg.mode ?? this.config.defaults.mode ?? 'auto';
    const parsed = parseRequestedMode(requestedMode);
    if (parsed.kind === 'invalid') throw new AgentError(CODES.INVALID_ARGS, parsed.message);
    return {
      serverCfg,
      requestedMode: parsed.kind === 'auto' ? 'auto' : parsed.raw,
      parsedMode: parsed,
      username: username ?? serverCfg.username ?? this.config.defaults.username ?? 'AgentBot',
      version: version ?? serverCfg.version ?? this.config.defaults.version ?? null,
      auth: args.auth ?? serverCfg.auth ?? this.config.defaults.auth ?? 'offline',
    };
  }

  /** Run Server List Ping + protocol login probe and compute a routing decision (no connection kept). */
  async probe(args = {}) {
    const { host, port } = normalizeTarget(args);
    const req = this._requested({ mode: args.mode, host, port, username: args.username, version: args.version, args });
    const useCache = args.useCache === true && req.requestedMode === 'auto' && args.forceProbe !== true;
    if (useCache) {
      const cached = this.cache.get(host, port, { ttlMs: this.config.cacheTtlMs, ignoreExpiry: !!args.ignoreExpiry });
      if (cached && !cached.expired && cached.mode) {
        return {
          host,
          port,
          cached: true,
          requestedMode: 'auto',
          mode: cached.mode,
          backend: cached.backend,
          adapter: cached.adapter,
          decision: {
            requestedMode: 'auto',
            mode: cached.mode,
            backend: cached.backend,
            adapter: cached.adapter,
            reason: cached.reason,
            confidence: cached.confidence,
            override: false,
            fromCache: true,
            checkedAt: cached.checkedAt,
            evidence: cached.evidence || [],
            probeDigest: cached.probe?.classification ? {
              family: cached.probe.classification.family,
              modded: cached.probe.classification.modded,
              mcVersion: cached.probe.classification.mcVersion,
              clientVersion: cached.probe.clientVersion?.version ?? null,
              loginOutcome: cached.probe.loginProbe?.outcome ?? null,
              loginFailureKind: cached.probe.loginProbe?.failureKind ?? null,
            } : null,
          },
          probe: cached.probe,
        };
      }
    }
    const t0 = Date.now();
    const probe = await probeServer({
      host,
      port,
      version: req.version,
      timeoutMs: this.config.probe.timeoutMs,
      loginProbe: args.loginProbe !== undefined ? !!args.loginProbe : this.config.probe.loginProbe,
      probeTimeoutMs: args.probeTimeoutMs ?? this.config.probe.probeTimeoutMs,
      username: req.username,
      logger: this.logger,
      adapterForProbe: ({ ping, classification }) => this.registry.pickForProbe({ ping, classification }),
    });
    const decision = decideMode({ probe, registry: this.registry, requestedMode: req.requestedMode, config: this.config });
    this.lastProbe = probe;
    this.lastDecision = decision;
    this.logger.info(`probe ${host}:${port} -> family=${probe.classification?.family} login=${probe.loginProbe?.outcome || 'n/a'} decision=${decision.mode || 'ERROR:' + decision.error?.code}`, { ms: probe.durationMs });
    if (req.requestedMode === 'auto' && decision.mode && !decision.error) {
      this.cache.set(host, port, { probe, decision, source: 'auto', ttlMs: this.config.cacheTtlMs });
    }
    return {
      host,
      port,
      cached: false,
      requestedMode: req.requestedMode,
      mode: decision.mode,
      backend: decision.backend,
      adapter: decision.adapter,
      decision: describeDecision(decision),
      probe,
      probeDurationMs: Date.now() - t0,
    };
  }

  _decisionFromCacheEntry(entry) {
    return {
      requestedMode: 'auto',
      mode: entry.mode,
      backend: entry.backend,
      adapter: entry.adapter,
      reason: entry.reason,
      evidence: entry.evidence || [],
      confidence: entry.confidence,
      override: false,
      fromCache: true,
      warning: null,
      alternatives: [],
      probeDigest: entry.probe?.classification
        ? {
            family: entry.probe.classification.family,
            modded: entry.probe.classification.modded,
            mcVersion: entry.probe.classification.mcVersion,
            clientVersion: entry.probe.clientVersion?.version ?? null,
            loginOutcome: entry.probe.loginProbe?.outcome ?? null,
            loginFailureKind: entry.probe.loginProbe?.failureKind ?? null,
          }
        : null,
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
      return { ...info, version: backend.version || version };
    }
    if (backend.name === 'headlessmc') {
      const info = await backend.connect({ host, port, clientMods: args.clientMods, timeoutMs: args.timeoutMs });
      return info;
    }
    throw new AgentError(CODES.MODE_UNSUPPORTED, `Unsupported backend ${backend.name}`);
  }

  async connect(args = {}) {
    const { host, port } = normalizeTarget(args);
    if (this.backend) {
      this.logger.info('disconnecting previous session before reconnect');
      await this.disconnect({ silent: true }).catch((e) => this.logger.warn('previous disconnect failed', e.message));
    }
    const req = this._requested({ mode: args.mode, host, port, username: args.username, version: args.version, args });
    const auto = req.parsedMode.kind === 'auto';
    const cacheEnabled = auto && args.forceProbe !== true && args.useCache !== false;
    let usedCache = false;
    let probe = null;
    let decision = null;
    const t0 = Date.now();

    // 1) cached auto decision (fast path) -------------------------------------------------
    if (cacheEnabled) {
      const cached = this.cache.get(host, port, { ttlMs: this.config.cacheTtlMs, ignoreExpiry: !!args.ignoreCacheExpiry });
      if (cached && !cached.expired && cached.mode && cached.backend) {
        usedCache = true;
        probe = cached.probe;
        decision = this._decisionFromCacheEntry(cached);
        this.logger.info(`using cached decision for ${host}:${port}: mode=${decision.mode} (checked ${cached.checkedAt})`);
      }
    }

    // 2) fresh probe when needed ------------------------------------------------------------
    if (!decision) {
      if (auto) {
        probe = await probeServer({
          host,
          port,
          version: req.version,
          timeoutMs: args.pingTimeoutMs ?? this.config.probe.timeoutMs,
          loginProbe: args.loginProbe !== undefined ? !!args.loginProbe : this.config.probe.loginProbe,
          probeTimeoutMs: args.probeTimeoutMs ?? this.config.probe.probeTimeoutMs,
          username: req.username,
          logger: this.logger,
          adapterForProbe: ({ ping, classification }) => this.registry.pickForProbe({ ping, classification }),
        });
        decision = decideMode({ probe, registry: this.registry, requestedMode: 'auto', config: this.config });
        if (decision.mode && !decision.error) this.cache.set(host, port, { probe, decision, source: 'auto', ttlMs: this.config.cacheTtlMs });
      } else {
        // manual override: still probe for diagnostics/version, but never let probe failure block headlessmc
        probe = await probeServer({
          host,
          port,
          version: req.version,
          timeoutMs: args.pingTimeoutMs ?? this.config.probe.timeoutMs,
          loginProbe: args.loginProbe !== undefined ? !!args.loginProbe : this.config.probe.loginProbe,
          probeTimeoutMs: args.probeTimeoutMs ?? this.config.probe.probeTimeoutMs,
          username: req.username,
          logger: this.logger,
          adapterForProbe: ({ ping, classification }) => this.registry.pickForProbe({ ping, classification }),
        });
        decision = decideMode({ probe, registry: this.registry, requestedMode: req.requestedMode, config: this.config });
        if (req.parsedMode.kind === 'headlessmc' && decision.error?.code === 'SERVER_UNREACHABLE') {
          // headlessmc can be attempted even if ping failed; let the real client report the join error
          decision = { ...decision, error: undefined, warning: decision.error.message };
        }
      }
    }
    this.lastProbe = probe;
    this.lastDecision = decision;

    if (decision.error) {
      const err = new AgentError(decision.error.code, decision.error.message, decision.error.details, { mode: decision.mode || undefined, backend: decision.backend || undefined });
      this.lastConnectError = err.toJSON();
      throw err;
    }
    if (!decision.mode || !decision.backend) {
      throw new AgentError(CODES.MODE_NOT_AVAILABLE, 'Routing produced no usable mode', { decision: describeDecision(decision) });
    }

    // 3) connect ---------------------------------------------------------------------------
    const tryConnect = async () => {
      const backend = this._makeBackend(decision, req, probe);
      const info = await this._connectBackend(backend, decision, req, probe, args);
      return { backend, info };
    };

    let backend = null;
    let info = null;
    try {
      ({ backend, info } = await tryConnect());
    } catch (firstErr) {
      this.logger.warn(`connect failed in mode=${decision.mode}${usedCache ? ' (from cache)' : ''}: ${firstErr.message}`);
      // If the failed decision came from cache, invalidate and re-probe once.
      if (usedCache) {
        this.cache.invalidate(host, port);
        usedCache = false;
        try {
          probe = await probeServer({
            host,
            port,
            version: req.version,
            timeoutMs: args.pingTimeoutMs ?? this.config.probe.timeoutMs,
            loginProbe: true,
            probeTimeoutMs: args.probeTimeoutMs ?? this.config.probe.probeTimeoutMs,
            username: req.username,
            logger: this.logger,
            adapterForProbe: ({ ping, classification }) => this.registry.pickForProbe({ ping, classification }),
          });
          decision = decideMode({ probe, registry: this.registry, requestedMode: 'auto', config: this.config });
          if (decision.error) throw new AgentError(decision.error.code, decision.error.message, decision.error.details);
          if (decision.mode && !decision.error) this.cache.set(host, port, { probe, decision, source: 'auto-reprobe', ttlMs: this.config.cacheTtlMs });
          this.lastProbe = probe;
          this.lastDecision = decision;
          ({ backend, info } = await tryConnect());
        } catch (secondErr) {
          this.lastConnectError = secondErr.toJSON?.() || { ok: false, error: { code: CODES.CONNECT_FAILED, message: secondErr.message } };
          throw this._decorateConnectError(secondErr, { host, port, probe, decision });
        }
      } else {
        const e = this._decorateConnectError(firstErr, { host, port, probe, decision });
        this.lastConnectError = e.toJSON();
        throw e;
      }
    }

    this.backend = backend;
    this.session = {
      mode: decision.mode,
      backend: decision.backend,
      adapter: decision.adapter || null,
      host,
      port,
      username: req.username,
      version: info?.version || info?.state?.clientVersion || (backend.name === 'mineflayer' ? backend.version : this.config.headlessmc.mcVersion),
      connectedAt: new Date().toISOString(),
      decision,
      fromCache: usedCache,
      instance: info?.instance || null,
      pid: info?.pid || null,
      profile: info?.profile || null,
      clientMods: args.clientMods || null,
    };
    const result = {
      ok: true,
      connected: true,
      mode: decision.mode,
      backend: decision.backend,
      adapter: decision.adapter || null,
      host,
      port,
      username: req.username,
      version: this.session.version,
      fromCache: usedCache,
      connectDurationMs: Date.now() - t0,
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
      session: this.session,
      decision: describeDecision(decision),
      capabilities: backend.capabilities(),
      info,
      diagnostics: {
        probeDigest: decision.probeDigest,
        evidence: decision.evidence,
        warning: decision.warning || null,
      },
    };
    this.history.push({ at: nowIso(), event: 'connect', host, port, mode: decision.mode, fromCache: usedCache, ok: true });
    if (this.history.length > 100) this.history.shift();
    this.emit('connected', result);
    return result;
  }

  _decorateConnectError(err, { host, port, probe, decision }) {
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

  async disconnect({ keepClient = false, silent = false } = {}) {
    const backend = this.backend;
    const session = this.session;
    if (!backend) {
      return { ok: true, disconnected: true, wasConnected: false, mode: null, backend: null };
    }
    let res;
    try {
      res = await backend.disconnect({ keepClient });
    } catch (e) {
      this.logger.warn('backend disconnect failed', e.message);
      res = { backend: backend.name, disconnected: true, wasConnected: !!session, error: e.message };
    }
    this.backend = null;
    this.session = null;
    const out = { ok: true, ...res, mode: session?.mode || null, previousSession: session ? { mode: session.mode, backend: session.backend, host: session.host, port: session.port, username: session.username, connectedAt: session.connectedAt, adapter: session.adapter } : null };
    if (!silent) this.history.push({ at: nowIso(), event: 'disconnect', mode: session?.mode, host: session?.host, port: session?.port });
    this.emit('disconnected', out);
    return out;
  }

  async shutdown() {
    const res = await this.disconnect({ silent: true }).catch((e) => ({ ok: false, error: e.message }));
    return res;
  }

  _requireBackend(capability) {
    if (!this.backend) {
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

  async dispatch(tool, args = {}) {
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
    };
    const entry = map[tool];
    if (!entry) throw new AgentError(CODES.INVALID_ARGS, `Unknown dispatch tool "${tool}"`);
    const [method, capability] = entry;
    const backend = this._requireCapability(capability);
    if (typeof backend[method] !== 'function') {
      throw new AgentError(CODES.UNSUPPORTED_BY_MODE, `Capability "${capability}" is not implemented by backend ${backend.name}`, { mode: this.session?.mode, backend: backend.name, capability, supported: false });
    }
    const result = await backend[method](args);
    // Attach session/mode context consistently to every reply.
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      if (result.mode === undefined) result.mode = this.session?.mode;
      if (result.backend === undefined) result.backend = backend.name;
      if (result.adapter === undefined && this.session?.adapter !== undefined) result.adapter = this.session.adapter;
    }
    return result;
  }

  async status() {
    const base = {
      agent: { name: 'minecraft-agent-mux', version: this.config.version, root: this.config.root, pid: process.pid, time: nowIso() },
      connected: false,
      mode: null,
      backend: null,
      session: null,
      adapters: this.registry.list(),
      cache: { file: this.config.cacheFile, entries: this.cache.list().length, servers: this.cache.list().map((c) => ({ key: c.key, mode: c.mode, backend: c.backend, checkedAt: c.checkedAt, expiresAt: c.expiresAt, reason: c.reason })) },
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
    };
    if (!this.backend) return base;
    let bs;
    try {
      bs = typeof this.backend.status === 'function' ? await this.backend.status() : await this.backend.state();
    } catch (e) {
      bs = { statusError: e.message };
    }
    return {
      ...base,
      ...bs,
      connected: true,
      mode: this.session.mode,
      backend: this.session.backend,
      adapter: this.session.adapter,
      session: this.session,
      decision: describeDecision(this.session.decision),
      capabilities: this.backend.capabilities(),
      lastProbeDigest: this.lastDecision?.probeDigest || null,
    };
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
