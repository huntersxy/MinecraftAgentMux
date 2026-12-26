import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class TurnInterruptedError extends Error {
  constructor(message = 'Codex turn interrupted.') {
    super(message);
    this.name = 'TurnInterruptedError';
    this.code = 'TURN_INTERRUPTED';
  }
}

export async function startCodex({
  command, cwd, model, modelProvider, instructions, signal, dynamicTools = [], callTool,
}) {
  const child = spawn(command, ['--disable', 'shell_tool', '--disable', 'unified_exec',
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2', 'app-server'], {
    cwd, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, signal,
  });
  let id = 0;
  const requests = new Map();
  let failure;
  const turnTimeoutMs = 90_000;
  let activeTurn;

  function fail(error) {
    if (failure) return;
    failure = error;
    for (const request of requests.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    activeTurn?.reject(error);
    child.kill();
  }

  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', (code, exitSignal) => fail(new Error(
    `Codex App Server exited (${code ?? exitSignal}).`,
  )));

  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  function request(method, params) {
    if (failure) return Promise.reject(failure);
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error(`Codex ${method} timed out.`)), 60_000);
      requests.set(requestId, { resolve, reject, timer });
      send({ id: requestId, method, params });
    }).finally(() => {
      const pending = requests.get(requestId);
      clearTimeout(pending?.timer);
      requests.delete(requestId);
    });
  }

  let threadId;
  let resolvedModel;

  async function handleServerRequest({ id, method, params }) {
    const turn = activeTurn;
    if (method !== 'item/tool/call' || !callTool || !turn || turn.interrupted || params?.threadId !== threadId
      || (turn.id && params.turnId !== turn.id)) {
      send({ id, error: { code: -32601, message: 'Request is unavailable in this Minecraft turn.' } });
      return;
    }
    turn.id ??= params.turnId;
    try {
      const result = await callTool(params, turn.signal);
      if (!failure) send({ id, result });
    } catch (error) {
      if (!failure) send({ id, result: { success: false,
        contentItems: [{ type: 'inputText', text: error.message }],
      } });
    }
  }

  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      fail(new Error('Codex App Server returned invalid JSON.'));
      return;
    }
    if (message.id !== undefined) {
      if (message.method) {
        void handleServerRequest(message).catch(fail);
        return;
      }
      const request = requests.get(message.id);
      if (message.error) request?.reject(new Error(message.error.message));
      else request?.resolve(message.result);
      return;
    }
    const params = message.params;
    if (message.method !== 'turn/completed' || params?.threadId !== threadId || !activeTurn) return;
    const { turn } = params;
    if (activeTurn.id && turn.id !== activeTurn.id) return;
    if (activeTurn.interrupted || turn.status === 'interrupted' || turn.status === 'cancelled') {
      activeTurn.reject(new TurnInterruptedError(activeTurn.interruptReason ?? `Codex turn ${turn.status}.`));
      return;
    }
    if (turn.status !== 'completed') {
      activeTurn.reject(new Error(turn.error?.message ?? `Codex turn ${turn.status}.`));
      return;
    }
    const answer = turn.items.findLast((item) => item.type === 'agentMessage');
    activeTurn.resolve({ id: turn.id, text: answer?.text });
  });

  try {
    await request('initialize', { clientInfo: { name: 'minecraft-agent-mux', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    send({ method: 'initialized' });
    const { thread } = await request('thread/start', {
      model, modelProvider, allowProviderModelFallback: false, ephemeral: true, environments: [],
      baseInstructions: 'You are a Minecraft companion.', developerInstructions: instructions,
      isolatedDynamicTools: true, dynamicTools,
    });
    resolvedModel = thread.model ?? model ?? null;
    console.log('Codex Minecraft model: %s', resolvedModel);
    threadId = thread.id;
  } catch (error) {
    fail(error);
    throw error;
  }

  function interruptActiveTurn(reason = 'Codex turn interrupted.') {
    const current = activeTurn;
    if (!current || current.interrupted) return false;
    current.interrupted = true;
    current.interruptReason = reason;
    current.controller.abort(new TurnInterruptedError(reason));
    if (current.id && !failure) {
      void request('turn/interrupt', { threadId, turnId: current.id }).catch(() => {});
    }
    // Guarantee the caller is unblocked even if the server does not emit turn/completed promptly.
    const settleTimer = setTimeout(() => {
      if (activeTurn === current) {
        current.reject(new TurnInterruptedError(reason));
      }
    }, 2500);
    if (typeof settleTimer.unref === 'function') settleTimer.unref();
    current.settleTimer = settleTimer;
    return true;
  }

  return {
    threadId,
    model: resolvedModel,
    isBusy() { return Boolean(activeTurn); },
    interrupt(reason) { return interruptActiveTurn(reason); },
    async turn(text, outputSchema, { signal: externalSignal } = {}) {
      if (failure) throw failure;
      if (activeTurn) throw new Error('A Minecraft chat turn is already running.');
      const controller = new AbortController();
      const signals = externalSignal ? [signal, controller.signal, externalSignal] : [signal, controller.signal];
      const turnSignal = AbortSignal.any(signals);
      const current = { signal: turnSignal, controller, interrupted: false, interruptReason: null, settleTimer: null };
      const completion = new Promise((resolve, reject) => {
        Object.assign(current, { resolve, reject });
      });
      activeTurn = current;
      const onExternalAbort = () => interruptActiveTurn('Codex turn aborted.');
      if (externalSignal) {
        if (externalSignal.aborted) onExternalAbort();
        else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => fail(new Error('Codex chat turn timed out.')), turnTimeoutMs);
      try {
        const [{ turn }, answer] = await Promise.all([request('turn/start', {
          threadId, effort: 'low', input: [{ type: 'text', text, text_elements: [] }], outputSchema,
        }).then((result) => {
          current.id ??= result.turn.id;
          if (current.interrupted && !failure) {
            void request('turn/interrupt', { threadId, turnId: current.id }).catch(() => {});
          }
          return result;
        }), completion]);
        if (answer.id !== turn.id) throw new Error('Codex returned a result from a different turn.');
        return answer.text;
      } finally {
        clearTimeout(timer);
        if (current.settleTimer) clearTimeout(current.settleTimer);
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        controller.abort();
        activeTurn = undefined;
      }
    },
    close() { child.kill(); },
  };
}
