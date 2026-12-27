/**
 * Server-Sent Events transport for `GET /api/layers/stream`.
 *
 * The companion module owns audience filtering and replay; this adapter only
 * serializes `CompanionStreamFrame`s, sends optional comment/heartbeat lines
 * and guarantees listener/timer cleanup when the response body is cancelled.
 */
import type { LoggerPort } from '../../ports/platform.ts';
import type { CompanionStreamFrame, CompanionStreamSession } from '../../modules/companion/index.ts';
import type { LayerCompanion, LayerStreamOptions } from './layer-types.ts';

const DEFAULT_INITIAL_COMMENT = 'connected';
const HEARTBEAT_COMMENT = 'heartbeat';
const MIN_HEARTBEAT_MS = 10;

export const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
});

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (typeof error === 'string') return error;
  return 'non-error thrown';
}

/** Serializes one stream frame as an SSE event block. */
export function formatCompanionSseFrame(frame: CompanionStreamFrame): string {
  return `id: ${String(frame.id)}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame)}\n\n`;
}

/** Strips line breaks/control characters so comment text can never inject fields. */
function sanitizeComment(value: string): string {
  let output = '';
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined) continue;
    if (code < 0x20 || code === 0x7f) {
      output += ' ';
    } else {
      output += character;
    }
  }
  return output.trim();
}

export interface CreateCompanionSseResponseInput {
  readonly companion: LayerCompanion;
  readonly audience: 'chat' | 'worker' | 'plugin';
  readonly lastEventId?: number;
  readonly stream?: LayerStreamOptions;
  readonly logger?: LoggerPort;
}

/**
 * Builds a 200 `text/event-stream` response backed by `companion.openStream`.
 * Returns `undefined` when the injected companion has no stream capability.
 * The caller must have validated `audience` (never pass `reflex`, `all` or
 * `both` here).
 */
export function createCompanionSseResponse(input: CreateCompanionSseResponseInput): Response | undefined {
  const { companion, audience, lastEventId, logger } = input;
  if (companion.openStream === undefined) return undefined;
  const openStream = companion.openStream.bind(companion);

  const options = input.stream;
  const initialComment = options?.initialComment ?? DEFAULT_INITIAL_COMMENT;
  const rawHeartbeat = options?.heartbeatMs;
  const heartbeatMs =
    typeof rawHeartbeat === 'number' && Number.isFinite(rawHeartbeat) && rawHeartbeat > 0
      ? Math.max(MIN_HEARTBEAT_MS, Math.trunc(rawHeartbeat))
      : 0;
  const encoder = new TextEncoder();

  let session: CompanionStreamSession | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  function cleanup(): void {
    if (closed) return;
    closed = true;
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    const active = session;
    session = undefined;
    if (active !== undefined) {
      try {
        active.unsubscribe();
      } catch (error: unknown) {
        logger?.warn('http layer api sse unsubscribe failed', { error: describeError(error) });
      }
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      const enqueueText = (text: string): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch (error: unknown) {
          logger?.warn('http layer api sse enqueue failed', { error: describeError(error) });
          cleanup();
          return false;
        }
      };

      if (initialComment !== false) {
        const comment = sanitizeComment(initialComment);
        if (comment !== '' && !enqueueText(`: ${comment}\n\n`)) return;
      }

      const listener = (frame: CompanionStreamFrame): void => {
        if (closed) return;
        try {
          enqueueText(formatCompanionSseFrame(frame));
        } catch (error: unknown) {
          logger?.warn('http layer api sse frame serialization failed', { error: describeError(error) });
        }
      };

      session = openStream(
        audience,
        listener,
        lastEventId === undefined ? {} : { lastEventId },
      );
      if (closed) {
        // The stream was cancelled while the subscription was being created.
        const created = session;
        session = undefined;
        created.unsubscribe();
        return;
      }

      if (heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          enqueueText(`: ${HEARTBEAT_COMMENT}\n\n`);
        }, heartbeatMs);
        heartbeatTimer.unref();
      }
    },
    cancel(): void {
      cleanup();
    },
  });

  const headers = new Headers(SSE_HEADERS);
  return new Response(stream, { status: 200, headers });
}
