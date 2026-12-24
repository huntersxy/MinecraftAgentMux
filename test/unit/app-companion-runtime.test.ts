import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentError, CODES } from '../../src/shared/errors.ts';
import type { ClockPort, IdPort, LoggerPort, SessionIdentity } from '../../src/ports/index.ts';
import type { ExperienceRecordInput, ExperienceSearchOptions } from '../../src/modules/memory/index.ts';
import {
  CompanionController,
  isContextPacket,
  isStreamFrame,
  type CompanionEvent,
  type CompanionEventSourcePort,
  type CompanionExperienceCandidate,
  type CompanionLearningPort,
  type CompanionPersistedState,
  type CompanionReportResult,
  type CompanionRouteResult,
  type CompanionSchedulerPort,
  type CompanionStatusSnapshot,
  type CompanionStorePort,
  type CompanionStreamFrame,
  type CompanionTimerHandle,
  type CompanionWorkerStartRequest,
  type CompanionWorkerSteerRequest,
  type CompanionWorkerStopRequest,
} from '../../src/modules/companion/index.ts';
import {
  createContextBroker,
  perceptionScopeKey,
  type ContextAudience,
  type ContextBroker,
  type ContextItem,
  type ContextPacket,
  type ContextProvider,
  type ContextProviderQuery,
} from '../../src/modules/perception/index.ts';
import {
  PresetRegistry,
  type PresetManifest,
  type PresetRepository,
} from '../../src/modules/automation/index.ts';
import {
  createLayerApiHandler,
  type LayerContextPackResponse,
  type LayerDirectiveAckResponse,
  type LayerDirectiveListResponse,
  type LayerDirectiveSubmitResponse,
  type LayerPresetListResponse,
  type LayerReportAcceptedResponse,
  type LayerStatusResponse,
} from '../../src/interfaces/http/index.ts';
import {
  createCompanionRuntime,
  type CompanionContextBroker,
  type CompanionLearningMemorySource,
  type CompanionWorkerHooks,
} from '../../src/app/companion-runtime.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures and helpers                                                       */
/* -------------------------------------------------------------------------- */

const NOW_MS = Date.UTC(2026, 11, 24, 12, 0, 0);
const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'Test-Server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'minecraft:overworld',
  worldId: 'save-1',
});

class FakeClock implements ClockPort {
  ms = NOW_MS;

  nowMs(): number {
    return this.ms;
  }

  nowIso(): string {
    return new Date(this.ms).toISOString();
  }

  advance(deltaMs: number): void {
    this.ms += deltaMs;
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
    this.entries.push({ level, message, ...(extra === undefined ? {} : { extra }) });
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

  hasWarning(fragment: string): boolean {
    return this.entries.some((entry) => entry.level === 'warn' && entry.message.includes(fragment));
  }
}

interface FakeInterval {
  readonly callback: () => void;
  readonly intervalMs: number;
}

interface FakeTimeout {
  readonly callback: () => void;
  readonly delayMs: number;
}

class FakeScheduler implements CompanionSchedulerPort {
  readonly intervals = new Map<number, FakeInterval>();
  readonly timeouts = new Map<number, FakeTimeout>();
  cancelled = 0;
  #next = 0;

  setInterval(callback: () => void, intervalMs: number): CompanionTimerHandle {
    this.#next += 1;
    const id = this.#next;
    this.intervals.set(id, { callback, intervalMs });
    return {
      cancel: (): void => {
        if (this.intervals.delete(id)) this.cancelled += 1;
      },
    };
  }

  setTimeout(callback: () => void, delayMs: number): CompanionTimerHandle {
    this.#next += 1;
    const id = this.#next;
    this.timeouts.set(id, { callback, delayMs });
    return {
      cancel: (): void => {
        if (this.timeouts.delete(id)) this.cancelled += 1;
      },
    };
  }

  pendingCount(): number {
    return this.intervals.size + this.timeouts.size;
  }

  fireIntervals(): void {
    for (const entry of [...this.intervals.values()]) entry.callback();
  }
}

class RecordingWorkerHooks implements CompanionWorkerHooks {
  readonly starts: CompanionWorkerStartRequest[] = [];
  readonly steers: CompanionWorkerSteerRequest[] = [];
  readonly stops: CompanionWorkerStopRequest[] = [];

  start(request: CompanionWorkerStartRequest): void {
    this.starts.push(request);
  }

  steer(request: CompanionWorkerSteerRequest): void {
    this.steers.push(request);
  }

  stop(request: CompanionWorkerStopRequest): void {
    this.stops.push(request);
  }
}

class FakeMemory implements CompanionLearningMemorySource {
  readonly recorded: ExperienceRecordInput[] = [];
  readonly searches: ExperienceSearchOptions[] = [];
  readonly experience: CompanionLearningMemorySource['experience'];
  failRecord = false;
  failSearch = false;
  disposed = false;

  constructor() {
    this.experience = {
      record: (input: ExperienceRecordInput): Promise<{ readonly entry: { readonly id: string } }> => {
        this.recorded.push(input);
        if (this.failRecord) return Promise.reject(new Error('memory record failed'));
        return Promise.resolve({ entry: { id: `exp-fake-${this.recorded.length}` } });
      },
      search: (
        options: ExperienceSearchOptions,
      ): Promise<{ readonly experiences: readonly Readonly<Record<string, unknown>>[] }> => {
        this.searches.push(options);
        if (this.failSearch) return Promise.reject(new Error('memory search failed'));
        return Promise.resolve({
          experiences: [{ id: 'exp-old', task: 'old task', summary: 'old lesson' }],
        });
      },
    };
  }

  dispose(): Promise<void> {
    this.disposed = true;
    return Promise.resolve();
  }
}

class RecordingStore implements CompanionStorePort {
  readonly saved: CompanionPersistedState[] = [];
  initial: unknown = null;

  load(): unknown {
    return this.initial;
  }

  save(state: CompanionPersistedState): void {
    this.saved.push(state);
  }
}

class EmptyPresetRepository implements PresetRepository {
  list(): Promise<PresetManifest[]> {
    return Promise.resolve([]);
  }

  get(): Promise<PresetManifest | null> {
    return Promise.resolve(null);
  }

  upsert(): Promise<void> {
    return Promise.resolve();
  }

  delete(): Promise<boolean> {
    return Promise.resolve(false);
  }

