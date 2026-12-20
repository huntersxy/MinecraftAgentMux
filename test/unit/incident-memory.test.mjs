import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { IncidentMemory } from '../../src/core/incident-memory.js';
import { McAgent } from '../../src/core/agent.js';
import { loadConfig } from '../../src/config.js';

test('incident memory learns a generic environmental hazard from a death message', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: '127.0.0.1:25565', dimension: 'overworld' };
    const incident = memory.observeChat(
      { position: 'system', text: 'Offline walked into a cactus while trying to escape Zombie' },
      { username: 'Offline', scope, position: { x: 10, y: 64, z: -3 } },
    );
    assert.equal(incident.sourceName, 'cactus');
    const risk = memory.findRiskNear({ x: 11, y: 64, z: -3 }, { scope, radius: 2 });
    assert.equal(risk.sourceName, 'cactus');
    assert.equal(memory.recent({ scope }).incidents.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incident memory records attacker evidence and keeps unknown damage low confidence', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: 'local:25565', dimension: 'overworld' };
    const attacker = memory.recordDamage({
      damage: 3,
      health: 17,
      position: { x: 2, y: 70, z: 4 },
      attacker: { id: 9, name: 'modded:thorn_beast', position: { x: 3, y: 70, z: 4 } },
    }, { scope });
    assert.equal(attacker.sourceKind, 'entity');
    assert.equal(memory.findRiskNear({ x: 2, y: 70, z: 4 }, { scope, radius: 1 }).sourceName, 'modded:thorn_beast');
    const unknown = memory.recordDamage({ damage: 1, health: 16, position: { x: 20, y: 70, z: 20 } }, { scope });
    assert.equal(unknown.confidence, 0.2);
    assert.equal(memory.findRiskNear({ x: 20, y: 70, z: 20 }, { scope, radius: 1 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incident memory expires stale entity hazards while retaining environmental hazards', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: 'local:25565', dimension: 'overworld' };
    memory.recordDamage({
      damage: 2,
      health: 18,
      position: { x: 2, y: 64, z: 2 },
      attacker: { id: 4, name: 'zombie', position: { x: 2, y: 64, z: 2 } },
    }, { scope });
    const entityKey = Object.keys(memory.data.hazards).find((key) => key.endsWith('|zombie'));
    memory.data.hazards[entityKey].lastAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    assert.equal(memory.findRiskNear({ x: 2, y: 64, z: 2 }, { scope, radius: 1 }), null);
    assert.equal(memory.activeHazards({ scope }).length, 0);

    memory.observeChat(
      { position: 'system', text: 'Offline drowned' },
      { username: 'Offline', scope, position: { x: 6, y: 64, z: 6 } },
    );
    const waterKey = Object.keys(memory.data.hazards).find((key) => key.endsWith('|water'));
    memory.data.hazards[waterKey].lastAt = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    assert.equal(memory.findRiskNear({ x: 6, y: 64, z: 6 }, { scope, radius: 1 }), null);

    memory.observeChat(
      { position: 'system', text: 'Offline walked into a cactus' },
      { username: 'Offline', scope, position: { x: 4, y: 64, z: 4 } },
    );
    assert.equal(memory.findRiskNear({ x: 4, y: 64, z: 4 }, { scope, radius: 1 }).sourceName, 'cactus');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incident memory exposes recent scoped deaths for post-respawn safety', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: 'local:25565', dimension: 'overworld' };
    memory.recordDeath({ position: { x: 4, y: 64, z: 4 } }, { scope });
    assert.equal(memory.recentDeaths({ scope, withinMs: 120000 }).length, 1);
    assert.equal(memory.recentDeaths({ scope: { serverKey: 'other:25565', dimension: 'overworld' }, withinMs: 120000 }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incident memory keeps death-scene blocks and promotes a later generic hazard message', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: 'local:25565', dimension: 'overworld' };
    const position = { x: 9.2, y: 70, z: 4.1 };
    memory.recordDeath({
      position,
      nearbyBlocks: [
        { name: 'biomesoplenty:tiny_cactus', position: { x: 10, y: 70, z: 4 }, stateId: 77 },
        { name: 'minecraft:grass_block', position: { x: 9, y: 69, z: 4 } },
      ],
      nearbyEntities: [],
    }, { scope });
    assert.equal(memory.recent({ scope }).candidates.some((x) => x.blockName === 'biomesoplenty:tiny_cactus'), true);
    memory.observeChat(
      { position: 'system', text: 'Offline walked into a tiny cactus' },
      { username: 'Offline', scope, position },
    );
    const risk = memory.findRiskNear({ x: 10, y: 70, z: 4 }, { scope, radius: 1 });
    assert.equal(risk.sourceName, 'tiny cactus');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mc_memory routes deaths to incident memory', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-memory-route-'));
  try {
    const agent = new McAgent({ config: loadConfig({ runDir: dir }) });
    agent.incidents.recordDeath({ position: { x: 1, y: 64, z: 1 } }, { scope: agent.incidents.activeScope });
    const result = await agent.dispatch('memory', { action: 'deaths', withinMs: 120000 });
    assert.equal(result.ok, true);
    assert.equal(result.deaths.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incident memory keeps nearby environmental candidates and promotes the matching modded block', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: '127.0.0.1:25565', dimension: 'overworld' };
    memory.recordDamage({
      damage: 1,
      health: 19,
      position: { x: 8.2, y: 70, z: 4.1 },
      nearbyBlocks: [
        { name: 'biomesoplenty:tiny_cactus', position: { x: 9, y: 70, z: 4 }, stateId: 1234, properties: { age: 2 } },
        { name: 'minecraft:grass_block', position: { x: 8, y: 69, z: 4 } },
      ],
      nearbyEntities: [{ id: 4, name: 'unknown_mod:thorn_beast', position: { x: 11, y: 70, z: 4 }, distance: 2.8 }],
    }, { scope });
    const before = memory.recent({ scope });
    assert.equal(before.hazards.length, 0);
    assert.equal(before.candidates.length, 2);
    assert.equal(before.incidents[0].details.nearbyEntities[0].name, 'unknown_mod:thorn_beast');

    memory.observeChat(
      { position: 'system', text: 'Offline walked into a tiny cactus while trying to escape unknown_mod:thorn_beast' },
      { username: 'Offline', scope, position: { x: 8.2, y: 70, z: 4.1 } },
    );
    const after = memory.recent({ scope });
    assert.equal(after.hazards.some((hazard) => hazard.position.x === 9 && hazard.sourceName === 'tiny cactus'), true);
    assert.equal(memory.findRiskNear({ x: 9, y: 70, z: 4 }, { scope, radius: 1 }).sourceName, 'tiny cactus');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incident memory accepts common custom-source death message shapes', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: 'local:25565', dimension: 'overworld' };
    const incident = memory.observeChat(
      { position: 'system', text: 'Offline was impaled by a modded thorn beast' },
      { username: 'Offline', scope, position: { x: 1, y: 64, z: 1 } },
    );
    assert.equal(incident.sourceName, 'a modded thorn beast');
    assert.equal(incident.sourceKind, 'entity');
    assert.equal(memory.findRiskNear({ x: 1, y: 64, z: 1 }, { scope, radius: 1 }).sourceName, 'a modded thorn beast');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incident memory promotes a contact-like custom block after repeated unattributed damage', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: 'local:25565', dimension: 'overworld' };
    const evidence = {
      damage: 1,
      health: 19,
      position: { x: 0.2, y: 64, z: 0.2 },
      nearbyBlocks: [
        { name: 'examplemod:contact_panel', position: { x: 1, y: 64, z: 0 }, solid: true, boundingBox: 'block' },
        { name: 'minecraft:grass_block', position: { x: 0, y: 63, z: 0 }, solid: true, boundingBox: 'block' },
      ],
    };
    memory.recordDamage(evidence, { scope });
    memory.recordDamage(evidence, { scope });
    memory.recordDamage(evidence, { scope });
    const risk = memory.findRiskNear({ x: 1, y: 64, z: 0 }, { scope, radius: 1 });
    assert.equal(risk.sourceName, 'examplemod:contact_panel');
    assert.equal(risk.type, 'repeated_contact_damage');
    assert.equal(risk.confidence, 0.7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incident memory correlates a later hit with a previously learned custom attacker', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-incidents-'));
  try {
    const memory = new IncidentMemory(path.join(dir, 'incidents.json'));
    const scope = { serverKey: 'local:25565', dimension: 'overworld' };
    memory.observeChat(
      { position: 'system', text: 'Offline was slain by an examplemod thorn beast' },
      { username: 'Offline', scope, position: { x: 4, y: 64, z: 4 } },
    );
    const incident = memory.recordDamage({
      damage: 2,
      health: 18,
      position: { x: 10, y: 64, z: 10 },
      nearbyEntities: [{ id: 88, name: 'examplemod:thorn_beast', position: { x: 11, y: 64, z: 10 }, distance: 1 }],
    }, { scope });
    assert.equal(incident.sourceKind, 'entity');
    assert.equal(incident.details.rememberedEntity, true);
    assert.equal(incident.confidence, 0.75);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

