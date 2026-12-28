import type { ActionContext } from '../../ports/index.ts';
import type { PresetDomainResult, PresetToolInvoker } from '../../modules/automation/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';

interface Task {
  readonly taskId: string;
  readonly controller: AbortController;
  calls: number;
  lastTool?: string;
  outcome?: PresetDomainResult;
}

/** One player has one active run at a time; recent task ids stay queryable for late status polls. */
export class SurvivalTask {
  private current?: Task;
  private readonly tasks = new Map<string, Task>();
  private readonly newId: () => string;

  constructor(newId: () => string) {
    this.newId = newId;
  }

  get running(): boolean {
    return this.current !== undefined && this.current.outcome === undefined;
  }

  stop(taskId?: string): boolean {
    const task = taskId !== undefined ? this.tasks.get(taskId) : this.current;
    if (!task) return false;
    if (!task.outcome) task.controller.abort();
    return true;
  }

  status(taskId?: string): unknown {
    const task = taskId !== undefined ? this.tasks.get(taskId) : this.current;
    if (!task) {
      throw new AgentError(CODES.INVALID_ARGS, 'No matching survival task in this session', {
        taskId: taskId ?? null,
        latestTaskId: this.current?.taskId ?? null,
      });
    }
    const state = task.controller.signal.aborted ? 'cancelled'
      : !task.outcome ? 'running' : task.outcome.ok ? 'completed' : 'failed';
    return {
      ok: state === 'running' || state === 'completed', state, taskId: task.taskId,
      calls: task.calls, lastTool: task.lastTool, result: task.outcome?.result,
      error: task.outcome?.error, logs: task.outcome?.logs?.slice(-8),
    };
  }

  async run(
    background: boolean, ctx: ActionContext, invoker: PresetToolInvoker,
    execute: (context: ActionContext, tools: PresetToolInvoker) => Promise<PresetDomainResult>,
  ): Promise<unknown> {
    if (this.running) throw new AgentError(CODES.ACTION_FAILED, 'Survival task already running', this.status());
    const task: Task = { taskId: 'survival-' + this.newId(), controller: new AbortController(), calls: 0 };
    this.current = task;
    this.tasks.set(task.taskId, task);
    while (this.tasks.size > 24) {
      const oldest = this.tasks.keys().next().value;
      if (oldest === undefined || this.tasks.get(oldest) === task) break;
      if (this.tasks.get(oldest)?.outcome === undefined) break;
      this.tasks.delete(oldest);
    }
    const signal = !background && ctx.signal ? AbortSignal.any([ctx.signal, task.controller.signal]) : task.controller.signal;
    const { deadlineMs: requestDeadlineMs, ...baseCtx } = ctx;
    const runCtx: ActionContext = {
      ...baseCtx,
      signal,
      ...(!background && requestDeadlineMs !== undefined ? { deadlineMs: requestDeadlineMs } : {}),
    };
    const work = execute(runCtx, {
      invoke: async (name, args, callCtx) => {
        task.calls++;
        task.lastTool = name;
        if (args['background'] === true) throw new AgentError(CODES.INVALID_ARGS, 'Await navigation inside a survival script');
        return await invoker.invoke(name, args, callCtx);
      },
    }).catch((error: unknown): PresetDomainResult => ({
      ok: false, action: 'execute', category: 'survival',
      error: { code: CODES.ACTION_FAILED, message: error instanceof Error ? error.message : String(error) },
    })).then(result => {
      task.outcome = result;
      return result;
    });
    if (!background) return await work;
    return this.status(task.taskId);
  }
}
