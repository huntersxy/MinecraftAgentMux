import Vec3 from 'vec3';

const compare = (a, b) => a.d2 - b.d2 || a.x - b.x || a.y - b.y || a.z - b.z;

// Distance to the closest coordinate of a 16-block section on one axis.
function axisSections(center, radius) {
  const sections = [];
  for (let base = Math.floor((center - radius) / 16) * 16; base <= center + radius; base += 16) {
    const d = Math.max(base - center, center - base - 15, 0);
    sections.push({ base, d2: d * d });
  }
  return sections.sort((a, b) => a.d2 - b.d2);
}

/**
 * Mineflayer's section iterator expands in Manhattan distance and can miss
 * diagonally adjacent chunks even for a target two blocks away. Intersect
 * the search sphere with the loaded 16³ sections and skip unrelated palettes.
 * Only the nearest hits need Vec3 objects, even for a very common block.
 */
function* sections(bot, ids, radius, limit, { exactTotal = false } = {}) {
  const states = bot.registry?.blocksByStateId;
  const fallback = () => {
    const positions = bot.findBlocks({ matching: ids, maxDistance: radius, count: limit + 1 }) || [];
    return { positions: positions.slice(0, limit), total: positions.length };
  };
  if (!bot.world?.getColumn || !states) return fallback();
  const origin = bot.entity.position.floored();
  const wanted = new Set(ids);
  const match = (stateId) => wanted.has(states[stateId]?.id);
  const xs = axisSections(origin.x, radius);
  const ys = axisSections(origin.y, radius);
  const zs = axisSections(origin.z, radius);
  const local = { x: 0, y: 0, z: 0 };
  const hits = [];
  let total = 0;
  const r2 = radius * radius;
  let farthest = r2;
  let loaded = 0, requested = 0;
  for (const x of xs) {
    for (const z of zs) {
      const xz2 = x.d2 + z.d2;
      if (xz2 > (exactTotal ? r2 : farthest)) break;
      requested++;
      const column = bot.world.getColumn(x.base / 16, z.base / 16);
      if (!column) continue;
      loaded++;
      if (!Number.isInteger(column.minY) || !column.sections) return fallback();
      for (const y of ys) {
        if (xz2 + y.d2 > (exactTotal ? r2 : farthest)) break;
        const section = column.sections[(y.base - column.minY) / 16];
        if (!section) continue;
        if (typeof section.get !== 'function') return fallback();
        if (section.palette && !section.palette.some(match)) continue;
        yield;
        for (local.x = 0; local.x < 16; local.x++) {
          const bx = x.base + local.x;
          const dx2 = (bx - origin.x) ** 2;
          for (local.y = 0; local.y < 16; local.y++) {
            const by = y.base + local.y;
            const xy2 = dx2 + (by - origin.y) ** 2;
            const bound = exactTotal ? r2 : farthest;
            if (xy2 + z.d2 > bound) continue;
            const extent = Math.floor(Math.sqrt(bound - xy2));
            const end = Math.min(15, origin.z + extent - z.base);
            for (local.z = Math.max(0, origin.z - extent - z.base); local.z <= end; local.z++) {
              if (!match(section.get(local))) continue;
              total++;
              const bz = z.base + local.z;
              const d2 = xy2 + (bz - origin.z) ** 2;
              if (d2 > farthest) continue;
              hits.push({ x: bx, y: by, z: bz, d2 });
              if (hits.length >= limit * 2) {
                hits.sort(compare);
                hits.length = limit;
                farthest = hits[limit - 1].d2;
              }
            }
          }
        }
      }
    }
  }
  return { total, ...(exactTotal && { coverage: { loaded, requested, complete: loaded === requested } }), positions: hits.sort(compare).slice(0, limit).map(({ x, y, z }) => new Vec3(x, y, z)) };
}

// Synchronous compatibility for local, bounded callers.
export function searchLoadedBlocks(...args) {
  const iterator = sections(...args);
  let step;
  do { step = iterator.next(); } while (!step.done);
  return step.value;
}

// Large surveys must not starve network keepalives when a common material
// appears in many sections. Only use columns the player has already received.
export async function surveyLoadedBlocks(...args) {
  const iterator = sections(...args);
  let deadline = performance.now() + 12;
  while (true) {
    const step = iterator.next();
    if (step.done) return step.value;
    if (performance.now() >= deadline) {
      await new Promise(resolve => setImmediate(resolve));
      deadline = performance.now() + 12;
    }
  }
}
