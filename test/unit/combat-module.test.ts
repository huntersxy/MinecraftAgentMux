import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClockPort } from '../../src/ports/platform.ts';
import type { ActionContext } from '../../src/ports/session.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import type { DamageClassifierPort } from '../../src/modules/memory/index.ts';
import {
  AERIAL_MELEE_RANGE,
  DANGER_HEALTH,
  assessDamage,
  classifyHostile,
  combatEngage,
  computeFleeOrigin,
  createCombatService,
  decideEncounterAction,
  defaultCombatDamage,
  defaultCombatKnowledge,
  evaluateCombatReadiness,
  filterReachableHostiles,
  isPlayerSource,
  isSolidBarrierBlock,
  sampleBarrierPositions,
  unsafeHealth,
  weaponCooldownMs,
} from '../../src/modules/combat/index.ts';
import type {
  BarrierPosition,
  CombatAttackOutcome,
  CombatAttackPort,
  CombatAttackRequest,
  CombatBackendPort,
  CombatBlocksQuery,
  CombatBlocksResult,
  CombatEntityListResult,
  CombatEntityRecord,
  CombatEntitySearchQuery,
  CombatEntitySearchResult,
  CombatEquipRequest,
  CombatEquipResponse,
  CombatFleeRequest,
  CombatGotoRequest,
  CombatGotoResult,
  CombatInventoryPort,
  CombatLookRequest,
  CombatMoveRequest,
  CombatNavigationPort,
  CombatObserveQuery,
  CombatObserveResult,
  CombatPosition,
  CombatServiceDeps,
  CombatStateView,
  CombatStopRequest,
  EngageDecision,
  EncounterDecision,
  EncounterDecisionInput,
  FleeDecision,
  HostileProfile,
  TacticalThreat,
} from '../../src/modules/combat/index.ts';

interface TestPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface TestEntity {
  readonly id: number;
  readonly name: string;
  readonly position: TestPosition;
  readonly distance: number;
}

function testEntity(id: number, name: string, position: TestPosition, distance: number): TestEntity {
  return { id, name, position, distance };
}

function threatOf(entity: TestEntity, profile: HostileProfile = classifyHostile(entity.name)): TacticalThreat<TestEntity> {
  return { entity, profile, distance: entity.distance };
}

function decide(input: EncounterDecisionInput<TestEntity>): EncounterDecision<TestEntity> {
  return decideEncounterAction<TestEntity>(input);
}

function expectFlee(decision: EncounterDecision<TestEntity>): FleeDecision<TestEntity> {
  if (decision.action !== 'flee') throw new Error(`expected flee but got ${decision.action}`);
  return decision;
}

function expectEngage(decision: EncounterDecision<TestEntity>): EngageDecision<TestEntity> {
  if (decision.action !== 'engage') throw new Error(`expected engage but got ${decision.action}`);
  return decision;
}

function expectNone(decision: EncounterDecision<TestEntity>): void {
  if (decision.action !== 'none') throw new Error(`expected none but got ${decision.action}`);
}

void test('combat tactics: classification, cooldowns and readiness keep legacy profiles', () => {
  assert.equal(classifyHostile('creeper').archetype, 'explosive');
  assert.equal(classifyHostile('skeleton').archetype, 'ranged');
  assert.equal(classifyHostile('phantom').archetype, 'ranged');
  assert.equal(classifyHostile('phantom').fleeDistance, 32);
  assert.equal(classifyHostile('warden').archetype, 'extreme');
  assert.equal(classifyHostile('enderman').passiveUntilProvoked, true);
  assert.equal(classifyHostile('enderman').archetype, 'provokable');
  assert.equal(classifyHostile('zombie').archetype, 'melee');
  assert.equal(classifyHostile('vindicator').archetype, 'heavy_melee');
  assert.equal(classifyHostile('vex').archetype, 'melee');
  assert.equal(classifyHostile('vex').aerial, true);
  assert.equal(classifyHostile('vex').fleeDistance, 32);
  assert.equal(classifyHostile('cow').hostile, false);
  assert.equal(classifyHostile('wolf').hostile, false);
  assert.equal(classifyHostile('wolf').passiveUntilProvoked, true);
  assert.equal(classifyHostile('minecraft:ZOMBIE').name, 'zombie');
  assert.equal(classifyHostile('').baseThreat, 0);
  assert.equal(classifyHostile(null).hostile, false);

  assert.ok(weaponCooldownMs('iron_axe') > weaponCooldownMs('iron_sword'));
  assert.ok(weaponCooldownMs('iron_sword') > weaponCooldownMs(null));
  assert.ok(weaponCooldownMs('mace') > weaponCooldownMs('diamond_axe'));
  assert.equal(weaponCooldownMs('iron_sword'), 640);
  assert.equal(weaponCooldownMs('diamond_pickaxe'), 850);
  assert.equal(weaponCooldownMs('trident'), 910);
  assert.equal(weaponCooldownMs('diamond_hoe'), 480);
  assert.equal(weaponCooldownMs('stick'), 380);

  const naked = evaluateCombatReadiness({ items: [], armor: [], offHand: null });
  const noInventory = evaluateCombatReadiness(null);
  assert.equal(naked.readinessScore, 0);
  assert.equal(noInventory.readinessScore, 30);
  const geared = evaluateCombatReadiness({
    items: [{ name: 'diamond_sword', count: 1 }, { name: 'cooked_beef', count: 5 }],
    armor: [
      { name: 'iron_helmet' },
      { name: 'iron_chestplate' },
      { name: 'iron_leggings' },
      { name: 'iron_boots' },
    ],
    offHand: { name: 'shield', count: 1 },
  });
  assert.ok(geared.readinessScore > naked.readinessScore + 40);
  assert.equal(geared.hasShield, true);
  assert.equal(geared.shieldEquipped, true);
  assert.equal(geared.bestWeapon, 'diamond_sword');
  assert.equal(geared.hasFood, true);
  const shieldInBag = evaluateCombatReadiness({
    items: [{ name: 'iron_sword' }, { name: 'shield' }],
    armor: [],
    offHand: null,
  });
  assert.equal(shieldInBag.hasShield, true);
  assert.equal(shieldInBag.shieldEquipped, false);
});

