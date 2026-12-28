/**
 * HTTP/SSE interface layer for Chat + Worker dual-layer control.
 *
 * Routes (JSON unless noted):
 *   GET  /api/layers/status                 safe status projection (chat/worker/pending/last report)
 *   GET  /api/context/pack?audience=...     audience-scoped ContextPacket (chat|worker|plugin|reflex)
 *   POST /api/layers/directives             non-destructive directive submission
 *   GET  /api/layers/directives             directive list (worker|plugin only)
 *   POST /api/layers/directives/ack         worker directive acknowledgement
 *   POST /api/layers/reports                worker report (self-reported, never a policy win)
 *   POST /api/layers/worker/stop            the ONLY route that explicitly stops the Worker task
 *   POST /api/layers/chat/bind              bind the single Chat layer session (owner/trusted layer)
 *   POST /api/layers/posture                update the companion posture/config preference
 *   GET  /api/layers/stream?audience=...    SSE frames (chat|worker|plugin; reflex stays internal)
 *   GET  /api/presets?category=             preset list for the resolved session scope
 *   GET  /api/presets/:category/:name       one preset in a category
 *   POST /api/presets                       save/import a custom preset (owner/trusted layer)
 *
 * Everything stateful is injected through `LayerApiServices`; no global
 * singleton, no filesystem/network access, no CORS headers (same-origin/local
 * trusted boundary). Errors share the `{ ok:false, error:{ code, message } }`
 * envelope and never expose stack traces or raw internal error messages.
 */
import { AgentError } from '../../shared/errors.ts';
import {
  COMPANION_ERROR_CODES,
  DIRECTIVE_MODES,
  isConsumerAudience,
  isContextPacket,
  isDirectiveAckStatus,
  isDirectiveMode,
  type CompanionSummary,
  type ContextAudience,
  type ContextPacket,
  type DirectiveAckStatus,
  type DirectiveMode,
  type DirectiveUrgency,
  type PendingDirectivesSummary,
  type WorldSignalScope,
  type WorkerStopReason,
} from '../../modules/companion/index.ts';
import {
  PRESET_ERROR_CODES,
  isPresetCategoryName,
  presetScopeKey,
  type PresetRegistry,
  type PresetSaveResult,
} from '../../modules/automation/index.ts';
import { perceptionScopeKey } from '../../modules/perception/index.ts';
import type { SessionIdentity } from '../../ports/session.ts';
import { canonicalScopeFromKey, normalizeScopeKey } from './map-queries.ts';
import { createCompanionSseResponse } from './layer-stream.ts';
import type {
  LayerApiErrorResponse,
  LayerApiServices,
  LayerCompanion,
  LayerContextPackResponse,
  LayerContextPackQuery,
  LayerDirectiveAckResponse,
  LayerDirectiveListResponse,
  LayerDirectiveSubmitResponse,
  LayerPresetDetailResponse,
  LayerPresetListResponse,
  LayerPresetSaveResponse,
  LayerReportAcceptedResponse,
  LayerReportRejectedResponse,
  LayerStatusChat,
  LayerStatusLatestReport,
  LayerStatusPendingItem,
  LayerStatusPendingSummary,
  LayerStatusResponse,
  LayerStatusWorker,
  LayerWorkerStopResponse,
} from './layer-types.ts';

export type * from './layer-types.ts';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const DEFAULT_MAX_JSON_BODY_BYTES = 64 * 1024;
export const MAX_PRESET_BODY_BYTES = 1024 * 1024;
export const MAX_DIRECTIVE_TEXT_LENGTH = 4000;
export const MAX_REPORT_SUMMARY_LENGTH = 4000;
export const MAX_ID_LENGTH = 128;
export const MAX_ACTOR_LENGTH = 64;
export const MAX_CONTEXT_QUERY_LENGTH = 2000;

const CHAT_BIND_KEYS: ReadonlySet<string> = new Set(['sessionId', 'chatSessionId', 'session', 'id', 'label', 'owner']);
const POSTURE_KEYS: ReadonlySet<string> = new Set(['posture', 'autoResumePosture', 'owner']);

const MAX_ACK_TEXT_LENGTH = 1000;
const MAX_LIST_ITEMS = 100;
const MAX_LIST_ITEM_LENGTH = 512;
const MAX_CATEGORY_LENGTH = 64;
const PRESET_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;
const REPORT_STATUS_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const NEGATIVE_INTEGER_PATTERN = /^\d+$/;

const WORKER_STOP_REASONS: readonly WorkerStopReason[] = [
  'owner_request',
  'cancelled',
  'completed',
  'failed',
  'plugin_unload',
  'idle_ttl',
  'disposed',
];

const DIRECTIVE_SUBMIT_KEYS: ReadonlySet<string> = new Set([
  'text',
  'message',
  'mode',
  'urgency',
  'directiveId',
  'source',
  'player',
  'author',
]);
const DIRECTIVE_ACK_KEYS: ReadonlySet<string> = new Set([
  'directiveId',
  'id',
  'consumer',
  'status',
  'resolution',
  'note',
]);
const REPORT_KEYS: ReadonlySet<string> = new Set([
  'directiveId',
  'status',
  'summary',
  'data',
  'goalId',
  'taskId',
  'priority',
  'needsOwnerInput',
  'lessons',
  'tags',
  'tools',
  'experience',
]);
const STOP_WORKER_KEYS: ReadonlySet<string> = new Set(['reason', 'workerId', 'taskId']);
const PRESET_POST_COMMON_KEYS: readonly string[] = ['action', 'manifest', 'source', 'owner'];
const PRESET_SAVE_KEYS: ReadonlySet<string> = new Set(PRESET_POST_COMMON_KEYS);
const PRESET_IMPORT_KEYS: ReadonlySet<string> = new Set([
  ...PRESET_POST_COMMON_KEYS,
  'document',
  'asName',
  'overwrite',
]);

/** External urgency vocabulary mapped onto the companion mailbox vocabulary. */
const DIRECTIVE_URGENCY_INPUT: Readonly<Record<string, DirectiveUrgency>> = Object.freeze({
  low: 'normal',
  normal: 'normal',
  high: 'high',
  urgent: 'immediate',
});

/** Client-safe HTTP error thrown by argument parsing and route handlers. */
export class LayerApiError extends Error {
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
    this.name = 'LayerApiError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

/* -------------------------------------------------------------------------- */
/* Small parsing helpers                                                      */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (typeof error === 'string') return error;
  return 'non-error thrown';
}

function hasControlCharacters(value: string, allowLineBreaks = false): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined) continue;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      if (allowLineBreaks) continue;
      return true;
    }
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeMaxBytes(maxBytes: number): number {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive finite number');
  }
  return Math.trunc(maxBytes);
}

