/**
 * Automation module public API (single entry point).
 *
 * Preset system: manifests/validators, built-in presets + category manifests,
 * registry/domain entry, declarative runner and sandbox contracts.
 * Runtime adapters (PostgreSQL repository, node:vm sandbox) live under
 * `src/runtime/**` and are wired by the composition root / tool runtime.
 */
export * from './preset-types.ts';
export * from './builtin-presets.ts';
export * from './sandbox.ts';
export * from './declarative-runner.ts';
export * from './preset-registry.ts';
