import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { McAgent } from '../../src/core/agent.js';

function createIdleTestAgent() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-idle-v2-'));
  const cfg = loadConfig({ runDir: dir });
  const agent = new McAgent({ config: cfg });

  const state = {
    connected: true,
    inWorld: true,
    dead: false,
    username: 'AgentBot',
    position: { x: 10, y: 64, z: 10 },
    blockPosition: { x: 10, y: 64, z: 10 },
    health: 20,
    food: 20,
    oxygen: 20,
    game: { dimension: 'minecraft:overworld', gameMode: 'survival' },
    time: { isDay: true },
    weather: { isRaining: false, thunderState: 0 },
    players: ['AgentBot', 'Alex'],
  };

  let inv = {
    items: [{ name: 'bread', count: 5 }, { name: 'iron_pickaxe', count: 1 }],
    armor: [],
    offHand: null,
    counts: { bread: 5, iron_pickaxe: 1 },
    emptySlots: 20,
  };

  const calls = {
    eat: 0,
    mine: [],
    farm: [],
    goto: [],
    flee: [],
    combat: [],
  };

  const mockBackend = {
    connected: true,
    inWorld: true,
    username: 'AgentBot',
    nav: {
      store: { active: null },
      findHazardNear: () => null,
      findHazardFieldNear: () => null,
    },
    state: async () => ({ ...state }),
    inventory: async () => ({ ...inv }),
    observe: async () => ({ nearbyEntities: { entities: [] } }),
    findBlocks: async ({ blocks }) => ({
      blocks: (blocks || []).slice(0, 1).map((name) => ({ name, x: 12, y: 64, z: 10 })),
    }),
    blocksAt: async ({ positions }) => ({
      blocks: (positions || []).map((p) => ({
        x: p.x, y: p.y, z: p.z,
        name: p.y < 64 ? 'grass_block' : 'air',
        isAir: p.y >= 64,
        solid: p.y < 64,
      })),
    }),
    mine: async (args) => {
      calls.mine.push(args);
      return { ok: true, taskId: `mine-${calls.mine.length}`, state: 'running' };
    },
    goto: async (args) => {
      calls.goto.push(args);
      return { ok: true, taskId: `goto-${calls.goto.length}`, state: 'running' };
    },
    navAction: async (args) => {
      if (args.action === 'farm') {
        calls.farm.push(args);
        return { ok: true, taskId: `farm-${calls.farm.length}`, state: 'running' };
      }
      if (args.action === 'flee') {
        calls.flee.push(args);
        return { ok: true, taskId: `flee-${calls.flee.length}`, state: 'running' };
      }
      return { ok: true, taskId: 'nav-1', state: 'running' };
    },
    look: async () => ({ ok: true }),
    stop: async () => ({ ok: true, stopped: true }),
    equip: async () => ({ ok: true }),
    interact: async () => ({ ok: true }),
  };

  agent.backend = mockBackend;
  agent.session = { host: '127.0.0.1', port: 25565, username: 'AgentBot', mode: 'mineflayer' };
  agent.skills.inventory = async ({ action }) => {
    if (action === 'eat') {
      calls.eat++;
      state.food = 20;
      return { ok: true, item: 'bread', foodAfter: 20 };
    }
    return { ok: true };
  };
  agent.skills.world = async (args) => {
    if (args.action === 'combat_engage') {
      calls.combat.push(args);
      return { ok: true, hits: 1, killed: false, fled: false };
    }
    return { ok: true };
  };

  return {
    agent,
    mockBackend,
    state,
    setInventory: (next) => { inv = next; },
    calls,
    cleanup: () => {
      agent.idle.stop();
      agent.companion.disable?.();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Idle v2 Layer A survival reflexes protect bot even when Layer B ambient idle is disabled', async () => {
  const { agent, mockBackend, state, calls, cleanup } = createIdleTestAgent();
  try {
    assert.equal(agent.idle.summary().enabled, false);
    assert.equal(agent.idle.summary().lifecycleState, 'standby');
    assert.equal(agent.idle.summary().reflexes.enabled, true);

    // 1) Auto-eat reflex fires while ambient idle is OFF
    state.food = 10;
    const ate = await agent.idle.runReflexTick();
    assert.equal(ate, true);
    assert.equal(calls.eat, 1);

    // 2) Hazard escape reflex fires while ambient idle is OFF
    state.food = 20;
    mockBackend.nav.findHazardNear = () => ({ name: 'cactus', pos: { x: 10, y: 64, z: 11 } });
    const escaped = await agent.idle.runReflexTick();
    assert.equal(escaped, true);
    assert.equal(calls.flee.length, 1);
    mockBackend.nav.findHazardNear = () => null;
    agent.idle._idleTaskId = null;

    // 3) Explicitly turning off reflexes transitions lifecycleState to disabled and suppresses Layer A
    const refOff = await agent.dispatch('idle', { action: 'reflexes', reflexes: { enabled: false } });
    assert.equal(refOff.reflexes.enabled, false);
    assert.equal(refOff.lifecycleState, 'disabled');
    state.food = 8;
    const ateAfterOff = await agent.idle.runReflexTick();
    assert.equal(ateAfterOff, false);
    assert.equal(calls.eat, 1);
  } finally {
    cleanup();
  }
});

