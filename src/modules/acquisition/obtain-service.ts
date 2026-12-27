/**
 * Obtain execution service (plan / execute).
 *
 * Reuses the recursive `buildObtainPlan` planner and the shared port-bound
 * craft-context gatherer. Execute runs planned steps sequentially through an
 * injected `ObtainPort` (queue/custom executor) or the built-in dispatcher
 * backed by the craft/smelt services, mining/container ports and wait port.
 * Notes:
 *  - `$steps.<id>.<path>` / `$prev.<path>` args are interpolated before a step
 *    runs, so smelt `collect` targets the furnace returned by `start`.
 *  - final success is verified from a fresh inventory read: the target count
 *    must reach the requested amount and the reported net gain is
 *    `afterCount - beforeCount`; otherwise `ok:false` is returned.
 *  - cancellation/deadline errors are thrown as `AgentError`; infeasible plans
 *    and step failures return structured `ok:false` results with blockers or
 *    error details.
 */
import type { ActionContext } from '../../ports/session.ts';
import { CODES, AgentError } from '../../shared/errors.ts';
import { normalizeItemName } from '../knowledge/index.ts';
import {
  buildObtainPlan,
  type ObtainBlocker,
  type ObtainPlan,
  type ObtainRecipeProvider,
  type ObtainStep,
} from './obtain-planner.ts';
import { gatherContextForItem } from './context.ts';
import type { CraftContextWorkstations } from './craft-context.ts';
import {
  asRecord,
  clampInt,
  errorMessageOf,
  floorVec3,
  interpolateStepArgs,
  inventorySnapshot,
  isRecord,
  parseInventory,
  parseRecipeLookup,
  stepFailureOf,
  textOf,
  toActionError,
  toVec3,
  type ParsedInventoryView,
  type StepFailureView,
} from './guards.ts';
import type {
  MiningPort,
  ObtainCraftPort,
  ObtainDeps,
  ObtainSmeltPort,
  WaitPort,
} from './ports.ts';

export interface ObtainPlanResult extends ObtainPlan {
  readonly action: 'plan';
  readonly strategy: string;
  readonly workstations: CraftContextWorkstations;
  readonly unindexedChestsCount: number;
  readonly suggestedExecute: {
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
  } | null;
  readonly strategyDecision?: unknown;
  readonly modHints?: unknown;
}

export type ObtainStepLog = Readonly<Record<string, unknown>>;

export type ObtainFailureView = StepFailureView;

export interface ObtainExecuteResult {
  readonly ok: boolean;
  readonly action: 'execute';
  readonly mode: 'execute';
  readonly item: string;
  readonly strategy: string;
  readonly requestedCount: number;
  readonly beforeCount: number;
  readonly afterCount: number;
  readonly acquiredCount: number;
  readonly remaining: number;
  readonly shortfall: number;
  readonly alreadyHave: boolean;
  readonly feasible: boolean;
  readonly plannedSteps: number;
  readonly executedSteps: number;
  readonly steps: readonly ObtainStepLog[];
  readonly blockers: readonly ObtainBlocker[];
  readonly summary: string;
  readonly plan: ObtainPlan;
  readonly error?: ObtainFailureView | undefined;
  readonly failedStepId?: string | undefined;
  readonly strategyDecision?: unknown;
  readonly inventory?: unknown;
  readonly operationId?: string | undefined;
}

export type ObtainResult = ObtainPlanResult | ObtainExecuteResult;

export interface ObtainService {
  obtain(args: unknown, ctx: ActionContext): Promise<ObtainResult>;
}

function strategyOfPlan(plan: ObtainPlan): string {
  const tool = plan.steps.at(-1)?.tool;
  if (tool === 'container') return 'take_ready';
  if (tool === 'mine') return 'mine';
  if (tool === 'craft') return 'craft';
  if (tool === 'smelt') return 'smelt';
  return 'planned';
}

function failureReasonOf(error: AgentError): string | undefined {
  const details = error.details;
  if (isRecord(details) && typeof details['reason'] === 'string') return details['reason'];
  return undefined;
}

class DefaultObtainService implements ObtainService {
  private readonly deps: ObtainDeps;

  constructor(deps: ObtainDeps) {
    this.deps = deps;
  }

