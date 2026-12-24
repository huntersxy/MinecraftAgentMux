import test from 'node:test';
import assert from 'node:assert/strict';
import { AdapterRegistry, createDefaultRegistry, genericMarkerAdapter } from '../../src/legacy/core/adapters.js';
import { decideMode, parseRequestedMode, describeDecision } from '../../src/legacy/core/router.js';

function mkProbe({
  family = 'vanilla',
  modded = false,
  hybrid = false,
  mcVersion = '1.21.1',
  protocol = 767,
  markers = [],
  pingOk = true,
  pingError = null,
  loginOutcome = 'joined',
  loginStage = 'spawn',
  failureKind = null,
  loginReason = null,
  software = null,
  supported = true,
} = {}) {
  return {
    host: '127.0.0.1',
    port: 25565,
    probedAt: new Date().toISOString(),
    durationMs: 100,
    ping: pingOk
      ? { ok: true, latencyMs: 10, version: { name: mcVersion, protocol }, players: { online: 0, max: 20 }, descriptionText: 'test' }
      : { ok: false, error: { code: 'ECONNREFUSED', message: pingError || 'connection refused' } },
    classification: {
      family,
      modded,
      hybrid,
      evidence: [`family=${family}`, ...(modded ? ['modded'] : [])],
      mcVersion,
      protocol,
      versionName: mcVersion,
      motd: 'test',
      adapterMarkers: markers,
      serverSoftware: software,
    },
    clientVersion: { version: mcVersion, protocol, source: 'ping', supported },
    loginProbe: pingOk && loginOutcome !== null ? { outcome: loginOutcome, stage: loginStage, failureKind, reason: loginReason, username: 'probe', version: mcVersion, protocol, durationMs: 500, events: [] } : null,
  };
}

const registry = createDefaultRegistry();
const config = { headlessmc: { enabled: true } };

test('ping-only routing uses supported protocol versions and explicit markers without claiming a login', () => {
  const pingOnly = (options) => decideMode({ registry, probe: mkProbe({ ...options, loginOutcome: null }), config });
  assert.equal(pingOnly({}).mode, 'mineflayer');
  assert.match(pingOnly({}).warning, /not tested/);
  assert.equal(pingOnly({ modded: true, markers: ['mcagent-compat'] }).mode, 'adapted:minecraftagentmux-compat');
  assert.equal(pingOnly({ modded: true }).mode, 'headlessmc');
  assert.equal(pingOnly({ supported: false }).mode, 'headlessmc');
});

test('auto routing respects disabled backends, account requirements and failed matchers', () => {
  const decide = (failureKind, auth = 'offline') => decideMode({
    registry, auth, config: { headlessmc: { enabled: false } },
    probe: mkProbe({ modded: true, markers: ['azalea-bridge'], loginOutcome: 'rejected', failureKind }),
  });
  assert.equal(decide('modded-reject').error.code, 'MODE_NOT_AVAILABLE');
  assert.equal(decide('auth-required').error.code, 'MODE_NOT_AVAILABLE');
  assert.equal(decide('auth-required', 'microsoft').mode, 'adapted:azalea-bridge');
  assert.equal(decide('whitelist').mode, 'adapted:azalea-bridge');
  const broken = new AdapterRegistry([{ id: 'broken', match() { throw new Error('broken'); } }]);
  assert.equal(decideMode({ registry: broken, probe: mkProbe() }).mode, 'mineflayer');
});

