/**
 * Managed MinecraftAgentMux runtime for the DeepSeek Harness plugin.
 *
 * - Reuses an already-running MinecraftAgentMux (external mode).
 * - Otherwise uses the local checkout when the plugin is linked from this repo
 *   (`useLocalCheckout: true`), or a managed copy under `$DSH_HOME`.
 * - A managed copy is downloaded from the configured tarball URL, unpacked,
 *   dependency-installed with the launcher package manager (or pnpm/npm),
 *   and started with DSH's own Node/Electron runtime, so DSH users only need
 *   to install this plugin.
 * - Exposes owner-authenticated HTTP endpoints under `/api/mc-companion/*`
 *   for the DSH page (status/start/stop/update/settings + same-origin proxy
 *   to the new layer/context/preset/map APIs and the embedded map page).
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const API_PREFIX = '/api/mc-companion';
/**
 * Current runtime entry: the new TypeScript application composition root
 * (`src/index.ts serve --host <host> --port <port>`). `FUTURE_RUNTIME_ENTRY`
 * is kept as a backwards-compatible alias for hosts that imported it while
 * the managed entry was being switched.
 */
export const RUNTIME_ENTRY = 'src/index.ts';
export const FUTURE_RUNTIME_ENTRY = RUNTIME_ENTRY;
export const DEFAULT_SOURCE_BRANCH = 'master';
export const DEFAULT_SOURCE_BASE = 'https://codeload.github.com/huntersxy/MinecraftAgentMux/tar.gz/refs/heads/';
export const MAX_SOURCE_BYTES = 80 * 1024 * 1024;
export const MAX_EXTRACTED_BYTES = 128 * 1024 * 1024;
export const MANAGED_MARKER = '.mc-agent-managed';

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function managedBaseDir() {
  return path.resolve(dshHome(), 'mc-companion');
}

function assertManagedInstallDir(value) {
  const base = managedBaseDir();
  const resolved = path.resolve(String(value));
  if (resolved === base || !resolved.startsWith(base + path.sep)) {
    throw new Error(`installDir 必须位于 ${base} 的子目录内，拒绝使用任意目录: ${resolved}`);
  }
  return resolved;
}

function isManagedDir(dir) {
  return existsSync(path.join(dir, MANAGED_MARKER)) && isAgentDir(dir);
}

