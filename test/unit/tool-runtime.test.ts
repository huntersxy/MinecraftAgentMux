import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import { ToolRegistry, defineTool } from '../../src/tools/core/registry.ts';
import {
  ToolRuntime,
  createToolRuntime,
  normalizeToolOutput,
} from '../../src/tools/core/runtime.ts';
import type {
  ToolCapabilityResolver,
  ToolExecutionGate,
  ToolGateAcquireParams,
  ToolSafetyCheckParams,
  ToolSafetyGate,
  ToolTelemetryEvent,
  ToolValidationIssue,
} from '../../src/tools/core/runtime.ts';
import type {
  AnyToolDefinition,
  DefinedToolDefinition,
  ToolAnnotations,
  ToolAudience,
  ToolCallContext,
  ToolCallResult,
  ToolRequirements,
} from '../../src/tools/core/types.ts';
import {
  ADVANCED_TOOLS,
  ALL_TOOL_DEFINITIONS,
  BASE_TOOLS,
  chatTool,
  getAudienceToolNames,
  getToolProfile,
  isToolAllowedForAudience,
} from '../../src/tools/definitions/index.ts';

const READ_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function makeSimpleTool(name: string, aliases?: readonly string[]): DefinedToolDefinition<{ value: string }> {
  return defineTool({
    name,
    ...(aliases !== undefined ? { aliases } : {}),
    category: 'base',
    title: `Tool ${name}`,
    description: `Test tool ${name}`,
    inputSchema: z.object({ value: z.string().default('ok') }),
    annotations: READ_ANNOTATIONS,
    requirements: { scope: 'session' },
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
  });
}

function makeEchoTool(): DefinedToolDefinition<{ text: string; mode: 'plain' | 'loud' }> {
  return defineTool({
    name: 'echo',
    category: 'base',
    title: 'Echo',
    description: 'Echo text for tool-runtime tests',
    inputSchema: z.object({
      text: z.string().min(1),
      mode: z.enum(['plain', 'loud']).default('plain'),
    }),
    annotations: READ_ANNOTATIONS,
    execution: { mode: 'read' },
    audiences: ['chat', 'worker', 'plugin', 'admin'],
  });
}

function createContext(audience: ToolAudience = 'worker', traceId = 'trace-test'): ToolCallContext {
  return { traceId, caller: { id: 'tester', audience } };
}

async function expectAgentError(promise: Promise<unknown>, expectedCode: string): Promise<AgentError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof AgentError, 'expected the call to reject with an AgentError');
  assert.equal(caught.code, expectedCode);
  return caught;
}

function expectThrows(fn: () => unknown): AgentError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof AgentError, 'expected the call to throw an AgentError');
    return err;
  }
  assert.fail('expected the call to throw');
}

function throwUnknown(value: unknown): never {
  throw value;
}

function readDetails(error: AgentError): Readonly<Record<string, unknown>> {
  assert.ok(typeof error.details === 'object' && error.details !== null, 'expected structured error details');
  return error.details as Readonly<Record<string, unknown>>;
}

function readIssues(error: AgentError): readonly ToolValidationIssue[] {
  const issues = readDetails(error)['issues'];
  assert.ok(Array.isArray(issues), 'expected details.issues to be an array');
  return issues as readonly ToolValidationIssue[];
}

function findDefinition(name: string): AnyToolDefinition {
  const definition = ALL_TOOL_DEFINITIONS.find((tool) => tool.name === name);
  assert.ok(definition, `missing definition ${name}`);
  return definition;
}

function schemaAccepts(name: string, input: unknown): boolean {
  return findDefinition(name).inputSchema.safeParse(input).success;
}

void test('registry: registers definitions, normalizes names and resolves aliases', () => {
  const registry = new ToolRegistry();
  const echo = makeEchoTool();
  assert.equal(echo.name, 'echo');
  assert.equal(echo.mcpName, 'mc_echo');
  registry.register(echo);
  assert.equal(registry.size, 1);
  assert.equal(registry.has('echo'), true);
  assert.equal(registry.has('mc_echo'), true);
  assert.equal(registry.get('mc_echo'), registry.get('echo'));
  assert.equal(registry.get('mc_echo')?.mcpName, 'mc_echo');

  const prefixed = makeSimpleTool('mc_ping');
  assert.equal(prefixed.name, 'ping');
  assert.equal(prefixed.mcpName, 'mc_ping');
  const aliased = makeSimpleTool('peek', ['mc_gaze', 'look_now']);
  registry.register(prefixed);
  registry.register(aliased);

  assert.equal(registry.size, 3);
  assert.equal(registry.get('ping')?.mcpName, 'mc_ping');
  assert.equal(registry.get('mc_ping')?.name, 'ping');
  assert.equal(registry.get('peek')?.name, 'peek');
  assert.equal(registry.get('mc_gaze')?.name, 'peek');
  assert.equal(registry.get('gaze')?.name, 'peek');
  assert.equal(registry.get('look_now')?.name, 'peek');
  assert.equal(registry.get('mc_look_now')?.name, 'peek');
  assert.deepEqual(registry.get('peek')?.aliases, ['gaze', 'look_now']);
  assert.equal(registry.get('missing'), undefined);
  assert.equal(registry.has('mc_missing'), false);
});

void test('registry: rejects duplicate names, mcp names and aliases without partial registration', () => {
  const registry = new ToolRegistry();
  registry.register(makeSimpleTool('alpha'));
  const isDuplicate = (err: unknown): boolean => err instanceof AgentError
    && err.code === 'DUPLICATE_TOOL' && err.message.includes('Duplicate tool name or alias');

  assert.throws(() => registry.register(makeSimpleTool('alpha')), isDuplicate);
  assert.throws(() => registry.register(makeSimpleTool('mc_alpha')), isDuplicate);
  assert.throws(() => registry.register(makeSimpleTool('beta', ['alpha'])), isDuplicate);
  assert.throws(() => registry.register(makeSimpleTool('beta', ['mc_alpha'])), isDuplicate);

  const conflictingMcpName = defineTool({
    name: 'gamma',
    mcpName: 'mc_alpha',
    category: 'base',
    title: 'Gamma',
    description: 'Conflicting MCP name tool',
    inputSchema: z.object({}),
    annotations: READ_ANNOTATIONS,
    execution: { mode: 'read' },
    audiences: ['admin'],
  });
  assert.throws(() => registry.register(conflictingMcpName), isDuplicate);
  assert.equal(registry.size, 1);
  assert.equal(registry.has('beta'), false);
  assert.equal(registry.has('gamma'), false);

  const isInvalidName = (err: unknown): boolean => err instanceof AgentError && err.code === 'INVALID_TOOL_NAME';
  assert.throws(() => makeSimpleTool('Bad-Name'), isInvalidName);
  assert.throws(() => makeSimpleTool('mc_'), isInvalidName);
});

