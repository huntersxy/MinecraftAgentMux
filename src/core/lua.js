import { AgentError, CODES } from './errors.js';
import { findTool } from '../tools/registry.js';

// Do not derive the destination of a bearer credential from a connect request,
// a registry snapshot, a script, or a remote server's advertised endpoint.
export async function runLua(agent, args, env = process.env) {
  const session = agent.session;
  if (!session) throw new AgentError(CODES.NOT_CONNECTED, 'Connect to the local NeoForge server first');
  const token = env.MC_AGENT_LUA_TOKEN;
  const port = Number(env.MC_AGENT_LUA_PORT ?? 25595);
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(session.host)
      || !/^[a-zA-Z0-9_-]{32,128}$/.test(token ?? '')
      || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Lua requires a loopback session, MC_AGENT_LUA_TOKEN and a valid local MC_AGENT_LUA_PORT');
  }
  const input = findTool('lua').schema.safeParse(args);
  if (!input.success) throw new AgentError(CODES.INVALID_ARGS, input.error.issues[0].message);
  const { action, code, name } = input.data;
  if (['load', 'get', 'unload'].includes(action) && !name) throw new AgentError(CODES.INVALID_ARGS, 'name required');
  if (['check', 'load'].includes(action) && !code) throw new AgentError(CODES.INVALID_ARGS, 'code required');
  if (action === 'run' && Boolean(name) === Boolean(code)) throw new AgentError(CODES.INVALID_ARGS, 'run requires either name or code');
  const body = JSON.stringify({ ...input.data, player: session.username, serverPort: String(session.port) });
  if (Buffer.byteLength(body) > 131072) throw new AgentError(CODES.INVALID_ARGS, 'Lua request exceeds 128 KiB');
  let result;
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/lua', {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AgentError(CODES.BACKEND_ERROR, 'Lua bridge HTTP ' + response.status + ', check mod version, token, player and server port');
    }
    result = await response.json();
    if (typeof result?.ok !== 'boolean') throw new Error('invalid response');
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError(error.name === 'TimeoutError' ? CODES.TIMEOUT : CODES.SERVER_UNREACHABLE, 'Local Lua bridge unavailable');
  }
  if (agent.session !== session) throw new AgentError(CODES.CANCELLED, 'Session changed during Lua request');
  return result;
}
