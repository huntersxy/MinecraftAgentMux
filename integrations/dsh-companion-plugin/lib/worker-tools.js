// Keep the separately installable plugin dependency-free. The registry test
// checks this role against the public tool catalogue and the MCP profile.
const preload = [
  'mc_companion', 'mc_assist', 'mc_status', 'mc_stop', 'mc_events', 'mc_screenshot',
  'mc_observe', 'mc_state', 'mc_world', 'mc_inventory', 'mc_mine', 'mc_craft',
  'mc_queue', 'mc_goto', 'mc_follow', 'mc_move', 'mc_look', 'mc_nav_action',
  'mc_script', 'mc_lua', 'mc_obtain', 'mc_idle', 'mc_memory',
];
const onDemand = [
  'mc_path', 'mc_nav_config', 'mc_waypoint', 'mc_container', 'mc_smelt', 'mc_recipes',
  'mc_build', 'mc_sequence', 'mc_custom_tool', 'mc_wait', 'mc_logs', 'mc_interact',
];

export const WORKER_FORBIDDEN_MCP_TOOLS = Object.freeze(['mc_chat']);
const allowed = name => !WORKER_FORBIDDEN_MCP_TOOLS.includes(name);
export const WORKER_MCP_TOOLS = Object.freeze(preload.filter(allowed));
export const WORKER_ALLOWED_MCP_TOOLS = Object.freeze([...WORKER_MCP_TOOLS, ...onDemand.filter(allowed)]);
