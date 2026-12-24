/**
 * HTTP client for the embedded client-side NeoForge AgentBridgeServer
 * (client-mods/baritone-bridge).
 *
 * Discovers the running bridge via `<profileDir>/mcagent-bridge.json`,
 * verifies `/health`, and exposes unified world/inventory/container/interact/
 * recipe/craft primitives so HeadlessMC real clients achieve full parity with
 * Mineflayer protocol bots.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AgentError, CODES } from './errors.js';

export class ClientBridgeClient {
  constructor({ profileDir, logger = null, expectedPid = null } = {}) {
    this.profileDir = profileDir || null;
    this.logger = logger;
    this.expectedPid = expectedPid;
    this.port = null;
    this.token = null;
    this.pid = null;
    this.version = null;
    this.available = false;
    this.lastError = null;
  }

  descriptorPath() {
    if (!this.profileDir) return null;
    return path.join(this.profileDir, 'mcagent-bridge.json');
  }

  reset() {
    this.port = null;
    this.token = null;
    this.pid = null;
    this.version = null;
    this.available = false;
    this.lastError = null;
  }

  async discover({ expectedPid = this.expectedPid, timeoutMs = 4000 } = {}) {
    this.expectedPid = expectedPid ?? this.expectedPid;
    const file = this.descriptorPath();
    if (!file || !existsSync(file)) {
      this.available = false;
      this.lastError = 'mcagent-bridge.json not found';
      return { available: false, reason: this.lastError };
    }
    let desc;
    try {
      desc = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      this.available = false;
      this.lastError = `invalid bridge descriptor: ${e.message}`;
      return { available: false, reason: this.lastError };
    }
    if (!desc?.port || !desc?.token) {
      this.available = false;
      this.lastError = 'bridge descriptor missing port/token';
      return { available: false, reason: this.lastError };
    }
    if (this.expectedPid && Number(desc.pid) !== Number(this.expectedPid)) {
      this.reset();
      this.lastError = 'Bridge descriptor does not belong to the selected game process';
      return { available: false, reason: this.lastError };
    }
    this.port = Number(desc.port);
    this.token = String(desc.token);
    this.pid = desc.pid ?? null;
    this.version = desc.version ?? null;
    try {
      const h = await this.request('GET', '/health', null, timeoutMs);
      if (h && h.ok) {
        this.available = true;
        this.lastError = null;
        this.version = h.version || this.version;
        return { available: true, port: this.port, pid: this.pid, version: this.version, health: h };
      }
    } catch (e) {
      this.lastError = e.message;
    }
    this.available = false;
    return { available: false, reason: this.lastError || 'health check failed' };
  }

  async request(method, route, body = null, timeoutMs = 15000) {
    if (!this.port || !this.token) {
      throw new AgentError(CODES.BACKEND_UNAVAILABLE, 'Client bridge is not connected/discovered');
    }
    const url = `http://127.0.0.1:${this.port}${route}`;
    const init = {
      method,
      headers: {
        'X-McAgent-Token': this.token,
        ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== null) init.body = JSON.stringify(body);
    let res;
    try {
      res = await fetch(url, init);
    } catch (e) {
      this.available = false;
      throw new AgentError(CODES.BACKEND_ERROR, `Client bridge ${method} ${route} failed: ${e.message}`, { route });
    }
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new AgentError(CODES.BACKEND_ERROR, `Client bridge ${route} returned non-JSON: ${text.slice(0, 200)}`, { route, status: res.status });
    }
    if (!res.ok || json?.ok === false) {
      const code = CODES[json?.code] || (res.status === 400 ? CODES.INVALID_ARGS : CODES.ACTION_FAILED);
      throw new AgentError(code, json?.message || `Client bridge ${route} error (HTTP ${res.status})`, { route, status: res.status, bridgeCode: json?.code });
    }
    return json;
  }

  async ensureAvailable() {
    if (this.available) return true;
    const d = await this.discover();
    return !!d.available;
  }

  health(timeoutMs = 5000) {
    return this.request('GET', '/health', null, timeoutMs);
  }

  state(timeoutMs = 8000) {
    return this.request('GET', '/state', null, timeoutMs);
  }

  observe(args = {}, timeoutMs = 15000) {
    return this.request('POST', '/observe', args, timeoutMs);
  }

  findBlocks(args = {}, timeoutMs = 15000) {
    return this.request('POST', '/blocks/find', args, timeoutMs);
  }

  blocksAt(args = {}, timeoutMs = 8000) {
    return this.request('POST', '/blocks/at', args, timeoutMs);
  }

  /** Read a bounded voxel box in one client-thread transaction. */
  blocksBox(args = {}, timeoutMs = 12000) {
    return this.request('POST', '/blocks/box', args, timeoutMs);
  }

  inventory(timeoutMs = 8000) {
    return this.request('GET', '/inventory', null, timeoutMs);
  }

  container(timeoutMs = 8000) {
    return this.request('GET', '/container', null, timeoutMs);
  }

  containerClick(args = {}, timeoutMs = 10000) {
    return this.request('POST', '/container/click', args, timeoutMs);
  }

  containerClose(timeoutMs = 8000) {
    return this.request('POST', '/container/close', {}, timeoutMs);
  }

  look(args = {}, timeoutMs = 8000) {
    return this.request('POST', '/look', args, timeoutMs);
  }

  interact(args = {}, timeoutMs = 65000) {
    return this.request('POST', '/interact', args, timeoutMs);
  }

  recipes(args = {}, timeoutMs = 10000) {
    return this.request('POST', '/recipes', args, timeoutMs);
  }

  craft(args = {}, timeoutMs = 30000) {
    return this.request('POST', '/craft', args, timeoutMs);
  }

  chat(args = {}, timeoutMs = 8000) {
    return this.request('POST', '/chat', args, timeoutMs);
  }
}
