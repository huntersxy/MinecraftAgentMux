/**
 * Composable step pipeline (`runSequence`) and sandboxed programmable execution
 * (`runScript`) built on top of the unified McAgent dispatch layer.
 *
 * Both run identically across Mineflayer, adapted:<id>, and HeadlessMC modes,
 * letting AI agents either chain reusable shortcuts with zero extra LLM turns
 * (`mc_sequence`) or write custom async control logic (`mc_script`).
 */
import vm from 'node:vm';
import { AgentError, CODES, toAgentError } from '../errors.js';
import { clampInt, sleep } from '../util.js';

export const SEQUENCE_ALLOWED_TOOLS = new Set([
  'state', 'observe', 'screen', 'chat', 'move', 'look', 'interact', 'click',
  'set_text', 'press_key', 'wait', 'logs',
  'goto', 'mine', 'follow', 'stop', 'path', 'nav_config', 'nav_action',
  'craft', 'obtain', 'container', 'inventory', 'smelt', 'world', 'build', 'memory', 'waypoint',
  'events', 'idle',
]);

export function normalizeToolName(name) {
  return String(name || '').trim().toLowerCase().replace(/^mc_/, '');
}

function getByPath(root, dotted) {
  if (!dotted) return root;
  const parts = String(dotted).split('.').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    const idx = /^\d+$/.test(part) ? Number(part) : part;
    cur = cur[idx];
  }
  return cur;
}

export function resolveReference(refStr, ctx) {
  const s = String(refStr);
  if (s === '$prev') return ctx.prev;
  if (s.startsWith('$prev.')) return getByPath(ctx.prev, s.slice('$prev.'.length));
  if (s === '$params') return ctx.params;
  if (s.startsWith('$params.')) return getByPath(ctx.params, s.slice('$params.'.length));
  if (s.startsWith('$steps.')) {
    const rest = s.slice('$steps.'.length);
    const dot = rest.indexOf('.');
    if (dot < 0) return ctx.steps[rest];
    const stepId = rest.slice(0, dot);
    return getByPath(ctx.steps[stepId], rest.slice(dot + 1));
  }
  return undefined;
}

export function interpolateArgs(value, ctx) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\$(prev|steps|params)(\.[A-Za-z0-9_-]+)*$/.test(trimmed)) {
      const resolved = resolveReference(trimmed, ctx);
      return resolved !== undefined ? resolved : value;
    }
    return value.replace(/\$(?:prev|steps|params)(?:\.[A-Za-z0-9_-]+)+/g, (match) => {
      const r = resolveReference(match, ctx);
      return r === undefined ? match : (typeof r === 'object' ? JSON.stringify(r) : String(r));
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolateArgs(v, ctx));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateArgs(v, ctx);
    }
    return out;
  }
  return value;
}

export function evaluateCondition(when, ctx) {
  if (!when) return true;
  if (typeof when === 'string') {
    return Boolean(resolveReference(when, ctx));
  }
  if (typeof when === 'object') {
    const actual = when.path ? resolveReference(when.path, ctx) : undefined;
    if (when.exists === true) return actual !== undefined && actual !== null;
    if (when.exists === false) return actual === undefined || actual === null;
    if (when.equals !== undefined) return actual === when.equals;
    if (when.notEquals !== undefined) return actual !== when.notEquals;
    if (when.gt !== undefined) return Number(actual) > Number(when.gt);
    if (when.gte !== undefined) return Number(actual) >= Number(when.gte);
    if (when.lt !== undefined) return Number(actual) < Number(when.lt);
    if (when.lte !== undefined) return Number(actual) <= Number(when.lte);
    return Boolean(actual);
  }
  return Boolean(when);
}

