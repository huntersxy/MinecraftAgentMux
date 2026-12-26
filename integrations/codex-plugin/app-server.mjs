import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export async function startCodex({ command, cwd, model, modelProvider, instructions, signal }) {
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
        // This bridge has no approval or input UI.
        send({ id: message.id, error: { code: -32601, message: 'Interactive requests are unavailable.' } });
        return;
      }
      const request = requests.get(message.id);
      if (message.error) request?.reject(new Error(message.error.message));
      else request?.resolve(message.result);
      return;
    }
    const params = message.params;
    if (message.method !== 'turn/completed' || params.threadId !== threadId || !activeTurn) return;
    const { turn } = params;
    if (turn.status !== 'completed') {
      activeTurn.reject(new Error(turn.error?.message ?? `Codex turn ${turn.status}.`));
      return;
    }
    const answer = turn.items.findLast((item) => item.type === 'agentMessage');
    activeTurn.resolve({ id: turn.id, text: answer?.text });
  });

  try {
    await request('initialize', { clientInfo: { name: 'minecraft-agent-mux', version: '0.1.0' } });
    send({ method: 'initialized' });
    const { thread } = await request('thread/start', {
      cwd, model, modelProvider, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
      baseInstructions: instructions, config: { mcp_servers: {}, web_search: 'disabled' },
    });
    threadId = thread.id;
  } catch (error) {
    fail(error);
    throw error;
  }

  return {
    threadId,
    async turn(text, outputSchema) {
      if (failure) throw failure;
      if (activeTurn) throw new Error('A Minecraft chat turn is already running.');
      const completion = new Promise((resolve, reject) => { activeTurn = { resolve, reject }; });
      const timer = setTimeout(() => fail(new Error('Codex chat turn timed out.')), turnTimeoutMs);
      try {
        const [{ turn }, answer] = await Promise.all([request('turn/start', {
          threadId, effort: 'low', input: [{ type: 'text', text, text_elements: [] }], outputSchema,
        }), completion]);
        if (answer.id !== turn.id) throw new Error('Codex returned a result from a different turn.');
        return answer.text;
      } finally {
        clearTimeout(timer);
        activeTurn = undefined;
      }
    },
    close() { child.kill(); },
  };
}
