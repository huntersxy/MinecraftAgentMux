import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  BackendRegistry,
  DEFAULT_BACKEND_TRAITS,
  createDefaultBackendRegistry,
  getBackendTraits,
} from '../../src/legacy/core/backend-registry.js';
import { McAgent } from '../../src/legacy/core/agent.js';

function tempConfig(dir) {
  return {
    defaults: { username: 'TestBot', auth: 'offline', mode: 'auto' },
    headlessmc: { enabled: true, profile: 'default', mcVersion: '1.21.1' },
    cacheFile: path.join(dir, 'cache.json'),
    cacheTtlMs: 60000,
    stateDir: dir,
    logsDir: dir,
    servers: [],
  };
}

test('default backend registry registers mineflayer and headlessmc with distinct traits', () => {
  const reg = createDefaultBackendRegistry();
  assert.deepEqual(reg.list().sort(), ['headlessmc', 'mineflayer']);

  const mf = reg.getTraits('mineflayer');
  assert.equal(mf.launchesGameClient, false);
  assert.equal(mf.dangerHealth, 6);
  assert.equal(mf.requiresManualWorkstationMenu, false);
  assert.equal(mf.retryFoodUse, false);
  assert.equal(mf.pollsBridgeEvents, false);

  const hmc = reg.getTraits('headlessmc');
  assert.equal(hmc.launchesGameClient, true);
  assert.equal(hmc.dangerHealth, 10);
  assert.equal(hmc.requiresManualWorkstationMenu, true);
  assert.equal(hmc.retryFoodUse, true);
  assert.equal(hmc.pollsBridgeEvents, true);
});

test('getBackendTraits respects explicit backend.traits and falls back safely for unknown backends', () => {
  assert.deepEqual(getBackendTraits(null), DEFAULT_BACKEND_TRAITS);
  assert.deepEqual(getBackendTraits({ name: 'future-fabric-bridge' }), DEFAULT_BACKEND_TRAITS);

  const custom = getBackendTraits({
    name: 'future-fabric-bridge',
    traits: { dangerHealth: 8, retryFoodUse: true },
  });
  assert.equal(custom.dangerHealth, 8);
  assert.equal(custom.retryFoodUse, true);
  assert.equal(custom.launchesGameClient, false);
});

test('BackendRegistry supports registering a custom backend plugged directly into McAgent', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-backend-reg-'));
  try {
    const reg = new BackendRegistry();
    let connectArgs = null;
    reg.register('custom_ws', {
      traits: { launchesGameClient: false, dangerHealth: 7, pollsBridgeEvents: false },
      create({ decision }) {
        return {
          name: 'custom_ws',
          mode: decision.mode,
          connected: false,
          inWorld: false,
          version: '1.21.1',
          ready: false,
          async connect(args) {
            connectArgs = args;
            this.connected = true;
            this.inWorld = true;
            this.ready = true;
            return { ok: true, version: this.version, state: { inWorld: true, username: 'WsBot' } };
          },
          isSessionReady() {
            return this.ready;
          },
        };
      },
      async connect({ backend, target }) {
        return await backend.connect({ host: target.host, port: target.port });
      },
      isSessionReady(backend) {
        return backend.ready === true;
      },
      describeProcessModel() {
        return {
          launchesGameClient: false,
          description: 'Custom WebSocket test backend',
          childGameProcesses: [],
        };
      },
    });

    const agent = new McAgent({ config: tempConfig(dir), backendRegistry: reg });
    const decision = { mode: 'custom_ws', backend: 'custom_ws', adapter: null };
    const backend = agent._makeBackend(decision, {}, null);
    assert.equal(backend.name, 'custom_ws');
    assert.equal(backend.traits.dangerHealth, 7);

    const info = await agent._connectBackend(backend, decision, {}, null, { host: '127.0.0.1', port: 25565 });
    assert.equal(info.ok, true);
    assert.deepEqual(connectArgs, { host: '127.0.0.1', port: 25565 });
    assert.equal(reg.isSessionReady(backend), true);
    assert.equal(reg.describeProcessModel({ backend, info }).description, 'Custom WebSocket test backend');
    assert.equal(reg.resolveVersion({ backend, info, config: {} }), '1.21.1');

    backend.ready = false;
    assert.equal(reg.isSessionReady(backend), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BackendRegistry rejects incomplete providers and unknown backend names', () => {
  const reg = new BackendRegistry();
  assert.throws(() => reg.register('broken', { create: () => ({}) }), /create\(\) and connect\(\)/);
  assert.throws(() => reg.create('missing', { decision: { mode: 'missing' } }), /Unsupported backend/);
});
