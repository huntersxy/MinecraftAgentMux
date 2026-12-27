import { parentPort } from 'node:worker_threads';
import { planUnifiedPath } from '../../modules/navigation/pathfinder.ts';
import type { PlanUnifiedPathOptions } from '../../modules/navigation/pathfinder.ts';

interface PlanRequest {
  readonly id: number;
  readonly options: PlanUnifiedPathOptions;
  readonly cancelFlag: SharedArrayBuffer;
}

parentPort?.on('message', (message: PlanRequest): void => {
  const cancelFlag = new Int8Array(message.cancelFlag);
  const shouldCancel = (): boolean => Atomics.load(cancelFlag, 0) !== 0;
  if (shouldCancel()) return;
  try {
    const result = planUnifiedPath({
      ...message.options,
      clock: { nowMs: (): number => performance.now() },
      shouldCancel,
    });
    if (!shouldCancel()) parentPort?.postMessage({ id: message.id, result });
  } catch (error: unknown) {
    if (!shouldCancel()) {
      parentPort?.postMessage({
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
});
