/**
 * E2E — mandatory registry data map support on the isolated playground copy.
 *
 * Target: playground/server-registry-test (copy of the 19-mod playground server,
 * 127.0.0.1:25575, RCON 25595) with MinecraftAgentMux-Compat 0.2.1. NEVER touches the live
 * 25565 server.
 *
 * Verifies through the unified minecraft-agent-mux MCP server (dedicated port/cache):
 *  - auto routing -> adapted:minecraftagentmux-compat; protocol bot joins/spawns without a client JVM
 *  - server skips mandatory registry data maps (Mekanism chemical_attribute_*),
 *    extended clientbound enums and custom feature flags ONLY for OTHER connections
 *  - /mcagent status|payloads|datamaps|help|version|where|players|nearby JSON + menu
 *  - data map/enum skip logs are deduplicated per id; no severe server errors
 *  - real play actions: move, look, dig, place, hotbar, chat, observe
 *  - official playground server (25565) is not started/touched by this test (isolated copy only)
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { Recorder, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, waitForLog, waitFor, readText, tail, ROOT, SCREENSHOTS } from './lib.mjs';
import { sleep } from '../../src/legacy/core/util.js';
import { rconExec } from '../../playground/scripts/rcon.mjs';

const PORT = Number(process.env.MC_AGENT_TEST_PORT || 8791);
const TARGET = '127.0.0.1:25575';
const USERNAME = 'RegBot';
const PREFIX = '[mcagent:json] ';
const COPY_DIR = path.join(ROOT, 'playground', 'server-registry-test');
const SERVER_LOG = path.join(ROOT, 'evidence', 'logs', 'playground-registry-test-server.log');
const COPY_PROPS = path.join(COPY_DIR, 'server.properties');
const OFFICIAL_DIR = path.join(ROOT, 'playground', 'server');
const rec = new Recorder('e2e-playground-registry');

let mcp;
let clientWrap;
let copyServerPid = null;
let officialPid = null;
let rconPassword = '';
let rconPort = 25595;

function tcpOpen(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port });
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => finish(false));
    s.on('connect', () => finish(true));
    s.on('error', () => finish(false));
  });
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readProperties(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
    }
  } catch {
    /* ignore */
  }
  return out;
}

async function rcon(command) {
  const out = await rconExec(command, { host: '127.0.0.1', port: rconPort, password: rconPassword, timeoutMs: 9000 });
  return String(out || '').trim();
}

function extractJson(payload) {
  const entries = payload?.chatLog || [];
  const out = [];
  for (const e of entries) {
    const text = typeof e === 'string' ? e : e?.text;
    if (typeof text !== 'string') continue;
    const idx = text.indexOf(PREFIX);
    if (idx < 0) continue;
    const raw = text.slice(idx + PREFIX.length).trim();
    try {
      out.push({ raw, json: JSON.parse(raw) });
    } catch {
      /* ignore truncated/non-JSON */
    }
  }
  return out;
}

async function logsSnapshot(client) {
  const res = await callTool(client, 'mc_logs', { lines: 300 });
  const entries = res.payload?.chatLog || [];
  return { res, jsonLines: extractJson(res.payload), texts: entries.map((e) => (typeof e === 'string' ? e : e?.text || '')) };
}

async function waitForNewJson(client, beforeCount, predicate = null, timeoutMs = 6000) {
  let found = null;
  await waitFor(async () => {
    const snap = await logsSnapshot(client);
    if (snap.jsonLines.length > beforeCount) {
      for (const entry of snap.jsonLines.slice(beforeCount)) {
        if (!predicate || predicate(entry.json)) {
          found = entry;
          break;
        }
      }
    }
    return found;
  }, timeoutMs, 150);
  return found;
}

async function commandJson(client, command, predicate = null, timeoutMs = 6000) {
  const before = await logsSnapshot(client);
  const chat = await callTool(client, 'mc_chat', { message: command });
  const entry = await waitForNewJson(client, before.jsonLines.length, predicate, timeoutMs);
  return { chat, entry, before };
}

function countMatches(text, regex) {
  return (text.match(regex) || []).length;
}

const MANDATORY_DATAMAPS = [
  'mekanism:chemical_attribute_cooled_coolant',
  'mekanism:chemical_attribute_heated_coolant',
  'mekanism:chemical_attribute_fuel',
  'mekanism:chemical_attribute_radioactivity',
  'mekanism:chemical_solid_tag',
];

