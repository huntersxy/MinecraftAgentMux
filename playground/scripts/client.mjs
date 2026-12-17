#!/usr/bin/env node
/**
 * Visible GUI Minecraft client launcher for the playground (NeoForge 1.21.1).
 *
 * Reuses the already-cached Minecraft 1.21.1 + NeoForge 21.1.268 client files
 * from the project-local HeadlessMC cache (.hmc-home/mc) through junctions, but
 * runs as an independent, normal graphical client:
 *
 *   - profile/game dir: playground/client/.minecraft (mods/config/options/saves)
 *   - offline account: Boss (UUID derived from OfflinePlayer:Boss)
 *   - real LWJGL window (NVIDIA GPU), configurable -Xmx (default 1792M)
 *   - auto-joins 127.0.0.1:25565 via --quickPlayMultiplayer
 *
 * Usage:
 *   node playground/scripts/client.mjs start [--port 25565] [--username Boss]
 *        [--heap 1792M] [--width 1600] [--height 900] [--no-quickplay]
 *   node playground/scripts/client.mjs stop
 *   node playground/scripts/client.mjs status
 *   node playground/scripts/client.mjs logs [lines]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLAY = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLIENT = path.join(PLAY, 'client');
const GAME_DIR = path.join(CLIENT, '.minecraft');
const RUN = path.join(PLAY, 'run');
const LOGS = path.join(RUN, 'logs');
const PIDS = path.join(RUN, 'pids');
const CONSOLE_LOG = path.join(LOGS, 'client-console.log');
const PID_FILE = path.join(PIDS, 'client.json');
const NEOFORGE_VERSION = '21.1.268';
const MC_VERSION = '1.21.1';

function ensureDirs() {
  for (const d of [RUN, LOGS, PIDS]) fs.mkdirSync(d, { recursive: true });
}

function resolveJava() {
  const candidates = [];
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', 'java.exe'));
  candidates.push('C:/Program Files/Eclipse Adoptium/jdk-21.0.12.8-hotspot/bin/java.exe');
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return 'java';
}

function jarTool(java) {
  const j = path.join(path.dirname(java), 'jar.exe');
  return fs.existsSync(j) ? j : 'jar';
}

export function offlineUuid(name) {
  const md5 = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  md5[6] = (md5[6] & 0x0f) | 0x30;
  md5[8] = (md5[8] & 0x3f) | 0x80;
  const hex = md5.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const posix = (p) => p.replace(/\\/g, '/');

function readPid() {
  try {
    return JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function tail(file, n = 40) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n).join('\n');
  } catch {
    return '(no log yet)';
  }
}

/** Evaluate Minecraft version-JSON rule list for this machine. */
function rulesAllow(rules, features) {
  if (!rules || rules.length === 0) return true;
  let allowed = false;
  for (const r of rules) {
    let match = true;
    if (r.os?.name) {
      if (r.os.name === 'windows') match = process.platform === 'win32';
      else if (r.os.name === 'osx') match = process.platform === 'darwin';
      else if (r.os.name === 'linux') match = process.platform === 'linux';
      else match = false;
    }
    if (match && r.os?.arch) {
      const arch = process.arch; // x64 / ia32 / arm64
      if (r.os.arch === 'x86') match = arch === 'ia32';
      else if (r.os.arch === 'x86_64' || r.os.arch === 'amd64') match = arch === 'x64';
      else if (r.os.arch === 'arm64') match = arch === 'arm64';
    }
    if (match && r.os?.version) {
      try {
        match = new RegExp(r.os.version).test(process.getSystemVersion?.() || '');
      } catch {
        match = true;
      }
    }
    if (match && r.features) {
      for (const [k, v] of Object.entries(r.features)) {
        if (!!features[k] !== !!v) {
          match = false;
          break;
        }
      }
    }
    if (match) allowed = r.action === 'allow';
  }
  return allowed;
}

