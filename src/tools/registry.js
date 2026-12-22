/**
 * Public built-ins, shared by MCP, CLI/HTTP validation, dispatch and telemetry.
 * Only method names declared here can be selected by a tool name. Custom tools
 * and internal calls (goals, queue steps, etc.) keep their own validation.
 */
import { z } from 'zod';
import { AgentError, CODES } from '../core/errors.js';
import { sessionTools } from './session.js';
import { observationTools } from './observation.js';
import { controlTools } from './controls.js';
import { navigationTools } from './navigation.js';
import { skillTools } from './skills.js';
import { orchestrationTools } from './orchestration.js';
import { automationTools } from './automation.js';

const byName = new Map();

function defineTool(spec) {
  const { name, mcpName = `mc_${name}`, inputSchema, legacyActions } = spec;
  const capability = spec.capability ?? spec.backendMethod ?? null;
  // Don't advertise historical HTTP spellings as additional MCP actions.
  const shape = { ...inputSchema };
  if (legacyActions) shape.action = z.union([shape.action, z.enum(legacyActions)]);
  if (spec.optionalAction) shape.action = shape.action.optional();
  const schema = z.object(shape);
  const definition = Object.freeze({ ...spec, mcpName, capability, schema });
  const names = new Set([name, mcpName.slice(3), ...(spec.aliases ?? [])]);
  for (const key of names) {
    if (byName.has(key)) throw new Error(`Duplicate tool name or alias: ${key}`);
    byName.set(key, definition);
  }
  return definition;
}

export const TOOL_DEFINITIONS = Object.freeze([
  ...sessionTools, ...observationTools, ...controlTools, ...navigationTools,
  ...skillTools, ...orchestrationTools, ...automationTools,
].map(defineTool));

export function findTool(name) {
  return byName.get(String(name).trim().replace(/^mc_/, ''));
}

// The SDK validates MCP calls. Other public entry points validate the same
// declared fields but keep extension fields, including nested ones, intact.
export function validateToolArgs(name, args = {}) {
  const tool = findTool(name);
  if (!tool) return args;
  let input = args;
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    if (tool.normalizeInput) input = tool.normalizeInput(args);
    if (tool.inputSchema.action && typeof input.action === 'string') {
      input = { ...input, action: input.action.toLowerCase() };
    }
  }
  const result = tool.schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.slice(0, 8).map(({ path, code, message }) => ({ path, code, message }));
    const first = issues[0];
    throw new AgentError(CODES.INVALID_ARGS, `${tool.mcpName} ${first.path.join('.') || 'args'}: ${first.message}`,
      { tool: tool.mcpName, issues });
  }
  return args;
}
