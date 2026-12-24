/**
 * node:vm implementation of `PresetSandboxPort`.
 *
 * Isolation model
 * ---------------
 *  - Every run gets a fresh V8 context created with `DONT_CONTEXTIFY` (ordinary
 *    V8 intrinsics, not a host global object) and `codeGeneration: { strings:
 *    false, wasm: false }` so `eval` / `new Function` / WASM cannot compile.
 *  - Scripts only ever see context-realm values. `params`, `ctx` and `config`
 *    are injected as JSON and deep-frozen inside the context. `mc` is built
 *    INSIDE the context from a closure over host bridges; the host bridge
 *    functions are never exposed as properties/globals, and every bridge reply
 *    is a primitive JSON string parsed inside the context. This closes the
 *    classic `this.constructor.constructor('return process')()` escape through
 *    host objects/functions.
 *  - There is no `require`, `process`, `console`, timer, `fetch` or dynamic
 *    `import` in the context. Tool calls are possible only through `mc.call`
 *    / sugar methods, enforced by the gateway allowlist, the call budget and
 *    cancellation both in this runtime and in `SandboxToolGateway`.
 *
 * Budgets
 *  - `timeoutMs`: user source is wrapped in an async IIFE and evaluated with a
 *    `vm` timeout, so all synchronous work up to the first `await` (including
 *    `async function () { while (true) {} }`) is interrupted by V8. Promise
 *    settlement is bounded by a host timer racing the returned context
 *    promise. On timeout the run's internal AbortController is aborted
 *    (in-flight gateway calls observe cancellation) and PRESET_TIMEOUT is
 *    returned. LIMITATION: node:vm cannot preempt code that resumes after an
 *    `await` in the same thread; such continuations are only covered once they
 *    yield to the host event loop. Pure microtask busy loops after an `await`
 *    can still starve the event loop, so hostile multi-tenant scripts should
 *    run behind a worker-thread based port instead of this adapter.
 *  - `ctx.signal`: abort before start -> PRESET_CANCELLED; abort during the run
 *    aborts the internal controller, resolves the wait as cancelled and
 *    propagates to gateway calls. Synchronous CPU loops cannot observe an
 *    abort until they yield (the vm timeout still stops them).
 *  - `maxSteps`: maximum tool calls accepted through the gateway
 *    (PRESET_BUDGET_EXCEEDED once exceeded).
 *
 * Contract
 * --------
 * `source` is JavaScript evaluated as one expression:
 *   - `async function (mc, params, ctx, config) { ... }` (or arrow/normal fn)
 *   - an expression, e.g. `params.waitMs + 1` or `mc.status({})`
 *   - an IIFE, e.g. `(async () => { return await mc.status({}); })()`
 * Function sources are called with the injected globals. The outcome is
 * awaited (context promises are adopted inside the context, so custom
 * thenables only ever see context-realm resolve functions). Successful values
 * must be JSON-compatible; `undefined` is returned as an omitted `value`.
 */
import { Script, constants, createContext } from 'node:vm';
import {
  PRESET_ERROR_CODES,
  PRESET_LIMITS,
  PRESET_SANDBOX_DEFAULTS,
  isPresetRecord,
  presetErrorPayload,
  type PresetErrorPayload,
  type PresetSandboxPort,
  type PresetSandboxRunInput,
  type PresetSandboxRunResult,
  type PresetSandboxStats,
  type SandboxToolGateway,
} from '../../modules/automation/index.ts';
import { AgentError } from '../../shared/errors.ts';

/* -------------------------------------------------------------------------- */
/* Runtime options                                                            */
/* -------------------------------------------------------------------------- */

export interface CreatePresetSandboxOptions {
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxSteps?: number;
  readonly maxLogs?: number;
  readonly maxLogLength?: number;
  readonly filename?: string;
  /** Optional default gateway used when a run input does not provide one. */
  readonly gateway?: SandboxToolGateway;
  /** Optional safe-log sink (receives already truncated lines). */
  readonly onLog?: (message: string) => void;
}