void test('binding: unbound tools fail clearly, duplicate binds throw, replace rebinds, definition binds stay typed', async () => {
  const registry = new ToolRegistry();
  const echo = makeEchoTool();
  registry.register(echo);
  const runtime = createToolRuntime({ registry });
  const ctx = createContext();

  const unbound = await expectAgentError(runtime.invoke('echo', { text: 'hi' }, ctx), 'TOOL_NOT_BOUND');
  assert.match(unbound.message, /mc_echo/);

  registry.bind(echo, (args) => ({ echo: args.text, mode: args.mode }));
  assert.equal(registry.isBound('mc_echo'), true);
  const result = await runtime.invoke('mc_echo', { text: 'hi', unknownKey: 123 }, ctx);
  assert.deepEqual(result.structured, { echo: 'hi', mode: 'plain' });
  assert.equal(result.content[0]?.type, 'text');

  const duplicate = expectThrows(() => registry.bind('echo', () => ({ replaced: false })));
  assert.equal(duplicate.code, 'TOOL_ALREADY_BOUND');

  registry.bind('mc_echo', () => ({ replaced: true }), { replace: true });
  const replaced = await runtime.invoke('echo', { text: 'again' }, ctx);
  assert.deepEqual(replaced.structured, { replaced: true });

  const unknown = expectThrows(() => registry.bind('missing', () => ({})));
  assert.equal(unknown.code, 'UNKNOWN_TOOL');
});

void test('runtime: validates with Zod, strips unknown keys, applies defaults and reports tool name + paths', async () => {
  const registry = new ToolRegistry();
  const validated = defineTool({
    name: 'validated',
    category: 'base',
    title: 'Validated tool',
    description: 'Tool used to test validation errors',
    inputSchema: z.object({
      name: z.string().min(2),
      nested: z.object({ count: z.number().int().min(1) }),
      flag: z.boolean().default(false),
    }),
    annotations: READ_ANNOTATIONS,
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
  });
  registry.register(validated);
  let seenArgs: unknown;
  registry.bind(validated, (args) => {
    seenArgs = args;
    return { ok: true, name: args.name, count: args.nested.count, flag: args.flag };
  });
  const runtime = createToolRuntime({ registry });
  const ctx = createContext();

  const error = await expectAgentError(
    runtime.invoke('validated', { name: 'x', nested: { count: 0 }, flag: 'nope' }, ctx),
    CODES.INVALID_ARGS,
  );
  assert.match(error.message, /^mc_validated /);
  assert.match(error.message, /name/);
  assert.equal(readDetails(error)['tool'], 'mc_validated');
  const issues = readIssues(error);
  assert.ok(issues.length >= 3);
  assert.ok(issues.some((issue) => issue.path.length === 1 && issue.path[0] === 'name'));
  assert.ok(issues.some((issue) => issue.path.join('.') === 'nested.count'));
  assert.ok(issues.some((issue) => issue.path.join('.') === 'flag'));
  assert.equal(seenArgs, undefined);

  const ok = await runtime.invoke('validated', {
    name: 'ab',
    nested: { count: 2 },
    extra: 'stripped',
  }, ctx);
  assert.deepEqual(seenArgs, { name: 'ab', nested: { count: 2 }, flag: false });
  assert.deepEqual(ok.structured, { ok: true, name: 'ab', count: 2, flag: false });
  const firstBlock = ok.content[0];
  if (firstBlock?.type !== 'text') {
    assert.fail('expected a text content block');
  }
  assert.deepEqual(JSON.parse(firstBlock.text) as unknown, ok.structured);

  const noArgs = defineTool({
    name: 'no_args',
    category: 'base',
    title: 'No args',
    description: 'Tool without arguments',
    inputSchema: z.object({}),
    annotations: READ_ANNOTATIONS,
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
  });
  registry.register(noArgs);
  registry.bind(noArgs, () => ({ ready: true }));
  const noArgsResult = await runtime.invoke('mc_no_args', undefined, ctx);
  assert.deepEqual(noArgsResult.structured, { ready: true });
});

void test('capability pre-check: missing capabilities block before gate/handler; resolved capabilities allow execution', async () => {
  const registry = new ToolRegistry();
  const requirements: ToolRequirements = {
    backendCapabilities: ['move'],
    adapterCapabilities: ['player.snapshot'],
    scope: 'in-world',
  };
  const probe = defineTool({
    name: 'capability_probe',
    category: 'base',
    title: 'Capability probe',
    description: 'Tool used to test capability requirements',
    inputSchema: z.object({ target: z.string() }),
    annotations: READ_ANNOTATIONS,
    requirements,
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
  });
  registry.register(probe);
  let handlerCalls = 0;
  registry.bind(probe, () => {
    handlerCalls += 1;
    return { ok: true };
  });
  let gateAcquires = 0;
  const gate: ToolExecutionGate = {
    acquire() {
      gateAcquires += 1;
      return () => undefined;
    },
  };
  let checked: ToolRequirements | undefined;
  const capabilities: ToolCapabilityResolver = {
    check(reqs) {
      checked = reqs;
      return { ok: false, missing: ['move', 'player.snapshot'] };
    },
  };
  const runtime = createToolRuntime({ registry, capabilities, gate });
  const ctx = createContext();

  const error = await expectAgentError(runtime.invoke('mc_capability_probe', { target: 'x' }, ctx), 'CAPABILITY_UNAVAILABLE');
  assert.deepEqual(readDetails(error)['missing'], ['move', 'player.snapshot']);
  assert.deepEqual(checked, requirements);
  assert.equal(handlerCalls, 0);
  assert.equal(gateAcquires, 0);

  const allowingCapabilities: ToolCapabilityResolver = {
    check: () => Promise.resolve({ ok: true, missing: [] }),
  };
  const allowedRuntime = createToolRuntime({ registry, capabilities: allowingCapabilities, gate });
  const result = await allowedRuntime.invoke('mc_capability_probe', { target: 'x' }, ctx);
  assert.deepEqual(result.structured, { ok: true });
  assert.equal(handlerCalls, 1);
  assert.equal(gateAcquires, 1);

  const failingCapabilities: ToolCapabilityResolver = {
    check: () => {
      throw new Error('capability probe failed');
    },
  };
  const failingRuntime = createToolRuntime({ registry, capabilities: failingCapabilities, gate });
  const resolverError = await expectAgentError(failingRuntime.invoke('mc_capability_probe', { target: 'x' }, ctx), CODES.INTERNAL_ERROR);
  assert.match(resolverError.message, /capability probe failed/);
  assert.equal(handlerCalls, 1);
});

