/** Baritone handles movement. Explicit selections use individual client-side
 * digs because #sel cleararea cannot enforce a block filter or a quantity. */
import { AgentError, CODES } from './errors.js';
import { blockKey, collectedItems, countHeld, FALLING_BLOCK, MINING_SKIP_BLOCKS, regionPositions } from './mining.js';
import { evaluateDanger, NAV_REASONS } from './nav-guard.js';
import { sleep } from './util.js';

const offsets = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
const coords = ({ x, y, z }) => ({ x, y, z });
const distance = (p, b) => Math.hypot(p.x - b.x - 0.5, p.y + 1.62 - b.y - 0.5, p.z - b.z - 0.5);
const inReach = (p, b) => distance(p, b) <= 4.4;

function matches(block, spec, config) {
  return block?.name && !block.isAir && !MINING_SKIP_BLOCKS.has(block.name)
    && !config.blocksToAvoidBreaking.includes(block.name)
    && (!spec.blocks.length || spec.blocks.includes(block.name));
}

async function candidates(bridge, spec, config, blacklist, check) {
  const found = [];
  const batch = [];
  const scan = async () => {
    check();
    const res = await bridge.blocksAt({ positions: batch.splice(0) });
    for (const b of res.blocks) {
      if (matches(b, spec, config)) found.push(b);
    }
  };
  for (const p of spec.coords ? [spec.coords] : regionPositions(spec.region)) {
    if (blacklist.has(blockKey(p))) continue;
    batch.push(p);
    if (batch.length === 512) await scan();
    if (found.length >= spec.want * 3 + 64) break;
  }
  if (batch.length) await scan();
  return found;
}

async function safeTarget(bridge, p, target, spec, config) {
  // Never remove the support block of the player standing on it.
  if (target.y === Math.floor(p.y) - 1 && Math.abs(p.x - target.x - 0.5) < 0.85 && Math.abs(p.z - target.z - 0.5) < 0.85) return false;
  const positions = [coords(target), ...offsets.map(([x, y, z]) => ({ x: target.x + x, y: target.y + y, z: target.z + z }))];
  const { blocks: [live, ...near] } = await bridge.blocksAt({ positions });
  if (!matches(live, spec, config) || live.name !== target.name || near.length !== offsets.length) return false;
  if (config.dontMineUnderFallingBlock && FALLING_BLOCK.test(near[0].name)) return false;
  if (config.avoidHazards && near.some((b) => b.name === 'lava' || b.name === 'flowing_lava')) return false;
  if ((spec.legitMine ?? config.legitMine) && !near.some((b) => b.isAir || b.solid === false)) return false;
  return true;
}

// Aim at an empty standing space, never the selected block itself. Otherwise
// pathfinding may break the target before its type and safety can be checked.
async function standingSpace(bridge, target, origin) {
  const points = [];
  for (const [dx, , dz] of offsets.slice(2)) {
    for (const dy of [0, -1, 1]) {
      const base = { x: target.x + dx, y: target.y + dy, z: target.z + dz };
      points.push(base, { ...base, y: base.y + 1 }, { ...base, y: base.y - 1 });
    }
  }
  const { blocks } = await bridge.blocksAt({ positions: points });
  const spaces = [];
  for (let i = 0; i < blocks.length; i += 3) {
    if (blocks[i]?.isAir && blocks[i + 1]?.isAir && blocks[i + 2]?.solid
      && !['magma_block', 'campfire', 'cactus'].includes(blocks[i + 2].name)) spaces.push(blocks[i]);
  }
  return spaces.sort((a, b) => distance(origin, a) - distance(origin, b))[0];
}

export async function mineSelection({ bridge, task, spec, config, guard, blacklist, move, stop }) {
  const check = () => {
    if (task.state !== 'running') throw new AgentError(CODES.CANCELLED, 'Mining cancelled');
    if (Date.now() >= task._deadline) throw new AgentError(CODES.TIMEOUT, 'Mining timed out', { reason: NAV_REASONS.TIMEOUT });
  };
  const player = async () => {
    check();
    const state = await bridge.state();
    check();
    const danger = evaluateDanger(state, guard);
    if (danger) throw new AgentError(CODES.ACTION_FAILED, danger.message, { reason: danger.reason });
    if (!state.inWorld || !state.position) throw new AgentError(CODES.NOT_IN_WORLD, 'Client left the world', { reason: NAV_REASONS.DISCONNECTED });
    task.progress.position = state.position;
    task.progress.health = state.health;
    return state.position;
  };
  const before = (await bridge.inventory()).counts;
  const requested = spec.countMode === 'total' ? Math.max(0, spec.want - countHeld(spec.blocks, before)) : spec.want;
  if (!requested) return { alreadySatisfied: true, mined: 0, remaining: 0, collected: {}, minedBlocks: [] };
  const pool = await candidates(bridge, spec, config, blacklist, check);
  if (!pool.length) throw new AgentError(CODES.ACTION_FAILED, 'No matching loaded blocks in selection', { reason: NAV_REASONS.NO_LOCATIONS });
  const targetsFound = pool.length;
  const want = spec.all ? Math.min(requested, targetsFound) : requested;
  const minedBlocks = [];
  const update = () => {
    const mined = minedBlocks.length;
    const remaining = want - mined;
    const resumeState = { requested: want, mined, remaining, blocks: spec.blocks, blacklist: [...blacklist].slice(-64) };
    Object.assign(task.progress, { requested: want, targetsFound, mined, remaining, resumeState });
  };
  update();
  while (pool.length && minedBlocks.length < want) {
    let p = await player();
    let next = 0, best = distance(p, pool[0]);
    for (let i = 1; i < pool.length; i++) {
      const d = distance(p, pool[i]);
      if (d < best) { next = i; best = d; }
    }
    const [target] = pool.splice(next, 1);
    task.progress.currentTarget = coords(target);
    if (!inReach(p, target)) {
      const space = await standingSpace(bridge, target, p);
      if (space) {
        check();
        try {
          await move(space);
          const end = Math.min(task._deadline, Date.now() + (task.args.perBlockTimeoutMs ?? 8000));
          while (Date.now() < end) {
            p = await player();
            if (inReach(p, target)) break;
            await sleep(250);
          }
        } finally {
          if (task.state === 'running') await stop();
        }
        p = await player();
      }
    }
    if (!inReach(p, target) || !await safeTarget(bridge, p, target, spec, config)) {
      blacklist.add(blockKey(target));
      update();
      continue;
    }
    check();
    task._digging = true;
    let dig;
    try {
      dig = await bridge.interact({
        action: 'dig_block', ...coords(target), expectedBlock: target.name, taskId: task.taskId,
        timeoutMs: Math.min(30000, task._deadline - Date.now()),
      });
    } finally {
      task._digging = false;
    }
    if (task.state !== 'running') return;
    if (dig.broken) minedBlocks.push({ block: dig.blockBefore || target.name, pos: coords(target) });
    else blacklist.add(blockKey(target));
    update();
  }
  if (minedBlocks.length && spec.collect) await sleep(250);
  const after = await bridge.inventory();
  return { ...task.progress, all: spec.all, minedBlocks, collected: collectedItems(before, after.counts) };
}
