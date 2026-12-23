import { LuaLibrary } from './lua-library.js';
import { AgentError, CODES } from './errors.js';
import { findTool } from '../tools/registry.js';
import { luaBridgeAvailability } from './lua-availability.js';

// Do not derive the destination of a bearer credential from a connect request,
// a registry snapshot, a script, or a remote server's advertised endpoint.
export async function runLua(agent, args, env = process.env) {
  const session = agent.session;
  if (!session) throw new AgentError(CODES.NOT_CONNECTED, 'Connect to the local NeoForge server first');
  const input = findTool('lua').schema.safeParse(args);
  if (!input.success) throw new AgentError(CODES.INVALID_ARGS, input.error.issues[0].message);
  const { action, code, name } = input.data;
  if (['load', 'get', 'unload', 'verify', 'history', 'forget', 'rollback'].includes(action) && !name) throw new AgentError(CODES.INVALID_ARGS, 'name required');
  if (['check', 'load'].includes(action) && !code) throw new AgentError(CODES.INVALID_ARGS, 'code required');
  if (action === 'run' && Boolean(name) === Boolean(code)) throw new AgentError(CODES.INVALID_ARGS, 'run requires either name or code. To test and save together use action=load with name, code, verify=true');
  const send = data => {
    if (agent.session !== session) throw new AgentError(CODES.CANCELLED, 'Session changed during Lua request');
    return request(agent, session, data, env);
  };
  if (!agent.config?.stateDir || ['discover','stop','list','check'].includes(action)) return send(input.data);
  const library = agent.luaLibrary ??= new LuaLibrary(agent.config.stateDir);
  if (agent.luaBusy && !['search','history','get'].includes(action)) throw new AgentError(CODES.ACTION_FAILED, 'Lua skill in use');
  if (['search','history','get'].includes(action)) return library.handle(agent, input.data, send);
  agent.luaBusy = true;
  try { return await library.handle(agent, input.data, send); }
  finally { agent.luaBusy = false; }
}

async function request(agent, session, data, env) {
  const availability = luaBridgeAvailability(agent, env);
  if (!availability.available) throw new AgentError(CODES.UNSUPPORTED_BY_MODE, availability.message);
  const { token, endpoint } = availability;
  const body = JSON.stringify({ ...data, player: session.username, serverPort: String(session.port) });
  if (Buffer.byteLength(body) > 131072) throw new AgentError(CODES.INVALID_ARGS, 'Lua request exceeds 128 KiB');
  const execution = ['run', 'check', 'load'].includes(data.action);
  const abort = execution && new AbortController();
  if (abort) {
    if (agent.luaAbort) throw new AgentError(CODES.ACTION_FAILED, 'Lua worker busy');
    agent.luaAbort = abort;
    abort.signal.addEventListener('abort', () => {
      void request(agent, session, { action: 'stop' }, env).catch(() => {});
    }, { once: true });
  }
  let result;
  try {
    const response = await fetch(endpoint, {
      method: 'POST', body, redirect: 'error', signal: abort ? AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AgentError(CODES.BACKEND_ERROR, 'Lua bridge HTTP ' + response.status + ', check that the server bridge has registry.luaEnabled=true with matching MC_AGENT_LUA_TOKEN/PLAYER, and that MC_AGENT_LUA_PORT or the configured endpoint is correct');
    }
    result = await response.json();
    if (typeof result?.ok !== 'boolean') throw new Error('invalid response');
  } catch (error) {
    if (abort?.signal.aborted) throw new AgentError(CODES.CANCELLED, 'Lua execution cancelled');
    if (error instanceof AgentError) throw error;
    throw new AgentError(error.name === 'TimeoutError' ? CODES.TIMEOUT : CODES.SERVER_UNREACHABLE, 'Local Lua bridge unavailable');
  } finally {
    if (abort && agent.luaAbort === abort) agent.luaAbort = null;
  }
  if (agent.session !== session) throw new AgentError(CODES.CANCELLED, 'Session changed during Lua request');
  return result;
}
