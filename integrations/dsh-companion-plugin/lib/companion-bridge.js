/**
 * @mc-agent/companion-bridge
 *
 * Shared zero-dependency client SDK for MinecraftAgentMux Companion Mode
 * (dual-layer Chat + Worker). Any Harness plugin can reuse it to:
 *
 *   - subscribe to the role-isolated companion SSE streams
 *     (`/api/companion/stream?audience=chat|worker&format=prompt`) with its
 *     own `Last-Event-ID` / `since` cursor and exponential reconnect;
 *   - coalesce bursts (in-game chat on the Chat layer, owner directives on
 *     the Worker layer);
 *   - serialize turns independently per role so Chat and Worker never block
 *     each other;
 *   - write directives and control the runtime through the HTTP API
 *     (`/api/companion/*`).
 */
import { randomUUID } from 'node:crypto';

export const RECONNECT_DELAYS_MS = Object.freeze([1000, 2000, 5000, 15000, 30000]);
export const DEFAULT_CHAT_COALESCE_MS = 1500;
export const DEFAULT_WORKER_COALESCE_MS = 1000;
export const DEFAULT_TIMEOUT_MS = 10000;

export function normalizeBaseUrl(url) {
  const text = String(url || '').trim();
  if (!text) throw new Error('MinecraftAgentMux baseUrl is required');
  return text.replace(/\/+$/, '');
}

