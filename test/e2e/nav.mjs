#!/usr/bin/env node
/**
 * E2E scenario: Baritone-grade navigation for the Mineflayer protocol bot
 * (mc_goto / mc_mine / mc_follow / mc_stop / mc_path) on the local vanilla
 * 1.21.1 test server (127.0.0.1:25570).
 *
 * Uses its own MCP HTTP server (default port 8795) and its own per-server cache
 * file so the live 8767 serve / 25565 playground server are never touched.
 *
 *   node test/e2e/nav.mjs [--port 8795] [--keep-server]
 *
 * Covered:
 *   A. tools/list exposes the navigation tools + capabilities
 *   B. long-distance cross-terrain goto (spawn -> ~192,0, the historical failure target)
 *   C. wall dig through a stone wall placed by an op bot
 *   D. scaffolding tower goto (needs gathered dirt + placed blocks)
 *   E. NO_PATH failure inside a bedrock box (structured reason, no hang)
 *   F. mc_stop cancels a running goto and releases controls
 *   G. low-health danger guard aborts instead of dying
 *   H. mine by block type (oak_log) with drop collection
 *   I. mine by region and by exact coordinate
 *   J. follow a second protocol bot (FollowTarget) that walks away, then stop
 *   K. mc_path status snapshots + task history
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { installRecipeDecoder } from '../../src/legacy/core/mineflayer-compat.js';
import { Recorder, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, tail, LOGS, ROOT } from './lib.mjs';
import { sleep } from '../../src/legacy/core/util.js';

const argv = process.argv.slice(2);
const PORT = Number(process.env.MC_AGENT_NAV_PORT || (argv.includes('--port') ? argv[argv.indexOf('--port') + 1] : 8795));
const KEEP_SERVER = argv.includes('--keep-server');
const TARGET = '127.0.0.1:25570';
const CACHE_FILE = path.join(ROOT, 'run', 'state', 'server-cache-nav.json');
const rec = new Recorder('e2e-nav');
const serverLog = path.join(ROOT, 'run', 'logs', 'vanilla-server.log');
let mcp;
let clientWrap;
let opBot = null;
let targetBot = null;

const brief = (r) => ({
  ok: r?.ok,
  isError: r?.isError,
  payloadOk: r?.payload?.ok,
  taskId: r?.payload?.taskId,
  state: r?.payload?.state,
  error: r?.payload?.error ? { code: r.payload.error.code, reason: r.payload.error.reason, message: r.payload.error.message } : null,
  result: r?.payload?.result
    ? {
        arrived: r.payload.result.arrived,
        mined: r.payload.result.mined,
        collected: r.payload.result.collected,
        traveledDistance: r.payload.result.traveledDistance,
        blocksDug: r.payload.result.blocksDug,
        scaffold: r.payload.result.scaffold,
        endedBy: r.payload.result.endedBy,
        finalDistance: r.payload.result.finalDistance,
      }
    : null,
});

function ensureVanillaServer() {
  const status = spawnSync(process.execPath, ['scripts/servers.mjs', 'status'], { cwd: ROOT, encoding: 'utf8' });
  if (/RUNNING\s+vanilla/.test(status.stdout || '')) {
    console.log('[nav] vanilla 25570 already running');
    return { started: false };
  }
  const r = spawnSync(process.execPath, ['scripts/servers.mjs', 'start', 'vanilla'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
  console.log('[nav] start vanilla:', (r.stdout || '').trim().slice(0, 300));
  return { started: true, exitCode: r.status };
}

async function connectOpBot() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25570, username: 'NavOp', auth: 'offline', version: '1.21.1' });
  installRecipeDecoder(bot._client);
  await new Promise((resolve, reject) => {
    bot.once('spawn', resolve);
    bot.once('error', reject);
    setTimeout(() => reject(new Error('NavOp spawn timeout')), 25000);
  });
  await sleep(400);
  // Prove the helper account is actually op before relying on /tp, /fill,
  // /setblock, /give, /damage or /gamerule (a non-op helper silently fails
  // every setup command and gets kicked for chat spam).
  const replies = [];
  bot.on('messagestr', (m) => replies.push(String(m)));
  bot.chat('/gamerule doDaylightCycle false');
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && !replies.some((m) => /Gamerule doDaylightCycle is now set/i.test(m))) {
    if (replies.some((m) => /permission|not allowed|Unknown or incomplete|Unknown command/i.test(m))) break;
    await sleep(120);
  }
  if (!replies.some((m) => /Gamerule doDaylightCycle is now set/i.test(m))) {
    try {
      bot.quit();
    } catch {}
    throw new Error(`NavOp is not operator (or gamerule failed). Replies: ${replies.slice(-5).join(' | ')} — add NavOp with its offline UUID to servers/vanilla/ops.json`);
  }
  return bot;
}

async function opChat(msg, waitMs = 160) {
  opBot.chat(msg);
  await sleep(Math.max(waitMs, 220));
}

/** Rebuild the deterministic test arena at y=100 near (120..170, -95..-60). */
async function setupArena() {
  await opChat('/difficulty peaceful');
  await opChat('/time set day');
  await opChat('/gamerule doMobSpawning false');
  await opChat('/gamerule doDaylightCycle false');
  // The server only keeps chunks loaded around online players, and a /fill into
  // unloaded chunks fails with "That position is not loaded". Move the helper
  // (and the bot under test, before scenario B) to the arena centre first and
  // wait for its chunks so every arena /fill and /setblock applies.
  await opChat('/tp NavOp 140 100 -76', 300);
  await Promise.race([opBot.waitForChunksToLoad().catch(() => {}), sleep(3500)]);
  await sleep(600);
  await opChat('/tp NavBot 140 100 -76', 300);
  await sleep(800);
  await opChat('/fill 118 99 -92 172 99 -60 stone');
  await opChat('/fill 118 100 -92 172 107 -60 air');
  // C: solid wall the bot must dig through
  await opChat('/fill 132 100 -88 132 104 -64 stone');
  // D: dirt pile as scaffolding supply next to the tower target (one /fill = 16 dirt blocks)
  await opChat('/fill 150 100 -78 154 105 -74 stone');
  await opChat('/fill 143 100 -79 146 100 -76 dirt');
  // H: natural logs need a canopy. Leafless pillars are protected by default.
  await opChat('/fill 154 100 -71 157 101 -68 oak_log');
  await opChat('/fill 154 102 -71 157 102 -68 oak_leaves[persistent=true]');
  // I: stone region
  await opChat('/fill 160 100 -90 162 100 -88 stone');
  await sleep(250);
}