void test('combat tactics: 3D barrier filtering blocks walls and floors while keeping open paths and passable blocks', async () => {
  const botPos: TestPosition = { x: 0.5, y: 64, z: 0.5 };
  const wallZombie = testEntity(1, 'zombie', { x: 4.5, y: 64, z: 0.5 }, 4.0);
  const caveSkeleton = testEntity(2, 'skeleton', { x: 0.5, y: 60, z: 0.5 }, 4.0);
  const ledgeSkeleton = testEntity(3, 'skeleton', { x: 0.5, y: 67.5, z: 2.5 }, 4.0);
  const unprovokedEnderman = testEntity(4, 'enderman', { x: -2.5, y: 64, z: 0.5 }, 3.0);
  const openZombie = testEntity(5, 'zombie', { x: -3.5, y: 64, z: 0.5 }, 4.0);
  const entities: TestEntity[] = [wallZombie, caveSkeleton, ledgeSkeleton, unprovokedEnderman, openZombie];

  const blockAt = (probe: BarrierPosition): unknown => {
    if (probe.x === 2 && probe.y >= 64 && probe.y <= 66) return { name: 'stone', solid: true };
    if (probe.y <= 63) return { name: 'stone', solid: true };
    if (probe.x === -2 && probe.y === 65) return { name: 'short_grass', solid: false };
    return { name: 'air', isAir: true, solid: false };
  };

  assert.ok(sampleBarrierPositions(botPos, wallZombie.position).some((probe) => probe.x === 2));
  assert.equal(isSolidBarrierBlock({ name: 'stone', solid: true, boundingBox: 'block' }), true);
  assert.equal(isSolidBarrierBlock({ name: 'short_grass', solid: true }), false);
  assert.equal(isSolidBarrierBlock({ name: 'air', isAir: true }), false);
  assert.equal(isSolidBarrierBlock({ name: 'glass_pane', solid: true }), false);
  assert.equal(isSolidBarrierBlock({ name: 'stone', solid: false }), false);
  assert.equal(isSolidBarrierBlock(null), false);

  const reachable = await filterReachableHostiles(entities, botPos, { blockAt, maxDistance: 10 });
  const ids = reachable.map((entry) => entry.entity.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [3, 5]);

  const withProvoked = await filterReachableHostiles(entities, botPos, {
    blockAt,
    maxDistance: 10,
    provokedIds: new Set<unknown>([4]),
  });
  assert.ok(withProvoked.some((entry) => entry.entity.id === 4));

  const withBlockedWall = await filterReachableHostiles(entities, botPos, {
    blockAt,
    maxDistance: 10,
    includeBlocked: true,
  });
  assert.equal(withBlockedWall.find((entry) => entry.entity.id === 1)?.blocked, true);
  assert.equal(withBlockedWall.find((entry) => entry.entity.id === 2), undefined);

  const remembered = await filterReachableHostiles(
    [testEntity(99, 'examplemod:thorn_beast', { x: 2, y: 64, z: 1 }, 2.2)],
    botPos,
    {
      blockAt: () => null,
      maxDistance: 10,
      knownHostile: (name: unknown): boolean => name === 'examplemod:thorn_beast',
    },
  );
  const firstRemembered = remembered[0];
  assert.ok(firstRemembered);
  assert.equal(firstRemembered.profile.archetype, 'remembered_hostile');
  assert.equal(firstRemembered.remembered, true);

  const asyncReachable = await filterReachableHostiles(entities, botPos, {
    blocksAt: (query): Promise<{ readonly blocks: readonly unknown[] }> =>
      Promise.resolve({ blocks: query.positions.map((probe) => blockAt(probe)) }),
    maxDistance: 10,
  });
  assert.deepEqual(
    asyncReachable.map((entry) => entry.entity.id).sort((a, b) => a - b),
    [3, 5],
  );

  const failedBlocks = await filterReachableHostiles([openZombie], botPos, {
    blocksAt: (): Promise<unknown> => Promise.reject(new Error('unloaded')),
    maxDistance: 10,
  });
  const firstFailed = failedBlocks[0];
  assert.ok(firstFailed);
  assert.equal(firstFailed.entity.id, 5);
  assert.equal(firstFailed.blocked, false);
});

