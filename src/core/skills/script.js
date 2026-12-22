import vm from 'node:vm';
import { AgentError, CODES, toAgentError } from '../errors.js';
import { clampInt } from '../util.js';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeFor } from '../task-runtime.js';
import { normalizeToolName, runSequence, SEQUENCE_ALLOWED_TOOLS } from './pipeline.js';

/* ----------------------------- script sandbox ------------------------------ */

export async function runScript(agent, args = {}) {
  const code = typeof args.code === 'string' ? args.code : typeof args.script === 'string' ? args.script : '';
  if (!code.trim()) throw new AgentError(CODES.INVALID_ARGS, 'code (JavaScript async body) is required');
  if (code.length > 32768) throw new AgentError(CODES.INVALID_ARGS, 'code exceeds 32KB limit');

  const timeoutMs = clampInt(args.timeoutMs, 1000, 300000, 60000);
  const maxCalls = clampInt(args.maxCalls, 1, 500, 100);
  const t0 = Date.now();
  const deadline = t0 + timeoutMs;
  const logs = [];
  const trace = [];
  let callsCount = 0;
  let aborted = false;
  let abortReason = null;

  const runtime = runtimeFor(agent);
  const cancelled = Promise.withResolvers();
  const control = new AbortController();
  const cancelHook = (reason = 'Cancelled by mc_stop') => {
    aborted = true;
    abortReason = reason;
    cancelled.reject(new AgentError(CODES.CANCELLED, reason));
    control.abort(reason);
  };
  runtime.scripts.add(cancelHook);

  const checkAbort = () => {
    if (aborted) throw new AgentError(CODES.CANCELLED, abortReason || 'Script cancelled');
    if (Date.now() >= deadline) throw new AgentError(CODES.TIMEOUT, `Script exceeded timeoutMs (${timeoutMs}ms)`);
  };

  const logFn = (...parts) => {
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    if (logs.length < 200) logs.push(line.slice(0, 1000));
  };

  const callTool = async (toolName, toolArgs = {}) => {
    checkAbort();
    const raw = String(toolName || '').trim();
    const isCustom = raw.startsWith('custom:');
    const norm = isCustom ? raw : normalizeToolName(raw);
    if (!isCustom && !SEQUENCE_ALLOWED_TOOLS.has(norm) && norm !== 'sequence' && norm !== 'custom_tool') {
      throw new AgentError(CODES.INVALID_ARGS, `Script cannot call disallowed tool "${toolName}"`);
    }
    callsCount++;
    if (callsCount > maxCalls) {
      throw new AgentError(CODES.ACTION_FAILED, `Script exceeded maxCalls limit (${maxCalls})`);
    }
    const ct0 = Date.now();
    try {
      const res = isCustom
        ? await agent.runCustomTool(raw.slice('custom:'.length), toolArgs)
        : norm === 'sequence'
          ? await runSequence(agent, toolArgs)
          : await agent.dispatch(norm, toolArgs);
      trace.push({ tool: norm, ok: res?.ok !== false, elapsedMs: Date.now() - ct0 });
      if (trace.length > 120) trace.shift();
      return res;
    } catch (e) {
      trace.push({ tool: norm, ok: false, elapsedMs: Date.now() - ct0, error: e.message });
      if (trace.length > 120) trace.shift();
      throw e;
    }
  };

  const mc = Object.freeze({
    call: callTool,
    state: () => callTool('state', {}),
    observe: (a = {}) => callTool('observe', a),
    screen: () => callTool('screen', {}),
    chat: (msg) => callTool('chat', typeof msg === 'string' ? { message: msg } : msg),
    move: (a = {}) => callTool('move', a),
    look: (a = {}) => callTool('look', a),
    interact: (a = {}) => callTool('interact', a),
    click: (a = {}) => callTool('click', a),
    goto: (a = {}) => callTool('goto', a),
    mine: (a = {}) => callTool('mine', a),
    follow: (a = {}) => callTool('follow', a),
    stop: (a = {}) => callTool('stop', a),
    path: (a = {}) => callTool('path', a),
    navConfig: (a = {}) => callTool('nav_config', a),
    navAction: (a = {}) => callTool('nav_action', a),
    craft: (a = {}) => callTool('craft', a),
    obtain: (a = {}) => callTool('obtain', a),
    container: (a = {}) => callTool('container', a),
    inventory: (a = {}) => callTool('inventory', a),
    smelt: (a = {}) => callTool('smelt', a),
    world: (a = {}) => callTool('world', a),
    build: (a = {}) => callTool('build', a),
    memory: (a = {}) => callTool('memory', a),
    waypoint: (a = {}) => callTool('waypoint', a),
    events: (a = {}) => callTool('events', a),
    idle: (a = {}) => callTool('idle', a),
    queue: (a = {}) => { checkAbort(); return agent.queue.handle(a); },
    lua: (a = {}) => callTool('lua', a),
    sequence: (a = {}) => callTool('sequence', a),
    customTool: (a = {}) => callTool('custom_tool', a),
    runCustom: (name, p = {}) => callTool(`custom:${name}`, p),
    wait: async (ms) => {
      checkAbort();
      const clamped = clampInt(ms, 1, 30000, 500);
      await delay(Math.min(clamped, Math.max(1, deadline - Date.now())), null, { signal: control.signal });
      checkAbort();
    },
    sleep: async (ms) => {
      checkAbort();
      const clamped = clampInt(ms, 1, 30000, 500);
      await delay(Math.min(clamped, Math.max(1, deadline - Date.now())), null, { signal: control.signal });
      checkAbort();
    },
    log: logFn,
    checkAbort,
  });

  const sandbox = vm.createContext({
    mc,
    args: args.params ?? {},
    console: { log: logFn, info: logFn, warn: logFn, error: logFn },
    Math,
    JSON,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    Promise,
  });

  let timer = null;
  try {
    const wrapped = `(async (mc, args) => {\n${code}\n})(mc, args)`;
    const execPromise = runtime.within({ signal: control.signal }, () =>
      Promise.resolve(vm.runInContext(wrapped, sandbox, { timeout: timeoutMs, filename: 'mc-agent-script.js' })));
    const timeoutPromise = new Promise((_, rej) => {
      timer = setTimeout(() => {
        aborted = true;
        abortReason = `Script timed out after ${timeoutMs}ms`;
        rej(new AgentError(CODES.TIMEOUT, abortReason));
        control.abort(abortReason);
      }, timeoutMs);
    });
    const result = await Promise.race([execPromise, timeoutPromise, cancelled.promise]);
    // Ensure result is JSON-serializable
    let safeResult = result;
    try {
      safeResult = result === undefined ? null : JSON.parse(JSON.stringify(result));
    } catch {
      safeResult = String(result);
    }
    return {
      ok: true,
      result: safeResult,
      logs,
      callsCount,
      trace,
      elapsedMs: Date.now() - t0,
    };
  } catch (e) {
    const ae = e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
      ? new AgentError(CODES.TIMEOUT, 'Script exceeded its CPU time budget')
      : toAgentError(e, CODES.ACTION_FAILED);
    return {
      ok: false,
      result: null,
      logs,
      callsCount,
      trace,
      elapsedMs: Date.now() - t0,
      error: { code: ae.code, message: ae.message, ...(ae.details ? { details: ae.details } : {}) },
    };
  } finally {
    if (timer) clearTimeout(timer);
    runtime.scripts.delete(cancelHook);
  }
}