function libraryPath(lib, libDir) {
  const art = lib.downloads?.artifact;
  if (art?.path) return path.join(libDir, ...art.path.split('/'));
  // construct from Maven coordinates: group:artifact:version[:classifier][@ext]
  const [coords, ext = 'jar'] = lib.name.split('@');
  const parts = coords.split(':');
  const [group, artifact, version, classifier] = parts;
  const file = `${artifact}-${version}${classifier ? '-' + classifier : ''}.${ext}`;
  return path.join(libDir, ...group.split('.'), artifact, version, file);
}

function artifactRelPath(lib) {
  const art = lib.downloads?.artifact;
  if (art?.path) return art.path;
  const [coords, ext = 'jar'] = lib.name.split('@');
  const [group, artifact, version, classifier] = coords.split(':');
  return [...group.split('.'), artifact, version, `${artifact}-${version}${classifier ? '-' + classifier : ''}.${ext}`].join('/');
}

/** Extract LWJGL native DLLs (windows x64) into .minecraft/natives. */
function ensureNatives(nativeLibs, java) {
  const nativesDir = path.join(GAME_DIR, 'natives');
  const marker = path.join(nativesDir, '.extracted');
  if (fs.existsSync(marker)) return nativesDir;
  fs.mkdirSync(nativesDir, { recursive: true });
  const jar = jarTool(java);
  for (const lib of nativeLibs) {
    const p = libraryPath(lib, path.join(GAME_DIR, 'libraries'));
    if (!fs.existsSync(p)) {
      console.warn(`[client] WARN native jar missing: ${p}`);
      continue;
    }
    const r = spawnSync(jar, ['xf', p], { cwd: nativesDir, stdio: 'ignore', windowsHide: true });
    if (r.status !== 0) throw new Error(`failed to extract natives from ${p} (jar status ${r.status})`);
  }
  // remove metadata dirs/files that are not needed but harmless
  fs.writeFileSync(marker, new Date().toISOString());
  return nativesDir;
}