  setEnabled(): Promise<PresetManifest | null> {
    return Promise.resolve(null);
  }
}

interface ContextCall {
  readonly audience: ContextAudience;
  readonly query?: string;
  readonly scope?: unknown;
}

function makeContextBroker(clock: ClockPort, calls: ContextCall[]): ContextBroker {
  const provider: ContextProvider = {
    id: 'runtime.probe',
    provide(query: ContextProviderQuery): readonly ContextItem[] {
      calls.push({
        audience: query.audience,
        ...(query.query === undefined ? {} : { query: query.query }),
        ...(query.scope === undefined ? {} : { scope: query.scope }),
      });
      return [
        {
          id: `probe:${query.audience}`,
          kind: 'probe',
          summary: `${query.audience}:${query.query ?? ''}`,
          priority: 50,
          provenance: { source: 'test', confidence: 1, observedAt: query.nowMs },
        },
      ];
    },
  };
  return createContextBroker({ clock, builtins: false, providers: [provider] });
}

function makeEmptyRegistry(clock: ClockPort, ids: IdPort): PresetRegistry {
  return new PresetRegistry({
    repository: new EmptyPresetRepository(),
    clock,
    ids,
    builtinPresets: [],
    categories: [],
  });
}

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

function metadataOf(packet: ContextPacket): Readonly<Record<string, unknown>> {
  return requireValue(packet.metadata, 'context packet metadata');
}

function pendingTimers(scheduler: { pendingCount?(): number }): number {
  return scheduler.pendingCount?.() ?? -1;
}

function requireAccepted(result: CompanionReportResult): Extract<CompanionReportResult, { readonly ok: true }> {
  if (!result.ok) assert.fail(`expected accepted report (${result.reason})`);
  return result;
}

function requireRouted(result: CompanionRouteResult): Extract<CompanionRouteResult, { readonly routed: true }> {
  if (!result.routed) assert.fail(`expected routed wakeup (${result.reason})`);
  return result;
}

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let turn = 0; turn < 500; turn += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function readJson<T>(response: Response): Promise<T> {
  const value: unknown = await response.json();
  return value as T;
}

function jsonRequest(method: string, path: string, body?: unknown): Request {
  return new Request(`http://local${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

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
/* Creation, defaults and layer services                                      */
/* -------------------------------------------------------------------------- */

void test('creates a real controller and exposes layer services with sessionRuntime defaults', async () => {
  const clock = new FakeClock();
  const ids = new FakeIds();
  const logger = new CapturingLogger();
  const otherLogger = new CapturingLogger();
  const calls: ContextCall[] = [];
  const broker = makeContextBroker(clock, calls);
  const scheduler = new FakeScheduler();
  const hooks = new RecordingWorkerHooks();
  const registry = makeEmptyRegistry(clock, ids);

  const runtime = await createCompanionRuntime({
    clock,
    ids,
    logger,
    owner: 'Owner',
    sessionRuntime: {
      identity: IDENTITY,
      contextBroker: broker,
      services: { presetRegistry: registry },
    },
    scheduler,
    workerHooks: hooks,
  });

  assert.ok(runtime.companion instanceof CompanionController);
  assert.equal(runtime.companion.disposed, false);
  assert.equal(runtime.disposed, false);
  assert.equal(runtime.learning, null);

  const attached = await runtime.companion.attachChat({ sessionId: 'chat-1', label: 'DSH Chat' });
  assert.equal(attached.summary.state, 'chat_bound');
  assert.equal(attached.summary.owner, 'Owner');
  assert.equal(attached.binding.sessionId, 'chat-1');
  // The real controller armed its inactivity timer on the injected scheduler.
  assert.equal(scheduler.pendingCount(), 1);
  assert.equal(requireValue([...scheduler.intervals.values()][0], 'inactivity interval').intervalMs, 60000);

  const services = runtime.layerServices();
  assert.equal(services.companion, runtime.companion);
  assert.equal(services.presets, registry);
  assert.equal(services.clock, clock);
  assert.equal(services.logger, logger);
  assert.ok(services.context !== undefined);
  const identityProvider = requireValue(services.identity, 'layer identity provider');
  assert.deepEqual(await identityProvider(), IDENTITY);

  const overridden = runtime.layerServices({ stream: { initialComment: false }, logger: otherLogger });
  assert.deepEqual(overridden.stream, { initialComment: false });
  assert.equal(overridden.logger, otherLogger);
  assert.equal(overridden.presets, registry);

  // The default memory store persisted controller state; context scope falls
  // back to the session identity and forwards the query hint.
  const persisted = expectRecord(runtime.store.load(), 'persisted companion state');
  assert.equal(persisted['version'], 1);
  const callCountBefore = calls.length;
  const packet = await runtime.contextPort.build({ audience: 'chat', nowMs: clock.nowMs(), query: 'status check' });
  assert.equal(packet.audience, 'chat');
  assert.ok(packet.items.some((item) => item.summary === 'chat:status check'));
  assert.equal(calls.length, callCountBefore + 1);
  const chatCall = firstItem(calls.slice(callCountBefore), 'chat context call');
  assert.equal(chatCall.audience, 'chat');
  assert.equal(chatCall.query, 'status check');
  assert.deepEqual(chatCall.scope, IDENTITY);

  await runtime.dispose();
  assert.equal(runtime.disposed, true);
  assert.equal(runtime.companion.disposed, true);
  assert.equal(scheduler.pendingCount(), 0);
  assert.equal(scheduler.cancelled, 1);
  assert.equal(runtime.streamHub.subscriberCount(), 0);
  await runtime.dispose();
  assert.equal(scheduler.cancelled, 1);
});

/* -------------------------------------------------------------------------- */
/* Stream hub and SSE                                                         */
/* -------------------------------------------------------------------------- */

void test('stream hub filters frames by audience, supports unsubscribe and SSE replay through the layer API', async () => {
  const clock = new FakeClock();
  const ids = new FakeIds();
  const logger = new CapturingLogger();
  const calls: ContextCall[] = [];
  const broker = makeContextBroker(clock, calls);
  const scheduler = new FakeScheduler();
  const hooks = new RecordingWorkerHooks();
  const runtime = await createCompanionRuntime({
    clock,
    ids,
    logger,
    owner: 'Owner',
    identity: IDENTITY,
    contextBroker: broker,
    scheduler,
    workerHooks: hooks,
  });

  const chatFrames: CompanionStreamFrame[] = [];
  const workerFrames: CompanionStreamFrame[] = [];
  const pluginFrames: CompanionStreamFrame[] = [];
  const allFrames: CompanionStreamFrame[] = [];
  const offChat = runtime.streamHub.subscribe('chat', (frame) => chatFrames.push(frame));
  const offWorker = runtime.streamHub.subscribe('worker', (frame) => workerFrames.push(frame));
  const offPlugin = runtime.streamHub.subscribe('plugin', (frame) => pluginFrames.push(frame));
  runtime.streamHub.subscribe('both', (frame) => allFrames.push(frame));
  assert.equal(runtime.streamHub.subscriberCount(), 4);
  assert.equal(runtime.streamHub.subscriberCount('worker'), 1);

  await runtime.companion.attachChat({ sessionId: 'chat-1', label: 'DSH' });
  assert.equal(workerFrames.length, 0);
  assert.equal(chatFrames.length, 0);
  assert.equal(pluginFrames.length, 1);
  assert.equal(allFrames.length, 1);
  assert.equal(pluginFrames[0]?.event, 'layer_state');

  const submitted = await runtime.companion.submitDirective({
    text: 'collect wood',
    directiveId: 'stream-1',
    source: 'api',
    mode: 'append',
    urgency: 'high',
  });
  assert.equal(submitted.lifecycle, 'started');

  assert.deepEqual(workerFrames.map((frame) => frame.event), ['directive', 'wakeup']);
  assert.ok(workerFrames.every((frame) => frame.audience === 'worker'));
  assert.deepEqual(pluginFrames.map((frame) => frame.event), ['layer_state', 'directive', 'wakeup']);
  assert.ok(pluginFrames.every((frame) => frame.audience === 'plugin'));
  assert.equal(chatFrames.length, 0);
  assert.equal(allFrames.length, 5);

  const workerDirective = firstItem(workerFrames, 'worker directive frame');
  assert.equal(workerDirective.event, 'directive');
  const directivePacket = requireValue(workerDirective.context, 'worker directive context');
  assert.ok(isContextPacket(directivePacket));
  assert.equal(directivePacket.audience, 'worker');
  assert.ok(directivePacket.items.some((item) => item.summary.includes('worker:collect wood')));

  const workerWakeup = requireValue(workerFrames[1], 'worker wakeup frame');
  assert.equal(workerWakeup.event, 'wakeup');
  assert.equal(workerWakeup.context?.audience, 'worker');
  assert.ok(workerWakeup.context.items.some((item) => item.summary.includes('worker:')));

  const live: CompanionStreamFrame[] = [];
  const session = runtime.companion.openStream('worker', (frame) => live.push(frame), { lastEventId: 0 });
  assert.equal(session.audience, 'worker');
  assert.equal(session.replay.length, 2);
  assert.deepEqual(live.map((frame) => frame.event), ['directive', 'wakeup']);

  offWorker();
  offChat();
  offWorker();
  assert.equal(runtime.streamHub.subscriberCount('worker'), 0);
  assert.equal(runtime.streamHub.subscriberCount(), 2);

  const second = await runtime.companion.submitDirective({
    text: 'craft planks',
    directiveId: 'stream-2',
    source: 'api',
  });
  assert.equal(second.lifecycle, 'steered');
  assert.equal(workerFrames.length, 2);
  assert.equal(live.length, 4);
  assert.equal(pluginFrames.length, 5);
  session.unsubscribe();
  session.unsubscribe();
  await runtime.companion.submitDirective({ text: 'third step', directiveId: 'stream-3', source: 'api' });
  assert.equal(live.length, 4);

  // SSE replay through the real HTTP layer handler and this runtime.
  const handler = createLayerApiHandler(runtime.layerServices());
  const replayRes = await handler(
    new Request('http://local/api/layers/stream?audience=worker&lastEventId=0'),
  );
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const replaySse = new SseReader(replayRes);
  assert.equal(await replaySse.nextComment(), 'connected');
  const replayDirective = await replaySse.nextFrame();
  assert.equal(replayDirective.event, 'directive');
  assert.equal(replayDirective.frame.audience, 'worker');
  assert.ok(replayDirective.frame.context !== null && isContextPacket(replayDirective.frame.context));
  const replayWakeup = await replaySse.nextFrame();
  assert.equal(replayWakeup.event, 'wakeup');
  assert.equal(replayWakeup.frame.audience, 'worker');
  await replaySse.cancel();

  // Live chat stream: only frames published after subscribing arrive.
  const chatCursor = runtime.companion.audienceStream('chat').latestEventId;
  const chatRes = await handler(
    new Request(`http://local/api/layers/stream?audience=chat&lastEventId=${chatCursor}`),
  );
  assert.equal(chatRes.status, 200);
  const chatSse = new SseReader(chatRes);
  assert.equal(await chatSse.nextComment(), 'connected');
  const liveChatFrames: CompanionStreamFrame[] = [];
  runtime.streamHub.subscribe('chat', (frame) => liveChatFrames.push(frame));
  const routed = requireRouted(
    await runtime.companion.publishEvent({
      type: 'player_chat',
      data: { sender: 'Owner', body: 'hello over sse' },
    }),
  );
  assert.equal(routed.wakeup.kind, 'player_chat');
  const liveFrame = await chatSse.nextFrame();
  assert.equal(liveFrame.event, 'wakeup');
  assert.equal(liveFrame.frame.audience, 'chat');
  const liveContext = requireValue(liveFrame.frame.context, 'live chat context');
  assert.ok(isContextPacket(liveContext));
  assert.equal(liveContext.audience, 'chat');
  assert.ok(liveContext.items.some((item) => item.summary.startsWith('chat:')));
  assert.equal(chatFrames.length, 0);
  assert.equal(liveChatFrames.length, 1);
  const hubChatFrame = requireValue(liveChatFrames[0], 'hub chat wakeup frame');
  assert.equal(hubChatFrame.event, 'wakeup');
  assert.equal(hubChatFrame.context?.audience, 'chat');
  await chatSse.cancel();

  offPlugin();
  // `both` was never unsubscribed; drop it explicitly before disposing so the
  // final disposal frame is accounted for deterministically.
  runtime.streamHub.close();
  assert.equal(runtime.streamHub.subscriberCount(), 0);
  const noopOff = runtime.streamHub.subscribe('worker', () => {
    assert.fail('a closed hub must not deliver frames');
  });
  runtime.streamHub.publish(workerFrames[0] ?? workerDirective);
  noopOff();
  await runtime.dispose();
  assert.equal(runtime.disposed, true);
});

