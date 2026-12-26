const playableTools = new Set([
  'mc_status', 'mc_observe', 'mc_inventory', 'mc_look', 'mc_move', 'mc_goto', 'mc_follow', 'mc_stop',
  'mc_dig', 'mc_use', 'mc_attack', 'mc_screen', 'mc_click', 'mc_search', 'mc_get', 'mc_craft',
  'mc_smelt', 'mc_fishing',
]);
const fishingActions = new Set(['skill', 'list', 'get', 'execute', 'run']);
const verboseFields = new Set(['protocolDiagnostics', 'moddedRegistry', 'recipeBypass', 'keepAlive']);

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

export function gameToolResult(result) {
  const text = JSON.stringify(result, (key, value) => verboseFields.has(key) ? undefined : value);
  const maxLength = 16_000;
  return { success: result?.ok !== false, contentItems: [{ type: 'inputText',
    text: text.length <= maxLength ? text : text.slice(0, maxLength)
      + '\n[Result truncated. Narrow the query if you need additional details.]',
  }] };
}