try {
  console.log('== playground registry data map e2e ==');
  const copyProps = readProperties(COPY_PROPS);
  rconPassword = copyProps['rcon.password'] || '';
  rconPort = Number(copyProps['rcon.port'] || 25595);
  rec.check('test server port 25575 reachable', await tcpOpen('127.0.0.1', 25575), '127.0.0.1:25575');
  const officialPortBefore = await tcpOpen('127.0.0.1', 25565);
  const officialJarNewBefore = fs.existsSync(path.join(OFFICIAL_DIR, 'mods', 'minecraftagentmux-compat-0.2.1.jar'));
  const officialJarOldBefore = fs.existsSync(path.join(OFFICIAL_DIR, 'mods')) && fs.readdirSync(path.join(OFFICIAL_DIR, 'mods')).some((f) => /^mcagent-compat-.*\.jar$/.test(f));
  rec.step('official playground server state before test (not used by this test)', { port25565Open: officialPortBefore, newJar: officialJarNewBefore, legacyJar: officialJarOldBefore });
  rec.check('test is isolated to port 25575 / RCON 25595 (does not require the live 25565 server)', TARGET === '127.0.0.1:25575' && rconPort === 25595, { target: TARGET, rconPort });
  try {
    copyServerPid = JSON.parse(fs.readFileSync(path.join(ROOT, 'run', 'pids', 'playground-registry-test.json'), 'utf8')).pid;
  } catch {
    /* handled in checks below */
  }
  rec.check('copy test server pid is running', isAlive(copyServerPid), copyServerPid);
  rec.check('official playground server mods/ has MinecraftAgentMux-Compat 0.2.1 jar and no legacy mcagent-compat jar', officialJarNewBefore && !officialJarOldBefore, { officialJarNewBefore, officialJarOldBefore });

  mcp = await startMcpServer({
    port: PORT,
    tag: 'playground-registry',
    extraEnv: { MC_AGENT_CACHE_FILE: path.join(ROOT, 'run', 'state', 'server-cache-playground-registry.json') },
  });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-playground-registry');
  const { client } = clientWrap;

  // ---------- basic MCP + adapter metadata ----------
  const tools = await client.listTools();
  rec.check('MCP tools/list exposes mc_* tools', tools.tools.length >= 20, `${tools.tools.length} tools`);
  let r = await callTool(client, 'mc_status', {});
  rec.check('mc_status idle ok', r.ok && r.payload?.connected === false, r.payload?.error);
  r = await callTool(client, 'mc_cache', { clear: true });
  rec.check('dedicated test cache cleared', r.ok && r.payload?.cleared === true);
  r = await callTool(client, 'mc_adapters', {});
  const compatAdapter = (r.payload?.adapters || []).find((a) => a.id === 'minecraftagentmux-compat');
  rec.check('mc_adapters lists minecraftagentmux-compat with data map / datamaps / recipe notes', r.ok && !!compatAdapter && /data maps/i.test(`${compatAdapter.description} ${compatAdapter.notes}`) && /datamaps/i.test(`${compatAdapter.description} ${compatAdapter.notes}`), compatAdapter);

  const baseline = summarizeProcesses(listProcesses());
  rec.step('process baseline', baseline);
  rec.check('process baseline contains the copy test server and no headlessmc', baseline.javaCount >= 1 && baseline.headlessmcCount === 0 && baseline.javaPids.includes(copyServerPid), baseline);

  // ---------- probe ----------
  const probe = await callTool(client, 'mc_probe', { hostPort: TARGET });
  const d = probe.payload?.decision || {};
  const p = probe.payload?.probe || {};
  rec.step('mc_probe', {
    decision: d,
    classification: p.classification,
    loginProbe: p.loginProbe,
    preProbeAdapter: p.preProbeAdapter,
    probeDurationMs: probe.payload?.probeDurationMs,
  });
  rec.check('probe auto -> mode=adapted:minecraftagentmux-compat, backend=mineflayer, adapter=minecraftagentmux-compat', probe.ok && d.mode === 'adapted:minecraftagentmux-compat' && d.backend === 'mineflayer' && d.adapter === 'minecraftagentmux-compat', d.reason || probe.payload?.error);
  rec.check('probe SLP sees NeoForge 1.21.1 + minecraftagentmux-compat marker', p.classification?.modded === true && p.classification?.family === 'neoforge' && p.classification?.mcVersion === '1.21.1' && (p.classification?.adapterMarkers || []).includes('minecraftagentmux-compat'), p.classification?.adapterMarkers);
  rec.check('probe login probe joined at spawn (no mandatory-data-map rejection)', p.loginProbe?.outcome === 'joined' && p.loginProbe?.stage === 'spawn' && p.loginProbe?.failureKind === null, p.loginProbe);
  rec.check('probe pre-probe adapter installed modded recipe bypass (minecraftagentmux-compat)', p.preProbeAdapter === 'minecraftagentmux-compat', p.preProbeAdapter);
  rec.check('probe evidence includes marker + modded + successful login probe', (d.evidence || []).some((e) => /adapter marker: minecraftagentmux-compat/.test(e)) && (d.evidence || []).some((e) => /status\.isModded=true/.test(e)) && (d.evidence || []).some((e) => /Mineflayer login probe: joined/.test(e)), d.evidence);
  rec.check('server log shows minecraftagentmux-compat v0.2.1 ready + registry checks (5 mandatory data maps, 6 extended enums)', !!(await waitForLog(SERVER_LOG, /\[minecraftagentmux-compat\] v0\.2\.1 ready: adapterId=minecraftagentmux-compat marker=\[minecraftagentmux:adapter=minecraftagentmux-compat\]/, 4000)) && /registry checks: dataMaps=\d+ mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0/.test(readText(SERVER_LOG)), (readText(SERVER_LOG).match(/\[minecraftagentmux-compat\] v0\.2\.1 ready[^\n]*/) || [])[0]);
  const bootLog = readText(SERVER_LOG);
  rec.check('server log shows dataMapAdmission/enumAdmission/featureFlagAdmission=true', /dataMapAdmission=true enumAdmission=true featureFlagAdmission=true/.test(bootLog));

  // ---------- connect (auto -> adapted:minecraftagentmux-compat) ----------
  const conn = await callTool(client, 'mc_connect', { hostPort: TARGET, username: USERNAME });
  const c = conn.payload || {};
  rec.step('mc_connect', {
    mode: c.mode,
    backend: c.backend,
    adapter: c.adapter,
    fromCache: c.fromCache,
    connectDurationMs: c.connectDurationMs,
    processModel: c.processModel,
    decision: c.decision,
  });
  rec.check('mc_connect auto -> adapted:minecraftagentmux-compat (protocol bot, no client)', conn.ok && c.mode === 'adapted:minecraftagentmux-compat' && c.backend === 'mineflayer' && c.adapter === 'minecraftagentmux-compat', c.error || c.mode);
  rec.check('mc_connect reused cached probe decision (fromCache=true)', c.fromCache === true);
  rec.check('mc_connect processModel.launchesGameClient=false', c.processModel?.launchesGameClient === false, c.processModel);
  const afterConnect = summarizeProcesses(listProcesses());
  rec.step('processes after connect', afterConnect);
  rec.check('no new Java JVM started (no game client) and no headlessmc process', afterConnect.javaCount === baseline.javaCount && afterConnect.javaPids.slice().sort().join(',') === baseline.javaPids.slice().sort().join(',') && afterConnect.headlessmcCount === 0, { before: baseline.javaPids, after: afterConnect.javaPids });
  rec.check('server log shows RegBot joined the game', !!(await waitForLog(SERVER_LOG, /RegBot joined the game/, 9000)));

  // ---------- state / observe / chat ----------
  const st = await callTool(client, 'mc_state', {});
  rec.step('mc_state', st.payload);
  rec.check('mc_state inWorld, username RegBot, numeric position, serverBrand neoforge', st.ok && st.payload?.inWorld === true && st.payload?.username === USERNAME && typeof st.payload?.position?.x === 'number' && /neoforge/i.test(String(st.payload?.game?.serverBrand)), { pos: st.payload?.position, brand: st.payload?.game?.serverBrand });
  rec.check('modded 1.21.1 declare_recipes frame was dropped client-side (recipeBypass skippedPackets>=1)', st.payload?.recipeBypass?.enabled === true && st.payload?.recipeBypass?.skippedPackets >= 1, st.payload?.recipeBypass);

  const obs = await callTool(client, 'mc_observe', { radius: 5, chatLimit: 10 });
  rec.step('mc_observe', {
    state: obs.payload?.state?.position,
    nonAir: obs.payload?.nearbyBlocks?.nonAir,
    topBlocks: obs.payload?.nearbyBlocks?.counts ? Object.entries(obs.payload.nearbyBlocks.counts).slice(0, 10) : null,
    entities: obs.payload?.nearbyEntities?.total,
    inventory: obs.payload?.inventory?.items?.length,
  });
  rec.check('mc_observe in modded playground world (blocks>0, state inWorld, inventory + chat arrays)', obs.ok && obs.payload?.nearbyBlocks?.nonAir > 0 && obs.payload?.state?.inWorld === true && !!obs.payload?.inventory && Array.isArray(obs.payload?.chat), { nonAir: obs.payload?.nearbyBlocks?.nonAir });

  const chatRes = await callTool(client, 'mc_chat', { message: 'hello from minecraftagentmux-compat registry e2e' });
  rec.check('mc_chat works on the 19-mod server', chatRes.ok && chatRes.payload?.sent === true);
  rec.check('server log shows <RegBot> hello from minecraftagentmux-compat registry e2e', !!(await waitForLog(SERVER_LOG, /<RegBot> hello from minecraftagentmux-compat registry e2e/, 7000)));

  // ---------- /mcagent JSON commands ----------
  const statusCmd = await commandJson(client, '/mcagent status', (j) => j?.mod === 'minecraftagentmux_compat' && j?.stats);
  rec.step('/mcagent status', statusCmd.entry?.json);
  const sj = statusCmd.entry?.json || {};
  rec.check('/mcagent status returns 0.2.1 JSON with new config defaults + stats', !!statusCmd.entry && sj.ok === true && sj.mod === 'minecraftagentmux_compat' && sj.version === '0.2.1' && sj.adapter === 'minecraftagentmux-compat' && sj.config?.ignoreMandatoryRegistryDataMaps === true && sj.config?.ignoreExtendedClientboundEnums === true && sj.config?.ignoreCustomFeatureFlags === true && sj.config?.admitVanillaClients === true, sj.config);
  rec.check('/mcagent status stats count data map + enum bypasses', sj.stats?.dataMapNegotiationsBypassed >= 1 && sj.stats?.mandatoryDataMapsSkipped >= 5 && sj.stats?.extensibleEnumChecksBypassed >= 1 && sj.stats?.extensibleEnumsSkipped >= 6, sj.stats);
  const topMaps = sj.topDataMaps || [];
  rec.check('/mcagent status topDataMaps lists all 5 Mekanism mandatory data maps (registry mekanism:chemical)', MANDATORY_DATAMAPS.every((id) => topMaps.some((m) => m.id === id && m.registry === 'mekanism:chemical' && m.mandatory === true && m.count >= 1)), topMaps);
  rec.check('/mcagent status topExtensibleEnums lists extended clientbound enums', (sj.topExtensibleEnums || []).length >= 6 && (sj.topExtensibleEnums || []).some((e) => /DamageEffects/.test(e.id || '')), (sj.topExtensibleEnums || []).map((e) => e.id));
  rec.check('/mcagent status sessions include RegBot compatBypass=true', (sj.sessions || []).some((s) => s.name === USERNAME && s.compatBypass === true), sj.sessions);
  rec.check('/mcagent status capabilities advertise data map admission + observability + new SLP marker', sj.capabilities?.ignoreMandatoryRegistryDataMaps === true && sj.capabilities?.dataMapObservability === true && sj.capabilities?.admitVanillaProtocolClients === true && sj.capabilities?.slpMarker === '[minecraftagentmux:adapter=minecraftagentmux-compat]', sj.capabilities);

  const payloadsCmd = await commandJson(client, '/mcagent payloads', (j) => Array.isArray(j?.dataMaps) && Array.isArray(j?.requiredComponents));
  rec.step('/mcagent payloads (summary)', {
    totals: payloadsCmd.entry?.json?.totals,
    dataMaps: payloadsCmd.entry?.json?.dataMaps,
    extensibleEnums: (payloadsCmd.entry?.json?.extensibleEnums || []).map((e) => e.id),
    requiredCount: payloadsCmd.entry?.json?.requiredComponents?.length,
    outboundTop: (payloadsCmd.entry?.json?.outbound || []).slice(0, 12),
    inboundTop: (payloadsCmd.entry?.json?.inbound || []).slice(0, 8),
  });
  const pj = payloadsCmd.entry?.json || {};
  rec.check('/mcagent payloads dataMaps records all 5 mandatory Mekanism data maps', MANDATORY_DATAMAPS.every((id) => (pj.dataMaps || []).some((m) => m.id === id && m.registry === 'mekanism:chemical' && m.mandatory === true && m.count >= 1)), pj.dataMaps);
  rec.check('/mcagent payloads extensibleEnums records 6 extended clientbound enums', (pj.extensibleEnums || []).length >= 6 && (pj.extensibleEnums || []).some((e) => /DamageEffects/.test(e.id)), (pj.extensibleEnums || []).map((e) => e.id));
  rec.check('/mcagent payloads still records skipped required channels + dropped clientbound payloads', (pj.requiredComponents || []).length >= 4 && (pj.outbound || []).length >= 1 && pj.totals?.requiredComponentSkips >= 100 && pj.totals?.clientboundPayloadsDropped >= 1, { required: pj.requiredComponents?.length, outbound: pj.outbound?.length, totals: pj.totals });

  const datamapsCmd = await commandJson(client, '/mcagent datamaps', (j) => Array.isArray(j?.skipped) && j?.config);
  rec.step('/mcagent datamaps', datamapsCmd.entry?.json);
  const dj = datamapsCmd.entry?.json || {};
  rec.check('/mcagent datamaps lists 5 skipped mandatory data maps + enum/flag config', dj.ok === true && dj.config?.ignoreMandatoryRegistryDataMaps === true && dj.config?.ignoreExtendedClientboundEnums === true && dj.config?.ignoreCustomFeatureFlags === true && (dj.skipped || []).length === 5 && MANDATORY_DATAMAPS.every((id) => (dj.skipped || []).some((m) => m.id === id && m.registry === 'mekanism:chemical')), { config: dj.config, skipped: (dj.skipped || []).map((m) => m.id) });
  rec.check('/mcagent datamaps reports extensibleEnums >=6 and customFeatureFlags=0', (dj.extensibleEnums || []).length >= 6 && (dj.customFeatureFlags || []).length === 0, { enums: (dj.extensibleEnums || []).length, flags: (dj.customFeatureFlags || []).length });

  const helpCmd = await commandJson(client, '/mcagent help', (j) => Array.isArray(j?.commands));
  rec.check('/mcagent help lists datamaps + payloads + menu commands', (helpCmd.entry?.json?.commands || []).some((x) => /\/mcagent datamaps/.test(x.usage)) && (helpCmd.entry?.json?.commands || []).some((x) => /\/mcagent payloads/.test(x.usage)) && (helpCmd.entry?.json?.commands || []).some((x) => /\/mcagent menu/.test(x.usage)), (helpCmd.entry?.json?.commands || []).map((x) => x.usage));

  const versionCmd = await commandJson(client, '/mcagent version', (j) => j?.mod === 'minecraftagentmux_compat' && j?.version);
  rec.check('/mcagent version returns 0.2.1 adapter/marker JSON', versionCmd.entry?.json?.version === '0.2.1' && versionCmd.entry?.json?.adapter === 'minecraftagentmux-compat' && versionCmd.entry?.json?.marker === '[minecraftagentmux:adapter=minecraftagentmux-compat]', versionCmd.entry?.json);

  const whereCmd = await commandJson(client, '/mcagent where', (j) => j?.name === USERNAME && j?.dimension);
  rec.check('/mcagent where returns RegBot position/dimension/health', whereCmd.entry?.json?.ok === true && whereCmd.entry?.json?.name === USERNAME && /overworld/.test(whereCmd.entry?.json?.dimension || '') && typeof whereCmd.entry?.json?.x === 'number', whereCmd.entry?.json);

  const playersCmd = await commandJson(client, '/mcagent players', (j) => Array.isArray(j?.players));
  rec.check('/mcagent players lists RegBot compat=true', (playersCmd.entry?.json?.players || []).some((pl) => pl.name === USERNAME && pl.compat === true), playersCmd.entry?.json?.players);

  const nearbyCmd = await commandJson(client, '/mcagent nearby 2', (j) => j?.radius === 2 && Array.isArray(j?.topBlocks));
  rec.check('/mcagent nearby 2 returns block histogram (nonAir>0)', nearbyCmd.entry?.json?.nonAir > 0 && (nearbyCmd.entry?.json?.topBlocks || []).length > 0, nearbyCmd.entry?.json);

  // ---------- standard 9x6 menu ----------
  const beforeMenu = await logsSnapshot(client);
  const menuChat = await callTool(client, 'mc_chat', { message: '/mcagent menu' });
  const menuAck = await waitForNewJson(client, beforeMenu.jsonLines.length, (j) => j?.action === 'menu_opened', 5000);
  rec.check('/mcagent menu opens standard minecraft:generic_9x6 menu', menuChat.ok && menuAck?.json?.ok === true && menuAck.json.menuType === 'minecraft:generic_9x6' && typeof menuAck.json.windowId === 'number', menuAck?.json || 'no ack');
  const winScreen = await waitFor(async () => {
    const s = await callTool(client, 'mc_screen', {});
    return s.ok && s.payload?.screen ? s : null;
  }, 5000, 200);
  rec.step('menu screen summary', winScreen ? { screen: winScreen.payload.screen, title: winScreen.payload.title, slots: winScreen.payload.slots?.length, s45: winScreen.payload.slots?.[45]?.item, s46: winScreen.payload.slots?.[46]?.item, s47: winScreen.payload.slots?.[47]?.item } : null);
  const slotItem = (scr, idx) => scr?.payload?.slots?.[idx]?.item || null;
  rec.check('mc_screen returns 90-slot generic_9x6 menu for /mcagent menu', !!winScreen && String(winScreen.payload.screen) === 'minecraft:generic_9x6' && winScreen.payload.title === 'MinecraftAgentMux-Compat' && winScreen.payload.slots?.length === 90, { screen: winScreen?.payload?.screen, slots: winScreen?.payload?.slots?.length });
  rec.check('menu display slots 45-47 show data_map / enum / feature_flag bypass counters', /data_map_skips=[1-9]/.test(String(slotItem(winScreen, 45)?.customName || '')) && /enum_checks_bypassed=[1-9]/.test(String(slotItem(winScreen, 46)?.customName || '')) && /feature_flag_checks_bypassed=/.test(String(slotItem(winScreen, 47)?.customName || '')), { s45: slotItem(winScreen, 45), s46: slotItem(winScreen, 46), s47: slotItem(winScreen, 47) });
  try {
    if (winScreen) fs.writeFileSync(path.join(SCREENSHOTS, 'playground-registry-menu-screen.json'), JSON.stringify({ capturedAt: new Date().toISOString(), note: '/mcagent menu mc_screen on 127.0.0.1:25575 (MinecraftAgentMux-Compat 0.2.1)', mc_screen: winScreen.payload }, null, 2));
  } catch {}
  const beforeMenuPayloads = await logsSnapshot(client);
  const payloadsClick = await callTool(client, 'mc_click', { slot: 3 });
  const payloadsAck = await waitForNewJson(client, beforeMenuPayloads.jsonLines.length, (j) => Array.isArray(j?.dataMaps) && Array.isArray(j?.requiredComponents), 5000);
  rec.check('menu action slot 3 (payloads) returns JSON including dataMaps', payloadsClick.ok && MANDATORY_DATAMAPS.every((id) => (payloadsAck?.json?.dataMaps || []).some((m) => m.id === id)), (payloadsAck?.json?.dataMaps || []).map((m) => m.id));
  const beforeClose = await logsSnapshot(client);
  const closeClick = await callTool(client, 'mc_click', { slot: 53 });
  const closeAck = await waitForNewJson(client, beforeClose.jsonLines.length, (j) => j?.action === 'close', 5000);
  await sleep(400);
  const scrClosed = await callTool(client, 'mc_screen', {});
  rec.check('menu action slot 53 (close) closes the menu', closeClick.ok && closeAck?.json?.ok === true && scrClosed.payload?.screen === null, { ack: closeAck?.json?.action, screen: scrClosed.payload?.screen });

  // ---------- real play actions on a controlled stone platform ----------
  const st0 = await callTool(client, 'mc_state', {});
  const pos0 = st0.payload?.position || { x: 91.5, y: 77, z: -45.5 };
  const px = Math.floor(pos0.x);
  const pz = Math.floor(pos0.z);
  const groundY = Math.floor(pos0.y) + 20;
  const platform = `fill ${px - 6} ${groundY} ${pz - 6} ${px + 6} ${groundY} ${pz + 6} minecraft:stone`;
  const clearAir = `fill ${px - 6} ${groundY + 1} ${pz - 6} ${px + 6} ${groundY + 5} ${pz + 6} minecraft:air`;
  rec.step('platform setup (RCON)', { px, pz, groundY, platform, clearAir });
  await rcon(platform);
  await rcon(clearAir);
  await rcon(`tp ${USERNAME} ${px + 0.5} ${groundY + 1} ${pz + 0.5} 0 0`);
  await sleep(1200);
  const stPlat = await callTool(client, 'mc_state', {});
  const posP = stPlat.payload?.position || {};
  rec.check('bot is on the controlled stone platform near spawn (RCON tp)', stPlat.ok && Math.abs((posP.x ?? 0) - (px + 0.5)) < 1.2 && Math.abs((posP.z ?? 0) - (pz + 0.5)) < 1.2 && Math.abs((posP.y ?? 0) - (groundY + 1)) < 1.5, { posP, expected: { x: px + 0.5, y: groundY + 1, z: pz + 0.5 } });

  // move
  let move = null;
  let yawUsed = null;
  for (const yaw of [0, 90, 180, -90]) {
    await callTool(client, 'mc_look', { yaw, pitch: 0 });
    move = await callTool(client, 'mc_move', { forward: 1, jump: true, ticks: 12 });
    if (move.ok && (move.payload?.movedDistance ?? 0) > 0.3) {
      yawUsed = yaw;
      break;
    }
  }
  rec.step('mc_move', { yawUsed, start: move?.payload?.start, end: move?.payload?.end, movedDistance: move?.payload?.movedDistance, ms: move?.ms });
  rec.check('mc_move moves the protocol bot (>0.3 blocks in 12 ticks)', move?.ok && move?.payload?.movedDistance > 0.3, { moved: move?.payload?.movedDistance, start: move?.payload?.start, end: move?.payload?.end, yawUsed });

  const look = await callTool(client, 'mc_look', { yaw: 180, pitch: 5 });
  rec.check('mc_look yaw≈180 pitch≈5 works', look.ok && Math.abs(look.payload?.yawDeg - 180) < 1.5, { yawDeg: look.payload?.yawDeg, pitchDeg: look.payload?.pitchDeg });

  // return to platform center for dig/place
  await rcon(`tp ${USERNAME} ${px + 0.5} ${groundY + 1} ${pz + 0.5} 0 0`);
  await sleep(700);

  // dig a block placed by the console (client-side + server-side verify)
  const digX = px + 2;
  const digY = groundY + 2;
  const digZ = pz;
  await rcon(`setblock ${digX} ${digY} ${digZ} minecraft:dirt`);
  await sleep(400);
  const dig = await callTool(client, 'mc_interact', { action: 'dig_block', x: digX, y: digY, z: digZ, timeoutMs: 20000 });
  rec.step('mc_interact dig_block', dig.payload);
  rec.check('mc_interact dig_block breaks the target block (dirt -> air)', dig.ok && dig.payload?.broken === true && dig.payload?.blockBefore === 'dirt' && dig.payload?.blockAfter === 'air', { action: dig.payload?.action, before: dig.payload?.blockBefore, after: dig.payload?.blockAfter, error: dig.payload?.error });

  // give dirt, switch hotbar, place a block on top of stone support
  await rcon(`item replace entity ${USERNAME} hotbar.0 with minecraft:dirt 8`);
  await sleep(500);
  const hotbar = await callTool(client, 'mc_interact', { action: 'switch_hotbar', slot: 0 });
  await sleep(400);
  const stHeld = await callTool(client, 'mc_state', {});
  rec.check('mc_interact switch_hotbar selects dirt in hotbar slot 0', hotbar.ok && /dirt/.test(String(stHeld.payload?.heldItem?.name || hotbar.payload?.heldItem?.name || '')), { held: stHeld.payload?.heldItem || hotbar.payload?.heldItem });
  const placeX = px + 1;
  const placeY = groundY + 1;
  const placeZ = pz;
  const place = await callTool(client, 'mc_interact', { action: 'place_block', x: placeX, y: placeY, z: placeZ, face: 'up' });
  rec.step('mc_interact place_block', place.payload);
  rec.check('mc_interact place_block places dirt on the stone platform', place.ok && place.payload?.placed === true && place.payload?.blockAfter === 'dirt', { action: place.payload?.action, after: place.payload?.blockAfter, error: place.payload?.error });

  const shot = await callTool(client, 'mc_screenshot', {});
  rec.check('mc_screenshot -> structured UNSUPPORTED_BY_MODE for adapted:minecraftagentmux-compat', shot.isError && shot.payload?.error?.code === 'UNSUPPORTED_BY_MODE' && shot.payload?.error?.mode === 'adapted:minecraftagentmux-compat' && shot.payload?.error?.backend === 'mineflayer', shot.payload?.error?.message);

  // ---------- stability over several seconds ----------
  const tStable = Date.now();
  for (let i = 0; i < 4; i++) {
    await callTool(client, 'mc_look', { yaw: [0, 90, 180, -90][i], pitch: 0 });
    await callTool(client, 'mc_move', { forward: i % 2 === 0 ? 1 : -1, strafe: i % 2 === 1 ? 1 : 0, ticks: 8 });
    await callTool(client, 'mc_observe', { radius: 3, chatLimit: 0, includeEntities: false });
    await sleep(1000);
  }
  const stableObs = await callTool(client, 'mc_observe', { radius: 4, chatLimit: 5 });
  rec.check('bot remains connected and in-world after ~8s of movement/observe loops', stableObs.ok && stableObs.payload?.state?.inWorld === true, { inWorld: stableObs.payload?.state?.inWorld, pos: stableObs.payload?.state?.position, loopMs: Date.now() - tStable });
  const statusAfter = await commandJson(client, '/mcagent status', (j) => j?.mod === 'minecraftagentmux_compat' && j?.stats);
  rec.check('/mcagent status still lists RegBot session and counters after actions', (statusAfter.entry?.json?.sessions || []).some((s) => s.name === USERNAME && s.compatBypass === true) && statusAfter.entry?.json?.stats?.mandatoryDataMapsSkipped >= 5, { stats: statusAfter.entry?.json?.stats, sessions: (statusAfter.entry?.json?.sessions || []).map((s) => s.name) });

  // ---------- server log health + dedupe ----------
  const logText = readText(SERVER_LOG);
  const dataMapLogCounts = MANDATORY_DATAMAPS.map((id) => ({ id, count: countMatches(logText, new RegExp(`skipping mandatory registry data map ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `, 'g')) }));
  rec.step('data map skip log counts', dataMapLogCounts);
  rec.check('each mandatory data map skip is logged exactly once (deduped across probe + connect)', dataMapLogCounts.every((x) => x.count === 1), dataMapLogCounts);
  const enumLogCount = countMatches(logText, /skipping extended clientbound enum check for net\.minecraft\.world\.damagesource\.DamageEffects /g);
  rec.check('extended enum skip logging is deduplicated per enum class', enumLogCount === 0 || enumLogCount === 1, { enumLogCount });
  const requiredLogIds = [...logText.matchAll(/bypassing required network component ([^\s]+) /g)].map((m) => m[1]);
  const dupRequiredIds = requiredLogIds.filter((id, i) => requiredLogIds.indexOf(id) !== i);
  rec.check('required channel bypass logging is deduplicated per channel id (no duplicates despite multiple logins)', requiredLogIds.length >= 50 && dupRequiredIds.length === 0, { loggedChannels: requiredLogIds.length, duplicates: dupRequiredIds.slice(0, 5) });
  const severe = /UnsupportedOperationException|ReportedException|Encountered an unexpected exception|This crash report has been saved|FATAL|Ticking entity|Ticking block entity|java\.lang\.NullPointerException/i.test(logText);
  rec.check('server log has no severe exceptions/crash during probe, connect and play actions', !severe, severe ? (logText.match(/(UnsupportedOperationException|ReportedException|Encountered an unexpected exception|This crash report has been saved|FATAL|Ticking entity|NullPointerException)[^\n]*/g) || []).slice(0, 5) : 'clean');
  rec.check('server log no longer contains the NeoForge vanilla-client rejection message', !/This server does not support vanilla clients as it has mandatory registry data maps/.test(logText));
  rec.check('server log shows dropped modded play payloads recorded instead of crashing (e.g. outbound mod payloads)', /dropped unsupported clientbound mod payload (mekanism:batch_security|curios:sync_data|twilightforest:sync_quests|ars_nouveau:update_mana)/.test(logText));
  rec.check('server log shows vanilla-protocol player joined with compatBypass=true + skippedDataMaps=...', /vanilla-protocol player joined: RegBot .*compatBypass=true.*skippedDataMaps=[1-9]/.test(logText));

  // ---------- disconnect + post-disconnect health ----------
  const disc = await callTool(client, 'mc_disconnect', {});
  rec.check('mc_disconnect ok, mode=adapted:minecraftagentmux-compat', disc.ok && disc.payload?.disconnected === true && disc.payload?.mode === 'adapted:minecraftagentmux-compat', disc.payload?.error);
  rec.check('server log shows RegBot left the game', !!(await waitForLog(SERVER_LOG, /RegBot left the game/, 8000)));
  const afterDisc = summarizeProcesses(listProcesses());
  rec.check('no new Java/headlessmc processes after disconnect', afterDisc.javaCount === baseline.javaCount && afterDisc.headlessmcCount === 0, { before: baseline.javaPids, after: afterDisc.javaPids });
  const idle = await callTool(client, 'mc_status', {});
  rec.check('agent idle after disconnect (connected=false) while MCP server stays responsive', idle.ok && idle.payload?.connected === false);
  const probeAfter = await callTool(client, 'mc_probe', { hostPort: TARGET, forceProbe: true });
  rec.check('server still healthy after disconnect: probe auto routes adapted:minecraftagentmux-compat with joined login probe', probeAfter.ok && probeAfter.payload?.mode === 'adapted:minecraftagentmux-compat' && probeAfter.payload?.probe?.loginProbe?.outcome === 'joined', { mode: probeAfter.payload?.mode, login: probeAfter.payload?.probe?.loginProbe?.outcome });

  // ---------- official server untouched (isolated copy test) ----------
  const officialPortAfter = await tcpOpen('127.0.0.1', 25565);
  const officialJarNewAfter = fs.existsSync(path.join(OFFICIAL_DIR, 'mods', 'minecraftagentmux-compat-0.2.1.jar'));
  const officialJarOldAfter = fs.readdirSync(path.join(OFFICIAL_DIR, 'mods')).some((f) => /^mcagent-compat-.*\.jar$/.test(f));
  rec.check('official playground server 25565 state unchanged during this test (not started/stopped/touched by this isolated test)', officialPortAfter === officialPortBefore, { before: officialPortBefore, after: officialPortAfter });
  rec.check('official playground server mods/ still has MinecraftAgentMux-Compat 0.2.1 jar and no legacy mcagent-compat jar', officialJarNewAfter && !officialJarOldAfter, { officialJarNewAfter, officialJarOldAfter });
  const finalProcs = summarizeProcesses(listProcesses());
  rec.check('copy test server Java PID still present at end', finalProcs.javaPids.includes(copyServerPid) && baseline.javaPids.every((pid) => finalProcs.javaPids.includes(pid)), { final: finalProcs.javaPids, baseline: baseline.javaPids });

  rec.save({
    target: TARGET,
    username: USERNAME,
    mcp: { port: PORT, log: mcp.logFile, cacheFile: path.join(ROOT, 'run', 'state', 'server-cache-playground-registry.json') },
    serverLog: SERVER_LOG,
    officialServer: { port: 25565, portOpenBefore: officialPortBefore, portOpenAfter: officialPortAfter, untouchedByTest: officialPortAfter === officialPortBefore, jar021: officialJarNewAfter, legacyJarPresent: officialJarOldAfter },
    copyServer: { pid: copyServerPid, dir: COPY_DIR, port: 25575, rconPort },
    serverLogTail: tail(SERVER_LOG, 120),
    mcpServerLogTail: tail(mcp.logFile, 60),
    statusSnapshot: sj,
    payloadsSnapshot: {
      totals: pj.totals,
      dataMaps: pj.dataMaps,
      extensibleEnums: pj.extensibleEnums,
      customFeatureFlags: pj.customFeatureFlags,
      requiredCount: (pj.requiredComponents || []).length,
      outboundCount: (pj.outbound || []).length,
      inboundCount: (pj.inbound || []).length,
    },
  });
} catch (e) {
  rec.check('scenario completed without unexpected exception', false, e?.stack || String(e));
  rec.save({ error: e?.stack || String(e), serverLogTail: tail(SERVER_LOG, 100) });
  process.exitCode = 1;
} finally {
  try {
    await clientWrap?.close();
  } catch {}
  try {
    if (mcp) await mcp.stop();
  } catch {}
}
process.exit(process.exitCode || 0);