/* -------------------------------------------------------------------------- */
/* Directives, reports, worker hooks and learning                             */
/* -------------------------------------------------------------------------- */

void test('directive submit steers non-destructively, report records experience-only memory and lifecycle hooks fire', async () => {
  const clock = new FakeClock();
  const ids = new FakeIds();
  const logger = new CapturingLogger();
  const calls: ContextCall[] = [];
  const broker = makeContextBroker(clock, calls);
  const scheduler = new FakeScheduler();
  const hooks = new RecordingWorkerHooks();
  const memory = new FakeMemory();
  const runtime = await createCompanionRuntime({
    clock,
    ids,
    logger,
    owner: 'Owner',
    identity: IDENTITY,
    contextBroker: broker,
    memory,
    scheduler,
    workerHooks: hooks,
  });

  assert.ok(runtime.learning !== null);
  await runtime.companion.attachChat({ sessionId: 'chat-1', label: 'DSH' });

  const submitted = await runtime.companion.submitDirective({
    text: 'Gather oak logs',
    directiveId: 'dir-1',
    source: 'api',
    author: 'Owner',
    mode: 'steer',
  });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.nonDestructive, true);
  assert.equal(submitted.activeTaskPreserved, true);
  assert.equal(submitted.lifecycle, 'started');
  assert.equal(submitted.directive.directiveId, 'dir-1');

  assert.equal(hooks.starts.length, 1);
  const startRequest = firstItem(hooks.starts, 'worker start hook');
  assert.equal(startRequest.directive?.directiveId, 'dir-1');
  assert.equal(startRequest.wakeup.kind, 'owner_directive');
  const startContext = requireValue(startRequest.context, 'worker start context');
  assert.equal(startContext.audience, 'worker');
  assert.ok(startContext.items.some((item) => item.summary.includes('worker:Gather oak logs')));
  assert.equal(hooks.steers.length, 0);
  const taskId = startRequest.taskId;

  const running = runtime.worker.snapshot();
  assert.equal(running.status, 'running');
  assert.equal(running.taskId, taskId);
  assert.equal(running.directiveId, 'dir-1');
  assert.equal(running.lastAction, 'start');
  assert.equal(running.starts, 1);

  assert.ok(calls.some((call) => call.audience === 'worker' && call.query === 'Gather oak logs'));
  assert.ok(calls.some((call) => call.audience === 'plugin' && call.query === 'Gather oak logs'));
  assert.ok(calls.some((call) => call.audience === 'worker' && call.scope !== undefined));
  assert.deepEqual(
    calls.find((call) => call.audience === 'worker')?.scope,
    IDENTITY,
  );

  assert.equal(memory.searches.length, 1);
  const firstSearch = firstItem(memory.searches, 'directive experience search');
  assert.equal(firstSearch.query, 'Gather oak logs');
  assert.equal(firstSearch.limit, 5);
  assert.equal(submitted.experiences.length, 1);

  const steered = await runtime.companion.submitDirective({
    text: 'Craft planks next',
    directiveId: 'dir-2',
    source: 'api',
    mode: 'append',
    urgency: 'high',
  });
  assert.equal(steered.lifecycle, 'steered');
  assert.equal(steered.activeTaskPreserved, true);
  assert.equal(hooks.steers.length, 1);
  assert.equal(firstItem(hooks.steers, 'worker steer hook').taskId, taskId);
  assert.equal(runtime.worker.snapshot().status, 'running');
  assert.equal(runtime.worker.snapshot().steers, 1);
  assert.equal(runtime.worker.snapshot().directiveId, 'dir-2');

  const acknowledged = await runtime.companion.acknowledgeDirective({
    directiveId: 'dir-1',
    status: 'applied',
  });
  assert.equal(acknowledged.ok, true);
  assert.equal(acknowledged.updated, 1);
  assert.equal(acknowledged.pendingCount, 1);

  const rawReport = await runtime.companion.deliverReport({
    summary: 'Crafted planks from logs',
    status: 'completed',
    directiveId: 'dir-2',
    lessons: ['check inventory first'],
    tags: ['wood'],
    tools: ['craft'],
  });
  const reported = requireAccepted(rawReport);
  assert.equal(reported.lifecycle, 'stopped');
  assert.equal(reported.stale, false);
  assert.equal(reported.bindsToCurrentTask, true);
  const candidate = requireValue(reported.experience, 'report experience candidate');
  assert.equal(candidate.source, 'worker_report');
  assert.equal(candidate.selfReported, true);
  assert.equal(candidate.realOutcomeVerified, false);
  assert.equal(candidate.task, 'Craft planks next');
  assert.equal(reported.experienceId, 'exp-fake-1');
  assert.equal(reported.experienceSkipped, null);
  assert.equal(reported.report.experienceId, 'exp-fake-1');

  assert.equal(hooks.stops.length, 1);
  const stopRequest = firstItem(hooks.stops, 'worker stop hook');
  assert.equal(stopRequest.taskId, taskId);
  assert.equal(stopRequest.reason, 'completed');
  assert.equal(stopRequest.reportId, reported.report.id);
  const stopped = runtime.worker.snapshot();
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.taskId, taskId);
  assert.equal(stopped.lastAction, 'stop');
  assert.equal(stopped.stops, 1);

  // Experience-only write: no performance, strategy/skill win, or verified
  // outcome fields are sent to memory.
  assert.equal(memory.recorded.length, 1);
  const recorded = firstItem(memory.recorded, 'recorded experience');
  assert.deepEqual(Object.keys(recorded).sort(), [
    'directiveId',
    'lessons',
    'outcome',
    'source',
    'status',
    'summary',
    'tags',
    'task',
    'tools',
  ]);
  assert.equal(Object.hasOwn(recorded, 'performance'), false);
  assert.equal(Object.hasOwn(recorded, 'strategy'), false);
  assert.equal(recorded.task, 'Craft planks next');
  assert.equal(recorded.summary, 'Crafted planks from logs');
  assert.deepEqual(recorded.lessons, ['check inventory first']);
  assert.deepEqual(recorded.tags, ['wood']);
  assert.deepEqual(recorded.tools, ['craft']);
  assert.equal(recorded.outcome, 'completed');
  assert.equal(recorded.status, 'completed');
  assert.equal(recorded.source, 'worker_report');
  assert.equal(recorded.directiveId, 'dir-2');
  assert.equal(memory.searches.length, 2);

  const summary = runtime.companion.summary();
  assert.equal(summary.state, 'chat_bound');
  assert.equal(summary.worker, null);
  assert.equal(summary.pendingDirectives, 1);
  assert.equal(summary.reportCount, 1);

  const ackedLatest = await runtime.companion.acknowledgeDirective({
    directiveId: 'dir-2',
    status: 'applied',
  });
  assert.equal(ackedLatest.updated, 1);
  assert.equal(ackedLatest.pendingCount, 0);

  await runtime.dispose();
  assert.equal(memory.disposed, false);
});

