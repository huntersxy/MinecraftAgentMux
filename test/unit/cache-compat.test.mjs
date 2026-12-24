import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ServerCache } from '../../src/legacy/core/cache.js';
import {
  installKeepAliveWatchdog,
  installProtocolDiagnostics,
  installRecipeDecoder,
  installRecipePacketBypass,
  normalizeKeepAliveTimeoutMs,
} from '../../src/legacy/core/mineflayer-compat.js';
import mcProtocol from 'minecraft-protocol';
import minecraftData from 'minecraft-data';

test('1.21.1 decoder reads real serializer IDs locally and preserves unrelated packets and the shared protocol', () => {
  const client = Object.assign(new EventEmitter(), {
    version: '1.21.1', state: 'play',
    deserializer: mcProtocol.createDeserializer({ state: 'play', version: '1.21.1' }),
  });
  const original = client.deserializer.proto;
  const schema = minecraftData('1.21.1').protocol.play.toClient.types.packet_declare_recipes;
  const before = JSON.stringify(schema);
  installRecipeDecoder(client);
  // Two simple special recipes, serializer IDs 11 and 14, each with category 0.
  const buf = Buffer.from([0x77, 2, 1, 97, 11, 0, 1, 98, 14, 0]);
  const parsed = client.deserializer.parsePacketBuffer(buf);
  assert.equal(parsed.metadata.size, buf.length);
  assert.deepEqual(parsed.data.params.recipes.map((r) => r.type),
    ['minecraft:crafting_special_shielddecoration', 'minecraft:crafting_special_repairitem']);
  assert.equal(client.deserializer.proto, original);
  assert.equal(JSON.stringify(schema), before);
  assert.throws(() => client.deserializer.parsePacketBuffer(buf.subarray(0, 4)));
  client.emit('end');
  assert.equal(client.listenerCount('state'), 0);
});

