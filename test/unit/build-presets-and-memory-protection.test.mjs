import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import Vec3 from 'vec3';
import { WorldMemory } from '../../src/legacy/core/world-memory.js';
import { generateBuildPreset, listBuildPresets, validateBlueprint } from '../../src/legacy/core/skills/build-presets.js';
import { StructureBuilder } from '../../src/legacy/core/skills/builder.js';
import { MineflayerNavigator } from '../../src/legacy/backends/mineflayer-nav.js';
import { AgentSkills } from '../../src/legacy/core/skills/shortcuts.js';

function withTempFile(name) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-build-'));
  return { dir, file: path.join(dir, name) };
}

test('parametric build presets generate playable, validated blueprints for house, pen, farm, hub, bridge, and staircase', () => {
  const presets = listBuildPresets();
  assert.ok(presets.length >= 6);

  const house = generateBuildPreset('house', { origin: { x: 10, y: 64, z: 20 }, wall: 'spruce_planks', floor: 'stone_bricks' });
  assert.equal(house.preset, 'starter_shelter');
  assert.equal(house.validation.ok, true, `house validation errors: ${JSON.stringify(house.validation.issues)}`);
  assert.equal(house.validation.warningCount, 0);
  assert.ok(house.stations.some((s) => s.name === 'crafting_table'));
  assert.ok(house.stations.some((s) => s.name === 'furnace'));
  assert.ok(house.stations.some((s) => s.name === 'chest'));
  assert.ok(house.stations.some((s) => s.name.endsWith('_bed')));
  assert.ok(house.bounds.maxY - house.bounds.minY + 1 >= 5, 'house outer height >= 5 for 3-block interior');

  const pen = generateBuildPreset('ranch', { origin: { x: 30, y: 64, z: 20 }, width: 7, depth: 7, facing: 'east' });
  assert.equal(pen.preset, 'animal_pen');
  assert.equal(pen.validation.ok, true, `pen validation errors: ${JSON.stringify(pen.validation.issues)}`);
  const gate = pen.blocks.find((b) => b.name.endsWith('_fence_gate'));
  assert.ok(gate);
  assert.equal(gate.properties.facing, 'east', 'east-wall gate faces east to connect to north-south fences');

  const farm = generateBuildPreset('crop_farm', { origin: { x: 50, y: 63, z: 20 }, radius: 3 });
  assert.equal(farm.validation.ok, true);
  assert.ok(farm.blocks.some((b) => b.name === 'water'));
  assert.ok(farm.blocks.some((b) => b.name === 'farmland'));

  const hub = generateBuildPreset('camp', { origin: { x: 0, y: 64, z: 0 } });
  assert.equal(hub.validation.ok, true);

  const bridge = generateBuildPreset('bridge', { origin: { x: 0, y: 64, z: 0 }, length: 8, direction: 'east' });
  assert.equal(bridge.validation.ok, true);

  const stairs = generateBuildPreset('mine_entrance', { origin: { x: -20, y: 64, z: -20 }, length: 6, direction: 'south' });
  assert.equal(stairs.validation.ok, true);
});

test('validateBlueprint catches unusable beds, blocked chests, misaligned fence gates, and dark/low rooms', () => {
  const broken = [
    // Chest blocked directly above by stone
    { x: 0, y: 1, z: 0, name: 'chest' },
    { x: 0, y: 2, z: 0, name: 'stone' },
    // Bed with ceiling 1 block above and surrounded on all 4 sides
    { x: 5, y: 1, z: 5, name: 'red_bed' },
    { x: 5, y: 2, z: 5, name: 'oak_planks' },
    { x: 6, y: 1, z: 5, name: 'oak_planks' },
    { x: 4, y: 1, z: 5, name: 'oak_planks' },
    { x: 5, y: 1, z: 6, name: 'oak_planks' },
    { x: 5, y: 1, z: 4, name: 'oak_planks' },
    // East-west fence wall with a gate facing east (misaligned!)
    { x: 10, y: 1, z: 0, name: 'oak_fence' },
    { x: 11, y: 1, z: 0, name: 'oak_fence_gate', properties: { facing: 'east' } },
    { x: 12, y: 1, z: 0, name: 'oak_fence' },
  ];
  const res = validateBlueprint(broken);
  assert.equal(res.ok, false);
  const codes = new Set(res.issues.map((i) => i.code));
  assert.ok(codes.has('CHEST_BLOCKED_ABOVE'));
  assert.ok(codes.has('BED_NO_HEADROOM'));
  assert.ok(codes.has('BED_NO_STANDING_SPACE'));
  assert.ok(codes.has('GATE_MISALIGNED'));
});

