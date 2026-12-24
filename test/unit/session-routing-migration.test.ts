import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CODES, AgentError } from '../../src/shared/errors.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import {
  createSessionManager,
  type LegacyMineflayerBackendOptions,
} from '../../src/app/session-manager.ts';
import {
  AdapterRegistry,
  canonicalAdapterId,
  createDefaultRegistry,
  genericMarkerAdapter,
} from '../../src/runtime/session/adapters.ts';
import {
  createDefaultBackendRegistry,
  getBackendTraits,
  type MineflayerBackendCreateOptions,
} from '../../src/runtime/session/backend-registry.ts';
import { ServerCache } from '../../src/runtime/session/cache.ts';
import {
  ROOT,
  loadConfig,
  serverConfigFor,
  type ConfigOverrides,
} from '../../src/runtime/session/config.ts';
import {
  classifyPing,
  classifyProbeFailure,
  isMineflayerSupported,
  lookupVersion,
  probeServer,
  resolveClientVersion,
  serverListPing,
  versionForProtocol,
} from '../../src/runtime/session/probe.ts';
import {
  decideMode,
  describeDecision,
  parseRequestedMode,
} from '../../src/runtime/session/router.ts';
import { normalizeKeepAliveTimeoutMs } from '../../src/runtime/session/util.ts';

import * as legacyConfigNs from '../../src/legacy/config.js';
import * as legacyProbeNs from '../../src/legacy/core/probe.js';
import * as legacyRouterNs from '../../src/legacy/core/router.js';
import * as legacyAdaptersNs from '../../src/legacy/core/adapters.js';
import * as legacyCacheNs from '../../src/legacy/core/cache.js';
import * as legacyBackendNs from '../../src/legacy/core/backend-registry.js';

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, message = 'expected object'): UnknownRecord {
  if (!isRecord(value)) throw new Error(message);
  return value;
}

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'mc-session-routing-'));
}

function withEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('MC_AGENT_') || key === 'JAVA_HOME') saved.set(key, process.env[key]);
  }
  for (const key of saved.keys()) Reflect.deleteProperty(process.env, key);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const key of [...saved.keys()]) Reflect.deleteProperty(process.env, key);
    for (const [key, value] of saved) {
      if (value !== undefined) process.env[key] = value;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Legacy module views (read-only parity references)                          */
/* -------------------------------------------------------------------------- */

interface LegacyConfigModule {
  ROOT: string;
  loadConfig(overrides?: Record<string, unknown>): unknown;
  serverConfigFor(config: unknown, host: unknown, port: unknown): unknown;
}

const legacyConfig = legacyConfigNs as unknown as LegacyConfigModule;

interface LegacyProbeModule {
  classifyPing(ping: unknown): unknown;
  classifyProbeFailure(reason: unknown, errCode?: unknown, ctx?: Record<string, unknown>): unknown;
  resolveClientVersion(options: { readonly requested?: unknown; readonly ping?: unknown }): unknown;
  lookupVersion(input: unknown): unknown;
  versionForProtocol(protocol: unknown): unknown;
  isMineflayerSupported(version: unknown): boolean;
  probeServer(options: Record<string, unknown>): Promise<unknown>;
}

const legacyProbe = legacyProbeNs as unknown as LegacyProbeModule;

interface LegacyRouterModule {
  decideMode(options: Record<string, unknown>): unknown;
  parseRequestedMode(mode?: unknown): unknown;
  describeDecision(decision: unknown): unknown;
}

const legacyRouter = legacyRouterNs as unknown as LegacyRouterModule;

interface LegacyAdapterMatch {
  readonly id: string;
  readonly confidence: number;
  readonly evidence: readonly string[];
  readonly reason: string;
  readonly priority: number;
}

interface LegacyAdapterRegistry {
  get(id: string): { readonly id: string; readonly priority?: number; readonly backend?: string } | null;
  list(): { readonly id: string }[];
  match(ctx: unknown): LegacyAdapterMatch[];
  pickForProbe(ctx: { readonly ping?: unknown; readonly classification?: unknown }): { readonly id?: string; readonly install?: unknown } | null;
}

interface LegacyAdaptersModule {
  AdapterRegistry: new (adapters?: readonly unknown[]) => LegacyAdapterRegistry;
  genericMarkerAdapter(id: string): Record<string, unknown>;
  canonicalAdapterId(id: string): string;
}

const legacyAdapters = legacyAdaptersNs as unknown as LegacyAdaptersModule;
const LegacyAdapterRegistryCtor = legacyAdapters.AdapterRegistry;

interface LegacyCacheEntry extends UnknownRecord {
  readonly mode?: unknown;
}

interface LegacyCacheLike {
  get(host: unknown, port: unknown, options?: { readonly ttlMs?: number; readonly now?: number; readonly ignoreExpiry?: boolean }): LegacyCacheEntry | null;
  set(host: unknown, port: unknown, options: { readonly probe: unknown; readonly decision: unknown; readonly source?: string; readonly ttlMs?: number }): LegacyCacheEntry;
  invalidate(host: unknown, port: unknown): boolean;
  list(): LegacyCacheEntry[];
  clear(): void;
}

const LegacyServerCache = legacyCacheNs.ServerCache as unknown as new (
  file: string,
  options?: { readonly ttlMs?: number },
) => LegacyCacheLike;

interface LegacyRegistryLike {
  list(): string[];
  get(name: string): { readonly traits?: UnknownRecord } | null;
  getTraits(nameOrBackend: unknown): UnknownRecord;
}

const legacyCreateBackendRegistry = legacyBackendNs.createDefaultBackendRegistry as unknown as () => LegacyRegistryLike;

/* -------------------------------------------------------------------------- */
/* Config tests                                                               */
/* -------------------------------------------------------------------------- */

void test('config: defaults, root paths, probe/headlessmc/memory fields and keep-alive helper', () => {
  const dir = makeTempDir();
  try {
    withEnv({}, () => {
      const config = loadConfig({ runDir: dir, serversConfigFile: path.join(dir, 'missing-servers.json') });
      assert.equal(config.root, ROOT);
      assert.equal(config.root, legacyConfig.ROOT);
      assert.equal(config.runDir, dir);
      assert.equal(config.logsDir, path.join(dir, 'logs'));
      assert.equal(config.screenshotsDir, path.join(dir, 'screenshots'));
      assert.equal(config.stateDir, path.join(dir, 'state'));
      assert.equal(config.evidenceDir, path.join(ROOT, 'evidence'));
      assert.equal(config.cacheFile, path.join(dir, 'state', 'server-cache.json'));
      assert.equal(config.cacheTtlMs, 6 * 60 * 60 * 1000);
      assert.equal(config.http.host, '127.0.0.1');
      assert.equal(config.http.port, 8767);
      assert.deepEqual(config.probe, { timeoutMs: 5000, loginProbe: true, probeTimeoutMs: 15000, spawnWaitMs: 8000 });
      assert.equal(config.defaults.mode, 'auto');
      assert.equal(config.defaults.username, 'AgentBot');
      assert.equal(config.defaults.version, null);
      assert.equal(config.defaults.auth, 'offline');
      assert.equal(config.defaults.keepAliveTimeoutMs, null);
      assert.equal(config.navigation.engine, 'mcagent-a-star');
      assert.equal(config.navigation.requestedEngine, 'mcagent-a-star');
      assert.equal(config.navigation.guard['dangerHealth'], 10);
      assert.equal(config.navigation.guard['stuckMs'], 6000);
      assert.equal(config.headlessmc.enabled, true);
      assert.equal(config.headlessmc.runtime, 'auto');
      assert.equal(config.headlessmc.mcVersion, '1.21.1');
      assert.equal(config.headlessmc.loader, 'neoforge');
      assert.equal(config.headlessmc.profile, 'mc-agent-neoforge');
      assert.equal(config.headlessmc.javaHome, null);
      assert.deepEqual(config.headlessmc.extraMods, []);
      assert.equal(config.headlessmc.baritone.enabled, false);
      assert.equal(config.headlessmc.baritone.install, false);
      assert.ok(path.isAbsolute(config.headlessmc.baritone.jar));
      assert.equal(config.memory.maxExperiences, 500);
      assert.equal(config.memory.maxEpisodes, 2000);
      assert.equal(config.memory.embedding.mode, 'auto');
      assert.equal(config.memory.embedding.model, 'text-embedding-3-small');
      assert.equal(config.memory.embedding.timeoutMs, 8000);
      assert.equal(config.version, '0.1.0');
      assert.ok(existsSync(config.logsDir));
      assert.ok(existsSync(config.stateDir));
    });

    assert.equal(normalizeKeepAliveTimeoutMs(undefined), null);
    assert.equal(normalizeKeepAliveTimeoutMs(null), null);
    assert.equal(normalizeKeepAliveTimeoutMs(''), null);
    assert.equal(normalizeKeepAliveTimeoutMs(0), 0);
    assert.equal(normalizeKeepAliveTimeoutMs(1000), 1000);
    assert.equal(normalizeKeepAliveTimeoutMs(600000), 600000);
    for (const bad of [-1, 500, 999, 600001, 1500.5, Number.NaN, Number.POSITIVE_INFINITY, true, false, 'abc']) {
      assert.throws(() => normalizeKeepAliveTimeoutMs(bad), RangeError);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('config: environment/server-file/override precedence matches legacy and serverConfigFor handles IPv6', () => {
  const dir = makeTempDir();
  try {
    const serversFile = path.join(dir, 'servers.json');
    writeFileSync(serversFile, JSON.stringify({
      defaults: { username: 'FileBot', mode: 'mineflayer', version: '1.20.6', keepAliveTimeoutMs: 120000 },
      headlessmc: {
        enabled: false,
        env: { FOO: 'bar' },
        baritone: { install: false },
        mcVersion: '1.20.1',
      },
      navigation: { engine: 'legacy-engine', guard: { stuckMs: 9999 } },
      servers: {
        'example.com:25565': { username: 'SrvBot' },
        '[::1]:25570': { username: 'Loopback' },
        '*': { username: 'StarBot' },
      },
      moddedRegistry: { url: 'http://127.0.0.1:1' },
      modGuides: ['guide-a'],
      memory: { maxEpisodes: 42, embedding: { mode: 'local', model: 'm1' } },
    }));

    withEnv({
      MC_AGENT_MODE: 'headlessmc',
      MC_AGENT_USERNAME: 'EnvBot',
      MC_AGENT_AUTH: 'microsoft',
      MC_AGENT_PORT: '9001',
      MC_AGENT_HOST: '0.0.0.0',
      MC_AGENT_CACHE_TTL_MS: '1234',
      MC_AGENT_HMC_RUNTIME: 'jar',
      MC_AGENT_HMC_PROFILE: 'env-profile',
      MC_AGENT_NAV_STUCK_MS: '8888',
      MC_AGENT_EPISODE_MAX: '77',
    }, () => {
      const overrides: ConfigOverrides = {
        runDir: dir,
        serversConfigFile: serversFile,
        http: { port: 0 },
        probe: { loginProbe: false, timeoutMs: 321, probeTimeoutMs: 654 },
        defaults: { username: 'OverrideBot' },
        navigation: { guard: { stuckMs: 777 } },
      };
      const config = loadConfig(overrides);
      assert.equal(config.http.host, '0.0.0.0');
      assert.equal(config.http.port, 0);
      assert.equal(config.probe.loginProbe, false);
      assert.equal(config.probe.timeoutMs, 321);
      assert.equal(config.probe.probeTimeoutMs, 654);
      assert.equal(config.defaults.username, 'OverrideBot');
      assert.equal(config.defaults.mode, 'mineflayer');
      assert.equal(config.defaults.auth, 'microsoft');
      assert.equal(config.defaults.version, '1.20.6');
      assert.equal(config.defaults.keepAliveTimeoutMs, 120000);
      assert.equal(config.navigation.engine, 'mcagent-a-star');
      assert.equal(config.navigation.requestedEngine, 'legacy-engine');
      assert.equal(config.navigation.guard['stuckMs'], 777);
      assert.equal(config.headlessmc.enabled, false);
      assert.equal(config.headlessmc.runtime, 'jar');
      assert.equal(config.headlessmc.mcVersion, '1.20.1');
      assert.equal(config.headlessmc.profile, 'env-profile');
      assert.equal(config.headlessmc.env['FOO'], 'bar');
      assert.equal(config.headlessmc.baritone.install, false);
      assert.equal(config.memory.maxEpisodes, 42);
      assert.equal(config.memory.embedding.mode, 'local');
      assert.equal(config.memory.embedding.model, 'm1');
      assert.deepEqual(config.modGuides, ['guide-a']);
      assert.equal(asRecord(config.moddedRegistry)['url'], 'http://127.0.0.1:1');
      assert.equal(config.cacheTtlMs, 1234);
      assert.equal(serverConfigFor(config, 'EXAMPLE.com', 25565)['username'], 'SrvBot');
      assert.equal(serverConfigFor(config, '::1', 25570)['username'], 'Loopback');
      assert.equal(serverConfigFor(config, 'unknown.example', 25565)['username'], 'StarBot');
      assert.equal(serverConfigFor(config, 'example.com:25565', 25565)['username'], 'SrvBot');
      assert.deepEqual(serverConfigFor(config, 'missing.example', 9999), { username: 'StarBot' });

      const legacy = legacyConfig.loadConfig(overrides);
      assert.deepEqual(config, legacy);
      assert.deepEqual(serverConfigFor(config, '::1', 25570), legacyConfig.serverConfigFor(legacy, '::1', 25570));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Local fake SLP server                                                      */
/* -------------------------------------------------------------------------- */

interface FakeSlpHandle {
  readonly port: number;
  close(): Promise<void>;
}

function encodeTestVarInt(value: number): Buffer {
  let current = value | 0;
  const out: number[] = [];
  do {
    let byte = current & 0x7f;
    current >>>= 7;
    if (current !== 0) byte |= 0x80;
    out.push(byte);
  } while (current !== 0);
  return Buffer.from(out);
}

function readTestVarInt(buf: Buffer, offset = 0): { readonly value: number; readonly next: number } | null {
  let result = 0;
  let shift = 0;
  let index = offset;
  for (;;) {
    if (index >= buf.length) return null;
    const byte = buf[index];
    if (byte === undefined) return null;
    result |= (byte & 0x7f) << shift;
    index += 1;
    if ((byte & 0x80) === 0) return { value: result, next: index };
    shift += 7;
    if (shift > 35) return null;
  }
}

function encodeStatusResponse(response: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(response), 'utf8');
  const body = Buffer.concat([encodeTestVarInt(0), encodeTestVarInt(json.length), json]);
  return Buffer.concat([encodeTestVarInt(body.length), body]);
}

async function startFakeSlpServer(response: unknown): Promise<FakeSlpHandle> {
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 0 && buf[0] === 0xfe) {
        socket.destroy();
        return;
      }
      for (;;) {
        const length = readTestVarInt(buf, 0);
        if (length === null || buf.length < length.next + length.value) return;
        const body = buf.subarray(length.next, length.next + length.value);
        buf = buf.subarray(length.next + length.value);
        const packetId = readTestVarInt(body, 0);
        if (packetId?.value !== 0x00) continue;
        let offset = packetId.next;
        const protocol = readTestVarInt(body, offset);
        if (protocol === null) return;
        offset = protocol.next;
        const hostLength = readTestVarInt(body, offset);
        if (hostLength === null) return;
        offset = hostLength.next + hostLength.value + 2;
        const nextState = readTestVarInt(body, offset);
        if (nextState === null) return;
        if (nextState.value === 2) {
          socket.destroy();
          return;
        }
        if (nextState.value === 1) {
          socket.write(encodeStatusResponse(response));
          return;
        }
      }
    });
    socket.on('error', () => undefined);
  });
  const sockets = new Set<net.Socket>();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { resolve(); });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake SLP server has no port');
  return {
    port: address.port,
    close: async (): Promise<void> => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => { resolve(); });
      });
    },
  };
}

