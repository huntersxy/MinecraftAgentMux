/**
 * Runtime value guards and port-result normalizers shared by the building
 * execution layer. All dynamic backend/memory payloads are narrowed here so
 * the service and placement engine never depend on unvalidated shapes.
 */
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, CODES, toAgentError } from '../../shared/errors.ts';
import { isAirBlockName, normalizeItemName } from '../knowledge/index.ts';
import { posKey } from './blueprint.ts';
import { isRecord, isUnknownArray, readField, scalarText } from './guards.ts';
import { blockPosKey, normalizeBlockPos } from './placement-geometry.ts';
import type { BuildBackendPort, BuildScopeRef } from './ports.ts';
import type { Vec3 } from './types.ts';

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || 'unknown error';
  if (typeof error === 'string') return error || 'unknown error';
  return 'unknown error';
}

/** Normalize any thrown value to AgentError without leaking raw backend errors. */
export function normalizeBuildError(
  error: unknown,
  fallbackCode: string = CODES.BACKEND_ERROR,
): AgentError {
  if (error instanceof AgentError) return error;
  return toAgentError(error, fallbackCode);
}

export function scopeOf(ctx: ActionContext): BuildScopeRef {
  const { serverKey, dimension, worldId } = ctx.identity;
  return worldId === undefined
    ? { serverKey, dimension }
    : { serverKey, dimension, worldId };
}

/** Accept both `Block[]` and `{ blocks: Block[] }` backend/memory shapes. */
export function blocksFromResult(result: unknown): readonly unknown[] {
  if (isUnknownArray(result)) return result;
  if (isRecord(result)) {
    const blocks = result['blocks'];
    if (isUnknownArray(blocks)) return blocks;
  }
  return [];
}

/** Raw block name text from a block snapshot or string; empty when absent. */
export function blockNameText(block: unknown): string {
  if (typeof block === 'string') return block;
  return scalarText(readField(block, 'name'));
}

export function isBlockLoaded(block: unknown): boolean {
  return Boolean(block)
    && readField(block, 'loaded') !== false
    && readField(block, 'missing') !== true;
}

export function isBlockAir(block: unknown): boolean {
  return isAirBlockName(block ?? 'air');
}

export function readVec3(value: unknown): Vec3 | null {
  if (!isRecord(value)) return null;
  const x = Number(value['x']);
  const y = Number(value['y']);
  const z = Number(value['z']);
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y, z };
}

export function readStatePosition(state: unknown): Vec3 | null {
  return readVec3(readField(state, 'position'));
}

export function readStateBlockPosition(state: unknown): Vec3 | null {
  return normalizeBlockPos(readField(state, 'blockPosition'));
}

export function readCounts(inventory: unknown): Readonly<Record<string, unknown>> {
  const counts = readField(inventory, 'counts');
  return isRecord(counts) ? counts : {};
}

export function readGameMode(state: unknown): string {
  const game = readField(state, 'game');
  return scalarText(readField(game, 'gameMode')).toLowerCase();
}

/**
 * Read block snapshots in chunks of 1024 positions. Blocks missing coordinates
 * in the response are matched positionally to the requested chunk.
 */
export async function readBlocksAt(
  backend: BuildBackendPort,
  positions: readonly Vec3[],
  ctx: ActionContext,
): Promise<Map<string, unknown>> {
  const map = new Map<string, unknown>();
  for (let offset = 0; offset < positions.length; offset += 1024) {
    const chunk = positions.slice(offset, offset + 1024);
    if (chunk.length === 0) continue;
    let raw: unknown;
    try {
      raw = await backend.blocksAt(chunk, ctx);
    } catch (error) {
      throw normalizeBuildError(error, CODES.BACKEND_ERROR);
    }
    const list = blocksFromResult(raw);
    for (let index = 0; index < list.length; index++) {
      const block = list[index];
      let key = blockPosKey(block);
      if (!key) {
        const requested = chunk[index];
        if (requested) key = posKey(requested);
      }
      if (key) map.set(key, block);
    }
  }
  return map;
}

export async function readBlockAt(
  backend: BuildBackendPort,
  pos: Vec3,
  ctx: ActionContext,
): Promise<unknown> {
  const map = await readBlocksAt(backend, [pos], ctx);
  return map.get(posKey(pos)) ?? null;
}

export async function readState(
  backend: BuildBackendPort,
  ctx: ActionContext,
): Promise<Readonly<Record<string, unknown>> | null> {
  let raw: unknown;
  try {
    raw = await backend.state(ctx);
  } catch (error) {
    throw normalizeBuildError(error, CODES.BACKEND_ERROR);
  }
  return isRecord(raw) ? raw : null;
}

/** Inventory counts; an unavailable inventory degrades to an empty count map. */
export async function readInventoryCounts(
  backend: BuildBackendPort,
  ctx: ActionContext,
): Promise<Readonly<Record<string, unknown>>> {
  try {
    return readCounts(await backend.inventory(ctx));
  } catch {
    return {};
  }
}

/** Safe-exit check used before entering the build: `ok && !running`. */
export function gotoEscaped(result: unknown): boolean {
  return Boolean(readField(result, 'ok')) && !readField(result, 'running');
}

/** Side-viewpoint move accepted unless explicitly failed or still running. */
export function gotoViewValid(result: unknown): boolean {
  return isRecord(result) && result['ok'] !== false && !result['running'];
}

export interface MemoryPlacementRef {
  readonly pos: Vec3;
  readonly name: string;
}

/** Normalize WorldMemory.findPlacements output to positioned block references. */
export function readMemoryPlacements(result: unknown): MemoryPlacementRef[] {
  let list: readonly unknown[] = [];
  if (isUnknownArray(result)) {
    list = result;
  } else if (isRecord(result)) {
    const placements = result['placements'];
    if (isUnknownArray(placements)) list = placements;
  }
  const out: MemoryPlacementRef[] = [];
  for (const raw of list) {
    const pos = normalizeBlockPos(raw) ?? normalizeBlockPos(readField(raw, 'pos'));
    if (!pos) continue;
    const rawName = readField(raw, 'name') ?? readField(raw, 'blockName') ?? '';
    out.push({ pos, name: normalizeItemName(rawName) });
  }
  return out;
}

/** First positioned block from a findBlocks result (`Block[]` or `{blocks}`). */
export function firstFoundBlock(result: unknown): Vec3 | null {
  for (const block of blocksFromResult(result)) {
    const pos = normalizeBlockPos(block);
    if (pos) return pos;
  }
  return null;
}

/** `rememberStructure` may return `{ entry }`, the entry itself or null. */
export function extractRememberedEntry(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (isRecord(raw) && 'entry' in raw) return raw['entry'] ?? null;
  return raw;
}
