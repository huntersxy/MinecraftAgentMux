#!/usr/bin/env node
/**
 * MinecraftAgentMux CLI / entry point.
 *
 *   node src/index.js serve [--port 8767] [--host 127.0.0.1]
 *   node src/index.js mcp --stdio
 *   node src/index.js probe <host:port> [--mode auto|mineflayer|adapted:<id>|headlessmc] [--version 1.21.1] [--no-login-probe]
 *   node src/index.js connect <host:port> [--mode ...] [--username Bot] [--client-mod path]
 *   node src/index.js status | disconnect | adapters | cache [--clear] | doctor
 *
 * When a minecraft-agent-mux HTTP server is running (serve), CLI commands delegate to it
 * over the local REST API; otherwise probe/status/... run in-process.
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { formatHostPort } from './core/util.js';
import { McAgent } from './core/agent.js';
import { validateToolArgs } from './tools/registry.js';
import { runHttpServer, runStdioServer } from './mcp/server.js';
import { Logger } from './core/logger.js';
import { AgentError, toAgentError } from './core/errors.js';

const HELP = `MinecraftAgentMux (minecraft-agent-mux) ${'0.1.0'} — unified Minecraft agent (Mineflayer / adapted protocol bots / HeadlessMC real client)
CLI binary: minecraft-agent-mux (legacy alias: mc-agent)

USAGE
  node src/index.js serve [--port 8767] [--host 127.0.0.1]
      Start the unified MCP Streamable HTTP server at http://127.0.0.1:<port>/mcp (+ /healthz, /api/*).

  node src/index.js mcp --stdio
      Start the same unified MCP server over stdio (for MCP clients that spawn a process).

  node src/index.js probe <host:port> [--mode <mode>] [--version <ver>] [--no-login-probe] [--use-cache]
      Probe a server (Server List Ping + real Mineflayer login probe) and print the routing decision.
      Modes: auto | mineflayer | adapted:<id> | headlessmc

  node src/index.js connect <host:port> [--mode <mode>] [--username <name>] [--version <ver>]
                             [--auth offline|microsoft] [--client-mod <jar>]... [--force-probe] [--reconnect]
                             [--no-use-cache] [--no-login-probe] [--stay]
      Both probe and connect also accept --host <game host> --port <game port>. Set --url for the API.
      Connect through a running serve instance. Without serve, runs in-process; add --stay to keep the
      session alive until Ctrl+C, otherwise it disconnects cleanly after printing the result.

  node src/index.js status | adapters | cache [--clear] | disconnect [--keep-client] | doctor
      Session status, adapters, per-server cache, cleanup, environment check.

  Navigation (unified from minecraft-agent-mux serve; same semantics as mc_goto/mc_mine/mc_follow/mc_stop/mc_path):
  node src/index.js goto <x> <y> <z> [--range N] [--goal near|xz|block] [--timeout ms] [--wait ms]
  node src/index.js goto <x> <z> | goto <y> | goto --target <player|entity> | goto --waypoint <name> | goto --block <name>
  node src/index.js mine <block>[,<block>...] [--count N] [--all] [--radius N] [--max N]
                              [--x X --y Y --z Z] [--legit] [--timeout ms] [--wait ms]
  node src/index.js follow <player> [--type <entityType>] [--stop-distance N] [--once] [--timeout ms] [--wait ms]
  node src/index.js nav-stop [--task-id <id>] [--reason <text>]
  node src/index.js path [--task-id <id>] [--no-probe]
  node src/index.js tool <toolName> [<jsonArgs>]
      Call any unified tool through minecraft-agent-mux serve (e.g. craft, container, inventory, smelt, world, waypoint, nav_config, nav_action, sequence, script, custom_tool).

  Global options: --url http://127.0.0.1:8767 (server to delegate to), --json (pretty JSON, default on)
ENVIRONMENT (MC_AGENT_* names are kept as legacy-compatible environment variables)
  MC_AGENT_PORT (default 8767), MC_AGENT_HOST, MC_AGENT_MODE, MC_AGENT_USERNAME, MC_AGENT_VERSION,
  MC_AGENT_HMC_BIN, MC_AGENT_HMC_JAR, MC_AGENT_HMC_PROFILE, MC_AGENT_HMC_EXTRA_MODS (semicolon-separated),
  MC_AGENT_CACHE_TTL_MS, MC_AGENT_LOG_LEVEL, MC_AGENT_SERVERS_FILE (default config/servers.json)
`;

function parseArgv(argv) {
  const out = { _: [], flags: {}, multi: {} };
  const takesValue = new Set([
    'port', 'host', 'url', 'mode', 'username', 'version', 'client-mod', 'timeout', 'probe-timeout',
    'lines', 'filter', 'render-ms', 'hmc-version', 'hmc-profile', 'hmc-jvm-args', 'login-probe',
    'wait', 'range', 'goal', 'count', 'max', 'radius', 'stop-distance', 'task-id', 'x', 'y', 'z', 'block',
    'target', 'type', 'reason', 'stuck-ms', 'wait-ms', 'from', 'to', 'auth', 'waypoint', 'strategy',
    'hostPort', 'host-port', 'ping-timeout', 'count-mode', 'resume-task-id',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      let val = eq >= 0 ? a.slice(eq + 1) : undefined;
      if (key.startsWith('no-')) {
        key = key.slice(3);
        out.flags[key] = false;
        continue;
      }
      if (val === undefined && takesValue.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        val = argv[++i];
      }
      if (key === 'client-mod') {
        if (!val) throw new AgentError('INVALID_ARGS', '--client-mod requires a jar path');
        out.multi['client-mod'] = out.multi['client-mod'] || [];
        out.multi['client-mod'].push(val);
        continue;
      }
      if (['login-probe', 'use-cache', 'force-probe', 'reconnect', 'keep-client'].includes(key)) {
        out.flags[key] = val === undefined ? true : !['false', '0', 'no', 'off'].includes(String(val).toLowerCase());
        continue;
      }
      if (val === undefined) out.flags[key] = true;
      else out.flags[key] = val;
    } else if (a.startsWith('-') && a.length > 1 && !Number.isFinite(Number(a))) {
      const map = { p: 'port', h: 'help', m: 'mode' };
      const key = map[a.slice(1)] || a.slice(1);
      if (takesValue.has(key) && i + 1 < argv.length) out.flags[key] = argv[++i];
      else out.flags[key] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function buildArgs(parsed) {
  const hostPort = parsed._[0] || parsed.flags.hostPort || parsed.flags['host-port'];
  const args = {};
  if (hostPort) args.hostPort = hostPort;
  if (parsed.flags.host) args.host = parsed.flags.host;
  if (parsed.flags.port !== undefined) {
    if (!/^\d+$/.test(parsed.flags.port)) throw new AgentError('INVALID_ARGS', 'Expected a numeric game server port');
    args.port = Number(parsed.flags.port);
  }
  if (parsed.flags.mode) args.mode = parsed.flags.mode;
  if (parsed.flags.username) args.username = parsed.flags.username;
  if (parsed.flags.version) args.version = parsed.flags.version;
  if (parsed.flags.auth) args.auth = parsed.flags.auth;
  if (parsed.flags.reconnect) args.reconnect = true;
  if (parsed.multi['client-mod']?.length) args.clientMods = parsed.multi['client-mod'];
  if (parsed.flags['force-probe']) args.forceProbe = true;
  if (parsed.flags['use-cache'] !== undefined) args.useCache = parsed.flags['use-cache'];
  if (parsed.flags['login-probe'] !== undefined) args.loginProbe = parsed.flags['login-probe'];
  if (parsed.flags['probe-timeout']) args.probeTimeoutMs = Number(parsed.flags['probe-timeout']);
  if (parsed.flags['ping-timeout']) args.pingTimeoutMs = Number(parsed.flags['ping-timeout']);
  if (parsed.flags.timeout) args.timeoutMs = Number(parsed.flags.timeout);
  return args;
}

async function tryDelegate(baseUrl, method, apiPath, body, timeoutMs = 15000) {
  try {
    const res = await fetch(baseUrl.replace(/\/$/, '') + apiPath, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new AgentError('BACKEND_ERROR', `Invalid JSON from ${baseUrl}${apiPath} (HTTP ${res.status})`);
    }
    return { status: res.status, json };
  } catch (err) {
    // Only an outright refusal guarantees that a local retry won't repeat a submitted action.
    if (err.cause?.code === 'ECONNREFUSED') return null;
    if (err instanceof AgentError) throw err;
    throw new AgentError(err.name === 'TimeoutError' ? 'TIMEOUT' : 'BACKEND_UNAVAILABLE',
      `Request to ${baseUrl}${apiPath} failed: ${err.message}. Check status before retrying.`);
  }
}

function printResult(obj, exitOnError = true) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  if (exitOnError && obj && obj.ok === false) process.exitCode = 1;
}

function makeLogger(config, name = 'minecraft-agent-mux') {
  return new Logger({ name, file: path.join(config.logsDir, `${name}.log`), level: process.env.MC_AGENT_LOG_LEVEL || 'info' });
}

async function cmdDoctor(config) {
  const hmc = config.headlessmc;
  const check = (p) => {
    try {
      const st = statSync(p);
      return { path: p, exists: true, sizeBytes: st.isDirectory() ? null : st.size, isDirectory: st.isDirectory() };
    } catch {
      return { path: p, exists: false };
    }
  };
  const out = {
    ok: true,
    agent: { version: config.version, root: config.root, pid: process.pid, node: process.version, platform: process.platform, arch: process.arch },
    java: {
      JAVA_HOME: process.env.JAVA_HOME || null,
      javaHomeConfig: hmc.javaHome,
      java21Present: hmc.javaHome ? existsSync(path.join(hmc.javaHome, 'bin', 'java.exe')) || existsSync(path.join(hmc.javaHome, 'bin', 'java')) : false,
    },
    headlessmc: {
      runtime: hmc.runtime,
      exe: check(hmc.command),
      jar: check(hmc.jar),
      java25: check(hmc.java),
      homeDir: hmc.homeDir,
      dataDir: path.join(hmc.homeDir, 'xdg-data', 'headlessmc'),
      mcDir: hmc.mcDir,
      profile: hmc.profile,
      mcVersion: hmc.mcVersion,
      loader: hmc.loader,
      clientProfileDir: path.join(hmc.homeDir, 'xdg-data', 'headlessmc', 'client', String(hmc.profile).toLowerCase()),
    },
    config: {
      serversFile: config.serversConfigFile,
      serversFileExists: existsSync(config.serversConfigFile),
      cacheFile: config.cacheFile,
      cacheFileExists: existsSync(config.cacheFile),
      http: config.http,
      defaultMode: config.defaults.mode,
    },
    localTestServers: [
      { name: 'vanilla', host: '127.0.0.1', port: 25570, dir: path.join(config.root, 'servers', 'vanilla') },
      { name: 'neoforge-unpatched', host: '127.0.0.1', port: 25571, dir: path.join(config.root, 'servers', 'neoforge-1.21.1') },
      { name: 'neoforge-adapted', host: '127.0.0.1', port: 25572, dir: path.join(config.root, 'servers', 'neoforge-1.21.1-patched') },
    ].map((s) => ({ ...s, dirExists: existsSync(s.dir) })),
  };
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const parsed = parseArgv(argv);
  const command = parsed._.shift() || (parsed.flags.help ? 'help' : 'serve');
  if (command === 'help' || parsed.flags.help || command === '--help') {
    process.stdout.write(HELP);
    return;
  }

  const overrides = {};
  if (!['probe', 'connect'].includes(command)) {
    overrides.http = {};
    if (parsed.flags.host) overrides.http.host = parsed.flags.host;
    if (parsed.flags.port) overrides.http.port = Number(parsed.flags.port);
  }
  if (parsed.flags['hmc-version']) overrides.headlessmc = { mcVersion: parsed.flags['hmc-version'] };
  const config = loadConfig(overrides);
  if (parsed.flags['hmc-profile']) config.headlessmc.profile = parsed.flags['hmc-profile'];
  if (parsed.flags['hmc-jvm-args']) config.headlessmc.jvmArgs = parsed.flags['hmc-jvm-args'];
  const baseUrl = parsed.flags.url || `http://${formatHostPort(config.http.host, config.http.port)}`;

  if (command === 'serve' || command === 'mcp') {
    const stdio = command === 'mcp' && (parsed.flags.stdio || !parsed.flags.http);
    const logger = makeLogger(config, 'minecraft-agent-mux');
    const agent = new McAgent({ config, logger });
    if (stdio) {
      await runStdioServer({ agent, logger });
      return;
    }
    const { shutdown } = await runHttpServer({ agent, config, logger });
    const onSignal = (sig) => {
      logger.info(`Received ${sig}`);
      shutdown(sig);
    };
    process.on('SIGINT', () => onSignal('SIGINT'));
    process.on('SIGTERM', () => onSignal('SIGTERM'));
    process.on('unhandledRejection', (r) => logger.error('unhandledRejection', r?.stack || String(r)));
    process.on('uncaughtException', (e) => logger.error('uncaughtException', e?.stack || String(e)));
    return;
  }

  if (command === 'doctor') {
    printResult(await cmdDoctor(config));
    return;
  }

  // For all other commands, prefer a running serve instance.
  const api = async (method, p, body, timeoutMs) => {
    const r = await tryDelegate(baseUrl, method, p, body, timeoutMs);
    if (!r && parsed.flags.url) throw new AgentError('BACKEND_UNAVAILABLE', `Cannot connect to ${baseUrl}`);
    if (!r) return null;
    if (r.json && r.json.ok === false) {
      if (r.json.result?.ok === false) return r.json.result;
      // normalize REST error payload to CLI result shape
      return { ok: false, error: r.json.error || { code: 'ERROR', message: `HTTP ${r.status}` } };
    }
    return r.json?.result !== undefined ? r.json.result : r.json;
  };

  if (command === 'probe') {
    const args = validateToolArgs(command, buildArgs(parsed));
    const delegated = await api('POST', '/api/probe', args, 120000);
    if (delegated) {
      printResult(delegated);
      return;
    }
    const agent = new McAgent({ config, logger: makeLogger(config) });
    try {
      const res = await agent.probe(args);
      printResult(res);
    } catch (e) {
      printResult(toAgentError(e).toJSON({}));
    } finally {
      await agent.shutdown().catch(() => {});
      setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
    }
    return;
  }

  if (command === 'connect') {
    const args = validateToolArgs(command, buildArgs(parsed));
    const delegated = await api('POST', '/api/connect', args, 700000);
    if (delegated) {
      printResult(delegated);
      return;
    }
    const agent = new McAgent({ config, logger: makeLogger(config) });
    let code = 0;
    try {
      const res = await agent.connect(args);
      printResult(res);
      if (parsed.flags.stay) {
        process.stderr.write('[minecraft-agent-mux] session active; press Ctrl+C to disconnect\n');
        await new Promise((resolve) => {
          process.once('SIGINT', resolve);
          process.once('SIGTERM', resolve);
        });
      }
      const disc = await agent.disconnect({});
      if (!parsed.flags.stay) {
        process.stderr.write(`[minecraft-agent-mux] disconnected (mode=${disc.mode}) after one-shot connect; use "serve" for a persistent session\n`);
      }
    } catch (e) {
      printResult(toAgentError(e).toJSON({}));
      code = 1;
    } finally {
      await agent.shutdown().catch(() => {});
      setTimeout(() => process.exit(code), 400).unref();
    }
    return;
  }

  if (command === 'status') {
    const delegated = await api('GET', '/api/status');
    if (delegated) {
      printResult(delegated);
      return;
    }
    const agent = new McAgent({ config, logger: makeLogger(config) });
    printResult(await agent.status());
    return;
  }

  if (command === 'disconnect' || command === 'stop') {
    const body = { keepClient: !!parsed.flags['keep-client'] };
    const delegated = await api('POST', '/api/disconnect', body, 60000);
    if (delegated) {
      printResult(delegated);
      return;
    }
    const agent = new McAgent({ config, logger: makeLogger(config) });
    printResult(await agent.disconnect(body));
    return;
  }

  if (command === 'adapters') {
    const delegated = await api('GET', '/api/adapters');
    if (delegated) {
      printResult(delegated);
      return;
    }
    const agent = new McAgent({ config, logger: makeLogger(config) });
    printResult(agent.listAdapters());
    return;
  }

  if (command === 'cache') {
    if (parsed.flags.clear) {
      const delegated = await api('POST', '/api/cache/clear', {});
      if (delegated) {
        printResult(delegated);
        return;
      }
      const agent = new McAgent({ config, logger: makeLogger(config) });
      printResult(agent.clearServerCache());
      return;
    }
    const delegated = await api('GET', '/api/cache');
    if (delegated) {
      printResult(delegated);
      return;
    }
    const agent = new McAgent({ config, logger: makeLogger(config) });
    printResult(agent.serverCache());
    return;
  }

  /* ----------------------- navigation CLI commands ----------------------- */

  const numFlag = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
  const navTool = async (tool, args, timeoutMs = 1900000) => {
    validateToolArgs(tool, args);
    const delegated = await api('POST', '/api/tool', { tool, args }, timeoutMs);
    if (delegated) {
      if (delegated.ok === false && delegated.error?.code === 'NOT_FOUND') {
        // An older minecraft-agent-mux serve (before the navigation tools) is listening.
        process.stderr.write(
          `[minecraft-agent-mux] the running serve at ${baseUrl} does not expose /api/tool (navigation CLI).\n` +
            'Restart it with the current code (e.g. .\\stop-mcp.ps1; .\\start-mcp.ps1), or run with --url pointing at an up-to-date instance.\n',
        );
      }
      printResult(delegated);
      return;
    }
    const agent = new McAgent({ config, logger: makeLogger(config) });
    try {
      printResult(await agent.dispatch(tool, args));
    } catch (e) {
      printResult(toAgentError(e).toJSON({}));
    } finally {
      await agent.shutdown().catch(() => {});
      setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
    }
  };

  if (command === 'goto') {
    const pos = parsed._.slice();
    const args = {};
    if (pos.length >= 3) {
      args.x = Number(pos[0]);
      args.y = Number(pos[1]);
      args.z = Number(pos[2]);
    } else if (pos.length === 2) {
      args.x = Number(pos[0]);
      args.z = Number(pos[1]);
    } else if (pos.length === 1) {
      args.y = Number(pos[0]);
    }
    for (const key of ['x', 'y', 'z', 'radius']) {
      if (parsed.flags[key] !== undefined) args[key] = numFlag(parsed.flags[key]);
    }
    if (parsed.flags.block) args.block = parsed.flags.block;
    if (parsed.flags.waypoint) args.waypoint = parsed.flags.waypoint;
    if (parsed.flags.target) args.target = parsed.flags.target;
    if (parsed.flags.range !== undefined) args.range = numFlag(parsed.flags.range);
    if (parsed.flags.goal) args.goal = parsed.flags.goal;
    if (parsed.flags.timeout !== undefined) args.timeoutMs = numFlag(parsed.flags.timeout);
    if (parsed.flags.wait !== undefined) args.waitMs = numFlag(parsed.flags.wait);
    if (parsed.flags['wait-ms'] !== undefined) args.waitMs = numFlag(parsed.flags['wait-ms']);
    if (parsed.flags['stuck-ms'] !== undefined) args.stuckMs = numFlag(parsed.flags['stuck-ms']);
    await navTool('goto', args, (args.timeoutMs || 180000) + 30000);
    return;
  }

  if (command === 'mine') {
    const pos = parsed._.slice();
    const args = {};
    if (parsed.flags.block) args.block = parsed.flags.block;
    else if (pos.length) args.block = pos[0];
    if (pos.length >= 2 && Number.isFinite(Number(pos[1])) && args.count === undefined) args.count = Number(pos[1]);
    if (parsed.flags.count !== undefined) args.count = numFlag(parsed.flags.count);
    if (parsed.flags.max !== undefined) args.max = numFlag(parsed.flags.max);
    if (parsed.flags.radius !== undefined) args.radius = numFlag(parsed.flags.radius);
    if (parsed.flags.all) args.all = true;
    if (parsed.flags.legit) args.legitMine = true;
    if (parsed.flags['count-mode']) args.countMode = parsed.flags['count-mode'];
    if (parsed.flags['resume-task-id']) args.resumeTaskId = parsed.flags['resume-task-id'];
    if (parsed.flags.x !== undefined) args.x = numFlag(parsed.flags.x);
    if (parsed.flags.y !== undefined) args.y = numFlag(parsed.flags.y);
    if (parsed.flags.z !== undefined) args.z = numFlag(parsed.flags.z);
    const parseVec = (v) => {
      if (typeof v !== 'string') return null;
      const parts = v.split(',').map((s) => Number(s.trim()));
      if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
      return { x: parts[0], y: parts[1], z: parts[2] };
    };
    for (const key of ['from', 'to']) {
      if (parsed.flags[key] === undefined) continue;
      const vec = parseVec(parsed.flags[key]);
      if (!vec) {
        process.stderr.write(`[minecraft-agent-mux] --${key} expects "x,y,z" (e.g. --${key} 100,60,0)\n`);
        process.exitCode = 2;
        return;
      }
      args[key] = vec;
    }
    if (parsed.flags.collect === false) args.collect = false;
    if (parsed.flags.timeout !== undefined) args.timeoutMs = numFlag(parsed.flags.timeout);
    if (parsed.flags.wait !== undefined) args.waitMs = numFlag(parsed.flags.wait);
    if (parsed.flags['wait-ms'] !== undefined) args.waitMs = numFlag(parsed.flags['wait-ms']);
    await navTool('mine', args, (args.timeoutMs || 180000) + 30000);
    return;
  }

  if (command === 'follow') {
    const pos = parsed._.slice();
    const args = {};
    if (parsed.flags.type) args.type = parsed.flags.type;
    else if (pos.length) args.target = pos[0];
    if (parsed.flags['stop-distance'] !== undefined) args.stopDistance = numFlag(parsed.flags['stop-distance']);
    if (parsed.flags.once) args.once = true;
    if (parsed.flags.timeout !== undefined) args.timeoutMs = numFlag(parsed.flags.timeout);
    if (parsed.flags.wait !== undefined) args.waitMs = numFlag(parsed.flags.wait);
    if (parsed.flags['wait-ms'] !== undefined) args.waitMs = numFlag(parsed.flags['wait-ms']);
    await navTool('follow', args, (args.timeoutMs || 60000) + 30000);
    return;
  }

  if (command === 'nav-stop' || command === 'nav') {
    const args = {};
    if (parsed.flags['task-id']) args.taskId = parsed.flags['task-id'];
    if (parsed.flags.reason) args.cancelReason = parsed.flags.reason;
    await navTool('stop', args, 60000);
    return;
  }

  if (command === 'path' || command === 'nav-path') {
    const args = {};
    if (parsed.flags['task-id']) args.taskId = parsed.flags['task-id'];
    if (parsed.flags.probe === false) args.probe = false;
    await navTool('path', args, 60000);
    return;
  }

  if (command === 'tool') {
    const toolName = parsed._.shift();
    if (!toolName) {
      process.stderr.write('[minecraft-agent-mux] usage: node src/index.js tool <toolName> [<jsonArgs>]\n');
      process.exitCode = 2;
      return;
    }
    let toolArgs = {};
    if (parsed._.length) {
      try {
        toolArgs = JSON.parse(parsed._.join(' '));
      } catch (e) {
        process.stderr.write(`[minecraft-agent-mux] invalid JSON args: ${e.message}\n`);
        process.exitCode = 2;
        return;
      }
    }
    await navTool(toolName.replace(/^mc_/, ''), toolArgs, 300000);
    return;
  }

  if (['craft', 'obtain', 'queue', 'events', 'idle', 'container', 'inventory', 'smelt', 'world', 'waypoint', 'nav-config', 'nav-action', 'sequence', 'script', 'custom-tool', 'custom_tool'].includes(command)) {
    const toolName = command.replace(/-/g, '_');
    let toolArgs = {};
    if (parsed._.length && parsed._[0].trim().startsWith('{')) {
      try {
        toolArgs = JSON.parse(parsed._.join(' '));
      } catch (e) {
        process.stderr.write(`[minecraft-agent-mux] invalid JSON args: ${e.message}\n`);
        process.exitCode = 2;
        return;
      }
    } else if ((command === 'craft' || command === 'obtain') && parsed._[0]) {
      toolArgs.item = parsed._[0];
      if (parsed._[1] && Number.isFinite(Number(parsed._[1]))) toolArgs.count = Number(parsed._[1]);
      if (parsed.flags.mode) toolArgs.mode = parsed.flags.mode;
      if (parsed.flags.strategy) toolArgs.strategy = parsed.flags.strategy;
      if (parsed.flags.count !== undefined) toolArgs.count = numFlag(parsed.flags.count);
      if (parsed.flags.wait !== undefined) toolArgs.waitMs = numFlag(parsed.flags.wait);
    } else if (parsed._[0]) {
      toolArgs.action = parsed._[0];
      if (parsed._[1]) toolArgs.name = parsed._[1];
    }
    await navTool(toolName, toolArgs, 300000);
    return;
  }

  process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
  process.exitCode = 2;
}

main().catch((e) => {
  const err = toAgentError(e);
  process.stdout.write(JSON.stringify(err.toJSON({})) + '\n');
  if (err.code !== 'INVALID_ARGS') process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
