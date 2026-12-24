/**
 * Live verification of the renamed MinecraftAgentMux-Compat 0.2.1 jar on the
 * official playground server (playground/server, 127.0.0.1:25565, RCON 25585).
 *
 * The caller starts/stops the playground server; this script only connects to
 * it through an isolated MCP HTTP server/cache and verifies:
 *   - SLP advertises [minecraftagentmux:adapter=minecraftagentmux-compat]
 *   - mc_probe / mc_connect(auto) -> adapted:minecraftagentmux-compat (protocol bot, no game client)
 *   - /mcagent status returns the new mod id/version/adapter/marker and sees the bot session
 *   - no new Java/headlessmc process is launched by the protocol-bot connection
 */
import path from 'node:path';
import { Recorder, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, waitForLog, waitFor, readText, tail, ROOT, SCREENSHOTS } from './lib.mjs';
import { writeFileSync } from 'node:fs';
import { sleep } from '../../src/legacy/core/util.js';

const PORT = Number(process.env.MC_AGENT_TEST_PORT || 8793);
const TARGET = '127.0.0.1:25565';
const USERNAME = 'LiveBot';
const PREFIX = '[mcagent:json] ';
const serverLog = path.join(ROOT, 'playground', 'run', 'logs', 'server-console.log');
const rec = new Recorder('live-25565-minecraftagentmux');

let mcp;
let clientWrap;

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
  return { res, jsonLines: extractJson(res.payload) };
}

