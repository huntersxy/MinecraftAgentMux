/**
 * Declarative preset runner.
 *
 * Executes a list of tool/group steps sequentially with an injected
 * `PresetToolInvoker`. Supported template roots inside string arguments:
 *
 *   $params[.path]   validated arguments (defaults applied)
 *   $config[.path]   merged configuration
 *   $prev[.path]     result of the previously executed tool step
 *   $steps.<id>[.x]  last result of a specific step id
 *   $$               literal `$`
 *
 * A string that is exactly one reference keeps the referenced value's type;
 * references embedded in longer text are stringified. Missing references
 * throw PRESET_INVALID for arguments; inside `when` conditions they resolve to
 * `undefined` (falsy) so optional checks are ergonomic.
 */
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, toAgentError } from '../../shared/errors.ts';
import {
  PRESET_ERROR_CODES,
  PRESET_LIMITS,
  isPresetRecord,
  presetErrorPayload,
  type DeclarativeImplementation,
  type DeclarativeStep,
  type PresetCondition,
  type PresetErrorPayload,
  type PresetJsonObject,
  type PresetJsonValue,
} from './preset-types.ts';
import type { PresetToolInvoker } from './sandbox.ts';

/* -------------------------------------------------------------------------- */
/* Result types                                                               */
/* -------------------------------------------------------------------------- */

export interface DeclarativeStepResult {
  readonly stepId: string;
  readonly tool: string;
  /** 1-based attempt number for `repeat`. */
  readonly attempt: number;
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly value?: unknown;
  readonly error?: PresetErrorPayload;
}

export interface DeclarativeRunError extends PresetErrorPayload {
  readonly stepId?: string;
}

export interface DeclarativeRunResult {
  readonly ok: boolean;
  readonly steps: readonly DeclarativeStepResult[];
  /** Result of the last executed tool step (undefined when none executed). */
  readonly result: unknown;
  readonly error?: DeclarativeRunError;
}

export type PresetSleep = (ms: number, signal: AbortSignal | undefined) => Promise<void>;

export interface RunDeclarativePresetOptions {
  readonly invoker: PresetToolInvoker;
  /** Per-call ActionContext forwarded to every tool invocation. */
  readonly ctx: ActionContext;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly config?: Readonly<Record<string, unknown>>;
  /** Upper bound for tool executions in one run (default 1000). */
  readonly maxStepExecutions?: number;
  /** Injectable sleep for tests; defaults to an abort-aware timer. */
  readonly sleep?: PresetSleep;
}

/* -------------------------------------------------------------------------- */
/* Templates                                                                  */
/* -------------------------------------------------------------------------- */

interface TemplateScope {
  readonly params: Readonly<Record<string, unknown>>;
  readonly config: Readonly<Record<string, unknown>>;
  prev: unknown;
  readonly steps: Readonly<Record<string, unknown>>;
}

const PURE_REFERENCE_PATTERN = /^\$(params|config|prev|steps)((?:\.[A-Za-z0-9_$-]+)*)$/;
const TEMPLATE_TOKEN_PATTERN = /\$(\$|params|config|prev|steps)((?:\.[A-Za-z0-9_$-]+)*)/g;

function isJsonArray(value: PresetJsonValue): value is readonly PresetJsonValue[] {
  return Array.isArray(value);
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function asUnknownArray(value: unknown): readonly unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function lookupPath(root: unknown, segments: readonly string[], strict: boolean, reference: string): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined) {
      if (strict) throw new AgentError(PRESET_ERROR_CODES.INVALID, `Unresolved template reference "${reference}".`);
      return undefined;
    }
    const array = asUnknownArray(current);
    if (array !== null) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= array.length) {
        if (strict) throw new AgentError(PRESET_ERROR_CODES.INVALID, `Unresolved template reference "${reference}".`);
        return undefined;
      }
      current = array[index];
      continue;
    }
    if (isPresetRecord(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, segment) || current[segment] === undefined) {
        if (strict) throw new AgentError(PRESET_ERROR_CODES.INVALID, `Unresolved template reference "${reference}".`);
        return undefined;
      }
      current = current[segment];
      continue;
    }
    if (strict) throw new AgentError(PRESET_ERROR_CODES.INVALID, `Unresolved template reference "${reference}".`);
    return undefined;
  }
  return current;
}

function resolveReference(rootName: string, pathText: string, scope: TemplateScope, strict: boolean, reference: string): unknown {
  let rootValue: unknown;
  switch (rootName) {
    case 'params':
      rootValue = scope.params;
      break;
    case 'config':
      rootValue = scope.config;
      break;
    case 'prev':
      rootValue = scope.prev;
      break;
    case 'steps':
      rootValue = scope.steps;
      break;
    default:
      return undefined;
  }
  const segments = pathText === '' ? [] : pathText.slice(1).split('.');
  return lookupPath(rootValue, segments, strict, reference);
}

function stringifyTemplateValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : '';
  } catch {
    return '';
  }
}

