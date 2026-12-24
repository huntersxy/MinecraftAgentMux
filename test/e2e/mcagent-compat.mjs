/**
 * E2E scenario 4 — self-developed MinecraftAgentMux-Compat NeoForge 21.1.248 server mod
 * (this script keeps its historical filename test/e2e/mcagent-compat.mjs; the mod/adapter it
 *  verifies are now minecraftagentmux_compat / minecraftagentmux-compat 0.2.1)
 * (127.0.0.1:25574 = NeoForge + rollinggate-required + mcagent-testmod required payloads
 *  + minecraftagentmux-compat server-side compat mod; SLP advertises [minecraftagentmux:adapter=minecraftagentmux-compat]).
 *
 * Verifies through the unified minecraft-agent-mux MCP server:
 *  - auto routing -> adapted:minecraftagentmux-compat, no game client JVM
 *  - state / observe / chat / commands / move / look / screenshot unsupported error
 *  - structured /mcagent JSON commands (status/help/version/payloads/sessions/players/where/nearby)
 *  - standard container window (minecraft:generic_9x6) read + click actions + inventory update + close
 *  - skipped required channels / dropped clientbound mod payloads / ignored inbound mod payloads
 *  - server stays healthy, logs are deduplicated (no payload log flood)
 *  - unpatched NeoForge 25571 still rejects protocol bots and routes to headlessmc (regression)
 */
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import mineflayer from 'mineflayer';
import { Recorder, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, waitForLog, waitFor, readText, tail, ROOT, SCREENSHOTS } from './lib.mjs';
import { sleep } from '../../src/legacy/core/util.js';

const PORT = Number(process.env.MC_AGENT_TEST_PORT || 8767);
const TARGET = '127.0.0.1:25574';
const UNPATCHED = '127.0.0.1:25571';
const serverLog = path.join(ROOT, 'run', 'logs', 'neoforge-mcagent-server.log');
const PREFIX = '[mcagent:json] ';
const rec = new Recorder('e2e-minecraftagentmux-compat');

let mcp;
let clientWrap;

function countJsonLines(payload) {
  return extractJson(payload).length;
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
      /* ignore */
    }
  }
  return out;
}

async function logsSnapshot(client) {
  const res = await callTool(client, 'mc_logs', { lines: 300 });
  const entries = res.payload?.chatLog || [];
  return { res, jsonLines: extractJson(res.payload), texts: entries.map((e) => (typeof e === 'string' ? e : e?.text || '')) };
}

async function waitForNewJson(client, beforeCount, predicate = null, timeoutMs = 5000) {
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

async function commandJson(client, command, predicate = null, timeoutMs = 5000) {
  const before = await logsSnapshot(client);
  const chat = await callTool(client, 'mc_chat', { message: command });
  const entry = await waitForNewJson(client, before.jsonLines.length, predicate, timeoutMs);
  return { chat, entry };
}

async function nextJson(client, predicate = null, timeoutMs = 5000) {
  const before = await logsSnapshot(client);
  const entry = await waitForNewJson(client, before.jsonLines.length, predicate, timeoutMs);
  return { before: before.jsonLines.length, entry };
}

async function nextJsonFromCount(client, beforeCount, predicate = null, timeoutMs = 5000) {
  return waitForNewJson(client, beforeCount, predicate, timeoutMs);
}

function inventoryAppleCount(obs) {
  const items = obs?.inventory?.items || [];
  return items.filter((i) => i.name === 'apple').reduce((n, i) => n + (i.count || 0), 0);
}

async function sendInboundPayload(username) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25574, username, auth: 'offline', version: '1.21.1', hideErrors: true, logErrors: false });
    const timer = setTimeout(() => {
      try {
        bot.quit('timeout');
      } catch {}
      done({ ok: false, error: 'timeout waiting for spawn' });
    }, 12000);
    bot.on('error', (e) => {
      clearTimeout(timer);
      done({ ok: false, error: e.message });
    });
    bot.on('kicked', (r) => {
      clearTimeout(timer);
      done({ ok: false, error: JSON.stringify(r) });
    });
    bot.once('spawn', async () => {
      try {
        bot._client.write('custom_payload', { channel: 'mcagent_test:hello', data: Buffer.alloc(0) });
        await sleep(600);
        try {
          bot.quit('inbound sent');
        } catch {}
        clearTimeout(timer);
        setTimeout(() => done({ ok: true, username, channel: 'mcagent_test:hello' }), 300);
      } catch (e) {
        clearTimeout(timer);
        done({ ok: false, error: e?.message || String(e) });
      }
    });
  });
}

