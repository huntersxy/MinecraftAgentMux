/**
 * Perception module public API (single entry point).
 *
 * Batch 1: contracts, scope/freshness helpers, generic block classification,
 * hierarchical LOD clustering, place/ownership mapping, in-memory WorldModel
 * and simple context/map builders. No network/file I/O lives here.
 */
export type * from './types.ts';
export * from './geometry.ts';
export type * from './scope-types.ts';
export * from './scope.ts';
export * from './rules.ts';
export * from './lod.ts';
export * from './places.ts';
export * from './world-model.ts';
export * from './builders.ts';
export * from './adapter-normalizer.ts';
export * from './passive-runtime.ts';
export * from './context-broker.ts';
export * from './map-layout.ts';
export * from './map-service.ts';
export * from './atlas-repository.ts';
export * from './zones.ts';
export * from './signs.ts';
export * from './zone-manager.ts';