interface SandboxRuntimeConfig {
  readonly defaultTimeoutMs: number;
  readonly defaultMaxSteps: number;
  readonly maxLogs: number;
  readonly maxLogLength: number;
  readonly filename: string;
  readonly gateway: SandboxToolGateway | undefined;
  readonly onLog: ((message: string) => void) | undefined;
}

const HARD_MAX_TIMEOUT_MS = PRESET_LIMITS.maxSandboxTimeoutMs;
const HARD_MAX_STEPS = PRESET_LIMITS.maxSandboxSteps;
const HARD_MAX_LOGS = 1000;
const HARD_MAX_LOG_LENGTH = 4000;

function assertPositiveInteger(value: number, name: string, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new AgentError(PRESET_ERROR_CODES.INVALID, `${name} must be an integer between 1 and ${String(max)}.`);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Context bootstrap (executed inside the sandbox realm)                      */
/* -------------------------------------------------------------------------- */

const INSTALLER_SOURCE = [
  '(function installPresetSandbox(hostCall, hostLog, toolsJson, paramsJson, ctxJson, configJson) {',
  "  'use strict';",
  '  try { delete globalThis.console; } catch (error) { try { globalThis.console = undefined; } catch (ignore) {} }',
  '  function deepFreeze(value) {',
  "    if (value !== null && (typeof value === 'object' || typeof value === 'function') && !Object.isFrozen(value)) {",
  '      Object.freeze(value);',
  '      var keys = Object.keys(value);',
  '      for (var i = 0; i < keys.length; i += 1) deepFreeze(value[keys[i]]);',
  '    }',
  '    return value;',
  '  }',
  '  var allowed = JSON.parse(toolsJson);',
  "  var reserved = ['call', 'tools', 'log', 'then', 'toJSON', 'constructor', 'prototype', '__proto__'];",
  '  var api = Object.create(null);',
  '  function callTool(toolName, args) {',
  '    var json;',
  '    try {',
  '      json = JSON.stringify(args === undefined ? {} : args);',
  "      if (typeof json !== 'string') throw new Error('arguments are not JSON-serializable');",
  '    } catch (error) {',
  "      var invalid = new Error('Preset tool arguments must be JSON-serializable: ' + (error && error.message ? error.message : 'unknown error'));",
  "      invalid.name = 'PresetToolError';",
  "      invalid.code = 'PRESET_INVALID';",
  '      return Promise.reject(invalid);',
  '    }',
  '    return Promise.resolve(hostCall(toolName, json)).then(function (text) {',
  '      var envelope = JSON.parse(text);',
  '      if (envelope && envelope.ok === true) return envelope.value;',
  "      var info = envelope && envelope.error ? envelope.error : { code: 'PRESET_EXECUTION_FAILED', message: 'Tool call failed' };",
  "      var failure = new Error(typeof info.message === 'string' ? info.message : 'Tool call failed');",
  "      failure.name = 'PresetToolError';",
  "      failure.code = typeof info.code === 'string' ? info.code : 'PRESET_EXECUTION_FAILED';",
  '      if (info.details !== undefined) failure.details = info.details;',
  '      throw failure;',
  '    });',
  '  }',
  '  for (var index = 0; index < allowed.length; index += 1) {',
  '    var toolName = allowed[index];',
  "    if (typeof toolName !== 'string') continue;",
  "    var method = toolName.indexOf('mc_') === 0 ? toolName.slice(3) : toolName;",
  "    if (!method || reserved.indexOf(method) !== -1 || Object.prototype.hasOwnProperty.call(api, method)) continue;",
  '    api[method] = (function (name) {',
  '      return function (args) { return callTool(name, args); };',
  '    })(toolName);',
  '  }',
  '  api.call = function (toolName, args) { return callTool(toolName, args); };',
  '  api.tools = Object.freeze(allowed.slice());',
  '  api.log = function (message) {',
  '    var text;',
  '    try {',
  "      text = typeof message === 'string' ? message : JSON.stringify(message);",
  '    } catch (error) {',
  '      text = undefined;',
  '    }',
  "    hostLog(typeof text === 'string' ? text : Object.prototype.toString.call(message));",
  '  };',
  '  Object.freeze(api);',
  '  globalThis.mc = api;',
  '  globalThis.params = deepFreeze(JSON.parse(paramsJson));',
  '  globalThis.ctx = deepFreeze(JSON.parse(ctxJson));',
  '  globalThis.config = deepFreeze(JSON.parse(configJson));',
  '  return true;',
  '})',
].join('\n');

type InstallerFn = (
  hostCall: (toolName: unknown, argsJson: unknown) => Promise<string>,
  hostLog: (text: unknown) => void,
  toolsJson: string,
  paramsJson: string,
  ctxJson: string,
  configJson: string,
) => unknown;

function isInstallerFn(value: unknown): value is InstallerFn {
  return typeof value === 'function';
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function';
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/* -------------------------------------------------------------------------- */
/* Error + value helpers                                                      */
/* -------------------------------------------------------------------------- */

function isVmTimeoutError(error: unknown): boolean {
  return isPresetRecord(error) && error['code'] === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
}

/** Maps host exceptions, vm timeouts and context-realm errors to a payload. */
function toSandboxError(error: unknown, fallbackCode: string = PRESET_ERROR_CODES.EXECUTION_FAILED): PresetErrorPayload {
  if (isVmTimeoutError(error)) {
    return { code: PRESET_ERROR_CODES.TIMEOUT, message: 'Preset sandbox execution timed out.' };
  }
  if (error instanceof AgentError) return presetErrorPayload(error, fallbackCode);
  if (typeof error === 'string' && error !== '') return { code: fallbackCode, message: error };
  if (isPresetRecord(error)) {
    try {
      const rawCode = error['code'];
      const rawMessage = error['message'];
      const rawDetails = error['details'];
      const code = typeof rawCode === 'string' && rawCode !== '' ? rawCode : fallbackCode;
      const message = typeof rawMessage === 'string' && rawMessage !== '' ? rawMessage : 'Preset sandbox script failed.';
      return {
        code,
        message,
        ...(rawDetails !== undefined && serializeJson(rawDetails) !== undefined ? { details: rawDetails } : {}),
      };
    } catch {
      return { code: fallbackCode, message: 'Preset sandbox script failed.' };
    }
  }
  return { code: fallbackCode, message: 'Preset sandbox script failed.' };
}

function serializeJson(value: unknown): string | undefined {
  try {
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : undefined;
  } catch {
    return undefined;
  }
}

function messageOfUnknown(error: unknown): string {
  if (isPresetRecord(error)) {
    const rawMessage = error['message'];
    if (typeof rawMessage === 'string' && rawMessage !== '') return rawMessage;
  }
  return 'Invalid preset sandbox source.';
}

type VmContext = ReturnType<typeof createContext>;

function runCompiledScript(script: Script, context: VmContext, timeoutMs: number): unknown {
  const result: unknown = script.runInContext(context, { timeout: timeoutMs, displayErrors: false });
  return result;
}

/* -------------------------------------------------------------------------- */
/* Await helpers                                                              */
/* -------------------------------------------------------------------------- */

type SettleResult =
  | { readonly kind: 'fulfilled'; readonly value: unknown }
  | { readonly kind: 'rejected'; readonly reason: unknown }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' };

function waitForOutcome(promise: Promise<unknown>, remainingMs: number, signal: AbortSignal): Promise<SettleResult> {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise<SettleResult>((resolve) => {
    let done = false;
    const finish = (result: SettleResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => {
      finish({ kind: 'aborted' });
    };
    const timer = setTimeout(() => {
      finish({ kind: 'timeout' });
    }, Math.max(1, remainingMs));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        finish({ kind: 'fulfilled', value });
      },
      (reason: unknown) => {
        finish({ kind: 'rejected', reason });
      },
    );
  });
}

/* -------------------------------------------------------------------------- */
/* Sandbox implementation                                                     */
/* -------------------------------------------------------------------------- */

interface RunAccumulator {
  calls: number;
  readonly logs: string[];
}

async function runPresetSandbox(
  input: PresetSandboxRunInput,
  config: SandboxRuntimeConfig,
): Promise<PresetSandboxRunResult> {
  const startedAt = Date.now();
  const accumulator: RunAccumulator = { calls: 0, logs: [] };
  const stats = (): PresetSandboxStats => ({
    calls: accumulator.calls,
    durationMs: Math.max(0, Date.now() - startedAt),
  });
  const fail = (error: PresetErrorPayload, logs: readonly string[] = accumulator.logs): PresetSandboxRunResult => ({
    ok: false,
    error,
    logs: [...logs],
    stats: stats(),
  });
  const succeed = (value: unknown, logs: readonly string[] = accumulator.logs): PresetSandboxRunResult => ({
    ok: true,
    ...(value !== undefined ? { value } : {}),
    logs: [...logs],
    stats: stats(),
  });

  if (typeof input.source !== 'string' || input.source.trim() === '') {
    return fail({ code: PRESET_ERROR_CODES.INVALID, message: 'Sandbox source must be a non-empty JavaScript string.' }, []);
  }
  if (input.source.length > PRESET_LIMITS.maxSandboxSourceLength) {
    return fail({ code: PRESET_ERROR_CODES.INVALID, message: `Sandbox source exceeds ${String(PRESET_LIMITS.maxSandboxSourceLength)} characters.` }, []);
  }
  if (input.apiVersion !== 1) {
    return fail({ code: PRESET_ERROR_CODES.UNSUPPORTED, message: `Unsupported sandbox apiVersion ${String(input.apiVersion)}; only apiVersion 1 is supported.` }, []);
  }
  const timeoutMs = input.timeoutMs ?? config.defaultTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > HARD_MAX_TIMEOUT_MS) {
    return fail({ code: PRESET_ERROR_CODES.INVALID, message: `timeoutMs must be an integer between 1 and ${String(HARD_MAX_TIMEOUT_MS)}.` }, []);
  }
  const maxSteps = input.maxSteps ?? config.defaultMaxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > HARD_MAX_STEPS) {
    return fail({ code: PRESET_ERROR_CODES.INVALID, message: `maxSteps must be an integer between 1 and ${String(HARD_MAX_STEPS)}.` }, []);
  }
  const externalSignal = input.ctx.signal;
  if (isSignalAborted(externalSignal)) {
    return fail({ code: PRESET_ERROR_CODES.CANCELLED, message: 'Preset execution was cancelled.' }, []);
  }
  const gateway = input.gateway ?? config.gateway;
  if (gateway === undefined) {
    return fail({ code: PRESET_ERROR_CODES.UNSUPPORTED, message: 'No SandboxToolGateway is bound to this sandbox run.' }, []);
  }

  const paramsJson = serializeJson(input.params);
  const configJson = serializeJson(input.config ?? {});
  const identity = input.ctx.identity;
  const ctxSnapshot: Record<string, unknown> = {
    identity: {
      serverKey: identity.serverKey,
      host: identity.host,
      port: identity.port,
      dimension: identity.dimension,
      ...(identity.worldId !== undefined ? { worldId: identity.worldId } : {}),
    },
    ...(input.ctx.traceId !== undefined ? { traceId: input.ctx.traceId } : {}),
    ...(input.ctx.deadlineMs !== undefined ? { deadlineMs: input.ctx.deadlineMs } : {}),
  };
  const ctxJson = serializeJson(ctxSnapshot);
  if (paramsJson === undefined || configJson === undefined || ctxJson === undefined) {
    return fail({ code: PRESET_ERROR_CODES.INVALID, message: 'Sandbox params, config and ctx must be JSON-serializable.' }, []);
  }

  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort();
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const runCtx = { ...input.ctx, signal: controller.signal };

  const hostLog = (text: unknown): void => {
    let message: string;
    if (typeof text === 'string') message = text;
    else message = serializeJson(text) ?? '[unprintable log]';
    if (message.length > config.maxLogLength) message = `${message.slice(0, config.maxLogLength)}…`;
    if (accumulator.logs.length < config.maxLogs) accumulator.logs.push(message);
    if (config.onLog !== undefined) {
      try {
        config.onLog(message);
      } catch {
        // A logging sink must never break or fail the sandbox run.
      }
    }
  };

  const hostCall = async (toolName: unknown, argsJson: unknown): Promise<string> => {
    try {
      if (typeof toolName !== 'string' || typeof argsJson !== 'string') {
        throw new AgentError(PRESET_ERROR_CODES.SANDBOX_VIOLATION, 'Sandbox tool calls must pass a tool name and JSON arguments.');
      }
      accumulator.calls += 1;
      if (accumulator.calls > maxSteps) {
        throw new AgentError(
          PRESET_ERROR_CODES.BUDGET_EXCEEDED,
          `Preset sandbox exceeded its tool-call budget of ${String(maxSteps)} call(s).`,
          { maxSteps, calls: accumulator.calls },
        );
      }
      if (!gateway.allowedTools.includes(toolName)) {
        throw new AgentError(
          PRESET_ERROR_CODES.SANDBOX_VIOLATION,
          `Tool "${toolName}" is not allowed in this preset sandbox.`,
          { toolName, allowedTools: gateway.allowedTools },
        );
      }
      const parsedArgs: unknown = JSON.parse(argsJson);
      if (!isPresetRecord(parsedArgs)) {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Preset tool arguments must be a JSON object.');
      }
      const result = await gateway.call(toolName, parsedArgs, runCtx);
      const envelope = serializeJson({ ok: true, value: result === undefined ? null : result });
      if (envelope === undefined) {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, `Tool "${toolName}" returned a non-serializable value.`);
      }
      return envelope;
    } catch (error: unknown) {
      // Never reject with a host-realm error object: scripts must only ever
      // receive JSON parsed inside their own context realm.
      try {
        const envelope = serializeJson({
          ok: false,
          error: presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED),
        });
        if (envelope !== undefined) return envelope;
        return JSON.stringify({
          ok: false,
          error: { code: PRESET_ERROR_CODES.EXECUTION_FAILED, message: 'Tool call failed.' },
        });
      } catch {
        return JSON.stringify({
          ok: false,
          error: { code: PRESET_ERROR_CODES.EXECUTION_FAILED, message: 'Tool call failed.' },
        });
      }
    }
  };

  const deadline = startedAt + timeoutMs;
  try {
    let context: VmContext;
    try {
      context = createContext(constants.DONT_CONTEXTIFY, {
        codeGeneration: { strings: false, wasm: false },
      });
    } catch (error: unknown) {
      return fail(presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED));
    }

    let rawInstaller: unknown;
    try {
      const installerScript = new Script(INSTALLER_SOURCE, { filename: 'preset-sandbox-installer.js' });
      rawInstaller = runCompiledScript(installerScript, context, Math.max(1, deadline - Date.now()));
    } catch (error: unknown) {
      return fail(toSandboxError(error));
    }
    if (!isInstallerFn(rawInstaller)) {
      return fail({ code: PRESET_ERROR_CODES.EXECUTION_FAILED, message: 'Preset sandbox bootstrap did not return an installer.' });
    }
    try {
      rawInstaller(
        hostCall,
        hostLog,
        JSON.stringify(gateway.allowedTools),
        paramsJson,
        ctxJson,
        configJson,
      );
    } catch (error: unknown) {
      return fail(toSandboxError(error));
    }

    const trimmedSource = input.source.trim().replace(/;+\s*$/, '');
    if (trimmedSource === '') {
      return fail({ code: PRESET_ERROR_CODES.INVALID, message: 'Sandbox source must contain a JavaScript expression or function.' });
    }
    // The wrapper is evaluated with a vm timeout so synchronous work inside a
    // function source (including `async function () { while (true) {} }`) is
    // interrupted by the vm timeout. The async IIFE returns a genuine
    // context-realm Promise; its settlement is bounded by the host timer.
    const wrapperSource = [
      '(async function () {',
      "  'use strict';",
      `  var __presetFn = (\n${trimmedSource}\n  );`,
      '  if (typeof __presetFn === \'function\') return __presetFn(globalThis.mc, globalThis.params, globalThis.ctx, globalThis.config);',
      '  return __presetFn;',
      '})()',
    ].join('\n');
    let userScript: Script;
    try {
      userScript = new Script(wrapperSource, { filename: config.filename });
    } catch (error: unknown) {
      return fail({
        code: PRESET_ERROR_CODES.INVALID,
        message: `Invalid preset sandbox source: ${messageOfUnknown(error)}`,
      });
    }

    let outcomePromise: unknown;
    try {
      outcomePromise = runCompiledScript(userScript, context, Math.max(1, deadline - Date.now()));
    } catch (error: unknown) {
      return fail(toSandboxError(error));
    }
    if (isSignalAborted(externalSignal)) {
      controller.abort();
      return fail({ code: PRESET_ERROR_CODES.CANCELLED, message: 'Preset execution was cancelled.' });
    }

    if (!isPromiseLike(outcomePromise)) {
      return fail({ code: PRESET_ERROR_CODES.EXECUTION_FAILED, message: 'Preset sandbox runner did not return a promise.' });
    }
    // `outcomePromise` is a genuine context-realm Promise created by the
    // wrapper; awaiting it in the host does not expose host callbacks.
    const hostPromise: Promise<unknown> = Promise.resolve(outcomePromise);
    const settled = await waitForOutcome(hostPromise, deadline - Date.now(), controller.signal);
    if (settled.kind === 'timeout') {
      controller.abort();
      return fail({ code: PRESET_ERROR_CODES.TIMEOUT, message: `Preset sandbox timed out after ${String(timeoutMs)} ms.` });
    }
    if (settled.kind === 'aborted') {
      controller.abort();
      return fail({
        code: PRESET_ERROR_CODES.CANCELLED,
        message: isSignalAborted(externalSignal)
          ? 'Preset execution was cancelled.'
          : `Preset sandbox timed out after ${String(timeoutMs)} ms.`,
        ...(isSignalAborted(externalSignal) ? {} : { details: { timeoutMs } }),
      });
    }
    if (settled.kind === 'rejected') {
      return fail(toSandboxError(settled.reason, PRESET_ERROR_CODES.EXECUTION_FAILED));
    }
    return succeed(settled.value);
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    // Late fire-and-forget continuations must not keep calling tools after the
    // run has settled; cooperative gateway calls observe this internal abort.
    controller.abort();
  }
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Creates a stateless `PresetSandboxPort` backed by one fresh `node:vm`
 * context per run. Safe to share across concurrent runs.
 */
