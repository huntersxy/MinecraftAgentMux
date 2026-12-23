/**
 * Shared endpoint and availability resolution for the NeoForge Lua bridge.
 *
 * Local loopback servers use the historical default (127.0.0.1 + port).
 * Remote servers are supported only through an explicit endpoint configured by
 * the user (per-server lua.url/lua.port or moddedRegistry.url/moddedRegistry.port
 * in config/servers.json, or MC_AGENT_LUA_URL). A bearer token is therefore
 * never sent to an endpoint merely inferred from whatever server was joined.
 */
export const LUA_LOOPBACK_HOSTS = Object.freeze(['localhost', '127.0.0.1', '::1', '[::1]']);
const LUA_TOKEN_RE = /^[a-zA-Z0-9_-]{32,128}$/;

function serverConfigForAgent(agent, session) {
  if (typeof agent?._serverCfg === 'function') return agent._serverCfg(session.host, session.port) || {};
  const servers = agent?.config?.servers;
  if (!servers || typeof servers !== 'object') return {};
  const host = String(session.host || '').toLowerCase();
  return servers[`${host}:${session.port}`]
    || servers[host]
    || servers[`[${host}]`]
    || servers['*']
    || {};
}

function normalizeBridgeBase(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return null;
    if (url.username || url.password) return null;
    url.pathname = url.pathname.replace(/\/+$/, '');
    if (url.pathname.toLowerCase().endsWith('/lua')) url.pathname = url.pathname.slice(0, -4);
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function luaBridgeAvailability(agentOrSession, env = process.env) {
  const session = agentOrSession?.session ?? agentOrSession;
  if (!session) {
    return {
      available: false,
      code: 'NOT_CONNECTED',
      message: 'Connect to the NeoForge server first',
    };
  }
  const host = String(session.host || '').trim().toLowerCase();
  const serverCfg = serverConfigForAgent(agentOrSession, session);
  const luaCfg = serverCfg.lua && typeof serverCfg.lua === 'object' ? serverCfg.lua : {};
  const registryCfg = serverCfg.moddedRegistry && typeof serverCfg.moddedRegistry === 'object'
    ? serverCfg.moddedRegistry
    : {};
  const explicitUrl = luaCfg.url || env?.MC_AGENT_LUA_URL || registryCfg.url || null;
  const explicitPort = luaCfg.port ?? registryCfg.port ?? null;
  const loopback = LUA_LOOPBACK_HOSTS.includes(host);

  let baseUrl = null;
  if (explicitUrl) {
    baseUrl = normalizeBridgeBase(explicitUrl);
    if (!baseUrl) {
      return {
        available: false,
        code: 'INVALID_ENDPOINT',
        message: 'The configured Lua/registry bridge URL is invalid. Use an http(s) URL without embedded credentials.',
      };
    }
  } else if (!loopback && explicitPort == null) {
    return {
      available: false,
      code: 'REMOTE_ENDPOINT_REQUIRED',
      message: `The Lua bridge on remote server "${host || 'unknown'}" needs an explicit endpoint: set lua.url/lua.port or moddedRegistry.url/moddedRegistry.port for this server in config/servers.json (or set MC_AGENT_LUA_URL). Do not retry mc_lua until configured; use mc_script or mc_world instead.`,
    };
  }

  if (!baseUrl) {
    const rawPort = explicitPort ?? env?.MC_AGENT_LUA_PORT ?? 25595;
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return {
        available: false,
        code: 'INVALID_PORT',
        message: 'The Lua bridge needs a valid local MC_AGENT_LUA_PORT (1-65535). Use mc_script instead.',
      };
    }
    baseUrl = `http://${loopback ? '127.0.0.1' : host}:${port}`;
  }

  const token = luaCfg.token
    || (luaCfg.tokenEnv ? env?.[luaCfg.tokenEnv] : null)
    || env?.MC_AGENT_LUA_TOKEN;
  if (!LUA_TOKEN_RE.test(token ?? '')) {
    return {
      available: false,
      code: 'TOKEN_NOT_CONFIGURED',
      message: 'The Lua bridge needs MC_AGENT_LUA_TOKEN in this agent process or lua.token/lua.tokenEnv for this server in config/servers.json (matching MC_AGENT_LUA_TOKEN + MC_AGENT_LUA_PLAYER on the server). Use mc_script or mc_world instead.',
    };
  }
  return {
    available: true,
    token,
    endpoint: baseUrl + '/lua',
    baseUrl,
    loopback,
  };
}
