/**
 * Compatibility entry point for `IdleController` and `IDLE_PRESETS`.
 * Implementation lives in `./idle/`.
 */
export {
  IdleController,
  DEFAULT_IDLE_PRESET,
  DEFAULT_GATHER_BLOCKS,
  DEFAULT_REFLEX_CONFIG,
  IDLE_PRESETS,
  BEHAVIOR_REGISTRY,
  listBehaviors,
  normalizeIdlePlan,
  buildPlanFromPreset,
  buildIdleContextDigest,
  SurvivalReflexEngine,
} from './idle/index.js';