export function buildCompanionUrl(baseUrl, pathname, query = null) {
  const root = normalizeBaseUrl(baseUrl);
  const rel = String(pathname || '/').replace(/^\/+/, '');
  const url = new URL(rel, `${root}/`);
  if (query && typeof query === 'object') {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      if (Array.isArray(value)) {
        if (!value.length) continue;
        url.searchParams.set(key, value.join(','));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url;
}

export class CompanionBridgeError extends Error {
  constructor(message, { status = null, code = null, body = null, cause = undefined } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CompanionBridgeError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function combineSignals(signal, timeoutMs) {
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  if (!signal) return timeout;
  if (!timeout) return signal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout]);
  const controller = new AbortController();
  const abort = (source) => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  if (signal.aborted) abort(signal);
  else signal.addEventListener('abort', () => abort(signal), { once: true });
  timeout.addEventListener('abort', () => abort(timeout), { once: true });
  return controller.signal;
}

/**
 * Create a thin HTTP client for the MinecraftAgentMux companion protocol.
 * Every method returns the unwrapped `result` payload and throws a
 * `CompanionBridgeError` on transport or protocol failure.
 */
export function createCompanionHttpClient({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const root = normalizeBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');

  async function request(method, pathname, { query = null, body = undefined, signal = undefined, timeout = timeoutMs } = {}) {
    const url = buildCompanionUrl(root, pathname, query);
    const headers = { Accept: 'application/json' };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(body);
    }
    const requestSignal = combineSignals(signal, timeout);
    if (requestSignal) init.signal = requestSignal;

    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      throw new CompanionBridgeError(`MinecraftAgentMux request failed (${method} ${url.pathname}): ${error?.message || error}`, {
        code: 'NETWORK_ERROR',
        cause: error,
      });
    }

    const text = await response.text().catch(() => '');
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok || payload?.ok === false) {
      const detail = payload?.error?.message || payload?.message || text || `HTTP ${response.status}`;
      const message = detail.includes(`HTTP ${response.status}`)
        ? detail
        : `MinecraftAgentMux ${method} ${url.pathname} failed (HTTP ${response.status}): ${detail}`;
      throw new CompanionBridgeError(message, {
        status: response.status,
        code: payload?.error?.code || `HTTP_${response.status}`,
        body: payload,
      });
    }
    if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'result')) return payload.result;
    return payload;
  }

  return {
    baseUrl: root,
    request,
    async health() {
      return await request('GET', '/healthz');
    },
    async status() {
      return await request('GET', '/api/companion/status');
    },
    async brief({ wakeupLimit, includeAcked, audience } = {}) {
      return await request('GET', '/api/companion/brief', {
        query: {
          ...(wakeupLimit === undefined ? {} : { wakeupLimit }),
          ...(includeAcked === true ? { includeAcked: 'true' } : {}),
          ...(audience ? { audience } : {}),
        },
      });
    },
    async guide() {
      return await request('GET', '/api/companion/guide');
    },
    async configure(args = {}) {
      return await request('POST', '/api/companion/configure', { body: args });
    },
    async sendDirective({ text, mode = 'steer', urgency = 'normal', source = 'companion_bridge', metadata = undefined } = {}) {
      const body = { text, mode, urgency, source };
      if (metadata !== undefined) body.metadata = metadata;
      return await request('POST', '/api/companion/directives', { body });
    },
    async listDirectives({ sinceId = 0, pendingOnly = false, limit = 50 } = {}) {
      return await request('GET', '/api/companion/directives', {
        query: {
          sinceId,
          ...(pendingOnly ? { pendingOnly: 'true' } : {}),
          limit,
        },
      });
    },
    async ackDirective(args = {}) {
      return await request('POST', '/api/companion/directives/ack', { body: args });
    },
    async report(args = {}) {
      return await request('POST', '/api/companion/reports', { body: args });
    },
    async listReports({ sinceId = 0, limit = 20 } = {}) {
      return await request('GET', '/api/companion/reports', { query: { sinceId, limit } });
    },
    async listWakeups({ sinceId = 0, unackedOnly = false, minPriority = undefined, audience = undefined, kinds = undefined, limit = 50 } = {}) {
      return await request('GET', '/api/companion/wakeups', {
        query: {
          sinceId,
          ...(unackedOnly ? { unackedOnly: 'true' } : {}),
          ...(minPriority ? { minPriority } : {}),
          ...(audience ? { audience } : {}),
          ...(kinds ? { kinds } : {}),
          limit,
        },
      });
    },
    async ackWakeups({ upToId = undefined, ids = undefined, all = false } = {}) {
      const body = { ...(all ? { all: true } : {}) };
      if (upToId !== undefined && upToId !== null) body.upToId = upToId;
      if (Array.isArray(ids)) body.ids = ids;
      return await request('POST', '/api/companion/wakeups/ack', { body });
    },
    async dispatch(args = {}) {
      return await request('POST', '/api/companion/dispatch', { body: args });
    },
    async update(args = {}) {
      return await request('POST', '/api/companion/update', { body: args });
    },
    async subscribeWebhook(args = {}) {
      return await request('POST', '/api/companion/webhooks', { body: args });
    },
  };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createSseParser(onMessage) {
  let buffer = '';
  function parseBlock(block) {
    if (!block) return;
    const lines = block.split(/\r?\n/);
    let id = null;
    let event = null;
    const dataLines = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'id') id = value;
      else if (field === 'event') event = value;
      else if (field === 'data') dataLines.push(value);
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join('\n');
    let data = rawData;
    try {
      data = JSON.parse(rawData);
    } catch {
      /* keep raw text */
    }
    onMessage({ id, event, data, rawData });
  }
  return {
    push(chunk) {
      buffer += chunk;
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        parseBlock(block);
      }
    },
    flush() {
      if (buffer.trim()) parseBlock(buffer);
      buffer = '';
    },
  };
}

/**
 * Open one companion wakeup SSE stream and keep it reconnecting until the
 * signal aborts. The cursor is updated from the SSE `id:` field (or the
 * wakeup's own `id`) and sent back as both `?since=` and `Last-Event-ID`.
 */
