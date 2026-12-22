/**
 * MCP adapter for the shared tool registry. All tools use the single active
 * McAgent session and return JSON (structuredContent + content[0].text).
 * Failures return isError:true with { ok:false, error:{ code, message, mode, backend, details } }.
 */
import { TOOL_DEFINITIONS } from '../tools/registry.js';
import { toAgentError } from '../core/errors.js';

// Inspired by mcpfabric's toolset profiles. Keep the full catalogue available,
// while letting small models see a focused surface without losing capabilities.
const TOOLSET_PROFILES = Object.freeze({
  // The preferred surface for small models and interactive agents. The old
  // catalogue remains available through all/build/admin and direct HTTP calls.
  assistant: new Set([
    'mc_lua',
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_assist', 'mc_stop', 'mc_events', 'mc_screenshot',
  ]),
  // Ultra-focused async companion surface: main agent orchestrates & yields.
  companion: new Set([
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_assist', 'mc_stop', 'mc_chat', 'mc_events',
  ]),
  // Two-tier plugin Chat Layer surface: persona chat + non-destructive directive push + emergency stop.
  companion_chat: new Set([
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_chat', 'mc_stop',
  ]),
  // Two-tier plugin Worker Layer surface: continuous async execution via mc_assist + directive/report bus.
  companion_worker: new Set([
    'mc_lua',
    'mc_status', 'mc_companion', 'mc_assist', 'mc_stop', 'mc_events', 'mc_screenshot',
  ]),
  play: new Set([
    'mc_lua',
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_state', 'mc_observe', 'mc_screen', 'mc_screenshot',
    'mc_chat', 'mc_move', 'mc_look', 'mc_interact', 'mc_click', 'mc_wait', 'mc_logs',
    'mc_goto', 'mc_follow', 'mc_stop', 'mc_path', 'mc_world', 'mc_waypoint',
    'mc_craft', 'mc_container', 'mc_inventory', 'mc_smelt', 'mc_recipes', 'mc_events', 'mc_script',
  ]),
  build: new Set([
    'mc_lua',
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_assist', 'mc_state', 'mc_observe', 'mc_screen', 'mc_screenshot',
    'mc_world', 'mc_goto', 'mc_mine', 'mc_stop', 'mc_path', 'mc_nav_config', 'mc_nav_action',
    'mc_interact', 'mc_inventory', 'mc_craft', 'mc_container', 'mc_smelt', 'mc_recipes', 'mc_waypoint', 'mc_build', 'mc_memory', 'mc_events', 'mc_script', 'mc_custom_tool',
  ]),
  admin: new Set([
    'mc_lua',
    'mc_status', 'mc_probe', 'mc_connect', 'mc_disconnect', 'mc_adapters', 'mc_cache',
    'mc_state', 'mc_observe', 'mc_screen', 'mc_world', 'mc_chat', 'mc_events', 'mc_logs',
    'mc_game_command', 'mc_backend_raw',
  ]),
  compact: new Set([
    'mc_lua',
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_assist', 'mc_state', 'mc_observe', 'mc_screen', 'mc_screenshot',
    'mc_chat', 'mc_move', 'mc_look', 'mc_interact', 'mc_wait', 'mc_goto', 'mc_mine', 'mc_stop', 'mc_path',
    'mc_world', 'mc_craft', 'mc_container', 'mc_inventory', 'mc_smelt', 'mc_recipes', 'mc_waypoint',
    'mc_queue', 'mc_sequence', 'mc_events', 'mc_idle', 'mc_script', 'mc_obtain', 'mc_logs',
  ]),
});

function resolveToolset(raw) {
  const names = String(raw || process.env.MC_AGENT_TOOLSETS || 'all').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const profiles = names.filter((name) => name !== 'readonly');
  const allowed = !profiles.length || profiles.includes('all') ? null : new Set();
  if (allowed) {
    for (const profile of profiles) {
      if (Object.hasOwn(TOOLSET_PROFILES, profile)) {
        for (const tool of TOOLSET_PROFILES[profile]) allowed.add(tool);
      }
    }
  }
  return { name: names.join(',') || 'all', allowed, readOnly: names.includes('readonly') };
}