test('Idle v2 Worker-designed IdlePlan supports plan_context, gather_nearby, tend_farm, and explore', async () => {
  const { agent, calls, cleanup } = createIdleTestAgent();
  try {
    // 1) Inspect progression context & behavior catalog
    const behaviorsRes = await agent.dispatch('idle', { action: 'behaviors' });
    assert.equal(behaviorsRes.ok, true);
    assert.ok(behaviorsRes.behaviors.some((b) => b.id === 'tend_farm'));
    assert.ok(behaviorsRes.behaviors.some((b) => b.id === 'explore'));

    const ctxRes = await agent.dispatch('idle', { action: 'plan_context', reason: 'test' });
    assert.equal(ctxRes.ok, true);
    assert.equal(ctxRes.context.inventory.bestPickaxe, 'iron_pickaxe');
    assert.equal(ctxRes.context.players.online.includes('Alex'), true);

    // 2) Early-game Worker plan: gather_nearby logs/coal
    const early = await agent.dispatch('idle', {
      action: 'set_plan',
      plan: {
        summary: '开荒砍树挖煤',
        anchor: { type: 'current', radius: 20, preferSurface: false },
        activities: [
          { behavior: 'gather_nearby', weight: 4, cooldownMs: 1000, params: { blocks: ['oak_log', 'coal_ore'], maxPerRun: 3 } },
        ],
        replanWhen: { inventoryFreeSlotsLte: 3, maxNoopTicks: 5 },
      },
    });
    assert.equal(early.ok, true);
    assert.equal(early.enabled, true);
    assert.equal(early.plan.source, 'worker');
    assert.equal(early.plan.summary, '开荒砍树挖煤');

    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(calls.mine.length, 1);
    assert.equal(calls.mine[0].count, 3);
    assert.deepEqual(calls.mine[0].blocks, ['oak_log']);

    // 3) Mid-game Worker plan: tend_farm + explore
    agent.idle._idleTaskId = null;
    const mid = await agent.dispatch('idle', {
      action: 'set_plan',
      plan: {
        summary: '维护农田并外出探索',
        anchor: { type: 'current', radius: 24, preferSurface: false },
        activities: [
          { behavior: 'tend_farm', weight: 4, cooldownMs: 60000, params: { radius: 20, replant: true } },
          { behavior: 'explore', weight: 2, cooldownMs: 1000, params: { radius: 32 } },
        ],
      },
    });
    assert.equal(mid.plan.summary, '维护农田并外出探索');
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(calls.farm.length, 1);
    assert.equal(calls.farm[0].action, 'farm');
    assert.equal(calls.farm[0].replant, true);

    // Next tick while tend_farm is on cooldown runs explore
    agent.idle._idleTaskId = null;
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(calls.goto.length, 1);
    assert.equal(agent.idle.summary().lastAction.action, 'idle_explore');
  } finally {
    cleanup();
  }
});

test('Idle v2 replan trigger wakes Worker via CompanionController and default inactivity wakeup is 3 minutes', async () => {
  const { agent, setInventory, cleanup } = createIdleTestAgent();
  try {
    await agent.companion.enable({ owner: 'Alex', posture: 'off' });
    assert.equal(agent.companion.config.inactivityWakeupMs, 3 * 60 * 1000);

    // Submit a Worker plan with inventoryFreeSlotsLte: 4 and a behavior that won't run when bag is nearly full
    await agent.dispatch('idle', {
      action: 'set_plan',
      plan: {
        summary: '采集直到背包快满',
        anchor: { type: 'current', radius: 16, preferSurface: false },
        activities: [
          { behavior: 'gather_nearby', weight: 3, params: { blocks: ['oak_log'], minFreeSlots: 4 } },
        ],
        replanWhen: { inventoryFreeSlotsLte: 4, maxNoopTicks: 20 },
      },
    });

    // Simulate nearly full inventory -> gather_nearby skips, replan trigger fires
    setInventory({
      items: [{ name: 'oak_log', count: 64 }],
      armor: [],
      offHand: null,
      counts: { oak_log: 64 },
      emptySlots: 2,
    });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();

    const wakeRes = agent.companion.listWakeups({ audience: 'worker', unackedOnly: true });
    const workerWakeups = Array.isArray(wakeRes) ? wakeRes : (wakeRes?.wakeups || []);
    const replanWake = workerWakeups.find((w) => w.kind === 'idle_opportunity' && w.data?.reason === 'replan');
    assert.ok(replanWake, 'expected CompanionController to enqueue an idle_opportunity replan wakeup for Worker');
    assert.equal(replanWake.data.replanReason, 'inventory_nearly_full');
  } finally {
    cleanup();
  }
});
