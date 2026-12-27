/**
 * IdlePlan normalization and preset compilation.
 *
 * `normalizeIdlePlan` turns arbitrary Worker-authored JSON (or preset data)
 * into a deterministic, validated `IdlePlan`. Time and ids come from injected
 * ports; inline-script syntax preflight is optional and injected (the legacy
 * implementation used `node:vm`, which modules may not import).
 */
import { CODES, AgentError } from '../../shared/errors.ts';
import type { ClockPort, IdPort } from '../../ports/platform.ts';
import {
  IDLE_PRESETS,
  SUPPORTED_ACTIVITIES,
  SUPPORTED_MODES,
  getIdlePreset,
  isIdleBehaviorId,
} from './presets.ts';
import type { IdleScriptValidatorPort } from './ports.ts';
import {
  clampInt,
  isRecord,
  isUnknownArray,
  toFiniteNumber,
  toKey,
  toText,
} from './state.ts';
import type {
  IdleAnchorType,
  IdleBehaviorId,
  IdleJsonRecord,
  IdlePlan,
  IdlePlanActivity,
  IdlePlanAnchor,
  IdlePlanSource,
  IdlePreset,
  IdleReplanRules,
  IdleVec3,
} from './types.ts';

const ANCHOR_TYPES: ReadonlySet<string> = new Set<string>([
  'home', 'current', 'home_or_current', 'player', 'position',
]);

const MAX_SCRIPT_CODE_LENGTH = 32768;

export interface PlanNormalizeDeps {
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly scriptValidator?: IdleScriptValidatorPort;
}

export interface NormalizeIdlePlanOptions extends PlanNormalizeDeps {
  readonly source?: IdlePlanSource;
}

function normalizeAnchor(rawAnchor: IdleJsonRecord): IdlePlanAnchor {
  const rawType = toText(rawAnchor['type'] ?? 'home_or_current').trim().toLowerCase();
  const type: IdleAnchorType = ANCHOR_TYPES.has(rawType) ? rawType as IdleAnchorType : 'home_or_current';
  const rawPosition = rawAnchor['position'];
  let position: IdleVec3 | null = null;
  if (isRecord(rawPosition)) {
    const x = toFiniteNumber(rawPosition['x']);
    const z = toFiniteNumber(rawPosition['z']);
    if (x !== null && z !== null) {
      position = {
        x: Math.round(x),
        y: Math.round(toFiniteNumber(rawPosition['y']) ?? 64),
        z: Math.round(z),
      };
    }
  }
  const homeWaypoint = toText(rawAnchor['homeWaypoint']).trim();
  const target = toText(rawAnchor['target']).trim();
  return {
    type,
    homeWaypoint: homeWaypoint === '' ? null : homeWaypoint,
    target: target === '' ? null : target,
    radius: rawAnchor['radius'] !== undefined ? clampInt(rawAnchor['radius'], 2, 64, 20) : null,
    preferSurface: rawAnchor['preferSurface'] !== undefined ? Boolean(rawAnchor['preferSurface']) : null,
    position,
  };
}

function normalizeReplanRules(rawReplan: IdleJsonRecord): IdleReplanRules {
  return {
    inventoryFreeSlotsLte: rawReplan['inventoryFreeSlotsLte'] !== undefined
      ? clampInt(rawReplan['inventoryFreeSlotsLte'], 0, 35, 3)
      : 3,
    maxDurationMs: rawReplan['maxDurationMs'] !== undefined
      ? clampInt(rawReplan['maxDurationMs'], 60000, 7200000, 1800000)
      : 1800000,
    maxNoopTicks: rawReplan['maxNoopTicks'] !== undefined
      ? clampInt(rawReplan['maxNoopTicks'], 3, 120, 12)
      : 12,
  };
}

