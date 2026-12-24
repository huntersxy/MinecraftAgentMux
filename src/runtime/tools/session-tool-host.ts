/**
 * Session tool host port for the base tool layer.
 *
 * The new tool layer (`src/tools/**`) stays backend-agnostic: base primitives
 * are bound by the composition root to this narrow host interface instead of
 * reaching into a protocol backend, HeadlessMC bridge or legacy `McAgent`.
 * Every method receives an explicit `ActionContext` (mapped from the tool
 * call context by `toActionContext`) plus the validated tool arguments.
 *
 * A default unsupported adapter is provided so wiring can start before a real
 * backend adapter exists: missing capabilities fail with an `AgentError`
 * (`UNSUPPORTED_BY_MODE`), never with a silent success. Composition roots
 * that only implement a subset can use `composeSessionToolHost`.
 */
import type { z } from 'zod';
import type { ActionContext, SessionIdentity } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { TOOL_ERROR_CODES } from '../../tools/core/index.ts';
import type { ToolAudience, ToolCallContext } from '../../tools/core/index.ts';
import type {
  attackTool,
  chatTool,
  clickTool,
  connectTool,
  digTool,
  disconnectTool,
  inventoryTool,
  lookTool,
  moveTool,
  screenTool,
  statusTool,
  stopTool,
  useTool,
  waitTool,
} from '../../tools/definitions/index.ts';

/** Argument shapes re-derived from the frozen tool definitions (single source of truth). */
export type HostStatusArgs = z.infer<(typeof statusTool)['inputSchema']>;
export type HostConnectArgs = z.infer<(typeof connectTool)['inputSchema']>;
export type HostDisconnectArgs = z.infer<(typeof disconnectTool)['inputSchema']>;
export type HostChatArgs = z.infer<(typeof chatTool)['inputSchema']>;
export type HostWaitArgs = z.infer<(typeof waitTool)['inputSchema']>;
export type HostStopArgs = z.infer<(typeof stopTool)['inputSchema']>;
export type HostLookArgs = z.infer<(typeof lookTool)['inputSchema']>;
export type HostMoveArgs = z.infer<(typeof moveTool)['inputSchema']>;
export type HostUseArgs = z.infer<(typeof useTool)['inputSchema']>;
export type HostAttackArgs = z.infer<(typeof attackTool)['inputSchema']>;
export type HostDigArgs = z.infer<(typeof digTool)['inputSchema']>;
export type HostClickArgs = z.infer<(typeof clickTool)['inputSchema']>;
export type HostScreenArgs = z.infer<(typeof screenTool)['inputSchema']>;
export type HostInventoryArgs = z.infer<(typeof inventoryTool)['inputSchema']>;

/**
 * Raw/world state observation args handled directly by the backend host
 * (`state` and `blocks` at minimum; `action` stays open for future raw probes).
 */
export interface HostObserveArgs {
  readonly action?: string;
  readonly radius?: number;
  readonly center?: { readonly x: number; readonly y: number; readonly z: number };
  readonly bounds?: {
    readonly min: { readonly x: number; readonly y: number; readonly z: number };
    readonly max: { readonly x: number; readonly y: number; readonly z: number };
  };
  readonly level?: number;
  readonly placeId?: string;
  readonly layers?: readonly string[];
  readonly blockTypes?: readonly string[];
  readonly hotspotTypes?: readonly string[];
  readonly limit?: number;
  readonly includeStale?: boolean;
  readonly dimension?: string;
}

/**
 * Narrow backend port for base tools. Implementations translate these calls
 * to Mineflayer, HeadlessMC or another protocol/real-client backend.
 * `defaultIdentity` is optional; when present it is used for tool calls that
 * do not carry `ToolCallContext.session` (e.g. `status` while disconnected).
 */
export interface SessionToolHost {
  readonly defaultIdentity?: SessionIdentity;
  status(args: HostStatusArgs, ctx: ActionContext): Promise<unknown>;
  connect(args: HostConnectArgs, ctx: ActionContext): Promise<unknown>;
  disconnect(args: HostDisconnectArgs, ctx: ActionContext): Promise<unknown>;
  chat(args: HostChatArgs, ctx: ActionContext): Promise<unknown>;
  wait(args: HostWaitArgs, ctx: ActionContext): Promise<unknown>;
  stop(args: HostStopArgs, ctx: ActionContext): Promise<unknown>;
  look(args: HostLookArgs, ctx: ActionContext): Promise<unknown>;
  move(args: HostMoveArgs, ctx: ActionContext): Promise<unknown>;
  use(args: HostUseArgs, ctx: ActionContext): Promise<unknown>;
  attack(args: HostAttackArgs, ctx: ActionContext): Promise<unknown>;
  dig(args: HostDigArgs, ctx: ActionContext): Promise<unknown>;
  click(args: HostClickArgs, ctx: ActionContext): Promise<unknown>;
  screen(args: HostScreenArgs, ctx: ActionContext): Promise<unknown>;
  observe(args: HostObserveArgs, ctx: ActionContext): Promise<unknown>;
  inventory(args: HostInventoryArgs, ctx: ActionContext): Promise<unknown>;
}

