/**
 * HTTP adapter for the optional compat-mod player-context capabilities.
 *
 * The implementation is transport-injected through `HttpClientPort` (no
 * Node built-ins or global fetch) so it can be unit-tested with fakes and
 * reused by the composition root. It never throws for unavailable,
 * unreachable, malformed or unsupported-capability responses: callers receive
 * `available: false`, `null`, or an empty event batch and degrade.
 *
 * Wire protocol v1 (see `compat-context-protocol.ts` for constants/parsers):
 *   GET {base}/context/v1/capabilities
 *   GET {base}/context/v1/players/{uuidOrName}/snapshot
 *   GET {base}/context/v1/events?since={inclusiveCursor}&limit={n}
 */
import type {
  AdapterCapabilities,
  AdapterContextPort,
  AdapterContextStatus,
  AdapterContextUnavailableReason,
  AdapterEventBatch,
  AdapterPlayerEventsQuery,
  AdapterPlayerRef,
  PlayerSnapshot,
} from '../../ports/context.ts';
import type {
  ClockPort,
  EnvPort,
  HttpClientPort,
  HttpRequestInit,
  HttpResponsePort,
  LoggerPort,
} from '../../ports/platform.ts';
import {
  COMPAT_CONTEXT_CAPABILITIES_PATH,
  COMPAT_CONTEXT_CAPABILITY_EVENTS,
  COMPAT_CONTEXT_CAPABILITY_SNAPSHOT,
  COMPAT_CONTEXT_DEFAULT_EVENT_LIMIT,
  COMPAT_CONTEXT_DEFAULT_MAX_EVENT_LIMIT,
  COMPAT_CONTEXT_ENV_LUA_PORT,
  COMPAT_CONTEXT_ENV_LUA_URL,
  COMPAT_CONTEXT_ENV_URL,
  compatEventsPath,
  compatPlayerRefSegment,
  compatSnapshotPath,
  createCompatEmptyBatch,
  normalizeCompatContextBaseUrl,
  normalizePlayerRef,
  parseCompatCapabilities,
  parseCompatEventBatch,
  parseCompatSnapshot,
} from './compat-context-protocol.ts';

// The Java bridge waits up to 3000 ms for the server thread on snapshots; keep
// the client deadline longer so the bridge can report its own timeout first.
const DEFAULT_TIMEOUT_MS = 4_000;
const DEFAULT_CACHE_TTL_MS = 30_000;

export interface CompatContextAdapterDeps {
  /** Injected HTTP transport; the adapter never uses global fetch directly. */
  readonly http: HttpClientPort;
  /** Injected clock used for cache TTL expiry and record normalization. */
  readonly clock: ClockPort;
  /** Optional environment fallbacks (`MC_AGENT_ADAPTER_CONTEXT_URL`, legacy Lua bridge URL/port). */
  readonly env?: EnvPort;
  /** Optional debug logger; failures are logged at debug level only. */
  readonly logger?: LoggerPort;
  /** Explicit bridge base URL (highest priority). E.g. `http://127.0.0.1:25595`. */
  readonly baseUrl?: string;
  /** Lazy bridge discovery (e.g. SLP `[minecraftagentmux:bridge=port]`); checked before env fallbacks. */
  readonly discover?: () => Promise<string | null>;
  /** Per-request timeout forwarded to `HttpClientPort.fetch` (default 4000 ms). */
  readonly timeoutMs?: number;
  /** Capabilities/availability cache TTL in ms (default 30000; 0 disables caching). */
  readonly cacheTtlMs?: number;
}

interface CachedContextState {
  readonly status: AdapterContextStatus;
  readonly capabilities: AdapterCapabilities | null;
  readonly expiresAtMs: number;
}

interface BaseResolution {
  readonly baseUrl: string | null;
  readonly reason?: AdapterContextUnavailableReason;
}

type JsonResponseResult =
  | { readonly ok: true; readonly data: unknown }
  | {
    readonly ok: false;
    readonly reason: 'unreachable' | 'http-error' | 'invalid-response';
    readonly detail: string;
  };

