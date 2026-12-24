import { evaluateDanger } from '../nav-guard.js';
import { executeStep } from './queue-step.js';
import { runtimeFor, requireActive } from '../task-runtime.js';
import { DANGER_HEALTH } from '../damage-assessment.js';
/**
 * Hot-Editable Background Action Queue (`ActionQueue`) with Parallel & Lookahead
 * Execution.
 *
 * Solves AI "thinking dead-time" and long-task blocking:
 *  - Tools return immediately (`waitMs: 0`) with a `jobId` while the bot keeps
 *    moving/mining/crafting in the background.
 *  - While step 1 is physically running (e.g. walking across the base), the AI
 *    can inspect `status`, run read-only planning, `append` more steps,
 *    `prepend` urgent steps, or `replace_pending` to re-plan steps 2..N without
 *    interrupting step 1!
 *  - Supports `parallel: [...]` fan-out groups and per-step `lookahead: [...]`
 *    tasks that run CONCURRENTLY while the physical step executes, populating
 *    `$steps.<id>.*` before the next step even starts.
 */
import { scopeFromAgent } from '../memory/scope.js';
import { failureReason } from '../memory/learning.js';
import { randomUUID } from 'node:crypto';
import { AgentError, CODES, toAgentError } from '../errors.js';
import { clampInt, sleep } from '../util.js';
import { SEQUENCE_ALLOWED_TOOLS, normalizeToolName } from './pipeline.js';

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
}

export class ActionQueue {
  constructor(agent) {
    this.agent = agent;
    this.jobId = null;
    this.failure = null;
    this.running = false;
    this.paused = false;
    this.activeStep = null;
    this.pending = [];
    this.completed = [];
    this.events = [];
    this.ctx = { prev: null, steps: {} };
    this.stopOnDanger = true;
    this.dangerHealth = DANGER_HEALTH;
    this._cancelFlag = false;
    this._waiters = new Set();
    // A job may accept multiple independent obtain plans while it runs.
    // Keep completion callbacks outside serialized steps and queue history.
    this._batches = new Map();
    this._batchResults = new Map();
    this._loopPromise = null;
  }

  _addEvent(type, message, data = undefined) {
    const ev = { at: new Date().toISOString(), type, message, ...(data !== undefined ? { data } : {}) };
    this.events.push(ev);
    if (this.events.length > 80) this.events.splice(0, this.events.length - 80);
    this.agent.events?.emitEvent?.(type, { jobId: this.jobId, message, ...(data || {}) });
    return ev;
  }

  _notifyWaiters(kind) {
    for (const w of [...this._waiters]) {
      try {
        w(kind);
      } catch {
        /* ignore */
      }
    }
  }

