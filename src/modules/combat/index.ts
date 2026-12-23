/**
 * Combat module public API.
 *
 * Pure tactical/damage rules, injected service ports and the active
 * `combatEngage` service are exported only through this entry point.
 */
export * from './combat-tactics.ts';
export * from './damage.ts';
export * from './ports.ts';
export * from './service.ts';