export function openCompanionStream({
  baseUrl,
  audience,
  format = 'prompt',
  since = null,
  minPriority = undefined,
  kinds = undefined,
  signal,
  fetchImpl = globalThis.fetch,
  reconnectDelaysMs = RECONNECT_DELAYS_MS,
  streamPath = '/api/companion/stream',
  onEvent,
  onConnect,
  onDisconnect,
  onError,
  onCursor,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');
  let cursor = Number.isFinite(Number(since)) && Number(since) > 0 ? Number(since) : null;
  let stopped = false;
  let activeReader = null;
  let activeResponse = null;

  async function run() {
    let attempt = 0;
    while (!stopped && !signal?.aborted) {
      const url = buildCompanionUrl(baseUrl, streamPath, {
        audience,
        format,
        ...(cursor !== null ? { since: cursor } : {}),
        ...(minPriority ? { minPriority } : {}),
        ...(kinds ? { kinds } : {}),
      });
      const headers = { Accept: 'text/event-stream' };
      if (cursor !== null) headers['Last-Event-ID'] = String(cursor);

      let response;
      try {
        response = await fetchImpl(url, { method: 'GET', headers, signal });
        if (!response.ok || !response.body) {
          throw new CompanionBridgeError(`companion stream ${audience} answered HTTP ${response.status}`, {
            status: response.status,
            code: 'STREAM_HTTP_ERROR',
          });
        }
      } catch (error) {
        if (stopped || signal?.aborted) break;
        onError?.(error, { role: audience, phase: 'connect', attempt });
        onDisconnect?.({ role: audience, attempt });
        const delay = reconnectDelaysMs[Math.min(attempt, reconnectDelaysMs.length - 1)] ?? 30000;
        attempt++;
        await sleep(delay, signal);
        continue;
      }

      activeResponse = response;
      attempt = 0;
      onConnect?.({ role: audience, cursor });

      const reader = response.body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder();
      const parser = createSseParser((message) => {
        let nextCursor = null;
        if (message.id !== null && message.id !== '' && Number.isFinite(Number(message.id))) {
          nextCursor = Number(message.id);
        }
        const payload = message.data && typeof message.data === 'object' ? message.data : null;
        const wakeup = payload && typeof payload === 'object' ? (payload.wakeup ?? payload) : null;
        if (wakeup && typeof wakeup === 'object' && Number.isFinite(Number(wakeup.id))) {
          nextCursor = Number(wakeup.id);
        }
        if (nextCursor !== null && nextCursor !== undefined && (cursor === null || nextCursor > cursor)) {
          cursor = nextCursor;
          onCursor?.(cursor, { role: audience });
        }
        try {
          onEvent?.({ role: audience, id: message.id, event: message.event, data: message.data, rawData: message.rawData, cursor });
        } catch (error) {
          onError?.(error, { role: audience, phase: 'event' });
        }
      });

      try {
        while (!stopped && !signal?.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) parser.push(decoder.decode(value, { stream: true }));
        }
        parser.flush();
      } catch (error) {
        if (!stopped && !signal?.aborted) onError?.(error, { role: audience, phase: 'stream', attempt });
      } finally {
        activeReader = null;
        activeResponse = null;
        try {
          await reader.cancel();
        } catch {
          /* stream already closed */
        }
      }

      if (stopped || signal?.aborted) break;
      onDisconnect?.({ role: audience, attempt });
      const delay = reconnectDelaysMs[Math.min(attempt, reconnectDelaysMs.length - 1)] ?? 30000;
      attempt++;
      await sleep(delay, signal);
    }
  }

  return {
    run,
    async abort() {
      stopped = true;
      try {
        await activeReader?.cancel();
      } catch {
        /* ignore */
      }
    },
    getCursor: () => cursor,
  };
}

/**
 * Dual-role coordinator used by Harness plugins.
 *
 * - `chatStream` and `workerStream` reconnect independently.
 * - Chat `player_chat` bursts are coalesced over `chat.coalesceWindowMs`.
 * - Worker `owner_directive` bursts are coalesced over
 *   `worker.coalesceWindowMs` and replaced by one pending-directive bundle
 *   fetched from `GET /api/companion/directives?pendingOnly=true`.
 * - Callbacks for each role run on their own serial queue; a slow or failing
 *   Chat turn never blocks Worker delivery (and vice versa).
 */
