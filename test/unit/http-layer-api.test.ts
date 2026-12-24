import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClockPort, IdPort, LoggerPort } from '../../src/ports/platform.ts';
import type { SessionIdentity } from '../../src/ports/session.ts';
import { AgentError } from '../../src/shared/errors.ts';
import {
  createContextBroker,
  type ContextAudience,
  type ContextBroker,
  type ContextItem,
  type ContextPacket,
  type ContextProvider,
  type ContextProviderQuery,
} from '../../src/modules/perception/index.ts';
import {
  createCompanionController,
  isContextPacket,
  isStreamFrame,
  type CompanionContextPort,
  type CompanionContextQuery,
  type CompanionController,
  type CompanionExperienceCandidate,
  type CompanionLearningPort,
  type CompanionSchedulerPort,
  type CompanionStatusPort,
  type CompanionStatusSnapshot,
  type CompanionStreamFrame,
  type CompanionStreamSession,
  type CompanionSummary,
  type CompanionTimerHandle,
  type CompanionWorkerLifecyclePort,
  type CompanionWorkerStartRequest,
  type CompanionWorkerSteerRequest,
  type CompanionWorkerStopRequest,
  type StreamAudience,
} from '../../src/modules/companion/index.ts';
import {
  PresetRegistry,
  type PresetManifest,
  type PresetRepository,
} from '../../src/modules/automation/index.ts';
import {
  createLayerApiHandler,
  DEFAULT_MAX_JSON_BODY_BYTES,
  LayerApiError,
  parseJsonBody,
  type LayerApiServices,
  type LayerCompanion,
  type LayerContextPackResponse,
  type LayerDirectiveAckResponse,
  type LayerDirectiveListResponse,
  type LayerDirectiveSubmitResponse,
  type LayerPresetDetailResponse,
  type LayerPresetListResponse,
  type LayerPresetSaveResponse,
  type LayerReportAcceptedResponse,
  type LayerReportRejectedResponse,
  type LayerStatusResponse,
  type LayerWorkerStopResponse,
} from '../../src/interfaces/http/index.ts';

/* -------------------------------------------------------------------------- */
/* Fakes                                                                      */
/* -------------------------------------------------------------------------- */

const COMPANION_CONFIG = {
  owner: 'Owner',
  companions: ['Helper'],
  trackedPlayers: ['Owner'],
  inactivityWakeupMs: 0,
};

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

class FakeWorker implements CompanionWorkerLifecyclePort {
  readonly starts: CompanionWorkerStartRequest[] = [];
  readonly steers: CompanionWorkerSteerRequest[] = [];
  readonly stops: CompanionWorkerStopRequest[] = [];
  startWorker(request: CompanionWorkerStartRequest): void {
    this.starts.push(request);
  }
  steerWorker(request: CompanionWorkerSteerRequest): void {
    this.steers.push(request);
  }
  stopWorker(request: CompanionWorkerStopRequest): void {
    this.stops.push(request);
  }
}

class FakeStatus implements CompanionStatusPort {
  snapshot(): CompanionStatusSnapshot {
    return { connected: true, inWorld: true, username: 'Bot', posture: 'companion' };
  }
}

class FakeLearning implements CompanionLearningPort {
  readonly recorded: CompanionExperienceCandidate[] = [];
  #next = 0;
  recordExperience(candidate: CompanionExperienceCandidate): { readonly id: string } {
    this.recorded.push(candidate);
    this.#next += 1;
    return { id: `exp-${this.#next}` };
  }
  searchExperiences(): readonly Readonly<Record<string, unknown>>[] {
    return [];
  }
}

class NoopScheduler implements CompanionSchedulerPort {
  setInterval(): CompanionTimerHandle {
    return { cancel: (): void => undefined };
  }
  setTimeout(): CompanionTimerHandle {
    return { cancel: (): void => undefined };
  }
}

interface ContextQueryRecord {
  readonly provider: string;
  readonly audience: ContextAudience;
  readonly nowMs: number;
  readonly query?: string;
  readonly scope?: unknown;
}

function createTestContext(clock: ClockPort, records: ContextQueryRecord[]): ContextBroker {
  const provider = (
    id: string,
    audiences: readonly ContextAudience[],
    kind: string,
  ): ContextProvider => ({
    id,
    audiences,
    provide: (query: ContextProviderQuery): readonly ContextItem[] => {
      records.push({
        provider: id,
        audience: query.audience,
        nowMs: query.nowMs,
        ...(query.query !== undefined ? { query: query.query } : {}),
        ...(query.scope !== undefined ? { scope: query.scope } : {}),
      });
      return [
        {
          id: `${id}:item`,
          kind,
          summary: `${kind} for ${query.audience}${query.query === undefined ? '' : ` query=${query.query}`}`,
          priority: 50,
          provenance: { source: id, confidence: 1, observedAt: query.nowMs },
        },
      ];
    },
  });
  return createContextBroker({
    clock,
    builtins: false,
    providers: [
      provider('chat-provider', ['chat'], 'chat_hint'),
      provider('worker-provider', ['worker'], 'worker_task'),
      provider('plugin-provider', ['plugin'], 'plugin_view'),
      provider('reflex-provider', ['reflex'], 'reflex_threat'),
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* Companion wrappers                                                         */
/* -------------------------------------------------------------------------- */

interface StreamTracking {
  readonly openCalls: { readonly audience: StreamAudience; readonly lastEventId?: number }[];
  unsubscribed: number;
  delivered: number;
}

function wrapStreamingCompanion(
  controller: CompanionController,
  tracking: StreamTracking,
): LayerCompanion {
  return {
    summary: (): CompanionSummary => controller.summary(),
    pendingDirectivesSummary: (limit?: number) => controller.pendingDirectivesSummary(limit),
    listDirectives: (options?: unknown) => controller.listDirectives(options),
    listReports: (options?: unknown) => controller.listReports(options),
    submitDirective: (input: unknown) => controller.submitDirective(input),
    acknowledgeDirective: (input: unknown) => controller.acknowledgeDirective(input),
    deliverReport: (raw: unknown) => controller.deliverReport(raw),
    stopWorker: (input?: unknown) => controller.stopWorker(input),
    openStream: (
      audience: StreamAudience,
      listener: (frame: CompanionStreamFrame) => void,
      options?: { readonly lastEventId?: number },
    ): CompanionStreamSession => {
      tracking.openCalls.push({
        audience,
        ...(options?.lastEventId !== undefined ? { lastEventId: options.lastEventId } : {}),
      });
      const session = controller.openStream(
        audience,
        (frame: CompanionStreamFrame): void => {
          tracking.delivered += 1;
          listener(frame);
        },
        options,
      );
      return {
        audience: session.audience,
        replay: session.replay,
        unsubscribe: (): void => {
          tracking.unsubscribed += 1;
          session.unsubscribe();
        },
      };
    },
  };
}

function companionWithoutCapabilities(controller: CompanionController): LayerCompanion {
  return {
    summary: (): CompanionSummary => controller.summary(),
    submitDirective: (input: unknown) => controller.submitDirective(input),
    acknowledgeDirective: (input: unknown) => controller.acknowledgeDirective(input),
    deliverReport: (raw: unknown) => controller.deliverReport(raw),
    stopWorker: (input?: unknown) => controller.stopWorker(input),
  };
}

void test('POST /api/layers/chat/bind binds the Chat session and POST /api/layers/posture updates the server posture', async () => {
  const h = createHarness();
  const bindResponse = await h.handler(
    jsonRequest('POST', '/api/layers/chat/bind', { sessionId: 'dsh-chat-1', owner: 'Owner', label: 'DSH Chat' }),
  );
  assert.equal(bindResponse.status, 200);
  const bindBody = expectRecord(await readJson<unknown>(bindResponse), 'bind response');
  assert.equal(bindBody['ok'], true);
  const binding = expectRecord(bindBody['binding'], 'binding');
  assert.equal(binding['sessionId'], 'dsh-chat-1');
  assert.equal(binding['label'], 'DSH Chat');
  assert.equal(h.controller.summary().chat?.sessionId, 'dsh-chat-1');
  assert.equal(h.controller.summary().chat?.owner, 'Owner');

  const postureResponse = await h.handler(
    jsonRequest('POST', '/api/layers/posture', { posture: 'survival_chill', autoResumePosture: false }),
  );
  assert.equal(postureResponse.status, 200);
  const postureBody = expectRecord(await readJson<unknown>(postureResponse), 'posture response');
  assert.equal(postureBody['ok'], true);
  assert.equal(postureBody['posture'], 'survival_chill');
  assert.equal(h.controller.summary().posture, 'survival_chill');

  // Input validation and unsupported capability behavior.
  await expectError(await h.handler(jsonRequest('POST', '/api/layers/posture', { posture: 123 })), 400, 'INVALID_ARGS');
  await expectError(await h.handler(jsonRequest('POST', '/api/layers/posture', { posture: 'survival_chill', autoResumePosture: 'yes' })), 400, 'INVALID_ARGS');
  await expectError(await h.handler(jsonRequest('POST', '/api/layers/posture', { posture: 'survival_chill', unknownKey: true })), 400, 'INVALID_ARGS');
  await expectError(await h.handler(jsonRequest('POST', '/api/layers/chat/bind', { sessionId: 'dsh-chat-1', extra: true })), 400, 'INVALID_ARGS');
  await expectError(await h.handler(jsonRequest('GET', '/api/layers/chat/bind')), 405, 'METHOD_NOT_ALLOWED');
  const minimalHandler = createLayerApiHandler({ companion: companionWithoutCapabilities(h.controller), logger: h.logger });
  await expectError(await minimalHandler(jsonRequest('POST', '/api/layers/chat/bind', { sessionId: 'x' })), 501, 'CHAT_BINDING_UNAVAILABLE');
  await expectError(await minimalHandler(jsonRequest('POST', '/api/layers/posture', { posture: 'survival_chill' })), 501, 'POSTURE_UNAVAILABLE');
});

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

interface HarnessOptions {
  readonly withContext?: boolean;
  readonly wrapStream?: boolean;
}

interface Harness {
  readonly clock: FakeClock;
  readonly logger: CapturingLogger;
  readonly worker: FakeWorker;
  readonly learning: FakeLearning;
  readonly contextQueries: ContextQueryRecord[];
  readonly controller: CompanionController;
  readonly tracking: StreamTracking;
  readonly services: LayerApiServices;
  readonly handler: (request: Request) => Promise<Response>;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const withContext = options.withContext === true;
  const clock = new FakeClock();
  const ids = new FakeIds();
  const logger = new CapturingLogger();
  const worker = new FakeWorker();
  const status = new FakeStatus();
  const learning = new FakeLearning();
  const contextQueries: ContextQueryRecord[] = [];
  const broker = createTestContext(clock, contextQueries);
  const contextPort: CompanionContextPort = {
    build: (query: CompanionContextQuery): Promise<ContextPacket> =>
      broker.build({
        audience: query.audience,
        ...(query.query !== undefined ? { query: query.query } : {}),
        ...(query.scope !== undefined ? { scope: query.scope } : {}),
      }),
  };
  const controller = createCompanionController({
    clock,
    ids,
    logger,
    ...(withContext ? { context: contextPort } : {}),
    worker,
    learning,
    status,
    scheduler: new NoopScheduler(),
    config: COMPANION_CONFIG,
  });
  const tracking: StreamTracking = { openCalls: [], unsubscribed: 0, delivered: 0 };
  const companion: LayerCompanion =
    options.wrapStream === true ? wrapStreamingCompanion(controller, tracking) : controller;
  const services: LayerApiServices = {
    companion,
    ...(withContext ? { context: broker } : {}),
    clock,
    logger,
  };
  return {
    clock,
    logger,
    worker,
    learning,
    contextQueries,
    controller,
    tracking,
    services,
    handler: createLayerApiHandler(services),
  };
}

/* -------------------------------------------------------------------------- */
/* Generic test utilities                                                     */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) assert.fail(`${label} must be an object`);
  return value;
}

function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) assert.fail(`missing ${label}`);
  return value;
}

