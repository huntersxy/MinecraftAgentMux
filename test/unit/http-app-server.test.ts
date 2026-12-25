import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ClockPort, IdPort, LoggerPort } from '../../src/ports/platform.ts';
import type { SessionIdentity } from '../../src/ports/session.ts';
import { AgentError } from '../../src/shared/errors.ts';
import {
  createContextBroker,
  createMapService,
  perceptionScopeKey,
} from '../../src/modules/perception/index.ts';
import type { StreamAudience } from '../../src/modules/companion/index.ts';
import {
  PresetRegistry,
  type PresetManifest,
  type PresetRepository,
} from '../../src/modules/automation/index.ts';
import {
  createToolRuntime,
  defineTool,
  ToolRegistry,
  type McpToolDescriptor,
  type ToolCallContext,
  type ToolCallResult,
  type ToolRuntime,
} from '../../src/tools/core/index.ts';
import {
  createAppServer,
  MAX_APP_BODY_BYTES,
  type AppMcpOptions,
  type AppServer,
  type AppServerServices,
  type LayerApiServices,
  type LayerCompanion,
  type MapApiServices,
  type SessionControlPort,
} from '../../src/interfaces/http/index.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const SESSION: SessionIdentity = {
  serverKey: 'local',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'overworld',
};
const SCOPE_KEY = perceptionScopeKey(SESSION);

class FakeClock implements ClockPort {
  ms = Date.UTC(2026, 11, 24, 12, 0, 0);
  nowMs(): number {
    return this.ms;
  }
  nowIso(): string {
    return new Date(this.ms).toISOString();
  }
}

class FakeIds implements IdPort {
  #next = 0;
  uuid(): string {
    this.#next += 1;
    return `fake-id-${this.#next}`;
  }
}

interface LogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly extra?: unknown;
}

class CapturingLogger implements LoggerPort {
  readonly entries: LogEntry[] = [];

  #push(level: LogEntry['level'], message: string, extra?: unknown): void {
    this.entries.push({ level, message, ...(extra !== undefined ? { extra } : {}) });
  }
  debug(message: string, extra?: unknown): void {
    this.#push('debug', message, extra);
  }
  info(message: string, extra?: unknown): void {
    this.#push('info', message, extra);
  }
  warn(message: string, extra?: unknown): void {
    this.#push('warn', message, extra);
  }
  error(message: string, extra?: unknown): void {
    this.#push('error', message, extra);
  }
}

interface ToolFixture {
  readonly registry: ToolRegistry;
  readonly runtime: ToolRuntime;
}

function createToolFixture(): ToolFixture {
  const registry = new ToolRegistry();
  const echo = defineTool({
    name: 'echo',
    category: 'base',
    title: 'Echo',
    description: 'Echoes text and reports caller context.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
    inputSchema: z.object({ text: z.string().min(1) }),
  });
  registry.register(echo);
  registry.bind(echo, (args: { readonly text: string }, ctx: ToolCallContext) => ({
    echoed: args.text,
    audience: ctx.audience ?? null,
    callerId: ctx.caller?.id ?? null,
    callerSource: ctx.caller?.source ?? null,
    userId: ctx.caller?.userId ?? null,
    sessionServerKey: ctx.session?.serverKey ?? null,
    traceId: ctx.traceId ?? null,
  }));

  const image = defineTool({
    name: 'map_thumb',
    category: 'base',
    title: 'Map Thumbnail',
    description: 'Returns an explicit multi-content tool result.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
    inputSchema: z.object({}),
  });
  registry.register(image);
  registry.bind(image, (): ToolCallResult => ({
    content: [
      { type: 'text', text: 'legend: 1 hotspot' },
      { type: 'image', data: 'iVBORw==', mimeType: 'image/png' },
    ],
    structured: { markers: 1, width: 16, height: 16 },
  }));

  const chatOnly = defineTool({
    name: 'say',
    category: 'base',
    title: 'Say',
    description: 'Chat-only tool used to prove audience checks.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execution: { mode: 'read' },
    audiences: ['chat', 'admin'],
    inputSchema: z.object({ text: z.string() }),
  });
  registry.register(chatOnly);
  registry.bind(chatOnly, (args: { readonly text: string }) => ({ said: args.text }));

  const bounded = defineTool({
    name: 'bounded',
    category: 'base',
    title: 'Bounded',
    description: 'Requires an injected session identity.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
    inputSchema: z.object({}),
  });
  registry.register(bounded);
  registry.bind(bounded, (_args: unknown, ctx: ToolCallContext) => {
    if (ctx.session === undefined) {
      throw new AgentError('NOT_CONNECTED', 'A session identity is required');
    }
    return { dimension: ctx.session.dimension };
  });

  const failing = defineTool({
    name: 'needs_capability',
    category: 'base',
    title: 'Needs Capability',
    description: 'Always fails with a structured AgentError.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
    inputSchema: z.object({}),
  });
  registry.register(failing);
  registry.bind(failing, () => {
    throw new AgentError('CAPABILITY_UNAVAILABLE', 'Backend capability "waypoints" is unavailable');
  });

  return { registry, runtime: createToolRuntime({ registry }) };
}

function createMapServices(clock: FakeClock, logger?: CapturingLogger): MapApiServices {
  const service = createMapService({
    clock,
    scope: SESSION,
    source: { hotspots: (): readonly [] => [] },
  });
  return {
    clock,
    mapService: service,
    listScopes: () => [SESSION],
    ...(logger !== undefined ? { logger } : {}),
  };
}

class MemoryPresetRepository implements PresetRepository {
  readonly #byScope = new Map<string, Map<string, PresetManifest>>();

