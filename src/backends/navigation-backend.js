import { EventEmitter } from 'node:events';
import { UnifiedNavigator } from '../core/unified-navigator.js';
import { NAV_ENGINE } from '../core/nav-config.js';
import { truncate } from '../core/util.js';

function compactTaskResult(result) {
  if (!result || typeof result !== 'object') return null;
  const out = {};
  for (const key of ['ok', 'arrived', 'reason', 'requested', 'mined', 'remaining', 'following', 'endedBy']) {
    const value = result[key];
    if (value === undefined || value === null || typeof value === 'number' || typeof value === 'boolean') {
      if (value !== undefined) out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = truncate(value, 160);
    }
  }
  if (result.route?.workface) {
    out.workface = result.route.workface;
    out.targetMode = result.route.targetMode;
  }
  if (Array.isArray(result.found)) {
    out.found = result.found.slice(0, 5).map(({ name, x, y, z }) => ({ name, x, y, z }));
    out.scanCount = result.scans?.length || 0;
    if (result.heading) out.heading = result.heading;
    if (result.mode) out.mode = result.mode;
    if (Array.isArray(result.suggestedNextDirections)) out.suggestedNextDirections = result.suggestedNextDirections;
    const last = result.scans?.at(-1);
    if (last) {
      out.coverage = last.coverage;
      out.position = last.position;
    }
  }
  if (typeof result.message === 'string') out.message = truncate(result.message, 300);
  if (Array.isArray(result.mined)) out.mined = result.mined.length;
  if (result.collected && typeof result.collected === 'object' && !Array.isArray(result.collected)) {
    out.collected = Object.fromEntries(Object.entries(result.collected).slice(0, 12));
  }
  return Object.keys(out).length ? out : { ok: result.ok !== false };
}

function compactTaskError(error) {
  if (!error) return null;
  if (typeof error === 'string') return { message: truncate(error, 300) };
  const details = error.details && typeof error.details === 'object' ? error.details : null;
  const reason = error.reason || details?.reason || null;
  return {
    ...(error.code ? { code: String(error.code) } : {}),
    ...(reason ? { reason: String(reason) } : {}),
    message: truncate(String(error.message || details?.message || reason || 'Task failed'), 300),
  };
}

// The backend supplies world reads, controls and a connection guard.
// All seven public navigation operations share one session-local navigator.
export class NavigationBackend extends EventEmitter {
  _navigationSummary() {
    return {
      engine: NAV_ENGINE,
      activeTaskId: this.nav?.store?.active?.taskId ?? null,
      canDig: this.nav?.config?.allowBreak ?? null,
    };
  }

  _createNavigator() {
    return new UnifiedNavigator({
      backend: this,
      config: this.config,
      logger: this.logger,
      onTaskFinished: (task) => this._emitTaskLifecycle(task),
    });
  }

  _requireNav() {
    this._checkNavigationSession();
    this.nav ??= this._createNavigator();
    return this.nav;
  }

  /**
   * Publish a finished background navigation task on the backend's gameEvent
   * channel so Companion can wake the Worker. Synchronous (waitMs > 0) calls
   * return their result directly and need no lifecycle wakeup; idle-owned
   * tasks are filtered by Companion.
   */
  _emitTaskLifecycle(task) {
    if (!task || task.state === 'running') return;
    const args = task.args && typeof task.args === 'object' ? task.args : {};
    if (Number(args.waitMs) !== 0) return;
    const type = task.state === 'completed'
      ? 'task_completed'
      : task.state === 'failed'
        ? 'task_failed'
        : task.state === 'cancelled'
          ? 'task_cancelled'
          : null;
    if (!type) return;
    try {
      this.emit('gameEvent', {
        type,
        data: {
          taskId: task.taskId || null,
          taskType: task.type || null,
          state: task.state,
          waitMs: 0,
          elapsedMs: Number.isFinite(Number(task.elapsedMs)) ? Math.max(0, Math.round(Number(task.elapsedMs))) : null,
          ...(task.result !== undefined && task.result !== null ? { result: compactTaskResult(task.result) } : {}),
          ...(task.error ? { error: compactTaskError(task.error) } : {}),
        },
      });
    } catch {
      /* event transport must never affect task bookkeeping */
    }
  }

  async goto(args = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    return this._requireNav().goto(args);
  }

  async mine(args = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    return this._requireNav().mine(args);
  }

  async follow(args = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    return this._requireNav().follow(args);
  }

  async stop(args = {}) {
    return this._requireNav().stop(args);
  }

  async path(args = {}) {
    return this._requireNav().status(args);
  }

  async navConfig(args = {}) {
    const nav = this._requireNav();
    const keys = Object.keys(args || {}).filter((k) => args[k] !== undefined);
    if (!keys.length) return nav.getConfig();
    return nav.setConfig(args);
  }

  async navAction(args = {}) {
    return this._requireNav().navAction(args);
  }
}