function buildCommand({ port = 25565, username = 'Boss', heap = '1536M', width = 1280, height = 720, quickPlay = true } = {}) {
  const java = resolveJava();
  const libDir = path.join(GAME_DIR, 'libraries');
  const assetsDir = path.join(GAME_DIR, 'assets');
  const vanilla = JSON.parse(fs.readFileSync(path.join(GAME_DIR, 'versions', MC_VERSION, `${MC_VERSION}.json`), 'utf8'));
  const neo = JSON.parse(fs.readFileSync(path.join(GAME_DIR, 'versions', `neoforge-${NEOFORGE_VERSION}`, `neoforge-${NEOFORGE_VERSION}.json`), 'utf8'));
  const features = {
    is_demo_user: false,
    has_custom_resolution: false,
    has_quick_plays_support: false,
    is_quick_play_singleplayer: false,
    is_quick_play_multiplayer: false,
    is_quick_play_realms: false,
  };
  const allLibs = [...(vanilla.libraries || []), ...(neo.libraries || [])].filter((l) => rulesAllow(l.rules, features));
  const seenPaths = new Set();
  const classpath = [];
  const nativeLibs = [];
  for (const lib of allLibs) {
    const rel = artifactRelPath(lib);
    if (seenPaths.has(rel)) continue;
    seenPaths.add(rel);
    const isNative = /:natives-|-natives-/i.test(lib.name) || /-natives-/i.test(rel);
    if (isNative) {
      // only extract the windows x64 natives (not arm64/x86/macos/linux)
      if (/-natives-windows\.jar$/i.test(rel)) nativeLibs.push(lib);
      continue;
    }
    classpath.push(path.join(libDir, ...rel.split('/')));
  }
  // child version jar (NeoForge copy of the patched client jar)
  const versionJar = path.join(GAME_DIR, 'versions', `neoforge-${NEOFORGE_VERSION}`, `neoforge-${NEOFORGE_VERSION}.jar`);
  classpath.push(versionJar);
  // sanity: every classpath entry exists
  const missing = classpath.filter((p) => !fs.existsSync(p));
  if (missing.length) {
    throw new Error(`missing ${missing.length} client classpath jar(s), e.g. ${missing.slice(0, 3).join(', ')}. Re-run HeadlessMC client install or check .hmc-home/mc/libraries.`);
  }
  const nativesDir = ensureNatives(nativeLibs, java);
  const uuid = offlineUuid(username);
  const subs = {
    natives_directory: posix(nativesDir),
    launcher_name: 'minecraft-agent-mux-playground',
    launcher_version: '0.1.0',
    classpath: classpath.join(';'),
    classpath_separator: ';',
    library_directory: posix(libDir),
    version_name: neo.id,
    auth_player_name: username,
    game_directory: GAME_DIR,
    assets_root: assetsDir,
    game_assets: assetsDir,
    assets_index_name: vanilla.assetIndex?.id || MC_VERSION,
    auth_uuid: uuid,
    auth_access_token: '0',
    auth_session: '0',
    clientid: '',
    auth_xuid: '',
    user_type: 'legacy',
    user_properties: '{}',
    version_type: 'release',
  };
  const subst = (s) => String(s).replace(/\$\{([A-Za-z0-9_]+)\}/g, (m, k) => (k in subs ? String(subs[k]) : m));
  const expandArgs = (arr) => {
    const out = [];
    for (const item of arr || []) {
      if (typeof item === 'string') out.push(subst(item));
      else if (item && rulesAllow(item.rules, features)) {
        if (Array.isArray(item.value)) for (const v of item.value) out.push(subst(v));
        else if (typeof item.value === 'string') out.push(subst(item.value));
      }
    }
    return out;
  };
  const jvmArgs = [
    ...expandArgs(vanilla.arguments?.jvm),
    ...expandArgs(neo.arguments?.jvm),
    '-Xms512M',
    `-Xmx${heap}`,
    '-XX:+UseG1GC',
    '-XX:MaxMetaspaceSize=640M',
    '-XX:ReservedCodeCacheSize=128M',
    '-XX:MaxDirectMemorySize=512M',
    '-Xss512K',
    '-Dfile.encoding=UTF-8',
    '-Dsun.stdout.encoding=UTF-8',
    '-Dsun.stderr.encoding=UTF-8',
  ];
  const gameArgs = [
    ...expandArgs(vanilla.arguments?.game),
    ...expandArgs(neo.arguments?.game),
    '--width',
    String(width),
    '--height',
    String(height),
  ];
  if (quickPlay) gameArgs.push('--quickPlayMultiplayer', `127.0.0.1:${port}`);
  return {
    command: java,
    args: [...jvmArgs, neo.mainClass || vanilla.mainClass, ...gameArgs],
    meta: {
      username,
      uuid,
      port,
      heap,
      width,
      height,
      quickPlay,
      mainClass: neo.mainClass,
      classpathEntries: classpath.length,
      nativesDir,
      version: `neoforge-${NEOFORGE_VERSION}`,
    },
  };
}

async function start(opts = {}) {
  ensureDirs();
  const existing = readPid();
  if (existing && isAlive(existing.pid)) {
    console.log(`[client] already running: pid ${existing.pid}`);
    return 0;
  }
  const { command, args, meta } = buildCommand(opts);
  const logFd = fs.openSync(CONSOLE_LOG, 'w');
  const child = spawn(command, args, { cwd: CLIENT, detached: true, windowsHide: false, stdio: ['ignore', logFd, logFd] });
  child.unref();
  fs.closeSync(logFd);
  const info = {
    pid: child.pid,
    startedAt: new Date().toISOString(),
    consoleLog: CONSOLE_LOG,
    gameDir: GAME_DIR,
    ...meta,
  };
  fs.writeFileSync(PID_FILE, JSON.stringify(info, null, 2));
  console.log(`[client] launching NeoForge ${NEOFORGE_VERSION} GUI client (pid ${child.pid}, user ${meta.username}, -Xmx${meta.heap})`);
  console.log(`[client] game dir: ${GAME_DIR}`);
  if (meta.quickPlay) console.log(`[client] quick-join: 127.0.0.1:${meta.port}`);
  // Give the JVM a moment to confirm it stays alive and starts logging.
  await sleep(2500);
  if (!isAlive(child.pid)) {
    console.error('[client] process exited immediately; console log:');
    console.error(tail(CONSOLE_LOG, 60));
    return 1;
  }
  console.log(`[client] process running (pid ${child.pid}); window appears after mod loading (~30-90s for 10 mods)`);
  console.log(`[client] log: ${CONSOLE_LOG}`);
  return 0;
}

