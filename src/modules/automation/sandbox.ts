/**
 * Sandbox contracts for script presets.
 *
 * A sandbox preset runs JavaScript against a *capability*, never against the
 * host: `PresetSandboxPort` implementations receive only `source`, plain
 * params/config, a read-only context snapshot, budgets and a
 * `SandboxToolGateway`. The gateway is the single choke point for tool calls:
 * it enforces the allowlist, the call budget and cancellation before invoking
 * the tool runtime through `PresetToolInvoker`.
 */
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, toAgentError } from '../../shared/errors.ts';
import {
  PRESET_ERROR_CODES,
  isPresetRecord,
  isPublicToolName,
  type PresetErrorPayload,
} from './preset-types.ts';

/* -------------------------------------------------------------------------- */
/* Tool invocation contract                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Narrow binding to the tool runtime. Implementations execute a public tool
 * (`mc_search`, `mc_use`, a domain entry, ...) in the given ActionContext and
 * throw/return structured errors. Internal services, files and network are
 * never part of this interface.
 */
export interface PresetToolInvoker {
  invoke(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<unknown>;
}

/* -------------------------------------------------------------------------- */
/* Sandbox budgets                                                            */
/* -------------------------------------------------------------------------- */

export const PRESET_SANDBOX_DEFAULTS = Object.freeze({
  /** Wall-clock budget for one sandbox run (milliseconds). */
  timeoutMs: 10_000,
  /** Maximum number of tool calls forwarded through the gateway per run. */
  maxSteps: 50,
  /** Maximum number of log lines returned to the caller. */
  maxLogs: 100,
  /** Longer log lines are truncated. */
  maxLogLength: 500,
});

/* -------------------------------------------------------------------------- */
/* Restricted `mc` API naming                                                 */
/* -------------------------------------------------------------------------- */

/** Names that cannot be used as per-tool sugar methods on the `mc` object. */
export const RESERVED_SANDBOX_METHODS: readonly string[] = Object.freeze([
  'call',
  'tools',
  'log',
  'then',
  'toJSON',
  'constructor',
  'prototype',
  '__proto__',
]);

export interface SandboxApiMethod {
  /** Method on the script's `mc` object, e.g. `search`. */
  readonly method: string;
  /** Underlying public tool name, e.g. `mc_search`. */
  readonly tool: string;
}

/**
 * Maps a public tool name to its sugar method on `mc` (`mc_search` -> `search`).
 * Reserved or invalid names return `null` and stay reachable through `mc.call`.
 */
export function sandboxToolMethodName(toolName: string): string | null {
  if (!isPublicToolName(toolName)) return null;
  const method = toolName.startsWith('mc_') ? toolName.slice(3) : toolName;
  if (method === '' || RESERVED_SANDBOX_METHODS.includes(method)) return null;
  return method;
}

/** Lists the sugar methods exposed for an allowlist (deterministic order). */
export function sandboxToolMethodEntries(allowedTools: readonly string[]): readonly SandboxApiMethod[] {
  const entries: SandboxApiMethod[] = [];
  for (const tool of allowedTools) {
    const method = sandboxToolMethodName(tool);
    if (method !== null) entries.push({ method, tool });
  }
  return entries;
}

/* -------------------------------------------------------------------------- */
/* Sandbox tool gateway                                                       */
/* -------------------------------------------------------------------------- */

export interface SandboxToolGatewayOptions {
  readonly invoker: PresetToolInvoker;
  /** Public tool names this sandbox may call; everything else is rejected. */
  readonly allowedTools: readonly string[];
  /** Optional additional call budget enforced by the gateway itself. */
  readonly maxCalls?: number;
}

/**
 * The only capability handed to sandbox scripts. `call` is fail-closed:
 *  - tool names not in `allowedTools` -> PRESET_SANDBOX_VIOLATION (never invoked)
 *  - call budget exhausted -> PRESET_BUDGET_EXCEEDED
 *  - aborted ActionContext -> PRESET_CANCELLED (before and after invocation)
 */
export interface SandboxToolGateway {
  readonly allowedTools: readonly string[];
  readonly callCount: number;
  call(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<unknown>;
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function createSandboxToolGateway(options: SandboxToolGatewayOptions): SandboxToolGateway {
  const rawTools = Array.isArray(options.allowedTools) ? options.allowedTools : [];
  const allowed: string[] = [];
  const seen = new Set<string>();
  for (const rawTool of rawTools) {
    if (typeof rawTool !== 'string') {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Allowed sandbox tools must be public tool names (strings).');
    }
    const tool = rawTool.trim();
    if (!isPublicToolName(tool)) {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, `Invalid sandbox tool name "${tool}".`, { tool });
    }
    if (!seen.has(tool)) {
      seen.add(tool);
      allowed.push(tool);
    }
  }
  const maxCalls = options.maxCalls;
  if (maxCalls !== undefined && (!Number.isInteger(maxCalls) || maxCalls < 1)) {
    throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Sandbox maxCalls must be a positive integer.');
  }
  const invoker = options.invoker;
  const allowedTools: readonly string[] = Object.freeze(allowed);
  let calls = 0;

  return {
    allowedTools,
    get callCount(): number {
      return calls;
    },
    async call(
      toolName: string,
      args: Readonly<Record<string, unknown>>,
      ctx: ActionContext,
    ): Promise<unknown> {
      if (isSignalAborted(ctx.signal)) {
        throw new AgentError(PRESET_ERROR_CODES.CANCELLED, 'Preset execution was cancelled.');
      }
      if (!seen.has(toolName)) {
        throw new AgentError(
          PRESET_ERROR_CODES.SANDBOX_VIOLATION,
          `Tool "${toolName}" is not allowed in this preset sandbox.`,
          { toolName, allowedTools },
        );
      }
      if (maxCalls !== undefined && calls >= maxCalls) {
        throw new AgentError(
          PRESET_ERROR_CODES.BUDGET_EXCEEDED,
          `Preset sandbox exceeded its tool-call budget of ${maxCalls} call(s).`,
          { maxCalls, calls },
        );
      }
      calls += 1;
      try {
        const result = await invoker.invoke(toolName, args, ctx);
        if (isSignalAborted(ctx.signal)) {
          throw new AgentError(PRESET_ERROR_CODES.CANCELLED, 'Preset execution was cancelled.');
        }
        return result;
      } catch (error) {
        throw toAgentError(error, PRESET_ERROR_CODES.EXECUTION_FAILED);
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Sandbox port                                                               */
/* -------------------------------------------------------------------------- */

export interface PresetSandboxRunInput {
  /** JavaScript function expression, arrow function, expression or IIFE. */
  readonly source: string;
  /** Only `1` is supported by the current runtime. */
  readonly apiVersion: number;
  readonly params: Readonly<Record<string, unknown>>;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly ctx: ActionContext;
  /** Wall-clock budget in milliseconds (host timer + vm timeout). */
  readonly timeoutMs?: number;
  /** Maximum tool calls the script may make through `mc`. */
  readonly maxSteps?: number;
  /**
   * Whitelisted capabilities; never expose services, files or network. A
   * sandbox runtime instance may bind a default gateway, otherwise this field
   * is required (runs without any gateway fail with PRESET_UNSUPPORTED).
   */
  readonly gateway?: SandboxToolGateway;
}

export interface PresetSandboxStats {
  readonly calls: number;
  readonly durationMs: number;
}

export interface PresetSandboxRunResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: PresetErrorPayload;
  readonly logs?: readonly string[];
  readonly stats?: PresetSandboxStats;
}

export interface PresetSandboxPort {
  run(input: PresetSandboxRunInput): Promise<PresetSandboxRunResult>;
}

/** Runtime guard used by registries and adapters accepting custom ports. */
export function isPresetSandboxPort(value: unknown): value is PresetSandboxPort {
  return isPresetRecord(value) && typeof value['run'] === 'function';
}

/* -------------------------------------------------------------------------- */
/* Contract text shared with skill documentation                              */
/* -------------------------------------------------------------------------- */

/**
 * Human-readable sandbox contract rendered into every domain skill document,
 * so the documentation and the runtime cannot drift apart silently.
 */
export const PRESET_SANDBOX_CONTRACT: readonly string[] = Object.freeze([
  'Language: JavaScript, apiVersion 1.',
  'Source forms: `async function (mc, params, ctx, config) { ... }`, an arrow function, an expression, or an IIFE such as `(async () => { ... })()`. The callable form receives the same four arguments as the injected globals.',
  'Injected globals: `mc` (allowlisted tools), `params` (frozen, validated, defaults applied), `ctx` (frozen snapshot: identity, traceId, deadlineMs), `config` (frozen merged configuration).',
  'Tool calls: `await mc.call("mc_search", { ... })` or sugar `await mc.search({ ... })`; `mc.tools` lists the allowlist; `mc.log(message)` writes a safe log line.',
  'No require/import/process/fs/network/timers/eval: only pure JavaScript plus the frozen `mc` gateway are available. Non-allowlisted tool names are rejected before invocation (PRESET_SANDBOX_VIOLATION).',
  'Budgets: `timeoutMs` bounds sync and async execution (PRESET_TIMEOUT); `maxSteps` bounds tool calls (PRESET_BUDGET_EXCEEDED); cancellation via the ActionContext signal returns PRESET_CANCELLED and aborts in-flight gateway calls.',
  'Result: `{ ok: true, value, logs, stats }` on success, `{ ok: false, error: { code, message, details? }, logs, stats }` on failure. Tool results and arguments cross the sandbox as JSON.',
]);
