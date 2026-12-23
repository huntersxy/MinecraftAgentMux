/**
 * Pure mining planning helpers migrated from the legacy mining contract:
 * selection/validation (`miningSpec`), region iteration, resume-state merging
 * and small inventory/collection accounting helpers. Execution (navigation,
 * digging, guards) remains outside this module behind future ports.
 */
import { CODES, AgentError } from '../../shared/errors.ts';
import { normalizeItemName } from '../knowledge/index.ts';
import type { CountMap, Vec3 } from './types.ts';

export const MINING_SKIP_BLOCKS: ReadonlySet<string> = new Set([
  'air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava', 'bedrock', 'barrier',
  'command_block', 'chain_command_block', 'repeating_command_block', 'structure_block', 'jigsaw',
  'end_portal', 'end_portal_frame', 'nether_portal',
]);

export const FALLING_BLOCK = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel|anvil|chipped_anvil|damaged_anvil|\w+_concrete_powder)$/;

export function blockKey(position: Vec3): string {
  return `${position.x},${position.y},${position.z}`;
}

export interface MiningRegion {
  readonly from: Vec3;
  readonly to: Vec3;
}

export interface MiningSpecArgs {
  readonly block?: unknown;
  readonly blocks?: unknown;
  readonly from?: unknown;
  readonly to?: unknown;
  readonly region?: unknown;
  readonly x?: unknown;
  readonly y?: unknown;
  readonly z?: unknown;
  readonly count?: unknown;
  readonly quantity?: unknown;
  readonly countMode?: unknown;
  readonly all?: unknown;
  readonly max?: unknown;
  readonly limit?: unknown;
  readonly radius?: unknown;
  readonly collect?: unknown;
  readonly legitMine?: unknown;
  readonly allowPlace?: unknown;
}

export interface MiningSpec {
  readonly blocks: string[];
  readonly coords: Vec3 | null;
  readonly region: MiningRegion | null;
  readonly all: boolean;
  readonly want: number;
  readonly countMode: 'delta' | 'total';
  readonly radius: number;
  readonly collect: boolean;
  readonly legitMine: unknown;
  readonly allowPlace: unknown;
}

export interface MiningResumeState {
  readonly remaining?: number | null | undefined;
  readonly blacklist?: readonly string[] | null | undefined;
}

export interface MiningResumeTask {
  readonly type?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly args?: Readonly<Record<string, unknown>> | null | undefined;
  readonly result?: { readonly resumeState?: MiningResumeState | null | undefined } | null | undefined;
  readonly error?: {
    readonly details?: { readonly resumeState?: MiningResumeState | null | undefined } | null | undefined;
  } | null | undefined;
  readonly progress?: { readonly resumeState?: MiningResumeState | null | undefined } | null | undefined;
}

export interface MiningResumeStore {
  find(taskId: unknown): MiningResumeTask | null | undefined;
}

export type MiningResumeArgs = Readonly<Record<string, unknown>> & {
  readonly resumeTaskId?: unknown;
  readonly block?: unknown;
  readonly blocks?: unknown;
  readonly count?: unknown;
};

export interface ResumeMiningResult {
  readonly args: Readonly<Record<string, unknown>>;
  readonly blacklist: Set<string>;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return (value as Readonly<Record<string, unknown>>)[key];
}

function toUnknownArray(value: unknown): unknown[] {
  const out: unknown[] = [];
  if (Array.isArray(value)) {
    for (const entry of value) out.push(entry);
  } else {
    out.push(value);
  }
  return out;
}

function position(p: unknown, label: string): Vec3 {
  const read = (key: 'x' | 'y' | 'z'): number => {
    const n = field(p, key);
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      throw new AgentError(CODES.INVALID_ARGS, `${label} requires finite x,y,z within world bounds`);
    }
    const floored = Math.floor(n);
    if (!Number.isSafeInteger(floored) || Math.abs(n) > 30000000) {
      throw new AgentError(CODES.INVALID_ARGS, `${label} requires finite x,y,z within world bounds`);
    }
    return floored;
  };
  return { x: read('x'), y: read('y'), z: read('z') };
}

