import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Vec3 from 'vec3';
import { McAgent } from '../../src/legacy/core/agent.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { loadConfig } from '../../src/legacy/config.js';

const position = new Vec3(0, 65, 0);
const player = { id: 7, type: 'player', name: 'player', username: 'Alex', position: position.offset(1, 0, 0) };
const monster = { id: 8, name: 'zombie', position: position.offset(1, 0, 1) };

function fixture(t, bridge = false) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-damage-'));
  const config = loadConfig({ runDir: dir, serversConfigFile: path.join(dir, 'servers.json'), memory: { embedding: { mode: 'local' } } });
  const agent = new McAgent({ config });
  const backend = bridge ? new EventEmitter() : new MineflayerBackend({ config, logger: agent.logger });
  const bot = Object.assign(new EventEmitter(), {
    entity: { id: 1, position }, health: 20, food: 20, _client: new EventEmitter(),
    entities: { 7: player, 8: monster }, players: { Alex: {} }, game: { dimension: 'overworld' },
    blockAt: () => null,
  });
  if (bridge) {
    backend.name = 'headlessmc';
    backend.bridge = {
      available: true, chat: async () => ({ chatLog: [] }),
      state: async () => ({ inWorld: true, health: bot.health, position, game: bot.game }),
    };
  } else {
    backend.bot = bot;
    backend._attachPersistentListeners();
  }
  agent.session = { host: 'test', port: 25565, username: 'Bot' };
  agent.backend = backend;
  backend.connected = backend.inWorld = true;
  agent.idle.startReflexWatcher = () => {};
  agent._bindBackendEvents(backend);
  agent.companion.config.enabled = true;
  const defenses = [];
  agent.idle.notifyUnderAttack = (data) => defenses.push(data);
  const hit = (amount, attacker) => {
    if (attacker) bot._client.emit('damage_event', { entityId: 1, sourceCauseId: attacker.id + 1, sourceDirectId: 0 });
    bot.health -= amount;
    bot.emit('health');
  };
  t.after(() => {
    agent._unbindBackendEvents();
    agent.companion.shutdown();
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { agent, backend, bot, defenses, hit };
}

test('a player tap near a zombie is a fact, not a threat, hostile label, hazard or Worker interruption', async (t) => {
  const { agent, defenses, hit } = fixture(t);
  hit(1, player);
  const incident = agent.incidents.recent().incidents[0];
  assert.equal(incident.sourceKind, 'player');
  assert.equal(incident.sourceName, 'Alex');
  assert.equal(incident.details.danger, false);
  assert.equal(agent.events.buffer.at(-1).type, 'damage_taken');
  assert.equal(defenses.length, 0);
  assert.equal(agent.incidents.findRiskNear(position), null);
  assert.equal(agent.incidents.isKnownEntityHostile('Alex'), false);
  assert.equal(agent.companion.listWakeups({ kinds: ['danger_critical'] }).count, 0);
  assert.equal((await agent.memoryHub.search({ query: 'Alex', domains: ['incidents'] })).count, 0);
  hit(1);
  assert.equal(agent.incidents.recent().incidents[0].sourceKind, 'unknown');
  assert.equal(defenses.length, 0);
  hit(2, monster);
  assert.equal(defenses.length, 1);
  assert.equal(agent.incidents.findRiskNear(position), null);
  assert.equal(agent.incidents.isKnownEntityHostile('zombie'), true);
});

test('rapid repeated damage escalates once without teaching a permanent player hazard', (t) => {
  const { agent, defenses, hit } = fixture(t);
  hit(1, player);
  hit(1, player);
  assert.equal(defenses.length, 0);
  hit(1, player);
  assert.equal(defenses.length, 1);
  assert.equal(defenses[0].repeated, true);
  assert.equal(agent.companion.listWakeups({ kinds: ['danger_critical'] }).count, 1);
  assert.equal(agent.incidents.activeHazards().length, 0);
  assert.equal(agent.incidents.isKnownEntityHostile('player'), false);
  agent.incidents.observeChat({ text: 'Bot was slain by Alex', position: 'system' },
    { username: 'Bot', position, players: ['Alex'] });
  assert.equal(agent.incidents.findRiskNear(position), null);
});

test('heavy blows and low health still trigger survival handling, with no player retaliation', (t) => {
  const { agent, defenses, hit } = fixture(t);
  hit(7, player);
  assert.equal(defenses[0].heavy, true);
  hit(5);
  assert.equal(defenses[1].reason, 'low_health');
  assert.equal(agent.incidents.findRiskNear(position), null);
  const idle = agent.idle;
  idle.reflexes.config.underAttackDefense = false;
  Object.getPrototypeOf(idle).notifyUnderAttack.call(idle, defenses[0]);
  assert.equal(idle._activeProvokedSet().has(player.id), false);
});

test('dimension changes clear short-term evidence, including damage bursts and death attribution', (t) => {
  const { agent, bot, hit, defenses } = fixture(t);
  hit(1, player);
  hit(1, player);
  bot.game.dimension = 'the_nether';
  hit(1, player);
  assert.equal(defenses.length, 0);
  hit(2, monster);
  bot.game.dimension = 'overworld';
  bot.emit('death');
  const death = agent.incidents.recentDeaths({ scope: agent.incidents.activeScope })[0];
  assert.equal(death.sourceName, 'unknown');
  assert.equal(agent.incidents.findRiskNear(position), null);
});

test('real-client health deltas use the same evidence policy even without attacker metadata', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { agent, bot, defenses } = fixture(t, true);
  const poll = async () => { t.mock.timers.tick(1500); await new Promise((resolve) => setImmediate(resolve)); };
  await poll();
  bot.health = 19;
  await poll();
  assert.equal(agent.incidents.recent().incidents[0].details.danger, false);
  assert.equal(defenses.length, 0);
  bot.health = 8;
  await poll();
  assert.equal(defenses[0].reason, 'low_health');
  assert.equal(agent.incidents.activeHazards().length, 0);
});