void test('audience policy: Chat profile has no world writers and Worker is forbidden from calling chat', async () => {
  const registry = new ToolRegistry();
  for (const definition of ALL_TOOL_DEFINITIONS) registry.register(definition);
  let chatCalls = 0;
  registry.bind(chatTool, (args) => {
    chatCalls += 1;
    return { sent: args.message ?? '', audience: 'chat' };
  });
  const runtime = createToolRuntime({ registry });

  const chatProfile = getToolProfile('chat');
  assert.deepEqual(chatProfile.names, ['status', 'chat', 'wait', 'observe']);
  assert.deepEqual(chatProfile.mcpNames, ['mc_status', 'mc_chat', 'mc_wait', 'mc_observe']);
  for (const forbidden of ['move', 'use', 'dig', 'attack', 'click', 'look', 'inventory', 'connect', 'disconnect', 'stop', 'goto', 'craft']) {
    assert.equal(chatProfile.names.includes(forbidden), false);
  }
  assert.equal(chatProfile.tools.every((tool) => tool.audiences.includes('chat')), true);

  const workerProfile = getToolProfile('worker');
  assert.equal(workerProfile.names.includes('chat'), false);
  assert.equal(workerProfile.names.includes('connect'), false);
  assert.equal(workerProfile.names.includes('disconnect'), false);
  assert.equal(workerProfile.mcpNames.includes('mc_chat'), false);
  assert.equal(workerProfile.names.length, 18);
  assert.deepEqual(workerProfile.mcpNames, workerProfile.tools.map((tool) => tool.mcpName));

  const pluginProfile = getToolProfile('plugin');
  assert.deepEqual(pluginProfile.names, ['status', 'wait', 'screen', 'observe']);
  assert.equal(pluginProfile.tools.every((tool) => tool.annotations.readOnlyHint), true);
  assert.equal(getAudienceToolNames('admin').length, 21);
  assert.deepEqual(getAudienceToolNames('chat'), chatProfile.names);
  assert.equal(isToolAllowedForAudience(chatTool, 'chat'), true);
  assert.equal(isToolAllowedForAudience(chatTool, 'worker'), false);
  assert.equal(isToolAllowedForAudience(findDefinition('connect'), 'chat'), false);
  assert.equal(isToolAllowedForAudience(findDefinition('move'), 'worker'), true);

  const blocked = await expectAgentError(
    runtime.invoke('mc_chat', { message: 'hello' }, createContext('worker')),
    'AUDIENCE_FORBIDDEN',
  );
  assert.equal(readDetails(blocked)['audience'], 'worker');
  assert.equal(chatCalls, 0);

  const allowed = await runtime.invoke('mc_chat', { message: 'hello' }, createContext('chat'));
  assert.deepEqual(allowed.structured, { sent: 'hello', audience: 'chat' });
  assert.equal(chatCalls, 1);

  // connect/disconnect are outside the default Chat profile but remain permitted by audience metadata.
  const connectForWorker = await expectAgentError(
    runtime.invoke('mc_connect', {}, createContext('worker')),
    'AUDIENCE_FORBIDDEN',
  );
  assert.equal(readDetails(connectForWorker)['tool'], 'mc_connect');
});

void test('execution gate: acquires before the handler, releases in finally on success/failure/safety rejection, and propagates acquire rejection', async () => {
  const events: string[] = [];
  const acquired: ToolGateAcquireParams[] = [];
  let releaseCalls = 0;
  const gate: ToolExecutionGate = {
    acquire(params) {
      events.push('acquire');
      acquired.push(params);
      return () => {
        events.push('release');
        releaseCalls += 1;
      };
    },
  };
  const registry = new ToolRegistry();
  const gated = makeSimpleTool('gated');
  registry.register(gated);
  registry.bind(gated, (args) => {
    events.push('handler');
    return { value: args.value };
  });
  const runtime = new ToolRuntime({ registry, gate });
  const ctx = createContext();
  const result = await runtime.invoke('mc_gated', {}, ctx);

  assert.deepEqual(events, ['acquire', 'handler', 'release']);
  assert.equal(releaseCalls, 1);
  assert.deepEqual(result.structured, { value: 'ok' });
  const firstAcquire = acquired[0];
  assert.ok(firstAcquire);
  assert.equal(firstAcquire.name, 'mc_gated');
  assert.equal(firstAcquire.mode, 'read');
  assert.equal(firstAcquire.preemptible, true);
  assert.equal(firstAcquire.preemptsIdle, false);
  assert.equal(firstAcquire.priority, 0);
  assert.equal(firstAcquire.context.traceId, 'trace-test');
  assert.equal(firstAcquire.definition.mcpName, 'mc_gated');

  // Handler throws: release still happens, error still propagates.
  const failing = makeSimpleTool('gated_fail');
  registry.register(failing);
  registry.bind(failing, () => {
    events.push('handler');
    throw new Error('handler exploded');
  });
  events.length = 0;
  const handlerError = await expectAgentError(runtime.invoke('mc_gated_fail', {}, ctx), CODES.INTERNAL_ERROR);
  assert.match(handlerError.message, /handler exploded/);
  assert.deepEqual(events, ['acquire', 'handler', 'release']);
  assert.equal(releaseCalls, 2);

  // Safety rejects while the gate is held: handler is skipped, release still happens.
  events.length = 0;
  const rejectingSafety: ToolSafetyGate = {
    check: () => {
      events.push('safety');
      return { ok: false, code: 'LOW_HEALTH', reason: 'health too low' };
    },
  };
  const safetyRuntime = createToolRuntime({ registry, gate, safety: rejectingSafety });
  const safetyError = await expectAgentError(safetyRuntime.invoke('mc_gated', {}, ctx), 'LOW_HEALTH');
  assert.match(safetyError.message, /health too low/);
  assert.deepEqual(events, ['acquire', 'safety', 'release']);
  assert.equal(releaseCalls, 3);

  // Gate acquisition rejects: no handler, no release, structured error preserved.
  let handlerRuns = 0;
  const raw = makeSimpleTool('gated_rejected');
  registry.register(raw);
  registry.bind(raw, () => {
    handlerRuns += 1;
    return { value: 'never' };
  });
  const busy = new AgentError('TOOL_BUSY', 'another exclusive action is running');
  const rejectingGate: ToolExecutionGate = {
    acquire: () => Promise.reject(busy),
  };
  const busyRuntime = createToolRuntime({ registry, gate: rejectingGate });
  const caught = await expectAgentError(busyRuntime.invoke('mc_gated_rejected', {}, ctx), 'TOOL_BUSY');
  assert.equal(caught, busy);
  assert.equal(handlerRuns, 0);
  assert.equal(releaseCalls, 3);

  // A failing release after a successful handler surfaces as an AgentError; a primary handler error is preserved.
  const badReleaseGate: ToolExecutionGate = {
    acquire: () => () => {
      throw new Error('release exploded');
    },
  };
  const releaseRuntime = createToolRuntime({ registry, gate: badReleaseGate });
  const releaseError = await expectAgentError(releaseRuntime.invoke('mc_gated', {}, ctx), CODES.INTERNAL_ERROR);
  assert.match(releaseError.message, /release exploded/);
  const primary = await expectAgentError(releaseRuntime.invoke('mc_gated_fail', {}, ctx), CODES.INTERNAL_ERROR);
  assert.match(primary.message, /handler exploded/);
});

