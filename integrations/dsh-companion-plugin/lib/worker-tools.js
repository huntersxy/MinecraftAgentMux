/**
 * Worker tool profile for the new Minecraft tool surface.
 *
 * The new surface (docs/tool-layer-redesign.md) is generated from declarative
 * tool metadata on the server: base 15 + advanced 6 + dynamic domain entry
 * tools (`mc_<category>`, e.g. `mc_fishing`). The Worker profile is derived
 * from that surface, not from the removed legacy `mc_*` tools:
 *
 *   - preload: the core base/advanced tools the Worker needs (base 15 minus
 *     connect/disconnect/chat, plus advanced 6) — 18 tools;
 *   - allowed: preload + domain entry tools discovered from the server's MCP
 *     `tools/list` (so new domain entries work without editing this file);
 *   - hard forbidden: `mc_chat` (Worker must stay silent), `mc_connect` and
 *     `mc_disconnect` (connection lifecycle belongs to the Chat layer and only
 *     happens on an explicit owner request).
 *
 * Nothing in this file invokes a server tool; it is a pure policy module and
 * has no runtime dependencies so the plugin stays separately installable.
 */

/** Tools hard-blocked for the Worker layer regardless of server metadata. */
export const WORKER_FORBIDDEN_MCP_TOOLS = Object.freeze(['mc_chat', 'mc_connect', 'mc_disconnect']);

/** New base (12 of 15) + advanced (6) tools allowed for the Worker. */
export const WORKER_CORE_MCP_TOOLS = Object.freeze([
  'mc_status',
  'mc_wait',
  'mc_stop',
  'mc_look',
  'mc_move',
  'mc_use',
  'mc_attack',
  'mc_dig',
  'mc_click',
  'mc_screen',
  'mc_observe',
  'mc_inventory',
  'mc_search',
  'mc_get',
  'mc_craft',
  'mc_smelt',
  'mc_goto',
  'mc_follow',
  'mc_survival',
]);

/** Kept under the historical name: tools preloaded before the Worker's first step. */
export const WORKER_PRELOAD_MCP_TOOLS = WORKER_CORE_MCP_TOOLS;

/** Backward-compatible alias for the static core allow-list. */
export const WORKER_ALLOWED_MCP_TOOLS = WORKER_CORE_MCP_TOOLS;

/** MCP-facing names kept for guide generation (preload list). */
export const WORKER_MCP_TOOLS = WORKER_PRELOAD_MCP_TOOLS;

/**
 * Tools from the removed legacy surface. They are listed only so profile
 * resolution can reject them explicitly even if an old server still advertises
 * them; they are never allowed or preloaded for the Worker.
 */
export const LEGACY_REMOVED_MCP_TOOLS = Object.freeze([
  'mc_companion',
  'mc_assist',
  'mc_lua',
  'mc_script',
  'mc_memory',
  'mc_idle',
  'mc_mine',
  'mc_world',
  'mc_state',
  'mc_events',
  'mc_screenshot',
  'mc_nav_action',
  'mc_nav_config',
  'mc_waypoint',
  'mc_queue',
  'mc_obtain',
  'mc_container',
  'mc_recipes',
  'mc_build',
  'mc_sequence',
  'mc_custom_tool',
  'mc_logs',
  'mc_interact',
  'mc_path',
  'mc_probe',
  'mc_adapters',
  'mc_cache',
  'mc_set_text',
  'mc_press_key',
  'mc_game_command',
  'mc_backend_raw',
  'mc_disconnect',
  'mc_connect',
  'mc_chat',
]);

const LEGACY_SET = new Set(LEGACY_REMOVED_MCP_TOOLS);
const FORBIDDEN_SET = new Set(WORKER_FORBIDDEN_MCP_TOOLS);
const CORE_SET = new Set(WORKER_CORE_MCP_TOOLS);
/** Plugin-native tools that are never Minecraft domain entries. */
const RESERVED_NATIVE_TOOL_NAMES = new Set(['mc_layers', 'mc_worker_report', 'mc_worker_ack']);
const DOMAIN_TOOL_PATTERN = /^mc_[a-z][a-z0-9_]*$/;

/** True when the name belongs to the removed legacy tool surface. */
export function isLegacyRemovedMcpTool(name) {
  return typeof name === 'string' && LEGACY_SET.has(name);
}

/** True when the name is a Worker-domain entry such as `mc_fishing`. */
export function isWorkerDomainTool(name) {
  return typeof name === 'string'
    && DOMAIN_TOOL_PATTERN.test(name)
    && !LEGACY_SET.has(name)
    && !FORBIDDEN_SET.has(name)
    && !CORE_SET.has(name)
    && !RESERVED_NATIVE_TOOL_NAMES.has(name);
}

/**
 * Builds the Worker profile from the static core set plus dynamically
 * discovered domain entries. Duplicates, legacy names, core names and
 * hard-blocked tools are dropped defensively.
 */
export function buildWorkerToolProfile({ domainTools = [] } = {}) {
  const domains = [];
  const seen = new Set();
  for (const raw of Array.isArray(domainTools) ? domainTools : []) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!isWorkerDomainTool(name) || seen.has(name)) continue;
    seen.add(name);
    domains.push(name);
  }
  return Object.freeze({
    preload: WORKER_PRELOAD_MCP_TOOLS,
    core: WORKER_CORE_MCP_TOOLS,
    domainTools: Object.freeze(domains),
    allowed: Object.freeze([...WORKER_CORE_MCP_TOOLS, ...domains]),
    forbidden: WORKER_FORBIDDEN_MCP_TOOLS,
  });
}

/**
 * From a server MCP tools/list result (array of names or `{name}` entries),
 * selects the Worker domain entries. Legacy, core and forbidden names are
 * ignored here so the caller can keep the raw discovery result.
 */
export function selectWorkerDomainTools(serverToolNames = []) {
  const selected = [];
  const seen = new Set();
  for (const item of Array.isArray(serverToolNames) ? serverToolNames : []) {
    const name = typeof item === 'string' ? item : item?.name;
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!isWorkerDomainTool(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    selected.push(trimmed);
  }
  return selected;
}