type EventBatchFetchResult =
  | { readonly ok: true; readonly batch: AdapterEventBatch }
  | {
    readonly ok: false;
    readonly reason: 'unreachable' | 'http-error' | 'invalid-response';
    readonly detail: string;
  };

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function normalizeTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : DEFAULT_TIMEOUT_MS;
}

function normalizeCacheTtlMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CACHE_TTL_MS;
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : DEFAULT_CACHE_TTL_MS;
}

function normalizeCursorInput(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function normalizeLimitInput(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
  return value;
}

function hasCapability(capabilities: AdapterCapabilities, token: string): boolean {
  return capabilities.capabilities.includes(token);
}

class CompatContextAdapter implements AdapterContextPort {
  private readonly http: HttpClientPort;
  private readonly clock: ClockPort;
  private readonly env: EnvPort | null;
  private readonly logger: LoggerPort | null;
  private readonly explicitBaseUrl: string | null;
  private readonly discover: (() => Promise<string | null>) | undefined;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private resolvedBaseUrl: string | null;
  private readonly explicitBaseInvalid: boolean;
  private cache: CachedContextState | null;
  private inFlight: Promise<CachedContextState> | null;

  constructor(deps: CompatContextAdapterDeps) {
    this.http = deps.http;
    this.clock = deps.clock;
    this.env = deps.env ?? null;
    this.logger = deps.logger ?? null;
    this.discover = deps.discover;
    this.timeoutMs = normalizeTimeoutMs(deps.timeoutMs);
    this.cacheTtlMs = normalizeCacheTtlMs(deps.cacheTtlMs);
    this.cache = null;
    this.inFlight = null;
    this.resolvedBaseUrl = null;
    this.explicitBaseInvalid = false;

    const rawExplicit = deps.baseUrl?.trim() ?? '';
    this.explicitBaseUrl = rawExplicit.length > 0 ? rawExplicit : null;
    if (this.explicitBaseUrl !== null) {
      const normalized = normalizeCompatContextBaseUrl(this.explicitBaseUrl);
      if (normalized === null) this.explicitBaseInvalid = true;
      else this.resolvedBaseUrl = normalized;
    }
  }

  async availability(): Promise<AdapterContextStatus> {
    const state = await this.ensureState();
    return state.status;
  }

  async getCapabilities(): Promise<AdapterCapabilities | null> {
    const state = await this.ensureState();
    return state.capabilities;
  }

  async ping(): Promise<boolean> {
    const status = await this.availability();
    return status.available;
  }

  async getPlayerSnapshot(player: AdapterPlayerRef): Promise<PlayerSnapshot | null> {
    const normalizedRef = normalizePlayerRef(player);
    if (normalizedRef === null) {
      this.logDebug('ignoring snapshot request with invalid player reference');
      return null;
    }
    const segment = compatPlayerRefSegment(normalizedRef);
    if (segment === null) return null;

    const state = await this.ensureState();
    const capabilities = state.capabilities;
    if (capabilities === null || !hasCapability(capabilities, COMPAT_CONTEXT_CAPABILITY_SNAPSHOT)) {
      return null;
    }
    const baseUrl = state.status.endpoint;
    if (baseUrl === undefined) return null;

    const response = await this.requestJson(`${baseUrl}${compatSnapshotPath(segment)}`);
    if (!response.ok) {
      this.logDebug(`snapshot request failed (${response.reason}: ${response.detail})`);
      return null;
    }
    const parsed = parseCompatSnapshot(response.data, normalizedRef);
    if (!parsed.ok) {
      this.logDebug(`snapshot response rejected (${parsed.reason})`);
      return null;
    }
    return parsed.value;
  }

  async getPlayerEvents(query?: AdapterPlayerEventsQuery): Promise<AdapterEventBatch> {
    let requestedSince: number | undefined;
    if (query?.since !== undefined) {
      const parsedSince = normalizeCursorInput(query.since);
      if (parsedSince === null) {
        this.logDebug('ignoring events request with invalid since cursor');
        return createCompatEmptyBatch(1, { hasMore: false });
      }
      requestedSince = parsedSince;
    }
    let requestedLimit: number | undefined;
    if (query?.limit !== undefined) {
      const parsedLimit = normalizeLimitInput(query.limit);
      if (parsedLimit === null) {
        this.logDebug('ignoring events request with invalid limit, using default');
      } else {
        requestedLimit = parsedLimit;
      }
    }

    const state = await this.ensureState();
    const capabilities = state.capabilities;
    const defaultCursor = capabilities !== null
      ? Math.max(0, capabilities.eventCursor.firstSeq)
      : 1;
    const since = requestedSince ?? defaultCursor;
    if (capabilities === null || !hasCapability(capabilities, COMPAT_CONTEXT_CAPABILITY_EVENTS)) {
      return createCompatEmptyBatch(since, { hasMore: false });
    }
    const baseUrl = state.status.endpoint;
    if (baseUrl === undefined) return createCompatEmptyBatch(since, { hasMore: false });

    const maxLimit = capabilities.eventCursor.maxLimit ?? COMPAT_CONTEXT_DEFAULT_MAX_EVENT_LIMIT;
    const defaultLimit = Math.max(1, Math.min(COMPAT_CONTEXT_DEFAULT_EVENT_LIMIT, maxLimit));
    const limit = requestedLimit === undefined ? defaultLimit : Math.max(1, Math.min(requestedLimit, maxLimit));

    const first = await this.fetchEventBatch(baseUrl, since, limit);
    if (!first.ok) {
      this.logDebug(`events request failed (${first.reason}: ${first.detail})`);
      return createCompatEmptyBatch(since, { hasMore: false });
    }
    const batch = first.batch;
    const responseEpoch = batch.epoch;
    const knownEpoch = capabilities.eventEpoch;
    const epochChanged = responseEpoch !== undefined && knownEpoch !== undefined && responseEpoch !== knownEpoch;
    const staleCursor = batch.events.length === 0
      && batch.latestSeq !== undefined
      && since > batch.latestSeq + 1;
    if (!epochChanged && !staleCursor) return batch;

    // Server restarted (epoch changed) or the caller's cursor is ahead of the
    // server's latest seq: reset to the first readable seq and retry once.
    if (epochChanged) {
      this.logDebug('events epoch changed; refreshing capabilities and resetting cursor');
      this.cache = null;
      const refreshed = await this.ensureState();
      const refreshedCapabilities = refreshed.capabilities;
      if (refreshedCapabilities === null || !hasCapability(refreshedCapabilities, COMPAT_CONTEXT_CAPABILITY_EVENTS)) {
        const resetFallback = batch.earliestSeq ?? 1;
        return createCompatEmptyBatch(resetFallback, {
          hasMore: false,
          epoch: responseEpoch,
        });
      }
      const refreshedBase = refreshed.status.endpoint ?? baseUrl;
      const resetSince = Math.max(0, refreshedCapabilities.eventCursor.firstSeq);
      const retry = await this.fetchEventBatch(refreshedBase, resetSince, limit);
      if (!retry.ok) {
        this.logDebug(`events retry after epoch change failed (${retry.reason}: ${retry.detail})`);
        return createCompatEmptyBatch(resetSince, {
          hasMore: false,
          epoch: responseEpoch,
        });
      }
      return retry.batch;
    }

    this.logDebug('events cursor is ahead of the server; resetting cursor');
    const resetSince = Math.max(0, capabilities.eventCursor.firstSeq);
    if (resetSince === since) return batch;
    const retry = await this.fetchEventBatch(baseUrl, resetSince, limit);
    if (!retry.ok) {
      this.logDebug(`events retry after cursor reset failed (${retry.reason}: ${retry.detail})`);
      return createCompatEmptyBatch(resetSince, {
        hasMore: false,
        ...(responseEpoch !== undefined ? { epoch: responseEpoch } : {}),
      });
    }
    return retry.batch;
  }

  private async ensureState(): Promise<CachedContextState> {
    const now = this.clock.nowMs();
    if (this.cache !== null && now < this.cache.expiresAtMs) return this.cache;
    if (this.inFlight !== null) return this.inFlight;
    const pending = this.loadState().catch((error: unknown): CachedContextState => {
      this.logDebug(`context probe failed unexpectedly: ${errorMessage(error)}`);
      return {
        status: { available: false, reason: 'unreachable', capabilities: [] },
        capabilities: null,
        expiresAtMs: now + this.cacheTtlMs,
      };
    });
    this.inFlight = pending;
    try {
      const state = await pending;
      this.cache = state;
      return state;
    } finally {
      if (this.inFlight === pending) this.inFlight = null;
    }
  }

  private async loadState(): Promise<CachedContextState> {
    const startedAt = this.clock.nowMs();
    const resolution = await this.resolveBaseUrl();
    if (resolution.baseUrl === null) {
      return this.makeUnavailable(resolution.reason ?? 'not-configured', null, startedAt);
    }
    const baseUrl = resolution.baseUrl;
    const response = await this.requestJson(`${baseUrl}${COMPAT_CONTEXT_CAPABILITIES_PATH}`);
    if (!response.ok) {
      this.logDebug(`capabilities request failed (${response.reason}: ${response.detail})`);
      if (response.reason === 'unreachable') return this.makeUnavailable('unreachable', baseUrl, startedAt);
      if (response.reason === 'http-error') return this.makeUnavailable('http-error', baseUrl, startedAt);
      return this.makeUnavailable('invalid-response', baseUrl, startedAt);
    }
    const parsed = parseCompatCapabilities(response.data);
    if (!parsed.ok) {
      this.logDebug(`capabilities response rejected (${parsed.reason})`);
      return this.makeUnavailable(parsed.reason, baseUrl, startedAt);
    }
    const capabilities = parsed.value;
    if (capabilities.capabilities.length === 0) {
      this.logDebug('capabilities response declared no capabilities');
      return this.makeUnavailable('no-capabilities', baseUrl, startedAt);
    }
    const status: AdapterContextStatus = {
      available: true,
      capabilities: capabilities.capabilities,
      endpoint: baseUrl,
      schemaVersion: capabilities.schemaVersion,
      protocolVersion: capabilities.protocolVersion,
      modVersion: capabilities.modVersion,
    };
    return {
      status,
      capabilities,
      expiresAtMs: startedAt + this.cacheTtlMs,
    };
  }

  private makeUnavailable(
    reason: AdapterContextUnavailableReason,
    baseUrl: string | null,
    startedAt: number,
  ): CachedContextState {
    const status: AdapterContextStatus = {
      available: false,
      reason,
      capabilities: [],
      ...(baseUrl !== null ? { endpoint: baseUrl } : {}),
    };
    return {
      status,
      capabilities: null,
      expiresAtMs: startedAt + this.cacheTtlMs,
    };
  }

  private async resolveBaseUrl(): Promise<BaseResolution> {
    if (this.explicitBaseUrl !== null) {
      if (this.explicitBaseInvalid || this.resolvedBaseUrl === null) {
        return { baseUrl: null, reason: 'invalid-endpoint' };
      }
      return { baseUrl: this.resolvedBaseUrl };
    }
    if (this.resolvedBaseUrl !== null) return { baseUrl: this.resolvedBaseUrl };

    let discoveryFailed = false;
    if (this.discover !== undefined) {
      let discovered: unknown;
      try {
        discovered = await this.discover();
      } catch (error: unknown) {
        discoveryFailed = true;
        this.logDebug(`bridge discovery failed: ${errorMessage(error)}`);
      }
      if (typeof discovered === 'string' && discovered.trim().length > 0) {
        const normalized = normalizeCompatContextBaseUrl(discovered);
        if (normalized === null) return { baseUrl: null, reason: 'invalid-endpoint' };
        this.resolvedBaseUrl = normalized;
        return { baseUrl: normalized };
      }
    }

    const envResolution = this.resolveEnvBaseUrl();
    if (envResolution !== null) {
      if (envResolution.baseUrl !== null) this.resolvedBaseUrl = envResolution.baseUrl;
      return envResolution;
    }
    return {
      baseUrl: null,
      reason: discoveryFailed ? 'discovery-failed' : 'not-configured',
    };
  }

  private resolveEnvBaseUrl(): BaseResolution | null {
    const env = this.env;
    if (env === null) return null;

    const rawUrl = env.get(COMPAT_CONTEXT_ENV_URL)?.trim() ?? '';
    if (rawUrl.length > 0) {
      const normalized = normalizeCompatContextBaseUrl(rawUrl);
      return normalized === null ? { baseUrl: null, reason: 'invalid-endpoint' } : { baseUrl: normalized };
    }
    const rawLuaUrl = env.get(COMPAT_CONTEXT_ENV_LUA_URL)?.trim() ?? '';
    if (rawLuaUrl.length > 0) {
      const normalized = normalizeCompatContextBaseUrl(rawLuaUrl);
      return normalized === null ? { baseUrl: null, reason: 'invalid-endpoint' } : { baseUrl: normalized };
    }
    const rawPort = env.get(COMPAT_CONTEXT_ENV_LUA_PORT)?.trim() ?? '';
    if (rawPort.length > 0) {
      if (!/^\d{1,5}$/u.test(rawPort)) return { baseUrl: null, reason: 'invalid-endpoint' };
      const port = Number(rawPort);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        return { baseUrl: null, reason: 'invalid-endpoint' };
      }
      return { baseUrl: `http://127.0.0.1:${port}` };
    }
    return null;
  }

  private async fetchEventBatch(baseUrl: string, since: number, limit: number): Promise<EventBatchFetchResult> {
    const response = await this.requestJson(`${baseUrl}${compatEventsPath(since, limit)}`);
    if (!response.ok) {
      return { ok: false, reason: response.reason, detail: response.detail };
    }
    const parsed = parseCompatEventBatch(response.data, since, limit);
    if (!parsed.ok) {
      return { ok: false, reason: 'invalid-response', detail: `events response rejected (${parsed.reason})` };
    }
    return { ok: true, batch: parsed.value };
  }

  private async requestJson(url: string): Promise<JsonResponseResult> {
    let response: HttpResponsePort;
    try {
      const init: HttpRequestInit = {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: this.timeoutMs,
      };
      response = await this.http.fetch(url, init);
    } catch (error: unknown) {
      return { ok: false, reason: 'unreachable', detail: errorMessage(error) };
    }
    if (!response.ok) {
      return { ok: false, reason: 'http-error', detail: `HTTP ${response.status}` };
    }
    try {
      const data: unknown = await response.json();
      return { ok: true, data };
    } catch (error: unknown) {
      return { ok: false, reason: 'invalid-response', detail: `invalid JSON: ${errorMessage(error)}` };
    }
  }

  private logDebug(message: string): void {
    this.logger?.debug(`compat-context: ${message}`);
  }
}

