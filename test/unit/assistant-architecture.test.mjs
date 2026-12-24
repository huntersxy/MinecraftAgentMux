import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

import { WorldMemory } from '../../src/legacy/core/world-memory.js';
import { GoalManager } from '../../src/legacy/core/goal-manager.js';
import { dispatchAssistant } from '../../src/legacy/core/assistant.js';
import { StructureBuilder } from '../../src/legacy/core/skills/builder.js';
import { describeScene } from '../../src/legacy/core/scene-observer.js';

test('world memory persists scoped facts and expires them', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-memory-'));
  try {
    const file = path.join(dir, 'world-memory.json');
    const first = new WorldMemory(file);
    first.remember({
      scope: { serverKey: '127.0.0.1:25565', dimension: 'overworld' },
      key: 'home_entrance', category: 'base', value: { door: 'west' }, pos: { x: 10, y: 64, z: -2 },
    });
    first.remember({ scope: { serverKey: '127.0.0.1:25565', dimension: 'overworld' }, key: 'expired', value: true, ttlMs: 1 });
    const second = new WorldMemory(file);
    const found = second.recall({ scope: { serverKey: '127.0.0.1:25565', dimension: 'overworld' }, category: 'base' });
    assert.equal(found.count, 1);
    assert.equal(found.entries[0].value.door, 'west');
    assert.equal(second.recall({ scope: { serverKey: 'other:25565', dimension: 'overworld' } }).count, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assistant facade maps high-level collection and scene commands', async () => {
  const calls = [];
  const agent = {
    dispatch: async (tool, args) => {
      calls.push({ tool, args });
      return { ok: true, tool, args };
    },
    goals: { handle: async (args) => ({ ok: true, args }) },
    memory: { handle: async (args) => ({ ok: true, args }) },
    _memoryScope: async () => ({ serverKey: 'local', dimension: 'overworld' }),
  };
  const collect = await dispatchAssistant(agent, { command: 'collect', args: { item: 'furnace', count: 1 } });
  assert.equal(collect.delegatedTool, 'obtain');
  assert.equal(calls[0].args.mode, 'execute');
  const observe = await dispatchAssistant(agent, { command: 'observe', args: { radius: 5 } });
  assert.equal(observe.delegatedTool, 'world');
  assert.equal(calls[1].args.action, 'describe_scene');
  const plan = await dispatchAssistant(agent, { command: 'craft', args: { action: 'plan', item: 'torch', count: 24 } });
  assert.equal(plan.delegatedTool, 'craft');
  assert.equal(calls[2].args.mode, 'plan');
  assert.equal(calls[2].args.item, 'torch');
  assert.equal(calls[2].args.count, 24);
  const exec = await dispatchAssistant(agent, { command: 'craft', args: { action: 'execute', item: 'torch', count: 4 } });
  assert.equal(exec.delegatedTool, 'craft');
  assert.equal(calls[3].args.mode, 'execute');
  const buildHelp = await dispatchAssistant(agent, { command: 'build', args: { action: 'help' } });
  assert.equal(buildHelp.delegatedTool, 'build');
  assert.equal(buildHelp.command, 'build');
  assert.equal(calls[4].tool, 'build');
  assert.equal(calls[4].args.action, 'help');
});

test('assistant sends every memory action through the same public dispatch as mc_memory', async () => {
  const calls = [];
  const agent = { dispatch: async (tool, args) => { calls.push({ tool, args }); return { ok: true }; } };
  for (const action of ['deaths', 'search', 'context_pack', 'rag_search', 'stats', 'remember_experience']) {
    const args = { action, query: 'test' };
    const result = await dispatchAssistant(agent, { command: 'memory', args });
    assert.equal(result.result.ok, true);
    assert.deepEqual(calls.at(-1), { tool: 'memory', args });
  }
});

test('goal manager completes a deterministic obtain goal and reloads it', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-goals-'));
  try {
    const events = [];
    const agent = {
      session: { host: '127.0.0.1', port: 25565 },
      backend: { state: async () => ({ game: { dimension: 'overworld' } }) },
      events: { emitEvent: (type, data) => events.push({ type, data }) },
      dispatch: async (tool, args) => ({ ok: true, tool, args, acquiredCount: 1 }),
      queue: { handle: async () => ({ running: false, pending: [] }) },
    };
    const file = path.join(dir, 'goals.json');
    const manager = new GoalManager(agent, file);
    const started = await manager.start({ goal: 'obtain 1 furnace', waitMs: 30 });
    assert.equal(started.ok, true);
    assert.equal(started.state, 'completed');
    assert.ok(events.some((e) => e.type === 'goal_completed'));
    const reloaded = new GoalManager(agent, file);
    assert.equal((await reloaded.handle({ action: 'list' })).goals[0].state, 'completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structure builder plans, places and verifies block state properties', async () => {
  const world = new Map();
  const key = (p) => `${p.x},${p.y},${p.z}`;
  const air = (p) => ({ ...p, name: 'air', isAir: true, solid: false, properties: {} });
  const backend = {
    state: async () => ({ inWorld: true, position: { x: 0.5, y: 64, z: 0.5 }, game: { gameMode: 'survival' } }),
    inventory: async () => ({ counts: { stone: 1, oak_door: 1 }, items: [] }),
    blocksAt: async ({ positions }) => positions.map((p) => world.get(key(p)) || air(p)),
  };
  const agent = { _requireCapability: () => backend, events: { emitEvent() {} } };
  const skills = {
    agent,
    world: async (args) => {
      const item = args.item || 'stone';
      world.set(key(args), { x: args.x, y: args.y, z: args.z, name: item, isAir: false, solid: true, properties: args.facing ? { facing: args.facing } : {} });
      return { ok: true, placed: true };
    },
  };
  const builder = new StructureBuilder(skills);
  const blocks = [
    { x: 0, y: 64, z: 0, name: 'stone' },
    { x: 1, y: 64, z: 0, name: 'oak_door', properties: { facing: 'west' } },
  ];
  const before = await builder.handle({ action: 'plan', blocks });
  assert.equal(before.missing, 2);
  const result = await builder.handle({ action: 'execute', blocks, requireMaterials: true });
  assert.equal(result.ok, true);
  assert.equal(result.verified, true);
  assert.equal((await builder.handle({ action: 'verify', blocks })).complete, true);
});

test('structure builder rejects unsupported fence perimeter before placing', async () => {
  const backend = {
    state: async () => ({ inWorld: true, position: { x: 10.5, y: 64, z: 10.5 }, game: { gameMode: 'survival' } }),
    inventory: async () => ({ counts: { oak_fence: 8 }, items: [] }),
    blocksAt: async ({ positions }) => positions.map((p) => ({ ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty', properties: {} })),
    goto: async () => ({ ok: true }),
  };
  const agent = { _requireCapability: () => backend, events: { emitEvent() {} } };
  const skills = { agent, world: async () => ({ ok: true }) };
  const builder = new StructureBuilder(skills);
  const blocks = [
    { x: 0, y: 64, z: 0, name: 'oak_fence' },
    { x: 1, y: 64, z: 0, name: 'oak_fence' },
    { x: 0, y: 64, z: 1, name: 'oak_fence' },
    { x: 1, y: 64, z: 1, name: 'oak_fence' },
  ];
  const result = await builder.handle({ action: 'execute', blocks, requireMaterials: true });
  assert.equal(result.ok, false);
  assert.equal(result.error.reason, 'BUILD_SUPPORT_MISSING');
});

test('structure builder refuses to start a closed fence around the agent', async () => {
  const backend = {
    state: async () => ({ inWorld: true, position: { x: 1.5, y: 64, z: 1.5 }, game: { gameMode: 'survival' } }),
    inventory: async () => ({ counts: { oak_fence: 8 }, items: [] }),
    blocksAt: async ({ positions }) => positions.map((p) => p.y === 63
      ? { ...p, name: 'grass_block', isAir: false, solid: true, boundingBox: 'block', properties: {} }
      : { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty', properties: {} }),
    goto: async () => ({ ok: false, error: { reason: 'NO_PATH' } }),
  };
  const agent = { _requireCapability: () => backend, events: { emitEvent() {} } };
  const skills = { agent, world: async () => ({ ok: true }) };
  const builder = new StructureBuilder(skills);
  const blocks = [];
  for (const [x, z] of [[0, 0], [1, 0], [2, 0], [0, 1], [2, 1], [0, 2], [1, 2], [2, 2]]) blocks.push({ x, y: 64, z, name: 'oak_fence' });
  const result = await builder.handle({ action: 'execute', blocks, requireMaterials: true });
  assert.equal(result.ok, false);
  assert.equal(result.error.reason, 'BUILD_WOULD_TRAP_AGENT');
});

test('scene observer returns exact properties and hazards from one local pulse', async () => {
  const backend = {
    state: async () => ({ inWorld: true, position: { x: 0.5, y: 64, z: 0.5 }, blockPosition: { x: 0, y: 64, z: 0 }, health: 20, food: 20, yaw: 0, pitch: 0 }),
    blocksAt: async ({ positions }) => positions.map((p) => {
      if (p.x === 1 && p.y === 64 && p.z === 0) return { ...p, name: 'oak_fence_gate', properties: { facing: 'west', open: 'false' }, isAir: false, solid: false };
      if (p.x === 0 && p.y === 64 && p.z === 1) return { ...p, name: 'lava', isAir: false, solid: false };
      return { ...p, name: 'air', isAir: true, solid: false };
    }),
    observe: async () => ({ nearbyEntities: { entities: [{ id: 7, name: 'zombie', type: 'mob', position: { x: 3, y: 64, z: 0 }, distance: 2.5 }] }, inventory: { counts: { cooked_beef: 2 } }, chat: [] }),
  };
  const agent = {
    _requireCapability: () => backend,
    incidents: {
      activeScope: { serverKey: 'local', dimension: 'overworld' },
      activeHazards: () => [
        { sourceName: 'remembered_cactus', position: { x: 1, y: 64, z: 0 }, count: 2, confidence: 0.9 },
        { sourceName: 'stale_cactus', position: { x: 8, y: 64, z: 8 }, count: 1, confidence: 1 },
      ],
      recent: () => ({ hazards: [
        { sourceName: 'remembered_cactus', position: { x: 1, y: 64, z: 0 }, count: 2, confidence: 0.9 },
        { sourceName: 'remembered_skeleton', position: { x: 3, y: 64, z: 3 }, count: 1, confidence: 0.9 },
      ] }),
    },
  };
  const scene = await describeScene(agent, { radius: 2, yDown: 1, yUp: 2 });
  const gate = scene.interactables.find((b) => b.name === 'oak_fence_gate');
  assert.equal(gate.properties.facing, 'west');
  assert.ok(scene.hazards.some((b) => b.name === 'lava'));
  assert.equal(scene.rememberedHazards.length, 1);
  assert.equal(scene.rememberedHazards[0].sourceName, 'remembered_cactus');
  assert.ok(scene.warnings.some((w) => w.code === 'REMEMBERED_HAZARDS_NEARBY'));
  assert.equal(scene.hostileEntities[0].name, 'zombie');
});
