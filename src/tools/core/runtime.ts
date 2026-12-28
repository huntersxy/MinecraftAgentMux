/**
 * Tool execution runtime. Pipeline:
 *   lookup (definition + handler) -> audience policy -> Zod validation ->
 *   capability pre-check -> execution gate (acquire/release in finally) ->
 *   safety gate -> handler -> output normalization -> telemetry.
 *
 * `invoke` resolves to a normalized `ToolCallResult` on success and rejects
 * with an `AgentError` on every failure (unknown tool, unbound handler,
 * invalid arguments, missing capability, gate rejection, safety rejection,
 * handler exception, invalid output). Telemetry failures are swallowed and can
 * never affect the tool call.
 */
import type { ZodError } from 'zod';
import { AgentError, CODES } from '../../shared/errors.ts';
import type { ToolRegistry } from './registry.ts';
import { isToolCallResult, TOOL_ERROR_CODES } from './types.ts';
import type {
  AnyToolDefinition,
  ToolAudience,
  ToolCallContext,
  ToolCaller,
  ToolCallResult,
  ToolContentBlock,
  ToolExecutionMode,
  ToolRequirements,
} from './types.ts';

export interface ToolCapabilityCheckResult {
  readonly ok: boolean;
  readonly missing: readonly string[];
}

export interface ToolCapabilityResolver {
  check(requirements: ToolRequirements): ToolCapabilityCheckResult | Promise<ToolCapabilityCheckResult>;
}

export interface ToolGateAcquireParams {
  /** MCP-facing tool name (e.g. `mc_goto`). */
  readonly name: string;
  readonly definition: AnyToolDefinition;
  readonly mode: ToolExecutionMode;
  readonly preemptible: boolean;
  readonly preemptsIdle: boolean;
  readonly priority: number;
  readonly context: ToolCallContext;
}

export type ToolGateRelease = () => void | Promise<void>;

export interface ToolExecutionGate {
  acquire(params: ToolGateAcquireParams): ToolGateRelease | Promise<ToolGateRelease>;
}

export interface ToolSafetyCheckParams {
  readonly definition: AnyToolDefinition;
  readonly args: unknown;
  readonly ctx: ToolCallContext;
}

export type ToolSafetyDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason?: string; readonly code?: string };

export interface ToolSafetyGate {
  /** Return `undefined` or `{ ok: true }` to allow the call. */
  check(params: ToolSafetyCheckParams): ToolSafetyDecision | undefined | Promise<ToolSafetyDecision | undefined>;
}

export interface ToolTelemetryError {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export interface ToolTelemetryEvent {
  readonly type: 'start' | 'finish' | 'error';
  /** MCP-facing tool name. */
  readonly tool: string;
  /** Short tool name. */
  readonly name: string;
  readonly durationMs: number;
  readonly timestamp: number;
  readonly caller?: ToolCaller;
  readonly audience?: ToolAudience;
  readonly traceId?: string;
  /** Present on `finish` (false when the handler returned `isError: true`) and `error`. */
  readonly ok?: boolean;
  readonly error?: ToolTelemetryError;
}

export type ToolTelemetrySink = (event: ToolTelemetryEvent) => void | Promise<void>;

export interface ToolTelemetry {
  onEvent?: ToolTelemetrySink;
}

export interface ToolRuntimeOptions {
  readonly registry: ToolRegistry;
  readonly capabilities?: ToolCapabilityResolver;
  readonly gate?: ToolExecutionGate;
  readonly safety?: ToolSafetyGate;
  readonly telemetry?: ToolTelemetry | ToolTelemetrySink;
}

export interface ToolValidationIssue {
  readonly path: readonly (string | number)[];
  readonly code: string;
  readonly message: string;
}

function readProperty(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return (value as Readonly<Record<string, unknown>>)[key];
}

function normalizeToolError(err: unknown, fallbackCode: string, tool: string): AgentError {
  if (err instanceof AgentError) return err;
  const rawCode = readProperty(err, 'code');
  const code = typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : fallbackCode;
  const rawMessage = readProperty(err, 'message');
  const fallbackMessage = typeof err === 'string' && err.length > 0 ? err : 'Tool execution failed';
  const message = typeof rawMessage === 'string' && rawMessage.length > 0 ? rawMessage : fallbackMessage;
  const rawName = readProperty(err, 'name');
  return new AgentError(code, message, {
    tool,
    ...(typeof rawName === 'string' ? { causeName: rawName } : {}),
    ...(rawCode !== undefined ? { causeCode: rawCode } : {}),
  });
}

function summarizeIssues(error: ZodError): readonly ToolValidationIssue[] {
  return error.issues.slice(0, 8).map((issue) => ({
    path: issue.path.map((segment) => (typeof segment === 'number' ? segment : String(segment))),
    code: issue.code,
    message: issue.message,
  }));
}

function validationError(definition: AnyToolDefinition, error: ZodError): AgentError {
  const issues = summarizeIssues(error);
  const first = issues[0];
  const pathText = first === undefined || first.path.length === 0 ? 'args' : first.path.join('.');
  const detail = first === undefined ? 'invalid arguments' : first.message;
  return new AgentError(CODES.INVALID_ARGS, `${definition.mcpName} ${pathText}: ${detail}`, {
    tool: definition.mcpName,
    issues,
  });
}

function resolveAudience(ctx: ToolCallContext): ToolAudience | undefined {
  return ctx.audience ?? ctx.caller?.audience;
}

/**
 * Wrap a handler's return value. Explicit `ToolCallResult` values keep their
 * ordered content blocks (including images) and are never JSON-stringified;
 * plain values become `{ content: [{ type: 'text', text: JSON.stringify(v) }], structured: v }`
 * (`undefined` becomes JSON `null`). Non-serializable values raise INTERNAL_ERROR.
 */
export function normalizeToolOutput(output: unknown, toolName: string): ToolCallResult {
  if (isToolCallResult(output)) {
    const content: readonly ToolContentBlock[] = output.content.map((block) => (
      block.type === 'text'
        ? { type: 'text', text: block.text }
        : { type: 'image', data: block.data, mimeType: block.mimeType }
    ));
    return {
      content,
      ...(output.structured !== undefined ? { structured: output.structured } : {}),
      ...(output.isError !== undefined ? { isError: output.isError } : {}),
    };
  }
  if (typeof output === 'function' || typeof output === 'symbol') {
    return { content: [{ type: 'text', text: 'null' }], structured: null };
  }
  const structured: unknown = output === undefined ? null : output;
  try {
    const serialized = JSON.stringify(structured);
    return { content: [{ type: 'text', text: serialized }], structured };
  } catch {
    throw new AgentError(CODES.INTERNAL_ERROR, `Tool ${toolName} returned a non-serializable result`, { tool: toolName });
  }
}

export class ToolRuntime {
  readonly registry: ToolRegistry;
  readonly #capabilities: ToolCapabilityResolver | undefined;
  readonly #gate: ToolExecutionGate | undefined;
  readonly #safety: ToolSafetyGate | undefined;
  readonly #telemetry: ToolTelemetry | ToolTelemetrySink | undefined;