function normalizeActivity(
  rawItem: unknown,
  scriptValidator: IdleScriptValidatorPort | undefined,
): IdlePlanActivity {
  const entry: unknown = typeof rawItem === 'string' ? { behavior: rawItem } : rawItem;
  if (!isRecord(entry)) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      'each idle plan activity must be a behavior string or { behavior, weight?, cooldownMs?, params? }',
    );
  }
  const behaviorRaw = toText(entry['behavior'] ?? entry['id'] ?? entry['activity']).trim().toLowerCase();
  if (!isIdleBehaviorId(behaviorRaw)) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      `Unknown idle behavior "${behaviorRaw}". Supported: ${[...SUPPORTED_ACTIVITIES].join(', ')}`,
    );
  }
  const behavior: IdleBehaviorId = behaviorRaw;

  const rawWeight = entry['weight'];
  let weight = 1;
  if (rawWeight !== undefined) {
    const numeric = toFiniteNumber(rawWeight) ?? 0;
    weight = Math.max(1, Math.min(10, numeric === 0 ? 1 : numeric));
  }
  const cooldownMs = entry['cooldownMs'] !== undefined
    ? clampInt(entry['cooldownMs'], 1000, 600000, 10000)
    : null;
  const params: IdleJsonRecord = isRecord(entry['params']) ? { ...entry['params'] } : {};

  if (behavior === 'script') {
    const code = typeof params['code'] === 'string'
      ? params['code']
      : (typeof entry['code'] === 'string' ? entry['code'] : '');
    const paramsSteps: unknown = params['steps'];
    const entrySteps: unknown = entry['steps'];
    const steps = isUnknownArray(paramsSteps)
      ? paramsSteps
      : (isUnknownArray(entrySteps) ? entrySteps : null);
    if (code.trim() === '' && (!steps || steps.length === 0)) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'idle behavior "script" requires params.code (JS async body) or params.steps (sequence array)',
      );
    }
    if (code.trim() !== '') {
      if (code.length > MAX_SCRIPT_CODE_LENGTH) {
        throw new AgentError(CODES.INVALID_ARGS, 'idle script code exceeds 32KB limit');
      }
      if (scriptValidator) {
        const result = scriptValidator.validate(code);
        if (!result.ok) {
          throw new AgentError(
            CODES.INVALID_ARGS,
            `Idle script syntax error: ${result.message ?? 'invalid script'}`,
          );
        }
      }
      params['code'] = code;
    }
    if (steps && steps.length > 0) params['steps'] = [...steps];
    if (entry['name'] && params['name'] === undefined) params['name'] = toText(entry['name']);
    if (entry['saveAs'] && params['saveAs'] === undefined) params['saveAs'] = toText(entry['saveAs']);
    if (entry['persist'] !== undefined && params['persist'] === undefined) {
      params['persist'] = Boolean(entry['persist']);
    }
  }

  return cooldownMs === null
    ? { behavior, weight, params }
    : { behavior, weight, cooldownMs, params };
}

function readSource(value: unknown): IdlePlanSource {
  return value === 'preset' || value === 'custom' || value === 'worker' ? value : 'worker';
}

export function normalizeIdlePlan(rawPlan: unknown, options: NormalizeIdlePlanOptions): IdlePlan {  if (!isRecord(rawPlan)) {
    throw new AgentError(CODES.INVALID_ARGS, 'idle plan must be an object with an activities array');
  }
  const rawActivitiesValue: unknown = rawPlan['activities'];
  const rawActivities: readonly unknown[] = Array.isArray(rawActivitiesValue) ? rawActivitiesValue : [];
  if (rawActivities.length === 0) {
    throw new AgentError(CODES.INVALID_ARGS, 'idle plan requires at least one activity in plan.activities');
  }
  const activities = rawActivities.map((item) => normalizeActivity(item, options.scriptValidator));

  const rawAnchorValue: unknown = rawPlan['anchor'];
  const anchor = normalizeAnchor(isRecord(rawAnchorValue) ? rawAnchorValue : {});
  const rawReplanValue: unknown = rawPlan['replanWhen'];
  const replanWhen = normalizeReplanRules(isRecord(rawReplanValue) ? rawReplanValue : {});

  const rawId = toKey(rawPlan['id']);
  const id = rawId !== ''
    ? rawId
    : `idle-plan-${options.clock.nowMs().toString(36)}-${options.ids.uuid().slice(0, 8)}`;
  const rawName = toText(rawPlan['name']).trim();
  const rawSummary = toText(rawPlan['summary'] ?? rawPlan['goal']).trim();
  const summary = (rawSummary === '' ? 'Dynamic idle plan' : rawSummary).slice(0, 200);

  return {
    id,
    ...(rawName === '' ? {} : { name: rawName }),
    source: readSource(options.source ?? 'worker'),
    summary,
    createdAt: options.clock.nowIso(),
    anchor,
    activities,
    replanWhen,
  };
}

export function buildPlanFromPreset(presetId: unknown, deps: PlanNormalizeDeps): IdlePlan | null {
  const preset = getIdlePreset(presetId);
  if (!preset) return null;
  return buildPlanFromPresetDefinition(preset, deps);
}

export function buildPlanFromPresetDefinition(preset: IdlePreset, deps: PlanNormalizeDeps): IdlePlan {
  const follow = preset.config.mode === 'follow' || preset.config.mode === 'guard';
  return normalizeIdlePlan({
    id: `preset:${preset.id}`,
    summary: preset.title,
    anchor: {
      type: follow ? 'player' : 'home_or_current',
      radius: preset.config.radius,
      preferSurface: preset.config.preferSurface,
    },
    activities: preset.config.activities.map((behavior) => ({ behavior, weight: 1 })),
    replanWhen: {
      inventoryFreeSlotsLte: 0,
      maxDurationMs: 7200000,
      maxNoopTicks: 120,
    },
  }, { ...deps, source: 'preset' });
}

/** Returns true for every supported preset id. */
export function isIdlePresetId(presetId: unknown): boolean {
  return getIdlePreset(presetId) !== null;
}

/** All preset ids in declaration order. */
export function listPresetIds(): string[] {
  return Object.keys(IDLE_PRESETS);
}

/** Returns true when `value` is a supported idle mode. */
export function isValidMode(value: unknown): boolean {
  return typeof value === 'string' && (SUPPORTED_MODES as ReadonlySet<string>).has(value);
}
