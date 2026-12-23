/**
 * Building module public API.
 *
 * This batch provides the pure planning, parametric preset, placement
 * geometry and structure rendering layers. Runtime placement/read-back lives
 * behind injected ports added in a later batch.
 */
export type * from './types.ts';
export * from './placement-geometry.ts';
export * from './presets.ts';
export * from './blueprint.ts';
export * from './structure-renderer.ts';