export async function runSequence(agent, args = {}) {
  const rawSteps = args.steps;
  if (!Array.isArray(rawSteps) || !rawSteps.length) {
    throw new AgentError(CODES.INVALID_ARGS, 'steps must be a non-empty array of { id?, tool, args?, parallel?, lookahead?, onError?, retries?, when? }');
  }
  if (rawSteps.length > 50) {
    throw new AgentError(CODES.INVALID_ARGS, `Too many steps (${rawSteps.length}); max is 50`);
  }
  const seqParams = args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? args.params : {};
  // Async / background mode: hand off directly to ActionQueue so AI returns immediately
  // and can hot-edit pending steps while step 1 runs!
  if ((args.background === true || args.waitMs !== undefined) && args.dryRun !== true && agent.queue) {
    const preInterpolated = Object.keys(seqParams).length
      ? rawSteps.map((s) => (s && typeof s === 'object' && s.args ? { ...s, args: interpolateArgs(s.args, { prev: null, steps: {}, params: seqParams }) } : s))
      : rawSteps;
    return await agent.queue.handle({
      action: 'enqueue',
      steps: preInterpolated,
      waitMs: args.waitMs ?? 0,
      stopOnDanger: args.stopOnDanger,
      dangerHealth: args.dangerHealth,
    });
  }
  const normalizeOne = (s, i) => {
    if (!s || typeof s !== 'object') throw new AgentError(CODES.INVALID_ARGS, `Step ${i} must be an object`);
    if (Array.isArray(s.parallel) && s.parallel.length) {
      return {
        index: i,
        id: s.id ? String(s.id) : `step_${i}`,
        kind: 'parallel',
        parallel: s.parallel.map((sub, j) => normalizeOne(sub, j)),
        onError: ['stop', 'continue', 'retry'].includes(s.onError) ? s.onError : 'stop',
        retries: 0,
        when: s.when ?? null,
      };
    }
    if (!s.tool) throw new AgentError(CODES.INVALID_ARGS, `Step ${i} is missing "tool" or "parallel"`);
    const rawTool = String(s.tool).trim();
    const isCustom = rawTool.startsWith('custom:');
    const tool = isCustom ? rawTool : normalizeToolName(rawTool);
    if (isCustom) {
      const customName = rawTool.slice('custom:'.length).trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(customName)) {
        throw new AgentError(CODES.INVALID_ARGS, `Step ${i} references invalid custom tool "${s.tool}"`);
      }
    } else if (!SEQUENCE_ALLOWED_TOOLS.has(tool)) {
      throw new AgentError(CODES.INVALID_ARGS, `Step ${i} uses unsupported or disallowed sequence tool "${s.tool}"`, { allowed: [...SEQUENCE_ALLOWED_TOOLS] });
    }
    const lookahead = Array.isArray(s.lookahead) && s.lookahead.length
      ? s.lookahead.map((sub, j) => normalizeOne(sub, j))
      : null;
    return {
      index: i,
      id: s.id ? String(s.id) : `step_${i}`,
      kind: 'tool',
      tool,
      args: s.args && typeof s.args === 'object' ? s.args : {},
      ...(lookahead ? { lookahead } : {}),
      onError: ['stop', 'continue', 'retry'].includes(s.onError) ? s.onError : 'stop',
      retries: clampInt(s.retries, 0, 5, s.onError === 'retry' ? 2 : 0),
      when: s.when ?? null,
    };
  };
  const normalizedSteps = rawSteps.map((s, i) => normalizeOne(s, i));

  if (args.dryRun === true) {
    const previewCtx = { prev: null, steps: {}, params: seqParams };
    const previewStep = (s) => (s.kind === 'parallel'
      ? {
          index: s.index,
          id: s.id,
          kind: 'parallel',
          parallel: s.parallel.map(previewStep),
          onError: s.onError,
          hasCondition: !!s.when,
        }
      : {
          index: s.index,
          id: s.id,
          tool: s.tool,
          args: interpolateArgs(s.args, previewCtx),
          ...(s.lookahead ? { lookahead: s.lookahead.map(previewStep) } : {}),
          onError: s.onError,
          retries: s.retries,
          hasCondition: !!s.when,
        });
    return {
      ok: true,
      dryRun: true,
      totalSteps: normalizedSteps.length,
      params: seqParams,
      steps: normalizedSteps.map(previewStep),
    };
  }

  const stopOnDanger = args.stopOnDanger !== false;
  const dangerHealth = clampInt(args.dangerHealth, 1, 18, 6);
  const t0 = Date.now();
  const ctx = { prev: null, steps: {}, params: seqParams };
  const results = [];
  let completedSteps = 0;
  let skippedSteps = 0;
  let failedStep = null;

  for (const step of normalizedSteps) {
    // Safety check between steps
    if (stopOnDanger && step.tool !== 'stop' && step.tool !== 'state' && step.tool !== 'inventory') {
      try {
        const st = await agent.dispatch('state', {});
        if (st?.dead || (typeof st?.health === 'number' && st.health <= dangerHealth)) {
          failedStep = {
            index: step.index,
            id: step.id,
            tool: step.tool,
            error: { code: CODES.ACTION_FAILED, reason: st?.dead ? 'DEATH' : 'DANGER_LOW_HEALTH', message: `Sequence halted before step "${step.id}" due to low health (${st?.health})` },
          };
          results.push({ index: step.index, id: step.id, tool: step.tool, ok: false, elapsedMs: 0, error: failedStep.error });
          break;
        }
      } catch {
        /* ignore state pre-check errors */
      }
    }

    if (step.when && !evaluateCondition(step.when, ctx)) {
      skippedSteps++;
      const entry = { index: step.index, id: step.id, tool: step.tool, ok: true, skipped: true, elapsedMs: 0 };
      results.push(entry);
      ctx.steps[step.id] = entry;
      continue;
    }

    if (step.kind === 'parallel') {
      const st0 = Date.now();
      const subResults = await Promise.all(
        step.parallel.map(async (sub) => {
          try {
            const subArgs = interpolateArgs(sub.args, ctx);
            const r = await agent.dispatch(sub.tool, subArgs);
            ctx.steps[sub.id] = r;
            return { id: sub.id, tool: sub.tool, ok: r?.ok !== false, result: r };
          } catch (e) {
            const ae = toAgentError(e);
            const errObj = { id: sub.id, tool: sub.tool, ok: false, error: { code: ae.code, message: ae.message } };
            ctx.steps[sub.id] = errObj;
            return errObj;
          }
        }),
      );
      const stepOk = subResults.every((r) => r.ok);
      const entry = { index: step.index, id: step.id, kind: 'parallel', ok: stepOk, elapsedMs: Date.now() - st0, result: { ok: stepOk, parallel: subResults } };
      results.push(entry);
      ctx.prev = entry.result;
      ctx.steps[step.id] = entry.result;
      if (stepOk) completedSteps++;
      else if (step.onError !== 'continue') {
        failedStep = { index: step.index, id: step.id, tool: 'parallel', error: subResults.find((r) => !r.ok)?.error };
        break;
      }
      continue;
    }

    // Launch optional lookahead tasks concurrently while this physical step runs
    let lookaheadPromise = null;
    if (step.lookahead?.length) {
      lookaheadPromise = Promise.all(
        step.lookahead.map(async (la) => {
          try {
            const laArgs = interpolateArgs(la.args, ctx);
            const r = await agent.dispatch(la.tool, laArgs);
            ctx.steps[la.id] = r;
            return { id: la.id, tool: la.tool, ok: r?.ok !== false, result: r };
          } catch (e) {
            const ae = toAgentError(e);
            const errObj = { id: la.id, tool: la.tool, ok: false, error: { code: ae.code, message: ae.message } };
            ctx.steps[la.id] = errObj;
            return errObj;
          }
        }),
      );
    }

    const resolvedArgs = interpolateArgs(step.args, ctx);
    const st0 = Date.now();
    let attempt = 0;
    let lastErr = null;
    let stepResult = null;
    let stepOk = false;

    while (attempt <= step.retries) {
      attempt++;
      try {
        stepResult = await agent.dispatch(step.tool, resolvedArgs);
        if (stepResult && stepResult.ok === false) {
          lastErr = stepResult.error || { code: CODES.ACTION_FAILED, message: stepResult.message || `Step "${step.id}" returned ok=false` };
        } else {
          stepOk = true;
          lastErr = null;
          break;
        }
      } catch (e) {
        const ae = toAgentError(e);
        lastErr = { code: ae.code, message: ae.message, ...(ae.details ? { details: ae.details } : {}) };
      }
      if (attempt <= step.retries) await sleep(350);
    }

    const lookaheadResults = lookaheadPromise ? await lookaheadPromise.catch(() => null) : null;
    const elapsedMs = Date.now() - st0;
    const entry = {
      index: step.index,
      id: step.id,
      tool: step.tool,
      ok: stepOk,
      attempts: attempt,
      elapsedMs,
      ...(stepResult !== null ? { result: stepResult } : {}),
      ...(lookaheadResults ? { lookahead: lookaheadResults } : {}),
      ...(lastErr ? { error: lastErr } : {}),
    };
    results.push(entry);
    ctx.prev = stepResult ?? entry;
    ctx.steps[step.id] = stepResult ?? entry;

    if (stepOk) {
      completedSteps++;
    } else if (step.onError !== 'continue') {
      failedStep = { index: step.index, id: step.id, tool: step.tool, error: lastErr };
      break;
    }
  }

  return {
    ok: !failedStep,
    totalSteps: normalizedSteps.length,
    executedSteps: results.length - skippedSteps,
    completedSteps,
    skippedSteps,
    failedStep,
    elapsedMs: Date.now() - t0,
    results,
  };
}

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

  const cancelHook = (reason = 'Cancelled by mc_stop') => {
    aborted = true;
    abortReason = reason;
  };
  agent._activeScriptCancel = cancelHook;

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
    queue: (a = {}) => agent.queue.handle(a),
    sequence: (a = {}) => callTool('sequence', a),
    customTool: (a = {}) => callTool('custom_tool', a),
    runCustom: (name, p = {}) => callTool(`custom:${name}`, p),
    wait: async (ms) => {
      checkAbort();
      const clamped = clampInt(ms, 1, 30000, 500);
      await sleep(Math.min(clamped, Math.max(1, deadline - Date.now())));
      checkAbort();
    },
    sleep: async (ms) => {
      checkAbort();
      const clamped = clampInt(ms, 1, 30000, 500);
      await sleep(Math.min(clamped, Math.max(1, deadline - Date.now())));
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
    const wrapped = `(async (mc, args) => {\n${code}\n})`;
    const fn = vm.runInContext(wrapped, sandbox, { timeout: 5000, filename: 'mc-agent-script.js' });
    const execPromise = Promise.resolve().then(() => fn(mc, args.params ?? {}));
    const timeoutPromise = new Promise((_, rej) => {
      timer = setTimeout(() => {
        aborted = true;
        abortReason = `Script timed out after ${timeoutMs}ms`;
        rej(new AgentError(CODES.TIMEOUT, abortReason));
      }, timeoutMs);
    });
    const result = await Promise.race([execPromise, timeoutPromise]);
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
    const ae = toAgentError(e, CODES.ACTION_FAILED);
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
    if (agent._activeScriptCancel === cancelHook) agent._activeScriptCancel = null;
  }
}