try {
  console.log('== live 25565 MinecraftAgentMux rename verification ==');
  mcp = await startMcpServer({
    port: PORT,
    tag: 'live-25565',
    extraEnv: { MC_AGENT_CACHE_FILE: path.join(ROOT, 'run', 'state', 'server-cache-live-25565.json') },
  });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-live-25565');
  const { client } = clientWrap;

  const cleared = await callTool(client, 'mc_cache', { clear: true });
  rec.check('dedicated live-verify cache cleared', cleared.ok && cleared.payload?.cleared === true);

  const adapters = await callTool(client, 'mc_adapters', {});
  const compat = (adapters.payload?.adapters || []).find((a) => a.id === 'minecraftagentmux-compat');
  rec.check('mc_adapters lists minecraftagentmux-compat (new adapter id/title)', adapters.ok && !!compat && /MinecraftAgentMux-Compat/.test(String(compat.title)), compat?.id);

  const base = summarizeProcesses(listProcesses());
  rec.step('process baseline', base);
  rec.check('playground server JVM is up and no headlessmc process is running', base.javaCount >= 1 && base.headlessmcCount === 0, base);

  rec.check(
    'server log shows MinecraftAgentMux-Compat v0.2.1 ready + new SLP marker',
    !!(await waitForLog(serverLog, /\[minecraftagentmux-compat\] v0\.2\.1 ready: adapterId=minecraftagentmux-compat marker=\[minecraftagentmux:adapter=minecraftagentmux-compat\]/, 4000)),
    (readText(serverLog).match(/\[minecraftagentmux-compat\] v[^\n]*/) || [])[0],
  );
  rec.check(
    'server log registry checks: 23 data maps / 5 mandatory / 6 extended enums / 0 custom flags',
    /registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0/.test(readText(serverLog)),
  );

  const probe = await callTool(client, 'mc_probe', { hostPort: TARGET });
  const d = probe.payload?.decision || {};
  const p = probe.payload?.probe || {};
  rec.step('mc_probe 25565', { decision: d, classification: p.classification, loginProbe: p.loginProbe, preProbeAdapter: p.preProbeAdapter });
  rec.check('mc_probe auto -> adapted:minecraftagentmux-compat (mineflayer adapter)', probe.ok && d.mode === 'adapted:minecraftagentmux-compat' && d.backend === 'mineflayer' && d.adapter === 'minecraftagentmux-compat', d.reason || probe.payload?.error);
  rec.check('SLP classification sees NeoForge 1.21.1 + minecraftagentmux-compat marker', p.classification?.modded === true && p.classification?.family === 'neoforge' && p.classification?.mcVersion === '1.21.1' && (p.classification?.adapterMarkers || []).includes('minecraftagentmux-compat'), p.classification?.adapterMarkers);
  rec.check('login probe joined at spawn and pre-probe adapter is minecraftagentmux-compat', p.loginProbe?.outcome === 'joined' && p.loginProbe?.stage === 'spawn' && p.preProbeAdapter === 'minecraftagentmux-compat', { login: p.loginProbe?.outcome, stage: p.loginProbe?.stage, preProbeAdapter: p.preProbeAdapter });
  rec.check('probe evidence shows explicit adapter marker: minecraftagentmux-compat', (d.evidence || []).some((e) => /adapter marker: minecraftagentmux-compat/.test(e)), d.evidence);

  const conn = await callTool(client, 'mc_connect', { hostPort: TARGET, username: USERNAME });
  const c = conn.payload || {};
  rec.step('mc_connect 25565', { mode: c.mode, backend: c.backend, adapter: c.adapter, fromCache: c.fromCache, connectDurationMs: c.connectDurationMs, processModel: c.processModel, decision: c.decision });
  rec.check('mc_connect auto -> adapted:minecraftagentmux-compat', conn.ok && c.mode === 'adapted:minecraftagentmux-compat' && c.backend === 'mineflayer' && c.adapter === 'minecraftagentmux-compat', c.error || c.mode);
  rec.check('processModel.launchesGameClient=false', c.processModel?.launchesGameClient === false, c.processModel);
  const afterConnect = summarizeProcesses(listProcesses());
  rec.step('processes after connect', afterConnect);
  rec.check('protocol bot joined without launching a client JVM (java count unchanged, no headlessmc)', afterConnect.javaCount === base.javaCount && afterConnect.headlessmcCount === 0, { before: base.javaPids, after: afterConnect.javaPids });
  rec.check('server log shows LiveBot joined the game', !!(await waitForLog(serverLog, /LiveBot.*joined the game/, 9000)));

  const st = await callTool(client, 'mc_state', {});
  rec.check('mc_state inWorld as LiveBot on the playground server', st.ok && st.payload?.inWorld === true && st.payload?.username === USERNAME && typeof st.payload?.position?.x === 'number', { username: st.payload?.username, pos: st.payload?.position });
  rec.check('modded 1.21.1 declare_recipes frame dropped client-side (recipeBypass enabled)', st.payload?.recipeBypass?.enabled === true && st.payload?.recipeBypass?.skippedPackets >= 1, st.payload?.recipeBypass);

  // /mcagent status JSON via chat (prefix retained for compatibility)
  const before = await logsSnapshot(client);
  const chat = await callTool(client, 'mc_chat', { message: '/mcagent status' });
  rec.check('mc_chat /mcagent status sent as command', chat.ok && chat.payload?.sent === true && chat.payload?.asCommand === true);
  let statusEntry = null;
  await waitFor(async () => {
    const snap = await logsSnapshot(client);
    if (snap.jsonLines.length > before.jsonLines.length) {
      for (const e of snap.jsonLines.slice(before.jsonLines.length)) {
        if (e.json?.mod === 'minecraftagentmux_compat' && e.json?.stats) {
          statusEntry = e;
          return e;
        }
      }
    }
    return null;
  }, 6000, 200);
  const sj = statusEntry?.json || {};
  rec.step('/mcagent status', sj);
  rec.check('/mcagent status returns JSON with new mod id, version 0.2.1, adapter id and marker', !!statusEntry && sj.ok === true && sj.mod === 'minecraftagentmux_compat' && sj.version === '0.2.1' && sj.adapter === 'minecraftagentmux-compat' && sj.marker === '[minecraftagentmux:adapter=minecraftagentmux-compat]', sj);
  rec.check('/mcagent status capabilities expose new SLP marker + data map/enum/flag admission', sj.capabilities?.slpMarker === '[minecraftagentmux:adapter=minecraftagentmux-compat]' && sj.capabilities?.ignoreMandatoryRegistryDataMaps === true && sj.capabilities?.ignoreExtendedClientboundEnums === true && sj.capabilities?.ignoreCustomFeatureFlags === true, sj.capabilities);
  rec.check('/mcagent status records the LiveBot compat session', (sj.sessions || []).some((s) => s.name === USERNAME && s.compatBypass === true), sj.sessions);
  rec.check('/mcagent status stats show mandatory data maps skipped >= 5', sj.stats?.mandatoryDataMapsSkipped >= 5, sj.stats);

  const disc = await callTool(client, 'mc_disconnect', {});
  rec.check('mc_disconnect ok, mode=adapted:minecraftagentmux-compat', disc.ok && disc.payload?.disconnected === true && disc.payload?.mode === 'adapted:minecraftagentmux-compat', disc.payload?.error);
  rec.check('server log shows LiveBot left the game', !!(await waitForLog(serverLog, /LiveBot left the game/, 8000)));
  const final = summarizeProcesses(listProcesses());
  rec.check('no new Java/headlessmc processes after disconnect', final.javaCount === base.javaCount && final.headlessmcCount === 0, { before: base.javaPids, after: final.javaPids });

  rec.save({
    target: TARGET,
    username: USERNAME,
    mcp: { port: PORT, log: mcp.logFile, cacheFile: path.join(ROOT, 'run', 'state', 'server-cache-live-25565.json') },
    statusSnapshot: sj,
    serverLogTail: tail(serverLog, 80),
    mcpServerLogTail: tail(mcp.logFile, 40),
  });
} catch (e) {
  rec.check('scenario completed without unexpected exception', false, e?.stack || String(e));
  rec.save({ error: e?.stack || String(e), serverLogTail: tail(serverLog, 80) });
  process.exitCode = 1;
} finally {
  try {
    await clientWrap?.close();
  } catch {}
  try {
    if (mcp) await mcp.stop();
  } catch {}
}
await sleep(200);
process.exit(process.exitCode || 0);
