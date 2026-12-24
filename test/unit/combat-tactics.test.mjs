import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { loadConfig } from '../../src/legacy/config.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import {
  classifyHostile,
  computeFleeOrigin,
  decideEncounterAction,
  evaluateCombatReadiness,
  filterReachableHostiles,
  sampleBarrierPositions,
  weaponCooldownMs,
} from '../../src/legacy/core/combat-tactics.js';

test('combat-tactics: mob classification, weapon cooldowns, and readiness scoring', () => {
  assert.equal(classifyHostile('creeper').archetype, 'explosive');
  assert.equal(classifyHostile('skeleton').archetype, 'ranged');
  assert.equal(classifyHostile('phantom').archetype, 'ranged');
  assert.equal(classifyHostile('warden').archetype, 'extreme');
  assert.equal(classifyHostile('enderman').passiveUntilProvoked, true);
  assert.equal(classifyHostile('zombie').archetype, 'melee');
  assert.equal(classifyHostile('cow').hostile, false);

  assert.ok(weaponCooldownMs('iron_axe') > weaponCooldownMs('iron_sword'));
  assert.ok(weaponCooldownMs('iron_sword') > weaponCooldownMs(null));
  assert.ok(weaponCooldownMs('mace') > weaponCooldownMs('diamond_axe'));

  const naked = evaluateCombatReadiness({ items: [], armor: [], offHand: null });
  const geared = evaluateCombatReadiness({
    items: [{ name: 'diamond_sword', count: 1 }, { name: 'cooked_beef', count: 5 }],
    armor: [{ name: 'iron_helmet' }, { name: 'iron_chestplate' }, { name: 'iron_leggings' }, { name: 'iron_boots' }],
    offHand: { name: 'shield', count: 1 },
  });
  assert.ok(geared.readinessScore > naked.readinessScore + 40);
  assert.equal(geared.hasShield, true);
  assert.equal(geared.shieldEquipped, true);
  assert.equal(geared.bestWeapon, 'diamond_sword');
});

test('combat-tactics: 3D barrier filtering blocks cave & wall mobs while keeping open ledge & grass unobstructed', async () => {
  const botPos = { x: 0.5, y: 64, z: 0.5 };
  const entities = [
    { id: 1, name: 'zombie', position: { x: 4.5, y: 64, z: 0.5 }, distance: 4.0 }, // behind stone wall at x=2
    { id: 2, name: 'skeleton', position: { x: 0.5, y: 60, z: 0.5 }, distance: 4.0 }, // in cave below stone floor
    { id: 3, name: 'skeleton', position: { x: 0.5, y: 67.5, z: 2.5 }, distance: 4.0 }, // open ledge above
    { id: 4, name: 'enderman', position: { x: -2.5, y: 64, z: 0.5 }, distance: 3.0 }, // unprovoked enderman
    { id: 5, name: 'zombie', position: { x: -3.5, y: 64, z: 0.5 }, distance: 4.0 }, // open field with short_grass
  ];

  const blockAt = (p) => {
    if (p.x === 2 && p.y >= 64 && p.y <= 66) return { name: 'stone', solid: true }; // wall at x=2
    if (p.y <= 63) return { name: 'stone', solid: true }; // solid ground
    if (p.x === -2 && p.y === 65) return { name: 'short_grass', solid: false }; // passable grass
    return { name: 'air', isAir: true, solid: false };
  };

  assert.ok(sampleBarrierPositions(botPos, entities[0].position).some((p) => p.x === 2));

  const reachable = await filterReachableHostiles(entities, botPos, { blockAt, maxDistance: 10 });
  const ids = reachable.map((r) => r.entity.id);
  assert.deepEqual(ids.sort(), [3, 5], 'wall zombie, cave skeleton, and unprovoked enderman must be filtered out');

  // If enderman IS provoked, it becomes a valid threat
  const withProvoked = await filterReachableHostiles(entities, botPos, { blockAt, maxDistance: 10, provokedIds: new Set([4]) });
  assert.ok(withProvoked.some((r) => r.entity.id === 4));

  const withBlockedWall = await filterReachableHostiles(entities, botPos, { blockAt, maxDistance: 10, includeBlocked: true });
  assert.equal(withBlockedWall.find((r) => r.entity.id === 1)?.blocked, true, 'self-defense may retain a same-height hostile behind a wall');

  const remembered = await filterReachableHostiles([
    { id: 99, name: 'examplemod:thorn_beast', position: { x: 2, y: 64, z: 1 }, distance: 2.2 },
  ], botPos, { blockAt: () => null, maxDistance: 10, knownHostile: (name) => name === 'examplemod:thorn_beast' });
  assert.equal(remembered[0].profile.archetype, 'remembered_hostile');
});

