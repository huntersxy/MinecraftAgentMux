/**
 * HeadlessMC backend.
 *
 * Launches a REAL Minecraft client (NeoForge/Fabric/Forge) headlessly through
 * the official HeadlessMc MCP server (headlessmc-mcp), which installs the
 * HMC-Specifics mod + hmc-mcp-bridge into the client profile and exposes
 * get_state / get_screen / click / set_text / press_key / chat / connect /
 * wait_for / game_command / instance_log / stop_instance.
 *
 * This backend is an MCP client of headlessmc-mcp over stdio. It keeps every
 * HeadlessMC file (data, config, state, cache, .minecraft, temp) inside the
 * project's .hmc-home directory via XDG_ and APPDATA overrides, so the user's real
 * %APPDATA%\.minecraft is never touched.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, copyFileSync, statSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { AgentError, CODES } from '../core/errors.js';
import { movement, slotClick, waitDuration } from '../core/controls.js';
import { sleep, truncate, clampInt, flattenChat } from '../core/util.js';
import minecraftData from 'minecraft-data';
import { setTimeout as delay } from 'node:timers/promises';
import { NavigationBackend } from './navigation-backend.js';
import { NAV_ENGINE } from '../core/nav-config.js';
import { ClientBridgeClient } from '../core/client-bridge.js';
import { normalizeItemName, smeltingRecipesFor } from '../core/smelting-data.js';
import { describeItem } from '../core/item-localization.js';

const CAPABILITIES = Object.freeze({
  connect: true,
  status: true,
  state: true,
  observe: true,
  screen: true,
  screenshot: false, // attempted through HMC-Specifics; disabled in HeadlessMC headless mode (no rendering)
  chat: true,
  move: true, // keyboard commands via HMC-Specifics `key`; experimental, verified in local test
  look: false,
  interact: false,
  click: true,
  setText: true,
  pressKey: true,
  wait: true,
  logs: true,
  rawGameCommand: true,
});

function extractJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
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
            return JSON.parse(trimmed.slice(start, i + 1));
          } catch {
            break; // try a later start
          }
        }
      }
    }
  }
  return null;
}

function parsePosition(pos) {
  if (!pos) return null;
  if (typeof pos === 'string') return pos;
  if (typeof pos === 'object') {
    const x = pos.x ?? pos[0];
    const y = pos.y ?? pos[1];
    const z = pos.z ?? pos[2];
    if ([x, y, z].every((v) => typeof v === 'number')) {
      return {
        x: Math.round(x * 1000) / 1000,
        y: Math.round(y * 1000) / 1000,
        z: Math.round(z * 1000) / 1000,
        ...(pos.yaw !== undefined ? { yaw: pos.yaw } : {}),
        ...(pos.pitch !== undefined ? { pitch: pos.pitch } : {}),
      };
    }
  }
  return pos;
}

function shellQuote(s) {
  return `"${String(s).replace(/"/g, '\\"')}"`;
}

export class HeadlessMcBackend extends NavigationBackend {
  constructor({ config, logger, decision = null, serverConfig = {}, clientMods = [] }) {
    super();
    this.name = 'headlessmc';
    this.config = config;
    this.hmc = config.headlessmc;
    this.logger = logger;
    this.decision = decision;
    this.serverConfig = serverConfig || {};
    this.profile = this.serverConfig.headlessmcProfile || this.hmc.profile;
    this.extraMods = [...(this.hmc.extraMods || []), ...(this.serverConfig.clientMods || []), ...(clientMods || [])];
    this.client = null;
    this.transport = null;
    this.instance = null;
    this.gamePid = null;
    this.connected = false;
    this.inWorld = false;
    this.host = null;
    this.port = null;
    this.connectedAt = null;
    this.stderrTail = [];
    this.lastState = null;
    this.lastError = null;
    this.launchInfo = null;
    this.baritone = {
      enabled: this.hmc.baritone?.enabled !== false,
      install: this.hmc.baritone?.install !== false,
      jar: this.hmc.baritone?.jar || null,
      bridgeJar: this.hmc.baritone?.bridgeJar || null,
      installed: false,
      loaded: false,
      version: null,
      bridgeLoaded: false,
      warmupReady: false,
      warmupStatus: null,
      changes: [],
      lastError: null,
    };
    this.nav = null;
    this.bridge = new ClientBridgeClient({ profileDir: this._profileDir(), logger: this.logger });
  }

  _bridgeCapable() {
    if (this.bridge?.available) return true;
    if (this.instance || this.connected) return !!this.baritone.bridgeLoaded;
    if (this.baritone.bridgeJar && existsSync(this.baritone.bridgeJar)) return true;
    try {
      return readdirSync(path.join(this._profileDir(), 'mods')).some((f) => /mcagent_baritone_bridge.*\.jar$/i.test(f));
    } catch {
      return false;
    }
  }

  capabilities() {
    const br = this._bridgeCapable();
    // Navigation is project-owned. The bridge supplies exact world reads and
    // movement/interact primitives. Legacy Baritone flags remain diagnostics.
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

  /** True when the Baritone client mod jar is present in the active profile (or configured for install). */
  _baritoneModJar() {
    try {
      const modsDir = path.join(this._profileDir(), 'mods');
      if (!existsSync(modsDir)) return null;
      const found = readdirSync(modsDir).filter((f) => /^baritone-.*\.jar$/i.test(f));
      if (!found.length) return null;
      return path.join(modsDir, found[0]);
    } catch {
      return null;
    }
  }

  _baritoneCapable() {
    if (this.baritone.enabled === false) return false;
    if (this.instance || this.connected) return !!this.baritone.loaded;
    // Before a client is launched we can still promise navigation if the jar is
    // configured and available for auto-install into the profile.
    if (this.baritone.install && this.baritone.jar && existsSync(this.baritone.jar)) return true;
    return !!this._baritoneModJar();
  }

  _baritoneMineCapable() {
    if (!this._baritoneCapable()) return false;
    if (this.instance || this.connected) return !!this.baritone.bridgeLoaded;
    if (this.baritone.install && this.baritone.bridgeJar && existsSync(this.baritone.bridgeJar)) return true;
    try {
      return readdirSync(path.join(this._profileDir(), 'mods')).some((f) => /mcagent_baritone_bridge.*\.jar$/i.test(f));
    } catch {
      return false;
    }
  }

  describe() {
    return {
      ...this._describeBase(),
      baritone: {
        enabled: this.baritone.enabled,
        jar: this.baritone.jar,
        jarExists: !!this.baritone.jar && existsSync(this.baritone.jar),
        bridgeJar: this.baritone.bridgeJar,
        bridgeJarExists: !!this.baritone.bridgeJar && existsSync(this.baritone.bridgeJar),
        installedInProfile: !!this._baritoneModJar(),
        loaded: this.baritone.loaded,
        version: this.baritone.version,
        bridgeLoaded: this.baritone.bridgeLoaded,
        warmupReady: this.baritone.warmupReady,
        bridgeApi: {
          available: !!this.bridge?.available,
          port: this.bridge?.port ?? null,
          version: this.bridge?.version ?? null,
        },
      },
    };
  }

  _describeBase() {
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
      navigation: this._navigationSummary(),
      lastError: this.lastError,
    };
  }

  /* ------------------------------ layout & spawn ------------------------- */

  _homePaths() {
    const h = this.hmc;
    return {
      home: h.homeDir,
      xdgConfig: h.env.XDG_CONFIG_HOME || path.join(h.homeDir, 'xdg-config'),
      xdgData: h.env.XDG_DATA_HOME || path.join(h.homeDir, 'xdg-data'),
      xdgState: h.env.XDG_STATE_HOME || path.join(h.homeDir, 'xdg-state'),
      xdgCache: h.env.XDG_CACHE_HOME || path.join(h.homeDir, 'xdg-cache'),
      localAppData: h.env.LOCALAPPDATA || path.join(h.homeDir, 'localappdata'),
      appData: h.env.APPDATA || path.join(h.homeDir, 'appdata'),
      tmp: h.env.TMP || path.join(h.homeDir, 'tmp'),
      mcDir: h.mcDir || path.join(h.homeDir, 'mc'),
    };
  }

  _ensureLayout() {
    const p = this._homePaths();
    for (const d of [p.home, p.xdgConfig, p.xdgData, p.xdgState, p.xdgCache, p.localAppData, p.appData, p.tmp, p.mcDir, path.join(p.mcDir, '.minecraft'), path.join(p.localAppData, 'state')]) {
      mkdirSync(d, { recursive: true });
    }
    // HeadlessMC's own config.properties (project-local config dir)
    const cfgDir = path.join(p.xdgConfig, 'headlessmc');
    mkdirSync(cfgDir, { recursive: true });
    const cfgFile = path.join(cfgDir, 'config.properties');
    const wanted = [
      ['hmc.files.mc', p.mcDir.replace(/\\/g, '/')],
      ['hmc.java.download', 'false'],
      ...(this.hmc.javaHome ? [['hmc.java.versions', this.hmc.javaHome.replace(/\\/g, '/')]] : []),
    ];
    let lines = [];
    try {
      if (existsSync(cfgFile)) lines = readFileSync(cfgFile, 'utf8').split(/\r?\n/);
    } catch {
      lines = [];
    }
    const keys = new Set(lines.filter((l) => !l.trim().startsWith('#')).map((l) => l.split('=')[0].trim()));
    let changed = false;
    for (const [k, v] of wanted) {
      if (!keys.has(k)) {
        lines.push(`${k}=${v}`);
        changed = true;
      }
    }
    if (changed || !existsSync(cfgFile)) {
      try {
        writeFileSync(cfgFile, lines.join('\n').replace(/\n+$/, '') + '\n');
      } catch (e) {
        this.logger.warn('cannot write HeadlessMC config.properties', e.message);
      }
    }
    return p;
  }

  _profileDir() {
    const p = this._homePaths();
    return path.join(p.xdgData, 'headlessmc', 'client', String(this.profile).toLowerCase());
  }

  _prepareExtraMods() {
    const modsDir = path.join(this._profileDir(), 'mods');
    mkdirSync(modsDir, { recursive: true });
    if (this.baritone.enabled === false || this.baritone.install === false) {
      for (const file of readdirSync(modsDir)) {
        if (!/^baritone-.*\.jar$/i.test(file)) continue;
        try {
          rmSync(path.join(modsDir, file), { force: true });
          this.logger.info('removed legacy Baritone client jar from profile', { file });
        } catch (error) {
          this.logger.warn('could not remove legacy Baritone client jar', { file, error: error.message });
        }
      }
    }
    const specs = [...(this.extraMods || [])];
    // Install only the project-owned client bridge. The legacy Baritone jar is
    // intentionally excluded from the normal client profile.
    if (this.baritone.enabled !== false && this.baritone.install !== false && this.baritone.jar && existsSync(this.baritone.jar)) {
      specs.push(this.baritone.jar);
    }
    if (this.baritone.bridgeJar && existsSync(this.baritone.bridgeJar)) {
      specs.push(this.baritone.bridgeJar);
    }
    const copied = [];
    for (const src of new Set(specs.map((spec) => path.resolve(this.config.root, spec)))) {
      if (!existsSync(src)) {
        this.logger.warn(`extra client mod not found: ${src}`);
        continue;
      }
      const dest = path.join(modsDir, path.basename(src));
      const already = existsSync(dest) && statSync(dest).size === statSync(src).size &&
        (statSync(dest).mtimeMs >= statSync(src).mtimeMs || readFileSync(dest).equals(readFileSync(src)));
      if (!already) {
        try {
          copyFileSync(src, dest);
        } catch (e) {
          this.logger.warn(`cannot copy client mod ${src} -> ${dest}: ${e.message}`);
          continue;
        }
      }
      copied.push({ path: dest, copied: !already });
    }
    if (copied.length) this.logger.info(`prepared ${copied.length} client mod(s) for profile ${this.profile}`, copied);
    return copied;
  }

  /** Headless-friendly options.txt (skips the accessibility onboarding, no pause on lost focus). */
  _writeHeadlessOptions() {
    const dir = this._profileDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'options.txt');
    const defaults = {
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
    let lines = [];
    try {
      if (existsSync(file)) lines = readFileSync(file, 'utf8').split(/\r?\n/);
    } catch {
      lines = [];
    }
    const present = new Map();
    lines.forEach((l, i) => {
      const idx = l.indexOf(':');
      if (idx > 0) present.set(l.slice(0, idx), i);
    });
    let changed = !existsSync(file);
    for (const [k, v] of Object.entries(defaults)) {
      if (present.has(k)) {
        // force the two options that matter for unattended headless runs
        if ((k === 'onboardAccessibility' || k === 'pauseOnLostFocus') && lines[present.get(k)] !== `${k}:${v}`) {
          lines[present.get(k)] = `${k}:${v}`;
          changed = true;
        }
      } else {
        lines.push(`${k}:${v}`);
        changed = true;
      }
    }
    if (changed) {
      try {
        writeFileSync(file, lines.filter((l) => l !== undefined).join('\n') + '\n');
      } catch (e) {
        this.logger.warn('cannot write HeadlessMC options.txt', e.message);
      }
    }
  }

  async _screenRaw() {
    const { text, json } = await this._jsonTool('get_screen', { instance: this.instance }, { timeoutMs: 15000 });
    if (json) return json;
    return { screen: null, elements: [], rawText: text };
  }

  /**
   * HeadlessMC's launch_client resolves once the main menu starts loading, which
   * can still be the accessibility onboarding screen on a fresh profile. Dismiss
   * it (Continue button) and wait until the title screen or a world is reached.
   */
  async _waitForMenu(timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    let clicks = 0;
    while (Date.now() < deadline) {
      let scr;
      try {
        scr = await this._screenRaw();
      } catch (e) {
        await sleep(500);
        continue;
      }
      last = scr;
      const name = String(scr.screen || '');
      if (!scr.screen) return { ready: true, screen: null, note: 'no screen (in a world)' };
      if (/TitleScreen|MainMenu/i.test(name) || (scr.elements || []).some((e) => /singleplayer|multiplayer|单人|多人/i.test(e.text || ''))) {
        return { ready: true, screen: name, clicks };
      }
      if (/Accessibility|Onboarding|Welcome|Intro|Language/i.test(name)) {
        const elements = (scr.elements || []).filter((e) => e.enabled !== false && (e.kind === 'button' || e.type === 'Button' || e.type === 'TextAndIcon'));
        const cont = elements.find((e) => /continue|继续|done|完成|ok|yes|accept/i.test(String(e.text || ''))) || elements[elements.length - 1];
        if (cont && clicks < 8) {
          this.logger.info(`dismissing ${name} via button ${cont.id} ("${String(cont.text || '').slice(0, 40)}")`);
          try {
            await this._tool('click', { instance: this.instance, elementId: cont.id, button: 0 }, { timeoutMs: 15000 });
            clicks++;
          } catch (e) {
            this.logger.warn('onboarding click failed', e.message);
          }
          await sleep(700);
          continue;
        }
      }
      // Loading screen (GenericMessageScreen etc.) or other transitional screen: wait.
      await sleep(600);
    }
    return { ready: false, screen: last?.screen || null, clicks, note: `menu wait timed out after ${timeoutMs}ms` };
  }

  _spawnSpec() {
    const h = this.hmc;
    const p = this._homePaths();
    const useExe = h.runtime === 'exe' || (h.runtime !== 'jar' && h.command && existsSync(h.command));
    if (useExe && existsSync(h.command)) {
      return { command: h.command, args: [], kind: 'exe' };
    }
    if (existsSync(h.jar)) {
      const java = h.java || 'java';
      const args = ['-Dhmc.files.mc=' + p.mcDir, '-Dhmc.java.download=false'];
      if (h.javaHome) args.push('-Dhmc.java.versions=' + h.javaHome.replace(/\\/g, '/'));
      args.push('-jar', h.jar);
      return { command: java, args, kind: 'jar' };
    }
    throw new AgentError(
      CODES.HEADLESSMC_UNAVAILABLE,
      'HeadlessMC MCP binary is not available. Download headlessmc-mcp-windows-x64.exe (or headlessmc-mcp.jar + Java 25) from https://github.com/headlesshq/headlessmc-mcp/releases into cache/headlessmc-mcp/, or set MC_AGENT_HMC_BIN.',
      { expectedExe: h.command, expectedJar: h.jar, runtime: h.runtime },
    );
  }

  async _ensureClient() {
    if (this.client) return this.client;
    this._ensureLayout();
    const spec = this._spawnSpec();
    const env = { ...process.env, ...this.hmc.env };
    const logFile = this.hmc.logFile;
    mkdirSync(path.dirname(logFile), { recursive: true });
    const appendLog = (line) => {
      try {
        appendFileSync(logFile, line);
      } catch {
        /* ignore */
      }
    };
    this.logger.info(`starting headlessmc-mcp (${spec.kind}): ${spec.command} ${spec.args.join(' ')}`);
    const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env, cwd: this.config.root, stderr: 'pipe' });
    transport.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      appendLog(text);
      for (const l of text.split(/\r?\n/)) {
        if (!l.trim()) continue;
        this.stderrTail.push(l);
        if (this.stderrTail.length > 80) this.stderrTail.shift();
      }
    });
    const client = new Client({ name: 'minecraft-agent-mux', version: this.config.version || '0.1.0' });
    let timer;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('headlessmc-mcp initialize timed out after 30s')), 30000); }),
      ]);
    } catch (e) {
      try {
        await client.close();
      } catch {}
      throw new AgentError(CODES.HEADLESSMC_UNAVAILABLE, `Failed to start headlessmc-mcp: ${e.message}`, {
        command: spec.command,
        args: spec.args,
        stderrTail: this.stderrTail.slice(-20),
        logFile,
      });
    } finally {
      clearTimeout(timer);
    }
    this.client = client;
    this.transport = transport;
    this.logger.info('headlessmc-mcp connected', client.getServerVersion?.());
    return client;
  }

  /* ------------------------------- tool calls ----------------------------- */

  async _tool(name, args = {}, { timeoutMs = 60000, raw = false } = {}) {
    const client = await this._ensureClient();
    let result;
    try {
      result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
    } catch (e) {
      throw new AgentError(CODES.BACKEND_ERROR, `headlessmc-mcp tool ${name} failed: ${e.message}`, { tool: name, args, timeoutMs });
    }
    const text = (result.content || [])
      .filter((c) => c && c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    if (result.isError) {
      if (raw) return { isError: true, text, result };
      throw new AgentError(CODES.BACKEND_ERROR, truncate(text || `headlessmc-mcp tool ${name} returned an error`, 1200), { tool: name, args, hmcText: truncate(text, 4000) });
    }
    if (raw) return { isError: false, text, result };
    return text;
  }

  async _jsonTool(name, args, opts = {}) {
    const text = await this._tool(name, args, opts);
    const json = extractJson(text);
    return { text, json };
  }

  _parseInstanceLine(desc) {
    // "instance client-abcd: neoforge, 1.21.1, profile mc-agent-neoforge, running, pid 1234, controllable] D:\...\client\mc-agent-neoforge"
    const idMatch = desc.match(/^instance (\S+):/);
    if (!idMatch) return null;
    return {
      id: idMatch[1],
      running: /\brunning\b/.test(desc),
      controllable: /\bcontrollable\b/.test(desc),
      pid: Number((desc.match(/\bpid (\d+)/) || [])[1]) || null,
      profile: (desc.match(/\bprofile ([A-Za-z0-9._-]+)/) || [])[1] || null,
      raw: desc,
    };
  }

  async _listInstances() {
    const text = await this._tool('list_instances', {}, { timeoutMs: 15000 });
    const out = [];
    for (const line of String(text).split(/\r?\n/)) {
      const p = this._parseInstanceLine(line.trim());
      if (p) out.push(p);
    }
    return out;
  }

  async _ensureInstance() {
    if (!existsSync(this.hmc.command) && !existsSync(this.hmc.jar)) {
      throw new AgentError(CODES.HEADLESSMC_UNAVAILABLE, 'HeadlessMC MCP binary is missing; see docs/headlessmc.md for download instructions.', { expectedExe: this.hmc.command, expectedJar: this.hmc.jar });
    }
    await this._ensureClient();
    const existing = await this._listInstances();
    const mine = existing.find((i) => i.running && i.controllable && i.profile && i.profile.toLowerCase() === String(this.profile).toLowerCase());
    if (mine) {
      this.instance = mine.id;
      this.gamePid = mine.pid;
      this.logger.info(`reusing running HeadlessMC instance ${mine.id} (pid ${mine.pid})`);
      await this._waitForMenu(20000).catch(() => {});
      return { ...mine, reused: true };
    }
    const mods = this._prepareExtraMods();
    this._writeHeadlessOptions();
    const t0 = Date.now();
    this.logger.info(`launching HeadlessMC client ${this.hmc.loader} ${this.hmc.mcVersion} (profile ${this.profile}, headless=${this.hmc.headless}, offline=${this.hmc.offline})`);
    const text = await this._tool(
      'launch_client',
      {
        version: this.hmc.mcVersion,
        loader: this.hmc.loader,
        profile: this.profile,
        headless: !!this.hmc.headless,
        offline: !!this.hmc.offline,
        // Per-server override (config/servers.json "host:port".jvmArgs), falling back to the global HeadlessMC JVM args.
        jvmArgs: this.serverConfig.jvmArgs || this.hmc.jvmArgs,
        timeoutSeconds: this.hmc.launchTimeoutSeconds,
      },
      { timeoutMs: (this.hmc.launchTimeoutSeconds + 30) * 1000 },
    );
    const m = text.match(/instance (\S+):/);
    const pidM = text.match(/\bpid (\d+)/);
    const launchMs = Date.now() - t0;
    this.logger.info(`HeadlessMC launch_client finished in ${launchMs}ms`, { instance: m?.[1] || null, pid: pidM?.[1] || null });
    if (!m) {
      throw new AgentError(CODES.HEADLESSMC_LAUNCH_FAILED, truncate(`launch_client did not report an instance: ${text}`, 1200), { hmcOutput: truncate(text, 8000), launchMs });
    }
    this.instance = m[1];
    this.gamePid = pidM ? Number(pidM[1]) : null;
    this.launchInfo = { at: new Date().toISOString(), durationMs: launchMs, instance: this.instance, pid: this.gamePid, profile: this.profile, mods };
    const menu = await this._waitForMenu(60000).catch((e) => ({ ready: false, error: e.message }));
    this.launchInfo.menu = menu;
    this.logger.info(`HeadlessMC client menu check`, menu);
    return { id: this.instance, pid: this.gamePid, running: true, controllable: true, profile: this.profile, raw: text, menu };
  }

  /* ------------------------------- lifecycle ------------------------------ */

  prepareRejoin(decision, serverConfig) {
    this.decision = decision;
    this.serverConfig = serverConfig;
    this.baseExtraMods = [...(this.hmc.extraMods || []), ...(serverConfig.clientMods || [])];
    this.extraMods = [...this.baseExtraMods];
    this.lastError = null;
    this.connectedAt = null;
    this.bridge.reset();
  }

  async connect({ host, port = 25565, clientMods = [], timeoutMs } = {}) {
    this.host = host;
    this.port = port;
    this.extraMods = clientMods?.length
      ? [...new Set([...this.baseExtraMods, ...clientMods])]
      : [...this.baseExtraMods];
    await this.nav?.dispose?.();
    this.nav = null;
    const t0 = Date.now();
    const inst = await this._ensureInstance();
    this.bridge.reset();
    this.bridge.expectedPid = this.gamePid;
    // If the client is already in a world (e.g. previous session), leave it first.
    try {
      const st = await this.state();
      if (st.inWorld) {
        this.logger.info('HeadlessMC client is already in a world; disconnecting before joining the new server');
        await this._tool('disconnect', { instance: inst.id }, { timeoutMs: 20000 }).catch(() => {});
        await sleep(1500);
      }
    } catch {
      /* ignore */
    }
    await this._tool('connect', { instance: inst.id, host, port: Number(port) }, { timeoutMs: 30000 });
    const connectTimeout = timeoutMs ? Math.ceil(timeoutMs / 1000) : this.hmc.connectTimeoutSeconds;
    try {
      const r = await this._tool('wait_for', { instance: inst.id, condition: 'in_world', timeoutSeconds: connectTimeout }, { timeoutMs: (connectTimeout + 20) * 1000 });
      this.logger.info(`HeadlessMC client joined ${host}:${port} in ${Date.now() - t0}ms`, { result: truncate(r, 200) });
    } catch (e) {
      // Gather state + logs for diagnostics
      const logs = await this._tool('instance_log', { instance: inst.id, lines: 80 }, { timeoutMs: 15000 }).catch(() => '');
      const stateText = await this._tool('get_state', { instance: inst.id }, { timeoutMs: 10000 }).catch(() => '');
      this.lastError = e.message;
      throw new AgentError(
        CODES.CONNECT_FAILED,
        `Real HeadlessMC client (instance ${inst.id}) failed to join ${host}:${port}: ${truncate(e.message, 500)}`,
        { stage: 'join', instance: inst.id, pid: this.gamePid, hmcState: truncate(stateText, 2000), instanceLogTail: truncate(String(logs), 4000) },
      );
    }
    this.connected = true;
    this.inWorld = true;
    this.connectedAt = new Date().toISOString();
    // wait until the "ReceivingLevelScreen"/loading screen closes so state/observe see the real world
    const loadDeadline = Date.now() + 25000;
    let loaded = false;
    while (Date.now() < loadDeadline) {
      try {
        const raw = await this._rawState();
        if (raw.inWorld && !raw.screen) {
          loaded = true;
          break;
        }
      } catch {
        /* retry */
      }
      await sleep(400);
    }
    this.logger.info(`HeadlessMC world load wait: ${loaded ? 'world visible (screen=null)' : 'timeout (still on loading screen)'}`);
    const respawn = await this._respawnIfDead();
    const baritone = await this._detectBaritone(inst.id);
    const bridge = await this.bridge.discover({ expectedPid: this.gamePid }).catch((e) => ({ available: false, reason: e.message }));
    if (bridge.available) {
      this.baritone.bridgeLoaded = true;
      this.logger.info(`Client bridge API connected on 127.0.0.1:${bridge.port} (v${bridge.version})`);
    }
    this.nav = this._createNavigator();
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
      reusedClient: !!inst.reused,
      respawn,
      baritone,
      clientBridge: bridge,
      launch: this.launchInfo,
      state: await this.state().catch(() => null),
    };
  }

  /**
   * A real client that logged out while dead (or died while loading) comes back on
   * the death screen. Respawn through HMC-Specifics `respawn now` (falling back to
   * clicking the Respawn GUI button) so navigation/observation sees a live player.
   */
  async _respawnIfDead(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let actions = [];
    let last = null;
    while (Date.now() < deadline) {
      let raw;
      try {
        raw = await this._rawState();
      } catch {
        await sleep(400);
        continue;
      }
      last = raw;
      const screenName = String(raw?.screen || '');
      const dead = !!raw?.dead || /Death/i.test(screenName);
      if (!dead) {
        if (raw?.inWorld && !raw?.screen) {
          if (actions.length) this.logger.info('HeadlessMC client respawned', actions);
          return { respawned: actions.length > 0, actions };
        }
        await sleep(400);
        continue;
      }
      let action = null;
      try {
        const out = await this._tool('game_command', { instance: this.instance, command: 'respawn now', timeoutSeconds: 8 }, { timeoutMs: 12000 });
        action = { kind: 'respawn now', output: truncate(String(out), 200) };
      } catch (e) {
        action = { kind: 'respawn now', error: truncate(e.message, 200) };
      }
      actions.push(action);
      await sleep(1200);
      if (actions.length >= 2) {
        try {
          const scr = await this._screenRaw();
          const el = (scr?.elements || []).find((x) => x.enabled !== false && /respawn|重生/i.test(String(x.text || x.message || '')));
          if (el) {
            await this._tool('click', { instance: this.instance, elementId: el.id, button: 0 }, { timeoutMs: 12000 }).catch(() => {});
            actions.push({ kind: 'click respawn', elementId: el.id });
            await sleep(1200);
          }
        } catch {
          /* retry loop */
        }
      }
    }
    this.logger.warn('HeadlessMC client still dead after respawn attempts', actions);
    return { respawned: false, actions, dead: !!last?.dead, screen: last?.screen ?? null };
  }

  /** Detect whether Baritone actually loaded in this client instance from the startup log. */
  async _detectBaritone(instance = this.instance) {
    const jar = this._baritoneModJar();
    this.baritone.installed = !!jar;
    this.baritone.jar = jar || this.baritone.jar;
    this.baritone.loaded = false;
    this.baritone.version = null;
    this.baritone.bridgeLoaded = false;
    this.baritone.warmupReady = false;
    this.baritone.warmupStatus = null;
    this.baritone.lastError = null;
    try {
      const log = await this._tool('instance_log', { instance, lines: 500 }, { timeoutMs: 15000 });
      const text = String(log);
      const modLine = text.match(/Baritone\s+([0-9][0-9A-Za-z._+-]*)\s+\(baritoe\)/);
      const boot = /Loading Baritone|\[Baritone\]|BaritoneMixinConnector|baritone\/Baritone/i.test(text);
      if (modLine || boot) {
        this.baritone.loaded = true;
        this.baritone.version = modLine ? modLine[1] : 'unknown';
      } else {
        this.baritone.lastError = 'Baritone mod was not found in the client startup log (missing/incompatible jar?)';
      }
      this.baritone.bridgeLoaded = /mc-agent Baritone bridge v|mc-agent client bridge|mc-agent-baritone-bridge|mcagent_baritone_bridge/i.test(text);
      if (/warm-up READY|warm-up skipped|warm-up failed|server level stub initialised/i.test(text)) {
        this.baritone.warmupReady = /warm-up READY|server level stub initialised/i.test(text);
        this.baritone.warmupStatus = this.baritone.warmupReady ? 'ready' : /warm-up skipped/i.test(text) ? 'baritone-absent' : 'failed';
      }
    } catch (e) {
      this.baritone.lastError = e.message;
    }
    this.logger.info('Baritone detection', { loaded: this.baritone.loaded, version: this.baritone.version, jar: this.baritone.jar, bridgeLoaded: this.baritone.bridgeLoaded, warmupReady: this.baritone.warmupReady, error: this.baritone.lastError });
    return { loaded: this.baritone.loaded, version: this.baritone.version, jar: this.baritone.jar, bridgeLoaded: this.baritone.bridgeLoaded, warmupReady: this.baritone.warmupReady, error: this.baritone.lastError };
  }

  /* ------------------------------ observation ----------------------------- */

  async _rawState() {
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client has not been launched/connected yet', { mode: 'headlessmc', backend: 'headlessmc' });
    const { text, json } = await this._jsonTool('get_state', { instance: this.instance }, { timeoutMs: 15000 });
    if (!json) return { inWorld: false, dead: false, screen: null, metrics: {}, rawText: text };
    return json;
  }

  _normalizeState(raw) {
    const m = raw?.metrics || {};
    let position = parsePosition(m['player.position']);
    if (!position && m['player.position'] !== undefined) position = m['player.position'];
    const serverAddress = m['server.address'] ?? null;
    const blockPosition = position && typeof position.x === 'number'
      ? { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
      : null;
    const yawDeg = typeof position?.yaw === 'number' ? Math.round(position.yaw * 100) / 100 : null;
    const pitchDeg = typeof position?.pitch === 'number' ? Math.round(position.pitch * 100) / 100 : null;
    const dim = m['world.dimension'] ?? null;
    const gameMode = m['player.gamemode'] ?? null;
    const difficulty = m['world.difficulty'] ?? null;
    const serverBrand = m['server.brand'] ?? null;
    return {
      inWorld: !!raw?.inWorld,
      dead: !!raw?.dead,
      screen: raw?.screen ?? null,
      dimension: dim,
      serverAddress,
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
      experience: m['player.xp'] !== undefined && m['player.xp'] !== null ? { level: m['player.xp'], points: null, progress: null } : null,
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

  async _requireBridge(capability) {
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    const ok = await this.bridge.ensureAvailable();
    if (!ok) {
      throw new AgentError(
        CODES.UNSUPPORTED_BY_MODE,
        `Capability "${capability}" in headlessmc mode requires the MinecraftAgentMux client bridge mod (mcagent_baritone_bridge >= 0.2.0). Rebuild with "npm run build:baritone-bridge" and reconnect.`,
        { mode: 'headlessmc', backend: 'headlessmc', capability, supported: false, bridgeError: this.bridge.lastError },
      );
    }
    return this.bridge;
  }

  async status() {
    const d = this.describe();
    if (!this.client || !this.instance) {
      return { ...d, capabilities: this.capabilities(), hmcBinary: this.hmc.runtime, hmcDataDir: path.join(this._homePaths().xdgData, 'headlessmc') };
    }
    let st = null;
    try {
      st = await this.state();
    } catch (e) {
      d.error = e.message;
    }
    return { ...d, connected: st?.connected ?? false, inWorld: st?.inWorld ?? false, screen: st?.screen ?? null, state: st, capabilities: this.capabilities(), hmcDataDir: path.join(this._homePaths().xdgData, 'headlessmc') };
  }

  _bridgeState(state) {
    this.inWorld = !!state.inWorld;
    this.lastState = state;
    return {
      ...state,
      backend: 'headlessmc', mode: 'headlessmc', adapter: null,
      instance: this.instance, pid: this.gamePid, profile: this.profile,
      host: this.host, port: this.port, connectedAt: this.connectedAt,
      connected: this.connected && (this.inWorld || !!state.dead),
      dimension: state.game?.dimension ?? null,
      gameMode: state.game?.gameMode ?? null,
      playerName: state.username ?? null,
      capabilities: this.capabilities(),
    };
  }

  async state() {
    if (!this.instance) {
      return { backend: 'headlessmc', mode: 'headlessmc', inWorld: false, connected: false, capabilities: this.capabilities() };
    }
    if (await this.bridge.ensureAvailable().catch(() => false)) {
      try {
        return this._bridgeState(await this.bridge.state());
      } catch (e) {
        this.logger.warn('bridge /state failed, falling back to HMC get_state', e.message);
      }
    }
    const raw = await this._rawState();
    this.lastState = raw;
    this.inWorld = !!raw?.inWorld;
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
      connected: this.connected && (this.inWorld || normalized.dead),
      connectedAt: this.connectedAt,
      ...normalized,
      metrics: raw?.metrics || {},
      capabilities: this.capabilities(),
    };
  }

  async screen() {
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    const [hmcRes, containerRes] = await Promise.all([
      this._jsonTool('get_screen', { instance: this.instance }, { timeoutMs: 15000 }).catch(() => ({ text: '', json: null })),
      this.bridge.ensureAvailable().then((ok) => (ok ? this.bridge.container().catch(() => null) : null)).catch(() => null),
    ]);
    const json = hmcRes?.json;
    const out = {
      backend: 'headlessmc',
      mode: 'headlessmc',
      screen: containerRes?.open ? containerRes.screen : (json?.screen ?? null),
      open: !!containerRes?.open,
      class: json?.class ?? null,
      elements: json?.elements || [],
    };
    if (containerRes) {
      out.menuType = containerRes.menuType;
      out.windowId = containerRes.windowId;
      out.title = containerRes.title;
      out.containerSlotCount = containerRes.containerSlotCount;
      out.totalSlots = containerRes.totalSlots;
      out.slots = containerRes.slots;
      out.carried = containerRes.carried;
      out.selectedSlot = containerRes.selectedSlot;
    }
    if (!out.screen && !out.open) out.note = 'no screen open: the client is in the world (no GUI)';
    return out;
  }

  async _renderText(ms = 250) {
    try {
      const text = await this._tool('game_command', { instance: this.instance, command: `render ${ms} -t`, timeoutSeconds: Math.max(5, Math.ceil(ms / 1000) + 5) }, { timeoutMs: 20000 });
      const lines = [];
      for (const line of String(text).split(/\r?\n/)) {
        const m = line.match(/^\{x=([^,]+), y=([^,]+), text=(.*)\}$/);
        if (m) lines.push({ x: Number(m[1]), y: Number(m[2]), text: m[3] });
      }
      return { raw: text, lines, capturedMs: ms };
    } catch (e) {
      return { raw: '', lines: [], capturedMs: ms, error: e.message };
    }
  }

  async observe(args = {}) {
    if (await this.bridge.ensureAvailable().catch(() => false)) {
      try {
        const bObs = await this.bridge.observe({
          radius: clampInt(args.radius, 2, 16, 8),
          entityRadius: clampInt(args.entityRadius, 1, 64, 16),
          includeBlocks: args.includeBlocks !== false,
          includeEntities: args.includeEntities !== false,
          includeInventory: args.includeInventory !== false,
          chatLimit: clampInt(args.chatLimit, 0, 50, 5),
        });
        const includeRender = args.includeRender === true;
        const rendered = includeRender ? await this._renderText(clampInt(args.renderMs, 50, 2000, 250)) : null;
        const renderedText = rendered ? rendered.lines.map((l) => l.text) : [];
        return {
          backend: 'headlessmc',
          mode: 'headlessmc',
          adapter: null,
          observedAt: bObs.observedAt || new Date().toISOString(),
          state: this._bridgeState(bObs.state),
          ...(bObs.nearbyBlocks ? { nearbyBlocks: bObs.nearbyBlocks } : {}),
          ...(bObs.nearbyEntities ? { nearbyEntities: bObs.nearbyEntities } : {}),
          ...(bObs.inventory ? { inventory: bObs.inventory } : {}),
          ...(bObs.chat ? { chat: bObs.chat } : {}),
          ...(rendered ? { renderedText: { capturedMs: rendered.capturedMs, lines: rendered.lines, texts: renderedText, raw: truncate(rendered.raw, 6000) } } : {}),
        };
      } catch (e) {
        this.logger.warn('bridge /observe failed, falling back to HMC observe', e.message);
      }
    }
    const state = await this.state();
    const screen = await this.screen();
    const includeRender = args.includeRender !== false;
    const rendered = includeRender ? await this._renderText(clampInt(args.renderMs, 50, 2000, 250)) : null;
    const renderedText = rendered ? rendered.lines.map((l) => l.text) : [];
    const chatCandidates = renderedText.filter((t) => /^</.test(t) || /^\[/.test(t) || /chat|joined|left|whisper/i.test(t));
    return {
      backend: 'headlessmc',
      mode: 'headlessmc',
      observedAt: new Date().toISOString(),
      state,
      screen,
      renderedText: rendered
        ? { capturedMs: rendered.capturedMs, lines: rendered.lines, texts: renderedText, raw: truncate(rendered.raw, 6000), ...(rendered.error ? { error: rendered.error } : {}) }
        : null,
      chatFromRender: chatCandidates.slice(-20),
      notes: [
        'Client bridge API is not active; falling back to HMC-Specifics screen/renderedText observation.',
      ],
    };
  }

  async inventory() {
    const br = await this._requireBridge('inventory');
    const res = await br.inventory();
    const enrich = (it) => {
      if (!it || !it.name) return it;
      const info = describeItem(it.name);
      return {
        ...it,
        ...(it.zhName || info.zhName ? { zhName: it.zhName || info.zhName } : {}),
        ...(it.description || info.description ? { description: it.description || info.description } : {}),
      };
    };
    return {
      ok: true,
      backend: 'headlessmc',
      mode: 'headlessmc',
      ...res,
      ...(Array.isArray(res.items) ? { items: res.items.map(enrich) } : {}),
      ...(Array.isArray(res.armor) ? { armor: res.armor.map(enrich) } : {}),
      ...(res.offhand ? { offhand: enrich(res.offhand) } : {}),
    };
  }

  async container() {
    const br = await this._requireBridge('container');
    const res = await br.container();
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async closeContainer() {
    const br = await this._requireBridge('container');
    const res = await br.containerClose();
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async findBlocks(args = {}) {
    const br = await this._requireBridge('findBlocks');
    const raw = args.blocks !== undefined ? args.blocks : args.block;
    const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[,\s]+/);
    const blocks = [...new Set(arr.map(normalizeItemName).filter(Boolean))];
    if (!blocks.length) throw new AgentError(CODES.INVALID_ARGS, 'blocks (array or name) is required');
    const res = await br.findBlocks({ blocks, radius: clampInt(args.radius, 1, 64, 24), maxCount: clampInt(args.maxCount, 1, 256, 32) });
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async blocksAt(args = {}) {
    const br = await this._requireBridge('findBlocks');
    const res = await br.blocksAt(args);
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async blocksBox(args = {}) {
    const br = await this._requireBridge('findBlocks');
    const res = await br.blocksBox(args);
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async equip(args = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const br = await this._requireBridge('interact');
    const res = await br.interact({ action: 'equip', item: args.item, slot: args.slot, destination: args.destination || 'hand' });
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async recipes({ item } = {}) {
    const br = await this._requireBridge('recipes');
    const wanted = normalizeItemName(item);
    if (!wanted) throw new AgentError(CODES.INVALID_ARGS, 'item is required');
    const res = await br.recipes({ item: wanted });
    const smelting = res.smelting?.length ? res.smelting : smeltingRecipesFor(wanted);
    return { ok: true, backend: 'headlessmc', mode: 'headlessmc', item: wanted, crafting: res.crafting || [], smelting };
  }

  async craftAtMenu({ item, count = 1, recipeId = null } = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const br = await this._requireBridge('craft');
    const res = await br.craft({ item: normalizeItemName(item), count: clampInt(count, 1, 64, 1), ...(recipeId ? { recipeId } : {}) });
    return { backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async screenshot(args = {}) {
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    const name = String(args.name || `hmc-${Date.now()}.png`).replace(/[^A-Za-z0-9._-]/g, '_');
    const file = path.join(this.config.screenshotsDir, name.endsWith('.png') ? name : `${name}.png`);
    mkdirSync(this.config.screenshotsDir, { recursive: true });
    let text;
    let failed = null;
    try {
      text = await this._tool('game_command', { instance: this.instance, command: `screenshot ${shellQuote(file)} --timeout 8`, timeoutSeconds: 12 }, { timeoutMs: 20000 });
    } catch (e) {
      failed = e;
      text = e.details?.hmcText || e.message;
    }
    if (!failed && existsSync(file) && statSync(file).size > 0) {
      const bytes = statSync(file).size;
      let width = null;
      let height = null;
      try {
        const b = readFileSync(file);
        if (b.length > 24 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
          width = b.readUInt32BE(16);
          height = b.readUInt32BE(20);
        }
        return { backend: 'headlessmc', mode: 'headlessmc', available: true, saved: true, path: file, bytes, width, height, base64: b.toString('base64'), hmcOutput: text };
      } catch (e) {
        throw new AgentError(CODES.ACTION_FAILED, `Screenshot file was written but could not be read: ${e.message}`, { path: file });
      }
    }
    const out = String(text || '');
    if (/headless|not render|rendering|disabled|only if the game renders|not supported/i.test(out) || failed) {
      throw new AgentError(
        CODES.UNSUPPORTED_BY_MODE,
        'Screenshot is unavailable in HeadlessMC headless mode: LWJGL is patched so nothing is rendered, and HMC-Specifics disables its screenshot command. Use mc_screen (GUI element tree), mc_observe (renderedText from Minecraft\'s font renderer), mc_state and sidecar process/log evidence instead.',
        { mode: 'headlessmc', backend: 'headlessmc', capability: 'screenshot', supported: false, hmcOutput: truncate(out, 1200) },
      );
    }
    throw new AgentError(CODES.ACTION_FAILED, `HMC screenshot command failed: ${truncate(out || 'no output', 800)}`, { mode: 'headlessmc', backend: 'headlessmc' });
  }

  /* -------------------------------- actions ------------------------------- */

  async chat({ message } = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    if (typeof message !== 'string' || !message.trim()) throw new AgentError(CODES.INVALID_ARGS, 'message must be a non-empty string');
    if (message.length > 256) throw new AgentError(CODES.INVALID_ARGS, `message is ${message.length} chars; Minecraft chat limit is 256`);
    if (/[\r\n]/.test(message)) throw new AgentError(CODES.INVALID_ARGS, 'message must be a single line');
    const out = await this._tool('chat', { instance: this.instance, message }, { timeoutMs: 20000 });
    return { backend: 'headlessmc', mode: 'headlessmc', sent: true, asCommand: message.startsWith('/'), message, hmcOutput: truncate(out, 1000), state: await this.state().catch(() => null) };
  }

  async click({ slot, elementId, id, button = 0, mode } = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    if (Number.isInteger(slot) && slot >= 0) {
      const br = await this._requireBridge('click');
      const click = slotClick({ button, mode });
      const res = await br.containerClick({ slot, button: click.button, mode: click.mode });
      return { backend: 'headlessmc', ...res, mode: click.mode, screen: res.container };
    }
    const eid = elementId ?? id;
    if (!Number.isInteger(eid)) throw new AgentError(CODES.INVALID_ARGS, 'Provide slot (inventory/container slot index) or elementId (GUI widget id from mc_screen)');
    const out = await this._tool('click', { instance: this.instance, elementId: eid, button: clampInt(button, 0, 1, 0) }, { timeoutMs: 20000 });
    let newScreen = null;
    const idx = out.lastIndexOf('Screen now:');
    if (idx >= 0) newScreen = extractJson(out.slice(idx + 'Screen now:'.length));
    const screen = newScreen ? { screen: newScreen.screen ?? null, class: newScreen.class ?? null, elements: newScreen.elements || [] } : await this.screen().catch(() => null);
    return { backend: 'headlessmc', mode: 'headlessmc', clicked: true, elementId: eid, button: clampInt(button, 0, 1, 0), hmcOutput: truncate(out, 1500), screen };
  }

  async setText({ id, elementId, text } = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    const eid = elementId ?? id;
    if (!Number.isInteger(eid)) throw new AgentError(CODES.INVALID_ARGS, 'elementId (text field id from mc_screen elements[].id) is required');
    if (typeof text !== 'string') throw new AgentError(CODES.INVALID_ARGS, 'text must be a string');
    const out = await this._tool('set_text', { instance: this.instance, elementId: eid, text }, { timeoutMs: 20000 });
    return { backend: 'headlessmc', mode: 'headlessmc', set: true, elementId: eid, text, hmcOutput: truncate(out, 1000) };
  }

  async pressKey({ key } = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    if (typeof key !== 'string' || !key.trim()) throw new AgentError(CODES.INVALID_ARGS, 'key is required, e.g. "escape" or "enter" (see HMC-Specifics key command)');
    const out = await this._tool('press_key', { instance: this.instance, key: key.trim() }, { timeoutMs: 20000 });
    // GUI changes happen on a later client tick; wait briefly so the returned screen is the new one.
    await sleep(350);
    return { backend: 'headlessmc', mode: 'headlessmc', pressed: true, key: key.trim(), hmcOutput: truncate(out, 1000), screen: await this.screen().catch(() => null) };
  }

  async wait({ ms, ticks } = {}) {
    const duration = waitDuration({ ms, ticks });
    await sleep(duration.waitedMs);
    return { backend: 'headlessmc', mode: 'headlessmc', ...duration, state: await this.state() };
  }

  async look(args = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const br = await this._requireBridge('look');
    const res = await br.look(args);
    return { backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  async interact(args = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const br = await this._requireBridge('interact');
    const res = await br.interact(args);
    return { backend: 'headlessmc', mode: 'headlessmc', ...res };
  }

  /**
   * Move by holding keyboard movement keys through HMC-Specifics' `key` command.
   * Keys are pressed with `-indefinite` and released in a finally block.
   */
  async move(args = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    const { ticks, durationMs, controls } = movement(args);
    const { forward, strafe, jump, sprint, sneak } = controls;
    const keys = [];
    if (forward > 0) keys.push('w');
    if (forward < 0) keys.push('s');
    if (strafe > 0) keys.push('a'); // positive = left
    if (strafe < 0) keys.push('d');
    if (jump) keys.push('space');
    if (sprint) keys.push('left.control');
    if (sneak) keys.push('left.shift');
    if (Number.isFinite(args.yaw) || Number.isFinite(args.pitch)) {
      await this.look({ yaw: args.yaw, pitch: args.pitch });
    }
    const beforeState = await this.state().catch(() => ({}));
    const before = beforeState.position || null;
    const healthBefore = beforeState.health ?? null;
    const keyCmd = async (cmd) => {
      const out = await this._tool('game_command', { instance: this.instance, command: cmd, timeoutSeconds: 8 }, { timeoutMs: 15000 });
      if (/Failed to find key|Unknown|Exception|not found/i.test(out)) throw new AgentError(CODES.ACTION_FAILED, `HMC key command failed (${cmd}): ${truncate(out, 300)}`, { hmcOutput: truncate(out, 1000) });
      return out;
    };
    const pressed = [];
    try {
      for (const k of keys) {
        if (args.signal?.aborted) break;
        await keyCmd(`key ${k} -indefinite`);
        pressed.push(k);
      }
      if (args.signal instanceof AbortSignal) {
        await delay(durationMs, undefined, { signal: args.signal }).catch((err) => {
          if (err.name !== 'AbortError') throw err;
        });
      } else await sleep(durationMs);
    } finally {
      for (const k of pressed.reverse()) {
        await keyCmd(`key ${k} -release`).catch((e) => this.logger.warn('key release failed', { key: k, error: e.message }));
      }
    }
    await sleep(150);
    const state = await this.state().catch(() => null);
    const after = state?.position || null;
    let movedDistance = null;
    let horizontalDistance = null;
    let movedUp = null;
    let delta = null;
    if (before && after && typeof before.x === 'number' && typeof after.x === 'number') {
      movedDistance = Math.round(Math.hypot(after.x - before.x, after.y - before.y, after.z - before.z) * 1000) / 1000;
      horizontalDistance = Math.round(Math.hypot(after.x - before.x, after.z - before.z) * 1000) / 1000;
      movedUp = Math.round((after.y - before.y) * 1000) / 1000;
      delta = {
        x: Math.round((after.x - before.x) * 1000) / 1000,
        y: Math.round((after.y - before.y) * 1000) / 1000,
        z: Math.round((after.z - before.z) * 1000) / 1000,
      };
    }
    const healthAfter = state?.health ?? null;
    return {
      ok: true,
      backend: 'headlessmc',
      position: after,
      delta,
      healthBefore,
      healthAfter,
      health: healthAfter,
      tookDamage: typeof healthBefore === 'number' && typeof healthAfter === 'number' ? healthAfter < healthBefore : false,
      mode: 'headlessmc',
      method: 'HMC-Specifics key commands (press/hold/release)',
      ticks, durationMs, keys, controls,
      onGround: state?.onGround ?? null,
      start: before,
      end: after,
      movedDistance,
      horizontalDistance,
      movedUp,
      note: 'Position delta is measured from get_state metrics before/after the key hold. Keyboard movement depends on the game window receiving HMC keyboard input; check movedDistance.',
      state,
    };
  }

  async gameCommand({ command, timeoutSeconds = 30 } = {}) {
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc' });
    if (typeof command !== 'string' || !command.trim()) throw new AgentError(CODES.INVALID_ARGS, 'command is required (HMC-Specifics command line, e.g. "metrics tps ping" or "render 200 -t")');
    const sec = clampInt(timeoutSeconds, 1, 300, 30);
    const out = await this._tool('game_command', { instance: this.instance, command, timeoutSeconds: sec }, { timeoutMs: (sec + 15) * 1000 });
    return { backend: 'headlessmc', mode: 'headlessmc', command, hmcOutput: out, json: extractJson(out) };
  }

  async logs({ lines = 80, filter } = {}) {
    const n = clampInt(lines, 1, 500, 80);
    const res = { backend: 'headlessmc', mode: 'headlessmc', lines: n };
    if (this.instance) {
      try {
        const args = { instance: this.instance, lines: n };
        if (filter) args.filter = String(filter);
        res.instanceLog = await this._tool('instance_log', args, { timeoutMs: 15000 });
      } catch (e) {
        res.instanceLogError = e.message;
      }
    }
    if (this.instance && await this.bridge.ensureAvailable().catch(() => false)) {
      try {
        const ch = await this.bridge.chat({ lines: n });
        res.chatLog = ch.chatLog || [];
      } catch {
        /* best effort */
      }
    }
    res.mcpStderrTail = this.stderrTail.slice(-n);
    return res;
  }

  /* ----------------------- high-level navigation ----------------------- */

  get navigationRegistry() {
    return this.hmc.mcVersion ? minecraftData(this.hmc.mcVersion) : null;
  }

  get driver() {
    return this.nav;
  }

  _requireDriver() {
    return this._requireNav();
  }

  _checkNavigationSession() {
    if (!this.instance) throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running; connect first', { mode: 'headlessmc', backend: 'headlessmc' });
  }

  async digWithStance({ signal, ...args }) {
    const instance = this.instance;
    const setShift = (flag) => this._tool('game_command',
      { instance, command: 'key left.shift ' + flag, timeoutSeconds: 5 }, { timeoutMs: 8000 });
    try {
      const out = await setShift('-indefinite');
      if (/Failed to find key|Unknown|Exception|not found/i.test(out)) throw new AgentError(CODES.ACTION_FAILED, 'Sneak key unavailable');
      if (signal.aborted || instance !== this.instance) throw new AgentError(CODES.CANCELLED, 'Harvest interrupted');
      return await this.interact(args);
    } finally {
      await setShift('-release').catch((error) => this.logger.warn('Harvest key release failed', error.message));
    }
  }

  async releaseNavigationControls(taskId) {
    if (taskId && this.bridge.available) await this.bridge.interact({ action: 'cancel_dig', taskId }, 5000);
  }

  async rawTool({ tool, args = {} } = {}) {
    if (typeof tool !== 'string' || !tool.trim()) throw new AgentError(CODES.INVALID_ARGS, 'tool is required (e.g. "game_command", "instance_log", "list_instances", "hmc")');
    const allowed = new Set(['get_state', 'get_screen', 'click', 'set_text', 'press_key', 'chat', 'connect', 'disconnect', 'wait_for', 'game_command', 'instance_log', 'list_instances', 'list_profiles', 'hmc', 'hmc_job', 'stop_instance', 'launch_client', 'start_server', 'server_command']);
    if (!allowed.has(tool)) throw new AgentError(CODES.INVALID_ARGS, `Tool "${tool}" is not allowed through mc_backend_raw. Allowed: ${[...allowed].join(', ')}`);
    const a = { ...(args || {}) };
    if (this.instance && !['launch_client', 'list_instances', 'hmc', 'hmc_job', 'start_server', 'server_command', 'list_profiles'].includes(tool) && a.instance === undefined) a.instance = this.instance;
    const out = await this._tool(tool, a, { timeoutMs: 120000, raw: true });
    return { backend: 'headlessmc', mode: 'headlessmc', tool, isError: out.isError, text: out.text, json: extractJson(out.text) };
  }

  /* ------------------------------ shutdown -------------------------------- */

  async _waitForExit(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const list = await this._listInstances();
        const mine = list.find((i) => i.id === this.instance);
        if (!mine || !mine.running) return true;
      } catch {
        return true; // MCP gone => treat as exited
      }
      await sleep(500);
    }
    return false;
  }

  async cleanupFailedConnect() {
    // A profile may have been running before this attempt. Only stop a JVM we launched.
    if (this.launchInfo) return this.disconnect({ shutdown: true });
    await this.client?.close().catch(() => {});
    await this.transport?.close?.().catch(() => {});
    this.bridge.reset();
  }

  async disconnect({ force = false, keepClient = false, shutdown = false } = {}) {
    const wasConnected = this.connected;
    const instance = this.instance;
    const keep = !shutdown && (keepClient || this.hmc.keepClientOnDisconnect);
    await this.nav?.dispose?.();
    this.nav = null;
    let stopped = false;
    let forced = false;
    let instanceLogTail = null;
    if (this.client && instance) {
      try {
        if (this.inWorld) await this._tool('disconnect', { instance }, { timeoutMs: 15000 }).catch(() => {});
      } catch {
        /* ignore */
      }
      if (!keep) {
        try {
          await this._tool('stop_instance', { instance, force: !!force }, { timeoutMs: 20000 });
        } catch (e) {
          this.logger.warn('stop_instance failed', e.message);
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
          instanceLogTail = truncate(await this._tool('instance_log', { instance, lines: 25 }, { timeoutMs: 8000 }), 1500);
        } catch {
          /* ignore */
        }
      }
    }
    // If we stopped the client, close the headlessmc-mcp child process too.
    if (!keep) {
      try {
        await this.client?.close();
      } catch {
        /* ignore */
      }
      try {
        await this.transport?.close?.();
      } catch {
        /* ignore */
      }
      this.client = null;
      this.transport = null;
      // Last resort: kill the game JVM if it is still alive
      if (!stopped && this.launchInfo && this.gamePid) {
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
    const out = { backend: 'headlessmc', disconnected: true, wasConnected, instance, pid: this.gamePid, stopped, forcedKill: forced, clientKeptRunning: keep, instanceLogTail };
    if (!keep) {
      this.bridge?.reset?.();
      this.instance = null;
      this.gamePid = null;
      this.host = null;
      this.port = null;
    }
    return out;
  }

  async shutdown() {
    return this.disconnect({ force: false });
  }
}