function firstItem<T>(items: readonly T[], label: string): T {
  return requireValue(items[0], label);
}

async function readJson<T>(response: Response): Promise<T> {
  const value: unknown = await response.json();
  return value as T;
}

async function expectError(
  response: Response,
  status: number,
  code: string,
  forbidden: readonly string[] = [],
): Promise<Readonly<Record<string, unknown>>> {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = expectRecord(await readJson<unknown>(response), 'error response');
  assert.equal(body['ok'], false);
  const error = expectRecord(body['error'], 'error detail');
  assert.equal(error['code'], code);
  const message = error['message'];
  assert.equal(typeof message, 'string');
  assert.ok(typeof message === 'string' && message.length > 0);
  const text = JSON.stringify(body);
  assert.ok(!/\n\s+at\s/.test(text), 'response must not look like a stack trace');
  assert.ok(!text.includes('node:internal'), 'response must not include internal stack frames');
  for (const forbiddenText of forbidden) {
    assert.ok(!text.includes(forbiddenText), `response must not leak ${forbiddenText}`);
  }
  return body;
}

function jsonRequest(
  method: string,
  path: string,
  body?: unknown,
  headers: Readonly<Record<string, string>> = {},
): Request {
  const merged: Record<string, string> = { ...headers };
  if (body !== undefined) merged['content-type'] = merged['content-type'] ?? 'application/json';
  return new Request(`http://local${path}`, {
    method,
    headers: merged,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function textRequest(method: string, path: string, rawBody: string): Request {
  return new Request(`http://local${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: rawBody,
  });
}

/* -------------------------------------------------------------------------- */
/* SSE reader                                                                 */
/* -------------------------------------------------------------------------- */

async function readWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${label}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface ParsedSseFrame {
  readonly id: string;
  readonly event: string;
  readonly frame: CompanionStreamFrame;
  readonly raw: string;
}

class SseReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #decoder = new TextDecoder();
  #buffer = '';
  #ended = false;

  constructor(response: Response) {
    const body = response.body;
    if (body === null) throw new Error('SSE response has no body');
    this.#reader = body.getReader();
  }

  async #nextBlock(): Promise<string> {
    for (;;) {
      const index = this.#buffer.indexOf('\n\n');
      if (index >= 0) {
        const block = this.#buffer.slice(0, index);
        this.#buffer = this.#buffer.slice(index + 2);
        return block;
      }
      if (this.#ended) throw new Error('SSE stream ended unexpectedly');
      const result = await readWithTimeout(this.#reader.read(), 1500, 'SSE block');
      if (result.done) {
        this.#ended = true;
        continue;
      }
      this.#buffer += this.#decoder.decode(result.value, { stream: true });
    }
  }

  async nextComment(): Promise<string> {
    const block = await this.#nextBlock();
    assert.ok(block.startsWith(':'), `expected SSE comment, got: ${block}`);
    return block.slice(1).trim();
  }

  async nextFrame(): Promise<ParsedSseFrame> {
    const block = await this.#nextBlock();
    assert.ok(!block.startsWith(':'), `unexpected SSE comment: ${block}`);
    let id = '';
    let event = '';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) id = line.slice(4);
      else if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    assert.notEqual(id, '');
    assert.notEqual(event, '');
    assert.notEqual(data, '');
    const parsed: unknown = JSON.parse(data);
    if (!isStreamFrame(parsed)) throw new Error('SSE data is not a CompanionStreamFrame');
    assert.equal(String(parsed.id), id);
    assert.equal(parsed.event, event);
    return { id, event, frame: parsed, raw: data };
  }

  async cancel(): Promise<void> {
    await this.#reader.cancel();
  }
}

/* -------------------------------------------------------------------------- */
/* Status                                                                     */
/* -------------------------------------------------------------------------- */

void test('status: unbound, bound, active worker, pending metadata and latest report projection', async () => {
  const h = createHarness({ withContext: true });

  const initialRes = await h.handler(new Request('http://local/api/layers/status'));
  assert.equal(initialRes.status, 200);
  assert.equal(initialRes.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(initialRes.headers.get('cache-control'), 'no-store');
  const initial = await readJson<LayerStatusResponse>(initialRes);
  assert.equal(initial.ok, true);
  assert.equal(initial.state, 'unbound');
  assert.equal(initial.chat, null);
  assert.equal(initial.worker, null);
  assert.equal(initial.owner, 'Owner');
  assert.equal(initial.pendingDirectives, 0);
  assert.equal(initial.pendingDirectivesSummary, null);
  assert.equal(initial.latestReport, null);
  assert.deepEqual(Object.keys(initial).sort(), [
    'autoResumePosture',
    'chat',
    'chatPolicy',
    'enabled',
    'lastActivityAt',
    'latestReport',
    'ok',
    'owner',
    'pendingDirectives',
    'pendingDirectivesSummary',
    'posture',
    'reportCount',
    'state',
    'unacknowledgedWakeups',
    'updatedAt',
    'worker',
  ]);

  await h.controller.attachChat({ sessionId: 'chat-session-1', label: 'DSH Chat' });
  const bound = await readJson<LayerStatusResponse>(
    await h.handler(new Request('http://local/api/layers/status')),
  );
  assert.equal(bound.state, 'chat_bound');
  const boundChat = requireValue(bound.chat, 'bound chat');
  assert.equal(boundChat.sessionId, 'chat-session-1');
  assert.equal(boundChat.label, 'DSH Chat');
  assert.equal(boundChat.owner, 'Owner');
  assert.equal(bound.worker, null);

  const submitRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      directiveId: 'status-dir-1',
      text: 'STATUS_PENDING_TEXT_MARKER',
      mode: 'append',
      urgency: 'high',
      source: 'chat',
    }),
  );
  assert.equal(submitRes.status, 201);
  const taskId = requireValue(h.worker.starts[0], 'worker start').taskId;

  const active = await readJson<LayerStatusResponse>(
    await h.handler(new Request('http://local/api/layers/status')),
  );
  assert.equal(active.state, 'worker_active');
  const activeWorker = requireValue(active.worker, 'active worker');
  assert.equal(activeWorker.taskId, taskId);
  assert.equal(activeWorker.status, 'running');
  assert.equal(activeWorker.directiveId, 'status-dir-1');
  assert.equal(active.pendingDirectives, 1);
  const activePending = requireValue(active.pendingDirectivesSummary, 'pending summary');
  assert.equal(activePending.count, 1);
  assert.equal(activePending.items.length, 1);
  const pendingItem = firstItem(activePending.items, 'pending item');
  assert.equal(pendingItem.directiveId, 'status-dir-1');
  assert.equal(pendingItem.mode, 'append');
  assert.equal(pendingItem.urgency, 'high');
  assert.equal(pendingItem.source, 'chat_layer');
  assert.ok(!('text' in pendingItem));
  assert.ok(!('wakeupIds' in activeWorker));

  const reportRes = await h.handler(
    jsonRequest('POST', '/api/layers/reports', {
      directiveId: 'status-dir-1',
      status: 'update',
      summary: 'STATUS_REPORT_SUMMARY',
      taskId,
      data: {
        secret: 'STATUS_SECRET_DATA_MARKER',
        experience: { lessons: ['STATUS_LESSON_MARKER'] },
      },
    }),
  );
  assert.equal(reportRes.status, 200);

  const afterReport = await readJson<LayerStatusResponse>(
    await h.handler(new Request('http://local/api/layers/status')),
  );
  assert.equal(afterReport.state, 'worker_active');
  const latest = requireValue(afterReport.latestReport, 'latest report');
  assert.equal(latest.summary, 'STATUS_REPORT_SUMMARY');
  assert.equal(latest.directiveId, 'status-dir-1');
  assert.equal(latest.taskId, taskId);
  assert.equal(latest.selfReported, true);
  assert.equal(latest.stale, false);
  assert.equal(latest.needsOwnerInput, false);
  assert.equal(afterReport.reportCount, 1);
  const statusText = JSON.stringify(afterReport);
  assert.ok(!statusText.includes('STATUS_SECRET_DATA_MARKER'));
  assert.ok(!statusText.includes('STATUS_LESSON_MARKER'));
  assert.ok(!statusText.includes('STATUS_PENDING_TEXT_MARKER'));
  assert.ok(!statusText.includes('"packet"'));
});

/* -------------------------------------------------------------------------- */
/* Context pack                                                               */
/* -------------------------------------------------------------------------- */

void test('context pack: audience-scoped packets, query/scope plumbing and errors', async () => {
  const h = createHarness({ withContext: true });

  const chatRes = await h.handler(new Request('http://local/api/context/pack?audience=chat&query=hello'));
  assert.equal(chatRes.status, 200);
  const chatBody = await readJson<LayerContextPackResponse>(chatRes);
  assert.equal(chatBody.ok, true);
  assert.equal(chatBody.audience, 'chat');
  assert.equal(chatBody.packet.audience, 'chat');
  assert.deepEqual(chatBody.packet.items.map((item) => item.kind), ['chat_hint']);
  const chatCall = firstItem(
    h.contextQueries.filter((call) => call.audience === 'chat'),
    'chat provider query',
  );
  assert.equal(chatCall.query, 'hello');
  assert.ok(!('scope' in chatCall));
  assert.equal(chatCall.nowMs, h.clock.nowMs());

  const workerScopeKey = 'alpha|overworld';
  const workerRes = await h.handler(
    new Request(
      `http://local/api/context/pack?audience=worker&query=farm&scopeKey=${encodeURIComponent(workerScopeKey)}`,
    ),
  );
  assert.equal(workerRes.status, 200);
  const workerBody = await readJson<LayerContextPackResponse>(workerRes);
  assert.equal(workerBody.audience, 'worker');
  assert.equal(workerBody.scopeKey, workerScopeKey);
  assert.equal(workerBody.packet.audience, 'worker');
  assert.deepEqual(workerBody.packet.items.map((item) => item.kind), ['worker_task']);
  assert.deepEqual(workerBody.packet.scope, { serverKey: 'alpha', dimension: 'overworld' });
  const workerCall = firstItem(
    h.contextQueries.filter((call) => call.audience === 'worker'),
    'worker provider query',
  );
  assert.equal(workerCall.query, 'farm');
  assert.deepEqual(workerCall.scope, { serverKey: 'alpha', dimension: 'overworld' });

  const pluginBody = await readJson<LayerContextPackResponse>(
    await h.handler(new Request('http://local/api/context/pack?audience=plugin')),
  );
  assert.deepEqual(pluginBody.packet.items.map((item) => item.kind), ['plugin_view']);
  const reflexBody = await readJson<LayerContextPackResponse>(
    await h.handler(new Request('http://local/api/context/pack?audience=reflex')),
  );
  assert.equal(reflexBody.packet.audience, 'reflex');
  assert.deepEqual(reflexBody.packet.items.map((item) => item.kind), ['reflex_threat']);

  await expectError(await h.handler(new Request('http://local/api/context/pack')), 400, 'INVALID_ARGS');
  await expectError(
    await h.handler(new Request('http://local/api/context/pack?audience=all')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(new Request('http://local/api/context/pack?audience=bot')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(new Request('http://local/api/context/pack?audience=chat&scopeKey=nope')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(
      new Request(`http://local/api/context/pack?audience=chat&query=${'a'.repeat(2001)}`),
    ),
    400,
    'INVALID_ARGS',
  );

  const noContext = createHarness();
  await expectError(
    await noContext.handler(new Request('http://local/api/context/pack?audience=chat')),
    503,
    'CONTEXT_UNAVAILABLE',
  );

  const failingHandler = createLayerApiHandler({
    ...h.services,
    context: (): ContextPacket => {
      throw new Error('CONTEXT_SECRET_FAILURE');
    },
  });
  await expectError(
    await failingHandler(new Request('http://local/api/context/pack?audience=chat')),
    503,
    'CONTEXT_UNAVAILABLE',
    ['CONTEXT_SECRET_FAILURE'],
  );
  assert.ok(
    h.logger.entries.some(
      (entry) => entry.level === 'error' && entry.message === 'http layer api context build failed',
    ),
  );

  const mismatchedHandler = createLayerApiHandler({
    ...h.services,
    context: (): ContextPacket => chatBody.packet,
  });
  await expectError(
    await mismatchedHandler(new Request('http://local/api/context/pack?audience=worker')),
    503,
    'CONTEXT_UNAVAILABLE',
  );

  const identity: SessionIdentity = {
    serverKey: 'alpha',
    host: '127.0.0.1',
    port: 25565,
    dimension: 'overworld',
  };
  const identityHandler = createLayerApiHandler({
    ...h.services,
    resolveIdentity: () => Promise.resolve(identity),
  });
  const identityRes = await identityHandler(new Request('http://local/api/context/pack?audience=worker'));
  assert.equal(identityRes.status, 200);
  const identityBody = await readJson<LayerContextPackResponse>(identityRes);
  assert.equal(identityBody.scopeKey, 'alpha|overworld');
  assert.deepEqual(identityBody.packet.scope, identity);

  // A callback-based context source is also accepted.
  const callbackHandler = createLayerApiHandler({
    ...h.services,
    context: (query): ContextPacket => {
      const call = firstItem(
        h.contextQueries.filter((entry) => entry.audience === query.audience),
        'callback query',
      );
      assert.equal(call.audience, 'plugin');
      return {
        audience: query.audience,
        generatedAt: h.clock.nowMs(),
        items: [],
        truncated: false,
        ...(query.query !== undefined ? { metadata: { query: query.query } } : {}),
      };
    },
  });
  const callbackRes = await callbackHandler(
    new Request('http://local/api/context/pack?audience=plugin&query=cb'),
  );
  assert.equal(callbackRes.status, 200);
});

/* -------------------------------------------------------------------------- */
/* Directives                                                                 */
/* -------------------------------------------------------------------------- */

void test('directives submit: aliases, validation, owner check, idempotency and non-destructive steering', async () => {
  const h = createHarness();
  await h.controller.attachChat({ sessionId: 'chat-1', label: 'DSH' });

  const createdRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      message: 'Please build a shelter',
      mode: 'append',
      urgency: 'high',
      directiveId: 'dir-1',
      source: 'chat',
      player: 'Owner',
    }),
  );
  assert.equal(createdRes.status, 201);
  const created = await readJson<LayerDirectiveSubmitResponse>(createdRes);
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.deduplicated, false);
  assert.equal(created.nonDestructive, true);
  assert.equal(created.activeTaskPreserved, true);
  assert.equal(created.directive.directiveId, 'dir-1');
  assert.equal(created.directive.text, 'Please build a shelter');
  assert.equal(created.directive.mode, 'append');
  assert.equal(created.directive.urgency, 'high');
  assert.equal(created.directive.source, 'chat_layer');
  assert.equal(created.directive.status, 'pending');
  assert.equal(created.lifecycle, 'started');
  assert.equal(h.worker.stops.length, 0);
  assert.equal(h.worker.starts.length, 1);
  const taskId = firstItem(h.worker.starts, 'worker start').taskId;

  const duplicateRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'different text is ignored for the same id',
      directiveId: 'dir-1',
      mode: 'steer',
    }),
  );
  assert.equal(duplicateRes.status, 200);
  const duplicate = await readJson<LayerDirectiveSubmitResponse>(duplicateRes);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.directive.id, created.directive.id);
  assert.equal(duplicate.directive.text, 'Please build a shelter');
  assert.equal(h.worker.starts.length, 1);
  assert.equal(h.worker.stops.length, 0);
  assert.equal(h.controller.summary().pendingDirectives, 1);

  const secondRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: '  also gather wood  ',
      mode: 'replace_pending',
      urgency: 'urgent',
      directiveId: 'dir-2',
      source: 'api',
      author: 'Owner',
    }),
  );
  assert.equal(secondRes.status, 201);
  const second = await readJson<LayerDirectiveSubmitResponse>(secondRes);
  assert.equal(second.created, true);
  assert.equal(second.directive.text, 'also gather wood');
  assert.equal(second.directive.mode, 'replace_pending');
  assert.equal(second.directive.urgency, 'immediate');
  assert.equal(second.directive.source, 'api');
  assert.equal(second.lifecycle, 'steered');
  assert.equal(h.worker.stops.length, 0);
  assert.equal(h.worker.starts.length, 1);
  assert.equal(h.worker.steers.length, 1);
  assert.equal(h.controller.summary().worker?.taskId, taskId);
  assert.equal(h.controller.summary().worker?.directiveId, 'dir-2');
  assert.equal(h.controller.summary().pendingDirectives, 2);

  const lowRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'low urgency note',
      urgency: 'low',
      directiveId: 'dir-low',
    }),
  );
  assert.equal(lowRes.status, 201);
  const low = await readJson<LayerDirectiveSubmitResponse>(lowRes);
  assert.equal(low.directive.urgency, 'normal');
  assert.equal(low.directive.mode, 'steer');
  assert.equal(low.directive.source, 'chat_layer');

  const pendingBefore = h.controller.summary().pendingDirectives;
  const startsBefore = h.worker.starts.length;
  const invalidBodies: readonly unknown[] = [
    { mode: 'append' },
    { text: '   ' },
    { text: 5 },
    { text: 'hi', message: 'hi' },
    { text: 'hi', mode: 'bogus' },
    { text: 'hi', mode: 1 },
    { text: 'hi', urgency: 'extreme' },
    { text: 'hi', urgency: 1 },
    { text: 'hi', urgency: 'immediate' },
    { text: 'hi', directiveId: '' },
    { text: 'hi', directiveId: 'x'.repeat(129) },
    { text: 'hi', directiveId: 12 },
    { text: 'hi', source: 'worker' },
    { text: 'hi', author: 'Owner', player: 'SomeoneElse' },
    { text: 'hi', unknownField: true },
    { text: 'x'.repeat(4001) },
    { text: 'bad\u0000control' },
  ];
  for (const body of invalidBodies) {
    await expectError(
      await h.handler(jsonRequest('POST', '/api/layers/directives', body)),
      400,
      'INVALID_ARGS',
    );
  }
  await expectError(
    await h.handler(
      jsonRequest('POST', '/api/layers/directives', { text: 'from a stranger', author: 'Stranger' }),
    ),
    403,
    'COMPANION_NOT_OWNER',
  );
  assert.equal(h.controller.summary().pendingDirectives, pendingBefore);
  assert.equal(h.worker.starts.length, startsBefore);
  assert.equal(h.worker.stops.length, 0);
});