  list(scopeKey: string): Promise<PresetManifest[]> {
    return Promise.resolve([...(this.#byScope.get(scopeKey)?.values() ?? [])]);
  }
  get(scopeKey: string, name: string): Promise<PresetManifest | null> {
    return Promise.resolve(this.#byScope.get(scopeKey)?.get(name) ?? null);
  }
  upsert(scopeKey: string, preset: PresetManifest): Promise<void> {
    let scope = this.#byScope.get(scopeKey);
    if (scope === undefined) {
      scope = new Map<string, PresetManifest>();
      this.#byScope.set(scopeKey, scope);
    }
    scope.set(preset.name, preset);
    return Promise.resolve();
  }
  delete(scopeKey: string, name: string): Promise<boolean> {
    return Promise.resolve(this.#byScope.get(scopeKey)?.delete(name) ?? false);
  }
  setEnabled(scopeKey: string, name: string, enabled: boolean): Promise<PresetManifest | null> {
    const scope = this.#byScope.get(scopeKey);
    const existing = scope?.get(name);
    if (scope === undefined || existing === undefined) return Promise.resolve(null);
    const updated: PresetManifest = { ...existing, enabled };
    scope.set(name, updated);
    return Promise.resolve(updated);
  }
}

interface StreamHooks {
  readonly onOpen?: (audience: StreamAudience) => void;
  readonly onUnsubscribe?: () => void;
}

function createCompanion(hooks: StreamHooks = {}): LayerCompanion {
  return {
    summary: () => ({
      state: 'unbound',
      chat: null,
      worker: null,
      owner: 'Owner',
      posture: 'companion',
      enabled: true,
      autoResumePosture: false,
      chatPolicy: 'off',
      pendingDirectives: 0,
      unacknowledgedWakeups: 0,
      reportCount: 0,
      lastActivityAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
    }),
    submitDirective: () => Promise.reject(new Error('submitDirective not used in app server test')),
    acknowledgeDirective: () => Promise.reject(new Error('acknowledgeDirective not used')),
    deliverReport: () => Promise.reject(new Error('deliverReport not used')),
    stopWorker: () => Promise.reject(new Error('stopWorker not used')),
    openStream: (audience) => {
      hooks.onOpen?.(audience);
      return {
        audience,
        replay: [],
        unsubscribe: (): void => {
          hooks.onUnsubscribe?.();
        },
      };
    },
  };
}

function createLayerServices(
  clock: FakeClock,
  logger: CapturingLogger,
  hooks: StreamHooks = {},
): LayerApiServices {
  return {
    companion: createCompanion(hooks),
    context: createContextBroker({ clock, builtins: false, providers: [] }),
    presets: new PresetRegistry({
      repository: new MemoryPresetRepository(),
      clock,
      ids: new FakeIds(),
      builtinPresets: [],
      categories: [],
    }),
    clock,
    logger,
    identity: () => SESSION,
  };
}

type Optionalized<T> = { [K in keyof T]?: T[K] | undefined };

function buildServices(overrides: Optionalized<AppServerServices> = {}): AppServerServices {
  const clock = new FakeClock();
  const logger = new CapturingLogger();
  const tools = createToolFixture();
  const merged = new Map<string, unknown>(Object.entries({
    toolRuntime: tools.runtime,
    toolRegistry: tools.registry,
    map: createMapServices(clock, logger),
    layer: createLayerServices(clock, logger),
    status: () => ({ connected: false, mode: 'idle' }),
    version: 'test-1.0.0',
    logger,
    resolveCaller: (): ToolCallContext => ({ session: SESSION }),
  }));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) merged.delete(key);
    else merged.set(key, value);
  }
  return Object.fromEntries(merged) as unknown as AppServerServices;
}

interface RunningServer {
  readonly app: AppServer;
  readonly baseUrl: string;
  readonly port: number;
  readonly services: AppServerServices;
}

async function startServer(overrides: Optionalized<AppServerServices> = {}): Promise<RunningServer> {
  const services = buildServices(overrides);
  const app = await createAppServer(services, { host: '127.0.0.1', port: 0 });
  const address = await app.listen();
  assert.equal(address.host, '127.0.0.1');
  assert.ok(address.port > 0);
  assert.equal(address.url, `http://127.0.0.1:${address.port}`);
  return { app, baseUrl: address.url, port: address.port, services };
}

/* -------------------------------------------------------------------------- */
/* Assertion helpers                                                          */
/* -------------------------------------------------------------------------- */

async function readJson<T>(response: Response): Promise<T> {
  const value: unknown = await response.json();
  return value as T;
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, 'object');
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as Record<string, unknown>;
}

function asRecordArray(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value));
  const items: unknown[] = value;
  return items.map((entry) => asRecord(entry));
}

async function expectErrorEnvelope(
  response: Response,
  status: number,
  code: string,
): Promise<Record<string, unknown>> {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = asRecord(await readJson<unknown>(response));
  assert.equal(body['ok'], false);
  const error = asRecord(body['error']);
  assert.equal(error['code'], code);
  assert.equal(typeof error['message'], 'string');
  return body;
}

async function postJson(
  baseUrl: string,
  pathname: string,
  body?: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function postMcp(
  baseUrl: string,
  message: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(message),
  });
}

async function readMcpMessage(response: Response): Promise<Record<string, unknown>> {
  assert.equal(response.status, 200);
  const body = asRecord(await readJson<unknown>(response));
  assert.equal(body['jsonrpc'], '2.0');
  return body;
}

async function readMcpResult(response: Response): Promise<Record<string, unknown>> {
  const body = await readMcpMessage(response);
  assert.equal(body['error'], undefined);
  return asRecord(body['result']);
}

function initializeMessage(): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'http-app-test', version: '1.0.0' },
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Health, status, routing and server lifecycle                               */
/* -------------------------------------------------------------------------- */

