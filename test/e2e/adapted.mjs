/**
 * E2E scenario 3 — adapted protocol-bot modes on a local NeoForge 1.21.1 server
 * that has a required client payload mod (rollinggate-required.jar) plus the
 * azalea-bridge 2.5.0 server-side compat coremod (azalea-lab):
 *
 *   A) 127.0.0.1:25572 (stock patched server, no marker)
 *        auto -> signature detection -> adapted:neoforge-bot-compat (Mineflayer, no game client)
 *   B) 127.0.0.1:25573 (marker-proxy -> 25572, injects [minecraftagentmux:adapter=azalea-bridge] into SLP)
 *        auto -> explicit adapter marker -> adapted:azalea-bridge (Mineflayer, no game client)
 *   C) manual overrides, cache, and a forced-wrong-mode failure with clear diagnostics
 */
import path from 'node:path';
import { Recorder, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, waitForLog, tail, ROOT } from './lib.mjs';
import { sleep } from '../../src/core/util.js';

const PORT = Number(process.env.MC_AGENT_TEST_PORT || 8767);
const rec = new Recorder('e2e-adapted');
const patchedLog = path.join(ROOT, 'run', 'logs', 'neoforge-patched-server.log');
const proxyLog = path.join(ROOT, 'run', 'logs', 'marker-proxy.log');
let mcp;
let clientWrap;
try {
  console.log('== adapted e2e ==');
  mcp = await startMcpServer({ port: PORT, tag: 'adapted' });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-adapted');
  const { client } = clientWrap;

  // fresh cache for repeatable runs
  const cleared = await callTool(client, 'mc_cache', { clear: true });
  rec.check('mc_cache clear ok', cleared.ok && cleared.payload.cleared === true);

  const base = summarizeProcesses(listProcesses());
  rec.step('process baseline', base);
  rec.check('process baseline lists local java servers (>= 3) and no headlessmc process', base.javaCount >= 3 && base.headlessmcCount === 0, base);

  // ================= A) signature-detected adapted mode on 25572 =================
  const probeA = await callTool(client, 'mc_probe', { hostPort: '127.0.0.1:25572' });
  const pA = probeA.payload.decision || {};
  rec.step('A: mc_probe 25572', { decision: pA, probe: probeA.payload.probe });
  rec.check('A: probe auto on patched NeoForge -> mode=adapted:neoforge-bot-compat, backend=mineflayer', probeA.ok && pA.mode === 'adapted:neoforge-bot-compat' && pA.backend === 'mineflayer' && pA.adapter === 'neoforge-bot-compat', pA.reason || probeA.payload.error);
  rec.check('A: evidence shows NeoForge ping (isModded) + successful Mineflayer login probe on a modded server', (pA.evidence || []).some((e) => /status\.isModded=true/.test(e)) && (pA.evidence || []).some((e) => /Mineflayer login probe: joined/.test(e)) && (pA.evidence || []).some((e) => /modded server family=neoforge/.test(e)), pA.evidence);
  rec.check('A: adapter match explains signature (server-side compat or no client-required components)', (pA.evidence || []).some((e) => /server-side compat|no client-required/i.test(e)), pA.evidence);
  rec.check('A: server log shows azalea-bridge coremod patching NeoForge negotiation', /AzaleaBridge.*(patched|loaded|neutralized)|Patching NetworkComponentNegotiator/i.test(await waitForLog(patchedLog, /AzaleaBridge.*(loaded|patched|neutralized)|Patching NetworkComponentNegotiator/i, 3000) || (await import('node:fs')).readFileSync(patchedLog, 'utf8')));

  const connA = await callTool(client, 'mc_connect', { hostPort: '127.0.0.1:25572', username: 'AdaptBot' });
  const cA = connA.payload;
  rec.step('A: mc_connect 25572', { mode: cA.mode, backend: cA.backend, adapter: cA.adapter, fromCache: cA.fromCache, version: cA.version, connectDurationMs: cA.connectDurationMs, processModel: cA.processModel, decision: cA.decision, cap: cA.capabilities });
  rec.check('A: connect auto -> mode=adapted:neoforge-bot-compat, backend=mineflayer, adapter=neoforge-bot-compat', connA.ok && cA.mode === 'adapted:neoforge-bot-compat' && cA.backend === 'mineflayer' && cA.adapter === 'neoforge-bot-compat', cA.error || cA.mode);
  rec.check('A: connect reused cached decision (fromCache=true)', cA.fromCache === true);
  rec.check('A: processModel.launchesGameClient=false (protocol bot direct)', cA.processModel?.launchesGameClient === false);
  const afterA = summarizeProcesses(listProcesses());
  rec.step('A: processes after connect', afterA);
  rec.check('A: no new java process started -> no real client launched', afterA.javaCount === base.javaCount && afterA.headlessmcCount === 0, { before: base.javaPids, after: afterA.javaPids });
  rec.check('A: patched server log shows AdaptBot joined the game', !!(await waitForLog(patchedLog, /AdaptBot.*joined the game/, 6000)));

  const stateA = await callTool(client, 'mc_state', {});
  rec.step('A: mc_state', stateA.payload);
  rec.check('A: mc_state inWorld, username AdaptBot, position numeric, server brand shows neoforge', stateA.ok && stateA.payload.inWorld === true && stateA.payload.username === 'AdaptBot' && typeof stateA.payload.position?.x === 'number' && /neoforge/i.test(String(stateA.payload.game?.serverBrand)), { pos: stateA.payload.position, brand: stateA.payload.game?.serverBrand });

  const obsA = await callTool(client, 'mc_observe', { radius: 5, chatLimit: 5 });
  rec.step('A: mc_observe', { state: obsA.payload.state, nonAir: obsA.payload.nearbyBlocks?.nonAir, blockTypes: Object.keys(obsA.payload.nearbyBlocks?.counts || {}).slice(0, 10), entities: obsA.payload.nearbyEntities?.total, inventoryItems: obsA.payload.inventory?.items?.length, chat: obsA.payload.chat });
  rec.check('A: mc_observe returns real world data on the modded server (blocks>0, state inWorld)', obsA.ok && obsA.payload.nearbyBlocks?.nonAir > 0 && obsA.payload.state?.inWorld === true);

  const chatA = await callTool(client, 'mc_chat', { message: 'hello from adapted neoforge-bot-compat' });
  rec.check('A: mc_chat works in adapted mode', chatA.ok && chatA.payload.sent === true);
  rec.check('A: patched server log shows <AdaptBot> hello from adapted neoforge-bot-compat', !!(await waitForLog(patchedLog, /<AdaptBot> hello from adapted neoforge-bot-compat/, 6000)));

  // Terrain around the world spawn varies between runs; try a few headings with jump until the bot actually moves.
  let moveA = null;
  let movedYaw = null;
  for (const yaw of [0, 90, 180, -90]) {
    await callTool(client, 'mc_look', { yaw, pitch: 0 });
    moveA = await callTool(client, 'mc_move', { forward: 1, jump: true, ticks: 20 });
    if (moveA.ok && moveA.payload.movedDistance > 0.3) {
      movedYaw = yaw;
      break;
    }
  }
  rec.step('A: mc_move', { yawUsed: movedYaw, start: moveA.payload.start, end: moveA.payload.end, movedDistance: moveA.payload.movedDistance, ms: moveA.ms, attempts: 4 });
  rec.check('A: mc_move moves the adapted protocol bot (> 0.3 blocks in 20 ticks; tries up to 4 headings with jump)', moveA.ok && moveA.payload.movedDistance > 0.3, { moved: moveA.payload.movedDistance, start: moveA.payload.start, end: moveA.payload.end, yawUsed: movedYaw });

  const lookA = await callTool(client, 'mc_look', { yaw: 180, pitch: 0 });
  rec.check('A: mc_look yaw≈180° works in adapted mode', lookA.ok && Math.abs(lookA.payload.yawDeg - 180) < 1.5, lookA.payload.yawDeg);

  const shotA = await callTool(client, 'mc_screenshot', {});
  rec.check('A: mc_screenshot -> structured UNSUPPORTED_BY_MODE with mode=adapted:neoforge-bot-compat', shotA.isError && shotA.payload.error?.code === 'UNSUPPORTED_BY_MODE' && shotA.payload.error?.mode === 'adapted:neoforge-bot-compat' && shotA.payload.error?.backend === 'mineflayer', shotA.payload.error?.message);

  const discA = await callTool(client, 'mc_disconnect', {});
  rec.check('A: mc_disconnect ok', discA.ok && discA.payload.disconnected === true && discA.payload.mode === 'adapted:neoforge-bot-compat');
  rec.check('A: patched server log shows AdaptBot left the game', !!(await waitForLog(patchedLog, /AdaptBot left the game/, 6000)));

  // ================= B) explicit marker via marker proxy on 25573 =================
  const beforeB = summarizeProcesses(listProcesses());
  const probeB = await callTool(client, 'mc_probe', { hostPort: '127.0.0.1:25573' });
  const pB = probeB.payload.decision || {};
  rec.step('B: mc_probe 25573 (marker proxy)', { decision: pB, probe: probeB.payload.probe });
  rec.check('B: probe through marker proxy -> mode=adapted:azalea-bridge (explicit [minecraftagentmux:adapter=azalea-bridge])', probeB.ok && pB.mode === 'adapted:azalea-bridge' && pB.backend === 'mineflayer' && pB.adapter === 'azalea-bridge', pB.reason || probeB.payload.error);
  rec.check('B: evidence includes explicit adapter marker + protocol login probe joined', (pB.evidence || []).some((e) => /adapter marker: azalea-bridge/.test(e)) && (pB.evidence || []).some((e) => /Mineflayer login probe: joined/.test(e)), pB.evidence);
  rec.check('B: marker proxy log confirms injection of [minecraftagentmux:adapter=azalea-bridge]', /injected \[minecraftagentmux:adapter=azalea-bridge\]/.test((await import('node:fs')).readFileSync(proxyLog, 'utf8')));

  const connB = await callTool(client, 'mc_connect', { hostPort: '127.0.0.1:25573', username: 'MarkerBot' });
  const cB = connB.payload;
  rec.step('B: mc_connect 25573', { mode: cB.mode, backend: cB.backend, adapter: cB.adapter, fromCache: cB.fromCache, processModel: cB.processModel, decision: cB.decision, info: cB.info });
  rec.check('B: connect auto -> mode=adapted:azalea-bridge, backend=mineflayer, adapter=azalea-bridge', connB.ok && cB.mode === 'adapted:azalea-bridge' && cB.backend === 'mineflayer' && cB.adapter === 'azalea-bridge', cB.error || cB.mode);
  rec.check('B: processModel.launchesGameClient=false', cB.processModel?.launchesGameClient === false);
  const afterB = summarizeProcesses(listProcesses());
  rec.step('B: processes after connect', afterB);
  rec.check('B: no new java process started for explicit-marker adapted mode', afterB.javaCount === beforeB.javaCount && afterB.headlessmcCount === 0, { before: beforeB.javaPids, after: afterB.javaPids });
  rec.check('B: patched server log shows MarkerBot joined through the proxy', !!(await waitForLog(patchedLog, /MarkerBot.*joined the game/, 6000)));
  const stateB = await callTool(client, 'mc_state', {});
  rec.check('B: mc_state inWorld as MarkerBot', stateB.ok && stateB.payload.inWorld === true && stateB.payload.username === 'MarkerBot', { username: stateB.payload.username, pos: stateB.payload.position });
  const chatB = await callTool(client, 'mc_chat', { message: 'hello via marker proxy' });
  rec.check('B: chat through adapted:azalea-bridge reaches server log', chatB.ok && !!(await waitForLog(patchedLog, /<MarkerBot> hello via marker proxy/, 6000)));
  const discB = await callTool(client, 'mc_disconnect', {});
  rec.check('B: mc_disconnect ok', discB.ok && discB.payload.disconnected === true && discB.payload.mode === 'adapted:azalea-bridge');
  rec.check('B: patched server log shows MarkerBot left the game', !!(await waitForLog(patchedLog, /MarkerBot left the game/, 6000)));

  // ================= C) manual overrides + cache + forced failure diagnostics =================
  const cache = await callTool(client, 'mc_cache', {});
  const keys = (cache.payload.entries || []).map((e) => ({ key: e.key, mode: e.mode, backend: e.backend, adapter: e.adapter }));
  rec.step('C: mc_cache entries', keys);
  rec.check('C: cache stores adapted:neoforge-bot-compat for 25572 and adapted:azalea-bridge for 25573', keys.some((k) => k.key === '127.0.0.1:25572' && k.mode === 'adapted:neoforge-bot-compat') && keys.some((k) => k.key === '127.0.0.1:25573' && k.mode === 'adapted:azalea-bridge'), keys);

  const cachedProbe = await callTool(client, 'mc_probe', { hostPort: '127.0.0.1:25572', useCache: true });
  rec.check('C: mc_probe useCache=true returns cached decision without re-probing', cachedProbe.ok && cachedProbe.payload.cached === true && cachedProbe.payload.mode === 'adapted:neoforge-bot-compat', { cached: cachedProbe.payload.cached, mode: cachedProbe.payload.mode });

  const overrideAdapted = await callTool(client, 'mc_probe', { hostPort: '127.0.0.1:25572', mode: 'adapted:azalea-bridge' });
  rec.check('C: manual override mode=adapted:azalea-bridge -> decision.override=true, mode=adapted:azalea-bridge', overrideAdapted.ok && overrideAdapted.payload.decision.override === true && overrideAdapted.payload.decision.mode === 'adapted:azalea-bridge' && /manual override/.test(overrideAdapted.payload.decision.reason), overrideAdapted.payload.decision.reason);

  const overridePlain = await callTool(client, 'mc_probe', { hostPort: '127.0.0.1:25572', mode: 'mineflayer' });
  rec.check('C: manual override mode=mineflayer -> decision.override=true, mode=mineflayer, adapter=null', overridePlain.ok && overridePlain.payload.decision.override === true && overridePlain.payload.decision.mode === 'mineflayer' && overridePlain.payload.decision.adapter === null, overridePlain.payload.decision.reason);

  const overrideHmc = await callTool(client, 'mc_probe', { hostPort: '127.0.0.1:25572', mode: 'headlessmc' });
  rec.check('C: manual override mode=headlessmc on patched server -> decision mode=headlessmc override=true', overrideHmc.ok && overrideHmc.payload.decision.override === true && overrideHmc.payload.decision.mode === 'headlessmc', overrideHmc.payload.decision.reason);

  const badMode = await callTool(client, 'mc_probe', { hostPort: '127.0.0.1:25572', mode: 'warp-drive' });
  rec.check('C: invalid mode -> structured INVALID_ARGS error', badMode.isError && badMode.payload.error?.code === 'INVALID_ARGS', badMode.payload.error);

  // Forcing the wrong mode on the unpatched server must fail with a clear, structured diagnostic and no crash.
  const beforeFail = summarizeProcesses(listProcesses());
  const forcedFail = await callTool(client, 'mc_connect', { hostPort: '127.0.0.1:25571', mode: 'mineflayer', username: 'WrongModeBot', forceProbe: true });
  rec.step('C: forced mineflayer on unpatched NeoForge', forcedFail.payload);
  rec.check('C: forcing mineflayer on unpatched NeoForge returns CONNECT_FAILED with the NeoForge rejection reason', forcedFail.isError && forcedFail.payload.error?.code === 'CONNECT_FAILED' && /NeoForge/i.test(JSON.stringify(forcedFail.payload.error?.details || {})) && /install NeoForge/i.test(forcedFail.payload.error?.message || ''), { code: forcedFail.payload.error?.code, message: forcedFail.payload.error?.message?.slice(0, 300) });
  rec.check('C: failed forced connect carries mode/backend + routing diagnostics', forcedFail.payload.error?.mode === 'mineflayer' && forcedFail.payload.error?.backend === 'mineflayer' && forcedFail.payload.error?.details?.routing?.mode === 'mineflayer', { mode: forcedFail.payload.error?.mode, backend: forcedFail.payload.error?.backend, routingMode: forcedFail.payload.error?.details?.routing?.mode });
  const afterFail = summarizeProcesses(listProcesses());
  rec.check('C: failed forced connect leaves no java/headlessmc leftovers', afterFail.javaCount === beforeFail.javaCount && afterFail.headlessmcCount === 0);
  const stAfterFail = await callTool(client, 'mc_status', {});
  rec.check('C: agent remains idle after failed connect (connected=false)', stAfterFail.ok && stAfterFail.payload.connected === false);

  // Manual wrong mode warning in probe
  const probeWarn = await callTool(client, 'mc_probe', { hostPort: '127.0.0.1:25571', mode: 'mineflayer' });
  rec.check('C: probe with manual mineflayer on unpatched NeoForge returns override decision + warning that probe failed', probeWarn.ok && probeWarn.payload.decision.override === true && probeWarn.payload.decision.mode === 'mineflayer' && /probe indicates the protocol bot could not log in/i.test(probeWarn.payload.decision.warning || ''), probeWarn.payload.decision.warning);

  // clear cache at end
  const clearedEnd = await callTool(client, 'mc_cache', { clear: true });
  rec.check('C: cache cleared', clearedEnd.ok && clearedEnd.payload.cleared === true);
  const cacheAfter = await callTool(client, 'mc_cache', {});
  rec.check('C: cache empty after clear', cacheAfter.ok && (cacheAfter.payload.entries || []).length === 0);

  rec.save({ mcpServerLog: tail(mcp.logFile, 50), patchedServerLogTail: tail(patchedLog, 30), proxyLog: tail(proxyLog, 10) });
} catch (e) {
  rec.check('scenario completed without unexpected exception', false, e?.stack || String(e));
  rec.save({ error: e?.stack || String(e), patchedServerLogTail: tail(patchedLog, 40) });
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
