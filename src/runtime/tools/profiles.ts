/**
 * Audience profiles for the new tool surface (base 15 + advanced 6 + dynamic
 * domain entries). Delegates to `getToolProfile` from the frozen definitions
 * package so profile membership stays derived from declarative metadata
 * (audiences + hard blocks), never from a hand-maintained whitelist.
 */
import { getToolProfile } from '../../tools/definitions/index.ts';
import type { ToolProfile } from '../../tools/definitions/index.ts';
import type { AnyToolDefinition, ToolAudience } from '../../tools/core/index.ts';

export type ToolProfileMap = Readonly<Record<ToolAudience, ToolProfile>>;

/** Builds chat / worker / plugin / admin profiles for the given definitions. */
export function buildToolProfiles(definitions: readonly AnyToolDefinition[]): ToolProfileMap {
  return {
    chat: getToolProfile('chat', definitions),
    worker: getToolProfile('worker', definitions),
    plugin: getToolProfile('plugin', definitions),
    admin: getToolProfile('admin', definitions),
  };
}
