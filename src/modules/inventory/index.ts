/**
 * Inventory module public API.
 *
 * The module is fully dependency-injected: create it with
 * `createInventoryService(deps)` where the backend, navigation approach port
 * and optional chest memory/learning hooks are provided by the caller.
 */
export type * from './types.ts';
export * from './guards.ts';
export * from './items.ts';
export * from './plan.ts';
export type * from './ports.ts';
export * from './transfer.ts';
export * from './service.ts';