async function getClosedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => { resolve(); }));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  return port;
}

/* -------------------------------------------------------------------------- */
/* Probe tests                                                                */
/* -------------------------------------------------------------------------- */

void test('probe: local fake SLP server reports version/protocol/MOTD and skips unsupported login probes', async () => {
  const handle = await startFakeSlpServer({
    version: { name: '1.21.1', protocol: 767 },
    players: { online: 3, max: 20, sample: [{ name: 'Alice' }, { name: 'Bob' }] },
    description: { text: 'A local fake SLP server' },
    enforcesSecureChat: true,
    isModded: false,
  });
  try {
    const ping = await serverListPing({ host: '127.0.0.1', port: handle.port, timeoutMs: 1000 });
    assert.equal(ping.ok, true);
    assert.ok(ping.ok);
    assert.equal(ping.version.name, '1.21.1');
    assert.equal(ping.version.protocol, 767);
    assert.equal(ping.players.online, 3);
    assert.equal(ping.players.max, 20);
    assert.deepEqual(ping.players.sample, ['Alice', 'Bob']);
    assert.equal(ping.descriptionText, 'A local fake SLP server');
    assert.equal(ping.legacy, false);
    assert.equal(ping.isModded, false);
    assert.ok(ping.latencyMs >= 0);

    const requested = await probeServer({
      host: '127.0.0.1',
      port: handle.port,
      version: '1.21.1',
      timeoutMs: 1000,
      loginProbe: false,
    });
    assert.equal(requested.ping.ok, true);
    assert.equal(requested.classification.family, 'vanilla');
    assert.equal(requested.classification.modded, false);
    assert.equal(requested.classification.mcVersion, '1.21.1');
    assert.equal(requested.classification.protocol, 767);
    assert.equal(requested.clientVersion.version, '1.21.1');
    assert.equal(requested.clientVersion.source, 'requested');
    assert.equal(requested.clientVersion.supported, true);
    assert.equal(requested.loginProbe, null);
    assert.ok(requested.durationMs >= 0);

    const auto = await probeServer({ host: '127.0.0.1', port: handle.port, timeoutMs: 1000, loginProbe: false });
    assert.equal(auto.clientVersion.source, 'ping');
    assert.equal(auto.clientVersion.version, '1.21.1');
    assert.equal(auto.clientVersion.protocol, 767);
    assert.equal(auto.clientVersion.supported, true);
  } finally {
    await handle.close();
  }

  const unsupported = await startFakeSlpServer({
    version: { name: '99.99.99', protocol: 9999 },
    players: { online: 0, max: 20 },
    description: 'future server',
  });
  try {
    const result = await probeServer({
      host: '127.0.0.1',
      port: unsupported.port,
      timeoutMs: 1000,
      loginProbe: true,
      probeTimeoutMs: 300,
    });
    const skipped = result.loginProbe;
    assert.ok(skipped !== null);
    assert.equal(skipped.outcome, 'skipped');
    assert.equal(skipped.failureKind, 'unsupported-version');
    assert.equal(result.clientVersion.supported, false);
  } finally {
    await unsupported.close();
  }
});

void test('probe: local login probe gets non-joined result when server closes login, unreachable errors are structured', async () => {
  const handle = await startFakeSlpServer({
    version: { name: '1.21.1', protocol: 767 },
    players: { online: 0, max: 20 },
    description: 'login-closing fake',
  });
  try {
    const result = await probeServer({
      host: '127.0.0.1',
      port: handle.port,
      version: '1.21.1',
      timeoutMs: 1000,
      loginProbe: true,
      probeTimeoutMs: 1200,
    });
    const loginProbe = result.loginProbe;
    assert.ok(loginProbe !== null);
    assert.notEqual(loginProbe.outcome, 'joined');
    assert.notEqual(loginProbe.outcome, 'login-only');
    assert.ok(loginProbe.failureKind !== null);
    if ('durationMs' in loginProbe) assert.ok(loginProbe.durationMs >= 0);
  } finally {
    await handle.close();
  }

  const closedPort = await getClosedPort();
  const failedPing = await serverListPing({ host: '127.0.0.1', port: closedPort, timeoutMs: 200 });
  assert.equal(failedPing.ok, false);
  assert.ok(!failedPing.ok);
  assert.ok(failedPing.error.message.length > 0);
  assert.ok(failedPing.error.code.length > 0);
  const failedProbe = await probeServer({
    host: '127.0.0.1',
    port: closedPort,
    timeoutMs: 200,
    loginProbe: true,
    probeTimeoutMs: 300,
  });
  assert.equal(failedProbe.ping.ok, false);
  assert.equal(failedProbe.classification.family, 'unreachable');
  assert.equal(failedProbe.loginProbe, null);
});

