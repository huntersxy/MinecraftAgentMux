/**
 * Unified Node HTTP entry point for the redesigned interfaces layer.
 *
 * One `node:http` server hosts (all loopback-first, trusted local boundary):
 *   GET  /healthz                     liveness `{ ok:true, name, phase, ... }`
 *   GET  /api/status                  injected `status()` result or `{ ok:true }`
 *   GET  /api/session/status          optional session control status
 *   POST /api/session/connect         optional session connect callback
 *   POST /api/session/disconnect      optional session disconnect callback
 *   POST /api/shutdown                optional `shutdown` hook (responds before invoking)
 *   POST /api/tool                    `{ tool|name, args }` -> `ToolRuntime.invoke`
 *   *    /api/map/*                   forwarded to `createMapApiHandler(map)`
 *   *    /api/layers/*                forwarded to `createLayerApiHandler(layer)`
 *   GET  /api/context/pack            forwarded to `createLayerApiHandler(layer)`
 *   *    /api/presets, /api/presets/* forwarded to `createLayerApiHandler(layer)`
 *   POST /mcp                         stateless MCP Streamable HTTP (JSON response)
 *   GET  /, /ui, /ui/*                static files from injected `webRoot` only
 *
 * Design rules:
 *  - No global singleton: every dependency arrives through `AppServerServices`.
 *  - No implicit binding: the default host is `127.0.0.1`; no CORS headers and
 *    no authentication are added (callers must keep this on a local/trusted
 *    boundary, e.g. bind loopback or place it behind an authenticating proxy).
 *  - No dependency on legacy `McAgent`/servers or on old WebUI assets.
 *  - REST routes share the `{ ok:false, error:{ code, message } }` envelope and
 *    never expose stack traces (unexpected failures are logged and reported as
 *    a generic 500). The `/mcp` endpoint keeps native JSON-RPC errors because
 *    MCP clients require that protocol.
 *
 * MCP caller context: `toolRegistry` (or explicit `mcp.tools`/`mcpTools`
 * descriptors) supplies `tools/list`; `tools/call` always goes through
 * `toolRuntime.invoke(name, args, ctx)` so audience/capability/safety checks
 * stay enforced. Caller defaults to audience `worker`; `x-mc-audience`,
 * `x-mc-identity`, `x-mc-session-id`, `x-mc-user-id` headers and the
 * `mcp.default*` / `resolveCaller` hooks shape `ToolCallContext`. Tools that
 * need a `session` require `mcp.defaultSession`/`defaultContext.session` or a
 * `resolveCaller` hook that injects one.
 */
import { realpathSync, statSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import http from 'node:http';
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  Server,
  ServerResponse,
} from 'node:http';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { LoggerPort } from '../../ports/platform.ts';
import type { SessionIdentity } from '../../ports/session.ts';
import { AgentError, toAgentError } from '../../shared/errors.ts';
import {
  createVersionedModuleImporter,
  type VersionedModuleImporter,
} from '../../runtime/versioned-module-import.ts';
import { getAudienceToolNames } from '../../tools/definitions/profiles.ts';
import type { ToolRegistry } from '../../tools/core/registry.ts';
import type { ToolRuntime } from '../../tools/core/runtime.ts';
import type {
  AnyToolDefinition,
  McpToolDescriptor,
  ToolAnnotations,
  ToolAudience,
  ToolCallContext,
  ToolCaller,
  ToolCallResult,
} from '../../tools/core/types.ts';
import { createLayerApiHandler } from './layer-api.ts';
import type { LayerApiServices } from './layer-types.ts';
import { createDroneApiHandler, type DroneApiServices } from './drone-api.ts';
import { createMapApiHandler } from './map-api.ts';
import type { MapApiServices } from './map-types.ts';

/* -------------------------------------------------------------------------- */
/* Public contracts                                                           */
/* -------------------------------------------------------------------------- */

/** Default bind host: loopback only. Never widen this implicitly. */
export const DEFAULT_APP_HOST = '127.0.0.1';
/** Default port used when `listen()` receives no explicit port. */
export const DEFAULT_APP_PORT = 8767;
/** Outer request body ceiling for REST and MCP requests (2 MiB). */
export const MAX_APP_BODY_BYTES = 2 * 1024 * 1024;

const MCP_SERVER_NAME = 'minecraft-agent-mux';
const MCP_SERVER_VERSION = '0.1.0';
const MAX_TOOL_NAME_LENGTH = 128;
const MAX_CALLER_FIELD_LENGTH = 128;
const TOOL_AUDIENCES: readonly ToolAudience[] = ['chat', 'worker', 'plugin', 'admin'];

/** Sync-or-async value used by injected callbacks. */
type Awaitable<T> = T | Promise<T>;

export interface HotReloadStatusSnapshot {
  readonly enabled: boolean;
  readonly revision: number;
  readonly supervised: boolean;
  readonly lastReloadAt: number | null;
  readonly lastReason: string | null;
  readonly lastOk: boolean | null;
  readonly lastModules: readonly string[];
  readonly lastError: string | null;
  readonly lastMode: 'in-process' | 'process-restart' | null;
}

/** Optional host hook rebuilding request-bound services from a fresh versioned module graph. */
export type AppServicesRebuilder = (
  importer: VersionedModuleImporter,
  reason: string,
) => Awaitable<AppServerServices>;
/** Optional session control surface exposed under `/api/session/*`. */
export interface SessionControlPort {
  readonly status?: () => Awaitable<unknown>;
  readonly connect?: (input: Record<string, unknown>) => Awaitable<unknown>;
  readonly disconnect?: (input: Record<string, unknown>) => Awaitable<unknown>;
}

/** MCP endpoint options (the endpoint is enabled unless `enabled === false`). */
export interface AppMcpOptions {
  readonly enabled?: boolean;
  /** Default audience for MCP and REST tool calls. Default: `worker`. */
  readonly audience?: ToolAudience;
  /** Base `ToolCallContext` (session, metadata, traceId, ...) for tool calls. */
  readonly defaultContext?: ToolCallContext;
  readonly defaultCaller?: ToolCaller;
  /** Session identity injected into tool calls when the context has none. */
  readonly defaultSession?: SessionIdentity;
  /** Explicit `tools/list` descriptors; overrides `toolRegistry.exportMcpTools`. */
  readonly tools?: readonly McpToolDescriptor[];
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly instructions?: string;
  /** Audience-specific MCP `initialize` instructions; overrides `instructions` when present. */
  readonly instructionsByAudience?: Partial<Record<ToolAudience, string>>;
}

/**
 * Host hook building the per-request tool call context. Fields it sets take
 * precedence over defaults and `x-mc-*` headers; unset fields fall back.
 */
export type AppCallerResolver = (
  request: IncomingMessage,
) => Awaitable<ToolCallContext>;

