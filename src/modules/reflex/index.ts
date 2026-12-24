/**
 * Reflex module public API (single entry point).
 *
 * Always-on survival policy extracted from the legacy idle reflex engine:
 * pure rules, injected ports, ThreatBoard and the ReflexEngine service.
 */
export type * from './types.ts';
export * from './rules.ts';
export type * from './ports.ts';
export * from './threat-board.ts';
export * from './engine.ts';