void test('probe: classification, failure kinds and version helpers match legacy inputs', () => {
  const makePing = (raw: UnknownRecord): UnknownRecord => ({
    ok: true,
    host: '127.0.0.1',
    port: 25565,
    latencyMs: 10,
    legacy: false,
    raw,
    version: raw['version'],
    players: raw['players'] ?? {},
    descriptionText: 'mock description',
  });

  const inputs: UnknownRecord[] = [
    { version: { name: '1.21.1', protocol: 767 }, players: { online: 0, max: 8 }, description: 'plain vanilla' },
    { isModded: true, version: { name: '1.21.1', protocol: 767 }, description: 'modded test' },
    { version: { name: '1.21.1', protocol: 767 }, forgeData: { fmlNetworkVersion: 4, channels: ['neoforge:network'], mods: [{ modId: 'neoforge', modmarker: '21.1.248' }] } },
    { version: { name: '1.20.1', protocol: 763 }, forgeData: { fmlNetworkVersion: 3, channels: ['fml:handshake'], mods: [{ modId: 'forge', modmarker: '47.3.0' }] } },
    { version: { name: 'Youer 1.21.1', protocol: 767 }, description: '千灯纪 Youer test' },
    { version: { name: 'Paper 1.20.6', protocol: 766 }, description: 'A Paper server' },
    { version: { name: '1.21.1', protocol: 767 }, description: 'mock [minecraftagentmux:adapter=mock-compat] [minecraftagentmux:bridge=21170]' },
    { version: { name: '1.21.1', protocol: 767 }, description: 'old jar [mc-agent:adapter=mcagent-compat]' },
  ];
  for (const raw of inputs) {
    const ping = makePing(raw);
    assert.deepEqual(classifyPing(ping), legacyProbe.classifyPing(ping));
  }
  assert.deepEqual(classifyPing({ ok: false }), legacyProbe.classifyPing({ ok: false }));
  assert.equal(classifyPing({ ok: false }).family, 'unreachable');

  const failureCases: readonly (readonly [unknown, unknown?, Record<string, unknown>?])[] = [
    ['You are trying to connect to a server that is running NeoForge, but you are not.'],
    ['You are not white-listed on this server!'],
    ['Outdated client! Please use 1.21.1'],
    ['kicked (empty reason)', undefined, { stage: 'configuration', modded: true }],
    ['kicked (empty reason)', undefined, { stage: 'configuration', modded: false }],
    ['', 'ETIMEDOUT'],
    ['socketClosed'],
    ['Online mode is enabled, please authenticate'],
  ];
  for (const [reason, code, ctx] of failureCases) {
    assert.equal(
      classifyProbeFailure(reason, code, ctx),
      legacyProbe.classifyProbeFailure(reason, code, ctx),
    );
  }
  assert.equal(classifyProbeFailure('You are trying to connect to a server that is running NeoForge, but you are not.'), 'modded-reject');
  assert.equal(classifyProbeFailure('You are not white-listed on this server!'), 'whitelist');

  assert.equal(versionForProtocol(767)?.minecraftVersion, '1.21.1');
  assert.deepEqual(lookupVersion('1.20.6'), { minecraftVersion: '1.20.6', protocol: 766, majorVersion: '1.20' });
  assert.deepEqual(lookupVersion('1.20.6'), legacyProbe.lookupVersion('1.20.6'));
  assert.equal(isMineflayerSupported('1.21.1'), true);
  assert.equal(isMineflayerSupported('99.99.99'), false);
  assert.equal(isMineflayerSupported('99.99.99'), legacyProbe.isMineflayerSupported('99.99.99'));
  const resolved = resolveClientVersion({ requested: null, ping: makePing({ version: { name: '1.21.1', protocol: 767 } }) });
  assert.equal(resolved.version, '1.21.1');
  assert.equal(resolved.supported, true);
  assert.equal(resolved.source, 'ping');
  assert.deepEqual(resolved, legacyProbe.resolveClientVersion({ requested: null, ping: makePing({ version: { name: '1.21.1', protocol: 767 } }) }));
});

void test('probe: probeServer output matches legacy for a local fake SLP server', async () => {
  const handle = await startFakeSlpServer({
    version: { name: '1.21.1', protocol: 767 },
    players: { online: 1, max: 10 },
    description: { text: 'parity server' },
  });
  try {
    const normalized = (probe: unknown): UnknownRecord => {
      const record = asRecord(probe);
      const ping = asRecord(record['ping']);
      return { ...record, probedAt: 'fixed', durationMs: 0, ping: { ...ping, latencyMs: 0 } };
    };
    const opts = { host: '127.0.0.1', port: handle.port, timeoutMs: 1000, loginProbe: false };
    const fresh = await probeServer(opts);
    const old = await legacyProbe.probeServer(opts);
    assert.deepEqual(normalized(fresh), normalized(old));
  } finally {
    await handle.close();
  }
});

/* -------------------------------------------------------------------------- */
/* Router tests                                                               */
/* -------------------------------------------------------------------------- */

function mkProbe(options: {
  readonly family?: string;
  readonly modded?: boolean;
  readonly hybrid?: boolean;
  readonly mcVersion?: string;
  readonly protocol?: number;
  readonly markers?: readonly string[];
  readonly pingOk?: boolean;
  readonly loginOutcome?: string | null;
  readonly loginStage?: string;
  readonly failureKind?: string | null;
  readonly loginReason?: string | null;
  readonly software?: string | null;
  readonly supported?: boolean;
} = {}): UnknownRecord {
  const {
    family = 'vanilla', modded = false, hybrid = false, mcVersion = '1.21.1', protocol = 767,
    markers = [], pingOk = true, loginOutcome = 'joined', loginStage = 'spawn', failureKind = null,
    loginReason = null, software = null, supported = true,
  } = options;
  return {
    host: '127.0.0.1',
    port: 25565,
    probedAt: new Date().toISOString(),
    durationMs: 100,
    ping: pingOk
      ? { ok: true, latencyMs: 10, version: { name: mcVersion, protocol }, players: { online: 0, max: 20 }, descriptionText: 'test' }
      : { ok: false, error: { code: 'ECONNREFUSED', message: 'connection refused' } },
    classification: {
      family,
      modded,
      hybrid,
      evidence: [`family=${family}`, ...(modded ? ['modded'] : [])],
      mcVersion,
      protocol,
      versionName: mcVersion,
      motd: 'test',
      adapterMarkers: [...markers],
      serverSoftware: software,
    },
    clientVersion: { version: mcVersion, protocol, source: 'ping', supported },
    loginProbe: pingOk && loginOutcome !== null
      ? { outcome: loginOutcome, stage: loginStage, failureKind, reason: loginReason, username: 'probe', version: mcVersion, protocol, durationMs: 500, events: [] }
      : null,
  };
}

