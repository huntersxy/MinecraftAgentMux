import { clampInt, sleep } from './util.js';

const directions = { south: [0, 1], west: [-1, 0], north: [0, -1], east: [1, 0] };

export function tunnelSpec(state, args) {
  const { x, y, z } = state.position;
  const facing = ((Math.round((state.yawDeg || 0) / 90) % 4) + 4) % 4;
  const [dx, dz] = directions[args.direction] || Object.values(directions)[facing];
  const height = clampInt(args.height, 2, 5, 2);
  const width = clampInt(args.width, 1, 5, 1);
  const depth = clampInt(args.depth, 1, 64, 12);
  const corner = (forward, side, up) => ({
    x: Math.floor(x) + dx * forward - dz * side,
    y: Math.floor(y) + up,
    z: Math.floor(z) + dz * forward + dx * side,
  });
  const left = -Math.floor(width / 2);
  return { from: corner(1, left, 0), to: corner(depth, left + width - 1, height - 1),
    all: true, max: Math.min(512, height * width * depth), timeoutMs: args.timeoutMs, waitMs: args.waitMs,
    allowPlace: args.allowPlace, allowBreak: args.allowBreak, collect: args.collect };
}

// Shared crop metadata: seed item and mature block-state age.
const crops = new Map([
  ['wheat', ['wheat_seeds', 7]], ['carrots', ['carrot', 7]], ['potatoes', ['potato', 7]],
  ['beetroots', ['beetroot_seeds', 3]], ['nether_wart', ['nether_wart', 3]],
]);

export async function runFarm(nav, task) {
  const { args } = task;
  const found = await nav.backend.findBlocks({ blocks: [...crops.keys()], radius: args.radius ?? 16, maxCount: 64 });
  const plants = await nav._readBlocksAt(found.blocks || []);
  const mature = (b) => crops.has(b.name) && Number(b.properties?.age ?? b.metadata) >= crops.get(b.name)[1];
  const targets = plants.filter(mature);
  let harvested = 0;
  let replanted = 0;
  for (const { x, y, z } of targets.slice(0, clampInt(args.max, 1, 64, 24))) {
    const pos = { x, y, z };
    const go = await nav._runToGoal(task, { ...pos, kind: 'near', range: 3 }, { timeoutMs: 20000, allowBreak: false, allowPlace: false });
    if (!go.ok) continue;
    const [live, soil] = await nav._readBlocksAt([pos, { x, y: y - 1, z }]);
    if (!live || !mature(live)) continue;
    const dig = await nav._control(task, 'interact', { ...pos, action: 'dig_block', expectedBlock: live.name, taskId: task.taskId });
    if (!dig.broken) continue;
    harvested++;
    task.progress = { harvested, replanted };
    if (args.replant === false || !soil?.solid) continue;
    await sleep(150);
    const item = crops.get(live.name)[0];
    if (!(await nav.backend.inventory()).counts?.[item]) continue;
    await nav._control(task, 'equip', { item, destination: 'hand' });
    const planted = await nav._control(task, 'interact', { ...pos, action: 'place_block', face: 'up' });
    if (planted.placed) replanted++;
  }
  return { ok: true, action: 'farm', harvested, replanted, matureFound: targets.length };
}