void test('directives list and acknowledgement: visibility, idempotent ack and validation', async () => {
  const h = createHarness();
  await h.controller.attachChat({ sessionId: 'chat-1' });
  for (const [directiveId, text] of [
    ['d-1', 'first instruction'],
    ['d-2', 'second instruction'],
  ] as const) {
    const res = await h.handler(
      jsonRequest('POST', '/api/layers/directives', { text, directiveId, mode: 'steer' }),
    );
    assert.equal(res.status, 201);
  }

  const listRes = await h.handler(
    new Request('http://local/api/layers/directives?audience=worker&pending=1'),
  );
  assert.equal(listRes.status, 200);
  const list = await readJson<LayerDirectiveListResponse>(listRes);
  assert.equal(list.ok, true);
  assert.equal(list.audience, 'worker');
  assert.equal(list.pendingCount, 2);
  assert.deepEqual(
    list.directives.map((directive) => directive.directiveId),
    ['d-1', 'd-2'],
  );

  const pluginList = await readJson<LayerDirectiveListResponse>(
    await h.handler(
      new Request('http://local/api/layers/directives?audience=plugin&pending=true&sinceId=1'),
    ),
  );
  assert.equal(pluginList.audience, 'plugin');
  assert.deepEqual(
    pluginList.directives.map((directive) => directive.directiveId),
    ['d-2'],
  );

  await expectError(
    await h.handler(new Request('http://local/api/layers/directives?audience=chat')),
    403,
    'AUDIENCE_FORBIDDEN',
  );
  await expectError(
    await h.handler(new Request('http://local/api/layers/directives?audience=reflex')),
    403,
    'AUDIENCE_FORBIDDEN',
  );
  await expectError(
    await h.handler(new Request('http://local/api/layers/directives?audience=all')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(new Request('http://local/api/layers/directives?pending=maybe')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(new Request('http://local/api/layers/directives?limit=0')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(new Request('http://local/api/layers/directives?sinceId=-1')),
    400,
    'INVALID_ARGS',
  );

  const ackRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives/ack', {
      directiveId: 'd-1',
      consumer: 'worker',
      status: 'applied',
      note: 'done',
      resolution: 'built shelter',
    }),
  );
  assert.equal(ackRes.status, 200);
  const ack = await readJson<LayerDirectiveAckResponse>(ackRes);
  assert.equal(ack.ok, true);
  assert.equal(ack.updated, 1);
  assert.equal(ack.alreadyAcknowledged, false);
  assert.equal(ack.status, 'applied');
  const ackDirective = requireValue(ack.directive, 'acknowledged directive');
  assert.equal(ackDirective.directiveId, 'd-1');
  assert.equal(ackDirective.status, 'applied');
  assert.equal(ackDirective.resolution, 'built shelter');
  assert.equal(ack.pendingCount, 1);

  const ackAgainRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives/ack', { directiveId: 'd-1', consumer: 'worker' }),
  );
  assert.equal(ackAgainRes.status, 200);
  const ackAgain = await readJson<LayerDirectiveAckResponse>(ackAgainRes);
  assert.equal(ackAgain.ok, true);
  assert.equal(ackAgain.updated, 0);
  assert.equal(ackAgain.alreadyAcknowledged, true);
  assert.equal(ackAgain.directive?.status, 'applied');

  const pendingAfter = await readJson<LayerDirectiveListResponse>(
    await h.handler(new Request('http://local/api/layers/directives?pending=1')),
  );
  assert.deepEqual(
    pendingAfter.directives.map((directive) => directive.directiveId),
    ['d-2'],
  );

  const numericId = firstItem(pendingAfter.directives, 'pending directive').id;
  const numericAck = await readJson<LayerDirectiveAckResponse>(
    await h.handler(
      jsonRequest('POST', '/api/layers/directives/ack', { id: numericId, status: 'accepted' }),
    ),
  );
  assert.equal(numericAck.ok, true);
  assert.equal(numericAck.updated, 1);
  assert.equal(numericAck.status, 'accepted');

  await expectError(
    await h.handler(
      jsonRequest('POST', '/api/layers/directives/ack', { directiveId: 'missing' }),
    ),
    404,
    'UNKNOWN_DIRECTIVE',
  );
  await expectError(
    await h.handler(
      jsonRequest('POST', '/api/layers/directives/ack', { directiveId: 'd-2', consumer: 'chat' }),
    ),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(jsonRequest('POST', '/api/layers/directives/ack', { consumer: 'worker' })),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(
      jsonRequest('POST', '/api/layers/directives/ack', { directiveId: 'd-2', status: 'bogus' }),
    ),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(
      jsonRequest('POST', '/api/layers/directives/ack', { directiveId: 'd-2', id: 0 }),
    ),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(
      jsonRequest('POST', '/api/layers/directives/ack', { directiveId: 'd-2', extra: true }),
    ),
    400,
    'INVALID_ARGS',
  );
});