/**
 * Reads a request body with a hard byte ceiling and parses it as UTF-8 JSON.
 * Throws {@link LayerApiError}: 413 `PAYLOAD_TOO_LARGE` when the declared or
 * streamed body exceeds `maxBytes`, 400 `INVALID_ARGS` for unreadable,
 * non-UTF-8, empty or malformed JSON bodies.
 */
export async function parseJsonBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  const limit = normalizeMaxBytes(maxBytes);
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const declaredLength = Number(declared);
    if (Number.isFinite(declaredLength) && declaredLength > limit) {
      throw new LayerApiError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${limit} bytes`);
    }
  }
  const body = request.body;
  if (body === null) {
    throw new LayerApiError(400, 'INVALID_ARGS', 'Request body must be valid JSON');
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    throw new LayerApiError(400, 'INVALID_ARGS', 'Request body is not readable');
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      const chunk = result.value;
      total += chunk.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // The stream is already closed/errored; the size error is what matters.
        }
        throw new LayerApiError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${limit} bytes`);
      }
      chunks.push(chunk);
    }
  } catch (error: unknown) {
    if (error instanceof LayerApiError) throw error;
    throw new LayerApiError(400, 'INVALID_ARGS', 'Request body could not be read');
  }
  if (total === 0) {
    throw new LayerApiError(400, 'INVALID_ARGS', 'Request body must be valid JSON');
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new LayerApiError(400, 'INVALID_ARGS', 'Request body must be valid UTF-8 JSON');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new LayerApiError(400, 'INVALID_ARGS', 'Request body must be valid JSON');
  }
}

async function readJsonObjectBody(
  request: Request,
  what: string,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const body = await parseJsonBody(request, maxBytes);
  if (!isRecord(body)) {
    throw new LayerApiError(400, 'INVALID_ARGS', `${what} body must be a JSON object`);
  }
  return body;
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, what: string): void {
  const unknownKeys = Object.keys(record).filter((key) => !allowed.has(key));
  if (unknownKeys.length === 0) return;
  const shown = unknownKeys.slice(0, 5).join(', ');
  const suffix = unknownKeys.length > 5 ? ` (+${unknownKeys.length - 5} more)` : '';
  throw new LayerApiError(400, 'INVALID_ARGS', `${what} has unknown field(s): ${shown}${suffix}`);
}

function readNonEmptyString(
  value: unknown,
  field: string,
  maxLength: number,
  allowLineBreaks = false,
): string {
  if (typeof value !== 'string') {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must be at most ${maxLength} characters`);
  }
  if (hasControlCharacters(trimmed, allowLineBreaks)) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must not contain control characters`);
  }
  return trimmed;
}

function readNullableText(
  value: unknown,
  field: string,
  maxLength: number,
): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must be a string or null`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must be at most ${maxLength} characters`);
  }
  if (hasControlCharacters(trimmed, true)) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must not contain control characters`);
  }
  return trimmed;
}

function readStringListField(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must be an array of strings`);
  }
  if (value.length > MAX_LIST_ITEMS) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must contain at most ${MAX_LIST_ITEMS} items`);
  }
  const output: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must contain only strings`);
    }
    const trimmed = item.trim();
    if (trimmed.length > MAX_LIST_ITEM_LENGTH) {
      throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" items must be at most ${MAX_LIST_ITEM_LENGTH} characters`);
    }
    if (hasControlCharacters(trimmed, true)) {
      throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must not contain control characters`);
    }
    if (trimmed !== '') output.push(trimmed);
  }
  return output;
}

function readPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" must be a positive integer`);
  }
  return value;
}

function parseIntegerQuery(
  url: URL,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const trimmed = raw.trim();
  if (!NEGATIVE_INTEGER_PATTERN.test(trimmed)) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${name}" must be an integer between ${min} and ${max}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${name}" must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseFlagQuery(url: URL, name: string): boolean | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '' || normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  throw new LayerApiError(400, 'INVALID_ARGS', `"${name}" must be one of: 1, 0, true, false`);
}

function isWorkerStopReason(value: string): value is WorkerStopReason {
  return WORKER_STOP_REASONS.some((item) => item === value);
}

/* -------------------------------------------------------------------------- */
/* Responses                                                                  */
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
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers[name.toLowerCase()] = value;
    }
  }
  return Response.json(body, { status, headers });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const body: LayerApiErrorResponse = { ok: false, error: { code, message } };
  return jsonResponse(status, body, extraHeaders);
}

function methodNotAllowed(allowed: readonly string[]): LayerApiError {
  return new LayerApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', {
    allow: allowed.join(', '),
  });
}

function requireMethod(request: Request, allowed: string | readonly string[]): void {
  const methods = typeof allowed === 'string' ? [allowed] : allowed;
  const method = request.method.toUpperCase();
  if (!methods.includes(method)) throw methodNotAllowed(methods);
}

/* -------------------------------------------------------------------------- */
/* Identity / scope                                                           */
/* -------------------------------------------------------------------------- */

function isSessionIdentity(value: unknown): value is SessionIdentity {
  if (!isRecord(value)) return false;
  return (
    typeof value['serverKey'] === 'string' &&
    typeof value['host'] === 'string' &&
    typeof value['port'] === 'number' &&
    Number.isFinite(value['port']) &&
    typeof value['dimension'] === 'string' &&
    (value['worldId'] === undefined || typeof value['worldId'] === 'string')
  );
}

async function resolveSessionIdentity(services: LayerApiServices): Promise<SessionIdentity | undefined> {
  const provider = services.resolveIdentity ?? services.identity;
  if (provider === undefined) return undefined;
  let value: SessionIdentity | null | undefined;
  try {
    value = await provider();
  } catch (error: unknown) {
    services.logger?.warn('http layer api identity resolution failed', {
      error: describeError(error),
    });
    return undefined;
  }
  return isSessionIdentity(value) ? value : undefined;
}

function requirePresetRegistry(services: LayerApiServices): PresetRegistry {
  const presets = services.presets;
  if (presets === undefined) {
    throw new LayerApiError(503, 'PRESETS_UNAVAILABLE', 'Preset registry is not configured');
  }
  return presets;
}

/* -------------------------------------------------------------------------- */
/* Status                                                                     */
/* -------------------------------------------------------------------------- */

function projectPendingSummary(summary: PendingDirectivesSummary): LayerStatusPendingSummary {
  const items: LayerStatusPendingItem[] = summary.items.map((item) => ({
    id: item.id,
    directiveId: item.directiveId,
    revision: item.revision,
    mode: item.mode,
    urgency: item.urgency,
    source: item.source,
    createdAt: item.createdAt,
  }));
  return { count: summary.count, latestRevision: summary.latestRevision, items };
}

