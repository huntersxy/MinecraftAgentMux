/**
 * Zero-dependency HTTP + SSE client for the MinecraftAgentMux layer control
 * plane (`/api/layers/*`, `/api/context/pack`, `/api/presets*`, `/api/map/*`).
 *
 * This replaces the removed legacy companion SDK. It intentionally speaks
 * only the layer API vocabulary:
 *
 *   GET  /api/layers/status
 *   GET  /api/context/pack?audience=...
 *   POST /api/layers/directives           (non-destructive mailbox write)
 *   GET  /api/layers/directives           (worker/plugin only)
 *   POST /api/layers/directives/ack       (worker acknowledgement)
 *   POST /api/layers/reports              (worker report)
 *   POST /api/layers/worker/stop          (ONLY explicit Worker stop route)
 *   GET  /api/layers/stream?audience=...  (SSE: id/event/data frames)
 *   GET  /api/presets, GET /api/presets/:category/:name, POST /api/presets
 *   GET  /api/map/*                       (page/read-only map data)
 *
 * No automatic reconnect is performed for Minecraft sessions here; SSE
 * transport reconnects only re-open the read stream with `Last-Event-ID`.
 */

export const RECONNECT_DELAYS_MS = Object.freeze([1000, 2000, 5000, 15000, 30000]);
export const DEFAULT_TIMEOUT_MS = 10000;
export const LAYER_STREAM_PATH = '/api/layers/stream';

export function normalizeBaseUrl(url) {
  const text = String(url || '').trim();
  if (!text) throw new Error('MinecraftAgentMux baseUrl is required');
  return text.replace(/\/+$/, '');
}

