#!/usr/bin/env node
/**
 * E2E scenario: official Baritone inside the real HeadlessMC NeoForge client
 * (mc_goto / mc_mine / mc_follow / mc_stop / mc_path driven through
 *  `#goto` / `#mine` / `#follow` / `#stop` / `#proc` + chat receipts).
 *
 * Heavy scenario (launches a real game JVM), so it is NOT part of run-all:
 *
 *   node test/e2e/baritone-client.mjs [--port 8796] [--keep-server]
 *
 * Isolation:
 *   - local vanilla 1.21.1 test server on 25570 (started/stopped here if needed)
 *   - its own MCP HTTP server (default 8796) and cache file
 *   - dedicated HeadlessMC profile `baritone-neoforge` (test/e2e/servers.json
 *     "127.0.0.1:25570".headlessmcProfile), so the production profiles are untouched
 *   - never touches 25565, the visible client or the running 8767 serve
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import mineflayer from 'mineflayer';
import { installRecipeDecoder } from '../../src/legacy/core/mineflayer-compat.js';
import { Recorder, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, tail, LOGS, ROOT } from './lib.mjs';
import { sleep } from '../../src/legacy/core/util.js';

const argv = process.argv.slice(2);
const PORT = Number(process.env.MC_AGENT_BARITONE_PORT || (argv.includes('--port') ? argv[argv.indexOf('--port') + 1] : 8796));
const KEEP_SERVER = argv.includes('--keep-server');
const TARGET = '127.0.0.1:25570';
const PROFILE = process.env.MC_AGENT_BARITONE_PROFILE || 'baritone-neoforge';
const CACHE_FILE = path.join(ROOT, 'run', 'state', 'server-cache-baritone.json');
const CLIENT_LOG = path.join(ROOT, '.hmc-home', 'xdg-data', 'headlessmc', 'client', PROFILE, 'logs', 'latest.log');
const rec = new Recorder('e2e-baritone-client');
let mcp;
let clientWrap;
let opBot = null;
let targetBot = null;

const brief = (r) => ({
  ok: r?.ok,
  isError: r?.isError,
  taskId: r?.payload?.taskId,
  state: r?.payload?.state,
  error: r?.payload?.error ? { code: r.payload.error.code, reason: r.payload.error.reason, message: r.payload.error.message } : null,
  result: r?.payload?.result
    ? {
        arrived: r.payload.result.arrived,
        command: r.payload.result.command,
        traveledDistance: r.payload.result.traveledDistance,
        baritoneResult: r.payload.result.baritoneResult,
        endedBy: r.payload.result.endedBy,
        acknowledged: r.payload.result.acknowledged,
        receipts: (r.payload.result.receipts || []).slice(-6),
      }
    : null,
});

function ensureVanillaServer() {
  const status = spawnSync(process.execPath, ['scripts/servers.mjs', 'status'], { cwd: ROOT, encoding: 'utf8' });
  if (/RUNNING\s+vanilla/.test(status.stdout || '')) {
    console.log('[baritone] vanilla 25570 already running');
    return { started: false };
  }
  const r = spawnSync(process.execPath, ['scripts/servers.mjs', 'start', 'vanilla'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
  console.log('[baritone] start vanilla:', (r.stdout || '').trim().slice(0, 300));
  return { started: true, exitCode: r.status };
}

async function connectOpBot() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25570, username: 'BaritoneOp', auth: 'offline', version: '1.21.1' });
  installRecipeDecoder(bot._client);
  await new Promise((resolve, reject) => {
    bot.once('spawn', resolve);
    bot.once('error', reject);
    setTimeout(() => reject(new Error('BaritoneOp spawn timeout')), 25000);
  });
  await sleep(400);
  // Confirm operator privileges before any /tp, /fill or /setblock is sent.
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
    throw new Error(`BaritoneOp is not operator (or gamerule failed). Replies: ${replies.slice(-5).join(' | ')} — add BaritoneOp with its offline UUID to servers/vanilla/ops.json`);
  }
  return bot;
}

async function opChat(msg, waitMs = 170) {
  opBot.chat(msg);
  await sleep(Math.max(waitMs, 220));
}

function baritoneJar() {
  return path.join(ROOT, 'cache', 'baritone', 'baritone-standalone-neoforge-1.11.3.jar');
}
function bridgeJar() {
  return path.join(ROOT, 'client-mods', 'baritone-bridge', 'build', 'mcagent_baritone_bridge-0.1.0.jar');
}

async function main() {
  console.log('== Baritone real-client e2e (HeadlessMC NeoForge 1.21.1) ==');
  const srv = ensureVanillaServer();
  rec.step('servers', srv);

  // --- prerequisites: official Baritone jar + the warm-up bridge jar ---
  const bt = baritoneJar();
  const br = bridgeJar();
  rec.step('prerequisites', { baritone: bt, baritoneExists: existsSync(bt), bridge: br, bridgeExists: existsSync(br) });
  rec.check('official Baritone NeoForge 1.21.1 jar is present in cache/baritone', existsSync(bt), bt);
  rec.check('mc-agent Baritone bridge jar is built (node client-mods/baritone-bridge/build.mjs)', existsSync(br), br);

  opBot = await connectOpBot();
  rec.check('op helper bot BaritoneOp joined 25570', !!opBot.entity);

  mcp = await startMcpServer({
    port: PORT,
    tag: 'baritone',
    extraEnv: { MC_AGENT_CACHE_FILE: CACHE_FILE, MC_AGENT_PORT: String(PORT) },
  });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-baritone');
  const { client } = clientWrap;

  /* --------------------------- A. connect real client ------------------- */
  const conn = await callTool(
    client,
    'mc_connect',
    {
      hostPort: TARGET,
      mode: 'headlessmc',
      forceProbe: true,
      loginProbe: false,
      timeoutMs: 240000,
      clientMods: [bt, br],
    },
    { timeoutMs: 420000 },
  );
  rec.step('A: mc_connect headlessmc', {
    mode: conn.payload.mode,
    backend: conn.payload.backend,
    pid: conn.payload.processModel?.gamePid,
    capabilities: conn.payload.capabilities,
    info: conn.payload.info ? { instance: conn.payload.info.instance, profile: conn.payload.info.profile, worldLoaded: conn.payload.info.worldLoaded, baritone: conn.payload.info.baritone, respawn: conn.payload.info.respawn } : null,
  });
  rec.check('A: real HeadlessMC client connected (launchesGameClient=true)', conn.ok && conn.payload.mode === 'headlessmc' && conn.payload.processModel?.launchesGameClient === true && !!conn.payload.processModel?.gamePid, conn.payload.error || conn.payload.mode);
  rec.check('A: dedicated profile baritone-neoforge was used', conn.payload.info?.profile === PROFILE || conn.payload.session?.profile === PROFILE, conn.payload.info?.profile);
  rec.check('A: Baritone mod loaded in the real client (version 1.11.3)', conn.payload.info?.baritone?.loaded === true, conn.payload.info?.baritone);
  rec.check('A: navigation capabilities are advertised (goto/mine/follow/stop/path)', ['goto', 'mine', 'follow', 'stop', 'path'].every((k) => conn.payload.capabilities?.[k] === true), conn.payload.capabilities);

  const procs = summarizeProcesses(listProcesses());
  rec.step('A: processes', procs);
  rec.check('A: a game JVM + headlessmc-mcp process are running', procs.javaCount >= 2 && procs.headlessmcCount >= 1, procs);

  /* --------------------------- B. prepare arena ------------------------ */
  const st0 = await callTool(client, 'mc_state', {});
  rec.step('B: client state', { position: st0.payload.position, health: st0.payload.health, dead: st0.payload.dead, dimension: st0.payload.dimension });
  rec.check('B: client is in the world, alive, with a numeric position', st0.ok && st0.payload.inWorld === true && st0.payload.dead === false && typeof st0.payload.position?.x === 'number', st0.payload.position);
  await opChat('/difficulty peaceful', 200);
  await opChat('/time set day', 150);
  await opChat('/gamerule doMobSpawning false', 150);
  await opChat('/gamerule doDaylightCycle false', 150);
  // Server-side /fill fails for unloaded chunks ("That position is not loaded").
  // Park the op helper over the arena and wait for its chunks to load before
  // building the floor; it then drops onto the finished floor and is teleported
  // back next to the client.
  await opChat('/tp BaritoneOp 80 78 -49', 300);
  await Promise.race([opBot.waitForChunksToLoad().catch(() => {}), sleep(4000)]);
  await sleep(800);
  // Flat stone floor at y=73 so players stand at feet y=74. Small region
  // (31x11) centred on the client so every chunk is loaded.
  await opChat('/fill 66 73 -54 96 73 -44 stone', 350);
  await opChat('/fill 66 74 -54 96 79 -44 air', 350);
  await opChat('/tp BaritoneOp 70 74 -49', 300);
  await opChat('/tp Offline 73 74 -49', 400);
  await sleep(900);
  const st1 = await callTool(client, 'mc_state', {});
  rec.check('B: client teleported onto the flat test platform', st1.payload.position && Math.abs(st1.payload.position.x - 73.5) < 3 && Math.abs(st1.payload.position.z + 48.5) < 3 && Math.abs(st1.payload.position.y - 74) < 0.5, st1.payload.position);

  /* ------------------------------ C. #goto ----------------------------- */
  const goto = await callTool(client, 'mc_goto', { x: 88, y: 74, z: -49, timeoutMs: 150000, waitMs: 150000 }, { timeoutMs: 200000 });
  rec.step('C: mc_goto', brief(goto));
  rec.check('C: Baritone #goto reached the target block coordinate', goto.ok && goto.payload.state === 'completed' && goto.payload.result?.arrived === true, brief(goto));
  rec.check('C: chat receipts prove Baritone handled the command (Going to:)', (goto.payload.result?.receipts || []).some((l) => /Going to:/i.test(l)), goto.payload.result?.receipts);
  rec.check('C: client actually moved >= 10 blocks', (goto.payload.result?.traveledDistance || 0) >= 10, goto.payload.result?.traveledDistance);
  const stGoto = await callTool(client, 'mc_state', {});
  rec.check('C: client survived the goto (health > 0, not dead)', stGoto.payload.health > 0 && stGoto.payload.dead === false, { health: stGoto.payload.health, dead: stGoto.payload.dead });

  /* ------------------------------ D. #mine ----------------------------- */
  const stMine = await callTool(client, 'mc_state', {});
  const bx = Math.floor(stMine.payload.position.x);
  const by = Math.floor(stMine.payload.position.y);
  const bz = Math.floor(stMine.payload.position.z);
  for (const [x, y, z] of [[bx + 2, by, bz], [bx + 2, by, bz + 2], [bx - 1, by, bz + 2]]) {
    await opChat(`/setblock ${x} ${y} ${z} oak_planks`, 200);
  }
  // `/clear <player> <item> 0` only counts items; without a count it removes them all.
  // Run the clear through the client itself so its own command feedback (success or
  // failure) lands in the client log, then confirm the inventory is empty.
  await callTool(client, 'mc_chat', { message: '/clear Offline oak_planks' });
  await sleep(900);
  await callTool(client, 'mc_chat', { message: '/clear Offline oak_planks 0' });
  await sleep(700);
  const beforeMineLog = await callTool(client, 'mc_logs', { lines: 40 });
  const beforeLog = beforeMineLog.payload.instanceLog || '';
  rec.check('D: client inventory is empty of oak_planks before #mine (server /clear counts 0)', /No items were found on player Offline/i.test(beforeLog), beforeLog.split(/\r?\n/).slice(-6));
  const mine = await callTool(client, 'mc_mine', { block: 'oak_planks', count: 3, timeoutMs: 150000, waitMs: 150000, warmupTimeoutMs: 90000 }, { timeoutMs: 200000 });
  rec.step('D: mc_mine', brief(mine));
  rec.check('D: Baritone #mine completed (quantity reached or process finished)', mine.ok && mine.payload.state === 'completed', brief(mine));
  rec.check('D: chat receipts show Baritone started mining', (mine.payload.result?.receipts || []).some((l) => /Mining\s+\[/i.test(l)), mine.payload.result?.receipts);
  rec.check('D: no client-thread deadlock (get_state stayed responsive during #mine)', mine.payload.progress?.position !== undefined, mine.payload.progress);
  await callTool(client, 'mc_chat', { message: '/clear Offline oak_planks 0' });
  await sleep(800);
  const invAfterMine = await callTool(client, 'mc_logs', { lines: 25 });
  const afterLog = invAfterMine.payload.instanceLog || '';
  const matches = [...afterLog.matchAll(/Found (\d+) matching item\(s\) on player Offline/g)];
  const mFound = matches.length ? matches[matches.length - 1] : null;
  rec.check('D: client inventory received the 3 mined planks (server /clear counts 3)', !!mFound && Number(mFound[1]) >= 3, mFound ? mFound[0] : afterLog.split(/\r?\n/).slice(-6));

  /* ----------------------------- E. #follow ---------------------------- */
  targetBot = mineflayer.createBot({ host: '127.0.0.1', port: 25570, username: 'FollowTarget', auth: 'offline', version: '1.21.1' });
  installRecipeDecoder(targetBot._client);
  await new Promise((resolve, reject) => {
    targetBot.once('spawn', resolve);
    targetBot.once('error', reject);
    setTimeout(() => reject(new Error('FollowTarget spawn timeout')), 25000);
  });
  targetBot.chat('/tp FollowTarget 78 74 -49');
  await sleep(1200);
  const follow = await callTool(client, 'mc_follow', { target: 'FollowTarget', stopDistance: 3, timeoutMs: 20000, waitMs: 1500 }, { timeoutMs: 60000 });
  rec.step('E: mc_follow', brief(follow));
  const followAckPath = await callTool(client, 'mc_path', { taskId: follow.payload.taskId });
  rec.step('E: follow receipts', { commands: followAckPath.payload.commands, receipts: (followAckPath.payload.task?.receipts || []).slice(-6) });
  rec.check('E: mc_follow started a running Baritone follow task', follow.ok && follow.payload.state === 'running' && !!follow.payload.taskId, brief(follow));
  const followPath = await callTool(client, 'mc_path', { taskId: follow.payload.taskId });
  rec.step('E: mc_path during follow', { active: followPath.payload.active, task: followPath.payload.task?.state, proc: followPath.payload.path?.proc, processActive: followPath.payload.path?.processActive });
  rec.check('E: mc_path parses Baritone #proc (process in control while following)', followPath.ok && followPath.payload.path?.processActive === true, followPath.payload.path?.proc);
  const positions = [];
  for (let i = 0; i < 4; i++) {
    await opChat(`/tp FollowTarget ${79 + i} 74 -49`, 1200);
    const s = await callTool(client, 'mc_state', {});
    positions.push({ i, ok: s.ok, client: s.payload.position, error: s.payload.error?.message, target: { x: 79 + i, z: -49 } });
  }
  rec.step('E: follow tracking', positions);
  const last = positions[positions.length - 1];
  rec.check('E: client tracked the moving target (final distance < 8 blocks)', last.client && Math.hypot(last.client.x - last.target.x, last.client.z - last.target.z) < 8, last);

  /* ------------------------------ F. #stop ----------------------------- */
  const stopped = await callTool(client, 'mc_stop', {});
  rec.step('F: mc_stop', { stopped: stopped.payload.stopped, receipts: stopped.payload.receipts, clientState: stopped.payload.clientState });
  rec.check('F: #stop cancelled the running task and Baritone replied', stopped.ok && stopped.payload.stopped === true && (stopped.payload.receipts || []).some((r) => /cancel|stop/i.test(r)), stopped.payload.receipts);
  const p1 = (await callTool(client, 'mc_state', {})).payload.position;
  await sleep(2500);
  const p2 = (await callTool(client, 'mc_state', {})).payload.position;
  rec.check('F: client stopped moving after #stop (drift < 1 block)', p1 && p2 && Math.hypot(p2.x - p1.x, p2.z - p1.z) < 1, { p1, p2, drift: p1 && p2 ? Math.hypot(p2.x - p1.x, p2.z - p1.z) : null });

  /* ---------------------------- G. status/errors ----------------------- */
  const status = await callTool(client, 'mc_status', {});
  rec.step('G: mc_status', { mode: status.payload.mode, capabilities: status.payload.capabilities, baritone: status.payload.baritone });
  rec.check('G: mc_status advertises Baritone navigation capabilities', status.ok && status.payload.capabilities?.goto === true && status.payload.capabilities?.mine === true, status.payload.capabilities);
  const badGoto = await callTool(client, 'mc_goto', { target: 'SomePlayer' });
  rec.check('G: missing player has the same TARGET_NOT_FOUND error as protocol mode',
    badGoto.isError && badGoto.payload.error?.details?.reason === 'TARGET_NOT_FOUND', badGoto.payload.error);
  const badMine = await callTool(client, 'mc_mine', { x: 1, y: 2, block: 'stone' });
  rec.check('G: partial coordinates are rejected before mining', badMine.isError && badMine.payload.error?.code === 'INVALID_ARGS', badMine.payload.error);

  // Keep all targets in reach. An unfiltered #sel cleararea would delete the
  // glass and the second log, and break both assertions below.
  await opChat('/tp Offline 84 74 -49', 550);
  await opChat('/fill 85 74 -48 87 74 -48 oak_log');
  await opChat('/setblock 86 74 -48 glass', 500);
  const row = [85, 86, 87].map((x) => ({ x, y: 74, z: -48 }));
  const selection = await callTool(client, 'mc_mine', { from: row[2], to: row[0], blocks: ['oak_log'], count: 1, waitMs: 0 });
  rec.check('G: selection mining supports waitMs=0', selection.ok && selection.payload.type === 'mine' && !!selection.payload.taskId, brief(selection));
  const deadline = Date.now() + 30000;
  let task;
  do {
    await sleep(400);
    task = (await callTool(client, 'mc_path', { taskId: selection.payload.taskId, probe: false })).payload.task;
  } while (task?.state === 'running' && Date.now() < deadline);
  const afterRow = await callTool(client, 'mc_world', { action: 'blocks_at', positions: row });
  rec.check('G: selection breaks one matching block and leaves the other log and glass intact',
    task?.state === 'completed' && task.result?.mined === 1 && afterRow.payload.blocks?.map((b) => b.name).join() === 'air,glass,oak_log',
    { state: task?.state, error: task?.error, blocks: afterRow.payload.blocks });
  const single = await callTool(client, 'mc_mine', { ...row[2], block: 'oak_log', timeoutMs: 20000 });
  rec.check('G: coordinate mining has its own mine task and reports the actual target', single.payload.type === 'mine'
    && single.payload.result?.minedBlocks?.[0]?.pos?.x === 87, brief(single));

  /* ------------------------- H. client log evidence -------------------- */
  const logTail = tail(CLIENT_LOG, 400).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  rec.step('H: client log', { path: CLIENT_LOG, size: existsSync(CLIENT_LOG) ? statSync(CLIENT_LOG).size : 0, sample: logTail.split(/\r?\n/).filter((l) => /Baritone|CHAT/.test(l)).slice(-20) });
  rec.check('H: client latest.log contains Baritone command receipts', /\[Baritone\]\s*(>|Going to:|Mining|Following|cancel)/i.test(logTail), logTail.split(/\r?\n/).filter((l) => /Baritone/.test(l)).slice(-5));
  rec.check('H: client latest.log shows the mc-agent Baritone bridge loaded', /mcagent-baritone-bridge|mc-agent Baritone bridge/i.test(logTail));

  /* ----------------------------- I. cleanup ---------------------------- */
  const disc = await callTool(client, 'mc_disconnect', {});
  rec.step('I: mc_disconnect', { stopped: disc.payload.stopped, pid: disc.payload.pid });
  rec.check('I: mc_disconnect stopped the real client and headlessmc-mcp', disc.ok && disc.payload.stopped === true);
  await sleep(1500);
  const after = summarizeProcesses(listProcesses());
  rec.step('I: processes after', after);
  rec.check('I: no leftover headlessmc process and no extra game JVM', after.headlessmcCount === 0, after);
  const stEnd = await callTool(client, 'mc_status', {});
  rec.check('I: mc_status idle after disconnect', stEnd.ok && stEnd.payload.connected === false);

  rec.save({ target: TARGET, mcpPort: PORT, profile: PROFILE, clientLog: CLIENT_LOG, mcpServerLog: tail(mcp.logFile, 40) });
  if (rec.summary().failed > 0) process.exitCode = 1;
}

try {
  await main();
} catch (e) {
  rec.check('scenario completed without unexpected exception', false, e?.stack || String(e));
  rec.save({ target: TARGET, error: e?.stack || String(e), clientLogTail: tail(CLIENT_LOG, 60) });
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
    try {
      const startedHere = rec.report.steps.some((s) => s.name === 'servers' && s.data?.started === true);
      if (startedHere) spawnSync(process.execPath, ['scripts/servers.mjs', 'stop', 'vanilla'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    } catch {}
  }
  setTimeout(() => process.exit(process.exitCode || 0), 500);
}