function buildStatus(services: LayerApiServices): LayerStatusResponse {
  const companion: LayerCompanion = services.companion;
  const summary: CompanionSummary = companion.summary();
  let pendingSummary: LayerStatusPendingSummary | null = null;
  if (companion.pendingDirectivesSummary !== undefined) {
    try {
      const pending = companion.pendingDirectivesSummary(5);
      if (pending !== null) pendingSummary = projectPendingSummary(pending);
    } catch (error: unknown) {
      services.logger?.warn('http layer api pending directive summary failed', {
        error: describeError(error),
      });
    }
  }
  let latestReport: LayerStatusLatestReport | null = null;
  if (companion.listReports !== undefined) {
    try {
      const reports = companion.listReports({ limit: 1 }).reports;
      const report = reports.at(-1);
      if (report !== undefined) {
        latestReport = {
          id: report.id,
          at: report.at,
          status: report.status,
          summary: report.summary,
          directiveId: report.directiveId,
          goalId: report.goalId,
          taskId: report.taskId,
          priority: report.priority,
          stale: report.stale,
          selfReported: report.selfReported,
          needsOwnerInput: report.needsOwnerInput,
          experienceId: report.experienceId,
          experienceSkipped: report.experienceSkipped,
        };
      }
    } catch (error: unknown) {
      services.logger?.warn('http layer api latest report lookup failed', {
        error: describeError(error),
      });
    }
  }
  const chat: LayerStatusChat | null =
    summary.chat === null
      ? null
      : {
          sessionId: summary.chat.sessionId,
          label: summary.chat.label,
          boundAt: summary.chat.boundAt,
          owner: summary.chat.owner,
        };
  const worker: LayerStatusWorker | null =
    summary.worker === null
      ? null
      : {
          taskId: summary.worker.taskId,
          status: summary.worker.status,
          directiveId: summary.worker.directiveId,
          startedAt: summary.worker.startedAt,
          updatedAt: summary.worker.updatedAt,
          lastReportId: summary.worker.lastReportId,
        };
  return {
    ok: true,
    state: summary.state,
    chat,
    worker,
    owner: summary.owner,
    posture: summary.posture,
    enabled: summary.enabled,
    autoResumePosture: summary.autoResumePosture,
    chatPolicy: summary.chatPolicy,
    pendingDirectives: summary.pendingDirectives,
    unacknowledgedWakeups: summary.unacknowledgedWakeups,
    reportCount: summary.reportCount,
    latestEventId: summary.latestFrameId ?? 0,
    lastActivityAt: summary.lastActivityAt,
    updatedAt: summary.updatedAt,
    pendingDirectivesSummary: pendingSummary,
    latestReport,
  };
}

function handleStatus(services: LayerApiServices): Response {
  return jsonResponse(200, buildStatus(services));
}

async function handleLiveSnapshot(url: URL, services: LayerApiServices): Promise<Response> {
  const rawAudience = (url.searchParams.get('audience') ?? 'chat').trim().toLowerCase();
  if (!isConsumerAudience(rawAudience)) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"audience" must be chat, worker, plugin or reflex');
  }
  const audience: ContextAudience = rawAudience;
  if (services.liveSnapshot !== undefined) {
    try {
      const value = await services.liveSnapshot({ audience });
      const body = isRecord(value) ? { ...value } : { value };
      return jsonResponse(200, { ok: true, audience, ...body });
    } catch (error: unknown) {
      services.logger?.debug('http layer api live snapshot failed', { error: describeError(error) });
    }
  }
  let posture: unknown = null;
  try {
    posture = services.companion.summary().posture;
  } catch {
    // posture fallback is optional
  }
  return jsonResponse(200, { ok: true, audience, online: false, degraded: true, posture });
}

/* -------------------------------------------------------------------------- */
/* Context pack                                                               */
/* -------------------------------------------------------------------------- */

async function readContextScope(
  url: URL,
  services: LayerApiServices,
): Promise<{ readonly scope?: WorldSignalScope; readonly scopeKey?: string }> {
  const rawScopeKey = url.searchParams.get('scopeKey');
  if (rawScopeKey !== null) {
    const normalized = normalizeScopeKey(rawScopeKey);
    if (normalized === undefined) {
      throw new LayerApiError(400, 'INVALID_ARGS', '"scopeKey" is invalid');
    }
    const canonical = canonicalScopeFromKey(normalized);
    if (canonical === undefined) {
      throw new LayerApiError(
        400,
        'INVALID_ARGS',
        '"scopeKey" must be a canonical serverKey|dimension[|worldId] key',
      );
    }
    return { scope: canonical, scopeKey: normalized };
  }
  const identity = await resolveSessionIdentity(services);
  if (identity === undefined) return {};
  return { scope: identity, scopeKey: perceptionScopeKey(identity) };
}

async function handleContextPack(url: URL, services: LayerApiServices): Promise<Response> {
  const rawAudience = url.searchParams.get('audience');
  if (rawAudience === null) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"audience" is required (chat, worker, plugin, or reflex)');
  }
  const audienceValue = rawAudience.trim().toLowerCase();
  if (!isConsumerAudience(audienceValue)) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"audience" must be one of: chat, worker, plugin, reflex');
  }
  const audience: ContextAudience = audienceValue;

  let query: string | undefined;
  const rawQuery = url.searchParams.get('query');
  if (rawQuery !== null) {
    const trimmed = rawQuery.trim();
    if (trimmed.length > MAX_CONTEXT_QUERY_LENGTH) {
      throw new LayerApiError(
        400,
        'INVALID_ARGS',
        `"query" must be at most ${MAX_CONTEXT_QUERY_LENGTH} characters`,
      );
    }
    if (hasControlCharacters(trimmed, true)) {
      throw new LayerApiError(400, 'INVALID_ARGS', '"query" must not contain control characters');
    }
    if (trimmed !== '') query = trimmed;
  }

  const scopeInfo = await readContextScope(url, services);
  const source = services.context;
  if (source === undefined) {
    throw new LayerApiError(503, 'CONTEXT_UNAVAILABLE', 'Context is not configured');
  }

  let packet: ContextPacket;
  try {
    if (typeof source === 'function') {
      const packQuery: LayerContextPackQuery = {
        audience,
        ...(query !== undefined ? { query } : {}),
        ...(scopeInfo.scope !== undefined ? { scope: scopeInfo.scope } : {}),
      };
      packet = await source(packQuery);
    } else {
      packet = await source.build({
        audience,
        ...(query !== undefined ? { query } : {}),
        ...(scopeInfo.scope !== undefined ? { scope: scopeInfo.scope } : {}),
      });
    }
  } catch (error: unknown) {
    services.logger?.error('http layer api context build failed', {
      audience,
      error: describeError(error),
    });
    throw new LayerApiError(503, 'CONTEXT_UNAVAILABLE', 'Context is temporarily unavailable');
  }
  if (!isContextPacket(packet) || packet.audience !== audience) {
    services.logger?.error('http layer api context builder returned an invalid packet', {
      audience,
      actualAudience: packet.audience,
    });
    throw new LayerApiError(503, 'CONTEXT_UNAVAILABLE', 'Context is temporarily unavailable');
  }
  const body: LayerContextPackResponse = {
    ok: true,
    audience,
    ...(scopeInfo.scopeKey !== undefined ? { scopeKey: scopeInfo.scopeKey } : {}),
    packet,
  };
  return jsonResponse(200, body);
}

