#!/usr/bin/env node
/**
 * mc-agent CLI / entry point.
 *
 *   node src/index.js serve [--port 8767] [--host 127.0.0.1]
 *   node src/index.js mcp --stdio
 *   node src/index.js probe <host:port> [--mode auto|mineflayer|adapted:<id>|headlessmc] [--version 1.21.1] [--no-login-probe]
 *   node src/index.js connect <host:port> [--mode ...] [--username Bot] [--client-mod path]
 *   node src/index.js status | disconnect | adapters | cache [--clear] | doctor
 *
 * When an mc-agent HTTP server is running (serve), CLI commands delegate to it
 * over the local REST API; otherwise probe/status/... run in-process.
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, serverConfigFor } from './config.js';
import { McAgent } from './core/agent.js';
import { runHttpServer, runStdioServer } from './mcp/server.js';
import { Logger } from './core/logger.js';
import { AgentError, toAgentError } from './core/errors.js';

const HELP = `mc-agent ${'0.1.0'} — unified Minecraft agent (Mineflayer / adapted protocol bots / HeadlessMC real client)

USAGE
  node src/index.js serve [--port 8767] [--host 127.0.0.1]
      Start the unified MCP Streamable HTTP server at http://127.0.0.1:<port>/mcp (+ /healthz, /api/*).

  node src/index.js mcp --stdio
      Start the same unified MCP server over stdio (for MCP clients that spawn a process).

  node src/index.js probe <host:port> [--mode <mode>] [--version <ver>] [--no-login-probe] [--use-cache]
      Probe a server (Server List Ping + real Mineflayer login probe) and print the routing decision.
      Modes: auto | mineflayer | adapted:<id> | headlessmc

  node src/index.js connect <host:port> [--mode <mode>] [--username <name>] [--version <ver>]
                             [--client-mod <jar>]... [--force-probe] [--stay]
      Connect through a running serve instance. Without serve, runs in-process; add --stay to keep the
      session alive until Ctrl+C, otherwise it disconnects cleanly after printing the result.

  node src/index.js status | adapters | cache [--clear] | disconnect [--keep-client] | doctor
      Session status, adapters, per-server cache, cleanup, environment check.

  Global options: --url http://127.0.0.1:8767 (server to delegate to), --json (pretty JSON, default on)
ENVIRONMENT
  MC_AGENT_PORT (default 8767), MC_AGENT_HOST, MC_AGENT_MODE, MC_AGENT_USERNAME, MC_AGENT_VERSION,
  MC_AGENT_HMC_BIN, MC_AGENT_HMC_JAR, MC_AGENT_HMC_PROFILE, MC_AGENT_HMC_EXTRA_MODS (semicolon-separated),
  MC_AGENT_CACHE_TTL_MS, MC_AGENT_LOG_LEVEL, MC_AGENT_SERVERS_FILE (default config/servers.json)
`;

function parseArgv(argv) {
  const out = { _: [], flags: {}, multi: {} };
  const takesValue = new Set([
    'port', 'host', 'url', 'mode', 'username', 'version', 'client-mod', 'timeout', 'probe-timeout',
    'lines', 'filter', 'render-ms', 'hmc-version', 'hmc-profile', 'hmc-jvm-args', 'login-probe',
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
        out.multi['client-mod'] = out.multi['client-mod'] || [];
        out.multi['client-mod'].push(val);
        continue;
      }
      if (key === 'login-probe') {
        out.flags[key] = val === undefined ? true : !['false', '0', 'no', 'off'].includes(String(val).toLowerCase());
        continue;
      }
      if (val === undefined) out.flags[key] = true;
      else out.flags[key] = val;
    } else if (a.startsWith('-') && a.length > 1) {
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

function looksLikeHostPort(s) {
  return typeof s === 'string' && (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(s) || /^[^\s\/]+:\d+$/.test(s) || /^[a-zA-Z0-9.-]+$/.test(s));
}

function buildArgs(parsed) {
  const hostPort = parsed._[0] || parsed.flags.hostPort;
  const args = {};
  if (hostPort) args.hostPort = hostPort;
  if (parsed.flags.host) args.host = parsed.flags.host;
  if (parsed.flags.port) args.port = Number(parsed.flags.port);
  if (parsed.flags.mode) args.mode = parsed.flags.mode;
  if (parsed.flags.username) args.username = parsed.flags.username;
  if (parsed.flags.version) args.version = parsed.flags.version;
  if (parsed.flags['client-mod']?.length) args.clientMods = parsed.flags['client-mod'];
  if (parsed.flags['force-probe']) args.forceProbe = true;
  if (parsed.flags['use-cache']) args.useCache = true;
  if (parsed.flags['login-probe'] !== undefined) args.loginProbe = parsed.flags['login-probe'];
  if (parsed.flags['probe-timeout']) args.probeTimeoutMs = Number(parsed.flags['probe-timeout']);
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
      return null;
    }
    return { status: res.status, json };
  } catch {
    return null;
  }
}

function printResult(obj, exitOnError = true) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  if (exitOnError && obj && obj.ok === false) process.exitCode = 1;
}

function makeLogger(config, name = 'mc-agent') {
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
  if (parsed.flags.port) overrides.http = { host: parsed.flags.host || '127.0.0.1', port: Number(parsed.flags.port) };
  if (parsed.flags.host && parsed.flags.port) overrides.http = { host: parsed.flags.host, port: Number(parsed.flags.port) };
  if (parsed.flags['hmc-version']) overrides.headlessmc = { mcVersion: parsed.flags['hmc-version'] };
  const config = loadConfig(overrides);
  if (parsed.flags['hmc-profile']) config.headlessmc.profile = parsed.flags['hmc-profile'];
  if (parsed.flags['hmc-jvm-args']) config.headlessmc.jvmArgs = parsed.flags['hmc-jvm-args'];
  const baseUrl = parsed.flags.url || `http://${config.http.host}:${config.http.port}`;

  if (command === 'serve' || command === 'mcp') {
    const stdio = command === 'mcp' && (parsed.flags.stdio || !parsed.flags.http);
    const logger = makeLogger(config, 'mc-agent');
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
    if (!r) return null;
    if (r.json && r.json.ok === false) {
      // normalize REST error payload to CLI result shape
      return { ok: false, error: r.json.error || { code: 'ERROR', message: `HTTP ${r.status}` } };
    }
    return r.json?.result !== undefined ? r.json.result : r.json;
  };

  if (command === 'probe') {
    const args = buildArgs(parsed);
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
    const args = buildArgs(parsed);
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
        process.stderr.write('[mc-agent] session active; press Ctrl+C to disconnect\n');
        await new Promise((resolve) => {
          process.once('SIGINT', resolve);
          process.once('SIGTERM', resolve);
        });
      }
      const disc = await agent.disconnect({});
      if (!parsed.flags.stay) {
        process.stderr.write(`[mc-agent] disconnected (mode=${disc.mode}) after one-shot connect; use "serve" for a persistent session\n`);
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

  process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
  process.exitCode = 2;
}

main().catch((e) => {
  const err = toAgentError(e);
  process.stdout.write(JSON.stringify(err.toJSON({})) + '\n');
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
