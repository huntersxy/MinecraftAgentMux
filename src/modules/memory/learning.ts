/**
 * Task learning: execution episodes, strategy statistics and explicit-context
 * observation helpers. All persistence goes through injected async services.
 */
import type { AsyncContextPort, ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import { normalizeItemName } from '../knowledge/index.ts';
import type { ExperienceMemory } from './experience-memory.ts';
import type { EpisodeMemory } from './episodes.ts';
import { normalizeScope, sameScope } from './scope.ts';
import type { EpisodeRecord, JsonRecord, MemoryScope, PerformanceRecord } from './types.ts';
import { errorMessage, isRecord, pickValue, toText } from './deps.ts';

const outcomeNames = new Set(['completed', 'failed', 'partial', 'cancelled', 'blocked', 'unverified']);
const externalStops = /^(?:CANCELLED|DISCONNECTED|NOT_CONNECTED|NOT_IN_WORLD|INVALID_ARGS|UNSUPPORTED_BY_MODE|DANGER_.*|DEATH|SCOPE_CHANGED|QUEUE_REPLACED)$/;
const COUNTS = ['requested', 'achieved', 'remaining', 'moves', 'replans', 'steps', 'hits', 'placed'] as const;

export const labels: Readonly<Record<string, string>> = Object.freeze({
  harvest: '辅助采集', lua: '脚本运行',
  craft: '合成获取', obtain: '获取物品', mine: '采矿', goto: '移动', follow: '跟随',
  route: '矿道施工', build: '建造', queue: '任务队列', farm: '农田维护',
  combat: '战斗', inventory: '背包管理', smelt: '烧炼', container: '容器操作', goal: '目标',
  dig: '挖掘', survival: '生存预设', get: '拿取', search: '搜索', use: '使用', place: '放置', eat: '进食',
});

function token(value: unknown, fallback: string): string {
  const text = (value === null || value === undefined ? '' : toText(value)).trim().slice(0, 128);
  return text || fallback;
}

function reasonCode(value: unknown): string {
  const reason = (value === null || value === undefined || value === false ? '' : toText(value)).toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(reason) ? reason : 'ACTION_FAILED';
}

export function failureReason(error: unknown): string {
  const record = isRecord(error) ? error : null;
  const details = record && isRecord(record['details']) ? record['details'] : null;
  return reasonCode(details?.['reason'] ?? record?.['reason'] ?? record?.['code']);
}

export interface ExecutionOutcomeRow {
  tool: string;
  target: string;
  strategy: string;
  outcome: string;
  durationMs: number;
  moves?: number;
  reason?: string;
}

export interface ExecutionSummary {
  performance: PerformanceRecord;
  task: string;
  summary: string;
  lessons: string[];
}

// Report both actual success rates and a conservative ranking score. Only
// observed execution outcomes contribute to these counters.
export function summarizeExecution(
  previous: PerformanceRecord | null | undefined,
  row: ExecutionOutcomeRow,
): ExecutionSummary {
  const attempts = (Number(previous?.attempts) || 0) + 1;
  const success = row.outcome === 'completed';
  const successes = (Number(previous?.successes) || 0) + Number(success);
  const partial = (Number(previous?.partial) || 0) + Number(row.outcome === 'partial');
  const failures = attempts - successes - partial;
  const weight = 0.9;
  const recentSuccess = (Number(previous?.recentSuccess) || 0) * weight + Number(success);
  const recentTotal = (Number(previous?.recentTotal) || 0) * weight + 1;
  const score = (recentSuccess + 1) / (recentTotal + 2);
  const meanDurationMs = Math.round(((Number(previous?.meanDurationMs) || 0) * (attempts - 1) + row.durationMs) / attempts);
  const meanMoves = ((Number(previous?.meanMoves) || 0) * (attempts - 1) + (row.moves ?? 0)) / attempts;
  const lastFailure = success ? previous?.lastFailure : row.reason;
  const performance: PerformanceRecord = {
    tool: row.tool,
    target: row.target,
    strategy: row.strategy,
    attempts,
    successes,
    failures,
    partial,
    successRate: successes / attempts,
    recentSuccess,
    recentTotal,
    score,
    meanDurationMs,
    meanMoves,
    ...(lastFailure !== undefined ? { lastFailure } : {}),
    consecutiveMisses: success ? 0 : (Number(previous?.consecutiveMisses) || 0) + 1,
  };
  const task = `${labels[row.tool] ?? row.tool} ${row.target}`;
  const summary = `${row.strategy} 成功 ${String(successes)}/${String(attempts)} 次，部分完成 ${String(partial)} 次，失败 ${String(failures)} 次。${
    performance.lastFailure ? `最近未完成原因 ${performance.lastFailure}。` : ''}`;
  const lessons: string[] = [];
  if ((performance.consecutiveMisses ?? 0) >= 2) lessons.push('连续未完成，先复查当前条件，优先比较其他可行方案。');
  if (success && attempts >= 3 && score >= 0.7) lessons.push('近期成功率较高，当前条件满足时可优先考虑。');
  if (performance.lastFailure && performance.consecutiveMisses) {
    const reason = performance.lastFailure;
    if (reason.includes('FUEL')) lessons.push('先检查可用燃料和加工数量，再启动烧炼。');
    if (/TOOL|HARVEST/.test(reason)) lessons.push('采集前核对工具等级和耐久。');
    if (/INVENTORY_FULL|CAPACITY/.test(reason)) lessons.push('执行前检查背包空位和可堆叠容量。');
    if (/NO_PATH|ROUTE|STUCK|REACH/.test(reason)) lessons.push('重新检查通道和可达站位，保留建筑与危险保护。');
    if (/SHORTFALL|PARTIAL|OUTPUT/.test(reason)) lessons.push('重新核对实际产量和缺口，避免按原数量重复执行。');
    if (reason.includes('LINE_OF_SIGHT')) lessons.push('视线被方块遮挡：换到目标侧面或相邻高处站位再试，不要原地重复右键。');
    if (/TIME_BUDGET|EXPANSION_LIMIT/.test(reason)) lessons.push('寻路搜索超时或节点耗尽：把长距离拆成 10-20 格中间点、开启 allowBreak/allowPlace，或先看 drone_image 地形。');
    if (reason.includes('DROWN')) lessons.push('水下缺氧：先 mc_move({forward:0,jump:true,allowWater:true,ticks:40}) 纯上浮出水；挖井遇到相邻水源就停挖改道。');
    if (/DIG_TOO_SLOW|HARVEST_TOOL/.test(reason)) lessons.push('挖掘过慢或缺对应采集工具：换匹配镐/斧或绕开方块，不要空手硬挖。');
    if (/ZONE|PROTECTED|FORBIDDEN|DENIED/.test(reason)) lessons.push('受区域策略限制：用 mc_zone(check) 查禁采/禁入范围，改在矿区或保护圈外施工。');
    if (/CONTAINER_NOT_OPENED|CONTAINER_BLOCKED/.test(reason)) lessons.push('容器打不开：检查上方遮挡并换侧面站位；有残留窗口时先 mc_click({mode:"close"})。');
  }
  return { performance, task, summary, lessons };
}

export interface LearningDeps {
  context: AsyncContextPort<JsonRecord>;
  clock: ClockPort;
  ids: IdPort;
  logger?: LoggerPort;
  currentScope?: () => Partial<MemoryScope> | null;
}

export interface StrategyStatsOptions {
  scope?: Partial<MemoryScope> | null;
  tool?: unknown;
  target?: unknown;
  strategy?: unknown;
}

export interface StrategyStat extends PerformanceRecord {
  scope: MemoryScope;
  experienceId: string;
  updatedAt?: string;
}

export interface StrategyStatsResult extends JsonRecord {
  ok: true;
  action: 'strategy_stats';
  scope: Partial<MemoryScope> | null;
  strategies: StrategyStat[];
  count: number;
}

export interface StrategyEvidence {
  strategy: string;
  attempts: number;
  successRate: number | null;
  score: number;
  meanDurationMs?: number;
  meanMoves?: number;
}

export interface StrategyChoice extends JsonRecord {
  selected: string;
  baseline: string;
  changed: boolean;
  evidence: StrategyEvidence[];
}

export interface BeginOptions {
  taskId?: string | undefined;
  backend?: string | undefined;
  decision?: { baseline?: unknown; changed?: unknown } | null;
}

export type ExecutionFacts = Record<string, unknown>;

export interface TaskAttempt {
  finish(outcome: unknown, facts?: ExecutionFacts): Promise<EpisodeRecord | null | undefined>;
}

export interface ExecutionRow extends JsonRecord {
  id: string;
  kind: string;
  source: string;
  scope: MemoryScope;
  tool: string;
  target: string;
  strategy: string;
}

export interface ObserveContext {
  scope?: Partial<MemoryScope> | null;
  backend?: string;
}

export interface NavigationTaskRecord extends JsonRecord {
  type?: string;
  taskId?: string;
  args?: unknown;
  moves?: number;
  replans?: number;
  progress?: unknown;
  _routeEpisode?: TaskAttempt;
  _routeStarted?: boolean;
  _episode?: TaskAttempt;
}

export class TaskLearning {
  private readonly experience: ExperienceMemory;
  private readonly episodes: EpisodeMemory;
  private readonly context: AsyncContextPort<JsonRecord>;
  private readonly clock: ClockPort;
  private readonly ids: IdPort;
  private readonly logger: LoggerPort | null;
  private readonly currentScope: (() => Partial<MemoryScope> | null) | null;

  constructor(experience: ExperienceMemory, episodes: EpisodeMemory, deps: LearningDeps) {
    this.experience = experience;
    this.episodes = episodes;
    this.context = deps.context;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger ?? null;
    this.currentScope = deps.currentScope ?? null;
  }

  async stats(options: StrategyStatsOptions = {}): Promise<StrategyStatsResult> {
    const scope = options.scope ?? null;
    const entries = await this.experience.listEntries(scope);
    const strategies: StrategyStat[] = [];
    for (const entry of entries) {
      const performance = entry.performance;
      if (!performance) continue;
      if (scope && !sameScope(scope, entry.scope)) continue;
      if (options.tool && options.tool !== performance.tool) continue;
      if (options.target && options.target !== performance.target) continue;
      if (options.strategy && options.strategy !== performance.strategy) continue;
      strategies.push({
        ...performance,
        scope: entry.scope,
        experienceId: entry.id,
        ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
      });
    }
    strategies.sort((a, b) => ((b.score ?? 0) - (a.score ?? 0)));
    return { ok: true, action: 'strategy_stats', scope, strategies, count: strategies.length };
  }

  // Candidates are already validated by the planner, in its preferred order.
  // Unknown choices start neutral. Never manufacture a new executable option.
  async choose(
    scope: Partial<MemoryScope> | null | undefined,
    tool: string,
    target: string,
    candidates: readonly string[],
  ): Promise<StrategyChoice | null> {
    const options = [...new Set(candidates)];
    if (!options.length) return null;
    const stats = (await this.stats({ scope: scope ?? null, tool, target })).strategies;
    const evidence: StrategyEvidence[] = options.map((strategy) => {
      const row = stats.find((item) => item.strategy === strategy);
      const meanDurationMs = row?.meanDurationMs;
      const meanMoves = row?.meanMoves;
      return {
        strategy,
        attempts: Number(row?.attempts) || 0,
        successRate: row?.successRate ?? null,
        score: row?.score ?? 0.5,
        ...(meanDurationMs !== undefined ? { meanDurationMs } : {}),
        ...(meanMoves !== undefined ? { meanMoves } : {}),
      };
    });
    const base = evidence[0];
    if (!base) return null;
    let selected = base;
    for (const option of evidence.slice(1)) {
      const enough = option.attempts >= 3 || base.attempts >= 3;
      const stronger = enough && option.score > selected.score && option.score - base.score >= 0.12;
      // Break ties only after comparable successful trials; don't trade safety for speed.
      const cheaper = option.attempts >= 5 && selected.attempts >= 5 && option.score >= selected.score
        && option.score >= 0.7
        && option.meanDurationMs !== undefined && selected.meanDurationMs !== undefined
        && option.meanDurationMs > 0 && option.meanDurationMs < selected.meanDurationMs * 0.7
        && option.meanMoves !== undefined && selected.meanMoves !== undefined
        && option.meanMoves <= selected.meanMoves;
      if (stronger || cheaper) selected = option;
    }
    return { selected: selected.strategy, baseline: base.strategy, changed: selected !== base, evidence };
  }

  // Capture the owner when the step starts, not from whichever queue or
  // goal happens to be active by the time its asynchronous work finishes.
  get owner(): JsonRecord | undefined {
    return this.context.getStore();
  }

  within<TResult>(ids: JsonRecord, run: () => TResult): TResult {
    return this.context.run({ ...(this.context.getStore() ?? {}), ...ids }, run);
  }

  begin(
    scope: Partial<MemoryScope> | null | undefined,
    tool: string,
    target: unknown,
    strategy: unknown,
    options: BeginOptions = {},
  ): TaskAttempt {
    const started = this.clock.nowMs();
    const row: ExecutionRow = {
      id: `ep-${this.ids.uuid()}`,
      kind: 'execution',
      source: 'execution',
      scope: normalizeScope(scope),
      tool,
      target: token(target, 'default'),
      strategy: token(strategy, 'default'),
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      ...(options.backend !== undefined ? { backend: options.backend } : {}),
      ...(this.context.getStore() ?? {}),
      ...(options.decision ? { baseline: options.decision.baseline, adapted: options.decision.changed } : {}),
    };
    let finished = false;
    return {
      finish: async (outcome: unknown, facts: ExecutionFacts = {}): Promise<EpisodeRecord | null | undefined> => {
        if (finished) return undefined;
        finished = true;
        try {
          row['durationMs'] = this.clock.nowMs() - started;
          row['outcome'] = typeof outcome === 'string' && outcomeNames.has(outcome) ? outcome : 'unverified';
          const rawReason = facts['reason'];
          if (rawReason) row['reason'] = reasonCode(rawReason);
          if (row['reason'] === 'CANCELLED') row['outcome'] = 'cancelled';
          const currentScope = this.currentScope ? this.currentScope() : null;
          if (currentScope && !sameScope(row.scope, currentScope)) {
            row['reason'] = 'SCOPE_CHANGED';
            row['outcome'] = 'cancelled';
          }
          for (const key of COUNTS) {
            const value = facts[key];
            if (typeof value === 'number' && Number.isFinite(value)) row[key] = value;
          }
          if (facts['taskId']) row['taskId'] = facts['taskId'];
          if (facts['jobId']) row['jobId'] = facts['jobId'];
          if (facts['strategy']) row.strategy = token(facts['strategy'], row.strategy);
          if (facts['childTaskId']) row['childTaskId'] = facts['childTaskId'];
          if (facts['target']) row.target = token(facts['target'], row.target);
          const rowOutcome = typeof row['outcome'] === 'string' ? row['outcome'] : '';
          const rowReason = typeof row['reason'] === 'string' ? row['reason'] : '';
          const scored = facts['scored'] !== false
            && ['completed', 'failed', 'partial'].includes(rowOutcome)
            && !externalStops.test(rowReason);
          row['scored'] = scored;
          if (!scored) return await this.episodes.append(row);
          if (!rowReason && rowOutcome !== 'completed') {
            row['reason'] = rowOutcome === 'partial' ? 'PARTIAL' : 'ACTION_FAILED';
          }
          const entries = await this.experience.listEntries(row.scope);
          const previous = entries.find((entry) => entry.performance
            && sameScope(entry.scope, row.scope)
            && entry.performance.tool === row.tool
            && entry.performance.target === row.target
            && entry.performance.strategy === row.strategy);
          row['experienceId'] = previous?.id ?? `exp-${this.ids.uuid()}`;
          const episode = await this.episodes.append(row);
          if (episode) {
            const finalReason = typeof row['reason'] === 'string' ? row['reason'] : undefined;
            const movesRaw = row['moves'];
            const summaryRow: ExecutionOutcomeRow = {
              tool: row.tool,
              target: row.target,
              strategy: row.strategy,
              outcome: typeof row['outcome'] === 'string' ? row['outcome'] : 'unverified',
              durationMs: typeof row['durationMs'] === 'number' ? row['durationMs'] : 0,
              ...(typeof movesRaw === 'number' && Number.isFinite(movesRaw) ? { moves: movesRaw } : {}),
              ...(finalReason !== undefined ? { reason: finalReason } : {}),
            };
            await this.experience.learn(episode, summarizeExecution(previous?.performance, summaryRow));
          }
          return episode;
        } catch (error) {
          // Persistence must not turn a successful physical action into a retry.
          this.logger?.warn('Could not persist task outcome', errorMessage(error));
          return undefined;
        }
      },
    };
  }

  // Individual skills provide their own verification criteria. Track errors
  // here as well, without storing the complete result or the exception.
  async observe(
    context: ObserveContext,
    tool: string,
    target: unknown,
    strategy: unknown,
    run: () => Promise<unknown>,
    verify: (result: unknown) => JsonRecord,
  ): Promise<unknown> {
    const attempt = this.begin(context.scope ?? null, tool, target, strategy, {
      ...(context.backend !== undefined ? { backend: context.backend } : {}),
    });
    let result: unknown;
    try {
      result = await run();
    } catch (error) {
      await attempt.finish('failed', { reason: failureReason(error) });
      throw error;
    }
    try {
      const facts = verify(result);
      await attempt.finish(facts['outcome'], facts);
    } catch {
      await attempt.finish('unverified', { reason: 'VERIFICATION_UNAVAILABLE' });
    }
    return result;
  }

  beginNavigation(
    scope: Partial<MemoryScope> | null | undefined,
    task: NavigationTaskRecord,
    backend?: string  ,
  ): TaskAttempt {
    const args = isRecord(task.args) ? task.args : {};
    const blocks = args['blocks'] ?? args['block'];
    const type = typeof task.type === 'string' ? task.type : '';
    const actionGoal = pickValue(args['action'], args['goal']);
    const hasTargetOrEntity = Boolean(args['target'])
      || (args['entityId'] !== null && args['entityId'] !== undefined);
    const baseTarget = actionGoal === null
      ? (hasTargetOrEntity ? 'entity' : 'position') : actionGoal;
    const target = type === 'mine'
      ? (blocks
        ? [blocks].flat().map((item) => normalizeItemName(item))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(',')
        : args['from'] ? 'region' : 'coordinate')
      : baseTarget;
    return this.begin(scope ?? null, type, target, type === 'mine' ? 'mine' : 'mcagent-a-star', {
      ...(task.taskId !== undefined ? { taskId: task.taskId } : {}),
      ...(backend !== undefined ? { backend } : {}),
    });
  }

  async finishNavigation(
    task: NavigationTaskRecord,
    state: unknown,
    result?: unknown,
    error?: unknown,
  ): Promise<void> {
    if (task._routeEpisode) {
      await task._routeEpisode.finish(state, error ? { reason: failureReason(error) } : {});
    }
    if (task.type === 'route_build') {
      if (task._routeStarted) return;
      if (task._episode) {
        await task._episode.finish(state === 'cancelled' ? 'cancelled' : 'blocked', {
          reason: error ? failureReason(error) : 'NO_SAFE_ROUTE',
          scored: false,
        });
      }
      return;
    }
    const data = isRecord(result) ? result : (isRecord(task.progress) ? task.progress : {});
    const partial = Number(data['mined']) > 0 && Number(data['remaining']) > 0;
    const outcome = state === 'failed' && partial ? 'partial' : state;
    if (!task._episode) return;
    const helper = isRecord(data['helper']) ? data['helper'] : null;
    const facts: JsonRecord = {
      ...(error ? { reason: failureReason(error) } : {}),
      ...(typeof task.moves === 'number' ? { moves: task.moves } : {}),
      ...(typeof task.replans === 'number' ? { replans: task.replans } : {}),
    };
    facts['requested'] = data['requested'];
    facts['achieved'] = data['mined'] ?? data['harvested'];
    facts['remaining'] = data['remaining'];
    if (helper && Number(helper['observedExtra']) > 0 && helper['id'] !== undefined) {
      facts['strategy'] = helper['id'];
    }
    facts['scored'] = task.type !== 'survey' && !data['alreadySatisfied']
      && !(task.type === 'farm' && !data['harvested'])
      && !(task.type === 'follow' && isRecord(result) && result['endedBy'] === 'timeout');
    await task._episode.finish(outcome, facts);
  }
}
