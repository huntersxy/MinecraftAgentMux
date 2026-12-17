/**
 * Structured error model shared by CLI, MCP tools and all backends.
 * Every failure carries a stable machine-readable `code`, a human message,
 * optional details and (when known) the active mode/backend.
 */
export class AgentError extends Error {
  constructor(code, message, details = undefined, extra = {}) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    if (details !== undefined) this.details = details;
    Object.assign(this, extra);
  }

  toJSON(ctx = {}) {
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

export function toAgentError(err, fallbackCode = 'INTERNAL_ERROR') {
  if (err instanceof AgentError) return err;
  return new AgentError(fallbackCode, err?.message || String(err), {
    name: err?.name,
    causeCode: err?.code,
  });
}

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
});