/* -------------------------------------------------------------------------- */
/* Directives                                                                 */
/* -------------------------------------------------------------------------- */

function parseDirectiveMode(value: unknown): DirectiveMode {
  if (typeof value !== 'string') {
    throw new LayerApiError(400, 'INVALID_ARGS', `"mode" must be one of: ${DIRECTIVE_MODES.join(', ')}`);
  }
  const normalized = value.trim().toLowerCase();
  if (!isDirectiveMode(normalized)) {
    throw new LayerApiError(400, 'INVALID_ARGS', `"mode" must be one of: ${DIRECTIVE_MODES.join(', ')}`);
  }
  return normalized;
}

function parseDirectiveUrgency(value: unknown): DirectiveUrgency {
  if (typeof value !== 'string') {
    throw new LayerApiError(400, 'INVALID_ARGS', '"urgency" must be one of: low, normal, high, urgent');
  }
  const normalized = value.trim().toLowerCase();
  if (!hasOwn(DIRECTIVE_URGENCY_INPUT, normalized)) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"urgency" must be one of: low, normal, high, urgent');
  }
  const mapped = DIRECTIVE_URGENCY_INPUT[normalized];
  if (mapped === undefined) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"urgency" must be one of: low, normal, high, urgent');
  }
  return mapped;
}

function parseDirectiveSource(value: unknown): string {
  if (typeof value !== 'string') {
    throw new LayerApiError(400, 'INVALID_ARGS', '"source" must be one of: chat, api');
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'chat') return 'chat_layer';
  if (normalized === 'api') return 'api';
  throw new LayerApiError(400, 'INVALID_ARGS', '"source" must be one of: chat, api');
}

function parseDirectiveAuthor(body: Record<string, unknown>): string | undefined {
  const hasAuthor = hasOwn(body, 'author') && body['author'] !== undefined;
  const hasPlayer = hasOwn(body, 'player') && body['player'] !== undefined;
  if (!hasAuthor && !hasPlayer) return undefined;
  const author = hasAuthor ? readNonEmptyString(body['author'], 'author', MAX_ACTOR_LENGTH) : undefined;
  const player = hasPlayer ? readNonEmptyString(body['player'], 'player', MAX_ACTOR_LENGTH) : undefined;
  if (author !== undefined && player !== undefined && author !== player) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"author" and "player" must match when both are provided');
  }
  return author ?? player;
}

async function handleSubmitDirective(request: Request, services: LayerApiServices): Promise<Response> {
  const body = await readJsonObjectBody(request, 'Directive');
  assertAllowedKeys(body, DIRECTIVE_SUBMIT_KEYS, 'Directive');

  const hasText = hasOwn(body, 'text') && body['text'] !== undefined;
  const hasMessage = hasOwn(body, 'message') && body['message'] !== undefined;
  if (hasText && hasMessage) {
    throw new LayerApiError(400, 'INVALID_ARGS', 'Provide either "text" or "message", not both');
  }
  if (!hasText && !hasMessage) {
    throw new LayerApiError(400, 'INVALID_ARGS', 'Directive requires non-empty "text" (or "message")');
  }
  const text = readNonEmptyString(
    hasText ? body['text'] : body['message'],
    hasText ? 'text' : 'message',
    MAX_DIRECTIVE_TEXT_LENGTH,
    true,
  );

  let mode: DirectiveMode | undefined;
  if (hasOwn(body, 'mode') && body['mode'] !== undefined) mode = parseDirectiveMode(body['mode']);
  let urgency: DirectiveUrgency | undefined;
  if (hasOwn(body, 'urgency') && body['urgency'] !== undefined) {
    urgency = parseDirectiveUrgency(body['urgency']);
  }
  let source = 'chat_layer';
  if (hasOwn(body, 'source') && body['source'] !== undefined) source = parseDirectiveSource(body['source']);
  let directiveId: string | undefined;
  if (hasOwn(body, 'directiveId') && body['directiveId'] !== undefined) {
    directiveId = readNonEmptyString(body['directiveId'], 'directiveId', MAX_ID_LENGTH);
  }
  const author = parseDirectiveAuthor(body);

  const input: Record<string, unknown> = {
    text,
    source,
    ...(mode !== undefined ? { mode } : {}),
    ...(urgency !== undefined ? { urgency } : {}),
    ...(directiveId !== undefined ? { directiveId } : {}),
    ...(author !== undefined ? { author } : {}),
  };
  const result = await services.companion.submitDirective(input);
  const responseBody: LayerDirectiveSubmitResponse = {
    ...result,
    ok: true,
    created: !result.deduplicated,
  };
  return jsonResponse(result.deduplicated ? 200 : 201, responseBody);
}

