/**
 * Shared availability check for the local-only NeoForge Lua bridge.
 *
 * The bridge is deliberately restricted to an IPv4/IPv6 loopback Minecraft
 * session on the machine that owns the bearer token. Remote game servers must
 * use client-side `mc_script` or ordinary world/memory tools instead.
 */
export const LUA_LOOPBACK_HOSTS = Object.freeze(['localhost', '127.0.0.1', '::1', '[::1]']);
const LUA_TOKEN_RE = /^[a-zA-Z0-9_-]{32,128}$/;

export function luaBridgeAvailability(agentOrSession, env = process.env) {
  const session = agentOrSession?.session ?? agentOrSession;
  if (!session) {
    return {
      available: false,
      code: 'NOT_CONNECTED',
      message: 'Connect to the local NeoForge server first',
    };
  }
  const host = String(session.host || '').trim().toLowerCase();
  if (!LUA_LOOPBACK_HOSTS.includes(host)) {
    return {
      available: false,
      code: 'REMOTE_SESSION',
      message: `The Lua bridge is local-only: session host "${host || 'unknown'}" is not loopback. Do not retry mc_lua; use mc_script or mc_world instead.`,
    };
  }
  const token = env?.MC_AGENT_LUA_TOKEN;
  if (!LUA_TOKEN_RE.test(token ?? '')) {
    return {
      available: false,
      code: 'TOKEN_NOT_CONFIGURED',
      message: 'The Lua bridge needs MC_AGENT_LUA_TOKEN in this agent process. Use mc_script or mc_world instead.',
    };
  }
  const port = Number(env?.MC_AGENT_LUA_PORT ?? 25595);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      available: false,
      code: 'INVALID_PORT',
      message: 'The Lua bridge needs a valid local MC_AGENT_LUA_PORT (1-65535). Use mc_script instead.',
    };
  }
  return { available: true, token, port };
}
