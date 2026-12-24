import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClockPort, IdPort } from '../../src/ports/platform.ts';
import { createContextPacket } from '../../src/modules/perception/index.ts';
import type { ContextItem, ContextPacket } from '../../src/modules/perception/index.ts';
import {
  COMPANION_ERROR_CODES,
  DEFAULT_COMPANION_CONFIG,
  CompanionEventRouter,
  CompanionRelationshipPolicy,
  createCompanionContextPort,
  createCompanionController,
  expandAudience,
  matchesAudience,
  parseChatMessage,
  resolveCompanionConfig,
} from '../../src/modules/companion/index.ts';
import type {
  CompanionContextPort,
  CompanionContextQuery,
  CompanionController,
  CompanionEvent,
  CompanionEventSourcePort,
  CompanionExperienceCandidate,
  CompanionLearningPort,
  CompanionPersistedState,
  CompanionPosturePort,
  CompanionSchedulerPort,
  CompanionStatusPort,
  CompanionStatusSnapshot,
  CompanionStorePort,
  CompanionStreamFrame,
  CompanionStreamPort,
  CompanionTimerHandle,
  CompanionWakeupView,
  CompanionWorkerLifecyclePort,
  CompanionWorkerStartRequest,
  CompanionWorkerSteerRequest,
  CompanionWorkerStopRequest,
  StreamAudience,
} from '../../src/modules/companion/index.ts';

/* --------------------------------- Fakes --------------------------------- */

