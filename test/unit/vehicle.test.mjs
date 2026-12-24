import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import { evaluateDanger, isWaterVehicleName } from '../../src/legacy/core/nav-guard.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { validateToolArgs } from '../../src/legacy/tools/registry.js';
import { boatDeploy, boatRecover, inferCraftableBoatCandidates } from '../../src/legacy/core/skills/vehicle.js';

test('evaluateDanger allows riding water vehicles over water while keeping low-oxygen protection', () => {
  assert.equal(isWaterVehicleName('spruce_boat'), true);
  assert.equal(isWaterVehicleName('minecraft:bamboo_raft'), true);
  assert.equal(isWaterVehicleName('oak_chest_boat'), true);
  assert.equal(isWaterVehicleName('minecart'), false);

  const safeInBoat = evaluateDanger(
    { health: 20, oxygen: 20, inWater: true, feetBlock: 'water', vehicle: { id: 7, name: 'spruce_boat' } },
    { avoidWater: true },
  );
  assert.equal(safeInBoat, null);

  const drowningInBoat = evaluateDanger(
    { health: 20, oxygen: 6, inWater: true, feetBlock: 'water', vehicle: { id: 7, name: 'spruce_boat' } },
    { avoidWater: true },
  );
  assert.equal(drowningInBoat?.reason, 'DANGER_DROWNING');
});

test('MineflayerBackend supports mount, dismount, vehicle telemetry and rowing over water', async () => {
  validateToolArgs('mc_interact', { action: 'mount' });
  validateToolArgs('mc_interact', { action: 'dismount' });

  const boat = { id: 42, name: 'oak_boat', type: 'object', position: new Vec3(2, 62, 0), height: 0.56 };
  const held = {};
  const bot = {
    username: 'tester',
    health: 20,
    food: 20,
    oxygenLevel: 20,
    vehicle: null,
    entities: { 42: boat },
    entity: { position: new Vec3(0.5, 62, 0.5), yaw: 0, pitch: 0, onGround: true, isInWater: true, isInLava: false },
    blockAt: () => ({ name: 'water', boundingBox: 'empty' }),
    setControlState: (k, v) => { held[k] = v; },
    lookAt: async () => {},
    waitForTicks: async () => {},
    mount: async (ent) => { bot.vehicle = ent; },
    dismount: async () => { bot.vehicle = null; },
  };

  const mf = new MineflayerBackend({ config: {} });
  mf.bot = bot;
  mf.connected = true;
  mf.inWorld = true;

  const mounted = await mf.interact({ action: 'mount' });
  assert.equal(mounted.ok, true);
  assert.equal(mounted.mounted, true);
  assert.equal(mounted.vehicle.id, 42);
  assert.equal(mf.state().vehicle.name, 'oak_boat');

  // Rowing over water does not abort with DANGER_DROWNING even with default allowWater=false
  const row = await mf.move({ forward: 1, ticks: 4 });
  assert.equal(row.ok, true);
  assert.equal(held.forward, false);

  const dismounted = await mf.interact({ action: 'dismount' });
  assert.equal(dismounted.ok, true);
  assert.equal(dismounted.dismounted, true);
  assert.equal(mf.state().vehicle, null);
});

test('inferCraftableBoatCandidates derives boats/rafts from inventory wood and skips nether stems', () => {
  const candidates = inferCraftableBoatCandidates({
    items: [
      { name: 'crimson_planks', count: 16 },
      { name: 'spruce_planks', count: 6 },
      { name: 'oak_log', count: 3 },
      { name: 'bamboo_planks', count: 5 },
    ],
  });
  assert.deepEqual(candidates, ['oak_boat', 'spruce_boat', 'bamboo_raft']);
});

test('boat_deploy auto-crafts a boat from available planks, places it on open water and mounts it', async () => {
  validateToolArgs('mc_world', { action: 'boat_deploy', autoCraft: true, mount: true });
  validateToolArgs('mc_world', { action: 'boat_recover' });

  const inventoryItems = [{ name: 'spruce_planks', count: 5 }];
  const worldBoats = [];
  let currentVehicle = null;
  let craftedItem = null;

  const backend = {
    state: async () => ({ position: { x: 0.5, y: 63, z: 0.5 }, vehicle: currentVehicle }),
    inventory: async () => ({ items: inventoryItems.map((i) => ({ ...i })) }),
    blocksAt: async ({ positions }) => ({
      blocks: positions.map(({ x, y, z }) => {
        if (x === 2 && y === 62 && z === 0) return { x, y, z, name: 'water', isAir: false };
        if (x === 2 && (y === 63 || y === 64) && z === 0) return { x, y, z, name: 'air', isAir: true };
        return { x, y, z, name: y <= 62 ? 'grass_block' : 'air', isAir: y > 62 };
      }),
    }),
    observe: async () => ({ nearbyEntities: { entities: worldBoats.map((b) => ({ ...b })) } }),
    look: async () => ({ ok: true }),
    interact: async (args) => {
      if (args.action === 'equip') return { ok: true };
      if (args.action === 'use_block') {
        const idx = inventoryItems.findIndex((i) => i.name === 'spruce_boat');
        if (idx >= 0) inventoryItems.splice(idx, 1);
        worldBoats.push({ id: 99, name: 'spruce_boat', position: { x: args.x + 0.5, y: args.y + 0.5, z: args.z + 0.5 } });
        return { ok: true };
      }
      if (args.action === 'mount') {
        currentVehicle = worldBoats.find((b) => b.id === args.entityId) || null;
        return { ok: !!currentVehicle, mounted: !!currentVehicle, vehicle: currentVehicle };
      }
      if (args.action === 'dismount') {
        const prev = currentVehicle;
        currentVehicle = null;
        return { ok: true, dismounted: !!prev, previousVehicle: prev };
      }
      if (args.action === 'attack_entity') {
        const idx = worldBoats.findIndex((b) => b.id === args.entityId);
        if (idx >= 0) worldBoats.splice(idx, 1);
        return { ok: true, entityStillPresent: false };
      }
      return { ok: true };
    },
  };

  const skills = {
    craft: async ({ item }) => {
      craftedItem = item;
      inventoryItems.length = 0;
      inventoryItems.push({ name: item, count: 1 });
      return { ok: true, crafted: 1 };
    },
    inventory: async ({ action }) => {
      if (action === 'pickup') inventoryItems.push({ name: 'spruce_boat', count: 1 });
      return { ok: true };
    },
  };

  const deployed = await boatDeploy({ skills, backend, action: 'boat_deploy' }, {});
  assert.equal(deployed.ok, true);
  assert.equal(deployed.crafted, true);
  assert.equal(craftedItem, 'spruce_boat');
  assert.equal(deployed.deployed, true);
  assert.equal(deployed.mounted, true);
  assert.equal(deployed.vehicle.id, 99);

  const recovered = await boatRecover({ skills, backend, action: 'boat_recover' }, {});
  assert.equal(recovered.ok, true);
  assert.equal(recovered.dismounted, true);
  assert.equal(recovered.broken, true);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.boatsBefore, 0);
  assert.equal(recovered.boatsAfter, 1);
});