export class DualChannelCompanionBridge {
  constructor({
    baseUrl,
    fetchImpl = globalThis.fetch,
    client = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    chat = {},
    worker = {},
    onChat,
    onWorker,
    onCursor,
    onStatus,
    onError,
    reconnectDelaysMs = RECONNECT_DELAYS_MS,
  } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.fetchImpl = fetchImpl;
    this.client = client ?? createCompanionHttpClient({ baseUrl: this.baseUrl, fetchImpl, timeoutMs });
    this.chat = {
      coalesceWindowMs: Number.isFinite(Number(chat.coalesceWindowMs)) ? Math.max(0, Number(chat.coalesceWindowMs)) : DEFAULT_CHAT_COALESCE_MS,
      minPriority: chat.minPriority || undefined,
      kinds: chat.kinds || undefined,
    };
    this.worker = {
      coalesceWindowMs: Number.isFinite(Number(worker.coalesceWindowMs)) ? Math.max(0, Number(worker.coalesceWindowMs)) : DEFAULT_WORKER_COALESCE_MS,
      minPriority: worker.minPriority || undefined,
      kinds: worker.kinds || undefined,
    };
    this.onChat = onChat;
    this.onWorker = onWorker;
    this.onCursor = onCursor;
    this.onStatus = onStatus;
    this.onError = onError;
    this.reconnectDelaysMs = reconnectDelaysMs;
    this.cursors = { chat: null, worker: null };
    this._running = false;
    this._abort = null;
    this._runPromises = [];
    this._queues = { chat: Promise.resolve(), worker: Promise.resolve() };
    this._chatBuffer = [];
    this._chatTimer = null;
    this._workerBuffer = [];
    this._workerTimer = null;
  }

  get running() {
    return this._running;
  }

  getCursors() {
    return { ...this.cursors };
  }

  start({ sinceChat = null, sinceWorker = null } = {}) {
    if (this._running) return;
    this._running = true;
    this._abort = new AbortController();
    const signal = this._abort.signal;
    if (Number.isFinite(Number(sinceChat)) && Number(sinceChat) > 0) this.cursors.chat = Number(sinceChat);
    if (Number.isFinite(Number(sinceWorker)) && Number(sinceWorker) > 0) this.cursors.worker = Number(sinceWorker);

    const makeCallbacks = (role) => ({
      onConnect: (info) => this.onStatus?.({ role, state: 'connected', ...info }),
      onDisconnect: (info) => this.onStatus?.({ role, state: 'disconnected', ...info }),
      onError: (error, info) => {
        if (info?.phase === 'event' || info?.phase === 'stream') {
          this.onError?.(error, { ...info, role });
        } else {
          this.onStatus?.({ role, state: 'connect-error', error, ...info });
        }
      },
      onCursor: (cursor, info) => {
        this.cursors[role] = cursor;
        this.onCursor?.(role, cursor, info);
      },
      signal,
      fetchImpl: this.fetchImpl,
      reconnectDelaysMs: this.reconnectDelaysMs,
    });

    const chatStream = openCompanionStream({
      baseUrl: this.baseUrl,
      audience: 'chat',
      format: 'prompt',
      since: this.cursors.chat,
      minPriority: this.chat.minPriority,
      kinds: this.chat.kinds,
      onEvent: (event) => this._handleChatEvent(event),
      ...makeCallbacks('chat'),
    });
    const workerStream = openCompanionStream({
      baseUrl: this.baseUrl,
      audience: 'worker',
      format: 'prompt',
      since: this.cursors.worker,
      minPriority: this.worker.minPriority,
      kinds: this.worker.kinds,
      onEvent: (event) => this._handleWorkerEvent(event),
      ...makeCallbacks('worker'),
    });
    this._streams = { chat: chatStream, worker: workerStream };
    this._runPromises = [chatStream.run(), workerStream.run()];
  }

  async stop() {
    if (!this._running) return;
    this._running = false;
    this._clearTimers();
    this._abort?.abort();
    const streams = this._streams;
    this._streams = null;
    await Promise.allSettled([streams?.chat?.abort?.(), streams?.worker?.abort?.()]);
    await Promise.allSettled(this._runPromises);
    this._runPromises = [];
    this._chatBuffer = [];
    this._workerBuffer = [];
  }

  _clearTimers() {
    if (this._chatTimer) {
      clearTimeout(this._chatTimer);
      this._chatTimer = null;
    }
    if (this._workerTimer) {
      clearTimeout(this._workerTimer);
      this._workerTimer = null;
    }
  }