/* -------------------------------------------------------------------------- */
/* Reports                                                                    */
/* -------------------------------------------------------------------------- */

void test('worker reports: attribution, stale/unknown handling and self-reported experience only', async () => {
  const h = createHarness({ withContext: true });
  await h.controller.attachChat({ sessionId: 'chat-1', label: 'DSH' });

  const submitRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'build a farm',
      directiveId: 'dir-a',
      mode: 'append',
    }),
  );
  assert.equal(submitRes.status, 201);
  const taskId = requireValue(h.controller.summary().worker, 'worker task').taskId;

  const reportRes = await h.handler(
    jsonRequest('POST', '/api/layers/reports', {
      directiveId: 'dir-a',
      status: 'completed',
      summary: 'Farm built',
      goalId: 'goal-1',
      taskId,
      priority: 'urgent',
      data: {
        secret: 'REPORT_DATA_MARKER',
        experience: { lessons: ['store seeds'], tags: ['farm'], tools: ['mc_use'] },
      },
    }),
  );
  assert.equal(reportRes.status, 200);
  const report = await readJson<LayerReportAcceptedResponse>(reportRes);
  assert.equal(report.ok, true);
  assert.equal(report.report.selfReported, true);
  assert.equal(report.report.status, 'completed');
  assert.equal(report.report.summary, 'Farm built');
  assert.equal(report.report.directiveId, 'dir-a');
  assert.equal(report.report.goalId, 'goal-1');
  assert.equal(report.report.taskId, taskId);
  assert.equal(report.report.stale, false);
  assert.equal(report.bindsToCurrentTask, true);
  assert.equal(report.lifecycle, 'stopped');
  const reportExperience = requireValue(report.experience, 'report experience');
  assert.equal(reportExperience.selfReported, true);
  assert.equal(reportExperience.realOutcomeVerified, false);
  assert.equal(reportExperience.outcome, 'completed');
  assert.equal(report.experienceId, 'exp-1');
  assert.equal(h.learning.recorded.length, 1);
  const recorded = firstItem(h.learning.recorded, 'recorded experience');
  assert.equal(recorded.selfReported, true);
  assert.equal(recorded.realOutcomeVerified, false);
  assert.equal(recorded.source, 'worker_report');
  assert.deepEqual(recorded.lessons, ['store seeds']);
  assert.deepEqual(recorded.tags, ['farm']);
  assert.deepEqual(recorded.tools, ['mc_use']);
  assert.equal(h.worker.stops.length, 1);
  const stopRequest = firstItem(h.worker.stops, 'lifecycle stop');
  assert.equal(stopRequest.taskId, taskId);
  assert.equal(stopRequest.reason, 'completed');
  assert.equal(h.controller.summary().worker, null);
  const reportText = JSON.stringify(report);
  assert.ok(!reportText.includes('"wakeup"'));
  assert.ok(!reportText.includes('"context"'));
  assert.ok(!reportText.includes('chat_hint'));

  const unknownRes = await h.handler(
    jsonRequest('POST', '/api/layers/reports', {
      directiveId: 'missing-directive',
      status: 'update',
      summary: 'ghost report',
    }),
  );
  assert.equal(unknownRes.status, 422);
  const unknown = await readJson<LayerReportRejectedResponse>(unknownRes);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.rejected, true);
  assert.equal(unknown.error.code, 'UNKNOWN_DIRECTIVE');
  assert.equal(unknown.ledgerEntry.outcome, 'rejected');
  assert.equal(unknown.ledgerEntry.reason, 'UNKNOWN_DIRECTIVE');
  assert.equal(h.learning.recorded.length, 1);
  assert.equal(h.worker.stops.length, 1);
  assert.equal(h.controller.summary().worker, null);

  // Active worker on dir-c; a late terminal report for dir-b is accepted as stale
  // and must not end the newer task.
  const startB = await h.handler(
    jsonRequest('POST', '/api/layers/directives', { text: 'build a wall', directiveId: 'dir-b' }),
  );
  assert.equal(startB.status, 201);
  const activeTaskB = requireValue(h.controller.summary().worker, 'worker task B').taskId;
  const steerC = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'add a gate',
      directiveId: 'dir-c',
      mode: 'append',
    }),
  );
  assert.equal(steerC.status, 201);
  assert.equal(h.worker.starts.length, 2);
  assert.equal(h.worker.steers.length, 1);
  const staleRes = await h.handler(
    jsonRequest('POST', '/api/layers/reports', {
      directiveId: 'dir-b',
      status: 'completed',
      summary: 'Wall done',
    }),
  );
  assert.equal(staleRes.status, 200);
  const stale = await readJson<LayerReportAcceptedResponse>(staleRes);
  assert.equal(stale.ok, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.bindsToCurrentTask, false);
  assert.equal(stale.lifecycle, 'none');
  assert.equal(stale.report.stale, true);
  assert.equal(stale.report.directiveId, 'dir-b');
  assert.equal(h.learning.recorded.length, 2);
  assert.equal(h.worker.stops.length, 1);
  const activeAfterStale = requireValue(h.controller.summary().worker, 'active worker after stale');
  assert.equal(activeAfterStale.taskId, activeTaskB);
  assert.equal(activeAfterStale.directiveId, 'dir-c');

  // No status/directive reference: defaults to "update", never touches the task.
  const minimalRes = await h.handler(
    jsonRequest('POST', '/api/layers/reports', { summary: 'heartbeat update' }),
  );
  assert.equal(minimalRes.status, 200);
  const minimal = await readJson<LayerReportAcceptedResponse>(minimalRes);
  assert.equal(minimal.report.status, 'update');
  assert.equal(minimal.stale, false);
  assert.equal(minimal.bindsToCurrentTask, false);
  assert.equal(minimal.experience, null);
  assert.equal(h.controller.summary().worker?.taskId, activeTaskB);
  assert.equal(h.learning.recorded.length, 2);

  const invalidBodies: readonly unknown[] = [
    { status: 'update' },
    { status: 'update', summary: '   ' },
    { summary: 'x', status: 5 },
    { summary: 'x', status: 'bad status' },
    { summary: 'x', directiveId: 1.5 },
    { summary: 'x', directiveId: true },
    { summary: 'x', directiveId: '' },
    { summary: 'x', directiveId: 'x'.repeat(129) },
    { summary: 'x', goalId: 5 },
    { summary: 'x', goalId: 'g'.repeat(129) },
    { summary: 'x', taskId: 5 },
    { summary: 'x', priority: 'extreme' },
    { summary: 'x', needsOwnerInput: 'yes' },
    { summary: 'x', data: [] },
    { summary: 'x', data: null },
    { summary: 'x', experience: 'nope' },
    { summary: 'x', lessons: 'nope' },
    { summary: 'x', lessons: [1] },
    { summary: 'x', tags: ['t'.repeat(513)] },
    { summary: 'x', tools: new Array<string>(101).fill('mc_status') },
    { summary: 'x', unknownField: true },
    { summary: 'x'.repeat(4001) },
  ];
  for (const body of invalidBodies) {
    await expectError(
      await h.handler(jsonRequest('POST', '/api/layers/reports', body)),
      400,
      'INVALID_ARGS',
    );
  }
  assert.equal(h.learning.recorded.length, 2);
  assert.equal(h.worker.stops.length, 1);
});