void test('combat tactics: flee centroid and encounter decisions cover threats, health, gear, guard and flying targets', () => {
  const botPos: TestPosition = { x: 0, y: 64, z: 0 };
  const ready = evaluateCombatReadiness({
    items: [{ name: 'iron_sword' }],
    armor: [{ name: 'iron_chestplate' }, { name: 'iron_leggings' }],
    offHand: { name: 'shield' },
  });
  const naked = evaluateCombatReadiness({ items: [], armor: [], offHand: null });
  const armed = evaluateCombatReadiness({ items: [{ name: 'stone_sword' }], armor: [], offHand: null });

  assert.equal(decide({}).action, 'none');
  assert.equal(computeFleeOrigin(null, []), null);
  const parkedOrigin = computeFleeOrigin(botPos, []);
  assert.ok(parkedOrigin);
  assert.deepEqual(parkedOrigin, { x: 0, y: 64, z: 0, threatCount: 0 });
  const emptyThreatOrigin = computeFleeOrigin(botPos, [{ distance: 3 }]);
  assert.ok(emptyThreatOrigin);
  assert.deepEqual(emptyThreatOrigin, { x: 0, y: 64, z: 0, threatCount: 1 });

  const nearCreeper = testEntity(1, 'creeper', { x: 3, y: 64, z: 0 }, 3);
  const farZombie = testEntity(2, 'zombie', { x: -6, y: 64, z: 0 }, 6);
  const centroid = computeFleeOrigin(botPos, [threatOf(nearCreeper), threatOf(farZombie)]);
  assert.ok(centroid);
  assert.ok(centroid.x > 1.5);
  assert.equal(centroid.threatCount, 2);

  const warden = testEntity(9, 'warden', { x: 8, y: 64, z: 0 }, 8);
  const wardenDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(warden)],
    readiness: ready,
  }));
  assert.equal(wardenDecision.reason, 'extreme_threat');
  assert.equal(wardenDecision.primaryThreat.entity.id, 9);
  assert.ok(wardenDecision.fleeOrigin);

  const closeCreeperDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(nearCreeper)],
    readiness: ready,
  }));
  assert.equal(closeCreeperDecision.reason, 'creeper_proximity');

  const midCreeper = testEntity(3, 'creeper', { x: 5.5, y: 64, z: 0 }, 5.5);
  const midCreeperDecision = expectEngage(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(midCreeper)],
    readiness: ready,
  }));
  assert.equal(midCreeperDecision.strategy, 'kite_creeper');
  assert.equal(midCreeperDecision.useShield, true);
  assert.equal(midCreeperDecision.cooldownMs, 640);
  assert.equal(midCreeperDecision.readiness, ready);

  const swarm = [
    threatOf(testEntity(11, 'zombie', { x: 3, y: 64, z: 0 }, 3)),
    threatOf(testEntity(12, 'zombie', { x: 0, y: 64, z: 3 }, 3)),
    threatOf(testEntity(13, 'zombie', { x: -3, y: 64, z: 1 }, 3.2)),
  ];
  const swarmDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: swarm,
    readiness: ready,
  }));
  assert.equal(swarmDecision.reason, 'outnumbered');

  const skeleton = testEntity(14, 'skeleton', { x: 5, y: 64, z: 0 }, 5);
  const skeletonDecision = expectEngage(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(skeleton)],
    readiness: ready,
  }));
  assert.equal(skeletonDecision.strategy, 'shield_approach');
  assert.equal(skeletonDecision.useShield, true);

  const pillager = testEntity(15, 'pillager', { x: 6, y: 64, z: 0 }, 6);
  const pillagerDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(pillager)],
    readiness: naked,
  }));
  assert.equal(pillagerDecision.reason, 'undergeared_ranged_threat');

  const lowPhantom = testEntity(17, 'phantom', { x: 6, y: 68, z: 0 }, 6);
  const lowPhantomDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(lowPhantom)],
    readiness: naked,
  }));
  assert.equal(lowPhantomDecision.reason, 'undergeared_ranged_threat');

  const distantPhantom = testEntity(18, 'phantom', { x: 24, y: 72, z: 0 }, 24);
  const distantPhantomDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(distantPhantom)],
    readiness: naked,
  }));
  assert.equal(distantPhantomDecision.reason, 'undergeared_ranged_threat');

  const blockedZombie = {
    ...threatOf(testEntity(16, 'zombie', { x: 2, y: 60, z: 0 }, 4.5)),
    blocked: true,
  };
  const blockedDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: [blockedZombie],
    readiness: naked,
    guardRadius: 8,
  }));
  assert.equal(blockedDecision.reason, 'blocked_hostile_nearby');

  const closeZombie = testEntity(20, 'zombie', { x: 4, y: 64, z: 0 }, 4);
  const lowHealthDecision = expectFlee(decide({
    state: { health: 10, position: botPos },
    threats: [threatOf(closeZombie)],
    readiness: ready,
  }));
  assert.equal(lowHealthDecision.reason, 'low_health');
  const customThresholdDecision = expectEngage(decide({
    state: { health: 9, position: botPos },
    threats: [threatOf(closeZombie)],
    readiness: ready,
    fleeHealth: 8,
  }));
  assert.equal(customThresholdDecision.strategy, 'melee');

  const avoidDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(closeZombie)],
    readiness: ready,
    allowFight: false,
  }));
  assert.equal(avoidDecision.reason, 'avoid_combat');
  const farZombieThreat = testEntity(23, 'zombie', { x: 7, y: 64, z: 0 }, 7);
  expectNone(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(farZombieThreat)],
    readiness: ready,
    allowFight: false,
  }));

  const statueFarZombie = testEntity(24, 'zombie', { x: 5, y: 64, z: 0 }, 5);
  expectNone(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(statueFarZombie)],
    readiness: ready,
    preset: 'statue_safe',
  }));
  const statueNearZombie = testEntity(25, 'zombie', { x: 3.5, y: 64, z: 0 }, 3.5);
  const statueDecision = expectEngage(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(statueNearZombie)],
    readiness: ready,
    preset: 'statue_safe',
  }));
  assert.equal(statueDecision.strategy, 'melee');

  const ownerPos: TestPosition = { x: 6, y: 64, z: 0 };
  const mobNearBot = testEntity(21, 'zombie', { x: -4, y: 64, z: 0 }, 4);
  const mobNearOwner = testEntity(22, 'zombie', { x: 6.5, y: 64, z: 0.5 }, 6.5);
  const guardDecision = expectEngage(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(mobNearBot), threatOf(mobNearOwner)],
    readiness: ready,
    mode: 'guard',
    preset: 'bodyguard',
    ownerPos,
  }));
  assert.equal(guardDecision.target.id, 22);
  assert.equal(guardDecision.useShield, true);

  const lowSwoopPhantom = testEntity(26, 'phantom', { x: 4, y: 66, z: 0 }, Math.hypot(4, 2, 0));
  const lowSwoopDecision = expectEngage(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(lowSwoopPhantom)],
    readiness: armed,
  }));
  assert.equal(lowSwoopDecision.strategy, 'shield_approach');
  assert.equal(lowSwoopDecision.useShield, false);

  const highPhantom = testEntity(27, 'phantom', { x: 4, y: 72, z: 0 }, Math.hypot(4, 8, 0));
  const highPhantomDecision = expectFlee(decide({
    state: { health: 20, position: botPos },
    threats: [threatOf(highPhantom)],
    readiness: armed,
  }));
  assert.equal(highPhantomDecision.reason, 'aerial_out_of_reach');
  assert.equal(AERIAL_MELEE_RANGE, 5);
});

