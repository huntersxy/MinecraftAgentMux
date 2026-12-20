/**
 * Unified Built-in & Custom Tool Telemetry + Persistent Custom Tool Registry.
 *
 * Powers the WebUI and `/api/tools` / `/api/custom-tools` endpoints:
 *  - Tracks every built-in `mc_*` tool's live state (idle / running / ok / error),
 *    call counts, error counts, latency, and backend capability support.
 *  - Persists user/AI-defined reusable custom tools (sandboxed JS `script` or
 *    composable `sequence` steps) in `<stateDir>/custom-tools.json`.
 *  - Records ad-hoc `mc_script` and `mc_sequence` runs alongside registered
 *    custom tools so all programmable workflows have full observability.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentError, CODES, toAgentError } from './errors.js';

export const BUILTIN_TOOLS = Object.freeze([
  { name: 'assist', mcpName: 'mc_assist', category: 'assistant', title: '高层意图入口', capability: null },
  // Lifecycle
  { name: 'status', mcpName: 'mc_status', category: 'lifecycle', title: '会话与全局状态', capability: null },
  { name: 'probe', mcpName: 'mc_probe', category: 'lifecycle', title: '服务器探测路由', capability: null },
  { name: 'connect', mcpName: 'mc_connect', category: 'lifecycle', title: '连接服务器', capability: null },
  { name: 'disconnect', mcpName: 'mc_disconnect', category: 'lifecycle', title: '断开连接', capability: null },
  { name: 'adapters', mcpName: 'mc_adapters', category: 'lifecycle', title: '协议适配器列表', capability: null },
  { name: 'cache', mcpName: 'mc_cache', category: 'lifecycle', title: '路由缓存管理', capability: null },
  // Observation
  { name: 'state', mcpName: 'mc_state', category: 'observation', title: '玩家与世界状态', capability: 'state' },
  { name: 'observe', mcpName: 'mc_observe', category: 'observation', title: '综合环境观测', capability: 'observe' },
  { name: 'screen', mcpName: 'mc_screen', category: 'observation', title: '容器与界面槽位', capability: 'screen' },
  { name: 'screenshot', mcpName: 'mc_screenshot', category: 'observation', title: '客户端截图', capability: 'screenshot' },
  { name: 'logs', mcpName: 'mc_logs', category: 'observation', title: '聊天与实例日志', capability: 'logs' },
  { name: 'wait', mcpName: 'mc_wait', category: 'observation', title: '等待游戏刻', capability: 'wait' },
  // Navigation
  { name: 'goto', mcpName: 'mc_goto', category: 'navigation', title: 'Baritone 级寻路', capability: 'goto' },
  { name: 'mine', mcpName: 'mc_mine', category: 'navigation', title: '智能挖矿采集', capability: 'mine' },
  { name: 'follow', mcpName: 'mc_follow', category: 'navigation', title: '持续跟随目标', capability: 'follow' },
  { name: 'stop', mcpName: 'mc_stop', category: 'navigation', title: '紧急停止任务', capability: 'stop' },
  { name: 'path', mcpName: 'mc_path', category: 'navigation', title: '导航进度与路径', capability: 'path' },
  { name: 'nav_config', mcpName: 'mc_nav_config', category: 'navigation', title: '寻路安全参数', capability: 'navConfig' },
  { name: 'nav_action', mcpName: 'mc_nav_action', category: 'navigation', title: '高级自主导航动作', capability: 'navAction' },
  { name: 'waypoint', mcpName: 'mc_waypoint', category: 'navigation', title: '持久化命名路标', capability: 'state' },
  // High-level Skills
  { name: 'obtain', mcpName: 'mc_obtain', category: 'skills', title: '全科技树自动获取', capability: 'state' },
  { name: 'craft', mcpName: 'mc_craft', category: 'skills', title: '智能分阶段合成', capability: 'state' },
  { name: 'container', mcpName: 'mc_container', category: 'skills', title: '箱子记忆与存取', capability: 'state' },
  { name: 'inventory', mcpName: 'mc_inventory', category: 'skills', title: '背包换装与进食', capability: 'state' },
  { name: 'recipes', mcpName: 'mc_recipes', category: 'skills', title: '配方查询', capability: 'recipes' },
  { name: 'smelt', mcpName: 'mc_smelt', category: 'skills', title: '熔炉自动烧炼', capability: 'state' },
  { name: 'world', mcpName: 'mc_world', category: 'skills', title: '世界搜索/战斗/睡觉', capability: 'state' },
  { name: 'build', mcpName: 'mc_build', category: 'skills', title: '蓝图建造与验证', capability: 'state' },
  { name: 'memory', mcpName: 'mc_memory', category: 'memory', title: '世界事实记忆', capability: null },
  // Orchestration
  { name: 'queue', mcpName: 'mc_queue', category: 'orchestration', title: '后台热编辑队列', capability: null },
  { name: 'sequence', mcpName: 'mc_sequence', category: 'orchestration', title: '多步组合流水线', capability: null },
  { name: 'events', mcpName: 'mc_events', category: 'orchestration', title: '实时事件总线', capability: null },
  { name: 'idle', mcpName: 'mc_idle', category: 'orchestration', title: '自主闲置模式', capability: null },
  { name: 'script', mcpName: 'mc_script', category: 'orchestration', title: '沙盒 JS 脚本', capability: null },
  // Low-level Controls
  { name: 'chat', mcpName: 'mc_chat', category: 'controls', title: '聊天与服务端指令', capability: 'chat' },
  { name: 'move', mcpName: 'mc_move', category: 'controls', title: '底层移动控制', capability: 'move' },
  { name: 'look', mcpName: 'mc_look', category: 'controls', title: '视角朝向控制', capability: 'look' },
  { name: 'interact', mcpName: 'mc_interact', category: 'controls', title: '世界底层交互', capability: 'interact' },
  { name: 'click', mcpName: 'mc_click', category: 'controls', title: '容器/GUI 点击', capability: 'click' },
  { name: 'set_text', mcpName: 'mc_set_text', category: 'controls', title: '客户端输入框', capability: 'setText' },
  { name: 'press_key', mcpName: 'mc_press_key', category: 'controls', title: '客户端按键模拟', capability: 'pressKey' },
  { name: 'game_command', mcpName: 'mc_game_command', category: 'controls', title: 'HMC 原生命令', capability: 'rawGameCommand' },
  { name: 'raw', mcpName: 'mc_backend_raw', category: 'controls', title: '底层后端透传', capability: 'rawGameCommand' },
]);

const BUILTIN_BY_NAME = new Map(BUILTIN_TOOLS.map((t) => [t.name, t]));
const QUIET_EVENT_TOOLS = new Set(['status', 'events', 'logs', 'state', 'path']);
const CUSTOM_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

function compactArgs(args) {
  if (!args || typeof args !== 'object') return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (++count > 8) {
      out._more = true;
      break;
    }
    if (k === 'code' && typeof v === 'string') {
      out.codePreview = v.trim().replace(/\s+/g, ' ').slice(0, 80);
    } else if (k === 'steps' && Array.isArray(v)) {
      out.stepsCount = v.length;
      out.stepTools = v.slice(0, 6).map((s) => s?.tool || (s?.parallel ? 'parallel' : '?'));
    } else if (typeof v === 'string' && v.length > 80) {
      out[k] = `${v.slice(0, 80)}...`;
    } else if (Array.isArray(v) && v.length > 6) {
      out[k] = `[Array(${v.length})]`;
    } else {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

function emptyMetric(meta) {
  return {
    name: meta.name,
    mcpName: meta.mcpName || `custom:${meta.name}`,
    category: meta.category || 'custom',
    kind: meta.kind || 'builtin',
    title: meta.title || meta.name,
    capability: meta.capability ?? null,
    status: 'idle',
    inFlight: 0,
    calls: 0,
    okCount: 0,
    errorCount: 0,
    totalDurationMs: 0,
    lastDurationMs: null,
    lastAt: null,
    lastArgs: null,
    lastError: null,
  };
}

export class ToolMonitor {
  constructor(agent, { storeFile = null } = {}) {
    this.agent = agent;
    this.storeFile = storeFile || path.join(agent.config.stateDir, 'custom-tools.json');
    this.builtinMetrics = new Map();
    for (const def of BUILTIN_TOOLS) {
      this.builtinMetrics.set(def.name, emptyMetric({ ...def, kind: 'builtin' }));
    }
    this.customTools = new Map();
    this.customMetrics = new Map();
    this.activeCalls = new Map();
    this.recentCalls = [];
    this.customRuns = [];
    this._loadCustomTools();
  }

  _loadCustomTools() {
    try {
      if (!this.storeFile || !existsSync(this.storeFile)) return;
      const raw = JSON.parse(readFileSync(this.storeFile, 'utf8'));
      const list = Array.isArray(raw?.tools) ? raw.tools : Array.isArray(raw) ? raw : [];
      for (const item of list) {
        if (!item?.name || !CUSTOM_NAME_RE.test(item.name)) continue;
        if (item.kind !== 'script' && item.kind !== 'sequence') continue;
        this.customTools.set(item.name, item);
        this.customMetrics.set(item.name, emptyMetric({
          name: item.name,
          mcpName: `custom:${item.name}`,
          category: 'custom',
          kind: 'custom',
          title: item.title || item.name,
        }));
      }
    } catch {
      /* ignore corrupt store */
    }
  }

  _saveCustomTools() {
    if (!this.storeFile) return;
    try {
      mkdirSync(path.dirname(this.storeFile), { recursive: true });
      const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        tools: [...this.customTools.values()],
      };
      writeFileSync(this.storeFile, JSON.stringify(payload, null, 2), 'utf8');
    } catch (e) {
      this.agent?.logger?.warn?.('failed to persist custom tools', e.message);
    }
  }

  registerCustomTool(spec = {}) {
    const name = String(spec.name || '').trim();
    if (!CUSTOM_NAME_RE.test(name)) {
      throw new AgentError(CODES.INVALID_ARGS, 'Custom tool name must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/');
    }
    const kind = String(spec.kind || (spec.code ? 'script' : spec.steps ? 'sequence' : '')).toLowerCase();
    if (kind !== 'script' && kind !== 'sequence') {
      throw new AgentError(CODES.INVALID_ARGS, 'Custom tool kind must be "script" or "sequence"');
    }
    if (kind === 'script') {
      if (typeof spec.code !== 'string' || !spec.code.trim()) {
        throw new AgentError(CODES.INVALID_ARGS, 'Custom script tool requires non-empty "code"');
      }
      if (spec.code.length > 32768) {
        throw new AgentError(CODES.INVALID_ARGS, 'Custom script code exceeds 32KB limit');
      }
    } else if (!Array.isArray(spec.steps) || !spec.steps.length || spec.steps.length > 50) {
      throw new AgentError(CODES.INVALID_ARGS, 'Custom sequence tool requires 1..50 "steps"');
    }

    const existing = this.customTools.get(name);
    const now = new Date().toISOString();
    const record = {
      name,
      title: String(spec.title || name).trim().slice(0, 80),
      description: String(spec.description || '').trim().slice(0, 400),
      kind,
      ...(kind === 'script' ? { code: spec.code } : { steps: spec.steps }),
      defaultArgs: spec.defaultArgs && typeof spec.defaultArgs === 'object' && !Array.isArray(spec.defaultArgs) ? spec.defaultArgs : {},
      tags: Array.isArray(spec.tags) ? spec.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8) : [],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.customTools.set(name, record);
    if (!this.customMetrics.has(name)) {
      this.customMetrics.set(name, emptyMetric({
        name,
        mcpName: `custom:${name}`,
        category: 'custom',
        kind: 'custom',
        title: record.title,
      }));
    } else {
      this.customMetrics.get(name).title = record.title;
    }
    this._saveCustomTools();
    this.agent?.events?.emitEvent?.('custom_tool_updated', { action: existing ? 'updated' : 'created', name, kind });
    return record;
  }

  unregisterCustomTool(name) {
    const key = String(name || '').trim();
    const existed = this.customTools.delete(key);
    this.customMetrics.delete(key);
    if (existed) {
      this._saveCustomTools();
      this.agent?.events?.emitEvent?.('custom_tool_updated', { action: 'deleted', name: key });
    }
    return existed;
  }

  getCustomTool(name) {
    return this.customTools.get(String(name || '').trim()) || null;
  }

  listCustomTools() {
    return [...this.customTools.values()];
  }

  _ensureMetric(name, kind = 'builtin') {
    if (kind === 'custom') {
      if (!this.customMetrics.has(name)) {
        const def = this.customTools.get(name);
        this.customMetrics.set(name, emptyMetric({
          name,
          mcpName: `custom:${name}`,
          category: 'custom',
          kind: 'custom',
          title: def?.title || name,
        }));
      }
      return this.customMetrics.get(name);
    }
    if (!this.builtinMetrics.has(name)) {
      const def = BUILTIN_BY_NAME.get(name) || { name, mcpName: `mc_${name}`, category: 'other', title: name, capability: null };
      this.builtinMetrics.set(name, emptyMetric({ ...def, kind: 'builtin' }));
    }
    return this.builtinMetrics.get(name);
  }

  beginCall(name, args = null, { kind = 'builtin', source = 'dispatch', quiet = null } = {}) {
    const metric = this._ensureMetric(name, kind);
    const id = `call-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const startedAtMs = Date.now();
    const argsSummary = compactArgs(args);
    metric.inFlight++;
    metric.status = 'running';
    metric.lastArgs = argsSummary;

    const active = {
      id,
      name,
      mcpName: metric.mcpName,
      kind,
      category: metric.category,
      source,
      startedAtMs,
      startedAt: new Date(startedAtMs).toISOString(),
      argsSummary,
      quiet: quiet !== null ? quiet : (kind === 'builtin' && QUIET_EVENT_TOOLS.has(name)),
    };
    this.activeCalls.set(id, active);

    if (!active.quiet) {
      this.agent?.events?.emitEvent?.('tool_start', {
        callId: id,
        tool: metric.mcpName,
        name,
        kind,
        source,
        args: argsSummary,
      });
    }
    return id;
  }

  endCall(id, { ok = true, error = null, result = null } = {}) {
    const active = this.activeCalls.get(id);
    if (!active) return;
    this.activeCalls.delete(id);

    const metric = this._ensureMetric(active.name, active.kind);
    const durationMs = Math.max(0, Date.now() - active.startedAtMs);
    metric.inFlight = Math.max(0, metric.inFlight - 1);
    metric.calls++;
    metric.totalDurationMs += durationMs;
    metric.lastDurationMs = durationMs;
    metric.lastAt = new Date().toISOString();

    const errMsg = !ok ? (typeof error === 'string' ? error : error?.message || result?.error?.message || 'Tool failed') : null;
    if (ok) {
      metric.okCount++;
      metric.lastError = null;
    } else {
      metric.errorCount++;
      metric.lastError = errMsg;
    }
    metric.status = metric.inFlight > 0 ? 'running' : ok ? 'ok' : 'error';

    const record = {
      id,
      name: active.name,
      mcpName: active.mcpName,
      kind: active.kind,
      category: active.category,
      source: active.source,
      status: ok ? 'ok' : 'error',
      startedAt: active.startedAt,
      finishedAt: metric.lastAt,
      durationMs,
      argsSummary: active.argsSummary,
      ...(errMsg ? { error: errMsg } : {}),
    };
    this.recentCalls.push(record);
    if (this.recentCalls.length > 80) this.recentCalls.shift();

    if (active.kind === 'custom' || active.name === 'script' || active.name === 'sequence') {
      this.customRuns.push({
        ...record,
        ...(result?.callsCount !== undefined ? { callsCount: result.callsCount } : {}),
        ...(result?.completedSteps !== undefined ? { completedSteps: result.completedSteps, totalSteps: result.totalSteps } : {}),
      });
      if (this.customRuns.length > 30) this.customRuns.shift();
    }

    if (!active.quiet) {
      this.agent?.events?.emitEvent?.('tool_done', {
        callId: id,
        tool: active.mcpName,
        name: active.name,
        kind: active.kind,
        ok,
        durationMs,
        ...(errMsg ? { error: errMsg } : {}),
      });
    }
  }

  async track(name, args, fn, opts = {}) {
    const id = this.beginCall(name, args, opts);
    try {
      const res = await fn();
      const ok = !(res && typeof res === 'object' && res.ok === false);
      this.endCall(id, { ok, error: ok ? null : res?.error, result: res });
      return res;
    } catch (e) {
      const ae = toAgentError(e);
      this.endCall(id, { ok: false, error: ae.message });
      throw e;
    }
  }

  snapshot({ capabilities = null } = {}) {
    const now = Date.now();
    const serializeMetric = (m) => ({
      name: m.name,
      mcpName: m.mcpName,
      category: m.category,
      kind: m.kind,
      title: m.title,
      capability: m.capability,
      supported: !m.capability || !capabilities ? true : capabilities[m.capability] !== false,
      status: m.status,
      inFlight: m.inFlight,
      calls: m.calls,
      okCount: m.okCount,
      errorCount: m.errorCount,
      lastDurationMs: m.lastDurationMs,
      avgDurationMs: m.calls > 0 ? Math.round(m.totalDurationMs / m.calls) : null,
      lastAt: m.lastAt,
      lastArgs: m.lastArgs,
      lastError: m.lastError,
    });

    const builtin = [...this.builtinMetrics.values()].map(serializeMetric);
    const custom = [...this.customTools.values()].map((def) => {
      const m = this._ensureMetric(def.name, 'custom');
      return {
        ...serializeMetric(m),
        toolKind: def.kind,
        description: def.description,
        tags: def.tags,
        defaultArgs: def.defaultArgs,
        code: def.code || null,
        steps: def.steps || null,
        createdAt: def.createdAt,
        updatedAt: def.updatedAt,
      };
    });

    const active = [...this.activeCalls.values()].map((c) => ({
      id: c.id,
      name: c.name,
      mcpName: c.mcpName,
      kind: c.kind,
      category: c.category,
      source: c.source,
      startedAt: c.startedAt,
      elapsedMs: Math.max(0, now - c.startedAtMs),
      argsSummary: c.argsSummary,
    }));

    return {
      summary: {
        builtinTotal: builtin.length,
        builtinActive: builtin.filter((t) => t.inFlight > 0).length,
        builtinCalls: builtin.reduce((s, t) => s + t.calls, 0),
        builtinErrors: builtin.reduce((s, t) => s + t.errorCount, 0),
        customTotal: custom.length,
        customActive: custom.filter((t) => t.inFlight > 0).length,
        customCalls: custom.reduce((s, t) => s + t.calls, 0),
        customErrors: custom.reduce((s, t) => s + t.errorCount, 0),
        activeCalls: active.length,
      },
      active,
      builtin,
      custom,
      customRuns: this.customRuns.slice(-25).reverse(),
      recentCalls: this.recentCalls.slice(-50).reverse(),
    };
  }
}