void test('safety gate: sees definition/normalized args/context, allows undefined or ok, rejects structurally before handler', async () => {
  const registry = new ToolRegistry();
  const tool = makeSimpleTool('safety_probe');
  registry.register(tool);
  let handlerCalls = 0;
  registry.bind(tool, (args) => {
    handlerCalls += 1;
    return { value: args.value };
  });
  const seen: ToolSafetyCheckParams[] = [];
  let decision: { readonly ok: false; readonly code?: string; readonly reason?: string } | { readonly ok: true } | undefined;
  const safety: ToolSafetyGate = {
    check(params) {
      seen.push(params);
      return Promise.resolve(decision);
    },
  };
  const runtime = createToolRuntime({ registry, safety });
  const ctx = createContext();

  decision = undefined;
  const allowedByVoid = await runtime.invoke('mc_safety_probe', { value: 'custom' }, ctx);
  assert.deepEqual(allowedByVoid.structured, { value: 'custom' });
  assert.equal(handlerCalls, 1);
  const firstSeen = seen[0];
  assert.ok(firstSeen);
  assert.equal(firstSeen.definition.mcpName, 'mc_safety_probe');
  assert.deepEqual(firstSeen.args, { value: 'custom' });
  assert.equal(firstSeen.ctx.traceId, 'trace-test');

  decision = { ok: true };
  await runtime.invoke('mc_safety_probe', {}, ctx);
  assert.equal(handlerCalls, 2);

  decision = { ok: false, code: 'PROTECTED_AREA', reason: 'target block is protected' };
  const rejected = await expectAgentError(runtime.invoke('mc_safety_probe', {}, ctx), 'PROTECTED_AREA');
  assert.match(rejected.message, /target block is protected/);
  assert.equal(readDetails(rejected)['reason'], 'target block is protected');
  assert.equal(readDetails(rejected)['code'], 'PROTECTED_AREA');
  assert.equal(handlerCalls, 2);

  decision = { ok: false };
  const defaultRejection = await expectAgentError(runtime.invoke('mc_safety_probe', {}, ctx), 'SAFETY_BLOCKED');
  assert.match(defaultRejection.message, /blocked by safety policy/);
  assert.equal(handlerCalls, 2);

  const throwingSafety: ToolSafetyGate = {
    check: () => {
      throw new Error('safety backend failed');
    },
  };
  const throwingRuntime = createToolRuntime({ registry, safety: throwingSafety });
  await expectAgentError(throwingRuntime.invoke('mc_safety_probe', {}, ctx), CODES.INTERNAL_ERROR);
  assert.equal(handlerCalls, 2);
});

void test('error normalization: preserves AgentError identity, keeps original codes, wraps unknown throws, catches bad output', async () => {
  const registry = new ToolRegistry();
  const safe = makeSimpleTool('safe');
  registry.register(safe);

  const original = new AgentError('HANDLER_CODE', 'handler rejected', { hint: 'retry' });
  registry.bind(safe, () => {
    throw original;
  });
  const runtime = createToolRuntime({ registry });
  const preserved = await expectAgentError(runtime.invoke('safe', {}, createContext()), 'HANDLER_CODE');
  assert.equal(preserved, original);

  registry.bind(safe, () => {
    throw new Error('unexpected boom');
  }, { replace: true });
  const wrapped = await expectAgentError(runtime.invoke('safe', {}, createContext()), CODES.INTERNAL_ERROR);
  assert.equal(wrapped.message, 'unexpected boom');
  assert.equal(readDetails(wrapped)['tool'], 'mc_safe');

  registry.bind(safe, () => {
    const custom: { code: string; message: string } = { code: 'E_ORIGINAL', message: 'custom object failure' };
    throwUnknown(custom);
  }, { replace: true });
  const originalCode = await expectAgentError(runtime.invoke('safe', {}, createContext()), 'E_ORIGINAL');
  assert.equal(originalCode.message, 'custom object failure');
  assert.equal(readDetails(originalCode)['causeCode'], 'E_ORIGINAL');

  registry.bind(safe, () => {
    throwUnknown('plain string failure');
  }, { replace: true });
  const plain = await expectAgentError(runtime.invoke('safe', {}, createContext()), CODES.INTERNAL_ERROR);
  assert.equal(plain.message, 'plain string failure');

  registry.bind(safe, () => ({ big: 1n }), { replace: true });
  const unserializable = await expectAgentError(runtime.invoke('safe', {}, createContext()), CODES.INTERNAL_ERROR);
  assert.match(unserializable.message, /non-serializable/);

  const circular: Record<string, unknown> = {};
  circular['self'] = circular;
  registry.bind(safe, () => circular, { replace: true });
  await expectAgentError(runtime.invoke('safe', {}, createContext()), CODES.INTERNAL_ERROR);

  const strict = defineTool({
    name: 'strict_output',
    category: 'base',
    title: 'Strict output',
    description: 'Tool used to test output schema validation',
    inputSchema: z.object({}),
    outputSchema: z.object({ count: z.number().int() }),
    annotations: READ_ANNOTATIONS,
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
  });
  registry.register(strict);
  registry.bind('strict_output', () => ({ count: 'bad' }));
  const mismatch = await expectAgentError(runtime.invoke('mc_strict_output', {}, createContext()), CODES.INTERNAL_ERROR);
  assert.match(mismatch.message, /outputSchema/);
  assert.equal(readIssues(mismatch)[0]?.path.join('.'), 'count');

  registry.bind('strict_output', () => ({ count: 3 }), { replace: true });
  const valid = await runtime.invoke('mc_strict_output', {}, createContext());
  assert.deepEqual(valid.structured, { count: 3 });

  // Explicit ToolCallResult bypasses the plain-output schema and keeps content blocks intact.
  registry.bind('strict_output', () => ({
    content: [{ type: 'image', data: PNG_BASE64, mimeType: 'image/png' }],
    structured: { unvalidated: true },
  }), { replace: true });
  const bypass = await runtime.invoke('mc_strict_output', {}, createContext());
  assert.equal(bypass.content[0]?.type, 'image');
  assert.deepEqual(bypass.structured, { unvalidated: true });
});