export function miningSpec(args: MiningSpecArgs = {}): MiningSpec {
  const filter = args.block ?? args.blocks;
  const raw: readonly unknown[] = filter === null || filter === undefined ? [] : toUnknownArray(filter);
  if (raw.some((value) => typeof value !== 'string')) {
    throw new AgentError(CODES.INVALID_ARGS, 'Expected block names');
  }
  const names = raw.filter((value): value is string => typeof value === 'string');
  const blocks = [
    ...new Set(names.flatMap((value) => value.split(/[,\s]+/)).map(normalizeItemName).filter(Boolean)),
  ];
  if (
    ((args.block !== undefined || args.blocks !== undefined) && blocks.length === 0)
    || blocks.some((name) => !/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(name))
  ) {
    throw new AgentError(CODES.INVALID_ARGS, 'Invalid or empty block filter');
  }
  const hasCoordinates = args.x !== undefined || args.y !== undefined || args.z !== undefined;
  const coords = hasCoordinates ? position(args, 'Coordinate mining') : null;
  let region: MiningRegion | null = null;
  if (args.from !== undefined || args.to !== undefined || args.region !== undefined) {
    if (coords !== null) {
      throw new AgentError(CODES.INVALID_ARGS, 'Choose a single coordinate or a region');
    }
    const regionValue = args.region;
    const from = position(
      args.from ?? field(regionValue, 'min') ?? field(regionValue, 'from'),
      'Region from',
    );
    const to = position(
      args.to ?? field(regionValue, 'max') ?? field(regionValue, 'to'),
      'Region to',
    );
    const volume = (Math.abs(to.x - from.x) + 1)
      * (Math.abs(to.y - from.y) + 1)
      * (Math.abs(to.z - from.z) + 1);
    if (volume > 200000) {
      throw new AgentError(CODES.INVALID_ARGS, `Region volume ${volume} exceeds 200000 blocks`);
    }
    region = { from, to };
  }
  if (blocks.length === 0 && coords === null && region === null) {
    throw new AgentError(CODES.INVALID_ARGS, 'mine requires block(s), x/y/z or from/to');
  }
  const rawCount = args.count ?? args.quantity;
  if (
    rawCount !== undefined
    && (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 0 || rawCount > 512)
  ) {
    throw new AgentError(CODES.INVALID_ARGS, 'count must be an integer in 0..512');
  }
  const rawCountMode = args.countMode;
  if (rawCountMode !== undefined && rawCountMode !== 'delta' && rawCountMode !== 'total') {
    throw new AgentError(CODES.INVALID_ARGS, 'countMode must be delta or total');
  }
  let countMode: 'delta' | 'total' = 'delta';
  if (rawCountMode === 'total') countMode = 'total';
  const all = args.all === true || rawCount === 0 || (region !== null && rawCount === undefined);
  let want = 1;
  if (all) {
    want = clampInt(args.max ?? args.limit, 1, 512, 64);
  } else if (typeof rawCount === 'number') {
    want = rawCount;
  }
  if (countMode === 'total' && (blocks.length === 0 || all)) {
    throw new AgentError(CODES.INVALID_ARGS, 'countMode="total" needs block names and a positive count');
  }
  return {
    blocks,
    coords,
    region,
    all,
    want,
    countMode,
    radius: clampInt(args.radius, 2, 128, 32),
    collect: args.collect !== false,
    legitMine: args.legitMine,
    allowPlace: args.allowPlace,
  };
}

export function* regionPositions({ from, to }: MiningRegion): Generator<Vec3, void, undefined> {
  const minX = Math.min(from.x, to.x);
  const maxX = Math.max(from.x, to.x);
  const minY = Math.min(from.y, to.y);
  const maxY = Math.max(from.y, to.y);
  const minZ = Math.min(from.z, to.z);
  const maxZ = Math.max(from.z, to.z);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) yield { x, y, z };
    }
  }
}

export function resumeMining(args: MiningResumeArgs, store: MiningResumeStore): ResumeMiningResult {
  const resumeTaskId = args.resumeTaskId;
  if (!resumeTaskId) return { args, blacklist: new Set<string>() };
  const prev = store.find(resumeTaskId);
  const resumeState = prev?.result?.resumeState
    ?? prev?.error?.details?.resumeState
    ?? prev?.progress?.resumeState;
  if (
    prev?.type !== 'mine'
    || (prev.state !== 'failed' && prev.state !== 'cancelled')
    || typeof resumeState?.remaining !== 'number'
    || !(resumeState.remaining > 0)
  ) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      'resumeTaskId must refer to an unfinished, stopped mining task with remaining work',
    );
  }
  const next: Record<string, unknown> = {
    ...(prev.args ?? {}),
    ...args,
    all: false,
    count: args.count ?? resumeState.remaining,
    countMode: 'delta',
  };
  if (args.blocks && !args.block) delete next['block'];
  return { args: next, blacklist: new Set<string>(resumeState.blacklist ?? []) };
}

export function countHeld(blocks: readonly string[], counts: CountMap | null | undefined): number {
  return blocks.reduce((sum, name) => sum + (counts?.[name] ?? 0), 0);
}

export function collectedItems(
  before: CountMap | null | undefined,
  after: CountMap | null | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(after ?? {})) {
    const delta = (count ?? 0) - (before?.[key] ?? 0);
    if (delta > 0) out[key] = delta;
  }
  return out;
}