test('auto: vanilla + protocol bot joined -> mineflayer', () => {
  const d = decideMode({ probe: mkProbe({ family: 'vanilla' }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'mineflayer');
  assert.equal(d.backend, 'mineflayer');
  assert.equal(d.adapter, null);
  assert.equal(d.override, false);
  assert.match(d.reason, /accepted the Mineflayer protocol login probe/);
});

test('auto: NeoForge that accepts protocol bot -> adapted:neoforge-bot-compat', () => {
  const d = decideMode({ probe: mkProbe({ family: 'neoforge', modded: true }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'adapted:neoforge-bot-compat');
  assert.equal(d.backend, 'mineflayer');
  assert.equal(d.adapter, 'neoforge-bot-compat');
  assert.ok(d.evidence.some((e) => /server-side compat|no client-required/i.test(e)));
});

test('auto: NeoForge that rejects protocol bot (modded-reject) -> headlessmc', () => {
  const d = decideMode({
    probe: mkProbe({ family: 'neoforge', modded: true, loginOutcome: 'rejected', loginStage: 'configuration', failureKind: 'modded-reject', loginReason: 'You are trying to connect to a server that is running NeoForge, but you are not. Please install NeoForge Version: 21.1.248 to connect to this server.' }),
    registry,
    requestedMode: 'auto',
    config,
  });
  assert.equal(d.mode, 'headlessmc');
  assert.equal(d.backend, 'headlessmc');
  assert.match(d.reason, /modded neoforge server rejected/);
  assert.match(d.reason, /fallback to real headless client via HeadlessMC/);
});

test('auto: NeoForge mandatory registry data map rejection (config off / old mod) -> headlessmc', () => {
  const d = decideMode({
    probe: mkProbe({ family: 'neoforge', modded: true, loginOutcome: 'rejected', loginStage: 'configuration', failureKind: 'modded-reject', loginReason: 'This server does not support vanilla clients as it has mandatory registry data maps: mekanism:chemical_attribute_cooled_coolant (mekanism:chemical)' }),
    registry,
    requestedMode: 'auto',
    config,
  });
  assert.equal(d.mode, 'headlessmc');
  assert.equal(d.backend, 'headlessmc');
});

test('minecraftagentmux-compat adapter: modded 1.21.1 marker installs the modded declare_recipes bypass for probe/connect', () => {
  const p = mkProbe({ family: 'neoforge', modded: true, markers: ['minecraftagentmux-compat'], mcVersion: '1.21.1', protocol: 767 });
  const pre = registry.pickForProbe({ ping: p.ping, classification: p.classification });
  assert.equal(pre.id, 'minecraftagentmux-compat');
  assert.equal(typeof pre.install, 'function');
  const adapter = registry.get('minecraftagentmux-compat');
  const prep = adapter.prepare({ classification: p.classification, ping: p.ping, probe: p });
  assert.equal(typeof prep.install, 'function');
  // vanilla server with the same marker must not install modded recipe dropping
  const vanilla = mkProbe({ family: 'vanilla', modded: false, markers: ['minecraftagentmux-compat'] });
  assert.equal(registry.pickForProbe({ ping: vanilla.ping, classification: vanilla.classification }), null);
  assert.equal(adapter.prepare({ classification: vanilla.classification, ping: vanilla.ping, probe: vanilla }), null);
});

test('auto: Forge that rejects protocol bot -> headlessmc', () => {
  const d = decideMode({ probe: mkProbe({ family: 'forge', modded: true, loginOutcome: 'rejected', loginStage: 'configuration', failureKind: 'modded-reject', loginReason: 'This server has mods that require Forge to be installed on the client' }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'headlessmc');
});

test('auto: Youer hybrid server -> adapted:youer', () => {
  const d = decideMode({ probe: mkProbe({ family: 'youer', hybrid: true, software: 'Youer' }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'adapted:youer');
  assert.equal(d.backend, 'mineflayer');
  assert.equal(d.adapter, 'youer');
});

test('auto: Paper 1.20.6 -> adapted:paper-recipe-compat', () => {
  const p = mkProbe({ family: 'paper', mcVersion: '1.20.6', protocol: 766, software: 'Paper/Purpur/Spigot' });
  const pre = registry.pickForProbe({ ping: p.ping, classification: p.classification });
  assert.equal(pre.id, 'paper-recipe-compat');
  assert.equal(typeof pre.install, 'function');
  const d = decideMode({ probe: p, registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'adapted:paper-recipe-compat');
  assert.equal(d.backend, 'mineflayer');
});

test('auto: explicit adapter marker for an unregistered id -> adapted:<id> (generic protocol-bot profile)', () => {
  const d = decideMode({ probe: mkProbe({ family: 'neoforge', modded: true, markers: ['mock-compat'] }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'adapted:mock-compat');
  assert.equal(d.backend, 'mineflayer');
  assert.equal(d.adapter, 'mock-compat');
  assert.equal(registry.get('mock-compat'), null);
  const generic = genericMarkerAdapter('mock-compat');
  assert.equal(generic.match({ classification: { adapterMarkers: ['mock-compat'] } }).matched, true);
});

test('auto: explicit azalea-bridge marker -> registered azalea-bridge adapter (priority over generic signature)', () => {
  const d = decideMode({ probe: mkProbe({ family: 'neoforge', modded: true, markers: ['azalea-bridge'] }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'adapted:azalea-bridge');
  assert.equal(d.adapter, 'azalea-bridge');
});

test('auto: explicit minecraftagentmux-compat marker -> registered minecraftagentmux-compat adapter with marker + probe evidence', () => {
  const d = decideMode({ probe: mkProbe({ family: 'neoforge', modded: true, markers: ['minecraftagentmux-compat'] }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'adapted:minecraftagentmux-compat');
  assert.equal(d.backend, 'mineflayer');
  assert.equal(d.adapter, 'minecraftagentmux-compat');
  assert.equal(d.override, false);
  assert.ok(d.evidence.some((e) => /adapterMarkers|adapter=minecraftagentmux-compat|minecraftagentmux-compat/.test(e)));
  assert.ok(d.evidence.some((e) => /protocol login probe succeeded/.test(e)));
  assert.match(d.reason, /minecraftagentmux-compat/);
  const reg = registry.get('minecraftagentmux-compat');
  assert.ok(reg);
  assert.equal(reg.priority, 90);
  assert.equal(reg.backend, 'mineflayer');
});

test('manual override mode=adapted:minecraftagentmux-compat resolves the registered adapter', () => {
  const p = mkProbe({ family: 'neoforge', modded: true });
  const d = decideMode({ probe: p, registry, requestedMode: 'adapted:minecraftagentmux-compat', config });
  assert.equal(d.mode, 'adapted:minecraftagentmux-compat');
  assert.equal(d.backend, 'mineflayer');
  assert.equal(d.override, true);
  assert.equal(d.warning, null);
});

test('legacy mcagent-compat marker/id aliases still resolve to minecraftagentmux-compat', () => {
  const p = mkProbe({ family: 'neoforge', modded: true, markers: ['mcagent-compat'] });
  const pre = registry.pickForProbe({ ping: p.ping, classification: p.classification });
  assert.equal(pre.id, 'minecraftagentmux-compat');
  const d = decideMode({ probe: p, registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'adapted:minecraftagentmux-compat');
  assert.equal(d.adapter, 'minecraftagentmux-compat');
  assert.equal(registry.get('mcagent-compat').id, 'minecraftagentmux-compat');
  const manual = decideMode({ probe: p, registry, requestedMode: 'adapted:mcagent-compat', config });
  assert.equal(manual.mode, 'adapted:minecraftagentmux-compat');
  assert.equal(manual.adapter, 'minecraftagentmux-compat');
  assert.equal(manual.warning, null);
});

test('auto: vanilla + whitelist rejection -> mineflayer with warning', () => {
  const d = decideMode({ probe: mkProbe({ family: 'vanilla', loginOutcome: 'rejected', loginStage: 'configuration', failureKind: 'whitelist', loginReason: 'You are not white-listed on this server!' }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'mineflayer');
  assert.match(d.warning || '', /not whitelisted/);
});

test('auto: vanilla + online-mode auth required -> MODE_NOT_AVAILABLE error', () => {
  const d = decideMode({ probe: mkProbe({ family: 'vanilla', loginOutcome: 'rejected', loginStage: 'login', failureKind: 'auth-required', loginReason: 'Online mode is enabled' }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, null);
  assert.equal(d.error.code, 'MODE_NOT_AVAILABLE');
});

test('auto: vanilla unsupported Mineflayer version (login probe skipped) -> headlessmc', () => {
  const d = decideMode({ probe: mkProbe({ family: 'vanilla', mcVersion: '99.1', protocol: 9999, loginOutcome: 'skipped', failureKind: 'unsupported-version', supported: false }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'headlessmc');
});

test('auto: plain vanilla plugin kick / connection failure -> headlessmc fallback', () => {
  const d = decideMode({ probe: mkProbe({ family: 'vanilla', loginOutcome: 'rejected', loginStage: 'play', failureKind: 'rejected', loginReason: 'Kicked by plugin' }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, 'headlessmc');
});

test('auto: unreachable server -> SERVER_UNREACHABLE error', () => {
  const d = decideMode({ probe: mkProbe({ pingOk: false, loginOutcome: null }), registry, requestedMode: 'auto', config });
  assert.equal(d.mode, null);
  assert.equal(d.error.code, 'SERVER_UNREACHABLE');
});

test('manual overrides: mineflayer / headlessmc / adapted:<id> / invalid', () => {
  const p = mkProbe({ family: 'neoforge', modded: true, loginOutcome: 'rejected', loginStage: 'configuration', failureKind: 'modded-reject', loginReason: 'You are trying to connect to a server that is running NeoForge, but you are not.' });
  const mf = decideMode({ probe: p, registry, requestedMode: 'mineflayer', config });
  assert.equal(mf.mode, 'mineflayer');
  assert.equal(mf.override, true);
  assert.match(mf.warning, /probe indicates the protocol bot could not log in/);

  const hm = decideMode({ probe: p, registry, requestedMode: 'headlessmc', config });
  assert.equal(hm.mode, 'headlessmc');
  assert.equal(hm.override, true);

  const ad = decideMode({ probe: p, registry, requestedMode: 'adapted:azalea-bridge', config });
  assert.equal(ad.mode, 'adapted:azalea-bridge');
  assert.equal(ad.backend, 'mineflayer');
  assert.equal(ad.adapter, 'azalea-bridge');
  assert.equal(ad.override, true);

  const custom = decideMode({ probe: p, registry, requestedMode: 'adapted:my-custom', config });
  assert.equal(custom.mode, 'adapted:my-custom');
  assert.match(custom.warning, /not registered/);

  const bad = decideMode({ probe: p, registry, requestedMode: 'warp-drive', config });
  assert.equal(bad.error.code, 'INVALID_ARGS');

  const badId = parseRequestedMode('adapted:');
  assert.equal(badId.kind, 'invalid');
});

test('manual headlessmc can be chosen even when ping fails (router lets connect attempt proceed)', () => {
  const d = decideMode({ probe: mkProbe({ pingOk: false, loginOutcome: null }), registry, requestedMode: 'headlessmc', config });
  assert.equal(d.mode, 'headlessmc');
  assert.equal(d.override, true);
  assert.match(d.warning, /server ping failed|unreachable/i);
});

test('headlessmc disabled by config -> MODE_NOT_AVAILABLE for manual headlessmc', () => {
  const d = decideMode({ probe: mkProbe(), registry, requestedMode: 'headlessmc', config: { headlessmc: { enabled: false } } });
  assert.equal(d.error.code, 'MODE_NOT_AVAILABLE');
});

test('describeDecision exposes stable fields', () => {
  const d = decideMode({ probe: mkProbe(), registry, requestedMode: 'auto', config });
  const s = describeDecision(d);
  for (const k of ['requestedMode', 'mode', 'backend', 'adapter', 'reason', 'confidence', 'evidence', 'probeDigest']) assert.ok(k in s, k);
});

test('custom adapter registration and duplicate/invalid ids', () => {
  const reg = new AdapterRegistry([]);
  reg.register({ id: 'acme-compat', title: 'ACME', match: (ctx) => (ctx.classification.adapterMarkers.includes('acme-compat') ? { matched: true, confidence: 0.9, evidence: ['marker acme'], reason: 'acme' } : null) });
  const matches = reg.match({ classification: { adapterMarkers: ['acme-compat'], modded: false }, probe: { loginProbe: { outcome: 'joined' } } });
  assert.equal(matches[0].id, 'acme-compat');
  assert.throws(() => reg.register({ id: 'acme-compat' }), /already registered/);
  assert.throws(() => reg.register({ id: 'Bad ID' }), /Invalid adapter id/);
  assert.equal(reg.list().length, 1);
});
