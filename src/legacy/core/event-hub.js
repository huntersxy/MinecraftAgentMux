/**
 * Unified real-time game Event Hub (`EventHub`).
 *
 * Captures live events across both Mineflayer and HeadlessMC backends:
 *   chat, death, respawn, health_low, connected, disconnected,
 *   step_start, step_done, step_failed, queue_paused, queue_idle,
 *   task_completed, task_failed, task_cancelled, idle_action
 *
 * Supports:
 *  - instant cursor-based polling (`poll`)
 *  - long-polling until a matching chat/game event arrives (`wait`)
 *  - Server-Sent Events (SSE) listeners for `/api/events/stream`
 *  - optional HTTP webhook callbacks for instant external AI wakeups (e.g. Orca)
 */
import { randomUUID } from 'node:crypto';
import { clampInt } from './util.js';

export class EventHub {
  constructor({ limit = 500, logger = null } = {}) {
    this.limit = limit;
    this.logger = logger;
    this.nextId = 1;
    this.buffer = [];
    this._waiters = new Set();
    this._listeners = new Set();
    this._sseListeners = new Set();
    this._webhooks = new Map();
  }

  emitEvent(type, data = {}) {
    const event = {
      id: this.nextId++,
      at: new Date().toISOString(),
      type: String(type || 'info'),
      data: data && typeof data === 'object' ? data : { value: data },
    };
    this.buffer.push(event);
    if (this.buffer.length > this.limit) {
      this.buffer.splice(0, this.buffer.length - this.limit);
    }
    for (const fn of [...this._listeners]) {
      try {
        fn(event);
      } catch {
        /* ignore */
      }
    }
    for (const w of [...this._waiters]) {
      try {
        w(event);
      } catch {
        /* ignore */
      }
    }
    for (const fn of [...this._sseListeners]) {
      try {
        fn(event);
      } catch {
        /* ignore */
      }
    }
    for (const wh of this._webhooks.values()) {
      if (wh.types && !wh.types.has(event.type)) continue;
      this._postWebhook(wh, event);
    }
    return event;
  }

  _postWebhook(wh, event) {
    fetch(wh.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(4000),
    }).catch((e) => {
      this.logger?.debug?.(`webhook ${wh.id} failed: ${e.message}`);
    });
  }

  _matches(ev, { sinceId = 0, types = null, filter = null } = {}) {
    if (ev.id <= sinceId) return false;
    if (types && types.length && !types.includes(ev.type)) return false;
    if (filter) {
      let re;
      try {
        re = new RegExp(filter, 'i');
      } catch {
        re = null;
      }
      const hay = `${ev.type} ${ev.data?.text || ''} ${ev.data?.sender || ''} ${ev.data?.message || ''}`;
      if (re ? !re.test(hay) : !hay.toLowerCase().includes(String(filter).toLowerCase())) return false;
    }
    return true;
  }

  poll({ sinceId = 0, types = null, filter = null, limit = 50 } = {}) {
    const sid = Number.isFinite(Number(sinceId)) ? Number(sinceId) : 0;
    const lim = clampInt(limit, 1, 200, 50);
    const typeList = Array.isArray(types) ? types.map(String) : types ? [String(types)] : null;
    const matched = this.buffer.filter((ev) => this._matches(ev, { sinceId: sid, types: typeList, filter }));
    const slice = matched.slice(-lim);
    const latestId = this.buffer.length ? this.buffer[this.buffer.length - 1].id : sid;
    return {
      ok: true,
      sinceId: sid,
      lastId: latestId,
      count: slice.length,
      events: slice,
    };
  }

  async wait({ sinceId = null, types = null, filter = null, timeoutMs = 30000 } = {}) {
    const sid = sinceId !== null && sinceId !== undefined
      ? Number(sinceId)
      : (this.buffer.length ? this.buffer[this.buffer.length - 1].id : 0);
    const typeList = Array.isArray(types) ? types.map(String) : types ? [String(types)] : null;
    const immediate = this.poll({ sinceId: sid, types: typeList, filter, limit: 50 });
    if (immediate.count > 0) {
      return { ...immediate, timedOut: false };
    }
    const ms = clampInt(timeoutMs, 100, 120000, 30000);
    return await new Promise((resolve) => {
      let settled = false;
      const done = (ev, timedOut) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._waiters.delete(onEv);
        const latestId = this.buffer.length ? this.buffer[this.buffer.length - 1].id : sid;
        resolve({
          ok: true,
          sinceId: sid,
          lastId: latestId,
          timedOut,
          count: ev ? 1 : 0,
          events: ev ? [ev] : [],
        });
      };
      const onEv = (ev) => {
        if (this._matches(ev, { sinceId: sid, types: typeList, filter })) done(ev, false);
      };
      const timer = setTimeout(() => done(null, true), ms);
      this._waiters.add(onEv);
    });
  }

  subscribeWebhook({ url, types = null, id = null } = {}) {
    if (!url || !/^https?:\/\//i.test(String(url))) {
      throw new Error('webhook url must start with http:// or https://');
    }
    const wid = id ? String(id) : `wh-${randomUUID().slice(0, 8)}`;
    const typeSet = Array.isArray(types) && types.length ? new Set(types.map(String)) : null;
    this._webhooks.set(wid, { id: wid, url: String(url), types: typeSet, createdAt: new Date().toISOString() });
    return { ok: true, id: wid, url: String(url), types: typeSet ? [...typeSet] : null };
  }

  unsubscribeWebhook({ id } = {}) {
    const existed = this._webhooks.delete(String(id || ''));
    return { ok: existed, id: String(id || ''), removed: existed };
  }

  listWebhooks() {
    return {
      ok: true,
      webhooks: [...this._webhooks.values()].map((w) => ({ id: w.id, url: w.url, types: w.types ? [...w.types] : null, createdAt: w.createdAt })),
    };
  }

  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  unsubscribe(fn) {
    this._listeners.delete(fn);
  }

  addSseListener(fn) {
    this._sseListeners.add(fn);
  }

  removeSseListener(fn) {
    this._sseListeners.delete(fn);
  }

  handle(args = {}) {
    const action = String(args.action || 'poll').toLowerCase();
    if (action === 'poll') return this.poll(args);
    if (action === 'wait') return this.wait(args);
    if (action === 'subscribe_webhook') return this.subscribeWebhook(args);
    if (action === 'unsubscribe_webhook') return this.unsubscribeWebhook(args);
    if (action === 'list_webhooks') return this.listWebhooks();
    throw new Error(`Unknown events action "${args.action}". Supported: poll, wait, subscribe_webhook, unsubscribe_webhook, list_webhooks`);
  }
}
