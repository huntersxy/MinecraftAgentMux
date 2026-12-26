/**
 * Optional acquisition/search ports backed by a raw game backend.
 *
 * `LiveContainerScannerPort` needs two capabilities:
 *  1. locating nearby container blocks (`raw.findBlocks`);
 *  2. opening/reading each container's menu snapshot. Raw legacy backends only
 *     expose `container()` for the *currently open* container and have no
 *     "open arbitrary container at position" method, so reading is injected as
 *     a `ContainerSnapshotReader` supplied by the composition root (for
 *     example an adapter around InventoryService/approach logic).
 *
 * When either capability is unavailable the port is marked `available:false`
 * and scans return an empty list without fabricating data. Callers that need
 * SearchService to distinguish "unsupported" from "confirmed zero containers"
 * should omit `liveScanner` (or check `available`) so cached candidates are
 * not hidden when `includeUnloaded:false`.
 *
 * `GetItemExecutionPort` is intentionally not implemented here yet: a safe
 * withdraw requires pathfinding, protected-container checks, slot clicks and
 * inventory verification, which belong to a higher-level composition adapter.
 */
import type { ActionContext, ClockPort, LoggerPort } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { CONTAINER_BLOCKS, FURNACE_BLOCKS, normalizeItemName } from '../../modules/knowledge/index.ts';
import { containerPositionKey } from '../../modules/perception/index.ts';
import type { ContainerItemIndexRecord, Vec3 } from '../../modules/perception/index.ts';
import type {
  LiveContainerScanRequest,
  LiveContainerScannerPort,
} from '../../modules/acquisition/index.ts';
import type { RawBackendArgs } from './raw-backend-types.ts';
import { resolveBackend } from './raw-backend-types.ts';

export interface ContainerSnapshotReaderRequest {
  readonly position: Vec3;
  readonly block: string;
  readonly scopeKey: string;
  readonly scope: LiveContainerScanRequest['scope'];
}

/** Reads the currently open container snapshot for one block position. */
export type ContainerSnapshotReader = (
  request: ContainerSnapshotReaderRequest,
  ctx: ActionContext,
) => unknown;

export interface LiveContainerScannerOptions {
  /**
   * Required for actual content reads. The reader should approach/open the
   * container (or otherwise return its menu snapshot with `slots[]`), leaving
   * the container closed again when appropriate.
   */
  readonly readContainer?: ContainerSnapshotReader;
  /** Block names to search; defaults to knowledge CONTAINER_BLOCKS + FURNACE_BLOCKS. */
  readonly containerBlocks?: readonly string[];
  /** Maximum container blocks inspected per scan (default 16, clamped 1..64). */
  readonly maxContainers?: number;
  readonly logger?: LoggerPort;
}

export interface LiveContainerScannerPortWithStatus extends LiveContainerScannerPort {
  readonly available: boolean;
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeError(action: string, error: unknown): AgentError {
  if (error instanceof AgentError) return error;
  const message = error instanceof Error && error.message !== ''
    ? error.message
    : isRecord(error) && typeof error['message'] === 'string' && error['message'] !== ''
      ? error['message']
      : String(error);
  return new AgentError(CODES.BACKEND_ERROR, `${action} failed: ${message}`, { action });
}

function contextFields(ctx: ActionContext): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (ctx.signal !== undefined) fields['signal'] = ctx.signal;
  if (ctx.deadlineMs !== undefined) fields['deadlineMs'] = ctx.deadlineMs;
  if (ctx.traceId !== undefined) fields['traceId'] = ctx.traceId;
  return fields;
}

function assertContext(action: string, ctx: ActionContext, clock: ClockPort): void {
  if (ctx.signal?.aborted === true) {
    throw new AgentError(CODES.CANCELLED, `${action} cancelled`, { action });
  }
  if (ctx.deadlineMs !== undefined) {
    const now = clock.nowMs();
    if (Number.isFinite(now) && Number.isFinite(ctx.deadlineMs) && now >= ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, `${action} exceeded its deadline`, {
        action,
        deadlineMs: ctx.deadlineMs,
      });
    }
  }
}

function readGeometry(record: Record<string, unknown>): { readonly position: Vec3; readonly name: string } | null {
  const x = toFiniteNumber(record['x']);
  const y = toFiniteNumber(record['y']);
  const z = toFiniteNumber(record['z']);
  const name = typeof record['name'] === 'string' && record['name'].trim() !== ''
    ? record['name']
    : record['block'];
  if (x === null || y === null || z === null || typeof name !== 'string' || name.trim() === '') return null;
  return {
    position: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) },
    name: name.trim(),
  };
}

function extractBlocks(result: unknown): readonly unknown[] {
  if (result === null || result === undefined) return [];
  if (Array.isArray(result)) return result;
  if (!isRecord(result)) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw findBlocks returned a non-object result', {
      action: 'liveScanner.findBlocks',
    });
  }
  const blocks = result['blocks'];
  if (blocks === null || blocks === undefined) return [];
  if (!Array.isArray(blocks)) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw findBlocks result.blocks is not an array', {
      action: 'liveScanner.findBlocks',
    });
  }
  return blocks;
}

function addInventoryRow(target: Map<string, number>, rawItem: unknown): void {
  if (!isRecord(rawItem)) return;
  const rawName = rawItem['name'];
  if (typeof rawName !== 'string' || rawName.trim() === '') return;
  const name = normalizeItemName(rawName);
  if (name === '') return;
  const count = toFiniteNumber(rawItem['count']);
  if (count === null || count <= 0) return;
  target.set(name, (target.get(name) ?? 0) + Math.floor(count));
}

