/**
 * Acquisition module public API.
 *
 * Pure planning layer: crafting/recursive obtain/craft-context assembly,
 * mining selection/resume helpers and smelting planning.
 * Execution layer: fully dependency-injected craft/obtain/smelt services
 * (and the combined `createAcquisitionService`) using narrow world, memory,
 * container, workstation and menu ports.
 */
export type * from './types.ts';
export * from './craft-planner.ts';
export * from './obtain-planner.ts';
export * from './craft-context.ts';
export * from './mining-plan.ts';
export * from './smelt-plan.ts';
export type * from './ports.ts';
export * from './craft-service.ts';
export * from './obtain-service.ts';
export * from './smelt-service.ts';
export * from './acquisition-service.ts';
