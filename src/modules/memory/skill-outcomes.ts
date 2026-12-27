/**
 * Skill-outcome measurement tables. Pure explicit-parameter adaptation of the
 * legacy `observeSkill(agent, ...)`: callers pass the `TaskLearning` service
 * and explicit scope/backend context; the module never imports agents/core.
 */
import { normalizeItemName } from '../knowledge/index.ts';
import type { TaskLearning } from './learning.ts';
import type { JsonRecord, MemoryScope } from './types.ts';
import { asArray, isRecord, pickText, pickValue, truthyText } from './deps.ts';

export interface QuantityResult extends JsonRecord {
  requested: number;
  achieved: number;
  remaining: number;
  outcome: 'completed' | 'partial' | 'failed';
}

export function quantity(requested: number, achieved: number, ok: unknown): QuantityResult {
  return {
    requested,
    achieved,
    remaining: Math.max(0, requested - achieved),
    outcome: Boolean(ok) && achieved >= requested ? 'completed' : achieved > 0 ? 'partial' : 'failed',
  };
}

export interface SkillMeasurement {
  tool?: string;
  target: string;
  strategy: string;
  verify: (result: JsonRecord) => JsonRecord;
}

export type MeasurementFactory = (args: JsonRecord, action: string) => SkillMeasurement | null | undefined;

export interface SkillMeasurementContext {
  scope: Partial<MemoryScope> | null;
  backend?: string;
}

const measurements: Record<string, MeasurementFactory> = {
  container(args, action): SkillMeasurement | null {
    const transfers: Record<string, string> = {
      withdraw: 'withdraw', take: 'withdraw', deposit: 'deposit', store: 'deposit',
    };
    if (!Object.hasOwn(transfers, action)) return null;
    const items = args['items'];
    const itemCount = typeof items === 'string' ? items.length : asArray(items).length;
    if (!args['item'] || itemCount) return null;
    const target = normalizeItemName(args['item']);
    const strategy = transfers[action] ?? action;
    return {
      target,
      strategy,
      verify: (r: JsonRecord): JsonRecord => {
        const source = pickValue(r['withdrawn'], r['deposited']);
        const counts = isRecord(source) ? source : null;
        const achieved = Number(counts?.[target] ?? 0) || 0;
        return quantity(Number(pickValue(args['count'], 1)), achieved, r['ok']);
      },
    };
  },

  inventory(args, action): SkillMeasurement | null {
    if (action === 'eat') {
      return {
        target: 'food',
        strategy: 'eat',
        verify: (r: JsonRecord): JsonRecord => ({
          strategy: r['item'],
          achieved: r['consumed'],
          outcome: r['ok'] ? 'completed' : 'failed',
        }),
      };
    }
    if (action === 'drop') {
      return {
        target: normalizeItemName(args['item']),
        strategy: 'drop',
        verify: (r: JsonRecord): JsonRecord => quantity(
          Number(r['requestedCount']),
          Number(r['droppedCount']),
          r['ok'],
        ),
      };
    }
    return null;
  },

  smelt(args, action): SkillMeasurement | null {
    if (action !== 'collect') return null;
    const item = normalizeItemName(pickText(args['item']));
    return {
      target: item || 'output',
      strategy: action,
      verify(r: JsonRecord): JsonRecord {
        const collected = isRecord(r['collected']) ? r['collected'] : {};
        let achieved = 0;
        if (item) {
          achieved = Number(collected[item] ?? 0) || 0;
        } else {
          for (const value of Object.values(collected)) achieved += Number(value) || 0;
        }
        return { achieved, outcome: r['ok'] && achieved > 0 ? 'completed' : 'unverified' };
      },
    };
  },

  world(args, action): SkillMeasurement | null {
    if (action !== 'combat_engage') return null;
    return {
      tool: 'combat',
      target: truthyText(args['type']) || 'entity',
      strategy: 'engage',
      verify: (r: JsonRecord): JsonRecord => ({
        strategy: r['strategy'],
        hits: r['hits'],
        reason: r['abortReason'],
        outcome: Boolean(r['ok']) && (!args['kill'] || Boolean(r['killed']))
          ? 'completed' : r['hits'] ? 'partial' : 'failed',
      }),
    };
  },

  build(args, action): SkillMeasurement | null {
    if (!['build', 'execute', 'repair'].includes(action)) return null;
    return {
      target: truthyText(args['preset']) || 'blueprint',
      strategy: action === 'repair' ? 'repair' : 'execute',
      verify: (r: JsonRecord): JsonRecord => {
        const error = isRecord(r['error']) ? r['error'] : null;
        const failed = asArray(r['failed']);
        const firstFailed = isRecord(failed[0]) ? failed[0] : null;
        const reason = pickValue(error?.['reason'], firstFailed?.['reason']);
        return {
          placed: r['placed'],
          remaining: r['remaining'],
          reason,
          outcome: r['verified'] && r['ok'] ? 'completed' : r['placed'] ? 'partial' : 'failed',
          scored: Boolean(r['attempted']) && (!r['moreWork'] || failed.length > 0),
        };
      },
    };
  },
};

export function findMeasurement(tool: string, args: JsonRecord, action: string): SkillMeasurement | null {
  const factory = measurements[tool];
  if (!factory) return null;
  return factory(args, action) ?? null;
}

export function observeSkill(
  learning: TaskLearning,
  context: SkillMeasurementContext,
  tool: string,
  args: JsonRecord,
  run: () => Promise<unknown>,
): Promise<unknown> {
  const measurement = findMeasurement(tool, args, truthyText(args['action']).toLowerCase());
  if (!measurement) return run();
  return learning.observe(
    { scope: context.scope, ...(context.backend !== undefined ? { backend: context.backend } : {}) },
    measurement.tool ?? tool,
    measurement.target,
    measurement.strategy,
    run,
    (result: unknown): JsonRecord => measurement.verify(isRecord(result) ? result : {}),
  );
}
