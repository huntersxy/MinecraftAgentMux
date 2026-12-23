/**
 * Pure action parsing and drop/transfer planning helpers.
 */
import { normalizeItemName } from '../knowledge/index.ts';
import { asRecord, clampInt, firstTruthy, isUnknownArray } from './guards.ts';
import { MAX_INVENTORY_COUNT } from './items.ts';
import type { DropPlan, TransferRequest, Vec3 } from './types.ts';

export function planDrop(
  args: Readonly<Record<string, unknown>>,
  beforeKnown: number | null,
): DropPlan {
  const hasExplicitCount = args['count'] !== undefined && args['count'] !== null && args['count'] !== '';
  const requestedCount = hasExplicitCount ? clampInt(args['count'], 1, MAX_INVENTORY_COUNT, 1) : null;
  const dropAll = !hasExplicitCount && args['all'] !== false;
  const targetCount = hasExplicitCount
    ? Math.min(requestedCount ?? 1, beforeKnown ?? requestedCount ?? 1)
    : (dropAll ? null : 1);
  return {
    hasExplicitCount,
    requestedCount,
    dropAll,
    targetCount,
    maxIterations: hasExplicitCount ? Math.min(64, Math.max(1, targetCount ?? 1)) : 1,
  };
}

export interface DropChunkInput {
  readonly reportedDropped: number;
  readonly observedDelta: number | null;
  readonly resultOk: boolean | undefined;
  readonly resultDropped: boolean | undefined;
  readonly hasExplicitCount: boolean;
  readonly chunkRequest: number | null;
  readonly dropAll: boolean;
  readonly beforeKnown: number | null;
}

/** Actual dropped amount reported by the backend, inventory observation, or safe fallback. */
export function resolveDroppedChunk(input: DropChunkInput): number {
  const {
    reportedDropped,
    observedDelta,
    resultOk,
    resultDropped,
    hasExplicitCount,
    chunkRequest,
    dropAll,
    beforeKnown,
  } = input;
  if (Number.isFinite(reportedDropped) && reportedDropped > 0) return reportedDropped;
  if (observedDelta !== null && observedDelta > 0) return observedDelta;
  if (resultOk === false || resultDropped === false) return 0;
  if (hasExplicitCount) return chunkRequest ?? 0;
  return dropAll ? (beforeKnown ?? 1) : 1;
}

export interface DropProgressInput {
  readonly reportedDropped: number;
  readonly observedDelta: number | null;
  readonly chunkRequest: number | null;
}

/**
 * Only repeat an explicit drop when the backend made measurable partial
 * progress; a rejected or ignored request must never be turned into a phantom
 * transfer.
 */
export function hasPartialDropProgress(input: DropProgressInput): boolean {
  const { reportedDropped, observedDelta, chunkRequest } = input;
  if (chunkRequest === null) return false;
  const partialReported = Number.isFinite(reportedDropped)
    && reportedDropped > 0
    && reportedDropped < chunkRequest;
  const partialObserved = observedDelta !== null
    && observedDelta > 0
    && observedDelta < chunkRequest;
  return partialReported || partialObserved;
}

export interface DropOutcomeInput {
  readonly beforeKnown: number | null;
  readonly afterKnown: number | null;
  readonly droppedCount: number;
  readonly itemBeforeCount: number | null;
  readonly hasExplicitCount: boolean;
  readonly requestedCount: number | null;
  readonly dropAll: boolean;
}

export interface DropOutcome {
  readonly beforeCount: number | null;
  readonly afterCount: number | null;
  readonly effectiveRequested: number;
}

export function resolveDropOutcome(input: DropOutcomeInput): DropOutcome {
  const {
    beforeKnown,
    afterKnown,
    droppedCount,
    itemBeforeCount,
    hasExplicitCount,
    requestedCount,
    dropAll,
  } = input;
  const beforeCount = beforeKnown ?? itemBeforeCount;
  const afterCount = beforeCount !== null
    ? Math.max(0, beforeCount - droppedCount)
    : afterKnown;
  const effectiveRequested = hasExplicitCount
    ? (requestedCount ?? 1)
    : (dropAll ? (beforeCount ?? droppedCount) : 1);
  return { beforeCount, afterCount, effectiveRequested };
}

export function parseBlockPosition(args: Readonly<Record<string, unknown>>): Vec3 | null {
  const x = Number(args['x']);
  const y = Number(args['y']);
  const z = Number(args['z']);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

export function parseTimeoutMs(value: unknown, fallback = 45000): number {
  if (value === undefined || value === null) return fallback;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

export function normalizeWithdrawRequests(
  args: Readonly<Record<string, unknown>>,
): TransferRequest[] {
  const requests: TransferRequest[] = [];
  const items = args['items'];
  if (isUnknownArray(items) && items.length > 0) {
    for (const entry of items) {
      const raw = asRecord(entry);
      const itemValue = firstTruthy(raw['item'], raw['name']);
      requests.push({
        item: normalizeItemName(itemValue),
        count: Math.max(1, Number(raw['count']) || 1),
      });
    }
    return requests;
  }
  if (args['item']) {
    requests.push({
      item: normalizeItemName(args['item']),
      count: Math.max(1, Number(args['count']) || 1),
    });
  }
  return requests;
}

function normalizeTransferCount(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  // Legacy deposit passes the raw count through; non-integer values must fail
  // transferItems' integer validation instead of being coerced.
  return typeof value === 'number' ? value : Number.NaN;
}

export function normalizeDepositRequests(
  args: Readonly<Record<string, unknown>>,
): TransferRequest[] | null {
  const items = args['items'];
  if (isUnknownArray(items) && items.length > 0) {
    const requests: TransferRequest[] = [];
    for (const entry of items) {
      const raw = asRecord(entry);
      const itemValue = firstTruthy(raw['item'], raw['name']);
      requests.push({
        item: normalizeItemName(itemValue),
        count: normalizeTransferCount(raw['count']),
      });
    }
    return requests;
  }
  if (args['item']) {
    return [{
      item: normalizeItemName(args['item']),
      count: normalizeTransferCount(args['count']),
    }];
  }
  return null;
}

export function normalizeSearchItems(
  args: Readonly<Record<string, unknown>>,
): readonly string[] {
  const items = args['items'];
  if (isUnknownArray(items)) {
    return items.map((value) => normalizeItemName(value)).filter((name) => name.length > 0);
  }
  if (args['item']) return [normalizeItemName(args['item'])];
  return [];
}