void test('output normalization: plain values become JSON text + structured; explicit multi-content results keep images intact', async () => {
  assert.deepEqual(normalizeToolOutput({ a: 1, ok: true }, 'mc_x'), {
    content: [{ type: 'text', text: '{"a":1,"ok":true}' }],
    structured: { a: 1, ok: true },
  });
  assert.deepEqual(normalizeToolOutput(undefined, 'mc_x'), {
    content: [{ type: 'text', text: 'null' }],
    structured: null,
  });
  assert.deepEqual(normalizeToolOutput('hello', 'mc_x'), {
    content: [{ type: 'text', text: '"hello"' }],
    structured: 'hello',
  });
  const lookalike = normalizeToolOutput({ content: 'not-content-blocks' }, 'mc_x');
  assert.deepEqual(lookalike.structured, { content: 'not-content-blocks' });
  assert.equal(lookalike.content[0]?.type, 'text');

  const registry = new ToolRegistry();
  const map = defineTool({
    name: 'map_probe',
    category: 'base',
    title: 'Map probe',
    description: 'Returns image and text content blocks',
    inputSchema: z.object({}),
    annotations: READ_ANNOTATIONS,
    execution: { mode: 'read' },
    audiences: ['worker', 'admin'],
  });
  registry.register(map);
  const explicit: ToolCallResult = {
    content: [
      { type: 'text', text: 'legend and hotspots' },
      { type: 'image', data: PNG_BASE64, mimeType: 'image/png' },
    ],
    structured: { legend: ['terrain'], transform: { scale: 2 } },
    isError: false,
  };
  registry.bind(map, () => explicit);
  const runtime = createToolRuntime({ registry });
  const result = await runtime.invoke('map_probe', {}, createContext());

  assert.deepEqual(result.content, explicit.content);
  assert.deepEqual(result.structured, explicit.structured);
  assert.equal(result.isError, false);
  const image = result.content[1];
  if (image?.type !== 'image') {
    assert.fail('expected an image content block');
  }
  assert.equal(image.data, PNG_BASE64);
  assert.equal(image.mimeType, 'image/png');
  assert.equal(result.content.some((block) => block.type === 'text' && block.text === JSON.stringify(explicit)), false);

  registry.bind(map, () => ({
    content: [{ type: 'text', text: 'soft failure' }],
    structured: { ok: false, reason: 'target missing' },
    isError: true,
  }), { replace: true });
  const softFailure = await runtime.invoke('map_probe', {}, createContext());
  assert.equal(softFailure.isError, true);
  assert.deepEqual(softFailure.structured, { ok: false, reason: 'target missing' });
  assert.deepEqual(softFailure.content, [{ type: 'text', text: 'soft failure' }]);
  assert.equal('isError' in normalizeToolOutput({ ok: true }, 'mc_x'), false);
});