void test('learning is disabled without memory and isolates memory failures from reports', async () => {
  {
    const runtime = await createCompanionRuntime({
      clock: new FakeClock(),
      ids: new FakeIds(),
      logger: new CapturingLogger(),
      owner: 'Owner',
      scheduler: new FakeScheduler(),
      workerHooks: new RecordingWorkerHooks(),
    });
    assert.equal(runtime.learning, null);
    await runtime.companion.submitDirective({
      text: 'No memory task',
      directiveId: 'nomem-1',
      source: 'api',
    });
    const reported = requireAccepted(
      await runtime.companion.deliverReport({
        summary: 'Finished without memory',
        status: 'completed',
        directiveId: 'nomem-1',
      }),
    );
    assert.equal(reported.experienceId, null);
    assert.equal(reported.experienceSkipped, 'NO_LEARNING_PORT');
    assert.equal(reported.report.experienceSkipped, 'NO_LEARNING_PORT');
    assert.ok(reported.experience !== null);
    await runtime.dispose();
  }

  {
    const logger = new CapturingLogger();
    const memory = new FakeMemory();
    memory.failSearch = true;
    memory.failRecord = true;
    const runtime = await createCompanionRuntime({
      clock: new FakeClock(),
      ids: new FakeIds(),
      logger,
      owner: 'Owner',
      memory,
      scheduler: new FakeScheduler(),
      workerHooks: new RecordingWorkerHooks(),
    });
    assert.ok(runtime.learning !== null);
    const submitted = await runtime.companion.submitDirective({
      text: 'Failing memory task',
      directiveId: 'fail-1',
      source: 'api',
    });
    assert.equal(submitted.ok, true);
    assert.equal(submitted.lifecycle, 'started');
    assert.deepEqual(submitted.experiences, []);
    assert.ok(logger.hasWarning('experience search failed'));
    assert.ok(logger.hasWarning('directive experience lookup failed'));

    const reported = requireAccepted(
      await runtime.companion.deliverReport({
        summary: 'Finished despite memory failure',
        status: 'completed',
        directiveId: 'fail-1',
      }),
    );
    assert.equal(reported.experienceId, null);
    assert.equal(reported.experienceSkipped, 'MEMORY_WRITE_FAILED');
    assert.equal(reported.report.experienceSkipped, 'MEMORY_WRITE_FAILED');
    assert.ok(reported.experience !== null);
    assert.equal(memory.recorded.length, 1);
    assert.ok(logger.hasWarning('experience record failed'));
    await runtime.dispose();
  }

  {
    const memory = new FakeMemory();
    const recorded: CompanionExperienceCandidate[] = [];
    const learning: CompanionLearningPort = {
      recordExperience(candidate: CompanionExperienceCandidate): { readonly id: string } {
        recorded.push(candidate);
        return { id: 'custom-exp' };
      },
      searchExperiences(): readonly Readonly<Record<string, unknown>>[] {
        return [{ id: 'cached-exp', task: 'previous task' }];
      },
    };
    const runtime = await createCompanionRuntime({
      clock: new FakeClock(),
      ids: new FakeIds(),
      logger: new CapturingLogger(),
      owner: 'Owner',
      memory,
      learning,
      scheduler: new FakeScheduler(),
      workerHooks: new RecordingWorkerHooks(),
    });
    assert.equal(runtime.learning, learning);
    const submitted = await runtime.companion.submitDirective({
      text: 'Use custom learning',
      directiveId: 'custom-1',
      source: 'api',
    });
    assert.equal(submitted.experiences.length, 1);
    assert.equal(submitted.experiences[0]?.['id'], 'cached-exp');
    const reported = requireAccepted(
      await runtime.companion.deliverReport({
        summary: 'Custom report',
        status: 'completed',
        directiveId: 'custom-1',
      }),
    );
    assert.equal(reported.experienceId, 'custom-exp');
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]?.task, 'Use custom learning');
    assert.equal(memory.recorded.length, 0);
    assert.equal(memory.searches.length, 0);
    await runtime.dispose();
  }
});

