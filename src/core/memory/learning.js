import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { normalizeScope, sameScope, scopeFromAgent } from './scope.js';
import { normalizeItemName } from '../smelting-data.js';

const outcomeNames = new Set(['completed', 'failed', 'partial', 'cancelled', 'blocked', 'unverified']);
const externalStops = /^(?:CANCELLED|DISCONNECTED|NOT_CONNECTED|NOT_IN_WORLD|INVALID_ARGS|UNSUPPORTED_BY_MODE|DANGER_.*|DEATH|SCOPE_CHANGED|QUEUE_REPLACED)$/;
const counts = ['requested', 'achieved', 'remaining', 'moves', 'replans', 'steps', 'hits', 'placed'];
const labels = {
  harvest: '辅助采集', lua: '脚本运行',
  craft: '合成获取', obtain: '获取物品', mine: '采矿', goto: '移动', follow: '跟随',
  route: '矿道施工', build: '建造', queue: '任务队列', farm: '农田维护',
  combat: '战斗', inventory: '背包管理', smelt: '烧炼', container: '容器操作', goal: '目标',
};

function token(value, fallback) {
  return String(value ?? '').trim().slice(0, 128) || fallback;
}

function reasonCode(value) {
  const reason = String(value || '').toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(reason) ? reason : 'ACTION_FAILED';
}

export function failureReason(error) {
  return reasonCode(error?.details?.reason || error?.reason || error?.code);
}

// Report both actual success rates and a conservative ranking score. Only
// observed execution outcomes contribute to these counters.
export function summarizeExecution(previous, row) {
  const attempts = (previous?.attempts || 0) + 1;
  const success = row.outcome === 'completed';
  const successes = (previous?.successes || 0) + Number(success);
  const partial = (previous?.partial || 0) + Number(row.outcome === 'partial');
  const failures = attempts - successes - partial;
  const weight = 0.9;
  const recentSuccess = (previous?.recentSuccess || 0) * weight + Number(success);
  const recentTotal = (previous?.recentTotal || 0) * weight + 1;
  const score = (recentSuccess + 1) / (recentTotal + 2);
  const performance = {
    tool: row.tool, target: row.target, strategy: row.strategy, attempts, successes, failures, partial,
    successRate: successes / attempts, recentSuccess, recentTotal, score,
    meanDurationMs: Math.round(((previous?.meanDurationMs || 0) * (attempts - 1) + row.durationMs) / attempts),
    meanMoves: ((previous?.meanMoves || 0) * (attempts - 1) + (row.moves || 0)) / attempts,
    lastFailure: success ? previous?.lastFailure : row.reason,
    consecutiveMisses: success ? 0 : (previous?.consecutiveMisses || 0) + 1,
  };
  const task = (labels[row.tool] || row.tool) + ' ' + row.target;
  const summary = row.strategy + ' 成功 ' + successes + '/' + attempts + ' 次，部分完成 ' + partial +
    ' 次，失败 ' + failures + ' 次。' + (performance.lastFailure ? '最近未完成原因 ' + performance.lastFailure + '。' : '');
  const lessons = [];
  if (performance.consecutiveMisses >= 2) lessons.push('连续未完成，先复查当前条件，优先比较其他可行方案。');
  if (success && attempts >= 3 && score >= 0.7) lessons.push('近期成功率较高，当前条件满足时可优先考虑。');
  if (performance.lastFailure && performance.consecutiveMisses) {
    const reason = performance.lastFailure;
    if (/FUEL/.test(reason)) lessons.push('先检查可用燃料和加工数量，再启动烧炼。');
    if (/TOOL|HARVEST/.test(reason)) lessons.push('采集前核对工具等级和耐久。');
    if (/INVENTORY_FULL|CAPACITY/.test(reason)) lessons.push('执行前检查背包空位和可堆叠容量。');
    if (/NO_PATH|ROUTE|STUCK|REACH/.test(reason)) lessons.push('重新检查通道和可达站位，保留建筑与危险保护。');
    if (/SHORTFALL|PARTIAL|OUTPUT/.test(reason)) lessons.push('重新核对实际产量和缺口，避免按原数量重复执行。');
  }
  return { performance, task, summary, lessons };
}

export class TaskLearning {
  constructor(experience, logger, currentScope = null) {
    this.currentScope = currentScope;
    this.context = new AsyncLocalStorage();
    this.experience = experience;
    this.episodes = experience.episodes;
    this.logger = logger;
  }

  stats({ scope, tool, target, strategy } = {}) {
    const strategies = [];
    for (const entry of this.experience.data.entries) {
      const p = entry.performance;
      if (!p || (scope && !sameScope(scope, entry.scope)) || (tool && tool !== p.tool) ||
        (target && target !== p.target) || (strategy && strategy !== p.strategy)) continue;
      strategies.push({ ...p, scope: entry.scope, experienceId: entry.id, updatedAt: entry.updatedAt });
    }
    strategies.sort((a, b) => b.score - a.score);
    return { ok: true, action: 'strategy_stats', scope, strategies, count: strategies.length };
  }