function optionalString(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text || null;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizeBaseUrl(url) {
  const text = String(url || '').trim();
  return (text || 'http://127.0.0.1:8767').replace(/\/+$/, '');
}

function branchUrl(branch) {
  const clean = String(branch || DEFAULT_SOURCE_BRANCH).split('/').map((p) => encodeURIComponent(p)).join('/');
  return `${DEFAULT_SOURCE_BASE}${clean}`;
}

export function normalizeRuntimeSettings(raw = {}, config = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const branch = optionalString(input.branch) || DEFAULT_SOURCE_BRANCH;
  const requestedInstallDir = optionalString(input.installDir);
  const installDir = requestedInstallDir
    ? assertManagedInstallDir(requestedInstallDir)
    : path.join(managedBaseDir(), 'runtime');
  const sourceSha256 = optionalString(input.sourceSha256)?.toLowerCase() || null;
  if (sourceSha256 && !/^[0-9a-f]{64}$/.test(sourceSha256)) {
    throw new Error('sourceSha256 必须是 64 位十六进制 SHA-256');
  }
  return {
    autoStart: input.autoStart !== false,
    autoInstall: input.autoInstall !== false,
    autoUpdate: input.autoUpdate === true,
    updateIntervalHours: clampInt(input.updateIntervalHours, 0, 24 * 30, 0),
    useLocalCheckout: input.useLocalCheckout !== false,
    updateLocalCheckout: input.updateLocalCheckout === true,
    installDir: path.resolve(installDir),
    branch,
    sourceUrl: optionalString(input.sourceUrl),
    sourceSha256,
    startTimeoutMs: clampInt(input.startTimeoutMs, 5000, 180000, 45000),
    installTimeoutMs: clampInt(input.installTimeoutMs, 30000, 1800000, 600000),
    baseUrl: normalizeBaseUrl(config.baseUrl || config.url || process.env.MC_AGENT_URL || 'http://127.0.0.1:8767'),
  };
}

export function resolveSourceUrl(settings) {
  return optionalString(settings?.sourceUrl) || branchUrl(settings?.branch);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readPackageManifest(dir) {
  const manifest = readJson(path.join(dir, 'package.json'));
  return manifest && typeof manifest === 'object' ? manifest : null;
}

function isAgentDir(dir) {
  if (!dir) return false;
  const manifest = readPackageManifest(dir);
  return Boolean(manifest
    && manifest.name === 'minecraft-agent-mux'
    && existsSync(path.join(dir, ...RUNTIME_ENTRY.split('/'))));
}

function hasDependencies(dir) {
  return existsSync(path.join(dir, 'node_modules', 'mineflayer', 'package.json'))
    && existsSync(path.join(dir, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'))
    && existsSync(path.join(dir, 'node_modules', 'minecraft-data', 'package.json'));
}

function safePathInside(root, relative) {
  const clean = String(relative || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) return null;
  const segments = clean.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const full = path.resolve(root, ...segments);
  const prefix = path.resolve(root) + path.sep;
  if (full !== path.resolve(root) && !full.startsWith(prefix)) return null;
  return full;
}

function readTarString(header, offset, length) {
  let end = offset + length;
  for (let i = offset; i < offset + length; i += 1) {
    if (header[i] === 0) {
      end = i;
      break;
    }
  }
  return header.subarray(offset, end).toString('utf8');
}

function parsePaxRecord(data) {
  const out = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(data.subarray(offset, space).toString('utf8'));
    if (!Number.isFinite(length) || length <= 0 || offset + length > data.length + 1) break;
    const end = Math.min(data.length, offset + length - 1);
    const record = data.subarray(space + 1, end).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return out;
}

/** Extract a gzipped tar archive into `destDir`, stripping its top-level directory. */
export function extractTarGz(gzBuffer, destDir) {
  let tar;
  try {
    tar = gunzipSync(gzBuffer, { maxOutputLength: MAX_EXTRACTED_BYTES });
  } catch (error) {
    throw new Error(`解压源码归档失败或超出大小限制: ${error?.message || error}`);
  }
  if (tar.length > MAX_EXTRACTED_BYTES) throw new Error('源码归档解压后超出大小限制');
  const root = path.resolve(destDir);
  mkdirSync(root, { recursive: true });
  let offset = 0;
  let rootName = null;
  let longName = null;
  let paxPath = null;
  let fileCount = 0;
  let extractedBytes = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = readTarString(header, 0, 100);
    const mode = parseInt(readTarString(header, 100, 8).trim() || '0', 8) || 0o644;
    const sizeText = readTarString(header, 124, 12).trim();
    const size = parseInt(sizeText || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 0x30);
    const prefix = readTarString(header, 345, 155);
    const dataStart = offset + 512;
    const dataEnd = Math.min(tar.length, dataStart + size);
    if (size < 0 || dataStart + size > tar.length) throw new Error('无效的 tar 归档：文件大小超出归档范围');
    let name = prefix ? `${prefix}/${rawName}` : rawName;
    if (longName !== null) {
      name = longName;
      longName = null;
    }
    if (paxPath !== null) {
      name = paxPath;
      paxPath = null;
    }
    if (type === 'x' || type === 'g') {
      const pax = parsePaxRecord(tar.subarray(dataStart, dataEnd));
      if (pax.path) paxPath = pax.path;
      if (type === 'g') paxPath = null;
    } else if (type === 'L') {
      longName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/g, '');
    } else {
      const normalized = name.replace(/\\/g, '/').replace(/^\.\//, '');
      const firstSlash = normalized.indexOf('/');
      if (firstSlash > 0) {
        if (rootName === null) rootName = normalized.slice(0, firstSlash);
        const stripped = normalized.slice(firstSlash + 1);
        if (!stripped) {
          offset = dataStart + Math.ceil(size / 512) * 512;
          continue;
        }
        const target = safePathInside(root, stripped);
        if (!target) throw new Error(`tar 条目路径不安全: ${name}`);
        if (type === '5') {
          mkdirSync(target, { recursive: true });
        } else if (type === '0' || type === '7') {
          if (extractedBytes + size > MAX_EXTRACTED_BYTES) throw new Error('源码归档解压后超出大小限制');
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, tar.subarray(dataStart, dataEnd));
          try {
            chmodSync(target, mode & 0o777);
          } catch {
            /* best effort on Windows */
          }
          fileCount += 1;
          extractedBytes += size;
        }
        // Symlinks and hard links are skipped: the repository archive contains none.
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (fileCount === 0) throw new Error('下载的归档中没有可解压的文件');
  return { fileCount, rootName };
}

function wait(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (exited) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

function spawnLogged(command, args, { cwd, env, onLine, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...(env || {}) },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ exitCode: null, error, output: '' });
      return;
    }
    let output = '';
    let settled = false;
    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      output += text;
      if (output.length > 200000) output = output.slice(-200000);
      if (onLine) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) onLine(line);
        }
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!settled) {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          setTimeout(() => {
            if (!settled) {
              forceKillTree(child);
            }
          }, 2000).unref?.();
        }
      }, timeoutMs);
    }
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        if (!settled) forceKillTree(child);
      }, 800).unref?.();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (exitCode, error = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, error, output });
    };
    child.once('error', (error) => finish(null, error));
    child.once('exit', (code, sig) => finish(code ?? (sig ? 1 : 0)));
  });
}

function forceKillTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', () => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      });
      return;
    } catch {
      /* fall through */
    }
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

function commandCandidates(name) {
  const out = [name];
  if (process.platform === 'win32' && !/\.(cmd|exe|bat)$/i.test(name)) {
    out.push(`${name}.cmd`, `${name}.exe`);
  }
  return out;
}