/* -------------------------------------------------------------------------- */
/* Explicit Worker stop                                                       */
/* -------------------------------------------------------------------------- */

void test('worker stop: only the explicit route stops, unbound is 409, other capabilities stay intact', async () => {
  const h = createHarness({ withContext: true });

  await expectError(
    await h.handler(jsonRequest('POST', '/api/layers/worker/stop', {})),
    409,
    'NO_ACTIVE_WORKER',
  );
  assert.equal(h.worker.stops.length, 0);

  await h.controller.attachChat({ sessionId: 'chat-1', label: 'DSH' });
  const submitRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'mine stone',
      directiveId: 'stop-dir-1',
      mode: 'steer',
    }),
  );
  assert.equal(submitRes.status, 201);
  const taskId = requireValue(h.controller.summary().worker, 'worker task').taskId;
  assert.equal(h.worker.stops.length, 0);

  await expectError(
    await h.handler(jsonRequest('POST', '/api/layers/worker/stop', { taskId: 'other-task' })),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(jsonRequest('POST', '/api/layers/worker/stop', { reason: 'because' })),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(
      jsonRequest('POST', '/api/layers/worker/stop', { taskId, workerId: 'different' }),
    ),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(jsonRequest('POST', '/api/layers/worker/stop', { extra: true })),
    400,
    'INVALID_ARGS',
  );
  assert.equal(h.worker.stops.length, 0);
  assert.equal(h.controller.summary().worker?.taskId, taskId);

  const stopRes = await h.handler(
    jsonRequest('POST', '/api/layers/worker/stop', { reason: 'owner_request', workerId: taskId }),
  );
  assert.equal(stopRes.status, 200);
  const stopped = await readJson<LayerWorkerStopResponse>(stopRes);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stoppedTaskId, taskId);
  assert.equal(stopped.lifecycleCalled, true);
  assert.equal(stopped.reason, 'owner_request');
  assert.equal(h.worker.stops.length, 1);
  const stopRequest = firstItem(h.worker.stops, 'explicit worker stop');
  assert.equal(stopRequest.taskId, taskId);
  assert.equal(stopRequest.reason, 'owner_request');

  const status = await readJson<LayerStatusResponse>(
    await h.handler(new Request('http://local/api/layers/status')),
  );
  assert.equal(status.state, 'chat_bound');
  assert.equal(status.worker, null);
  assert.equal(status.pendingDirectives, 1);

  await expectError(
    await h.handler(jsonRequest('POST', '/api/layers/worker/stop', {})),
    409,
    'NO_ACTIVE_WORKER',
  );
  assert.equal(h.worker.stops.length, 1);

  const packRes = await h.handler(new Request('http://local/api/context/pack?audience=chat'));
  assert.equal(packRes.status, 200);
  const nextRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'try again',
      directiveId: 'stop-dir-2',
      mode: 'steer',
    }),
  );
  assert.equal(nextRes.status, 201);
  assert.equal(h.worker.starts.length, 2);
  assert.equal(h.worker.stops.length, 1);
});

/* -------------------------------------------------------------------------- */
/* SSE stream                                                                 */
/* -------------------------------------------------------------------------- */

