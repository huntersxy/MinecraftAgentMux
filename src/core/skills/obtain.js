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
  const plan = await buildObtainPlan({
    item: targetItem,
    count,
    inventoryCounts: ctx.inv.counts || {},
    containerEntries: ctx.knownContainers,
    nearbyWorkstations: ctx.nearbyWorkstations,
    recipeProvider: (name) => name === targetItem ? ctx.recRes : ctx.backend.recipes({ item: name }).catch(() => null),
  });

  if (mode === 'plan') {
    return {
      ...plan,
      workstations: ctx.nearbyWorkstations,
      unindexedChestsCount: ctx.unindexedContainers.length,
      suggestedExecute: plan.feasible && plan.steps.length
        ? { tool: 'mc_obtain', args: { item: targetItem, count, mode: 'execute', waitMs: 0 } }
        : null,
    };
  }

  if (!plan.feasible) {
    return { ...plan, ok: false, mode: 'execute' };
  }
  if (plan.alreadyHave || !plan.steps.length) {
    return { ok: true, mode: 'execute', alreadyHave: true, item: targetItem, requestedCount: count, steps: [] };
  }

  const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, 0) : 0;
  const queued = await skills.agent.queue.handle({
    action: 'enqueue',
    steps: plan.steps,
    waitMs,
  });
  return {
    ok: queued.ok,
    mode: 'execute',
    item: targetItem,
    jobId: queued.jobId,
    state: queued.state,
    ...(queued.error ? { error: queued.error } : {}),
    requestedCount: count,
    summary: plan.summary,
    plannedSteps: plan.steps.length,
    queue: queued,
  };
}
