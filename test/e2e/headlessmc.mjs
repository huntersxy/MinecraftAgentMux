/**
 * E2E scenario 2 — modded local NeoForge 1.21.1 server without a server-side
 * compat adapter (127.0.0.1:25571):
 *   auto probe: NeoForge rejects the Mineflayer protocol bot -> decision headlessmc
 *   mc_connect (auto) -> HeadlessMC launches a REAL NeoForge client headlessly
 *   -> get_state / get_screen / click / set_text / press_key / chat / move / raw game_command / logs
 *   -> mc_screenshot explains why headless rendering is disabled
 *   -> disconnect stops the client + headlessmc-mcp and leaves no leftover processes.
 */
import path from 'node:path';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { Recorder, checkServerBaseline, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, waitForLog, tail, ROOT, SCREENSHOTS } from './lib.mjs';
import { sleep } from '../../src/legacy/core/util.js';

const PORT = Number(process.env.MC_AGENT_TEST_PORT || 8767);
const TARGET = '127.0.0.1:25571';
const rec = new Recorder('e2e-headlessmc');
const serverLog = path.join(ROOT, 'run', 'logs', 'neoforge-unpatched-server.log');
const hmcMcpLog = path.join(ROOT, 'run', 'logs', 'headlessmc-mcp.log');
const profileDir = path.join(ROOT, '.hmc-home', 'xdg-data', 'headlessmc', 'client', 'mc-agent-neoforge');
const clientLatestLog = path.join(profileDir, 'logs', 'latest.log');
let mcp;
let clientWrap;
try {
  console.log('== headlessmc e2e ==');
  // Exercise the unbridged fallback. baritone-client.mjs uses its own bridged profile.
  mcp = await startMcpServer({ port: PORT, tag: 'headlessmc', extraEnv: { MC_AGENT_BARITONE_INSTALL: 'false' } });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-headlessmc');
  const { client } = clientWrap;

  await callTool(client, 'mc_cache', { clear: true });

  // --- process baseline ---
  const before = summarizeProcesses(listProcesses());
  rec.step('process baseline before connect', before);
  checkServerBaseline(rec, before, 'neoforge-unpatched');

  // --- probe: NeoForge rejection -> headlessmc ---
  const probe = await callTool(client, 'mc_probe', { hostPort: TARGET });
  const pd = probe.payload.decision || {};
  rec.step('mc_probe 25571', { decision: pd, probe: probe.payload.probe });
  rec.check('mc_probe auto on unpatched NeoForge -> mode=headlessmc, backend=headlessmc', probe.ok && pd.mode === 'headlessmc' && pd.backend === 'headlessmc' && pd.adapter === null, pd.reason || probe.payload.error);
  rec.check('probe evidence: ping isModded=true + Mineflayer login rejected at configuration (modded-reject) with NeoForge message', (pd.evidence || []).some((e) => /status\.isModded=true/.test(e)) && (pd.evidence || []).some((e) => /stage=configuration/.test(e) && /kind=modded-reject/.test(e) && /install NeoForge/i.test(e)), pd.evidence);
  rec.check('decision reason states fallback to real headless client via HeadlessMC', /fallback to real headless client via HeadlessMC/i.test(pd.reason || ''), pd.reason);
  const afterProbe = summarizeProcesses(listProcesses());
  rec.check('mc_probe on a headlessmc-routed server does NOT launch any client or HEADLESSMC process', afterProbe.javaCount === before.javaCount && afterProbe.headlessmcCount === 0, afterProbe);

  // --- connect (auto, cached decision -> headlessmc real client) ---
  const conn = await callTool(client, 'mc_connect', { hostPort: TARGET, username: 'AgentBot' });
  const c = conn.payload;
  rec.step('mc_connect 25571', { ok: conn.ok, mode: c.mode, backend: c.backend, fromCache: c.fromCache, connectDurationMs: c.connectDurationMs, processModel: c.processModel, decision: c.decision, info: { instance: c.info?.instance, pid: c.info?.pid, profile: c.info?.profile, connectDurationMs: c.info?.connectDurationMs, worldLoaded: c.info?.worldLoaded, launch: c.info?.launch }, error: c.error });
  rec.check('mc_connect auto -> mode=headlessmc, backend=headlessmc, fromCache=true', conn.ok && c.mode === 'headlessmc' && c.backend === 'headlessmc' && c.fromCache === true, c.error || c.mode);
  rec.check('processModel.launchesGameClient=true with gamePid and hmcMcpPid', c.processModel?.launchesGameClient === true && Number.isInteger(c.processModel?.gamePid) && Number.isInteger(c.processModel?.hmcMcpPid), c.processModel);

  const clientName = c.info?.state?.playerName || 'Offline';
  const afterConn = summarizeProcesses(listProcesses());
  rec.step('processes after connect', afterConn);
  rec.check('a REAL game client JVM is now running (javaCount increased by 1) and its pid matches processModel.gamePid', afterConn.javaCount === before.javaCount + 1 && afterConn.javaPids.includes(c.processModel?.gamePid), { before: before.javaPids, after: afterConn.javaPids, gamePid: c.processModel?.gamePid });
  rec.check('headlessmc-mcp child process is running (headlessmcCount >= 1)', afterConn.headlessmcCount >= 1, afterConn.headlessmc);
  rec.check('unpatched server log shows the real client joined the game', !!(await waitForLog(serverLog, new RegExp(`(?:${clientName}|AgentBot|Offline).*joined the game`), 8000)), { clientName });
  const mods = readdirSync(path.join(profileDir, 'mods')).sort();
  rec.step('headlessmc profile mods', mods);
  rec.check('HeadlessMC profile contains HMC-Specifics + hmc-mcp-bridge + the required server mod (rollinggate-required.jar)', mods.some((m) => /^hmc-specifics-1\.21\.1/.test(m)) && mods.includes('hmc-mcp-bridge.jar') && mods.includes('rollinggate-required.jar'), mods);

  // --- status ---
  const st = await callTool(client, 'mc_status', {});
  rec.step('mc_status (headlessmc)', { connected: st.payload.connected, mode: st.payload.mode, inWorld: st.payload.inWorld, instance: st.payload.instance, pid: st.payload.pid, screen: st.payload.screen, capabilities: st.payload.capabilities, state: { position: st.payload.state?.position, health: st.payload.state?.health, dimension: st.payload.state?.dimension } });
  rec.check('mc_status: connected, mode=headlessmc, inWorld=true, instance/pid present', st.ok && st.payload.connected === true && st.payload.mode === 'headlessmc' && st.payload.inWorld === true && !!st.payload.instance && Number.isInteger(st.payload.pid));
  rec.check('capabilities: state/observe/screen/click/setText/pressKey/chat/move/game_command=true; look/interact/screenshot=false', st.payload.capabilities?.state && st.payload.capabilities?.observe && st.payload.capabilities?.screen && st.payload.capabilities?.click && st.payload.capabilities?.setText && st.payload.capabilities?.pressKey && st.payload.capabilities?.chat && st.payload.capabilities?.move && st.payload.capabilities?.rawGameCommand && st.payload.capabilities?.look === false && st.payload.capabilities?.interact === false && st.payload.capabilities?.screenshot === false, st.payload.capabilities);

  // --- state ---
  const state = await callTool(client, 'mc_state', {});
  const S = state.payload;
  rec.step('mc_state', { ...S, metrics: undefined });
  rec.check('mc_state: inWorld=true, numeric position (x/y/z), health in (0,20], dimension overworld, serverAddress=127.0.0.1:25571, brand neoforge', state.ok && S.inWorld === true && typeof S.position?.x === 'number' && typeof S.position?.y === 'number' && typeof S.position?.z === 'number' && typeof S.health === 'number' && S.health > 0 && S.health <= 20 && /overworld/.test(String(S.dimension)) && String(S.serverAddress).includes('25571') && /neoforge/i.test(String(S.serverBrand)), { position: S.position, health: S.health, dimension: S.dimension, serverAddress: S.serverAddress, serverBrand: S.serverBrand });
  rec.check('mc_state: playerName + players list + clientVersion 1.21.1 + fps present', !!S.playerName && Array.isArray(S.players) && S.players.some((p) => p.name === S.playerName) && S.clientVersion === '1.21.1' && typeof S.clientFps === 'number', { playerName: S.playerName, players: S.players, clientVersion: S.clientVersion, fps: S.clientFps });

  // --- screen: in-world (null) -> inventory via key 'e' -> back ---
  const scr0 = await callTool(client, 'mc_screen', {});
  rec.check('mc_screen in world: screen=null (no GUI open)', scr0.ok && scr0.payload.screen === null, scr0.payload.screen);
  const pkE = await callTool(client, 'mc_press_key', { key: 'e' });
  rec.check('mc_press_key "e" opens InventoryScreen', pkE.ok && pkE.payload.pressed === true && /InventoryScreen/.test(String(pkE.payload.screen?.screen)), pkE.payload.screen?.screen || pkE.payload.error);
  const invScreen = await callTool(client, 'mc_screen', {});
  const invEls = invScreen.payload.elements || [];
  writeFileSync(path.join(SCREENSHOTS, 'headlessmc-inventory-screen.json'), JSON.stringify(invScreen.payload, null, 2));
  rec.step('inventory screen', { screen: invScreen.payload.screen, elementCount: invEls.length, sample: invEls.slice(0, 6) });
  rec.check('mc_screen(InventoryScreen) returns element tree (slots/buttons with ids/positions)', invScreen.ok && /InventoryScreen/.test(String(invScreen.payload.screen)) && invEls.length > 10 && invEls.every((e) => Number.isInteger(e.id) && Number.isInteger(e.x) && Number.isInteger(e.y)), { count: invEls.length });
  const pkEsc = await callTool(client, 'mc_press_key', { key: 'escape' });
  rec.check('mc_press_key "escape" closes the inventory back to the world', pkEsc.ok && pkEsc.payload.screen?.screen === null, pkEsc.payload.screen?.screen);

  // --- pause menu: open with escape, list buttons, click "Back to Game" ---
  const pkPause = await callTool(client, 'mc_press_key', { key: 'escape' });
  const pauseScreen = pkPause.payload.screen || {};
  const pauseEls = pauseScreen.elements || [];
  writeFileSync(path.join(SCREENSHOTS, 'headlessmc-pause-screen.json'), JSON.stringify(pauseScreen, null, 2));
  rec.step('pause screen', { screen: pauseScreen.screen, elements: pauseEls });
  rec.check('mc_press_key "escape" opens a pause/menu screen with clickable buttons', pkPause.ok && !!pauseScreen.screen && /Pause|Menu/i.test(String(pauseScreen.screen)) && pauseEls.some((e) => e.kind === 'button' && e.enabled !== false), { screen: pauseScreen.screen, buttons: pauseEls.filter((e) => e.kind === 'button').map((e) => e.text) });
  const backBtn = pauseEls.find((e) => /back to game|return to game|回到游戏|返回游戏/i.test(String(e.text || ''))) || pauseEls.find((e) => e.kind === 'button' && /back|game/i.test(String(e.text || '')));
  if (backBtn) {
    const clickRes = await callTool(client, 'mc_click', { elementId: backBtn.id, button: 0 });
    rec.step('mc_click Back to Game', { elementId: backBtn.id, text: backBtn.text, screenNow: clickRes.payload.screen?.screen, hmcOutput: clickRes.payload.hmcOutput?.slice(0, 300) });
    rec.check('mc_click(elementId) clicks the pause menu button and returns to the world (screen=null)', clickRes.ok && clickRes.payload.clicked === true && clickRes.payload.screen?.screen === null, { clicked: clickRes.payload.clicked, screen: clickRes.payload.screen?.screen, err: clickRes.payload.error?.message });
  } else {
    rec.check('mc_click: found a "Back to Game" button on the pause screen', false, pauseEls.map((e) => e.text));
    await callTool(client, 'mc_press_key', { key: 'escape' });
  }

  // --- chat GUI: open with 't', inspect screen/text field, close ---
  const pkT = await callTool(client, 'mc_press_key', { key: 't' });
  const chatScreen = pkT.payload.screen || {};
  const chatEls = chatScreen.elements || [];
  rec.step('chat screen after pressing t', { screen: chatScreen.screen, elements: chatEls });
  const chatField = chatEls.find((e) => e.kind === 'textField') || chatEls.find((e) => /EditBox|TextField/i.test(String(e.type || '')));
  rec.check('mc_press_key "t" opens ChatScreen', pkT.ok && /ChatScreen/.test(String(chatScreen.screen)), chatScreen.screen);
  if (chatField) {
    const setRes = await callTool(client, 'mc_set_text', { elementId: chatField.id, text: 'chat typed via mc_set_text' });
    rec.check('mc_set_text sets text of the chat text field', setRes.ok && setRes.payload.set === true, { elementId: chatField.id, err: setRes.payload.error?.message });
    const enter = await callTool(client, 'mc_press_key', { key: 'enter' });
    rec.check('pressing enter sends the typed chat to the server log', !!(await waitForLog(serverLog, new RegExp(`<(?:${clientName}|Offline|AgentBot)> chat typed via mc_set_text`), 6000)), { screenAfter: enter.payload.screen?.screen });
  } else {
    rec.note('ChatScreen from get_screen did not expose a text field element; mc_set_text verified only via structured error path');
    const setErr = await callTool(client, 'mc_set_text', { elementId: 99999, text: 'x' });
    rec.check('mc_set_text with an invalid element id returns a structured error (not a crash)', setErr.isError, setErr.payload.error?.code);
    await callTool(client, 'mc_press_key', { key: 'escape' });
  }

  // --- observe (state + screen + rendered text) ---
  const obs = await callTool(client, 'mc_observe', { renderMs: 500 });
  const O = obs.payload;
  writeFileSync(path.join(SCREENSHOTS, 'headlessmc-rendered-text.txt'), (O.renderedText?.lines || []).map((l) => `x=${l.x} y=${l.y} text=${l.text}`).join('\n') + '\n');
  writeFileSync(path.join(SCREENSHOTS, 'headlessmc-observe.json'), JSON.stringify(O, null, 2));
  rec.step('mc_observe', { state: { inWorld: O.state?.inWorld, position: O.state?.position }, screen: O.screen?.screen, renderedLines: O.renderedText?.lines?.length, renderedSample: (O.renderedText?.texts || []).slice(0, 8), chatFromRender: O.chatFromRender, notes: O.notes });
  rec.check('mc_observe: state + screen + renderedText list captured from the real client font renderer', obs.ok && O.state?.inWorld === true && Array.isArray(O.renderedText?.lines) && O.renderedText.lines.length > 0, { lines: O.renderedText?.lines?.length, sample: (O.renderedText?.texts || []).slice(0, 4) });
  rec.check('mc_observe rendered text contains real Minecraft HUD/chat strings', (O.renderedText?.texts || []).some((t) => /Offline|AgentBot|Minecraft|Health|Chat|Hotbar|sprint|slot/i.test(t)), (O.renderedText?.texts || []).slice(0, 8));

  // --- chat + logs ---
  const chatMsg = 'hello from minecraft-agent-mux headlessmc e2e';
  const chat = await callTool(client, 'mc_chat', { message: chatMsg });
  rec.check('mc_chat sends chat through the real client (sent=true)', chat.ok && chat.payload.sent === true && chat.payload.asCommand === false, chat.payload.error?.message);
  const chatLogMatch = await waitForLog(serverLog, new RegExp(`<[^>]+> ${chatMsg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 6000);
  rec.check('server log records the real client chat message', !!chatLogMatch, chatLogMatch);
  const cmd = await callTool(client, 'mc_chat', { message: '/list' });
  await sleep(500);
  const renderCmd = await callTool(client, 'mc_game_command', { command: 'render 500 -t', timeoutSeconds: 10 });
  const cmdRenderText = String(renderCmd.payload.hmcOutput || '');
  let latestForCmd = '';
  try {
    latestForCmd = readFileSync(clientLatestLog, 'utf8');
  } catch {}
  rec.check('mc_chat "/list" is sent as a command and its server reply reaches the real client (render text / client log)', cmd.ok && cmd.payload.asCommand === true && (/players online|There are \d+ of a max/i.test(cmdRenderText) || /players online|There are \d+ of a max/i.test(latestForCmd)), { renderSnippet: cmdRenderText.slice(0, 300) });
  const logs = await callTool(client, 'mc_logs', { lines: 40 });
  rec.step('mc_logs', { instanceLogHead: String(logs.payload.instanceLog || '').slice(0, 600), serverPortion: String(logs.payload.instanceLog || '').split('\n').filter((l) => /Offline|joined|logged in|server/i.test(l)).slice(0, 8) });
  rec.check('mc_logs returns the real client instance log via headlessmc-mcp', logs.ok && /instance \d+:/.test(String(logs.payload.instanceLog || '')) && String(logs.payload.instanceLog || '').length > 200, String(logs.payload.instanceLog || '').slice(0, 200));

  // --- move via HMC key hold (HMC-Specifics has no mouse-look, so try a few directions with jump) ---
  let move = null;
  const attempts = [
    { forward: 1, jump: true, durationMs: 900 },
    { forward: -1, jump: true, durationMs: 900 },
    { strafe: 1, jump: true, durationMs: 900 },
    { strafe: -1, jump: true, durationMs: 900 },
  ];
  for (const a of attempts) {
    move = await callTool(client, 'mc_move', a);
    if (move.ok && typeof move.payload.movedDistance === 'number' && move.payload.movedDistance > 0.2) break;
  }
  rec.step('mc_move', { method: move.payload.method, keys: move.payload.keys, durationMs: move.payload.durationMs, start: move.payload.start, end: move.payload.end, movedDistance: move.payload.movedDistance, horizontalDistance: move.payload.horizontalDistance, note: move.payload.note });
  rec.check('mc_move holds movement keys in the real client and player position changes (movedDistance > 0.2)', move.ok && Array.isArray(move.payload.keys) && move.payload.keys.some((k) => ['w', 's', 'a', 'd'].includes(k)) && typeof move.payload.movedDistance === 'number' && move.payload.movedDistance > 0.2, { start: move.payload.start, end: move.payload.end, movedDistance: move.payload.movedDistance, err: move.payload.error?.message });

  // --- raw game commands + backend raw ---
  const render = await callTool(client, 'mc_game_command', { command: 'render 400 -t', timeoutSeconds: 10 });
  rec.step('mc_game_command render', { output: String(render.payload.hmcOutput || '').slice(0, 500) });
  rec.check('mc_game_command "render 400 -t" returns rendered on-screen text lines (HUD/chat)', render.ok && /text=/.test(String(render.payload.hmcOutput || '')) && /<(?:Offline|AgentBot)|hello from minecraft-agent-mux headlessmc e2e|Chat/.test(String(render.payload.hmcOutput || '')), String(render.payload.hmcOutput || '').slice(0, 300));
  const metrics = await callTool(client, 'mc_game_command', { command: 'metrics tps ping players', timeoutSeconds: 10 });
  rec.check('mc_game_command "metrics tps ping players" returns metric output', metrics.ok && /players\.count|players\.list|server\.ping/.test(String(metrics.payload.hmcOutput || '')), String(metrics.payload.hmcOutput || '').slice(0, 200));
  const rawInst = await callTool(client, 'mc_backend_raw', { tool: 'list_instances', args: {} });
  rec.check('mc_backend_raw list_instances shows our controllable running instance', rawInst.ok && /instance \d+:.*running.*controllable/s.test(String(rawInst.payload.text || '')), String(rawInst.payload.text || '').slice(0, 200));

  // --- wait ---
  const wait = await callTool(client, 'mc_wait', { ms: 300 });
  rec.check('mc_wait(ms=300) returns fresh state', wait.ok && wait.payload.waitedMs === 300 && wait.payload.state?.inWorld === true);

  // --- unsupported capabilities ---
  const look = await callTool(client, 'mc_look', { yaw: 90 });
  rec.check('mc_look in headlessmc -> UNSUPPORTED_BY_MODE with mode=headlessmc', look.isError && look.payload.error?.code === 'UNSUPPORTED_BY_MODE' && look.payload.error?.mode === 'headlessmc', look.payload.error?.message);
  const interact = await callTool(client, 'mc_interact', { action: 'use_item' });
  rec.check('mc_interact in headlessmc -> UNSUPPORTED_BY_MODE with mode=headlessmc', interact.isError && interact.payload.error?.code === 'UNSUPPORTED_BY_MODE' && interact.payload.error?.mode === 'headlessmc', interact.payload.error?.message);
  const shot = await callTool(client, 'mc_screenshot', {});
  rec.step('mc_screenshot (headlessmc)', shot.payload);
  rec.check('mc_screenshot in headlessmc -> UNSUPPORTED_BY_MODE explaining headless rendering is disabled (with HMC output)', shot.isError && shot.payload.error?.code === 'UNSUPPORTED_BY_MODE' && shot.payload.error?.mode === 'headlessmc' && /not render|does not render|headless/i.test(shot.payload.error?.message + ' ' + JSON.stringify(shot.payload.error?.details || {})), shot.payload.error?.message?.slice(0, 300));

  // --- disconnect + cleanup ---
  const kept = await callTool(client, 'mc_disconnect', { keepClient: true });
  const idle = await callTool(client, 'mc_status', {});
  rec.check('keepClient leaves the JVM available without an active world', kept.payload.clientKeptRunning === true
    && idle.payload.connected === false && idle.payload.inWorld === false);
  const rejoin = await callTool(client, 'mc_connect', { hostPort: TARGET, username: 'AgentBot' });
  rec.check('rejoin reuses both the game JVM and its controller', rejoin.ok && rejoin.payload.inWorld
    && rejoin.payload.info?.reusedClient && rejoin.payload.processModel?.gamePid === c.processModel.gamePid
    && rejoin.payload.processModel?.hmcMcpPid === c.processModel.hmcMcpPid, rejoin.payload.processModel);
  const disc = await callTool(client, 'mc_disconnect', {});
  rec.step('mc_disconnect', { ok: disc.payload.ok, disconnected: disc.payload.disconnected, stopped: disc.payload.stopped, forcedKill: disc.payload.forcedKill, instance: disc.payload.instance, pid: disc.payload.pid });
  rec.check('mc_disconnect stops the real client without force kill (stopped=true, forcedKill=false)', disc.ok && disc.payload.disconnected === true && disc.payload.stopped === true && disc.payload.forcedKill === false, disc.payload.error?.message);
  const leftMatch = await waitForLog(serverLog, /(?:Offline|AgentBot).*left the game/, 6000);
  rec.check('server log shows the real client left the game', !!leftMatch, leftMatch);
  await sleep(800);
  const afterDisc = summarizeProcesses(listProcesses());
  rec.step('processes after disconnect', afterDisc);
  rec.check('after disconnect: game JVM and headlessmc-mcp are gone; javaCount back to baseline', afterDisc.javaCount === before.javaCount && afterDisc.headlessmcCount === 0, { before: before.javaPids, after: afterDisc.javaPids, headlessmc: afterDisc.headlessmc });
  const stEnd = await callTool(client, 'mc_status', {});
  rec.check('mc_status after disconnect: idle (connected=false) and MCP server still responsive', stEnd.ok && stEnd.payload.connected === false);
  const latestLog = readFileSync(clientLatestLog, 'utf8');
  rec.check('client latest.log contains chat + graceful stop ("Stopping!")', /\[CHAT\].*hello from minecraft-agent-mux headlessmc e2e/.test(latestLog) && /Stopping!/.test(latestLog));

  rec.save({
    target: TARGET,
    clientName,
    processBaseline: before,
    processesAfterConnect: afterConn,
    processesAfterDisconnect: afterDisc,
    serverLogTail: tail(serverLog, 40),
    clientLatestLogTail: tail(clientLatestLog, 25),
    hmcMcpLogTail: tail(hmcMcpLog, 30),
    mcpServerLogTail: tail(mcp.logFile, 50),
  });
} catch (e) {
  rec.check('scenario completed without unexpected exception', false, e?.stack || String(e));
  rec.save({ error: e?.stack || String(e), serverLogTail: tail(serverLog, 40), hmcMcpLogTail: tail(hmcMcpLog, 40) });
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