  // Candidates are already validated by the planner, in its preferred order.
  // Unknown choices start neutral. Never manufacture a new executable option.
  choose(scope, tool, target, candidates) {
    const options = [...new Set(candidates)];
    if (!options.length) return null;
    const stats = this.stats({ scope, tool, target }).strategies;
    const evidence = options.map((strategy) => {
      const row = stats.find((s) => s.strategy === strategy);
      return { strategy, attempts: row?.attempts || 0, successRate: row?.successRate ?? null, score: row?.score ?? 0.5,
        meanDurationMs: row?.meanDurationMs, meanMoves: row?.meanMoves };
    });
    const base = evidence[0];
    let selected = base;
    for (const option of evidence.slice(1)) {
      const enough = option.attempts >= 3 || base.attempts >= 3;
      const stronger = enough && option.score > selected.score && option.score - base.score >= 0.12;
      // Break ties only after comparable successful trials; don't trade safety for speed.
      const cheaper = option.attempts >= 5 && selected.attempts >= 5 && option.score >= selected.score
        && option.score >= 0.7 && option.meanDurationMs > 0 && option.meanDurationMs < selected.meanDurationMs * 0.7
        && option.meanMoves <= selected.meanMoves;
      if (stronger || cheaper) selected = option;
    }
    return { selected: selected.strategy, baseline: base.strategy, changed: selected !== base, evidence };
  }

  // Capture the owner when the step starts, not from whichever queue or
  // goal happens to be active by the time its asynchronous work finishes.
  get owner() { return this.context.getStore(); }

  within(ids, run) {
    return this.context.run({ ...this.context.getStore(), ...ids }, run);
  }

  begin(scope, tool, target, strategy, { taskId, backend, decision } = {}) {
    const started = Date.now();
    const row = { id: 'ep-' + randomUUID(), kind: 'execution', source: 'execution', scope: normalizeScope(scope),
      tool, target: token(target, 'default'), strategy: token(strategy, 'default'), taskId, backend,
      ...this.context.getStore(),
      ...(decision && { baseline: decision.baseline, adapted: decision.changed }),
    };
    let finished = false;
    return {
      finish: (outcome, facts = {}) => {
        if (finished) return;
        finished = true;
        try {
          row.durationMs = Date.now() - started;
          row.outcome = outcomeNames.has(outcome) ? outcome : 'unverified';
          if (facts.reason) row.reason = reasonCode(facts.reason);
          if (row.reason === 'CANCELLED') row.outcome = 'cancelled';
          if (this.currentScope && !sameScope(row.scope, this.currentScope())) {
            row.reason = 'SCOPE_CHANGED';
            row.outcome = 'cancelled';
          }
          for (const key of counts) if (Number.isFinite(facts[key])) row[key] = facts[key];
          if (facts.taskId) row.taskId = facts.taskId;
          if (facts.jobId) row.jobId = facts.jobId;
          if (facts.strategy) row.strategy = token(facts.strategy, row.strategy);
          if (facts.childTaskId) row.childTaskId = facts.childTaskId;
          if (facts.target) row.target = token(facts.target, row.target);
          row.scored = facts.scored !== false && ['completed', 'failed', 'partial'].includes(row.outcome)
            && !externalStops.test(row.reason);
          if (!row.scored) return this.episodes.append(row);
          this.experience._checkWritable();
          if (!row.reason && row.outcome !== 'completed') row.reason = row.outcome === 'partial' ? 'PARTIAL' : 'ACTION_FAILED';
          const previous = this.experience.data.entries.find((e) => e.performance &&
            sameScope(e.scope, row.scope) && e.performance.tool === row.tool &&
            e.performance.target === row.target && e.performance.strategy === row.strategy);
          row.experienceId = previous?.id || 'exp-' + randomUUID();
          const episode = this.episodes.append(row);
          if (episode) this.experience.learn(episode, summarizeExecution(previous?.performance, episode));
          return episode;
        } catch (error) {
          // Persistence must not turn a successful physical action into a retry.
          this.logger?.warn?.('Could not persist task outcome', error.message);
        }
      },
    };
  }

  // Individual skills provide their own verification criteria. Track
  // errors here as well, without storing the complete result or the exception.
  async observe(agent, tool, target, strategy, run, verify) {
    const attempt = this.begin(scopeFromAgent(agent), tool, target, strategy, { backend: agent.backend?.name });
    let result;
    try {
      result = await run();
    } catch (error) {
      attempt.finish('failed', { reason: failureReason(error) });
      throw error;
    }
    try {
      const facts = verify(result);
      attempt.finish(facts.outcome, facts);
    } catch {
      attempt.finish('unverified', { reason: 'VERIFICATION_UNAVAILABLE' });
    }
    return result;
  }

  beginNavigation(scope, task, backend) {
    const args = task.args;
    const blocks = args.blocks ?? args.block;
    const target = task.type === 'mine'
      ? (blocks ? [blocks].flat().map(normalizeItemName).sort().join(',') : args.from ? 'region' : 'coordinate')
      : args.action || args.goal || (args.target || args.entityId != null ? 'entity' : 'position');
    return this.begin(scope, task.type, target, task.type === 'mine' ? 'mine' : 'mcagent-a-star',
      { taskId: task.taskId, backend });
  }

  finishNavigation(task, state, result, error) {
    if (task._routeEpisode) task._routeEpisode.finish(state, { reason: error && failureReason(error) });
    if (task.type === 'route_build') {
      if (task._routeStarted) return;
      task._episode?.finish(state === 'cancelled' ? 'cancelled' : 'blocked',
        { reason: error ? failureReason(error) : 'NO_SAFE_ROUTE', scored: false });
      return;
    }
    const data = result || task.progress;
    const partial = data.mined > 0 && data.remaining > 0;
    const outcome = state === 'failed' && partial ? 'partial' : state;
    task._episode?.finish(outcome, {
      reason: error ? failureReason(error) : undefined, moves: task.moves, replans: task.replans,
      requested: data.requested, achieved: data.mined ?? data.harvested, remaining: data.remaining,
      ...(data.helper?.observedExtra > 0 && { strategy: data.helper.id }),
      scored: task.type !== 'survey' && !data.alreadySatisfied && !(task.type === 'farm' && !data.harvested)
        && !(task.type === 'follow' && result?.endedBy === 'timeout'),
    });
  }
}