export function buildLayerUrl(baseUrl, pathname, query = null) {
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

export class LayerClientError extends Error {
  constructor(message, { status = null, code = null, body = null, cause = undefined } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'LayerClientError';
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

function errorDetail(response, payload, text) {
  const detail = payload?.error?.message || payload?.message || text || `HTTP ${response.status}`;
  const code = payload?.error?.code || `HTTP_${response.status}`;
  return { detail, code };
}

/**
 * Thin HTTP client for the layer API. Every method returns the parsed JSON
 * response body (top-level `{ ok: true, ... }`); non-2xx or `{ ok: false }`
 * responses throw a {@link LayerClientError} with status/code/body.
 */
export function createLayerHttpClient({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const root = normalizeBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');

  async function request(method, pathname, { query = null, body = undefined, signal = undefined, timeout = timeoutMs } = {}) {
    const url = buildLayerUrl(root, pathname, query);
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
      throw new LayerClientError(`MinecraftAgentMux request failed (${method} ${url.pathname}): ${error?.message || error}`, {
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
      const { detail, code } = errorDetail(response, payload, text);
      const message = detail.includes(`HTTP ${response.status}`)
        ? detail
        : `MinecraftAgentMux ${method} ${url.pathname} failed (HTTP ${response.status}): ${detail}`;
      throw new LayerClientError(message, { status: response.status, code, body: payload });
    }
    return payload;
  }

  return {
    baseUrl: root,
    fetchImpl,
    request,
    async health() {
      return await request('GET', '/healthz');
    },
    async status() {
      return await request('GET', '/api/layers/status');
    },
    async liveSnapshot(audience = 'chat', { signal, timeout = 2000 } = {}) {
      return await request('GET', '/api/layers/live', {
        query: { audience },
        signal,
        timeout,
      });
    },
    /** GET /api/context/pack?audience=... — returns the ContextPacket (or null). */
    async contextPack(audience, { query, scopeKey } = {}) {
      const response = await request('GET', '/api/context/pack', {
        query: {
          audience,
          ...(query ? { query } : {}),
          ...(scopeKey ? { scopeKey } : {}),
        },
      });
      return response?.packet ?? null;
    },
    async submitDirective({ text, mode = 'steer', urgency = 'normal', source = 'chat', directiveId } = {}) {
      const body = {
        text,
        mode,
        urgency,
        source,
        ...(directiveId !== undefined ? { directiveId } : {}),
      };
      return await request('POST', '/api/layers/directives', { body });
    },
    async listDirectives({ sinceId = 0, pendingOnly = false, limit = 50, audience } = {}) {
      const response = await request('GET', '/api/layers/directives', {
        query: {
          sinceId,
          ...(pendingOnly ? { pending: 'true' } : {}),
          limit,
          ...(audience ? { audience } : {}),
        },
      });
      return response;
    },
    async ackDirective(args = {}) {
      const body = {};
      for (const key of ['directiveId', 'id', 'consumer', 'status', 'resolution', 'note']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return await request('POST', '/api/layers/directives/ack', { body });
    },
    async report(args = {}) {
      const body = {};
      for (const key of ['directiveId', 'status', 'summary', 'data', 'goalId', 'taskId', 'priority', 'needsOwnerInput', 'lessons', 'tags', 'tools', 'experience']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return await request('POST', '/api/layers/reports', { body });
    },
    async stopWorker({ reason = 'owner_request', taskId, workerId } = {}) {
      return await request('POST', '/api/layers/worker/stop', {
        body: {
          reason,
          ...(taskId !== undefined ? { taskId } : {}),
          ...(workerId !== undefined ? { workerId } : {}),
        },
      });
    },
    /** POST /api/layers/chat/bind — bind this DSH conversation as the server Chat layer. */
    async bindChat({ sessionId, label, owner } = {}) {
      const body = {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(owner !== undefined ? { owner } : {}),
      };
      return await request('POST', '/api/layers/chat/bind', { body });
    },
    /** POST /api/layers/posture — update the server-side posture/config preference. */
    async setPosture({ posture, autoResumePosture, owner } = {}) {
      const body = {
        ...(posture !== undefined ? { posture } : {}),
        ...(autoResumePosture !== undefined ? { autoResumePosture } : {}),
        ...(owner !== undefined ? { owner } : {}),
      };
      return await request('POST', '/api/layers/posture', { body });
    },
    async listPresets({ category, includeDisabled } = {}) {
      return await request('GET', '/api/presets', {
        query: {
          ...(category ? { category } : {}),
          ...(includeDisabled ? { includeDisabled: 'true' } : {}),
        },
      });
    },
    async getPreset(category, name) {
      return await request('GET', `/api/presets/${encodeURIComponent(category)}/${encodeURIComponent(name)}`);
    },
    async savePreset(body = {}) {
      return await request('POST', '/api/presets', { body });
    },
    async mapScopes() {
      return await request('GET', '/api/map/scopes');
    },
    async mapScene(query = {}) {
      return await request('GET', '/api/map/scene', { query });
    },
    async mapHealth() {
      return await request('GET', '/api/map/health');
    },
    async mapRefresh(body = {}) {
      return await request('POST', '/api/map/refresh', { body });
    },
  };
}

/* -------------------------------------------------------------------------- */
/* MCP tool discovery (new tool surface / dynamic domain entries)              */
/* -------------------------------------------------------------------------- */

function extractMcpJson(response, text, contentType) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    for (const block of trimmed.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      try {
        return JSON.parse(data);
      } catch {
        /* try the next SSE block */
      }
    }
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

async function postMcp(fetchImpl, root, payload, timeoutMs) {
  const response = await fetchImpl(`${root}/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new LayerClientError(`MinecraftAgentMux MCP ${payload.method} failed (HTTP ${response.status})`, {
      status: response.status,
      code: `HTTP_${response.status}`,
    });
  }
  if (payload.id === undefined) return null; // notification
  const parsed = extractMcpJson(response, text, String(response.headers.get('content-type') || ''));
  if (!parsed) throw new LayerClientError(`MinecraftAgentMux MCP ${payload.method} returned no JSON-RPC payload`, { code: 'MCP_PROTOCOL' });
  if (parsed.error) {
    throw new LayerClientError(`MinecraftAgentMux MCP ${payload.method} error: ${parsed.error.message || 'unknown'}`, { code: 'MCP_PROTOCOL' });
  }
  return parsed.result;
}

/**
 * Lists MCP tool names from the new stateless `/mcp` endpoint (Streamable HTTP,
 * JSON response). Returns [] on any failure so callers can fall back to the
 * static core Worker profile.
 */
export async function discoverMcpToolNames({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 3000 } = {}) {
  const root = normalizeBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function') return [];
  try {
    await postMcp(fetchImpl, root, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'mc-agent-dsh-companion', version: '1.0.0' },
      },
    }, timeoutMs);
    try {
      await postMcp(fetchImpl, root, { jsonrpc: '2.0', method: 'notifications/initialized' }, timeoutMs);
    } catch {
      /* notification rejection is harmless for stateless discovery */
    }
    const result = await postMcp(fetchImpl, root, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }, timeoutMs);
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    const names = [];
    for (const tool of tools) {
      const name = typeof tool?.name === 'string' ? tool.name.trim() : '';
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  } catch {
    return [];
  }
}

/* -------------------------------------------------------------------------- */
/* SSE stream                                                                 */
/* -------------------------------------------------------------------------- */

/** Incremental SSE parser: handles comments, id/event/data fields and CRLF. */
export function createSseParser(onMessage) {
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

function delay(ms, signal) {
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

/**
 * Parses one SSE message into a normalized layer frame descriptor. New frames
 * have `{ id, event, audience, emittedAt, context, payload }`; the `id:` SSE
 * field and frame.id are both used for cursor tracking.
 */
export function decodeLayerSseMessage(message) {
  const payload = message?.data;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const event = typeof payload.event === 'string' ? payload.event : (typeof message.event === 'string' ? message.event : null);
  if (!event) return null;
  const numericMessageId = message.id !== null && message.id !== undefined && message.id !== '' ? Number(message.id) : NaN;
  const frameId = Number.isFinite(Number(payload.id)) ? Number(payload.id) : (Number.isFinite(numericMessageId) ? numericMessageId : null);
  return {
    id: frameId,
    event,
    audience: typeof payload.audience === 'string' ? payload.audience : null,
    emittedAt: typeof payload.emittedAt === 'string' ? payload.emittedAt : null,
    context: payload.context && typeof payload.context === 'object' ? payload.context : null,
    payload: payload.payload && typeof payload.payload === 'object' ? payload.payload : {},
    raw: payload,
  };
}

/**
 * Opens one layer SSE stream with `Last-Event-ID` cursor preservation and
 * exponential transport reconnect. Chat/Worker/plugin audiences only; the
 * server keeps reflex internal.
 */
export function openLayerStream({
  baseUrl,
  audience,
  lastEventId = null,
  signal,
  fetchImpl = globalThis.fetch,
  reconnectDelaysMs = RECONNECT_DELAYS_MS,
  streamPath = LAYER_STREAM_PATH,
  onFrame,
  onConnect,
  onDisconnect,
  onError,
  onCursor,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');
  if (!['chat', 'worker', 'plugin'].includes(audience)) {
    throw new Error(`Unsupported layer stream audience "${String(audience)}"`);
  }
  let cursor = Number.isFinite(Number(lastEventId)) && Number(lastEventId) > 0 ? Number(lastEventId) : null;
  let stopped = false;
  let activeReader = null;
  let activeResponse = null;

  async function run() {
    let attempt = 0;
    while (!stopped && !signal?.aborted) {
      const url = buildLayerUrl(baseUrl, streamPath, {
        audience,
        ...(cursor !== null ? { lastEventId: cursor } : {}),
      });
      const headers = { Accept: 'text/event-stream' };
      if (cursor !== null) headers['Last-Event-ID'] = String(cursor);

      let response;
      try {
        response = await fetchImpl(url, { method: 'GET', headers, signal });
        if (!response.ok || !response.body) {
          throw new LayerClientError(`layer stream ${audience} answered HTTP ${response.status}`, {
            status: response.status,
            code: 'STREAM_HTTP_ERROR',
          });
        }
      } catch (error) {
        if (stopped || signal?.aborted) break;
        onError?.(error, { role: audience, phase: 'connect', attempt });
        onDisconnect?.({ role: audience, attempt });
        const wait = reconnectDelaysMs[Math.min(attempt, reconnectDelaysMs.length - 1)] ?? 30000;
        attempt += 1;
        await delay(wait, signal);
        continue;
      }

      activeResponse = response;
      attempt = 0;
      onConnect?.({ role: audience, cursor });

      const reader = response.body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder();
      const parser = createSseParser((message) => {
        if (stopped || signal?.aborted) return;
        const frame = decodeLayerSseMessage(message);
        if (!frame) return;
        const nextCursor = frame.id;
        if (nextCursor !== null && nextCursor !== undefined && Number.isFinite(nextCursor) && (cursor === null || nextCursor > cursor)) {
          cursor = nextCursor;
          onCursor?.(cursor, { role: audience });
        }
        try {
          onFrame?.(frame, { role: audience });
        } catch (error) {
          onError?.(error, { role: audience, phase: 'frame' });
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
      const wait = reconnectDelaysMs[Math.min(attempt, reconnectDelaysMs.length - 1)] ?? 30000;
      attempt += 1;
      await delay(wait, signal);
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
      try {
        activeResponse?.body?.cancel?.();
      } catch {
        /* ignore */
      }
    },
    getCursor: () => cursor,
  };
}