void test('healthz/status envelopes and Node server lifecycle', async () => {
  const running = await startServer();
  const { app, baseUrl, port } = running;
  try {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(health.headers.get('cache-control'), 'no-store');
    const healthBody = asRecord(await readJson<unknown>(health));
    assert.equal(healthBody['ok'], true);
    assert.equal(healthBody['name'], 'minecraft-agent-mux');
    assert.equal(healthBody['phase'], 'http-app-server');
    assert.equal(healthBody['pid'], process.pid);
    assert.equal(healthBody['version'], 'test-1.0.0');
    assert.equal(typeof healthBody['uptimeMs'], 'number');
    assert.ok((healthBody['uptimeMs'] as number) >= 0);

    const status = await fetch(`${baseUrl}/api/status`);
    assert.equal(status.status, 200);
    assert.equal(status.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await readJson<unknown>(status), {
      ok: true,
      result: { connected: false, mode: 'idle' },
    });

    const methodNotAllowed = await fetch(`${baseUrl}/healthz`, { method: 'POST' });
    await expectErrorEnvelope(methodNotAllowed, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(methodNotAllowed.headers.get('allow'), 'GET');
    const statusNotAllowed = await fetch(`${baseUrl}/api/status`, { method: 'DELETE' });
    await expectErrorEnvelope(statusNotAllowed, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(statusNotAllowed.headers.get('allow'), 'GET');

    const unknown = await fetch(`${baseUrl}/api/unknown-route`);
    await expectErrorEnvelope(unknown, 404, 'NOT_FOUND');
    assert.equal(unknown.headers.get('content-type'), 'application/json; charset=utf-8');

    assert.equal(app.url, baseUrl);
    assert.equal(app.server.listening, true);
    // Repeated listen() while bound returns the same address.
    const again = await app.listen();
    assert.equal(again.url, baseUrl);
  } finally {
    await app.close();
  }
  assert.equal(app.url, undefined);
  assert.equal(app.server.listening, false);
  // close() is idempotent and rejects no one.
  await app.close();
  await assert.rejects(app.listen(), /closed/i);
  // The port is released: a fresh server can bind the exact same address.
  const second = await createAppServer(buildServices(), { host: '127.0.0.1', port });
  try {
    const address = await second.listen();
    assert.equal(address.port, port);
    assert.equal(address.url, baseUrl);
  } finally {
    await second.close();
  }
});

void test('/api/status without a provider returns the minimal envelope', async () => {
  const running = await startServer({ status: undefined });
  try {
    const response = await fetch(`${running.baseUrl}/api/status`);
    assert.equal(response.status, 200);
    const body = await readJson<Record<string, unknown>>(response);
    assert.deepEqual(body, { ok: true });
  } finally {
    await running.app.close();
  }
});

/* -------------------------------------------------------------------------- */
/* Map + layer forwarding                                                     */
/* -------------------------------------------------------------------------- */

void test('/api/map/* forwards to map API handlers (JSON, PNG, scopes, errors)', async () => {
  const running = await startServer();
  const { baseUrl } = running;
  try {
    const scene = await fetch(`${baseUrl}/api/map/scene?scopeKey=${encodeURIComponent(SCOPE_KEY)}`);
    assert.equal(scene.status, 200);
    assert.equal(scene.headers.get('cache-control'), 'no-store');
    const sceneBody = asRecord(await readJson<unknown>(scene));
    assert.equal(sceneBody['ok'], true);
    assert.equal(sceneBody['scopeKey'], SCOPE_KEY);
    assert.ok(Array.isArray(asRecord(sceneBody['scene'])['hotspots']));

    const image = await fetch(`${baseUrl}/api/map/image?scopeKey=${encodeURIComponent(SCOPE_KEY)}`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('cache-control'), 'no-store');
    assert.ok(Number(image.headers.get('x-map-width')) > 0);
    assert.ok(Number(image.headers.get('x-map-height')) > 0);
    const png = new Uint8Array(await image.arrayBuffer());
    assert.deepEqual([...png.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const scopes = await fetch(`${baseUrl}/api/map/scopes`);
    assert.equal(scopes.status, 200);
    const scopesBody = asRecord(await readJson<unknown>(scopes));
    assert.equal(scopesBody['ok'], true);
    const listed = asRecordArray(scopesBody['scopes']);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.['scopeKey'], SCOPE_KEY);

    // Wrong methods and unknown subroutes are answered by the map handler itself.
    const refreshGet = await fetch(`${baseUrl}/api/map/refresh`);
    await expectErrorEnvelope(refreshGet, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(refreshGet.headers.get('allow'), 'POST');
    const missing = await fetch(`${baseUrl}/api/map/not-a-route`);
    await expectErrorEnvelope(missing, 404, 'NOT_FOUND');
  } finally {
    await running.app.close();
  }
});

void test('layer/context/presets routes forward to layer API handlers', async () => {
  const running = await startServer();
  const { baseUrl } = running;
  try {
    const status = await fetch(`${baseUrl}/api/layers/status`);
    assert.equal(status.status, 200);
    assert.equal(status.headers.get('cache-control'), 'no-store');
    const statusBody = asRecord(await readJson<unknown>(status));
    assert.equal(statusBody['ok'], true);
    assert.equal(statusBody['state'], 'unbound');
    assert.equal(statusBody['owner'], 'Owner');
    assert.equal(statusBody['worker'], null);
    assert.equal(statusBody['latestReport'], null);

    const pack = await fetch(`${baseUrl}/api/context/pack?audience=plugin`);
    assert.equal(pack.status, 200);
    const packBody = asRecord(await readJson<unknown>(pack));
    assert.equal(packBody['ok'], true);
    assert.equal(packBody['audience'], 'plugin');
    assert.equal(packBody['scopeKey'], SCOPE_KEY);
    const packet = asRecord(packBody['packet']);
    assert.equal(packet['audience'], 'plugin');
    assert.ok(Array.isArray(packet['items']));
    assert.equal(typeof packet['generatedAt'], 'number');

    const presets = await fetch(`${baseUrl}/api/presets`);
    assert.equal(presets.status, 200);
    const presetsBody = asRecord(await readJson<unknown>(presets));
    assert.equal(presetsBody['ok'], true);
    assert.equal(presetsBody['scopeKey'], SCOPE_KEY);
    assert.deepEqual(presetsBody['presets'], []);

    const badAudience = await fetch(`${baseUrl}/api/context/pack`);
    await expectErrorEnvelope(badAudience, 400, 'INVALID_ARGS');
    const wrongMethod = await fetch(`${baseUrl}/api/presets`, { method: 'DELETE' });
    await expectErrorEnvelope(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(wrongMethod.headers.get('allow'), 'GET, POST');
  } finally {
    await running.app.close();
  }
});

void test('map/layer routes return structured 503 envelopes without injected services', async () => {
  const running = await startServer({ map: undefined, layer: undefined });
  const { baseUrl } = running;
  try {
    await expectErrorEnvelope(await fetch(`${baseUrl}/api/map/scene`), 503, 'MAP_UNAVAILABLE');
    await expectErrorEnvelope(
      await postJson(baseUrl, '/api/map/refresh', {}),
      503,
      'MAP_UNAVAILABLE',
    );
    await expectErrorEnvelope(await fetch(`${baseUrl}/api/layers/status`), 503, 'LAYER_UNAVAILABLE');
    await expectErrorEnvelope(
      await fetch(`${baseUrl}/api/context/pack?audience=chat`),
      503,
      'LAYER_UNAVAILABLE',
    );
    await expectErrorEnvelope(await fetch(`${baseUrl}/api/presets`), 503, 'LAYER_UNAVAILABLE');
  } finally {
    await running.app.close();
  }
});

/* -------------------------------------------------------------------------- */
/* POST /api/tool                                                             */
/* -------------------------------------------------------------------------- */

void test('POST /api/tool invokes ToolRuntime with resolved caller/session and returns results', async () => {
  const fixture = createToolFixture();
  const running = await startServer({
    toolRuntime: fixture.runtime,
    toolRegistry: fixture.registry,
    ownerIdentity: 'owner-1',
    resolveCaller: (): ToolCallContext => ({ session: SESSION, traceId: 'trace-http' }),
  });
  const { baseUrl } = running;
  try {
    const response = await postJson(
      baseUrl,
      '/api/tool',
      { tool: 'mc_echo', args: { text: 'hi' } },
      { 'x-mc-identity': 'alice' },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = asRecord(await readJson<unknown>(response));
    assert.equal(body['ok'], true);
    const result = asRecord(body['result']);
    const structured = asRecord(result['structured']);
    assert.deepEqual(structured, {
      echoed: 'hi',
      audience: 'worker',
      callerId: 'alice',
      callerSource: 'http',
      userId: 'owner-1',
      sessionServerKey: 'local',
      traceId: 'trace-http',
    });
    const content = asRecordArray(result['content']);
    assert.equal(content.length, 1);
    const firstBlock = content[0];
    assert.ok(firstBlock !== undefined);
    assert.equal(firstBlock['type'], 'text');
    assert.equal(firstBlock['text'], JSON.stringify(structured));

    // Short names are resolved by the registry/runtime (`name` alias accepted too).
    const shortName = await postJson(baseUrl, '/api/tool', { name: 'echo', args: { text: 'short' } });
    assert.equal(shortName.status, 200);
    const shortStructured = asRecord(asRecord(asRecord(await readJson<unknown>(shortName))['result'])['structured']);
    assert.equal(shortStructured['echoed'], 'short');
    assert.equal(shortStructured['callerId'], null);

    // Image / multi-content explicit ToolCallResult passes through unchanged.
    const image = await postJson(baseUrl, '/api/tool', { tool: 'mc_map_thumb' });
    assert.equal(image.status, 200);
    const imageResult = asRecord(asRecord(await readJson<unknown>(image))['result']);
    const imageBlocks = asRecordArray(imageResult['content']);
    const legendBlock = imageBlocks[0];
    assert.ok(legendBlock !== undefined);
    assert.equal(legendBlock['type'], 'text');
    assert.equal(legendBlock['text'], 'legend: 1 hotspot');
    assert.deepEqual(imageBlocks[1], { type: 'image', data: 'iVBORw==', mimeType: 'image/png' });
    assert.deepEqual(imageResult['structured'], { markers: 1, width: 16, height: 16 });

    // Audience enforcement is never bypassed; explicit header overrides default worker.
    await expectErrorEnvelope(
      await postJson(baseUrl, '/api/tool', { tool: 'mc_say', args: { text: 'nope' } }),
      403,
      'AUDIENCE_FORBIDDEN',
    );
    const admin = await postJson(
      baseUrl,
      '/api/tool',
      { tool: 'mc_say', args: { text: 'allowed' } },
      { 'x-mc-audience': 'admin' },
    );
    assert.equal(admin.status, 200);
    const adminStructured = asRecord(asRecord(asRecord(await readJson<unknown>(admin))['result'])['structured']);
    assert.equal(adminStructured['said'], 'allowed');
    await expectErrorEnvelope(
      await postJson(
        baseUrl,
        '/api/tool',
        { tool: 'mc_echo', args: { text: 'bad header' } },
        { 'x-mc-audience': 'root' },
      ),
      400,
      'INVALID_ARGS',
    );
  } finally {
    await running.app.close();
  }
});

void test('POST /api/tool maps validation, unknown tool, capability and body errors', async () => {
  const fixture = createToolFixture();
  const running = await startServer({
    toolRuntime: fixture.runtime,
    toolRegistry: fixture.registry,
  });
  const { baseUrl } = running;
  try {
    const invalidArgs = await postJson(baseUrl, '/api/tool', { tool: 'mc_echo', args: {} });
    assert.equal(invalidArgs.status, 400);
    assert.equal(invalidArgs.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(invalidArgs.headers.get('cache-control'), 'no-store');
    const invalidBody = asRecord(await readJson<unknown>(invalidArgs));
    assert.equal(invalidBody['ok'], false);
    assert.equal(asRecord(invalidBody['error'])['code'], 'INVALID_ARGS');
    const message = asRecord(invalidBody['error'])['message'];
    assert.equal(typeof message, 'string');
    assert.ok((message as string).includes('mc_echo'));
    assert.ok((message as string).includes('text'));
    assert.equal(JSON.stringify(invalidBody).includes('stack'), false);

    await expectErrorEnvelope(
      await postJson(baseUrl, '/api/tool', { tool: 'mc_missing_tool', args: {} }),
      404,
      'UNKNOWN_TOOL',
    );
    await expectErrorEnvelope(
      await postJson(baseUrl, '/api/tool', { tool: 'mc_needs_capability', args: {} }),
      503,
      'CAPABILITY_UNAVAILABLE',
    );

    const malformed = await fetch(`${baseUrl}/api/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    await expectErrorEnvelope(malformed, 400, 'INVALID_ARGS');

    const empty = await fetch(`${baseUrl}/api/tool`, { method: 'POST' });
    await expectErrorEnvelope(empty, 400, 'INVALID_ARGS');

    const arrayBody = await fetch(`${baseUrl}/api/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    });
    await expectErrorEnvelope(arrayBody, 400, 'INVALID_ARGS');

    await expectErrorEnvelope(
      await postJson(baseUrl, '/api/tool', { args: {} }),
      400,
      'INVALID_ARGS',
    );

    const getTool = await fetch(`${baseUrl}/api/tool`);
    await expectErrorEnvelope(getTool, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(getTool.headers.get('allow'), 'POST');

    const oversized = await fetch(`${baseUrl}/api/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'mc_echo', args: { text: 'x'.repeat(MAX_APP_BODY_BYTES + 16) } }),
    });
    await expectErrorEnvelope(oversized, 413, 'PAYLOAD_TOO_LARGE');
    assert.equal(oversized.headers.get('connection'), 'close');
  } finally {
    await running.app.close();
  }
});

void test('POST /api/tool requires an injected session only for session-dependent tools', async () => {
  const fixture = createToolFixture();
  const withoutSession = await startServer({
    toolRuntime: fixture.runtime,
    toolRegistry: fixture.registry,
    resolveCaller: undefined,
  });
  try {
    await expectErrorEnvelope(
      await postJson(withoutSession.baseUrl, '/api/tool', { tool: 'mc_bounded', args: {} }),
      409,
      'NOT_CONNECTED',
    );
  } finally {
    await withoutSession.app.close();
  }

  const withDefaultSession = await startServer({
    toolRuntime: fixture.runtime,
    toolRegistry: fixture.registry,
    resolveCaller: undefined,
    mcp: { defaultSession: SESSION },
  });
  try {
    const response = await postJson(withDefaultSession.baseUrl, '/api/tool', {
      tool: 'mc_bounded',
      args: {},
    });
    assert.equal(response.status, 200);
    const structured = asRecord(asRecord(asRecord(await readJson<unknown>(response))['result'])['structured']);
    assert.deepEqual(structured, { dimension: 'overworld' });
  } finally {
    await withDefaultSession.app.close();
  }
});

/* -------------------------------------------------------------------------- */
/* Session control                                                            */
/* -------------------------------------------------------------------------- */

void test('/api/session/connect|disconnect|status use injected callbacks', async () => {
  const connectCalls: Record<string, unknown>[] = [];
  const disconnectCalls: Record<string, unknown>[] = [];
  const session: SessionControlPort = {
    status: () => ({ connected: true, host: '127.0.0.1' }),
    connect: (input) => {
      connectCalls.push(input);
      return { connected: true, host: input['host'] };
    },
    disconnect: (input) => {
      disconnectCalls.push(input);
      return { disconnected: true };
    },
  };
  const running = await startServer({ session });
  const { baseUrl } = running;
  try {
    const connect = await postJson(baseUrl, '/api/session/connect', {
      host: '127.0.0.1',
      port: 25565,
    });
    assert.equal(connect.status, 200);
    assert.deepEqual(await readJson<unknown>(connect), {
      ok: true,
      result: { connected: true, host: '127.0.0.1' },
    });
    assert.deepEqual(connectCalls, [{ host: '127.0.0.1', port: 25565 }]);

    const disconnect = await fetch(`${baseUrl}/api/session/disconnect`, { method: 'POST' });
    assert.equal(disconnect.status, 200);
    assert.deepEqual(await readJson<unknown>(disconnect), {
      ok: true,
      result: { disconnected: true },
    });
    assert.deepEqual(disconnectCalls, [{}]);

    const status = await fetch(`${baseUrl}/api/session/status`);
    assert.equal(status.status, 200);
    assert.deepEqual(await readJson<unknown>(status), {
      ok: true,
      result: { connected: true, host: '127.0.0.1' },
    });

    const wrongMethod = await fetch(`${baseUrl}/api/session/connect`);
    await expectErrorEnvelope(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
  } finally {
    await running.app.close();
  }
});

void test('/api/session/* reports 503 without control or 501 when a callback is missing', async () => {
  const unavailable = await startServer({ session: undefined });
  try {
    await expectErrorEnvelope(
      await postJson(unavailable.baseUrl, '/api/session/connect', { host: '127.0.0.1' }),
      503,
      'SESSION_UNAVAILABLE',
    );
    await expectErrorEnvelope(
      await postJson(unavailable.baseUrl, '/api/session/disconnect', {}),
      503,
      'SESSION_UNAVAILABLE',
    );
  } finally {
    await unavailable.app.close();
  }

  const partial = await startServer({ session: {} });
  try {
    await expectErrorEnvelope(await fetch(`${partial.baseUrl}/api/session/status`), 501, 'NOT_IMPLEMENTED');
    await expectErrorEnvelope(
      await postJson(partial.baseUrl, '/api/session/connect', {}),
      501,
      'NOT_IMPLEMENTED',
    );
    await expectErrorEnvelope(
      await postJson(partial.baseUrl, '/api/session/disconnect', {}),
      501,
      'NOT_IMPLEMENTED',
    );
  } finally {
    await partial.app.close();
  }
});

/* -------------------------------------------------------------------------- */
/* Static WebUI                                                               */
/* -------------------------------------------------------------------------- */

void test('static WebUI serves only webRoot files and blocks path traversal', async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'mc-app-web-'));
  const webRoot = path.join(tempRoot, 'web');
  const secretPath = path.join(tempRoot, 'secret.txt');
  try {
    await mkdir(path.join(webRoot, 'assets'), { recursive: true });
    await writeFile(path.join(webRoot, 'index.html'), '<!doctype html><title>New UI</title>', 'utf8');
    await writeFile(path.join(webRoot, 'assets', 'app.js'), 'console.log("ui");\n', 'utf8');
    await writeFile(path.join(webRoot, 'assets', 'style.css'), 'body{margin:0}\n', 'utf8');
    await writeFile(secretPath, 'TOP-SECRET', 'utf8');

    let symlinkCreated = false;
    try {
      await symlink(secretPath, path.join(webRoot, 'link.txt'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const running = await startServer({ webRoot });
    const { baseUrl } = running;
    try {
      for (const route of ['/', '/ui', '/ui/']) {
        const page = await fetch(`${baseUrl}${route}`);
        assert.equal(page.status, 200);
        assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
        assert.equal(page.headers.get('cache-control'), 'no-store');
        assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(await page.text(), '<!doctype html><title>New UI</title>');
      }

      const script = await fetch(`${baseUrl}/ui/assets/app.js`);
      assert.equal(script.status, 200);
      assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
      assert.equal(await script.text(), 'console.log("ui");\n');

      const style = await fetch(`${baseUrl}/ui/assets/style.css`);
      assert.equal(style.status, 200);
      assert.equal(style.headers.get('content-type'), 'text/css; charset=utf-8');

      const head = await fetch(`${baseUrl}/ui/assets/app.js`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-type'), 'text/javascript; charset=utf-8');
      assert.equal(head.headers.get('content-length'), String(Buffer.byteLength('console.log("ui");\n')));
      assert.equal(await head.text(), '');

      await expectErrorEnvelope(await fetch(`${baseUrl}/ui/missing.js`), 404, 'NOT_FOUND');
      await expectErrorEnvelope(await fetch(`${baseUrl}/assets/app.js`), 404, 'NOT_FOUND');
      await expectErrorEnvelope(
        await fetch(`${baseUrl}/ui`, { method: 'POST' }),
        405,
        'METHOD_NOT_ALLOWED',
      );

      const rejectedTraversalRoutes = [
        '/ui/..%2fsecret.txt',
        '/ui/..%5csecret.txt',
        '/ui/..%2F..%2Fsecret.txt',
        '/ui/sub/%2e%2e%2f%2e%2e%2fsecret.txt',
      ];
      for (const route of rejectedTraversalRoutes) {
        const response = await fetch(`${baseUrl}${route}`);
        const text = await response.text();
        assert.equal(response.status, 403, `expected 403 for ${route}`);
        assert.equal(text.includes('TOP-SECRET'), false);
        const body = asRecord(JSON.parse(text) as unknown);
        assert.equal(body['ok'], false);
        assert.equal(asRecord(body['error'])['code'], 'FORBIDDEN');
      }

      // URL parsing normalizes plain / percent-encoded dot segments before
      // routing (`/ui/../secret.txt`, `/ui/%2e%2e/secret.txt` never reach the
      // static handler as `/ui/*`): still never leaks, and never resolves.
      for (const route of ['/ui/../secret.txt', '/ui/%2e%2e/secret.txt']) {
        const normalized = await fetch(`${baseUrl}${route}`);
        const text = await normalized.text();
        assert.equal(normalized.status, 404, `expected 404 for ${route}`);
        assert.equal(text.includes('TOP-SECRET'), false);
      }

      if (symlinkCreated) {
        const link = await fetch(`${baseUrl}/ui/link.txt`);
        await expectErrorEnvelope(link, 403, 'FORBIDDEN');
        assert.equal((await link.text()).includes('TOP-SECRET'), false);
      }
    } finally {
      await running.app.close();
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

void test('static WebUI returns 404 when webRoot is absent or missing', async () => {
  const missing = await startServer({ webRoot: path.join(tmpdir(), 'mc-app-missing-web-root-xyz') });
  try {
    await expectErrorEnvelope(await fetch(`${missing.baseUrl}/`), 404, 'NOT_FOUND');
    await expectErrorEnvelope(await fetch(`${missing.baseUrl}/ui/index.html`), 404, 'NOT_FOUND');
  } finally {
    await missing.app.close();
  }

  const absent = await startServer({ webRoot: undefined });
  try {
    await expectErrorEnvelope(await fetch(`${absent.baseUrl}/`), 404, 'NOT_FOUND');
    await expectErrorEnvelope(await fetch(`${absent.baseUrl}/ui/`), 404, 'NOT_FOUND');
  } finally {
    await absent.app.close();
  }
});

/* -------------------------------------------------------------------------- */
/* SSE streaming through the Node adapter                                     */
/* -------------------------------------------------------------------------- */

void test('layer SSE stream is flushed incrementally and unsubscribes on client abort', async () => {
  const clock = new FakeClock();
  const logger = new CapturingLogger();
  const opened: StreamAudience[] = [];
  let unsubscribed = 0;
  const layer = createLayerServices(clock, logger, {
    onOpen: (audience) => {
      opened.push(audience);
    },
    onUnsubscribe: () => {
      unsubscribed += 1;
    },
  });
  const running = await startServer({ layer });
  try {
    const controller = new AbortController();
    const response = await fetch(`${running.baseUrl}/api/layers/stream?audience=chat`, {
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
    const streamBody = response.body;
    assert.ok(streamBody !== null);
    const reader = streamBody.getReader();
    const readResult: unknown = await reader.read();
    const readRecord = asRecord(readResult);
    assert.equal(readRecord['done'], false);
    const chunkValue = readRecord['value'];
    assert.ok(chunkValue instanceof Uint8Array);
    const text = new TextDecoder().decode(chunkValue);
    assert.equal(text, ': connected\n\n');
    assert.deepEqual(opened, ['chat']);
    assert.equal(unsubscribed, 0);

    controller.abort();
    const isUnsubscribed = (): boolean => unsubscribed > 0;
    const deadline = Date.now() + 3000;
    while (!isUnsubscribed() && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    assert.equal(unsubscribed, 1);
  } finally {
    await running.app.close();
  }
});

/* -------------------------------------------------------------------------- */
/* MCP Streamable HTTP                                                        */
/* -------------------------------------------------------------------------- */

void test('/mcp implements initialize, tools/list and tools/call with runtime results', async () => {
  const running = await startServer({
    resolveCaller: undefined,
    ownerIdentity: 'owner-1',
    mcp: { defaultSession: SESSION, serverVersion: 'mcp-test-1.0.0' },
  });
  const { baseUrl } = running;
  try {
    const initialize = await postMcp(baseUrl, initializeMessage());
    assert.equal(initialize.headers.get('cache-control'), 'no-store');
    const initializeBody = await readMcpMessage(initialize);
    assert.equal(initialize.headers.get('mcp-session-id'), null);
    const initResult = asRecord(initializeBody['result']);
    const serverInfo = asRecord(initResult['serverInfo']);
    assert.equal(serverInfo['name'], 'minecraft-agent-mux');
    assert.equal(serverInfo['version'], 'mcp-test-1.0.0');
    assert.equal(typeof initResult['protocolVersion'], 'string');
    assert.equal(asRecord(initResult['capabilities'])['tools'] !== undefined, true);

    const initialized = await postMcp(baseUrl, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(initialized.status, 202);

    const list = await readMcpResult(
      await postMcp(baseUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    );
    const tools = asRecordArray(list['tools']);
    const byName = new Map<string, Record<string, unknown>>();
    for (const tool of tools) byName.set(String(tool['name']), tool);
    assert.ok(byName.has('mc_echo'));
    assert.ok(byName.has('mc_map_thumb'));
    assert.ok(byName.has('mc_bounded'));
    assert.ok(byName.has('mc_needs_capability'));
    assert.equal(byName.has('mc_say'), false);
    const echoTool = asRecord(byName.get('mc_echo'));
    assert.equal(echoTool['description'], 'Echoes text and reports caller context.');
    assert.equal(echoTool['title'], 'Echo');
    const echoSchema = asRecord(echoTool['inputSchema']);
    assert.equal(echoSchema['type'], 'object');
    const echoProps = asRecord(echoSchema['properties']);
    assert.equal(asRecord(echoProps['text'])['type'], 'string');
    assert.deepEqual(echoSchema['required'], ['text']);
    const annotations = asRecord(echoTool['annotations']);
    assert.equal(annotations['readOnlyHint'], true);
    assert.equal(annotations['destructiveHint'], false);

    const echoCall = await readMcpResult(
      await postMcp(
        baseUrl,
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'mc_echo', arguments: { text: 'hello' } },
        },
        { 'x-mc-identity': 'alice' },
      ),
    );
    assert.equal(echoCall['isError'], undefined);
    assert.deepEqual(echoCall['structuredContent'], {
      echoed: 'hello',
      audience: 'worker',
      callerId: 'alice',
      callerSource: 'mcp',
      userId: 'owner-1',
      sessionServerKey: 'local',
      traceId: null,
    });
    const echoContent = asRecordArray(echoCall['content']);
    const echoBlock = echoContent[0];
    assert.ok(echoBlock !== undefined);
    assert.equal(echoBlock['type'], 'text');
    assert.equal(echoBlock['text'], JSON.stringify(echoCall['structuredContent']));

    const imageCall = await readMcpResult(
      await postMcp(baseUrl, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'mc_map_thumb', arguments: {} },
      }),
    );
    const imageContent = asRecordArray(imageCall['content']);
    assert.deepEqual(imageContent[0], { type: 'text', text: 'legend: 1 hotspot' });
    assert.deepEqual(imageContent[1], { type: 'image', data: 'iVBORw==', mimeType: 'image/png' });
    assert.deepEqual(imageCall['structuredContent'], { markers: 1, width: 16, height: 16 });

    // Runtime AgentError becomes isError with the structured AgentError JSON payload.
    const failedCall = await readMcpResult(
      await postMcp(baseUrl, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'mc_needs_capability', arguments: {} },
      }),
    );
    assert.equal(failedCall['isError'], true);
    const errorBlocks = asRecordArray(failedCall['content']);
    const errorBlock = errorBlocks[0];
    assert.ok(errorBlock !== undefined);
    assert.equal(errorBlock['type'], 'text');
    const errorPayload = asRecord(JSON.parse(String(errorBlock['text'])) as unknown);
    assert.equal(errorPayload['ok'], false);
    const errorDetail = asRecord(errorPayload['error']);
    assert.equal(errorDetail['code'], 'CAPABILITY_UNAVAILABLE');
    assert.equal(errorDetail['message'], 'Backend capability "waypoints" is unavailable');

    // Audience override: admin sees and may call chat-only tools.
    const adminList = await readMcpResult(
      await postMcp(
        baseUrl,
        { jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} },
        { 'x-mc-audience': 'admin' },
      ),
    );
    assert.ok(asRecordArray(adminList['tools']).some((tool) => tool['name'] === 'mc_say'));
    const adminCall = await readMcpResult(
      await postMcp(
        baseUrl,
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'mc_say', arguments: { text: 'admin hello' } },
        },
        { 'x-mc-audience': 'admin' },
      ),
    );
    assert.deepEqual(adminCall['structuredContent'], { said: 'admin hello' });

    // Worker (default) cannot even see/call the chat-only tool.
    const forbidden = await readMcpResult(
      await postMcp(baseUrl, {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'mc_say', arguments: { text: 'nope' } },
      }),
    );
    assert.equal(forbidden['isError'], true);
    assert.ok(String(asRecordArray(forbidden['content'])[0]?.['text']).includes('not found'));

    // SDK-side schema validation rejects invalid arguments before the runtime.
    const invalidArgs = await readMcpResult(
      await postMcp(baseUrl, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'mc_echo', arguments: {} },
      }),
    );
    assert.equal(invalidArgs['isError'], true);
    assert.ok(String(asRecordArray(invalidArgs['content'])[0]?.['text']).includes('Input validation error'));

    // Invalid caller header values are rejected as invalid params.
    const badHeader = await postMcp(
      baseUrl,
      { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} },
      { 'x-mc-audience': 'superuser' },
    );
    assert.equal(badHeader.status, 400);
    const badHeaderBody = asRecord(await readJson<unknown>(badHeader));
    assert.equal(asRecord(badHeaderBody['error'])['code'], -32602);

    const longIdentity = await postMcp(
      baseUrl,
      { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} },
      { 'x-mc-identity': 'a'.repeat(200) },
    );
    assert.equal(longIdentity.status, 400);
  } finally {
    await running.app.close();
  }
});

void test('/mcp supports explicit descriptors without a registry, resolveCaller, and disabled mode', async () => {
  const fixture = createToolFixture();
  const descriptor: McpToolDescriptor = {
    name: 'mc_echo',
    title: 'Echo (descriptor)',
    description: 'Echo registered from an explicit JSON Schema descriptor.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  };
  const mcpOptions: AppMcpOptions = { tools: [descriptor], defaultSession: SESSION };
  const running = await startServer({
    toolRuntime: fixture.runtime,
    toolRegistry: undefined,
    resolveCaller: undefined,
    mcp: mcpOptions,
  });
  try {
    const list = await readMcpResult(
      await postMcp(running.baseUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    );
    const tools = asRecordArray(list['tools']);
    assert.equal(tools.length, 1);
    const registered = tools[0];
    assert.ok(registered !== undefined);
    assert.equal(registered['name'], 'mc_echo');
    assert.equal(registered['title'], 'Echo (descriptor)');
    const schema = asRecord(registered['inputSchema']);
    assert.equal(schema['type'], 'object');
    assert.equal(asRecord(asRecord(schema['properties'])['text'])['type'], 'string');
    assert.deepEqual(schema['required'], ['text']);
    assert.equal(asRecord(registered['annotations'])['readOnlyHint'], true);

    const call = await readMcpResult(
      await postMcp(running.baseUrl, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'mc_echo', arguments: { text: 'descriptor' } },
      }),
    );
    assert.deepEqual(call['structuredContent'], {
      echoed: 'descriptor',
      audience: 'worker',
      callerId: null,
      callerSource: 'mcp',
      userId: null,
      sessionServerKey: 'local',
      traceId: null,
    });
  } finally {
    await running.app.close();
  }

  const resolverRunning = await startServer({
    toolRuntime: fixture.runtime,
    toolRegistry: fixture.registry,
    resolveCaller: () => ({
      session: SESSION,
      audience: 'admin',
      caller: { id: 'resolver-caller', source: 'plugin' },
    }),
  });
  try {
    const call = await readMcpResult(
      await postMcp(
        resolverRunning.baseUrl,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'mc_echo', arguments: { text: 'resolved' } },
        },
        { 'x-mc-identity': 'ignored-by-resolver', 'x-mc-audience': 'worker' },
      ),
    );
    assert.deepEqual(call['structuredContent'], {
      echoed: 'resolved',
      audience: 'admin',
      callerId: 'resolver-caller',
      callerSource: 'plugin',
      userId: null,
      sessionServerKey: 'local',
      traceId: null,
    });
  } finally {
    await resolverRunning.app.close();
  }

  const noRegistry = createToolFixture();
  const emptyRunning = await startServer({
    toolRuntime: noRegistry.runtime,
    toolRegistry: undefined,
    resolveCaller: undefined,
  });
  try {
    const list = await readMcpResult(
      await postMcp(emptyRunning.baseUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    );
    assert.deepEqual(list['tools'], []);
  } finally {
    await emptyRunning.app.close();
  }

  const disabled = await startServer({ mcp: { enabled: false } });
  try {
    await expectErrorEnvelope(
      await postMcp(disabled.baseUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      404,
      'NOT_FOUND',
    );
  } finally {
    await disabled.app.close();
  }
});

void test('/mcp tools/list mirrors generated audience profiles (hard blocks included)', async () => {
  const registry = new ToolRegistry();
  const chat = defineTool({
    name: 'chat',
    category: 'base',
    title: 'Chat',
    description: 'Chat primitive for hard-block checks.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execution: { mode: 'read' },
    audiences: ['chat', 'worker', 'admin'],
    inputSchema: z.object({ text: z.string() }),
  });
  registry.register(chat);
  registry.bind(chat, (args: { readonly text: string }) => ({ said: args.text }));
  const running = await startServer({
    toolRegistry: registry,
    toolRuntime: createToolRuntime({ registry }),
    resolveCaller: undefined,
  });
  try {
    const listFor = async (audience: string): Promise<string[]> => {
      const result = await readMcpResult(
        await postMcp(
          running.baseUrl,
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          { 'x-mc-audience': audience },
        ),
      );
      return asRecordArray(result['tools']).map((tool) => String(tool['name']));
    };
    // Worker and plugin hard-block chat tools; chat keeps chat but blocks session lifecycle.
    assert.deepEqual(await listFor('worker'), []);
    assert.deepEqual(await listFor('plugin'), []);
    assert.deepEqual(await listFor('chat'), ['mc_chat']);
    assert.deepEqual(await listFor('admin'), ['mc_chat']);

    const workerCall = await readMcpResult(
      await postMcp(
        running.baseUrl,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'mc_chat', arguments: { text: 'nope' } },
        },
        { 'x-mc-audience': 'worker' },
      ),
    );
    assert.equal(workerCall['isError'], true);
  } finally {
    await running.app.close();
  }
});

