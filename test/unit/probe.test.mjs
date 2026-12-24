import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyPing, classifyProbeFailure, resolveClientVersion, isMineflayerSupported, lookupVersion, protocolForVersion, versionForProtocol } from '../../src/legacy/core/probe.js';
import { flattenChat, parseHostPort } from '../../src/legacy/core/util.js';

const ping = (raw, extra = {}) => ({ ok: true, host: '127.0.0.1', port: 25565, latencyMs: 10, legacy: false, raw, version: raw.version, players: raw.players || {}, descriptionText: flattenChat(raw.description), ...extra });

test('flattenChat handles strings, JSON components and NBT compound reasons (NeoForge 1.21.1)', () => {
  assert.equal(flattenChat('hello'), 'hello');
  assert.equal(flattenChat({ text: 'a', extra: [{ text: 'b' }, { text: 'c' }] }), 'abc');
  assert.equal(flattenChat('{"text":"json","extra":[{"text":"!"}]}'), 'json!');
  const nbtReason = {
    type: 'compound',
    value: {
      with: { type: 'list', value: { type: 'string', value: ['21.1.248'] } },
      fallback: { type: 'string', value: 'You are trying to connect to a server that is running NeoForge, but you are not. Please install NeoForge Version: %s to connect to this server.' },
      translate: { type: 'string', value: 'neoforge.network.negotiation.failure.vanilla.client.not_supported' },
    },
  };
  assert.match(flattenChat(nbtReason), /install NeoForge Version: 21\.1\.248/);
});

test('classifyPing: vanilla server', () => {
  const c = classifyPing(ping({ version: { name: '1.21.1', protocol: 767 }, description: 'plain vanilla', players: { online: 0, max: 8 } }));
  assert.equal(c.family, 'vanilla');
  assert.equal(c.modded, false);
  assert.equal(c.hybrid, false);
  assert.equal(c.mcVersion, '1.21.1');
  assert.equal(c.protocol, 767);
});

test('classifyPing: NeoForge 1.21.1 status (isModded=true, no forgeData)', () => {
  const c = classifyPing(ping({ isModded: true, version: { name: '1.21.1', protocol: 767 }, description: 'modded test' }));
  assert.equal(c.family, 'neoforge');
  assert.equal(c.modded, true);
  assert.ok(c.evidence.some((e) => /isModded=true/.test(e)));
});

test('classifyPing: NeoForge forgeData channels, Forge, Youer, Paper 1.20.6 and explicit adapter markers', () => {
  const neo = classifyPing(ping({ version: { name: '1.21.1', protocol: 767 }, forgeData: { fmlNetworkVersion: 4, channels: ['neoforge:network'], mods: [{ modId: 'neoforge', modmarker: '21.1.248' }] } }));
  assert.equal(neo.family, 'neoforge');
  assert.equal(neo.modded, true);

  const forge = classifyPing(ping({ version: { name: '1.20.1', protocol: 763 }, forgeData: { fmlNetworkVersion: 3, channels: ['fml:handshake'], mods: [{ modId: 'forge', modmarker: '47.3.0' }] } }));
  assert.equal(forge.family, 'forge');
  assert.equal(forge.modded, true);

  const youer = classifyPing(ping({ version: { name: 'Youer 1.21.1', protocol: 767 }, description: '千灯纪 Youer test' }));
  assert.equal(youer.family, 'youer');
  assert.equal(youer.hybrid, true);

  const paper = classifyPing(ping({ version: { name: 'Paper 1.20.6', protocol: 766 }, description: 'A Paper server' }));
  assert.equal(paper.family, 'paper');
  assert.equal(paper.mcVersion, '1.20.6');

  const marked = classifyPing(ping({ version: { name: '1.21.1', protocol: 767 }, description: 'mock adapted [minecraftagentmux:adapter=mock-compat]' }));
  assert.deepEqual(marked.adapterMarkers, ['mock-compat']);
  assert.ok(marked.evidence.some((e) => /explicit adapter marker: mock-compat/.test(e)));

  const legacy = classifyPing({ ok: true, legacy: true, raw: { version: { name: '1.20.6', protocol: 766 }, players: { online: 1, max: 20 }, description: 'old' }, descriptionText: 'old', version: { name: '1.20.6', protocol: 766 }, players: { online: 1, max: 20 } });
  assert.equal(legacy.mcVersion, '1.20.6');
  assert.ok(legacy.evidence.some((e) => /legacy 1\.6 ping/.test(e)));
});

test('classifyPing: unreachable ping', () => {
  const c = classifyPing({ ok: false, error: { code: 'ECONNREFUSED', message: 'refused' } });
  assert.equal(c.family, 'unreachable');
  assert.equal(c.mcVersion, null);
});