/** Stable binding-layer error code for a missing session identity. */
export const SESSION_IDENTITY_REQUIRED = 'SESSION_IDENTITY_REQUIRED';

export interface ActionContextMappingOptions {
  /** Tool name used in error details (e.g. `mc_look`). */
  readonly tool?: string;
  /** Host-level fallback when `ToolCallContext.session` is absent. */
  readonly fallbackIdentity?: SessionIdentity;
}

/**
 * Maps a `ToolCallContext` to the module-level `ActionContext`:
 * `session -> identity`, `signal -> signal`, `deadlineMs -> deadlineMs`,
 * `traceId -> traceId`. Missing identity fails explicitly; the binding layer
 * never invents a session silently.
 */
export function toActionContext(ctx: ToolCallContext, options: ActionContextMappingOptions = {}): ActionContext {
  const identity = ctx.session ?? options.fallbackIdentity;
  if (identity === undefined) {
    const tool = options.tool ?? 'tool';
    throw new AgentError(
      SESSION_IDENTITY_REQUIRED,
      `${tool} requires a session identity: pass ToolCallContext.session or configure SessionToolHost.defaultIdentity`,
      { tool, ...(options.tool !== undefined ? { name: options.tool } : {}) },
    );
  }
  return {
    identity,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    ...(ctx.deadlineMs !== undefined ? { deadlineMs: ctx.deadlineMs } : {}),
    ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
  };
}

/** Effective tool audience: explicit `audience` wins over `caller.audience`. */
export function resolveToolAudience(ctx: ToolCallContext): ToolAudience | undefined {
  return ctx.audience ?? ctx.caller?.audience;
}

/**
 * Structured error used whenever a handler has no bound service/port for the
 * requested tool. The tool runtime normalizes it to an `AgentError` with the
 * same code (`CAPABILITY_UNAVAILABLE`).
 */
export function bindingUnavailable(tool: string, missing: string, reason?: string): AgentError {
  return new AgentError(
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
    reason ?? `${tool} is unavailable: no ${missing} is configured for this tool runtime`,
    { tool, missing },
  );
}

export interface UnsupportedSessionToolHostOptions {
  /** Error code for unsupported calls (default `UNSUPPORTED_BY_MODE`). */
  readonly code?: string;
  /** Optional adapter label included in messages/details. */
  readonly adapter?: string;
}

/**
 * Default host adapter: every method throws a structured `AgentError`.
 * Composition roots swap in real adapters method-by-method, or use this as
 * the explicit degraded state when a backend cannot support an action.
 */
export function createUnsupportedSessionToolHost(options: UnsupportedSessionToolHostOptions = {}): SessionToolHost {
  const code = options.code ?? CODES.UNSUPPORTED_BY_MODE;
  const adapter = options.adapter;
  const fail = (action: string): never => {
    throw new AgentError(
      code,
      `${adapter !== undefined ? `${adapter}: ` : ''}session host action "${action}" is not supported by this adapter`,
      { action, ...(adapter !== undefined ? { adapter } : {}), code },
    );
  };
  return {
    status(): Promise<never> { return fail('status'); },
    connect(): Promise<never> { return fail('connect'); },
    disconnect(): Promise<never> { return fail('disconnect'); },
    chat(): Promise<never> { return fail('chat'); },
    wait(): Promise<never> { return fail('wait'); },
    stop(): Promise<never> { return fail('stop'); },
    look(): Promise<never> { return fail('look'); },
    move(): Promise<never> { return fail('move'); },
    use(): Promise<never> { return fail('use'); },
    attack(): Promise<never> { return fail('attack'); },
    dig(): Promise<never> { return fail('dig'); },
    click(): Promise<never> { return fail('click'); },
    screen(): Promise<never> { return fail('screen'); },
    observe(): Promise<never> { return fail('observe'); },
    inventory(): Promise<never> { return fail('inventory'); },
  };
}

/**
 * Builds a host from partial implementations; methods that are not provided
 * fall back to the structured unsupported error instead of pretending success.
 */
export function composeSessionToolHost(overrides: Partial<SessionToolHost> = {}): SessionToolHost {
  const fallback = createUnsupportedSessionToolHost();
  const pick = <K extends keyof SessionToolHost>(key: K): SessionToolHost[K] => {
    const override = overrides[key];
    return override ?? fallback[key];
  };
  return {
    ...(overrides.defaultIdentity !== undefined ? { defaultIdentity: overrides.defaultIdentity } : {}),
    status: pick('status'),
    connect: pick('connect'),
    disconnect: pick('disconnect'),
    chat: pick('chat'),
    wait: pick('wait'),
    stop: pick('stop'),
    look: pick('look'),
    move: pick('move'),
    use: pick('use'),
    attack: pick('attack'),
    dig: pick('dig'),
    click: pick('click'),
    screen: pick('screen'),
    observe: pick('observe'),
    inventory: pick('inventory'),
  };
}