void test('combat damage: health safety, player detection and damage assessment keep legacy reasons', () => {
  assert.equal(DANGER_HEALTH, 10);
  assert.equal(defaultCombatDamage.dangerHealth, DANGER_HEALTH);
  assert.equal(unsafeHealth({ dead: true }), true);
  assert.equal(unsafeHealth({ dead: 0, health: 20 }), false);
  assert.equal(unsafeHealth({ health: 10 }), true);
  assert.equal(unsafeHealth({ health: 11 }), false);
  assert.equal(unsafeHealth({ health: 10 }, 5), false);
  assert.equal(unsafeHealth({ health: '5' }), false);
  assert.equal(unsafeHealth(null), false);

  assert.equal(isPlayerSource({ player: true }), true);
  assert.equal(isPlayerSource({ username: 'Alex' }), true);
  assert.equal(isPlayerSource({ isPlayer: true }), true);
  assert.equal(isPlayerSource({ type: 'player' }), true);
  assert.equal(isPlayerSource({ name: 'minecraft:Player' }), true);
  assert.equal(isPlayerSource({ kind: 'PLAYER' }), true);
  assert.equal(isPlayerSource({ name: 'zombie' }), false);
  assert.equal(isPlayerSource({ name: 'player_one' }), false);
  assert.equal(isPlayerSource({ player: false }), false);
  assert.equal(isPlayerSource(null), false);
  assert.equal(isPlayerSource('player'), false);

  const unattributed = assessDamage({ damage: 1 });
  assert.deepEqual(unattributed, {
    player: false,
    danger: false,
    reason: 'unconfirmed',
    repeated: false,
    heavy: false,
  });

  const playerTap = assessDamage({ damage: 1, attacker: { player: true }, health: 20 });
  assert.equal(playerTap.player, true);
  assert.equal(playerTap.danger, false);
  assert.equal(playerTap.reason, 'player_contact');

  const monsterTap = assessDamage({ damage: 2, attacker: { name: 'zombie' }, health: 18 });
  assert.equal(monsterTap.player, false);
  assert.equal(monsterTap.danger, true);
  assert.equal(monsterTap.reason, 'entity_attack');

  const heavyPlayerHit = assessDamage({ damage: 6, attacker: { username: 'Alex' }, health: 14 });
  assert.equal(heavyPlayerHit.player, true);
  assert.equal(heavyPlayerHit.danger, true);
  assert.equal(heavyPlayerHit.heavy, true);
  assert.equal(heavyPlayerHit.reason, 'heavy_damage');

  const repeatedPlayerHit = assessDamage(
    { damage: 1, attacker: { username: 'Alex' }, health: 18 },
    [{ damage: 2 }, { damage: 2 }],
  );
  assert.equal(repeatedPlayerHit.player, true);
  assert.equal(repeatedPlayerHit.repeated, true);
  assert.equal(repeatedPlayerHit.danger, true);
  assert.equal(repeatedPlayerHit.reason, 'repeated_damage');

  const cumulativeHit = assessDamage(
    { damage: 2, attacker: { username: 'Alex' }, health: 18 },
    [{ damage: 3 }],
  );
  assert.equal(cumulativeHit.repeated, true);
  assert.equal(cumulativeHit.reason, 'repeated_damage');

  const lowHealthPlayerHit = assessDamage({ damage: 1, attacker: { username: 'Alex' }, health: 10 });
  assert.equal(lowHealthPlayerHit.player, true);
  assert.equal(lowHealthPlayerHit.danger, true);
  assert.equal(lowHealthPlayerHit.reason, 'low_health');

  const deadHit = assessDamage({ dead: true, damage: 1 });
  assert.equal(deadHit.danger, true);
  assert.equal(deadHit.reason, 'low_health');

  const classifier: DamageClassifierPort = defaultCombatDamage;
  assert.equal(classifier.isPlayerSource({ name: 'player' }), true);
  assert.equal(
    classifier.assessDamage({ damage: 2, attacker: { name: 'zombie' }, health: 18 }, []).reason,
    'entity_attack',
  );
});

class FakeClock implements ClockPort {
  now = 1_000_000;

  nowMs(): number {
    return this.now;
  }

  nowIso(): string {
    return new Date(this.now).toISOString();
  }
}

class FakeBackend implements CombatBackendPort {
  health = 20;
  position: CombatPosition = { x: 0, y: 64, z: 0 };
  heldItemName: string | null = 'iron_sword';
  observedEntities: CombatEntityRecord[] = [];
  directEntities: CombatEntityRecord[] = [];
  searchEntities: CombatEntityRecord[] = [];
  readonly observeCalls: CombatObserveQuery[] = [];
  readonly searchQueries: CombatEntitySearchQuery[] = [];
  readonly listCalls: { readonly radius: number; readonly limit: number }[] = [];
  readonly blockCalls: CombatBlocksQuery[] = [];

  state(): Promise<CombatStateView> {
    return Promise.resolve({
      health: this.health,
      position: { ...this.position },
      heldItem: this.heldItemName === null ? null : { name: this.heldItemName },
    });
  }

  observe(query: CombatObserveQuery): Promise<CombatObserveResult> {
    this.observeCalls.push({ ...query });
    return Promise.resolve({
      nearbyEntities: { entities: this.observedEntities.map((entity) => ({ ...entity })) },
    });
  }

  listEntities(radius: number, limit: number): CombatEntityListResult {
    this.listCalls.push({ radius, limit });
    return { entities: this.directEntities.map((entity) => ({ ...entity })) };
  }

  findEntities(query: CombatEntitySearchQuery): Promise<CombatEntitySearchResult> {
    this.searchQueries.push({ ...query });
    return Promise.resolve({ entities: this.searchEntities.map((entity) => ({ ...entity })) });
  }

  blocksAt(query: CombatBlocksQuery): CombatBlocksResult {
    this.blockCalls.push(query);
    return {
      blocks: query.positions.map((probe) => (
        probe.y < 64
          ? { ...probe, name: 'stone', solid: true, boundingBox: 'block', isAir: false }
          : { ...probe, name: 'air', solid: false, boundingBox: 'empty', isAir: true }
      )),
    };
  }
}

