/**
 * Idle module public API (single entry point).
 *
 * Layer B ambient autonomy: built-in presets, Worker-designed IdlePlans,
 * plan persistence over an injected repository, pluggable behavior blocks,
 * the injected-only `IdleController` and the Worker-facing context digest.
 * Layer A survival reflexes live in the `reflex` module.
 */
export type * from './types.ts';
export * from './presets.ts';
export * from './plan.ts';
export * from './state.ts';
export * from './plan-store.ts';
export type * from './ports.ts';
export * from './adapters.ts';
export * from './behaviors.ts';
export * from './context.ts';
export * from './controller.ts';