void test('telemetry: emits start/finish/error with tool, duration, caller and trace; failures never break calls', async () => {
  const registry = new ToolRegistry();
  const echo = makeEchoTool();
  registry.register(echo);
  let echoCalls = 0;
  registry.bind(echo, (args) => {
    echoCalls += 1;
    return { text: args.text, mode: args.mode };
  });
  const broken = makeSimpleTool('broken');
  registry.register(broken);
  registry.bind(broken, () => {
    throw new Error('broken handler');
  });
  const events: ToolTelemetryEvent[] = [];
  const runtime = createToolRuntime({
    registry,
    telemetry: { onEvent: (event) => { events.push(event); } },
  });
  const ctx = createContext('worker', 'trace-123');

  const result = await runtime.invoke('mc_echo', { text: 'hello' }, ctx);
  assert.deepEqual(result.structured, { text: 'hello', mode: 'plain' });
  assert.deepEqual(events.map((event) => event.type), ['start', 'finish']);
  const [start, finish] = events;
  assert.ok(start);
  assert.ok(finish);
  assert.equal(start.tool, 'mc_echo');
  assert.equal(start.name, 'echo');
  assert.equal(start.durationMs, 0);
  assert.equal(start.caller?.id, 'tester');
  assert.equal(start.audience, 'worker');
  assert.equal(start.traceId, 'trace-123');
  assert.equal(finish.ok, true);
  assert.ok(finish.durationMs >= 0);
  assert.equal(typeof finish.timestamp, 'number');
  assert.equal('error' in finish, false);

  events.length = 0;
  await expectAgentError(runtime.invoke('mc_echo', { text: '' }, ctx), CODES.INVALID_ARGS);
  assert.deepEqual(events.map((event) => event.type), ['start', 'error']);
  const validationEvent = events[1];
  if (validationEvent?.error === undefined) {
    assert.fail('expected an error telemetry event');
  }
  assert.equal(validationEvent.ok, false);
  assert.equal(validationEvent.error.code, CODES.INVALID_ARGS);
  assert.ok(validationEvent.error.message.includes('mc_echo'));

  events.length = 0;
  await expectAgentError(runtime.invoke('broken', {}, ctx), CODES.INTERNAL_ERROR);
  assert.deepEqual(events.map((event) => event.type), ['start', 'error']);
  const handlerEvent = events[1];
  if (handlerEvent?.error === undefined) {
    assert.fail('expected an error telemetry event');
  }
  assert.equal(handlerEvent.tool, 'mc_broken');
  assert.equal(handlerEvent.error.code, CODES.INTERNAL_ERROR);
  assert.equal(handlerEvent.error.message, 'broken handler');

  events.length = 0;
  await expectAgentError(runtime.invoke('does_not_exist', {}, ctx), 'UNKNOWN_TOOL');
  assert.deepEqual(events.map((event) => event.type), ['error']);
  const unknownEvent = events[0];
  if (unknownEvent?.error === undefined) {
    assert.fail('expected an error telemetry event');
  }
  assert.equal(unknownEvent.tool, 'does_not_exist');
  assert.equal(unknownEvent.error.code, 'UNKNOWN_TOOL');

  // Handler-returned isError resolves normally and reports ok:false on finish.
  registry.bind(echo, () => ({
    content: [{ type: 'text', text: 'soft failure' }],
    structured: { ok: false },
    isError: true,
  }), { replace: true });
  events.length = 0;
  const soft = await runtime.invoke('mc_echo', { text: 'x' }, ctx);
  assert.equal(soft.isError, true);
  assert.deepEqual(events.map((event) => event.type), ['start', 'finish']);
  assert.equal(events[1]?.ok, false);

  // Synchronous throws and rejected promises from telemetry are swallowed.
  let resilientCalls = 0;
  const resilientRegistry = new ToolRegistry();
  const resilient = makeSimpleTool('resilient');
  resilientRegistry.register(resilient);
  resilientRegistry.bind(resilient, (args) => {
    resilientCalls += 1;
    return { value: args.value };
  });
  const throwingTelemetry = createToolRuntime({
    registry: resilientRegistry,
    telemetry: {
      onEvent: () => {
        throw new Error('telemetry down');
      },
    },
  });
  const afterSyncFailure = await throwingTelemetry.invoke('resilient', {}, ctx);
  assert.deepEqual(afterSyncFailure.structured, { value: 'ok' });
  const rejectingTelemetry = createToolRuntime({
    registry: resilientRegistry,
    telemetry: {
      onEvent: () => Promise.reject(new Error('telemetry down asynchronously')),
    },
  });
  const afterAsyncFailure = await rejectingTelemetry.invoke('resilient', {}, ctx);
  assert.deepEqual(afterAsyncFailure.structured, { value: 'ok' });
  assert.equal(resilientCalls, 2);

  const functionSinkEvents: ToolTelemetryEvent[] = [];
  const functionTelemetry = createToolRuntime({
    registry: resilientRegistry,
    telemetry: (event) => { functionSinkEvents.push(event); },
  });
  await functionTelemetry.invoke('resilient', {}, ctx);
  assert.deepEqual(functionSinkEvents.map((event) => event.type), ['start', 'finish']);
  assert.equal(echoCalls, 1);
});

void test('definitions: 15 base + 6 advanced tools with complete metadata and no legacy business tools', () => {
  const baseNames = ['status', 'connect', 'disconnect', 'chat', 'wait', 'stop', 'look', 'move', 'use', 'attack', 'dig', 'click', 'screen', 'observe', 'inventory'];
  const advancedNames = ['search', 'get', 'craft', 'smelt', 'goto', 'follow'];

  assert.equal(BASE_TOOLS.length, 15);
  assert.equal(ADVANCED_TOOLS.length, 6);
  assert.equal(ALL_TOOL_DEFINITIONS.length, 21);
  assert.deepEqual(BASE_TOOLS.map((tool) => tool.name), baseNames);
  assert.deepEqual(ADVANCED_TOOLS.map((tool) => tool.name), advancedNames);
  assert.equal(new Set(ALL_TOOL_DEFINITIONS.map((tool) => tool.mcpName)).size, 21);
  assert.equal(new Set(ALL_TOOL_DEFINITIONS.map((tool) => tool.name)).size, 21);

  for (const tool of ALL_TOOL_DEFINITIONS) {
    assert.equal(tool.mcpName, `mc_${tool.name}`);
    assert.ok(tool.title.length > 0);
    assert.ok(tool.description.length > 30);
    assert.equal(tool.category, baseNames.includes(tool.name) ? 'base' : 'advanced');
    assert.ok(tool.audiences.length > 0);
    assert.ok(tool.audiences.includes('admin'));
    for (const field of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
      assert.equal(typeof tool.annotations[field], 'boolean');
    }
    assert.ok((['read', 'mutate', 'exclusive'] as const).includes(tool.execution.mode));
    assert.ok(tool.requirements?.scope === 'session' || tool.requirements?.scope === 'in-world');
  }

  const legacyNames = ['assist', 'lua', 'script', 'companion', 'queue', 'sequence', 'events', 'state', 'container', 'mine', 'build', 'path', 'waypoint', 'recipes', 'screenshot', 'custom_tool', 'obtain', 'idle'];
  for (const legacy of legacyNames) {
    assert.equal(ALL_TOOL_DEFINITIONS.some((tool) => tool.name === legacy), false);
  }

  // Annotations reflect semantics: read-only queries vs world mutations.
  assert.equal(findDefinition('status').annotations.readOnlyHint, true);
  assert.equal(findDefinition('observe').annotations.readOnlyHint, true);
  assert.equal(findDefinition('screen').annotations.readOnlyHint, true);
  assert.equal(findDefinition('search').annotations.readOnlyHint, true);
  assert.equal(findDefinition('chat').annotations.readOnlyHint, false);
  assert.equal(findDefinition('dig').annotations.destructiveHint, true);
  assert.equal(findDefinition('move').annotations.readOnlyHint, false);
  assert.equal(findDefinition('get').annotations.readOnlyHint, false);
  assert.equal(findDefinition('craft').execution.mode, 'exclusive');
  assert.equal(findDefinition('smelt').execution.mode, 'exclusive');
  assert.equal(findDefinition('stop').execution.priority, 1000);
  assert.equal(findDefinition('connect').execution.mode, 'exclusive');
  assert.equal(findDefinition('follow').annotations.readOnlyHint, false);
});

