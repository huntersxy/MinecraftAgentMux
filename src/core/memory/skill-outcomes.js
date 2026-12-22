import { normalizeItemName } from '../smelting-data.js';

function quantity(requested, achieved, ok) {
  return {
    requested, achieved, remaining: Math.max(0, requested - achieved),
    outcome: ok && achieved >= requested ? 'completed' : achieved > 0 ? 'partial' : 'failed',
  };
}

// Read-only and planning actions do not generate trials. Keep verification
// close to the individual result contracts instead of trusting a generic ok.
const measurements = {
  container(args, action) {
    const transfers = { withdraw: 'withdraw', take: 'withdraw', deposit: 'deposit', store: 'deposit' };
    if (!Object.hasOwn(transfers, action) || !args.item || args.items?.length) return;
    const target = normalizeItemName(args.item);
    return { target, strategy: transfers[action],
      verify: (r) => quantity(args.count || 1, (r.withdrawn || r.deposited)?.[target] || 0, r.ok) };
  },

  inventory(args, action) {
    if (action === 'eat') return {
      target: 'food', strategy: 'eat',
      verify: (r) => ({ strategy: r.item, achieved: r.consumed, outcome: r.ok ? 'completed' : 'failed' }),
    };
    if (action === 'drop') return {
      target: normalizeItemName(args.item), strategy: 'drop',
      verify: (r) => quantity(r.requestedCount, r.droppedCount, r.ok),
    };
  },

  smelt(args, action) {
    if (action !== 'collect') return;
    const item = normalizeItemName(args.item || '');
    return { target: item || 'output', strategy: action, verify(r) {
      const achieved = item ? r.collected?.[item] || 0 : Object.values(r.collected || {}).reduce((sum, n) => sum + n, 0);
      return { achieved, outcome: r.ok && achieved > 0 ? 'completed' : 'unverified' };
    } };
  },

  world(args, action) {
    if (action !== 'combat_engage') return;
    return { tool: 'combat', target: args.type || 'entity', strategy: 'engage',
      verify: (r) => ({
        strategy: r.strategy, hits: r.hits, reason: r.abortReason,
        outcome: r.ok && (!args.kill || r.killed) ? 'completed' : r.hits ? 'partial' : 'failed',
      }) };
  },

  build(args, action) {
    if (!['build', 'execute', 'repair'].includes(action)) return;
    return { target: args.preset || 'blueprint', strategy: action === 'repair' ? 'repair' : 'execute',
      verify: (r) => ({
        placed: r.placed, remaining: r.remaining, reason: r.error?.reason || r.failed?.[0]?.reason,
        outcome: r.verified && r.ok ? 'completed' : r.placed ? 'partial' : 'failed',
        scored: !!r.attempted && (!r.moreWork || !!r.failed?.length),
      }) };
  },
};

export function observeSkill(agent, tool, args, run) {
  const learning = agent?.memoryHub?.learning;
  if (!learning) return run();
  const measurement = measurements[tool](args, String(args.action || '').toLowerCase());
  if (!measurement) return run();
  const { target, strategy, verify } = measurement;
  return learning.observe(agent, measurement.tool || tool, target, strategy, run, verify);
}
