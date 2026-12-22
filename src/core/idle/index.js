/**
 * Modular Idle v2 exports.
 */
export { IdleController } from './controller.js';
export {
  DEFAULT_IDLE_PRESET,
  DEFAULT_GATHER_BLOCKS,
  DEFAULT_REFLEX_CONFIG,
  IDLE_PRESETS,
  SUPPORTED_ACTIONS,
  SUPPORTED_ACTIVITIES,
  SUPPORTED_MODES,
  normalizeIdlePlan,
  buildPlanFromPreset,
} from './presets.js';
export { SurvivalReflexEngine } from './reflexes.js';
export { BEHAVIOR_REGISTRY, listBehaviors, bestPickaxeTier, requiredPickaxeTier } from './behaviors.js';
export { buildIdleContextDigest } from './context.js';
export { IdlePlanStore, normalizePlanName } from './plan-store.js';