/** Injected collaborators; created by the composition root, never imported. */
export interface AppServerServices {
  /** Tool execution surface (`ToolRuntime` or a compatible fake). */
  readonly toolRuntime: Pick<ToolRuntime, 'invoke'>;
  /** Registry used for `tools/list` (aliases/JSON Schema export). Optional. */
  readonly toolRegistry?: ToolRegistry;
  /**
   * Dynamic registry resolver evaluated for every MCP request; wins over
   * `toolRegistry` when it returns a registry (e.g. the active session's).
   */
  readonly getToolRegistry?: () => ToolRegistry | undefined;
  /** Explicit MCP tool descriptors when no registry is available. */
  readonly mcpTools?: readonly McpToolDescriptor[];
  readonly map?: MapApiServices;
  readonly layer?: LayerApiServices;
  readonly drone?: DroneApiServices;
  readonly build?: (input: Record<string, unknown>, signal?: AbortSignal) => Awaitable<unknown>;
  readonly idle?: (input: Record<string, unknown>, signal?: AbortSignal) => Awaitable<unknown>;
  readonly session?: SessionControlPort;
  /** Status payload returned under `result` by `GET /api/status`. */
  readonly status?: () => Awaitable<unknown>;
  /** Static WebUI directory (`/`, `/ui`, `/ui/*`). Missing/absent => 404. */
  readonly webRoot?: string;
  readonly logger?: LoggerPort;
  readonly mcp?: AppMcpOptions;
  /** Process owner identity; fills `caller.userId` when not otherwise set. */
  readonly ownerIdentity?: string;
  readonly resolveCaller?: AppCallerResolver;
  /** Optional version reported by `/healthz` and MCP `serverInfo`. */
  readonly version?: string;
  /**
   * Optional host shutdown hook. `POST /api/shutdown` answers `{ ok: true }`
   * first and invokes the hook asynchronously so the response can be flushed.
   */
  readonly shutdown?: () => Awaitable<unknown>;
  /** Rebuilds non-connection runtime modules while preserving the backend connection. */
  readonly reloadRuntime?: (reason: string) => Awaitable<{
    readonly ok: boolean;
    readonly preservedConnection: boolean;
    readonly modules: readonly string[];
    readonly deferred?: boolean;
    readonly error?: string;
  }>;
  /** Rebuilds request-bound service wiring (`app-wiring.ts`) using the shared versioned importer. */
  readonly rebuildServices?: AppServicesRebuilder;
  /** Returns live hot-reload status telemetry for `/healthz` and `GET /api/reload`. */
  readonly getHotReloadStatus?: () => HotReloadStatusSnapshot;
  /** Invoked after every in-process reload attempt (automatic or manual `/api/reload`). */
  readonly onReload?: (result: AppServerReloadResult) => void;
  /** Requests a clean process restart with active session restore. */
  readonly requestProcessRestart?: (reason: string) => Awaitable<unknown>;
}

export interface AppServerOptions {
  readonly host?: string;
  readonly port?: number;
}

export interface AppServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface AppServer {
  readonly server: Server;
  /** Bound `http://host:port` URL; `undefined` before `listen()` / after `close()`. */
  readonly url: string | undefined;
  listen(port?: number, host?: string): Promise<AppServerAddress>;
  /** Reloads request-bound non-connection handlers without closing the server. */
  reload(reason?: string): Promise<AppServerReloadResult>;
  /** Idempotent; closes MCP transports and all sockets, releasing the port. */
  close(): Promise<void>;
}

export interface AppServerReloadResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly reloadedAt: number;
  readonly modules: readonly string[];
  readonly preservedConnection?: boolean;
  readonly deferred?: boolean;
  readonly error?: string;
}

/** Node request listener returned by {@link createAppHandler}. */
export type AppRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export interface AppServerErrorDetail {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
  readonly mode?: string;
  readonly backend?: string;
}

export interface AppServerErrorResponse {
  readonly ok: false;
  readonly error: AppServerErrorDetail;
}

/* -------------------------------------------------------------------------- */
/* Internal errors / small helpers                                            */
/* -------------------------------------------------------------------------- */