void test('SSE worker stream: headers, comment, directive/wakeup frames with context, replay and cancel cleanup', async () => {
  const h = createHarness({ withContext: true, wrapStream: true });
  await h.controller.attachChat({ sessionId: 'chat-1', label: 'DSH' });

  const streamRes = await h.handler(new Request('http://local/api/layers/stream?audience=worker'));
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(streamRes.headers.get('cache-control'), 'no-cache, no-transform');
  assert.equal(streamRes.headers.get('connection'), 'keep-alive');
  assert.equal(streamRes.headers.get('cache-control')?.includes('no-store'), false);
  const sse = new SseReader(streamRes);
  assert.equal(await sse.nextComment(), 'connected');

  const submitRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'stream build',
      directiveId: 'stream-dir-1',
      mode: 'append',
      urgency: 'high',
    }),
  );
  assert.equal(submitRes.status, 201);

  const directiveFrame = await sse.nextFrame();
  assert.equal(directiveFrame.event, 'directive');
  assert.equal(directiveFrame.id, String(directiveFrame.frame.id));
  assert.equal(directiveFrame.frame.audience, 'worker');
  const directiveDelivery = expectRecord(directiveFrame.frame.payload, 'directive delivery');
  const directivePayload = expectRecord(directiveDelivery['payload'], 'directive payload');
  assert.equal(directivePayload['directiveId'], 'stream-dir-1');
  assert.equal(directivePayload['text'], 'stream build');
  assert.equal(directivePayload['mode'], 'append');
  assert.equal(expectRecord(directiveDelivery['directive'], 'delivery directive')['directiveId'], 'stream-dir-1');
  assert.ok(directiveFrame.frame.context !== null);
  const packet = directiveFrame.frame.context;
  assert.ok(isContextPacket(packet));
  assert.equal(packet.audience, 'worker');
  assert.ok(
    packet.items.some(
      (item) => item.kind === 'worker_task' && item.summary.includes('query=stream build'),
    ),
  );
  assert.ok(directiveFrame.raw.includes('"context"'));

  const wakeupFrame = await sse.nextFrame();
  assert.equal(wakeupFrame.event, 'wakeup');
  assert.equal(wakeupFrame.frame.audience, 'worker');
  assert.equal(wakeupFrame.frame.context?.audience, 'worker');
  const wakeupView = expectRecord(wakeupFrame.frame.payload['wakeup'], 'wakeup view');
  assert.equal(wakeupView['kind'], 'owner_directive');
  assert.equal(wakeupView['audience'], 'worker');

  const deliveredBefore = h.tracking.delivered;
  await sse.cancel();
  assert.equal(h.tracking.unsubscribed, 1);
  assert.deepEqual(h.tracking.openCalls, [{ audience: 'worker' }]);

  const afterCancel = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'after cancel',
      directiveId: 'stream-dir-2',
      mode: 'append',
    }),
  );
  assert.equal(afterCancel.status, 201);
  assert.equal(h.tracking.delivered, deliveredBefore);

  // Replay via ?lastEventId=... returns only frames after the cursor.
  const cursor = h.controller.audienceStream('worker').latestEventId;
  assert.ok(cursor > 0);
  const replaySubmit = await h.controller.submitDirective({
    text: 'second build',
    directiveId: 'replay-2',
    mode: 'append',
  });
  assert.equal(replaySubmit.directive.directiveId, 'replay-2');
  const replayRes = await h.handler(
    new Request(`http://local/api/layers/stream?audience=worker&lastEventId=${cursor}`),
  );
  assert.equal(replayRes.status, 200);
  const replaySse = new SseReader(replayRes);
  assert.equal(await replaySse.nextComment(), 'connected');
  const replayDirective = await replaySse.nextFrame();
  assert.ok(replayDirective.frame.id > cursor);
  assert.equal(replayDirective.event, 'directive');
  const replayPayload = expectRecord(
    expectRecord(replayDirective.frame.payload, 'replay delivery')['payload'],
    'replay payload',
  );
  assert.equal(replayPayload['directiveId'], 'replay-2');
  const replayWakeup = await replaySse.nextFrame();
  assert.ok(replayWakeup.frame.id > cursor);
  assert.equal(replayWakeup.event, 'wakeup');
  assert.equal(replayWakeup.frame.audience, 'worker');
  assert.deepEqual(h.tracking.openCalls.at(-1), { audience: 'worker', lastEventId: cursor });
  await replaySse.cancel();

  // Header-based Last-Event-ID is honored as well.
  const cursor2 = h.controller.audienceStream('worker').latestEventId;
  await h.controller.submitDirective({ text: 'third build', directiveId: 'replay-3' });
  const headerRes = await h.handler(
    new Request('http://local/api/layers/stream?audience=worker', {
      headers: { 'Last-Event-ID': String(cursor2) },
    }),
  );
  assert.equal(headerRes.status, 200);
  const headerSse = new SseReader(headerRes);
  assert.equal(await headerSse.nextComment(), 'connected');
  const headerFrame = await headerSse.nextFrame();
  assert.ok(headerFrame.frame.id > cursor2);
  assert.equal(headerFrame.event, 'directive');
  const headerPayload = expectRecord(
    expectRecord(headerFrame.frame.payload, 'header delivery')['payload'],
    'header payload',
  );
  assert.equal(headerPayload['directiveId'], 'replay-3');
  assert.deepEqual(h.tracking.openCalls.at(-1), { audience: 'worker', lastEventId: cursor2 });
  await headerSse.cancel();

  // Configurable initial comment / heartbeat.
  const silentHandler = createLayerApiHandler({
    ...h.services,
    stream: { initialComment: false },
  });
  const quietCursor = h.controller.audienceStream('worker').latestEventId;
  const silentRes = await silentHandler(
    new Request(`http://local/api/layers/stream?audience=worker&lastEventId=${quietCursor}`),
  );
  assert.equal(silentRes.status, 200);
  const silentSse = new SseReader(silentRes);
  await h.controller.submitDirective({ text: 'quiet frame', directiveId: 'quiet-1' });
  const quietFrame = await silentSse.nextFrame();
  assert.equal(quietFrame.event, 'directive');
  const quietPayload = expectRecord(
    expectRecord(quietFrame.frame.payload, 'quiet delivery')['payload'],
    'quiet payload',
  );
  assert.equal(quietPayload['directiveId'], 'quiet-1');
  await silentSse.cancel();

  const heartbeatHandler = createLayerApiHandler({
    ...h.services,
    stream: { initialComment: false, heartbeatMs: 25 },
  });
  const heartbeatCursor = h.controller.audienceStream('plugin').latestEventId;
  const heartbeatRes = await heartbeatHandler(
    new Request(`http://local/api/layers/stream?audience=plugin&lastEventId=${heartbeatCursor}`),
  );
  assert.equal(heartbeatRes.status, 200);
  const heartbeatSse = new SseReader(heartbeatRes);
  assert.equal(await heartbeatSse.nextComment(), 'heartbeat');
  await heartbeatSse.cancel();
});

void test('SSE filtering: chat, worker and plugin streams only receive their audience frames', async () => {
  const h = createHarness({ withContext: true, wrapStream: true });

  const pluginRes = await h.handler(new Request('http://local/api/layers/stream?audience=plugin'));
  const chatRes = await h.handler(new Request('http://local/api/layers/stream?audience=chat'));
  const workerRes = await h.handler(new Request('http://local/api/layers/stream?audience=worker'));
  assert.equal(pluginRes.status, 200);
  assert.equal(chatRes.status, 200);
  assert.equal(workerRes.status, 200);
  const pluginSse = new SseReader(pluginRes);
  const chatSse = new SseReader(chatRes);
  const workerSse = new SseReader(workerRes);
  assert.equal(await pluginSse.nextComment(), 'connected');
  assert.equal(await chatSse.nextComment(), 'connected');
  assert.equal(await workerSse.nextComment(), 'connected');

  await h.controller.attachChat({ sessionId: 'chat-1', label: 'DSH' });
  const layerState = await pluginSse.nextFrame();
  assert.equal(layerState.event, 'layer_state');
  assert.equal(layerState.frame.audience, 'plugin');
  assert.equal(layerState.frame.context, null);
  const layerStatePayload = expectRecord(layerState.frame.payload['layerState'], 'layer state');
  assert.equal(layerStatePayload['state'], 'chat_bound');

  const submitRes = await h.handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'filtered directive',
      directiveId: 'filter-1',
      mode: 'append',
    }),
  );
  assert.equal(submitRes.status, 201);

  const pluginDirective = await pluginSse.nextFrame();
  assert.equal(pluginDirective.event, 'directive');
  assert.equal(pluginDirective.frame.audience, 'plugin');
  assert.equal(
    expectRecord(
      expectRecord(pluginDirective.frame.payload, 'plugin delivery')['payload'],
      'plugin directive payload',
    )['directiveId'],
    'filter-1',
  );
  const pluginContext = requireValue(pluginDirective.frame.context, 'plugin context');
  assert.equal(pluginContext.audience, 'plugin');
  assert.deepEqual(pluginContext.items.map((item) => item.kind), ['plugin_view']);

  const workerDirective = await workerSse.nextFrame();
  assert.equal(workerDirective.event, 'directive');
  assert.equal(workerDirective.frame.audience, 'worker');
  assert.equal(
    expectRecord(
      expectRecord(workerDirective.frame.payload, 'worker delivery')['payload'],
      'worker directive payload',
    )['directiveId'],
    'filter-1',
  );
  const workerContext = requireValue(workerDirective.frame.context, 'worker context');
  assert.equal(workerContext.audience, 'worker');

  const reportRes = await h.handler(
    jsonRequest('POST', '/api/layers/reports', { status: 'update', summary: 'chat update' }),
  );
  assert.equal(reportRes.status, 200);

  // Chat saw neither the plugin layer_state nor the worker directive frames.
  const chatFrame = await chatSse.nextFrame();
  assert.equal(chatFrame.event, 'wakeup');
  assert.equal(chatFrame.frame.audience, 'chat');
  const chatContext = requireValue(chatFrame.frame.context, 'chat context');
  assert.equal(chatContext.audience, 'chat');
  assert.ok(chatContext.items.some((item) => item.kind === 'chat_hint'));
  const chatWakeup = expectRecord(chatFrame.frame.payload['wakeup'], 'chat wakeup');
  assert.equal(chatWakeup['kind'], 'worker_report');
  assert.ok(typeof chatWakeup['summary'] === 'string' && chatWakeup['summary'].includes('Worker report'));

  const pluginDirectiveWakeup = await pluginSse.nextFrame();
  assert.equal(pluginDirectiveWakeup.event, 'wakeup');
  assert.equal(pluginDirectiveWakeup.frame.audience, 'plugin');
  const pluginDirectiveWakeupView = expectRecord(
    pluginDirectiveWakeup.frame.payload['wakeup'],
    'plugin directive wakeup',
  );
  assert.equal(pluginDirectiveWakeupView['audience'], 'worker');

  const pluginReportWakeup = await pluginSse.nextFrame();
  assert.equal(pluginReportWakeup.event, 'wakeup');
  assert.equal(pluginReportWakeup.frame.audience, 'plugin');
  const pluginPayload = expectRecord(pluginReportWakeup.frame.payload['wakeup'], 'plugin wakeup');
  assert.equal(pluginPayload['audience'], 'chat');

  await pluginSse.cancel();
  await chatSse.cancel();
  await workerSse.cancel();
  assert.equal(h.tracking.unsubscribed, 3);
});