void test('/mcp methods and JSON parsing errors are protocol-correct', async () => {
  const running = await startServer();
  const { baseUrl } = running;
  try {
    const get = await fetch(`${baseUrl}/mcp`, {
      headers: { accept: 'application/json, text/event-stream' },
    });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    const getBody = asRecord(await readJson<unknown>(get));
    assert.equal(asRecord(getBody['error'])['code'], -32000);

    const del = await fetch(`${baseUrl}/mcp`, { method: 'DELETE' });
    assert.equal(del.status, 405);

    const malformed = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{not json',
    });
    assert.equal(malformed.status, 400);
    const malformedBody = asRecord(await readJson<unknown>(malformed));
    assert.equal(asRecord(malformedBody['error'])['code'], -32700);

    const empty = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    });
    assert.equal(empty.status, 400);
    const emptyBody = asRecord(await readJson<unknown>(empty));
    assert.equal(asRecord(emptyBody['error'])['code'], -32700);

    const wrongAccept = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(wrongAccept.status, 406);
  } finally {
    await running.app.close();
  }
});

void test('MCP SDK Client connects, lists tools and calls tools over stateless HTTP', async () => {
  const running = await startServer({
    resolveCaller: undefined,
    mcp: { defaultSession: SESSION },
  });
  const client = new Client({ name: 'http-app-test-client', version: '1.0.0' });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(`${running.baseUrl}/mcp`));
    await client.connect(transport);
    const listed = await client.listTools();
    assert.ok(listed.tools.some((tool) => tool.name === 'mc_echo'));

    const called = asRecord(
      await client.callTool({ name: 'mc_echo', arguments: { text: 'via-sdk' } }),
    );
    assert.equal(called['isError'], undefined);
    const structured = asRecord(called['structuredContent']);
    assert.equal(structured['echoed'], 'via-sdk');
    assert.equal(structured['sessionServerKey'], 'local');
    assert.equal(structured['callerSource'], 'mcp');
  } finally {
    await client.close().catch(() => undefined);
    await running.app.close();
  }
});
