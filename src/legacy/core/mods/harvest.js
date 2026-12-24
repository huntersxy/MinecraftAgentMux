import { blockKey } from '../mining.js';
import { isHazardBlockName, isFallingBlockName, isStructureBlockName, isLiquidBlockName } from '../block-taxonomy.js';
import { sleep } from '../util.js';

const offsets = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];

// Bound the sampled connected component. Explicit selections, access tunnels,
// route carving, isolated blocks and protected areas must never enable a modifier.
export async function prepareHarvest(nav, task, target, spec, player) {
  const remaining = task.progress.remaining;
  if (spec.coords || spec.region || spec.legitMine || nav.config.legitMine || remaining < 2 || task.args.useHelpers === false) return null;
  const rule = nav.backend.serverMods?.harvestHelper(target.name);
  if (!rule || task._helperMisses >= 2) return null;
  const positions = [];
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    for (let y = -2; y <= 12; y++) positions.push({ x: target.x + x, y: target.y + y, z: target.z + z });
  }
  const cells = await nav._readBlocksAt(positions).catch(() => []);
  if (cells.length !== positions.length) return null;
  const map = new Map(cells.map((b) => [blockKey(b), b]));
  const cluster = [];
  const pending = [target];
  const seen = new Set();
  while (pending.length) {
    const cell = pending.pop();
    const key = blockKey(cell);
    if (seen.has(key)) continue;
    seen.add(key);
    const b = map.get(key);
    if (!b || !b.name || b.loaded === false || b.known === false || b.missing || b.unknown ||
        isLiquidBlockName(b) || isHazardBlockName(b) || isStructureBlockName(b) || isFallingBlockName(b)) return null;
    if (b.name !== target.name) continue;
    if (nav._protected(b)) return { blocked: 'PROTECTED_BLOCK' };
    if (nav.findHazardNear?.(b) || (b.y < Math.floor(player.y) &&
      Math.abs(player.x - b.x - 0.5) < 0.8 && Math.abs(player.z - b.z - 0.5) < 0.8)) return null;
    cluster.push({ x: b.x, y: b.y, z: b.z });
    for (const [dx, dy, dz] of offsets) pending.push({ x: b.x + dx, y: b.y + dy, z: b.z + dz });
  }
  if (cluster.length < 2 || cluster.length > 64) return null;
  if (rule.needsCanopy && !cells.some((b) => b.y >= target.y && /leaves/.test(b.name))) return null;
  const learning = nav.backend.taskLearning;
  const scope = nav.backend._worldMemoryScope?.();
  const decision = learning && scope && task.args.useHelpers === undefined
    ? learning.choose(scope, 'harvest', target.name, [rule.id, 'manual']) : null;
  if (decision?.selected === 'manual') {
    task.progress.helperDecision = decision;
    return null;
  }
  return { rule, others: cluster.slice(1), canActivate: rule.trusted && rule.trigger === 'sneak'
    && cluster.length <= remaining && typeof nav.backend.digWithStance === 'function' };
}

// Do not infer a multi-break from a successful click. Re-read the exact cells
// that contained the requested material and count only loaded, confirmed air.
export async function verifyHarvest(nav, task, harvest, target, result) {
  if (!harvest || result?.ok === false || !result?.broken) return result;
  const { rule, others } = harvest;
  await sleep(120);
  await nav._checkpoint(task);
  const cells = await nav._readBlocksAt(others).catch(() => []);
  const cleared = new Set(cells.filter((b) => b.isAir === true && b.loaded !== false &&
    b.known !== false && !b.unknown && !b.missing).map(blockKey));
  const extra = others.filter((pos) => cleared.has(blockKey(pos)));
  if (harvest.activated && cells.length === others.length && cells.every(b => b.loaded !== false && b.known !== false && !b.missing && !b.unknown)) {
    const scope = nav.backend._worldMemoryScope?.();
    if (scope) nav.backend.taskLearning?.begin(scope, 'harvest', target.name, rule.id,
      { taskId: task.taskId, backend: nav.backend.name }).finish(extra.length ? 'completed' : 'failed',
      { achieved: extra.length, reason: extra.length ? undefined : 'NO_EXTRA_BREAK' });
  }
  task._helperMisses = extra.length ? 0 : (task._helperMisses || 0) + 1;
  const previous = task.progress.helper;
  const helper = {
    id: rule.id, source: rule.source, trigger: rule.trigger, activated: !!harvest.activated,
    observedExtra: (previous?.observedExtra || 0) + extra.length,
    attempts: (previous?.attempts || 0) + 1,
    fallback: task._helperMisses >= 2,
  };
  task.progress = { ...task.progress, helper };
  return { ...result, verifiedExtra: extra.map((pos) => ({ block: target.name, pos })) };
}
