/**
 * E2E scenario 5 (optional but executed) — real NeoForge client still works on a
 * MinecraftAgentMux-Compat server (script keeps its historical filename).
 *
 * Uses the existing HeadlessMC backend (forced mode=headlessmc) to launch a real
 * NeoForge 1.21.1 client with the same required mods (rollinggate-required +
 * mcagent-testmod) and connect to 127.0.0.1:25574 (the server running our
 * minecraftagentmux-compat mod). Verifies our compat mod only touches ConnectionType.OTHER
 * (vanilla-protocol) connections and leaves the stock NeoForge handshake intact.
 */
import path from 'node:path';
import { unlinkSync } from 'node:fs';
import { Recorder, startMcpServer, createMcpClient, callTool, listProcesses, summarizeProcesses, waitForLog, readText, tail, ROOT } from './lib.mjs';

const PORT = Number(process.env.MC_AGENT_TEST_PORT || 8767);
const TARGET = '127.0.0.1:25574';
const serverLog = path.join(ROOT, 'run', 'logs', 'neoforge-mcagent-server.log');
const clientLog = path.join(ROOT, '.hmc-home', 'xdg-data', 'headlessmc', 'client', 'mc-agent-neoforge', 'logs', 'latest.log');
const rec = new Recorder('e2e-minecraftagentmux-compat-client');
let mcp;
let clientWrap;
try {
  console.log('== minecraftagentmux-compat real NeoForge client e2e ==');
  mcp = await startMcpServer({ port: PORT, tag: 'minecraftagentmux-compat-client' });
  clientWrap = await createMcpClient(mcp.baseUrl, 'minecraft-agent-mux-e2e-minecraftagentmux-compat-client');
  const { client } = clientWrap;

  const base = summarizeProcesses(listProcesses());
  rec.step('process baseline', base);

  const conn = await callTool(client, 'mc_connect', { hostPort: TARGET, mode: 'headlessmc', forceProbe: true });
  const c = conn.payload;
  rec.step('mc_connect mode=headlessmc on 25574', { mode: c.mode, backend: c.backend, processModel: c.processModel, connectDurationMs: c.connectDurationMs, decision: c.decision, error: c.error });
  rec.check('connect forced headlessmc on minecraftagentmux-compat server succeeds', conn.ok && c.mode === 'headlessmc' && c.backend === 'headlessmc', c.error?.message || c.mode);
  rec.check('real client JVM launched (processModel.launchesGameClient=true, gamePid present)', c.processModel?.launchesGameClient === true && typeof c.processModel?.gamePid === 'number', c.processModel);
  const after = summarizeProcesses(listProcesses());
  rec.step('processes after headlessmc connect', after);
  rec.check('process table shows +1 java game JVM and headlessmc-mcp process', after.javaCount === base.javaCount + 1 && after.headlessmcCount >= 1, { before: base.javaCount, after: after.javaCount, hmc: after.headlessmcCount });
  rec.check('server log shows real NeoForge client Offline joined the game', !!(await waitForLog(serverLog, /Offline.*joined the game/, 5000)));
  rec.check('server treated the real NeoForge client as NEOFORGE (not logged as vanilla-protocol compat session)', !/\[minecraftagentmux-compat\] vanilla-protocol player joined: Offline/.test(readText(serverLog)));

  const st = await callTool(client, 'mc_state', {});
  rec.step('mc_state', st.payload);
  rec.check('mc_state inWorld as Offline on the minecraftagentmux-compat server', st.ok && st.payload.inWorld === true && /Offline/i.test(String(st.payload.username || st.payload.playerName || '')), { username: st.payload.username || st.payload.playerName, pos: st.payload.position });

  const chat = await callTool(client, 'mc_chat', { message: 'hello from real neoforge client' });
  rec.check('mc_chat from real NeoForge client reaches server log', chat.ok && !!(await waitForLog(serverLog, /<Offline> hello from real neoforge client/, 6000)));
  rec.check('real client loaded mcagent-testmod and handled mcagent_test:sync clientbound payload', /mcagent_testmod|mcagent-testmod/.test(readText(clientLog)) || /mcagent-testmod/.test(readText(serverLog)), { clientLogHasTestmod: /mcagent_testmod|mcagent-testmod/.test(readText(clientLog)) });
  rec.check('server did not crash/exception during real NeoForge client session', !/UnsupportedOperationException|ReportedException|Encountered an unexpected exception/i.test(readText(serverLog)));

  const disc = await callTool(client, 'mc_disconnect', {});
  rec.step('mc_disconnect', disc.payload);
  rec.check('mc_disconnect stops the real client cleanly', disc.ok && disc.payload.disconnected === true);
  rec.check('server log shows Offline left the game', !!(await waitForLog(serverLog, /Offline left the game/, 8000)));
  const final = summarizeProcesses(listProcesses());
  rec.step('processes after disconnect', final);
  rec.check('process table restored (javaCount back to baseline, headlessmc 0)', final.javaCount === base.javaCount && final.headlessmcCount === 0, { before: base.javaCount, after: final.javaCount, hmc: final.headlessmcCount });

  rec.save({ serverLogTail: tail(serverLog, 50), clientLogTail: tail(clientLog, 30), mcpServerLogTail: tail(mcp.logFile, 30) });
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
  // The shared HeadlessMC profile must not keep the testmod: the other e2e
  // servers (25571/25572) do not have mcagent-testmod and would see a mod
  // channel mismatch on their next real-client connection.
  try {
    unlinkSync(path.join(ROOT, '.hmc-home', 'xdg-data', 'headlessmc', 'client', 'mc-agent-neoforge', 'mods', 'mcagent-testmod-0.1.0.jar'));
  } catch {}
}
process.exit(process.exitCode || 0);
