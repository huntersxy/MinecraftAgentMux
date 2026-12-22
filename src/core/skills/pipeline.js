import { evaluateDanger } from '../nav-guard.js';
/**
 * Composable step pipeline (`runSequence`) and sandboxed programmable execution
 * (`runScript`) built on top of the unified McAgent dispatch layer.
 *
 * Both run identically across Mineflayer, adapted:<id>, and HeadlessMC modes,
 * letting AI agents either chain reusable shortcuts with zero extra LLM turns
 * (`mc_sequence`) or write custom async control logic (`mc_script`).
 */
export { runScript } from './script.js';
import { runtimeFor } from '../task-runtime.js';
import { DANGER_HEALTH } from '../damage-assessment.js';
import { AgentError, CODES, toAgentError } from '../errors.js';
import { clampInt, sleep } from '../util.js';

export const SEQUENCE_ALLOWED_TOOLS = new Set([
  'state', 'observe', 'screen', 'chat', 'move', 'look', 'interact', 'click',
  'set_text', 'press_key', 'wait', 'logs',
  'goto', 'mine', 'follow', 'stop', 'path', 'nav_config', 'nav_action',
  'craft', 'obtain', 'container', 'inventory', 'smelt', 'world', 'build', 'memory', 'waypoint',
  'events', 'idle', 'lua',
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

  const runtime = runtimeFor(agent);
  const stopOnDanger = args.stopOnDanger !== false;
  const dangerHealth = clampInt(args.dangerHealth, 1, 18, DANGER_HEALTH);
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
        const danger = evaluateDanger(st || {}, { dangerHealth });
        if (danger) {
          failedStep = {
            index: step.index,
            id: step.id,
            tool: step.tool,
            error: { code: CODES.ACTION_FAILED, reason: danger.reason, message: danger.message },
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
            const r = await runtime.step(sub.tool, subArgs, sub.id);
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
            const r = await runtime.step(la.tool, laArgs, la.id);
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
        stepResult = await runtime.step(step.tool, resolvedArgs, step.id);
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
        if (ae.code === CODES.CANCELLED || ae.details?.reason === 'RESULT_UNVERIFIED') break;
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
    ok: !failedStep && results.every(entry => entry.ok),
    state: failedStep ? 'failed' : results.some(entry => !entry.ok) ? 'partial' : 'completed',
    totalSteps: normalizedSteps.length,
    executedSteps: results.length - skippedSteps,
    completedSteps,
    skippedSteps,
    failedStep,
    elapsedMs: Date.now() - t0,
    results,
  };
}