void test('definitions: key schema refinements accept valid inputs and reject ambiguous ones', () => {
  assert.equal(schemaAccepts('status', {}), true);
  assert.equal(schemaAccepts('connect', { host: '127.0.0.1', port: 25565, username: 'Bot', mode: 'auto', auth: 'offline' }), true);
  assert.equal(schemaAccepts('connect', { hostPort: '127.0.0.1:25565' }), true);
  assert.equal(schemaAccepts('connect', { hostPort: 'not-a-hostport' }), false);
  assert.equal(schemaAccepts('disconnect', { keepClient: true }), true);

  assert.equal(schemaAccepts('chat', { message: 'hi' }), true);
  assert.equal(schemaAccepts('chat', { messageBase64: 'aGk=' }), true);
  assert.equal(schemaAccepts('chat', {}), false);

  assert.equal(schemaAccepts('wait', { ticks: 20 }), true);
  assert.equal(schemaAccepts('wait', { ms: 100, ticks: 20 }), false);
  assert.equal(schemaAccepts('wait', {}), false);

  assert.equal(schemaAccepts('look', { yaw: 45 }), true);
  assert.equal(schemaAccepts('look', { pitch: -10, yaw: 10 }), true);
  assert.equal(schemaAccepts('look', { target: { kind: 'position', x: 1, y: 64, z: 2 } }), true);
  assert.equal(schemaAccepts('look', { target: { kind: 'entity', player: 'Steve' } }), true);
  assert.equal(schemaAccepts('look', { yaw: 45, target: { kind: 'position', x: 1, y: 64, z: 2 } }), false);
  assert.equal(schemaAccepts('look', {}), false);
  assert.equal(schemaAccepts('look', { target: { kind: 'entity' } }), false);

  assert.equal(schemaAccepts('move', {}), false);
  assert.equal(schemaAccepts('move', { forward: 1, back: 1 }), false);
  assert.equal(schemaAccepts('move', { forward: 1, durationMs: 200 }), true);
  assert.equal(schemaAccepts('move', { jump: true, sprint: true, ticks: 10 }), true);

  assert.equal(schemaAccepts('use', { holdMs: 500 }), true);
  assert.equal(schemaAccepts('use', { target: { kind: 'block', x: 1, y: 64, z: 2, face: 'up' }, button: 'right' }), true);
  assert.equal(schemaAccepts('use', { target: { kind: 'entity', type: 'villager' } }), true);
  assert.equal(schemaAccepts('use', { target: { kind: 'entity' } }), false);
  assert.equal(schemaAccepts('use', { target: { kind: 'item', item: 'bow' }, slot: 3 }), true);
  assert.equal(schemaAccepts('use', { target: { kind: 'held' }, button: 'middle' }), false);

  assert.equal(schemaAccepts('attack', { type: 'zombie', times: 3, holdMs: 100 }), true);
  assert.equal(schemaAccepts('attack', { entityId: 42 }), true);
  assert.equal(schemaAccepts('attack', { player: 'Alex', times: 0 }), false);
  assert.equal(schemaAccepts('attack', {}), false);

  assert.equal(schemaAccepts('dig', { target: { kind: 'block', x: 1, y: 64, z: 1 }, holdMs: 1000, allowDrop: false }), true);
  assert.equal(schemaAccepts('dig', { target: { kind: 'nearest', block: 'oak_log' } }), true);
  assert.equal(schemaAccepts('dig', {}), true);
  assert.equal(schemaAccepts('dig', { target: { kind: 'nearest' } }), false);

  assert.equal(schemaAccepts('click', { slot: 3 }), true);
  assert.equal(schemaAccepts('click', { slot: 3, mode: 'number_key' }), false);
  assert.equal(schemaAccepts('click', { slot: 3, mode: 'number_key', key: 2 }), true);
  assert.equal(schemaAccepts('click', { elementId: 7, button: 'right' }), true);
  assert.equal(schemaAccepts('click', { mode: 'click' }), false);

  assert.equal(schemaAccepts('screen', {}), true);
  assert.equal(schemaAccepts('screen', { slots: false, minimize: true, includeElements: true }), true);

  assert.equal(schemaAccepts('observe', {}), true);
  assert.equal(schemaAccepts('observe', { action: 'inspect', placeId: 'place-1' }), true);
  assert.equal(schemaAccepts('observe', { action: 'inspect' }), false);
  assert.equal(schemaAccepts('observe', { action: 'map_image', radius: 32, layers: ['terrain', 'hotspots'], level: 2, bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 32, y: 70, z: 32 } } }), true);
  assert.equal(schemaAccepts('observe', { action: 'blocks', blockTypes: ['stone'], radius: 8 }), true);
  assert.equal(schemaAccepts('observe', { action: 'unknown' }), false);

  assert.equal(schemaAccepts('inventory', { action: 'summary' }), true);
  assert.equal(schemaAccepts('inventory', { action: 'list' }), true);
  assert.equal(schemaAccepts('inventory', { action: 'equip' }), false);
  assert.equal(schemaAccepts('inventory', { action: 'equip', item: 'iron_pickaxe' }), true);
  assert.equal(schemaAccepts('inventory', { action: 'drop', slot: 4 }), true);
  assert.equal(schemaAccepts('inventory', { action: 'drop' }), false);

  assert.equal(schemaAccepts('search', { item: 'iron_ingot', count: 4, near: { x: 0, y: 64, z: 0 }, radius: 32, includeUnloaded: true, limit: 5 }), true);
  assert.equal(schemaAccepts('search', {}), false);
  assert.equal(schemaAccepts('get', { id: 'result-1' }), true);
  assert.equal(schemaAccepts('get', { id: 7, count: 2 }), true);
  assert.equal(schemaAccepts('get', { item: 'iron_ingot', count: 4, from: { kind: 'container', x: 1, y: 64, z: 2 } }), true);
  assert.equal(schemaAccepts('get', { item: 'iron_ingot', from: 'inventory' }), true);
  assert.equal(schemaAccepts('get', {}), false);
  assert.equal(schemaAccepts('craft', { item: 'torch' }), true);
  assert.equal(schemaAccepts('craft', { item: 'torch', mode: 'execute', strategy: 'auto', inspectChests: true }), true);
  assert.equal(schemaAccepts('craft', { item: 'torch', mode: 'run' }), false);
  assert.equal(schemaAccepts('smelt', { action: 'plan' }), false);
  assert.equal(schemaAccepts('smelt', { action: 'plan', input: 'raw_iron', count: 8, fuel: 'coal', fuelCount: 2 }), true);
  assert.equal(schemaAccepts('smelt', { action: 'start', input: 'raw_iron', pos: { x: 1, y: 64, z: 2 } }), true);
  assert.equal(schemaAccepts('smelt', { action: 'status', pos: { x: 1, y: 64, z: 2 } }), true);
  assert.equal(schemaAccepts('smelt', { action: 'collect' }), true);

  assert.equal(schemaAccepts('goto', { target: { kind: 'position', x: 1, y: 2, z: 3 } }), true);
  assert.equal(schemaAccepts('goto', { target: { kind: 'position', x: 1.5, y: 64, z: 3 }, range: 2, timeoutMs: 60000, dimension: 'minecraft:overworld', allowBreak: false, allowPlace: false, background: true }), true);
  assert.equal(schemaAccepts('goto', { target: { kind: 'block', block: 'chest', radius: 16 } }), true);
  assert.equal(schemaAccepts('goto', { target: { kind: 'entity', player: 'Steve' } }), true);
  assert.equal(schemaAccepts('goto', { target: { kind: 'entity', entityId: 5 } }), true);
  assert.equal(schemaAccepts('goto', { target: { kind: 'place', placeId: 'home' } }), true);
  assert.equal(schemaAccepts('goto', { target: { kind: 'place', placeType: 'village', label: 'nearby village' } }), true);
  assert.equal(schemaAccepts('goto', { target: { kind: 'waypoint', name: 'home' } }), true);
  assert.equal(schemaAccepts('goto', { target: { kind: 'entity' } }), false);
  assert.equal(schemaAccepts('goto', { target: { kind: 'place' } }), false);
  assert.equal(schemaAccepts('goto', { target: { kind: 'waypoint' } }), false);
  assert.equal(schemaAccepts('goto', {}), false);

  assert.equal(schemaAccepts('follow', { target: { kind: 'player', player: 'Steve' } }), true);
  assert.equal(schemaAccepts('follow', { target: { kind: 'entity', entityId: 12 }, distance: 4, range: 1.5, timeoutMs: 30000, background: true }), true);
  assert.equal(schemaAccepts('follow', { target: { kind: 'entity', type: 'cat' } }), true);
  assert.equal(schemaAccepts('follow', { target: { kind: 'entity' } }), false);
  assert.equal(schemaAccepts('follow', { target: { kind: 'player' } }), false);
});