class FakeInventory implements CombatInventoryPort {
  readonly equipCalls: CombatEquipRequest[] = [];
  readonly availableItems: string[] = [];
  snapshotCalls = 0;
  snapshotData: unknown = { items: [], armor: [], offHand: null };
  equipHandler: ((request: CombatEquipRequest) => CombatEquipResponse | null) | null = null;

  snapshot(): Promise<unknown> {
    this.snapshotCalls += 1;
    return Promise.resolve(this.snapshotData);
  }

  equip(request: CombatEquipRequest): Promise<CombatEquipResponse | null> {
    this.equipCalls.push({ ...request });
    if (this.equipHandler) return Promise.resolve(this.equipHandler(request));
    if (request.selector === 'shield') {
      return Promise.resolve(this.availableItems.includes('shield')
        ? { ok: true, item: 'shield', destination: 'offhand' }
        : null);
    }
    const suffix = request.selector === 'best_sword' ? '_sword' : request.selector === 'best_axe' ? '_axe' : '_pickaxe';
    const found = this.availableItems.find((item) => item.endsWith(suffix));
    return Promise.resolve(found ? { ok: true, item: found } : null);
  }
}

class FakeAttack implements CombatAttackPort {
  readonly attackCalls: CombatAttackRequest[] = [];
  readonly useCalls: { readonly holdTicks: number }[] = [];
  readonly lookCalls: CombatLookRequest[] = [];
  readonly moveCalls: CombatMoveRequest[] = [];
  attackHandler: (request: CombatAttackRequest) => Promise<CombatAttackOutcome> =
    () => Promise.resolve({ entityStillPresent: true });

  attackEntity(request: CombatAttackRequest): Promise<CombatAttackOutcome> {
    this.attackCalls.push({ ...request });
    return this.attackHandler(request);
  }

  useOffhandItem(request: { readonly holdTicks: number }): Promise<unknown> {
    this.useCalls.push({ ...request });
    return Promise.resolve({ ok: true });
  }

  lookAt(request: CombatLookRequest): Promise<unknown> {
    this.lookCalls.push({ ...request });
    return Promise.resolve({ ok: true });
  }

  move(request: CombatMoveRequest): Promise<unknown> {
    this.moveCalls.push({ ...request });
    return Promise.resolve({ ok: true });
  }
}

class FakeNavigation implements CombatNavigationPort {
  readonly gotoCalls: CombatGotoRequest[] = [];
  readonly stopCalls: CombatStopRequest[] = [];
  readonly fleeCalls: CombatFleeRequest[] = [];
  gotoHandler: (request: CombatGotoRequest) => Promise<CombatGotoResult | null | undefined> =
    () => Promise.resolve({ ok: true, running: false, state: 'completed', taskId: 'goto-1', result: {} });

  goto(request: CombatGotoRequest): Promise<CombatGotoResult | null | undefined> {
    this.gotoCalls.push({ ...request });
    return this.gotoHandler(request);
  }

  stop(request: CombatStopRequest): Promise<unknown> {
    this.stopCalls.push({ ...request });
    return Promise.resolve({ ok: true, stopped: true });
  }

  flee(request: CombatFleeRequest): Promise<unknown> {
    this.fleeCalls.push({ ...request });
    return Promise.resolve({ ok: true, taskId: 'flee-1' });
  }
}

interface CombatHarness {
  readonly clock: FakeClock;
  readonly backend: FakeBackend;
  readonly attack: FakeAttack;
  readonly inventory: FakeInventory;
  readonly navigation: FakeNavigation;
  readonly sleeps: number[];
  readonly deps: CombatServiceDeps;
  readonly ctx: ActionContext;
}

function createHarness(): CombatHarness {
  const clock = new FakeClock();
  const backend = new FakeBackend();
  const attack = new FakeAttack();
  const inventory = new FakeInventory();
  const navigation = new FakeNavigation();
  const sleeps: number[] = [];
  const deps: CombatServiceDeps = {
    backend,
    attack,
    inventory,
    navigation,
    knowledge: defaultCombatKnowledge,
    damage: defaultCombatDamage,
    clock,
    sleep: (milliseconds: number): Promise<void> => {
      sleeps.push(milliseconds);
      return Promise.resolve();
    },
  };
  const ctx: ActionContext = {
    identity: {
      serverKey: 'test.local:25565',
      host: 'test.local',
      port: 25565,
      dimension: 'overworld',
    },
  };
  return { clock, backend, attack, inventory, navigation, sleeps, deps, ctx };
}

