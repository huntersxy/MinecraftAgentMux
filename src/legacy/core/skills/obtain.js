import { scopeFromAgent, sameScope } from '../memory/scope.js';
import { failureReason } from '../memory/learning.js';
import { AgentError, CODES } from '../errors.js';
import { clampInt } from '../util.js';
import { buildObtainPlan } from './obtain-planner.js';
import { normalizeItemName } from '../smelting-data.js';

export async function obtain(skills, args = {}) {
  const targetItem = normalizeItemName(args.item);
  if (!targetItem) throw new AgentError(CODES.INVALID_ARGS, 'item is required (e.g. "furnace", "iron_pickaxe", "golden_apple")');
  const count = clampInt(args.count, 1, 64, 1);
  const mode = String(args.mode || 'plan').toLowerCase();
  const radius = clampInt(args.searchRadius ?? args.radius, 4, 48, 24);
  const ctx = await skills._gatherCraftContext({
    item: targetItem,
    radius,
    inspectUnindexedChests: args.inspectChests === true,
    maxChestsToInspect: clampInt(args.maxChestsToInspect, 1, 12, 4),
  });
  const scope = ctx.scope || scopeFromAgent(skills.agent);
  const initialCount = ctx.inv.counts?.[targetItem] || 0;
  const learning = skills.agent.memoryHub?.learning;
  const options = {
    item: targetItem,
    count,
    inventoryCounts: ctx.inv.counts || {},
    containerEntries: ctx.knownContainers,
    nearbyWorkstations: ctx.nearbyWorkstations,
    recipeProvider: (name) => name === targetItem ? ctx.recRes : ctx.backend.recipes({ item: name }).catch(() => null),
  };
  let plan = await buildObtainPlan(options);
  const strategyOf = (p) => {
    const tool = p.steps.at(-1)?.tool;
    return ({ container: 'take_ready', mine: 'mine', craft: 'craft', smelt: 'smelt' })[tool] || 'planned';
  };
  let strategy = strategyOf(plan);
  let decision;
  // When stock has been unreliable, consider producing the target instead.
  // Retain chest ingredients for sub-steps, and require a feasible full plan.
  if (learning && plan.feasible && strategy === 'take_ready') {
    const history = learning.stats({ scope, tool: 'obtain', target: targetItem });
    if (history.strategies.some((s) => s.attempts >= 3)) {
      const alternative = await buildObtainPlan({ ...options, containerEntries: ctx.knownContainers.map((entry) =>
        ({ ...entry, counts: { ...entry.counts, [targetItem]: 0 } })) });
      if (alternative.feasible && alternative.steps.length) {
        decision = learning.choose(scope, 'obtain', targetItem, [strategy, strategyOf(alternative)]);
        if (decision.changed) {
          plan = alternative;
          strategy = decision.selected;
        }
      }
    }
  }

  if (!plan.feasible) {
    const hints = skills.agent.serverMods?.hints(targetItem);
    if (hints) plan.modHints = hints;
  }
  if (mode === 'plan') {
    return {
      ...plan, strategy, ...(decision && { strategyDecision: decision }),
      workstations: ctx.nearbyWorkstations,
      unindexedChestsCount: ctx.unindexedContainers.length,
      suggestedExecute: plan.feasible && plan.steps.length
        ? { tool: 'mc_obtain', args: { item: targetItem, count, mode: 'execute', waitMs: 0 } }
        : null,
    };
  }

  const attempt = learning?.begin(scope, 'obtain', targetItem, strategy, { backend: ctx.backend.name, decision });
  if (!plan.feasible) {
    attempt?.finish('blocked', { reason: plan.blockers?.[0]?.reason || 'PLAN_INFEASIBLE', requested: count });
    return { ...plan, ok: false, mode: 'execute' };
  }
  if (plan.alreadyHave || !plan.steps.length) {
    attempt?.finish('completed', { scored: false, reason: 'ALREADY_SATISFIED', requested: count });
    return { ok: true, mode: 'execute', alreadyHave: true, item: targetItem, requestedCount: count, steps: [] };
  }

  const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, 0) : 0;
  const sameSession = () => skills.agent.backend === ctx.backend && sameScope(scopeFromAgent(skills.agent), scope);
  const onDrop = (reason, taskId) => attempt?.finish(reason === 'QUEUE_HALTED' ? 'blocked' : 'cancelled',
    { taskId, jobId: taskId, reason, requested: count });
  const verify = async (outcome, taskId, cancelled) => {
    const fail = (reason) => ({ code: CODES.ACTION_FAILED, reason, message: 'Could not verify obtain result: ' + reason });
    if (!sameSession()) {
      onDrop('SCOPE_CHANGED', taskId);
      return fail('SCOPE_CHANGED');
    }
    let inv;
    try { inv = await ctx.backend.inventory(); } catch { /* do not treat a failed read as zero stock */ }
    const reasonToStop = cancelled() ? 'CANCELLED' : !sameSession() ? 'SCOPE_CHANGED' : null;
    if (reasonToStop) {
      onDrop(reasonToStop, taskId);
      return fail(reasonToStop);
    }
    if (!inv?.counts) {
      attempt?.finish('unverified', { taskId, reason: 'INVENTORY_UNAVAILABLE', requested: count });
      return fail('INVENTORY_UNAVAILABLE');
    }
    const achieved = inv.counts[targetItem] || 0;
    const remaining = Math.max(0, count - achieved);
    const reason = !outcome.ok ? failureReason(outcome.error) : remaining ? 'OUTPUT_SHORTFALL' : undefined;
    const completed = outcome.ok && !remaining;
    attempt?.finish(completed ? 'completed' : achieved > initialCount ? 'partial' : 'failed',
      { taskId, jobId: taskId, requested: count, achieved, remaining, reason, childTaskId: outcome.stepId, steps: plan.steps.length });
    return completed ? null : fail(reason);
  };
  let queued;
  try {
    if (!sameSession()) throw new AgentError(CODES.ACTION_FAILED, 'Session changed during obtain planning', { reason: 'SCOPE_CHANGED' });
    queued = await skills.agent.queue.handle({ action: 'enqueue', steps: plan.steps, waitMs }, { verify, onDrop });
  } catch (error) {
    attempt?.finish('blocked', { reason: failureReason(error), requested: count });
    throw error;
  }
  return {
    ok: queued.ok, strategy, ...(decision && { strategyDecision: decision }),
    mode: 'execute',
    item: targetItem,
    jobId: queued.jobId,
    batchId: queued.batchId,
    state: queued.state,
    ...(queued.error ? { error: queued.error } : {}),
    requestedCount: count,
    summary: plan.summary,
    plannedSteps: plan.steps.length,
    queue: queued,
  };
}
