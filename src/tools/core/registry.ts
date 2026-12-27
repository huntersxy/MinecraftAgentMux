/**
 * Declarative tool registry: definitions (Zod contracts + metadata) are
 * registered separately from their handlers. Lookup accepts short names,
 * `mc_`-prefixed names and declared aliases.
 */
import { z } from 'zod';
import { AgentError } from '../../shared/errors.ts';
import { TOOL_ERROR_CODES } from './types.ts';
import type {
  AnyToolDefinition,
  DefinedToolDefinition,
  McpToolDescriptor,
  ToolAudience,
  ToolBindOptions,
  ToolCategory,
  ToolDefinition,
  ToolHandler,
  ToolListFilter,
  UnknownToolHandler,
} from './types.ts';

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

function stripMcPrefix(name: string): string {
  return name.startsWith('mc_') ? name.slice(3) : name;
}

function normalizeShortName(rawName: string, label: string): string {
  const short = stripMcPrefix(rawName.trim());
  if (!TOOL_NAME_PATTERN.test(short)) {
    throw new AgentError(
      TOOL_ERROR_CODES.INVALID_TOOL_NAME,
      `Invalid ${label} "${rawName}": use lowercase letters, digits and underscores (an optional "mc_" prefix is allowed)`,
      { name: rawName },
    );
  }
  return short;
}