test('combat-tactics: multi-threat flee centroid & tactical decisions (extreme, creeper, swarm, ranged, bodyguard)', () => {
  const botPos = { x: 0, y: 64, z: 0 };
  const ready = evaluateCombatReadiness({
    items: [{ name: 'iron_sword' }],
    armor: [{ name: 'iron_chestplate' }, { name: 'iron_leggings' }],
    offHand: { name: 'shield' },
  });

  // 1) Multi-threat flee centroid pulls toward closer & higher-weight creeper
  const t1 = { entity: { id: 1, name: 'creeper', position: { x: 3, y: 64, z: 0 } }, profile: classifyHostile('creeper'), distance: 3 };
  const t2 = { entity: { id: 2, name: 'zombie', position: { x: -6, y: 64, z: 0 } }, profile: classifyHostile('zombie'), distance: 6 };
  const centroid = computeFleeOrigin(botPos, [t1, t2]);
  assert.ok(centroid.x > 1.5, 'weighted flee origin should lean strongly toward closer creeper');

  // 2) Extreme threat -> mandatory flee even at full health
  const warden = { entity: { id: 9, name: 'warden', position: { x: 8, y: 64, z: 0 } }, profile: classifyHostile('warden'), distance: 8 };
  const dWarden = decideEncounterAction({ state: { health: 20, position: botPos }, threats: [warden], readiness: ready });
  assert.equal(dWarden.action, 'flee');
  assert.equal(dWarden.reason, 'extreme_threat');

  // 3) Close creeper -> flee; mid-range creeper at full HP -> kite_creeper
  const dCreeperClose = decideEncounterAction({ state: { health: 20, position: botPos }, threats: [t1], readiness: ready });
  assert.equal(dCreeperClose.action, 'flee');
  assert.equal(dCreeperClose.reason, 'creeper_proximity');

  const creeperMid = { entity: { id: 3, name: 'creeper', position: { x: 5.5, y: 64, z: 0 } }, profile: classifyHostile('creeper'), distance: 5.5 };
  const dCreeperMid = decideEncounterAction({ state: { health: 20, position: botPos }, threats: [creeperMid], readiness: ready });
  assert.equal(dCreeperMid.action, 'engage');
  assert.equal(dCreeperMid.strategy, 'kite_creeper');

  // 4) Outnumbered swarm (3 close zombies) -> tactical flee
  const swarm = [
    { entity: { id: 11, name: 'zombie', position: { x: 3, y: 64, z: 0 } }, profile: classifyHostile('zombie'), distance: 3 },
    { entity: { id: 12, name: 'zombie', position: { x: 0, y: 64, z: 3 } }, profile: classifyHostile('zombie'), distance: 3 },
    { entity: { id: 13, name: 'zombie', position: { x: -3, y: 64, z: 1 } }, profile: classifyHostile('zombie'), distance: 3.2 },
  ];
  const dSwarm = decideEncounterAction({ state: { health: 20, position: botPos }, threats: swarm, readiness: ready });
  assert.equal(dSwarm.action, 'flee');
  assert.equal(dSwarm.reason, 'outnumbered');

  // 5) Ranged skeleton with shield -> shield_approach + useShield
  const skel = { entity: { id: 14, name: 'skeleton', position: { x: 5, y: 64, z: 0 } }, profile: classifyHostile('skeleton'), distance: 5 };
  const dSkel = decideEncounterAction({ state: { health: 20, position: botPos }, threats: [skel], readiness: ready });
  assert.equal(dSkel.action, 'engage');
  assert.equal(dSkel.strategy, 'shield_approach');
  assert.equal(dSkel.useShield, true);

  const naked = evaluateCombatReadiness({ items: [], armor: [], offHand: null });
  const pillager = { entity: { id: 15, name: 'pillager', position: { x: 6, y: 64, z: 0 } }, profile: classifyHostile('pillager'), distance: 6 };
  const dPillager = decideEncounterAction({ state: { health: 20, position: botPos }, threats: [pillager], readiness: naked });
  assert.equal(dPillager.action, 'flee');
  assert.equal(dPillager.reason, 'undergeared_ranged_threat');

  const phantom = { entity: { id: 17, name: 'phantom', position: { x: 6, y: 68, z: 0 } }, profile: classifyHostile('phantom'), distance: 6 };
  const dPhantom = decideEncounterAction({ state: { health: 20, position: botPos }, threats: [phantom], readiness: naked });
  assert.equal(dPhantom.action, 'flee');
  assert.equal(dPhantom.reason, 'undergeared_ranged_threat');

  const distantPhantom = { entity: { id: 18, name: 'phantom', position: { x: 24, y: 72, z: 0 } }, profile: classifyHostile('phantom'), distance: 24 };
  const dDistantPhantom = decideEncounterAction({ state: { health: 20, position: botPos }, threats: [distantPhantom], readiness: naked });
  assert.equal(dDistantPhantom.action, 'flee', 'an unarmed phantom must trigger retreat before it reaches melee range');
  assert.equal(dDistantPhantom.reason, 'undergeared_ranged_threat');

  const blockedZombie = { entity: { id: 16, name: 'zombie', position: { x: 2, y: 60, z: 0 } }, profile: classifyHostile('zombie'), distance: 4.5, blocked: true };
  const dBlocked = decideEncounterAction({ state: { health: 20, position: botPos }, threats: [blockedZombie], readiness: naked, guardRadius: 8 });
  assert.equal(dBlocked.action, 'flee');
  assert.equal(dBlocked.reason, 'blocked_hostile_nearby');

  // 6) Bodyguard prioritizes mob attacking owner over slightly closer mob near bot
  const ownerPos = { x: 6, y: 64, z: 0 };
  const mobNearBot = { entity: { id: 21, name: 'zombie', position: { x: -4, y: 64, z: 0 } }, profile: classifyHostile('zombie'), distance: 4 };
  const mobNearOwner = { entity: { id: 22, name: 'zombie', position: { x: 6.5, y: 64, z: 0.5 } }, profile: classifyHostile('zombie'), distance: 6.5 };
  const dGuard = decideEncounterAction({
    state: { health: 20, position: botPos },
    threats: [mobNearBot, mobNearOwner],
    readiness: ready,
    mode: 'guard',
    preset: 'bodyguard',
    ownerPos,
  });
  assert.equal(dGuard.action, 'engage');
  assert.equal(dGuard.target.id, 22, 'bodyguard should intercept mob closest to owner');
});

