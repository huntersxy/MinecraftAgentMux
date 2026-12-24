import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { HeadlessMcBackend } from '../../src/legacy/backends/headlessmc.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { AgentSkills } from '../../src/legacy/core/skills/shortcuts.js';
import { BUILTIN_TOOLS } from '../../src/legacy/core/tool-monitor.js';
import { registerTools } from '../../src/legacy/mcp/tools.js';
import { TOOL_DEFINITIONS, findTool, validateToolArgs } from '../../src/legacy/tools/registry.js';

const logger = { info() {}, error() {} };

function catalogue(toolsets) {
  const entries = new Map();
  registerTools({ registerTool(name, meta) {
    assert.ok(!entries.has(name), name);
    entries.set(name, meta);
  } }, { config: { toolsets }, logger });
  return entries;
}

test('MCP, telemetry, skill methods and backend capabilities agree for the whole catalogue', () => {
  const tools = catalogue('all');
  assert.equal(tools.size, 47);
  assert.deepEqual(new Set(BUILTIN_TOOLS.map((t) => t.mcpName)), new Set(tools.keys()));
  assert.equal(BUILTIN_TOOLS.find((t) => t.name === 'companion').category, 'assistant');
  const backends = [
    [MineflayerBackend.prototype, MineflayerBackend.prototype.capabilities()],
    [HeadlessMcBackend.prototype, HeadlessMcBackend.prototype.capabilities.call({
      _bridgeCapable: () => true, _baritoneCapable: () => false,
    })],
  ];
  for (const tool of TOOL_DEFINITIONS) {
    assert.equal(findTool(tool.name), tool);
    assert.equal(findTool(tool.mcpName), tool);
    assert.equal(tools.get(tool.mcpName).inputSchema, tool.inputSchema);
    if (tool.skillMethod) assert.equal(typeof AgentSkills.prototype[tool.skillMethod], 'function', tool.name);
    if (!tool.backendMethod) continue;
    for (const [proto, capabilities] of backends) {
      assert.equal(typeof capabilities[tool.capability], 'boolean', tool.name);
      if (capabilities[tool.capability]) assert.equal(typeof proto[tool.backendMethod], 'function', tool.name);
    }
  }
});

test('readonly works alone, alongside all and as a filter on a union of profiles', () => {
  const readOnly = (profile) => [...catalogue(profile)].filter(([, m]) => m.annotations.readOnlyHint).map(([n]) => n);
  const allRead = readOnly('all');
  assert.ok(allRead.includes('mc_status') && !allRead.includes('mc_connect'));
  for (const profile of ['readonly', 'all,readonly', ' READONLY , all ']) {
    assert.deepEqual([...catalogue(profile).keys()], allRead);
  }
  assert.deepEqual([...catalogue('assistant,build,readonly').keys()], readOnly('assistant,build'));
  assert.deepEqual([...catalogue('unknown,readonly').keys()], []);
});

test('public validation checks nested paths and preserves existing shortcuts and extension fields', () => {
  for (const [tool, args, path] of [
    ['mc_mine', { from: { x: 1, y: '2', z: 3 } }, ['from', 'y']],
    ['goto', { waitMs: -1 }, ['waitMs']],
    ['mc_craft', {}, ['item']],
    ['raw', {}, ['tool']],
    ['mc_backend_raw', { tool: '' }, ['tool']],
    ['mc_get_state', [], []],
    ['idle', { action: 'typo' }, ['action']],
    ['queue', { action: 'typo' }, ['action']],
  ]) {
    assert.throws(() => validateToolArgs(tool, args), (err) => {
      assert.equal(err.code, 'INVALID_ARGS');
      assert.deepEqual(err.details.issues[0].path, path);
      return true;
    });
  }
  for (const [tool, args] of [
    ['mine', { from: { x: 1, y: 2, z: 3, extra: true }, waitMs: 0, modField: 'a' }],
    ['mc_assist', { domain: 'OBSERVE' }], ['mc_companion', { action: 'config' }],
    ['memory', { action: 'experience_list' }], ['custom:my_macro', { steps: 'custom format' }],
    ['nav_action', { mode: 'goto' }], ['get_state', {}], ['backend_raw', { tool: 'get_state' }],
  ]) {
    assert.equal(validateToolArgs(tool, args), args);
  }
  for (const name of ['inventory', 'queue', 'events', 'smelt', 'container', 'waypoint']) {
    assert.deepEqual(validateToolArgs(name, {}), {});
    assert.equal(findTool(name).inputSchema.action.isOptional(), false);
  }
});