test('WorldMemory remembers stations & structures, deduplicates workstation placement, and protects house sub-floor from mining', async () => {
  const tmp = withTempFile('world-memory.json');
  try {
    const memory = new WorldMemory(tmp.file);
    const scope = { serverKey: '127.0.0.1:25565', dimension: 'overworld' };

    // 1) Remember a house structure with margin=6
    memory.rememberStructure({
      scope,
      name: 'main_house',
      kind: 'starter_shelter',
      bounds: { minX: 10, maxX: 16, minY: 64, maxY: 68, minZ: 10, maxZ: 16 },
      margin: 6,
      stations: [{ name: 'crafting_table', pos: { x: 15, y: 65, z: 11 } }],
    });

    // Inside house, within 6-block margin, and deep underneath the floor must all be protected!
    assert.equal(memory.isProtectedFromMining({ scope, pos: { x: 13, y: 65, z: 13 } }).protected, true);
    assert.equal(memory.isProtectedFromMining({ scope, pos: { x: 13, y: 55, z: 13 } }).protected, true);
    assert.equal(memory.isProtectedFromMining({ scope, pos: { x: 20, y: 64, z: 13 } }).protected, true);
    // Far outside margin is NOT protected
    assert.equal(memory.isProtectedFromMining({ scope, pos: { x: 40, y: 64, z: 40 } }).protected, false);

    // 2) MineflayerNavigator respects WorldMemory protection zones AND blocks 1x1 vertical shaft digging
    const bot = {
      entity: { position: new Vec3(40.5, 64, 40.5) },
      game: { dimension: 'overworld' },
      loadPlugin: () => {},
      on: () => {},
      blockAt: (p) => ({
        name: p.y < 64 ? 'stone' : 'air',
        boundingBox: p.y < 64 ? 'block' : 'empty',
        position: p,
      }),
    };
    const nav = new MineflayerNavigator({ bot, logger: { info: () => {}, warn: () => {}, debug: () => {} }, config: { host: '127.0.0.1', port: 25565 } });
    nav.worldMemory = memory;
    nav.worldMemoryScope = () => scope;

    assert.equal(nav._isLikelyPlayerStructure(new Vec3(13, 55, 13)), true, 'stone beneath house is protected');
    assert.equal(nav._isLikelyPlayerStructure(new Vec3(40, 62, 40)), false, 'distant stone is mineable');
    assert.equal(nav._isVerticalShaftTarget(new Vec3(40, 63, 40)), true, 'directly beneath bot feet is blocked');
    assert.equal(nav._isVerticalShaftTarget(new Vec3(42, 64, 40)), false, 'horizontal target is allowed');

    // 3) Workstation deduplication: _placeWorkstationNearby reuses remembered crafting_table instead of placing a duplicate
    let interactCalls = 0;
    const mockBackend = {
      state: async () => ({ blockPosition: { x: 18, y: 65, z: 11 }, game: { dimension: 'overworld' } }),
      blocksAt: async ({ positions }) => ({
        blocks: positions.map((p) => ({
          ...p,
          name: p.x === 15 && p.y === 65 && p.z === 11 ? 'crafting_table' : 'air',
          loaded: true,
        })),
      }),
      interact: async () => { interactCalls++; return { placed: true }; },
    };
    const skills = new AgentSkills({
      config: { stateDir: tmp.dir, cacheDir: tmp.dir },
      session: { host: '127.0.0.1', port: 25565 },
      memory,
      _requireCapability: () => mockBackend,
    });
    const reused = await skills._placeWorkstationNearby(mockBackend, 'crafting_table', { reuseRadius: 24 });
    assert.equal(reused.reused, true);
    assert.equal(reused.source, 'memory');
    assert.equal(reused.x, 15);
    assert.equal(interactCalls, 0, 'should NOT place a duplicate crafting_table when one is remembered nearby');
  } finally {
    rmSync(tmp.dir, { recursive: true, force: true });
  }
});

test('StructureBuilder supports presets action and strictValidation rejection', async () => {
  const tmp = withTempFile('builder-mem.json');
  try {
    const memory = new WorldMemory(tmp.file);
    const mockBackend = {
      state: async () => ({ position: { x: 0, y: 64, z: 0 }, game: { dimension: 'overworld', gameMode: 'creative' } }),
      blocksAt: async ({ positions }) => ({
        blocks: positions.map((p) => ({ ...p, name: 'air', isAir: true, solid: false })),
      }),
      inventory: async () => ({ counts: {} }),
    };
    const agent = { memory, events: null, _requireCapability: () => mockBackend };
    const builder = new StructureBuilder({ agent, world: async () => ({ placed: true }) });

    const list = await builder.handle({ action: 'presets' });
    assert.equal(list.ok, true);
    assert.ok(list.presets.some((p) => p.id === 'starter_shelter'));
    assert.ok(list.presets.some((p) => p.id === 'animal_pen'));

    const help = await builder.handle({ action: 'help' });
    assert.equal(help.ok, true);
    assert.equal(help.action, 'help');
    assert.ok(help.actions.some((entry) => entry.action === 'plan'));
    assert.ok(help.actions.some((entry) => entry.action === 'execute'));
    assert.ok(help.actions.some((entry) => entry.action === 'help'));
    assert.ok(help.presets.some((p) => p.id === 'starter_shelter'));
    assert.ok(help.examples.some((example) => example.action === 'execute'));

    const rejected = await builder.handle({
      action: 'execute',
      strictValidation: true,
      blocks: [
        { x: 0, y: 1, z: 0, name: 'chest' },
        { x: 0, y: 2, z: 0, name: 'stone' },
      ],
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.reason, 'BLUEPRINT_VALIDATION_FAILED');
  } finally {
    rmSync(tmp.dir, { recursive: true, force: true });
  }
});
