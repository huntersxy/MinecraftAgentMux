/**
 * Audience → tool profile generation from declarative metadata.
 *
 * - chat: read-only + communication (status, observe, chat, wait). No world
 *   mutations or task control; connect/disconnect are excluded from the
 *   default profile (Chat may only be granted them explicitly after an owner
 *   request, e.g. by the plugin, since their audience metadata allows chat).
 * - worker: all base + advanced (+ future domain) tools, hard-blocking chat
 *   and session lifecycle (connect/disconnect). Those are guarded by the
 *   plugin/Chat layer instead.
 * - plugin: read-only inspection subset (status, observe, screen, wait).
 * - admin: full catalogue.
 */
import type { AnyToolDefinition, ToolAudience } from '../core/types.ts';
import { ADVANCED_TOOLS } from './advanced.ts';
import { BASE_TOOLS } from './base.ts';

/** All declared tools in canonical order (base 15 + advanced 6; domain tools can be appended later). */
export const ALL_TOOL_DEFINITIONS: readonly AnyToolDefinition[] = Object.freeze([
  ...BASE_TOOLS,
  ...ADVANCED_TOOLS,
]);

/**
 * Defense-in-depth exclusions applied on top of `definition.audiences`.
 * The Worker layer must never speak to players or manage the session itself.
 */
export const AUDIENCE_HARD_BLOCK: Readonly<Record<ToolAudience, readonly string[]>> = Object.freeze({
  chat: ['connect', 'disconnect'],
  worker: ['chat', 'connect', 'disconnect'],
  plugin: ['chat', 'connect', 'disconnect'],
  admin: [],
});

export interface ToolProfile {
  readonly audience: ToolAudience;
  /** Short tool names (e.g. `status`). */
  readonly names: readonly string[];
  /** MCP-facing names (e.g. `mc_status`). */
  readonly mcpNames: readonly string[];
  readonly tools: readonly AnyToolDefinition[];
}

/** Short names allowed for an audience, in declaration order. */
export function getAudienceToolNames(
  audience: ToolAudience,
  definitions: readonly AnyToolDefinition[] = ALL_TOOL_DEFINITIONS,
): readonly string[] {
  const blocked: ReadonlySet<string> = new Set<string>(AUDIENCE_HARD_BLOCK[audience]);
  return definitions
    .filter((definition) => definition.audiences.includes(audience) && !blocked.has(definition.name))
    .map((definition) => definition.name);
}

/** Full profile (names, MCP names and definitions) for an audience. */
export function getToolProfile(
  audience: ToolAudience,
  definitions: readonly AnyToolDefinition[] = ALL_TOOL_DEFINITIONS,
): ToolProfile {
  const names = getAudienceToolNames(audience, definitions);
  const allowed: ReadonlySet<string> = new Set<string>(names);
  const tools = definitions.filter((definition) => allowed.has(definition.name));
  return {
    audience,
    names,
    mcpNames: tools.map((definition) => definition.mcpName),
    tools,
  };
}

/**
 * True when the definition is part of the audience's default profile.
 * Runtime permission checks use `definition.audiences` directly (so Chat may
 * be explicitly granted connect/disconnect by the plugin when needed).
 */
export function isToolAllowedForAudience(definition: AnyToolDefinition, audience: ToolAudience): boolean {
  if (!definition.audiences.includes(audience)) return false;
  return !AUDIENCE_HARD_BLOCK[audience].includes(definition.name);
}