test('dispatch resolves aliases and releases idle control even on capability refusal or skill failure', async () => {
  const events = [];
  const agent = Object.assign(Object.create(McAgent.prototype), {
    tools: { track: (name, _args, run) => { events.push(name); return run(); } },
    backend: { name: 'stub', capabilities: () => ({ rawGameCommand: false }), state: () => ({ health: 20 }) },
    skills: { inventory: ({ action }) => {
      if (action === 'eat') throw new Error('empty');
      return { ok: true };
    } },
    _isInIdleScript: () => false,
    idle: { beginBusy: () => events.push('busy'), endBusy: () => events.push('free') },
  });
  assert.equal((await agent.dispatch('mc_get_state')).health, 20);
  await agent.dispatch('mc_inventory', { action: 'summary' });
  await assert.rejects(agent.dispatch('inventory', { action: 'eat' }), /empty/);
  await assert.rejects(agent.dispatch('mc_backend_raw', { tool: 'get_state' }), { code: 'UNSUPPORTED_BY_MODE' });
  await assert.rejects(agent.dispatch('constructor'), { code: 'INVALID_ARGS' });
  assert.deepEqual(events, ['state', 'inventory', 'inventory', 'busy', 'free', 'raw', 'busy', 'free']);
});

test('MCP SDK validates before dispatch and retains images and navigation errors with pending directives', async (t) => {
  const server = new McpServer({ name: 'fixture', version: '1' });
  const client = new Client({ name: 'client', version: '1' });
  const calls = [];
  registerTools(server, {
    config: { toolsets: 'all' }, logger,
    companion: { pendingDirectivesSummary: () => ({ count: 1 }) },
    dispatch(name) {
      calls.push(name);
      return name === 'screenshot' ? { base64: 'YWJj', width: 3 } : { ok: false, taskId: 'n1', state: 'failed' };
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  const invalid = await client.callTool({ name: 'mc_goto', arguments: { waitMs: -1 } });
  assert.equal(invalid.isError, true);
  assert.deepEqual(calls, []);
  const image = await client.callTool({ name: 'mc_screenshot', arguments: {} });
  assert.deepEqual(image.structuredContent, { width: 3, _pendingDirectives: { count: 1 } });
  assert.deepEqual(JSON.parse(image.content[0].text), image.structuredContent);
  assert.equal(image.content[1].data, 'YWJj');
  const failure = await client.callTool({ name: 'mc_goto', arguments: { waitMs: 0 } });
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.structuredContent, { ok: false, taskId: 'n1', state: 'failed' });
  assert.deepEqual(calls, ['screenshot', 'goto']);
});

test('DSH worker policy contains the new MCP worker profile and only new-surface tools', async () => {
  const { WORKER_MCP_TOOLS, WORKER_ALLOWED_MCP_TOOLS } = await import('../../integrations/dsh-companion-plugin/lib/worker-tools.js');
  const { ALL_TOOL_DEFINITIONS } = await import('../../src/tools/definitions/index.ts');
  const registered = new Set(ALL_TOOL_DEFINITIONS.map((definition) => definition.mcpName));
  assert.ok(WORKER_MCP_TOOLS.length > 0);
  for (const name of WORKER_ALLOWED_MCP_TOOLS) assert.ok(registered.has(name), name);
  for (const name of ['mc_chat', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_assist']) {
    assert.ok(!WORKER_ALLOWED_MCP_TOOLS.includes(name), name);
  }
});