void test('router: auto route chooses adapted/mineflayer/headlessmc and surfaces auth/unreachable/disabled rules', () => {
  const registry = createDefaultRegistry();
  const config = { headlessmc: { enabled: true } };
  const decide = (probe: UnknownRecord, extra: Record<string, unknown> = {}): UnknownRecord =>
    asRecord(decideMode({ probe, registry, requestedMode: 'auto', config, ...extra }));

  const vanilla = decide(mkProbe());
  assert.equal(vanilla['mode'], 'mineflayer');
  assert.equal(vanilla['backend'], 'mineflayer');
  assert.equal(vanilla['override'], false);

  const neo = decide(mkProbe({ family: 'neoforge', modded: true }));
  assert.equal(neo['mode'], 'adapted:neoforge-bot-compat');
  assert.equal(neo['adapter'], 'neoforge-bot-compat');

  const rejected = decide(mkProbe({ family: 'neoforge', modded: true, loginOutcome: 'rejected', loginStage: 'configuration', failureKind: 'modded-reject', loginReason: 'You are trying to connect to a server that is running NeoForge, but you are not.' }));
  assert.equal(rejected['mode'], 'headlessmc');
  assert.equal(rejected['backend'], 'headlessmc');

  const unsupported = decide(mkProbe({ mcVersion: '99.1', protocol: 9999, loginOutcome: 'skipped', failureKind: 'unsupported-version', supported: false }));
  assert.equal(unsupported['mode'], 'headlessmc');

  const authRequired = decide(mkProbe({ loginOutcome: 'rejected', loginStage: 'login', failureKind: 'auth-required', loginReason: 'Online mode is enabled' }));
  assert.equal(authRequired['mode'], null);
  assert.equal(asRecord(authRequired['error'])['code'], CODES.MODE_NOT_AVAILABLE);
  assert.equal(authRequired['error'] !== undefined, true);

  const unreachable = decide(mkProbe({ pingOk: false, loginOutcome: null }));
  assert.equal(unreachable['mode'], null);
  assert.equal(asRecord(unreachable['error'])['code'], CODES.SERVER_UNREACHABLE);

  const whitelist = decide(mkProbe({ loginOutcome: 'rejected', failureKind: 'whitelist', loginStage: 'configuration', loginReason: 'You are not white-listed' }));
  assert.equal(whitelist['mode'], 'mineflayer');
  assert.match(String(whitelist['warning']), /not whitelisted/);

  const disabled = decide(mkProbe({ family: 'neoforge', modded: true, loginOutcome: 'rejected', failureKind: 'modded-reject' }), { config: { headlessmc: { enabled: false } } });
  assert.equal(asRecord(disabled['error'])['code'], CODES.MODE_NOT_AVAILABLE);

  const youer = decide(mkProbe({ family: 'youer', hybrid: true, software: 'Youer' }));
  assert.equal(youer['mode'], 'adapted:youer');
  const paper = decide(mkProbe({ family: 'paper', mcVersion: '1.20.6', protocol: 766, software: 'Paper/Purpur/Spigot' }));
  assert.equal(paper['mode'], 'adapted:paper-recipe-compat');

  const legacyMarker = decide(mkProbe({ family: 'neoforge', modded: true, markers: ['mcagent-compat'] }));
  assert.equal(legacyMarker['mode'], 'adapted:minecraftagentmux-compat');
  const generic = decide(mkProbe({ family: 'neoforge', modded: true, markers: ['mock-compat'] }));
  assert.equal(generic['mode'], 'adapted:mock-compat');

  const pingOnly = decide(mkProbe({ loginOutcome: null }));
  assert.equal(pingOnly['mode'], 'mineflayer');
  assert.match(String(pingOnly['warning']), /not tested/);
  const pingOnlyModded = decide(mkProbe({ loginOutcome: null, modded: true, family: 'neoforge' }));
  assert.equal(pingOnlyModded['mode'], 'headlessmc');

  const authMicrosoft = decide(mkProbe({ modded: true, markers: ['azalea-bridge'], loginOutcome: 'rejected', failureKind: 'auth-required' }), { auth: 'microsoft' });
  assert.equal(authMicrosoft['mode'], 'adapted:azalea-bridge');

  const broken = new AdapterRegistry([{ id: 'broken', match: (): null => { throw new Error('broken'); } }]);
  assert.equal(asRecord(decideMode({ registry: broken, probe: mkProbe(), config }))['mode'], 'mineflayer');
});

void test('router: manual overrides, parseRequestedMode, describeDecision and invalid inputs', () => {
  const registry = createDefaultRegistry();
  const config = { headlessmc: { enabled: true } };
  const probe = mkProbe({ family: 'neoforge', modded: true, loginOutcome: 'rejected', failureKind: 'modded-reject', loginStage: 'configuration', loginReason: 'NeoForge required' });

  const manual = asRecord(decideMode({ probe, registry, requestedMode: 'mineflayer', config }));
  assert.equal(manual['mode'], 'mineflayer');
  assert.equal(manual['override'], true);
  assert.match(String(manual['warning']), /probe indicates the protocol bot could not log in/);
  const hm = asRecord(decideMode({ probe, registry, requestedMode: 'headlessmc', config }));
  assert.equal(hm['mode'], 'headlessmc');
  const adapted = asRecord(decideMode({ probe, registry, requestedMode: 'adapted:azalea-bridge', config }));
  assert.equal(adapted['mode'], 'adapted:azalea-bridge');
  const custom = asRecord(decideMode({ probe, registry, requestedMode: 'adapted:my-custom', config }));
  assert.match(String(custom['warning']), /not registered/);
  const bad = asRecord(decideMode({ probe, registry, requestedMode: 'warp-drive', config }));
  assert.equal(asRecord(bad['error'])['code'], CODES.INVALID_ARGS);
  const manualPingFail = asRecord(decideMode({ probe: mkProbe({ pingOk: false, loginOutcome: null }), registry, requestedMode: 'headlessmc', config }));
  assert.equal(manualPingFail['mode'], 'headlessmc');
  assert.match(String(manualPingFail['warning']), /server ping failed|unreachable/i);
  const disabled = asRecord(decideMode({ probe: mkProbe(), registry, requestedMode: 'headlessmc', config: { headlessmc: { enabled: false } } }));
  assert.equal(asRecord(disabled['error'])['code'], CODES.MODE_NOT_AVAILABLE);

  assert.deepEqual(parseRequestedMode(undefined), legacyRouter.parseRequestedMode(undefined));
  for (const mode of ['auto', 'mineflayer', 'headlessmc', 'adapted:minecraftagentmux-compat', 'adapted:mcagent-compat', 'adapted:my-custom', 'adapted:', 'warp-drive', '']) {
    assert.deepEqual(parseRequestedMode(mode), legacyRouter.parseRequestedMode(mode));
  }
  assert.equal(parseRequestedMode('adapted:').kind, 'invalid');

  const decision = asRecord(decideMode({ probe: mkProbe(), registry, requestedMode: 'auto', config }));
  const summary = describeDecision({ ...decision, fromCache: true, checkedAt: 'now' });
  assert.equal(summary.fromCache, true);
  assert.equal(summary.checkedAt, 'now');
  for (const key of ['requestedMode', 'mode', 'backend', 'adapter', 'reason', 'confidence', 'evidence', 'probeDigest']) {
    assert.ok(key in summary, key);
  }
  assert.deepEqual(describeDecision(decision), legacyRouter.describeDecision(decision));
});

void test('router: decision parity with legacy across a representative probe matrix', () => {
  const newRegistry = createDefaultRegistry();
  const oldRegistry = new LegacyAdapterRegistryCtor();
  const config = { headlessmc: { enabled: true } };
  const probes: UnknownRecord[] = [
    mkProbe(),
    mkProbe({ loginOutcome: null }),
    mkProbe({ family: 'neoforge', modded: true }),
    mkProbe({ family: 'neoforge', modded: true, markers: ['mcagent-compat'] }),
    mkProbe({ family: 'neoforge', modded: true, loginOutcome: 'rejected', loginStage: 'configuration', failureKind: 'modded-reject' }),
    mkProbe({ family: 'paper', mcVersion: '1.20.6', protocol: 766, software: 'Paper/Purpur/Spigot' }),
    mkProbe({ family: 'youer', hybrid: true, software: 'Youer' }),
    mkProbe({ loginOutcome: 'rejected', failureKind: 'whitelist', loginStage: 'configuration' }),
    mkProbe({ loginOutcome: 'rejected', failureKind: 'auth-required' }),
    mkProbe({ pingOk: false, loginOutcome: null }),
    mkProbe({ loginOutcome: 'skipped', failureKind: 'unsupported-version', supported: false }),
    mkProbe({ family: 'neoforge', modded: true, markers: ['azalea-bridge'], loginOutcome: 'rejected', failureKind: 'whitelist' }),
  ];
  for (const probe of probes) {
    for (const requestedMode of ['auto', 'mineflayer', 'headlessmc', 'adapted:azalea-bridge', 'adapted:mcagent-compat', 'adapted:my-custom', 'warp-drive']) {
      const options = { registry: newRegistry, probe, requestedMode, config };
      assert.deepEqual(
        decideMode(options),
        legacyRouter.decideMode({ registry: oldRegistry, probe, requestedMode, config }),
      );
    }
  }
  assert.deepEqual(newRegistry.list().map((item) => item.id), oldRegistry.list().map((item) => item.id));
});