  _enqueue(role, task) {
    const previous = this._queues[role] ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task).catch((error) => {
      this.onError?.(error, { role, phase: 'callback' });
    });
    this._queues[role] = run;
    return run;
  }

  _extractWakeup(event) {
    const payload = event?.data;
    if (!payload || typeof payload !== 'object') return null;
    const wakeup = payload.wakeup && typeof payload.wakeup === 'object' ? payload.wakeup : payload;
    if (!wakeup || typeof wakeup !== 'object' || !wakeup.kind) return null;
    return wakeup;
  }

  _handleChatEvent(event) {
    const wakeup = this._extractWakeup(event);
    if (!wakeup) return;
    if (wakeup.kind === 'player_chat') {
      this._chatBuffer.push(wakeup);
      const windowMs = this.chat.coalesceWindowMs;
      if (windowMs <= 0) {
        this._flushChatBuffer();
        return;
      }
      if (this._chatTimer) clearTimeout(this._chatTimer);
      this._chatTimer = setTimeout(() => {
        this._chatTimer = null;
        this._flushChatBuffer();
      }, windowMs);
      return;
    }
    if (this._chatBuffer.length) this._flushChatBuffer();
    this._enqueue('chat', () => this.onChat?.({ type: 'event', wakeup }));
  }

  _flushChatBuffer() {
    if (this._chatTimer) {
      clearTimeout(this._chatTimer);
      this._chatTimer = null;
    }
    if (!this._chatBuffer.length) return;
    const wakeups = this._chatBuffer.splice(0);
    this._enqueue('chat', () => this.onChat?.({ type: 'player_chat_batch', wakeups }));
  }

  _handleWorkerEvent(event) {
    const wakeup = this._extractWakeup(event);
    if (!wakeup) return;
    if (wakeup.kind === 'owner_directive') {
      this._workerBuffer.push(wakeup);
      const windowMs = this.worker.coalesceWindowMs;
      if (windowMs <= 0) {
        this._flushWorkerDirectives();
        return;
      }
      if (this._workerTimer) clearTimeout(this._workerTimer);
      this._workerTimer = setTimeout(() => {
        this._workerTimer = null;
        this._flushWorkerDirectives();
      }, windowMs);
      return;
    }
    if (this._workerBuffer.length) this._flushWorkerDirectives();
    this._enqueue('worker', () => this.onWorker?.({ type: 'event', wakeup }));
  }

  _flushWorkerDirectives() {
    if (this._workerTimer) {
      clearTimeout(this._workerTimer);
      this._workerTimer = null;
    }
    if (!this._workerBuffer.length) return;
    const wakeups = this._workerBuffer.splice(0);
    this._enqueue('worker', async () => {
      let directives = wakeups.map((w) => ({
        id: w.data?.directiveId ?? null,
        revision: w.data?.revision ?? null,
        mode: w.data?.mode || 'steer',
        urgency: w.data?.urgency || 'normal',
        source: w.data?.source || null,
        text: w.data?.text || '',
        status: 'pending',
      })).filter((d) => d.text || d.id !== null);
      let pendingCount = directives.length;
      try {
        const pending = await this.client.listDirectives({ pendingOnly: true, limit: 100 });
        if (Array.isArray(pending?.directives)) {
          directives = pending.directives;
          pendingCount = Number.isFinite(Number(pending.pendingCount)) ? Number(pending.pendingCount) : pending.directives.length;
        }
      } catch (error) {
        this.onError?.(error, { role: 'worker', phase: 'directives' });
      }
      await this.onWorker?.({ type: 'owner_directives', wakeups, directives, pendingCount });
    });
  }

  async sendDirective(args = {}) {
    return await this.client.sendDirective(args);
  }

  async ackWakeups(args = {}) {
    return await this.client.ackWakeups(args);
  }

  async ackDirective(args = {}) {
    return await this.client.ackDirective(args);
  }

  async report(args = {}) {
    return await this.client.report(args);
  }

  async brief(args = {}) {
    return await this.client.brief(args);
  }

  async status() {
    return await this.client.status();
  }

  async configure(args = {}) {
    return await this.client.configure(args);
  }

  async update(args = {}) {
    return await this.client.update(args);
  }

  async dispatch(args = {}) {
    return await this.client.dispatch(args);
  }
}

export function newRequestId() {
  return `mc-${randomUUID()}`;
}