void test('combat service: validates arguments, auto-equips weapons/shield and raises shield against ranged threats', async () => {
  const invalid = createHarness();
  await assert.rejects(
    combatEngage(invalid.deps, {}, invalid.ctx),
    (error: unknown): boolean => error instanceof AgentError && error.code === CODES.INVALID_ARGS,
  );

  const harness = createHarness();
  const { backend, attack, inventory, navigation, deps, ctx } = harness;
  backend.observedEntities = [testEntity(102, 'skeleton', { x: 6, y: 64, z: 0 }, 6)];
  backend.heldItemName = 'iron_sword';
  inventory.snapshotData = {
    items: [{ name: 'iron_sword', count: 1 }, { name: 'shield', count: 1 }],
    armor: [{ name: 'iron_chestplate' }],
    offHand: null,
  };
  inventory.availableItems.push('iron_sword', 'shield');

  const result = await combatEngage(deps, { entityId: 102, maxHits: 1 }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'combat_engage');
  assert.deepEqual(result.target, { id: 102, name: 'skeleton' });
  assert.equal(result.strategy, 'shield_approach');
  assert.equal(result.weapon, 'iron_sword');
  assert.equal(result.shieldUsed, true);
  assert.equal(result.hits, 1);
  assert.equal(result.killed, false);
  assert.equal(result.fled, false);
  assert.equal(result.abortReason, null);
  assert.equal(result.state.health, 20);
  assert.equal(result.state.heldItem?.name, 'iron_sword');

  assert.deepEqual(backend.observeCalls[0], {
    includeBlocks: false,
    includeInventory: false,
    includeEntities: true,
    entityRadius: 20,
    chatLimit: 0,
  });
  assert.deepEqual(backend.listCalls[0], { radius: 20, limit: 128 });
  assert.equal(backend.searchQueries.length, 0);
  assert.equal(inventory.snapshotCalls, 1);
  assert.deepEqual(inventory.equipCalls, [
    { selector: 'best_sword' },
    { selector: 'shield', destination: 'offhand' },
  ]);
  assert.deepEqual(attack.useCalls, [{ holdTicks: 8 }]);
  const shieldLook = attack.lookCalls[0];
  assert.ok(shieldLook);
  assert.equal(shieldLook.x, 6);
  assert.ok(Math.abs(shieldLook.y - 65.2) < 1e-9);
  assert.equal(shieldLook.z, 0);
  assert.deepEqual(attack.attackCalls, [{ entityId: 102, radius: 5 }]);
  const gotoCall = navigation.gotoCalls[0];
  assert.ok(gotoCall);
  assert.equal(gotoCall.x, 6);
  assert.equal(gotoCall.y, 64);
  assert.equal(gotoCall.z, 0);
  assert.equal(gotoCall.range, 2);
  assert.equal(gotoCall.timeoutMs, 6500);
  const resultNavigation = result.navigation;
  assert.ok(resultNavigation);
  assert.equal(resultNavigation.ok, true);
  assert.equal(resultNavigation.running, false);
  assert.equal(resultNavigation.state, 'completed');
  assert.equal(resultNavigation.reason, null);
  assert.equal(resultNavigation.goal, null);
});

void test('combat service: pickaxe is the emergency weapon and autoEquip=false skips inventory ports', async () => {
  const fallback = createHarness();
  fallback.backend.observedEntities = [testEntity(100, 'zombie', { x: 2.5, y: 64, z: 0 }, 2.5)];
  fallback.inventory.snapshotData = {
    items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'shield', count: 1 }],
    armor: [],
    offHand: null,
  };
  fallback.inventory.availableItems.push('stone_pickaxe', 'shield');

  const pickaxeResult = await combatEngage(
    fallback.deps,
    { entityId: 100, maxHits: 1, autoEquip: true },
    fallback.ctx,
  );
  assert.equal(pickaxeResult.ok, true);
  assert.equal(pickaxeResult.weapon, 'stone_pickaxe');
  assert.equal(pickaxeResult.strategy, 'melee');
  assert.equal(pickaxeResult.shieldUsed, false);
  assert.deepEqual(
    fallback.inventory.equipCalls.map((call) => call.selector),
    ['best_sword', 'best_axe', 'best_pickaxe', 'shield'],
  );
  assert.equal(fallback.navigation.gotoCalls.length, 0);
  assert.equal(fallback.attack.attackCalls.length, 1);
  assert.equal(fallback.attack.moveCalls.length, 0);

  const noEquip = createHarness();
  noEquip.backend.observedEntities = [testEntity(1, 'zombie', { x: 2.5, y: 64, z: 0 }, 2.5)];
  noEquip.backend.heldItemName = 'diamond_sword';
  const directResult = await combatEngage(
    noEquip.deps,
    { entityId: 1, maxHits: 1, autoEquip: false },
    noEquip.ctx,
  );
  assert.equal(directResult.weapon, 'diamond_sword');
  assert.equal(directResult.shieldUsed, false);
  assert.equal(noEquip.inventory.equipCalls.length, 0);
  assert.equal(noEquip.inventory.snapshotCalls, 0);
});

void test('combat service: hostile auto-pick kites creepers and low health triggers injected emergency flee', async () => {
  const creeperHarness = createHarness();
  creeperHarness.backend.observedEntities = [
    testEntity(200, 'cow', { x: 2, y: 64, z: 0 }, 2),
    testEntity(101, 'creeper', { x: 2.5, y: 64, z: 0 }, 2.5),
  ];
  creeperHarness.inventory.snapshotData = {
    items: [{ name: 'iron_sword', count: 1 }, { name: 'shield', count: 1 }],
    armor: [],
    offHand: null,
  };
  creeperHarness.inventory.availableItems.push('iron_sword', 'shield');

  const creeperResult = await combatEngage(
    creeperHarness.deps,
    { hostile: true, maxHits: 1 },
    creeperHarness.ctx,
  );
  assert.equal(creeperResult.ok, true);
  assert.equal(creeperResult.target?.id, 101);
  assert.equal(creeperResult.strategy, 'kite_creeper');
  assert.equal(creeperResult.hits, 1);
  assert.equal(creeperResult.shieldUsed, false);
  assert.equal(creeperHarness.navigation.gotoCalls.length, 0);
  assert.deepEqual(creeperHarness.attack.moveCalls, [{ forward: -1, ticks: 10 }]);
  const kiteLook = creeperHarness.attack.lookCalls[0];
  assert.ok(kiteLook);
  assert.equal(kiteLook.y, 65);
  assert.ok(creeperHarness.inventory.equipCalls.some(
    (call) => call.selector === 'shield' && call.destination === 'offhand',
  ));

  const low = createHarness();
  low.backend.health = 5;
  low.backend.observedEntities = [testEntity(201, 'zombie', { x: 1, y: 64, z: 0 }, 1)];
  const lowResult = await combatEngage(
    low.deps,
    { entityId: 201, dangerHealth: 6, autoFlee: true, autoEquip: false },
    low.ctx,
  );
  assert.equal(lowResult.ok, false);
  assert.equal(lowResult.abortReason, 'DANGER_LOW_HEALTH');
  assert.equal(lowResult.fled, true);
  assert.equal(lowResult.hits, 0);
  assert.equal(lowResult.target, null);
  assert.equal(lowResult.navigation, null);
  assert.equal(lowResult.weapon, 'iron_sword');
  assert.equal(low.attack.attackCalls.length, 0);
  const fleeCall = low.navigation.fleeCalls[0];
  assert.ok(fleeCall);
  assert.equal(fleeCall.x, 1);
  assert.equal(fleeCall.y, 64);
  assert.equal(fleeCall.z, 0);
  assert.equal(fleeCall.distance, 12);
  assert.equal(fleeCall.timeoutMs, 8000);
  assert.equal(fleeCall.waitMs, 3500);

  const noFlee = createHarness();
  noFlee.backend.health = 5;
  noFlee.backend.observedEntities = [testEntity(202, 'zombie', { x: 1, y: 64, z: 0 }, 1)];
  const noFleeResult = await combatEngage(
    noFlee.deps,
    { entityId: 202, dangerHealth: 6, autoFlee: false, autoEquip: false },
    noFlee.ctx,
  );
  assert.equal(noFleeResult.abortReason, 'DANGER_LOW_HEALTH');
  assert.equal(noFleeResult.fled, false);
  assert.equal(noFlee.navigation.fleeCalls.length, 0);
});