function normalizeMcpName(rawMcpName: string | undefined, shortName: string): string {
  if (rawMcpName === undefined) return `mc_${shortName}`;
  return `mc_${normalizeShortName(rawMcpName, 'mcpName')}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toJsonSchema(schema: z.ZodType, toolName: string): Readonly<Record<string, unknown>> {
  try {
    return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  } catch (err) {
    throw new AgentError(
      TOOL_ERROR_CODES.SCHEMA_EXPORT_FAILED,
      `Cannot export JSON Schema for ${toolName}: ${errorMessage(err)}`,
      { tool: toolName },
    );
  }
}

/**
 * Identity helper that normalizes the canonical tool name and computes the
 * default `mcpName`. It keeps `Input`/`Output` inference intact so handlers
 * bound through `registry.bind(definition, handler)` are typed.
 */
export function defineTool<Input, Output = unknown>(
  definition: ToolDefinition<Input, Output>,
): DefinedToolDefinition<Input, Output> {
  const shortName = normalizeShortName(definition.name, 'tool name');
  const mcpName = normalizeMcpName(definition.mcpName, shortName);
  return Object.freeze({ ...definition, name: shortName, mcpName });
}

export class ToolRegistry {
  readonly #definitions = new Map<string, AnyToolDefinition>();
  readonly #byAlias = new Map<string, AnyToolDefinition>();
  readonly #handlers = new Map<string, UnknownToolHandler>();
  readonly #originals = new WeakMap<object, AnyToolDefinition>();

  get size(): number {
    return this.#definitions.size;
  }

  /**
   * Register a definition. Any conflict between names, `mc_` forms, computed
   * MCP names or aliases throws `DUPLICATE_TOOL` and leaves the registry intact.
   */
  register<Input, Output>(definition: ToolDefinition<Input, Output>): this {
    const shortName = normalizeShortName(definition.name, 'tool name');
    const mcpName = normalizeMcpName(definition.mcpName, shortName);
    const keys = new Set<string>();
    const addAliasKeys = (rawAlias: string): void => {
      const shortAlias = normalizeShortName(rawAlias, 'tool alias');
      keys.add(shortAlias);
      keys.add(`mc_${shortAlias}`);
    };
    addAliasKeys(shortName);
    addAliasKeys(mcpName);
    for (const alias of definition.aliases ?? []) addAliasKeys(alias);

    for (const key of keys) {
      const existing = this.#byAlias.get(key);
      if (existing !== undefined) {
        throw new AgentError(
          TOOL_ERROR_CODES.DUPLICATE_TOOL,
          `Duplicate tool name or alias "${key}": already registered by ${existing.mcpName}`,
          { key, existing: existing.mcpName, incoming: mcpName },
        );
      }
    }

    const aliases = [...new Set([...keys].map((key) => stripMcPrefix(key)))].filter((alias) => alias !== shortName);
    const normalized: AnyToolDefinition = Object.freeze({
      ...definition,
      name: shortName,
      mcpName,
      aliases,
    });
    this.#definitions.set(shortName, normalized);
    this.#originals.set(definition, normalized);
    for (const key of keys) this.#byAlias.set(key, normalized);
    return this;
  }

  /**
   * Bind a handler by short name / `mc_` name / alias, or by a registered
   * definition object (in which case `Input`/`Output` are inferred from it).
   */
  bind<Input, Output>(
    target: string | ToolDefinition<Input, Output>,
    handler: ToolHandler<Input, Output>,
    options: ToolBindOptions = {},
  ): this {
    let definition: AnyToolDefinition | undefined;
    if (typeof target === 'string') {
      definition = this.get(target);
      if (definition === undefined) {
        throw new AgentError(TOOL_ERROR_CODES.UNKNOWN_TOOL, `Unknown tool: ${target}`, { tool: target });
      }
    } else {
      definition = this.#originals.get(target);
      if (definition === undefined) {
        throw new AgentError(
          TOOL_ERROR_CODES.UNKNOWN_TOOL,
          `Tool ${target.mcpName ?? target.name} is not registered in this registry`,
          { tool: target.mcpName ?? target.name },
        );
      }
    }
    if (this.#handlers.has(definition.name) && options.replace !== true) {
      throw new AgentError(
        TOOL_ERROR_CODES.TOOL_ALREADY_BOUND,
        `Tool ${definition.mcpName} already has a bound handler; pass { replace: true } to rebind it`,
        { tool: definition.mcpName },
      );
    }
    const erased: UnknownToolHandler = (args, ctx) => handler(args as Input, ctx);
    this.#handlers.set(definition.name, erased);
    return this;
  }

  /** Look up a definition by short name, `mc_` name or alias. */
  get(name: string): AnyToolDefinition | undefined {
    const trimmed = name.trim();
    if (trimmed.length === 0) return undefined;
    const short = stripMcPrefix(trimmed);
    return this.#byAlias.get(trimmed) ?? this.#byAlias.get(short) ?? this.#byAlias.get(`mc_${short}`);
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  /**
   * Filter definitions for profile generation. Multiple fields are ANDed;
   * values inside `audiences`, `toolsets` and `category` arrays are ORed.
   */
  list(filter: ToolListFilter = {}): readonly AnyToolDefinition[] {
    const audiences = filter.audiences !== undefined && filter.audiences.length > 0 ? filter.audiences : undefined;
    const toolsets = filter.toolsets !== undefined && filter.toolsets.length > 0 ? filter.toolsets : undefined;
    const categories: readonly ToolCategory[] | undefined = filter.category === undefined
      ? undefined
      : typeof filter.category === 'string' ? [filter.category] : filter.category;
    return [...this.#definitions.values()].filter((definition) => {
      if (audiences !== undefined && !audiences.some((audience) => definition.audiences.includes(audience))) return false;
      if (toolsets !== undefined) {
        const ownTags: ReadonlySet<string> = new Set<string>([...definition.audiences, ...(definition.toolsets ?? [])]);
        if (!toolsets.some((tag) => ownTags.has(tag))) return false;
      }
      if (filter.readOnly !== undefined && definition.annotations.readOnlyHint !== filter.readOnly) return false;
      if (categories !== undefined && !categories.includes(definition.category)) return false;
      return true;
    });
  }

  /** Look up the handler bound to a tool name (alias aware). */
  getHandler(name: string): UnknownToolHandler | undefined {
    const definition = this.get(name);
    return definition === undefined ? undefined : this.#handlers.get(definition.name);
  }

  isBound(name: string): boolean {
    return this.getHandler(name) !== undefined;
  }

  /** Export MCP-facing descriptors using Zod 4's `z.toJSONSchema` (input side). */
  exportMcpTools(options: ToolListFilter = {}): readonly McpToolDescriptor[] {
    return this.list(options).map((definition): McpToolDescriptor => ({
      name: definition.mcpName,
      title: definition.title,
      description: definition.description,
      inputSchema: toJsonSchema(definition.inputSchema, definition.mcpName),
      ...(definition.outputSchema !== undefined
        ? { outputSchema: toJsonSchema(definition.outputSchema, definition.mcpName) }
        : {}),
      annotations: { ...definition.annotations },
    }));
  }
}

export type { ToolAudience };