  private assertActive(ctx: ActionContext): void {
    if (ctx.signal?.aborted) {
      throw new AgentError(CODES.CANCELLED, 'Obtain operation was cancelled');
    }
    if (ctx.deadlineMs !== undefined && this.deps.clock.nowMs() > ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, 'Obtain operation exceeded its deadline');
    }
  }

  private emit(data: Readonly<Record<string, unknown>>, ctx: ActionContext): void {
    try {
      this.deps.events?.emit({ type: 'obtain_progress', data }, ctx);
    } catch (error) {
      this.deps.logger?.debug('acquisition: obtain event emit failed', {
        message: errorMessageOf(error),
      });
    }
  }

  async obtain(args: unknown, ctx: ActionContext): Promise<ObtainResult> {
    try {
      return await this.obtainImpl(args, ctx);
    } catch (error) {
      throw toActionError(error);
    }
  }

  private async obtainImpl(args: unknown, ctx: ActionContext): Promise<ObtainResult> {
    this.assertActive(ctx);
    const raw = asRecord(args);
    const targetItem = normalizeItemName(raw['item']);
    if (!targetItem) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'item is required (e.g. "furnace", "iron_pickaxe", "golden_apple")',
      );
    }
    const count = clampInt(raw['count'], 1, 64, 1);
    const rawMode = textOf(raw['mode'], '');
    const mode = (rawMode || 'plan').toLowerCase();
    const radius = clampInt(raw['searchRadius'] ?? raw['radius'], 4, 48, 24);
    const inspectChests = raw['inspectChests'] === true
      || raw['inspectUnindexedChests'] === true;
    const maxChestsToInspect = clampInt(raw['maxChestsToInspect'], 1, 12, 4);

    const context = await gatherContextForItem(
      {
        backend: this.deps.backend,
        memory: this.deps.memory,
        openContainer: this.deps.openContainer,
        logger: this.deps.logger,
      },
      {
        item: targetItem,
        radius,
        inspectUnindexedChests: inspectChests,
        maxChestsToInspect,
      },
      ctx,
    );
    this.assertActive(ctx);
    const initialInventory = parseInventory(context.inv);
    const beforeCount = initialInventory.counts[targetItem] ?? 0;

    const recipeProvider: ObtainRecipeProvider = async (name: string) => {
      if (name === targetItem) return context.recRes;
      try {
        return parseRecipeLookup(await this.deps.backend.recipes({ item: name }, ctx));
      } catch (error) {
        this.deps.logger?.debug('acquisition: obtain recipe lookup failed', {
          item: name,
          message: errorMessageOf(error),
        });
        return null;
      }
    };

    const plan = await buildObtainPlan({
      item: targetItem,
      count,
      inventoryCounts: context.inv.counts ?? {},
      containerEntries: context.knownContainers,
      nearbyWorkstations: context.nearbyWorkstations,
      recipeProvider,
    });
    this.assertActive(ctx);
    const strategy = strategyOfPlan(plan);

    if (mode === 'plan') {
      this.emit(
        { stage: 'plan', item: targetItem, feasible: plan.feasible, steps: plan.steps.length },
        ctx,
      );
      const suggestedExecute = plan.feasible && plan.steps.length > 0
        ? {
            tool: 'mc_obtain',
            args: { item: targetItem, count, mode: 'execute', waitMs: 0 },
          }
        : null;
      return {
        ...plan,
        action: 'plan',
        strategy,
        workstations: context.nearbyWorkstations,
        unindexedChestsCount: context.unindexedContainers.length,
        suggestedExecute,
      };
    }

    const operationId = this.deps.ids?.uuid();
    const base = {
      action: 'execute' as const,
      mode: 'execute' as const,
      item: targetItem,
      strategy,
      requestedCount: count,
      beforeCount,
      feasible: plan.feasible,
      plannedSteps: plan.steps.length,
      summary: plan.summary,
      plan,
      ...(operationId !== undefined ? { operationId } : {}),
    };

    if (!plan.feasible) {
      const remaining = Math.max(0, count - beforeCount);
      return {
        ...base,
        ok: false,
        afterCount: beforeCount,
        acquiredCount: 0,
        remaining,
        shortfall: remaining,
        alreadyHave: plan.alreadyHave,
        executedSteps: 0,
        steps: [],
        blockers: plan.blockers,
      };
    }

    if (plan.alreadyHave || plan.steps.length === 0) {
      const remaining = Math.max(0, count - beforeCount);
      return {
        ...base,
        ok: true,
        afterCount: beforeCount,
        acquiredCount: 0,
        remaining,
        shortfall: remaining,
        alreadyHave: true,
        feasible: true,
        executedSteps: 0,
        steps: [],
        blockers: [],
      };
    }

    const stepLogs: ObtainStepLog[] = [];
    const stepOutputs: Record<string, unknown> = {};
    let prevOutput: unknown = null;
    let executedSteps = 0;
    let failedError: ObtainFailureView | null = null;
    let failedStepId: string | undefined;

    for (const step of plan.steps) {
      this.assertActive(ctx);
      const interpolated = interpolateStepArgs(step.args, {
        steps: stepOutputs,
        prev: prevOutput,
      });
      const resolvedArgs: Readonly<Record<string, unknown>> = isRecord(interpolated)
        ? interpolated
        : step.args;
      let rawResult: unknown;
      try {
        rawResult = await this.runStep(step, resolvedArgs, ctx);
      } catch (error) {
        if (ctx.signal?.aborted) {
          throw new AgentError(CODES.CANCELLED, 'Obtain operation was cancelled');
        }
        const normalized = toActionError(error);
        if (normalized.code === CODES.CANCELLED || normalized.code === CODES.TIMEOUT) {
          throw normalized;
        }
        const reason = failureReasonOf(normalized);
        failedError = {
          code: normalized.code,
          message: normalized.message,
          ...(reason !== undefined ? { reason } : {}),
          ...(normalized.details !== undefined ? { details: normalized.details } : {}),
        };
        failedStepId = step.id;
        stepLogs.push({
          stepId: step.id,
          tool: step.tool,
          label: step.label,
          ok: false,
          error: failedError,
        });
        this.emit(
          { stage: 'step', stepId: step.id, tool: step.tool, ok: false, error: failedError },
          ctx,
        );
        break;
      }
      const stepFailure = stepFailureOf(rawResult, step.id);
      if (stepFailure !== null) {
        failedError = stepFailure;
        failedStepId = step.id;
        stepLogs.push({
          stepId: step.id,
          tool: step.tool,
          label: step.label,
          ok: false,
          error: stepFailure,
          result: rawResult,
        });
        this.emit(
          { stage: 'step', stepId: step.id, tool: step.tool, ok: false, error: stepFailure },
          ctx,
        );
        break;
      }
      stepOutputs[step.id] = rawResult;
      prevOutput = rawResult;
      executedSteps += 1;
      stepLogs.push({
        stepId: step.id,
        tool: step.tool,
        label: step.label,
        ok: true,
        result: rawResult,
      });
      this.emit(
        { stage: 'step', stepId: step.id, tool: step.tool, ok: true },
        ctx,
      );
    }

    this.assertActive(ctx);
    let afterInventory: ParsedInventoryView | null = null;
    try {
      afterInventory = parseInventory(await this.deps.backend.inventory(ctx));
    } catch (error) {
      this.deps.logger?.debug('acquisition: inventory verification read failed', {
        message: errorMessageOf(error),
      });
    }
    this.assertActive(ctx);
    const afterCount = afterInventory === null
      ? beforeCount
      : afterInventory.counts[targetItem] ?? 0;
    const acquiredCount = Math.max(0, afterCount - beforeCount);
    const remaining = Math.max(0, count - afterCount);

    if (failedError !== null) {
      return {
        ...base,
        ok: false,
        afterCount,
        acquiredCount,
        remaining,
        shortfall: remaining,
        alreadyHave: false,
        feasible: true,
        executedSteps,
        steps: stepLogs,
        blockers: [],
        error: failedError,
        ...(failedStepId !== undefined ? { failedStepId } : {}),
        ...(afterInventory !== null ? { inventory: inventorySnapshot(afterInventory) } : {}),
      };
    }

    if (afterInventory === null) {
      const error: ObtainFailureView = {
        code: CODES.ACTION_FAILED,
        reason: 'INVENTORY_UNAVAILABLE',
        message: 'Could not verify obtain result: INVENTORY_UNAVAILABLE',
      };
      return {
        ...base,
        ok: false,
        afterCount: beforeCount,
        acquiredCount: 0,
        remaining,
        shortfall: remaining,
        alreadyHave: false,
        feasible: true,
        executedSteps,
        steps: stepLogs,
        blockers: [],
        error,
      };
    }

    const completed = afterCount >= count;
    if (!completed) {
      const error: ObtainFailureView = {
        code: CODES.ACTION_FAILED,
        reason: 'OUTPUT_SHORTFALL',
        message: 'Could not verify obtain result: OUTPUT_SHORTFALL',
      };
      return {
        ...base,
        ok: false,
        afterCount,
        acquiredCount,
        remaining,
        shortfall: remaining,
        alreadyHave: false,
        feasible: true,
        executedSteps,
        steps: stepLogs,
        blockers: [],
        inventory: inventorySnapshot(afterInventory),
        error,
      };
    }

    return {
      ...base,
      ok: true,
      afterCount,
      acquiredCount,
      remaining: 0,
      shortfall: 0,
      alreadyHave: false,
      feasible: true,
      executedSteps,
      steps: stepLogs,
      blockers: [],
      inventory: inventorySnapshot(afterInventory),
    };
  }

  private async runStep(
    step: ObtainStep,
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<unknown> {
    const deps = this.deps;
    if (deps.executor) {
      return await deps.executor.executeStep({ ...step, args }, ctx);
    }
    if (step.tool === 'craft') {
      const craft: ObtainCraftPort | undefined = deps.craft;
      if (!craft) {
        throw new AgentError(CODES.ACTION_FAILED, 'Craft execution port is not configured', {
          reason: 'EXECUTION_PORT_MISSING',
          tool: 'craft',
          stepId: step.id,
        });
      }
      return await craft.craft(args, ctx);
    }
    if (step.tool === 'smelt') {
      const smelt: ObtainSmeltPort | undefined = deps.smelt;
      if (!smelt) {
        throw new AgentError(CODES.ACTION_FAILED, 'Smelt execution port is not configured', {
          reason: 'EXECUTION_PORT_MISSING',
          tool: 'smelt',
          stepId: step.id,
        });
      }
      return await smelt.smelt(args, ctx);
    }
    if (step.tool === 'mine') {
      const mining: MiningPort | undefined = deps.mining;
      if (!mining) {
        throw new AgentError(CODES.ACTION_FAILED, 'Mining execution port is not configured', {
          reason: 'EXECUTION_PORT_MISSING',
          tool: 'mine',
          stepId: step.id,
        });
      }
      return await mining.mine(args, ctx);
    }
    if (step.tool === 'wait') {
      const rawMs = Number(args['ms']);
      const waitMs = Number.isFinite(rawMs) && rawMs > 0 ? Math.floor(rawMs) : 0;
      if (waitMs > 0) {
        const wait: WaitPort | undefined = deps.wait;
        if (!wait) {
          throw new AgentError(CODES.ACTION_FAILED, 'Wait port is not configured', {
            reason: 'EXECUTION_PORT_MISSING',
            tool: 'wait',
            stepId: step.id,
          });
        }
        await wait.sleep(waitMs);
      }
      return { ok: true, waitedMs: waitMs };
    }
    if (step.tool === 'container') {
      return await this.runContainerStep(step, args, ctx);
    }
    throw new AgentError(
      CODES.ACTION_FAILED,
      `Unsupported obtain step tool "${step.tool}"`,
      { reason: 'UNSUPPORTED_STEP_TOOL', tool: step.tool, stepId: step.id },
    );
  }

  private async runContainerStep(
    step: ObtainStep,
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<unknown> {
    const pos = toVec3(args);
    if (pos === null) {
      throw new AgentError(CODES.INVALID_ARGS, 'Container withdraw step requires x,y,z');
    }
    const item = normalizeItemName(args['item']);
    if (!item) {
      throw new AgentError(CODES.INVALID_ARGS, 'Container withdraw step requires item');
    }
    const count = clampInt(args['count'], 1, 36 * 64, 1);
    const container = this.deps.container;
    if (!container) {
      throw new AgentError(CODES.ACTION_FAILED, 'Container withdrawal port is not configured', {
        reason: 'EXECUTION_PORT_MISSING',
        tool: 'container',
        stepId: step.id,
      });
    }
    return await container.withdraw(
      { pos: floorVec3(pos), items: [{ item, count }] },
      ctx,
    );
  }
}

export function createObtainService(deps: ObtainDeps): ObtainService {
  return new DefaultObtainService(deps);
}