/* -------------------------------------------------------------------------- */
/* Adapter tests                                                              */
/* -------------------------------------------------------------------------- */

void test('adapters: registration, match priority, explicit markers, legacy aliases and genericMarkerAdapter', () => {
  const registry = createDefaultRegistry();
  assert.equal(registry.get('minecraftagentmux-compat')?.priority, 90);
  assert.equal(registry.get('minecraftagentmux-compat')?.backend, 'mineflayer');
  assert.equal(registry.get('mcagent-compat')?.id, 'minecraftagentmux-compat');
  assert.equal(canonicalAdapterId('mcagent-compat'), 'minecraftagentmux-compat');
  assert.equal(canonicalAdapterId('other'), 'other');
  assert.equal(registry.resolve('unknown-adapter').id, 'unknown-adapter');
  assert.equal(registry.resolve('unknown-adapter').unregistered, true);

  const probe = mkProbe({ family: 'neoforge', modded: true, markers: ['minecraftagentmux-compat'] });
  const pre = registry.pickForProbe({ ping: probe['ping'], classification: asRecord(probe['classification']) });
  assert.ok(pre !== null);
  assert.equal(pre.id, 'minecraftagentmux-compat');
  assert.equal(typeof pre.install, 'function');
  const vanillaProbe = mkProbe({ family: 'vanilla', modded: false, markers: ['minecraftagentmux-compat'] });
  assert.equal(registry.pickForProbe({ ping: vanillaProbe['ping'], classification: asRecord(vanillaProbe['classification']) }), null);
  const paper = mkProbe({ family: 'paper', mcVersion: '1.20.6', protocol: 766, software: 'Paper/Purpur/Spigot' });
  assert.equal(registry.pickForProbe({ ping: paper['ping'], classification: asRecord(paper['classification']) })?.id, 'paper-recipe-compat');

  const matches = registry.match({ classification: asRecord(probe['classification']), probe, ping: probe['ping'] });
  assert.equal(matches[0]?.id, 'minecraftagentmux-compat');
  assert.ok(matches.some((match) => match.id === 'neoforge-bot-compat'));
  const legacyMatches = new LegacyAdapterRegistryCtor().match({ classification: asRecord(probe['classification']), probe, ping: probe['ping'] });
  assert.deepEqual(
    matches.map(({ id, confidence, evidence, reason, priority }) => ({ id, confidence, evidence, reason, priority })),
    legacyMatches.map(({ id, confidence, evidence, reason, priority }) => ({ id, confidence, evidence, reason, priority })),
  );

  const generic = genericMarkerAdapter('mock-compat');
  assert.equal(generic.match?.({ classification: { adapterMarkers: ['mock-compat'] }, probe: { loginProbe: { outcome: 'joined' } } })?.matched, true);
  assert.equal(generic.priority, 50);
  assert.equal(generic.unregistered, true);

  const custom = new AdapterRegistry([]);
  custom.register({
    id: 'acme-compat',
    title: 'ACME',
    match: (ctx) => (asRecord(ctx.classification)['adapterMarkers'] !== undefined ? { matched: true, confidence: 0.9, evidence: ['marker acme'], reason: 'acme' } : null),
  });
  const customMatches = custom.match({ classification: { adapterMarkers: ['acme-compat'], modded: false }, probe: { loginProbe: { outcome: 'joined' } } });
  assert.equal(customMatches[0]?.id, 'acme-compat');
  assert.equal(customMatches.length, 1);
  assert.throws(() => custom.register({ id: 'acme-compat' }), /already registered/);
  assert.throws(() => custom.register({ id: 'Bad ID' }), /Invalid adapter id/);
  assert.equal(custom.list().length, 1);
  assert.equal(custom.list()[0]?.installsClientHooks, false);

  const all = registry.list();
  assert.equal(all.length, 5);
  const firstSummary = all[0];
  assert.ok(firstSummary !== undefined);
  assert.equal(firstSummary.mode, 'adapted:minecraftagentmux-compat');
  assert.equal(firstSummary.installsClientHooks, true);
});

/* -------------------------------------------------------------------------- */
/* ServerCache tests                                                          */
/* -------------------------------------------------------------------------- */