function resolveTemplateString(text: string, scope: TemplateScope, strict: boolean): unknown {
  const trimmed = text.trim();
  const pure = PURE_REFERENCE_PATTERN.exec(trimmed);
  if (pure !== null) {
    const rootName = pure[1];
    if (rootName !== undefined) {
      return resolveReference(rootName, pure[2] ?? '', scope, strict, trimmed);
    }
  }
  return text.replace(
    TEMPLATE_TOKEN_PATTERN,
    (token: string, rootName: string, pathText: string): string => {
      if (rootName === '$') return '$';
      return stringifyTemplateValue(resolveReference(rootName, pathText, scope, strict, token));
    },
  );
}

function interpolateTemplateValue(value: PresetJsonValue, scope: TemplateScope): unknown {
  if (typeof value === 'string') return resolveTemplateString(value, scope, true);
  if (isJsonArray(value)) return value.map((item) => interpolateTemplateValue(item, scope));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = interpolateTemplateValue(item, scope);
    }
    return out;
  }
  return value;
}

function interpolateArgs(args: PresetJsonObject | undefined, scope: TemplateScope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (args === undefined) return out;
  for (const [key, item] of Object.entries(args)) {
    if (item !== undefined) out[key] = interpolateTemplateValue(item, scope);
  }
  return out;
}

function evaluateCondition(condition: PresetCondition, scope: TemplateScope): boolean {
  if (typeof condition === 'boolean') return condition;
  let text = condition.trim();
  let negate = false;
  while (text.startsWith('!')) {
    negate = !negate;
    text = text.slice(1).trim();
  }
  let truthy: boolean;
  const pure = PURE_REFERENCE_PATTERN.exec(text);
  if (pure !== null) {
    const rootName = pure[1];
    truthy = rootName !== undefined && Boolean(resolveReference(rootName, pure[2] ?? '', scope, false, text));
  } else if (!text.includes('$')) {
    const lowered = text.toLowerCase();
    truthy = !(lowered === '' || lowered === 'false' || lowered === '0' || lowered === 'null' || lowered === 'undefined');
  } else {
    truthy = Boolean(resolveTemplateString(text, scope, false));
  }
  return negate ? !truthy : truthy;
}

/* -------------------------------------------------------------------------- */
/* Cancellation-aware helpers                                                 */
/* -------------------------------------------------------------------------- */

const defaultSleep: PresetSleep = async (ms, signal) => {
  if (ms <= 0) return;
  if (signal?.aborted === true) {
    throw new AgentError(PRESET_ERROR_CODES.CANCELLED, 'Preset execution was cancelled.');
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new AgentError(PRESET_ERROR_CODES.CANCELLED, 'Preset execution was cancelled.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, what: string): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    return Promise.reject(new AgentError(PRESET_ERROR_CODES.CANCELLED, `${what} was cancelled.`));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new AgentError(PRESET_ERROR_CODES.CANCELLED, `${what} was cancelled.`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(toAgentError(error, PRESET_ERROR_CODES.EXECUTION_FAILED));
      },
    );
  });
}

/* -------------------------------------------------------------------------- */
/* Execution                                                                  */
/* -------------------------------------------------------------------------- */

interface RunState {
  readonly steps: DeclarativeStepResult[];
  readonly outputs: Record<string, unknown>;
  lastValue: unknown;
  executions: number;
}

interface Failure {
  readonly error: DeclarativeRunError;
  /** Fatal failures ignore `onError: "continue"` (cancellation / budget). */
  readonly fatal: boolean;
}

interface ToolFailureResult {
  readonly ok: false;
  readonly [key: string]: unknown;
}

interface ExecuteDeps {
  readonly invoker: PresetToolInvoker;
  readonly ctx: ActionContext;
  readonly sleep: PresetSleep;
  readonly maxExecutions: number;
}

function isToolFailureResult(value: unknown): value is ToolFailureResult {
  return isPresetRecord(value) && value['ok'] === false;
}

function isFatalErrorCode(code: string): boolean {
  return code === PRESET_ERROR_CODES.CANCELLED || code === PRESET_ERROR_CODES.BUDGET_EXCEEDED;
}

function errorForStep(error: unknown, stepId: string): DeclarativeRunError {
  const payload = presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED);
  return { ...payload, stepId };
}

function failureFromToolValue(value: ToolFailureResult, stepId: string): DeclarativeRunError {
  const rawError = value['error'];
  if (isPresetRecord(rawError)) {
    const code = typeof rawError['code'] === 'string' ? rawError['code'] : PRESET_ERROR_CODES.EXECUTION_FAILED;
    const rawMessage = rawError['message'];
    const message = typeof rawMessage === 'string' && rawMessage !== ''
      ? rawMessage
      : `Tool step "${stepId}" returned ok:false.`;
    const details = rawError['details'];
    return { code, message, ...(details !== undefined ? { details } : {}), stepId };
  }
  return {
    code: PRESET_ERROR_CODES.EXECUTION_FAILED,
    message: `Tool step "${stepId}" returned ok:false.`,
    stepId,
  };
}

function cancelledFailure(stepId: string): Failure {
  return {
    error: { code: PRESET_ERROR_CODES.CANCELLED, message: 'Preset execution was cancelled.', stepId },
    fatal: true,
  };
}