class FakeClock implements ClockPort {
  ms = 1_700_000_000_000;
  nowMs(): number {
    return this.ms;
  }
  nowIso(): string {
    return new Date(this.ms).toISOString();
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

class FakeIds implements IdPort {
  #next = 0;
  uuid(): string {
    this.#next += 1;
    return `fake-id-${this.#next}`;
  }
}

class FakeStream implements CompanionStreamPort {
  readonly frames: CompanionStreamFrame[] = [];
  readonly subscriptions: { audience: StreamAudience; listener: (frame: CompanionStreamFrame) => void }[] = [];
  publish(frame: CompanionStreamFrame): void {
    this.frames.push(frame);
  }
  subscribe(audience: StreamAudience, listener: (frame: CompanionStreamFrame) => void): () => void {
    const entry = { audience, listener };
    this.subscriptions.push(entry);
    return (): void => {
      const index = this.subscriptions.indexOf(entry);
      if (index >= 0) this.subscriptions.splice(index, 1);
    };
  }
}

class FakeEvents implements CompanionEventSourcePort {
  readonly listeners = new Set<(event: CompanionEvent) => void>();
  subscribe(listener: (event: CompanionEvent) => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }
  emit(event: CompanionEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

class FakeContext implements CompanionContextPort {
  readonly queries: CompanionContextQuery[] = [];
  build(query: CompanionContextQuery): ContextPacket {
    this.queries.push(query);
    const items: ContextItem[] = [];
    const provenance = { source: 'fake-broker', confidence: 1, observedAt: query.nowMs };
    if (query.directive !== undefined) {
      items.push({ kind: 'directive', summary: `directive:${query.directive.text}`, provenance });
    }
    if (query.report !== undefined) {
      items.push({ kind: 'worker_report', summary: `report:${query.report.summary}`, provenance });
    }
    if (query.wakeup !== undefined) {
      items.push({
        kind: 'wakeup',
        summary: `wakeup:${query.wakeup.kind}:${query.wakeup.summary}`,
        provenance,
      });
    }
    if (query.audience === 'worker' && query.task !== undefined) {
      items.push({
        kind: 'task',
        summary: `task:${query.task.taskId}:${query.task.status}`,
        provenance,
      });
    }
    if (query.audience !== 'chat' && query.pendingDirectives !== undefined && query.pendingDirectives.length > 0) {
      items.push({
        kind: 'pending',
        summary: `pending:${query.pendingDirectives.length}`,
        provenance,
      });
    }
    return createContextPacket({ audience: query.audience, generatedAt: query.nowMs, items });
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

class FakeLearning implements CompanionLearningPort {
  readonly recorded: CompanionExperienceCandidate[] = [];
  readonly searches: string[] = [];
  #next = 0;
  recordExperience(candidate: CompanionExperienceCandidate): { readonly id: string } {
    this.recorded.push(candidate);
    this.#next += 1;
    return { id: `exp-${this.#next}` };
  }
  searchExperiences(query: string): readonly Readonly<Record<string, unknown>>[] {
    this.searches.push(query);
    return [{ task: 'prior farm work', lessons: ['check the water channel'] }];
  }
}

class FakeStatus implements CompanionStatusPort {
  snapshotValue: CompanionStatusSnapshot = {
    connected: true,
    inWorld: true,
    username: 'Bot',
    posture: 'companion',
    idleActive: false,
    queueRunning: false,
    activeGoal: null,
  };
  readonly ownedTasks = new Set<string>();
  snapshot(): CompanionStatusSnapshot {
    return this.snapshotValue;
  }
  ownsTask(taskId: string): boolean {
    return this.ownedTasks.has(taskId);
  }
}

class FakePosture implements CompanionPosturePort {
  readonly allowed = new Set(['companion', 'bodyguard', 'gatherer']);
  readonly applied: string[] = [];
  idleDisabledCount = 0;
  isAllowed(posture: string): boolean {
    return this.allowed.has(posture);
  }
  disableIdle(): boolean {
    this.idleDisabledCount += 1;
    return true;
  }
  apply(posture: string): void {
    this.applied.push(posture);
  }
}

interface FakeInterval {
  readonly callback: () => void;
  readonly intervalMs: number;
  cancelled: boolean;
}

interface FakeTimeout {
  readonly callback: () => void;
  readonly delayMs: number;
  cancelled: boolean;
}

class FakeScheduler implements CompanionSchedulerPort {
  readonly intervals: FakeInterval[] = [];
  readonly timeouts: FakeTimeout[] = [];
  setInterval(callback: () => void, intervalMs: number): CompanionTimerHandle {
    const entry: FakeInterval = { callback, intervalMs, cancelled: false };
    this.intervals.push(entry);
    return { cancel: (): void => { entry.cancelled = true; } };
  }
  setTimeout(callback: () => void, delayMs: number): CompanionTimerHandle {
    const entry: FakeTimeout = { callback, delayMs, cancelled: false };
    this.timeouts.push(entry);
    return { cancel: (): void => { entry.cancelled = true; } };
  }
  activeIntervals(): FakeInterval[] {
    return this.intervals.filter((entry) => !entry.cancelled);
  }
  fireIntervals(): void {
    for (const entry of this.activeIntervals()) entry.callback();
  }
}

class FakeStore implements CompanionStorePort {
  state: unknown = null;
  saves = 0;
  load(): unknown {
    return this.state;
  }
  save(state: CompanionPersistedState): void {
    this.state = state;
    this.saves += 1;
  }
}

interface Harness {
  readonly clock: FakeClock;
  readonly ids: FakeIds;
  readonly stream: FakeStream;
  readonly events: FakeEvents;
  readonly context: FakeContext;
  readonly worker: FakeWorker;
  readonly learning: FakeLearning;
  readonly status: FakeStatus;
  readonly scheduler: FakeScheduler;
  readonly posture: FakePosture;
  readonly store: FakeStore;
  readonly controller: CompanionController;
}

const DEFAULT_TEST_CONFIG = {
  owner: 'Owner',
  companions: ['Helper'],
  inactivityWakeupMs: 0,
};

function makeHarness(config?: unknown, sharedStore?: FakeStore, withContext = true): Harness {
  const clock = new FakeClock();
  const ids = new FakeIds();
  const stream = new FakeStream();
  const events = new FakeEvents();
  const context = new FakeContext();
  const worker = new FakeWorker();
  const learning = new FakeLearning();
  const status = new FakeStatus();
  const scheduler = new FakeScheduler();
  const posture = new FakePosture();
  const store = sharedStore ?? new FakeStore();
  const controller = createCompanionController({
    clock,
    ids,
    stream,
    events,
    ...(withContext ? { context } : {}),
    worker,
    learning,
    status,
    scheduler,
    posture,
    store,
    config: config ?? DEFAULT_TEST_CONFIG,
  });
  return { clock, ids, stream, events, context, worker, learning, status, scheduler, posture, store, controller };
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
}

/** Assertion helpers that intentionally do not narrow the checked values. */
function expectEqual(actual: unknown, expected: unknown, message?: string): void {
  if (message === undefined) assert.strictEqual(actual, expected);
  else assert.strictEqual(actual, expected, message);
}

function expectDeepEqual(actual: unknown, expected: unknown, message?: string): void {
  if (message === undefined) assert.deepStrictEqual(actual, expected);
  else assert.deepStrictEqual(actual, expected, message);
}

function wakeupsOf(h: Harness, audience?: StreamAudience): readonly CompanionWakeupView[] {
  return h.controller.listWakeups(audience === undefined ? {} : { audience }).wakeups;
}

function chatFrames(h: Harness): CompanionStreamFrame[] {
  return h.stream.frames.filter((frame) => frame.audience === 'chat');
}

function workerFrames(h: Harness): CompanionStreamFrame[] {
  return h.stream.frames.filter((frame) => frame.audience === 'worker');
}

function pluginFrames(h: Harness): CompanionStreamFrame[] {
  return h.stream.frames.filter((frame) => frame.audience === 'plugin');
}

/* ------------------------------ Pure helpers ------------------------------ */

void test('companion router helpers: chat parsing, relationship rules, audiences, config validation', () => {
  const bracketed = parseChatMessage({ text: '<Alice> hello there' });
  expectEqual(bracketed.kind, 'player_chat');
  if (bracketed.kind === 'player_chat') {
    expectEqual(bracketed.sender, 'Alice');
    expectEqual(bracketed.body, 'hello there');
    expectEqual(bracketed.whisper, false);
  }
  const whisper = parseChatMessage({ text: 'Alice whispers to you: psst' });
  expectEqual(whisper.kind, 'player_chat');
  if (whisper.kind === 'player_chat') {
    expectEqual(whisper.direct, true);
    expectEqual(whisper.whisper, true);
    expectEqual(whisper.body, 'psst');
  }
  const presence = parseChatMessage({ text: 'Bob joined the game.' });
  expectEqual(presence.kind, 'presence');
  if (presence.kind === 'presence') {
    expectEqual(presence.sender, 'Bob');
    expectEqual(presence.action, 'joined');
  }
  const system = parseChatMessage({ text: 'Server restarting', sender: '00000000-0000-0000-0000-000000000000' });
  expectEqual(system.kind, 'system');
  expectEqual(parseChatMessage({ text: '   ' }).kind, 'empty');

  const policy = new CompanionRelationshipPolicy({ owner: 'Owner', companions: ['Helper'], trackedPlayers: [] });
  expectEqual(policy.isOwner('owner'), true);
  expectEqual(policy.isOwner('Stranger'), false);
  expectEqual(policy.isCompanion('helper'), true);
  expectEqual(policy.isTracked('Stranger'), false);
  expectEqual(policy.isTracked('Helper'), true);
  expectEqual(policy.canIssueDirective('Stranger'), false);
  expectEqual(policy.canIssueDirective('Owner'), true);
  expectEqual(policy.canIssueDirective(undefined), true);
  expectEqual(policy.roleOf('Bot', 'Bot'), 'self');
  const noOwner = new CompanionRelationshipPolicy({ owner: null, companions: [], trackedPlayers: [] });
  expectEqual(noOwner.isTracked('Anyone'), true);
  expectEqual(noOwner.canIssueDirective('Anyone'), false);

  expectDeepEqual([...expandAudience('both')], ['chat', 'worker']);
  expectDeepEqual([...expandAudience('worker')], ['worker']);
  expectEqual(matchesAudience('both', 'chat'), true);
  expectEqual(matchesAudience('both', 'worker'), true);
  expectEqual(matchesAudience('worker', 'chat'), false);
  expectEqual(matchesAudience('plugin', 'plugin'), true);
  expectEqual(matchesAudience('reflex', 'chat'), false);
  expectEqual(matchesAudience('chat', 'all'), true);

  const base = resolveCompanionConfig(DEFAULT_COMPANION_CONFIG, { owner: 'Owner', chatPolicy: 'players' });
  const merged = resolveCompanionConfig(base, { chatPolicy: 'mentions_only', posture: 'gatherer' });
  expectEqual(merged.chatPolicy, 'mentions_only');
  expectEqual(merged.posture, 'gatherer');
  assert.throws(() => resolveCompanionConfig(base, { chatPolicy: 'bogus' }), /Unknown chatPolicy/);
  assert.throws(() => resolveCompanionConfig(base, { posture: '' }), /must not be empty/);
  assert.throws(() => resolveCompanionConfig(base, { cooldownsMs: 'bad' }), /must be an object/);

  const router = new CompanionEventRouter({
    clock: new FakeClock(),
    config: { ...base, owner: 'Owner', companions: ['Helper'], trackedPlayers: [], botUsername: 'Bot', selfChatWindowMs: 8000, outgoingChatLimit: 20 },
  });
  const routed = router.classify({ type: 'goal_completed', data: { goalId: 'g1', goal: 'mine' } });
  expectEqual(routed.routed, true);
  if (routed.routed) {
    expectEqual(routed.route.audience, 'worker');
    expectEqual(routed.route.kind, 'goal_completed');
  }
  const unknown = router.classify({ type: 'mystery_event', data: {} });
  expectEqual(unknown.routed, false);
  if (!unknown.routed) expectEqual(unknown.reason, 'unknown_event');
});

/* ------------------------------ Chat routing ------------------------------- */

void test('companion chat routing: all player chat to Chat, owner authority, self echo and dedupe', async () => {
  const h = makeHarness();
  const bind = await h.controller.attachChat({ sessionId: 'chat-1', label: 'DSH chat' });
  expectEqual(bind.binding.sessionId, 'chat-1');
  expectEqual(bind.summary.state, 'chat_bound');
  expectEqual(bind.summary.owner, 'Owner');

  const owner = await h.controller.publishEvent({
    type: 'player_chat',
    data: { sender: 'Owner', body: 'hello Bot, gather wood' },
  });
  expectEqual(owner.routed, true);
  if (owner.routed) {
    expectEqual(owner.wakeup.kind, 'player_chat');
    expectEqual(owner.wakeup.audience, 'chat');
    expectEqual(owner.wakeup.data['isOwner'], true);
    assert.match(owner.wakeup.recommendedAction, /OWNER/);
    assert.match(owner.wakeup.recommendedAction, /Chat voice channel/);
    assert.match(owner.wakeup.recommendedAction, /Never auto-stop/);
    expectEqual(owner.wakeup.context?.audience, 'chat');
    expectEqual(owner.lifecycle, 'none');
  }
  expectEqual(h.worker.starts.length, 0);
  expectEqual(h.worker.steers.length, 0);

  const other = await h.controller.publishEvent({
    type: 'player_chat',
    data: { sender: 'Stranger', body: 'do my bidding' },
  });
  expectEqual(other.routed, true);
  if (other.routed) {
    expectEqual(other.wakeup.audience, 'chat');
    expectEqual(other.wakeup.data['isOwner'], false);
    assert.match(other.wakeup.recommendedAction, /ANOTHER PLAYER/);
    assert.match(other.wakeup.recommendedAction, /do not submit directives or stop the Worker/);
  }

  const report = await h.controller.publishEvent({
    type: 'worker_report',
    data: { id: 7, status: 'completed', summary: 'gathered wood', priority: 'normal' },
  });
  expectEqual(report.routed, true);
  if (report.routed) {
    expectEqual(report.wakeup.kind, 'worker_report');
    expectEqual(report.wakeup.audience, 'chat');
    expectEqual(h.worker.starts.length, 0);
  }

  // Self-chat echoes are suppressed both by username and by recent outgoing text.
  const selfBySender = await h.controller.publishEvent({
    type: 'player_chat',
    data: { sender: 'Bot', body: 'anything' },
  });
  expectDeepEqual(selfBySender, { routed: false, reason: 'self_chat' });
  h.controller.noteOutgoingChat('echoed outgoing line');
  const selfByEcho = await h.controller.publishEvent({
    type: 'player_chat',
    data: { sender: 'Owner', body: 'echoed outgoing line' },
  });
  expectDeepEqual(selfByEcho, { routed: false, reason: 'self_chat' });

  // Short-window duplicate suppression on the same dedupe key.
  const first = await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Owner', body: 'ping' } });
  const second = await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Owner', body: 'ping' } });
  expectEqual(first.routed, true);
  expectDeepEqual(second, { routed: false, reason: 'duplicate' });
  h.clock.advance(2000);
  const third = await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Owner', body: 'ping' } });
  expectEqual(third.routed, true);

  // No Chat-visible stream frame contains a worker-only event.
  assert.ok(chatFrames(h).length > 0);
  expectEqual(workerFrames(h).length, 0);
  const chatKinds = wakeupsOf(h, 'chat').map((wakeup) => wakeup.kind);
  assert.ok(chatKinds.includes('player_chat'));
  assert.ok(chatKinds.includes('worker_report'));
  assert.ok(!chatKinds.includes('owner_directive'));
});

void test('companion chat routing: policies, system messages, presence joins/leaves and self presence', async () => {
  const h = makeHarness({
    owner: 'Owner',
    companions: ['Helper'],
    inactivityWakeupMs: 0,
    chatPolicy: 'players',
  });
  await h.controller.attachChat('chat-1');

  const join = await h.controller.publishEvent({ type: 'chat', data: { text: 'Owner joined the game.' } });
  expectEqual(join.routed, true);
  if (join.routed) {
    expectEqual(join.wakeup.kind, 'player_presence');
    expectEqual(join.wakeup.audience, 'chat');
    expectEqual(join.wakeup.priority, 'normal');
    expectEqual(join.wakeup.data['isOwner'], true);
  }
  const otherJoin = await h.controller.publishEvent({ type: 'chat', data: { text: 'Stranger joined the game.' } });
  if (otherJoin.routed) expectEqual(otherJoin.wakeup.priority, 'low');

  const ownerLeave = await h.controller.publishEvent({ type: 'player_presence', data: { player: 'Owner', action: 'left' } });
  expectEqual(ownerLeave.routed, true);
  if (ownerLeave.routed) {
    expectEqual(ownerLeave.wakeup.kind, 'player_presence');
    expectEqual(ownerLeave.wakeup.audience, 'worker');
  }
  const helperLeave = await h.controller.publishEvent({ type: 'chat', data: { text: 'Helper left the game.' } });
  expectEqual(helperLeave.routed, true);
  if (helperLeave.routed) expectEqual(helperLeave.wakeup.audience, 'worker');

  const strangerLeave = await h.controller.publishEvent({ type: 'player_presence', data: { player: 'Stranger', action: 'left' } });
  expectDeepEqual(strangerLeave, { routed: false, reason: 'not_tracked_player' });
  const selfLeave = await h.controller.publishEvent({ type: 'chat', data: { text: 'Bot left the game.' } });
  expectDeepEqual(selfLeave, { routed: false, reason: 'self_presence' });

  // Presence leave must never produce a Chat wakeup (the player cannot read it).
  assert.ok(chatFrames(h).every((frame) => {
    if (frame.event !== 'wakeup') return true;
    const wakeup = frame.payload['wakeup'];
    return !(typeof wakeup === 'object' && wakeup !== null && 'kind' in wakeup &&
      wakeup.kind === 'player_presence' && 'audience' in wakeup && wakeup.audience === 'worker');
  }));

  // System chat is only delivered under chatPolicy=all.
  const systemDefault = await h.controller.publishEvent({
    type: 'chat',
    data: { text: 'Server restarting soon', sender: '00000000-0000-0000-0000-000000000000' },
  });
  expectDeepEqual(systemDefault, { routed: false, reason: 'chat_policy_filtered' });
  await h.controller.configure({ chatPolicy: 'all' });
  const systemAll = await h.controller.publishEvent({
    type: 'chat',
    data: { text: 'Server restarting soon', sender: '00000000-0000-0000-0000-000000000000' },
  });
  expectEqual(systemAll.routed, true);
  if (systemAll.routed) {
    expectEqual(systemAll.wakeup.kind, 'player_chat');
    expectEqual(systemAll.wakeup.data['system'], true);
  }

  await h.controller.configure({ chatPolicy: 'mentions_only' });
  h.clock.advance(5000);
  const notMentioned = await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Stranger', body: 'just chatting' } });
  expectDeepEqual(notMentioned, { routed: false, reason: 'chat_policy_filtered' });
  const ownerNotMentioned = await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Owner', body: 'hello everyone' } });
  expectDeepEqual(ownerNotMentioned, { routed: false, reason: 'chat_policy_filtered' });
  const mentioned = await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Stranger', body: 'hey @Bot come here' } });
  expectEqual(mentioned.routed, true);
  if (mentioned.routed) expectEqual(mentioned.wakeup.data['mentioned'], true);

  await h.controller.configure({ chatPolicy: 'off' });
  expectDeepEqual(
    await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Owner', body: '@Bot hi' } }),
    { routed: false, reason: 'chat_policy_off' },
  );

  // Unknown events are conservative by default and explicitly configurable.
  await h.controller.configure({ chatPolicy: 'players', unknownEventPolicy: 'suppress' });
  const unknownDefault = await h.controller.publishEvent({ type: 'inventory_changed', data: { slot: 1 } });
  expectDeepEqual(unknownDefault, { routed: false, reason: 'unknown_event' });
  await h.controller.configure({ unknownEventPolicy: 'chat' });
  const unknownChat = await h.controller.publishEvent({ type: 'inventory_changed', data: { slot: 1 } });
  expectEqual(unknownChat.routed, true);
  if (unknownChat.routed) {
    expectEqual(unknownChat.wakeup.kind, 'unknown_event');
    expectEqual(unknownChat.wakeup.audience, 'chat');
    expectEqual(unknownChat.wakeup.priority, 'low');
  }
});

/* ----------------------------- Worker routing ------------------------------ */

void test('companion worker routing: goals, queues, tasks, idle ownership, danger, death, disconnect', async () => {
  const h = makeHarness();
  await h.controller.attachChat('chat-1');
  h.status.ownedTasks.add('idle-task-1');

  const goalDone = await h.controller.publishEvent({ type: 'goal_completed', data: { goalId: 'g1', goal: 'mine 3 iron', kind: 'gather' } });
  expectEqual(goalDone.routed, true);
  if (goalDone.routed) {
    expectEqual(goalDone.wakeup.kind, 'goal_completed');
    expectEqual(goalDone.wakeup.audience, 'worker');
    expectEqual(goalDone.wakeup.priority, 'normal');
    expectEqual(goalDone.wakeup.data['goalId'], 'g1');
  }
  expectEqual(h.worker.starts.length, 1);
  const goalBlocked = await h.controller.publishEvent({ type: 'goal_blocked', data: { goalId: 'g2', goal: 'build', blocker: 'no wood' } });
  expectEqual(goalBlocked.routed, true);
  if (goalBlocked.routed) expectEqual(goalBlocked.wakeup.kind, 'goal_blocked');
  expectEqual(h.worker.starts.length, 1);
  expectEqual(h.worker.steers.length, 1);

  const goalFailed = await h.controller.publishEvent({ type: 'goal_failed', data: { goalId: 'g3', goal: 'explore' } });
  if (goalFailed.routed) expectEqual(goalFailed.wakeup.kind, 'goal_failed');

  const paused = await h.controller.publishEvent({ type: 'queue_paused', data: { jobId: 'q1', message: 'danger' } });
  expectEqual(paused.routed, true);
  if (paused.routed) {
    expectEqual(paused.wakeup.kind, 'queue_paused');
    expectEqual(paused.wakeup.priority, 'urgent');
  }
  const halted = await h.controller.publishEvent({ type: 'queue_halted', data: { jobId: 'q1', message: 'step failed', error: 'E' } });
  if (halted.routed) expectEqual(halted.wakeup.kind, 'queue_halted');

  const failedQueueIdle = await h.controller.publishEvent({ type: 'queue_idle', data: { jobId: 'q1', state: 'failed' } });
  expectDeepEqual(failedQueueIdle, { routed: false, reason: 'queue_not_completed' });
  h.status.snapshotValue = { ...h.status.snapshotValue, activeGoal: { id: 'g9', goal: 'active', state: 'running' } };
  const activeGoalQueueIdle = await h.controller.publishEvent({ type: 'queue_idle', data: { jobId: 'q1', state: 'completed' } });
  expectDeepEqual(activeGoalQueueIdle, { routed: false, reason: 'active_goal_owns_queue' });
  h.status.snapshotValue = { ...h.status.snapshotValue, activeGoal: null };
  const completedQueueIdle = await h.controller.publishEvent({ type: 'queue_idle', data: { jobId: 'q1', state: 'completed', message: 'done' } });
  expectEqual(completedQueueIdle.routed, true);
  if (completedQueueIdle.routed) {
    expectEqual(completedQueueIdle.wakeup.kind, 'queue_idle');
    expectEqual(completedQueueIdle.wakeup.priority, 'normal');
  }

  const idleTaskDone = await h.controller.publishEvent({ type: 'task_completed', data: { taskId: 'idle-task-1', taskType: 'goto' } });
  expectDeepEqual(idleTaskDone, { routed: false, reason: 'idle_owned_task' });
  const idleTaskFailed = await h.controller.publishEvent({ type: 'task_failed', data: { taskId: 'idle-task-1', error: { message: 'blocked' } } });
  expectDeepEqual(idleTaskFailed, { routed: false, reason: 'idle_owned_task' });
  const taskDone = await h.controller.publishEvent({ type: 'task_completed', data: { taskId: 'work-1', taskType: 'mine', result: { ok: true } } });
  expectEqual(taskDone.routed, true);
  if (taskDone.routed) {
    expectEqual(taskDone.wakeup.kind, 'task_completed');
    expectEqual(taskDone.wakeup.audience, 'worker');
  }
  const taskFailed = await h.controller.publishEvent({ type: 'task_failed', data: { taskId: 'work-2', taskType: 'build', error: { code: 'BLOCKED' } } });
  expectEqual(taskFailed.routed, true);
  if (taskFailed.routed) {
    expectEqual(taskFailed.wakeup.kind, 'task_failed');
    expectEqual(taskFailed.wakeup.priority, 'urgent');
    assert.match(taskFailed.wakeup.summary, /BLOCKED/);
  }
  expectDeepEqual(await h.controller.publishEvent({ type: 'task_cancelled', data: { taskId: 'work-3' } }), {
    routed: false,
    reason: 'task_cancelled',
  });

  const replan = await h.controller.publishEvent({ type: 'idle_replan_needed', data: { planId: 'p1', reason: 'stuck' } });
  expectEqual(replan.routed, true);
  if (replan.routed) {
    expectEqual(replan.wakeup.kind, 'idle_opportunity');
    expectEqual(replan.wakeup.audience, 'worker');
  }
  h.clock.advance(5000);
  const opportunity = await h.controller.publishEvent({ type: 'idle_opportunity', data: { reason: 'quiet' } });
  expectEqual(opportunity.routed, true);
  if (opportunity.routed) expectEqual(opportunity.wakeup.kind, 'idle_opportunity');

  h.clock.advance(20000);
  const lowHealth = await h.controller.publishEvent({ type: 'health_low', data: { health: 5, food: 3 } });
  expectEqual(lowHealth.routed, true);
  if (lowHealth.routed) {
    expectEqual(lowHealth.wakeup.kind, 'danger_critical');
    expectEqual(lowHealth.wakeup.audience, 'worker');
    expectEqual(lowHealth.wakeup.priority, 'urgent');
  }
  h.clock.advance(20000);
  const fineHealth = await h.controller.publishEvent({ type: 'health_low', data: { health: 15 } });
  expectDeepEqual(fineHealth, { routed: false, reason: 'health_above_threshold' });
  const notDanger = await h.controller.publishEvent({ type: 'under_attack', data: { health: 3, danger: false } });
  expectDeepEqual(notDanger, { routed: false, reason: 'danger_not_critical' });
  const mildAttack = await h.controller.publishEvent({ type: 'under_attack', data: { health: 15, attacker: { username: 'Zombie' } } });
  expectDeepEqual(mildAttack, { routed: false, reason: 'danger_not_critical' });
  const heavyAttack = await h.controller.publishEvent({ type: 'under_attack', data: { health: 15, heavy: true, attacker: { username: 'Skeleton' } } });
  expectEqual(heavyAttack.routed, true);
  if (heavyAttack.routed) assert.match(heavyAttack.wakeup.summary, /Skeleton/);

  h.clock.advance(20000);
  const death = await h.controller.publishEvent({ type: 'death', data: { position: { x: 1.2, y: 64, z: -3.4 } } });
  expectEqual(death.routed, true);
  if (death.routed) {
    expectEqual(death.wakeup.kind, 'death');
    expectEqual(death.wakeup.audience, 'both');
    expectEqual(death.contexts.chat?.audience, 'chat');
    expectEqual(death.contexts.worker?.audience, 'worker');
  }

  const workerFrameCountBeforeDisconnect = workerFrames(h).length;
  const startsBeforeDisconnect = h.worker.starts.length;
  const steersBeforeDisconnect = h.worker.steers.length;
  h.clock.advance(10000);
  const disconnected = await h.controller.publishEvent({ type: 'disconnected', data: { reason: 'socket closed', host: 'mc.local', port: 25565 } });
  expectEqual(disconnected.routed, true);
  if (disconnected.routed) {
    expectEqual(disconnected.wakeup.kind, 'disconnected');
    expectEqual(disconnected.wakeup.audience, 'chat');
    assert.match(disconnected.wakeup.recommendedAction, /Do not send a reconnect directive/);
    assert.match(disconnected.wakeup.recommendedAction, /wait until the owner explicitly asks/);
  }
  // Unexpected disconnect notifies Chat only: no Worker frame, no Worker lifecycle, no auto-reconnect.
  expectEqual(workerFrames(h).length, workerFrameCountBeforeDisconnect);
  expectEqual(h.worker.starts.length, startsBeforeDisconnect);
  expectEqual(h.worker.steers.length, steersBeforeDisconnect);
  expectEqual(h.worker.stops.length, 0);
  h.clock.advance(10000);
  const intentional = await h.controller.publishEvent({ type: 'disconnected', data: { intentional: true, reason: 'owner logout' } });
  expectDeepEqual(intentional, { routed: false, reason: 'intentional_disconnect' });

  // Worker-only wakeups must not leak into the Chat stream.
  const chatKinds = wakeupsOf(h, 'chat').map((wakeup) => wakeup.kind);
  for (const kind of ['goal_completed', 'queue_idle', 'task_completed', 'idle_opportunity', 'danger_critical']) {
    assert.ok(!chatKinds.some((value) => value === kind), `Chat must not receive ${kind}`);
  }
  assert.ok(chatKinds.includes('death'));
  assert.ok(chatKinds.includes('disconnected'));

  // Non-owner raw owner_directive is rejected; owner-authored passes to Worker.
  const forged = await h.controller.publishEvent({ type: 'owner_directive', data: { author: 'Stranger', text: 'stop everything' } });
  expectDeepEqual(forged, { routed: false, reason: 'not_owner' });
  const ownerDirective = await h.controller.publishEvent({ type: 'owner_directive', data: { author: 'Owner', text: 'collect wood', mode: 'append', urgency: 'high' } });
  expectEqual(ownerDirective.routed, true);
  if (ownerDirective.routed) {
    expectEqual(ownerDirective.wakeup.kind, 'owner_directive');
    expectEqual(ownerDirective.wakeup.audience, 'worker');
    expectEqual(ownerDirective.wakeup.priority, 'urgent');
  }
});

/* ------------------------------- Directives ------------------------------- */

void test('companion directive mailbox: non-destructive submit, dedupe, visibility, ack idempotency and late acks', async () => {
  const h = makeHarness();
  await h.controller.attachChat('chat-1');

  await assert.rejects(
    async () => h.controller.submitDirective({ text: 'build', author: 'Stranger' }),
    (error: unknown) => error instanceof Error && error.message.includes('Only the configured owner') &&
      'code' in error && error.code === COMPANION_ERROR_CODES.NOT_OWNER,
  );
  expectEqual(h.controller.pendingDirectivesCount(), 0);

  await assert.rejects(
    async () => h.controller.submitDirective({ text: 'build', source: 'dsh_chat' }),
    /Missing DSH input origin/,
  );
  await assert.rejects(async () => h.controller.submitDirective({ text: '   ' }), /non-empty "text"/);

  const first = await h.controller.submitDirective({
    text: 'build a shelter',
    mode: 'steer',
    urgency: 'normal',
    source: 'dsh_chat',
    origin: { kind: 'harness_user', messageId: 'msg-1' },
  });
  expectEqual(first.ok, true);
  expectEqual(first.deduplicated, false);
  expectEqual(first.nonDestructive, true);
  expectEqual(first.activeTaskPreserved, true);
  expectEqual(first.directive.id, 1);
  expectEqual(first.directive.status, 'pending');
  expectEqual(first.directive.source, 'dsh_chat');
  expectEqual(first.pendingCount, 1);
  expectEqual(first.delivery?.event, 'directive');
  expectEqual(first.delivery?.audience, 'worker');
  expectEqual(first.delivery?.payload.directiveId, first.directive.directiveId);
  assert.notEqual(first.wakeupId, null);
  expectEqual(first.lifecycle, 'started');
  expectEqual(first.experiences.length, 1);
  expectEqual(h.learning.searches[0], 'build a shelter');
  expectEqual(h.posture.idleDisabledCount, 1);
  expectEqual(first.summary.posture, 'off');
  expectEqual(first.summary.autoResumePosture, false);
  // Non-destructive: first directive starts the task but never stops it.
  expectEqual(h.worker.starts.length, 1);
  expectEqual(h.worker.steers.length, 0);
  expectEqual(h.worker.stops.length, 0);

  const duplicateOrigin = await h.controller.submitDirective({
    text: 'build a shelter (retry)',
    source: 'dsh_chat',
    origin: { kind: 'harness_user', messageId: 'msg-1' },
  });
  expectEqual(duplicateOrigin.deduplicated, true);
  expectEqual(duplicateOrigin.directive.id, 1);
  expectEqual(duplicateOrigin.wakeupId, null);
  expectEqual(duplicateOrigin.delivery, null);
  expectEqual(h.controller.pendingDirectivesCount(), 1);
  expectEqual(h.worker.starts.length, 1);

  const second = await h.controller.submitDirective({
    text: 'also farm wheat',
    mode: 'replace_pending',
    urgency: 'high',
    source: 'chat_layer',
    directiveId: 'ext-2',
    author: 'Owner',
  });
  expectEqual(second.deduplicated, false);
  expectEqual(second.directive.directiveId, 'ext-2');
  expectEqual(second.directive.mode, 'replace_pending');
  expectEqual(second.directive.urgency, 'high');
  expectEqual(second.pendingCount, 2);
  expectEqual(second.lifecycle, 'steered');
  expectEqual(h.worker.starts.length, 1);
  expectEqual(h.worker.steers.length, 1);
  expectEqual(h.worker.stops.length, 0);
  expectEqual(h.worker.steers[0]?.directive?.directiveId, 'ext-2');
  expectEqual(second.summary.worker?.directiveId, 'ext-2');
  expectEqual(second.summary.worker?.status, 'running');

  const duplicateId = await h.controller.submitDirective({
    text: 'different text ignored',
    directiveId: 'ext-2',
    author: 'Owner',
  });
  expectEqual(duplicateId.deduplicated, true);
  expectEqual(duplicateId.directive.text, 'also farm wheat');
  expectEqual(h.controller.pendingDirectivesCount(), 2);
  expectEqual(h.worker.steers.length, 1);

  // Audience-scoped reads and streams: only Worker/plugin can consume directives.
  const workerList = h.controller.listDirectives({ audience: 'worker' });
  expectEqual(workerList.pendingCount, 2);
  expectEqual(workerList.directives.length, 2);
  const chatList = h.controller.listDirectives({ audience: 'chat' });
  expectEqual(chatList.pendingCount, 0);
  expectEqual(chatList.directives.length, 0);
  const pluginList = h.controller.listDirectives({ audience: 'plugin' });
  expectEqual(pluginList.directives.length, 2);
  expectEqual(h.controller.pendingDirectivesCount(), 2);
  const summary = h.controller.pendingDirectivesSummary(5);
  expectEqual(summary?.count, 2);
  expectEqual(summary?.items.at(-1)?.directiveId, 'ext-2');

  const workerDirectiveFrames = workerFrames(h).filter((frame) => frame.event === 'directive');
  expectEqual(workerDirectiveFrames.length, 2);
  expectEqual(workerDirectiveFrames[0]?.context?.audience, 'worker');
  assert.match(JSON.stringify(workerDirectiveFrames[0]?.context?.items), /directive:build a shelter/);
  expectEqual(chatFrames(h).filter((frame) => frame.event === 'directive').length, 0);
  const chatDirectiveWakeups = wakeupsOf(h, 'chat').filter((wakeup) => wakeup.kind === 'owner_directive');
  expectEqual(chatDirectiveWakeups.length, 0);
  const workerDirectiveWakeups = wakeupsOf(h, 'worker').filter((wakeup) => wakeup.kind === 'owner_directive');
  expectEqual(workerDirectiveWakeups.length, 2);
  expectEqual(workerDirectiveWakeups[0]?.context?.audience, 'worker');
  assert.match(workerDirectiveWakeups[0]?.recommendedAction ?? '', /Active task was NOT force-stopped/);

  // Ack by internal id, then idempotent repeat; newer directive stays pending.
  const ack1 = await h.controller.acknowledgeDirective({ id: 1, status: 'applied', note: 'adopted', resolution: 'continuing' });
  expectEqual(ack1.ok, true);
  expectEqual(ack1.updated, 1);
  expectEqual(ack1.alreadyAcknowledged, false);
  expectEqual(ack1.pendingCount, 1);
  expectEqual(ack1.directive?.status, 'applied');
  expectEqual(ack1.directive?.note, 'adopted');
  expectEqual(h.controller.summary().worker?.directiveId, 'ext-2');
  const ack1Again = await h.controller.acknowledgeDirective({ id: 1, status: 'rejected' });
  expectEqual(ack1Again.ok, true);
  expectEqual(ack1Again.updated, 0);
  expectEqual(ack1Again.alreadyAcknowledged, true);
  expectEqual(ack1Again.directive?.status, 'applied');
  expectEqual(ack1Again.pendingCount, 1);
  expectEqual(h.controller.listDirectives({ audience: 'worker', pendingOnly: true }).directives[0]?.directiveId, 'ext-2');

  // Ack by external directiveId; a late repeat never touches the new task.
  const ack2 = await h.controller.acknowledgeDirective({ directiveId: 'ext-2' });
  expectEqual(ack2.updated, 1);
  expectEqual(ack2.pendingCount, 0);
  expectEqual(ack2.directive?.directiveId, 'ext-2');
  expectEqual(ack2.directive?.status, 'applied');
  const ack2Again = await h.controller.acknowledgeDirective({ directiveId: 'ext-2', status: 'rejected' });
  expectEqual(ack2Again.updated, 0);
  expectEqual(ack2Again.alreadyAcknowledged, true);
  expectEqual(ack2Again.directive?.status, 'applied');

  const unknownAck = await h.controller.acknowledgeDirective({ directiveId: 'not-a-directive' });
  expectEqual(unknownAck.ok, false);
  expectEqual(unknownAck.reason, 'UNKNOWN_DIRECTIVE');
  expectEqual(unknownAck.updated, 0);
  await assert.rejects(async () => h.controller.acknowledgeDirective({ id: 1, status: 'pending' }), /status must be one of/);

  // Bulk upToId only acknowledges pending directives up to the id; newer tasks stay pending.
  const third = await h.controller.submitDirective({ text: 'third', author: 'Owner' });
  const fourth = await h.controller.submitDirective({ text: 'fourth', author: 'Owner' });
  expectEqual(third.directive.id, 3);
  expectEqual(fourth.directive.id, 4);
  expectEqual(h.worker.stops.length, 0);
  const bulk = await h.controller.acknowledgeDirective({ upToId: 3 });
  expectEqual(bulk.updated, 1);
  expectEqual(bulk.pendingCount, 1);
  expectEqual(h.controller.listDirectives({ audience: 'worker', pendingOnly: true }).directives[0]?.id, 4);
  // A late ack for the old directive id does not affect pending #4.
  const lateOld = await h.controller.acknowledgeDirective({ id: 3, status: 'rejected' });
  expectEqual(lateOld.updated, 0);
  expectEqual(lateOld.alreadyAcknowledged, true);
  expectEqual(lateOld.pendingCount, 1);
  const ackAll = await h.controller.acknowledgeDirective({ all: true, status: 'superseded' });
  expectEqual(ackAll.updated, 1);
  expectEqual(ackAll.pendingCount, 0);
  expectEqual(h.worker.stops.length, 0);
});

/* --------------------------------- Reports ------------------------------- */

void test('companion reports: validation, attribution, stale isolation, memory candidate and lifecycle cleanup', async () => {
  const h = makeHarness();
  await h.controller.attachChat('chat-1');

  await assert.rejects(async () => h.controller.deliverReport({ summary: '  ' }), /non-empty "summary"/);
  await assert.rejects(async () => h.controller.deliverReport('not-an-object'), /must be an object/);

  const framesBefore = h.stream.frames.length;
  const unknown = await h.controller.deliverReport({ summary: 'done?', directiveId: 'missing', status: 'completed' });
  expectEqual(unknown.ok, false);
  if (!unknown.ok) {
    expectEqual(unknown.rejected, true);
    expectEqual(unknown.reason, 'UNKNOWN_DIRECTIVE');
    expectEqual(unknown.ledgerEntry.outcome, 'rejected');
    expectEqual(unknown.ledgerEntry.reason, 'UNKNOWN_DIRECTIVE');
  }
  expectEqual(h.stream.frames.length, framesBefore);
  expectEqual(h.learning.recorded.length, 0);
  expectEqual(h.controller.listReportLedger().entries.at(-1)?.outcome, 'rejected');

  const d1 = await h.controller.submitDirective({ text: 'gather wood', author: 'Owner' });
  expectEqual(d1.lifecycle, 'started');
  expectEqual(h.worker.starts.length, 1);
  const taskId = d1.summary.worker?.taskId;
  assert.ok(taskId !== undefined);

  // Non-terminal report: accepted, routed to Chat, no experience, keeps task running.
  const progress = await h.controller.deliverReport({
    summary: 'halfway there',
    directiveId: d1.directive.id,
    status: 'milestone',
    priority: 'normal',
  });
  expectEqual(progress.ok, true);
  if (progress.ok) {
    expectEqual(progress.stale, false);
    expectEqual(progress.bindsToCurrentTask, true);
    expectEqual(progress.lifecycle, 'none');
    expectEqual(progress.experience, null);
    expectEqual(progress.experienceSkipped, null);
    expectEqual(progress.wakeup.kind, 'worker_report');
    expectEqual(progress.wakeup.audience, 'chat');
    expectEqual(progress.wakeup.context?.audience, 'chat');
    assert.match(progress.wakeup.recommendedAction, /Worker never speaks to players directly/);
    expectEqual(progress.wakeup.data['directiveId'], d1.directive.directiveId);
    expectEqual(progress.ledgerEntry.outcome, 'accepted');
    expectEqual(progress.ledgerEntry.reason, null);
  }
  expectEqual(h.learning.recorded.length, 0);
  expectEqual(h.controller.summary().worker?.lastReportId, progress.ok ? progress.report.id : -1);
  expectEqual(h.controller.summary().worker?.status, 'running');
  expectEqual(h.worker.stops.length, 0);
  assert.ok(chatFrames(h).some((frame) => frame.event === 'wakeup' && frame.payload['report'] !== undefined));
  expectEqual(
    workerFrames(h).filter((frame) => frame.event === 'wakeup' && (frame.payload['wakeup'] as { kind?: string } | undefined)?.kind === 'worker_report').length,
    0,
  );

  // A second directive steers the same task; a late report for the old directive must not close it.
  const d2 = await h.controller.submitDirective({ text: 'gather stone', author: 'Owner' });
  expectEqual(d2.lifecycle, 'steered');
  expectEqual(h.worker.starts.length, 1);
  expectEqual(h.worker.steers.length, 1);
  expectEqual(h.controller.summary().worker?.directiveId, d2.directive.directiveId);
  expectEqual(h.controller.summary().worker?.taskId, taskId);

  const late = await h.controller.deliverReport({
    summary: 'wood finished late',
    directiveId: d1.directive.id,
    status: 'completed',
  });
  expectEqual(late.ok, true);
  if (late.ok) {
    expectEqual(late.stale, true);
    expectEqual(late.bindsToCurrentTask, false);
    expectEqual(late.lifecycle, 'none');
    assert.match(late.ledgerEntry.reason ?? '', /STALE_DIRECTIVE/);
    expectEqual(late.report.directiveId, d1.directive.directiveId);
  }
  expectEqual(h.worker.stops.length, 0, 'a stale report must not stop the current Worker task');
  expectEqual(h.controller.summary().worker?.directiveId, d2.directive.directiveId);
  expectEqual(h.controller.summary().worker?.status, 'running');
  expectEqual(h.learning.recorded.length, 1);
  const lateCandidate = h.learning.recorded[0];
  expectEqual(lateCandidate?.directiveId, d1.directive.directiveId);
  expectEqual(lateCandidate?.internalDirectiveId, d1.directive.id);
  expectEqual(lateCandidate?.selfReported, true);
  expectEqual(lateCandidate?.realOutcomeVerified, false);
  expectEqual(lateCandidate?.source, 'worker_report');
  const lateCandidateRecord: Readonly<Record<string, unknown>> = { ...lateCandidate };
  expectEqual(Object.hasOwn(lateCandidateRecord, 'policyWin'), false);
  expectEqual(Object.hasOwn(lateCandidateRecord, 'skillOutcome'), false);

  // Current terminal report closes the current task and disposes the Worker via the lifecycle port.
  const done = await h.controller.deliverReport({
    summary: 'stone gathered',
    directiveId: d2.directive.directiveId,
    status: 'completed',
    data: {
      experience: {
        task: 'gather stone safely',
        summary: 'mined a safe staircase',
        lessons: ['check for lava first'],
        tags: ['mining'],
        tools: ['mc_use'],
      },
    },
  });
  expectEqual(done.ok, true);
  if (done.ok) {
    expectEqual(done.stale, false);
    expectEqual(done.bindsToCurrentTask, true);
    expectEqual(done.lifecycle, 'stopped');
    expectEqual(done.experienceId, 'exp-2');
    expectEqual(done.report.experienceId, 'exp-2');
    expectEqual(done.experience?.task, 'gather stone safely');
    expectEqual(done.experience?.summary, 'mined a safe staircase');
    expectDeepEqual(done.experience?.lessons, ['check for lava first']);
    expectDeepEqual(done.experience?.tags, ['mining']);
    expectDeepEqual(done.experience?.tools, ['mc_use']);
    expectEqual(done.experience?.selfReported, true);
    expectEqual(done.experience?.realOutcomeVerified, false);
    expectEqual(done.experience?.directiveId, d2.directive.directiveId);
  }
  expectEqual(h.learning.recorded.length, 2);
  expectEqual(h.worker.stops.length, 1);
  expectEqual(h.worker.stops[0]?.reason, 'completed');
  expectEqual(h.worker.stops[0]?.directiveId, d2.directive.directiveId);
  expectEqual(h.worker.stops[0]?.reportId, done.ok ? done.report.id : -1);
  expectEqual(h.controller.summary().worker, null);

  // No matching directiveId: never guess the latest directive or close the active task.
  const d3 = await h.controller.submitDirective({ text: 'tend the farm', author: 'Owner' });
  expectEqual(d3.lifecycle, 'started');
  expectEqual(h.worker.starts.length, 2);
  const noReference = await h.controller.deliverReport({
    summary: 'did some mystery work',
    status: 'completed',
    data: { experience: { task: 'mystery work' } },
  });
  expectEqual(noReference.ok, true);
  if (noReference.ok) {
    expectEqual(noReference.stale, false);
    expectEqual(noReference.bindsToCurrentTask, false);
    expectEqual(noReference.report.directiveId, null);
    expectEqual(noReference.lifecycle, 'none');
  }
  expectEqual(h.worker.stops.length, 1, 'an uncorrelated report must not stop the active task');
  expectEqual(h.controller.summary().worker?.directiveId, d3.directive.directiveId);
  expectEqual(h.controller.summary().worker?.taskId, d3.summary.worker?.taskId);
  expectEqual(h.learning.recorded.length, 3);
  expectEqual(h.learning.recorded[2]?.task, 'mystery work');

  // Explicit stopWorker protocol, then a terminal report with no task reference.
  await assert.rejects(
    async () => h.controller.stopWorker({ taskId: 'wrong-task' }),
    /does not match the active Worker task/,
  );
  const stopped = await h.controller.stopWorker({ reason: 'owner_request', note: 'owner said stop' });
  expectEqual(stopped.ok, true);
  expectEqual(stopped.reason, 'owner_request');
  expectEqual(stopped.lifecycleCalled, true);
  expectEqual(stopped.stoppedTaskId, d3.summary.worker?.taskId);
  expectEqual(h.worker.stops.length, 2);
  expectEqual(h.worker.stops[1]?.reason, 'owner_request');
  expectEqual(h.controller.summary().worker, null);
  const stopAgain = await h.controller.stopWorker();
  expectEqual(stopAgain.ok, true);
  expectEqual(stopAgain.stoppedTaskId, null);
  expectEqual(stopAgain.lifecycleCalled, false);
  expectEqual(h.worker.stops.length, 2);
  const orphanStop = await h.controller.stopWorker({ taskId: 'orphan-task', reason: 'idle_ttl' });
  expectEqual(orphanStop.stoppedTaskId, 'orphan-task');
  expectEqual(orphanStop.lifecycleCalled, true);
  expectEqual(h.worker.stops.length, 3);
  expectEqual(h.worker.stops[2]?.reason, 'idle_ttl');

  const noTaskRef = await h.controller.deliverReport({ summary: 'nothing to remember', status: 'completed' });
  expectEqual(noTaskRef.ok, true);
  if (noTaskRef.ok) {
    expectEqual(noTaskRef.experience, null);
    expectEqual(noTaskRef.experienceSkipped, 'MISSING_TASK_REFERENCE');
    expectEqual(noTaskRef.bindsToCurrentTask, false);
  }
  expectEqual(h.learning.recorded.length, 3);
  const reports = h.controller.listReports();
  expectEqual(reports.reports.at(-1)?.experienceSkipped, 'MISSING_TASK_REFERENCE');
  const ledgerEntries = h.controller.listReportLedger().entries;
  assert.ok(ledgerEntries.some((entry) => entry.outcome === 'rejected'));
  assert.ok(ledgerEntries.some((entry) => entry.outcome === 'accepted'));
});

/* ------------------------------ Context packets ---------------------------- */

void test('companion context packets: audience-scoped Chat/Worker/plugin attachment through injected broker', async () => {
  const h = makeHarness();
  await h.controller.attachChat('chat-1');

  const chatEvent = await h.controller.publishEvent({
    type: 'player_chat',
    data: { sender: 'Owner', body: 'hello Bot' },
  });
  expectEqual(chatEvent.routed, true);
  if (chatEvent.routed) {
    expectEqual(chatEvent.context?.audience, 'chat');
    expectEqual(chatEvent.contexts.chat?.audience, 'chat');
    expectEqual(chatEvent.contexts.worker, undefined);
    expectEqual(chatEvent.contexts.plugin?.audience, 'plugin');
    expectEqual(chatEvent.wakeup.context?.audience, 'chat');
    assert.ok((chatEvent.wakeup.context?.items.length ?? 0) > 0);
  }
  const chatFrame = chatFrames(h).find((frame) => frame.event === 'wakeup' && frame.payload['directive'] === undefined &&
    (frame.payload['wakeup'] as { kind?: string } | undefined)?.kind === 'player_chat');
  expectEqual(chatFrame?.context?.audience, 'chat');
  const payloadWakeup = chatFrame?.payload['wakeup'];
  expectEqual(typeof payloadWakeup === 'object' && payloadWakeup !== null && 'contexts' in payloadWakeup, false);

  const death = await h.controller.publishEvent({ type: 'death', data: { position: { x: 0, y: 64, z: 0 } } });
  expectEqual(death.routed, true);
  if (death.routed) {
    expectEqual(death.wakeup.audience, 'both');
    expectEqual(death.contexts.chat?.audience, 'chat');
    expectEqual(death.contexts.worker?.audience, 'worker');
    assert.match(JSON.stringify(death.contexts.chat?.items), /wakeup:death/);
    assert.match(JSON.stringify(death.contexts.worker?.items), /wakeup:death/);
    expectEqual(death.context, death.contexts.chat);
  }
  const deathChatFrame = chatFrames(h).find((frame) => frame.context?.audience === 'chat' && frame.event === 'wakeup' &&
    JSON.stringify(frame.context.items).includes('wakeup:death'));
  const deathWorkerFrame = workerFrames(h).find((frame) => frame.context?.audience === 'worker' && frame.event === 'wakeup' &&
    JSON.stringify(frame.context.items).includes('wakeup:death'));
  expectEqual(deathChatFrame?.context?.audience, 'chat');
  expectEqual(deathWorkerFrame?.context?.audience, 'worker');

  const directive = await h.controller.submitDirective({ text: 'mine diamonds', author: 'Owner' });
  const workerDirectiveFrame = workerFrames(h).find((frame) => frame.event === 'directive');
  expectEqual(workerDirectiveFrame?.context?.audience, 'worker');
  const workerItems = workerDirectiveFrame?.context?.items ?? [];
  assert.ok(workerItems.some((item) => item.summary === 'directive:mine diamonds'));
  assert.ok(workerItems.some((item) => item.summary === 'pending:1'));
  const workerWakeupFrame = workerFrames(h).find((frame) => frame.event === 'wakeup' &&
    (frame.payload['wakeup'] as { kind?: string } | undefined)?.kind === 'owner_directive');
  expectEqual(workerWakeupFrame?.context?.audience, 'worker');
  assert.ok((workerWakeupFrame?.context?.items ?? []).some((item) => item.summary === 'directive:mine diamonds'));
  expectEqual(chatFrames(h).filter((frame) => frame.event === 'directive').length, 0);
  const workerWakeupFromList = h.controller.listWakeups({ audience: 'worker', kinds: ['owner_directive'] }).wakeups.at(-1);
  expectEqual(workerWakeupFromList?.context?.audience, 'worker');
  assert.ok((workerWakeupFromList?.context?.items ?? []).some((item) => item.summary === 'directive:mine diamonds'));
  const chatList = h.controller.listWakeups({ audience: 'chat' }).wakeups;
  assert.ok(chatList.every((wakeup) => wakeup.kind !== 'owner_directive'));
  assert.ok(chatList.every((wakeup) => wakeup.context === undefined || wakeup.context.audience === 'chat'));

  const report = await h.controller.deliverReport({
    summary: 'diamonds found',
    directiveId: directive.directive.id,
    status: 'completed',
  });
  expectEqual(report.ok, true);
  if (report.ok) {
    expectEqual(report.wakeup.context?.audience, 'chat');
    assert.match(JSON.stringify(report.wakeup.context?.items), /report:diamonds found/);
  }
  const reportChatFrame = chatFrames(h).find((frame) => frame.event === 'wakeup' &&
    (frame.payload['wakeup'] as { kind?: string } | undefined)?.kind === 'worker_report');
  expectEqual(reportChatFrame?.context?.audience, 'chat');
  assert.match(JSON.stringify(reportChatFrame?.context?.items), /report:diamonds found/);
  const reportWorkerFrame = workerFrames(h).find((frame) => frame.event === 'wakeup' &&
    (frame.payload['wakeup'] as { kind?: string } | undefined)?.kind === 'worker_report');
  expectEqual(reportWorkerFrame, undefined);

  // ContextBroker adapter delegates with audience + query and returns broker packets unchanged.
  const brokerCalls: { readonly audience: string; readonly query?: string }[] = [];
  const brokerPort = createCompanionContextPort({
    build(options): Promise<ContextPacket> {
      brokerCalls.push({ audience: options.audience, ...(options.query === undefined ? {} : { query: options.query }) });
      return Promise.resolve(createContextPacket({
        audience: options.audience,
        generatedAt: 42,
        items: [{ kind: 'broker', summary: 'from-broker', provenance: { source: 'broker', confidence: 1, observedAt: 42 } }],
      }));
    },
  });
  const built = await brokerPort.build({ audience: 'worker', nowMs: 42, query: 'mine diamonds' });
  expectEqual(built.audience, 'worker');
  expectEqual(built.generatedAt, 42);
  expectDeepEqual(brokerCalls, [{ audience: 'worker', query: 'mine diamonds' }]);

  // Without a context port, a compact fallback packet is still attached per audience.
  const fallbackHarness = makeHarness(undefined, undefined, false);
  await fallbackHarness.controller.attachChat('chat-fallback');
  const fallbackEvent = await fallbackHarness.controller.publishEvent({
    type: 'death',
    data: { position: { x: 1, y: 2, z: 3 } },
  });
  expectEqual(fallbackEvent.routed, true);
  if (fallbackEvent.routed) {
    expectEqual(fallbackEvent.contexts.chat?.audience, 'chat');
    expectEqual(fallbackEvent.contexts.worker?.audience, 'worker');
    expectEqual(fallbackEvent.contexts.chat?.metadata?.['fallbackItems'], true);
    expectEqual(fallbackEvent.contexts.worker?.metadata?.['fallbackItems'], true);
    assert.match(JSON.stringify(fallbackEvent.contexts.chat?.items), /Wakeup death/);
    assert.ok((fallbackEvent.contexts.worker?.items.length ?? 0) >= (fallbackEvent.contexts.chat?.items.length ?? 0));
  }
  const pluginContext = await fallbackHarness.controller.getContext('plugin');
  expectEqual(pluginContext.audience, 'plugin');
});

/* --------------------- Binding, streams, dispose, timer -------------------- */

void test('companion layer binding: single Chat binding, replacement, unbind, stream replay and dispose cleanup', async () => {
  const h = makeHarness();
  const first = await h.controller.attachChat({ sessionId: 's1', owner: 'Owner', label: 'DSH' });
  expectEqual(first.binding.owner, 'Owner');
  expectEqual(first.binding.label, 'DSH');
  expectEqual(first.replacedSessionId, null);
  expectEqual(first.summary.state, 'chat_bound');
  assert.ok(pluginFrames(h).some((frame) => frame.event === 'layer_state'));

  const second = await h.controller.attachChat({ sessionId: 's2', label: 'replacement' });
  expectEqual(second.replacedSessionId, 's1');
  expectEqual(second.binding.sessionId, 's2');
  expectEqual(second.binding.owner, 'Owner');
  expectEqual(second.binding.label, 'replacement');
  const same = await h.controller.attachChat('s2');
  expectEqual(same.replacedSessionId, null);
  expectEqual(same.binding.sessionId, 's2');
  expectEqual(same.binding.boundAt, second.binding.boundAt);
  expectEqual(h.controller.summary().chat?.sessionId, 's2');

  const wrongUnbind = await h.controller.unbind('someone-else');
  expectEqual(wrongUnbind.unbound, null);
  expectEqual(wrongUnbind.chat?.sessionId, 's2');

  // Stream subscription receives live frames only for its audience, with replay by Last-Event-ID.
  const chatSeen: CompanionStreamFrame[] = [];
  const workerSeen: CompanionStreamFrame[] = [];
  const chatSub = h.controller.openStream('chat', (frame) => chatSeen.push(frame));
  const workerSub = h.controller.openStream('worker', (frame) => workerSeen.push(frame));
  await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Owner', body: 'stream hello' } });
  assert.ok(chatSeen.length > 0);
  assert.ok(chatSeen.every((frame) => frame.audience === 'chat'));
  expectEqual(workerSeen.length, 0);
  const cursor = chatSeen.at(-1)?.id ?? 0;
  chatSub.unsubscribe();
  workerSub.unsubscribe();
  await h.controller.publishEvent({ type: 'player_chat', data: { sender: 'Owner', body: 'missed while away' } });
  const replayed: CompanionStreamFrame[] = [];
  const replaySub = h.controller.openStream('chat', (frame) => replayed.push(frame), { lastEventId: cursor });
  assert.ok(replaySub.replay.length > 0);
  assert.ok(replaySub.replay.every((frame) => frame.id > cursor));
  replaySub.unsubscribe();
  const snapshotStream = h.controller.audienceStream('chat', { lastEventId: cursor });
  expectEqual(snapshotStream.audience, 'chat');
  assert.ok(snapshotStream.frames.length > 0);
  assert.ok(snapshotStream.lastEventId > cursor);

  // A bound Worker task survives unbind unless stopWorker is explicitly requested.
  const directive = await h.controller.submitDirective({ text: 'work while chat detaches', author: 'Owner' });
  expectEqual(h.worker.starts.length, 1);
  const unbound = await h.controller.unbind('s2');
  expectEqual(unbound.unbound, 's2');
  expectEqual(unbound.chat, null);
  expectEqual(h.worker.stops.length, 0);
  expectEqual(unbound.stoppedWorkerTaskId, null);
  expectEqual(unbound.summary.state, 'worker_active');
  expectEqual(unbound.summary.worker?.directiveId, directive.directive.directiveId);

  await h.controller.attachChat('s3');
  const unboundWithStop = await h.controller.unbind({ sessionId: 's3', stopWorker: true });
  expectEqual(unboundWithStop.unbound, 's3');
  expectEqual(unboundWithStop.stoppedWorkerTaskId, directive.summary.worker?.taskId);
  expectEqual(h.worker.stops.length, 1);
  expectEqual(h.worker.stops[0]?.reason, 'plugin_unload');
  expectEqual(unboundWithStop.summary.worker, null);

  // Dispose stops timers, unsubscribes event sources, disposes the Worker and rejects mutations.
  await h.controller.attachChat('s4');
  const active = await h.controller.submitDirective({ text: 'work before dispose', author: 'Owner' });
  expectEqual(active.lifecycle, 'started');
  expectEqual(h.worker.starts.length, 2);
  expectEqual(h.events.listeners.size, 1);
  const disposedListenerFrames: CompanionStreamFrame[] = [];
  h.controller.openStream('chat', (frame) => disposedListenerFrames.push(frame));
  await h.controller.dispose();
  expectEqual(h.controller.disposed, true);
  expectEqual(h.controller.summary().state, 'disposed');
  expectEqual(h.events.listeners.size, 0);
  expectEqual(h.scheduler.activeIntervals().length, 0);
  expectEqual(h.worker.stops.length, 2);
  expectEqual(h.worker.stops[1]?.reason, 'disposed');
  const frameCountAfterDispose = h.stream.frames.length;
  await h.controller.dispose();
  expectEqual(h.stream.frames.length, frameCountAfterDispose);
  expectEqual(h.worker.stops.length, 2);
  expectDeepEqual(await h.controller.publishEvent({ type: 'death', data: {} }), { routed: false, reason: 'disposed' });
  await assert.rejects(async () => h.controller.submitDirective({ text: 'after dispose' }), /disposed/);
  await assert.rejects(async () => h.controller.attachChat('s5'), /disposed/);
  const postDisposeSession = h.controller.openStream('chat', () => undefined);
  expectEqual(postDisposeSession.replay.length, 0);
  assert.ok(disposedListenerFrames.every((frame) => frame.id < frameCountAfterDispose + 1));
});

void test('companion inactivity timer: injected scheduler wakes Worker once per quiet window and stops on dispose', async () => {
  const h = makeHarness({
    owner: 'Owner',
    companions: ['Helper'],
    inactivityWakeupMs: 60_000,
    enabled: true,
  });
  await h.controller.attachChat('chat-1');
  expectEqual(h.scheduler.activeIntervals().length, 1);
  expectEqual(h.scheduler.activeIntervals()[0]?.intervalMs, 30_000);

  h.clock.advance(60_000);
  h.scheduler.fireIntervals();
  await flush();
  const idleWakeups = wakeupsOf(h, 'worker').filter((wakeup) => wakeup.kind === 'idle_opportunity');
  expectEqual(idleWakeups.length, 1);
  expectEqual(idleWakeups[0]?.audience, 'worker');
  expectEqual(idleWakeups[0]?.data['reason'], 'inactivity');
  expectEqual(h.worker.starts.length, 1);
  assert.ok(chatFrames(h).every((frame) => frame.event !== 'wakeup' ||
    (frame.payload['wakeup'] as { kind?: string } | undefined)?.kind !== 'idle_opportunity'));

  // A second interval tick without new quiet time does not wake again.
  h.scheduler.fireIntervals();
  await flush();
  expectEqual(wakeupsOf(h, 'worker').filter((wakeup) => wakeup.kind === 'idle_opportunity').length, 1);
  expectEqual(h.worker.steers.length, 0);

  // An already active idle plan suppresses the inactivity wakeup.
  h.status.snapshotValue = { ...h.status.snapshotValue, idleActive: true };
  h.clock.advance(120_000);
  h.scheduler.fireIntervals();
  await flush();
  expectEqual(wakeupsOf(h, 'worker').filter((wakeup) => wakeup.kind === 'idle_opportunity').length, 1);

  // Disconnected sessions never get a timer wakeup either.
  h.status.snapshotValue = { ...h.status.snapshotValue, idleActive: false, connected: false, inWorld: false };
  h.clock.advance(120_000);
  h.scheduler.fireIntervals();
  await flush();
  expectEqual(wakeupsOf(h, 'worker').filter((wakeup) => wakeup.kind === 'idle_opportunity').length, 1);

  await h.controller.configure({ inactivityWakeupMs: 0 });
  expectEqual(h.scheduler.activeIntervals().length, 0);
  await h.controller.dispose();
  expectEqual(h.scheduler.activeIntervals().length, 0);
});

/* ---------------------------- Persistence, events -------------------------- */

void test('companion persistence and event source: state round-trips through the injected store port', async () => {
  const store = new FakeStore();
  const h1 = makeHarness({ owner: 'Owner', companions: ['Helper'], inactivityWakeupMs: 0 }, store);
  await h1.controller.ready();
  await h1.controller.attachChat({ sessionId: 'persist-chat', label: 'DSH' });
  const directive = await h1.controller.submitDirective({
    text: 'persist me',
    directiveId: 'persist-directive',
    author: 'Owner',
    source: 'chat_layer',
  });
  expectEqual(directive.deduplicated, false);
  const progress = await h1.controller.deliverReport({
    summary: 'persisted progress',
    directiveId: 'persist-directive',
    status: 'milestone',
  });
  expectEqual(progress.ok, true);
  assert.ok(h1.store.saves > 0);
  const persisted = h1.store.state as CompanionPersistedState;
  expectEqual(persisted.version, 1);
  expectEqual(persisted.directives.directives[0]?.directiveId, 'persist-directive');

  const h2 = makeHarness({ owner: 'Owner', inactivityWakeupMs: 0 }, store);
  await h2.controller.ready();
  const restored = h2.controller.summary();
  expectEqual(restored.chat?.sessionId, 'persist-chat');
  expectEqual(restored.chat?.label, 'DSH');
  expectEqual(restored.worker?.directiveId, 'persist-directive');
  expectEqual(restored.worker?.status, 'running');
  expectEqual(restored.pendingDirectives, 1);
  expectEqual(restored.reportCount, 1);
  expectEqual(restored.owner, 'Owner');
  expectEqual(h2.controller.listDirectives({ audience: 'worker' }).directives[0]?.text, 'persist me');
  expectEqual(h2.controller.listReports().reports[0]?.summary, 'persisted progress');
  assert.ok(wakeupsOf(h2, 'worker').some((wakeup) => wakeup.kind === 'owner_directive'));
  assert.ok(wakeupsOf(h2, 'chat').some((wakeup) => wakeup.kind === 'worker_report'));
  assert.ok(h2.controller.audienceStream('worker').frames.length > 0);

  // Counters continue after restore; restored directive can be acknowledged.
  const second = await h2.controller.submitDirective({ text: 'second after restart', author: 'Owner' });
  expectEqual(second.directive.id, 2);
  expectEqual(second.lifecycle, 'steered');
  const ack = await h2.controller.acknowledgeDirective({ directiveId: 'persist-directive' });
  expectEqual(ack.updated, 1);
  expectEqual(ack.directive?.status, 'applied');
  const completed = await h2.controller.deliverReport({
    summary: 'second done',
    directiveId: 2,
    status: 'completed',
  });
  expectEqual(completed.ok, true);
  if (completed.ok) assert.ok(completed.report.id > 1);

  // Malformed persisted payloads are ignored safely by the guard.
  const badStore = new FakeStore();
  badStore.state = { version: 1, config: { chatPolicy: 'bogus' } };
  const h3 = makeHarness({ owner: 'Owner', inactivityWakeupMs: 0 }, badStore);
  await h3.controller.ready();
  expectEqual(h3.controller.summary().chat, null);
  expectEqual(h3.controller.summary().owner, 'Owner');
  expectEqual(h3.controller.summary().pendingDirectives, 0);
});

void test('companion event source and handle shim: injected events, action compatibility, config, no speech for Worker', async () => {
  const h = makeHarness();
  expectEqual(h.events.listeners.size, 1);
  h.events.emit({ type: 'player_chat', data: { sender: 'Owner', body: 'via injected source' } });
  await flush();
  const chatWakeups = wakeupsOf(h, 'chat');
  assert.ok(chatWakeups.some((wakeup) => wakeup.kind === 'player_chat' &&
    typeof wakeup.data['body'] === 'string' && wakeup.data['body'].includes('via injected source')));

  const bound = await h.controller.handle('bind', { sessionId: 'shim-chat' });
  expectEqual(bound.action, 'bind');
  const status = await h.controller.handle('status');
  expectEqual(status.action, 'status');
  if (status.action === 'status') expectEqual(status.summary.chat?.sessionId, 'shim-chat');
  const boundAlias = await h.controller.bind('alias-chat');
  expectEqual(boundAlias.binding.sessionId, 'alias-chat');
  const aliasDirective = await h.controller.sendDirective({ text: 'alias directive', author: 'Owner' });
  expectEqual(aliasDirective.directive.text, 'alias directive');

  const submitted = await h.controller.handle('send_directive', { text: 'from shim', author: 'Owner' });
  expectEqual(submitted.action, 'submit_directive');
  if (submitted.action === 'submit_directive') {
    expectEqual(submitted.result.ok, true);
    expectEqual(submitted.result.directive.text, 'from shim');
    assert.match(submitted.result.lifecycle, /started|steered/);
  }
  const directiveId = submitted.action === 'submit_directive' ? submitted.result.directive.id : 0;

  const report = await h.controller.handle('report', { summary: 'shim report', directiveId, status: 'milestone' });
  expectEqual(report.action, 'deliver_report');
  if (report.action === 'deliver_report') {
    expectEqual(report.result.ok, true);
    if (report.result.ok) {
      expectEqual(report.result.wakeup.kind, 'worker_report');
      expectEqual(report.result.wakeup.audience, 'chat');
    }
  }
  const configured = await h.controller.handle('configure', { posture: 'gatherer', chatPolicy: 'players' });
  expectEqual(configured.action, 'configure');
  if (configured.action === 'configure') {
    expectEqual(configured.summary.posture, 'gatherer');
    expectEqual(configured.summary.autoResumePosture, true);
  }
  expectDeepEqual(h.posture.applied, ['gatherer']);
  await assert.rejects(async () => h.controller.configure({ posture: 'nonsense' }), /Unknown companion posture/);
  await assert.rejects(async () => h.controller.handle('does_not_exist'), /Unknown companion action/);

  // Worker-facing messages never instruct the Worker to speak to players; only Chat is the voice.
  const workerFramesList = workerFrames(h);
  for (const frame of workerFramesList) {
    const serialized = JSON.stringify(frame.payload);
    assert.doesNotMatch(serialized, /Worker.*mc_chat|use mc_chat as Worker/i);
  }
  const workerWakeupsList = wakeupsOf(h, 'worker').filter((wakeup) => wakeup.kind === 'owner_directive');
  for (const wakeup of workerWakeupsList) {
    assert.match(wakeup.recommendedAction, /Only Chat speaks to players|Never speak to players/);
  }
  expectEqual(chatFrames(h).filter((frame) => frame.event === 'directive').length, 0);

  await h.controller.dispose();
  expectEqual(h.events.listeners.size, 0);
  expectEqual(h.controller.listWakeups({ audience: 'chat' }).wakeups.length > 0, true);
});
