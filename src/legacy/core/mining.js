/** Shared mining contract for the protocol navigator and the real client. */
import { AgentError, CODES } from './errors.js';
import { clampInt } from './util.js';
import { normalizeItemName } from './smelting-data.js';

export const MINING_SKIP_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava', 'bedrock', 'barrier',
  'command_block', 'chain_command_block', 'repeating_command_block', 'structure_block', 'jigsaw',
  'end_portal', 'end_portal_frame', 'nether_portal',
]);
export const FALLING_BLOCK = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel|anvil|chipped_anvil|damaged_anvil|\w+_concrete_powder)$/;
export const blockKey = ({ x, y, z }) => `${x},${y},${z}`;

function position(p, label) {
  const pos = {};
  for (const k of ['x', 'y', 'z']) {
    const n = p?.[k];
    if (!Number.isFinite(n) || !Number.isSafeInteger(Math.floor(n)) || Math.abs(n) > 30000000) {
      throw new AgentError(CODES.INVALID_ARGS, `${label} requires finite x,y,z within world bounds`);
    }
    pos[k] = Math.floor(n);
  }
  return pos;
}

export function miningSpec(args) {
  const filter = args.block ?? args.blocks;
  const raw = filter == null ? [] : Array.isArray(filter) ? filter : [filter];
  if (raw.some((v) => typeof v !== 'string')) throw new AgentError(CODES.INVALID_ARGS, 'Expected block names');
  const blocks = [...new Set(raw.flatMap((v) => v.split(/[,\s]+/)).map(normalizeItemName).filter(Boolean))];
  if (((args.block !== undefined || args.blocks !== undefined) && !blocks.length) || blocks.some((n) => !/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(n))) {
    throw new AgentError(CODES.INVALID_ARGS, 'Invalid or empty block filter');
  }
  const coords = ['x', 'y', 'z'].some((k) => args[k] !== undefined) ? position(args, 'Coordinate mining') : null;
  let region = null;
  if (args.from !== undefined || args.to !== undefined || args.region !== undefined) {
    if (coords) throw new AgentError(CODES.INVALID_ARGS, 'Choose a single coordinate or a region');
    const from = position(args.from ?? args.region?.min ?? args.region?.from, 'Region from');
    const to = position(args.to ?? args.region?.max ?? args.region?.to, 'Region to');
    const volume = ['x', 'y', 'z'].reduce((n, key) => n * (Math.abs(to[key] - from[key]) + 1), 1);
    if (volume > 200000) throw new AgentError(CODES.INVALID_ARGS, `Region volume ${volume} exceeds 200000 blocks`);
    region = { from, to };
  }
  if (!blocks.length && !coords && !region) throw new AgentError(CODES.INVALID_ARGS, 'mine requires block(s), x/y/z or from/to');
  const count = args.count ?? args.quantity;
  if (count !== undefined && (!Number.isInteger(count) || count < 0 || count > 512)) {
    throw new AgentError(CODES.INVALID_ARGS, 'count must be an integer in 0..512');
  }
  if (args.countMode !== undefined && !['delta', 'total'].includes(args.countMode)) {
    throw new AgentError(CODES.INVALID_ARGS, 'countMode must be delta or total');
  }
  const all = args.all === true || count === 0 || (!!region && count === undefined);
  const want = all ? clampInt(args.max ?? args.limit, 1, 512, 64) : count ?? 1;
  if (args.countMode === 'total' && (!blocks.length || all)) {
    throw new AgentError(CODES.INVALID_ARGS, 'countMode="total" needs block names and a positive count');
  }
  return {
    blocks, coords, region, all, want, countMode: args.countMode ?? 'delta',
    radius: clampInt(args.radius, 2, 128, 32), collect: args.collect !== false, legitMine: args.legitMine, allowPlace: args.allowPlace,
  };
}

export function* regionPositions({ from, to }) {
  const minX = Math.min(from.x, to.x), maxX = Math.max(from.x, to.x);
  const minY = Math.min(from.y, to.y), maxY = Math.max(from.y, to.y);
  const minZ = Math.min(from.z, to.z), maxZ = Math.max(from.z, to.z);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) yield { x, y, z };
    }
  }
}

export function resumeMining(args, store) {
  if (!args.resumeTaskId) return { args, blacklist: new Set() };
  const prev = store.find(args.resumeTaskId);
  const rs = prev?.result?.resumeState ?? prev?.error?.details?.resumeState ?? prev?.progress?.resumeState;
  if (prev?.type !== 'mine' || !['failed', 'cancelled'].includes(prev.state) || !(rs?.remaining > 0)) {
    throw new AgentError(CODES.INVALID_ARGS, 'resumeTaskId must refer to an unfinished, stopped mining task with remaining work');
  }
  const next = { ...prev.args, ...args, all: false, count: args.count ?? rs.remaining, countMode: 'delta' };
  if (args.blocks && !args.block) delete next.block;
  return { args: next, blacklist: new Set(rs.blacklist || []) };
}

export function countHeld(blocks, counts) {
  return blocks.reduce((sum, name) => sum + (counts?.[name] || 0), 0);
}

export function collectedItems(before, after) {
  const out = {};
  for (const [key, count] of Object.entries(after || {})) {
    const delta = count - (before?.[key] || 0);
    if (delta > 0) out[key] = delta;
  }
  return out;
}