function recordSkipped(step: DeclarativeStep, state: RunState): void {
  if (step.kind === 'group') {
    for (const child of step.steps) recordSkipped(child, state);
    return;
  }
  state.steps.push({ stepId: step.id, tool: step.tool, attempt: 1, ok: true, skipped: true });
}

async function executeSteps(
  steps: readonly DeclarativeStep[],
  state: RunState,
  scope: TemplateScope,
  deps: ExecuteDeps,
  signal: AbortSignal | undefined,
): Promise<Failure | null> {
  for (const step of steps) {
    const repeat = step.repeat ?? 1;
    for (let attempt = 1; attempt <= repeat; attempt += 1) {
      if (isSignalAborted(signal)) return cancelledFailure(step.id);
      try {
        if (step.delayMs !== undefined && step.delayMs > 0) await deps.sleep(step.delayMs, signal);
        if (isSignalAborted(signal)) {
          throw new AgentError(PRESET_ERROR_CODES.CANCELLED, 'Preset execution was cancelled.');
        }
        if (step.when !== undefined && !evaluateCondition(step.when, scope)) {
          if (step.kind === 'group') recordSkipped(step, state);
          else state.steps.push({ stepId: step.id, tool: step.tool, attempt, ok: true, skipped: true });
          continue;
        }
        if (step.kind === 'group') {
          const nested = await executeSteps(step.steps, state, scope, deps, signal);
          if (nested !== null) {
            if (nested.fatal || step.onError !== 'continue') return nested;
          }
          continue;
        }

        state.executions += 1;
        if (state.executions > deps.maxExecutions) {
          const error: DeclarativeRunError = {
            code: PRESET_ERROR_CODES.BUDGET_EXCEEDED,
            message: `Declarative preset exceeded its budget of ${deps.maxExecutions} step execution(s).`,
            stepId: step.id,
            details: { maxStepExecutions: deps.maxExecutions },
          };
          state.steps.push({ stepId: step.id, tool: step.tool, attempt, ok: false, error });
          return { error, fatal: true };
        }

        const args = interpolateArgs(step.args, scope);
        const value = await raceWithAbort(
          deps.invoker.invoke(step.tool, args, deps.ctx),
          signal,
          `Step "${step.id}"`,
        );
        if (isToolFailureResult(value)) {
          const error = failureFromToolValue(value, step.id);
          state.steps.push({ stepId: step.id, tool: step.tool, attempt, ok: false, value, error });
          state.outputs[step.id] = value;
          scope.prev = value;
          state.lastValue = value;
          if (isFatalErrorCode(error.code) || step.onError !== 'continue') {
            return { error, fatal: isFatalErrorCode(error.code) };
          }
          continue;
        }
        state.steps.push({ stepId: step.id, tool: step.tool, attempt, ok: true, value });
        state.outputs[step.id] = value;
        scope.prev = value;
        state.lastValue = value;
      } catch (error: unknown) {
        const failure: Failure = { error: errorForStep(error, step.id), fatal: false };
        const fatal = isFatalErrorCode(failure.error.code);
        state.steps.push({ stepId: step.id, tool: step.kind === 'group' ? '(group)' : step.tool, attempt, ok: false, error: failure.error });
        const synthetic = { ok: false, error: failure.error };
        state.outputs[step.id] = synthetic;
        scope.prev = synthetic;
        state.lastValue = synthetic;
        if (fatal || step.onError !== 'continue') return { ...failure, fatal };
      }
    }
  }
  return null;
}

function isStepArray(value: DeclarativeImplementation | readonly DeclarativeStep[]): value is readonly DeclarativeStep[] {
  return Array.isArray(value);
}

/**
 * Runs a declarative implementation and returns a structured result. Tool
 * failures (`throw` or an `{ ok: false }` return value) stop the run unless
 * the step declares `onError: "continue"` (cancellation and budget exhaustion
 * are always fatal). Never throws for step-level failures.
 */
export async function runDeclarativePreset(
  implementation: DeclarativeImplementation | readonly DeclarativeStep[],
  options: RunDeclarativePresetOptions,
): Promise<DeclarativeRunResult> {
  const maxExecutions = options.maxStepExecutions ?? PRESET_LIMITS.maxDeclarativeExecutions;
  if (!Number.isInteger(maxExecutions) || maxExecutions < 1) {
    throw new AgentError(PRESET_ERROR_CODES.INVALID, 'maxStepExecutions must be a positive integer.');
  }
  const steps = isStepArray(implementation) ? implementation : implementation.steps;
  const state: RunState = { steps: [], outputs: {}, lastValue: undefined, executions: 0 };
  const scope: TemplateScope = {
    params: options.params ?? {},
    config: options.config ?? {},
    prev: undefined,
    steps: state.outputs,
  };
  const deps: ExecuteDeps = {
    invoker: options.invoker,
    ctx: options.ctx,
    sleep: options.sleep ?? defaultSleep,
    maxExecutions,
  };
  const failure = await executeSteps(steps, state, scope, deps, options.ctx.signal);
  return {
    ok: failure === null,
    steps: state.steps,
    result: state.lastValue,
    ...(failure !== null ? { error: failure.error } : {}),
  };
}
