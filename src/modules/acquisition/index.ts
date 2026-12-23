/**
 * Acquisition module public API.
 *
 * Pure planning layer for crafting, recursive obtaining, craft-context
 * assembly (injected ports), mining selection/resume helpers and smelting
 * planning. Execution services are intentionally not part of this layer.
 */
export type * from './types.ts';
export * from './craft-planner.ts';
export * from './obtain-planner.ts';
export * from './craft-context.ts';
export * from './mining-plan.ts';
export * from './smelt-plan.ts';