async function resetBot(x, y, z, username = 'NavBot') {
  await opChat(`/tp ${username} ${x} ${y} ${z}`, 250);
  // Wait for any fall from the teleport to land, then top the bot up so the
  // scenario starts from full health regardless of the terrain height there.
  await sleep(700);
  await opChat(`/effect give ${username} minecraft:instant_health 1 10`, 220);
  await opChat(`/clear ${username} oak_log 0`, 120);
  await opChat(`/clear ${username} cobblestone 0`, 120);
  await opChat(`/clear ${username} oak_planks 0`, 120);
  await opChat(`/effect clear ${username}`, 120);
  await sleep(350);
  await opChat(`/effect give ${username} minecraft:instant_health 1 10`, 180);
}

async function inventoryCounts(client) {
  const obs = await callTool(client, 'mc_observe', { radius: 2, includeBlocks: false, includeEntities: false, includeInventory: true, chatLimit: 0 });
  return obs.payload?.inventory?.counts || {};
}

async function main() {
  console.log('== Baritone-grade navigation e2e (protocol bot) ==');
  const srv = ensureVanillaServer();
  rec.step('servers', srv);
  opBot = await connectOpBot();
  rec.check('op helper bot NavOp joined the local vanilla test server', !!opBot.entity, { position: opBot.entity.position });

  mcp = await startMcpServer({
    port: PORT,
    tag: 'nav',
    extraEnv: { MC_AGENT_CACHE_FILE: CACHE_FILE, MC_AGENT_PORT: String(PORT) },
  });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-nav');
  const { client } = clientWrap;

  /* ------------------------------ A. tools ------------------------------ */
  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name);
  rec.step('tools/list', { count: names.length, nav: names.filter((n) => /^mc_(goto|mine|follow|stop|path)$/.test(n)) });
  const navTools = ['mc_goto', 'mc_mine', 'mc_follow', 'mc_stop', 'mc_path'];
  rec.check('tools/list exposes mc_goto/mc_mine/mc_follow/mc_stop/mc_path', navTools.every((n) => names.includes(n)), navTools.filter((n) => !names.includes(n)));
  rec.check('existing tools are still registered (>= 26 tools)', names.length >= 26, { count: names.length });

  const conn = await callTool(client, 'mc_connect', { hostPort: TARGET, username: 'NavBot', mode: 'mineflayer', forceProbe: true });
  rec.step('mc_connect', { mode: conn.payload.mode, backend: conn.payload.backend, capabilities: conn.payload.capabilities });
  rec.check('mc_connect -> mineflayer with navigation capabilities enabled', conn.ok && conn.payload.mode === 'mineflayer' && conn.payload.capabilities?.goto === true && conn.payload.capabilities?.mine === true && conn.payload.capabilities?.follow === true && conn.payload.capabilities?.stop === true && conn.payload.capabilities?.path === true, conn.payload.capabilities);
  rec.check('processModel.launchesGameClient=false (still a protocol bot)', conn.payload.processModel?.launchesGameClient === false);

  // A previous failed run may have left NavBot's persisted player data dead.
  const stInit = await callTool(client, 'mc_state', {});
  if (stInit.payload.health <= 0) {
    rec.step('respawn after previous death', { health: stInit.payload.health, position: stInit.payload.position });
    await callTool(client, 'mc_interact', { action: 'respawn' });
    await sleep(1500);
  }

  const before = summarizeProcesses(listProcesses());
  await setupArena();

  /* ------------------------ B. long-distance goto ------------------------ */
  // Start from the natural spawn position used in the historical failure run.
  await resetBot(58.5, 72, -51.5);
  const stStart = await callTool(client, 'mc_state', {});
  rec.step('B: start state', { position: stStart.payload.position, health: stStart.payload.health });
  rec.check('B: bot starts the long trip alive with full health', stStart.ok && stStart.payload.health > 0 && stStart.payload.position, { health: stStart.payload.health, position: stStart.payload.position });
  const gotoFar = await callTool(client, 'mc_goto', { x: 192, z: 0, timeoutMs: 240000, waitMs: 240000 }, { timeoutMs: 300000 });
  rec.step('B: mc_goto 192 0', brief(gotoFar));
  rec.check(
    'B: cross-terrain goto reached (192,0) — the historical greedy-walk death target',
    gotoFar.ok && gotoFar.payload.state === 'completed' && gotoFar.payload.result?.arrived === true,
    brief(gotoFar),
  );
  const stFar = await callTool(client, 'mc_state', {});
  rec.check('B: bot survived the trip (health > 0) and is near the goal', stFar.payload.health > 0 && Math.hypot(stFar.payload.position.x - 192, stFar.payload.position.z - 0) <= 2.5, { health: stFar.payload.health, position: stFar.payload.position });
  rec.check('B: traveled at least 100 blocks', (gotoFar.payload.result?.traveledDistance || 0) > 100, gotoFar.payload.result?.traveledDistance);

  /* ---------------------------- C. wall digging ------------------------- */
  await resetBot(122, 100, -76);
  // A pickaxe makes digging through the stone wall cheaper than building a
  // 5-block tower over it, so the pathfinder (canDig=true) chooses to dig.
  await opChat('/give NavBot diamond_pickaxe 1', 200);
  await sleep(400);
  const wall = await callTool(client, 'mc_goto', { x: 140, z: -76, timeoutMs: 90000, waitMs: 90000 });
  const dugWall = (wall.payload.result?.dugPositions || []).some((p) => p.x === 132);
  rec.step('C: mc_goto through wall', brief(wall));
  rec.check('C: goto dug through the stone wall at x=132', wall.ok && wall.payload.state === 'completed' && (wall.payload.result?.blocksDugForPath || 0) >= 1 && dugWall, { blocksDug: wall.payload.result?.blocksDug, blocksDugForPath: wall.payload.result?.blocksDugForPath, dugPositions: wall.payload.result?.dugPositions });

  /* ------------------------- D. scaffolding tower ------------------------ */
  await resetBot(147, 100, -76);
  await callTool(client, 'mc_nav_config', { allow1by1towers: true });
  const tower = await callTool(client, 'mc_goto', { x: 152, y: 106, z: -76, range: 1, timeoutMs: 120000, waitMs: 120000 });
  await callTool(client, 'mc_nav_config', { allow1by1towers: false });
  rec.step('D: mc_goto tower', brief(tower));
  const towerPos = (await callTool(client, 'mc_state', {})).payload.position;
  rec.check('D: bot climbed to y>=105 by placing scaffolding blocks', tower.ok && tower.payload.state === 'completed' && towerPos.y >= 105, { position: towerPos, scaffold: tower.payload.result?.scaffold });
  rec.check('D: scaffolding supply was gathered (dirt dug) and/or blocks placed', (tower.payload.result?.scaffold?.scaffoldBlocks || 0) > 0 || (tower.payload.result?.scaffold?.gathered || 0) > 0, tower.payload.result?.scaffold);

  /* ------------------------------ E. NO_PATH ---------------------------- */
  await opChat('/fill 160 99 -76 162 103 -74 bedrock');
  await opChat('/fill 161 100 -75 161 102 -75 air');
  await resetBot(161, 100, -75);
  const noPath = await callTool(client, 'mc_goto', { x: 168, y: 100, z: -75, range: 1, timeoutMs: 20000, waitMs: 25000, stuckMs: 5000 }, { timeoutMs: 60000 });
  rec.step('E: NO_PATH', brief(noPath));
  rec.check('E: sealed bedrock box yields structured NO_PATH failure (no hang)', noPath.isError && noPath.payload.error?.reason === 'NO_PATH', brief(noPath));

  /* ------------------------------ F. stop ------------------------------- */
  await resetBot(122, 100, -65);
  const running = await callTool(client, 'mc_goto', { x: 168, y: 100, z: -65, range: 1, timeoutMs: 120000, waitMs: 1500 });
  rec.check('F: long goto reports state="running" with a taskId', running.ok && running.payload.state === 'running' && !!running.payload.taskId, brief(running));
  const pathMid = await callTool(client, 'mc_path', { taskId: running.payload.taskId });
  rec.step('F: mc_path mid-run', { active: pathMid.payload.active, state: pathMid.payload.task?.state, path: pathMid.payload.path && { status: pathMid.payload.path.status, length: pathMid.payload.path.length }, moving: pathMid.payload.state?.pathfinderMoving });
  rec.check('F: mc_path reports the live path and moving=true', pathMid.ok && pathMid.payload.active === true && pathMid.payload.state?.pathfinderMoving === true, pathMid.payload.path);
  const stopped = await callTool(client, 'mc_stop', { taskId: running.payload.taskId });
  rec.step('F: mc_stop', stopped.payload);
  rec.check('F: mc_stop cancels the task and releases controls', stopped.ok && stopped.payload.stopped === true && stopped.payload.state === 'cancelled' && stopped.payload.controlsReleased === true, stopped.payload);
  const p1 = (await callTool(client, 'mc_state', {})).payload.position;
  await sleep(1500);
  const p2 = (await callTool(client, 'mc_state', {})).payload.position;
  const pathAfter = await callTool(client, 'mc_path', { taskId: running.payload.taskId });
  rec.check('F: bot stops moving after cancel (drift < 1 block) and pathfinder is idle', Math.hypot(p2.x - p1.x, p2.y - p1.y, p2.z - p1.z) < 1 && pathAfter.payload.state?.pathfinderMoving === false, { drift: Math.hypot(p2.x - p1.x, p2.z - p1.z), moving: pathAfter.payload.state?.pathfinderMoving });
  rec.check('F: cancelled task records reason=CANCELLED', pathAfter.payload.task?.error?.reason === 'CANCELLED', pathAfter.payload.task?.error);

  /* ---------------------------- G. danger guard ------------------------- */
  await resetBot(122, 100, -65);
  const dangerRun = await callTool(client, 'mc_goto', { x: 168, y: 100, z: -65, range: 1, timeoutMs: 120000, waitMs: 1500 });
  await sleep(600);
  await opChat('/damage NavBot 15 minecraft:generic', 400);
  await sleep(2500);
  const dangerAfter = await callTool(client, 'mc_path', { taskId: dangerRun.payload.taskId });
  const healthAfter = (await callTool(client, 'mc_state', {})).payload.health;
  rec.step('G: danger guard', { task: dangerAfter.payload.task?.error, health: healthAfter });
  rec.check('G: low-health guard aborts the goto with DANGER_LOW_HEALTH', dangerAfter.payload.task?.state === 'failed' && dangerAfter.payload.task?.error?.reason === 'DANGER_LOW_HEALTH', dangerAfter.payload.task?.error);
  rec.check('G: bot aborted before dying (health > 0)', healthAfter > 0, { health: healthAfter });
  await opChat('/effect give NavBot minecraft:instant_health 1 10', 600);

  /* ------------------------------- H. mine ------------------------------ */
  await resetBot(152, 100, -67);
  const mineLogs = await callTool(client, 'mc_mine', { block: 'oak_log', count: 4, radius: 16, timeoutMs: 120000, waitMs: 120000 }, { timeoutMs: 180000 });
  rec.step('H: mc_mine oak_log x4', brief(mineLogs));
  const invLogs = await inventoryCounts(client);
  // Pickup can lose a drop if it lands behind a wall; require most of them and report the delta.
  rec.check('H: mined 4 oak_log and collected most of them into the inventory', mineLogs.ok && mineLogs.payload.result?.mined === 4 && (invLogs.oak_log || 0) >= 3, { mined: mineLogs.payload.result?.mined, collected: mineLogs.payload.result?.collected, inventory: invLogs });
  rec.check('H: result reports the per-item collected delta', Object.keys(mineLogs.payload.result?.collected || {}).length >= 1, mineLogs.payload.result?.collected);
  rec.check('H: every mined block is reported with its position', (mineLogs.payload.result?.minedBlocks || []).length === 4, mineLogs.payload.result?.minedBlocks);

  /* --------------------------- I. mine region --------------------------- */
  await opChat('/give NavBot diamond_pickaxe 1', 150);
  await resetBot(159, 100, -87);
  await opChat('/setblock 160 100 -88 glass');
  const mineRegion = await callTool(client, 'mc_mine', { from: { x: 160, y: 100, z: -90 }, to: { x: 162, y: 100, z: -88 }, block: 'stone', count: 3, timeoutMs: 120000, waitMs: 120000 }, { timeoutMs: 180000 });
  const invStone = await inventoryCounts(client);
  rec.step('I: mc_mine region', brief(mineRegion));
  const selected = await callTool(client, 'mc_world', { action: 'blocks_at', x: 160, y: 100, z: -88 });
  rec.check('I: filtered mining preserves adjacent glass in the selection', selected.payload.blocks?.[0]?.name === 'glass', selected.payload.blocks);
  rec.check('I: region mining produced 3 stone and collected cobblestone', mineRegion.ok && mineRegion.payload.result?.mined === 3 && (invStone.cobblestone || 0) >= 3, { mined: mineRegion.payload.result?.mined, collected: mineRegion.payload.result?.collected, inventory: invStone });

  await opChat('/setblock 163 101 -80 oak_planks', 150);
  await resetBot(162, 101, -80);
  const mineCoord = await callTool(client, 'mc_mine', { x: 163, y: 101, z: -80, timeoutMs: 60000, waitMs: 60000 });
  rec.step('J: mc_mine coordinate', brief(mineCoord));
  rec.check('J: single-coordinate mining broke the targeted block and collected the drop', mineCoord.ok && mineCoord.payload.result?.mined === 1 && mineCoord.payload.result?.minedBlocks?.[0]?.pos?.x === 163, mineCoord.payload.result?.minedBlocks);

  /* ------------------------------ K. follow ----------------------------- */
  await resetBot(123, 100, -62);
  targetBot = mineflayer.createBot({ host: '127.0.0.1', port: 25570, username: 'FollowTarget', auth: 'offline', version: '1.21.1' });
  installRecipeDecoder(targetBot._client);
  await new Promise((resolve, reject) => {
    targetBot.once('spawn', resolve);
    targetBot.once('error', reject);
    setTimeout(() => reject(new Error('FollowTarget spawn timeout')), 25000);
  });
  await sleep(400);
  targetBot.chat('/tp FollowTarget 128 100 -62');
  await sleep(900);
  const followStart = await callTool(client, 'mc_follow', { target: 'FollowTarget', stopDistance: 2, timeoutMs: 25000, waitMs: 1500 });
  rec.check('K: mc_follow starts a running task for the visible player', followStart.ok && followStart.payload.state === 'running' && followStart.payload.goal?.target === 'FollowTarget', brief(followStart));
  await targetBot.look(-Math.PI / 2, 0);
  targetBot.setControlState('forward', true);
  const samples = [];
  for (let i = 0; i < 5; i++) {
    await sleep(900);
    const st = await callTool(client, 'mc_path', { taskId: followStart.payload.taskId });
    const botPos = st.payload.state?.position;
    const tPos = targetBot.entity?.position;
    samples.push({ i, dist: botPos && tPos ? Math.hypot(botPos.x - tPos.x, botPos.z - tPos.z) : null, state: st.payload.task?.state });
  }
  targetBot.setControlState('forward', false);
  await sleep(1200);
  const botFinal = (await callTool(client, 'mc_state', {})).payload.position;
  const tFinal = targetBot.entity.position;
  const finalDist = Math.hypot(botFinal.x - tFinal.x, botFinal.z - tFinal.z);
  rec.step('K: follow samples', samples);
  rec.check('K: bot tracked the moving target (distance stayed bounded)', samples.every((s) => s.dist !== null && s.dist < 12), samples);
  rec.check('K: bot ended near the target (<= 6 blocks)', finalDist <= 6, { finalDist, botFinal, target: { x: tFinal.x, y: tFinal.y, z: tFinal.z } });
  const followStop = await callTool(client, 'mc_stop', { taskId: followStart.payload.taskId });
  rec.check('K: mc_stop cancels follow', followStop.ok && followStop.payload.stopped === true && followStop.payload.state === 'cancelled', followStop.payload);
  const b1 = (await callTool(client, 'mc_state', {})).payload.position;
  await sleep(1200);
  const b2 = (await callTool(client, 'mc_state', {})).payload.position;
  rec.check('K: bot stays put after follow is cancelled', Math.hypot(b2.x - b1.x, b2.z - b1.z) < 1, { drift: Math.hypot(b2.x - b1.x, b2.z - b1.z) });

  /* -------------------------- L. status/history ------------------------- */
  const idle = await callTool(client, 'mc_path', {});
  rec.step('L: mc_path idle', { active: idle.payload.active, recent: idle.payload.recent?.map((t) => ({ type: t.type, state: t.state })) });
  rec.check('L: mc_path reports idle with recent task history', idle.ok && idle.payload.active === false && Array.isArray(idle.payload.recent) && idle.payload.recent.length >= 3, idle.payload.recent?.length);

  const badMine = await callTool(client, 'mc_mine', { block: 'definitely_not_a_block' });
  rec.check('L: unknown block yields INVALID_ARGS', badMine.isError && badMine.payload.error?.code === 'INVALID_ARGS', badMine.payload.error);
  const badGoto = await callTool(client, 'mc_goto', {});
  rec.check('L: goto without coordinates yields INVALID_ARGS', badGoto.isError && badGoto.payload.error?.code === 'INVALID_ARGS', badGoto.payload.error);
  const missingTask = await callTool(client, 'mc_path', { taskId: 'no-such-task' });
  rec.check('L: unknown taskId yields INVALID_ARGS', missingTask.isError && missingTask.payload.error?.code === 'INVALID_ARGS');

  /* ------------------------- M. disconnect/cleanup ---------------------- */
  const disc = await callTool(client, 'mc_disconnect', {});
  rec.check('M: mc_disconnect ok', disc.ok && disc.payload.disconnected === true);
  await sleep(600);
  const after = summarizeProcesses(listProcesses());
  rec.step('M: processes', { before, after });
  rec.check('M: no new java client process was started by navigation (still protocol bot only)', after.javaCount === before.javaCount && after.headlessmcCount === 0, { before: before.javaPids, after: after.javaPids });
  const stEnd = await callTool(client, 'mc_status', {});
  rec.check('M: mc_status idle after disconnect', stEnd.ok && stEnd.payload.connected === false);

  rec.save({ target: TARGET, mcpPort: PORT, cacheFile: CACHE_FILE, mcpServerLog: tail(mcp.logFile, 40), serverLogTail: tail(serverLog, 40) });
  if (rec.summary().failed > 0) process.exitCode = 1;
}

try {
  await main();
} catch (e) {
  rec.check('scenario completed without unexpected exception', false, e?.stack || String(e));
  rec.save({ target: TARGET, error: e?.stack || String(e), serverLogTail: tail(serverLog, 40) });
  process.exitCode = 1;
} finally {
  try {
    targetBot?.quit();
  } catch {}
  try {
    opBot?.quit();
  } catch {}
  try {
    await clientWrap?.close();
  } catch {}
  try {
    if (mcp) await mcp.stop();
  } catch {}
  if (!KEEP_SERVER) {
    // Only stop the vanilla server if this script started it.
    try {
      const startedHere = rec.report.steps.some((s) => s.name === 'servers' && s.data?.started === true);
      if (startedHere) {
        spawnSync(process.execPath, ['scripts/servers.mjs', 'stop', 'vanilla'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
      }
    } catch {}
  }
  setTimeout(() => process.exit(process.exitCode || 0), 500);
}