void test('ServerCache: expiry, invalidation, persistence, old schema compatibility and legacy parity', () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'server-cache.json');
    const probe = {
      host: '127.0.0.1',
      port: 25570,
      probedAt: new Date().toISOString(),
      durationMs: 42,
      ping: { ok: true, latencyMs: 3, version: { name: '1.21.1', protocol: 767 }, players: { online: 0, max: 8 }, descriptionText: 'x', raw: { secretLargeField: 'x'.repeat(1000) } },
      classification: { family: 'vanilla', modded: false, mcVersion: '1.21.1', adapterMarkers: [], evidence: ['e'] },
      clientVersion: { version: '1.21.1', protocol: 767, supported: true },
      loginProbe: { outcome: 'joined', stage: 'spawn', durationMs: 400, username: 'probe', events: ['a', 'b'] },
    };
    const decision = { mode: 'mineflayer', backend: 'mineflayer', adapter: null, reason: 'vanilla ok', evidence: ['ev1'], confidence: 0.92 };
    const cache = new ServerCache(file, { ttlMs: 60_000 });
    const entry = cache.set('127.0.0.1', 25570, { probe, decision });
    assert.equal(entry.mode, 'mineflayer');
    assert.equal(asRecord(entry.probe)['ping'] !== undefined, true);
    const slimPing = asRecord(asRecord(entry.probe)['ping']);
    assert.equal(slimPing['raw'], undefined);
    assert.equal(asRecord(asRecord(entry.probe)['loginProbe'])['outcome'], 'joined');

    const hit = cache.get('127.0.0.1', 25570, { now: Date.now() });
    assert.ok(hit !== null);
    assert.equal(hit.mode, 'mineflayer');
    assert.equal(hit.expired, undefined);

    const reloaded = new ServerCache(file, { ttlMs: 60_000 });
    assert.equal(reloaded.get('127.0.0.1', 25570)?.backend, 'mineflayer');
    assert.equal(reloaded.list().length, 1);
    assert.equal(reloaded.get('127.0.0.1', 25570, { now: Date.now() + 120_000 })?.expired, true);
    assert.equal(reloaded.get('127.0.0.1', 25570, { now: Date.now() + 120_000, ignoreExpiry: true })?.expired, undefined);
    assert.equal(ServerCache.key('LOCALHOST', '25570'), 'localhost:25570');
    assert.equal(reloaded.invalidate('127.0.0.1', 25570), true);
    assert.equal(reloaded.get('127.0.0.1', 25570), null);
    reloaded.set('a', 1, { probe, decision });
    reloaded.set('b', 2, { probe, decision });
    assert.equal(reloaded.list().length, 2);
    reloaded.clear();
    assert.equal(reloaded.list().length, 0);
    assert.ok(existsSync(file));

    // Old schema (no schema field, old entry shape) loads and remains readable.
    const oldFile = path.join(dir, 'old-cache.json');
    const oldEntry = {
      mode: 'mineflayer',
      backend: 'mineflayer',
      checkedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      probe,
    };
    writeFileSync(oldFile, JSON.stringify({ servers: { '127.0.0.1:25570': oldEntry } }));
    const oldLoaded = new ServerCache(oldFile);
    assert.equal(oldLoaded.get('127.0.0.1', 25570)?.mode, 'mineflayer');
    assert.equal(oldLoaded.get('127.0.0.1', 25570)?.expired, undefined);

    writeFileSync(oldFile, JSON.stringify({ schema: 1, servers: { '127.0.0.1:25570': { ...oldEntry, schema: 0, source: 'legacy' } } }));
    assert.equal(new ServerCache(oldFile).get('127.0.0.1', 25570)?.source, 'legacy');
    writeFileSync(oldFile, 'not-json');
    assert.equal(new ServerCache(oldFile).list().length, 0);

    // Parity with the legacy cache on the same probe/decision.
    const newCache = new ServerCache(path.join(dir, 'new-parity.json'), { ttlMs: 60_000 });
    const oldCache = new LegacyServerCache(path.join(dir, 'old-parity.json'), { ttlMs: 60_000 });
    const strip = (value: UnknownRecord): UnknownRecord => {
      const copy: UnknownRecord = { ...value };
      Reflect.deleteProperty(copy, 'checkedAt');
      Reflect.deleteProperty(copy, 'expiresAt');
      return copy;
    };
    const newEntry = newCache.set('127.0.0.1', 25570, { probe, decision });
    const oldEntryResult = oldCache.set('127.0.0.1', 25570, { probe, decision });
    assert.deepEqual(strip(newEntry), strip(oldEntryResult));
    assert.deepEqual(strip(newCache.get('127.0.0.1', 25570, { now: Date.now() }) ?? {}), strip(oldCache.get('127.0.0.1', 25570, { now: Date.now() }) ?? {}));
    assert.equal(newCache.invalidate('127.0.0.1', 25570), oldCache.invalidate('127.0.0.1', 25570));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Backend registry tests                                                     */
/* -------------------------------------------------------------------------- */

interface FakeBackend {
  readonly name: string;
  connected: boolean;
  inWorld: boolean;
  instance?: string;
  bot?: { entity?: unknown };
  version?: string;
  connectCalls: UnknownRecord[];
  stateCalls: number;
  connect(options: UnknownRecord): Promise<UnknownRecord>;
  state(): UnknownRecord;
}

function makeFakeBackend(name = 'mineflayer'): FakeBackend {
  const backend: FakeBackend = {
    name,
    connected: false,
    inWorld: false,
    connectCalls: [],
    stateCalls: 0,
    connect(options: UnknownRecord): Promise<UnknownRecord> {
      backend.connectCalls.push(options);
      backend.connected = true;
      backend.inWorld = true;
      return Promise.resolve({ connected: true });
    },
    state(): UnknownRecord {
      backend.stateCalls += 1;
      return { connected: backend.connected, inWorld: backend.inWorld };
    },
  };
  return backend;
}

void test('backend registry: default providers, traits, create factories, connect selection and version checks', async () => {
  const created: MineflayerBackendCreateOptions[] = [];
  const registry = createDefaultBackendRegistry({
    createMineflayerBackend: (options) => {
      created.push(options);
      return makeFakeBackend('mineflayer');
    },
  });
  assert.deepEqual(registry.list(), ['mineflayer', 'headlessmc']);
  assert.equal(registry.has('mineflayer'), true);
  assert.equal(registry.has('unknown'), false);
  assert.equal(registry.get('mineflayer')?.traits.launchesGameClient, false);
  assert.equal(registry.get('headlessmc')?.traits.launchesGameClient, true);
  assert.equal(registry.getTraits('headlessmc').dangerHealth, 10);
  assert.equal(getBackendTraits({ name: 'headlessmc' }).pollsBridgeEvents, true);

  const decision = { mode: 'mineflayer', adapter: null };
  const backend = registry.create('mineflayer', { decision, config: { a: 1 }, logger: console, probe: null });
  assert.equal(asRecord(backend)['traits'] !== undefined, true);
  assert.equal(created.length, 1);
  const firstCreated = created[0];
  assert.ok(firstCreated !== undefined);
  assert.equal(firstCreated.mode, 'mineflayer');
  assert.equal(firstCreated.adapter, null);
  assert.throws(() => registry.create('nope', { decision }), (error: unknown) => error instanceof AgentError && error.code === CODES.MODE_UNSUPPORTED);
  assert.throws(() => registry.register('x', {}), (error: unknown) => error instanceof AgentError && error.code === CODES.INVALID_ARGS);
  assert.throws(() => registry.register('', { create: () => null, connect: () => null }), (error: unknown) => error instanceof AgentError && error.code === CODES.INVALID_ARGS);

  const fake = makeFakeBackend();
  const ctx = {
    backend: fake,
    target: { host: '127.0.0.1', port: 25565 },
    req: { username: 'Bot', auth: 'offline', version: '1.21.1', keepAliveTimeoutMs: null },
    probe: { clientVersion: { version: '1.21.1' } },
    args: { timeoutMs: 123, spawnWaitMs: 456 },
    decision: { mode: 'mineflayer', backend: 'mineflayer' },
  };
  const info = await registry.connect(fake, ctx);
  assert.equal(asRecord(info)['state'] !== undefined, true);
  const fakeArgs = fake.connectCalls[0];
  assert.ok(fakeArgs !== undefined);
  assert.equal(fakeArgs['host'], '127.0.0.1');
  assert.equal(fakeArgs['username'], 'Bot');
  assert.equal(fakeArgs['version'], '1.21.1');
  assert.equal(fakeArgs['timeoutMs'], 123);
  assert.equal(fakeArgs['spawnWaitMs'], 456);
  assert.equal(fakeArgs['keepAliveTimeoutMs'], null);

  const missingVersion = makeFakeBackend();
  await assert.rejects(
    registry.connect(missingVersion, { ...ctx, backend: missingVersion, req: { username: 'Bot' }, probe: {} }),
    (error: unknown) => error instanceof AgentError && error.code === CODES.MODE_NOT_AVAILABLE,
  );
  const badVersion = makeFakeBackend();
  await assert.rejects(
    registry.connect(badVersion, { ...ctx, backend: badVersion, req: { username: 'Bot', version: '99.99.99' } }),
    (error: unknown) => error instanceof AgentError && error.code === CODES.MODE_NOT_AVAILABLE,
  );
  assert.equal(registry.isSessionReady(fake), false);
  fake.connected = true;
  fake.inWorld = true;
  fake.bot = { entity: {} };
  assert.equal(registry.isSessionReady(fake), true);
  assert.equal(registry.resolveVersion({ backend: { version: '1.21.1' } }), '1.21.1');
  assert.equal(registry.resolveVersion({ info: { version: '1.20.6' } }), '1.20.6');

  const hmc = makeFakeBackend('headlessmc');
  hmc.instance = 'inst';
  await registry.connect(hmc, { backend: hmc, target: { host: 'h', port: 1 }, args: { clientMods: ['a.jar'], timeoutMs: 9 } });
  const hmcArgs = hmc.connectCalls[0];
  assert.ok(hmcArgs !== undefined);
  assert.deepEqual(hmcArgs['clientMods'], ['a.jar']);
  assert.equal(hmcArgs['timeoutMs'], 9);
  assert.equal(registry.isSessionReady(hmc), true);

  const oldRegistry = legacyCreateBackendRegistry();
  assert.deepEqual(registry.list(), oldRegistry.list());
  for (const name of ['mineflayer', 'headlessmc']) {
    assert.deepEqual(registry.get(name)?.traits, oldRegistry.get(name)?.traits);
    assert.deepEqual(registry.getTraits(name), oldRegistry.getTraits(name));
  }
});

