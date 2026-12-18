/** Configuration loading: defaults + config/servers.json + environment overrides. */
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function readJson(file) {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    process.stderr.write(`[minecraft-agent-mux] warning: cannot parse ${file}: ${e.message}\n`);
  }
  return null;
}

function envInt(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function envBool(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase());
}

export function loadConfig(overrides = {}) {
  const root = ROOT;
  const runDir = process.env.MC_AGENT_RUN_DIR || path.join(root, 'run');
  const serversConfigFile = process.env.MC_AGENT_SERVERS_FILE || path.join(root, 'config', 'servers.json');
  const serversCfg = readJson(serversConfigFile) || {};

  const hmcHome = process.env.MC_AGENT_HMC_HOME || path.join(root, '.hmc-home');
  const hmcExe = process.env.MC_AGENT_HMC_BIN || path.join(root, 'cache', 'headlessmc-mcp', 'headlessmc-mcp-windows-x64.exe');
  const hmcJar = process.env.MC_AGENT_HMC_JAR || path.join(root, 'cache', 'headlessmc-mcp', 'headlessmc-mcp.jar');
  const baritoneJar = process.env.MC_AGENT_BARITONE_JAR || path.join(root, 'cache', 'baritone', 'baritone-standalone-neoforge-1.11.3.jar');
  const baritoneBridgeJar = process.env.MC_AGENT_BARITONE_BRIDGE_JAR || path.join(root, 'client-mods', 'baritone-bridge', 'build', 'mcagent_baritone_bridge-0.1.0.jar');
  const java25 = process.env.MC_AGENT_JAVA25 || path.join(root, 'cache', 'jdk-25', 'bin', 'java.exe');
  const javaHome = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java.exe') : 'java';
  const javaHomeDir = process.env.MC_AGENT_JAVA_HOME || process.env.JAVA_HOME || null;

  const headlessmc = {
    enabled: envBool('MC_AGENT_HEADLESSMC_ENABLED', true),
    runtime: process.env.MC_AGENT_HMC_RUNTIME || 'auto', // auto | exe | jar
    command: hmcExe,
    jar: hmcJar,
    java: existsSync(java25) ? java25 : javaHome,
    javaHome: javaHomeDir,
    homeDir: hmcHome,
    mcDir: path.join(hmcHome, 'mc'),
    env: {
      XDG_CONFIG_HOME: path.join(hmcHome, 'xdg-config'),
      XDG_DATA_HOME: path.join(hmcHome, 'xdg-data'),
      XDG_STATE_HOME: path.join(hmcHome, 'xdg-state'),
      XDG_CACHE_HOME: path.join(hmcHome, 'xdg-cache'),
      LOCALAPPDATA: path.join(hmcHome, 'localappdata'),
      APPDATA: path.join(hmcHome, 'appdata'),
      TMP: path.join(hmcHome, 'tmp'),
      TEMP: path.join(hmcHome, 'tmp'),
      HMC_FILES_MC: path.join(hmcHome, 'mc'),
      HMC_JAVA_DOWNLOAD: 'false',
      ...(javaHomeDir ? { HMC_JAVA_VERSIONS: javaHomeDir.replace(/\\/g, '/') } : {}),
    },
    mcVersion: process.env.MC_AGENT_HMC_VERSION || '1.21.1',
    loader: process.env.MC_AGENT_HMC_LOADER || 'neoforge',
    // Legacy on-disk HeadlessMC profile name retained for compatibility with existing .hmc-home state/tests.
    profile: process.env.MC_AGENT_HMC_PROFILE || 'mc-agent-neoforge',
    jvmArgs: process.env.MC_AGENT_HMC_JVM_ARGS || '-Xms256M -Xmx1536M',
    launchTimeoutSeconds: envInt('MC_AGENT_HMC_LAUNCH_TIMEOUT', 600),
    connectTimeoutSeconds: envInt('MC_AGENT_HMC_CONNECT_TIMEOUT', 180),
    waitTimeoutSeconds: 120,
    offline: envBool('MC_AGENT_HMC_OFFLINE', true),
    headless: envBool('MC_AGENT_HMC_HEADLESS', true),
    keepClientOnDisconnect: envBool('MC_AGENT_HMC_KEEP_CLIENT', false),
    baritone: {
      // Official Baritone standalone NeoForge mod jar for Minecraft 1.21.1 (LGPL-3.0,
      // used as a client-side mod only). Auto-copied into the HeadlessMC profile mods/
      // folder before launching a client; see docs/headlessmc.md.
      enabled: envBool('MC_AGENT_BARITONE_ENABLED', true),
      install: envBool('MC_AGENT_BARITONE_INSTALL', true),
      jar: baritoneJar,
      // Tiny client-side bridge that pre-warms Baritone's lazy server-registry
      // loader on a background thread (prevents the #mine deadlock; see client-mods/baritone-bridge/README.md).
      bridgeJar: baritoneBridgeJar,
      version: '1.11.3',
    },
    extraMods: (process.env.MC_AGENT_HMC_EXTRA_MODS || '').split(';').map((s) => s.trim()).filter(Boolean),
    logFile: path.join(runDir, 'logs', 'headlessmc-mcp.log'),
    ...(serversCfg.headlessmc || {}),
  };
  // resolve env/path values (serversCfg.headlessmc may override)
  headlessmc.env = { ...headlessmc.env, ...(serversCfg.headlessmc?.env || {}) };
  headlessmc.baritone = { ...headlessmc.baritone, ...(serversCfg.headlessmc?.baritone || {}) };
  if (headlessmc.baritone?.jar && !path.isAbsolute(headlessmc.baritone.jar)) headlessmc.baritone.jar = path.join(root, headlessmc.baritone.jar);
  if (headlessmc.baritone?.bridgeJar && !path.isAbsolute(headlessmc.baritone.bridgeJar)) headlessmc.baritone.bridgeJar = path.join(root, headlessmc.baritone.bridgeJar);
  if (serversCfg.headlessmc?.command) headlessmc.command = path.isAbsolute(serversCfg.headlessmc.command) ? serversCfg.headlessmc.command : path.join(root, serversCfg.headlessmc.command);
  if (serversCfg.headlessmc?.jar) headlessmc.jar = path.isAbsolute(serversCfg.headlessmc.jar) ? serversCfg.headlessmc.jar : path.join(root, serversCfg.headlessmc.jar);
  if (serversCfg.headlessmc?.java) headlessmc.java = path.isAbsolute(serversCfg.headlessmc.java) ? serversCfg.headlessmc.java : path.join(root, serversCfg.headlessmc.java);

  const defaults = {
    mode: process.env.MC_AGENT_MODE || 'auto',
    username: process.env.MC_AGENT_USERNAME || 'AgentBot',
    version: process.env.MC_AGENT_VERSION || null, // null = derive from Server List Ping
    auth: process.env.MC_AGENT_AUTH || 'offline',
    ...(serversCfg.defaults || {}),
  };

  const cfg = {
    root,
    runDir,
    logsDir: path.join(runDir, 'logs'),
    screenshotsDir: path.join(runDir, 'screenshots'),
    stateDir: path.join(runDir, 'state'),
    evidenceDir: path.join(root, 'evidence'),
    serversConfigFile,
    cacheFile: process.env.MC_AGENT_CACHE_FILE || path.join(runDir, 'state', 'server-cache.json'),
    cacheTtlMs: envInt('MC_AGENT_CACHE_TTL_MS', 6 * 60 * 60 * 1000),
    http: {
      host: process.env.MC_AGENT_HOST || '127.0.0.1',
      port: envInt('MC_AGENT_PORT', 8767),
    },
    probe: {
      timeoutMs: envInt('MC_AGENT_PING_TIMEOUT_MS', 5000),
      loginProbe: envBool('MC_AGENT_LOGIN_PROBE', true),
      probeTimeoutMs: envInt('MC_AGENT_PROBE_TIMEOUT_MS', 15000),
      spawnWaitMs: 8000,
    },
    defaults,
    navigation: {
      // High-level navigation guards shared by the Mineflayer navigator and the
      // HeadlessMC/Baritone driver. Values are conservative so a task aborts
      // before the bot/real client dies instead of looping into a death loop.
      guard: {
        dangerHealth: envInt('MC_AGENT_NAV_DANGER_HEALTH', 6),
        drowningOxygen: envInt('MC_AGENT_NAV_DROWNING_OXYGEN', 6),
        stuckMs: envInt('MC_AGENT_NAV_STUCK_MS', 6000),
        maxStuckRecoveries: envInt('MC_AGENT_NAV_MAX_STUCK_RECOVERIES', 3),
        damageWindowMs: envInt('MC_AGENT_NAV_DAMAGE_WINDOW_MS', 5000),
        damageWindowMax: envInt('MC_AGENT_NAV_DAMAGE_WINDOW_MAX', 9),
      },
      scaffolding: {
        min: envInt('MC_AGENT_NAV_SCAFFOLD_MIN', 8),
        budgetMs: envInt('MC_AGENT_NAV_SCAFFOLD_BUDGET_MS', 2200),
      },
      pathfinder: {
        thinkTimeoutMs: envInt('MC_AGENT_NAV_THINK_TIMEOUT_MS', 10000),
        tickTimeoutMs: envInt('MC_AGENT_NAV_TICK_TIMEOUT_MS', 50),
      },
      ...(serversCfg.navigation || {}),
    },
    servers: serversCfg.servers || {},
    headlessmc,
    version: '0.1.0',
    ...overrides,
  };
  for (const d of [cfg.runDir, cfg.logsDir, cfg.screenshotsDir, cfg.stateDir]) {
    try {
      mkdirSync(d, { recursive: true });
    } catch {
      /* ignore */
    }
  }
  return cfg;
}

/** Per-server config lookup by "host:port". */
export function serverConfigFor(config, host, port) {
  const key = `${String(host).toLowerCase()}:${Number(port) || 25565}`;
  const exact = config.servers?.[key];
  if (exact) return exact;
  // also accept "host" alone or "*" defaults for all servers
  return config.servers?.[String(host).toLowerCase()] || config.servers?.['*'] || {};
}