void test('combat service: distant targets use injected search, respect radius 64 and report navigation outcomes', async () => {
  const far = createHarness();
  far.backend.heldItemName = 'iron_sword';
  far.backend.searchEntities = [testEntity(99, 'chicken', { x: 57, y: 64, z: 0 }, 57.5)];
  const farResult = await combatEngage(
    far.deps,
    { type: 'chicken', radius: 64, maxHits: 1, autoEquip: false, allowTerrainModification: false },
    far.ctx,
  );
  assert.equal(farResult.ok, true);
  assert.equal(farResult.target?.id, 99);
  assert.equal(farResult.hits, 1);
  assert.deepEqual(far.backend.observeCalls[0], {
    includeBlocks: false,
    includeInventory: false,
    includeEntities: true,
    entityRadius: 64,
    chatLimit: 0,
  });
  assert.deepEqual(far.backend.listCalls, [{ radius: 64, limit: 128 }]);
  assert.deepEqual(far.backend.searchQueries, [{ type: 'chicken', radius: 64, maxCount: 128 }]);
  const gotoCall = far.navigation.gotoCalls[0];
  assert.ok(gotoCall);
  assert.deepEqual(gotoCall, {
    x: 57,
    y: 64,
    z: 0,
    range: 2,
    timeoutMs: 17250,
    allowBreak: false,
    allowPlace: false,
    scaffoldMin: 0,
    scaffoldBudgetMs: 0,
  });
  assert.deepEqual(far.attack.attackCalls, [{ entityId: 99, radius: 5 }]);

  const blocked = createHarness();
  blocked.backend.observedEntities = [testEntity(100, 'chicken', { x: 57, y: 64, z: 0 }, 57.5)];
  blocked.navigation.gotoHandler = (): Promise<CombatGotoResult> => Promise.resolve({
    ok: false,
    state: 'failed',
    running: false,
    error: { reason: 'NO_PATH', message: 'no safe route' },
  });
  const blockedResult = await combatEngage(
    blocked.deps,
    { type: 'chicken', radius: 64, maxHits: 1, autoEquip: false },
    blocked.ctx,
  );
  assert.equal(blockedResult.ok, false);
  assert.equal(blockedResult.abortReason, 'NO_PATH');
  assert.equal(blockedResult.hits, 0);
  assert.equal(blockedResult.target?.id, 100);
  assert.equal(blocked.attack.attackCalls.length, 0);
  const blockedNavigation = blockedResult.navigation;
  assert.ok(blockedNavigation);
  assert.equal(blockedNavigation.ok, false);
  assert.equal(blockedNavigation.running, false);
  assert.equal(blockedNavigation.state, 'failed');
  assert.equal(blockedNavigation.reason, 'NO_PATH');
  assert.equal(blockedNavigation.message, 'no safe route');
  assert.equal(blockedNavigation.details, null);
  assert.equal(blockedNavigation.goal, null);
  assert.equal(blockedNavigation.elapsedMs, null);
  assert.equal(blockedNavigation.position, null);

  const running = createHarness();
  running.backend.observedEntities = [testEntity(10, 'chicken', { x: 57, y: 64, z: 0 }, 57.5)];
  running.navigation.gotoHandler = (): Promise<CombatGotoResult> => Promise.resolve({
    ok: true,
    running: true,
    state: 'running',
    taskId: 'nav-1',
    error: { reason: null, message: null, details: { phase: 'walk' } },
    goal: { x: 1, y: 64, z: 1 },
    result: { goal: { x: 2, y: 64, z: 2 }, elapsedMs: 5 },
    elapsedMs: null,
    position: { x: 1, y: 64, z: 1 },
  });
  const runningResult = await combatEngage(
    running.deps,
    { type: 'chicken', radius: 64, maxHits: 1, autoEquip: false },
    running.ctx,
  );
  assert.equal(runningResult.abortReason, 'NAVIGATION_TIMEOUT');
  assert.equal(runningResult.ok, false);
  assert.equal(runningResult.hits, 0);
  const runningNavigation = runningResult.navigation;
  assert.ok(runningNavigation);
  assert.equal(runningNavigation.ok, true);
  assert.equal(runningNavigation.running, true);
  assert.equal(runningNavigation.stopped, true);
  assert.deepEqual(runningNavigation.details, { phase: 'walk' });
  assert.deepEqual(runningNavigation.goal, { x: 1, y: 64, z: 1 });
  assert.equal(runningNavigation.elapsedMs, 5);
  assert.deepEqual(runningNavigation.position, { x: 1, y: 64, z: 1 });
  assert.deepEqual(running.navigation.stopCalls, [
    { taskId: 'nav-1', cancelReason: 'combat navigation did not arrive' },
  ]);

  const rejected = createHarness();
  rejected.backend.observedEntities = [testEntity(11, 'chicken', { x: 57, y: 64, z: 0 }, 57.5)];
  rejected.navigation.gotoHandler = (): Promise<CombatGotoResult> => Promise.reject(new Error('route denied'));
  const rejectedResult = await combatEngage(
    rejected.deps,
    { type: 'chicken', radius: 64, maxHits: 1, autoEquip: false },
    rejected.ctx,
  );
  assert.equal(rejectedResult.ok, false);
  assert.equal(rejectedResult.abortReason, 'NAVIGATION_FAILED');
  const rejectedNavigation = rejectedResult.navigation;
  assert.ok(rejectedNavigation);
  assert.equal(rejectedNavigation.ok, false);
  assert.equal(rejectedNavigation.running, false);
  assert.equal(rejectedNavigation.reason, 'NAVIGATION_FAILED');
  assert.equal(rejectedNavigation.message, 'route denied');
  assert.equal(rejectedNavigation.state, null);
  assert.equal(rejected.navigation.stopCalls.length, 0);
  assert.equal(rejected.attack.attackCalls.length, 0);
});

