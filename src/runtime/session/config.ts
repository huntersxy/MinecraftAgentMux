/**
 * Session runtime configuration loading: defaults + config/servers.json +
 * environment overrides. Rooted at this repository (not at the legacy module).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  asRecord,
  firstTruthy,
  isRecord,
  pickString,
  readProp,
  toText,
  type UnknownRecord,
} from './types.ts';
import { DANGER_HEALTH, NAV_ENGINE, embeddingConfig, formatHostPort, type EmbeddingConfig } from './util.ts';

/** Repository root resolved from this module's location (`src/runtime/session/`). */
export const ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export interface HeadlessMcBaritoneConfig {
  enabled: boolean;
  install: boolean;
  jar: string;
  bridgeJar: string;
  version: string;
  [key: string]: unknown;
}

export interface HeadlessMcConfig {
  enabled: boolean;
  runtime: string;
  command: string;
  jar: string;
  java: string;
  javaHome: string | null;
  homeDir: string;
  mcDir: string;
  env: Record<string, string>;
  mcVersion: string;
  loader: string;
  profile: string;
  jvmArgs: string;
  launchTimeoutSeconds: number;
  connectTimeoutSeconds: number;
  waitTimeoutSeconds: number;
  offline: boolean;
  headless: boolean;
  keepClientOnDisconnect: boolean;
  baritone: HeadlessMcBaritoneConfig;
  extraMods: string[];
  logFile: string;
  [key: string]: unknown;
}

export interface SessionDefaults {
  mode: string;
  username: string;
  version: string | null;
  auth: string;
  keepAliveTimeoutMs: number | null;
  [key: string]: unknown;
}

export interface ProbeConfig {
  timeoutMs: number;
  loginProbe: boolean;
  probeTimeoutMs: number;
  spawnWaitMs: number;
  [key: string]: unknown;
}

export interface HttpConfig {
  host: string;
  port: number;
  [key: string]: unknown;
}

export interface NavigationConfig {
  requestedEngine: string;
  engine: string;
  guard: UnknownRecord;
  scaffolding: UnknownRecord;
  pathfinder: UnknownRecord;
  [key: string]: unknown;
}

export interface MemoryConfig {
  maxExperiences: number;
  maxEpisodes: number;
  embedding: EmbeddingConfig;
  [key: string]: unknown;
}

export interface SessionConfig {
  root: string;
  runDir: string;
  logsDir: string;
  screenshotsDir: string;
  stateDir: string;
  evidenceDir: string;
  serversConfigFile: string;
  cacheFile: string | null;
  cacheTtlMs: number;
  http: HttpConfig;
  probe: ProbeConfig;
  defaults: SessionDefaults;
  navigation: NavigationConfig;
  servers: Record<string, unknown>;
  moddedRegistry: UnknownRecord;
  modGuides: unknown[];
  headlessmc: HeadlessMcConfig;
  memory: MemoryConfig;
  version: string;
  [key: string]: unknown;
}

export interface ConfigOverrides {
  runDir?: string;
  serversConfigFile?: string;
  cacheFile?: string | null;
  http?: UnknownRecord;
  headlessmc?: UnknownRecord;
  navigation?: UnknownRecord;
  probe?: UnknownRecord;
  defaults?: UnknownRecord;
  memory?: UnknownRecord;
  [key: string]: unknown;
}