/* -------------------------------------------------------------------------- */
/* SessionManager default path test                                           */
/* -------------------------------------------------------------------------- */

class SessionManagerFakeBackend {
  readonly name = 'mineflayer';
  connected = false;
  inWorld = false;
  username = 'CfgBot';
  readonly connectCalls: UnknownRecord[] = [];
  readonly disconnectCalls: UnknownRecord[] = [];
  stateCalls = 0;

  connect(options: UnknownRecord): Promise<UnknownRecord> {
    this.connectCalls.push(options);
    this.connected = true;
    this.inWorld = true;
    if (typeof options['username'] === 'string') this.username = options['username'];
    return Promise.resolve({ connected: true });
  }

  disconnect(options: UnknownRecord = {}): Promise<UnknownRecord> {
    this.disconnectCalls.push(options);
    this.connected = false;
    this.inWorld = false;
    return Promise.resolve({ disconnected: true });
  }

  state(): UnknownRecord {
    this.stateCalls += 1;
    return {
      connected: this.connected,
      inWorld: this.inWorld,
      dimension: 'overworld',
      game: { dimension: 'minecraft:overworld' },
      username: this.username,
      health: 20,
    };
  }

  status(): UnknownRecord { return { ok: true, connected: this.connected, inWorld: this.inWorld, backend: 'mineflayer' }; }
  observe(): UnknownRecord { return { ok: true, state: this.state(), nearbyBlocks: { radius: 8, nonAir: 0 }, nearbyEntities: { entities: [] } }; }
  inventory(): UnknownRecord { return { ok: true, items: [], counts: {} }; }
}

void test('SessionManager default connector: new runtime stack connects via local fake SLP server, reuses and disconnects', async () => {
  const handle = await startFakeSlpServer({
    version: { name: '1.21.1', protocol: 767 },
    players: { online: 0, max: 20 },
    description: 'session-manager fake SLP',
  });
  const dir = makeTempDir();
  try {
    const backends: SessionManagerFakeBackend[] = [];
    const manager = createSessionManager({
      core: { platform: nodePlatform },
      runtimeOptions: { passive: { enabled: false } },
      config: {
        defaults: { username: 'CfgBot', auth: 'offline', version: null, keepAliveTimeoutMs: null },
        probe: { loginProbe: false, timeoutMs: 1000, probeTimeoutMs: 1000 },
        headlessmc: { enabled: true },
        cacheFile: path.join(dir, 'server-cache.json'),
        cacheTtlMs: 60_000,
        companion: { owner: { name: 'CfgOwner' } },
      },
      legacy: {
        createMineflayerBackend: () => {
          const backend = new SessionManagerFakeBackend();
          backends.push(backend);
          return backend;
        },
        createHeadlessMcBackend: () => {
          throw new Error('headlessmc must not be constructed for a vanilla mineflayer route');
        },
      },
    });

    const first = await manager.connect({ host: '127.0.0.1', port: handle.port, mode: 'auto' });
    assert.equal(first.connected, true);
    assert.equal(first.reused, false);
    assert.equal(first.mode, 'mineflayer');
    assert.equal(first.backend, 'mineflayer');
    assert.equal(first.username, 'CfgBot');
    assert.deepEqual(first.owner, { name: 'CfgOwner' });
    assert.equal(first.identity.serverKey, `127.0.0.1:${handle.port}`);
    assert.equal(first.identity.dimension, 'overworld');
    assert.equal(backends.length, 1);
    const firstBackend = backends[0];
    assert.ok(firstBackend !== undefined);
    assert.equal(firstBackend.connectCalls.length, 1);
    const connectArgs = firstBackend.connectCalls[0];
    assert.ok(connectArgs !== undefined);
    assert.equal(connectArgs['host'], '127.0.0.1');
    assert.equal(connectArgs['port'], handle.port);
    assert.equal(connectArgs['username'], 'CfgBot');
    assert.equal(connectArgs['auth'], 'offline');
    assert.equal(connectArgs['version'], '1.21.1');
    assert.equal(connectArgs['timeoutMs'], 45_000);
    assert.equal(connectArgs['spawnWaitMs'], 30_000);
    assert.equal(connectArgs['keepAliveTimeoutMs'], null);
    assert.equal(asRecord(first.decision)['mode'], 'mineflayer');
    assert.equal(asRecord(first.probe)['host'], '127.0.0.1');

    const second = await manager.connect({ host: '127.0.0.1', port: handle.port, mode: 'auto' });
    assert.equal(second.reused, true);
    assert.equal(second.runtime, first.runtime);
    assert.equal(backends.length, 1);

    const disconnected = await manager.disconnect({ reason: 'test done' });
    assert.equal(disconnected.ok, true);
    assert.equal(disconnected.wasConnected, true);
    assert.equal(disconnected.mode, 'mineflayer');
    assert.equal(firstBackend.disconnectCalls.length, 1);
    assert.deepEqual(firstBackend.disconnectCalls[0], { force: false });
    assert.equal(manager.current(), null);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('SessionManager default connector: new config loader path is used when configPath points at a servers file', async () => {
  const handle = await startFakeSlpServer({
    version: { name: '1.21.1', protocol: 767 },
    players: { online: 0, max: 20 },
    description: 'config path fake SLP',
  });
  const dir = makeTempDir();
  try {
    const serversFile = path.join(dir, 'servers.json');
    writeFileSync(serversFile, JSON.stringify({
      defaults: { username: 'FileBot', auth: 'offline' },
      servers: { [`127.0.0.1:${handle.port}`]: { username: 'ServerBot' } },
    }));
    const seen: LegacyMineflayerBackendOptions[] = [];
    const manager = createSessionManager({
      core: { platform: nodePlatform },
      runtimeOptions: { passive: { enabled: false } },
      configPath: serversFile,
      env: {
        get: (name: string): string | undefined => (name === 'MC_AGENT_RUN_DIR' ? dir : undefined),
      },
      legacy: {
        createMineflayerBackend: (options) => {
          seen.push(options);
          return new SessionManagerFakeBackend();
        },
      },
    });
    const result = await manager.connect({ host: '127.0.0.1', port: handle.port, loginProbe: false });
    assert.equal(result.username, 'ServerBot');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.config !== undefined, true);
    await manager.disconnect();
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
