import { CODES, toAgentError } from '../errors.js';
import { sleep } from '../util.js';
import { runtimeFor } from '../task-runtime.js';
import { evaluateCondition, interpolateArgs } from './pipeline.js';

export async function executeStep(queue, step) {
  if (step.when && !evaluateCondition(step.when, queue.ctx)) {
    step.status = 'skipped';
    step.elapsedMs = 0;
    const entry = { id: step.id, ok: true, skipped: true };
    queue.ctx.steps[step.id] = entry;
    return { ok: true, skipped: true, result: entry };
  }

  const t0 = Date.now();
  step.status = 'running';
  step.startedAt = new Date().toISOString();

  if (step.kind === 'parallel') {
    const settled = await Promise.all(
      step.parallel.map(async (sub) => {
        const r = await queue._executeSingleStep(sub);
        return { id: sub.id, tool: sub.tool, ...r };
      }),
    );
    step.elapsedMs = Date.now() - t0;
    step.finishedAt = new Date().toISOString();
    const allOk = settled.every((r) => r.ok);
    step.status = allOk ? 'completed' : 'failed';
    const resultObj = { ok: allOk, parallel: settled };
    queue.ctx.steps[step.id] = resultObj;
    queue.ctx.prev = resultObj;
    return { ok: allOk, result: resultObj, error: allOk ? null : settled.find((r) => !r.ok)?.error || { code: CODES.ACTION_FAILED, message: 'One or more parallel sub-steps failed' } };
  }

  // Launch lookahead steps concurrently while the main physical step executes!
  let lookaheadPromise = null;
  if (step.lookahead?.length) {
    lookaheadPromise = Promise.all(
      step.lookahead.map(async (la) => {
        try {
          const laArgs = interpolateArgs(la.args, queue.ctx);
          const laRes = await runtimeFor(queue.agent).step(la.tool, laArgs, la.stepId);
          queue.ctx.steps[la.id] = laRes;
          return { id: la.id, tool: la.tool, ok: laRes?.ok !== false, result: laRes };
        } catch (e) {
          const ae = toAgentError(e);
          const errObj = { id: la.id, tool: la.tool, ok: false, error: { code: ae.code, message: ae.message } };
          queue.ctx.steps[la.id] = errObj;
          return errObj;
        }
      }),
    );
  }

  const resolvedArgs = interpolateArgs(step.args, queue.ctx);
  let attempt = 0;
  let lastErr = null;
  let stepResult = null;
  let ok = false;

  while (attempt <= step.retries && !queue._cancelFlag) {
    attempt++;
    try {
      stepResult = await runtimeFor(queue.agent).step(step.tool, resolvedArgs, step.stepId);
      if (stepResult && stepResult.ok === false) {
        lastErr = stepResult.error || { code: CODES.ACTION_FAILED, message: stepResult.message || `Step "${step.id}" returned ok=false` };
      } else {
        ok = true;
        lastErr = null;
        break;
      }
    } catch (e) {
      const ae = toAgentError(e);
      if (ae.code === CODES.CANCELLED || ae.details?.reason === 'RESULT_UNVERIFIED') attempt = step.retries + 1;
      lastErr = { code: ae.code, message: ae.message, ...(ae.details ? { details: ae.details } : {}) };
    }
    if (attempt <= step.retries && !queue._cancelFlag) await sleep(350);
  }

  let lookaheadResults = null;
  if (lookaheadPromise) {
    lookaheadResults = await lookaheadPromise.catch(() => null);
  }

  step.elapsedMs = Date.now() - t0;
  step.finishedAt = new Date().toISOString();
  step.status = queue._cancelFlag ? 'cancelled' : ok ? 'completed' : 'failed';
  step.error = lastErr;
  step.result = stepResult;
  step.resultSummary = queue._compactResult(stepResult);
  if (lookaheadResults) step.lookaheadResults = lookaheadResults;

  queue.ctx.steps[step.id] = stepResult ?? { ok, error: lastErr };
  queue.ctx.prev = stepResult ?? { ok, error: lastErr };
  return { ok, result: stepResult, stepId: step.stepId, error: lastErr };
}