async function stop() {
  ensureDirs();
  const info = readPid();
  if (!info || !isAlive(info.pid)) {
    fs.rmSync(PID_FILE, { force: true });
    console.log('[client] not running');
    return 0;
  }
  const pid = info.pid;
  console.log(`[client] closing window (taskkill /PID ${pid})...`);
  spawnSync('taskkill', ['/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline && isAlive(pid)) await sleep(400);
  if (isAlive(pid)) {
    console.log('[client] still alive; force killing process tree');
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    await sleep(1500);
  }
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
    await sleep(1500);
  }
  const stillAlive = isAlive(pid);
  if (!stillAlive) fs.rmSync(PID_FILE, { force: true });
  console.log(`[client] stopped (pid ${pid} alive=${stillAlive})`);
  return stillAlive ? 1 : 0;
}

function status() {
  ensureDirs();
  const info = readPid();
  const alive = info ? isAlive(info.pid) : false;
  const log = tail(CONSOLE_LOG, 800);
  const lines = log.split('\n');
  const joined = lines.find((l) => /Joined server|joined the game|Connecting to 127\.0\.0\.1/i.test(l)) || '';
  const modsLoaded = lines.filter((l) => /Loading \d+ mods|Found \d+ mods|Mod loading/i.test(l)).pop() || '';
  console.log(`STATUS: ${alive ? 'running' : 'stopped'}`);
  console.log(`pid: ${info?.pid ?? '-'} (alive=${alive})`);
  console.log(`user: ${info?.username ?? '-'} port: ${info?.port ?? '-'} heap: ${info?.heap ?? '-'}`);
  console.log(`game dir: ${GAME_DIR}`);
  if (modsLoaded) console.log(`mods: ${modsLoaded}`);
  if (joined) console.log(`join: ${joined}`);
  console.log(`log: ${CONSOLE_LOG}`);
  return alive ? 0 : 1;
}

const [cmd = 'status', ...rest] = process.argv.slice(2);
function arg(name, fallback) {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : fallback;
}
let code = 0;
if (cmd === 'start') {
  const heap = arg('--heap', process.env.PLAYGROUND_CLIENT_HEAP || '1536M');
  code = await start({
    port: Number(arg('--port', 25565)),
    username: arg('--username', 'Boss'),
    heap,
    width: Number(arg('--width', 1280)),
    height: Number(arg('--height', 720)),
    quickPlay: !rest.includes('--no-quickplay'),
  });
} else if (cmd === 'stop') {
  code = await stop();
} else if (cmd === 'status') {
  code = status();
} else if (cmd === 'logs') {
  console.log(tail(CONSOLE_LOG, Number(rest[0] || 80)));
} else if (cmd === 'command') {
  // Print the launch command (for debugging) without running it.
  const built = buildCommand({ port: Number(arg('--port', 25565)), username: arg('--username', 'Boss'), heap: arg('--heap', '1536M') });
  console.log(JSON.stringify({ command: built.command, args: built.args, meta: built.meta }, null, 2));
} else {
  console.error('usage: node client.mjs <start|stop|status|logs|command> ...');
  code = 2;
}
process.exit(code);
