/**
 * Tool-layer contracts shared by definitions, the registry and the runtime.
 *
 * A definition is pure metadata + Zod schemas; implementations are bound
 * separately through `ToolRegistry.bind`. Handlers receive validated and
 * normalized arguments (Zod defaults applied, unknown keys stripped) and may
 * return either a plain JSON-like value or an explicit `ToolCallResult` with
 * multiple MCP-style content blocks (text + PNG images).
 */
import type { ZodType } from 'zod';
import type { SessionIdentity } from '../../ports/session.ts';

export type ToolAudience = 'chat' | 'worker' | 'plugin' | 'admin';
export type ToolCategory = 'base' | 'advanced' | 'domain';
export type ToolExecutionMode = 'read' | 'mutate' | 'exclusive';

/** Stable error codes emitted by the tool layer itself (handler errors keep their own code). */
export const TOOL_ERROR_CODES = Object.freeze({
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
  TOOL_NOT_BOUND: 'TOOL_NOT_BOUND',
  DUPLICATE_TOOL: 'DUPLICATE_TOOL',
  INVALID_TOOL_NAME: 'INVALID_TOOL_NAME',
  TOOL_ALREADY_BOUND: 'TOOL_ALREADY_BOUND',
  AUDIENCE_FORBIDDEN: 'AUDIENCE_FORBIDDEN',
  CAPABILITY_UNAVAILABLE: 'CAPABILITY_UNAVAILABLE',
  SAFETY_BLOCKED: 'SAFETY_BLOCKED',
  SCHEMA_EXPORT_FAILED: 'SCHEMA_EXPORT_FAILED',
} as const);

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[keyof typeof TOOL_ERROR_CODES];

export interface ToolTextBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface ToolImageBlock {
  readonly type: 'image';
  /** Base64-encoded image payload; never JSON-stringified by the runtime. */
  readonly data: string;
  readonly mimeType: string;
}

export type ToolContentBlock = ToolTextBlock | ToolImageBlock;

/**
 * MCP-style tool result. `structured` carries the machine-readable payload
 * (for plain outputs this equals the handler's return value), while `content`
 * is the ordered list of blocks shown to the model.
 */
export interface ToolCallResult {
  readonly content: readonly ToolContentBlock[];
  readonly structured?: unknown;
  readonly isError?: boolean;
}

/**
 * A handler may return a plain JSON-like value (wrapped by the runtime into a
 * JSON text block + `structured`) or an explicit `ToolCallResult`.
 */
export type ToolResult<Output = unknown> = Output | ToolCallResult;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isContentBlock(value: unknown): value is ToolContentBlock {
  if (!isRecord(value)) return false;
  if (value['type'] === 'text') return typeof value['text'] === 'string';
  if (value['type'] === 'image') {
    return typeof value['data'] === 'string' && value['data'].length > 0
      && typeof value['mimeType'] === 'string' && value['mimeType'].length > 0;
  }
  return false;
}

/** Structural guard for an explicit multi-content result. */
export function isToolCallResult(value: unknown): value is ToolCallResult {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value['content']) || !value['content'].every(isContentBlock)) return false;
  if (value['isError'] !== undefined && typeof value['isError'] !== 'boolean') return false;
  return true;
}

export interface ToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

/**
 * Capability requirements checked by an injected resolver before the gate is
 * acquired. Tokens are logical: the composition root maps backend/adapter
 * capability maps onto them. `scope` is a conventional label ('session' or
 * 'in-world') that resolvers may also enforce.
 */
export interface ToolRequirements {
  readonly backendCapabilities?: readonly string[];
  readonly adapterCapabilities?: readonly string[];
  readonly scope?: string;
}

export interface ToolExecution {
  readonly mode: ToolExecutionMode;
  readonly preemptible?: boolean;
  readonly preemptsIdle?: boolean;
  readonly priority?: number;
}

export interface ToolCaller {
  readonly id?: string;
  readonly audience?: ToolAudience;
  readonly sessionId?: string;
  readonly userId?: string;
  readonly source?: string;
}

/**
 * Per-call context. `audience` may be set directly or via `caller.audience`;
 * when neither is present the call is treated as an internal/system call and
 * is not audience-restricted. `session` is optional and injected by the caller.
 */
export interface ToolCallContext {
  readonly caller?: ToolCaller;
  readonly audience?: ToolAudience;
  readonly traceId?: string;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly session?: SessionIdentity;
  readonly nowMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type ToolHandler<Input, Output = unknown> = (
  args: Input,
  ctx: ToolCallContext,
) => Promise<ToolResult<Output>> | ToolResult<Output>;

/** Type-erased handler stored by the registry; arguments are validated before invocation. */
export type UnknownToolHandler = (args: unknown, ctx: ToolCallContext) => unknown;

export interface ToolDefinitionBase {
  /** Short tool name without the `mc_` prefix (e.g. `move`). A leading `mc_` is normalized away. */
  readonly name: string;
  /** MCP-facing name; defaults to `mc_<name>` when omitted. */
  readonly mcpName?: string;
  readonly aliases?: readonly string[];
  readonly category: ToolCategory;
  readonly title: string;
  readonly description: string;
  readonly annotations: ToolAnnotations;
  readonly requirements?: ToolRequirements;
  readonly execution: ToolExecution;
  readonly audiences: readonly ToolAudience[];
  readonly toolsets?: readonly string[];
}

/** Strongly typed declarative tool contract. */
export interface ToolDefinition<Input, Output = unknown> extends ToolDefinitionBase {
  readonly inputSchema: ZodType<Input>;
  readonly outputSchema?: ZodType<Output>;
}

/** Definition as returned by `defineTool`: names are normalized and `mcpName` is present. */
export interface DefinedToolDefinition<Input, Output = unknown> extends ToolDefinition<Input, Output> {
  readonly mcpName: string;
}

/** Type-erased definition stored in the registry / returned by `list`. */
export interface AnyToolDefinition extends ToolDefinitionBase {
  readonly mcpName: string;
  readonly inputSchema: ZodType;
  readonly outputSchema?: ZodType;
}

export interface ToolBindOptions {
  /** Rebind an already bound handler explicitly (default: duplicate binding throws). */
  readonly replace?: boolean;
}

export interface ToolListFilter {
  /** Match tools allowed for at least one of these audiences. Empty/omitted = no constraint. */
  readonly audiences?: readonly ToolAudience[];
  /** Match tools carrying at least one of these toolsets (audience names count as toolsets too). */
  readonly toolsets?: readonly string[];
  /** `true` = only read-only tools, `false` = only non-read-only tools; omitted = both. */
  readonly readOnly?: boolean;
  readonly category?: ToolCategory | readonly ToolCategory[];
}

/** JSON-Schema based tool descriptor suitable for MCP registration. */
export interface McpToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations: ToolAnnotations;
}
