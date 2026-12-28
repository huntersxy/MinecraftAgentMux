const playableTools = new Set([
  'mc_status', 'mc_observe', 'mc_inventory', 'mc_look', 'mc_move', 'mc_goto', 'mc_follow', 'mc_stop',
  'mc_dig', 'mc_use', 'mc_attack', 'mc_screen', 'mc_click', 'mc_search', 'mc_get', 'mc_craft',
  'mc_smelt', 'mc_fishing', 'mc_survival',
]);
const fishingActions = new Set(['skill', 'list', 'get', 'execute', 'run']);
const verboseFields = new Set(['protocolDiagnostics', 'moddedRegistry', 'recipeBypass', 'keepAlive']);
const maxResultLength = 16_000;

export async function discoverGameTools(baseUrl, fetchImpl, signal) {
  const response = await fetchImpl(new URL('/mcp', baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'x-mc-audience': 'worker' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  const payload = await response.json();
  if (!response.ok || !Array.isArray(payload.result?.tools)) {
    throw new Error('Could not discover the Minecraft worker tools from /mcp.');
  }
  return new Map(payload.result.tools.filter(({ name }) => playableTools.has(name))
    .map(({ name, description, inputSchema }) => [name, { type: 'function', name, description, inputSchema }]));
}

export function gameToolArgs(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Minecraft tools require an arguments object.');
  }
  if (name === 'mc_survival') {
    if (('action' in args && args.action !== 'status' && !fishingActions.has(args.action))
      || ('preset' in args && typeof args.preset !== 'string') || 'definition' in args || 'manifest' in args) {
      throw new Error('Use mc_survival to run a script, inspect a preset or check progress.');
    }
    if (args.preset || args.script) return { ...args, background: args.background ?? true };
  }
  if (name === 'mc_fishing' && (('action' in args && !fishingActions.has(args.action))
    || ('preset' in args && typeof args.preset !== 'string') || 'definition' in args || 'manifest' in args)) {
    throw new Error('Use mc_fishing to inspect or run a named preset.');
  }
  if (name === 'mc_follow') {
    return { ...args, background: true, timeoutMs: Math.min(args.timeoutMs ?? 600_000, 600_000) };
  }
  if (name === 'mc_goto') {
    return { ...args, background: false, timeoutMs: Math.min(args.timeoutMs ?? 25_000, 25_000) };
  }
  return args;
}

function serializeResult(value) {
  return JSON.stringify(value, (key, field) => verboseFields.has(key) ? undefined : field);
}

export function gameToolResult(result) {
  let text = serializeResult(result);
  if (text.length > maxResultLength) {
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const { ok, error, position, state, ...remaining } = result;
      const omitted = [];
      const compact = { omitted, hint: 'Narrow the query for omitted details.' };
      for (const [key, value] of Object.entries({ ok, error, position, state, ...remaining })) {
        if (value === undefined || verboseFields.has(key)) continue;
        compact[key] = value;
        if (serializeResult(compact).length > maxResultLength) {
          delete compact[key];
          omitted.push(key);
        }
      }
      text = serializeResult(compact);
    }
    if (text.length > maxResultLength) text = '{"hint":"Result too large. Narrow the query."}';
  }
  return { success: result?.ok !== false, contentItems: [{ type: 'inputText', text }] };
}
