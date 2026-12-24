import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { AgentError, CODES } from './errors.js';

const runtimes = new WeakMap();
export function runtimeFor(agent) {
  if (!runtimes.has(agent)) runtimes.set(agent, new TaskRuntime(agent));
  return runtimes.get(agent);
}

const navigation = new Set(['goto', 'mine', 'follow', 'nav_action', 'waypoint']);
const controls = new Set(['pause', 'resume', 'cancel', 'stop', 'status']);
const resources = {
  move: ['movement'], look: ['view'], click: ['menu', 'inventory'],
  set_text: ['menu'], press_key: ['menu', 'hands'], inventory: ['inventory', 'hands', 'menu'],
  interact: ['hands', 'view', 'inventory', 'menu'],
};
const physical = ['movement', 'view', 'hands', 'inventory', 'menu'];

export function requireActive(signal) {
  if (signal?.aborted) throw new AgentError(CODES.CANCELLED, String(signal.reason || 'Cancelled'));
}

export function taskFailed(value) {
  return value?.ok === false || ['failed', 'cancelled', 'blocked', 'partial'].includes(value?.state);
}

// Cancellation belongs to an execution tree, not to the last script that ran.
// The shared session signal also reaches continuations that outlive the caller.
export class TaskRuntime {
  constructor(agent) {
    this.agent = agent;
    this.context = new AsyncLocalStorage();
    this.session = new AbortController();
    this.held = new Map();
    this.scripts = new Set();
  }

  get current() { return this.context.getStore(); }
  get signal() { return this.current?.signal || this.session.signal; }

  within(fields, execute) {
    const parent = this.current;
    const signal = fields.signal ? AbortSignal.any([this.signal, fields.signal]) : this.signal;
    requireActive(signal);
    return this.context.run({ ...parent, ...fields, signal }, execute);
  }

  async checkpoint() {
    const { signal, current } = this;
    requireActive(signal);
    const gate = this.agent.goals?.gates?.get(current?.goalId);
    if (gate) await gate.promise;
    requireActive(signal);
  }

  stop(reason) {
    const old = this.session;
    this.session = new AbortController();
    old.abort(reason);
    this.agent.luaAbort?.abort();
    for (const cancel of this.scripts) cancel(reason);
    this.agent.queue?.requestCancel?.(reason);
    this.agent.goals?.cancelActive?.(reason);
  }

  // Abort in-flight tool/script executions without cancelling long-lived
  // goals, queue ownership, or server-side Lua state. Used by survival
  // reflexes that need to take over physical control immediately.
  interrupt(reason = 'Interrupted') {
    const old = this.session;
    this.session = new AbortController();
    old.abort(reason);
    for (const cancel of [...this.scripts]) {
      try { cancel(reason); } catch { /* script already finished */ }
    }
  }

  // Keep navigation's resources reserved even when the caller only requested
  // an asynchronous receipt. A nested skill may reuse its own reservation.
  async action(tool, args, busy, execute) {
    if (tool === 'stop' || (tool === 'nav_action' && controls.has(args.action))) return execute();
    const signal = this.signal;
    requireActive(signal);
    if (!busy || ['script', 'sequence', 'custom_tool', 'queue', 'idle', 'obtain'].includes(tool)) {
      return this.within({}, execute);
    }
    const keys = resources[tool] || physical;
    const owner = this.current?.owner || Symbol(tool);
    const acquired = [];
    for (;;) {
      requireActive(signal);
      const conflicts = keys.map(k => this.held.get(k)).filter(lock => lock && lock.owner !== owner);
      if (!conflicts.length) break;
      const aborted = Promise.withResolvers();
      const cancel = () => aborted.resolve();
      signal.addEventListener('abort', cancel, { once: true });
      try { await Promise.race([...conflicts.map(lock => lock.done), aborted.promise]); }
      finally { signal.removeEventListener('abort', cancel); }
    }
    const { promise: done, resolve } = Promise.withResolvers();
    const lock = { owner, done, resolve };
    for (const key of keys) {
      if (!this.held.has(key)) {
        this.held.set(key, lock);
        acquired.push(key);
      }
    }
    const release = () => {
      for (const key of acquired) this.held.delete(key);
      lock.resolve();
    };
    let detached = false;
    try {
      const result = await this.within({ owner }, execute);
      const store = this.agent.backend?.nav?.store;
      const task = result?.taskId && store?.find?.(result.taskId);
      if (task?.state === 'running' && acquired.length) {
        const pending = store.waitFor(task, 1800000);
        detached = true;
        pending.then(release, release);
      }
      return result;
    } finally {
      if (!detached) release();
    }
  }

  async step(tool, args, stepId, fields = {}) {
    const signal = this.signal;
    const parent = this.current?.stepId;
    const learning = this.agent.memoryHub?.learning;
    const attemptId = randomUUID();
    const run = async () => {
      await this.checkpoint();
      const nav = navigation.has(tool) && !controls.has(args.action);
      const input = nav ? { ...args, waitMs: args.timeoutMs || 180000 } : args;
      let value = await this.agent.dispatch(tool, input);
      requireActive(signal);
      if (value?.state === 'running' && value.taskId) {
        const store = this.agent.backend?.nav?.store;
        const task = store?.find?.(value.taskId);
        const end = task && await store.waitFor(task, 1800000);
        requireActive(signal);
        if (end && end.state !== 'running') {
          value = { ...value, ...end.result, state: end.state, ok: end.state === 'completed', running: false, error: end.error };
        }
      }
      if (['accepted', 'queued', 'running', 'paused', 'verifying'].includes(value?.state)) {
        throw new AgentError(CODES.ACTION_FAILED, 'Step has no terminal receipt', { reason: 'RESULT_UNVERIFIED' });
      }
      return taskFailed(value) ? { ...value, ok: false } : value;
    };
    const ids = { stepId, parentTaskId: parent || learning?.owner?.jobId || learning?.owner?.goalId, attemptId };
    return this.within({ ...fields, stepId, depth: (this.current?.depth || 0) + 1 },
      () => learning ? learning.within(ids, run) : run());
  }
}
