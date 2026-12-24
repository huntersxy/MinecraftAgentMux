import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentSkills } from '../../src/legacy/core/skills/shortcuts.js';
import { WORLD_ACTIONS } from '../../src/legacy/core/skills/world.js';
import { findTool } from '../../src/legacy/tools/registry.js';

function fixture(t, backend) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-skills-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const agent = {
    backend,
    config: { stateDir },
    session: { host: 'first.test', port: 25565 },
    _requireCapability(capability) {
      assert.equal(capability, 'state');
      return this.backend;
    },
  };
  agent.skills = new AgentSkills(agent);
  return agent;
}

test('container inspection supplies both planners without counting player slots or reopening the chest', async (t) => {
  const chest = { x: 1, y: 64, z: 0, name: 'chest' };
  const position = { x: 0, y: 64, z: 0 };
  let opens = 0;
  const { skills } = fixture(t, {
    state: async () => ({ position, health: 20 }),
    inventory: async () => ({ items: [], counts: {} }),
    recipes: async () => ({ crafting: [], smelting: [] }),
    findBlocks: async ({ blocks }) => ({ blocks: blocks.includes('chest') ? [chest] : [] }),
    closeContainer: async () => {},
    interact: async () => { opens++; return { block: 'chest' }; },
    container: async () => ({ open: true, slots: [
      { index: 0, item: { name: 'torch', count: 3 } },
      { index: 27, isPlayerSlot: true, item: { name: 'torch', count: 5 } },
    ] }),
  });
  const inspected = await skills.container({ action: 'inspect' });
  assert.equal(inspected.inspectedCount, 1);
  const request = { item: 'torch', count: 2, inspectChests: true };
  const craft = await skills.craft(request);
  assert.equal(craft.containers.readyTotalCount, 3);
  assert.equal(craft.recommendedOption, 'take_ready');
  const obtain = await skills.obtain(request);
  assert.equal(obtain.feasible, true);
  assert.deepEqual(obtain.steps.map(({ tool, args }) => [tool, args.action, args.count]), [['container', 'withdraw', 2]]);
  assert.equal(opens, 1);
});

test('one facade follows backend changes and keeps waypoint lookups scoped to the active save', async (t) => {
  const backend = (id) => ({
    worldIdentity: { id },
    state: async () => ({ blockPosition: { x: 4, y: 65, z: -2 } }),
    inventory: async () => ({ items: [], source: id }),
  });
  const agent = fixture(t, backend('a'));
  const { skills } = agent;
  assert.equal((await skills.inventory()).source, 'a');
  await skills.waypoint({ action: 'save', name: 'base' });
  agent.backend = backend('b');
  assert.equal((await skills.inventory()).source, 'b');
  for (const action of ['get', 'goto']) {
    await assert.rejects(skills.waypoint({ action, name: 'base' }), (err) => {
      assert.equal(err.details.reason, 'WAYPOINT_WORLD_MISMATCH');
      assert.equal(err.details.waypoint.worldId, 'a');
      assert.equal(err.details.activeWorldId, 'b');
      return true;
    });
  }
  agent.session.host = 'second.test';
  assert.equal((await skills.waypoint()).count, 0);
  assert.equal(skills.builder.skills, skills);
  assert.ok((await skills.build({ action: 'presets' })).presets.length);
});

test('world dispatch matches the public actions and rejects inherited property names', async (t) => {
  assert.deepEqual(Object.keys(WORLD_ACTIONS).sort(), [...findTool('world').inputSchema.action.options].sort());
  const { skills } = fixture(t, { blocksAt: async () => ({ blocks: [] }) });
  const result = await skills.world({ action: 'INSPECT_ENTRANCE', x: 1, y: 62, z: -7 });
  assert.equal(result.action, 'inspect_entrance');
  assert.equal(result.reason, 'ENTRANCE_BLOCK_DATA_MISSING');
  await assert.rejects(skills.world({ action: 'constructor' }), { code: 'INVALID_ARGS' });
  await assert.rejects(skills.world({ action: 'raycast' }), { code: 'UNSUPPORTED_BY_MODE' });
});

test('combat reuses the current inventory and entity search handlers on the same facade', async (t) => {
  const { skills } = fixture(t, {
    state: async () => ({ health: 20 }),
    observe: async () => ({ nearbyEntities: { entities: [] } }),
  });
  const calls = [];
  const world = skills.world.bind(skills);
  skills.inventory = async ({ action, item }) => {
    calls.push([action, item]);
    return { item: 'iron_sword' };
  };
  skills.world = async ({ action, type }) => {
    calls.push([action, type]);
    return { entities: [] };
  };
  const result = await world({ action: 'combat_engage', type: 'zombie', useShield: false });
  assert.equal(result.abortReason, 'TARGET_NOT_FOUND');
  assert.deepEqual(calls, [['equip', 'best_sword'], ['find_entities', 'zombie']]);
});
