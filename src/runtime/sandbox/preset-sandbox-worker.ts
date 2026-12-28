/**
 * Worker-thread entry point for `createPresetSandbox`.
 *
 * Executes one untrusted JavaScript preset inside an isolated `node:vm`
 * `DONT_CONTEXTIFY` context (`codeGeneration: { strings: false, wasm: false }`)
 * on a dedicated worker thread so the parent thread can forcibly terminate even
 * pure microtask busy loops after an `await`.
 */
import { Script, constants, createContext } from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';

interface WorkerPayload {
  readonly source: string;
  readonly filename: string;
  readonly timeoutMs: number;
  readonly allowedTools: readonly string[];
  readonly paramsJson: string;
  readonly ctxJson: string;
  readonly configJson: string;
}

interface WorkerErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

type ParentMessage =
  | { readonly kind: 'tool_result'; readonly callId: number; readonly envelopeJson: string }
  | { readonly kind: 'cancel' };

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serializeJson(value: unknown): string | undefined {
  try {
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : undefined;
  } catch {
    return undefined;
  }
}

function toErrorPayload(error: unknown, fallbackCode = 'PRESET_EXECUTION_FAILED'): WorkerErrorPayload {
  if (isRecord(error) && error['code'] === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
    return { code: 'PRESET_TIMEOUT', message: 'Preset sandbox execution timed out.' };
  }
  if (typeof error === 'string' && error !== '') return { code: fallbackCode, message: error };
  if (isRecord(error)) {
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
  }
  return { code: fallbackCode, message: 'Preset sandbox script failed.' };
}

function cloneValueJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return serializeJson(value);
}

const port = parentPort;
if (port !== null) {
  const payload = workerData as WorkerPayload;
  const pendingCalls = new Map<number, (envelopeJson: string) => void>();
  let nextCallId = 1;
  let cancelled = false;

  const cancelAllPending = (): void => {
    cancelled = true;
    const envelope = JSON.stringify({
      ok: false,
      error: { code: 'PRESET_CANCELLED', message: 'Preset execution was cancelled.' },
    });
    for (const [callId, resolve] of pendingCalls) {
      pendingCalls.delete(callId);
      resolve(envelope);
    }
  };

  port.on('message', (message: ParentMessage): void => {
    if (message.kind === 'cancel') {
      cancelAllPending();
      return;
    }
    const resolver = pendingCalls.get(message.callId);
    if (resolver !== undefined) {
      pendingCalls.delete(message.callId);
      resolver(message.envelopeJson);
    }
  });

  const hostLog = (text: unknown): void => {
    const message = typeof text === 'string' ? text : (serializeJson(text) ?? '[unprintable log]');
    port.postMessage({ kind: 'log', message });
  };

  const hostCall = (toolName: unknown, argsJson: unknown): Promise<string> => {
    if (cancelled) {
      return Promise.resolve(JSON.stringify({
        ok: false,
        error: { code: 'PRESET_CANCELLED', message: 'Preset execution was cancelled.' },
      }));
    }
    if (typeof toolName !== 'string' || typeof argsJson !== 'string') {
      return Promise.resolve(JSON.stringify({
        ok: false,
        error: { code: 'PRESET_SANDBOX_VIOLATION', message: 'Sandbox tool calls must pass a tool name and JSON arguments.' },
      }));
    }
    const callId = nextCallId++;
    return new Promise<string>((resolve) => {
      pendingCalls.set(callId, resolve);
      port.postMessage({ kind: 'tool_call', callId, toolName, argsJson });
    });
  };

  const deadline = Date.now() + payload.timeoutMs;
  const finish = (message: { readonly kind: 'done'; readonly ok: true; readonly valueJson?: string } | { readonly kind: 'done'; readonly ok: false; readonly error: WorkerErrorPayload }): void => {
    cancelAllPending();
    port.postMessage(message);
  };

  void (async (): Promise<void> => {
    try {
      const context = createContext(constants.DONT_CONTEXTIFY, {
        codeGeneration: { strings: false, wasm: false },
      });
      const installerScript = new Script(INSTALLER_SOURCE, { filename: 'preset-sandbox-installer.js' });
      const rawInstaller: unknown = installerScript.runInContext(context, {
        timeout: Math.max(1, deadline - Date.now()),
        displayErrors: false,
      });
      if (typeof rawInstaller !== 'function') {
        finish({
          kind: 'done',
          ok: false,
          error: { code: 'PRESET_EXECUTION_FAILED', message: 'Preset sandbox bootstrap did not return an installer.' },
        });
        return;
      }
      (rawInstaller as InstallerFn)(
        hostCall,
        hostLog,
        JSON.stringify(payload.allowedTools),
        payload.paramsJson,
        payload.ctxJson,
        payload.configJson,
      );
      const trimmedSource = payload.source.trim().replace(/;+\s*$/, '');
      if (trimmedSource === '') {
        finish({
          kind: 'done',
          ok: false,
          error: { code: 'PRESET_INVALID', message: 'Sandbox source must contain a JavaScript expression or function.' },
        });
        return;
      }
      const wrapperSource = [
        '(async function () {',
        "  'use strict';",
        `  var __presetFn = (\n${trimmedSource}\n  );`,
        "  if (typeof __presetFn === 'function') return __presetFn(globalThis.mc, globalThis.params, globalThis.ctx, globalThis.config);",
        '  return __presetFn;',
        '})()',
      ].join('\n');
      let userScript: Script;
      try {
        userScript = new Script(wrapperSource, { filename: payload.filename });
      } catch (error: unknown) {
        const message = isRecord(error) && typeof error['message'] === 'string' && error['message'] !== ''
          ? error['message']
          : 'Invalid preset sandbox source.';
        finish({
          kind: 'done',
          ok: false,
          error: { code: 'PRESET_INVALID', message: `Invalid preset sandbox source: ${message}` },
        });
        return;
      }
      const outcomePromise: unknown = userScript.runInContext(context, {
        timeout: Math.max(1, deadline - Date.now()),
        displayErrors: false,
      });
      const value = await Promise.resolve(outcomePromise);
      const valueJson = cloneValueJson(value);
      finish({
        kind: 'done',
        ok: true,
        ...(valueJson !== undefined ? { valueJson } : {}),
      });
    } catch (error: unknown) {
      finish({ kind: 'done', ok: false, error: toErrorPayload(error) });
    }
  })();
}