  _normalizeStep(raw, idx) {
    if (!raw || typeof raw !== 'object') {
      throw new AgentError(CODES.INVALID_ARGS, `Queue step ${idx} must be an object`);
    }
    const id = raw.id ? String(raw.id) : newId('step');
    const base = {
      stepId: newId('qs'),
      id,
      label: raw.label ? String(raw.label) : null,
      onError: ['stop', 'continue', 'retry', 'pause'].includes(raw.onError) ? raw.onError : 'stop',
      retries: clampInt(raw.retries, 0, 5, raw.onError === 'retry' ? 2 : 0),
      when: raw.when ?? null,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    if (Array.isArray(raw.parallel) && raw.parallel.length) {
      return {
        ...base,
        kind: 'parallel',
        parallel: raw.parallel.map((sub, j) => this._normalizeStep(sub, j)),
      };
    }
    if (!raw.tool) throw new AgentError(CODES.INVALID_ARGS, `Queue step "${id}" requires "tool" or "parallel[]"`);
    const tool = normalizeToolName(raw.tool);
    if (!SEQUENCE_ALLOWED_TOOLS.has(tool)) {
      throw new AgentError(CODES.INVALID_ARGS, `Queue step "${id}" uses disallowed tool "${raw.tool}"`, { allowed: [...SEQUENCE_ALLOWED_TOOLS] });
    }
    const lookahead = Array.isArray(raw.lookahead) && raw.lookahead.length
      ? raw.lookahead.map((sub, j) => this._normalizeStep(sub, j))
      : null;
    return {
      ...base,
      kind: 'tool',
      tool,
      args: raw.args && typeof raw.args === 'object' ? raw.args : {},
      ...(lookahead ? { lookahead } : {}),
    };
  }

  _summarizeStep(s) {
    if (!s) return null;
    return {
      stepId: s.stepId,
      id: s.id,
      label: s.label,
      kind: s.kind,
      tool: s.tool || null,
      status: s.status,
      ...(s.parallel ? { parallelTools: s.parallel.map((p) => p.tool) } : {}),
      ...(s.lookahead ? { lookaheadTools: s.lookahead.map((l) => l.tool) } : {}),
      ...(s.startedAt ? { startedAt: s.startedAt } : {}),
      ...(s.finishedAt ? { finishedAt: s.finishedAt } : {}),
      ...(s.elapsedMs !== undefined ? { elapsedMs: s.elapsedMs } : {}),
      ...(s.error ? { error: s.error } : {}),
      ...(s.resultSummary ? { resultSummary: s.resultSummary } : {}),
    };
  }

  _compactResult(res) {
    if (!res || typeof res !== 'object') return res;
    const out = {};
    for (const k of ['ok', 'state', 'taskId', 'acquiredCount', 'mined', 'remaining', 'recommendedOption', 'stepCount', 'inspectedCount', 'withdrawn', 'deposited', 'collected', 'message']) {
      if (k === 'state' && typeof res.state === 'object') continue;
      if (res[k] !== undefined) out[k] = res[k];
      else if (['mined', 'remaining', 'collected'].includes(k) && res.result?.[k] !== undefined) out[k] = res.result[k];
    }
    return Object.keys(out).length ? out : { ok: res.ok !== false };
  }

  cancelGoal(id, reason) {
    const owns = step => step?._goalId === id;
    const active = owns(this.activeStep);
    if (!active && !this.pending.some(owns)) return false;
    this.pending = this.pending.filter(step => {
      if (!owns(step)) return true;
      this._endBatch(this._batches.get(step.stepId), 'cancelled', { reason: 'CANCELLED' });
      this._batches.delete(step.stepId);
      return false;
    });
    if (active) {
      this.activeStep._cancelled = true;
      this._stepControl?.abort(reason);
    }
    if (!this.pending.length && (active || !this.activeStep)) this.requestCancel(reason);
    else if (active) this.paused = false;
    return true;
  }

  requestCancel(reason) {
    if (!this.running && !this.pending.length && !this.paused) return;
    this._cancelFlag = true;
    this.paused = false;
    this._dropPending('CANCELLED');
    this._controller?.abort(reason);
    this._notifyWaiters('cancelled');
  }

  // A step that expands into more work must finish it before its sibling.
  // Keep interpolation local and retain the outer job's cancellation and pause.
  async _children(steps, completion) {
    const runtime = runtimeFor(this.agent);
    if (runtime.current.depth >= 12) throw new AgentError(CODES.INVALID_ARGS, 'Nested task depth exceeded');
    const child = new ActionQueue(this.agent);
    const jobId = this.running ? this.jobId : newId('child');
    const batchId = newId('batch');
    const signal = runtime.signal;
    let outcome = { ok: true };
    try {
      for (const step of steps) {
        while (this.running && this.paused && !signal.aborted) await sleep(100);
        requireActive(signal);
        if (this.stopOnDanger && !['inventory','state','stop'].includes(step.tool)) {
          const state = await this.agent.dispatch('state', {});
          const danger = evaluateDanger(state || {}, { dangerHealth: this.dangerHealth });
          if (danger) throw new AgentError(CODES.ACTION_FAILED, danger.message, { reason: danger.reason });
        }
        outcome = await child._executeSingleStep(step);
        if (!outcome.ok) break;
      }
      requireActive(signal);
      const error = await completion?.verify(outcome, jobId, () => signal.aborted);
      requireActive(signal);
      if (error) outcome = { ok: false, error };
    } catch (error) {
      completion?.onDrop(signal.aborted ? 'CANCELLED' : 'QUEUE_HALTED', jobId);
      throw error;
    }
    return { ok: outcome.ok, state: outcome.ok ? 'completed' : 'failed', running: false,
      jobId, batchId, error: outcome.error, completedSteps: steps.map(s => child._summarizeStep(s)) };
  }

  waitForChange(ms) {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this._waiters.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      this._waiters.add(done);
    });
  }

  _executeSingleStep(step) { return executeStep(this, step); }

  _state() {
    if (!this.jobId) return 'idle';
    if (this._cancelFlag) return 'cancelled';
    if (this.paused) return 'paused';
    if (this.running) return 'running';
    return this.failure ? 'failed' : this.partial ? 'partial' : 'completed';
  }

  // An obtain request owns a batch, not the entire hot-editable queue.
  // Keep a bounded terminal receipt for its goal supervisor even if another
  // job has already started or more steps were appended to the same job.
  batchResult(id) {
    return this._batchResults.get(id) || null;
  }

  _endBatch(batch, state, error = null) {
    if (!batch || batch.ended) return;
    batch.ended = true;
    this._batchResults.set(batch.id, { state, error });
    this._notifyWaiters('batch');
    if (this._batchResults.size > 100) this._batchResults.delete(this._batchResults.keys().next().value);
    if (state === 'cancelled' || state === 'blocked') batch.onDrop(error.reason, this.jobId);
  }

  _dropPending(reason) {
    for (const step of this.pending) {
      const batch = this._batches.get(step.stepId);
      this._batches.delete(step.stepId);
      this._endBatch(batch, reason === 'QUEUE_HALTED' ? 'blocked' : 'cancelled', { reason });
    }
    this.pending = [];
  }

  async _settleStep(step, outcome) {
    const batch = this._batches.get(step.stepId);
    if (!batch || batch.ended) return;
    if (this._cancelFlag) {
      this._endBatch(batch, 'cancelled', { reason: 'CANCELLED' });
      return;
    }
    batch.remaining--;
    if (batch.remaining && outcome.ok) {
      this._batches.delete(step.stepId);
      return;
    }
    const failure = await batch.verify(outcome, this.jobId, () => this._cancelFlag || step._cancelled);
    this._batches.delete(step.stepId);
    if (this._cancelFlag || step._cancelled) return this._endBatch(batch, 'cancelled', { reason: 'CANCELLED' });
    if (failure && outcome.ok) {
      outcome.ok = false;
      step.status = 'failed';
      step.error = outcome.error = failure;
    }
    this._endBatch(batch, outcome.ok ? 'completed' : 'failed', outcome.error);
  }

  _ensureLoop() {
    if (this.running) return;
    if (!this.pending.length) return;
    if (!this.jobId) this.jobId = newId('queue');
    this.running = true;
    this.partial = false;
    this._controller = new AbortController();
    this.failure = null;
    this._cancelFlag = false;
    this.agent.idle?.notifyBusy?.({ preempt: true });

    const job = this.agent.memoryHub?.learning?.begin(scopeFromAgent(this.agent), 'queue', 'steps', 'sequential',
      { taskId: this.jobId, backend: this.agent.backend?.name });
    let passed = 0;
    let failed = 0;
    this._loopPromise = runtimeFor(this.agent).context.exit(async () => {
      try {
        while (this.pending.length > 0 && !this._cancelFlag) {
          while (this.paused && !this._cancelFlag) {
            await sleep(250);
          }
          if (this._cancelFlag) break;

          // Pre-step safety check
          if (this.stopOnDanger && !['inventory','state','stop'].includes(this.pending[0]?.tool)) {
            try {
              const st = await this.agent.dispatch('state', {});
              if (this._cancelFlag || this.paused) continue;
              const danger = evaluateDanger(st || {}, { dangerHealth: this.dangerHealth });
              if (danger) {
                this.paused = true;
                this._addEvent('queue_paused', danger.message, { reason: danger.reason, health: st?.health, dead: !!st?.dead });
                this._notifyWaiters('paused');
                continue;
              }
            } catch {
              /* best effort */
            }
          }

          if (this._cancelFlag || this.paused) continue;
          const step = this.pending.shift();
          if (!step) break;
          this.activeStep = step;
          this._addEvent('step_start', `Starting ${step.label || step.tool || step.kind}`, { stepId: step.stepId, id: step.id, tool: step.tool });

          const learning = this.agent.memoryHub?.learning;
          this._stepControl = new AbortController();
          const signal = AbortSignal.any([this._controller.signal, this._stepControl.signal]);
          const execute = () => runtimeFor(this.agent).within({ signal, owner: null, goalId: step._goalId },
            () => this._executeSingleStep(step));
          const outcome = learning
            ? await learning.within({ jobId: this.jobId, stepId: step.stepId, goalId: step._goalId }, execute)
            : await execute();
          if (!step._cancelled) await this._settleStep(step, outcome);
          if (step._cancelled) {
            this._endBatch(this._batches.get(step.stepId), 'cancelled', { reason: 'CANCELLED' });
            this._batches.delete(step.stepId);
            this.activeStep = null;
            this._notifyWaiters('step');
            continue;
          }
          if (outcome.ok && !outcome.skipped) passed++;
          if (!outcome.ok) { failed++; this.partial = true; }
          this.activeStep = null;
          this.completed.push(step);
          if (this.completed.length > 50) this.completed.splice(0, this.completed.length - 50);

          this._addEvent(outcome.ok ? 'step_done' : 'step_failed', `${step.label || step.tool || step.kind} -> ${step.status}`, {
            stepId: step.stepId,
            id: step.id,
            status: step.status,
            elapsedMs: step.elapsedMs,
            ...(outcome.error ? { error: outcome.error } : {}),
          });
          this._notifyWaiters('step');

          if (!outcome.ok && !this._cancelFlag) {
            if (step.onError === 'pause') {
              this.paused = true;
              this._addEvent('queue_paused', `Queue paused on failed step "${step.id}"`, { error: outcome.error });
              this._notifyWaiters('paused');
            } else if (step.onError !== 'continue') {
              this.failure = outcome.error;
              this._addEvent('queue_halted', `Queue halted on failed step "${step.id}" (${this.pending.length} pending cleared)`, { error: outcome.error });
              this._dropPending('QUEUE_HALTED');
              break;
            }
          }
        }
      } catch (e) {
        const err = toAgentError(e);
        this.failure = { code: err.code, message: err.message };
        this._dropPending('QUEUE_HALTED');
        this._addEvent('queue_halted', err.message, { error: this.failure });
      } finally {
        this.running = false;
        this.activeStep = null;
        for (const batch of new Set(this._batches.values())) {
          this._endBatch(batch, this._cancelFlag ? 'cancelled' : 'blocked', { reason: this._cancelFlag ? 'CANCELLED' : 'QUEUE_HALTED' });
        }
        this._batches.clear();
        const endState = this._state();
        job?.finish(endState === 'completed' && failed ? 'partial' : endState, {
          steps: passed + failed, achieved: passed, taskId: this.jobId, scored: false,
          reason: this.failure ? failureReason(this.failure) : undefined,
        });
        this._addEvent('queue_idle', `Queue ${this._state()}`, { state: this._state() });
        this._notifyWaiters('idle');
        this.agent.idle?.notifyIdle?.();
      }
    });
  }

  async _waitFor(waitMs, until = 'idle') {
    const ms = clampInt(waitMs, 0, 1800000, 0);
    if (ms <= 0) return;
    if (!this.running || this.paused) return;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._waiters.delete(onEvt);
        resolve();
      };
      const onEvt = (kind) => {
        if (kind === 'idle' || kind === 'paused' || (until === 'next_step' && kind === 'step')) done();
      };
      const timer = setTimeout(done, ms);
      this._waiters.add(onEvt);
    });
  }

  async handle(args = {}, completion = null) {
    const action = String(args.action || 'status').toLowerCase();
    if (this.running && this._cancelFlag && ['enqueue', 'append', 'prepend', 'insert', 'replace_pending'].includes(action)) {
      throw new AgentError(CODES.CANCELLED, 'The previous queue is still stopping. Wait for running=false before adding more steps.');
    }
    const runtime = runtimeFor(this.agent);
    const submitting = ['enqueue', 'append', 'prepend', 'insert', 'replace_pending'].includes(action);
    if (submitting) requireActive(runtime.signal);
    if (submitting && !this.running && !this.pending.length && !runtime.current?.stepId) {
      this.completed = [];
      if (args.resetContext !== false) this.ctx = { prev: null, steps: {} };
      this.stopOnDanger = args.stopOnDanger !== false;
      this.dangerHealth = clampInt(args.dangerHealth, 1, 18, DANGER_HEALTH);
      this.paused = false;
    }

    if (action === 'status') {
      let liveNav = null;
      if (this.activeStep && ['goto', 'mine', 'follow', 'nav_action'].includes(this.activeStep.tool)) {
        liveNav = await this.agent.dispatch('path', { probe: false }).catch(() => null);
      }
      return {
        ok: true,
        action: 'status',
        jobId: this.jobId,
        state: this._state(),
        ...(this.failure ? { error: this.failure } : {}),
        running: this.running,
        paused: this.paused,
        activeStep: this._summarizeStep(this.activeStep),
        liveNav: liveNav ? { active: liveNav.active, task: liveNav.task?.progress || null } : null,
        pendingCount: this.pending.length,
        pendingSteps: this.pending.map((s) => this._summarizeStep(s)),
        completedCount: this.completed.length,
        completedSteps: this.completed.slice(-15).map((s) => this._summarizeStep(s)),
        contextKeys: Object.keys(this.ctx.steps),
        recentEvents: this.events.slice(-15),
      };
    }

    if (action === 'enqueue' || action === 'append') {
      const steps = Array.isArray(args.steps) ? args.steps : args.step ? [args.step] : [];
      if (!steps.length) throw new AgentError(CODES.INVALID_ARGS, 'enqueue/append requires steps[] (or step)');
      const normalized = steps.map((s, i) => this._normalizeStep(s, i));
      if (runtime.current?.stepId) return this._children(normalized, completion);
      if (!this.running && !this.pending.length) {
        this.jobId = newId('queue');
        this.paused = false;
      }
      const owner = this.agent.memoryHub?.learning?.owner;
      const goalId = owner?.goalId || runtime.current?.goalId;
      if (goalId) for (const step of normalized) step._goalId = goalId;
      const batchId = completion ? newId('batch') : null;
      if (completion) {
        const batch = { ...completion, id: batchId, remaining: normalized.length, ended: false };
        for (const step of normalized) this._batches.set(step.stepId, batch);
      }
      const jobId = this.jobId;
      this.pending.push(...normalized);
      this._addEvent('queue_enqueued', `Enqueued ${normalized.length} step(s)`, { count: normalized.length, ids: normalized.map((s) => s.id) });
      this._ensureLoop();
      if (args.waitMs > 0) await this._waitFor(args.waitMs, args.until || 'idle');
      const receipt = batchId && this.batchResult(batchId);
      const state = receipt?.state || this._state();
      const error = receipt ? receipt.error : this.failure;
      return {
        ok: !error && !['cancelled', 'failed', 'blocked', 'partial'].includes(state),
        action, jobId, state,
        ...(batchId && { batchId }),
        ...(error && { error }),
        running: !receipt && this.running,
        enqueuedCount: normalized.length,
        activeStep: this._summarizeStep(this.activeStep),
        pendingCount: this.pending.length,
        pendingSteps: this.pending.map((s) => this._summarizeStep(s)),
        completedSteps: this.completed.slice(-10).map((s) => this._summarizeStep(s)),
      };
    }

    if (action === 'prepend' || action === 'insert') {
      const steps = Array.isArray(args.steps) ? args.steps : args.step ? [args.step] : [];
      if (!steps.length) throw new AgentError(CODES.INVALID_ARGS, 'prepend/insert requires steps[] (or step)');
      const normalized = steps.map((s, i) => this._normalizeStep(s, i));
      if (!this.running && !this.pending.length) this.jobId = newId('queue');
      const idx = action === 'prepend' ? 0 : clampInt(args.index, 0, this.pending.length, 0);
      this.pending.splice(idx, 0, ...normalized);
      this._addEvent('queue_inserted', `Inserted ${normalized.length} step(s) at index ${idx}`);
      this._ensureLoop();
      return {
        ok: true,
        action,
        jobId: this.jobId,
        running: this.running,
        activeStep: this._summarizeStep(this.activeStep),
        pendingCount: this.pending.length,
        pendingSteps: this.pending.map((s) => this._summarizeStep(s)),
      };
    }

    if (action === 'replace_pending') {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const normalized = steps.map((s, i) => this._normalizeStep(s, i));
      const dropped = this.pending.length;
      if (!this.running && normalized.length) this.jobId = newId('queue');
      this._dropPending('QUEUE_REPLACED');
      this.pending = normalized;
      this._addEvent('queue_replaced', `Replaced ${dropped} pending step(s) with ${normalized.length} new step(s) while active step keeps running`);
      if (normalized.length) this._ensureLoop();
      return {
        ok: true,
        action: 'replace_pending',
        jobId: this.jobId,
        running: this.running,
        replacedCount: dropped,
        activeStep: this._summarizeStep(this.activeStep),
        pendingCount: this.pending.length,
        pendingSteps: this.pending.map((s) => this._summarizeStep(s)),
      };
    }

    if (action === 'pause') {
      this.paused = true;
      await this.agent.dispatch('nav_action', { action: 'pause' }).catch(() => {});
      this._addEvent('queue_paused', 'Queue paused by caller');
      return { ok: true, action: 'pause', paused: true, running: this.running, activeStep: this._summarizeStep(this.activeStep), pendingCount: this.pending.length };
    }

    if (action === 'resume') {
      this.paused = false;
      await this.agent.dispatch('nav_action', { action: 'resume' }).catch(() => {});
      this._addEvent('queue_resumed', 'Queue resumed by caller');
      if (this.pending.length && !this.running) this._ensureLoop();
      return { ok: true, action: 'resume', paused: false, running: this.running, activeStep: this._summarizeStep(this.activeStep), pendingCount: this.pending.length };
    }

    if (action === 'cancel' || action === 'clear') {
      const pendingDropped = this.pending.length;
      this._dropPending('CANCELLED');
      if (args.pendingOnly === true) {
        this._addEvent('queue_cleared_pending', `Cleared ${pendingDropped} pending step(s); active step continues`);
        return { ok: true, action, pendingOnly: true, pendingDropped, activeStep: this._summarizeStep(this.activeStep) };
      }
      const reason = args.reason || 'Queue cancelled';
      this.requestCancel(reason);
      if (this.activeStep && !this.agent.backend?.taskRuntime) {
        await runtime.within({ navigationOnly: true }, () =>
          this.agent.dispatch('stop', { cancelReason: reason })).catch(() => {});
      }
      await this._waitFor(2000, 'idle');
      return { ok: true, action, cancelled: true, pendingDropped, running: this.running };
    }

    if (action === 'wait') {
      const waitMs = clampInt(args.waitMs ?? args.timeoutMs, 100, 1800000, 15000);
      await this._waitFor(waitMs, args.until || 'idle');
      return await this.handle({ action: 'status' });
    }

    throw new AgentError(CODES.INVALID_ARGS, `Unknown queue action "${args.action}". Supported: enqueue, append, prepend, insert, replace_pending, status, pause, resume, cancel, clear, wait`);
  }
}