  constructor(options: ToolRuntimeOptions) {
    this.registry = options.registry;
    this.#capabilities = options.capabilities;
    this.#gate = options.gate;
    this.#safety = options.safety;
    this.#telemetry = options.telemetry;
  }

  async invoke(name: string, rawArgs: unknown = {}, ctx: ToolCallContext = {}): Promise<ToolCallResult> {
    const startedAt = Date.now();
    const definition = this.registry.get(name);
    if (definition === undefined) {
      const error = new AgentError(TOOL_ERROR_CODES.UNKNOWN_TOOL, `Unknown tool: ${name}`, { tool: name });
      await this.#emit(this.#errorEvent(error, name, name, startedAt, ctx, resolveAudience(ctx)));
      throw error;
    }
    const effectiveAudience = resolveAudience(ctx);
    const effectiveCtx: ToolCallContext = { ...ctx, nowMs: ctx.nowMs ?? startedAt };
    const eventContext = this.#eventContext(ctx, effectiveAudience);
    await this.#emit({
      type: 'start',
      tool: definition.mcpName,
      name: definition.name,
      durationMs: 0,
      timestamp: Date.now(),
      ...eventContext,
    });
    try {
      const result = await this.#execute(definition, rawArgs ?? {}, effectiveCtx, effectiveAudience);
      await this.#emit({
        type: 'finish',
        tool: definition.mcpName,
        name: definition.name,
        durationMs: Math.max(0, Date.now() - startedAt),
        timestamp: Date.now(),
        ok: result.isError !== true,
        ...eventContext,
      });
      return result;
    } catch (err) {
      const error = normalizeToolError(err, CODES.INTERNAL_ERROR, definition.mcpName);
      await this.#emit(this.#errorEvent(error, definition.mcpName, definition.name, startedAt, ctx, effectiveAudience));
      throw error;
    }
  }

  async #execute(
    definition: AnyToolDefinition,
    rawArgs: unknown,
    ctx: ToolCallContext,
    audience: ToolAudience | undefined,
  ): Promise<ToolCallResult> {
    const tool = definition.mcpName;
    if (audience !== undefined && !definition.audiences.includes(audience)) {
      throw new AgentError(TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN, `${tool} is not available to audience "${audience}"`, {
        tool,
        audience,
        allowedAudiences: [...definition.audiences],
      });
    }
    const handler = this.registry.getHandler(definition.name);
    if (handler === undefined) {
      throw new AgentError(TOOL_ERROR_CODES.TOOL_NOT_BOUND, `Tool ${tool} has no bound handler`, { tool });
    }

    const parsed = definition.inputSchema.safeParse(rawArgs);
    if (!parsed.success) throw validationError(definition, parsed.error);
    const args: unknown = parsed.data;

    if (ctx.signal?.aborted === true) {
      throw new AgentError(CODES.CANCELLED, `${tool} was cancelled before execution`, { tool });
    }

    const requirements = definition.requirements;
    if (this.#capabilities !== undefined && requirements !== undefined) {
      let capability: ToolCapabilityCheckResult;
      try {
        capability = await this.#capabilities.check(requirements);
      } catch (err) {
        throw normalizeToolError(err, CODES.INTERNAL_ERROR, tool);
      }
      if (!capability.ok) {
        const missing = [...capability.missing];
        throw new AgentError(
          TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
          `${tool} requires unavailable capability: ${missing.length > 0 ? missing.join(', ') : 'unspecified requirement'}`,
          { tool, missing, requirements },
        );
      }
    }

    const execution = definition.execution;
    const preemptible = execution.preemptible ?? execution.mode !== 'exclusive';
    const preemptsIdle = execution.preemptsIdle ?? execution.mode !== 'read';
    const priority = execution.priority ?? 0;
    let release: ToolGateRelease | undefined;
    if (this.#gate !== undefined) {
      try {
        const acquired = await this.#gate.acquire({
          name: tool,
          definition,
          mode: execution.mode,
          preemptible,
          preemptsIdle,
          priority,
          context: ctx,
        });
        if (typeof acquired === 'function') release = acquired;
      } catch (err) {
        throw normalizeToolError(err, CODES.INTERNAL_ERROR, tool);
      }
    }

    let primaryError: AgentError | undefined;
    let output: ToolCallResult | undefined;
    try {
      const checkAborted = (): boolean => ctx.signal?.aborted === true;
      if (checkAborted()) {
        throw new AgentError(CODES.CANCELLED, `${tool} was cancelled while waiting to execute`, { tool });
      }
      if (ctx.deadlineMs !== undefined && Date.now() >= ctx.deadlineMs) {
        throw new AgentError(CODES.TIMEOUT, `${tool} exceeded deadline while waiting to execute`, {
          tool,
          deadlineMs: ctx.deadlineMs,
        });
      }
      if (this.#safety !== undefined) {
        let decision: ToolSafetyDecision | undefined;
        try {
          decision = await this.#safety.check({ definition, args, ctx });
        } catch (err) {
          throw normalizeToolError(err, CODES.INTERNAL_ERROR, tool);
        }
        if (decision?.ok === false) {
          const code = typeof decision.code === 'string' && decision.code.length > 0
            ? decision.code
            : TOOL_ERROR_CODES.SAFETY_BLOCKED;
          const reason = typeof decision.reason === 'string' && decision.reason.length > 0
            ? decision.reason
            : `${tool} was rejected by the safety policy`;
          throw new AgentError(code, `${tool} blocked by safety policy: ${reason}`, { tool, reason, code });
        }
      }

      const rawOutput: unknown = await handler(args, ctx);
      let normalizedInput: unknown = rawOutput;
      if (definition.outputSchema !== undefined && !isToolCallResult(rawOutput)) {
        const parsedOutput = definition.outputSchema.safeParse(rawOutput);
        if (!parsedOutput.success) {
          throw new AgentError(CODES.INTERNAL_ERROR, `${tool} produced output that does not match its outputSchema`, {
            tool,
            issues: summarizeIssues(parsedOutput.error),
          });
        }
        normalizedInput = parsedOutput.data;
      }
      output = normalizeToolOutput(normalizedInput, tool);
    } catch (err) {
      primaryError = normalizeToolError(err, CODES.INTERNAL_ERROR, tool);
    }

    if (release !== undefined) {
      try {
        await release();
      } catch (releaseError) {
        primaryError ??= normalizeToolError(releaseError, CODES.INTERNAL_ERROR, tool);
      }
    }
    if (primaryError !== undefined) throw primaryError;
    if (output === undefined) {
      throw new AgentError(CODES.INTERNAL_ERROR, `${tool} completed without producing a result`, { tool });
    }
    return output;
  }

  #eventContext(ctx: ToolCallContext, audience: ToolAudience | undefined): {
    readonly caller?: ToolCaller;
    readonly audience?: ToolAudience;
    readonly traceId?: string;
  } {
    return {
      ...(ctx.caller !== undefined ? { caller: ctx.caller } : {}),
      ...(audience !== undefined ? { audience } : {}),
      ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
    };
  }

  #errorEvent(
    error: AgentError,
    tool: string,
    name: string,
    startedAt: number,
    ctx: ToolCallContext,
    audience: ToolAudience | undefined,
  ): ToolTelemetryEvent {
    return {
      type: 'error',
      tool,
      name,
      durationMs: Math.max(0, Date.now() - startedAt),
      timestamp: Date.now(),
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
      ...this.#eventContext(ctx, audience),
    };
  }

  async #emit(event: ToolTelemetryEvent): Promise<void> {
    const telemetry = this.#telemetry;
    if (telemetry === undefined) return;
    const sink = typeof telemetry === 'function' ? telemetry : telemetry.onEvent;
    if (sink === undefined) return;
    try {
      await sink(event);
    } catch {
      /* Telemetry failures must never affect tool execution. */
    }
  }
}

export function createToolRuntime(options: ToolRuntimeOptions): ToolRuntime {
  return new ToolRuntime(options);
}
