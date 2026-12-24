/**
 * Shared task bookkeeping for the high-level navigation tools
 * (mc_goto / mc_mine / mc_follow / mc_stop / mc_path) in both backends.
 *
 * A task is a plain JSON-friendly object with:
 *   taskId, type, state (running|completed|failed|cancelled), startedAt,
 *   finishedAt, elapsedMs, args, goal, progress, result, error, events[]
 * Non-serialisable bookkeeping (waiters, abort resolvers, mutable refs) lives
 * in separate properties prefixed with "_" and is stripped by serializeTask().
 */
import { randomUUID } from 'node:crypto';

export const TASK_STATES = Object.freeze(['running', 'completed', 'failed', 'cancelled']);

export function newTaskId(prefix = 'nav') {
  return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

export function serializeTask(task) {
  if (!task) return null;
  const out = {};
  for (const [k, v] of Object.entries(task)) {
    if (k.startsWith('_')) continue;
    if (k === 'waiters') continue;
    out[k] = v;
  }
  if (task.startedAt) out.elapsedMs = (task.finishedAt ? Date.parse(task.finishedAt) : Date.now()) - Date.parse(task.startedAt);
  return out;
}

export class NavTaskStore {
  constructor({ historyLimit = 20, eventLimit = 60, onFinish = null } = {}) {
    this.active = null;
    this.history = [];
    this.historyLimit = historyLimit;
    this.eventLimit = eventLimit;
    this.onFinish = typeof onFinish === 'function' ? onFinish : null;
  }

  create({ type, args = {}, goal = null, extra = {} }) {
    const task = {
      taskId: newTaskId(type),
      type,
      state: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      elapsedMs: 0,
      args,
      goal,
      progress: {},
      result: null,
      error: null,
      events: [],
      ...extra,
      _waiters: new Set(),
      _abortResolvers: new Set(),
      _createdAt: Date.now(),
    };
    return task;
  }

  addEvent(task, type, message, data) {
    const entry = { at: new Date().toISOString(), type, message };
    if (data !== undefined) entry.data = data;
    task.events.push(entry);
    if (task.events.length > this.eventLimit) task.events.splice(0, task.events.length - this.eventLimit);
    return entry;
  }

  activate(task) {
    this.active = task;
    return task;
  }

  finish(task, state, { result = null, error = null } = {}) {
    if (!task || task.state !== 'running') return task;
    task.state = state;
    task.finishedAt = new Date().toISOString();
    task.elapsedMs = Date.parse(task.finishedAt) - Date.parse(task.startedAt);
    if (result !== null) task.result = result;
    if (error !== null) task.error = error;
    if (this.active === task) this.active = null;
    this.history.push(task);
    if (this.history.length > this.historyLimit) this.history.splice(0, this.history.length - this.historyLimit);
    for (const w of [...task._waiters]) {
      try {
        w(serializeTask(task));
      } catch {
        /* ignore */
      }
    }
    task._waiters.clear();
    if (this.onFinish) {
      try {
        this.onFinish(serializeTask(task));
      } catch {
        /* lifecycle listeners must never break task completion */
      }
    }
    return task;
  }

  find(taskId) {
    if (!taskId) return this.active;
    if (this.active?.taskId === taskId) return this.active;
    return this.history.find((t) => t.taskId === taskId) || null;
  }

  recent(limit = 10) {
    return this.history.slice(-limit).map((t) => serializeTask(t));
  }

  snapshot(task) {
    return serializeTask(task);
  }

  /** Wait up to waitMs for a running task to finish; resolve with a serialized snapshot. */
  waitFor(task, waitMs) {
    if (!task) return Promise.resolve(null);
    if (task.state !== 'running') return Promise.resolve(serializeTask(task));
    const timeout = Math.max(0, Number(waitMs ?? 0));
    if (!Number.isFinite(timeout) || timeout <= 0) return Promise.resolve(serializeTask(task));
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        task._waiters.delete(done);
        resolve(serializeTask(task));
      };
      const timer = setTimeout(done, timeout);
      task._waiters.add(done);
    });
  }
}