function readContainerItems(snapshot: unknown): Map<string, number> {
  if (!isRecord(snapshot)) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Container reader returned a non-object snapshot', {
      action: 'liveScanner.readContainer',
    });
  }
  if (snapshot['open'] === false) {
    throw new AgentError(CODES.ACTION_FAILED, 'Container did not open for live scanning', {
      action: 'liveScanner.readContainer',
    });
  }
  const items = new Map<string, number>();
  const slots = snapshot['slots'];
  if (Array.isArray(slots)) {
    for (const slot of slots) {
      if (!isRecord(slot)) continue;
      if (slot['isPlayerSlot'] === true) continue;
      addInventoryRow(items, slot['item']);
    }
    return items;
  }
  const directItems = snapshot['items'];
  if (Array.isArray(directItems)) {
    for (const item of directItems) addInventoryRow(items, item);
    return items;
  }
  throw new AgentError(CODES.BACKEND_ERROR, 'Container snapshot has neither slots[] nor items[]', {
    action: 'liveScanner.readContainer',
  });
}

function distance3D(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function createLiveContainerScannerPort(
  backendInput: unknown,
  clock: ClockPort,
  options: LiveContainerScannerOptions = {},
): LiveContainerScannerPortWithStatus {
  const raw = resolveBackend(backendInput);
  const findBlocks = raw.findBlocks;
  const reader = options.readContainer;
  const reasons: string[] = [];
  if (findBlocks === undefined) reasons.push('raw findBlocks capability is unavailable');
  if (reader === undefined) reasons.push('container reader was not injected');
  const available = findBlocks !== undefined && reader !== undefined;
  const reason = reasons.length > 0 ? reasons.join('; ') : undefined;
  const maxContainersRaw = options.maxContainers ?? 16;
  const maxContainers = Number.isFinite(maxContainersRaw)
    ? Math.max(1, Math.min(64, Math.floor(maxContainersRaw)))
    : 16;
  const containerBlocks = options.containerBlocks !== undefined
    ? [...new Set(options.containerBlocks.map((name) => name.trim()).filter((name) => name !== ''))]
    : [...new Set([...CONTAINER_BLOCKS, ...FURNACE_BLOCKS])];

  async function scanLoadedContainers(
    request: LiveContainerScanRequest,
    ctx: ActionContext,
  ): Promise<readonly ContainerItemIndexRecord[]> {
    assertContext('liveScanner.scanLoadedContainers', ctx, clock);
    if (findBlocks === undefined || reader === undefined) {
      options.logger?.debug('live container scan skipped: capability unavailable', {
        available: false,
        reason,
      });
      return [];
    }
    if (containerBlocks.length === 0) return [];

    const args: RawBackendArgs = {
      blocks: containerBlocks,
      ...(options.containerBlocks === undefined ? { includeModdedContainers: true } : {}),
      radius: request.radius,
      maxCount: maxContainers,
      ...contextFields(ctx),
    };
    let rawResult: unknown;
    try {
      rawResult = await findBlocks.call(raw, args);
    } catch (error) {
      throw normalizeError('liveScanner.findBlocks', error);
    }
    assertContext('liveScanner.scanLoadedContainers', ctx, clock);

    const found = new Map<string, { readonly position: Vec3; readonly name: string }>();
    for (const row of extractBlocks(rawResult)) {
      if (!isRecord(row)) continue;
      const parsed = readGeometry(row);
      if (parsed === null) continue;
      if (distance3D(parsed.position, request.origin) > request.radius + 0.5) continue;
      const key = containerPositionKey(parsed.position);
      if (!found.has(key)) found.set(key, parsed);
      if (found.size >= maxContainers) break;
    }
    if (found.size === 0) return [];

    const orderedContainers = [...found.values()].sort(
      (a, b) => distance3D(a.position, request.origin) - distance3D(b.position, request.origin),
    );
    const lastVerifiedAt = new Date(clock.nowMs()).toISOString();
    const records: ContainerItemIndexRecord[] = [];
    let succeeded = 0;
    const errors: string[] = [];
    for (const container of orderedContainers) {
      assertContext('liveScanner.scanLoadedContainers', ctx, clock);
      let snapshot: unknown;
      try {
        snapshot = await reader({
          position: container.position,
          block: container.name,
          scopeKey: request.scopeKey,
          scope: request.scope,
        }, ctx);
      } catch (error) {
        const normalized = normalizeError('liveScanner.readContainer', error);
        errors.push(normalized.message);
        options.logger?.warn('live container read failed', {
          position: container.position,
          block: container.name,
          error: normalized.message,
        });
        continue;
      }
      let items: Map<string, number>;
      try {
        items = readContainerItems(snapshot);
      } catch (error) {
        const normalized = normalizeError('liveScanner.readContainer', error);
        errors.push(normalized.message);
        options.logger?.warn('live container snapshot invalid', {
          position: container.position,
          block: container.name,
          error: normalized.message,
        });
        continue;
      }
      succeeded += 1;
      const containerPosKey = containerPositionKey(container.position);
      for (const [itemId, count] of items) {
        records.push({
          scopeKey: request.scopeKey,
          itemId,
          containerPosKey,
          count,
          containerType: container.name,
          containerPos: { ...container.position },
          lastVerifiedAt,
          source: 'live_scan',
          confidence: 0.99,
        });
      }
    }

    if (succeeded === 0 && errors.length > 0) {
      throw new AgentError(CODES.ACTION_FAILED, 'Live container scan failed for every nearby container', {
        action: 'liveScanner.scanLoadedContainers',
        containerCount: found.size,
        errors,
      });
    }
    return records;
  }

  return {
    available,
    ...(reason !== undefined ? { reason } : {}),
    scanLoadedContainers,
  };
}
