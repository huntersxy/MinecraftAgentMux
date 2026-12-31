/**
 * Strict TypeScript HeadlessMC backend.
 *
 * Launches a real Minecraft client (NeoForge/Fabric/Forge) headlessly through
 * the official HeadlessMc MCP server (`headlessmc-mcp`), which installs the
 * HMC-Specifics mod + `hmc-mcp-bridge` into the client profile and exposes
 * `get_state` / `get_screen` / `click` / `set_text` / `press_key` / `chat` /
 * `connect` / `wait_for` / `game_command` / `instance_log` / `stop_instance`.
 *
 * High-level navigation (`goto`/`follow`/`mine`) is owned by
 * `src/modules/navigation` via `SessionBackendAdapter`; this class exposes
 * HeadlessMC lifecycle, client-bridge world reads/actions, and raw HMC tools.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import minecraftDataImport from 'minecraft-data';
import type { LoggerPort } from '../ports/index.ts';
import { AgentError, CODES } from '../shared/errors.ts';
import { describeItem, normalizeItemName, smeltingRecipesFor } from '../modules/knowledge/index.ts';
import { NAV_ENGINE } from '../modules/navigation/index.ts';
import { ClientBridgeClient } from './client-bridge.ts';
import { movement, slotClick, waitDuration } from './controls.ts';
import {
  asRecord,
  clampInt,
  errorMessage,
  isRecord,
  sleep,
  truncate,
  type UnknownRecord,
} from './util.ts';

const minecraftData = minecraftDataImport as unknown as (version: string) => unknown;

const CAPABILITIES = Object.freeze({
  connect: true,
  status: true,
  state: true,
  observe: true,
  screen: true,
  screenshot: false,
  chat: true,
  move: true,
  look: false,
  interact: false,
  click: true,
  setText: true,
  pressKey: true,
  wait: true,
  logs: true,
  rawGameCommand: true,
});


interface HmcBaritoneConfig {
  readonly enabled: boolean;
  readonly install: boolean;
  readonly jar: string | null;
  readonly bridgeJar: string | null;
}

interface HmcConfig {
  readonly homeDir: string;
  readonly mcDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly javaHome: string | null;
  readonly java: string;
  readonly command: string;
  readonly jar: string;
  readonly runtime: string;
  readonly logFile: string;
  readonly profile: string;
  readonly mcVersion: string;
  readonly loader: string;
  readonly headless: boolean;
  readonly offline: boolean;
  readonly jvmArgs: readonly string[];
  readonly launchTimeoutSeconds: number;
  readonly connectTimeoutSeconds: number;
  readonly keepClientOnDisconnect: boolean;
  readonly extraMods: readonly string[];
  readonly baritone: HmcBaritoneConfig;
}

interface BaritoneState {
  enabled: boolean;
  install: boolean;
  jar: string | null;
  bridgeJar: string | null;
  installed: boolean;
  loaded: boolean;
  version: string | null;
  bridgeLoaded: boolean;
  warmupReady: boolean;
  warmupStatus: string | null;
  changes: unknown[];
  lastError: string | null;
}

interface InstanceLineInfo {
  readonly id: string;
  readonly running: boolean;
  readonly controllable: boolean;
  readonly pid: number | null;
  readonly profile: string | null;
  readonly raw: string;
  readonly reused?: boolean;
  readonly menu?: UnknownRecord;
}

interface LaunchInfo {
  readonly at: string;
  readonly durationMs: number;
  readonly instance: string;
  readonly pid: number | null;
  readonly profile: string;
  readonly mods: readonly { readonly path: string; readonly copied: boolean }[];
  menu?: UnknownRecord;
}

interface HomePaths {
  readonly home: string;
  readonly xdgConfig: string;
  readonly xdgData: string;
  readonly xdgState: string;
  readonly xdgCache: string;
  readonly localAppData: string;
  readonly appData: string;
  readonly tmp: string;
  readonly mcDir: string;
}

interface RenderTextResult {
  readonly raw: string;
  readonly lines: readonly { readonly x: number; readonly y: number; readonly text: string }[];
  readonly capturedMs: number;
  readonly error?: string;
}

export interface HeadlessMcBackendOptions {
  readonly config: unknown;
  readonly logger: LoggerPort;
  readonly decision?: unknown;
  readonly serverConfig?: UnknownRecord;
  readonly clientMods?: readonly string[];
}

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function readStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readStringArray(value: unknown): string[] {
  if (typeof value === 'string') return value.trim().split(/\s+/).filter((entry) => entry.length > 0);
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function readStringMap(value: unknown): Record<string, string> {
  const rec = asRecord(value);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function readNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function readHmcConfig(config: unknown): HmcConfig {
  const rootRec = asRecord(config);
  const root = readString(rootRec['root'], process.cwd());
  const hmc = asRecord(rootRec['headlessmc']);
  const homeDir = readString(hmc['homeDir'], path.join(root, '.hmc-home'));
  const bar = asRecord(hmc['baritone']);
  return {
    homeDir,
    mcDir: readString(hmc['mcDir'], path.join(homeDir, 'mc')),
    env: readStringMap(hmc['env']),
    javaHome: readStringOrNull(hmc['javaHome']),
    java: readString(hmc['java'], 'java'),
    command: readString(hmc['command']),
    jar: readString(hmc['jar']),
    runtime: readString(hmc['runtime'], 'auto'),
    logFile: readString(hmc['logFile'], path.join(homeDir, 'logs', 'headlessmc-mcp.log')),
    profile: readString(hmc['profile'], 'mc-agent'),
    mcVersion: readString(hmc['mcVersion'], '1.21.1'),
    loader: readString(hmc['loader'], 'neoforge'),
    headless: hmc['headless'] !== false,
    offline: hmc['offline'] !== false,
    jvmArgs: readStringArray(hmc['jvmArgs']),
    launchTimeoutSeconds: readNumber(hmc['launchTimeoutSeconds'], 180),
    connectTimeoutSeconds: readNumber(hmc['connectTimeoutSeconds'], 90),
    keepClientOnDisconnect: hmc['keepClientOnDisconnect'] === true,
    extraMods: readStringArray(hmc['extraMods']),
    baritone: {
      enabled: bar['enabled'] !== false,
      install: bar['install'] !== false,
      jar: readStringOrNull(bar['jar']),
      bridgeJar: readStringOrNull(bar['bridgeJar']),
    },
  };
}

function extractJson(text: unknown): UnknownRecord | unknown[] | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) || Array.isArray(parsed)) return parsed;
  } catch {
    /* search below */
  }
  for (let start = 0; start < trimmed.length; start++) {
    const ch = trimmed[start];
    if (ch !== '{' && ch !== '[') continue;
    const open = ch;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < trimmed.length; i++) {
      const c = trimmed[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') {
        inStr = true;
        continue;
      }
      if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          try {
            const parsed: unknown = JSON.parse(trimmed.slice(start, i + 1));
            if (isRecord(parsed) || Array.isArray(parsed)) return parsed;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

function extractJsonRecord(text: unknown): UnknownRecord | null {
  const parsed = extractJson(text);
  return isRecord(parsed) ? parsed : null;
}

function parsePosition(pos: unknown): unknown {
  if (pos === null || pos === undefined) return null;
  if (typeof pos === 'string') return pos;
  if (Array.isArray(pos)) {
    const x: unknown = pos[0];
    const y: unknown = pos[1];
    const z: unknown = pos[2];
    if (typeof x === 'number' && typeof y === 'number' && typeof z === 'number') {
      return {
        x: Math.round(x * 1000) / 1000,
        y: Math.round(y * 1000) / 1000,
        z: Math.round(z * 1000) / 1000,
      };
    }
    return pos;
  }
  if (isRecord(pos)) {
    const x = pos['x'];
    const y = pos['y'];
    const z = pos['z'];
    if (typeof x === 'number' && typeof y === 'number' && typeof z === 'number') {
      const out: { x: number; y: number; z: number; yaw?: number; pitch?: number } = {
        x: Math.round(x * 1000) / 1000,
        y: Math.round(y * 1000) / 1000,
        z: Math.round(z * 1000) / 1000,
      };
      if (typeof pos['yaw'] === 'number') out.yaw = pos['yaw'];
      if (typeof pos['pitch'] === 'number') out.pitch = pos['pitch'];
      return out;
    }
  }
  return pos;
}

function shellQuote(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

interface KeptHeadlessClient {
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly instance: string;
  readonly gamePid: number | null;
  readonly launchInfo: LaunchInfo | null;
}

const keptHeadlessClients = new Map<string, KeptHeadlessClient>();

export class HeadlessMcBackend extends EventEmitter {
  readonly name = 'headlessmc';
  readonly config: UnknownRecord;
  readonly hmc: HmcConfig;
  readonly logger: LoggerPort;
  decision: unknown;
  serverConfig: UnknownRecord;
  profile: string;
  baseExtraMods: string[];
  extraMods: string[];
  client: Client | null = null;
  transport: StdioClientTransport | null = null;
  instance: string | null = null;
  gamePid: number | null = null;
  connected = false;
  inWorld = false;
  host: string | null = null;
  port: number | null = null;
  connectedAt: string | null = null;
  readonly stderrTail: string[] = [];
  lastState: UnknownRecord | null = null;
  lastError: string | null = null;
  launchInfo: LaunchInfo | null = null;
  readonly baritone: BaritoneState;
  readonly bridge: ClientBridgeClient;
  registryOptions: UnknownRecord | undefined;

  constructor({ config, logger, decision = null, serverConfig = {}, clientMods = [] }: HeadlessMcBackendOptions) {
    super();
    this.config = asRecord(config);
    this.hmc = readHmcConfig(config);
    this.logger = logger;
    this.decision = decision;
    this.serverConfig = asRecord(serverConfig);
    this.profile = readString(this.serverConfig['headlessmcProfile'], this.hmc.profile);
    this.baseExtraMods = [...this.hmc.extraMods, ...readStringArray(this.serverConfig['clientMods'])];
    this.extraMods = [...this.baseExtraMods, ...clientMods];
    this.baritone = {
      enabled: this.hmc.baritone.enabled,
      install: this.hmc.baritone.install,
      jar: this.hmc.baritone.jar,
      bridgeJar: this.hmc.baritone.bridgeJar,
      installed: false,
      loaded: false,
      version: null,
      bridgeLoaded: false,
      warmupReady: false,
      warmupStatus: null,
      changes: [],
      lastError: null,
    };
    this.bridge = new ClientBridgeClient({ profileDir: this._profileDir(), logger: this.logger });
  }

  private _bridgeCapable(): boolean {
    if (this.bridge.available) return true;
    if (this.instance !== null || this.connected) return this.baritone.bridgeLoaded;
    if (this.baritone.bridgeJar && existsSync(this.baritone.bridgeJar)) return true;
    try {
      return readdirSync(path.join(this._profileDir(), 'mods')).some((f): boolean =>
        /mcagent_(?:client|baritone)_bridge.*\.jar$/i.test(f),
      );
    } catch {
      return false;
    }
  }

  capabilities(): UnknownRecord {
    const br = this._bridgeCapable();
    const nav = br;
    const mine = br;
    const legacyBaritone = this._baritoneCapable();
    return {
      ...CAPABILITIES,
      look: br,
      interact: br,
      inventory: br,
      container: br,
      findBlocks: br,
      recipes: br,
      craft: br,
      goto: nav,
      mine,
      follow: nav,
      stop: true,
      path: true,
      navConfig: nav,
      navAction: nav,
      customNavigator: nav,
      navigationEngine: NAV_ENGINE,
      baritone: legacyBaritone,
      clientBridge: br,
    };
  }

  private _baritoneModJar(): string | null {
    try {
      const modsDir = path.join(this._profileDir(), 'mods');
      if (!existsSync(modsDir)) return null;
      const found = readdirSync(modsDir).filter((f): boolean => /^baritone-.*\.jar$/i.test(f));
      const first = found[0];
      return first ? path.join(modsDir, first) : null;
    } catch {
      return null;
    }
  }

  private _baritoneCapable(): boolean {
    if (!this.baritone.enabled) return false;
    if (this.instance !== null || this.connected) return this.baritone.loaded;
    if (this.baritone.install && this.baritone.jar && existsSync(this.baritone.jar)) return true;
    return this._baritoneModJar() !== null;
  }

  describe(): UnknownRecord {
    return {
      ...this._describeBase(),
      baritone: {
        enabled: this.baritone.enabled,
        jar: this.baritone.jar,
        jarExists: Boolean(this.baritone.jar && existsSync(this.baritone.jar)),
        bridgeJar: this.baritone.bridgeJar,
        bridgeJarExists: Boolean(this.baritone.bridgeJar && existsSync(this.baritone.bridgeJar)),
        installedInProfile: this._baritoneModJar() !== null,
        loaded: this.baritone.loaded,
        version: this.baritone.version,
        bridgeLoaded: this.baritone.bridgeLoaded,
        warmupReady: this.baritone.warmupReady,
        bridgeApi: {
          available: this.bridge.available,
          port: this.bridge.port,
          version: this.bridge.version,
        },
      },
    };
  }

  private _describeBase(): UnknownRecord {
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      adapter: null,
      instance: this.instance,
      pid: this.gamePid,
      profile: this.profile,
      connected: this.connected,
      inWorld: this.inWorld,
      host: this.host,
      port: this.port,
      connectedAt: this.connectedAt,
      launch: this.launchInfo,
      navigation: { engine: NAV_ENGINE },
      lastError: this.lastError,
    };
  }

  /* ------------------------------ layout & spawn ------------------------- */

  private _homePaths(): HomePaths {
    const h = this.hmc;
    const env = h.env;
    return {
      home: h.homeDir,
      xdgConfig: env['XDG_CONFIG_HOME'] ?? path.join(h.homeDir, 'xdg-config'),
      xdgData: env['XDG_DATA_HOME'] ?? path.join(h.homeDir, 'xdg-data'),
      xdgState: env['XDG_STATE_HOME'] ?? path.join(h.homeDir, 'xdg-state'),
      xdgCache: env['XDG_CACHE_HOME'] ?? path.join(h.homeDir, 'xdg-cache'),
      localAppData: env['LOCALAPPDATA'] ?? path.join(h.homeDir, 'localappdata'),
      appData: env['APPDATA'] ?? path.join(h.homeDir, 'appdata'),
      tmp: env['TMP'] ?? path.join(h.homeDir, 'tmp'),
      mcDir: h.mcDir,
    };
  }

  private _ensureLayout(): HomePaths {
    const p = this._homePaths();
    for (const d of [
      p.home,
      p.xdgConfig,
      p.xdgData,
      p.xdgState,
      p.xdgCache,
      p.localAppData,
      p.appData,
      p.tmp,
      p.mcDir,
      path.join(p.mcDir, '.minecraft'),
      path.join(p.localAppData, 'state'),
    ]) {
      mkdirSync(d, { recursive: true });
    }
    const cfgDir = path.join(p.xdgConfig, 'headlessmc');
    mkdirSync(cfgDir, { recursive: true });
    const cfgFile = path.join(cfgDir, 'config.properties');
    const wanted: [string, string][] = [
      ['hmc.files.mc', p.mcDir.replace(/\\/g, '/')],
      ['hmc.java.download', 'false'],
      ...(this.hmc.javaHome ? [['hmc.java.versions', this.hmc.javaHome.replace(/\\/g, '/')] as [string, string]] : []),
    ];
    let lines: string[] = [];
    try {
      if (existsSync(cfgFile)) lines = readFileSync(cfgFile, 'utf8').split(/\r?\n/);
    } catch {
      lines = [];
    }
    const keys = new Set(
      lines
        .filter((l): boolean => !l.trim().startsWith('#'))
        .map((l): string => (l.split('=')[0] ?? '').trim()),
    );
    let changed = false;
    for (const [k, v] of wanted) {
      if (!keys.has(k)) {
        lines.push(`${k}=${v}`);
        changed = true;
      }
    }
    if (changed || !existsSync(cfgFile)) {
      try {
        writeFileSync(cfgFile, `${lines.join('\n').replace(/\n+$/, '')}\n`);
      } catch (e: unknown) {
        this.logger.warn('cannot write HeadlessMC config.properties', { error: errorMessage(e) });
      }
    }
    return p;
  }

  private _profileDir(): string {
    const p = this._homePaths();
    return path.join(p.xdgData, 'headlessmc', 'client', this.profile.toLowerCase());
  }

  private _prepareExtraMods(): { readonly path: string; readonly copied: boolean }[] {
    const modsDir = path.join(this._profileDir(), 'mods');
    mkdirSync(modsDir, { recursive: true });
    if (!this.baritone.enabled || !this.baritone.install) {
      for (const file of readdirSync(modsDir)) {
        if (!/^baritone-.*\.jar$/i.test(file)) continue;
        try {
          rmSync(path.join(modsDir, file), { force: true });
          this.logger.info('removed legacy Baritone client jar from profile', { file });
        } catch (error: unknown) {
          this.logger.warn('could not remove legacy Baritone client jar', { file, error: errorMessage(error) });
        }
      }
    }
    const specs: string[] = [...this.extraMods];
    if (this.baritone.enabled && this.baritone.install && this.baritone.jar && existsSync(this.baritone.jar)) {
      specs.push(this.baritone.jar);
    }
    if (this.baritone.bridgeJar && existsSync(this.baritone.bridgeJar)) {
      specs.push(this.baritone.bridgeJar);
    }
    const rootDir = readString(this.config['root'], process.cwd());
    const copied: { readonly path: string; readonly copied: boolean }[] = [];
    for (const src of new Set(specs.map((spec): string => path.resolve(rootDir, spec)))) {
      if (!existsSync(src)) {
        this.logger.warn(`extra client mod not found: ${src}`);
        continue;
      }
      const dest = path.join(modsDir, path.basename(src));
      const already = existsSync(dest)
        && statSync(dest).size === statSync(src).size
        && (statSync(dest).mtimeMs >= statSync(src).mtimeMs || readFileSync(dest).equals(readFileSync(src)));
      if (!already) {
        try {
          copyFileSync(src, dest);
        } catch (e: unknown) {
          this.logger.warn(`cannot copy client mod ${src} -> ${dest}: ${errorMessage(e)}`);
          continue;
        }
      }
      copied.push({ path: dest, copied: !already });
    }
    if (copied.length > 0) {
      this.logger.info(`prepared ${copied.length} client mod(s) for profile ${this.profile}`, { copied });
    }
    return copied;
  }

  private _writeHeadlessOptions(): void {
    const dir = this._profileDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'options.txt');
    const defaults: Record<string, string> = {
      pauseOnLostFocus: 'false',
      onboardAccessibility: 'false',
      narrator: '0',
      renderDistance: '4',
      simulationDistance: '4',
      maxFps: '60',
      enableVsync: 'false',
      graphicsMode: '0',
      particles: '2',
      entityShadows: 'false',
      fullscreen: 'false',
      skipMultiplayerWarning: 'true',
      autoJump: 'false',
      tutorialStep: 'none',
    };
    let lines: string[] = [];
    try {
      if (existsSync(file)) lines = readFileSync(file, 'utf8').split(/\r?\n/);
    } catch {
      lines = [];
    }
    const present = new Map<string, number>();
    lines.forEach((l, i): void => {
      const idx = l.indexOf(':');
      if (idx > 0) present.set(l.slice(0, idx), i);
    });
    let changed = !existsSync(file);
    for (const [k, v] of Object.entries(defaults)) {
      const existingIdx = present.get(k);
      if (existingIdx !== undefined) {
        if ((k === 'onboardAccessibility' || k === 'pauseOnLostFocus') && lines[existingIdx] !== `${k}:${v}`) {
          lines[existingIdx] = `${k}:${v}`;
          changed = true;
        }
      } else {
        lines.push(`${k}:${v}`);
        changed = true;
      }
    }
    if (changed) {
      try {
        writeFileSync(file, `${lines.join('\n')}\n`);
      } catch (e: unknown) {
        this.logger.warn('cannot write HeadlessMC options.txt', { error: errorMessage(e) });
      }
    }
  }

  private async _screenRaw(): Promise<UnknownRecord> {
    const { text, json } = await this._jsonTool('get_screen', { instance: this.instance }, { timeoutMs: 15000 });
    if (json) return json;
    return { screen: null, elements: [], rawText: text };
  }

  private async _waitForMenu(timeoutMs = 60000): Promise<UnknownRecord> {
    const deadline = Date.now() + timeoutMs;
    let last: UnknownRecord | null = null;
    let clicks = 0;
    while (Date.now() < deadline) {
      let scr: UnknownRecord;
      try {
        scr = await this._screenRaw();
      } catch {
        await sleep(500);
        continue;
      }
      last = scr;
      const rawScreen = scr['screen'];
      const name = typeof rawScreen === 'string' ? rawScreen : '';
      if (!name) return { ready: true, screen: null, note: 'no screen (in a world)' };
      const rawElements = Array.isArray(scr['elements']) ? scr['elements'].filter(isRecord) : [];
      if (
        /TitleScreen|MainMenu/i.test(name)
        || rawElements.some((e): boolean => /singleplayer|multiplayer|单人|多人/i.test(readString(e['text'])))
      ) {
        return { ready: true, screen: name, clicks };
      }
      if (/Accessibility|Onboarding|Welcome|Intro|Language/i.test(name)) {
        const elements = rawElements.filter(
          (e): boolean =>
            e['enabled'] !== false
            && (e['kind'] === 'button' || e['type'] === 'Button' || e['type'] === 'TextAndIcon'),
        );
        const cont = elements.find((e): boolean =>
          /continue|继续|done|完成|ok|yes|accept/i.test(readString(e['text'])),
        ) ?? elements[elements.length - 1];
        if (cont && clicks < 8) {
          this.logger.info(
            `dismissing ${name} via button ${String(cont['id'])} ("${readString(cont['text']).slice(0, 40)}")`,
          );
          try {
            await this._tool('click', { instance: this.instance, elementId: cont['id'], button: 0 }, { timeoutMs: 15000 });
            clicks++;
          } catch (e: unknown) {
            this.logger.warn('onboarding click failed', { error: errorMessage(e) });
          }
          await sleep(700);
          continue;
        }
      }
      await sleep(600);
    }
    return { ready: false, screen: last?.['screen'] ?? null, clicks, note: `menu wait timed out after ${timeoutMs}ms` };
  }

  private _spawnSpec(): { readonly command: string; readonly args: readonly string[]; readonly kind: 'exe' | 'jar' } {
    const h = this.hmc;
    const p = this._homePaths();
    const useExe = h.runtime === 'exe' || (h.runtime !== 'jar' && h.command.length > 0 && existsSync(h.command));
    if (useExe && existsSync(h.command)) {
      return { command: h.command, args: [], kind: 'exe' };
    }
    if (h.jar.length > 0 && existsSync(h.jar)) {
      const args = [`-Dhmc.files.mc=${p.mcDir}`, '-Dhmc.java.download=false'];
      if (h.javaHome) args.push(`-Dhmc.java.versions=${h.javaHome.replace(/\\/g, '/')}`);
      args.push('-jar', h.jar);
      return { command: h.java, args, kind: 'jar' };
    }
    throw new AgentError(
      CODES.HEADLESSMC_UNAVAILABLE,
      'HeadlessMC MCP binary is not available. Download headlessmc-mcp-windows-x64.exe (or headlessmc-mcp.jar + Java 25) from https://github.com/headlesshq/headlessmc-mcp/releases into cache/headlessmc-mcp/, or set MC_AGENT_HMC_BIN.',
      { expectedExe: h.command, expectedJar: h.jar, runtime: h.runtime },
    );
  }

  private async _ensureClient(): Promise<Client> {
    if (this.client) return this.client;
    this._ensureLayout();
    const spec = this._spawnSpec();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') env[k] = v;
    }
    for (const [k, v] of Object.entries(this.hmc.env)) {
      env[k] = v;
    }
    const logFile = this.hmc.logFile;
    mkdirSync(path.dirname(logFile), { recursive: true });
    const appendLog = (line: string): void => {
      try {
        appendFileSync(logFile, line);
      } catch {
        /* ignore */
      }
    };
    this.logger.info(`starting headlessmc-mcp (${spec.kind}): ${spec.command} ${spec.args.join(' ')}`);
    const rootDir = readString(this.config['root'], process.cwd());
    const transport = new StdioClientTransport({
      command: spec.command,
      args: [...spec.args],
      env,
      cwd: rootDir,
      stderr: 'pipe',
    });
    const stderrStream = transport.stderr;
    if (stderrStream && typeof stderrStream.on === 'function') {
      stderrStream.on('data', (chunk: unknown): void => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        appendLog(text);
        for (const l of text.split(/\r?\n/)) {
          if (!l.trim()) continue;
          this.stderrTail.push(l);
          if (this.stderrTail.length > 80) this.stderrTail.shift();
        }
      });
    }
    const client = new Client({
      name: 'minecraft-agent-mux',
      version: readString(this.config['version'], '0.1.0'),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, rej): void => {
          timer = setTimeout((): void => {
            rej(new Error('headlessmc-mcp initialize timed out after 30s'));
          }, 30000);
        }),
      ]);
    } catch (e: unknown) {
      try {
        await client.close();
      } catch {
        /* ignore */
      }
      throw new AgentError(CODES.HEADLESSMC_UNAVAILABLE, `Failed to start headlessmc-mcp: ${errorMessage(e)}`, {
        command: spec.command,
        args: spec.args,
        stderrTail: this.stderrTail.slice(-20),
        logFile,
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    this.client = client;
    this.transport = transport;
    this.logger.info('headlessmc-mcp connected', { serverVersion: client.getServerVersion() });
    return client;
  }

  /* ------------------------------- tool calls ----------------------------- */

  private async _toolRaw(
    name: string,
    args: UnknownRecord = {},
    timeoutMs = 60000,
  ): Promise<{ readonly isError: boolean; readonly text: string; readonly result: unknown }> {
    const client = await this._ensureClient();
    let result: unknown;
    try {
      result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
    } catch (e: unknown) {
      throw new AgentError(CODES.BACKEND_ERROR, `headlessmc-mcp tool ${name} failed: ${errorMessage(e)}`, {
        tool: name,
        args,
        timeoutMs,
      });
    }
    const rec = asRecord(result);
    const content = Array.isArray(rec['content']) ? rec['content'] : [];
    const text = content
      .filter((c): c is UnknownRecord => isRecord(c) && c['type'] === 'text')
      .map((c): string => (typeof c['text'] === 'string' ? c['text'] : ''))
      .join('\n');
    return { isError: rec['isError'] === true, text, result };
  }

  private async _tool(
    name: string,
    args: UnknownRecord = {},
    opts: { readonly timeoutMs?: number } = {},
  ): Promise<string> {
    const timeoutMs = opts.timeoutMs ?? 60000;
    const out = await this._toolRaw(name, args, timeoutMs);
    if (out.isError) {
      throw new AgentError(
        CODES.BACKEND_ERROR,
        truncate(out.text || `headlessmc-mcp tool ${name} returned an error`, 1200),
        { tool: name, args, hmcText: truncate(out.text, 4000) },
      );
    }
    return out.text;
  }

  private async _jsonTool(
    name: string,
    args: UnknownRecord,
    opts: { readonly timeoutMs?: number } = {},
  ): Promise<{ readonly text: string; readonly json: UnknownRecord | null }> {
    const text = await this._tool(name, args, opts);
    return { text, json: extractJsonRecord(text) };
  }

  private _parseInstanceLine(desc: string): InstanceLineInfo | null {
    const idMatch = /^instance (\S+):/.exec(desc);
    const id = idMatch?.[1];
    if (!id) return null;
    const pidMatch = /\bpid (\d+)/.exec(desc);
    const profileMatch = /\bprofile ([A-Za-z0-9._-]+)/.exec(desc);
    return {
      id,
      running: /\brunning\b/.test(desc),
      controllable: /\bcontrollable\b/.test(desc),
      pid: pidMatch?.[1] ? Number(pidMatch[1]) : null,
      profile: profileMatch?.[1] ?? null,
      raw: desc,
    };
  }

  private async _listInstances(): Promise<InstanceLineInfo[]> {
    const text = await this._tool('list_instances', {}, { timeoutMs: 15000 });
    const out: InstanceLineInfo[] = [];
    for (const line of text.split(/\r?\n/)) {
      const p = this._parseInstanceLine(line.trim());
      if (p) out.push(p);
    }
    return out;
  }

  private async _ensureInstance(): Promise<InstanceLineInfo> {
    if (
      (this.hmc.command.length === 0 || !existsSync(this.hmc.command))
      && (this.hmc.jar.length === 0 || !existsSync(this.hmc.jar))
    ) {
      throw new AgentError(
        CODES.HEADLESSMC_UNAVAILABLE,
        'HeadlessMC MCP binary is missing; see docs/headlessmc.md for download instructions.',
        { expectedExe: this.hmc.command, expectedJar: this.hmc.jar },
      );
    }
    await this._ensureClient();
    const existing = await this._listInstances();
    const mine = existing.find(
      (i): boolean =>
        i.running
        && i.controllable
        && i.profile?.toLowerCase() === this.profile.toLowerCase(),
    );
    if (mine) {
      this.instance = mine.id;
      this.gamePid = mine.pid;
      this.logger.info(`reusing running HeadlessMC instance ${mine.id} (pid ${mine.pid ?? 'unknown'})`);
      await this._waitForMenu(20000).catch((): undefined => undefined);
      return { ...mine, reused: true };
    }
    const mods = this._prepareExtraMods();
    this._writeHeadlessOptions();
    const t0 = Date.now();
    this.logger.info(
      `launching HeadlessMC client ${this.hmc.loader} ${this.hmc.mcVersion} (profile ${this.profile}, headless=${this.hmc.headless}, offline=${this.hmc.offline})`,
    );
    const serverJvmArgs = readStringArray(this.serverConfig['jvmArgs']);
    const text = await this._tool(
      'launch_client',
      {
        version: this.hmc.mcVersion,
        loader: this.hmc.loader,
        profile: this.profile,
        headless: this.hmc.headless,
        offline: this.hmc.offline,
        jvmArgs: serverJvmArgs.length > 0 ? serverJvmArgs : [...this.hmc.jvmArgs],
        timeoutSeconds: this.hmc.launchTimeoutSeconds,
      },
      { timeoutMs: (this.hmc.launchTimeoutSeconds + 30) * 1000 },
    );
    const m = /instance (\S+):/.exec(text);
    const pidM = /\bpid (\d+)/.exec(text);
    const launchMs = Date.now() - t0;
    this.logger.info(`HeadlessMC launch_client finished in ${launchMs}ms`, {
      instance: m?.[1] ?? null,
      pid: pidM?.[1] ?? null,
    });
    const instId = m?.[1];
    if (!instId) {
      throw new AgentError(
        CODES.HEADLESSMC_LAUNCH_FAILED,
        truncate(`launch_client did not report an instance: ${text}`, 1200),
        { hmcOutput: truncate(text, 8000), launchMs },
      );
    }
    this.instance = instId;
    this.gamePid = pidM?.[1] ? Number(pidM[1]) : null;
    this.launchInfo = {
      at: new Date().toISOString(),
      durationMs: launchMs,
      instance: this.instance,
      pid: this.gamePid,
      profile: this.profile,
      mods,
    };
    const menu = await this._waitForMenu(60000).catch(
      (e: unknown): UnknownRecord => ({ ready: false, error: errorMessage(e) }),
    );
    this.launchInfo.menu = menu;
    this.logger.info('HeadlessMC client menu check', menu);
    return {
      id: this.instance,
      pid: this.gamePid,
      running: true,
      controllable: true,
      profile: this.profile,
      raw: text,
      menu,
    };
  }

  /* ------------------------------- lifecycle ------------------------------ */

  private _keptClientKey(): string {
    return path.resolve(this._profileDir()).toLowerCase();
  }

  private async _restoreKeptClient(): Promise<boolean> {
    if (this.client !== null) return true;
    const key = this._keptClientKey();
    const kept = keptHeadlessClients.get(key);
    if (kept === undefined) return false;
    keptHeadlessClients.delete(key);
    if (kept.gamePid !== null) {
      try {
        process.kill(kept.gamePid, 0);
      } catch {
        await kept.client.close().catch((): undefined => undefined);
        await kept.transport.close().catch((): undefined => undefined);
        return false;
      }
    }
    this.client = kept.client;
    this.transport = kept.transport;
    this.instance = kept.instance;
    this.gamePid = kept.gamePid;
    this.launchInfo = kept.launchInfo;
    return true;
  }

  prepareRejoin(decision: unknown, serverConfig: UnknownRecord): void {
    this.decision = decision;
    this.serverConfig = asRecord(serverConfig);
    this.baseExtraMods = [...this.hmc.extraMods, ...readStringArray(this.serverConfig['clientMods'])];
    this.extraMods = [...this.baseExtraMods];
    this.lastError = null;
    this.connectedAt = null;
    this.bridge.reset();
  }

  async connect(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const host = readString(args['host']);
    const port = readNumber(args['port'], 25565);
    const clientMods = readStringArray(args['clientMods']);
    const timeoutMs = typeof args['timeoutMs'] === 'number' && Number.isFinite(args['timeoutMs'])
      ? args['timeoutMs']
      : undefined;

    this.host = host;
    this.port = port;
    this.extraMods = clientMods.length > 0
      ? [...new Set([...this.baseExtraMods, ...clientMods])]
      : [...this.baseExtraMods];

    const t0 = Date.now();
    await this._restoreKeptClient();
    const inst = await this._ensureInstance();
    this.bridge.reset();
    this.bridge.expectedPid = this.gamePid;
    try {
      const st = await this.state();
      if (st['inWorld'] === true) {
        this.logger.info('HeadlessMC client is already in a world; disconnecting before joining the new server');
        await this._tool('disconnect', { instance: inst.id }, { timeoutMs: 20000 }).catch((): undefined => undefined);
        await sleep(1500);
      }
    } catch {
      /* ignore */
    }
    await this._tool('connect', { instance: inst.id, host, port }, { timeoutMs: 30000 });
    const connectTimeout = timeoutMs !== undefined ? Math.ceil(timeoutMs / 1000) : this.hmc.connectTimeoutSeconds;
    try {
      const r = await this._tool(
        'wait_for',
        { instance: inst.id, condition: 'in_world', timeoutSeconds: connectTimeout },
        { timeoutMs: (connectTimeout + 20) * 1000 },
      );
      this.logger.info(`HeadlessMC client joined ${host}:${port} in ${Date.now() - t0}ms`, {
        result: truncate(r, 200),
      });
    } catch (e: unknown) {
      const logs = await this._tool('instance_log', { instance: inst.id, lines: 80 }, { timeoutMs: 15000 }).catch(
        (): string => '',
      );
      const stateText = await this._tool('get_state', { instance: inst.id }, { timeoutMs: 10000 }).catch(
        (): string => '',
      );
      this.lastError = errorMessage(e);
      throw new AgentError(
        CODES.CONNECT_FAILED,
        `Real HeadlessMC client (instance ${inst.id}) failed to join ${host}:${port}: ${truncate(this.lastError, 500)}`,
        {
          stage: 'join',
          instance: inst.id,
          pid: this.gamePid,
          hmcState: truncate(stateText, 2000),
          instanceLogTail: truncate(logs, 4000),
        },
      );
    }
    this.connected = true;
    this.inWorld = true;
    this.connectedAt = new Date().toISOString();
    const loadDeadline = Date.now() + 25000;
    let loaded = false;
    while (Date.now() < loadDeadline) {
      try {
        const raw = await this._rawState();
        if (raw['inWorld'] === true && !raw['screen']) {
          loaded = true;
          break;
        }
      } catch {
        /* retry */
      }
      await sleep(400);
    }
    this.logger.info(
      `HeadlessMC world load wait: ${loaded ? 'world visible (screen=null)' : 'timeout (still on loading screen)'}`,
    );
    const respawn = await this._respawnIfDead();
    const baritone = await this._detectBaritone(inst.id);
    const bridge = await this.bridge.discover({ expectedPid: this.gamePid }).catch(
      (e: unknown): { readonly available: false; readonly reason: string } => ({
        available: false,
        reason: errorMessage(e),
      }),
    );
    if (bridge.available) {
      this.baritone.bridgeLoaded = true;
      this.logger.info(`Client bridge API connected on 127.0.0.1:${bridge.port} (v${bridge.version})`);
    }
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      instance: inst.id,
      pid: this.gamePid,
      profile: this.profile,
      host,
      port,
      connectDurationMs: Date.now() - t0,
      worldLoaded: loaded,
      reusedClient: inst.reused === true,
      respawn,
      baritone,
      clientBridge: bridge,
      launch: this.launchInfo,
      state: await this.state().catch((): null => null),
    };
  }

  private async _respawnIfDead(timeoutMs = 15000): Promise<UnknownRecord> {
    const deadline = Date.now() + timeoutMs;
    const actions: UnknownRecord[] = [];
    let last: UnknownRecord | null = null;
    while (Date.now() < deadline) {
      let raw: UnknownRecord;
      try {
        raw = await this._rawState();
      } catch {
        await sleep(400);
        continue;
      }
      last = raw;
      const screenName = readString(raw['screen']);
      const dead = raw['dead'] === true || /Death/i.test(screenName);
      if (!dead) {
        if (raw['inWorld'] === true && !raw['screen']) {
          if (actions.length > 0) this.logger.info('HeadlessMC client respawned', { actions });
          return { respawned: actions.length > 0, actions };
        }
        await sleep(400);
        continue;
      }
      let action: UnknownRecord;
      try {
        const out = await this._tool(
          'game_command',
          { instance: this.instance, command: 'respawn now', timeoutSeconds: 8 },
          { timeoutMs: 12000 },
        );
        action = { kind: 'respawn now', output: truncate(out, 200) };
      } catch (e: unknown) {
        action = { kind: 'respawn now', error: truncate(errorMessage(e), 200) };
      }
      actions.push(action);
      await sleep(1200);
      if (actions.length >= 2) {
        try {
          const scr = await this._screenRaw();
          const elements = Array.isArray(scr['elements']) ? scr['elements'].filter(isRecord) : [];
          const el = elements.find(
            (x): boolean =>
              x['enabled'] !== false
              && /respawn|重生/i.test(readString(x['text'], readString(x['message']))),
          );
          if (el) {
            await this._tool('click', { instance: this.instance, elementId: el['id'], button: 0 }, { timeoutMs: 12000 }).catch(
              (): undefined => undefined,
            );
            actions.push({ kind: 'click respawn', elementId: el['id'] });
            await sleep(1200);
          }
        } catch {
          /* retry loop */
        }
      }
    }
    this.logger.warn('HeadlessMC client still dead after respawn attempts', { actions });
    return { respawned: false, actions, dead: last?.['dead'] === true, screen: last?.['screen'] ?? null };
  }

  private async _detectBaritone(instance: string | null = this.instance): Promise<UnknownRecord> {
    const jar = this._baritoneModJar();
    this.baritone.installed = jar !== null;
    this.baritone.jar = jar ?? this.baritone.jar;
    this.baritone.loaded = false;
    this.baritone.version = null;
    this.baritone.bridgeLoaded = false;
    this.baritone.warmupReady = false;
    this.baritone.warmupStatus = null;
    this.baritone.lastError = null;
    try {
      const log = await this._tool('instance_log', { instance, lines: 500 }, { timeoutMs: 15000 });
      const modLine = /Baritone\s+([0-9][0-9A-Za-z._+-]*)\s+\(baritoe\)/.exec(log);
      const boot = /Loading Baritone|\[Baritone\]|BaritoneMixinConnector|baritone\/Baritone/i.test(log);
      if (modLine || boot) {
        this.baritone.loaded = true;
        this.baritone.version = modLine?.[1] ?? 'unknown';
      } else {
        this.baritone.lastError = 'Baritone mod was not found in the client startup log (missing/incompatible jar?)';
      }
      this.baritone.bridgeLoaded = /mc-agent Baritone bridge v|mc-agent client bridge|mc-agent-(?:client|baritone)-bridge|mcagent_(?:client|baritone)_bridge/i.test(
        log,
      );
      if (/warm-up READY|warm-up skipped|warm-up failed|server level stub initialised/i.test(log)) {
        this.baritone.warmupReady = /warm-up READY|server level stub initialised/i.test(log);
        this.baritone.warmupStatus = this.baritone.warmupReady
          ? 'ready'
          : /warm-up skipped/i.test(log)
            ? 'baritone-absent'
            : 'failed';
      }
    } catch (e: unknown) {
      this.baritone.lastError = errorMessage(e);
    }
    const summary: UnknownRecord = {
      loaded: this.baritone.loaded,
      version: this.baritone.version,
      jar: this.baritone.jar,
      bridgeLoaded: this.baritone.bridgeLoaded,
      warmupReady: this.baritone.warmupReady,
      error: this.baritone.lastError,
    };
    this.logger.info('Baritone detection', summary);
    return summary;
  }

  /* ------------------------------ observation ----------------------------- */

  private async _rawState(): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client has not been launched/connected yet', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const { text, json } = await this._jsonTool('get_state', { instance: this.instance }, { timeoutMs: 15000 });
    if (!json) return { inWorld: false, dead: false, screen: null, metrics: {}, rawText: text };
    return json;
  }

  private _normalizeState(raw: UnknownRecord): UnknownRecord {
    const m = asRecord(raw['metrics']);
    let position: unknown = parsePosition(m['player.position']);
    if (position === null && m['player.position'] !== undefined) position = m['player.position'];
    const posRec = isRecord(position) ? position : null;
    const px = posRec?.['x'];
    const py = posRec?.['y'];
    const pz = posRec?.['z'];
    const blockPosition = typeof px === 'number' && typeof py === 'number' && typeof pz === 'number'
      ? { x: Math.floor(px), y: Math.floor(py), z: Math.floor(pz) }
      : null;
    const rawYaw = posRec?.['yaw'];
    const rawPitch = posRec?.['pitch'];
    const yawDeg = typeof rawYaw === 'number' ? Math.round(rawYaw * 100) / 100 : null;
    const pitchDeg = typeof rawPitch === 'number' ? Math.round(rawPitch * 100) / 100 : null;
    const dim = m['world.dimension'] ?? null;
    const gameMode = m['player.gamemode'] ?? null;
    const difficulty = m['world.difficulty'] ?? null;
    const serverBrand = m['server.brand'] ?? null;
    return {
      inWorld: raw['inWorld'] === true,
      dead: raw['dead'] === true,
      screen: raw['screen'] ?? null,
      dimension: dim,
      serverAddress: m['server.address'] ?? null,
      serverBrand,
      ping: m['server.ping'] ?? null,
      tps: m['server.tps'] ?? null,
      playersCount: m['players.count'] ?? null,
      playerCount: m['players.count'] ?? null,
      players: m['players.list'] ?? null,
      playerName: m['player.name'] ?? null,
      username: m['player.name'] ?? null,
      position,
      blockPosition,
      yawDeg,
      pitchDeg,
      health: m['player.health'] ?? null,
      food: m['player.food'] ?? null,
      xp: m['player.xp'] ?? null,
      experience: m['player.xp'] !== undefined && m['player.xp'] !== null
        ? { level: m['player.xp'], points: null, progress: null }
        : null,
      gameMode,
      game: { gameMode, dimension: dim, difficulty, serverBrand },
      deadMetric: m['player.dead'] ?? null,
      worldTime: m['world.time'] ?? null,
      weather: m['world.weather'] ?? null,
      difficulty,
      chunks: m['world.chunks'] ?? null,
      entities: m['world.entities'] ?? null,
      entityCount: m['world.entities'] ?? null,
      clientVersion: m['client.version'] ?? null,
      clientFps: m['client.fps'] ?? null,
      sessionSeconds: m['server.session'] ?? null,
    };
  }

  private async _requireBridge(capability: string): Promise<ClientBridgeClient> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const ok = await this.bridge.ensureAvailable();
    if (!ok) {
      throw new AgentError(
        CODES.UNSUPPORTED_BY_MODE,
        `Capability "${capability}" in headlessmc mode requires the MinecraftAgentMux client bridge mod (mcagent_client_bridge >= 0.2.0). Rebuild with "npm run build:client-bridge" and reconnect.`,
        {
          mode: 'headlessmc',
          backend: 'headlessmc',
          capability,
          supported: false,
          bridgeError: this.bridge.lastError,
        },
      );
    }
    return this.bridge;
  }

  async status(): Promise<UnknownRecord> {
    const d = this.describe();
    const hmcDataDir = path.join(this._homePaths().xdgData, 'headlessmc');
    if (!this.client || !this.instance) {
      return { ...d, capabilities: this.capabilities(), hmcBinary: this.hmc.runtime, hmcDataDir };
    }
    let st: UnknownRecord | null = null;
    try {
      st = await this.state();
    } catch (e: unknown) {
      d['error'] = errorMessage(e);
    }
    return {
      ...d,
      connected: st?.['connected'] === true,
      inWorld: st?.['inWorld'] === true,
      screen: st?.['screen'] ?? null,
      state: st,
      capabilities: this.capabilities(),
      hmcDataDir,
    };
  }

  private _bridgeState(state: UnknownRecord): UnknownRecord {
    this.inWorld = state['inWorld'] === true;
    this.lastState = state;
    const game = asRecord(state['game']);
    return {
      ...state,
      backend: 'headlessmc',
      mode: 'headlessmc',
      adapter: null,
      instance: this.instance,
      pid: this.gamePid,
      profile: this.profile,
      host: this.host,
      port: this.port,
      connectedAt: this.connectedAt,
      connected: this.connected && (this.inWorld || state['dead'] === true),
      dimension: game['dimension'] ?? null,
      gameMode: game['gameMode'] ?? null,
      playerName: state['username'] ?? null,
      capabilities: this.capabilities(),
    };
  }

  async state(): Promise<UnknownRecord> {
    if (!this.instance) {
      return {
        backend: 'headlessmc',
        mode: 'headlessmc',
        inWorld: false,
        connected: false,
        capabilities: this.capabilities(),
      };
    }
    if (await this.bridge.ensureAvailable().catch((): boolean => false)) {
      try {
        return this._bridgeState(await this.bridge.state());
      } catch (e: unknown) {
        this.logger.warn('bridge /state failed, falling back to HMC get_state', { error: errorMessage(e) });
      }
    }
    const raw = await this._rawState();
    this.lastState = raw;
    this.inWorld = raw['inWorld'] === true;
    const normalized = this._normalizeState(raw);
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      adapter: null,
      instance: this.instance,
      pid: this.gamePid,
      profile: this.profile,
      host: this.host,
      port: this.port,
      connected: this.connected && (this.inWorld || normalized['dead'] === true),
      connectedAt: this.connectedAt,
      ...normalized,
      metrics: isRecord(raw['metrics']) ? raw['metrics'] : {},
      capabilities: this.capabilities(),
    };
  }

  async screen(): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const [hmcRes, containerRes] = await Promise.all([
      this._jsonTool('get_screen', { instance: this.instance }, { timeoutMs: 15000 }).catch(
        (): { readonly text: string; readonly json: UnknownRecord | null } => ({ text: '', json: null }),
      ),
      this.bridge
        .ensureAvailable()
        .then((ok): Promise<UnknownRecord | null> => (ok ? this.bridge.container().catch((): null => null) : Promise.resolve(null)))
        .catch((): null => null),
    ]);
    const json = hmcRes.json;
    const out: UnknownRecord = {
      backend: 'headlessmc',
      mode: 'headlessmc',
      screen: containerRes?.['open'] === true ? containerRes['screen'] : (json?.['screen'] ?? null),
      open: containerRes?.['open'] === true,
      class: json?.['class'] ?? null,
      elements: Array.isArray(json?.['elements']) ? json['elements'] : [],
    };
    if (containerRes) {
      out['menuType'] = containerRes['menuType'];
      out['windowId'] = containerRes['windowId'];
      out['title'] = containerRes['title'];
      out['containerSlotCount'] = containerRes['containerSlotCount'];
      out['totalSlots'] = containerRes['totalSlots'];
      out['slots'] = containerRes['slots'];
      out['carried'] = containerRes['carried'];
      out['selectedSlot'] = containerRes['selectedSlot'];
    }
    if (!out['screen'] && out['open'] !== true) {
      out['note'] = 'no screen open: the client is in the world (no GUI)';
    }
    return out;
  }

  private async _renderText(ms = 250): Promise<RenderTextResult> {
    try {
      const text = await this._tool(
        'game_command',
        { instance: this.instance, command: `render ${ms} -t`, timeoutSeconds: Math.max(5, Math.ceil(ms / 1000) + 5) },
        { timeoutMs: 20000 },
      );
      const lines: { readonly x: number; readonly y: number; readonly text: string }[] = [];
      for (const line of text.split(/\r?\n/)) {
        const m = /^\{x=([^,]+), y=([^,]+), text=(.*)\}$/.exec(line);
        if (m) lines.push({ x: Number(m[1]), y: Number(m[2]), text: m[3] ?? '' });
      }
      return { raw: text, lines, capturedMs: ms };
    } catch (e: unknown) {
      return { raw: '', lines: [], capturedMs: ms, error: errorMessage(e) };
    }
  }

  async observe(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (await this.bridge.ensureAvailable().catch((): boolean => false)) {
      try {
        const bObs = await this.bridge.observe({
          radius: clampInt(args['radius'], 2, 16, 8),
          entityRadius: clampInt(args['entityRadius'], 1, 64, 16),
          includeBlocks: args['includeBlocks'] !== false,
          includeEntities: args['includeEntities'] !== false,
          includeInventory: args['includeInventory'] !== false,
          chatLimit: clampInt(args['chatLimit'], 0, 50, 5),
        });
        const includeRender = args['includeRender'] === true;
        const rendered = includeRender ? await this._renderText(clampInt(args['renderMs'], 50, 2000, 250)) : null;
        const renderedText = rendered ? rendered.lines.map((l): string => l.text) : [];
        return {
          backend: 'headlessmc',
          mode: 'headlessmc',
          adapter: null,
          observedAt: readString(bObs['observedAt'], new Date().toISOString()),
          state: this._bridgeState(asRecord(bObs['state'])),
          ...(bObs['nearbyBlocks'] ? { nearbyBlocks: bObs['nearbyBlocks'] } : {}),
          ...(bObs['nearbyEntities'] ? { nearbyEntities: bObs['nearbyEntities'] } : {}),
          ...(bObs['inventory'] ? { inventory: bObs['inventory'] } : {}),
          ...(bObs['chat'] ? { chat: bObs['chat'] } : {}),
          ...(rendered
            ? {
                renderedText: {
                  capturedMs: rendered.capturedMs,
                  lines: rendered.lines,
                  texts: renderedText,
                  raw: truncate(rendered.raw, 6000),
                },
              }
            : {}),
        };
      } catch (e: unknown) {
        this.logger.warn('bridge /observe failed, falling back to HMC observe', { error: errorMessage(e) });
      }
    }
    const state = await this.state();
    const screen = await this.screen();
    const includeRender = args['includeRender'] !== false;
    const rendered = includeRender ? await this._renderText(clampInt(args['renderMs'], 50, 2000, 250)) : null;
    const renderedText = rendered ? rendered.lines.map((l): string => l.text) : [];
    const chatCandidates = renderedText.filter(
      (t): boolean => t.startsWith('<') || t.startsWith('[') || /chat|joined|left|whisper/i.test(t),
    );
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      observedAt: new Date().toISOString(),
      state,
      screen,
      renderedText: rendered
        ? {
            capturedMs: rendered.capturedMs,
            lines: rendered.lines,
            texts: renderedText,
            raw: truncate(rendered.raw, 6000),
            ...(rendered.error ? { error: rendered.error } : {}),
          }
        : null,
      chatFromRender: chatCandidates.slice(-20),
      notes: [
        'Client bridge API is not active; falling back to HMC-Specifics screen/renderedText observation.',
      ],
    };
  }

  async inventory(): Promise<UnknownRecord> {
    const br = await this._requireBridge('inventory');
    const res = await br.inventory();
    const enrich = (it: unknown): unknown => {
      if (!isRecord(it) || typeof it['name'] !== 'string' || !it['name']) return it;
      const info = describeItem(it['name']);
      const zhName = readString(it['zhName'], info.zhName ?? '');
      const description = readString(it['description'], info.description ?? '');
      return {
        ...it,
        ...(zhName ? { zhName } : {}),
        ...(description ? { description } : {}),
      };
    };
    return {
      ok: true,
      backend: 'headlessmc',
      mode: 'headlessmc',
      ...res,
      ...(Array.isArray(res['items']) ? { items: res['items'].map(enrich) } : {}),
      ...(Array.isArray(res['armor']) ? { armor: res['armor'].map(enrich) } : {}),
      ...(res['offhand'] ? { offhand: enrich(res['offhand']) } : {}),
    };
  }

  async container(): Promise<UnknownRecord> {
    const br = await this._requireBridge('container');
    const res = await br.container();
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async closeContainer(): Promise<UnknownRecord> {
    const br = await this._requireBridge('container');
    const res = await br.containerClose();
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async findBlocks(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const br = await this._requireBridge('findBlocks');
    const raw = args['blocks'] !== undefined ? args['blocks'] : args['block'];
    const arr = Array.isArray(raw) ? raw : readString(raw).split(/[,\s]+/);
    const blocks = [...new Set(arr.map((entry): string => normalizeItemName(entry)).filter(Boolean))];
    if (blocks.length === 0) throw new AgentError(CODES.INVALID_ARGS, 'blocks (array or name) is required');
    const res = await br.findBlocks({
      blocks,
      radius: clampInt(args['radius'], 1, 64, 24),
      maxCount: clampInt(args['maxCount'], 1, 256, 32),
    });
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async blocksAt(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const br = await this._requireBridge('findBlocks');
    const res = await br.blocksAt(args);
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async blocksBox(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const br = await this._requireBridge('findBlocks');
    const res = await br.blocksBox(args);
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async equip(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const br = await this._requireBridge('interact');
    const res = await br.interact({
      action: 'equip',
      item: args['item'],
      slot: args['slot'],
      destination: readString(args['destination'], 'hand'),
    });
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async recipes(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const br = await this._requireBridge('recipes');
    const wanted = normalizeItemName(args['item']);
    if (!wanted) throw new AgentError(CODES.INVALID_ARGS, 'item is required');
    const res = await br.recipes({ item: wanted });
    const bridgeSmelting = Array.isArray(res['smelting']) && res['smelting'].length > 0 ? res['smelting'] : null;
    const smelting = bridgeSmelting ?? smeltingRecipesFor(wanted);
    return {
      ok: true,
      backend: 'headlessmc',
      mode: 'headlessmc',
      item: wanted,
      crafting: Array.isArray(res['crafting']) ? res['crafting'] : [],
      smelting,
    };
  }

  async craftAtMenu(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const br = await this._requireBridge('craft');
    const recipeId = readStringOrNull(args['recipeId']);
    const res = await br.craft({
      item: normalizeItemName(args['item']),
      count: clampInt(args['count'], 1, 64, 1),
      ...(recipeId ? { recipeId } : {}),
    });
    return { backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async screenshot(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const screenshotsDir = readString(this.config['screenshotsDir'], path.join(this._homePaths().home, 'screenshots'));
    const name = readString(args['name'], `hmc-${Date.now()}.png`).replace(/[^A-Za-z0-9._-]/g, '_');
    const file = path.join(screenshotsDir, name.endsWith('.png') ? name : `${name}.png`);
    mkdirSync(screenshotsDir, { recursive: true });
    let text = '';
    let failed: unknown = null;
    try {
      text = await this._tool(
        'game_command',
        { instance: this.instance, command: `screenshot ${shellQuote(file)} --timeout 8`, timeoutSeconds: 12 },
        { timeoutMs: 20000 },
      );
    } catch (e: unknown) {
      failed = e;
      const details = isRecord(e) ? asRecord(e['details']) : {};
      text = readString(details['hmcText'], errorMessage(e));
    }
    if (!failed && existsSync(file) && statSync(file).size > 0) {
      const bytes = statSync(file).size;
      let width: number | null = null;
      let height: number | null = null;
      try {
        const b = readFileSync(file);
        if (b.length > 24 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
          width = b.readUInt32BE(16);
          height = b.readUInt32BE(20);
        }
        return {
          backend: 'headlessmc',
          mode: 'headlessmc',
          available: true,
          saved: true,
          path: file,
          bytes,
          width,
          height,
          base64: b.toString('base64'),
          hmcOutput: text,
        };
      } catch (e: unknown) {
        throw new AgentError(CODES.ACTION_FAILED, `Screenshot file was written but could not be read: ${errorMessage(e)}`, {
          path: file,
        });
      }
    }
    if (/headless|not render|rendering|disabled|only if the game renders|not supported/i.test(text) || failed !== null) {
      throw new AgentError(
        CODES.UNSUPPORTED_BY_MODE,
        "Screenshot is unavailable in HeadlessMC headless mode: LWJGL is patched so nothing is rendered, and HMC-Specifics disables its screenshot command. Use mc_screen (GUI element tree), mc_observe (renderedText from Minecraft's font renderer), mc_status and sidecar process/log evidence instead.",
        { mode: 'headlessmc', backend: 'headlessmc', capability: 'screenshot', supported: false, hmcOutput: truncate(text, 1200) },
      );
    }
    throw new AgentError(CODES.ACTION_FAILED, `HMC screenshot command failed: ${truncate(text || 'no output', 800)}`, {
      mode: 'headlessmc',
      backend: 'headlessmc',
    });
  }

  /* -------------------------------- actions ------------------------------- */

  async chat(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const message = args['message'];
    if (typeof message !== 'string' || !message.trim()) {
      throw new AgentError(CODES.INVALID_ARGS, 'message must be a non-empty string');
    }
    if (message.length > 256) {
      throw new AgentError(CODES.INVALID_ARGS, `message is ${message.length} chars; Minecraft chat limit is 256`);
    }
    if (/[\r\n]/.test(message)) {
      throw new AgentError(CODES.INVALID_ARGS, 'message must be a single line');
    }
    const out = await this._tool('chat', { instance: this.instance, message }, { timeoutMs: 20000 });
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      sent: true,
      asCommand: message.startsWith('/'),
      message,
      hmcOutput: truncate(out, 1000),
      state: await this.state().catch((): null => null),
    };
  }

  async click(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const slot = args['slot'];
    const button = args['button'] ?? 0;
    const mode = args['mode'];
    if (typeof slot === 'number' && Number.isInteger(slot) && slot >= 0) {
      const br = await this._requireBridge('click');
      const click = slotClick({ button, mode });
      const res = await br.containerClick({ slot, button: click.button, mode: click.mode });
      return { backend: 'headlessmc', ...res, mode: click.mode, screen: res['container'] };
    }
    const eid = args['elementId'] ?? args['id'];
    if (typeof eid !== 'number' || !Number.isInteger(eid)) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'Provide slot (inventory/container slot index) or elementId (GUI widget id from mc_screen)',
      );
    }
    const btn = clampInt(button, 0, 1, 0);
    const out = await this._tool('click', { instance: this.instance, elementId: eid, button: btn }, { timeoutMs: 20000 });
    let newScreen: UnknownRecord | null = null;
    const idx = out.lastIndexOf('Screen now:');
    if (idx >= 0) newScreen = extractJsonRecord(out.slice(idx + 'Screen now:'.length));
    const screen = newScreen
      ? {
          screen: newScreen['screen'] ?? null,
          class: newScreen['class'] ?? null,
          elements: Array.isArray(newScreen['elements']) ? newScreen['elements'] : [],
        }
      : await this.screen().catch((): null => null);
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      clicked: true,
      elementId: eid,
      button: btn,
      hmcOutput: truncate(out, 1500),
      screen,
    };
  }

  async setText(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const eid = args['elementId'] ?? args['id'];
    if (typeof eid !== 'number' || !Number.isInteger(eid)) {
      throw new AgentError(CODES.INVALID_ARGS, 'elementId (text field id from mc_screen elements[].id) is required');
    }
    const text = args['text'];
    if (typeof text !== 'string') throw new AgentError(CODES.INVALID_ARGS, 'text must be a string');
    const out = await this._tool('set_text', { instance: this.instance, elementId: eid, text }, { timeoutMs: 20000 });
    return { backend: 'headlessmc', mode: 'headlessmc', set: true, elementId: eid, text, hmcOutput: truncate(out, 1000) };
  }

  async pressKey(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const key = args['key'];
    if (typeof key !== 'string' || !key.trim()) {
      throw new AgentError(CODES.INVALID_ARGS, 'key is required, e.g. "escape" or "enter" (see HMC-Specifics key command)');
    }
    const out = await this._tool('press_key', { instance: this.instance, key: key.trim() }, { timeoutMs: 20000 });
    await sleep(350);
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      pressed: true,
      key: key.trim(),
      hmcOutput: truncate(out, 1000),
      screen: await this.screen().catch((): null => null),
    };
  }

  async wait(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const duration = waitDuration({ ms: args['ms'], ticks: args['ticks'] });
    await sleep(duration.waitedMs);
    return { backend: 'headlessmc', mode: 'headlessmc', ...duration, state: await this.state() };
  }

  async look(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const br = await this._requireBridge('look');
    const res = await br.look(args);
    return { backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async interact(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if ((args['action'] === 'dig_block' || args['action'] === 'break_block') && args['tool'] !== undefined) {
      throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Explicit digging tool selection is not supported by HeadlessMC');
    }
    if (args['action'] === 'fill_fluid') {
      throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Verified fluid filling is not supported by HeadlessMC');
    }
    const br = await this._requireBridge('interact');
    const res = await br.interact(args);
    return { backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async move(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const { ticks, durationMs, controls } = movement(args);
    const { forward, strafe, jump, sprint, sneak } = controls;
    const keys: string[] = [];
    if (forward > 0) keys.push('w');
    if (forward < 0) keys.push('s');
    if (strafe > 0) keys.push('a');
    if (strafe < 0) keys.push('d');
    if (jump) keys.push('space');
    if (sprint) keys.push('left.control');
    if (sneak) keys.push('left.shift');
    if (Number.isFinite(args['yaw']) || Number.isFinite(args['pitch'])) {
      await this.look({ yaw: args['yaw'], pitch: args['pitch'] });
    }
    const beforeState = await this.state().catch((): UnknownRecord => ({}));
    const before = isRecord(beforeState['position']) ? beforeState['position'] : null;
    const healthBefore = typeof beforeState['health'] === 'number' ? beforeState['health'] : null;
    const keyCmd = async (cmd: string): Promise<string> => {
      const out = await this._tool(
        'game_command',
        { instance: this.instance, command: cmd, timeoutSeconds: 8 },
        { timeoutMs: 15000 },
      );
      if (/Failed to find key|Unknown|Exception|not found/i.test(out)) {
        throw new AgentError(CODES.ACTION_FAILED, `HMC key command failed (${cmd}): ${truncate(out, 300)}`, {
          hmcOutput: truncate(out, 1000),
        });
      }
      return out;
    };
    const signal = args['signal'] instanceof AbortSignal ? args['signal'] : undefined;
    const pressed: string[] = [];
    try {
      for (const k of keys) {
        if (signal?.aborted) break;
        await keyCmd(`key ${k} -indefinite`);
        pressed.push(k);
      }
      if (signal) {
        await delay(durationMs, undefined, { signal }).catch((err: unknown): void => {
          if (!(err instanceof Error) || err.name !== 'AbortError') throw err;
        });
      } else {
        await sleep(durationMs);
      }
    } finally {
      for (const k of [...pressed].reverse()) {
        await keyCmd(`key ${k} -release`).catch((e: unknown): void => {
          this.logger.warn('key release failed', { key: k, error: errorMessage(e) });
        });
      }
    }
    await sleep(150);
    const state = await this.state().catch((): null => null);
    const after = isRecord(state?.['position']) ? state['position'] : null;
    let movedDistance: number | null = null;
    let horizontalDistance: number | null = null;
    let movedUp: number | null = null;
    let delta: { readonly x: number; readonly y: number; readonly z: number } | null = null;
    if (
      before
      && after
      && typeof before['x'] === 'number'
      && typeof before['y'] === 'number'
      && typeof before['z'] === 'number'
      && typeof after['x'] === 'number'
      && typeof after['y'] === 'number'
      && typeof after['z'] === 'number'
    ) {
      movedDistance = Math.round(Math.hypot(after['x'] - before['x'], after['y'] - before['y'], after['z'] - before['z']) * 1000) / 1000;
      horizontalDistance = Math.round(Math.hypot(after['x'] - before['x'], after['z'] - before['z']) * 1000) / 1000;
      movedUp = Math.round((after['y'] - before['y']) * 1000) / 1000;
      delta = {
        x: Math.round((after['x'] - before['x']) * 1000) / 1000,
        y: Math.round((after['y'] - before['y']) * 1000) / 1000,
        z: Math.round((after['z'] - before['z']) * 1000) / 1000,
      };
    }
    const healthAfter = typeof state?.['health'] === 'number' ? state['health'] : null;
    return {
      ok: true,
      backend: 'headlessmc',
      position: after,
      delta,
      healthBefore,
      healthAfter,
      health: healthAfter,
      tookDamage: healthBefore !== null && healthAfter !== null ? healthAfter < healthBefore : false,
      mode: 'headlessmc',
      method: 'HMC-Specifics key commands (press/hold/release)',
      ticks,
      durationMs,
      keys,
      controls,
      onGround: state?.['onGround'] ?? null,
      start: before,
      end: after,
      movedDistance,
      horizontalDistance,
      movedUp,
      note: 'Position delta is measured from get_state metrics before/after the key hold. Keyboard movement depends on the game window receiving HMC keyboard input; check movedDistance.',
      state,
    };
  }

  async gameCommand(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (!this.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', {
        mode: 'headlessmc',
        backend: 'headlessmc',
      });
    }
    const command = args['command'];
    if (typeof command !== 'string' || !command.trim()) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'command is required (HMC-Specifics command line, e.g. "metrics tps ping" or "render 200 -t")',
      );
    }
    const sec = clampInt(args['timeoutSeconds'], 1, 300, 30);
    const out = await this._tool(
      'game_command',
      { instance: this.instance, command, timeoutSeconds: sec },
      { timeoutMs: (sec + 15) * 1000 },
    );
    return { backend: 'headlessmc', mode: 'headlessmc', command, hmcOutput: out, json: extractJson(out) };
  }

  async logs(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const n = clampInt(args['lines'], 1, 500, 80);
    const res: UnknownRecord = { backend: 'headlessmc', mode: 'headlessmc', lines: n };
    if (this.instance) {
      try {
        const toolArgs: UnknownRecord = { instance: this.instance, lines: n };
        const filter = readString(args['filter']);
        if (filter) toolArgs['filter'] = filter;
        res['instanceLog'] = await this._tool('instance_log', toolArgs, { timeoutMs: 15000 });
      } catch (e: unknown) {
        res['instanceLogError'] = errorMessage(e);
      }
    }
    if (this.instance && (await this.bridge.ensureAvailable().catch((): boolean => false))) {
      try {
        const ch = await this.bridge.chat({ lines: n });
        res['chatLog'] = Array.isArray(ch['chatLog']) ? ch['chatLog'] : [];
      } catch {
        /* best effort */
      }
    }
    res['mcpStderrTail'] = this.stderrTail.slice(-n);
    return res;
  }

  get navigationRegistry(): unknown {
    return this.hmc.mcVersion ? minecraftData(this.hmc.mcVersion) : null;
  }

  async digWithStance(args: UnknownRecord): Promise<UnknownRecord> {
    const instance = this.instance;
    const signal = isRecord(args['signal']) ? (args['signal'] as { aborted?: boolean }) : undefined;
    const setShift = (flag: string): Promise<string> =>
      this._tool('game_command', { instance, command: `key left.shift ${flag}`, timeoutSeconds: 5 }, { timeoutMs: 8000 });
    try {
      const out = await setShift('-indefinite');
      if (/Failed to find key|Unknown|Exception|not found/i.test(out)) {
        throw new AgentError(CODES.ACTION_FAILED, 'Sneak key unavailable');
      }
      if (signal?.aborted || instance !== this.instance) {
        throw new AgentError(CODES.CANCELLED, 'Harvest interrupted');
      }
      return await this.interact(args);
    } finally {
      await setShift('-release').catch((error: unknown): void => {
        this.logger.warn('Harvest key release failed', { error: errorMessage(error) });
      });
    }
  }

  async releaseNavigationControls(taskId?: string): Promise<void> {
    if (taskId && this.bridge.available) {
      await this.bridge.interact({ action: 'cancel_dig', taskId }, 5000);
    }
  }

  async rawTool(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const tool = args['tool'];
    if (typeof tool !== 'string' || !tool.trim()) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'tool is required (e.g. "game_command", "instance_log", "list_instances", "hmc")',
      );
    }
    const allowed = new Set([
      'get_state',
      'get_screen',
      'click',
      'set_text',
      'press_key',
      'chat',
      'connect',
      'disconnect',
      'wait_for',
      'game_command',
      'instance_log',
      'list_instances',
      'list_profiles',
      'hmc',
      'hmc_job',
      'stop_instance',
      'launch_client',
      'start_server',
      'server_command',
    ]);
    if (!allowed.has(tool)) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        `Tool "${tool}" is not allowed through the raw backend bridge. Allowed: ${[...allowed].join(', ')}`,
      );
    }
    const rawArgs: UnknownRecord = { ...asRecord(args['args']) };
    const noInstanceTools = new Set([
      'launch_client',
      'list_instances',
      'hmc',
      'hmc_job',
      'start_server',
      'server_command',
      'list_profiles',
    ]);
    if (this.instance && !noInstanceTools.has(tool) && rawArgs['instance'] === undefined) {
      rawArgs['instance'] = this.instance;
    }
    const out = await this._toolRaw(tool, rawArgs, 120000);
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      tool,
      isError: out.isError,
      text: out.text,
      json: extractJson(out.text),
    };
  }

  /* ------------------------------ shutdown -------------------------------- */

  private async _waitForExit(timeoutMs = 15000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const list = await this._listInstances();
        const mine = list.find((i): boolean => i.id === this.instance);
        if (!mine?.running) return true;
      } catch {
        return true;
      }
      await sleep(500);
    }
    return false;
  }

  async cleanupFailedConnect(): Promise<UnknownRecord | undefined> {
    if (this.launchInfo) return this.disconnect({ shutdown: true });
    await this.client?.close().catch((): undefined => undefined);
    await this.transport?.close().catch((): undefined => undefined);
    this.bridge.reset();
    return undefined;
  }

  async disconnect(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const force = args['force'] === true;
    const keepClient = args['keepClient'] === true;
    const shutdown = args['shutdown'] === true;
    const wasConnected = this.connected;
    const instance = this.instance;
    const keep = !shutdown && (keepClient || this.hmc.keepClientOnDisconnect);
    let stopped = false;
    let forced = false;
    let instanceLogTail: string | null = null;
    if (this.client && instance) {
      try {
        if (this.inWorld) {
          await this._tool('disconnect', { instance }, { timeoutMs: 15000 }).catch((): undefined => undefined);
        }
      } catch {
        /* ignore */
      }
      if (!keep) {
        try {
          await this._tool('stop_instance', { instance, force }, { timeoutMs: 20000 });
        } catch (e: unknown) {
          this.logger.warn('stop_instance failed', { error: errorMessage(e) });
        }
        stopped = await this._waitForExit(15000);
        if (!stopped) {
          try {
            await this._tool('stop_instance', { instance, force: true }, { timeoutMs: 15000 });
            forced = true;
          } catch {
            /* ignore */
          }
          await sleep(1200);
          stopped = await this._waitForExit(5000);
        }
        try {
          instanceLogTail = truncate(
            await this._tool('instance_log', { instance, lines: 25 }, { timeoutMs: 8000 }),
            1500,
          );
        } catch {
          /* ignore */
        }
      }
    }
    if (!keep) {
      try {
        await this.client?.close();
      } catch {
        /* ignore */
      }
      try {
        await this.transport?.close();
      } catch {
        /* ignore */
      }
      this.client = null;
      this.transport = null;
      if (!stopped && this.launchInfo && this.gamePid !== null) {
        try {
          process.kill(this.gamePid, 0);
          await sleep(300);
          process.kill(this.gamePid);
          this.logger.warn(`killed leftover HeadlessMC game process pid ${this.gamePid}`);
        } catch {
          /* already gone */
        }
      }
    }
    this.connected = false;
    this.inWorld = false;
    this.lastState = null;
    const out: UnknownRecord = {
      backend: 'headlessmc',
      disconnected: true,
      wasConnected,
      instance,
      pid: this.gamePid,
      stopped,
      forcedKill: forced,
      clientKeptRunning: keep,
      instanceLogTail,
    };
    const keptKey = this._keptClientKey();
    if (keep && this.client !== null && this.transport !== null && instance !== null) {
      keptHeadlessClients.set(keptKey, {
        client: this.client,
        transport: this.transport,
        instance,
        gamePid: this.gamePid,
        launchInfo: this.launchInfo,
      });
    } else if (!keep) {
      keptHeadlessClients.delete(keptKey);
    }
    if (!keep) {
      this.bridge.reset();
      this.instance = null;
      this.gamePid = null;
      this.host = null;
      this.port = null;
    }
    return out;
  }

  async shutdown(): Promise<UnknownRecord> {
    return this.disconnect({ force: false, shutdown: true });
  }
}