void test('worker hook failures are logged and mapped to failed lifecycle without breaking controller actions', async () => {
  const logger = new CapturingLogger();
  const runtime = await createCompanionRuntime({
    clock: new FakeClock(),
    ids: new FakeIds(),
    logger,
    owner: 'Owner',
    scheduler: new FakeScheduler(),
    workerHooks: {
      start(): void {
        throw new Error('start hook failed');
      },
      steer(): void {
        throw new Error('steer hook failed');
      },
      stop(): void {
        throw new Error('stop hook failed');
      },
    },
  });

  const first = await runtime.companion.submitDirective({
    text: 'Task with bad hooks',
    directiveId: 'hook-1',
    source: 'api',
  });
  assert.equal(first.lifecycle, 'failed');
  const afterStart = runtime.worker.snapshot();
  assert.equal(afterStart.status, 'failed');
  assert.equal(afterStart.lastAction, 'start');
  assert.equal(afterStart.lastError, 'start hook failed');
  assert.equal(afterStart.starts, 1);
  assert.ok(runtime.companion.summary().worker !== null);
  assert.ok(logger.hasWarning('worker start hook failed'));
  assert.ok(logger.hasWarning('worker start failed'));

  const second = await runtime.companion.submitDirective({
    text: 'Steer with bad hooks',
    directiveId: 'hook-2',
    source: 'api',
  });
  assert.equal(second.lifecycle, 'failed');
  const afterSteer = runtime.worker.snapshot();
  assert.equal(afterSteer.status, 'failed');
  assert.equal(afterSteer.lastAction, 'steer');
  assert.equal(afterSteer.lastError, 'steer hook failed');
  assert.equal(afterSteer.steers, 1);
  assert.equal(afterSteer.taskId, afterStart.taskId);
  assert.ok(logger.hasWarning('worker steer hook failed'));
  assert.ok(logger.hasWarning('worker steer failed'));

  const taskId = requireValue(runtime.companion.summary().worker, 'controller worker state').taskId;
  const stopped = await runtime.companion.stopWorker({ reason: 'owner_request' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.lifecycleCalled, true);
  assert.equal(stopped.stoppedTaskId, taskId);
  const afterStop = runtime.worker.snapshot();
  assert.equal(afterStop.status, 'failed');
  assert.equal(afterStop.lastAction, 'stop');
  assert.equal(afterStop.lastError, 'stop hook failed');
  assert.equal(afterStop.stops, 1);
  assert.equal(runtime.companion.summary().worker, null);
  assert.ok(logger.hasWarning('worker stop hook failed'));
  assert.ok(logger.hasWarning('worker stop failed'));

  await runtime.dispose();
  assert.equal(runtime.disposed, true);
});

/* -------------------------------------------------------------------------- */
/* Context isolation                                                          */
/* -------------------------------------------------------------------------- */

void test('context broker builds audience-scoped packets for chat and worker with identity scope and attaches them to frames', async () => {
  const clock = new FakeClock();
  const ids = new FakeIds();
  const logger = new CapturingLogger();
  const calls: ContextCall[] = [];
  const broker = makeContextBroker(clock, calls);
  const runtime = await createCompanionRuntime({
    clock,
    ids,
    logger,
    owner: 'Owner',
    identity: IDENTITY,
    contextBroker: broker,
    scheduler: new FakeScheduler(),
    workerHooks: new RecordingWorkerHooks(),
  });

  const workerPacket = await runtime.companion.getContext('worker', { query: 'mine stone' });
  assert.equal(workerPacket.audience, 'worker');
  assert.ok(workerPacket.items.some((item) => item.summary === 'worker:mine stone'));
  const workerCall = firstItem(calls.slice(-1), 'worker context call');
  assert.equal(workerCall.audience, 'worker');
  assert.equal(workerCall.query, 'mine stone');
  assert.deepEqual(workerCall.scope, IDENTITY);

  const chatPacket = await runtime.companion.getContext('chat', { query: 'hello chat' });
  assert.equal(chatPacket.audience, 'chat');
  assert.ok(chatPacket.items.some((item) => item.summary === 'chat:hello chat'));
  const chatCall = firstItem(calls.slice(-1), 'chat context call');
  assert.equal(chatCall.audience, 'chat');
  assert.equal(chatCall.query, 'hello chat');
  assert.deepEqual(chatCall.scope, IDENTITY);

  const workerFrames: CompanionStreamFrame[] = [];
  const chatFrames: CompanionStreamFrame[] = [];
  runtime.streamHub.subscribe('worker', (frame) => workerFrames.push(frame));
  runtime.streamHub.subscribe('chat', (frame) => chatFrames.push(frame));

  await runtime.companion.attachChat({ sessionId: 'chat-context' });
  const routed = requireRouted(
    await runtime.companion.publishEvent({
      type: 'player_chat',
      data: { sender: 'Owner', body: 'hello there' },
    }),
  );
  assert.equal(routed.wakeup.kind, 'player_chat');
  assert.equal(routed.wakeup.audience, 'chat');
  const chatWakeupContext = requireValue(routed.wakeup.context, 'chat wakeup context');
  assert.equal(chatWakeupContext.audience, 'chat');
  assert.ok(chatWakeupContext.items.some((item) => item.summary.startsWith('chat:')));
  assert.equal(chatFrames.length, 1);
  const chatWakeupFrame = firstItem(chatFrames, 'chat wakeup frame');
  assert.equal(chatWakeupFrame.event, 'wakeup');
  const chatFramePacket = requireValue(chatWakeupFrame.context, 'chat wakeup frame context');
  assert.ok(isContextPacket(chatFramePacket));
  assert.equal(chatFramePacket.audience, 'chat');

  const submitted = await runtime.companion.submitDirective({
    text: 'build shelter',
    directiveId: 'ctx-1',
    source: 'api',
  });
  assert.equal(submitted.lifecycle, 'started');
  assert.ok(workerFrames.length >= 2);
  const directiveFrame = firstItem(workerFrames, 'worker directive frame');
  assert.equal(directiveFrame.event, 'directive');
  const directivePacket = requireValue(directiveFrame.context, 'worker directive frame context');
  assert.ok(isContextPacket(directivePacket));
  assert.equal(directivePacket.audience, 'worker');
  assert.ok(directivePacket.items.some((item) => item.summary === 'worker:build shelter'));
  const directiveCall = calls.find((call) => call.audience === 'worker' && call.query === 'build shelter');
  assert.ok(directiveCall !== undefined);
  assert.deepEqual(directiveCall.scope, IDENTITY);

  await runtime.dispose();
});

void test('missing or failing context broker degrades to controller fallback packets and 503 layer context', async () => {
  const clock = new FakeClock();
  {
    const logger = new CapturingLogger();
    const runtime = await createCompanionRuntime({
      clock,
      ids: new FakeIds(),
      logger,
      owner: 'Owner',
      scheduler: new FakeScheduler(),
      workerHooks: new RecordingWorkerHooks(),
    });
    const portPacket = await runtime.contextPort.build({ audience: 'worker', nowMs: clock.nowMs() });
    assert.equal(portPacket.audience, 'worker');
    assert.deepEqual(portPacket.items, []);
    assert.equal(portPacket.truncated, false);
    const portMetadata = metadataOf(portPacket);
    assert.equal(portMetadata['fallback'], true);
    assert.equal(portMetadata['reason'], 'CONTEXT_UNAVAILABLE');

    const chatPacket = await runtime.companion.getContext('chat', { query: 'anything' });
    assert.equal(chatPacket.audience, 'chat');
    const chatMetadata = metadataOf(chatPacket);
    assert.equal(chatMetadata['fallbackItems'], true);
    assert.equal(chatMetadata['reason'], 'CONTEXT_UNAVAILABLE');
    assert.equal(runtime.layerServices().context, undefined);

    const handler = createLayerApiHandler(runtime.layerServices());
    const response = await handler(new Request('http://local/api/context/pack?audience=chat'));
    assert.equal(response.status, 503);
    const body = expectRecord(await readJson<unknown>(response), 'context unavailable response');
    assert.equal(body['ok'], false);
    const error = expectRecord(body['error'], 'context unavailable error');
    assert.equal(error['code'], 'CONTEXT_UNAVAILABLE');
    await runtime.dispose();
  }

  {
    const logger = new CapturingLogger();
    const failingBroker: CompanionContextBroker = {
      build(): Promise<ContextPacket> {
        return Promise.reject(new Error('broker down'));
      },
    };
    const runtime = await createCompanionRuntime({
      clock: new FakeClock(),
      ids: new FakeIds(),
      logger,
      owner: 'Owner',
      contextBroker: failingBroker,
      scheduler: new FakeScheduler(),
      workerHooks: new RecordingWorkerHooks(),
    });
    const degraded = await runtime.companion.getContext('worker', { query: 'plan' });
    assert.equal(degraded.audience, 'worker');
    const degradedMetadata = metadataOf(degraded);
    assert.equal(degradedMetadata['fallbackItems'], true);
    assert.equal(degradedMetadata['reason'], 'CONTEXT_BUILD_FAILED');
    assert.ok(logger.hasWarning('context build failed'));

    const portPacket = await runtime.contextPort.build({ audience: 'plugin', nowMs: clock.nowMs() });
    assert.equal(portPacket.audience, 'plugin');
    assert.deepEqual(portPacket.items, []);
    const portMetadata = metadataOf(portPacket);
    assert.equal(portMetadata['fallback'], true);
    assert.equal(portMetadata['reason'], 'CONTEXT_BUILD_FAILED');
    await runtime.dispose();
  }

  {
    const dynamicCalls: ContextCall[] = [];
    const dynamicBroker = makeContextBroker(clock, dynamicCalls);
    const runtime = await createCompanionRuntime({
      clock,
      ids: new FakeIds(),
      logger: new CapturingLogger(),
      owner: 'Owner',
      getContextBroker: () => dynamicBroker,
      scheduler: new FakeScheduler(),
      workerHooks: new RecordingWorkerHooks(),
    });
    assert.ok(runtime.layerServices().context !== undefined);
    const packet = await runtime.companion.getContext('chat', { query: 'dynamic' });
    assert.equal(packet.audience, 'chat');
    assert.ok(packet.items.some((item) => item.summary === 'chat:dynamic'));
    await runtime.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Posture shim                                                               */
/* -------------------------------------------------------------------------- */

void test('default posture port validates and records names without touching idle, while injected posture callbacks are used', async () => {
  const runtime = await createCompanionRuntime({
    clock: new FakeClock(),
    ids: new FakeIds(),
    logger: new CapturingLogger(),
    owner: 'Owner',
    scheduler: new FakeScheduler(),
    workerHooks: new RecordingWorkerHooks(),
  });
  const configured = await runtime.companion.configure({ posture: 'Bodyguard' });
  assert.equal(configured.posture, 'bodyguard');
  assert.equal(configured.autoResumePosture, true);

  let invalid: unknown;
  try {
    await runtime.companion.configure({ posture: 'not a posture!' });
  } catch (error: unknown) {
    invalid = error;
  }
  assert.ok(invalid instanceof AgentError);
  assert.equal(invalid.code, CODES.INVALID_ARGS);

  const submitted = await runtime.companion.submitDirective({
    text: 'Protect the base',
    directiveId: 'posture-1',
    source: 'api',
  });
  assert.equal(submitted.idleDisabled, false);
  assert.equal(submitted.summary.posture, 'off');
  assert.equal(submitted.summary.autoResumePosture, false);
  await runtime.dispose();

  const applied: { readonly posture: string; readonly owner: string | null }[] = [];
  let disableIdleCalls = 0;
  const runtime2 = await createCompanionRuntime({
    clock: new FakeClock(),
    ids: new FakeIds(),
    logger: new CapturingLogger(),
    owner: 'Owner',
    scheduler: new FakeScheduler(),
    workerHooks: new RecordingWorkerHooks(),
    posture: {
      isAllowed(posture: string): boolean {
        return posture === 'guard';
      },
      disableIdle(): boolean {
        disableIdleCalls += 1;
        return true;
      },
      apply(posture: string, options: { readonly owner: string | null }): void {
        applied.push({ posture, owner: options.owner });
      },
    },
  });
  const configured2 = await runtime2.companion.configure({ posture: 'guard', autoResumePosture: true });
  assert.equal(configured2.posture, 'guard');
  assert.deepEqual(applied, [{ posture: 'guard', owner: 'Owner' }]);
  const submitted2 = await runtime2.companion.submitDirective({
    text: 'Guard duty',
    directiveId: 'posture-2',
    source: 'api',
  });
  assert.equal(submitted2.idleDisabled, true);
  assert.equal(disableIdleCalls, 1);
  assert.equal(submitted2.summary.posture, 'off');
  await runtime2.dispose();
});

/* -------------------------------------------------------------------------- */
/* Scheduler, gate, events and persistence                                    */
/* -------------------------------------------------------------------------- */

void test('default Node scheduler tracks timers, arms controller timers and clears everything on idempotent dispose', async () => {
  const clock = new FakeClock();
  const logger = new CapturingLogger();
  const runtime = await createCompanionRuntime({
    clock,
    ids: new FakeIds(),
    logger,
    owner: 'Owner',
    workerHooks: new RecordingWorkerHooks(),
  });

  await runtime.companion.configure({ inactivityWakeupMs: 4000 });
  await runtime.companion.attachChat({ sessionId: 'timer-chat' });
  assert.equal(pendingTimers(runtime.scheduler), 1);

  const manualInterval = runtime.scheduler.setInterval(() => undefined, 60000);
  const manualTimeout = runtime.scheduler.setTimeout(() => undefined, 60000);
  assert.equal(pendingTimers(runtime.scheduler), 3);
  manualTimeout.cancel();
  manualTimeout.cancel();
  assert.equal(pendingTimers(runtime.scheduler), 2);

  // One-shot timers fire and remove themselves from the active set.
  await new Promise<void>((resolve) => {
    runtime.scheduler.setTimeout(() => {
      resolve();
    }, 1);
  });
  assert.equal(pendingTimers(runtime.scheduler), 2);

  await runtime.dispose();
  assert.equal(runtime.disposed, true);
  assert.equal(pendingTimers(runtime.scheduler), 0);
  manualInterval.cancel();
  await runtime.dispose();
  assert.equal(pendingTimers(runtime.scheduler), 0);
  assert.equal(logger.hasWarning('scheduler callback failed'), false);
});

void test('autoStartScheduler gates controller timers until start and events source is subscribed and released', async () => {
  const clock = new FakeClock();
  const scheduler = new FakeScheduler();
  const logger = new CapturingLogger();
  const capture: { listener: ((event: CompanionEvent) => void) | null } = { listener: null };
  let unsubscribed = 0;
  const events: CompanionEventSourcePort = {
    subscribe(listener: (event: CompanionEvent) => void): () => void {
      capture.listener = listener;
      return (): void => {
        unsubscribed += 1;
      };
    },
  };
  const status = (): CompanionStatusSnapshot => ({
    connected: true,
    inWorld: true,
    idleActive: false,
  });

  const runtime = await createCompanionRuntime({
    clock,
    ids: new FakeIds(),
    logger,
    owner: 'Owner',
    scheduler,
    workerHooks: new RecordingWorkerHooks(),
    autoStartScheduler: false,
    status,
    events,
  });
  assert.ok(capture.listener !== null);
  assert.equal(scheduler.pendingCount(), 0);

  await runtime.companion.configure({ inactivityWakeupMs: 4000 });
  await runtime.companion.attachChat({ sessionId: 'gated-chat' });
  assert.equal(scheduler.pendingCount(), 1);
  assert.deepEqual([...scheduler.intervals.values()].map((entry) => entry.intervalMs), [2000]);

  clock.advance(10000);
  scheduler.fireIntervals();
  await flushMicrotasks();
  assert.equal(runtime.companion.listWakeups({ audience: 'worker' }).count, 0);

  runtime.start();
  scheduler.fireIntervals();
  await waitFor(
    () => runtime.companion.listWakeups({ audience: 'worker' }).count === 1,
    'idle opportunity wakeup after scheduler start',
  );
  const wakeups = runtime.companion.listWakeups({ audience: 'worker' });
  const idleWakeup = firstItem(wakeups.wakeups, 'idle opportunity wakeup');
  assert.equal(idleWakeup.kind, 'idle_opportunity');
  assert.equal(idleWakeup.audience, 'worker');
  assert.equal(idleWakeup.context?.audience, 'worker');
  assert.ok(idleWakeup.context.items.some((item) => item.kind === 'wakeup'));

  runtime.stop();
  clock.advance(10000);
  scheduler.fireIntervals();
  await flushMicrotasks();
  assert.equal(runtime.companion.listWakeups({ audience: 'worker' }).count, 1);

  await runtime.dispose();
  assert.equal(unsubscribed, 1);
  assert.equal(scheduler.pendingCount(), 0);
  await runtime.dispose();
  assert.equal(unsubscribed, 1);
});

void test('persistence defaults to the in-memory store, accepts injected stores, and dispose never closes memory', async () => {
  const clock = new FakeClock();
  const memory = new FakeMemory();
  const first = await createCompanionRuntime({
    clock,
    ids: new FakeIds(),
    logger: new CapturingLogger(),
    owner: 'Owner',
    memory,
    scheduler: new FakeScheduler(),
    workerHooks: new RecordingWorkerHooks(),
  });
  await first.companion.attachChat({ sessionId: 'persist-chat', label: 'DSH' });
  const submitted = await first.companion.submitDirective({
    text: 'Persist this directive',
    directiveId: 'persist-1',
    source: 'api',
  });
  assert.equal(submitted.lifecycle, 'started');
  assert.equal(submitted.pendingCount, 1);

  const persisted = expectRecord(first.store.load(), 'persisted companion state');
  assert.equal(persisted['version'], 1);
  assert.equal(expectRecord(persisted['chat'], 'persisted chat')['sessionId'], 'persist-chat');
  await first.dispose();
  assert.equal(memory.disposed, false);

  // Reusing the default in-memory store restores chat binding and mailbox state.
  const second = await createCompanionRuntime({
    clock,
    ids: new FakeIds(),
    logger: new CapturingLogger(),
    owner: 'Owner',
    store: first.store,
    scheduler: new FakeScheduler(),
    workerHooks: new RecordingWorkerHooks(),
  });
  const restored = second.companion.summary();
  assert.equal(restored.state, 'chat_bound');
  assert.equal(restored.chat?.sessionId, 'persist-chat');
  assert.equal(restored.owner, 'Owner');
  assert.equal(restored.pendingDirectives, 1);
  assert.equal(second.companion.listDirectives({ pendingOnly: true }).count, 1);
  await second.dispose();

  // Injected store via the `persistence` alias wins over the default store.
  const injected = new RecordingStore();
  const third = await createCompanionRuntime({
    clock,
    ids: new FakeIds(),
    logger: new CapturingLogger(),
    owner: 'Owner',
    persistence: injected,
    scheduler: new FakeScheduler(),
    workerHooks: new RecordingWorkerHooks(),
  });
  assert.equal(third.store, injected);
  await third.companion.attachChat({ sessionId: 'injected-chat' });
  assert.ok(injected.saved.length > 0);
  const lastSaved = requireValue(injected.saved.at(-1), 'last persisted state');
  assert.equal(lastSaved.version, 1);
  assert.equal(lastSaved.chat?.sessionId, 'injected-chat');
  await third.dispose();
  assert.equal(memory.disposed, false);
});

/* -------------------------------------------------------------------------- */
/* HTTP layer API smoke                                                       */
/* -------------------------------------------------------------------------- */

void test('HTTP layer API works with runtime layerServices: status, directives, reports, context pack, presets and SSE', async () => {
  const clock = new FakeClock();
  const ids = new FakeIds();
  const logger = new CapturingLogger();
  const calls: ContextCall[] = [];
  const broker = makeContextBroker(clock, calls);
  const scheduler = new FakeScheduler();
  const hooks = new RecordingWorkerHooks();
  const memory = new FakeMemory();
  const registry = makeEmptyRegistry(clock, ids);
  const runtime = await createCompanionRuntime({
    clock,
    ids,
    logger,
    owner: 'Owner',
    identity: IDENTITY,
    contextBroker: broker,
    memory,
    presetRegistry: registry,
    scheduler,
    workerHooks: hooks,
  });
  const handler = createLayerApiHandler(runtime.layerServices());

  const initialRes = await handler(new Request('http://local/api/layers/status'));
  assert.equal(initialRes.status, 200);
  const initial = await readJson<LayerStatusResponse>(initialRes);
  assert.equal(initial.ok, true);
  assert.equal(initial.state, 'unbound');
  assert.equal(initial.owner, 'Owner');
  assert.equal(initial.pendingDirectives, 0);
  assert.equal(initial.latestReport, null);

  await runtime.companion.attachChat({ sessionId: 'http-chat', label: 'DSH Chat' });

  const submit1Res = await handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'HTTP directive one',
      directiveId: 'http-1',
      source: 'api',
      mode: 'steer',
      urgency: 'normal',
    }),
  );
  assert.equal(submit1Res.status, 201);
  const submit1 = await readJson<LayerDirectiveSubmitResponse>(submit1Res);
  assert.equal(submit1.ok, true);
  assert.equal(submit1.created, true);
  assert.equal(submit1.lifecycle, 'started');
  assert.equal(submit1.nonDestructive, true);
  assert.equal(submit1.activeTaskPreserved, true);
  assert.equal(submit1.directive.directiveId, 'http-1');
  assert.equal(hooks.starts.length, 1);
  const taskId = firstItem(hooks.starts, 'http worker start').taskId;

  const submit2Res = await handler(
    jsonRequest('POST', '/api/layers/directives', {
      text: 'HTTP directive two',
      directiveId: 'http-2',
      source: 'api',
      mode: 'append',
      urgency: 'high',
    }),
  );
  assert.equal(submit2Res.status, 201);
  const submit2 = await readJson<LayerDirectiveSubmitResponse>(submit2Res);
  assert.equal(submit2.lifecycle, 'steered');
  assert.equal(submit2.activeTaskPreserved, true);
  assert.equal(hooks.steers.length, 1);
  assert.equal(firstItem(hooks.steers, 'http worker steer').taskId, taskId);
  assert.equal(hooks.starts.length, 1);
  assert.equal(runtime.worker.snapshot().taskId, taskId);

  const activeRes = await handler(new Request('http://local/api/layers/status'));
  assert.equal(activeRes.status, 200);
  const active = await readJson<LayerStatusResponse>(activeRes);
  assert.equal(active.state, 'worker_active');
  const activeWorker = requireValue(active.worker, 'active worker status');
  assert.equal(activeWorker.taskId, taskId);
  assert.equal(activeWorker.directiveId, 'http-2');
  assert.equal(active.pendingDirectives, 2);
  assert.equal(active.pendingDirectivesSummary?.count, 2);

  const listRes = await handler(
    new Request('http://local/api/layers/directives?audience=worker&pending=true'),
  );
  assert.equal(listRes.status, 200);
  const list = await readJson<LayerDirectiveListResponse>(listRes);
  assert.equal(list.count, 2);
  assert.equal(list.pendingCount, 2);

  const ackRes = await handler(
    jsonRequest('POST', '/api/layers/directives/ack', { directiveId: 'http-1', status: 'applied' }),
  );
  assert.equal(ackRes.status, 200);
  const ack = await readJson<LayerDirectiveAckResponse>(ackRes);
  assert.equal(ack.ok, true);
  assert.equal(ack.updated, 1);
  assert.equal(ack.pendingCount, 1);

  const reportRes = await handler(
    jsonRequest('POST', '/api/layers/reports', {
      summary: 'HTTP report finished',
      status: 'completed',
      directiveId: 'http-2',
      lessons: ['lesson from http'],
      tags: ['http'],
      tools: ['http-tool'],
    }),
  );
  assert.equal(reportRes.status, 200);
  const report = await readJson<LayerReportAcceptedResponse>(reportRes);
  assert.equal(report.ok, true);
  assert.equal(report.lifecycle, 'stopped');
  assert.equal(report.experienceId, 'exp-fake-1');
  assert.equal(report.experienceSkipped, null);
  assert.equal(report.report.experienceId, 'exp-fake-1');
  assert.equal(hooks.stops.length, 1);
  assert.equal(firstItem(hooks.stops, 'http worker stop').reason, 'completed');
  assert.equal(memory.recorded.length, 1);
  const recorded = firstItem(memory.recorded, 'http recorded experience');
  assert.equal(recorded.task, 'HTTP directive two');
  assert.equal(recorded.summary, 'HTTP report finished');
  assert.equal(Object.hasOwn(recorded, 'performance'), false);

  const afterRes = await handler(new Request('http://local/api/layers/status'));
  assert.equal(afterRes.status, 200);
  const after = await readJson<LayerStatusResponse>(afterRes);
  assert.equal(after.state, 'chat_bound');
  assert.equal(after.worker, null);
  assert.equal(after.reportCount, 1);
  assert.equal(after.pendingDirectives, 1);
  assert.equal(after.latestReport?.summary, 'HTTP report finished');

  const ack2 = await runtime.companion.acknowledgeDirective({
    directiveId: 'http-2',
    status: 'applied',
  });
  assert.equal(ack2.updated, 1);
  assert.equal(ack2.pendingCount, 0);

  const packRes = await handler(
    new Request('http://local/api/context/pack?audience=worker&query=check%20status'),
  );
  assert.equal(packRes.status, 200);
  const pack = await readJson<LayerContextPackResponse>(packRes);
  assert.equal(pack.ok, true);
  assert.equal(pack.audience, 'worker');
  assert.equal(pack.scopeKey, perceptionScopeKey(IDENTITY));
  assert.ok(pack.packet.items.some((item) => item.summary === 'worker:check status'));

  const presetsRes = await handler(new Request('http://local/api/presets'));
  assert.equal(presetsRes.status, 200);
  const presets = await readJson<LayerPresetListResponse>(presetsRes);
  assert.equal(presets.ok, true);
  assert.deepEqual(presets.presets, []);

  const chatCursor = runtime.companion.audienceStream('chat').latestEventId;
  const chatRes = await handler(
    new Request(`http://local/api/layers/stream?audience=chat&lastEventId=${chatCursor}`),
  );
  assert.equal(chatRes.status, 200);
  const chatSse = new SseReader(chatRes);
  assert.equal(await chatSse.nextComment(), 'connected');
  const routed = requireRouted(
    await runtime.companion.publishEvent({
      type: 'player_chat',
      data: { sender: 'Owner', body: 'hello over sse' },
    }),
  );
  assert.equal(routed.wakeup.kind, 'player_chat');
  const liveFrame = await chatSse.nextFrame();
  assert.equal(liveFrame.event, 'wakeup');
  assert.equal(liveFrame.frame.audience, 'chat');
  const liveContext = requireValue(liveFrame.frame.context, 'http sse chat context');
  assert.ok(isContextPacket(liveContext));
  assert.equal(liveContext.audience, 'chat');
  const chatWakeup = expectRecord(liveFrame.frame.payload['wakeup'], 'http sse wakeup');
  assert.equal(chatWakeup['kind'], 'player_chat');
  await chatSse.cancel();

  const customStream = { initialComment: false } as const;
  const overridden = runtime.layerServices({ stream: customStream });
  assert.equal(overridden.stream, customStream);
  assert.equal(runtime.layerServices({}).logger, logger);

  await runtime.dispose();
  assert.equal(runtime.disposed, true);
  assert.equal(memory.disposed, false);
  assert.equal(scheduler.pendingCount(), 0);
});