test('classifyPing: canonical [minecraftagentmux:adapter=...] marker + legacy markers/aliases', () => {
  const canonical = classifyPing(ping({ version: { name: '1.21.1', protocol: 767 }, description: 'new [minecraftagentmux:adapter=minecraftagentmux-compat]' }));
  assert.deepEqual(canonical.adapterMarkers, ['minecraftagentmux-compat']);
  assert.ok(canonical.evidence.some((e) => /explicit adapter marker: minecraftagentmux-compat$/.test(e)));

  const legacyNamespace = classifyPing(ping({ version: { name: '1.21.1', protocol: 767 }, description: 'old namespace [mc-agent:adapter=azalea-bridge]' }));
  assert.deepEqual(legacyNamespace.adapterMarkers, ['azalea-bridge']);

  const legacyId = classifyPing(ping({ version: { name: '1.21.1', protocol: 767 }, description: 'old jar [mc-agent:adapter=mcagent-compat]' }));
  assert.deepEqual(legacyId.adapterMarkers, ['minecraftagentmux-compat']);
  assert.ok(legacyId.evidence.some((e) => /explicit adapter marker: minecraftagentmux-compat \(legacy alias "mcagent-compat"\)/.test(e)));

  const legacyIdInVersionName = classifyPing(ping({ version: { name: '1.21.1 [minecraftagentmux:adapter=mcagent-compat]', protocol: 767 }, description: 'old id' }));
  assert.deepEqual(legacyIdInVersionName.adapterMarkers, ['minecraftagentmux-compat']);
});

test('classifyPing: compat mod advertises its configured HTTP bridge port for auto-discovery', () => {
  const marked = classifyPing(ping({
    version: { name: '1.21.1', protocol: 767 },
    description: 'Hello\n[minecraftagentmux:adapter=minecraftagentmux-compat]\n[minecraftagentmux:bridge=21170]',
  }));
  assert.deepEqual(marked.adapterMarkers, ['minecraftagentmux-compat']);
  assert.equal(marked.bridgePort, 21170);
  assert.ok(marked.evidence.some((e) => /bridge port=21170/.test(e)));

  const legacy = classifyPing(ping({
    version: { name: '1.21.1', protocol: 767 },
    description: '[mc-agent:adapter=mock-compat] [mc-agent:bridge=25596]',
  }));
  assert.equal(legacy.bridgePort, 25596);

  const invalid = classifyPing(ping({
    version: { name: '1.21.1', protocol: 767 },
    description: '[minecraftagentmux:adapter=minecraftagentmux-compat] [minecraftagentmux:bridge=99999]',
  }));
  assert.equal(invalid.bridgePort, null);
});

test('classifyProbeFailure categories', () => {
  assert.equal(classifyProbeFailure('You are trying to connect to a server that is running NeoForge, but you are not.'), 'modded-reject');
  assert.equal(classifyProbeFailure('This server does not support vanilla clients as it has mandatory registry data maps: mekanism:chemical_attribute_cooled_coolant (mekanism:chemical)'), 'modded-reject');
  assert.equal(classifyProbeFailure('This server does not support vanilla clients as it has extended enums used in clientbound networking'), 'modded-reject');
  assert.equal(classifyProbeFailure('This server does not support vanilla clients as it has custom FeatureFlags'), 'modded-reject');
  assert.equal(classifyProbeFailure('You are not white-listed on this server!'), 'whitelist');
  assert.equal(classifyProbeFailure('Outdated client! Please use 1.21.1'), 'version-mismatch');
  assert.equal(classifyProbeFailure('kicked (empty reason)', undefined, { stage: 'configuration', modded: true }), 'modded-reject');
  assert.equal(classifyProbeFailure('kicked (empty reason)', undefined, { stage: 'configuration', modded: false }), 'rejected');
  assert.equal(classifyProbeFailure('', 'ETIMEDOUT'), 'timeout');
  assert.equal(classifyProbeFailure('socketClosed'), 'connection-closed');
  assert.equal(classifyProbeFailure('Online mode is enabled, please authenticate', undefined, {}), 'auth-required');
});

test('version helpers: 1.21.1 protocol 767 and Mineflayer support', () => {
  assert.equal(protocolForVersion('1.21.1'), 767);
  assert.deepEqual(lookupVersion('1.20.6'), { minecraftVersion: '1.20.6', protocol: 766, majorVersion: '1.20' });
  assert.equal(versionForProtocol(767).minecraftVersion, '1.21.1');
  assert.equal(isMineflayerSupported('1.21.1'), true);
  assert.equal(isMineflayerSupported('1.20.6'), true);
  assert.equal(isMineflayerSupported('99.99.99'), false);
  const resolved = resolveClientVersion({ requested: null, ping: ping({ version: { name: '1.21.1', protocol: 767 } }) });
  assert.equal(resolved.version, '1.21.1');
  assert.equal(resolved.supported, true);
  assert.equal(resolved.source, 'ping');
});

test('parseHostPort handles common forms', () => {
  assert.deepEqual(parseHostPort('127.0.0.1:25570'), { host: '127.0.0.1', port: 25570 });
  assert.deepEqual(parseHostPort('example.com'), { host: 'example.com', port: 25565 });
  assert.deepEqual(parseHostPort('minecraft://play.example.com:25566/path'), { host: 'play.example.com', port: 25566 });
  assert.equal(parseHostPort(''), null);
  assert.deepEqual(parseHostPort('[::1]:25570'), { host: '::1', port: 25570 });
});