test('ServerCache stores, hits, expires, invalidates and clears per-server decisions', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'minecraft-agent-mux-cache-'));
  try {
    const file = path.join(dir, 'server-cache.json');
    const cache = new ServerCache(file, { ttlMs: 60000 });
    const probe = {
      host: '127.0.0.1',
      port: 25570,
      probedAt: new Date().toISOString(),
      durationMs: 42,
      ping: { ok: true, latencyMs: 3, version: { name: '1.21.1', protocol: 767 }, players: { online: 0, max: 8 }, descriptionText: 'x', raw: { secretLargeField: 'x'.repeat(1000) } },
      classification: { family: 'vanilla', modded: false, mcVersion: '1.21.1', adapterMarkers: [], evidence: ['e'] },
      clientVersion: { version: '1.21.1', protocol: 767, supported: true },
      loginProbe: { outcome: 'joined', stage: 'spawn', durationMs: 400, username: 'probe', events: ['a', 'b'] },
    };
    const decision = { mode: 'mineflayer', backend: 'mineflayer', adapter: null, reason: 'vanilla ok', evidence: ['ev1'], confidence: 0.92 };
    const entry = cache.set('127.0.0.1', 25570, { probe, decision });
    assert.equal(entry.mode, 'mineflayer');
    assert.equal(entry.probe.ping.raw, undefined, 'raw ping must be slimmed before caching');
    assert.equal(entry.probe.loginProbe.outcome, 'joined');

    const hit = cache.get('127.0.0.1', 25570, { now: Date.now() });
    assert.equal(hit.mode, 'mineflayer');
    assert.equal(hit.expired, undefined);

    // reload from disk
    const cache2 = new ServerCache(file, { ttlMs: 60000 });
    assert.equal(cache2.get('127.0.0.1', 25570).backend, 'mineflayer');
    assert.equal(cache2.list().length, 1);

    // expiry
    const expired = cache2.get('127.0.0.1', 25570, { now: Date.now() + 120000 });
    assert.equal(expired.expired, true);
    assert.equal(cache2.get('127.0.0.1', 25570, { now: Date.now() + 120000, ignoreExpiry: true }).expired, undefined);

    // key normalization
    assert.equal(ServerCache.key('LOCALHOST', '25570'), 'localhost:25570');
    assert.equal(cache2.get('127.0.0.1', '25570'), cache2.get('127.0.0.1', 25570));

    // invalidate / clear
    assert.equal(cache2.invalidate('127.0.0.1', 25570), true);
    assert.equal(cache2.get('127.0.0.1', 25570), null);
    cache2.set('a', 1, { probe, decision });
    cache2.set('b', 2, { probe, decision });
    assert.equal(cache2.list().length, 2);
    cache2.clear();
    assert.equal(cache2.list().length, 0);
    assert.ok(existsSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeClient({ state = 'play', version = '1.20.6' } = {}) {
  const client = new EventEmitter();
  const chunks = [];
  client.state = state;
  client.version = version;
  client.deserializer = {
    _transform(chunk, encoding, cb) {
      chunks.push(chunk);
      cb();
    },
  };
  client.pushed = chunks;
  return client;
}

test('installRecipePacketBypass drops only play/1.20.6 declare_recipes frames (0x77) and restores on dispose', () => {
  const client = fakeClient({ state: 'configuration', version: '1.20.6' });
  const control = installRecipePacketBypass(client, { enabled: true });
  // not active in configuration state
  client.deserializer._transform(Buffer.from([0x77, 1, 2]), 'buffer', () => {});
  assert.deepEqual(client.pushed.pop(), Buffer.from([0x77, 1, 2]));
  assert.equal(control.skippedPackets, 0);

  // switch to play state -> attach replaces parser transform
  client.state = 'play';
  client.emit('state');
  assert.notEqual(client.deserializer._transform, undefined);
  // 0x77 frame is dropped (callback still called, nothing pushed)
  let cbCalled = 0;
  client.deserializer._transform(Buffer.from([0x77, 0xde, 0xad]), 'buffer', () => {
    cbCalled++;
  });
  assert.equal(cbCalled, 1);
  assert.equal(control.skippedPackets, 1);
  assert.equal(client.pushed.length, 0);
  // other frames pass through
  client.deserializer._transform(Buffer.from([0x21, 0x00]), 'buffer', () => {});
  assert.deepEqual(client.pushed.pop(), Buffer.from([0x21, 0x00]));
  // disabled -> 0x77 passes
  control.setEnabled(false);
  client.deserializer._transform(Buffer.from([0x77, 0x01]), 'buffer', () => {});
  assert.deepEqual(client.pushed.pop(), Buffer.from([0x77, 0x01]));
  control.setEnabled(true);
  // dispose restores original transform
  const patched = client.deserializer._transform;
  control.dispose();
  assert.notEqual(client.deserializer._transform, patched);
  assert.equal(control.enabled, false);
  client.deserializer._transform(Buffer.from([0x77, 0x02]), 'buffer', () => {});
  assert.deepEqual(client.pushed.pop(), Buffer.from([0x77, 0x02]));
});

test('installRecipePacketBypass also drops 1.21.1 declare_recipes frames (0x77)', () => {
  const client = fakeClient({ state: 'play', version: '1.21.1' });
  const control = installRecipePacketBypass(client, { enabled: true });
  assert.equal(control.packetId, 0x77);
  client.deserializer._transform(Buffer.from([0x77, 0xde, 0xad]), 'buffer', () => {});
  assert.equal(control.skippedPackets, 1);
  assert.equal(client.pushed.length, 0);
  client.deserializer._transform(Buffer.from([0x2b, 0x00]), 'buffer', () => {});
  assert.deepEqual(client.pushed.pop(), Buffer.from([0x2b, 0x00]));
  control.dispose();
});

test('installRecipePacketBypass is inert for versions without declare_recipes data', () => {
  const client = fakeClient({ state: 'play', version: '0.0.0' });
  const original = client.deserializer._transform;
  const control = installRecipePacketBypass(client);
  assert.equal(client.deserializer._transform, original);
  assert.equal(control.skippedPackets, 0);
  control.dispose();
});

test('installProtocolDiagnostics detects unnegotiated transport wrappers and records parse errors generically', () => {
  const client = Object.assign(new EventEmitter(), {
    state: 'play',
    deserializer: {
      parsePacketBuffer(buf) {
        if (buf[0] === 0x5c) throw new Error('Read error for entity_metadata');
        return { data: { name: 'ok' } };
      },
    },
  });
  const detected = [];
  const diag = installProtocolDiagnostics(client, {
    onTransportWrapperDetected: (info) => detected.push(info),
  });
  client.emit('packet', {}, { state: 'play', name: 'login' });
  client.emit('packet', { channel: 'minecraft:register', data: Buffer.alloc(64) }, { state: 'play', name: 'custom_payload' });
  assert.equal(diag.transportWrapperSuspected, null);

  for (let i = 0; i < 3; i++) {
    client.emit('packet', { channel: 'examplemod:transport_v1', data: Buffer.alloc(4096) }, { state: 'play', name: 'custom_payload' });
  }
  client.emit('packet', { batchSize: 1 }, { state: 'play', name: 'chunk_batch_finished' });
  assert.equal(detected.length, 1);
  assert.equal(detected[0].channel, 'examplemod:transport_v1');
  assert.equal(detected[0].packets, 3);
  assert.equal(detected[0].mapChunks, 0);

  // Once real map_chunk arrives, wrapper is no longer suspected.
  client.emit('packet', {}, { state: 'play', name: 'map_chunk' });
  assert.equal(diag.transportWrapperSuspected, null);

  // Parse errors are captured with packet id & length while preserving the throw.
  assert.throws(() => client.deserializer.parsePacketBuffer(Buffer.from([0x5c, 0x01, 0x02])));
  const summary = diag.summary();
  assert.equal(summary.totalParseErrors, 1);
  assert.equal(summary.recentParseErrors[0].packetId, '0x5c');
  assert.equal(summary.recentParseErrors[0].length, 3);

  diag.dispose();
  assert.equal(client.listenerCount('packet'), 0);
});

function fakeKeepAliveHarness() {
  let clock = 1000;
  let nextId = 1;
  const timers = new Map();
  const written = [];
  const errors = [];
  const ended = [];
  const client = Object.assign(new EventEmitter(), {
    state: 'configuration',
    ended: false,
    write(name, payload) { written.push({ name, payload }); },
    end(reason) { this.ended = true; ended.push(reason); this.emit('end', reason); },
  });
  client.on('error', (err) => errors.push(err));
  const setTimer = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { fn, ms, at: clock + ms });
    return id;
  };
  const clearTimer = (id) => { timers.delete(id); };
  const advanceTo = (target) => {
    clock = target;
    for (const [id, t] of [...timers.entries()]) {
      if (t.at <= clock) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  const advanceBy = (ms) => advanceTo(clock + ms);
  return { client, written, errors, ended, timers, setTimer, clearTimer, now: () => clock, advanceBy };
}

test('normalizeKeepAliveTimeoutMs accepts null, 0, and 1000..600000 integer ms and rejects invalid values', () => {
  assert.equal(normalizeKeepAliveTimeoutMs(undefined), null);
  assert.equal(normalizeKeepAliveTimeoutMs(null), null);
  assert.equal(normalizeKeepAliveTimeoutMs(''), null);
  assert.equal(normalizeKeepAliveTimeoutMs(0), 0);
  assert.equal(normalizeKeepAliveTimeoutMs(1000), 1000);
  assert.equal(normalizeKeepAliveTimeoutMs(180000), 180000);
  assert.equal(normalizeKeepAliveTimeoutMs(600000), 600000);
  for (const bad of [-1, 500, 999, 600001, 1500.5, NaN, Infinity, true, false, 'abc']) {
    assert.throws(() => normalizeKeepAliveTimeoutMs(bad), RangeError);
  }
});

test('installKeepAliveWatchdog keeps vanilla 30s timeout and adapts upward for long server keep_alive intervals', () => {
  // Vanilla 15s interval stays at 30000ms and still times out after 30s silence.
  const vanilla = fakeKeepAliveHarness();
  const vGuard = installKeepAliveWatchdog(vanilla.client, {
    now: vanilla.now, setTimer: vanilla.setTimer, clearTimer: vanilla.clearTimer,
  });
  vanilla.client.state = 'play';
  vanilla.client.emit('state', 'play');
  vanilla.advanceBy(15000);
  vanilla.client.emit('keep_alive', { keepAliveId: 1n });
  assert.equal(vGuard.effectiveTimeoutMs, 30000);
  assert.equal(vGuard.adapted, false);
  assert.deepEqual(vanilla.written, [{ name: 'keep_alive', payload: { keepAliveId: 1n } }]);
  vanilla.advanceBy(29999);
  assert.equal(vanilla.ended.length, 0);
  vanilla.advanceBy(1);
  assert.equal(vanilla.ended[0], 'keepAliveError');
  assert.match(vanilla.errors[0].message, /30000 milliseconds/);

  // PacketFixer 120s interval adapts above 120s before arming the first silence timer.
  const adaptedEvents = [];
  const pf = fakeKeepAliveHarness();
  const pfGuard = installKeepAliveWatchdog(pf.client, {
    now: pf.now, setTimer: pf.setTimer, clearTimer: pf.clearTimer,
    onAdapted: (info) => adaptedEvents.push(info),
  });
  pf.client.state = 'play';
  pf.client.emit('state', 'play');
  pf.advanceBy(120000);
  pf.client.emit('keep_alive', { keepAliveId: 10n });
  assert.equal(pfGuard.adapted, true);
  assert.equal(pfGuard.effectiveTimeoutMs, 195000);
  assert.equal(adaptedEvents.length, 1);
  assert.equal(adaptedEvents[0].previousMs, 30000);
  assert.equal(adaptedEvents[0].nextMs, 195000);
  // Past the old 150s failure mark: still alive and replies to the 2nd keep_alive at +120s.
  pf.advanceBy(120000);
  assert.equal(pf.ended.length, 0);
  pf.client.emit('keep_alive', { keepAliveId: 20n });
  assert.equal(pf.written.length, 2);
  pf.client.end('manual');
  assert.equal(pf.timers.size, 0);
  assert.equal(pf.client.listenerCount('keep_alive'), 0);
});

test('installKeepAliveWatchdog honors explicit timeoutMs and 0 disables timer while still echoing keep_alive', () => {
  const fixed = fakeKeepAliveHarness();
  const fGuard = installKeepAliveWatchdog(fixed.client, {
    timeoutMs: 45000, now: fixed.now, setTimer: fixed.setTimer, clearTimer: fixed.clearTimer,
  });
  fixed.client.state = 'play';
  fixed.client.emit('state', 'play');
  fixed.advanceBy(120000);
  fixed.client.emit('keep_alive', { keepAliveId: 7n });
  assert.equal(fGuard.autoAdapt, false);
  assert.equal(fGuard.effectiveTimeoutMs, 45000);
  fixed.advanceBy(44999);
  assert.equal(fixed.ended.length, 0);
  fixed.advanceBy(1);
  assert.equal(fixed.ended[0], 'keepAliveError');

  const disabled = fakeKeepAliveHarness();
  const dGuard = installKeepAliveWatchdog(disabled.client, {
    timeoutMs: 0, now: disabled.now, setTimer: disabled.setTimer, clearTimer: disabled.clearTimer,
  });
  disabled.client.state = 'play';
  disabled.client.emit('state', 'play');
  disabled.client.emit('keep_alive', { keepAliveId: 99n });
  assert.equal(dGuard.effectiveTimeoutMs, 0);
  assert.equal(disabled.timers.size, 0);
  assert.deepEqual(disabled.written, [{ name: 'keep_alive', payload: { keepAliveId: 99n } }]);
  disabled.advanceBy(600000);
  assert.equal(disabled.ended.length, 0);
  dGuard.dispose();
  assert.equal(disabled.client.listenerCount('keep_alive'), 0);
});