void test('registry filters and MCP export: list by audience/toolset/readOnly/category produce JSON-Schema descriptors', () => {
  const registry = new ToolRegistry();
  for (const definition of ALL_TOOL_DEFINITIONS) registry.register(definition);

  const all = registry.list();
  assert.equal(all.length, 21);
  assert.deepEqual(registry.list({ category: 'advanced' }).map((tool) => tool.name), ['search', 'get', 'craft', 'smelt', 'goto', 'follow']);
  assert.deepEqual(registry.list({ audiences: ['worker'] }).map((tool) => tool.name), getToolProfile('worker').names);
  assert.deepEqual(registry.list({ toolsets: ['readonly'] }).map((tool) => tool.name), ['status', 'wait', 'screen', 'observe', 'search']);
  assert.deepEqual(registry.list({ readOnly: true }).map((tool) => tool.name), ['status', 'wait', 'screen', 'observe', 'search']);
  assert.deepEqual(registry.list({ readOnly: false, category: 'advanced' }).map((tool) => tool.name), ['get', 'craft', 'smelt', 'goto', 'follow']);
  assert.deepEqual(registry.list({ audiences: ['plugin'] }).map((tool) => tool.name), getToolProfile('plugin').names);

  const exported = registry.exportMcpTools();
  assert.equal(exported.length, 21);
  for (const descriptor of exported) {
    const definition = registry.get(descriptor.name);
    assert.ok(definition, `missing definition for ${descriptor.name}`);
    assert.equal(descriptor.name, definition.mcpName);
    assert.equal(descriptor.title, definition.title);
    assert.equal(descriptor.description, definition.description);
    assert.deepEqual(descriptor.annotations, definition.annotations);
    assert.equal(descriptor.inputSchema['type'], 'object');
    assert.equal(typeof descriptor.annotations.readOnlyHint, 'boolean');
    assert.equal('outputSchema' in descriptor, false);
  }

  const workerExport = registry.exportMcpTools({ audiences: ['worker'] });
  assert.deepEqual(workerExport.map((tool) => tool.name), getToolProfile('worker').mcpNames);
  assert.equal(workerExport.some((tool) => tool.name === 'mc_chat' || tool.name === 'mc_connect' || tool.name === 'mc_disconnect'), false);

  const moveDescriptor = exported.find((tool) => tool.name === 'mc_move');
  assert.ok(moveDescriptor);
  const moveProperties = moveDescriptor.inputSchema['properties'];
  assert.ok(typeof moveProperties === 'object' && moveProperties !== null);
  assert.equal('forward' in moveProperties, true);
  assert.equal('durationMs' in moveProperties, true);

  const readOnlyExport = registry.exportMcpTools({ readOnly: true });
  assert.equal(readOnlyExport.every((tool) => tool.annotations.readOnlyHint), true);

  const withOutputRegistry = new ToolRegistry();
  const withOutput = defineTool({
    name: 'with_output',
    category: 'base',
    title: 'With output',
    description: 'Tool with an output schema for export tests',
    inputSchema: z.object({}),
    outputSchema: z.object({ ok: z.boolean() }),
    annotations: READ_ANNOTATIONS,
    execution: { mode: 'read' },
    audiences: ['admin'],
  });
  withOutputRegistry.register(withOutput);
  const [outputDescriptor] = withOutputRegistry.exportMcpTools();
  assert.ok(outputDescriptor);
  assert.equal(outputDescriptor.outputSchema?.['type'], 'object');
  assert.equal(outputDescriptor.inputSchema['type'], 'object');
});