function stripBase64(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripBase64);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'base64') continue;
    out[k] = v && typeof v === 'object' ? stripBase64(v) : v;
  }
  return out;
}

function jsonResult(result) {
  const safe = stripBase64(result);
  return {
    content: [{ type: 'text', text: JSON.stringify(safe) }],
    structuredContent: safe,
  };
}

/**
 * Navigation tasks always return the full structured payload (taskId, state,
 * progress, result, error.reason) AND set MCP isError when the task ended in
 * failed/cancelled state (payload.ok === false), matching the repo convention
 * for failed actions (mc_interact etc.) while keeping the task metadata.
 */
function navResult(result) {
  const res = jsonResult(result);
  if (result && result.ok === false) res.isError = true;
  return res;
}

function errorResult(err, agent) {
  const e = toAgentError(err);
  const ctx = {};
  if (e.mode) ctx.mode = e.mode;
  if (e.backend) ctx.backend = e.backend;
  if (!ctx.mode && agent?.session?.mode) ctx.mode = agent.session.mode;
  if (!ctx.backend && agent?.session?.backend) ctx.backend = agent.session.backend;
  if (!ctx.mode && e.code === 'NOT_CONNECTED') ctx.mode = null;
  const payload = e.toJSON(ctx);
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

function screenshotResult(result) {
  const res = jsonResult(result);
  if (result?.base64) res.content.push({ type: 'image', mimeType: 'image/png', data: result.base64 });
  return res;
}

const formatters = { json: jsonResult, navigation: navResult, checked: navResult, screenshot: screenshotResult };

function summarizeToolArgs(args) {
  if (!args || typeof args !== 'object') return undefined;
  const keys = Object.keys(args);
  if (!keys.length) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'code' && typeof v === 'string') {
      out.codeLength = v.length;
    } else if (k === 'steps' && Array.isArray(v)) {
      out.stepsCount = v.length;
      out.stepTools = v.slice(0, 8).map((s) => s?.tool).filter(Boolean);
    } else if (typeof v === 'string' && v.length > 120) {
      out[k] = `${v.slice(0, 120)}...`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

const directiveActions = new Set(['brief', 'directives', 'send_directive', 'steer', 'ack_directive', 'guide']);

// Keep the first text block consistent with structuredContent without dropping
// additional blocks (notably screenshot images).
function attachPendingDirectives(agent, name, args, res) {
  const data = res.structuredContent;
  if (res.isError || !data || typeof data !== 'object' || Array.isArray(data)) return;
  if (name === 'companion' && directiveActions.has(String(args?.action || 'brief').toLowerCase())) return;
  const pending = agent.companion?.pendingDirectivesSummary?.(5);
  if (!pending) return;
  res.structuredContent = { ...data, _pendingDirectives: pending };
  res.content[0].text = JSON.stringify(res.structuredContent);
}

export function registerTools(rawServer, agent) {
  const toolset = resolveToolset(agent.config?.toolsets);
  agent.logger?.info?.(`MCP toolset=${toolset.name}${toolset.allowed ? ` (${toolset.allowed.size} tools before filters)` : ''}`);
  for (const { name, mcpName, title, description, inputSchema, annotations, response = 'json' } of TOOL_DEFINITIONS) {
    if (toolset.allowed && !toolset.allowed.has(mcpName)) continue;
    if (toolset.readOnly && !annotations.readOnlyHint) continue;
    rawServer.registerTool(mcpName, { title, description, inputSchema, annotations }, async (args) => {
      const t0 = Date.now();
      agent.logger.info(`mcp tool call ${mcpName}`, summarizeToolArgs(args));
      let res;
      try {
        // The MCP SDK has already checked args against the registered shape.
        res = formatters[response](await agent.dispatch(name, args ?? {}));
        if (res.structuredContent?.ok === false) res.isError = true;
        attachPendingDirectives(agent, name, args, res);
      } catch (err) {
        if (err?.name !== 'AgentError') agent.logger.error('tool handler error', err?.stack || String(err));
        res = errorResult(err, agent);
      }
      const status = res.isError ? `error:${res.structuredContent?.error?.code || 'ERR'}` : 'ok';
      agent.logger.info(`mcp tool done ${mcpName} -> ${status} (${Date.now() - t0}ms)`);
      return res;
    });
  }
}
