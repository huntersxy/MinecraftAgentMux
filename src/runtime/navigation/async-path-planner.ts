import { Worker } from 'node:worker_threads';
import {
  planUnifiedPath,
  type NavigationPlannerPort,
  type PathResult,
  type PlanUnifiedPathOptions,
} from '../../modules/navigation/index.ts';

interface WorkerResult {
  readonly id: number;
  readonly result?: PathResult;
  readonly error?: string;
}

/** Runs serializable plans off the event loop and cancels an in-progress search cooperatively. */
export class AsyncPathPlanner implements NavigationPlannerPort {
  private worker: Worker | undefined;
  private readonly pending = new Map<number, (result: WorkerResult) => void>();
  private nextId = 1;
  private closed = false;
  private workerFailed = false;

  private getWorker(): Worker {
    if (this.worker !== undefined) return this.worker;
    const worker = new Worker(new URL('./path-planner-worker.ts', import.meta.url));
    const failPending = (error: string): void => {
      this.worker = undefined;
      this.workerFailed = true;
      for (const [id, complete] of this.pending) complete({ id, error });
    };
    worker.on('message', (message: WorkerResult): void => {
      this.pending.get(message.id)?.(message);
    });
    worker.on('error', (error): void => { failPending(error.message); });
    worker.on('exit', (code): void => { failPending(`Async planner exited (${String(code)})`); });
    worker.unref();
    this.worker = worker;
    return worker;
  }

  async plan(options: PlanUnifiedPathOptions, signal?: AbortSignal): Promise<PathResult> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Async planner is closed');
    const isCancelled = (): boolean => signal?.aborted === true || options.shouldCancel?.() === true;
    // Custom policy callbacks, cancellation hooks and clocks cannot be sent to a worker.
    if (
      !this.workerFailed
      && options.config?.isProtected === undefined
      && options.config?.isPlaceProtected === undefined
      && options.config?.isRisky === undefined
      && options.shouldCancel === undefined
    ) {
      try {
        return await this.planInWorker(this.getWorker(), options, signal);
      } catch (error: unknown) {
        signal?.throwIfAborted();
        throw error;
      }
    }
    return planUnifiedPath({ ...options, shouldCancel: isCancelled });
  }

  private planInWorker(worker: Worker, options: PlanUnifiedPathOptions, signal?: AbortSignal): Promise<PathResult> {
    const id = this.nextId++;
    const cancelFlag = new Int8Array(new SharedArrayBuffer(1));
    return new Promise<PathResult>((resolve, reject) => {
      const complete = (message: WorkerResult): void => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', cancel);
        if (message.result !== undefined) resolve(message.result);
        else reject(new Error(message.error ?? 'Async planner returned no result'));
      };
      const cancel = (): void => {
        Atomics.store(cancelFlag, 0, 1);
        complete({ id, error: 'Path planning cancelled' });
      };
      this.pending.set(id, complete);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        worker.postMessage({ id, options: { ...options, clock: undefined, shouldCancel: undefined }, cancelFlag: cancelFlag.buffer });
      } catch (error: unknown) {
        complete({ id, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  async dispose(): Promise<void> {
    this.closed = true;
    for (const [id, complete] of this.pending) complete({ id, error: 'Async planner disposed' });
    await this.worker?.terminate();
  }
}