void test('SSE errors: audience validation, reflex forbidden, method and missing stream capability', async () => {
  const h = createHarness({ wrapStream: true });
  await expectError(
    await h.handler(new Request('http://local/api/layers/stream')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(new Request('http://local/api/layers/stream?audience=reflex')),
    403,
    'AUDIENCE_FORBIDDEN',
  );
  await expectError(
    await h.handler(new Request('http://local/api/layers/stream?audience=all')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(new Request('http://local/api/layers/stream?audience=both')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(
      new Request('http://local/api/layers/stream?audience=worker&lastEventId=abc'),
    ),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(
      new Request('http://local/api/layers/stream?audience=worker&lastEventId=-1'),
    ),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await h.handler(
      new Request('http://local/api/layers/stream?audience=worker', {
        headers: { 'Last-Event-ID': 'nope' },
      }),
    ),
    400,
    'INVALID_ARGS',
  );
  const wrongMethod = await h.handler(
    new Request('http://local/api/layers/stream?audience=worker', { method: 'POST' }),
  );
  await expectError(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  assert.equal(h.tracking.openCalls.length, 0);

  const minimal = companionWithoutCapabilities(h.controller);
  const minimalHandler = createLayerApiHandler({ companion: minimal, logger: h.logger });
  await expectError(
    await minimalHandler(new Request('http://local/api/layers/stream?audience=worker')),
    501,
    'NOT_IMPLEMENTED',
  );
  const minimalStatus = await readJson<LayerStatusResponse>(
    await minimalHandler(new Request('http://local/api/layers/status')),
  );
  assert.equal(minimalStatus.ok, true);
  assert.equal(minimalStatus.pendingDirectivesSummary, null);
  assert.equal(minimalStatus.latestReport, null);
  await expectError(
    await minimalHandler(new Request('http://local/api/layers/directives')),
    501,
    'NOT_IMPLEMENTED',
  );
});

/* -------------------------------------------------------------------------- */
/* Routing, body limits, internal errors                                      */
/* -------------------------------------------------------------------------- */

void test('routing and body errors: 404, 405 Allow, JSON/object/UTF-8/size validation, no CORS', async () => {
  const h = createHarness();

  const notFound = await h.handler(new Request('http://local/api/layers/unknown'));
  const notFoundBody = await expectError(notFound, 404, 'NOT_FOUND');
  assert.deepEqual(Object.keys(notFoundBody).sort(), ['error', 'ok']);
  assert.deepEqual(Object.keys(expectRecord(notFoundBody['error'], 'error')).sort(), [
    'code',
    'message',
  ]);
  assert.equal(notFound.headers.get('access-control-allow-origin'), null);

  const wrongMethod1 = await h.handler(
    new Request('http://local/api/layers/status', { method: 'POST' }),
  );
  await expectError(wrongMethod1, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod1.headers.get('allow'), 'GET');

  const wrongMethod2 = await h.handler(
    new Request('http://local/api/layers/directives', { method: 'DELETE' }),
  );
  await expectError(wrongMethod2, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod2.headers.get('allow'), 'GET, POST');

  const wrongMethod3 = await h.handler(new Request('http://local/api/layers/reports'));
  await expectError(wrongMethod3, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod3.headers.get('allow'), 'POST');

  const wrongMethod4 = await h.handler(
    new Request('http://local/api/presets', { method: 'PUT' }),
  );
  await expectError(wrongMethod4, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod4.headers.get('allow'), 'GET, POST');

  await expectError(
    await h.handler(
      new Request('http://local/api/presets/fishing/mc_fishing_default', { method: 'POST' }),
    ),
    405,
    'METHOD_NOT_ALLOWED',
  );

  await expectError(
    await h.handler(textRequest('POST', '/api/layers/directives', '{bad json')),
    400,
    'INVALID_ARGS',
  );
  for (const rawBody of ['[]', '"text"', 'null', '42', 'true']) {
    await expectError(
      await h.handler(textRequest('POST', '/api/layers/reports', rawBody)),
      400,
      'INVALID_ARGS',
    );
  }
  await expectError(
    await h.handler(new Request('http://local/api/layers/directives', { method: 'POST' })),
    400,
    'INVALID_ARGS',
  );

  const oversizedBody = JSON.stringify({ text: 'x'.repeat(DEFAULT_MAX_JSON_BODY_BYTES + 16) });
  const declaredRes = await h.handler(
    new Request('http://local/api/layers/directives', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(oversizedBody.length + 1000),
      },
      body: oversizedBody,
    }),
  );
  await expectError(declaredRes, 413, 'PAYLOAD_TOO_LARGE');

  const encoder = new TextEncoder();
  const encoded = encoder.encode(oversizedBody);
  const streamBody = new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      controller.enqueue(encoded);
      controller.close();
    },
  });
  const streamedRes = await h.handler(
    new Request('http://local/api/layers/directives', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: streamBody,
      duplex: 'half',
    }),
  );
  await expectError(streamedRes, 413, 'PAYLOAD_TOO_LARGE');

  await expectError(
    await h.handler(
      new Request('http://local/api/presets', { method: 'POST', body: '{"a":1}' }),
    ),
    503,
    'PRESETS_UNAVAILABLE',
  );
});

void test('parseJsonBody: byte ceiling, UTF-8 and malformed input', async () => {
  const parsed = await parseJsonBody(
    new Request('http://local/x', { method: 'POST', body: '{"a":1}' }),
    64,
  );
  assert.deepEqual(parsed, { a: 1 });

  await assert.rejects(
    parseJsonBody(new Request('http://local/x', { method: 'POST', body: '{"a":1}' }), 4),
    (error: unknown): boolean => {
      assert.ok(error instanceof LayerApiError);
      assert.equal(error.status, 413);
      assert.equal(error.code, 'PAYLOAD_TOO_LARGE');
      return true;
    },
  );
  await assert.rejects(
    parseJsonBody(new Request('http://local/x', { method: 'POST', body: '{"a":' }), 64),
    (error: unknown): boolean => {
      assert.ok(error instanceof LayerApiError);
      assert.equal(error.status, 400);
      return true;
    },
  );
  await assert.rejects(
    parseJsonBody(
      new Request('http://local/x', { method: 'POST', body: new Uint8Array([0xff, 0xfe, 0xfd]) }),
      64,
    ),
    (error: unknown): boolean => {
      assert.ok(error instanceof LayerApiError);
      assert.equal(error.status, 400);
      assert.equal(error.code, 'INVALID_ARGS');
      return true;
    },
  );
  await assert.rejects(
    parseJsonBody(new Request('http://local/x', { method: 'POST' }), 64),
    (error: unknown): boolean => {
      assert.ok(error instanceof LayerApiError);
      assert.equal(error.status, 400);
      return true;
    },
  );
  await assert.rejects(
    parseJsonBody(new Request('http://local/x', { method: 'POST', body: '{}' }), 0),
    RangeError,
  );
});

void test('internal failures: generic 500, no stack/message leakage, logged, disposed controller is 409', async () => {
  const h = createHarness();
  const logger = new CapturingLogger();
  const failingCompanion: LayerCompanion = {
    summary: (): CompanionSummary => {
      throw new Error('SECRET_INTERNAL_DETAIL');
    },
    submitDirective: (input: unknown) => h.controller.submitDirective(input),
    acknowledgeDirective: (input: unknown) => h.controller.acknowledgeDirective(input),
    deliverReport: (raw: unknown) => h.controller.deliverReport(raw),
    stopWorker: (input?: unknown) => h.controller.stopWorker(input),
  };
  const failingHandler = createLayerApiHandler({ companion: failingCompanion, logger });
  const failed = await failingHandler(new Request('http://local/api/layers/status'));
  const failedBody = await expectError(failed, 500, 'INTERNAL_ERROR', [
    'SECRET_INTERNAL_DETAIL',
    'secretError',
    'at LayerApi',
  ]);
  assert.deepEqual(Object.keys(failedBody).sort(), ['error', 'ok']);
  assert.ok(
    logger.entries.some(
      (entry) => entry.level === 'error' && entry.message === 'http layer api request failed',
    ),
  );
  assert.ok(JSON.stringify(logger.entries).includes('SECRET_INTERNAL_DETAIL'));

  const agentLogger = new CapturingLogger();
  const agentFailing: LayerCompanion = {
    ...failingCompanion,
    summary: (): CompanionSummary => {
      throw new AgentError('SERVER_UNREACHABLE', 'SECRET_AGENT_ERROR_DETAIL');
    },
  };
  const agentHandler = createLayerApiHandler({ companion: agentFailing, logger: agentLogger });
  await expectError(
    await agentHandler(new Request('http://local/api/layers/status')),
    500,
    'INTERNAL_ERROR',
    ['SECRET_AGENT_ERROR_DETAIL'],
  );

  const disposed = createHarness();
  await disposed.controller.dispose();
  await expectError(
    await disposed.handler(
      jsonRequest('POST', '/api/layers/directives', { text: 'after dispose' }),
    ),
    409,
    'COMPANION_DISPOSED',
  );
  await expectError(
    await disposed.handler(jsonRequest('POST', '/api/layers/worker/stop', {})),
    409,
    'COMPANION_DISPOSED',
  );
  await expectError(
    await disposed.handler(jsonRequest('POST', '/api/layers/reports', { summary: 'hello' })),
    409,
    'COMPANION_DISPOSED',
  );
  const disposedStatus = await readJson<LayerStatusResponse>(
    await disposed.handler(new Request('http://local/api/layers/status')),
  );
  assert.equal(disposedStatus.state, 'disposed');
  assert.equal(disposedStatus.chat, null);
});