function handleListDirectives(url: URL, services: LayerApiServices): Response {
  if (services.companion.listDirectives === undefined) {
    throw new LayerApiError(501, 'NOT_IMPLEMENTED', 'Directive listing is not supported');
  }
  const rawAudience = url.searchParams.get('audience');
  let audience: 'worker' | 'plugin' = 'worker';
  if (rawAudience !== null) {
    const normalized = rawAudience.trim().toLowerCase();
    if (normalized === 'worker' || normalized === 'plugin') {
      audience = normalized;
    } else if (normalized === 'chat' || normalized === 'reflex') {
      throw new LayerApiError(
        403,
        'AUDIENCE_FORBIDDEN',
        'Directives are only visible to the worker and plugin audiences',
      );
    } else {
      throw new LayerApiError(400, 'INVALID_ARGS', '"audience" must be "worker" or "plugin"');
    }
  }
  const pendingOnly = parseFlagQuery(url, 'pending') === true;
  const sinceId = parseIntegerQuery(url, 'sinceId', 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parseIntegerQuery(url, 'limit', 50, 1, 100);
  const result = services.companion.listDirectives({
    audience,
    pendingOnly,
    sinceId,
    limit,
  });
  const responseBody: LayerDirectiveListResponse = { ok: true, ...result };
  return jsonResponse(200, responseBody);
}

async function handleAcknowledgeDirective(request: Request, services: LayerApiServices): Promise<Response> {
  const body = await readJsonObjectBody(request, 'Directive acknowledgement');
  assertAllowedKeys(body, DIRECTIVE_ACK_KEYS, 'Directive acknowledgement');

  if (hasOwn(body, 'consumer') && body['consumer'] !== undefined) {
    if (typeof body['consumer'] !== 'string' || body['consumer'].trim().toLowerCase() !== 'worker') {
      throw new LayerApiError(400, 'INVALID_ARGS', '"consumer" must be "worker"');
    }
  }
  let directiveId: string | undefined;
  if (hasOwn(body, 'directiveId') && body['directiveId'] !== undefined) {
    if (body['directiveId'] === null) {
      throw new LayerApiError(400, 'INVALID_ARGS', '"directiveId" must be a non-empty string');
    }
    directiveId = readNonEmptyString(body['directiveId'], 'directiveId', MAX_ID_LENGTH);
  }
  let numericId: number | undefined;
  if (hasOwn(body, 'id') && body['id'] !== undefined) {
    if (body['id'] === null) {
      throw new LayerApiError(400, 'INVALID_ARGS', '"id" must be a positive integer');
    }
    numericId = readPositiveInteger(body['id'], 'id');
  }
  if (directiveId === undefined && numericId === undefined) {
    throw new LayerApiError(
      400,
      'INVALID_ARGS',
      'Directive acknowledgement requires "directiveId" or "id"',
    );
  }
  let status: DirectiveAckStatus | undefined;
  if (hasOwn(body, 'status') && body['status'] !== undefined) {
    if (body['status'] === null || typeof body['status'] !== 'string') {
      throw new LayerApiError(
        400,
        'INVALID_ARGS',
        '"status" must be one of: accepted, applied, deferred, superseded, rejected',
      );
    }
    const normalized = body['status'].trim().toLowerCase();
    if (!isDirectiveAckStatus(normalized)) {
      throw new LayerApiError(
        400,
        'INVALID_ARGS',
        '"status" must be one of: accepted, applied, deferred, superseded, rejected',
      );
    }
    status = normalized;
  }
  let resolution: string | null | undefined;
  if (hasOwn(body, 'resolution')) {
    resolution = readNullableText(body['resolution'], 'resolution', MAX_ACK_TEXT_LENGTH);
  }
  let note: string | null | undefined;
  if (hasOwn(body, 'note')) {
    note = readNullableText(body['note'], 'note', MAX_ACK_TEXT_LENGTH);
  }

  const input: Record<string, unknown> = {
    ...(directiveId !== undefined ? { directiveId } : {}),
    ...(numericId !== undefined ? { id: numericId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(resolution !== undefined ? { resolution } : {}),
    ...(note !== undefined ? { note } : {}),
  };
  const result = await services.companion.acknowledgeDirective(input);
  if (!result.ok) {
    return errorResponse(404, 'UNKNOWN_DIRECTIVE', 'Directive was not found');
  }
  const responseBody: LayerDirectiveAckResponse = {
    ok: true,
    updated: result.updated,
    alreadyAcknowledged: result.alreadyAcknowledged,
    pendingCount: result.pendingCount,
    latestRevision: result.latestRevision,
    directive: result.directive,
    ...(result.status !== undefined ? { status: result.status } : {}),
  };
  return jsonResponse(200, responseBody);
}

/* -------------------------------------------------------------------------- */
/* Reports                                                                    */
/* -------------------------------------------------------------------------- */

function parseReportDirectiveId(value: unknown): string | number | null {
  if (value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new LayerApiError(400, 'INVALID_ARGS', '"directiveId" must be a string, a non-negative integer, or null');
    }
    return value;
  }
  return readNonEmptyString(value, 'directiveId', MAX_ID_LENGTH);
}

function parseReportStatus(value: unknown): string {
  if (typeof value !== 'string') {
    throw new LayerApiError(400, 'INVALID_ARGS', '"status" must be a non-empty string');
  }
  const normalized = value.trim().toLowerCase();
  if (!REPORT_STATUS_PATTERN.test(normalized)) {
    throw new LayerApiError(
      400,
      'INVALID_ARGS',
      '"status" must start with a letter and contain at most 64 letters, digits, "_" or "-"',
    );
  }
  return normalized;
}

async function handleSubmitReport(request: Request, services: LayerApiServices): Promise<Response> {
  const body = await readJsonObjectBody(request, 'Worker report');
  assertAllowedKeys(body, REPORT_KEYS, 'Worker report');

  if (!hasOwn(body, 'summary') || body['summary'] === undefined) {
    throw new LayerApiError(400, 'INVALID_ARGS', 'Worker report requires non-empty "summary"');
  }
  const summary = readNonEmptyString(body['summary'], 'summary', MAX_REPORT_SUMMARY_LENGTH, true);

  let status: string | undefined;
  if (hasOwn(body, 'status') && body['status'] !== undefined) status = parseReportStatus(body['status']);

  let directiveId: string | number | null | undefined;
  if (hasOwn(body, 'directiveId') && body['directiveId'] !== undefined) {
    directiveId = parseReportDirectiveId(body['directiveId']);
  }
  let goalId: string | undefined;
  if (hasOwn(body, 'goalId') && body['goalId'] !== undefined && body['goalId'] !== null) {
    goalId = readNonEmptyString(body['goalId'], 'goalId', MAX_ID_LENGTH);
  }
  let taskId: string | undefined;
  if (hasOwn(body, 'taskId') && body['taskId'] !== undefined && body['taskId'] !== null) {
    taskId = readNonEmptyString(body['taskId'], 'taskId', MAX_ID_LENGTH);
  }

  let priority: 'low' | 'normal' | 'urgent' | undefined;
  if (hasOwn(body, 'priority') && body['priority'] !== undefined && body['priority'] !== null) {
    if (typeof body['priority'] !== 'string') {
      throw new LayerApiError(400, 'INVALID_ARGS', '"priority" must be one of: low, normal, urgent');
    }
    const normalized = body['priority'].trim().toLowerCase();
    if (normalized !== 'low' && normalized !== 'normal' && normalized !== 'urgent') {
      throw new LayerApiError(400, 'INVALID_ARGS', '"priority" must be one of: low, normal, urgent');
    }
    priority = normalized;
  }

  let needsOwnerInput: boolean | undefined;
  if (hasOwn(body, 'needsOwnerInput') && body['needsOwnerInput'] !== undefined) {
    if (typeof body['needsOwnerInput'] !== 'boolean') {
      throw new LayerApiError(400, 'INVALID_ARGS', '"needsOwnerInput" must be a boolean');
    }
    needsOwnerInput = body['needsOwnerInput'];
  }

  let data: Readonly<Record<string, unknown>> | undefined;
  if (hasOwn(body, 'data') && body['data'] !== undefined) {
    if (!isRecord(body['data'])) {
      throw new LayerApiError(400, 'INVALID_ARGS', '"data" must be a JSON object');
    }
    data = body['data'];
  }
  let experience: Readonly<Record<string, unknown>> | undefined;
  if (hasOwn(body, 'experience') && body['experience'] !== undefined) {
    if (!isRecord(body['experience'])) {
      throw new LayerApiError(400, 'INVALID_ARGS', '"experience" must be a JSON object');
    }
    experience = body['experience'];
  }
  let lessons: readonly string[] | undefined;
  if (hasOwn(body, 'lessons') && body['lessons'] !== undefined) {
    lessons = readStringListField(body['lessons'], 'lessons');
  }
  let tags: readonly string[] | undefined;
  if (hasOwn(body, 'tags') && body['tags'] !== undefined) {
    tags = readStringListField(body['tags'], 'tags');
  }
  let tools: readonly string[] | undefined;
  if (hasOwn(body, 'tools') && body['tools'] !== undefined) {
    tools = readStringListField(body['tools'], 'tools');
  }

  const input: Record<string, unknown> = {
    summary,
    ...(status !== undefined ? { status } : {}),
    ...(directiveId !== undefined ? { directiveId } : {}),
    ...(goalId !== undefined ? { goalId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(needsOwnerInput !== undefined ? { needsOwnerInput } : {}),
    ...(data !== undefined ? { data } : {}),
    ...(experience !== undefined ? { experience } : {}),
    ...(lessons !== undefined ? { lessons } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(tools !== undefined ? { tools } : {}),
  };
  const result = await services.companion.deliverReport(input);
  if (!result.ok) {
    const rejected: LayerReportRejectedResponse = {
      ok: false,
      error: { code: result.reason, message: result.summary },
      rejected: true,
      ledgerEntry: result.ledgerEntry,
    };
    return jsonResponse(422, rejected);
  }
  const accepted: LayerReportAcceptedResponse = {
    ok: true,
    report: result.report,
    ledgerEntry: result.ledgerEntry,
    wakeupId: result.wakeupId,
    stale: result.stale,
    bindsToCurrentTask: result.bindsToCurrentTask,
    lifecycle: result.lifecycle,
    experience: result.experience,
    experienceId: result.experienceId,
    experienceSkipped: result.experienceSkipped,
    summary: result.summary,
  };
  return jsonResponse(200, accepted);
}

/* -------------------------------------------------------------------------- */
/* Explicit Worker stop                                                       */
/* -------------------------------------------------------------------------- */

async function handleStopWorker(request: Request, services: LayerApiServices): Promise<Response> {
  const body = await readJsonObjectBody(request, 'Worker stop');
  assertAllowedKeys(body, STOP_WORKER_KEYS, 'Worker stop');

  let reason: WorkerStopReason = 'owner_request';
  if (hasOwn(body, 'reason') && body['reason'] !== undefined) {
    if (typeof body['reason'] !== 'string') {
      throw new LayerApiError(400, 'INVALID_ARGS', `"reason" must be one of: ${WORKER_STOP_REASONS.join(', ')}`);
    }
    const normalized = body['reason'].trim();
    if (!isWorkerStopReason(normalized)) {
      throw new LayerApiError(400, 'INVALID_ARGS', `"reason" must be one of: ${WORKER_STOP_REASONS.join(', ')}`);
    }
    reason = normalized;
  }
  let taskId: string | undefined;
  if (hasOwn(body, 'taskId') && body['taskId'] !== undefined) {
    taskId = readNonEmptyString(body['taskId'], 'taskId', MAX_ID_LENGTH);
  }
  let workerId: string | undefined;
  if (hasOwn(body, 'workerId') && body['workerId'] !== undefined) {
    workerId = readNonEmptyString(body['workerId'], 'workerId', MAX_ID_LENGTH);
  }
  if (taskId !== undefined && workerId !== undefined && taskId !== workerId) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"workerId" and "taskId" must match when both are provided');
  }
  const requestedTaskId = taskId ?? workerId;

  const state = services.companion.summary();
  if (state.state === 'disposed') {
    throw new LayerApiError(409, COMPANION_ERROR_CODES.DISPOSED, 'Companion controller is disposed');
  }
  if (state.worker === null) {
    throw new LayerApiError(409, 'NO_ACTIVE_WORKER', 'No active Worker task to stop');
  }
  const result = await services.companion.stopWorker({
    reason,
    ...(requestedTaskId !== undefined ? { taskId: requestedTaskId } : {}),
  });
  if (result.stoppedTaskId === null) {
    throw new LayerApiError(409, 'NO_ACTIVE_WORKER', 'No active Worker task to stop');
  }
  const responseBody: LayerWorkerStopResponse = { ...result, ok: true };
  return jsonResponse(200, responseBody);
}

/* -------------------------------------------------------------------------- */
/* Chat binding / posture                                                     */
/* -------------------------------------------------------------------------- */

async function handleBindChat(request: Request, services: LayerApiServices): Promise<Response> {
  const body = await readJsonObjectBody(request, 'Chat binding');
  assertAllowedKeys(body, CHAT_BIND_KEYS, 'Chat binding');
  if (services.companion.attachChat === undefined) {
    throw new LayerApiError(501, 'CHAT_BINDING_UNAVAILABLE', 'Companion does not support Chat binding');
  }
  const result = await services.companion.attachChat(body);
  return jsonResponse(200, { ok: true, ...result });
}

async function handleSetPosture(request: Request, services: LayerApiServices): Promise<Response> {
  const body = await readJsonObjectBody(request, 'Posture');
  assertAllowedKeys(body, POSTURE_KEYS, 'Posture');
  if (!hasOwn(body, 'posture') || typeof body['posture'] !== 'string' || body['posture'].trim() === '') {
    throw new LayerApiError(400, 'INVALID_ARGS', '"posture" must be a non-empty string');
  }
  if (hasOwn(body, 'autoResumePosture') && body['autoResumePosture'] !== undefined && typeof body['autoResumePosture'] !== 'boolean') {
    throw new LayerApiError(400, 'INVALID_ARGS', '"autoResumePosture" must be a boolean');
  }
  if (hasOwn(body, 'owner') && body['owner'] !== undefined && body['owner'] !== null && typeof body['owner'] !== 'string') {
    throw new LayerApiError(400, 'INVALID_ARGS', '"owner" must be a string or null');
  }
  if (services.companion.configure === undefined) {
    throw new LayerApiError(501, 'POSTURE_UNAVAILABLE', 'Companion does not support posture updates');
  }
  const summary = await services.companion.configure(body);
  return jsonResponse(200, { ok: true, posture: summary.posture, summary });
}

/* -------------------------------------------------------------------------- */
/* SSE stream                                                                 */
/* -------------------------------------------------------------------------- */

function readLastEventId(request: Request, url: URL): number | undefined {
  const raw = url.searchParams.get('lastEventId') ?? request.headers.get('last-event-id');
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!NEGATIVE_INTEGER_PATTERN.test(trimmed)) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"lastEventId" must be a non-negative integer');
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"lastEventId" must be a non-negative integer');
  }
  return value;
}

function handleStream(request: Request, url: URL, services: LayerApiServices): Response {
  const rawAudience = url.searchParams.get('audience');
  if (rawAudience === null) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"audience" is required (chat, worker, or plugin)');
  }
  const normalized = rawAudience.trim().toLowerCase();
  if (normalized === 'reflex') {
    throw new LayerApiError(403, 'AUDIENCE_FORBIDDEN', 'reflex streams are server-internal and not exposed');
  }
  if (normalized !== 'chat' && normalized !== 'worker' && normalized !== 'plugin') {
    throw new LayerApiError(400, 'INVALID_ARGS', '"audience" must be one of: chat, worker, plugin');
  }
  const audience: 'chat' | 'worker' | 'plugin' = normalized;
  const lastEventId = readLastEventId(request, url);
  const response = createCompanionSseResponse({
    companion: services.companion,
    audience,
    ...(lastEventId !== undefined ? { lastEventId } : {}),
    ...(services.stream !== undefined ? { stream: services.stream } : {}),
    ...(services.logger !== undefined ? { logger: services.logger } : {}),
  });
  if (response === undefined) {
    throw new LayerApiError(501, 'NOT_IMPLEMENTED', 'Companion streaming is not supported');
  }
  return response;
}

/* -------------------------------------------------------------------------- */
/* Presets (optional registry injection)                                      */
/* -------------------------------------------------------------------------- */

function decodePathSegment(segment: string, field: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" path segment is not valid URL encoding`);
  }
  if (decoded.trim() === '') {
    throw new LayerApiError(400, 'INVALID_ARGS', `"${field}" path segment must not be empty`);
  }
  return decoded.trim();
}