try {
  console.log('== minecraftagentmux-compat e2e ==');
  mcp = await startMcpServer({ port: PORT, tag: 'minecraftagentmux-compat' });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-minecraftagentmux-compat');
  const { client } = clientWrap;

  const cleared = await callTool(client, 'mc_cache', { clear: true });
  rec.check('mc_cache clear ok', cleared.ok && cleared.payload.cleared === true);

  const adapters = await callTool(client, 'mc_adapters', {});
  const adapterIds = (adapters.payload.adapters || []).map((a) => a.id);
  rec.check('mc_adapters lists the registered minecraftagentmux-compat adapter (backend=mineflayer)', adapters.ok && adapterIds.includes('minecraftagentmux-compat'), adapterIds);
  rec.check('minecraftagentmux-compat adapter description mentions /mcagent + SLP marker', /mcagent/.test(JSON.stringify(adapters.payload.adapters || [])));

  const base = summarizeProcesses(listProcesses());
  rec.step('process baseline', base);
  rec.check('process baseline has no headlessmc process', base.headlessmcCount === 0, base);
  rec.check('minecraftagentmux-compat server process is up (javaCount >= 1)', base.javaCount >= 1, base.javaCount);

  // ---------------- probe 25574: explicit marker -> adapted:minecraftagentmux-compat ----------------
  const probeA = await callTool(client, 'mc_probe', { hostPort: TARGET });
  const dA = probeA.payload.decision || {};
  rec.step('A: mc_probe 25574', { decision: dA, probeSummary: { classification: probeA.payload.probe?.classification, loginProbe: probeA.payload.probe?.loginProbe } });
  rec.check('A: probe auto -> mode=adapted:minecraftagentmux-compat, backend=mineflayer, adapter=minecraftagentmux-compat', probeA.ok && dA.mode === 'adapted:minecraftagentmux-compat' && dA.backend === 'mineflayer' && dA.adapter === 'minecraftagentmux-compat', dA.reason || probeA.payload.error);
  rec.check('A: evidence has SLP marker + modded NeoForge + successful Mineflayer login probe', (dA.evidence || []).some((e) => /adapter marker: minecraftagentmux-compat/.test(e)) && (dA.evidence || []).some((e) => /status\.isModded=true/.test(e)) && (dA.evidence || []).some((e) => /Mineflayer login probe: joined/.test(e)), dA.evidence);
  rec.check('A: server log shows minecraftagentmux-compat v0.2.1 ready + SLP marker/announcement', !!(await waitForLog(serverLog, /\[minecraftagentmux-compat\] v0\.2\.1 ready: adapterId=minecraftagentmux-compat marker=\[minecraftagentmux:adapter=minecraftagentmux-compat\]/, 4000)));
  rec.check('A: server log records bypassed required channels for the probe vanilla connection', !!(await waitForLog(serverLog, /bypassing required network component mcagent_test:sync/, 4000)));
  rec.check('A: server log shows required payload testmod + rollinggate channels', /bypassing required network component rolling_gate:server_rules_sync/.test(readText(serverLog)) && /bypassing required network component mcagent_test:hello/.test(readText(serverLog)));

  // ---------------- connect auto ----------------
  const conn = await callTool(client, 'mc_connect', { hostPort: TARGET, username: 'CompatBot' });
  const c = conn.payload;
  rec.step('A: mc_connect 25574', { mode: c.mode, backend: c.backend, adapter: c.adapter, fromCache: c.fromCache, connectDurationMs: c.connectDurationMs, processModel: c.processModel, decision: c.decision, capabilities: c.capabilities });
  rec.check('B: mc_connect auto -> adapted:minecraftagentmux-compat (backend=mineflayer, adapter=minecraftagentmux-compat)', conn.ok && c.mode === 'adapted:minecraftagentmux-compat' && c.backend === 'mineflayer' && c.adapter === 'minecraftagentmux-compat', c.error || c.mode);
  rec.check('B: connect reused cached auto decision (fromCache=true)', c.fromCache === true);
  rec.check('B: processModel.launchesGameClient=false', c.processModel?.launchesGameClient === false);
  const afterConnect = summarizeProcesses(listProcesses());
  rec.step('B: processes after connect', afterConnect);
  rec.check('B: no new Java process started and no headlessmc process (no game client)', afterConnect.javaCount === base.javaCount && afterConnect.headlessmcCount === 0, { before: base.javaPids, after: afterConnect.javaPids });
  rec.check('B: server log shows CompatBot joined the game', !!(await waitForLog(serverLog, /CompatBot.*joined the game/, 8000)));

  // ---------------- state / observe / chat ----------------
  const st = await callTool(client, 'mc_state', {});
  rec.step('C: mc_state', st.payload);
  rec.check('C: mc_state inWorld, username CompatBot, numeric position, serverBrand neoforge', st.ok && st.payload.inWorld === true && st.payload.username === 'CompatBot' && typeof st.payload.position?.x === 'number' && /neoforge/i.test(String(st.payload.game?.serverBrand)), { pos: st.payload.position, brand: st.payload.game?.serverBrand });

  const obs = await callTool(client, 'mc_observe', { radius: 6, chatLimit: 6 });
  rec.step('C: mc_observe', { state: obs.payload.state, nonAir: obs.payload.nearbyBlocks?.nonAir, blockTypes: Object.keys(obs.payload.nearbyBlocks?.counts || {}).slice(0, 8), entities: obs.payload.nearbyEntities?.total, inventory: obs.payload.inventory?.items?.length, chat: obs.payload.chat });
  rec.check('C: mc_observe has real world data (blocks>0, state inWorld, inventory, chat array)', obs.ok && obs.payload.nearbyBlocks?.nonAir > 0 && obs.payload.state?.inWorld === true && obs.payload.inventory && Array.isArray(obs.payload.chat), { nonAir: obs.payload.nearbyBlocks?.nonAir });

  const chatRes = await callTool(client, 'mc_chat', { message: 'hello from minecraftagentmux-compat e2e' });
  rec.check('C: mc_chat works in adapted:minecraftagentmux-compat', chatRes.ok && chatRes.payload.sent === true);
  rec.check('C: server log shows <CompatBot> hello from minecraftagentmux-compat e2e', !!(await waitForLog(serverLog, /<CompatBot> hello from minecraftagentmux-compat e2e/, 6000)));

  // ---------------- structured /mcagent JSON commands ----------------
  const statusCmd = await commandJson(client, '/mcagent status', (j) => j?.mod === 'minecraftagentmux_compat' && j?.stats);
  rec.step('D: /mcagent status', statusCmd.entry?.json);
  rec.check('D: /mcagent status returns JSON with mod/adapter/config/stats/sessions', !!statusCmd.entry && statusCmd.entry.json.ok === true && statusCmd.entry.json.mod === 'minecraftagentmux_compat' && statusCmd.entry.json.version === '0.2.1' && statusCmd.entry.json.adapter === 'minecraftagentmux-compat' && statusCmd.entry.json.config?.admitVanillaClients === true && statusCmd.entry.json.config?.ignoreMandatoryRegistryDataMaps === true && statusCmd.entry.json.config?.ignoreExtendedClientboundEnums === true && statusCmd.entry.json.config?.ignoreCustomFeatureFlags === true && statusCmd.entry.json.stats?.compatJoins >= 1, statusCmd.entry?.json || 'no json');
  rec.check('D: status stats show required skips >= 4 and clientbound dropped >= 1', statusCmd.entry.json.stats.requiredComponentSkips >= 4 && statusCmd.entry.json.stats.clientboundPayloadsDropped >= 1, statusCmd.entry.json.stats);
  rec.check('D: status sessions include CompatBot with compatBypass=true', (statusCmd.entry.json.sessions || []).some((s) => s.name === 'CompatBot' && s.compatBypass === true), statusCmd.entry.json.sessions);

  const helpCmd = await commandJson(client, '/mcagent help', (j) => Array.isArray(j?.commands));
  rec.step('D: /mcagent help', helpCmd.entry?.json);
  rec.check('D: /mcagent help returns JSON command list incl. status/payloads/menu/nearby', !!helpCmd.entry && (helpCmd.entry.json.commands || []).some((x) => /\/mcagent status/.test(x.usage)) && (helpCmd.entry.json.commands || []).some((x) => /\/mcagent menu/.test(x.usage)) && (helpCmd.entry.json.commands || []).some((x) => /\/mcagent payloads/.test(x.usage)), helpCmd.entry?.json?.commands);

  const versionCmd = await commandJson(client, '/mcagent version', (j) => j?.mod === 'minecraftagentmux_compat' && j?.version);
  rec.check('D: /mcagent version returns mod/version/adapter/marker JSON', !!versionCmd.entry && versionCmd.entry.json.version === '0.2.1' && versionCmd.entry.json.adapter === 'minecraftagentmux-compat' && versionCmd.entry.json.marker === '[minecraftagentmux:adapter=minecraftagentmux-compat]', versionCmd.entry?.json);

  const datamapsCmd = await commandJson(client, '/mcagent datamaps', (j) => j?.config && Array.isArray(j?.skipped));
  rec.check('D: /mcagent datamaps returns JSON with new config + empty skipped list on this minimal test server', !!datamapsCmd.entry && datamapsCmd.entry.json.ok === true && datamapsCmd.entry.json.config?.ignoreMandatoryRegistryDataMaps === true && (datamapsCmd.entry.json.skipped || []).length === 0 && Array.isArray(datamapsCmd.entry.json.extensibleEnums), datamapsCmd.entry?.json || 'no json');

  const whereCmd = await commandJson(client, '/mcagent where', (j) => j?.name === 'CompatBot' && j?.dimension);
  rec.step('D: /mcagent where', whereCmd.entry?.json);
  rec.check('D: /mcagent where returns player position/dimension/health JSON', !!whereCmd.entry && typeof whereCmd.entry.json.x === 'number' && typeof whereCmd.entry.json.z === 'number' && /overworld/.test(whereCmd.entry.json.dimension) && typeof whereCmd.entry.json.health === 'number' && whereCmd.entry.json.health > 0 && whereCmd.entry.json.maxHealth === 20, whereCmd.entry?.json);

  const playersCmd = await commandJson(client, '/mcagent players', (j) => Array.isArray(j?.players));
  rec.check('D: /mcagent players lists CompatBot as compat=true with coordinates', !!playersCmd.entry && (playersCmd.entry.json.players || []).some((p) => p.name === 'CompatBot' && p.compat === true && typeof p.x === 'number'), playersCmd.entry?.json?.players);

  const nearbyCmd = await commandJson(client, '/mcagent nearby 2', (j) => j?.radius === 2 && Array.isArray(j?.topBlocks));
  rec.step('D: /mcagent nearby 2', nearbyCmd.entry?.json);
  rec.check('D: /mcagent nearby 2 returns block histogram (nonAir>0)', !!nearbyCmd.entry && nearbyCmd.entry.json.nonAir > 0 && nearbyCmd.entry.json.topBlocks.length > 0, nearbyCmd.entry?.json);

  const sessionsCmd = await commandJson(client, '/mcagent sessions', (j) => Array.isArray(j?.active));
  rec.check('D: /mcagent sessions lists CompatBot as active compat session', !!sessionsCmd.entry && (sessionsCmd.entry.json.active || []).some((s) => s.name === 'CompatBot' && s.compatBypass === true), sessionsCmd.entry?.json?.active);

  const payloadsCmd = await commandJson(client, '/mcagent payloads', (j) => Array.isArray(j?.requiredComponents) && Array.isArray(j?.outbound));
  rec.step('D: /mcagent payloads (before periodic)', payloadsCmd.entry?.json);
  const reqIds = (payloadsCmd.entry?.json?.requiredComponents || []).map((p) => p.id);
  rec.check('D: /mcagent payloads records skipped required mod channels (rollinggate-required + testmod)', ['mcagent_test:sync', 'mcagent_test:hello', 'rolling_gate:server_rules_hello', 'rolling_gate:server_rules_sync'].every((id) => reqIds.includes(id)), reqIds);
  rec.check('D: /mcagent payloads records dropped clientbound mod payload mcagent_test:sync', (payloadsCmd.entry?.json?.outbound || []).some((p) => p.id === 'mcagent_test:sync' && p.count >= 1), payloadsCmd.entry?.json?.outbound);

  // ---------------- inbound serverbound mod payload is ignored & recorded ----------------
  const inbound = await sendInboundPayload('InboundBot');
  rec.step('E: direct protocol bot sends mcagent_test:hello (required serverbound payload)', inbound);
  rec.check('E: inbound test bot joined and sent mcagent_test:hello without being disconnected', inbound.ok === true, inbound);
  rec.check('E: server log records ignored serverbound mod payload mcagent_test:hello', !!(await waitForLog(serverLog, /ignored unsupported serverbound mod payload mcagent_test:hello/, 5000)));
  const payloadsIn = await commandJson(client, '/mcagent payloads', (j) => (j?.inbound || []).some((p) => p.id === 'mcagent_test:hello'));
  rec.check('E: /mcagent payloads shows inbound mcagent_test:hello ignored (not disconnected)', !!payloadsIn.entry && (payloadsIn.entry.json.inbound || []).some((p) => p.id === 'mcagent_test:hello' && p.count >= 1) && payloadsIn.entry.json.totals?.serverboundPayloadsIgnored >= 1, payloadsIn.entry?.json?.inbound);

  // ---------------- standard container window (generic_9x6) read + click ----------------
  const screen0 = await callTool(client, 'mc_screen', {});
  rec.check('F: mc_screen before opening menu returns screen=null', screen0.ok && screen0.payload.screen === null);

  const beforeOpen = await logsSnapshot(client);
  const openChat = await callTool(client, 'mc_chat', { message: '/mcagent menu' });
  const openAck = await nextJsonFromCount(client, beforeOpen.jsonLines.length, (j) => j?.action === 'menu_opened', 5000);
  rec.step('F: /mcagent menu ack', openAck?.json);
  rec.check('F: /mcagent menu returns JSON ack (menu_opened, menuType=generic_9x6, windowId)', openChat.ok && !!openAck && openAck.json.ok === true && openAck.json.action === 'menu_opened' && openAck.json.menuType === 'minecraft:generic_9x6' && typeof openAck.json.windowId === 'number', openAck?.json || 'no ack');
  const winScreen = await waitFor(async () => {
    const s = await callTool(client, 'mc_screen', {});
    return s.ok && s.payload.screen ? s : null;
  }, 5000, 200);
  rec.step('F: mc_screen menu', winScreen ? { screen: winScreen.payload.screen, windowId: winScreen.payload.windowId, title: winScreen.payload.title, slotCount: winScreen.payload.slots?.length, sample: (winScreen.payload.slots || []).slice(0, 12) } : null);
  if (winScreen) {
    try {
      writeFileSync(path.join(SCREENSHOTS, 'minecraftagentmux-compat-menu-screen.json'), JSON.stringify({ capturedAt: new Date().toISOString(), note: 'mc_screen output for /mcagent menu on 127.0.0.1:25574 (standard minecraft:generic_9x6 chest window)', mc_screen: winScreen.payload }, null, 2));
    } catch {
      /* evidence screenshot file is best effort */
    }
  }
  rec.check('F: mc_screen returns standard container window minecraft:generic_9x6 with 90 slots and title', !!winScreen && String(winScreen.payload.screen) === 'minecraft:generic_9x6' && winScreen.payload.title === 'MinecraftAgentMux-Compat' && winScreen.payload.slots?.length === 90, { screen: winScreen?.payload?.screen, title: winScreen?.payload?.title, slots: winScreen?.payload?.slots?.length });
  const slotItem = (scr, idx) => scr.payload.slots?.[idx]?.item || null;
  rec.check('F: menu slot 0 = book "action: status" (customName parsed by mc_screen)', slotItem(winScreen, 0)?.name === 'book' && /action: status/.test(String(slotItem(winScreen, 0)?.customName || '')), slotItem(winScreen, 0));
  rec.check('F: menu slot 8 = apple "action: give_apple" and slot 53 = barrier "action: close"', slotItem(winScreen, 8)?.name === 'apple' && /give_apple/.test(String(slotItem(winScreen, 8)?.customName || '')) && slotItem(winScreen, 53)?.name === 'barrier' && /action: close/.test(String(slotItem(winScreen, 53)?.customName || '')), { s8: slotItem(winScreen, 8), s53: slotItem(winScreen, 53) });
  rec.check('F: menu summary slots include compat stats + adapter id (slot 9/17)', /compat: joins=/.test(String(slotItem(winScreen, 9)?.customName || '')) && /adapter: minecraftagentmux-compat/.test(String(slotItem(winScreen, 17)?.customName || '')), { s9: slotItem(winScreen, 9), s17: slotItem(winScreen, 17) });

  // display slot is read-only
  const beforeDisplayClick = await callTool(client, 'mc_screen', {});
  const displayClick = await callTool(client, 'mc_click', { slot: 9 });
  rec.check('F: clicking a display-only slot is swallowed (item stays in menu, not picked up)', displayClick.ok && !!displayClick.payload.screen?.slots?.[9]?.item && /compat: joins=/.test(String(displayClick.payload.screen.slots[9].item.customName || '')), displayClick.payload.screen?.slots?.[9]);

  // refresh action
  const beforeRefresh = await logsSnapshot(client);
  const refreshClick = await callTool(client, 'mc_click', { slot: 4 });
  const refreshAck = await nextJsonFromCount(client, beforeRefresh.jsonLines.length, (j) => j?.action === 'refresh', 5000);
  rec.step('F: refresh click', { ack: refreshAck?.json, screenSlot13: refreshClick.payload.screen?.slots?.[13] });
  rec.check('F: mc_click slot 4 (refresh) returns JSON ack and updates menu slot 13 menu_clicks', refreshClick.ok && !!refreshAck && refreshAck.json.ok === true && refreshAck.json.menuClicks >= 1 && /menu_clicks=[1-9]/.test(String(refreshClick.payload.screen?.slots?.[13]?.item?.customName || '')), { ack: refreshAck?.json, s13: refreshClick.payload.screen?.slots?.[13]?.item });

  // status action from menu
  const beforeStatusClick = await logsSnapshot(client);
  const statusClick = await callTool(client, 'mc_click', { slot: 0 });
  const statusAck = await nextJsonFromCount(client, beforeStatusClick.jsonLines.length, (j) => j?.mod === 'minecraftagentmux_compat' && j?.stats, 5000);
  rec.check('F: mc_click slot 0 (status) delivers full status JSON (with stats/sessions)', statusClick.ok && !!statusAck && statusAck.json.stats?.menuClicks >= 2 && (statusAck.json.sessions || []).some((s) => s.name === 'CompatBot'), statusAck?.json?.stats);

  // give apple action updates inventory (window 0 broadcast) and menu stats
  const invBefore = await callTool(client, 'mc_observe', { includeBlocks: false, includeEntities: false, includeInventory: true, chatLimit: 0 });
  const applesBefore = inventoryAppleCount(invBefore.payload);
  const beforeAppleClick = await logsSnapshot(client);
  const appleClick = await callTool(client, 'mc_click', { slot: 8 });
  const appleAck = await nextJsonFromCount(client, beforeAppleClick.jsonLines.length, (j) => j?.action === 'give_apple', 5000);
  await sleep(500);
  const invAfter = await callTool(client, 'mc_observe', { includeBlocks: false, includeEntities: false, includeInventory: true, chatLimit: 0 });
  const applesAfter = inventoryAppleCount(invAfter.payload);
  const scrAfterApple = await callTool(client, 'mc_screen', {});
  rec.step('F: give_apple click', { applesBefore, applesAfter, ack: appleAck?.json, invAfterItems: invAfter.payload.inventory?.items });
  rec.check('F: mc_click slot 8 (give_apple) returns JSON ack with applesGiven>=1', appleClick.ok && !!appleAck && appleAck.json.ok === true && appleAck.json.applesGiven >= 1, appleAck?.json);
  rec.check('F: give_apple increases bot inventory apple count by 1 (visible in mc_observe)', applesAfter >= applesBefore + 1, { applesBefore, applesAfter });
  rec.check('F: menu summary slot 13/15 reflect clicks + apples_given', /menu_clicks=[1-9]/.test(String(slotItem(scrAfterApple, 13)?.customName || '')) && /apples_given=[1-9]/.test(String(slotItem(scrAfterApple, 15)?.customName || '')), { s13: slotItem(scrAfterApple, 13), s15: slotItem(scrAfterApple, 15) });

  // close action
  const beforeClose = await logsSnapshot(client);
  const closeClick = await callTool(client, 'mc_click', { slot: 53 });
  const closeAck = await nextJsonFromCount(client, beforeClose.jsonLines.length, (j) => j?.action === 'close', 5000);
  await sleep(400);
  const scrClosed = await callTool(client, 'mc_screen', {});
  rec.check('F: mc_click slot 53 (close) returns JSON ack and closes the container window', closeClick.ok && !!closeAck && closeAck.json.ok === true && scrClosed.ok && scrClosed.payload.screen === null, { ack: closeAck?.json, screen: scrClosed.payload.screen });

  // ---------------- wait for periodic testmod payload to confirm repeated drop + log dedupe ----------------
  await sleep(5600);
  const payloadsLater = await commandJson(client, '/mcagent payloads', (j) => (j?.outbound || []).some((p) => p.id === 'mcagent_test:sync' && p.count >= 2));
  rec.step('G: /mcagent payloads after periodic testmod sends', payloadsLater.entry?.json);
  rec.check('G: periodic mcagent_test:sync sends are dropped repeatedly and counted (clientboundPayloadsDropped >= 2)', !!payloadsLater.entry && payloadsLater.entry.json.outbound.some((p) => p.id === 'mcagent_test:sync' && p.count >= 2) && payloadsLater.entry.json.totals.clientboundPayloadsDropped >= 2, payloadsLater.entry?.json?.outbound);
  const logText = readText(serverLog);
  const dropLogCount = (logText.match(/dropped unsupported clientbound mod payload mcagent_test:sync/g) || []).length;
  const reqLogCount = (logText.match(/bypassing required network component mcagent_test:sync/g) || []).length;
  rec.check('G: skipped payload logging is deduplicated (mcagent_test:sync drop logged exactly once despite repeated sends)', dropLogCount === 1, { dropLogCount });
  rec.check('G: required component bypass logging is deduplicated (logged once despite multiple joins)', reqLogCount === 1, { reqLogCount });

  // ---------------- move / look / interact / screenshot error ----------------
  let move = null;
  let movedYaw = null;
  for (const yaw of [0, 90, 180, -90]) {
    await callTool(client, 'mc_look', { yaw, pitch: 0 });
    move = await callTool(client, 'mc_move', { forward: 1, jump: true, ticks: 20 });
    if (move.ok && move.payload.movedDistance > 0.3) {
      movedYaw = yaw;
      break;
    }
  }
  rec.step('H: mc_move', { yawUsed: movedYaw, start: move.payload.start, end: move.payload.end, movedDistance: move.payload.movedDistance, ms: move.ms });
  rec.check('H: mc_move moves the adapted protocol bot (>0.3 blocks in 20 ticks; up to 4 headings)', move.ok && move.payload.movedDistance > 0.3, { moved: move.payload.movedDistance, start: move.payload.start, end: move.payload.end, yawUsed: movedYaw });

  const lookRes = await callTool(client, 'mc_look', { yaw: 180, pitch: 0 });
  rec.check('H: mc_look yaw≈180 works', lookRes.ok && Math.abs(lookRes.payload.yawDeg - 180) < 1.5, lookRes.payload.yawDeg);

  const hotbar = await callTool(client, 'mc_interact', { action: 'switch_hotbar', slot: 3 });
  rec.check('H: mc_interact switch_hotbar works', hotbar.ok && hotbar.payload.heldItem !== undefined, hotbar.payload.action || hotbar.payload.error);

  const shot = await callTool(client, 'mc_screenshot', {});
  rec.check('H: mc_screenshot -> structured UNSUPPORTED_BY_MODE with mode=adapted:minecraftagentmux-compat', shot.isError && shot.payload.error?.code === 'UNSUPPORTED_BY_MODE' && shot.payload.error?.mode === 'adapted:minecraftagentmux-compat' && shot.payload.error?.backend === 'mineflayer', shot.payload.error?.message);

  // server health: no severe exceptions/crash in log
  const fullLog = readText(serverLog);
  const severe = /UnsupportedOperationException|ReportedException|Encountered an unexpected exception|Ticking entity|Ticking block entity|java\.lang\.NullPointerException|crash report/i.test(fullLog);
  rec.check('I: server log has no severe exceptions / crashes from skipped payloads (UnsupportedOperationException, ReportedException, etc.)', !severe, severe ? (fullLog.match(/(UnsupportedOperationException|ReportedException|Encountered an unexpected exception|Ticking entity|NullPointerException)[^\n]*/g) || []).slice(0, 3) : 'clean');
  rec.check('I: server log shows testmod clientbound sync was sent and handled by compat drop', /\[mcagent-testmod\] sending mcagent_test:sync to CompatBot on login/.test(fullLog) && /dropped unsupported clientbound mod payload mcagent_test:sync/.test(fullLog));

  // ---------------- disconnect + cleanup ----------------
  const disc = await callTool(client, 'mc_disconnect', {});
  rec.check('J: mc_disconnect ok, mode=adapted:minecraftagentmux-compat', disc.ok && disc.payload.disconnected === true && disc.payload.mode === 'adapted:minecraftagentmux-compat');
  rec.check('J: server log shows CompatBot left the game', !!(await waitForLog(serverLog, /CompatBot left the game/, 6000)));
  const afterDisc = summarizeProcesses(listProcesses());
  rec.step('J: processes after disconnect', afterDisc);
  rec.check('J: no new Java/headlessmc processes after disconnect', afterDisc.javaCount === base.javaCount && afterDisc.headlessmcCount === 0, { before: base.javaPids, after: afterDisc.javaPids });
  const statusIdle = await callTool(client, 'mc_status', {});
  rec.check('J: agent idle after disconnect (connected=false) while MCP server stays responsive', statusIdle.ok && statusIdle.payload.connected === false);
  const probeAfter = await callTool(client, 'mc_probe', { hostPort: TARGET });
  rec.check('J: server still answers SLP and routes adapted:minecraftagentmux-compat after disconnect (server healthy)', probeAfter.ok && probeAfter.payload.mode === 'adapted:minecraftagentmux-compat' && probeAfter.payload.decision?.reason?.includes('minecraftagentmux-compat'), probeAfter.payload.mode || probeAfter.payload.error);

  // ---------------- manual overrides, cache, contrast with unpatched server ----------------
  const ovAdapted = await callTool(client, 'mc_probe', { hostPort: TARGET, mode: 'adapted:minecraftagentmux-compat' });
  rec.check('K: manual override mode=adapted:minecraftagentmux-compat -> override=true, registered adapter (no warning)', ovAdapted.ok && ovAdapted.payload.decision.override === true && ovAdapted.payload.mode === 'adapted:minecraftagentmux-compat' && !ovAdapted.payload.decision.warning, ovAdapted.payload.decision);
  const ovPlain = await callTool(client, 'mc_probe', { hostPort: TARGET, mode: 'mineflayer' });
  rec.check('K: manual override mode=mineflayer -> override=true, mode=mineflayer, adapter=null', ovPlain.ok && ovPlain.payload.decision.override === true && ovPlain.payload.mode === 'mineflayer' && ovPlain.payload.decision.adapter === null, ovPlain.payload.decision.reason);
  const ovHmc = await callTool(client, 'mc_probe', { hostPort: TARGET, mode: 'headlessmc' });
  rec.check('K: manual override mode=headlessmc -> override=true, mode=headlessmc', ovHmc.ok && ovHmc.payload.decision.override === true && ovHmc.payload.mode === 'headlessmc', ovHmc.payload.decision.reason);

  const cache = await callTool(client, 'mc_cache', {});
  const cacheKeys = (cache.payload.entries || []).map((e) => ({ key: e.key, mode: e.mode, backend: e.backend, adapter: e.adapter }));
  rec.step('K: cache entries', cacheKeys);
  rec.check('K: cache stores adapted:minecraftagentmux-compat for 25574', cacheKeys.some((k) => k.key === TARGET && k.mode === 'adapted:minecraftagentmux-compat' && k.adapter === 'minecraftagentmux-compat'), cacheKeys);
  const cachedProbe = await callTool(client, 'mc_probe', { hostPort: TARGET, useCache: true });
  rec.check('K: mc_probe useCache=true returns cached adapted:minecraftagentmux-compat', cachedProbe.ok && cachedProbe.payload.cached === true && cachedProbe.payload.mode === 'adapted:minecraftagentmux-compat', { cached: cachedProbe.payload.cached, mode: cachedProbe.payload.mode });

  const probeUnpatched = await callTool(client, 'mc_probe', { hostPort: UNPATCHED });
  const dU = probeUnpatched.payload.decision || {};
  rec.step('K: contrast unpatched NeoForge 25571 (no compat mod)', { decision: dU, probeSummary: probeUnpatched.payload.probe?.loginProbe });
  rec.check('K: unpatched NeoForge server (no compat mod) still rejects protocol bot -> auto route headlessmc', probeUnpatched.ok && dU.mode === 'headlessmc' && dU.backend === 'headlessmc' && probeUnpatched.payload.probe?.loginProbe?.failureKind === 'modded-reject' && /fallback to real headless client/i.test(dU.reason || ''), dU.reason || dU.error);
  rec.check('K: unpatched rejection reason is the stock NeoForge message (You are trying to connect to a server that is running NeoForge)', /install NeoForge/i.test(probeUnpatched.payload.probe?.loginProbe?.reason || ''), probeUnpatched.payload.probe?.loginProbe?.reason);

  const clearedEnd = await callTool(client, 'mc_cache', { clear: true });
  rec.check('K: cache cleared at end', clearedEnd.ok && clearedEnd.payload.cleared === true);

  rec.save({
    serverLogTail: tail(serverLog, 80),
    mcpServerLogTail: tail(mcp.logFile, 40),
    payloadsSnapshot: payloadsLater.entry?.json || null,
    statusSnapshot: statusCmd.entry?.json || null,
  });
} catch (e) {
  rec.check('scenario completed without unexpected exception', false, e?.stack || String(e));
  rec.save({ error: e?.stack || String(e), serverLogTail: tail(serverLog, 60) });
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
