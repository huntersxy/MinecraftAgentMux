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
import { interpolateArgs, evaluateCondition, SEQUENCE_ALLOWED_TOOLS, normalizeToolName } from './pipeline.js';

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
    this.dangerHealth = 6;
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

  async _executeSingleStep(step) {
    if (step.when && !evaluateCondition(step.when, this.ctx)) {
      step.status = 'skipped';
      step.elapsedMs = 0;
      const entry = { id: step.id, ok: true, skipped: true };
      this.ctx.steps[step.id] = entry;
      return { ok: true, skipped: true, result: entry };
    }

    const t0 = Date.now();
    step.status = 'running';
    step.startedAt = new Date().toISOString();

    if (step.kind === 'parallel') {
      const settled = await Promise.all(
        step.parallel.map(async (sub) => {
          const r = await this._executeSingleStep(sub);
          return { id: sub.id, tool: sub.tool, ...r };
        }),
      );
      step.elapsedMs = Date.now() - t0;
      step.finishedAt = new Date().toISOString();
      const allOk = settled.every((r) => r.ok);
      step.status = allOk ? 'completed' : 'failed';
      const resultObj = { ok: allOk, parallel: settled };
      this.ctx.steps[step.id] = resultObj;
      this.ctx.prev = resultObj;
      return { ok: allOk, result: resultObj, error: allOk ? null : settled.find((r) => !r.ok)?.error || { code: CODES.ACTION_FAILED, message: 'One or more parallel sub-steps failed' } };
    }

    // Launch lookahead steps concurrently while the main physical step executes!
    let lookaheadPromise = null;
    if (step.lookahead?.length) {
      lookaheadPromise = Promise.all(
        step.lookahead.map(async (la) => {
          try {
            const laArgs = interpolateArgs(la.args, this.ctx);
            const laRes = await this.agent.dispatch(la.tool, laArgs);
            this.ctx.steps[la.id] = laRes;
            return { id: la.id, tool: la.tool, ok: laRes?.ok !== false, result: laRes };
          } catch (e) {
            const ae = toAgentError(e);
            const errObj = { id: la.id, tool: la.tool, ok: false, error: { code: ae.code, message: ae.message } };
            this.ctx.steps[la.id] = errObj;
            return errObj;
          }
        }),
      );
    }

    let resolvedArgs = interpolateArgs(step.args, this.ctx);
    // Queue steps are sequential completion barriers. Never let an inherited
    // `waitMs: 0` turn a navigation step into fire-and-forget: the queue would
    // mark it done while the bot is still walking/mining and start the next
    // crafting/placement step too early.
    if (['goto', 'mine', 'follow', 'nav_action'].includes(step.tool)) {
      const timeoutMs = clampInt(resolvedArgs.timeoutMs, 1000, 1800000, 120000);
      resolvedArgs = { ...resolvedArgs, waitMs: timeoutMs };
    }
    let attempt = 0;
    let lastErr = null;
    let stepResult = null;
    let ok = false;

    while (attempt <= step.retries && !this._cancelFlag) {
      attempt++;
      try {
        stepResult = await this.agent.dispatch(step.tool, resolvedArgs);
        if (stepResult && stepResult.ok === false) {
          lastErr = stepResult.error || { code: CODES.ACTION_FAILED, message: stepResult.message || `Step "${step.id}" returned ok=false` };
        } else {
          ok = true;
          lastErr = null;
          break;
        }
      } catch (e) {
        const ae = toAgentError(e);
        lastErr = { code: ae.code, message: ae.message, ...(ae.details ? { details: ae.details } : {}) };
      }
      if (attempt <= step.retries && !this._cancelFlag) await sleep(350);
    }

    let lookaheadResults = null;
    if (lookaheadPromise) {
      lookaheadResults = await lookaheadPromise.catch(() => null);
    }

    step.elapsedMs = Date.now() - t0;
    step.finishedAt = new Date().toISOString();
    step.status = this._cancelFlag ? 'cancelled' : ok ? 'completed' : 'failed';
    step.error = lastErr;
    step.result = stepResult;
    step.resultSummary = this._compactResult(stepResult);
    if (lookaheadResults) step.lookaheadResults = lookaheadResults;

    this.ctx.steps[step.id] = stepResult ?? { ok, error: lastErr };
    this.ctx.prev = stepResult ?? { ok, error: lastErr };
    return { ok, result: stepResult, error: lastErr };
  }

  _state() {
    if (!this.jobId) return 'idle';
    if (this._cancelFlag) return 'cancelled';
    if (this.paused) return 'paused';
    if (this.running) return 'running';
    return this.failure ? 'failed' : 'completed';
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
    const failure = await batch.verify(outcome, this.jobId, () => this._cancelFlag);
    this._batches.delete(step.stepId);
    if (this._cancelFlag) return this._endBatch(batch, 'cancelled', { reason: 'CANCELLED' });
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
    this.failure = null;
    this._cancelFlag = false;
    this.agent.idle?.notifyBusy?.({ preempt: true });

    const job = this.agent.memoryHub?.learning?.begin(scopeFromAgent(this.agent), 'queue', 'steps', 'sequential',
      { taskId: this.jobId, backend: this.agent.backend?.name });
    let passed = 0;
    let failed = 0;
    this._loopPromise = (async () => {
      try {
        while (this.pending.length > 0 && !this._cancelFlag) {
          while (this.paused && !this._cancelFlag) {
            await sleep(250);
          }
          if (this._cancelFlag) break;

          // Pre-step safety check
          if (this.stopOnDanger) {
            try {
              const st = await this.agent.dispatch('state', {});
              if (this._cancelFlag || this.paused) continue;
              if (st?.dead || (typeof st?.health === 'number' && st.health <= this.dangerHealth)) {
                this.paused = true;
                this._addEvent('queue_paused', `Queue paused due to ${st?.dead ? 'death' : `low health (${st.health})`}`, { health: st?.health, dead: !!st?.dead });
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
          const execute = () => this._executeSingleStep(step);
          const outcome = learning
            ? await learning.within({ jobId: this.jobId, stepId: step.stepId, goalId: step._goalId }, execute)
            : await execute();
          await this._settleStep(step, outcome);
          if (outcome.ok && !outcome.skipped) passed++;
          if (!outcome.ok) failed++;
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
    })();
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
    if (args.stopOnDanger !== undefined) this.stopOnDanger = Boolean(args.stopOnDanger);
    if (args.dangerHealth !== undefined) this.dangerHealth = clampInt(args.dangerHealth, 1, 18, 6);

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
      if (!this.running && !this.pending.length) {
        this.jobId = newId('queue');
        if (args.resetContext !== false) this.ctx = { prev: null, steps: {} };
        this.paused = false;
      }
      const owner = this.agent.memoryHub?.learning?.owner;
      if (owner?.goalId) for (const step of normalized) step._goalId = owner.goalId;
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
        ok: !error && !['cancelled', 'failed', 'blocked'].includes(state),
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
      this._cancelFlag = true;
      this.paused = false;
      await this.agent.dispatch('stop', { cancelReason: args.reason || 'Queue cancelled' }).catch(() => {});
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
