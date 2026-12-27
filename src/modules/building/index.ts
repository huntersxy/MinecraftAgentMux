/**
 * Building module public API.
 *
 * Pure planning layer: blueprint normalization/analysis/preflight, parametric
 * presets, placement geometry and structure rendering.
 * Execution layer: fully dependency-injected `BuildingService` (plan/verify,
 * prepare_site, execute/build/repair, workstation placement) using narrow
 * backend, approach, memory, clock/id and optional event/logger ports.
 */
export type * from './types.ts';
export * from './placement-geometry.ts';
export * from './presets.ts';
export * from './blueprint.ts';
export * from './structure-renderer.ts';
export type * from './ports.ts';
export * from './service.ts';
export * from './workstation.ts';
