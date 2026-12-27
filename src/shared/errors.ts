/**
 * Structured error model shared by CLI, MCP tools and all backends.
 * Every failure carries a stable machine-readable `code`, a human message,
 * optional details and (when known) the active mode/backend.
 */

export const CODES = Object.freeze({
  INVALID_ARGS: 'INVALID_ARGS',
  SERVER_UNREACHABLE: 'SERVER_UNREACHABLE',
  PROBE_FAILED: 'PROBE_FAILED',
  MODE_NOT_AVAILABLE: 'MODE_NOT_AVAILABLE',
  MODE_UNSUPPORTED: 'MODE_UNSUPPORTED',
  CONNECT_FAILED: 'CONNECT_FAILED',
  NOT_CONNECTED: 'NOT_CONNECTED',
  NOT_IN_WORLD: 'NOT_IN_WORLD',
  ALREADY_CONNECTED: 'ALREADY_CONNECTED',
  UNSUPPORTED_BY_MODE: 'UNSUPPORTED_BY_MODE',
  BACKEND_ERROR: 'BACKEND_ERROR',
  BACKEND_UNAVAILABLE: 'BACKEND_UNAVAILABLE',
  HEADLESSMC_UNAVAILABLE: 'HEADLESSMC_UNAVAILABLE',
  HEADLESSMC_LAUNCH_FAILED: 'HEADLESSMC_LAUNCH_FAILED',
  TIMEOUT: 'TIMEOUT',
  ACTION_FAILED: 'ACTION_FAILED',
  CANCELLED: 'CANCELLED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const);

export type AgentErrorCode = (typeof CODES)[keyof typeof CODES];

export interface AgentErrorContext {
  mode?: string;
  backend?: string;
}

export interface AgentErrorJson {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
    mode?: string;
    backend?: string;
  };
}

export class AgentError extends Error {
  readonly code: string;
  details?: unknown;
  mode?: string;
  backend?: string;
  [key: string]: unknown;

  constructor(
    code: string,
    message: string,
    details?: unknown,
    extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    if (details !== undefined) this.details = details;
    Object.assign(this, extra);
  }

  toJSON(ctx: AgentErrorContext = {}): AgentErrorJson {
    const mode = ctx.mode ?? this.mode;
    const backend = ctx.backend ?? this.backend;
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
        ...(mode ? { mode } : {}),
        ...(backend ? { backend } : {}),
      },
    };
  }
}

function readProperty(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return (value as Record<string, unknown>)[key];
}

export function toAgentError(err: unknown, fallbackCode = 'INTERNAL_ERROR'): AgentError {
  if (err instanceof AgentError) return err;
  const rawMessage = readProperty(err, 'message');
  const message = typeof rawMessage === 'string' && rawMessage ? rawMessage : String(err);
  return new AgentError(fallbackCode, message, {
    name: readProperty(err, 'name'),
    causeCode: readProperty(err, 'code'),
  });
}
