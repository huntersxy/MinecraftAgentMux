import { parseGoal } from './goal-input.js';
import { runtimeFor, taskFailed } from './task-runtime.js';
/**
 * Persistent, deterministic goal supervisor.
 *
 * It gives the project a Brain/Task-shaped boundary without making an LLM part
 * of the runtime. A caller starts a structured goal, the supervisor delegates
 * the physical work to existing skills, records progress and stops after
 * repeated no-progress failures instead of looping forever.
 */
import { sameScope, scopeFromAgent } from './memory/scope.js';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentError, CODES } from './errors.js';
import { finishWithin, sleep } from './util.js';

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function readState(file) {
  try {
    return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

function compactResult(result) {
  if (!result || typeof result !== 'object') return result;
  const keep = ['ok', 'state', 'jobId', 'taskId', 'item', 'block', 'count', 'requestedCount', 'acquiredCount', 'remaining', 'completed', 'failed', 'reason', 'message', 'strategy', 'recommendedOption'];
  const out = {};
  for (const key of keep) if (result[key] !== undefined) out[key] = clone(result[key]);
  if (result.error) out.error = clone(result.error);
  if (result.position) out.position = clone(result.position);
  if (result.state?.position) out.position = clone(result.state.position);
  if (result.inventory?.counts) out.inventoryCounts = clone(result.inventory.counts);
  return out;
}

function resultFingerprint(result) {
  return JSON.stringify(compactResult(result));
}

export class GoalManager {
  constructor(agent, file) {
    this.agent = agent;
    this.file = file;
    this.data = readState(file) || { version: 1, goals: [] };
    this.data.version = 1;
    this.data.goals = Array.isArray(this.data.goals) ? this.data.goals : [];
    for (const goal of this.data.goals) {
      if (['active','running','paused'].includes(goal.state)) {
        goal.state = 'blocked';
        goal.blocker = 'Previous execution interrupted. Replan explicitly.';
      }
    }
    this.runs = new Map();
    this.controls = new Map();
    this.gates = new Map();
    this.attempts = new Map();
  }

  _write() {
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(temp, this.file);
  }

  _find(id) {
    return this.data.goals.find((g) => g.id === String(id)) || null;
  }

  _public(goal) {
    if (!goal) return null;
    return clone({
      id: goal.id,
      goal: goal.goal,
      kind: goal.kind,
      state: goal.state,
      scope: goal.scope,
      params: goal.params,
      createdAt: goal.createdAt,
      updatedAt: goal.updatedAt,
      startedAt: goal.startedAt || null,
      finishedAt: goal.finishedAt || null,
      progress: goal.progress || {},
      activeJobId: goal.activeJobId || null,
      lastResult: goal.lastResult || null,
      failureCount: goal.failureCount || 0,
      repeatCount: goal.repeatCount || 0,
      blocker: goal.blocker || null,
    });
  }

  async _scope() {
    let state = null;
    try {
      state = this.agent.backend?.state ? await this.agent.backend.state() : null;
    } catch {
      state = null;
    }
    return scopeFromAgent(this.agent, state);
  }

  _touch(goal) {
    goal.updatedAt = new Date().toISOString();
    this._write();
  }

  _setState(goal, state, extra = {}) {
    const previous = goal.state;
    goal.state = state;
    if (state === 'paused') this.gates.set(goal.id, Promise.withResolvers());
    if (previous === 'paused' && state !== previous) {
      this.gates.get(goal.id)?.resolve();
      this.gates.delete(goal.id);
    }
    if (state === 'cancelled') this.controls.get(goal.id)?.abort(extra.blocker);
    Object.assign(goal, extra);
    this._touch(goal);
    if (state === 'running' && previous !== 'paused' && this.agent.memoryHub?.learning) {
      this.attempts.set(goal.id, this.agent.memoryHub.learning.begin(goal.scope, 'goal', goal.kind, 'supervised',
        { taskId: goal.id, backend: this.agent.backend?.name }));
    } else if (['completed', 'cancelled', 'blocked', 'failed'].includes(state)) {
      // The underlying skill owns the score. The parent is a trace, not an
      // independent observation of the same strategy.
      this.attempts.get(goal.id)?.finish(state, { scored: false, childTaskId: goal.lastResult?.taskId || goal.lastResult?.jobId, reason: goal.lastResult?.error?.reason || goal.lastResult?.reason });
      this.attempts.delete(goal.id);
    }
    this.agent.events?.emitEvent?.(`goal_${state}`, { goalId: goal.id, kind: goal.kind, goal: goal.goal, progress: goal.progress, blocker: goal.blocker || null });
  }

  async start(args = {}) {
    const { kind, params, text: goalText } = parseGoal(args);
    if (!goalText && !params.item && !params.block && !params.blueprint && !params.blocks) {
      throw new AgentError(CODES.INVALID_ARGS, 'task start requires goal/objective, item, block, blueprint or blocks');
    }
    if (['craft','obtain'].includes(kind) && !params.item) {
      throw new AgentError(CODES.INVALID_ARGS, 'Specify target.item as a registry id');
    }
    const scope = await this._scope();
    if (args.replace !== false && kind !== 'manual') {
      for (const old of this.data.goals.filter((g) => sameScope(g.scope, scope) && ['active', 'running','paused'].includes(g.state))) {
        this._setState(old, 'cancelled', { blocker: 'Replaced by a newer goal' });
        await this._cancelJob(old, 'Goal replaced');
      }
    }
    const goal = {
      id: `goal-${Date.now()}-${randomUUID().slice(0, 8)}`,
      goal: goalText || `${kind} ${params.item || params.block || 'world'}`,
      kind,
      state: 'active',
      scope,
      params,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      progress: { phase: 'accepted', attempts: 0 },
      failureCount: 0,
      repeatCount: 0,
    };
    this.data.goals.unshift(goal);
    this.data.goals = this.data.goals.slice(0, 40);
    this._write();
    this.agent.events?.emitEvent?.('goal_started', { goalId: goal.id, kind, goal: goal.goal });
    if (kind === 'manual') {
      this._setState(goal, 'blocked', { blocker: 'Goal needs a structured kind such as obtain, mine or build' });
      return { ok: false, ...this._public(goal), supportedKinds: ['obtain', 'mine', 'craft', 'build', 'sleep', 'survive'] };
    }
    const control = new AbortController();
    this.controls.set(goal.id, control);
    const promise = runtimeFor(this.agent).within({ signal: control.signal, goalId: goal.id }, () => this._run(goal, args)).catch((err) => {
      const current = this._find(goal.id);
      if (current && ['active', 'running', 'paused'].includes(current.state)) this._fail(current, err);
      return this._public(current || goal);
    });
    this.runs.set(goal.id, promise);
    promise.finally(() => { this.controls.delete(goal.id); this.runs.delete(goal.id); }).catch(() => {});
    const waitMs = Math.max(0, Math.min(1800000, Number(args.waitMs) || 0));
    if (waitMs > 0) await finishWithin(promise, waitMs);
    return { ok: !taskFailed(goal), accepted: true, started: true, ...this._public(this._find(goal.id) || goal) };
  }

  cancelActive(reason) {
    for (const goal of this.data.goals) {
      if (this.controls.has(goal.id) && ['active','running','paused'].includes(goal.state)) {
        this._setState(goal, 'cancelled', { blocker: reason, finishedAt: new Date().toISOString() });
      }
    }
  }

  async _run(goal, args) {
    const current = this._find(goal.id);
    if (!current || current.state !== 'active') return this._public(current || goal);
    this._setState(current, 'running', { startedAt: current.startedAt || new Date().toISOString(), progress: { ...(current.progress || {}), phase: 'executing', attempts: (current.progress?.attempts || 0) + 1 } });
    const p = current.params || {};
    let tool;
    let toolArgs = { ...p };
    if (current.kind === 'obtain') {
      tool = 'obtain';
      toolArgs = { ...p, item: p.item, count: p.count || 1, mode: 'execute', waitMs: 0 };
    } else if (current.kind === 'craft') {
      tool = 'craft';
      toolArgs = { ...p, mode: 'execute', waitMs: 0 };
    } else if (current.kind === 'mine') {
      tool = 'mine';
      toolArgs = { ...p, block: p.block || p.blocks, count: p.count || 1, waitMs: 0 };
    } else if (current.kind === 'build') {
      tool = 'build';
      toolArgs = { ...p, action: 'execute', waitMs: 0 };
    } else if (current.kind === 'sleep') {
      tool = 'world';
      toolArgs = { action: 'sleep', ...p };
    } else if (current.kind === 'survive') {
      tool = 'idle';
      toolArgs = { action: 'enable', ...p };
    } else {
      this._setState(current, 'blocked', { blocker: `Unsupported goal kind ${current.kind}` });
      return this._public(current);
    }
    current.progress = { ...(current.progress || {}), phase: 'calling', tool };
    this._touch(current);
    const backend = this.agent.backend;
    const learning = this.agent.memoryHub?.learning;
    const run = () => this.agent.dispatch(tool, toolArgs);
    const result = learning ? await learning.within({ goalId: current.id, parentTaskId: current.id }, run) : await run();
    if (current.state === 'paused') await this.gates.get(current.id)?.promise;
    if (current.state !== 'running') return this._public(current);
    current.lastResult = compactResult(result);
    const fingerprint = resultFingerprint(result);
    if (fingerprint === current.progress?.lastFingerprint) current.repeatCount = (current.repeatCount || 0) + 1;
    else current.repeatCount = 0;
    current.progress = { ...(current.progress || {}), phase: result?.state === 'running' || result?.jobId ? 'queued' : 'returned', lastFingerprint: fingerprint };
    this._touch(current);
    if (result?.state === 'running' && result.taskId) {
      current.activeJobId = result.taskId;
      this._touch(current);
      const store = backend?.nav?.store;
      const task = store?.find(result.taskId);
      const end = task && await store.waitFor(task, Math.min(1800000, Number(args.maxRunMs) || 1800000));
      if (current.state === 'paused') await this.gates.get(current.id)?.promise;
      if (current.state !== 'running') return this._public(current);
      current.lastResult = compactResult(end);
      if (!end || end.state === 'running') {
        this._setState(current, 'blocked', { blocker: 'Navigation result unavailable' });
        await this._cancelJob(current, 'Navigation result unavailable');
      } else if (end.state === 'cancelled') this._setState(current, 'cancelled', { activeJobId: null });
      else if (end.state !== 'completed') this._fail(current, end.error?.message || 'Navigation failed', end);
      else this._complete(current);
      return this._public(current);
    }
    if (result?.jobId && !['failed', 'blocked', 'cancelled', 'completed'].includes(result.state)) {
      current.activeJobId = result.jobId;
      this._touch(current);
      await this._watchQueue(current, args, result.batchId);
      return this._public(this._find(current.id) || current);
    }
    if (result?.cancelled || result?.state === 'cancelled') {
      this._setState(current, 'cancelled', { activeJobId: null });
      return this._public(current);
    }
    if (result?.smelt && result.ok && result.remaining > 0) {
      this._setState(current, 'blocked', { blocker: 'Furnace started, output not yet verified' });
      return this._public(current);
    }
    if (taskFailed(result) || ['running','queued','paused','verifying'].includes(result?.state)) {
      this._fail(current, result.error?.message || result.message || 'The delegated action failed', result);
      return this._public(current);
    }
    if (current.repeatCount >= 3) {
      this._setState(current, 'blocked', { blocker: 'The result repeated three times without observable progress' });
      return this._public(current);
    }
    this._complete(current);
    return this._public(current);
  }

  _complete(goal) {
    this._setState(goal, 'completed', { finishedAt: new Date().toISOString(), blocker: null, activeJobId: null,
      progress: { ...goal.progress, phase: 'complete', complete: true } });
  }

  async _watchQueue(goal, args = {}, batchId = null) {
    const queue = this.agent.queue;
    const deadline = Date.now() + Math.max(1000, Math.min(1800000, Number(args.maxRunMs) || 1800000));
    while (Date.now() < deadline) {
      const current = this._find(goal.id);
      if (current?.state === 'paused') await this.gates.get(current.id)?.promise;
      if (!current || current.state !== 'running') return;
      const status = await queue?.handle?.({ action: 'status' }).catch(() => null);
      if (current.state === 'paused') await this.gates.get(current.id)?.promise;
      if (current.state !== 'running') return;
      const batch = batchId && queue?.batchResult?.(batchId);
      if (batch) {
        if (batch.state === 'completed') this._complete(current);
        else if (batch.state === 'cancelled') this._setState(current, 'cancelled', { activeJobId: null });
        else this._fail(current, batch.error?.message || batch.error?.reason || 'Batch failed', batch);
        return;
      }
      if (!status || status.jobId !== current.activeJobId) {
        this._setState(current, 'blocked', { blocker: 'Queue result unavailable or job changed' });
        return;
      }
      const progress = { running: status.running, pending: status.pendingCount, completed: status.completedCount };
      if (JSON.stringify(progress) !== JSON.stringify(current.progress.queue)) {
        current.progress = { ...current.progress, phase: 'queued', queue: progress };
        this._touch(current);
      }
      if (status.state === 'cancelled') {
        this._setState(current, 'cancelled', { activeJobId: null });
        return;
      }
      if (['failed', 'partial'].includes(status.state) || status.error) {
        this._fail(current, status.error?.message || 'Queue ended with an error', status);
        return;
      }
      if (status.state === 'completed' && !status.running && !status.pendingCount) {
        if (batchId) this._setState(current, 'blocked', { blocker: 'Missing batch receipt' });
        else this._complete(current);
        return;
      }
      const remaining = Math.max(1, deadline - Date.now());
      await (queue.waitForChange?.(Math.min(5000, remaining)) || sleep(Math.min(600, remaining)));
    }
    const current = this._find(goal.id);
    if (current?.state === 'running') {
      this._setState(current, 'blocked', { blocker: 'Goal monitor timed out' });
      await this._cancelJob(current, 'Goal monitor timed out');
    }
  }

  _fail(goal, error, result = null) {
    goal.failureCount = (goal.failureCount || 0) + 1;
    goal.lastResult = compactResult(result) || { ok: false, error: String(error) };
    const repeated = goal.repeatCount >= 3;
    this._setState(goal, repeated ? 'blocked' : 'failed', {
      blocker: String(error?.message || error || 'Goal failed'),
      finishedAt: repeated ? new Date().toISOString() : null,
      progress: { ...(goal.progress || {}), phase: repeated ? 'blocked' : 'failed' },
    });
  }

  async _cancelJob(goal, reason) {
    const id = goal.activeJobId;
    const queue = this.agent.queue;
    if (queue?.cancelGoal?.(goal.id, reason)) {
      if (queue._cancelFlag && queue.running) await finishWithin(queue._loopPromise, 2000);
      return;
    }
    if (!id) return;
    if (this.agent.backend?.nav?.active?.taskId === id) {
      await this.agent.backend.nav.stop({ taskId: id, cancelReason: reason });
    } else if (!this.agent.queue?.cancelGoal && this.agent.queue?.jobId === id) {
      await this.agent.queue.handle({ action: 'cancel', reason });
    }
  }

  async handle(args = {}) {
    const action = String(args.action || (args.goal || args.objective || args.item ? 'start' : 'status')).toLowerCase();
    if (action === 'start' || action === 'goal' || action === 'run') return this.start(args);
    const scope = await this._scope();
    const goals = this.data.goals.filter((goal) => sameScope(goal.scope, scope));
    const selected = args.id ? goals.find((g) => g.id === String(args.id)) : goals.find((g) => ['active', 'running', 'paused'].includes(g.state));
    if (action === 'status' || action === 'get') {
      const goal = selected || (!args.id && goals[0]) || null;
      return { ok: true, action: 'status', goal: this._public(goal), goals: goals.slice(0, 12).map((g) => this._public(g)) };
    }
    if (action === 'list') return { ok: true, action, goals: goals.slice(0, Math.max(1, Math.min(40, Number(args.limit) || 12))).map((g) => this._public(g)) };
    if (action === 'pause' || action === 'resume' || action === 'cancel') {
      const goal = selected;
      if (!goal) return { ok: false, action, message: 'No active goal' };
      if (action === 'pause' || action === 'resume') {
        const pause = action === 'pause';
        if (!this.runs.has(goal.id) || goal.state !== (pause ? 'running' : 'paused')) {
          return { ok: false, action, message: 'No resumable execution in this state', goal: this._public(goal) };
        }
        this._setState(goal, pause ? 'paused' : 'running', { blocker: pause ? 'Paused by caller' : null });
        const queue = await this.agent.queue?.handle?.({ action, reason: 'Goal ' + action });
        return { ok: queue?.ok !== false, action, goal: this._public(goal), queue };
      } else {
        if (!['active','running','paused'].includes(goal.state)) return { ok: false, action, message: 'Goal already settled' };
        this._setState(goal, 'cancelled', { blocker: 'Cancelled by caller', finishedAt: new Date().toISOString() });
        await this._cancelJob(goal, 'Goal cancelled');
      }
      return { ok: true, action, goal: this._public(goal) };
    }
    if (action === 'clear') {
      const before = this.data.goals.length;
      this.data.goals = this.data.goals.filter((g) => !sameScope(g.scope, scope) || ['active', 'running', 'paused'].includes(g.state));
      this._write();
      return { ok: true, action, removed: before - this.data.goals.length };
    }
    throw new AgentError(CODES.INVALID_ARGS, `Unknown task action "${args.action}". Supported: start, status, list, pause, resume, cancel, clear`);
  }

  summary() {
    const scope = scopeFromAgent(this.agent);
    const goals = this.data.goals.filter((goal) => sameScope(goal.scope, scope));
    const active = goals.find((g) => ['active', 'running', 'paused'].includes(g.state));
    return { file: this.file, total: goals.length, active: active ? this._public(active) : null };
  }

  async shutdown() {
    for (const goal of this.data.goals) {
      if (['running','paused'].includes(goal.state)) {
        this.gates.get(goal.id)?.resolve();
        this.controls.get(goal.id)?.abort('shutdown');
        goal.state = 'blocked';
        goal.blocker = 'Process stopped while the goal was running';
        goal.updatedAt = new Date().toISOString();
      }
    }
    this._write();
  }
}

