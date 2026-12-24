import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/legacy/config.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import {
  classifyHostile,
  decideEncounterAction,
  evaluateCombatReadiness,
} from '../../src/legacy/core/combat-tactics.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2500, label = 'condition') {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(25);
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

function entityAt(id, name, x, y, z) {
  return { id, name, type: 'mob', position: { x, y, z } };
}

function createAttackAgent({ health = 16, food = 20, items = [], position = { x: 0, y: 64, z: 0 } } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-attack-'));
  const cfg = loadConfig({
    runDir: dir,
    logsDir: path.join(dir, 'logs'),
    stateDir: path.join(dir, 'state'),
    screenshotsDir: path.join(dir, 'shots'),
  });
  const agent = new McAgent({ config: cfg });

  const state = {
    connected: true,
    inWorld: true,
    dead: false,
    username: 'AgentBot',
    position: { ...position },
    blockPosition: { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) },
    health,
    food,
    oxygen: 20,
    game: { dimension: 'minecraft:overworld', gameMode: 'survival' },
    time: { isDay: true },
    weather: { isRaining: false, thunderState: 0 },
    players: ['AgentBot', 'Alex'],
  };

  let inventory = {
    ok: true,
    items: items.map((item) => ({ ...item })),
    armor: [],
    offHand: null,
    counts: Object.fromEntries(items.map((item) => [item.name, item.count])),
    emptySlots: 32,
  };
  let entities = [];
  let foodInterruptsRemaining = 0;
  let heldItem = null;

  const calls = {
    equip: [],
    attacks: [],
    flee: [],
    move: [],
    goto: [],
    stop: [],
    foodUses: [],
    world: [],
    placeBlocks: [],
  };

  const mockBackend = {
    name: 'mineflayer',
    connected: true,
    inWorld: true,
    username: 'AgentBot',
    nav: {
      store: { active: null },
      findHazardNear: () => null,
      findHazardFieldNear: () => null,
      _findReachableHostiles: () => [],
    },
    capabilities: () => ({
      state: true, observe: true, inventory: true, equip: true, interact: true,
      move: true, look: true, goto: true, navAction: true, stop: true,
    }),
    state: async () => {
      const alive = entities.filter((e) => e.id !== undefined);
      return {
        ...state,
        position: { ...state.position },
        blockPosition: { ...state.blockPosition },
        heldItem: heldItem ? { name: heldItem, count: 1 } : null,
        game: { ...state.game },
        time: { ...state.time },
        weather: { ...state.weather },
        entities: alive.length,
      };
    },
    observe: async ({ entityRadius } = {}) => {
      const pos = state.position;
      const list = entities
        .map((entity) => {
          const distance = Math.hypot(
            entity.position.x - pos.x,
            entity.position.y - pos.y,
            entity.position.z - pos.z,
          );
          return { ...entity, position: { ...entity.position }, distance };
        })
        .filter((entity) => entityRadius === undefined || entity.distance <= entityRadius)
        .sort((a, b) => a.distance - b.distance);
      return { state: await mockBackend.state(), nearbyEntities: { entities: list } };
    },
    inventory: async () => ({
      ...inventory,
      items: inventory.items.map((item) => ({ ...item })),
      counts: { ...inventory.counts },
      armor: inventory.armor.map((piece) => ({ ...piece })),
    }),
    blocksAt: async ({ positions }) => ({
      ok: true,
      blocks: (positions || []).map((p) => (
        p.y < 64
          ? { ...p, name: 'stone', isAir: false, solid: true, boundingBox: 'block' }
          : { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' }
      )),
    }),
    equip: async (args) => {
      calls.equip.push({ ...args });
      if (args.item) {
        if (args.destination === 'offhand') inventory.offHand = { name: args.item, count: 1 };
        else heldItem = args.item;
      }
      return { ok: true, ...args };
    },
    interact: async (args) => {
      if (args.action === 'place_block') {
        calls.placeBlocks.push({ ...args });
        return { ok: false, placed: false, error: { reason: 'PLACEMENT_NOT_EXPECTED_IN_REFLEX_TEST' } };
      }
      if (args.action === 'attack_entity') {
        calls.attacks.push({ ...args });
        return { ok: true, attacked: true, entityStillPresent: entities.some((e) => e.id === args.entityId) };
      }
      if (args.action === 'use_item') {
        if (!args.offhand) {
          calls.foodUses.push({ ...args, heldItem });
          if (foodInterruptsRemaining > 0) {
            foodInterruptsRemaining--;
            return { ok: true, used: true, interrupted: true };
          }
          const foodItem = inventory.items.find((item) => item.name === heldItem && item.count > 0);
          if (foodItem) {
            foodItem.count--;
            if (foodItem.count <= 0) {
              inventory.items = inventory.items.filter((item) => item !== foodItem);
            }
            inventory.counts[foodItem.name] = Math.max(0, (inventory.counts[foodItem.name] || 1) - 1);
            state.food = Math.min(20, state.food + 8);
          }
        }
        return { ok: true, used: true };
      }
      return { ok: true };
    },
    look: async () => ({ ok: true }),
    move: async (args) => {
      calls.move.push({ ...args });
      return { ok: true };
    },
    goto: async (args) => {
      calls.goto.push({ ...args });
      return { ok: true, taskId: `goto-${calls.goto.length}`, state: 'completed', result: { arrived: true } };
    },
    navAction: async (args) => {
      if (args.action === 'flee') {
        calls.flee.push({ ...args });
        const taskId = `flee-${calls.flee.length}`;
        const task = { taskId, state: 'running', goal: { kind: 'flee' }, args: { ...args } };
        mockBackend.nav.store.active = task;
        return { ok: true, taskId, state: 'running' };
      }
      return { ok: true, taskId: `nav-${args.action || 'task'}`, state: 'running' };
    },
    stop: async (args = {}) => {
      calls.stop.push({ ...args });
      if (!args.taskId || mockBackend.nav.store.active?.taskId === args.taskId) {
        mockBackend.nav.store.active = null;
      }
      return { ok: true, stopped: true };
    },
  };

  agent.backend = mockBackend;
  agent.session = { host: '127.0.0.1', port: 25565, username: 'AgentBot', mode: 'mineflayer', backend: 'mineflayer' };

  const originalWorld = agent.skills.world.bind(agent.skills);
  agent.skills.world = async (args) => {
    calls.world.push({ ...args });
    return await originalWorld(args);
  };

  return {
    agent,
    mockBackend,
    state,
    calls,
    setEntities: (next) => { entities = next.map((entity) => ({ ...entity, position: { ...entity.position } })); },
    clearEntities: () => { entities = []; },
    setFoodInterrupts: (count) => { foodInterruptsRemaining = count; },
    completeActiveTask: () => { mockBackend.nav.store.active = null; },
    cleanup: () => {
      agent.idle.reflexes.clearDefense('', { silent: true });
      agent.idle._clearDefenseTimer();
      agent.idle.stop();
      agent.companion.disable?.();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('attack response: hit while idle disabled and a normal task runs equips a weapon, strikes, then exits', async () => {
  const ctx = createAttackAgent({
    health: 16,
    food: 20,
    items: [{ name: 'stone_sword', count: 1 }, { name: 'bread', count: 2 }],
  });
  const { agent, mockBackend, calls, setEntities, clearEntities, cleanup } = ctx;
  try {
    await agent.companion.enable({ owner: 'Alex', posture: 'off' });
    assert.equal(agent.idle.config.enabled, false, 'ambient idle stays disabled');
    setEntities([entityAt(101, 'zombie', 2.5, 64, 0)]);
    mockBackend.nav.store.active = {
      taskId: 'normal-task-1', state: 'running', goal: { kind: 'xz' }, args: { goal: 'xz' },
    };

    agent.idle.notifyUnderAttack({
      damage: 4, health: 16,
      attacker: { id: 101, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
    });
    await waitFor(() => calls.attacks.some((a) => a.entityId === 101), 2500, 'counter attack');

    // The mock returns entityStillPresent=true until the test removes it; remove
    // it now so the bounded engagement finishes instead of grinding all hits.
    clearEntities();
    assert.ok(calls.stop.some((s) => s.taskId === 'normal-task-1'), 'ordinary navigation task must be preempted');
    assert.ok(
      calls.equip.some((e) => e.item === 'stone_sword' && e.destination === 'hand'),
      'best carried weapon must be equipped before fighting',
    );
    assert.ok(calls.attacks.some((a) => a.action === 'attack_entity' && a.entityId === 101));
    assert.equal(calls.world.some((w) => w.action === 'combat_engage' && w.entityId === 101), true);

    await waitFor(() => agent.idle.reflexes.isDefenseActive() === false, 4000, 'defense exit after enemy leaves');
    assert.ok(agent.idle._recentActions.some((a) => a.action === 'idle_defense_end'));
  } finally {
    cleanup();
  }
});

test('attack response: a running mc_script loop is cancelled so the deterministic reflex still acts', async () => {
  const ctx = createAttackAgent({
    health: 16,
    food: 20,
    items: [{ name: 'stone_sword', count: 1 }],
  });
  const { agent, calls, setEntities, clearEntities, cleanup } = ctx;
  try {
    const scriptPromise = agent.dispatch('script', {
      code: 'await mc.wait(10000); return { ok: true };',
      timeoutMs: 12000,
      maxCalls: 2,
    });
    const scriptSettled = scriptPromise.then(
      (result) => result,
      (error) => ({ ok: false, error: { code: error?.code || null, message: error?.message || String(error) } }),
    );
    await waitFor(() => agent.idle._busyCount > 0, 1000, 'script considered busy');
    setEntities([entityAt(111, 'zombie', 2.5, 64, 0)]);
    agent.idle.notifyUnderAttack({
      damage: 4, health: 16,
      attacker: { id: 111, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
    });
    await waitFor(() => calls.attacks.some((a) => a.entityId === 111), 3000, 'attack after script preemption');
    clearEntities();
    const scriptResult = await scriptSettled;
    assert.equal(scriptResult.ok, false, 'ordinary script must be interrupted by the emergency reflex');
    assert.equal(scriptResult.error?.code, 'CANCELLED');
    assert.ok(calls.equip.some((e) => e.item === 'stone_sword' && e.destination === 'hand'));
    await waitFor(() => agent.idle.reflexes.isDefenseActive() === false, 4000, 'defense exit after script preemption');
  } finally {
    cleanup();
  }
});

test('attack response: low health with food flees first, then eats/retries in the safe gap despite one interrupted use', async () => {
  const ctx = createAttackAgent({
    health: 6,
    food: 12,
    items: [{ name: 'bread', count: 2 }],
  });
  const { agent, calls, state, setEntities, clearEntities, setFoodInterrupts, cleanup } = ctx;
  try {
    setEntities([entityAt(102, 'zombie', 2.5, 64, 0)]);
    setFoodInterrupts(1);
    agent.idle.notifyUnderAttack({
      damage: 6, health: 6,
      attacker: { id: 102, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
    });
    await waitFor(() => calls.flee.length >= 1, 2000, 'low-health flee');
    const flee = calls.flee[0];
    assert.equal(flee.action, 'flee');
    assert.equal(flee.emergencyEscape, true);
    assert.ok(Number.isFinite(flee.x) && Number.isFinite(flee.z));
    assert.ok(flee.distance >= 14);
    assert.ok(flee.timeoutMs > 0 && flee.timeoutMs <= 15000);

    await sleep(180);
    assert.equal(calls.foodUses.length, 0, 'must not start/continue eating in contact with an attacker');

    // Enemy disappears and the flee task completes. The reflex must resume
    // eating in the safe gap rather than staying stuck in defense/flee.
    clearEntities();
    ctx.completeActiveTask();
    await waitFor(() => calls.foodUses.length >= 1, 3000, 'first eat attempt after disengage');
    await waitFor(() => agent.idle._recentActions.some((a) => a.action === 'auto_eat_retry'), 1500, 'retry decision after interrupted eat');
    // The first use was interrupted (no consumption): reflex must stay armed
    // with a short retry, not mark "no food" and sleep for 15 seconds.
    assert.equal(agent.idle.reflexes._lastEatFailed, false);
    assert.ok(agent.idle.reflexes._eatRetryMs <= 2000);
    assert.equal(agent.idle._activityCooldowns.has('auto_eat'), true);

    agent.idle._activityCooldowns.set('auto_eat', 0);
    await waitFor(() => calls.foodUses.length >= 2, 3000, 'second eat attempt');
    await waitFor(() => state.food >= 20, 2000, 'food restored');
    await waitFor(() => agent.idle._recentActions.some((a) => a.action === 'auto_eat' && a.item === 'bread'), 1500, 'successful eat recorded');
    assert.equal(calls.equip.some((e) => e.item === 'bread'), true);
    assert.equal(agent.idle.reflexes._lastEatFailed, false);

    await waitFor(() => agent.idle.reflexes.isDefenseActive() === false, 4000, 'defense exits after safety');
  } finally {
    cleanup();
  }
});

test('attack response: unarmed/no-food against multiple modded attackers flees repeatedly, survives repeated hits, and exits once clear', async () => {
  const ctx = createAttackAgent({ health: 15, food: 20, items: [] });
  const { agent, calls, setEntities, clearEntities, completeActiveTask, cleanup } = ctx;
  try {
    const fairies = [
      entityAt(201, 'touhou_little_maid:fairy', 2.5, 64, 0),
      entityAt(202, 'touhou_little_maid:fairy', -2, 64, 1),
    ];
    setEntities(fairies);
    agent.idle.notifyUnderAttack({
      damage: 2, health: 15,
      attacker: { id: 201, name: 'touhou_little_maid:fairy', position: { x: 2.5, y: 64, z: 0 } },
    });
    await waitFor(() => calls.flee.length >= 1, 2000, 'first flee from unknown modded hostiles');
    assert.equal(calls.flee[0].action, 'flee');
    assert.equal(calls.flee[0].emergencyEscape, true);
    assert.ok(calls.flee[0].distance >= 14);
    assert.equal(calls.attacks.length, 0, 'unarmed bot must not try to melee swarm');
    assert.equal(calls.move.some((m) => m.durationMs === 350), false, 'no 350ms jitter response');

    // A second hit while the explicit flee task is running must not cancel it.
    const stopsBefore = calls.stop.length;
    const fleesBefore = calls.flee.length;
    agent.idle.notifyUnderAttack({
      damage: 2, health: 13,
      attacker: { id: 201, name: 'touhou_little_maid:fairy', position: { x: 2.5, y: 64, z: 0 } },
    });
    await sleep(80);
    assert.equal(calls.stop.length, stopsBefore, 'repeated hit must not cancel the active escape');
    assert.equal(calls.flee.length, fleesBefore);

    // The first escape finishes while both threats are still nearby: Layer A
    // must launch another sustained escape rather than returning to work.
    completeActiveTask();
    await waitFor(() => calls.flee.length >= 2, 2500, 'second sustained flee');
    assert.ok(calls.flee[1].distance >= 14);
    assert.equal(calls.flee[1].emergencyEscape, true);
    assert.ok(agent.idle.reflexes.isDefenseActive());

    clearEntities();
    completeActiveTask();
    await waitFor(() => agent.idle.reflexes.isDefenseActive() === false, 4000, 'defense exits when threats are gone');
    assert.ok(agent.idle._recentActions.some((a) => a.action === 'idle_defense_end' && a.reason === 'threats_cleared'));

    // Normal ambient behavior resumes once the defense episode has ended.
    await agent.idle.handle({
      preset: 'survival_chill',
      idleDelayMs: 0,
      activities: ['look_around'],
    });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal((await agent.idle.handle({ action: 'status' })).lastAction?.action, 'idle_look_around');
  } finally {
    cleanup();
  }
});

test('attack response: unattributed damage from an unknown modded attacker still triggers retreat', async () => {
  const ctx = createAttackAgent({ health: 16, food: 20, items: [] });
  const { agent, calls, setEntities, cleanup } = ctx;
  try {
    setEntities([
      entityAt(211, 'touhou_little_maid:fairy', 2.5, 64, 0),
      entityAt(212, 'cow', -5, 64, 0),
    ]);
    agent.idle.notifyUnderAttack({ damage: 6, health: 14, attacker: null });
    await waitFor(() => calls.flee.length >= 1, 2000, 'unattributed retreat');
    assert.equal(calls.flee[0].action, 'flee');
    assert.equal(calls.flee[0].emergencyEscape, true);
    assert.ok(Number.isFinite(calls.flee[0].x) && Number.isFinite(calls.flee[0].z));
    assert.equal(calls.attacks.length, 0);
  } finally {
    cleanup();
  }
});

test('attack response: post-death safety lock no longer freezes defense or eating', async () => {
  const ctx = createAttackAgent({
    health: 6,
    food: 12,
    items: [{ name: 'bread', count: 1 }],
  });
  const { agent, calls, state, setEntities, clearEntities, completeActiveTask, cleanup } = ctx;
  try {
    agent.incidents.recordDeath({ position: { x: 0, y: 64, z: 0 } }, { scope: agent.incidents.activeScope });
    agent.idle.reflexes.refreshDeathSafetyLock();
    assert.equal(agent.idle.reflexes.isSafetyLocked(), true);

    setEntities([entityAt(301, 'zombie', 2.5, 64, 0)]);
    agent.idle.notifyUnderAttack({
      damage: 6, health: 6,
      attacker: { id: 301, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
    });
    await waitFor(() => calls.flee.length >= 1, 2000, 'flee during death safety lock');
    assert.equal(calls.flee[0].emergencyEscape, true);
    // The safety lock must remain active (it still blocks ambient chores) while
    // no longer suppressing the under-attack reflex.
    assert.equal(agent.idle.reflexes.isSafetyLocked(), true);

    clearEntities();
    completeActiveTask();
    await waitFor(
      () => calls.foodUses.length >= 1 && state.food >= 20
        && agent.idle._recentActions.some((a) => a.action === 'auto_eat'),
      4000,
      'eat during death safety lock',
    );
    await waitFor(() => agent.idle.reflexes.isDefenseActive() === false, 4000, 'defense exit after lock fight');
  } finally {
    cleanup();
  }
});

test('attack response: recent combat death never fabricates a leaky cover wall; only verified durable shelter is used', async () => {
  const ctx = createAttackAgent({
    health: 20,
    food: 20,
    items: [{ name: 'dirt', count: 32 }, { name: 'cobblestone', count: 8 }],
  });
  const { agent, mockBackend, state, calls, cleanup } = ctx;
  try {
    state.time = { isDay: false };
    agent.incidents.setActiveScope(agent.incidents.activeScope);
    agent.incidents.recordDamage({
      damage: 4, health: 16,
      attacker: { id: 701, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
    }, { scope: agent.incidents.activeScope });
    agent.incidents.recordDeath({ position: { x: 0, y: 64, z: 0 } }, { scope: agent.incidents.activeScope });

    let roofName = 'dirt';
    mockBackend.blocksAt = async ({ positions }) => ({
      ok: true,
      blocks: (positions || []).map((p) => {
        if (p.y < 64) return { ...p, name: 'stone', isAir: false, solid: true, boundingBox: 'block' };
        if (p.x === 1 && p.y === 66 && p.z === 0) {
          return { ...p, name: roofName, isAir: false, solid: true, boundingBox: 'block' };
        }
        return { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' };
      }),
    });

    // Loose dirt is not a verified structural roof. With no genuine covered
    // column (and a recent combat death), the reflex must not place a partial
    // wall around the bot.
    const badRoof = await agent.idle._tryRespawnSafety();
    assert.equal(badRoof, false);
    assert.equal(calls.placeBlocks.length, 0, 'reflex must never fabricate temporary cover');
    assert.equal(calls.goto.length, 0);
    assert.equal(agent.idle._recentActions.some((a) => a.action === 'idle_respawn_cover'), false);

    // A durable existing roof is accepted, and the bot walks there without
    // mutating terrain (no break, no place).
    roofName = 'cobblestone';
    const goodRoof = await agent.idle._tryRespawnSafety();
    assert.equal(goodRoof, true);
    assert.equal(calls.placeBlocks.length, 0);
    assert.equal(calls.goto.length, 1);
    assert.equal(calls.goto[0].allowBreak, false);
    assert.equal(calls.goto[0].allowPlace, false);
    assert.notDeepEqual({ x: calls.goto[0].x, z: calls.goto[0].z }, { x: 0, z: 0 });
  } finally {
    cleanup();
  }
});

test('attack response: a failed melee approach falls back to emergency flee and does not re-chase an unreachable target', async () => {
  const ctx = createAttackAgent({
    health: 16,
    food: 20,
    items: [{ name: 'stone_sword', count: 1 }],
  });
  const { agent, calls, state, setEntities, clearEntities, cleanup } = ctx;
  try {
    setEntities([entityAt(401, 'zombie', 2.5, 64, 0)]);
    const originalWorld = agent.skills.world;
    let combatCalls = 0;
    agent.skills.world = async (args) => {
      if (args.action === 'combat_engage') {
        combatCalls++;
        return { ok: false, hits: 0, fled: false, abortReason: 'TARGET_UNREACHABLE' };
      }
      return await originalWorld(args);
    };
    const st = await agent.backend.state();
    const defended = await agent.idle._trySelfDefense(st, agent.idle._epoch);
    assert.equal(defended, true);
    assert.equal(combatCalls, 1);
    assert.equal(calls.flee.length, 1, 'failed melee must immediately fall back to flee');
    assert.equal(calls.flee[0].emergencyEscape, true);
    assert.equal(agent.idle.reflexes._isTargetUnreachable(401), true);

    // On the next tick the same target is still there, but it is now routed
    // to flee instead of repeating the doomed melee approach forever.
    agent.idle._activityCooldowns.delete('idle_flee');
    clearEntities();
    calls.flee.length = 0;
    // Add target back to verify the unreachable override, then remove after.
    setEntities([entityAt(401, 'zombie', 2.5, 64, 0)]);
    const st2 = await agent.backend.state();
    const defended2 = await agent.idle._trySelfDefense(st2, agent.idle._epoch);
    assert.equal(defended2, true);
    assert.equal(combatCalls, 1, 'must not call combat_engage again for the unreachable target');
    assert.equal(calls.flee.length, 1);
  } finally {
    cleanup();
  }
});

test('attack response: flying targets are engaged on a low pass and evaded when out of reach', async () => {
  const ready = evaluateCombatReadiness({ items: [{ name: 'stone_sword' }], armor: [], offHand: null });
  assert.equal(classifyHostile('vex').aerial, true);
  const lowPhantom = {
    entity: entityAt(501, 'phantom', 4, 66, 0),
    profile: classifyHostile('phantom'),
    distance: Math.hypot(4, 2, 0),
  };
  const lowDecision = decideEncounterAction({
    state: { health: 20, position: { x: 0, y: 64, z: 0 } }, threats: [lowPhantom], readiness: ready,
  });
  assert.equal(lowDecision.action, 'engage');

  const highPhantom = {
    entity: entityAt(502, 'phantom', 4, 72, 0),
    profile: classifyHostile('phantom'),
    distance: Math.hypot(4, 8, 0),
  };
  const highDecision = decideEncounterAction({
    state: { health: 20, position: { x: 0, y: 64, z: 0 } }, threats: [highPhantom], readiness: ready,
  });
  assert.equal(highDecision.action, 'flee');
  assert.equal(highDecision.reason, 'aerial_out_of_reach');

  const ctx = createAttackAgent({ health: 20, food: 20, items: [{ name: 'stone_sword', count: 1 }] });
  const { agent, calls, setEntities, clearEntities, cleanup } = ctx;
  try {
    setEntities([entityAt(503, 'phantom', 4, 66, 0)]);
    const lowRes = await agent.skills.world({ action: 'combat_engage', entityId: 503, maxHits: 1, autoEquip: true });
    assert.equal(lowRes.strategy, 'shield_approach');
    assert.equal(lowRes.hits, 1);
    assert.equal(calls.goto.length, 0, 'low swoop must be struck directly, not chased into the air');
    assert.ok(calls.attacks.some((a) => a.entityId === 503));

    clearEntities();
    calls.attacks.length = 0;
    calls.goto.length = 0;
    setEntities([entityAt(504, 'phantom', 4, 72, 0)]);
    const highRes = await agent.skills.world({ action: 'combat_engage', entityId: 504, maxHits: 1, autoEquip: true });
    assert.equal(highRes.abortReason, 'TARGET_OUT_OF_REACH');
    assert.equal(highRes.hits, 0);
    assert.equal(calls.goto.length, 0);
    assert.equal(calls.attacks.length, 0);
  } finally {
    cleanup();
  }
});