function validatePresetCategory(category: string): string {
  if (category.length > MAX_CATEGORY_LENGTH || !isPresetCategoryName(category)) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"category" must match ^[a-z][a-z0-9_]*$');
  }
  return category;
}

function validatePresetName(name: string): string {
  if (!PRESET_NAME_PATTERN.test(name)) {
    throw new LayerApiError(400, 'INVALID_ARGS', '"name" must be a preset id such as mc_fishing_1');
  }
  return name;
}

function matchPresetDetailPath(pathname: string): { readonly category: string; readonly name: string } | undefined {
  const prefix = '/api/presets/';
  if (!pathname.startsWith(prefix)) return undefined;
  const rest = pathname.slice(prefix.length);
  const segments = rest.split('/');
  if (segments.length !== 2) return undefined;
  const category = segments[0];
  const name = segments[1];
  if (category === undefined || name === undefined || category === '' || name === '') return undefined;
  return { category, name };
}

async function handleListPresets(url: URL, services: LayerApiServices): Promise<Response> {
  const presets = requirePresetRegistry(services);
  const rawCategory = url.searchParams.get('category');
  let category: string | undefined;
  if (rawCategory !== null) {
    const trimmed = rawCategory.trim();
    if (trimmed !== '') category = validatePresetCategory(trimmed);
  }
  const includeDisabled = parseFlagQuery(url, 'includeDisabled') === true;
  const identity = await resolveSessionIdentity(services);
  if (identity === undefined) {
    throw new LayerApiError(
      503,
      'PRESET_SCOPE_UNAVAILABLE',
      'Session identity is not available to resolve the preset scope',
    );
  }
  const scopeKey = presetScopeKey(identity);
  const entries = await presets.listPresets({
    scopeKey,
    ...(category !== undefined ? { category } : {}),
    ...(includeDisabled ? { includeDisabled: true } : {}),
  });
  const body: LayerPresetListResponse = {
    ok: true,
    scopeKey,
    ...(category !== undefined ? { category } : {}),
    presets: entries,
  };
  return jsonResponse(200, body);
}