/* -------------------------------------------------------------------------- */
/* Presets (optional registry injection)                                      */
/* -------------------------------------------------------------------------- */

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

function customPresetManifest(name: string): Record<string, unknown> {
  return {
    id: name,
    name,
    category: 'fishing',
    description: 'HTTP preset test',
    paramsSchema: { type: 'object', properties: {} },
    implementation: { kind: 'declarative', steps: [{ id: 'status', tool: 'mc_status', args: {} }] },
  };
}

void test('presets API: list, detail, save/import through registry validation and scope errors', async () => {
  const h = createHarness();
  const identity: SessionIdentity = {
    serverKey: 'alpha',
    host: '127.0.0.1',
    port: 25565,
    dimension: 'overworld',
  };
  const registry = new PresetRegistry({
    repository: new MemoryPresetRepository(),
    clock: h.clock,
    ids: new FakeIds(),
  });
  const handler = createLayerApiHandler({
    ...h.services,
    presets: registry,
    identity: () => identity,
  });

  await expectError(
    await h.handler(new Request('http://local/api/presets')),
    503,
    'PRESETS_UNAVAILABLE',
  );
  const noIdentityHandler = createLayerApiHandler({ ...h.services, presets: registry });
  await expectError(
    await noIdentityHandler(new Request('http://local/api/presets')),
    503,
    'PRESET_SCOPE_UNAVAILABLE',
  );
  await expectError(
    await noIdentityHandler(
      jsonRequest('POST', '/api/presets', { manifest: customPresetManifest('mc_fishing_http_1') }),
    ),
    503,
    'PRESET_SCOPE_UNAVAILABLE',
  );

  const listRes = await handler(new Request('http://local/api/presets?category=fishing'));
  assert.equal(listRes.status, 200);
  const list = await readJson<LayerPresetListResponse>(listRes);
  assert.equal(list.ok, true);
  assert.equal(list.scopeKey, 'alpha|overworld');
  assert.equal(list.category, 'fishing');
  assert.ok(list.presets.some((entry) => entry.manifest.name === 'mc_fishing_default' && entry.builtin));
  assert.ok(list.presets.every((entry) => entry.manifest.category === 'fishing'));
  assert.ok(list.presets.every((entry) => entry.builtin));

  const disabledList = await readJson<LayerPresetListResponse>(
    await handler(new Request('http://local/api/presets?category=fishing&includeDisabled=1')),
  );
  assert.ok(disabledList.presets.length >= list.presets.length);
  await expectError(
    await handler(new Request('http://local/api/presets?category=Bad')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await handler(new Request('http://local/api/presets?includeDisabled=maybe')),
    400,
    'INVALID_ARGS',
  );

  const detailRes = await handler(
    new Request('http://local/api/presets/fishing/mc_fishing_default'),
  );
  assert.equal(detailRes.status, 200);
  const detail = await readJson<LayerPresetDetailResponse>(detailRes);
  assert.equal(detail.ok, true);
  assert.equal(detail.scopeKey, 'alpha|overworld');
  assert.equal(detail.category, 'fishing');
  assert.equal(detail.preset.manifest.name, 'mc_fishing_default');
  assert.equal(detail.preset.builtin, true);

  await expectError(
    await handler(new Request('http://local/api/presets/mining/mc_fishing_default')),
    404,
    'PRESET_NOT_FOUND',
  );
  await expectError(
    await handler(new Request('http://local/api/presets/fishing/mc_fishing_missing')),
    404,
    'PRESET_NOT_FOUND',
  );
  await expectError(
    await handler(new Request('http://local/api/presets/fishing/Bad%20Name')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await handler(new Request('http://local/api/presets/fishing/%E0%A4%A')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await handler(new Request('http://local/api/presets/fishing/mc_fishing_default/extra')),
    404,
    'NOT_FOUND',
  );

  const saveRes = await handler(
    jsonRequest('POST', '/api/presets', {
      manifest: customPresetManifest('mc_fishing_http_1'),
      source: 'owner',
    }),
  );
  assert.equal(saveRes.status, 201);
  const saved = await readJson<LayerPresetSaveResponse>(saveRes);
  assert.equal(saved.ok, true);
  assert.equal(saved.scopeKey, 'alpha|overworld');
  assert.equal(saved.created, true);
  assert.equal(saved.previousVersion, null);
  assert.equal(saved.preset.name, 'mc_fishing_http_1');
  assert.equal(saved.preset.version, 1);
  assert.equal(saved.preset.source, 'owner');

  const afterSave = await readJson<LayerPresetListResponse>(
    await handler(new Request('http://local/api/presets?category=fishing')),
  );
  const savedEntry = requireValue(
    afterSave.presets.find((entry) => entry.manifest.name === 'mc_fishing_http_1'),
    'saved preset entry',
  );
  assert.equal(savedEntry.builtin, false);
  assert.equal(savedEntry.manifest.source, 'owner');
  assert.equal(savedEntry.manifest.version, 1);

  const updateRes = await handler(
    jsonRequest('POST', '/api/presets', {
      manifest: { ...customPresetManifest('mc_fishing_http_1'), description: 'Updated description' },
      source: 'owner',
    }),
  );
  assert.equal(updateRes.status, 200);
  const updated = await readJson<LayerPresetSaveResponse>(updateRes);
  assert.equal(updated.created, false);
  assert.equal(updated.previousVersion, 1);
  assert.equal(updated.preset.version, 2);
  assert.equal(updated.preset.description, 'Updated description');

  const detailCustom = await readJson<LayerPresetDetailResponse>(
    await handler(new Request('http://local/api/presets/fishing/mc_fishing_http_1')),
  );
  assert.equal(detailCustom.preset.builtin, false);
  assert.equal(detailCustom.preset.manifest.version, 2);

  await expectError(
    await handler(
      jsonRequest('POST', '/api/presets', {
        manifest: { ...customPresetManifest('mc_fishing_http_1'), id: 'mc_fishing_default', name: 'mc_fishing_default' },
      }),
    ),
    409,
    'PRESET_CONFLICT',
  );
  await expectError(
    await handler(
      jsonRequest('POST', '/api/presets', {
        manifest: { name: 'not-valid', category: 'fishing', description: 'x' },
      }),
    ),
    400,
    'PRESET_INVALID',
  );
  await expectError(
    await handler(jsonRequest('POST', '/api/presets', { source: 'bot', manifest: {} })),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await handler(jsonRequest('POST', '/api/presets', { action: 'delete', manifest: {} })),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await handler(jsonRequest('POST', '/api/presets', { source: 'owner' })),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await handler(
      jsonRequest('POST', '/api/presets', {
        manifest: customPresetManifest('mc_fishing_http_9'),
        extra: true,
      }),
    ),
    400,
    'INVALID_ARGS',
  );

  const exportDoc = await registry.exportPreset('mc_fishing_http_1', {
    scopeKey: 'alpha|overworld',
  });
  const importRes = await handler(
    jsonRequest('POST', '/api/presets', {
      action: 'import',
      document: exportDoc,
      asName: 'mc_fishing_http_2',
      source: 'ai',
    }),
  );
  assert.equal(importRes.status, 201);
  const imported = await readJson<LayerPresetSaveResponse>(importRes);
  assert.equal(imported.created, true);
  assert.equal(imported.preset.name, 'mc_fishing_http_2');
  assert.equal(imported.preset.source, 'ai');
  assert.equal(imported.preset.version, 1);
  await expectError(
    await handler(
      jsonRequest('POST', '/api/presets', {
        action: 'import',
        document: exportDoc,
        asName: 'mc_fishing_http_2',
      }),
    ),
    409,
    'PRESET_CONFLICT',
  );
  await expectError(
    await handler(
      jsonRequest('POST', '/api/presets', {
        action: 'import',
        document: exportDoc,
        asName: 'mc_fishing_default',
      }),
    ),
    409,
    'PRESET_CONFLICT',
  );
  await expectError(
    await handler(
      jsonRequest('POST', '/api/presets', {
        action: 'import',
        document: exportDoc,
        asName: 'mc_fishing_http_3',
        overwrite: 'yes',
      }),
    ),
    400,
    'INVALID_ARGS',
  );
});