/** Creates the compat-mod context HTTP adapter; returns a stable unavailable adapter when unconfigured. */
export function createCompatContextAdapter(deps: CompatContextAdapterDeps): AdapterContextPort {
  return new CompatContextAdapter(deps);
}

/**
 * Stable adapter for composition roots with no adapter bridge at all.
 * Never performs I/O and always reports `available: false`.
 */
export function createUnavailableCompatContextAdapter(
  reason: AdapterContextUnavailableReason = 'not-configured',
): AdapterContextPort {
  const status: AdapterContextStatus = Object.freeze({
    available: false,
    reason,
    capabilities: [],
  });
  return Object.freeze({
    availability: (): Promise<AdapterContextStatus> => Promise.resolve(status),
    getCapabilities: (): Promise<AdapterCapabilities | null> => Promise.resolve(null),
    getPlayerSnapshot: (): Promise<PlayerSnapshot | null> => Promise.resolve(null),
    getPlayerEvents: (query?: AdapterPlayerEventsQuery): Promise<AdapterEventBatch> => {
      const since = normalizeCursorInput(query?.since);
      return Promise.resolve(createCompatEmptyBatch(since ?? 1, { hasMore: false }));
    },
    ping: (): Promise<boolean> => Promise.resolve(false),
  });
}