/** Client-safe HTTP error turned into the shared error envelope. */
class AppHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    status: number,
    code: string,
    message: string,
    headers: Readonly<Record<string, string>> = {},
  ) {
    super(message);
    this.name = 'AppHttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

class RequestBodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds ${limit} bytes`);
    this.name = 'RequestBodyTooLargeError';
  }
}

class RequestAbortedError extends Error {
  constructor() {
    super('Request was aborted before the body was fully received');
    this.name = 'RequestAbortedError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (typeof error === 'string') return error;
  return 'non-error thrown';
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

function logSafely(services: AppServerServices, level: LogLevel, message: string, extra?: unknown): void {
  const logger = services.logger;
  if (logger === undefined) return;
  try {
    logger[level](message, extra);
  } catch {
    // A logging sink must never break request handling.
  }
}

/* -------------------------------------------------------------------------- */
/* Envelopes                                                                  */
/* -------------------------------------------------------------------------- */

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) headers[name.toLowerCase()] = value;
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const body: AppServerErrorResponse = { ok: false, error: { code, message } };
  return jsonResponse(status, body, extraHeaders);
}

function methodNotAllowed(allowed: readonly string[]): Response {
  return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', {
    allow: allowed.join(', '),
  });
}

/** Protocol-level JSON-RPC error (only used by the `/mcp` endpoint). */
function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return jsonResponse(status, { jsonrpc: '2.0', error: { code, message }, id: null }, extraHeaders);
}

/** Maps a tool-layer `AgentError` code onto the HTTP status of `/api/tool`. */
function statusForAgentError(error: AgentError): number {
  switch (error.code) {
    case 'INVALID_ARGS':
    case 'INVALID_TOOL_NAME':
      return 400;
    case 'AUDIENCE_FORBIDDEN':
    case 'SAFETY_BLOCKED':
      return 403;
    case 'UNKNOWN_TOOL':
      return 404;
    case 'NOT_CONNECTED':
    case 'NOT_IN_WORLD':
    case 'ALREADY_CONNECTED':
    case 'MODE_NOT_AVAILABLE':
    case 'MODE_UNSUPPORTED':
    case 'UNSUPPORTED_BY_MODE':
    case 'CANCELLED':
      return 409;
    case 'SERVER_UNREACHABLE':
    case 'CONNECT_FAILED':
    case 'BACKEND_UNAVAILABLE':
    case 'HEADLESSMC_UNAVAILABLE':
    case 'HEADLESSMC_LAUNCH_FAILED':
      return 502;
    case 'TOOL_NOT_BOUND':
    case 'CAPABILITY_UNAVAILABLE':
      return 503;
    case 'TIMEOUT':
      return 504;
    default:
      return 500;
  }
}

function agentErrorResponse(status: number, error: AgentError): Response {
  // `toJSON()` yields `{ ok:false, error:{ code, message, details?, mode?, backend? } }`.
  return jsonResponse(status, error.toJSON());
}

/* -------------------------------------------------------------------------- */
/* Node <-> WHATWG adapter                                                    */
/* -------------------------------------------------------------------------- */

function parseRequestUrl(req: IncomingMessage): URL {
  const raw = req.url ?? '/';
  try {
    // Fixed local base: never trust the Host header for URL construction.
    return new URL(raw, 'http://localhost');
  } catch {
    throw new AppHttpError(400, 'INVALID_ARGS', 'Invalid request URL');
  }
}

function buildWebHeaders(rawHeaders: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.append(name, value);
    }
  }
  return headers;
}

function buildWebRequest(
  url: URL,
  method: string,
  rawHeaders: IncomingHttpHeaders,
  body: Uint8Array | undefined,
  signal: AbortSignal,
): Request {
  return new Request(url.href, {
    method,
    headers: buildWebHeaders(rawHeaders),
    signal,
    ...(body !== undefined ? { body } : {}),
  });
}

/**
 * Buffers a Node request body up to `limit` bytes. The outer ceiling is a
 * safety net; sub-APIs (layer-api JSON parser) keep their own smaller limits.
 */
function readBodyWithLimit(req: IncomingMessage, limit: number): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const declaredRaw = req.headers['content-length'];
    const declared = typeof declaredRaw === 'string' ? Number(declaredRaw) : Number.NaN;
    if (Number.isFinite(declared) && declared > limit) {
      // Drain without buffering; the caller sends 413 with `connection: close`.
      req.resume();
      reject(new RequestBodyTooLargeError(limit));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    function cleanup(): void {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    }

    function fail(error: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }

    function onData(chunk: Buffer): void {
      if (settled) return;
      total += chunk.byteLength;
      if (total > limit) {
        // Keep draining (not buffering) so the 413 response can still be written.
        req.off('data', onData);
        req.resume();
        fail(new RequestBodyTooLargeError(limit));
        return;
      }
      chunks.push(chunk);
    }

    function onEnd(): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(new Uint8Array(Buffer.concat(chunks, total)));
    }

    function onError(error: Error): void {
      fail(error);
    }

    function onAborted(): void {
      fail(new RequestAbortedError());
    }

    function onClose(): void {
      if (req.complete) {
        onEnd();
      } else {
        fail(new RequestAbortedError());
      }
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function waitForDrain(res: ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

function waitForResponseEnd(res: ServerResponse): Promise<void> {
  if (res.writableFinished || res.destroyed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      res.off('finish', done);
      res.off('close', done);
      resolve();
    };
    res.once('finish', done);
    res.once('close', done);
  });
}

/**
 * Writes a WHATWG `Response` to a Node `ServerResponse`, streaming the body
 * (so SSE and PNG payloads pass through without buffering). A client abort
 * cancels the upstream body, which releases SSE subscriptions/timers.
 */
function responseGone(res: ServerResponse): boolean {
  return res.destroyed || res.writableEnded;
}

function isStreamClosed(state: { readonly clientClosed: boolean }): boolean {
  return state.clientClosed;
}

async function writeNodeResponse(
  res: ServerResponse,
  response: Response,
  method: string,
): Promise<void> {
  if (responseGone(res)) {
    if (response.body !== null) {
      try {
        await response.body.cancel();
      } catch {
        // The connection is already gone; nothing to clean up client-side.
      }
    }
    return;
  }
  if (!res.headersSent) {
    res.statusCode = response.status;
    for (const [name, value] of response.headers) {
      if (name.toLowerCase() === 'set-cookie') continue;
      res.setHeader(name, value);
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) res.setHeader('set-cookie', cookies);
  }
  const body = response.body;
  if (body === null || method === 'HEAD' || response.status === 204 || response.status === 304) {
    if (body !== null) {
      try {
        await body.cancel();
      } catch {
        // Ignore cancel failures on an already-errored stream.
      }
    }
    res.end();
    await waitForResponseEnd(res);
    return;
  }
  res.flushHeaders();
  const reader = body.getReader();
  const streamState: { clientClosed: boolean } = { clientClosed: false };
  const onClose = (): void => {
    streamState.clientClosed = true;
    // Break out of a pending read (e.g. an idle SSE stream) and release resources.
    void reader.cancel().catch(() => undefined);
  };
  res.once('close', onClose);
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      if (isStreamClosed(streamState) || responseGone(res)) break;
      if (!res.write(result.value)) await waitForDrain(res);
      if (responseGone(res)) break;
    }
  } catch {
    // Client went away mid-write; `close`/`end` cleanup below is enough.
  } finally {
    res.off('close', onClose);
    try {
      await reader.cancel();
    } catch {
      // Stream already closed or errored.
    }
    if (!res.writableEnded) res.end();
  }
  await waitForResponseEnd(res);
}

async function safeWriteResponse(
  services: AppServerServices,
  res: ServerResponse,
  response: Response,
  method: string,
): Promise<void> {
  try {
    await writeNodeResponse(res, response, method);
  } catch (error) {
    logSafely(services, 'warn', 'http app response write failed', { error: describeError(error) });
    try {
      res.destroy();
    } catch {
      // Socket already gone.
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Caller / tool context resolution                                           */
/* -------------------------------------------------------------------------- */

function readSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

function readCallerHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = readSingleHeader(req, name);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_CALLER_FIELD_LENGTH || hasControlCharacters(trimmed)) {
    throw new AppHttpError(400, 'INVALID_ARGS', `"${name}" header is invalid`);
  }
  return trimmed;
}

function readAudienceHeader(req: IncomingMessage): ToolAudience | undefined {
  const raw = readSingleHeader(req, 'x-mc-audience');
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  const matched = TOOL_AUDIENCES.find((audience) => audience === normalized);
  if (matched === undefined) {
    throw new AppHttpError(
      400,
      'INVALID_ARGS',
      '"x-mc-audience" must be one of: chat, worker, plugin, admin',
    );
  }
  return matched;
}

/**
 * Resolves the per-call `ToolCallContext`.
 *
 * Precedence (later wins for defined fields):
 *   `mcp.defaultContext` -> `mcp.defaultCaller`/`defaultSession`/`audience`
 *   -> `x-mc-audience`/`x-mc-identity`/`x-mc-session-id`/`x-mc-user-id`
 *   -> `resolveCaller(req)`.
 * The final audience defaults to `worker` and is always written to both
 * `ctx.audience` and `ctx.caller.audience`, so `ToolRuntime` audience checks
 * are never bypassed.
 */
async function resolveToolContext(
  req: IncomingMessage,
  services: AppServerServices,
  source: 'http' | 'mcp',
  signal?: AbortSignal,
): Promise<ToolCallContext> {
  const mcpOptions = services.mcp;
  const base: ToolCallContext = mcpOptions?.defaultContext ?? {};
  let caller: ToolCaller = { ...(base.caller ?? {}), ...(mcpOptions?.defaultCaller ?? {}) };
  let audience: ToolAudience | undefined = base.audience ?? caller.audience ?? mcpOptions?.audience;
  let session: SessionIdentity | undefined = base.session ?? mcpOptions?.defaultSession;

  const headerAudience = readAudienceHeader(req);
  if (headerAudience !== undefined) audience = headerAudience;
  const headerIdentity = readCallerHeader(req, 'x-mc-identity');
  const headerSessionId = readCallerHeader(req, 'x-mc-session-id');
  const headerUserId = readCallerHeader(req, 'x-mc-user-id');
  caller = {
    ...caller,
    ...(headerIdentity !== undefined ? { id: headerIdentity } : {}),
    ...(headerSessionId !== undefined ? { sessionId: headerSessionId } : {}),
    ...(headerUserId !== undefined ? { userId: headerUserId } : {}),
  };
  const owner = services.ownerIdentity?.trim();
  if (caller.userId === undefined && owner !== undefined && owner !== '') {
    caller = { ...caller, userId: owner };
  }

  let resolved: ToolCallContext | undefined;
  const resolver = services.resolveCaller;
  if (resolver !== undefined) {
    resolved = await resolver(req);
    if (resolved.caller !== undefined) caller = { ...caller, ...resolved.caller };
    if (resolved.caller?.audience !== undefined) audience = resolved.caller.audience;
    if (resolved.audience !== undefined) audience = resolved.audience;
    if (resolved.session !== undefined) session = resolved.session;
  }

  const effectiveAudience: ToolAudience = audience ?? caller.audience ?? 'worker';
  const finalCaller: ToolCaller = {
    ...caller,
    audience: effectiveAudience,
    source: caller.source ?? (source === 'mcp' ? 'mcp' : 'http'),
  };
  return {
    ...base,
    ...(resolved ?? {}),
    audience: effectiveAudience,
    caller: finalCaller,
    ...(session !== undefined ? { session } : {}),
    ...(signal !== undefined ? { signal } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* REST handlers                                                              */
/* -------------------------------------------------------------------------- */

async function readBoundedBuffer(request: Request, maxBytes: number): Promise<ArrayBuffer> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      throw new AppHttpError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`);
    }
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await request.arrayBuffer();
  } catch {
    throw new AppHttpError(400, 'INVALID_ARGS', 'Request body could not be read');
  }
  if (buffer.byteLength > maxBytes) {
    throw new AppHttpError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`);
  }
  return buffer;
}

function parseJsonBuffer(buffer: ArrayBuffer): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new AppHttpError(400, 'INVALID_ARGS', 'Request body must be valid UTF-8 JSON');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AppHttpError(400, 'INVALID_ARGS', 'Request body must be valid JSON');
  }
}

async function readJsonObjectBody(
  request: Request,
  what: string,
  maxBytes: number = MAX_APP_BODY_BYTES,
  allowEmpty = false,
): Promise<Record<string, unknown>> {
  const buffer = await readBoundedBuffer(request, maxBytes);
  if (buffer.byteLength === 0) {
    if (allowEmpty) return {};
    throw new AppHttpError(400, 'INVALID_ARGS', 'Request body must be valid JSON');
  }
  const body = parseJsonBuffer(buffer);
  if (!isRecord(body)) {
    throw new AppHttpError(400, 'INVALID_ARGS', `${what} body must be a JSON object`);
  }
  return body;
}

async function handleStatus(services: AppServerServices): Promise<Response> {
  const provider = services.status;
  if (provider === undefined) return jsonResponse(200, { ok: true });
  const result: unknown = await provider();
  return jsonResponse(200, { ok: true, result: result ?? null });
}

async function handleBuildRequest(
  services: AppServerServices,
  request: Request,
): Promise<Response> {
  const handler = services.build;
  if (handler === undefined) {
    return errorResponse(503, 'BUILD_UNAVAILABLE', 'Building API is not configured');
  }
  const body = await readJsonObjectBody(request, 'Build', MAX_APP_BODY_BYTES, true);
  const result: unknown = await handler(body, request.signal);
  return jsonResponse(200, { ok: true, result: result ?? null });
}

async function handleSessionRequest(
  services: AppServerServices,
  action: 'status' | 'connect' | 'disconnect',
  request: Request,
): Promise<Response> {
  const session = services.session;
  if (session === undefined) {
    return errorResponse(503, 'SESSION_UNAVAILABLE', 'Session control is not configured');
  }
  if (action === 'status') {
    const status = session.status;
    if (status === undefined) {
      return errorResponse(501, 'NOT_IMPLEMENTED', 'Session status is not supported');
    }
    const result: unknown = await status();
    return jsonResponse(200, { ok: true, result: result ?? null });
  }
  const handler = action === 'connect' ? session.connect : session.disconnect;
  if (handler === undefined) {
    return errorResponse(501, 'NOT_IMPLEMENTED', `Session ${action} is not supported`);
  }
  const body = await readJsonObjectBody(request, `Session ${action}`, MAX_APP_BODY_BYTES, true);
  const result: unknown = await handler(body);
  return jsonResponse(200, { ok: true, result: result ?? null });
}

function handleShutdownRequest(services: AppServerServices): Response {
  const shutdown = services.shutdown;
  if (shutdown === undefined) {
    return errorResponse(501, 'NOT_IMPLEMENTED', 'Shutdown is not supported');
  }
  // Let the small 200 response reach the socket before the host starts closing
  // the HTTP server and its sockets.
  setTimeout((): void => {
    void Promise.resolve()
      .then(shutdown)
      .catch((error: unknown) => {
        logSafely(services, 'warn', 'shutdown callback failed', { error: describeError(error) });
      });
  }, 10);
  return jsonResponse(200, { ok: true });
}

async function handleToolRequest(
  services: AppServerServices,
  request: Request,
  nodeReq: IncomingMessage,
): Promise<Response> {
  const body = await readJsonObjectBody(request, 'Tool');
  const rawName = body['tool'] ?? body['name'];
  if (typeof rawName !== 'string' || rawName.trim() === '') {
    throw new AppHttpError(
      400,
      'INVALID_ARGS',
      '"tool" is required (e.g. "mc_status", "status")',
    );
  }
  const toolName = rawName.trim();
  if (toolName.length > MAX_TOOL_NAME_LENGTH || hasControlCharacters(toolName)) {
    throw new AppHttpError(400, 'INVALID_ARGS', '"tool" is not a valid tool name');
  }
  const args: unknown = body['args'] ?? {};

  let ctx: ToolCallContext;
  try {
    ctx = await resolveToolContext(nodeReq, services, 'http');
  } catch (error) {
    if (error instanceof AppHttpError || error instanceof AgentError) throw error;
    logSafely(services, 'error', 'http tool caller resolution failed', {
      error: describeError(error),
    });
    throw new AppHttpError(500, 'INTERNAL_ERROR', 'Internal server error');
  }
  const callCtx: ToolCallContext = { ...ctx, signal: ctx.signal ?? request.signal };

  try {
    const result = await services.toolRuntime.invoke(toolName, args, callCtx);
    return jsonResponse(200, { ok: true, result });
  } catch (error) {
    if (error instanceof AgentError) {
      logSafely(services, 'warn', 'http tool call failed', {
        tool: toolName,
        code: error.code,
        message: error.message,
      });
      return agentErrorResponse(statusForAgentError(error), error);
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Static WebUI (`webRoot` only)                                               */
/* -------------------------------------------------------------------------- */

function resolveWebRoot(webRoot: string | undefined): string | undefined {
  if (webRoot === undefined) return undefined;
  const trimmed = webRoot.trim();
  if (trimmed === '') return undefined;
  try {
    const resolved = path.resolve(trimmed);
    if (!statSync(resolved).isDirectory()) return undefined;
    return realpathSync(resolved);
  } catch {
    return undefined;
  }
}

function isInsideDirectory(root: string, candidate: string): boolean {
  // Windows paths are case-insensitive: realpathSync and fs.promises.realpath can
  // disagree on drive-letter casing (d:\ vs D:\) when cwd has a lowercase drive.
  const fold = (value: string): string => {
    const normalized = path.resolve(value).replace(/^\\\\\?\\/, '');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const r = fold(root);
  const c = fold(candidate);
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return c.startsWith(prefix);
}

function contentTypeForPath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
    case '.map':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.ico':
      return 'image/x-icon';
    case '.wasm':
      return 'application/wasm';
    case '.woff':
      return 'font/woff';
    case '.woff2':
      return 'font/woff2';
    case '.ttf':
      return 'font/ttf';
    case '.txt':
      return 'text/plain; charset=utf-8';
    case '.webmanifest':
      return 'application/manifest+json; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

async function handleStaticRequest(
  services: AppServerServices,
  webRoot: string | undefined,
  pathname: string,
  method: string,
  allowRootRelative = false,
): Promise<Response> {
  if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
  if (webRoot === undefined) return errorResponse(404, 'NOT_FOUND', 'Not found');

  let relative: string;
  if (pathname === '/' || pathname === '/ui' || pathname === '/ui/') {
    relative = 'index.html';
  } else if (pathname.startsWith('/ui/')) {
    relative = pathname.slice('/ui/'.length);
  } else if (allowRootRelative && pathname.startsWith('/')) {
    relative = pathname.slice(1);
  } else {
    return errorResponse(404, 'NOT_FOUND', 'Not found');
  }

  const segments: string[] = [];
  for (const rawSegment of relative.split('/')) {
    if (rawSegment === '') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return errorResponse(400, 'INVALID_ARGS', 'Invalid URL encoding');
    }
    if (
      decoded === '.'
      || decoded === '..'
      || decoded.includes('/')
      || decoded.includes('\\')
      || decoded.includes('\0')
    ) {
      return errorResponse(403, 'FORBIDDEN', 'Forbidden path');
    }
    segments.push(decoded);
  }
  if (segments.length === 0) return errorResponse(404, 'NOT_FOUND', 'Not found');

  const candidate = path.resolve(webRoot, ...segments);
  if (!isInsideDirectory(webRoot, candidate)) {
    return errorResponse(403, 'FORBIDDEN', 'Forbidden path');
  }
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return errorResponse(404, 'NOT_FOUND', 'Not found');
  }
  // Symlinks inside webRoot must not escape the directory either.
  if (!isInsideDirectory(webRoot, real)) return errorResponse(403, 'FORBIDDEN', 'Forbidden path');
  try {
    const info = await stat(real);
    if (!info.isFile()) return errorResponse(404, 'NOT_FOUND', 'Not found');
  } catch {
    return errorResponse(404, 'NOT_FOUND', 'Not found');
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(real);
  } catch (error) {
    logSafely(services, 'warn', 'static web file read failed', { error: describeError(error) });
    return errorResponse(404, 'NOT_FOUND', 'Not found');
  }
  const headers: Record<string, string> = {
    'content-type': contentTypeForPath(real),
    'content-length': String(bytes.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  return new Response(method === 'HEAD' ? null : new Uint8Array(bytes), { status: 200, headers });
}

/* -------------------------------------------------------------------------- */
/* MCP Streamable HTTP (stateless: one protocol server + transport per POST)  */
/* -------------------------------------------------------------------------- */

const PERMISSIVE_INPUT_SCHEMA = z.looseObject({});

interface McpToolRegistration {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly annotations: ToolAnnotations;
}

interface McpToolExtra {
  readonly signal?: AbortSignal;
}

/** Converts a JSON Schema descriptor back to Zod for SDK registration. */
function descriptorInputSchema(
  descriptor: McpToolDescriptor,
  services: AppServerServices,
): z.ZodType {
  try {
    return z.fromJSONSchema(descriptor.inputSchema);
  } catch (error) {
    logSafely(services, 'warn', 'mcp explicit tool schema conversion failed', {
      tool: descriptor.name,
      error: describeError(error),
    });
    return PERMISSIVE_INPUT_SCHEMA;
  }
}

function listMcpRegistrations(
  services: AppServerServices,
  audience: ToolAudience,
): readonly McpToolRegistration[] {
  const explicit = services.mcp?.tools ?? services.mcpTools;
  if (explicit !== undefined) {
    return explicit.map((descriptor): McpToolRegistration => ({
      name: descriptor.name,
      title: descriptor.title,
      description: descriptor.description,
      inputSchema: descriptorInputSchema(descriptor, services),
      annotations: { ...descriptor.annotations },
    }));
  }
  let registry: ToolRegistry | undefined;
  try {
    registry = services.getToolRegistry?.() ?? services.toolRegistry;
  } catch (error) {
    logSafely(services, 'error', 'mcp tool registry resolution failed', { error: describeError(error) });
    return [];
  }
  if (registry === undefined) return [];
  let definitions: readonly AnyToolDefinition[];
  try {
    const candidates = registry.list({ audiences: [audience] });
    // Mirror the generated tool profiles: audience metadata plus the hard
    // blocks (worker/plugin never see chat/connect/disconnect, etc.).
    const allowed = new Set<string>(getAudienceToolNames(audience, candidates));
    definitions = candidates.filter((definition) => allowed.has(definition.name));
  } catch (error) {
    logSafely(services, 'error', 'mcp tools/list export failed', { error: describeError(error) });
    return [];
  }
  return definitions.map((definition): McpToolRegistration => ({
    name: definition.mcpName,
    title: definition.title,
    description: definition.description,
    inputSchema: definition.inputSchema,
    annotations: { ...definition.annotations },
  }));
}

function toMcpCallToolResult(result: ToolCallResult): CallToolResult {
  const content = result.content.map((block): CallToolResult['content'][number] =>
    block.type === 'text'
      ? { type: 'text', text: block.text }
      : { type: 'image', data: block.data, mimeType: block.mimeType },
  );
  const structured = isRecord(result.structured) ? result.structured : undefined;
  return {
    content,
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
  };
}

function mcpErrorResult(error: AgentError): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(error.toJSON()) }],
    isError: true,
  };
}

function createMcpProtocolServer(
  services: AppServerServices,
  ctx: ToolCallContext,
): McpServer {
  const options = services.mcp;
  const audience: ToolAudience = ctx.audience ?? ctx.caller?.audience ?? 'worker';
  const instructions = options?.instructionsByAudience?.[audience] ?? options?.instructions;
  const server = new McpServer(
    {
      name: options?.serverName ?? MCP_SERVER_NAME,
      version: options?.serverVersion ?? services.version ?? MCP_SERVER_VERSION,
    },
    instructions !== undefined ? { instructions } : {},
  );
  const registrations = listMcpRegistrations(services, audience);
  if (registrations.length === 0) {
    // The SDK registers `tools/list` + `tools/call` lazily on the first
    // registered tool; a throwaway registration keeps an empty catalogue
    // answering `tools/list` with `[]` instead of JSON-RPC "Method not found".
    server
      .registerTool('mc_init', { description: 'internal initialization placeholder' }, () => ({
        content: [],
      }))
      .remove();
  }
  for (const registration of registrations) {
    const handler = async (args: unknown, extra: McpToolExtra): Promise<CallToolResult> => {
      const callCtx: ToolCallContext = extra.signal !== undefined
        ? { ...ctx, signal: ctx.signal ?? extra.signal }
        : ctx;
      try {
        const result = await services.toolRuntime.invoke(registration.name, args ?? {}, callCtx);
        return toMcpCallToolResult(result);
      } catch (error) {
        if (error instanceof AgentError) {
          logSafely(services, 'warn', 'mcp tool call failed', {
            tool: registration.name,
            code: error.code,
            message: error.message,
          });
          return mcpErrorResult(error);
        }
        logSafely(services, 'error', 'mcp tool call failed unexpectedly', {
          tool: registration.name,
          error: describeError(error),
        });
        return mcpErrorResult(toAgentError(error, 'INTERNAL_ERROR'));
      }
    };
    try {
      server.registerTool(
        registration.name,
        {
          title: registration.title,
          description: registration.description,
          inputSchema: registration.inputSchema,
          annotations: { ...registration.annotations },
        },
        handler,
      );
    } catch (error) {
      // A bad tool name must not take down the whole endpoint (e.g. duplicates).
      logSafely(services, 'warn', 'mcp tool registration failed', {
        tool: registration.name,
        error: describeError(error),
      });
    }
  }
  return server;
}

async function handleMcpRequest(
  services: AppServerServices,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
): Promise<void> {
  if (services.mcp?.enabled === false) {
    await writeNodeResponse(res, errorResponse(404, 'NOT_FOUND', 'MCP endpoint is disabled'), method);
    return;
  }
  if (method !== 'POST') {
    // Stateless mode has no standalone GET/DELETE session stream.
    await writeNodeResponse(
      res,
      jsonRpcErrorResponse(
        405,
        -32000,
        'Method not allowed: this stateless MCP endpoint accepts POST only',
        { allow: 'POST' },
      ),
      method,
    );
    return;
  }

  let parsed: unknown;
  try {
    const bytes = await readBodyWithLimit(req, MAX_APP_BODY_BYTES);
    if (bytes.byteLength === 0) {
      await writeNodeResponse(
        res,
        jsonRpcErrorResponse(400, -32700, 'Parse error: empty request body'),
        method,
      );
      return;
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      await writeNodeResponse(
        res,
        jsonRpcErrorResponse(400, -32700, 'Parse error: request body is not valid UTF-8'),
        method,
      );
      return;
    }
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      await writeNodeResponse(
        res,
        jsonRpcErrorResponse(400, -32700, 'Parse error: invalid JSON'),
        method,
      );
      return;
    }
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      req.resume();
      await writeNodeResponse(
        res,
        jsonRpcErrorResponse(413, -32600, error.message, { connection: 'close' }),
        method,
      );
      return;
    }
    throw error;
  }

  let ctx: ToolCallContext;
  try {
    ctx = await resolveToolContext(req, services, 'mcp');
  } catch (error) {
    if (error instanceof AppHttpError) {
      await writeNodeResponse(res, jsonRpcErrorResponse(400, -32602, error.message), method);
      return;
    }
    if (error instanceof AgentError) {
      await writeNodeResponse(res, jsonRpcErrorResponse(400, -32602, error.message), method);
      return;
    }
    throw error;
  }
  const protocolServer = createMcpProtocolServer(services, ctx);
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  transport.onerror = (error: Error): void => {
    logSafely(services, 'warn', 'mcp transport error', { error: describeError(error) });
  };
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    try {
      await transport.close();
    } catch (error) {
      logSafely(services, 'warn', 'mcp transport close failed', { error: describeError(error) });
    }
    try {
      await protocolServer.close();
    } catch (error) {
      logSafely(services, 'warn', 'mcp protocol server close failed', {
        error: describeError(error),
      });
    }
  };
  res.once('close', () => {
    void cleanup();
  });
  // JSON-RPC replies are never cacheable either; set before the SDK writes headers.
  res.setHeader('cache-control', 'no-store');
  try {
    await protocolServer.connect(transport);
    await transport.handleRequest(req, res, parsed);
  } catch (error) {
    logSafely(services, 'error', 'mcp request handling failed', { error: describeError(error) });
    if (!res.headersSent && !res.writableEnded) {
      await writeNodeResponse(res, jsonRpcErrorResponse(500, -32603, 'Internal error'), method);
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    await cleanup();
  }
}

/* -------------------------------------------------------------------------- */
/* Top-level routing                                                          */
/* -------------------------------------------------------------------------- */

interface AppHandlerInternals {
  readonly mapHandler: ((request: Request) => Promise<Response>) | undefined;
  readonly layerHandler: ((request: Request) => Promise<Response>) | undefined;
  readonly droneHandler: ((request: Request) => Promise<Response>) | undefined;
  readonly webRoot: string | undefined;
  readonly startedAt: number;
  reload?: (reason?: string) => Promise<AppServerReloadResult>;
}

export interface CreateAppHandlerOptions {
  readonly startedAt?: number;
  readonly reload?: (reason?: string) => Promise<AppServerReloadResult>;
}

function createAppHandlerInternals(
  services: AppServerServices,
  options: CreateAppHandlerOptions = {},
): AppHandlerInternals {
  return {
    mapHandler: services.map !== undefined ? createMapApiHandler(services.map) : undefined,
    layerHandler: services.layer !== undefined ? createLayerApiHandler(services.layer) : undefined,
    droneHandler: services.drone !== undefined ? createDroneApiHandler(services.drone) : undefined,
    webRoot: resolveWebRoot(services.webRoot),
    startedAt: options.startedAt ?? Date.now(),
    ...(options.reload !== undefined ? { reload: options.reload } : {}),
  };
}

function isLayerPath(pathname: string): boolean {
  return (
    pathname === '/api/layers'
    || pathname.startsWith('/api/layers/')
    || pathname.startsWith('/api/context/')
    || pathname === '/api/presets'
    || pathname.startsWith('/api/presets/')
  );
}

function isStaticPath(pathname: string): boolean {
  return pathname === '/' || pathname === '/ui' || pathname === '/ui/' || pathname.startsWith('/ui/');
}

async function forwardToSubApi(
  services: AppServerServices,
  kind: 'map' | 'layer' | 'drone',
  handler: ((request: Request) => Promise<Response>) | undefined,
  request: Request,
): Promise<Response> {
  if (handler === undefined) {
    if (kind === 'map') return errorResponse(503, 'MAP_UNAVAILABLE', 'Map API is not configured');
    if (kind === 'drone') return errorResponse(503, 'DRONE_UNAVAILABLE', 'Drone API is not configured');
    return errorResponse(503, 'LAYER_UNAVAILABLE', 'Layer API is not configured');
  }
  try {
    return await handler(request);
  } catch (error) {
    // The sub-APIs are designed never to throw; this is defense in depth.
    logSafely(services, 'error', `http ${kind} api handler failed`, {
      error: describeError(error),
    });
    return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

async function routeAppRequest(
  services: AppServerServices,
  internals: AppHandlerInternals,
  request: Request,
  nodeReq: IncomingMessage,
  method: string,
  url: URL,
): Promise<Response> {
  const pathname = url.pathname;
  switch (pathname) {
    case '/healthz': {
      if (method !== 'GET') return methodNotAllowed(['GET']);
      const hotReload = services.getHotReloadStatus?.();
      return jsonResponse(200, {
        ok: true,
        name: 'minecraft-agent-mux',
        phase: 'http-app-server',
        pid: process.pid,
        ...(services.version !== undefined ? { version: services.version } : {}),
        uptimeMs: Math.max(0, Date.now() - internals.startedAt),
        ...(hotReload !== undefined ? { hotReload } : {}),
      });
    }
    case '/api/status': {
      if (method !== 'GET') return methodNotAllowed(['GET']);
      return await handleStatus(services);
    }
    case '/api/tool': {
      if (method !== 'POST') return methodNotAllowed(['POST']);
      return await handleToolRequest(services, request, nodeReq);
    }
    case '/api/build': {
      if (method !== 'POST') return methodNotAllowed(['POST']);
      return await handleBuildRequest(services, request);
    }
    case '/api/idle': {
      if (services.idle === undefined) return errorResponse(503, 'CAPABILITY_UNAVAILABLE', 'Idle controller unavailable');
      if (method === 'GET') {
        try {
          return jsonResponse(200, await services.idle({ action: 'status' }));
        } catch (error: unknown) {
          return errorResponse(500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
        }
      }
      if (method === 'POST') {
        try {
          const body = await readJsonObjectBody(request, 'idle');
          return jsonResponse(200, await services.idle(body));
        } catch (error: unknown) {
          return error instanceof AppHttpError
            ? errorResponse(error.status, error.code, error.message)
            : errorResponse(400, 'INVALID_ARGS', error instanceof Error ? error.message : String(error));
        }
      }
      return methodNotAllowed(['GET', 'POST']);
    }
    case '/api/session/status': {
      if (method !== 'GET') return methodNotAllowed(['GET']);
      return await handleSessionRequest(services, 'status', request);
    }
    case '/api/session/connect': {
      if (method !== 'POST') return methodNotAllowed(['POST']);
      return await handleSessionRequest(services, 'connect', request);
    }
    case '/api/session/disconnect': {
      if (method !== 'POST') return methodNotAllowed(['POST']);
      return await handleSessionRequest(services, 'disconnect', request);
    }
    case '/api/shutdown': {
      if (method !== 'POST') return methodNotAllowed(['POST']);
      return handleShutdownRequest(services);
    }
    case '/api/reload': {
      if (method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          hotReload: services.getHotReloadStatus?.() ?? null,
        });
      }
      if (method !== 'POST') return methodNotAllowed(['GET', 'POST']);
      if (internals.reload === undefined) {
        return errorResponse(503, 'RELOAD_UNAVAILABLE', 'In-process hot reload is not configured');
      }
      let reason = 'manual /api/reload';
      let forceRestart = false;
      try {
        const text = await request.text();
        if (text.trim() !== '') {
          const parsed: unknown = JSON.parse(text);
          if (isRecord(parsed)) {
            if (typeof parsed['reason'] === 'string' && parsed['reason'].trim() !== '') {
              reason = parsed['reason'].trim();
            }
            if (parsed['forceRestart'] === true) forceRestart = true;
          }
        }
      } catch {
        // Ignore optional body parse failures and proceed with default reason.
      }
      if (forceRestart) {
        if (services.requestProcessRestart === undefined) {
          return errorResponse(501, 'NOT_IMPLEMENTED', 'Process restart is not configured');
        }
        setTimeout((): void => {
          void Promise.resolve(services.requestProcessRestart?.(reason)).catch((err: unknown) => {
            logSafely(services, 'error', 'requested process restart failed', { error: describeError(err) });
          });
        }, 25);
        return jsonResponse(202, { ok: true, restarting: true, reason });
      }
      return jsonResponse(200, await internals.reload(reason));
    }
    case '/mcp':
      return jsonRpcErrorResponse(405, -32000, 'Method not allowed: use POST', { allow: 'POST' });
    default:
      break;
  }

  if (pathname === '/api/map' || pathname.startsWith('/api/map/')) {
    return await forwardToSubApi(services, 'map', internals.mapHandler, request);
  }
  if (pathname === '/api/drone' || pathname.startsWith('/api/drone/')) {
    return await forwardToSubApi(services, 'drone', internals.droneHandler, request);
  }
  if (isLayerPath(pathname)) {
    return await forwardToSubApi(services, 'layer', internals.layerHandler, request);
  }
  if (isStaticPath(pathname)) {
    return await handleStaticRequest(services, internals.webRoot, pathname, method);
  }
  if (
    internals.webRoot !== undefined
    && (method === 'GET' || method === 'HEAD')
    && pathname.startsWith('/')
    && !pathname.startsWith('/api/')
  ) {
    const assetResponse = await handleStaticRequest(services, internals.webRoot, pathname, method, true);
    if (assetResponse.status !== 404) return assetResponse;
  }
  return errorResponse(404, 'NOT_FOUND', 'Route not found');
}

/* -------------------------------------------------------------------------- */
/* Node request listener                                                      */
/* -------------------------------------------------------------------------- */

async function handleNodeRequest(
  services: AppServerServices,
  internals: AppHandlerInternals,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  let url: URL;
  try {
    url = parseRequestUrl(req);
  } catch {
    await safeWriteResponse(
      services,
      res,
      errorResponse(400, 'INVALID_ARGS', 'Invalid request URL'),
      method,
    );
    return;
  }

  if (url.pathname === '/mcp') {
    try {
      await handleMcpRequest(services, req, res, method);
    } catch (error) {
      logSafely(services, 'error', 'http mcp request failed', { error: describeError(error) });
      if (!res.headersSent && !res.writableEnded) {
        await safeWriteResponse(
          services,
          res,
          jsonRpcErrorResponse(500, -32603, 'Internal error'),
          method,
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    }
    return;
  }

  const abort = new AbortController();
  const onClose = (): void => {
    if (!res.writableFinished) abort.abort();
  };
  res.once('close', onClose);
  try {
    let body: Uint8Array | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        body = await readBodyWithLimit(req, MAX_APP_BODY_BYTES);
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          req.resume();
          await safeWriteResponse(
            services,
            res,
            errorResponse(413, 'PAYLOAD_TOO_LARGE', error.message, { connection: 'close' }),
            method,
          );
          return;
        }
        if (error instanceof RequestAbortedError) return;
        throw error;
      }
    }
    const request = buildWebRequest(url, method, req.headers, body, abort.signal);
    const response = await routeAppRequest(services, internals, request, req, method, url);
    await writeNodeResponse(res, response, method);
  } catch (error) {
    if (error instanceof AppHttpError) {
      await safeWriteResponse(
        services,
        res,
        errorResponse(error.status, error.code, error.message, error.headers),
        method,
      );
    } else if (error instanceof AgentError) {
      logSafely(services, 'warn', 'http app request failed', {
        method,
        path: url.pathname,
        code: error.code,
        message: error.message,
      });
      await safeWriteResponse(
        services,
        res,
        agentErrorResponse(statusForAgentError(error), error),
        method,
      );
    } else if (error instanceof RequestAbortedError) {
      // Client is already gone; nothing left to answer.
    } else {
      logSafely(services, 'error', 'http app request failed', {
        method,
        path: url.pathname,
        error: describeError(error),
      });
      await safeWriteResponse(
        services,
        res,
        errorResponse(500, 'INTERNAL_ERROR', 'Internal server error'),
        method,
      );
    }
  } finally {
    res.off('close', onClose);
  }
}

/**
 * Builds the Node request listener. All routing state (bound sub-API handlers,
 * resolved web root, start time) is captured per call; no module-level state.
 */
export function createAppHandler(
  services: AppServerServices,
  options: CreateAppHandlerOptions = {},
): AppRequestHandler {
  const internals = createAppHandlerInternals(services, options);
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    await handleNodeRequest(services, internals, req, res);
  };
}

function formatUrlHost(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

interface ReloadableAppServerModule {
  readonly createAppHandler: (
    services: AppServerServices,
    options?: CreateAppHandlerOptions,
  ) => AppRequestHandler;
}

/**
 * Creates (but does not bind) the app HTTP server. `options.host`/`port` are
 * the defaults used by `listen()`; call `listen()` to bind (defaults:
 * `127.0.0.1:8767`, pass `port: 0` for an ephemeral port).
 */
export function createAppServer(
  services: AppServerServices,
  options: AppServerOptions = {},
): Promise<AppServer> {
  const startedAt = Date.now();
  let currentServices = services;
  const defaultHost = options.host ?? DEFAULT_APP_HOST;
  const defaultPort = options.port ?? DEFAULT_APP_PORT;
  let bound: AppServerAddress | undefined;
  let listenPromise: Promise<AppServerAddress> | null = null;
  let closePromise: Promise<void> | null = null;
  let reloadPromise: Promise<AppServerReloadResult> | null = null;
  let closed = false;

  const reload = (reason = 'automatic file change'): Promise<AppServerReloadResult> => {
    if (closed) {
      return Promise.resolve({
        ok: false,
        reason,
        reloadedAt: Date.now(),
        modules: [],
        error: 'App server has been closed',
      });
    }
    if (reloadPromise !== null) return reloadPromise;
    reloadPromise = (async (): Promise<AppServerReloadResult> => {
      let importer: ReturnType<typeof createVersionedModuleImporter> | undefined;
      try {
        const runtimeReload = await currentServices.reloadRuntime?.(reason);
        if (runtimeReload?.ok === false) return { ...runtimeReload, reason, reloadedAt: Date.now() };
        importer = createVersionedModuleImporter();
        const rebuiltServices = currentServices.rebuildServices !== undefined
          ? await currentServices.rebuildServices(importer, reason)
          : currentServices;
        const nextServices: AppServerServices = {
          ...rebuiltServices,
          ...(currentServices.rebuildServices !== undefined && rebuiltServices.rebuildServices === undefined
            ? { rebuildServices: currentServices.rebuildServices }
            : {}),
          ...(currentServices.getHotReloadStatus !== undefined && rebuiltServices.getHotReloadStatus === undefined
            ? { getHotReloadStatus: currentServices.getHotReloadStatus }
            : {}),
          ...(currentServices.onReload !== undefined && rebuiltServices.onReload === undefined
            ? { onReload: currentServices.onReload }
            : {}),
          ...(currentServices.requestProcessRestart !== undefined && rebuiltServices.requestProcessRestart === undefined
            ? { requestProcessRestart: currentServices.requestProcessRestart }
            : {}),
        };
        const freshAppServer = await importer.importModule<ReloadableAppServerModule>(
          new URL('./app-server.ts', import.meta.url),
        );
        const nextHandler = freshAppServer.createAppHandler(nextServices, { startedAt, reload });
        currentServices = nextServices;
        activeHandler = nextHandler;
        const result: AppServerReloadResult = {
          ok: true,
          reason,
          reloadedAt: Date.now(),
          modules: [
            ...(runtimeReload?.modules ?? []),
            ...(currentServices.rebuildServices !== undefined ? ['app-wiring', 'builtin-presets'] : []),
            'app-server',
            'map-api',
            'layer-api',
            'drone-api',
          ],
          ...(runtimeReload !== undefined ? { preservedConnection: runtimeReload.preservedConnection } : {}),
        };
        currentServices.onReload?.(result);
        return result;
      } catch (error: unknown) {
        const failed: AppServerReloadResult = {
          ok: false,
          reason,
          reloadedAt: Date.now(),
          modules: [],
          error: error instanceof Error ? error.message : String(error),
        };
        currentServices.onReload?.(failed);
        return failed;
      } finally {
        importer?.close();
        reloadPromise = null;
      }
    })();
    return reloadPromise;
  };

  let activeHandler: AppRequestHandler = createAppHandler(currentServices, { startedAt, reload });
  const server = http.createServer((req, res) => {
    void activeHandler(req, res);
  });
  // Long-running tool calls/SSE must not be cut off by the default request timeout.
  server.requestTimeout = 0;

  const listen = (port?: number, host?: string): Promise<AppServerAddress> => {
    if (closed) {
      return Promise.reject(new AppHttpError(409, 'SERVER_CLOSED', 'App server has been closed'));
    }
    if (listenPromise !== null) return listenPromise;
    const bindHost = host ?? defaultHost;
    const bindPort = port ?? defaultPort;
    listenPromise = new Promise<AppServerAddress>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        listenPromise = null;
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const address = server.address();
        if (address === null || typeof address === 'string') {
          listenPromise = null;
          reject(new Error('App server did not bind to a TCP port'));
          return;
        }
        bound = {
          host: address.address,
          port: address.port,
          url: `http://${formatUrlHost(address.address)}:${address.port}`,
        };
        resolve(bound);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(bindPort, bindHost);
    });
    return listenPromise;
  };

  const close = (): Promise<void> => {
    closePromise ??= (async (): Promise<void> => {
      closed = true;
      if (bound === undefined && !server.listening) {
        listenPromise = null;
        return;
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        // Do not wait for idle keep-alive or SSE sockets when shutting down.
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
      bound = undefined;
      listenPromise = null;
    })();
    return closePromise;
  };

  const app: AppServer = {
    server,
    get url(): string | undefined {
      return bound?.url;
    },
    listen,
    reload,
    close,
  };
  return Promise.resolve(app);
}

/** Convenience: create the server and bind its default host/port immediately. */
export async function startAppServer(
  services: AppServerServices,
  options: AppServerOptions = {},
): Promise<AppServer> {
  const app = await createAppServer(services, options);
  await app.listen();
  return app;
}
