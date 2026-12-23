import { AgentError, CODES } from './errors.js';
import { NAV_ENGINE } from './nav-config.js';
import { NavTaskStore } from './nav-store.js';
import { clampInt } from './util.js';

function response(snapshot, waitMs) {
  const running = snapshot.state === 'running';
  return {
    ...snapshot.result, ...snapshot, engine: NAV_ENGINE,
    ok: running || snapshot.state === 'completed', running,
    waitedMs: Math.min(waitMs, snapshot.elapsedMs),
    ...(snapshot.error && snapshot.progress?.position && { lastObservedPosition: snapshot.progress.position }),
    ...(snapshot.error && { reason: snapshot.error.reason, message: snapshot.error.message }),
    // Keep the original A* coordinate list alongside the numeric task result.
    ...(snapshot.result?.minedBlocks && {
      mined: snapshot.result.minedBlocks.map(({ block, pos }) => ({ ...pos, block })),
    }),
  };
}

// A single owner per session. Claim synchronously, before any world reads.
// Waiting is a caller preference and never changes the worker's deadline.
export class NavigationTasks extends NavTaskStore {
  constructor(backend, onFinish) {
    super({ onFinish });
    this.backend = backend;
    this.closed = false;
  }

  lookup(taskId) {
    const task = this.find(taskId);
    if (taskId && !task) throw new AgentError(CODES.INVALID_ARGS, 'Unknown navigation taskId', { reason: 'TASK_NOT_FOUND', taskId });
    return task;
  }

  async run(type, args, work) {
    if (this.closed) throw new AgentError(CODES.NOT_CONNECTED, 'Navigation session closed');
    if (this.active) throw new AgentError(CODES.ACTION_FAILED, 'Navigation task already running', { taskId: this.active.taskId });
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, type === 'follow' ? 60000 : 180000);
    const waitMs = clampInt(args.waitMs, 0, 1800000, type === 'follow' ? Math.min(5000, timeoutMs) : timeoutMs);
    const task = this.activate(this.create({ type, args, extra: {
      moves: 0, replans: 0, failedMoves: 0, _blockedNodes: new Set(), _deadline: Date.now() + timeoutMs,
      _abort: new AbortController(),
    } }));
    if (type === 'follow') task.goal = { kind: type, target: args.target || args.player || args.username || args.type, entityId: args.entityId };
    task._episode = this.backend.taskLearning?.beginNavigation(this.backend._worldMemoryScope(), task, this.backend.name);
    this.addEvent(task, 'start', type);
    const signal = this.backend.taskRuntime?.signal;
    if (signal) {
      const cancel = () => {
        if (task.state === 'running') this.finish(task, 'cancelled', { error: {
          code: CODES.CANCELLED, reason: 'CANCELLED', message: String(signal.reason || 'Cancelled'),
        } });
      };
      if (signal.aborted) cancel();
      else {
        signal.addEventListener('abort', cancel, { once: true });
        task._unlink = () => signal.removeEventListener('abort', cancel);
      }
      if (task.state !== 'running') return response(await this.waitFor(task, 0), waitMs);
    }
    task._timer = setTimeout(() => {
      if (type === 'follow' && !args.once && task.progress.following) {
        this.finish(task, 'completed', { result: { ok: true, following: true, endedBy: 'timeout', reason: 'TIMEOUT' } });
      } else {
        this.finish(task, 'failed', { error: { code: CODES.TIMEOUT, reason: 'TIMEOUT', message: 'Navigation timed out' } });
      }
    }, timeoutMs);
    void this._execute(task, work);
    return response(await this.waitFor(task, waitMs), waitMs);
  }

  async _execute(task, work) {
    try {
      if (this.draining) await this.draining;
      if (task.state !== 'running') return;
      const result = await work(task);
      const error = result.ok === false ? {
        code: CODES.ACTION_FAILED, reason: result.reason || 'ACTION_FAILED', message: result.message || result.reason || 'Navigation failed',
      } : null;
      this.finish(task, error ? 'failed' : 'completed', { result, error });
    } catch (err) {
      this.finish(task, 'failed', { error: {
        code: err.code || CODES.ACTION_FAILED, reason: err.reason || err.details?.reason || err.code || 'INTERNAL_ERROR',
        message: err.message, details: err.details,
      } });
    }
  }

  finish(task, state, outcome = {}) {
    if (task?.state !== 'running') return task;
    task._unlink?.();
    clearTimeout(task._timer);
    task._abort?.abort();
    task._resume?.();
    this.addEvent(task, state, outcome.error?.message || state);
    // Do not send the next task's input until pending keys/dig are released.
    if (task._control) {
      const release = Promise.resolve().then(() => this.backend.releaseNavigationControls?.(task.taskId));
      task._release = Promise.allSettled([task._control, release]);
      this.draining = task._release;
    }
    if (outcome.error && task.progress.resumeState) {
      outcome.error.details = { ...outcome.error.details, resumeState: task.progress.resumeState };
    }
    this.backend.taskLearning?.finishNavigation(task, state, outcome.result, outcome.error);
    return super.finish(task, state, outcome);
  }

  pause(paused) {
    const task = this.active;
    if (task && paused !== !!task._paused) {
      if (paused) task._paused = new Promise((resolve) => { task._resume = resolve; });
      else {
        task._resume();
        task._paused = null;
      }
      this.addEvent(task, paused ? 'pause' : 'resume', 'Navigation ' + (paused ? 'paused' : 'resumed'));
    }
    return { ok: true, paused: !!task?._paused, taskId: task?.taskId ?? null };
  }

  async stop({ taskId, cancelReason = 'Navigation cancelled by mc_stop' } = {}) {
    const task = this.lookup(taskId);
    const stopped = task?.state === 'running';
    if (stopped) {
      this.finish(task, 'cancelled', { error: { code: CODES.CANCELLED, reason: 'CANCELLED', message: cancelReason } });
    } else if (!taskId) {
      await this.backend.releaseNavigationControls?.();
    }
    const released = await task?._release;
    return { ok: true, stopped, taskId: task?.taskId ?? null, state: task?.state || 'idle',
      engine: NAV_ENGINE, controlsReleased: !this.active && released?.[1]?.status !== 'rejected', cancelReason };
  }
}
