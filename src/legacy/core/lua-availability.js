/**
 * Shared endpoint and availability resolution for the NeoForge Lua bridge.
 *
 * Local loopback servers use the historical default (127.0.0.1 + port).
 * The compat mod announces its HTTP bridge port in the Server List Ping marker
 * ([minecraftagentmux:bridge=<port>]); the client stores it on the session and
 * reuses it for both registry and Lua requests. Explicit per-server lua.* /
 * moddedRegistry.* URL/port settings still take precedence.
 */
export const LUA_LOOPBACK_HOSTS = Object.freeze(['localhost', '127.0.0.1', '::1', '[::1]']);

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

function portFromUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

function discoveredBridgePort(agent, session) {
  const candidates = [
    session?.bridgePort,
    agent?.backend?.registryOptions?.port,
    portFromUrl(agent?.backend?.moddedRegistry?.summary?.url),
  ];
  for (const raw of candidates) {
    const port = Number(raw);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  return null;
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
  const discoveredPort = discoveredBridgePort(agentOrSession, session);

  let baseUrl = null;
  let port = null;
  let source = null;
  if (explicitUrl) {
    baseUrl = normalizeBridgeBase(explicitUrl);
    port = portFromUrl(baseUrl);
    source = 'explicit_url';
    if (!baseUrl) {
      return {
        available: false,
        code: 'INVALID_ENDPOINT',
        message: 'The configured Lua/registry bridge URL is invalid. Use an http(s) URL.',
      };
    }
  }

  if (!baseUrl) {
    const rawPort = explicitPort ?? discoveredPort ?? (loopback ? (env?.MC_AGENT_LUA_PORT ?? 25595) : null);
    port = Number(rawPort);
    if (rawPort == null) {
      return {
        available: false,
        code: 'BRIDGE_PORT_UNKNOWN',
        message: `Could not discover the compat HTTP bridge port for "${host || 'unknown'}". Update the server compat mod so its Server List Ping includes [minecraftagentmux:bridge=<port>], or set lua.url/lua.port or moddedRegistry.url/moddedRegistry.port for this server in config/servers.json.`,
      };
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return {
        available: false,
        code: 'INVALID_PORT',
        message: 'The Lua bridge needs a valid port (1-65535).',
      };
    }
    baseUrl = `http://${loopback ? '127.0.0.1' : host}:${port}`;
    source = explicitPort != null ? 'explicit_port' : discoveredPort != null ? 'discovered' : 'default';
  }

  return {
    available: true,
    endpoint: baseUrl + '/lua',
    baseUrl,
    port,
    source,
    loopback,
  };
}