async function handleGetPreset(
  categorySegment: string,
  nameSegment: string,
  services: LayerApiServices,
): Promise<Response> {
  const presets = requirePresetRegistry(services);
  const category = validatePresetCategory(decodePathSegment(categorySegment, 'category'));
  const name = validatePresetName(decodePathSegment(nameSegment, 'name'));
  const identity = await resolveSessionIdentity(services);
  if (identity === undefined) {
    throw new LayerApiError(
      503,
      'PRESET_SCOPE_UNAVAILABLE',
      'Session identity is not available to resolve the preset scope',
    );
  }
  const scopeKey = presetScopeKey(identity);
  const entry = await presets.getPreset(name, { scopeKey });
  if (entry?.manifest.category !== category) {
    throw new LayerApiError(404, 'PRESET_NOT_FOUND', `Preset "${name}" was not found in category "${category}"`);
  }
  const body: LayerPresetDetailResponse = { ok: true, scopeKey, category, preset: entry };
  return jsonResponse(200, body);
}

function presetSaveResponse(
  scopeKey: string,
  result: PresetSaveResult,
): { readonly status: number; readonly body: LayerPresetSaveResponse } {
  const body: LayerPresetSaveResponse = {
    ok: true,
    scopeKey,
    created: result.created,
    previousVersion: result.previousVersion,
    preset: result.preset,
  };
  return { status: result.created ? 201 : 200, body };
}