async function readRequestBody(req, limit = 2 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export class RuntimeManager {
  constructor(ctx, rawConfig = {}) {
    this.ctx = ctx;
    this.rawConfig = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
    this.settings = normalizeRuntimeSettings(this.rawConfig.runtime, this.rawConfig);
    this.baseUrl = this.settings.baseUrl;
    this.url = new URL(this.baseUrl);
    this.stateFile = path.join(dshHome(), 'mc-companion', 'runtime-state.json');
    this.savedState = readJson(this.stateFile) || {};
    this.phase = 'idle';
    this.mode = null;
    this.installDir = null;
    this.child = null;
    this.childPid = null;
    this.health = null;
    this.version = null;
    this.lastError = null;
    this.logs = [];
    this.disposed = false;
    this._lock = Promise.resolve();
    this._operation = null;
    this._stopping = false;
    this._timer = null;
    this._autoUpdating = false;
    this._abort = new AbortController();
    this._availableUpdate = null;
    this.lastUpdateCheck = null;
    this._requestInstalledApi = false;
    this._childEpoch = 0;
    this._statusProbe = null;
  }

  _log(message) {
    const line = `${new Date().toISOString()} ${message}`;
    this.logs.push(line);
    if (this.logs.length > 240) this.logs.splice(0, this.logs.length - 240);
    try {
      this.ctx?.logger?.info?.(`mc-companion runtime: ${message}`);
    } catch {
      /* ignore logger failures */
    }
  }

  _saveState(patch = {}) {
    this.savedState = { ...this.savedState, ...patch, updatedAt: new Date().toISOString() };
    try {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      writeFileSync(this.stateFile, JSON.stringify(this.savedState, null, 2), 'utf8');
    } catch (error) {
      this._log(`无法保存运行状态: ${error?.message || error}`);
    }
  }

  _localCheckoutRoot() {
    try {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const pluginDir = path.resolve(here, '..');
      const root = path.resolve(pluginDir, '..', '..');
      return isAgentDir(root) ? root : null;
    } catch {
      return null;
    }
  }

  _exclusive(task) {
    const previous = this._lock;
    let release;
    this._lock = new Promise((resolve) => { release = resolve; });
    return previous.catch(() => {}).then(task).finally(release);
  }

  async _fetchJson(url, options = {}) {
    const timeoutMs = options.timeoutMs ?? 2000;
    const signal = options.signal
      ? (typeof AbortSignal.any === 'function'
        ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs))
      : AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, { ...options, signal });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { response, json, text };
  }

  async probeHealth(timeoutMs = 1500) {
    try {
      const { response, json } = await this._fetchJson(`${this.baseUrl}/healthz`, { timeoutMs });
      if (response.ok && json?.ok) return { ...json, status: response.status };
    } catch {
      /* unreachable */
    }
    return null;
  }

  _adoptExternalHealth(health) {
    this.health = health;
    this.phase = 'running';
    this.mode = 'external';
    this.installDir = null;
    this.version = health?.version || this.version;
    this.lastError = null;
  }

  /**
   * Reconcile the cached runtime state with the live service. A DSH restart (or
   * a second launcher) can leave a healthy MinecraftAgentMux on the port while
   * this manager has no child handle; status polls must surface that instance
   * instead of staying on a stale "exited" error.
   */
  async refreshStatus({ timeoutMs = 1000 } = {}) {
    if (this.disposed) return this.getStatus();
    if (['stopping', 'installing', 'updating'].includes(this.phase)) return this.getStatus();
    if (!this._statusProbe) {
      this._statusProbe = this.probeHealth(timeoutMs).then((health) => {
        if (this.disposed || ['stopping', 'installing', 'updating'].includes(this.phase)) return;
        if (health) {
          if (!this.child) this._adoptExternalHealth(health);
          else {
            this.health = health;
            this.phase = 'running';
            this.lastError = null;
          }
          return;
        }
        if (!this.child) {
          this.health = null;
          if (this.phase === 'running') {
            this.phase = 'error';
            this.lastError = 'MinecraftAgentMux 服务不可达';
          }
        }
      }).finally(() => {
        this._statusProbe = null;
      });
    }
    await this._statusProbe;
    return this.getStatus();
  }

  async _settleChildExit(epoch, code, signal) {
    await wait(100, this._abort.signal);
    if (this.disposed || this._stopping || this.child || epoch !== this._childEpoch) return;
    const health = await this.probeHealth(900);
    if (this.disposed || this._stopping || this.child || epoch !== this._childEpoch) return;
    if (health) {
      this._adoptExternalHealth(health);
      this._log(`MinecraftAgentMux 子进程已退出 (code ${code ?? 'signal ' + signal})，但 ${this.baseUrl} 仍有健康实例 (pid ${health.pid ?? '?'})；已按外部运行接入`);
      return;
    }
    this.health = null;
    if (code === 0 && !signal) {
      this.phase = 'idle';
      this.lastError = null;
      this._log('MinecraftAgentMux 已正常退出');
    } else {
      this.phase = 'error';
      this.lastError = `MinecraftAgentMux exited (code ${code ?? 'signal ' + signal})`;
    }
  }

  async _downloadSource(signal = this._abort.signal) {
    const url = resolveSourceUrl(this.settings);
    this._log(`下载 MinecraftAgentMux 源码: ${url}`);
    const timeoutMs = Math.min(this.settings.installTimeoutMs, 180000);
    const combined = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, {
      headers: { 'User-Agent': 'dsh-mc-companion' },
      signal: combined,
    });
    if (!response.ok) throw new Error(`下载源码失败: HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) throw new Error('下载的源码归档为空');
    if (buffer.length > MAX_SOURCE_BYTES) throw new Error(`源码归档过大 (${buffer.length} bytes)`);
    const hash = createHash('sha256').update(buffer).digest('hex');
    if (this.settings.sourceSha256 && this.settings.sourceSha256 !== hash) {
      throw new Error(`源码压缩包 SHA-256 校验失败: 期望 ${this.settings.sourceSha256}, 实际 ${hash}`);
    }
    return { buffer, hash };
  }

  async _installDependencies(dir, signal = this._abort.signal) {
    const attempts = [];
    const pm = (() => {
      try { return this.ctx?.get?.('profileContext')?.packageManager; } catch { return undefined; }
    })();
    if (pm?.command && Array.isArray(pm.args)) {
      attempts.push({
        label: 'DSH package manager',
        command: pm.command,
        args: [...pm.args, 'install', '--prod', '--ignore-scripts'],
        env: pm.env || {},
      });
    }
    attempts.push({ label: 'pnpm', command: 'pnpm', args: ['install', '--prod', '--ignore-scripts'], env: {} });
    attempts.push({ label: 'npm', command: 'npm', args: ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], env: {} });

    const errors = [];
    for (const attempt of attempts) {
      for (const command of commandCandidates(attempt.command)) {
        if (signal.aborted) throw new Error('安装已取消');
        this._log(`安装依赖 (${attempt.label}): ${command} ${attempt.args.join(' ')}`);
        const result = await spawnLogged(command, attempt.args, {
          cwd: dir,
          env: attempt.env,
          signal,
          timeoutMs: this.settings.installTimeoutMs,
          onLine: (line) => this._log(line.slice(0, 500)),
        });
        if (result.error && (result.error.code === 'ENOENT' || /ENOENT/.test(String(result.error.message)))) {
          errors.push(`${attempt.label}: ${result.error.message}`);
          continue;
        }
        if (result.exitCode === 0) {
          this._log(`依赖安装完成 (${attempt.label})`);
          return;
        }
        errors.push(`${attempt.label}: exit ${result.exitCode ?? 'signal'}${result.error ? ` (${result.error.message})` : ''}`);
        if (result.error) break;
      }
    }
    throw new Error(`依赖安装失败: ${errors[errors.length - 1] || '没有可用的包管理器 (pnpm/npm)'}`);
  }

  _extractSource(buffer, stagingDir) {
    const result = extractTarGz(buffer, stagingDir);
    if (!isAgentDir(stagingDir)) throw new Error('源码归档中缺少 minecraft-agent-mux 的 package.json 或 src/index.ts');
    const manifest = readPackageManifest(stagingDir);
    return { ...result, version: manifest?.version || '0.0.0' };
  }

  async _ensureManagedInstall({ force = false } = {}) {
    const target = this.settings.installDir;
    if (!force && isAgentDir(target)) {
      if (!hasDependencies(target)) {
        this._log('检测到托管目录缺少依赖，开始安装依赖');
        await this._installDependencies(target);
      }
      const manifest = readPackageManifest(target);
      return { installDir: target, version: manifest?.version || '0.0.0', installed: true };
    }
    if (!this.settings.autoInstall && force !== true) {
      throw new Error(`未找到 MinecraftAgentMux 安装 (${target})，且自动安装已关闭`);
    }
    if (existsSync(target)) {
      const entries = readdirSync(target);
      if (entries.length && !isManagedDir(target)) {
        throw new Error(`安装目录 ${target} 已存在且不是 MinecraftAgentMux 托管目录，拒绝覆盖`);
      }
    }
    if (this.mode === 'external' && !this.child && await this.probeHealth(600)) {
      throw new Error('检测到外部运行的 MinecraftAgentMux；托管安装不会替换外部服务');
    }
    const staging = `${target}.staging-${process.pid}-${randomUUID().slice(0, 8)}`;
    mkdirSync(path.dirname(target), { recursive: true });
    this._log(`准备托管安装目录: ${target}`);
    try {
      const { buffer, hash } = await this._downloadSource();
      const { version } = this._extractSource(buffer, staging);
      await this._installDependencies(staging);
      const existingHealth = await this.probeHealth(600);
      if (existingHealth && !this.child) {
        throw new Error('检测到外部运行的 MinecraftAgentMux；托管安装不会替换外部服务');
      }
      await this._stopChildProcess();
      const backup = `${target}.backup-${process.pid}-${randomUUID().slice(0, 8)}`;
      let backedUp = false;
      if (existsSync(target)) {
        try {
          renameSync(target, backup);
          backedUp = true;
        } catch {
          rmSync(target, { recursive: true, force: true });
        }
      }
      try {
        renameSync(staging, target);
      } catch (error) {
        if (backedUp && existsSync(backup)) {
          try { renameSync(backup, target); } catch { /* best effort */ }
        }
        throw error;
      }
      try {
        writeFileSync(path.join(target, MANAGED_MARKER), JSON.stringify({
          sourceUrl: resolveSourceUrl(this.settings),
          version,
          installedAt: new Date().toISOString(),
        }, null, 2), 'utf8');
      } catch {
        /* non-fatal: the install is still usable */
      }
      if (backedUp && existsSync(backup)) rmSync(backup, { recursive: true, force: true });
      this._saveState({
        sourceUrl: resolveSourceUrl(this.settings),
        sourceHash: hash,
        version,
        installedAt: this.savedState.installedAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      this.mode = 'managed';
      this.installDir = target;
      this.version = version;
      this._log(`MinecraftAgentMux ${version} 已安装到 ${target}`);
      return { installDir: target, version, hash, installed: true };
    } catch (error) {
      try { rmSync(staging, { recursive: true, force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  _resolveNodeExecutable() {
    const exe = process.execPath;
    const electronLike = Boolean(process.versions.electron)
      || /deepseek harness/i.test(path.basename(exe));
    return { exe, electronLike };
  }

  async _spawnServer() {
    if (this.child) return;
    const dir = this.installDir;
    if (!dir || !isAgentDir(dir)) throw new Error('未找到 MinecraftAgentMux 安装目录');
    const { exe, electronLike } = this._resolveNodeExecutable();
    const host = this.url.hostname || '127.0.0.1';
    const port = String(this.url.port || (this.url.protocol === 'https:' ? '443' : '80'));
    const args = [path.join(dir, ...RUNTIME_ENTRY.split('/')), 'serve', '--host', host, '--port', port];
    const env = {
      ...process.env,
      ...(electronLike ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      MC_AGENT_HOST: host,
      MC_AGENT_PORT: port,
    };
    // DSH restart can overlap with the previous lifetime's still-exiting mux:
    // the fresh port bind then fails with exit 1 for a moment. Retry briefly
    // (or adopt a healthy instance that came up in the meantime) instead of
    // parking the whole runtime in a sticky error state.
    const maxAttempts = 3;
    let lastDetail = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.disposed) throw new Error('MinecraftAgentMux 管理器已卸载');
      if (this.child) return;
      if (attempt > 1) {
        const external = await this.probeHealth(900);
        if (external) {
          this._adoptExternalHealth(external);
          this._log(`MinecraftAgentMux 已由外部实例提供: ${this.baseUrl} (pid ${external.pid ?? '?'})`);
          return;
        }
        await wait(attempt === 2 ? 1200 : 2400, this._abort.signal);
        if (this.disposed) throw new Error('MinecraftAgentMux 管理器已卸载');
        if (this.child) return;
      }
      this.phase = 'starting';
      this.lastError = null;
      this._stopping = false;
      this._log(`启动 MinecraftAgentMux (${exe} ${args.join(' ')}) cwd=${dir}${attempt > 1 ? ` [重试 ${attempt}/${maxAttempts}]` : ''}`);
      const child = spawn(exe, args, {
        cwd: dir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child = child;
      this.childPid = child.pid ?? null;
      const epoch = ++this._childEpoch;
      const recent = [];
      const onData = (chunk) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) {
            const text = line.slice(0, 1000);
            recent.push(text);
            if (recent.length > 12) recent.shift();
            this._log(text);
          }
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      let spawnError = null;
      child.once('error', (error) => {
        spawnError = error;
        this._log(`MinecraftAgentMux 进程错误: ${error?.message || error}`);
        if (this.child === child) {
          this.child = null;
          this.childPid = null;
          this.phase = 'error';
          this.lastError = error?.message || String(error);
        }
      });
      child.once('exit', (code, signal) => {
        this._log(`MinecraftAgentMux 进程退出 code=${code ?? '?'} signal=${signal || 'none'}`);
        if (this.child === child) {
          this.child = null;
          this.childPid = null;
          if (!this._stopping && !this.disposed) void this._settleChildExit(epoch, code, signal);
        }
      });
      const deadline = Date.now() + this.settings.startTimeoutMs;
      let failedEarly = false;
      while (Date.now() < deadline) {
        if (this.child !== child && (child.exitCode !== null || spawnError)) {
          failedEarly = true;
          break;
        }
        const health = await this.probeHealth(800);
        if (health) {
          this.health = health;
          this.phase = 'running';
          this.lastError = null;
          this._log(`MinecraftAgentMux 已就绪: ${this.baseUrl} (pid ${health.pid ?? this.childPid})`);
          return;
        }
        if (this.disposed) throw new Error('MinecraftAgentMux 管理器已卸载');
        await wait(300, this._abort.signal);
      }
      if (!failedEarly) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        throw new Error(`MinecraftAgentMux 启动超时 (${this.settings.startTimeoutMs}ms)`);
      }
      // A healthy instance may have appeared while our child was exiting
      // (for example the previous DSH lifetime's mux still serving briefly).
      const health = await this.probeHealth(900);
      if (health) {
        this._adoptExternalHealth(health);
        this._log(`MinecraftAgentMux 已由外部实例提供: ${this.baseUrl} (pid ${health.pid ?? '?'})`);
        return;
      }
      lastDetail = recent.filter((line) => line.trim()).slice(-4).join(' | ').slice(0, 500);
      const code = child.exitCode ?? (spawnError ? (spawnError.code || 'spawn-error') : '?');
      this._log(`MinecraftAgentMux 启动未能就绪 (exit ${code})${lastDetail ? `: ${lastDetail}` : ''}`);
      if (attempt < maxAttempts) continue;
      throw new Error(`MinecraftAgentMux 启动失败 (exit ${code})${lastDetail ? `: ${lastDetail}` : ''}`);
    }
  }

  async _stopChildProcess() {
    const child = this.child;
    if (!child) {
      this.health = null;
      return;
    }
    this._stopping = true;
    this.phase = 'stopping';
    try {
      await this._fetchJson(`${this.baseUrl}/api/shutdown`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', timeoutMs: 2500 });
    } catch {
      /* server may already be gone */
    }
    const exited = await waitChildExit(child, 4000);
    if (!exited) {
      forceKillTree(child);
      await waitChildExit(child, 2500);
    }
    if (this.child === child) {
      this.child = null;
      this.childPid = null;
    }
    this.health = null;
    this.phase = 'idle';
    this._stopping = false;
    this._log('MinecraftAgentMux 已停止');
  }

  async start() {
    if (this.disposed) return this.getStatus();
    try {
      return await this._exclusive(async () => {
        if (this.disposed) return this.getStatus();
        this.phase = 'checking';
        this.lastError = null;
        const external = await this.probeHealth();
        if (external) {
          if (!this.child) this._adoptExternalHealth(external);
          else {
            this.health = external;
            this.phase = 'running';
            this.lastError = null;
          }
          this._scheduleAutoUpdate();
          return this.getStatus();
        }
        const localRoot = this.settings.useLocalCheckout ? this._localCheckoutRoot() : null;
        if (localRoot) {
          this.mode = 'local-checkout';
          this.installDir = localRoot;
          const manifest = readPackageManifest(localRoot);
          this.version = manifest?.version || null;
          if (!hasDependencies(localRoot)) {
            if (!this.settings.autoInstall) throw new Error(`本地仓库缺少依赖 (${localRoot})，且自动安装已关闭`);
            this.phase = 'installing';
            await this._installDependencies(localRoot);
          }
        } else {
          this.phase = isAgentDir(this.settings.installDir) ? 'starting' : 'installing';
          const installed = await this._ensureManagedInstall();
          this.mode = 'managed';
          this.installDir = installed.installDir;
          this.version = installed.version;
        }
        await this._spawnServer();
        this._scheduleAutoUpdate();
        if (this.settings.autoUpdate) void this._autoUpdateCheck();
        return this.getStatus();
      });
    } catch (error) {
      this.phase = 'error';
      this.lastError = error?.message || String(error);
      throw error;
    }
  }

  async stop() {
    if (this.disposed) return this.getStatus();
    return await this._exclusive(async () => {
      if (!this.child) {
        const health = await this.probeHealth(500);
        if (health) {
          this._adoptExternalHealth(health);
          throw new Error('MinecraftAgentMux 由外部进程运行，插件不会停止它');
        }
      }
      if (this.child) await this._stopChildProcess();
      else {
        this.phase = 'idle';
        this.health = null;
      }
      this._clearAutoUpdateTimer();
      return this.getStatus();
    });
  }

  async restart() {
    if (!this.child && await this.probeHealth(500)) {
      throw new Error('MinecraftAgentMux 由外部进程运行，插件不会重启它');
    }
    await this.stop();
    return await this.start();
  }

  async installManaged() {
    if (this.disposed) return this.getStatus();
    return await this._exclusive(async () => {
      this.phase = 'installing';
      this.lastError = null;
      try {
        const localRoot = this.settings.useLocalCheckout ? this._localCheckoutRoot() : null;
        if (localRoot) {
          // The selected runtime source is the linked local checkout: never
          // download a managed copy behind its back. "Install / update
          // runtime" means: ensure dependencies exist and (re)start from the
          // local working tree.
          this.mode = 'local-checkout';
          this.installDir = localRoot;
          this.version = readPackageManifest(localRoot)?.version || null;
          if (!hasDependencies(localRoot)) {
            if (!this.settings.autoInstall) throw new Error(`本地仓库 ${localRoot} 缺少依赖，且自动安装已关闭`);
            this._log('本地仓库缺少依赖，开始安装依赖');
            await this._installDependencies(localRoot);
          }
          if (this.child) await this._stopChildProcess();
          else {
            const external = await this.probeHealth(600);
            if (external) {
              this._adoptExternalHealth(external);
              this._scheduleAutoUpdate();
              return this.getStatus();
            }
          }
          await this._spawnServer();
          this._scheduleAutoUpdate();
          return this.getStatus();
        }
        const installed = await this._ensureManagedInstall({ force: true });
        this.mode = 'managed';
        this.installDir = installed.installDir;
        this.version = installed.version;
        const health = await this.probeHealth(600);
        if (health) {
          this.health = health;
          this.phase = 'running';
        } else {
          await this._spawnServer();
        }
        this._scheduleAutoUpdate();
        return this.getStatus();
      } catch (error) {
        this.phase = 'error';
        this.lastError = error?.message || String(error);
        throw error;
      }
    });
  }

  async update() {
    if (this.disposed) return this.getStatus();
    if (this.settings.useLocalCheckout && this.mode === 'local-checkout') {
      if (!this.settings.updateLocalCheckout) {
        throw new Error('当前使用本地仓库（开发模式），不会自动改写本地仓库。可在设置中关闭“使用本地仓库”后安装/更新托管运行时。');
      }
      return await this._exclusive(async () => {
        this.phase = 'updating';
        this.lastError = null;
        try {
          this._log('更新本地仓库: git pull --ff-only');
          const result = await spawnLogged('git', ['pull', '--ff-only'], {
            cwd: this.installDir,
            signal: this._abort.signal,
            timeoutMs: 120000,
            onLine: (line) => this._log(line.slice(0, 500)),
          });
          if (result.error?.code === 'ENOENT') throw new Error('未找到 git，无法更新本地仓库');
          if (result.exitCode !== 0) throw new Error(`git pull 失败 (exit ${result.exitCode})`);
          await this._stopChildProcess();
          await this._spawnServer();
          this._scheduleAutoUpdate();
          return this.getStatus();
        } catch (error) {
          this.phase = 'error';
          this.lastError = error?.message || String(error);
          throw error;
        }
      });
    }
    if (this.mode === 'external' && await this.probeHealth(500)) {
      throw new Error('MinecraftAgentMux 由外部进程运行，插件不会更新它');
    }
    return await this._exclusive(async () => {
      this.phase = 'updating';
      this.lastError = null;
      try {
        const installed = await this._ensureManagedInstall({ force: true });
        this.mode = 'managed';
        this.installDir = installed.installDir;
        this.version = installed.version;
        if (!this.health) await this._spawnServer();
        else {
          const health = await this.probeHealth(800);
          if (!health) await this._spawnServer();
        }
        this._availableUpdate = null;
        this._scheduleAutoUpdate();
        return this.getStatus();
      } catch (error) {
        this.phase = 'error';
        this.lastError = error?.message || String(error);
        throw error;
      }
    });
  }

  async checkUpdate() {
    return await this._exclusive(async () => {
      if (this.disposed) return { updateAvailable: false, reason: 'disposed' };
      const localRoot = this.settings.useLocalCheckout ? this._localCheckoutRoot() : null;
      if (localRoot && !this.settings.updateLocalCheckout) {
        const result = {
          updateAvailable: false,
          reason: 'local-checkout',
          localVersion: this.version,
          remoteVersion: null,
          checkedAt: new Date().toISOString(),
        };
        this.lastUpdateCheck = result;
        return result;
      }
      const { buffer, hash } = await this._downloadSource();
      const tempDir = path.join(os.tmpdir(), `mc-companion-check-${process.pid}-${randomUUID().slice(0, 8)}`);
      let remoteVersion = null;
      try {
        const extracted = this._extractSource(buffer, tempDir);
        remoteVersion = extracted.version;
      } finally {
        try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      let localVersion = this.version;
      let localHash = this.savedState.sourceHash || null;
      if (this.mode === 'external' && this.health?.version) localVersion = this.health.version;
      if (!localVersion && isAgentDir(this.settings.installDir)) {
        localVersion = readPackageManifest(this.settings.installDir)?.version || null;
      }
      const updateAvailable = this.mode === 'external'
        ? false
        : !localHash
          ? Boolean(localVersion && remoteVersion && localVersion !== remoteVersion) || !isAgentDir(this.settings.installDir)
          : localHash !== hash;
      const result = {
        updateAvailable,
        reason: this.mode === 'external' ? 'external' : undefined,
        localVersion: localVersion || null,
        remoteVersion,
        localHash,
        remoteHash: hash,
        checkedAt: new Date().toISOString(),
      };
      this.lastUpdateCheck = result;
      this._availableUpdate = { hash, buffer, version: remoteVersion };
      this._log(`更新检查完成: local=${localVersion || '?'} remote=${remoteVersion || '?'} updateAvailable=${updateAvailable}`);
      return result;
    });
  }

  _clearAutoUpdateTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _scheduleAutoUpdate() {
    this._clearAutoUpdateTimer();
    if (this.disposed) return;
    if (!this.settings.autoUpdate || this.settings.updateIntervalHours <= 0) return;
    const ms = this.settings.updateIntervalHours * 3600 * 1000;
    this._timer = setInterval(() => { void this._autoUpdateCheck(); }, ms);
    this._timer.unref?.();
  }

  async _autoUpdateCheck() {
    if (this.disposed || this._autoUpdating) return;
    if (this.mode !== 'managed') return;
    this._autoUpdating = true;
    try {
      const check = await this.checkUpdate();
      if (check.updateAvailable) {
        this._log('检测到 MinecraftAgentMux 更新，开始自动更新');
        await this.update();
      }
    } catch (error) {
      this._log(`自动更新检查失败: ${error?.message || error}`);
    } finally {
      this._autoUpdating = false;
    }
  }

  getStatus() {
    const ownsRuntime = this.mode === 'managed' || this.mode === 'local-checkout';
    return {
      ok: true,
      phase: this.phase,
      mode: this.mode,
      baseUrl: this.baseUrl,
      health: this.health,
      healthy: Boolean(this.health),
      // Which runtime-panel actions make sense right now. `stop`/`restart`
      // also work for a local-checkout child owned by this plugin; `update`
      // additionally requires git-pull permission for that checkout.
      canStop: ownsRuntime,
      canRestart: ownsRuntime,
      canUpdate: this.mode === 'managed' || (this.mode === 'local-checkout' && this.settings.updateLocalCheckout === true),
      canInstall: true,
      installed: Boolean(this.installDir && isAgentDir(this.installDir)),
      installDir: this.installDir,
      localCheckoutRoot: this._localCheckoutRoot(),
      version: this.version || this.health?.version || this.savedState.version || null,
      managedPid: this.childPid,
      lastError: this.lastError,
      logs: this.logs.slice(-120),
      settings: { ...this.settings },
      resolvedSourceUrl: resolveSourceUrl(this.settings),
      lastUpdateCheck: this.lastUpdateCheck,
      savedState: { ...this.savedState },
      mcpServerName: String(this.rawConfig.mcpServerName || 'minecraft-agent-mux'),
      stateFile: this.stateFile,
    };
  }

  async saveSettings(patch = {}) {
    const entry = this.ctx?.fiber?.entry;
    const editor = this.ctx?.get?.('configEditor');
    if (!entry || !editor?.edit) throw new Error('当前 profile 不支持保存插件设置（缺少 configEditor）');
    const allowedBooleans = ['autoStart', 'autoInstall', 'autoUpdate', 'useLocalCheckout', 'updateLocalCheckout'];
    const allowedStrings = ['installDir', 'branch', 'sourceUrl'];
    const patchRuntime = {};
    for (const key of allowedBooleans) {
      if (Object.hasOwn(patch, key)) patchRuntime[key] = Boolean(patch[key]);
    }
    for (const key of allowedStrings) {
      if (Object.hasOwn(patch, key)) {
        const val = optionalString(patch[key]);
        patchRuntime[key] = key === 'installDir' && val ? assertManagedInstallDir(val) : (val ?? null);
      }
    }
    if (Object.hasOwn(patch, 'sourceSha256')) {
      const val = optionalString(patch.sourceSha256)?.toLowerCase() || null;
      if (val && !/^[0-9a-f]{64}$/.test(val)) throw new Error('sourceSha256 必须是 64 位十六进制 SHA-256');
      patchRuntime.sourceSha256 = val;
    }
    if (Object.hasOwn(patch, 'updateIntervalHours')) {
      patchRuntime.updateIntervalHours = clampInt(patch.updateIntervalHours, 0, 24 * 30, 0);
    }
    await editor.edit(entry, (current) => {
      const runtime = current && typeof current.runtime === 'object' && current.runtime !== null ? { ...current.runtime } : {};
      for (const [key, value] of Object.entries(patchRuntime)) {
        if (value === null) delete runtime[key];
        else runtime[key] = value;
      }
      return { ...current, runtime };
    });
    return { saved: true };
  }

  installApi() {
    if (this._requestInstalledApi) return;
    if (typeof this.ctx?.inject !== 'function') return;
    this._requestInstalledApi = true;
    this.ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        auth: 'required',
        handler: async (req, res, peer) => {
          try {
            if (peer?.principal?.kind !== 'owner') {
              sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '需要 owner 权限' } });
              return;
            }
            await this._handleApi(req, res);
          } catch (error) {
            sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: error?.message || String(error) } });
          }
        },
      }), 'mc-companion: runtime API');
    });
  }

  async _handleApi(req, res) {
    const url = new URL(req.url || '/', 'http://mc-companion.local');
    const sub = url.pathname.slice(API_PREFIX.length) || '/';
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' && sub === '/status') {
      sendJson(res, 200, { ok: true, result: await this.refreshStatus() });
      return;
    }
    if (method === 'GET' && sub === '/logs') {
      sendJson(res, 200, { ok: true, result: { logs: this.logs.slice(-200) } });
      return;
    }
    if (method === 'POST' && sub === '/start') {
      await readRequestBody(req);
      const result = await this.start();
      sendJson(res, 200, { ok: true, result });
      return;
    }
    if (method === 'POST' && sub === '/stop') {
      await readRequestBody(req);
      const result = await this.stop();
      sendJson(res, 200, { ok: true, result });
      return;
    }
    if (method === 'POST' && sub === '/restart') {
      await readRequestBody(req);
      const result = await this.restart();
      sendJson(res, 200, { ok: true, result });
      return;
    }
    if (method === 'POST' && sub === '/install') {
      await readRequestBody(req);
      const result = await this.installManaged();
      sendJson(res, 200, { ok: true, result });
      return;
    }
    if (method === 'POST' && sub === '/update') {
      await readRequestBody(req);
      const result = await this.update();
      sendJson(res, 200, { ok: true, result });
      return;
    }
    if (method === 'POST' && sub === '/check-update') {
      await readRequestBody(req);
      const result = await this.checkUpdate();
      sendJson(res, 200, { ok: true, result });
      return;
    }
    if (method === 'POST' && sub === '/settings') {
      const raw = await readRequestBody(req, 256 * 1024);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { throw new Error('设置内容不是有效 JSON'); }
      const result = await this.saveSettings(body);
      sendJson(res, 200, { ok: true, result });
      return;
    }
    if (sub.startsWith('/proxy/')) {
      const rawTarget = `/${sub.slice('/proxy/'.length)}`;
      const baseOrigin = new URL(this.baseUrl).origin;
      let targetUrlObj;
      try {
        targetUrlObj = new URL(rawTarget + url.search, this.baseUrl);
      } catch {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_PROXY_TARGET', message: '代理目标 URL 无效' } });
        return;
      }
      const targetPath = targetUrlObj.pathname;
      if (targetUrlObj.origin !== baseOrigin) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_PROXY_TARGET', message: '代理目标必须与 baseUrl 同源' } });
        return;
      }
      // Static UI assets are read-only GET/HEAD; the embedded map page is
      // loaded from /ui/index.html?embed=1 and resolves its own JS/CSS
      // relative to /ui/ through this same proxy. Never allow writes there.
      const uiAsset = (method === 'GET' || method === 'HEAD')
        && (targetPath === '/ui' || targetPath === '/ui/' || targetPath.startsWith('/ui/'));
      if (!targetPath.startsWith('/api/') && targetPath !== '/healthz' && !uiAsset) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_PROXY_TARGET', message: '只允许代理 /api/*、/healthz，以及只读的 WebUI /ui/* 静态资源（地图页/查看器）' } });
        return;
      }
      if (targetPath === '/api/shutdown' || targetPath.startsWith('/api/shutdown/')) {
        sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_PROXY', message: 'proxied shutdown is not allowed' } });
        return;
      }
      const targetUrl = targetUrlObj.toString();
      const headers = {};
      if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
      const init = {
        method,
        headers,
        signal: AbortSignal.timeout(180000),
      };
      if (!['GET', 'HEAD'].includes(method)) {
        const body = await readRequestBody(req, 4 * 1024 * 1024);
        init.body = body;
      }
      let response;
      try {
        response = await fetch(targetUrl, init);
      } catch (error) {
        sendJson(res, 502, { ok: false, error: { code: 'RUNTIME_UNREACHABLE', message: `无法连接 MinecraftAgentMux (${this.baseUrl}): ${error?.message || error}` } });
        return;
      }
      const data = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, {
        'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
      });
      res.end(data);
      return;
    }
    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `No route ${method} ${sub}` } });
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._clearAutoUpdateTimer();
    this._abort.abort();
    try {
      if (this.child) await this._stopChildProcess();
    } catch (error) {
      this._log(`停止托管进程失败: ${error?.message || error}`);
    }
  }
}
