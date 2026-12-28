/**
 * Worker-thread + `node:vm` implementation of `PresetSandboxPort`.
 *
 * Every run spawns a dedicated worker thread running an isolated `node:vm`
 * `DONT_CONTEXTIFY` context (`codeGeneration: { strings: false, wasm: false }`).
 * Unlike same-thread `node:vm`, timeouts and `AbortSignal` cancellations call
 * `worker.terminate()`, forcibly stopping even pure microtask busy loops after
 * an `await`.
 */
import { Worker } from 'node:worker_threads';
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

type WorkerOutMessage =
  | { readonly kind: 'log'; readonly message: string }
  | { readonly kind: 'tool_call'; readonly callId: number; readonly toolName: string; readonly argsJson: string }
  | { readonly kind: 'done'; readonly ok: true; readonly valueJson?: string }
  | { readonly kind: 'done'; readonly ok: false; readonly error: PresetErrorPayload };

const HARD_MAX_TIMEOUT_MS = PRESET_LIMITS.maxSandboxTimeoutMs;
const HARD_MAX_STEPS = PRESET_LIMITS.maxSandboxSteps;
const HARD_MAX_LOGS = 1000;
const HARD_MAX_LOG_LENGTH = 4000;
const WORKER_URL = new URL('./preset-sandbox-worker.ts', import.meta.url);

function assertPositiveInteger(value: number, name: string, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new AgentError(PRESET_ERROR_CODES.INVALID, `${name} must be an integer between 1 and ${String(max)}.`);
  }
  return value;
}

function serializeJson(value: unknown): string | undefined {
  try {
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : undefined;
  } catch {
    return undefined;
  }
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

async function runPresetSandbox(
  input: PresetSandboxRunInput,
  config: SandboxRuntimeConfig,
): Promise<PresetSandboxRunResult> {
  const startedAt = Date.now();
  let calls = 0;
  const logs: string[] = [];
  const stats = (): PresetSandboxStats => ({
    calls,
    durationMs: Math.max(0, Date.now() - startedAt),
  });
  const fail = (error: PresetErrorPayload, outLogs: readonly string[] = logs): PresetSandboxRunResult => ({
    ok: false,
    error,
    logs: [...outLogs],
    stats: stats(),
  });
  const succeed = (value: unknown, outLogs: readonly string[] = logs): PresetSandboxRunResult => ({
    ok: true,
    ...(value !== undefined ? { value } : {}),
    logs: [...outLogs],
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
  const runCtx = { ...input.ctx, signal: controller.signal };
  const recordLog = (raw: string): void => {
    const message = raw.length > config.maxLogLength ? `${raw.slice(0, config.maxLogLength)}…` : raw;
    if (logs.length < config.maxLogs) logs.push(message);
    if (config.onLog !== undefined) {
      try {
        config.onLog(message);
      } catch {
        // Logging sink errors must never abort sandbox execution.
      }
    }
  };

  const handleToolCall = async (toolName: string, argsJson: string): Promise<string> => {
    try {
      calls += 1;
      if (calls > maxSteps) {
        throw new AgentError(
          PRESET_ERROR_CODES.BUDGET_EXCEEDED,
          `Preset sandbox exceeded its tool-call budget of ${String(maxSteps)} call(s).`,
          { maxSteps, calls },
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
      const payload = presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED);
      return serializeJson({ ok: false, error: payload })
        ?? JSON.stringify({ ok: false, error: { code: PRESET_ERROR_CODES.EXECUTION_FAILED, message: 'Tool call failed.' } });
    }
  };

  return await new Promise<PresetSandboxRunResult>((resolve) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(WORKER_URL, {
        workerData: {
          source: input.source,
          filename: config.filename,
          timeoutMs,
          allowedTools: [...gateway.allowedTools],
          paramsJson,
          ctxJson,
          configJson,
        },
      });
    } catch (error: unknown) {
      resolve(fail(presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED)));
      return;
    }

    const cleanup = (): void => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    };

    const finish = (result: PresetSandboxRunResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort();
      void worker.terminate().catch(() => undefined);
      resolve(result);
    };

    const onExternalAbort = (): void => {
      try {
        worker.postMessage({ kind: 'cancel' });
      } catch {
        // Worker may already be exiting.
      }
      finish(fail({ code: PRESET_ERROR_CODES.CANCELLED, message: 'Preset execution was cancelled.' }));
    };

    const timer = setTimeout(() => {
      finish(fail({ code: PRESET_ERROR_CODES.TIMEOUT, message: `Preset sandbox timed out after ${String(timeoutMs)} ms.` }));
    }, Math.max(1, timeoutMs));
    timer.unref();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    worker.on('message', (message: WorkerOutMessage): void => {
      if (settled) return;
      if (message.kind === 'log') {
        recordLog(message.message);
        return;
      }
      if (message.kind === 'tool_call') {
        void handleToolCall(message.toolName, message.argsJson).then((envelopeJson) => {
          if (settled) return;
          try {
            worker.postMessage({ kind: 'tool_result', callId: message.callId, envelopeJson });
          } catch {
            // Worker already closed.
          }
        });
        return;
      }
      if (message.ok) {
        let value: unknown = undefined;
        if (message.valueJson !== undefined) {
          try {
            value = JSON.parse(message.valueJson);
          } catch {
            finish(fail({ code: PRESET_ERROR_CODES.INVALID, message: 'Sandbox returned a non-JSON-serializable value.' }));
            return;
          }
        }
        finish(succeed(value));
      } else {
        finish(fail(message.error));
      }
    });

    worker.on('error', (error: Error): void => {
      finish(fail(presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED)));
    });

    worker.on('exit', (code: number): void => {
      if (!settled) {
        finish(fail({
          code: PRESET_ERROR_CODES.EXECUTION_FAILED,
          message: `Preset sandbox worker exited unexpectedly (code ${String(code)}).`,
        }));
      }
    });
  });
}

/**
 * Creates a stateless `PresetSandboxPort` backed by a dedicated worker thread
 * per run running an isolated `node:vm` `DONT_CONTEXTIFY` context.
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
