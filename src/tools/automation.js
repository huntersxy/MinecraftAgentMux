import { z } from 'zod';
import { ACTION } from './annotations.js';

export const automationTools = [
  {
    name: 'lua', category: 'orchestration', label: '兼容模组 Lua 脚本',
    title: 'Discover, debug and hot-load server Lua scripts',
    description: 'Local NeoForge compat bridge. discover lists mc.* read APIs, optionally filter with query. check compiles code. run accepts inline code OR a loaded name, params become args. Use print() and inspect logs, trace and error. load compiles and atomically replaces name in server memory. list/get/unload manage scripts. stop interrupts the current worker. load saves a local revision. search by query, history by name, rollback by revision, verify with params after mod changes. forget removes local revisions. No game writes.',
    inputSchema: {
      action: z.enum(['discover', 'check', 'run', 'load', 'list', 'get', 'unload', 'stop', 'search', 'history', 'rollback', 'verify', 'forget']),
      name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/).optional(),
      code: z.string().min(1).max(32768).optional(),
      description: z.string().max(300).optional(),
      revision: z.string().max(64).optional(),
      query: z.string().max(96).optional(),
      params: z.record(z.string(), z.any()).optional(),
    },
    response: 'checked',
    annotations: ACTION,
  },
  {
    name: 'sequence', category: 'orchestration', label: '多步组合流水线',
    busy: true,
    title: 'Run a composable multi-step pipeline with parallel & lookahead support (unified)',
    description:
      'Chains multiple unified tool calls with "$prev.<path>" / "$steps.<id>.<path>" interpolation, conditional branching (when), parallel:[] concurrent read/plan groups, per-step lookahead:[] concurrent pre-planning during movement, retries, dryRun, danger guard, and optional background/waitMs async execution via ActionQueue.',
    inputSchema: {
      steps: z.array(
        z.object({
          id: z.string().optional().describe('Optional step id for referencing via $steps.<id>.*'),
          label: z.string().optional(),
          tool: z.string().optional().describe('Unified tool name (required unless parallel[] is provided)'),
          args: z.record(z.string(), z.any()).optional(),
          parallel: z.array(z.record(z.string(), z.any())).optional().describe('Run these read/plan sub-steps concurrently in Promise.all'),
          lookahead: z.array(z.record(z.string(), z.any())).optional().describe('Run these read/plan steps concurrently WHILE this physical step executes'),
          onError: z.enum(['stop', 'continue', 'retry', 'pause']).optional(),
          retries: z.number().int().min(0).max(5).optional(),
          when: z.union([
            z.string(),
            z.object({
              path: z.string(),
              equals: z.any().optional(),
              notEquals: z.any().optional(),
              exists: z.boolean().optional(),
              gt: z.number().optional(),
              gte: z.number().optional(),
              lt: z.number().optional(),
              lte: z.number().optional(),
            }),
          ]).optional(),
        }),
      ).min(1).max(50),
      background: z.boolean().optional().describe('Enqueue onto background ActionQueue and return immediately with jobId'),
      waitMs: z.number().int().min(0).max(1800000).optional().describe('Run asynchronously via ActionQueue and wait up to waitMs before returning running status'),
      dryRun: z.boolean().optional().describe('Validate and preview steps without executing'),
      stopOnDanger: z.boolean().optional().describe('Abort/pause sequence if player health drops to <= dangerHealth (default true)'),
      dangerHealth: z.number().min(1).max(18).optional(),
    },
    annotations: ACTION,
  },
  {
    name: 'script', category: 'orchestration', label: '沙盒 JS 脚本',
    busy: true,
    title: 'Run custom async JavaScript against the unified mc SDK (sandboxed)',
    description:
      'Preserves full AI programmability across both protocol and real-client modes. Runs an async JavaScript body inside a restricted VM sandbox with a unified `mc` SDK (mc.state, mc.observe, mc.goto, mc.mine, mc.follow, mc.stop, mc.navConfig, mc.navAction, mc.craft, mc.container, mc.inventory, mc.smelt, mc.world, mc.waypoint, mc.sequence, mc.interact, mc.look, mc.move, mc.chat, mc.lua, mc.sleep, mc.log, mc.call) and `args` (params). Cancel anytime with mc_stop. Returns { ok, result, logs, callsCount, trace, elapsedMs }.',
    inputSchema: {
      code: z.string().min(1).max(32768).describe('Async JS body, e.g. "const plan = await mc.craft({ item: \'golden_apple\' }); return plan.recommendedOption;"'),
      params: z.record(z.string(), z.any()).optional().describe('Optional JSON parameters passed as `args` inside the script'),
      timeoutMs: z.number().int().min(1000).max(300000).optional().describe('Hard execution timeout (default 60000ms)'),
      maxCalls: z.number().int().min(1).max(500).optional().describe('Max mc tool calls allowed in this script (default 100)'),
    },
    annotations: ACTION,
  },
  {
    name: 'custom_tool', category: 'orchestration', label: '自定义工具管理与运行',
    legacyActions: [
      'inspect', 'save', 'create', 'unregister', 'remove', 'dry_run',
      'execute',
    ],
    title: 'Persistent custom tool registry & runner',
    description:
      'Manage and execute reusable persistent custom tools (sandboxed JS `script` or parameterized `$params.*` `sequence` pipelines) stored in `<stateDir>/custom-tools.json`. Actions: list, get, register, update, enable, disable, delete, validate (syntax check / sequence dry-run), run, export, import.',
    inputSchema: {
      action: z.enum(['list', 'get', 'register', 'update', 'enable', 'disable', 'delete', 'validate', 'run', 'export', 'import']).optional(),
      name: z.string().optional().describe('Custom tool name (matches /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)'),
      names: z.array(z.string()).optional().describe('For export: optional subset of tool names'),
      title: z.string().optional(),
      description: z.string().optional(),
      kind: z.enum(['script', 'sequence']).optional(),
      enabled: z.boolean().optional(),
      code: z.string().optional().describe('For kind=script: async JS body with mc.* SDK and args'),
      steps: z.array(z.record(z.string(), z.any())).optional().describe('For kind=sequence: 1..50 pipeline steps (supports $params.*, $steps.*, $prev.*)'),
      defaultArgs: z.record(z.string(), z.any()).optional().describe('Default runtime arguments merged before execution'),
      paramsSchema: z.record(z.string(), z.any()).optional().describe('Declarative parameter schema: { key: { type, required, default, description, enum, min, max } }'),
      params: z.record(z.string(), z.any()).optional().describe('For run/validate: runtime parameters passed to the tool'),
      patch: z.record(z.string(), z.any()).optional().describe('For update: partial fields to merge into an existing custom tool'),
      tags: z.array(z.string()).optional(),
      tag: z.string().optional().describe('For list: filter by tag'),
      search: z.string().optional().describe('For list: substring filter across name/title/description/tags'),
      timeoutMs: z.number().int().min(1000).max(300000).optional(),
      maxCalls: z.number().int().min(1).max(500).optional(),
      allowDisabled: z.boolean().optional(),
      overwrite: z.boolean().optional().describe('For import: overwrite existing tools with the same name (default true)'),
      tools: z.array(z.record(z.string(), z.any())).optional().describe('For import: array of custom tool definitions'),
      payload: z.record(z.string(), z.any()).optional().describe('For import: exported JSON pack { tools: [...] }'),
    },
    annotations: ACTION,
  },
  {
    name: 'raw', category: 'controls', label: '底层后端透传',
    busy: true,
    mcpName: 'mc_backend_raw',
    backendMethod: 'rawTool', capability: 'rawGameCommand',
    title: 'Raw backend tool passthrough (headlessmc-mcp)',
    description:
      'Calls a headlessmc-mcp tool directly on the running bridge (get_state, get_screen, click, set_text, press_key, chat, connect, disconnect, wait_for, game_command, instance_log, list_instances, hmc, ...). For advanced diagnostics and HeadlessMC management. headlessmc only.',
    inputSchema: {
      tool: z.string().min(1),
      args: z.record(z.string(), z.any()).optional(),
    },
    annotations: ACTION,
  },
];
