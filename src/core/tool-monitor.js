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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { AgentError, CODES, toAgentError } from './errors.js';
import { SEQUENCE_ALLOWED_TOOLS, normalizeToolName } from './skills/pipeline.js';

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
  { name: 'custom_tool', mcpName: 'mc_custom_tool', category: 'orchestration', title: '自定义工具管理与运行', capability: null },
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
        const normalized = {
          ...item,
          enabled: item.enabled !== false,
          paramsSchema: this._normalizeParamsSchema(item.paramsSchema),
        };
        this.customTools.set(item.name, normalized);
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
        version: 2,
        updatedAt: new Date().toISOString(),
        tools: [...this.customTools.values()],
      };
      const tmp = `${this.storeFile}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmp, this.storeFile);
    } catch (e) {
      this.agent?.logger?.warn?.('failed to persist custom tools', e.message);
    }
  }

  _normalizeParamsSchema(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
    const allowedTypes = new Set(['string', 'number', 'boolean', 'object', 'array', 'any']);
    const out = {};
    for (const [key, spec] of Object.entries(schema)) {
      const k = String(key || '').trim();
      if (!k) continue;
      if (typeof spec === 'string') {
        out[k] = { type: allowedTypes.has(spec) ? spec : 'any', required: false };
      } else if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
        const type = allowedTypes.has(String(spec.type || 'any').toLowerCase()) ? String(spec.type || 'any').toLowerCase() : 'any';
        const enumVals = Array.isArray(spec.enum) && spec.enum.length
          ? spec.enum.filter((v) => v !== undefined).slice(0, 50)
          : null;
        const min = spec.min !== undefined && spec.min !== null && spec.min !== '' && Number.isFinite(Number(spec.min)) ? Number(spec.min) : null;
        const max = spec.max !== undefined && spec.max !== null && spec.max !== '' && Number.isFinite(Number(spec.max)) ? Number(spec.max) : null;
        out[k] = {
          type,
          required: spec.required === true,
          ...(spec.default !== undefined ? { default: spec.default } : {}),
          ...(spec.description ? { description: String(spec.description).trim().slice(0, 200) } : {}),
          ...(enumVals ? { enum: enumVals } : {}),
          ...(min !== null ? { min } : {}),
          ...(max !== null ? { max } : {}),
        };
      }
    }
    return out;
  }

  _validateSequenceStep(st, pathLabel, depth = 0) {
    if (depth > 3) {
      throw new AgentError(CODES.INVALID_ARGS, `Sequence step ${pathLabel} exceeds max nesting depth`);
    }
    if (!st || typeof st !== 'object' || Array.isArray(st)) {
      throw new AgentError(CODES.INVALID_ARGS, `Sequence step ${pathLabel} must be an object`);
    }
    if (Array.isArray(st.parallel)) {
      if (!st.parallel.length) {
        throw new AgentError(CODES.INVALID_ARGS, `Sequence step ${pathLabel}.parallel must be a non-empty array`);
      }
      for (let j = 0; j < st.parallel.length; j++) {
        this._validateSequenceStep(st.parallel[j], `${pathLabel}.parallel[${j}]`, depth + 1);
      }
      return;
    }
    if (!st.tool || typeof st.tool !== 'string') {
      throw new AgentError(CODES.INVALID_ARGS, `Sequence step ${pathLabel} must specify "tool" or "parallel"`);
    }
    const rawTool = st.tool.trim();
    if (rawTool.startsWith('custom:')) {
      const targetName = rawTool.slice('custom:'.length).trim();
      if (!CUSTOM_NAME_RE.test(targetName)) {
        throw new AgentError(CODES.INVALID_ARGS, `Sequence step ${pathLabel} references invalid custom tool "${rawTool}"`);
      }
    } else {
      const norm = normalizeToolName(rawTool);
      if (!SEQUENCE_ALLOWED_TOOLS.has(norm)) {
        throw new AgentError(CODES.INVALID_ARGS, `Sequence step ${pathLabel} uses unsupported or disallowed tool "${st.tool}"`, { allowed: [...SEQUENCE_ALLOWED_TOOLS] });
      }
    }
    if (st.lookahead !== undefined) {
      if (!Array.isArray(st.lookahead)) {
        throw new AgentError(CODES.INVALID_ARGS, `Sequence step ${pathLabel}.lookahead must be an array`);
      }
      for (let j = 0; j < st.lookahead.length; j++) {
        this._validateSequenceStep(st.lookahead[j], `${pathLabel}.lookahead[${j}]`, depth + 1);
      }
    }
  }

  validateCustomToolDefinition(spec = {}) {
    if (spec.defaultArgs !== undefined && (spec.defaultArgs === null || typeof spec.defaultArgs !== 'object' || Array.isArray(spec.defaultArgs))) {
      throw new AgentError(CODES.INVALID_ARGS, 'Custom tool defaultArgs must be a JSON object');
    }
    if (spec.paramsSchema !== undefined && (spec.paramsSchema === null || typeof spec.paramsSchema !== 'object' || Array.isArray(spec.paramsSchema))) {
      throw new AgentError(CODES.INVALID_ARGS, 'Custom tool paramsSchema must be a JSON object');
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
      try {
        // Syntax-only compile check (does not execute user code)
        new vm.Script(`(async () => {\n${spec.code}\n})`);
      } catch (err) {
        throw new AgentError(CODES.INVALID_ARGS, `Custom script syntax error: ${err.message}`);
      }
    } else {
      if (!Array.isArray(spec.steps) || !spec.steps.length || spec.steps.length > 50) {
        throw new AgentError(CODES.INVALID_ARGS, 'Custom sequence tool requires 1..50 "steps"');
      }
      for (let i = 0; i < spec.steps.length; i++) {
        this._validateSequenceStep(spec.steps[i], `${i}`, 0);
      }
    }
    return { ok: true, kind };
  }

  resolveCustomToolParams(def, rawParams = {}) {
    if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
      throw new AgentError(CODES.INVALID_ARGS, 'Custom tool params must be an object');
    }
    const schema = this._normalizeParamsSchema(def?.paramsSchema);
    const schemaDefaults = {};
    for (const [k, rule] of Object.entries(schema)) {
      if (rule && rule.default !== undefined) schemaDefaults[k] = rule.default;
    }
    const merged = { ...schemaDefaults, ...(def?.defaultArgs || {}), ...rawParams };
    for (const [k, rule] of Object.entries(schema)) {
      const val = merged[k];
      if (rule.required && (val === undefined || val === null || val === '')) {
        throw new AgentError(CODES.INVALID_ARGS, `Custom tool "${def.name || 'draft'}" requires parameter "${k}"`);
      }
      if (val === undefined || val === null) continue;
      if (rule.type === 'number') {
        const n = Number(val);
        if (!Number.isFinite(n)) throw new AgentError(CODES.INVALID_ARGS, `Parameter "${k}" must be a number`);
        if (rule.min !== undefined && n < rule.min) {
          throw new AgentError(CODES.INVALID_ARGS, `Parameter "${k}" must be >= ${rule.min}`);
        }
        if (rule.max !== undefined && n > rule.max) {
          throw new AgentError(CODES.INVALID_ARGS, `Parameter "${k}" must be <= ${rule.max}`);
        }
        merged[k] = n;
      } else if (rule.type === 'boolean') {
        if (typeof val === 'string') {
          const low = val.trim().toLowerCase();
          if (low === 'true' || low === '1') merged[k] = true;
          else if (low === 'false' || low === '0') merged[k] = false;
          else throw new AgentError(CODES.INVALID_ARGS, `Parameter "${k}" must be a boolean`);
        } else if (typeof val !== 'boolean') {
          throw new AgentError(CODES.INVALID_ARGS, `Parameter "${k}" must be a boolean`);
        }
      } else if (rule.type === 'string') {
        if (typeof val !== 'string') merged[k] = String(val);
      } else if (rule.type === 'array') {
        if (!Array.isArray(val)) throw new AgentError(CODES.INVALID_ARGS, `Parameter "${k}" must be an array`);
      } else if (rule.type === 'object') {
        if (typeof val !== 'object' || Array.isArray(val)) throw new AgentError(CODES.INVALID_ARGS, `Parameter "${k}" must be an object`);
      }
      if (Array.isArray(rule.enum) && rule.enum.length && !rule.enum.includes(merged[k])) {
        throw new AgentError(CODES.INVALID_ARGS, `Parameter "${k}" must be one of: ${rule.enum.join(', ')}`);
      }
    }
    return merged;
  }

  registerCustomTool(spec = {}) {
    const name = String(spec.name || '').trim();
    if (!CUSTOM_NAME_RE.test(name)) {
      throw new AgentError(CODES.INVALID_ARGS, 'Custom tool name must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/');
    }
    const { kind } = this.validateCustomToolDefinition(spec);

    const existing = this.customTools.get(name);
    const now = new Date().toISOString();
    const record = {
      name,
      title: String(spec.title || name).trim().slice(0, 80),
      description: String(spec.description || '').trim().slice(0, 400),
      kind,
      enabled: spec.enabled !== undefined ? Boolean(spec.enabled) : (existing?.enabled ?? true),
      ...(kind === 'script' ? { code: spec.code } : { steps: spec.steps }),
      defaultArgs: spec.defaultArgs && typeof spec.defaultArgs === 'object' && !Array.isArray(spec.defaultArgs) ? spec.defaultArgs : {},
      paramsSchema: this._normalizeParamsSchema(spec.paramsSchema ?? existing?.paramsSchema),
      ...(spec.timeoutMs !== undefined && spec.timeoutMs !== null && spec.timeoutMs !== '' && Number.isFinite(Number(spec.timeoutMs))
        ? { timeoutMs: Math.max(1000, Math.min(300000, Math.floor(Number(spec.timeoutMs)))) }
        : {}),
      ...(spec.maxCalls !== undefined && spec.maxCalls !== null && spec.maxCalls !== '' && Number.isFinite(Number(spec.maxCalls))
        ? { maxCalls: Math.max(1, Math.min(500, Math.floor(Number(spec.maxCalls)))) }
        : {}),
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
    this.agent?.events?.emitEvent?.('custom_tool_updated', { action: existing ? 'updated' : 'created', name, kind, enabled: record.enabled });
    return record;
  }

  updateCustomTool(name, patch = {}) {
    const key = String(name || '').trim();
    const existing = this.customTools.get(key);
    if (!existing) throw new AgentError(CODES.INVALID_ARGS, `Unknown custom tool "${key}"`);
    return this.registerCustomTool({
      ...existing,
      ...patch,
      name: key,
    });
  }

  setCustomToolEnabled(name, enabled) {
    return this.updateCustomTool(name, { enabled: Boolean(enabled) });
  }

  exportCustomTools(names = null) {
    const filter = Array.isArray(names) && names.length ? new Set(names.map((n) => String(n).trim())) : null;
    const tools = [...this.customTools.values()].filter((t) => !filter || filter.has(t.name));
    return {
      version: 2,
      exportedAt: new Date().toISOString(),
      count: tools.length,
      tools,
    };
  }

  importCustomTools(payload = {}, { overwrite = true } = {}) {
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.tools) ? payload.tools : null;
    if (!list) throw new AgentError(CODES.INVALID_ARGS, 'Import payload must be an array or { tools: [...] }');
    const imported = [];
    const skipped = [];
    const errors = [];
    for (const item of list) {
      const name = String(item?.name || '').trim();
      if (!overwrite && name && this.customTools.has(name)) {
        skipped.push(name);
        continue;
      }
      try {
        const rec = this.registerCustomTool(item);
        imported.push(rec.name);
      } catch (e) {
        errors.push({ name: name || '(unnamed)', error: e.message });
      }
    }
    return { ok: errors.length === 0, imported, skipped, errors, total: list.length };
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
        enabled: def.enabled !== false,
        description: def.description,
        tags: def.tags,
        defaultArgs: def.defaultArgs,
        paramsSchema: def.paramsSchema || {},
        timeoutMs: def.timeoutMs ?? null,
        maxCalls: def.maxCalls ?? null,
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