test('combat_engage & idle under_attack: creeper kiting, shield raise, low-health autoFlee, and instant provoked wakeup', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-combat-'));
  const cfg = loadConfig({ runDir: dir, logsDir: path.join(dir, 'logs'), stateDir: path.join(dir, 'state'), screenshotsDir: path.join(dir, 'shots') });
  const agent = new McAgent({ config: cfg });

  let health = 20;
  let entities = [];
  const moveLog = [];
  const interactLog = [];
  const equipLog = [];
  const fleeLog = [];
  let gotoResult = { ok: true, taskId: 'g-1', state: 'completed' };
  let noSword = false;

  const mockBackend = {
    name: 'mineflayer',
    connected: true,
    inWorld: true,
    nav: { store: { active: null } },
    capabilities: () => ({
      state: true, observe: true, interact: true, move: true, look: true, goto: true, stop: true, navAction: true, inventory: true,
    }),
    state: async () => ({
      inWorld: true, dead: false, health, food: 20, username: 'CombatBot',
      position: { x: 0, y: 64, z: 0 }, blockPosition: { x: 0, y: 64, z: 0 },
      heldItem: { name: 'iron_sword' }, game: { gameMode: 'survival', dimension: 'overworld' },
    }),
    observe: async ({ entityRadius } = {}) => ({
      nearbyEntities: {
        entities: entities.filter((entity) => entityRadius === undefined || entity.distance === undefined || entity.distance <= entityRadius),
      },
    }),
    inventory: async () => ({
      ok: true,
      armor: [{ name: 'iron_chestplate' }],
      offHand: null,
      items: noSword
        ? [{ name: 'stone_pickaxe', count: 1 }, { name: 'shield', count: 1 }]
        : [{ name: 'iron_sword', count: 1 }, { name: 'shield', count: 1 }],
      counts: noSword ? { stone_pickaxe: 1, shield: 1 } : { iron_sword: 1, shield: 1 },
      emptySlots: 30,
    }),
    equip: async (a) => { equipLog.push(a); return { ok: true, ...a }; },
    look: async () => ({ ok: true }),
    goto: async () => gotoResult,
    move: async (a) => { moveLog.push(a); return { ok: true }; },
    interact: async (a) => {
      interactLog.push(a);
      return { ok: true, attacked: a.action === 'attack_entity', entityStillPresent: true };
    },
    navAction: async (a) => { fleeLog.push(a); return { ok: true, taskId: 'flee-9' }; },
    blocksAt: async ({ positions }) => ({
      ok: true,
      blocks: positions.map((p) => ({ ...p, name: p.y < 64 ? 'stone' : 'air', isAir: p.y >= 64, solid: p.y < 64 })),
    }),
    stop: async () => ({ ok: true, stopped: true }),
  };

  agent.backend = mockBackend;
  agent.session = { mode: 'mineflayer', backend: 'mineflayer', host: '127.0.0.1', port: 25565, username: 'CombatBot' };

  try {
    // 0) A target at the public 64-block search limit must remain reachable
    // through combat_engage as well.
    entities = [{ id: 99, name: 'chicken', position: { x: 57, y: 64, z: 0 }, distance: 57.5 }];
    const farRes = await agent.skills.world({ action: 'combat_engage', type: 'chicken', radius: 64, maxHits: 1, autoEquip: false });
    assert.equal(farRes.ok, true);
    assert.equal(farRes.target.id, 99);

    // A failed route must stop the engagement before attempting a distant hit.
    gotoResult = { ok: false, state: 'failed', error: { reason: 'NO_PATH', message: 'no safe route' } };
    interactLog.length = 0;
    const blockedRes = await agent.skills.world({ action: 'combat_engage', type: 'chicken', radius: 64, maxHits: 1, autoEquip: false });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.abortReason, 'NO_PATH');
    assert.equal(blockedRes.hits, 0);
    assert.equal(interactLog.some((i) => i.action === 'attack_entity'), false);
    gotoResult = { ok: true, taskId: 'g-1', state: 'completed' };

    // A stone pickaxe is the emergency melee fallback when no sword or axe exists.
    noSword = true;
    health = 20;
    entities = [{ id: 100, name: 'zombie', position: { x: 2.5, y: 64, z: 0 }, distance: 2.5 }];
    equipLog.length = 0;
    const pickaxeRes = await agent.skills.world({ action: 'combat_engage', entityId: 100, maxHits: 1, autoEquip: true });
    assert.equal(pickaxeRes.ok, true);
    assert.equal(pickaxeRes.weapon, 'stone_pickaxe');
    assert.ok(equipLog.some((e) => e.item === 'stone_pickaxe'));
    noSword = false;

    // 1) Creeper kiting + hostile=true auto-targeting
    entities = [{ id: 101, name: 'creeper', position: { x: 2.5, y: 64, z: 0 }, distance: 2.5 }];
    const creeperRes = await agent.skills.world({ action: 'combat_engage', hostile: true, maxHits: 1 });
    assert.equal(creeperRes.ok, true);
    assert.equal(creeperRes.strategy, 'kite_creeper');
    assert.ok(equipLog.some((e) => e.item === 'shield' && e.destination === 'offhand'), 'combat_engage should auto-equip shield to offhand');
    assert.ok(moveLog.some((m) => m.forward === -1), 'creeper kiting must backstep after hitting to reset fuse');

    // 2) Ranged skeleton raises offhand shield before closing distance
    interactLog.length = 0;
    entities = [{ id: 102, name: 'skeleton', position: { x: 6, y: 64, z: 0 }, distance: 6 }];
    const skelRes = await agent.skills.world({ action: 'combat_engage', entityId: 102, maxHits: 1 });
    assert.equal(skelRes.strategy, 'shield_approach');
    assert.equal(skelRes.shieldUsed, true);
    assert.ok(interactLog.some((i) => i.action === 'use_item' && i.offhand === true));

    // 3) Low health triggers autoFlee instead of standing still
    health = 5;
    fleeLog.length = 0;
    const lowRes = await agent.skills.world({ action: 'combat_engage', entityId: 102, dangerHealth: 6, autoFlee: true });
    assert.equal(lowRes.abortReason, 'DANGER_LOW_HEALTH');
    assert.equal(lowRes.fled, true);
    assert.equal(fleeLog.length, 1);

    // 4) Idle notifyUnderAttack marks provoked enderman and immediately wakes idle (preempting casual wander)
    health = 18;
    entities = [{ id: 202, name: 'enderman', position: { x: 3, y: 64, z: 0 }, distance: 3 }];
    await agent.idle.handle({ preset: 'survival_chill', idleDelayMs: 0, autoEquip: false, autoEat: false, activities: ['self_defense', 'wander'] });
    agent.idle._lastBusyAt = 0;
    agent.idle._idleTaskId = 'casual-wander-1';
    mockBackend.nav.store.active = { taskId: 'casual-wander-1', state: 'running' };
    interactLog.length = 0;
    // Unprovoked enderman should NOT be attacked before notifyUnderAttack
    agent.idle._idleTaskId = null;
    mockBackend.nav.store.active = null;
    assert.equal(await agent.idle._trySelfDefense({ position: { x: 0, y: 64, z: 0 }, health: 18 }), false);

    // Once enderman hits the bot, notifyUnderAttack records it as provoked and immediately defends!
    agent.idle.notifyUnderAttack({ damage: 4, health: 14, attacker: { id: 202, name: 'enderman' } });
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(interactLog.some((i) => i.action === 'attack_entity' && i.entityId === 202), 'provoked enderman should be counter-attacked immediately');
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