async function handleSavePreset(request: Request, services: LayerApiServices): Promise<Response> {
  const presets = requirePresetRegistry(services);
  const body = await readJsonObjectBody(request, 'Preset', MAX_PRESET_BODY_BYTES);

  let action = 'save';
  if (hasOwn(body, 'action') && body['action'] !== undefined) {
    if (typeof body['action'] !== 'string') {
      throw new LayerApiError(400, 'INVALID_ARGS', '"action" must be "save" or "import"');
    }
    action = body['action'].trim().toLowerCase();
  }
  if (action !== 'save' && action !== 'import') {
    throw new LayerApiError(400, 'INVALID_ARGS', '"action" must be "save" or "import"');
  }
  assertAllowedKeys(body, action === 'save' ? PRESET_SAVE_KEYS : PRESET_IMPORT_KEYS, `Preset ${action}`);

  let source: 'ai' | 'owner' = 'owner';
  if (hasOwn(body, 'source') && body['source'] !== undefined) {
    if (body['source'] !== 'ai' && body['source'] !== 'owner') {
      throw new LayerApiError(400, 'INVALID_ARGS', '"source" must be "ai" or "owner"');
    }
    source = body['source'];
  }
  let owner: string | undefined;
  if (hasOwn(body, 'owner') && body['owner'] !== undefined) {
    owner = readNonEmptyString(body['owner'], 'owner', MAX_ACTOR_LENGTH);
  }

  const identity = await resolveSessionIdentity(services);
  if (identity === undefined) {
    throw new LayerApiError(
      503,
      'PRESET_SCOPE_UNAVAILABLE',
      'Session identity is not available to resolve the preset scope',
    );
  }
  const scopeKey = presetScopeKey(identity);

  if (action === 'save') {
    if (!hasOwn(body, 'manifest') || body['manifest'] === undefined) {
      throw new LayerApiError(400, 'INVALID_ARGS', 'Preset save requires a "manifest" object');
    }
    const saved = await presets.saveCustomPreset(body['manifest'], {
      scopeKey,
      source,
      ...(owner !== undefined ? { owner } : {}),
    });
    const response = presetSaveResponse(scopeKey, saved);
    return jsonResponse(response.status, response.body);
  }

  let documentValue: unknown;
  if (hasOwn(body, 'document')) documentValue = body['document'];
  else if (hasOwn(body, 'manifest')) documentValue = body['manifest'];
  if (documentValue === undefined) {
    throw new LayerApiError(
      400,
      'INVALID_ARGS',
      'Preset import requires a "document" (export document or manifest)',
    );
  }
  let asName: string | undefined;
  if (hasOwn(body, 'asName') && body['asName'] !== undefined) {
    asName = validatePresetName(readNonEmptyString(body['asName'], 'asName', MAX_ID_LENGTH));
  }
  let overwrite: boolean | undefined;
  if (hasOwn(body, 'overwrite') && body['overwrite'] !== undefined) {
    if (typeof body['overwrite'] !== 'boolean') {
      throw new LayerApiError(400, 'INVALID_ARGS', '"overwrite" must be a boolean');
    }
    overwrite = body['overwrite'];
  }
  const imported = await presets.importPreset(documentValue, {
    scopeKey,
    source,
    ...(owner !== undefined ? { owner } : {}),
    ...(asName !== undefined ? { asName } : {}),
    ...(overwrite === true ? { overwrite: true } : {}),
  });
  const response = presetSaveResponse(scopeKey, imported);
  return jsonResponse(response.status, response.body);
}

/* -------------------------------------------------------------------------- */
/* Error mapping / routing                                                    */
/* -------------------------------------------------------------------------- */

function mapAgentError(error: AgentError): LayerApiError | undefined {
  switch (error.code) {
    case 'INVALID_ARGS':
      return new LayerApiError(400, 'INVALID_ARGS', error.message);
    case COMPANION_ERROR_CODES.NOT_OWNER:
      return new LayerApiError(403, error.code, error.message);
    case COMPANION_ERROR_CODES.DISPOSED:
      return new LayerApiError(409, error.code, error.message);
    case PRESET_ERROR_CODES.INVALID:
      return new LayerApiError(400, error.code, error.message);
    case PRESET_ERROR_CODES.NOT_FOUND:
      return new LayerApiError(404, error.code, error.message);
    case PRESET_ERROR_CODES.CONFLICT:
      return new LayerApiError(409, error.code, error.message);
    case PRESET_ERROR_CODES.READ_ONLY:
      return new LayerApiError(403, error.code, error.message);
    case PRESET_ERROR_CODES.UNSUPPORTED:
      return new LayerApiError(400, error.code, error.message);
    default:
      return undefined;
  }
}

async function routeLayerRequest(
  request: Request,
  url: URL,
  services: LayerApiServices,
): Promise<Response> {
  const pathname = url.pathname;
  switch (pathname) {
    case '/api/layers/status':
      requireMethod(request, 'GET');
      return handleStatus(services);
    case '/api/layers/live':
      requireMethod(request, 'GET');
      return handleLiveSnapshot(url, services);
    case '/api/context/pack':
      requireMethod(request, 'GET');
      return handleContextPack(url, services);
    case '/api/layers/directives': {
      const method = request.method.toUpperCase();
      if (method === 'GET') return handleListDirectives(url, services);
      if (method === 'POST') return handleSubmitDirective(request, services);
      throw methodNotAllowed(['GET', 'POST']);
    }
    case '/api/layers/directives/ack':
      requireMethod(request, 'POST');
      return handleAcknowledgeDirective(request, services);
    case '/api/layers/reports':
      requireMethod(request, 'POST');
      return handleSubmitReport(request, services);
    case '/api/layers/worker/stop':
      requireMethod(request, 'POST');
      return handleStopWorker(request, services);
    case '/api/layers/chat/bind':
      requireMethod(request, 'POST');
      return handleBindChat(request, services);
    case '/api/layers/posture':
      requireMethod(request, 'POST');
      return handleSetPosture(request, services);
    case '/api/layers/stream':
      requireMethod(request, 'GET');
      return handleStream(request, url, services);
    case '/api/presets': {
      const method = request.method.toUpperCase();
      if (method === 'GET') return handleListPresets(url, services);
      if (method === 'POST') return handleSavePreset(request, services);
      throw methodNotAllowed(['GET', 'POST']);
    }
    default:
      break;
  }
  const presetDetail = matchPresetDetailPath(pathname);
  if (presetDetail !== undefined) {
    requireMethod(request, 'GET');
    return handleGetPreset(presetDetail.category, presetDetail.name, services);
  }
  throw new LayerApiError(404, 'NOT_FOUND', 'Route not found');
}

/* -------------------------------------------------------------------------- */
/* Public entry points                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Handles one layer/context/preset request. Never throws for bad input or
 * backend failures: known errors map to the `{ ok:false, error }` envelope,
 * unexpected failures are logged and reported as a generic 500.
 */
export async function handleLayerRequest(
  request: Request,
  services: LayerApiServices,
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(request.url, 'http://local');
  } catch {
    return errorResponse(400, 'INVALID_ARGS', 'Invalid request URL');
  }
  try {
    return await routeLayerRequest(request, url, services);
  } catch (error: unknown) {
    if (error instanceof LayerApiError) {
      return errorResponse(error.status, error.code, error.message, error.headers);
    }
    if (error instanceof AgentError) {
      const mapped = mapAgentError(error);
      if (mapped !== undefined) {
        return errorResponse(mapped.status, mapped.code, mapped.message, mapped.headers);
      }
    }
    services.logger?.error('http layer api request failed', {
      method: request.method,
      path: url.pathname,
      error: describeError(error),
    });
    return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

/** Binds injected services into a reusable `(request) => Promise<Response>` handler. */
export function createLayerApiHandler(
  services: LayerApiServices,
): (request: Request) => Promise<Response> {
  return (request: Request): Promise<Response> => handleLayerRequest(request, services);
}
