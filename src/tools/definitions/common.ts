/**
 * Shared schemas, annotations, execution presets and audience lists for tool
 * definitions. Keeping these in one place makes profiles and concurrency hints
 * consistent across base, advanced and future domain tools.
 *
 * `requirements.backendCapabilities` are logical tokens (chat, look, move,
 * use, attack, dig, click, screen, observe, inventory, search, get, craft,
 * smelt, goto, follow). The composition root adapts its backend capability
 * maps to these tokens inside the injected `ToolCapabilityResolver`.
 */
import { z } from 'zod';
import type { ToolAnnotations, ToolAudience, ToolExecution } from '../core/types.ts';

export const ALL_AUDIENCES: readonly ToolAudience[] = Object.freeze(['chat', 'worker', 'plugin', 'admin']);
/** Owner-facing communication/profile-control tools (chat, connect, disconnect). */
export const CHAT_ADMIN_AUDIENCES: readonly ToolAudience[] = Object.freeze(['chat', 'admin']);
export const CHAT_WORKER_ADMIN_AUDIENCES: readonly ToolAudience[] = Object.freeze(['chat', 'worker', 'admin']);
export const WORKER_ADMIN_AUDIENCES: readonly ToolAudience[] = Object.freeze(['worker', 'admin']);
/** Read-only inspection tools shared with the plugin audience but not Chat. */
export const WORKER_PLUGIN_ADMIN_AUDIENCES: readonly ToolAudience[] = Object.freeze(['worker', 'plugin', 'admin']);

export const READ_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const ACTION_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

export const DESTRUCTIVE_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
});

/** Priority scale: read 10 < chat 50 < mutate 100 < long exclusive 300 < exclusive 900 < stop 1000. */
export const READ_EXECUTION: ToolExecution = Object.freeze({
  mode: 'read',
  preemptible: true,
  preemptsIdle: false,
  priority: 10,
});

export const MUTATE_EXECUTION: ToolExecution = Object.freeze({
  mode: 'mutate',
  preemptible: true,
  preemptsIdle: true,
  priority: 100,
});

export const CHAT_EXECUTION: ToolExecution = Object.freeze({
  mode: 'mutate',
  preemptible: true,
  preemptsIdle: false,
  priority: 50,
});

export const LONG_EXCLUSIVE_EXECUTION: ToolExecution = Object.freeze({
  mode: 'exclusive',
  preemptible: true,
  preemptsIdle: true,
  priority: 300,
});

export const EXCLUSIVE_EXECUTION: ToolExecution = Object.freeze({
  mode: 'exclusive',
  preemptible: false,
  preemptsIdle: true,
  priority: 900,
});

export const STOP_EXECUTION: ToolExecution = Object.freeze({
  mode: 'exclusive',
  preemptible: false,
  preemptsIdle: true,
  priority: 1000,
});

/** Floating-point world position. */
export const positionSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
}).describe('World position');

/** Integer block coordinates. */
export const blockPositionSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
}).describe('Block coordinates');

export const blockFaceSchema = z.enum(['up', 'down', 'north', 'south', 'east', 'west']);
