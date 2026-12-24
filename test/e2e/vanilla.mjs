/**
 * E2E scenario 1 — local vanilla 1.21.1 server (127.0.0.1:25570):
 *   MCP connect (auto) -> Mineflayer (no game client) -> observe/state/chat/move/look/interact
 *   -> unsupported-capability errors -> disconnect, with process-table evidence that no
 *   Minecraft client JVM was started.
 */
import path from 'node:path';
import { Recorder, checkServerBaseline, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, waitForLog, tail, LOGS, ROOT } from './lib.mjs';
import { sleep } from '../../src/legacy/core/util.js';

const PORT = Number(process.env.MC_AGENT_TEST_PORT || 8767);
const TARGET = '127.0.0.1:25570';
const rec = new Recorder('e2e-vanilla');
const serverLog = path.join(ROOT, 'run', 'logs', 'vanilla-server.log');
let mcp;
let clientWrap;
try {
  console.log('== vanilla e2e ==');
  mcp = await startMcpServer({ port: PORT, tag: 'vanilla' });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-vanilla');
  const { client } = clientWrap;

  // --- tool discovery ---
  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name);
  rec.step('tools/list', { count: names.length, names });
  rec.check('tools/list exposes the unified tool set (>= 20 tools)', names.length >= 20, { count: names.length });
  const requiredTools = ['mc_status', 'mc_probe', 'mc_connect', 'mc_disconnect', 'mc_adapters', 'mc_cache', 'mc_state', 'mc_observe', 'mc_screen', 'mc_screenshot', 'mc_chat', 'mc_move', 'mc_look', 'mc_interact', 'mc_click', 'mc_set_text', 'mc_press_key', 'mc_game_command', 'mc_wait', 'mc_logs', 'mc_backend_raw'];
  rec.check('all expected unified tools are present', requiredTools.every((n) => names.includes(n)), requiredTools.filter((n) => !names.includes(n)));
  const instructions = client.getInstructions?.() || '';
  rec.check('server instructions describe the three modes (mineflayer / adapted / headlessmc)', /mineflayer/i.test(instructions) && /adapted/i.test(instructions) && /headlessmc/i.test(instructions), instructions.slice(0, 200));

  // --- idle status ---
  const st0 = await callTool(client, 'mc_status', {});
  rec.step('mc_status (idle)', st0.payload);
  rec.check('idle mc_status: ok, connected=false, >=4 registered adapters', st0.ok && st0.payload.connected === false && Array.isArray(st0.payload.adapters) && st0.payload.adapters.length >= 4, { connected: st0.payload.connected, adapters: st0.payload.adapters?.map((a) => a.id) });

  // --- probe ---
  const probe = await callTool(client, 'mc_probe', { hostPort: TARGET });
  rec.step('mc_probe', { decision: probe.payload.decision, probe: probe.payload.probe });
  const pd = probe.payload.decision || {};
  rec.check('mc_probe auto: vanilla -> mineflayer (backend mineflayer, no adapter)', probe.ok && pd.mode === 'mineflayer' && pd.backend === 'mineflayer' && pd.adapter === null, pd.reason);
  rec.check('probe evidence contains SLP version/protocol + real login probe joined', (pd.evidence || []).some((e) => /Server List Ping OK/.test(e)) && (pd.evidence || []).some((e) => /Mineflayer login probe: joined/.test(e)), pd.evidence);

  // --- process baseline ---
  const before = summarizeProcesses(listProcesses());
  rec.step('process baseline before connect', before);
  checkServerBaseline(rec, before, 'vanilla');

  // --- connect (auto, cache hit from probe) ---
  const conn = await callTool(client, 'mc_connect', { hostPort: TARGET, username: 'MCPBot' });
  rec.step('mc_connect', { mode: conn.payload.mode, backend: conn.payload.backend, adapter: conn.payload.adapter, fromCache: conn.payload.fromCache, connectDurationMs: conn.payload.connectDurationMs, processModel: conn.payload.processModel, decision: conn.payload.decision, info: conn.payload.info });
  rec.check('mc_connect auto -> mode=mineflayer, backend=mineflayer, adapter=null', conn.ok && conn.payload.mode === 'mineflayer' && conn.payload.backend === 'mineflayer' && conn.payload.adapter === null, conn.payload.mode || conn.payload.error);
  rec.check('mc_connect reused the cached probe decision (fromCache=true)', conn.payload.fromCache === true);
  rec.check('processModel.launchesGameClient=false for mineflayer', conn.payload.processModel?.launchesGameClient === false);
  const afterConn = summarizeProcesses(listProcesses());
  rec.step('processes after connect', afterConn);
  rec.check('no new java process while Mineflayer bot is connected (no game client)', afterConn.javaCount === before.javaCount, { before: before.javaPids, after: afterConn.javaPids });
  rec.check('no headlessmc-mcp process started in mineflayer mode', afterConn.headlessmcCount === 0);
  rec.check('vanilla server log shows "MCPBot joined the game"', !!(await waitForLog(serverLog, /MCPBot.*joined the game/, 6000)));

  // --- status ---
  const st = await callTool(client, 'mc_status', {});
  rec.step('mc_status (connected)', { ok: st.ok, isError: st.isError, error: st.payload.error, mode: st.payload.mode, backend: st.payload.backend, inWorld: st.payload.inWorld, capabilities: st.payload.capabilities, position: st.payload.position, health: st.payload.health, game: st.payload.game });
  rec.check('mc_status: connected=true, mode=mineflayer, inWorld=true', st.ok && st.payload.connected === true && st.payload.mode === 'mineflayer' && st.payload.inWorld === true, st.payload.error || { connected: st.payload.connected, mode: st.payload.mode, inWorld: st.payload.inWorld });
  rec.check('capabilities: screenshot=false, move/look/interact/chat/state/observe=true', st.payload.capabilities?.screenshot === false && st.payload.capabilities?.move === true && st.payload.capabilities?.look === true && st.payload.capabilities?.interact === true && st.payload.capabilities?.chat === true && st.payload.capabilities?.state === true && st.payload.capabilities?.observe === true, { capabilities: st.payload.capabilities, error: st.payload.error });

  // --- state ---
  const state = await callTool(client, 'mc_state', {});
  const S = state.payload;
  rec.check('mc_state: vanilla 1.21.1 recipe synchronization decoded without a packet bypass',
    S.syncedRecipeCount > 0 && !S.recipeBypass, { recipes: S.syncedRecipeCount });
  rec.step('mc_state', S);
  rec.check('mc_state: inWorld, numeric position, username MCPBot, health in (0,20], dimension overworld, version 1.21.1', state.ok && S.inWorld === true && typeof S.position?.x === 'number' && typeof S.position?.y === 'number' && typeof S.position?.z === 'number' && S.username === 'MCPBot' && typeof S.health === 'number' && S.health > 0 && S.health <= 20 && /overworld/.test(String(S.game?.dimension)) && S.version === '1.21.1', { position: S.position, username: S.username, health: S.health, game: S.game, version: S.version });

  // --- observe ---
  const obs = await callTool(client, 'mc_observe', { radius: 6, entityRadius: 12, chatLimit: 5 });
  const O = obs.payload;
  rec.step('mc_observe', { state: O.state, nearbyBlocks: O.nearbyBlocks, nearbyEntities: O.nearbyEntities, inventory: O.inventory, chat: O.chat });
  rec.check('mc_observe: state + nearbyBlocks counts(nonAir>0) + nearbyEntities + inventory + chat array', obs.ok && O.state?.inWorld === true && O.nearbyBlocks?.nonAir > 0 && Array.isArray(Object.keys(O.nearbyBlocks?.counts || {})) && O.nearbyBlocks && O.nearbyEntities && O.inventory && Array.isArray(O.chat), { nonAir: O.nearbyBlocks?.nonAir, blockTypes: Object.keys(O.nearbyBlocks?.counts || {}).slice(0, 8), entityCount: O.nearbyEntities?.total, inventoryItems: O.inventory?.items?.length });
  rec.check('mc_observe nearbyBlocks top types look like a real overworld (grass/dirt/stone/log/leaves etc.)', Object.keys(O.nearbyBlocks?.counts || {}).some((k) => /grass|dirt|stone|leaves|log|sand|gravel|water/.test(k)), Object.keys(O.nearbyBlocks?.counts || {}).slice(0, 12));

  // --- chat + command ---
  const chat1 = await callTool(client, 'mc_chat', { message: 'hello from minecraft-agent-mux vanilla e2e' });
  rec.check('mc_chat sends player chat (sent=true, asCommand=false)', chat1.ok && chat1.payload.sent === true && chat1.payload.asCommand === false);
  rec.check('vanilla server log shows <MCPBot> hello from minecraft-agent-mux vanilla e2e', !!(await waitForLog(serverLog, /<MCPBot> hello from minecraft-agent-mux vanilla e2e/, 6000)));
  const chat2 = await callTool(client, 'mc_chat', { message: '/list' });
  rec.check('mc_chat with leading / is sent as a command (asCommand=true)', chat2.ok && chat2.payload.asCommand === true);
  await sleep(400);
  const logs = await callTool(client, 'mc_logs', { lines: 40 });
  rec.step('mc_logs after chat/command', logs.payload);
  rec.check('mc_logs chat log captured the /list server reply (players online)', (logs.payload.chatLog || []).some((c) => /players online|There are \d+ of a max/i.test(c.text || '')), (logs.payload.chatLog || []).slice(-5));

  // --- move (terrain around spawn varies; try up to 4 headings with jump) ---
  let move = null;
  let movedYaw = null;
  for (const yaw of [0, 90, 180, -90]) {
    await callTool(client, 'mc_look', { yaw, pitch: 0 });
    move = await callTool(client, 'mc_move', { forward: 1, ticks: 20, sprint: true, jump: true });
    if (move.ok && move.payload.movedDistance > 0.4) {
      movedYaw = yaw;
      break;
    }
  }
  rec.step('mc_move', { yawUsed: movedYaw, ticks: move.payload.ticks, controls: move.payload.controls, start: move.payload.start, end: move.payload.end, movedDistance: move.payload.movedDistance, horizontalDistance: move.payload.horizontalDistance, onGround: move.payload.onGround, ms: move.ms });
  rec.check('mc_move forward 20 ticks (+sprint/jump) moved > 0.4 blocks (real physics)', move.ok && move.payload.movedDistance > 0.4 && move.payload.ticks === 20, { moved: move.payload.movedDistance, start: move.payload.start, end: move.payload.end, yawUsed: movedYaw });

  // --- look ---
  const look = await callTool(client, 'mc_look', { yaw: 90, pitch: 12 });
  rec.step('mc_look', { previousYawDeg: look.payload.previousYawDeg, yawDeg: look.payload.yawDeg, pitchDeg: look.payload.pitchDeg });
  rec.check('mc_look sets yaw≈90° and pitch≈12°', look.ok && Math.abs(look.payload.yawDeg - 90) < 1.5 && Math.abs(look.payload.pitchDeg - 12) < 1.5, { yaw: look.payload.yawDeg, pitch: look.payload.pitchDeg });

  // --- interact: switch hotbar + drop/use error clarity ---
  const sw = await callTool(client, 'mc_interact', { action: 'switch_hotbar', slot: 3 });
  rec.check('mc_interact switch_hotbar slot 3 selects slot 3', sw.ok && sw.payload.slot === 3 && sw.payload.state?.quickBarSlot === 3, { slot: sw.payload.slot, held: sw.payload.heldItem });
  const swObs = await callTool(client, 'mc_observe', { radius: 2, includeBlocks: false, includeEntities: false, includeInventory: true, chatLimit: 0 });
  rec.check('mc_observe inventory reflects selectedSlot=3', swObs.payload.inventory?.selectedSlot === 3, { selectedSlot: swObs.payload.inventory?.selectedSlot });
  const badInteract = await callTool(client, 'mc_interact', { action: 'use_block', x: 0, y: 0, z: 0 });
  rec.check('mc_interact out-of-reach/use_block returns structured ACTION_FAILED (not a crash)', badInteract.isError && ['ACTION_FAILED', 'INVALID_ARGS'].includes(badInteract.payload.error?.code), badInteract.payload.error);

  // --- wait ---
  const w = await callTool(client, 'mc_wait', { ticks: 5 });
  rec.check('mc_wait(ticks=5) returns fresh state', w.ok && w.payload.waitedTicks === 5 && w.payload.state?.inWorld === true);

  // --- screen (no container open) ---
  const scr = await callTool(client, 'mc_screen', {});
  rec.check('mc_screen in mineflayer: screen=null note (no container open)', scr.ok && scr.payload.screen === null && typeof scr.payload.note === 'string');

  // --- unsupported capabilities return structured errors with mode ---
  const shot = await callTool(client, 'mc_screenshot', {});
  rec.step('mc_screenshot (mineflayer)', shot.payload);
  rec.check('mc_screenshot in mineflayer -> isError UNSUPPORTED_BY_MODE with mode=mineflayer/backend=mineflayer', shot.isError && shot.payload.error?.code === 'UNSUPPORTED_BY_MODE' && shot.payload.error?.mode === 'mineflayer' && shot.payload.error?.backend === 'mineflayer', shot.payload.error?.message);
  const pk = await callTool(client, 'mc_press_key', { key: 'escape' });
  rec.check('mc_press_key in mineflayer -> UNSUPPORTED_BY_MODE', pk.isError && pk.payload.error?.code === 'UNSUPPORTED_BY_MODE' && pk.payload.error?.mode === 'mineflayer');
  const gc = await callTool(client, 'mc_game_command', { command: 'help' });
  rec.check('mc_game_command in mineflayer -> UNSUPPORTED_BY_MODE', gc.isError && gc.payload.error?.code === 'UNSUPPORTED_BY_MODE' && gc.payload.error?.mode === 'mineflayer');

  // --- cache entry ---
  const cache = await callTool(client, 'mc_cache', {});
  const entry = cache.payload.entries?.find((e) => e.key === TARGET);
  rec.step('mc_cache', { entries: cache.payload.entries?.map((e) => ({ key: e.key, mode: e.mode, checkedAt: e.checkedAt, expiresAt: e.expiresAt })) });
  rec.check('per-server cache has 127.0.0.1:25570 -> mode=mineflayer', cache.ok && entry?.mode === 'mineflayer' && entry?.backend === 'mineflayer', entry && { key: entry.key, mode: entry.mode, checkedAt: entry.checkedAt });

  // --- disconnect & cleanup ---
  const disc = await callTool(client, 'mc_disconnect', {});
  rec.step('mc_disconnect', disc.payload);
  rec.check('mc_disconnect ok (disconnected=true, backend=mineflayer)', disc.ok && disc.payload.disconnected === true && disc.payload.mode === 'mineflayer');
  rec.check('vanilla server log shows "MCPBot left the game"', !!(await waitForLog(serverLog, /MCPBot left the game/, 6000)));
  await sleep(500);
  const afterDisc = summarizeProcesses(listProcesses());
  rec.step('processes after disconnect', afterDisc);
  rec.check('after disconnect: no leftover java client / headlessmc process (same java count as baseline)', afterDisc.javaCount === before.javaCount && afterDisc.headlessmcCount === 0, { before: before.javaPids, after: afterDisc.javaPids, headlessmc: afterDisc.headlessmc });
  const stEnd = await callTool(client, 'mc_status', {});
  rec.check('mc_status after disconnect -> connected=false', stEnd.ok && stEnd.payload.connected === false);

  rec.save({ target: TARGET, mcpServerLog: tail(mcp.logFile, 40), serverLogTail: tail(serverLog, 30) });
} catch (e) {
  rec.check('scenario completed without unexpected exception', false, e?.stack || String(e));
  rec.save({ target: TARGET, error: e?.stack || String(e), serverLogTail: tail(serverLog, 30) });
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