function readJson(file: string): unknown {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[minecraft-agent-mux] warning: cannot parse ${file}: ${message}\n`);
  }
  return null;
}

function envInt(name: string, fallback: number): number;
function envInt(name: string, fallback: null): number | null;
function envInt(name: string, fallback: number | null): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(raw.toLowerCase());
}

function envString(name: string, fallback: string): string {
  return pickString(fallback, process.env[name]);
}

function envStringOrNull(name: string): string | null {
  const value = process.env[name];
  return value !== undefined && value !== '' ? value : null;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Load the full session/backend configuration for the new runtime. */
export function loadConfig(overrides: ConfigOverrides = {}): SessionConfig {
  const root = ROOT;
  const runDir = pickString(path.join(root, 'run'), overrides.runDir, process.env['MC_AGENT_RUN_DIR']);
  const serversConfigFile = pickString(
    path.join(root, 'config', 'servers.json'),
    overrides.serversConfigFile,
    process.env['MC_AGENT_SERVERS_FILE'],
  );
  const serversCfg: UnknownRecord = asRecord(readJson(serversConfigFile));
  const {
    http,
    headlessmc: client,
    navigation,
    probe,
    defaults: defaultOverrides,
    memory: memoryOverrides,
    ...other
  } = overrides;

  const serversHeadless = asRecord(serversCfg['headlessmc']);
  const clientCfg: UnknownRecord = { ...serversHeadless, ...asRecord(client) };

  const isWin = process.platform === 'win32';
  const javaBin = isWin ? 'java.exe' : 'java';
  const configuredHome = stringOrUndefined(clientCfg['homeDir']);
  const hmcHome = path.resolve(
    root,
    pickString('.hmc-home', configuredHome, process.env['MC_AGENT_HMC_HOME']),
  );
  const hmcExe = pickString(
    path.join(root, 'cache', 'headlessmc-mcp', isWin ? 'headlessmc-mcp-windows-x64.exe' : 'headlessmc-mcp'),
    process.env['MC_AGENT_HMC_BIN'],
  );
  const hmcJar = pickString(
    path.join(root, 'cache', 'headlessmc-mcp', 'headlessmc-mcp.jar'),
    process.env['MC_AGENT_HMC_JAR'],
  );
  const baritoneJar = pickString(
    path.join(root, 'cache', 'baritone', 'baritone-standalone-neoforge-1.11.3.jar'),
    process.env['MC_AGENT_BARITONE_JAR'],
  );
  const clientBridgeJar = pickString(
    path.join(root, 'client-mods', 'client-bridge', 'build', 'mcagent_client_bridge-0.3.0.jar'),
    process.env['MC_AGENT_CLIENT_BRIDGE_JAR'],
    process.env['MC_AGENT_BARITONE_BRIDGE_JAR'],
  );
  const java25 = pickString(path.join(root, 'cache', 'jdk-25', 'bin', javaBin), process.env['MC_AGENT_JAVA25']);
  const javaHome = process.env['JAVA_HOME'] ? path.join(process.env['JAVA_HOME'], 'bin', javaBin) : 'java';
  const configuredJavaHome = stringOrUndefined(clientCfg['javaHome']);
  const javaHomeDirRaw = pickString(
    '',
    configuredJavaHome,
    process.env['MC_AGENT_JAVA_HOME'],
    process.env['JAVA_HOME'],
  );
  const javaHomeDir = javaHomeDirRaw === '' ? null : javaHomeDirRaw;

  const baseHeadless: HeadlessMcConfig = {
    enabled: envBool('MC_AGENT_HEADLESSMC_ENABLED', true),
    runtime: envString('MC_AGENT_HMC_RUNTIME', 'auto'),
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
    mcVersion: envString('MC_AGENT_HMC_VERSION', '1.21.1'),
    loader: envString('MC_AGENT_HMC_LOADER', 'neoforge'),
    // Legacy on-disk HeadlessMC profile name retained for existing .hmc-home state.
    profile: envString('MC_AGENT_HMC_PROFILE', 'mc-agent-neoforge'),
    jvmArgs: envString('MC_AGENT_HMC_JVM_ARGS', '-Xms256M -Xmx1536M'),
    launchTimeoutSeconds: envInt('MC_AGENT_HMC_LAUNCH_TIMEOUT', 600),
    connectTimeoutSeconds: envInt('MC_AGENT_HMC_CONNECT_TIMEOUT', 180),
    waitTimeoutSeconds: 120,
    offline: envBool('MC_AGENT_HMC_OFFLINE', true),
    headless: envBool('MC_AGENT_HMC_HEADLESS', true),
    keepClientOnDisconnect: envBool('MC_AGENT_HMC_KEEP_CLIENT', false),
    baritone: {
      // Explicit legacy compatibility switch; project navigation never sends Baritone commands.
      enabled: envBool('MC_AGENT_BARITONE_ENABLED', false),
      install: envBool('MC_AGENT_BARITONE_INSTALL', false),
      jar: baritoneJar,
      bridgeJar: clientBridgeJar,
      version: '1.11.3',
    },
    extraMods: envString('MC_AGENT_HMC_EXTRA_MODS', '').split(';').map((item) => item.trim()).filter(Boolean),
    logFile: path.join(runDir, 'logs', 'headlessmc-mcp.log'),
  };
  const headlessMerged = {
    ...baseHeadless,
    ...clientCfg,
    homeDir: hmcHome,
    env: {
      ...baseHeadless.env,
      ...asRecord(serversHeadless['env']),
      ...asRecord(clientCfg['env']),
    },
    baritone: {
      ...baseHeadless.baritone,
      ...asRecord(serversHeadless['baritone']),
      ...asRecord(clientCfg['baritone']),
    },
  } as unknown as HeadlessMcConfig;
  if (
    typeof headlessMerged.baritone.jar === 'string'
    && headlessMerged.baritone.jar !== ''
    && !path.isAbsolute(headlessMerged.baritone.jar)
  ) {
    headlessMerged.baritone.jar = path.join(root, headlessMerged.baritone.jar);
  }
  if (
    typeof headlessMerged.baritone.bridgeJar === 'string'
    && headlessMerged.baritone.bridgeJar !== ''
    && !path.isAbsolute(headlessMerged.baritone.bridgeJar)
  ) {
    headlessMerged.baritone.bridgeJar = path.join(root, headlessMerged.baritone.bridgeJar);
  }
  for (const key of ['command', 'jar', 'java', 'mcDir'] as const) {
    const raw = clientCfg[key];
    if (raw && !(key === 'java' && raw === 'java')) {
      headlessMerged[key] = path.resolve(root, typeof raw === 'string' ? raw : toText(raw));
    }
  }
  const headlessmc = headlessMerged;

  const defaults = {
    mode: envString('MC_AGENT_MODE', 'auto'),
    username: envString('MC_AGENT_USERNAME', 'AgentBot'),
    version: envStringOrNull('MC_AGENT_VERSION'),
    auth: envString('MC_AGENT_AUTH', 'offline'),
    keepAliveTimeoutMs: envInt('MC_AGENT_KEEP_ALIVE_TIMEOUT_MS', null),
    ...asRecord(serversCfg['defaults']),
    ...asRecord(defaultOverrides),
  } as unknown as SessionDefaults;

  const probeConfig = {
    timeoutMs: envInt('MC_AGENT_PING_TIMEOUT_MS', 5000),
    loginProbe: envBool('MC_AGENT_LOGIN_PROBE', true),
    probeTimeoutMs: envInt('MC_AGENT_PROBE_TIMEOUT_MS', 15000),
    spawnWaitMs: 8000,
    ...asRecord(probe),
  } as unknown as ProbeConfig;

  const serverNavigation = asRecord(serversCfg['navigation']);
  const navigationOverride = asRecord(navigation);
  const navigationEngine = typeof navigationOverride['engine'] === 'string' ? navigationOverride['engine'] : undefined;
  const serverNavigationEngine = typeof serverNavigation['engine'] === 'string' ? serverNavigation['engine'] : undefined;
  const requestedEngine = pickString(
    NAV_ENGINE,
    process.env['MC_AGENT_NAV_ENGINE'],
    navigationEngine,
    serverNavigationEngine,
  );
  const navigationConfig = {
    ...serverNavigation,
    ...navigationOverride,
    requestedEngine,
    engine: NAV_ENGINE,
    guard: {
      dangerHealth: envInt('MC_AGENT_NAV_DANGER_HEALTH', DANGER_HEALTH),
      drowningOxygen: envInt('MC_AGENT_NAV_DROWNING_OXYGEN', 6),
      stuckMs: envInt('MC_AGENT_NAV_STUCK_MS', 6000),
      maxStuckRecoveries: envInt('MC_AGENT_NAV_MAX_STUCK_RECOVERIES', 3),
      damageWindowMs: envInt('MC_AGENT_NAV_DAMAGE_WINDOW_MS', 5000),
      damageWindowMax: envInt('MC_AGENT_NAV_DAMAGE_WINDOW_MAX', 9),
      ...asRecord(serverNavigation['guard']),
      ...asRecord(navigationOverride['guard']),
    },
    scaffolding: {
      min: envInt('MC_AGENT_NAV_SCAFFOLD_MIN', 8),
      budgetMs: envInt('MC_AGENT_NAV_SCAFFOLD_BUDGET_MS', 2200),
      ...asRecord(serverNavigation['scaffolding']),
      ...asRecord(navigationOverride['scaffolding']),
    },
    pathfinder: {
      thinkTimeoutMs: envInt('MC_AGENT_NAV_THINK_TIMEOUT_MS', 10000),
      tickTimeoutMs: envInt('MC_AGENT_NAV_TICK_TIMEOUT_MS', 50),
      segmentLength: envInt('MC_AGENT_NAV_SEGMENT_LENGTH', 12),
      regionPadding: envInt('MC_AGENT_NAV_REGION_PADDING', 4),
      regionMaxBlocks: envInt('MC_AGENT_NAV_REGION_MAX_BLOCKS', 28000),
      maxExpansions: envInt('MC_AGENT_NAV_MAX_EXPANSIONS', 18000),
      timeBudgetMs: envInt('MC_AGENT_NAV_TIME_BUDGET_MS', 1200),
      ...asRecord(serverNavigation['pathfinder']),
      ...asRecord(navigationOverride['pathfinder']),
    },
  } as unknown as NavigationConfig;

  const serverMemory = asRecord(serversCfg['memory']);
  const memoryOverrideRecord = asRecord(memoryOverrides);
  const memoryConfig = {
    maxExperiences: envInt('MC_AGENT_EXPERIENCE_MAX', 500),
    maxEpisodes: envInt('MC_AGENT_EPISODE_MAX', 2000),
    ...serverMemory,
    ...memoryOverrideRecord,
    embedding: embeddingConfig({
      ...asRecord(serverMemory['embedding']),
      ...asRecord(memoryOverrideRecord['embedding']),
    }),
  } as unknown as MemoryConfig;

  const rawServers = serversCfg['servers'];
  const servers = isRecord(rawServers) ? rawServers : {};
  const rawRegistry = serversCfg['moddedRegistry'];
  const moddedRegistry = isRecord(rawRegistry) ? rawRegistry : {};
  const rawGuides = serversCfg['modGuides'];
  const modGuides = Array.isArray(rawGuides) ? rawGuides : [];
  const httpConfig = {
    host: envString('MC_AGENT_HOST', '127.0.0.1'),
    port: envInt('MC_AGENT_PORT', 8767),
    ...asRecord(http),
  } as unknown as HttpConfig;

  const cfg = {
    root,
    runDir,
    logsDir: path.join(runDir, 'logs'),
    screenshotsDir: path.join(runDir, 'screenshots'),
    stateDir: path.join(runDir, 'state'),
    evidenceDir: path.join(root, 'evidence'),
    serversConfigFile,
    cacheFile: pickString(path.join(runDir, 'state', 'server-cache.json'), process.env['MC_AGENT_CACHE_FILE']),
    cacheTtlMs: envInt('MC_AGENT_CACHE_TTL_MS', 6 * 60 * 60 * 1000),
    http: httpConfig,
    probe: probeConfig,
    defaults,
    navigation: navigationConfig,
    servers,
    moddedRegistry,
    modGuides,
    headlessmc,
    memory: memoryConfig,
    version: '0.1.0',
    ...other,
  } as unknown as SessionConfig;

  for (const dir of [cfg.runDir, cfg.logsDir, cfg.screenshotsDir, cfg.stateDir]) {
    try {
      if (typeof dir === 'string') mkdirSync(dir, { recursive: true });
    } catch {
      // Best-effort directory creation, matching the legacy loader.
    }
  }
  return cfg;
}

/** Per-server config lookup by "host:port" (IPv6 hosts use `[host]:port`). */
export function serverConfigFor(config: unknown, host: unknown, port: unknown): UnknownRecord {
  const servers = asRecord(readProp(config, 'servers'));
  const name = String(host).toLowerCase();
  const numericPort = Number(port) || 25_565;
  const key = formatHostPort(name, numericPort);
  const exact: unknown = servers[key] ?? servers[`${name}:${String(numericPort)}`];
  if (exact) return isRecord(exact) ? exact : {};
  const fallback: unknown = firstTruthy(servers[name], servers[`[${name}]`], servers['*']);
  return isRecord(fallback) ? fallback : {};
}