void test('combat service: valid bounds hit target deal bounded hits, report misses, completion and cancellation', async () => {
  const killedHarness = createHarness();
  killedHarness.backend.observedEntities = [testEntity(301, 'zombie', { x: 2.5, y: 64, z: 0 }, 2.5)];
  killedHarness.attack.attackHandler = (): Promise<CombatAttackOutcome> => Promise.resolve({ entityStillPresent: false });
  const service = createCombatService(killedHarness.deps);
  const killedResult = await service.engage({ entityId: 301, maxHits: 5, autoEquip: false }, killedHarness.ctx);
  assert.equal(killedResult.ok, true);
  assert.equal(killedResult.killed, true);
  assert.equal(killedResult.hits, 1);
  assert.equal(killedResult.target?.id, 301);
  assert.equal(killedHarness.attack.attackCalls.length, 1);

  const bounded = createHarness();
  bounded.backend.observedEntities = [testEntity(302, 'zombie', { x: 2.5, y: 64, z: 0 }, 2.5)];
  bounded.backend.heldItemName = 'iron_sword';
  const boundedResult = await combatEngage(
    bounded.deps,
    { entityId: 302, maxHits: 2, autoEquip: false },
    bounded.ctx,
  );
  assert.equal(boundedResult.hits, 2);
  assert.equal(boundedResult.killed, false);
  assert.equal(boundedResult.ok, true);
  assert.equal(bounded.attack.attackCalls.length, 2);
  assert.deepEqual(bounded.sleeps, [weaponCooldownMs('iron_sword')]);

  const misses = createHarness();
  misses.backend.observedEntities = [testEntity(303, 'zombie', { x: 2.5, y: 64, z: 0 }, 2.5)];
  misses.attack.attackHandler = (): Promise<CombatAttackOutcome> => Promise.reject(new Error('miss'));
  const missResult = await combatEngage(
    misses.deps,
    { entityId: 303, maxHits: 5, autoEquip: false },
    misses.ctx,
  );
  assert.equal(missResult.ok, false);
  assert.equal(missResult.abortReason, 'TARGET_UNREACHABLE');
  assert.equal(missResult.hits, 0);
  assert.equal(missResult.killed, false);
  assert.equal(misses.attack.attackCalls.length, 3);
  assert.deepEqual(misses.sleeps, [640, 640]);

  const missing = createHarness();
  const missingResult = await combatEngage(
    missing.deps,
    { entityId: 999, maxHits: 1, autoEquip: false },
    missing.ctx,
  );
  assert.equal(missingResult.abortReason, 'TARGET_NOT_FOUND');
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.hits, 0);
  assert.equal(missingResult.target, null);
  assert.equal(missing.backend.searchQueries.length, 1);

  const cancelled = createHarness();
  cancelled.backend.observedEntities = [testEntity(304, 'zombie', { x: 2.5, y: 64, z: 0 }, 2.5)];
  const controller = new AbortController();
  controller.abort();
  const cancelledResult = await combatEngage(
    cancelled.deps,
    { entityId: 304, maxHits: 1, autoEquip: false },
    { ...cancelled.ctx, signal: controller.signal },
  );
  assert.equal(cancelledResult.ok, false);
  assert.equal(cancelledResult.abortReason, 'CANCELLED');
  assert.equal(cancelledResult.hits, 0);
  assert.equal(cancelled.attack.attackCalls.length, 0);
  assert.equal(cancelled.backend.observeCalls.length, 0);
});

void test('combat service: flying targets are struck on a low pass and never chased while out of reach', async () => {
  const low = createHarness();
  low.backend.observedEntities = [testEntity(503, 'phantom', { x: 4, y: 66, z: 0 }, Math.hypot(4, 2, 0))];
  low.backend.heldItemName = 'stone_sword';
  low.inventory.snapshotData = { items: [{ name: 'stone_sword', count: 1 }], armor: [], offHand: null };
  low.inventory.availableItems.push('stone_sword');
  const lowResult = await combatEngage(low.deps, { entityId: 503, maxHits: 1, autoEquip: true }, low.ctx);
  assert.equal(lowResult.strategy, 'shield_approach');
  assert.equal(lowResult.hits, 1);
  assert.equal(lowResult.ok, true);
  assert.equal(lowResult.target?.id, 503);
  assert.equal(low.navigation.gotoCalls.length, 0);
  assert.equal(low.attack.attackCalls.length, 1);
  assert.equal(low.attack.useCalls.length, 0);

  const high = createHarness();
  high.backend.observedEntities = [testEntity(504, 'phantom', { x: 4, y: 72, z: 0 }, Math.hypot(4, 8, 0))];
  const highResult = await combatEngage(high.deps, { entityId: 504, maxHits: 1, autoEquip: false }, high.ctx);
  assert.equal(highResult.ok, false);
  assert.equal(highResult.abortReason, 'TARGET_OUT_OF_REACH');
  assert.equal(highResult.hits, 0);
  assert.equal(high.navigation.gotoCalls.length, 0);
  assert.equal(high.navigation.fleeCalls.length, 0);
  assert.equal(high.attack.attackCalls.length, 0);
});