export function createPresetSandbox(options: CreatePresetSandboxOptions = {}): PresetSandboxPort {
  const config: SandboxRuntimeConfig = {
    defaultTimeoutMs: assertPositiveInteger(
      options.defaultTimeoutMs ?? PRESET_SANDBOX_DEFAULTS.timeoutMs,
      'defaultTimeoutMs',
      HARD_MAX_TIMEOUT_MS,
    ),
    defaultMaxSteps: assertPositiveInteger(
      options.defaultMaxSteps ?? PRESET_SANDBOX_DEFAULTS.maxSteps,
      'defaultMaxSteps',
      HARD_MAX_STEPS,
    ),
    maxLogs: assertPositiveInteger(options.maxLogs ?? PRESET_SANDBOX_DEFAULTS.maxLogs, 'maxLogs', HARD_MAX_LOGS),
    maxLogLength: assertPositiveInteger(
      options.maxLogLength ?? PRESET_SANDBOX_DEFAULTS.maxLogLength,
      'maxLogLength',
      HARD_MAX_LOG_LENGTH,
    ),
    filename: options.filename ?? 'preset-sandbox.js',
    gateway: options.gateway,
    onLog: options.onLog,
  };
  return {
    run(input: PresetSandboxRunInput): Promise<PresetSandboxRunResult> {
      return runPresetSandbox(input, config);
    },
  };
}
