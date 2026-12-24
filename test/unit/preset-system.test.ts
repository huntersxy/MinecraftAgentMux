import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { AgentError } from '../../src/shared/errors.ts';
import type { ClockPort, IdPort } from '../../src/ports/platform.ts';
import type { ActionContext, SessionIdentity } from '../../src/ports/session.ts';
import {
  BUILTIN_PRESETS,
  PRESET_ERROR_CODES,
  PRESET_SANDBOX_CONTRACT,
  type PresetRegistry,
  clonePresetManifest,
  createPresetRegistry,
  createSandboxToolGateway,
  isPresetRecord,
  listBuiltinPresets,
  presetScopeKey,
  runDeclarativePreset,
  validatePresetManifest,
  type DeclarativeStep,
  type PresetManifest,
  type PresetManifestInput,
  type PresetRepository,
  type PresetSandboxPort,
  type PresetToolInvoker,
} from '../../src/modules/automation/index.ts';
import { createPresetSandbox } from '../../src/runtime/sandbox/preset-sandbox.ts';
import { createPostgresPresetRepository } from '../../src/runtime/storage/postgres-preset-repository.ts';
import {
  applyPostgresMigrations,
  createPostgresPool,
  type SqlQueryable,
} from '../../src/runtime/storage/postgres.ts';

/* -------------------------------------------------------------------------- */
/* Test doubles                                                               */
/* -------------------------------------------------------------------------- */

const IDENTITY: SessionIdentity = {
  serverKey: 'test-server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'overworld',
};
const SCOPE = presetScopeKey(IDENTITY);

interface FakeClock extends ClockPort {
  advance(ms: number): void;
}

function createFakeClock(startIso = '2026-12-24T00:00:00.000Z'): FakeClock {
  let nowMs = Date.parse(startIso);
  return {
    nowMs: (): number => nowMs,
    nowIso: (): string => new Date(nowMs).toISOString(),
    advance(ms: number): void {
      nowMs += ms;
    },
  };
}

function createFakeIds(): IdPort {
  let counter = 0;
  return {
    uuid: (): string => {
      counter += 1;
      return `fake-export-${String(counter)}`;
    },
  };
}

function makeContext(overrides: { readonly signal?: AbortSignal; readonly serverKey?: string } = {}): ActionContext {
  const identity: SessionIdentity = overrides.serverKey === undefined
    ? IDENTITY
    : { ...IDENTITY, serverKey: overrides.serverKey };
  return {
    identity,
    traceId: 'trace-1',
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
  };
}

interface MemoryPresetRepository extends PresetRepository {
  readonly scopes: Map<string, Map<string, PresetManifest>>;
  readonly history: Map<string, PresetManifest[]>;
  listVersions(scopeKey: string, name: string): Promise<PresetManifest[]>;
  getVersion(scopeKey: string, name: string, version: number): Promise<PresetManifest | null>;
}

function historyKey(scopeKey: string, name: string): string {
  return `${scopeKey}\u0000${name}`;
}

function createMemoryPresetRepository(clock?: ClockPort): MemoryPresetRepository {
  const scopes = new Map<string, Map<string, PresetManifest>>();
  const history = new Map<string, PresetManifest[]>();
  const scopeMap = (scopeKey: string): Map<string, PresetManifest> => {
    let bucket = scopes.get(scopeKey);
    if (bucket === undefined) {
      bucket = new Map<string, PresetManifest>();
      scopes.set(scopeKey, bucket);
    }
    return bucket;
  };
  const archive = (scopeKey: string, record: PresetManifest): void => {
    const key = historyKey(scopeKey, record.name);
    const list = history.get(key) ?? [];
    list.push(clonePresetManifest(record));
    history.set(key, list);
  };
  return {
    scopes,
    history,
    list(scopeKey: string): Promise<PresetManifest[]> {
      const bucket = scopes.get(scopeKey);
      const records = bucket === undefined ? [] : [...bucket.values()].map((record) => clonePresetManifest(record));
      return Promise.resolve(records);
    },
    get(scopeKey: string, name: string): Promise<PresetManifest | null> {
      const record = scopes.get(scopeKey)?.get(name);
      return Promise.resolve(record === undefined ? null : clonePresetManifest(record));
    },
    upsert(scopeKey: string, preset: PresetManifest): Promise<void> {
      const bucket = scopeMap(scopeKey);
      const existing = bucket.get(preset.name);
      if (existing !== undefined) archive(scopeKey, existing);
      bucket.set(preset.name, clonePresetManifest(preset));
      return Promise.resolve();
    },
    delete(scopeKey: string, name: string): Promise<boolean> {
      const bucket = scopes.get(scopeKey);
      const existing = bucket?.get(name);
      if (bucket === undefined || existing === undefined) return Promise.resolve(false);
      archive(scopeKey, existing);
      bucket.delete(name);
      return Promise.resolve(true);
    },
    setEnabled(scopeKey: string, name: string, enabled: boolean): Promise<PresetManifest | null> {
      const bucket = scopes.get(scopeKey);
      const existing = bucket?.get(name);
      if (bucket === undefined || existing === undefined) return Promise.resolve(null);
      const updated: PresetManifest = {
        ...clonePresetManifest(existing),
        enabled,
        updatedAt: clock?.nowIso() ?? existing.updatedAt,
      };
      bucket.set(name, updated);
      return Promise.resolve(clonePresetManifest(updated));
    },
    listVersions(scopeKey: string, name: string): Promise<PresetManifest[]> {
      const list = history.get(historyKey(scopeKey, name)) ?? [];
      return Promise.resolve([...list].reverse().map((record) => clonePresetManifest(record)));
    },
    getVersion(scopeKey: string, name: string, version: number): Promise<PresetManifest | null> {
      const archived = (history.get(historyKey(scopeKey, name)) ?? []).find((record) => record.version === version);
      const current = scopes.get(scopeKey)?.get(name);
      const match = archived ?? (current?.version === version ? current : undefined);
      return Promise.resolve(match === undefined ? null : clonePresetManifest(match));
    },
  };
}

type FakeHandler = (
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  ctx: ActionContext,
) => unknown;

interface InvokeCall {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly ctx: ActionContext;
}

interface FakeInvoker {
  readonly invoker: PresetToolInvoker;
  readonly calls: InvokeCall[];
}

function createFakeInvoker(handler?: FakeHandler): FakeInvoker {
  const calls: InvokeCall[] = [];
  const invoker: PresetToolInvoker = {
    async invoke(toolName, args, ctx) {
      calls.push({ toolName, args: { ...args }, ctx });
      if (handler !== undefined) return await handler(toolName, args, ctx);
      return { ok: true, tool: toolName, args };
    },
  };
  return { invoker, calls };
}

interface Harness {
  readonly clock: FakeClock;
  readonly ids: IdPort;
  readonly repo: MemoryPresetRepository;
  readonly invokerBox: FakeInvoker;
  readonly sandbox: PresetSandboxPort;
  readonly registry: PresetRegistry;
}

function createHarness(options: { readonly handler?: FakeHandler } = {}): Harness {
  const clock = createFakeClock();
  const ids = createFakeIds();
  const repo = createMemoryPresetRepository(clock);
  const invokerBox = createFakeInvoker(options.handler);
  const sandbox = createPresetSandbox();
  const registry = createPresetRegistry({
    repository: repo,
    clock,
    ids,
    execution: { invoker: invokerBox.invoker, sandbox },
  });
  return { clock, ids, repo, invokerBox, sandbox, registry };
}

const VALID_INPUT: PresetManifestInput = {
  name: 'mc_fishing_1',
  category: 'fishing',
  description: 'Quick two-step fishing variant.',
  implementation: {
    kind: 'declarative',
    steps: [
      { id: 'check', tool: 'mc_status', args: {} },
      { id: 'cast', tool: 'mc_use', args: { item: '$config.rod' } },
    ],
  },
};

function isAgentErrorWithCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof AgentError && error.code === code;
}

function parseJsonValue(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'string', 'expected a JSON string result');
  const parsed: unknown = JSON.parse(value);
  assert.ok(isPresetRecord(parsed), 'expected a JSON object result');
  return parsed;
}

/* -------------------------------------------------------------------------- */
/* Built-ins and skill documents                                              */
/* -------------------------------------------------------------------------- */

void test('built-in fishing presets and skill document are available without a database', async () => {
  assert.ok(listBuiltinPresets('fishing').some((preset) => preset.id === 'mc_fishing_default'));
  assert.ok(BUILTIN_PRESETS.every((preset) => preset.source === 'builtin' && preset.enabled));

  const registry = createPresetRegistry({
    repository: createMemoryPresetRepository(),
    clock: createFakeClock(),
    ids: createFakeIds(),
  });
  const doc = await registry.buildSkillDoc('fishing', { scopeKey: SCOPE });
  assert.equal(doc.toolName, 'mc_fishing');
  assert.equal(doc.skillVersion, 1);
  assert.ok(doc.defaultFlow.length > 0);
  assert.ok(doc.config.items.some((item) => item.name === 'rod' && item.defaultValue === 'fishing_rod'));
  assert.ok(doc.api.some((item) => item.name === 'mc_use'));
  assert.ok(doc.sandbox.methods.some((method) => method.method === 'use' && method.tool === 'mc_use'));
  assert.deepEqual(doc.sandbox.contract, [...PRESET_SANDBOX_CONTRACT]);
  assert.ok(doc.presets.some((preset) => preset.id === 'mc_fishing_default' && preset.builtin));
  assert.ok(doc.presets.some((preset) => preset.id === 'mc_fishing_patience' && preset.builtin));

  for (const fragment of [
    '## 默认流程 (Default flow)',
    '## 配置项 (Configuration)',
    '## 调用方法 (Usage)',
    '## 脚本 API (Script API)',
    '## 自定义预设 (Custom presets)',
    'mc_fishing_default',
    'mc_fishing_patience',
    'waitMs',
    '$params.x',
    '`mc_use`',
    'PRESET_SANDBOX_VIOLATION',
  ]) {
    assert.ok(doc.markdown.includes(fragment), `skill markdown should contain ${fragment}`);
  }
  assert.equal(validatePresetManifest(null).ok, false);
});

void test('domainEntry without arguments returns the skill document; read-only mode blocks execution', async () => {
  const { registry } = createHarness();
  const ctx = makeContext();

  const result = await registry.domainEntry('fishing', {}, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'skill');
  assert.equal(result.category, 'fishing');
  assert.ok(result.skill);
  assert.equal(result.skill.presets.length >= 2, true);
  assert.ok(result.markdown?.includes('## 默认流程'));

  const implicit = await registry.domainEntry('fishing', undefined, ctx);
  assert.equal(implicit.ok, true);
  assert.equal(implicit.action, 'skill');

  const listed = await registry.domainEntry('fishing', { action: 'list' }, ctx);
  assert.equal(listed.ok, true);
  assert.ok(listed.presets?.some((entry) => entry.manifest.id === 'mc_fishing_default'));

  const readOnlyExecute = await registry.domainEntry('fishing', { preset: 'mc_fishing_default' }, ctx, { readOnly: true });
  assert.equal(readOnlyExecute.ok, false);
  assert.equal(readOnlyExecute.action, 'execute');
  assert.equal(readOnlyExecute.error?.code, PRESET_ERROR_CODES.READ_ONLY);

  const unknownCategory = await registry.domainEntry('cooking', {}, ctx);
  assert.equal(unknownCategory.ok, false);
  assert.equal(unknownCategory.error?.code, PRESET_ERROR_CODES.NOT_FOUND);

  const unknownAction = await registry.domainEntry('fishing', { action: 'explode' }, ctx);
  assert.equal(unknownAction.ok, false);
  assert.equal(unknownAction.error?.code, PRESET_ERROR_CODES.INVALID);
});

/* -------------------------------------------------------------------------- */
/* Declarative execution                                                      */
/* -------------------------------------------------------------------------- */

void test('mc_fishing_default executes declaratively through the fake invoker with params and config', async () => {
  const { registry, invokerBox } = createHarness({
    handler: (toolName) => (toolName === 'mc_status'
      ? { ok: true, tool: toolName, info: 'status' }
      : { ok: true, tool: toolName }),
  });
  const result = await registry.domainEntry(
    'fishing',
    {
      preset: 'mc_fishing_default',
      args: { waitMs: 1500 },
      config: { waterSearchRadius: 24 },
    },
    makeContext(),
  );
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.action, 'execute');
  assert.equal(result.preset, 'mc_fishing_default');
  assert.ok(result.execution);
  assert.equal(result.execution.builtin, true);
  assert.equal(result.execution.version, 1);

  const tools = invokerBox.calls.map((call) => call.toolName);
  assert.equal(tools.filter((tool) => tool === 'mc_use').length, 6);
  assert.equal(tools.filter((tool) => tool === 'mc_wait').length, 3);
  assert.equal(tools.filter((tool) => tool === 'mc_goto').length, 1);
  assert.equal(tools.filter((tool) => tool === 'mc_inventory').length, 1);
  assert.equal(tools.filter((tool) => tool === 'mc_status').length, 2);

  const equipCall = invokerBox.calls.find((call) => call.toolName === 'mc_inventory');
  assert.deepEqual(equipCall?.args, { action: 'equip', item: 'fishing_rod', destination: 'hand' });
  const approachCall = invokerBox.calls.find((call) => call.toolName === 'mc_goto');
  assert.deepEqual(approachCall?.args, {
    target: { kind: 'block', block: 'water', radius: 24 },
    range: 3,
    timeoutMs: 30000,
    background: false,
  });
  const castCall = invokerBox.calls.find((call) => call.toolName === 'mc_use');
  assert.deepEqual(castCall?.args, { target: { kind: 'item', item: 'fishing_rod' } });
  const waitCall = invokerBox.calls.find((call) => call.toolName === 'mc_wait');
  assert.deepEqual(waitCall?.args, { ms: 1500 });

  const steps = result.execution.steps ?? [];
  assert.ok(steps.some((step) => step.stepId === 'equip_rod' && step.ok && step.skipped !== true));
  assert.ok(steps.some((step) => step.stepId === 'approach_water' && step.ok));
  assert.equal(steps.some((step) => step.stepId === 'collect_drops'), false);
  assert.equal(invokerBox.calls[0]?.ctx.traceId, 'trace-1');
  assert.deepEqual(result.result, { ok: true, tool: 'mc_status', info: 'status' });

  const invalidArgs = await registry.domainEntry('fishing', { preset: 'mc_fishing_default', args: { waitMs: 'soon' } }, makeContext());
  assert.equal(invalidArgs.ok, false);
  assert.equal(invalidArgs.error?.code, PRESET_ERROR_CODES.INVALID);
});

void test('declarative runner interpolates $params/$config/$prev/$steps, handles when, groups, repeat and delay', async () => {
  const { invoker, calls } = createFakeInvoker((toolName, args) => (toolName === 'mc_status'
    ? { ok: true, label: args['label'], nested: args['nested'], items: [{ name: 'cod' }] }
    : { ok: true, received: args }));
  const sleeps: number[] = [];
  const steps: DeclarativeStep[] = [
    {
      id: 'first',
      tool: 'mc_status',
      args: {
        label: 'run-$params.mode',
        nested: { value: '$params.count' },
        raw: '$params.extra',
        literal: '$$params.mode',
        whole: '$config.rod',
      },
    },
    {
      id: 'second',
      tool: 'mc_use',
      args: {
        fromPrev: '$prev.label',
        prev: '$prev',
        fromFirst: '$steps.first.nested.value',
        firstItem: '$steps.first.items.0.name',
      },
    },
    { id: 'third', tool: 'mc_use', args: { ok: '$prev.ok' }, when: '$prev.ok' },
    { id: 'fourth', tool: 'mc_use', args: { skipped: true }, when: '!$params.skip' },
    {
      kind: 'group',
      id: 'cycle',
      repeat: 2,
      delayMs: 5,
      steps: [{ id: 'tick', tool: 'mc_use', args: { tick: true } }],
    },
  ];
  const result = await runDeclarativePreset(steps, {
    invoker,
    ctx: makeContext(),
    params: { mode: 'fast', count: 2, extra: { a: 1 }, skip: false },
    config: { rod: 'fishing_rod' },
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(result.steps.map((step) => step.stepId), ['first', 'second', 'third', 'fourth', 'tick', 'tick']);
  assert.ok(result.steps.every((step) => step.skipped !== true));
  assert.deepEqual(sleeps, [5, 5]);
  assert.deepEqual(calls[0]?.args, {
    label: 'run-fast',
    nested: { value: 2 },
    raw: { a: 1 },
    literal: '$params.mode',
    whole: 'fishing_rod',
  });
  assert.deepEqual(calls[1]?.args, {
    fromPrev: 'run-fast',
    prev: { ok: true, label: 'run-fast', nested: { value: 2 }, items: [{ name: 'cod' }] },
    fromFirst: 2,
    firstItem: 'cod',
  });
  assert.deepEqual(calls[2]?.args, { ok: true });
  assert.deepEqual(calls[3]?.args, { skipped: true });
  assert.deepEqual(calls[4]?.args, { tick: true });
  assert.deepEqual(calls[5]?.args, { tick: true });
  assert.equal(calls.length, 6);
  assert.deepEqual(result.result, { ok: true, received: { tick: true } });

  const missingTemplate = await runDeclarativePreset(
    [{ id: 'bad', tool: 'mc_use', args: { value: '$params.doesNotExist' } }],
    { invoker, ctx: makeContext(), params: {} },
  );
  assert.equal(missingTemplate.ok, false);
  assert.equal(missingTemplate.error?.code, PRESET_ERROR_CODES.INVALID);
  assert.equal(missingTemplate.error.stepId, 'bad');
});

void test('declarative runner stops on failure, supports onError continue, and honours cancellation', async () => {
  const { invoker } = createFakeInvoker((toolName, args) => {
    if (args['fail'] === true) throw new Error(`boom ${toolName}`);
    if (args['softFail'] === true) return { ok: false, error: { code: 'TOOL_UNAVAILABLE', message: 'nope' } };
    return { ok: true, tool: toolName, echoed: args };
  });
  const ctx = makeContext();

  const stop = await runDeclarativePreset(
    [
      { id: 'a', tool: 'mc_use', args: {} },
      { id: 'b', tool: 'mc_use', args: { fail: true } },
      { id: 'c', tool: 'mc_use', args: {} },
    ],
    { invoker, ctx },
  );
  assert.equal(stop.ok, false);
  assert.equal(stop.error?.stepId, 'b');
  assert.equal(stop.error.message, 'boom mc_use');
  assert.equal(stop.steps.length, 2);
  assert.equal(stop.steps[1]?.ok, false);

  const softStop = await runDeclarativePreset(
    [
      { id: 'soft', tool: 'mc_use', args: { softFail: true } },
      { id: 'never', tool: 'mc_use', args: {} },
    ],
    { invoker, ctx },
  );
  assert.equal(softStop.ok, false);
  assert.equal(softStop.error?.code, 'TOOL_UNAVAILABLE');
  assert.equal(softStop.error.stepId, 'soft');
  assert.equal(softStop.steps.length, 1);
  assert.deepEqual(softStop.result, { ok: false, error: { code: 'TOOL_UNAVAILABLE', message: 'nope' } });

  const continued = await runDeclarativePreset(
    [
      { id: 'soft', tool: 'mc_use', args: { softFail: true }, onError: 'continue' },
      { id: 'after_soft', tool: 'mc_use', args: { seePrev: '$prev.ok' }, when: '!$prev.ok' },
      { id: 'thrown', tool: 'mc_use', args: { fail: true }, onError: 'continue' },
      { id: 'last', tool: 'mc_use', args: {} },
    ],
    { invoker, ctx },
  );
  assert.equal(continued.ok, true, JSON.stringify(continued.error));
  assert.deepEqual(continued.steps.map((step) => step.ok), [false, true, false, true]);
  assert.equal(continued.steps[0]?.error?.code, 'TOOL_UNAVAILABLE');
  assert.equal(continued.steps[2]?.error?.message, 'boom mc_use');
  assert.deepEqual(continued.steps[1]?.value, { ok: true, tool: 'mc_use', echoed: { seePrev: false } });
  assert.deepEqual(continued.result, { ok: true, tool: 'mc_use', echoed: {} });

  // Pre-aborted context: nothing executes.
  const preAborted = new AbortController();
  preAborted.abort();
  const beforeStart = await runDeclarativePreset(
    [{ id: 'never', tool: 'mc_use', args: {} }],
    { invoker, ctx: makeContext({ signal: preAborted.signal }) },
  );
  assert.equal(beforeStart.ok, false);
  assert.equal(beforeStart.error?.code, PRESET_ERROR_CODES.CANCELLED);
  assert.equal(beforeStart.steps.length, 0);

  // Abort while an invocation is pending.
  let release: (() => void) | undefined;
  const hanging = createFakeInvoker(async () => await new Promise<unknown>((resolve) => {
    release = () => {
      resolve({ ok: true, late: true });
    };
  }));
  const abort = new AbortController();
  const pending = runDeclarativePreset(
    [
      { id: 'slow', tool: 'mc_use', args: {} },
      { id: 'never', tool: 'mc_use', args: {} },
    ],
    { invoker: hanging.invoker, ctx: makeContext({ signal: abort.signal }) },
  );
  abort.abort();
  const cancelled = await pending;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error?.code, PRESET_ERROR_CODES.CANCELLED);
  assert.equal(cancelled.steps.length, 1);
  assert.equal(cancelled.steps[0]?.ok, false);
  release?.();

  // Step budget is always fatal, even with onError continue.
  const budget = await runDeclarativePreset(
    [
      { id: 'one', tool: 'mc_use', args: {}, onError: 'continue' },
      { id: 'two', tool: 'mc_use', args: {}, onError: 'continue' },
    ],
    { invoker, ctx, maxStepExecutions: 1 },
  );
  assert.equal(budget.ok, false);
  assert.equal(budget.error?.code, PRESET_ERROR_CODES.BUDGET_EXCEEDED);
});

/* -------------------------------------------------------------------------- */
/* Custom preset lifecycle                                                    */
/* -------------------------------------------------------------------------- */

void test('AI can validate and save mc_fishing_1; versions increment and persistence is scoped', async () => {
  const { registry, repo, clock, invokerBox } = createHarness({
    handler: () => ({ ok: true, caught: ['cod'] }),
  });
  const clocked = clock;
  const input: PresetManifestInput = {
    name: 'mc_fishing_1',
    category: 'fishing',
    description: 'Quick two-cast fishing variant.',
    paramsSchema: {
      type: 'object',
      properties: { waitMs: { type: 'integer', default: 1200, minimum: 500 } },
      additionalProperties: false,
    },
    implementation: {
      kind: 'declarative',
      steps: [
        { id: 'cast', tool: 'mc_use', args: { item: '$config.rod', waitMs: '$params.waitMs' } },
        { id: 'reel', tool: 'mc_use', args: { item: '$config.rod' } },
      ],
    },
  };

  const validation = registry.validateCustomPreset(input);
  assert.equal(validation.ok, true, JSON.stringify(validation.issues));

  const first = await registry.saveCustomPreset(input, { scopeKey: SCOPE, source: 'ai' });
  assert.equal(first.created, true);
  assert.equal(first.previousVersion, null);
  assert.equal(first.preset.id, 'mc_fishing_1');
  assert.equal(first.preset.version, 1);
  assert.equal(first.preset.source, 'ai');
  assert.equal(first.preset.enabled, true);
  assert.equal(first.preset.owner, undefined);

  const stored = await repo.get(SCOPE, 'mc_fishing_1');
  assert.ok(stored !== null);
  assert.equal(stored.version, 1);
  assert.equal(stored.description, 'Quick two-cast fishing variant.');

  const listed = await registry.listPresets({ scopeKey: SCOPE, category: 'fishing' });
  assert.ok(listed.some((entry) => entry.manifest.id === 'mc_fishing_1' && !entry.builtin));
  assert.equal(listed[0]?.builtin, true, 'built-ins are listed first');

  const executed = await registry.domainEntry('fishing', { preset: 'mc_fishing_1' }, makeContext());
  assert.equal(executed.ok, true, JSON.stringify(executed.error));
  assert.deepEqual(executed.result, { ok: true, caught: ['cod'] });
  assert.equal(invokerBox.calls.length, 2);
  assert.deepEqual(invokerBox.calls[0]?.args, { item: 'fishing_rod', waitMs: 1200 });
  assert.deepEqual(invokerBox.calls[1]?.args, { item: 'fishing_rod' });

  clocked.advance(60_000);
  const second = await registry.saveCustomPreset(
    { ...input, description: 'Quick two-cast fishing variant, revised.' },
    { scopeKey: SCOPE, source: 'ai' },
  );
  assert.equal(second.created, false);
  assert.equal(second.previousVersion, 1);
  assert.equal(second.preset.version, 2);
  assert.equal(second.preset.createdAt, first.preset.createdAt);
  assert.equal(second.preset.updatedAt, clocked.nowIso());
  assert.notEqual(second.preset.updatedAt, first.preset.updatedAt);

  const fetched = await registry.getPreset('mc_fishing_1', { scopeKey: SCOPE });
  assert.equal(fetched?.manifest.version, 2);
  assert.equal(fetched.builtin, false);
  const versions = await repo.listVersions(SCOPE, 'mc_fishing_1');
  assert.deepEqual(versions.map((record) => record.version), [1]);
  const oldVersion = await repo.getVersion(SCOPE, 'mc_fishing_1', 1);
  assert.equal(oldVersion?.description, 'Quick two-cast fishing variant.');

  const otherScope = 'other-server|overworld';
  assert.equal(await registry.getPreset('mc_fishing_1', { scopeKey: otherScope }), null);
  assert.deepEqual(await repo.list(otherScope), []);
  const otherDoc = await registry.buildSkillDoc('fishing', { scopeKey: otherScope });
  assert.equal(otherDoc.presets.some((preset) => preset.id === 'mc_fishing_1'), false);

  const doc = await registry.buildSkillDoc('fishing', { scopeKey: SCOPE });
  assert.ok(doc.presets.some((preset) => preset.id === 'mc_fishing_1' && preset.version === 2));
  assert.ok(doc.markdown.includes('mc_fishing_1'));
  assert.ok(doc.markdown.includes('Quick two-cast fishing variant, revised.'));

  // Repository results are defensive copies: mutating a returned manifest cannot corrupt storage.
  const copy = clonePresetManifest(second.preset);
  const tampered: PresetManifest = { ...copy, description: 'tampered locally' };
  assert.equal((await repo.get(SCOPE, 'mc_fishing_1'))?.description, 'Quick two-cast fishing variant, revised.');
  assert.equal(tampered.description, 'tampered locally');
});

void test('preset-level configSchema extends category configuration with merged defaults', async () => {
  const { registry, invokerBox } = createHarness({
    handler: (_toolName, args) => ({ ok: true, args }),
  });
  const input: PresetManifestInput = {
    name: 'mc_fishing_1',
    category: 'fishing',
    description: 'Preset with its own configuration keys.',
    configSchema: {
      type: 'object',
      properties: {
        quickReel: { type: 'boolean', default: true },
        reelDelayMs: { type: 'integer', default: 250, minimum: 0 },
      },
    },
    configDefaults: { quickReel: false },
    implementation: {
      kind: 'declarative',
      steps: [{ id: 'cast', tool: 'mc_use', args: { mode: '$config.quickReel', delay: '$config.reelDelayMs' } }],
    },
  };
  const validation = registry.validateCustomPreset(input);
  assert.equal(validation.ok, true, JSON.stringify(validation.issues));
  await registry.saveCustomPreset(input, { scopeKey: SCOPE, source: 'ai' });

  const result = await registry.domainEntry(
    'fishing',
    { preset: 'mc_fishing_1', config: { reelDelayMs: 500 } },
    makeContext(),
  );
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(invokerBox.calls[0]?.args, { mode: false, delay: 500 });

  const wrongType = await registry.domainEntry('fishing', { preset: 'mc_fishing_1', config: { quickReel: 'yes' } }, makeContext());
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.error?.code, PRESET_ERROR_CODES.INVALID);
  const unknownKey = await registry.domainEntry('fishing', { preset: 'mc_fishing_1', config: { notAConfig: 1 } }, makeContext());
  assert.equal(unknownKey.ok, false);
  assert.equal(unknownKey.error?.code, PRESET_ERROR_CODES.INVALID);
  const invalidDefaults = registry.validateCustomPreset({ ...input, configDefaults: { quickReel: 'nope' } });
  assert.equal(invalidDefaults.ok, false);
});

void test('built-in ids cannot be overridden and invalid manifests are rejected', async () => {
  const { registry } = createHarness();
  await assert.rejects(
    registry.saveCustomPreset({ ...VALID_INPUT, name: 'mc_fishing_default' }, { scopeKey: SCOPE, source: 'ai' }),
    isAgentErrorWithCode(PRESET_ERROR_CODES.CONFLICT),
  );
  const viaDomain = await registry.domainEntry(
    'fishing',
    { action: 'save', manifest: { ...VALID_INPUT, name: 'mc_fishing_default' } },
    makeContext(),
  );
  assert.equal(viaDomain.ok, false);
  assert.equal(viaDomain.error?.code, PRESET_ERROR_CODES.CONFLICT);
  assert.equal((await registry.getPreset('mc_fishing_default', { scopeKey: SCOPE }))?.manifest.description.startsWith('Default fishing flow'), true);

  const invalidCases: unknown[] = [
    { ...VALID_INPUT, name: 'mc_fishing_bad!' },
    { ...VALID_INPUT, name: 'mc_cooking_1', category: 'fishing' },
    { ...VALID_INPUT, name: 'mc_fishing_' },
    { ...VALID_INPUT, name: 'mc_fishing_1', category: 'cooking' },
    { ...VALID_INPUT, implementation: { kind: 'declarative', steps: [] } },
    {
      ...VALID_INPUT,
      implementation: {
        kind: 'declarative',
        steps: [{ id: 'dup', tool: 'mc_use' }, { id: 'dup', tool: 'mc_use' }],
      },
    },
    { ...VALID_INPUT, implementation: { kind: 'sandbox', language: 'python', apiVersion: 1, source: '1 + 1' } },
    {
      ...VALID_INPUT,
      implementation: {
        kind: 'declarative',
        steps: [{ id: 'bad-tool', tool: 'use', args: {} }],
      },
    },
    { ...VALID_INPUT, paramsSchema: { type: 'object', properties: { x: { type: 'unknown' } } } },
    {
      ...VALID_INPUT,
      configDefaults: { rod: 42, unknownKey: 'nope' },
    },
  ];
  for (const candidate of invalidCases) {
    const validation = registry.validateCustomPreset(candidate);
    assert.equal(validation.ok, false, `expected validation failure for ${JSON.stringify(candidate)}`);
    assert.ok(validation.issues.length > 0);
    await assert.rejects(
      registry.saveCustomPreset(candidate, { scopeKey: SCOPE, source: 'owner' }),
      isAgentErrorWithCode(PRESET_ERROR_CODES.INVALID),
    );
  }

  const validateAction = await registry.domainEntry('fishing', { action: 'validate', manifest: invalidCases[4] }, makeContext());
  assert.equal(validateAction.ok, false);
  assert.equal(validateAction.action, 'validate');
  assert.equal(validateAction.error?.code, PRESET_ERROR_CODES.INVALID);
  assert.ok((validateAction.validation?.issues.length ?? 0) > 0);

  const rejected = await registry.domainEntry('fishing', { action: 'save', manifest: invalidCases[1] }, makeContext());
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error?.code, PRESET_ERROR_CODES.INVALID);
  assert.deepEqual(await registry.listPresets({ scopeKey: SCOPE, category: 'fishing' }).then((entries) => entries.filter((entry) => !entry.builtin)), []);
});

void test('enable, disable, delete, export and import work with versioning and built-in protection', async () => {
  const { registry } = createHarness();
  const saved = await registry.saveCustomPreset(VALID_INPUT, { scopeKey: SCOPE, source: 'owner' });
  assert.equal(saved.preset.source, 'owner');
  assert.equal(saved.preset.enabled, true);

  const disabled = await registry.disablePreset('mc_fishing_1', { scopeKey: SCOPE });
  assert.equal(disabled.manifest.enabled, false);
  const blocked = await registry.domainEntry('fishing', { preset: 'mc_fishing_1' }, makeContext());
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error?.code, PRESET_ERROR_CODES.DISABLED);

  const defaultList = await registry.listPresets({ scopeKey: SCOPE, category: 'fishing' });
  assert.equal(defaultList.some((entry) => entry.manifest.id === 'mc_fishing_1'), false);
  const allList = await registry.listPresets({ scopeKey: SCOPE, category: 'fishing', includeDisabled: true });
  assert.ok(allList.some((entry) => entry.manifest.id === 'mc_fishing_1' && !entry.manifest.enabled));

  await assert.rejects(registry.disablePreset('mc_fishing_default', { scopeKey: SCOPE }), isAgentErrorWithCode(PRESET_ERROR_CODES.CONFLICT));
  await assert.rejects(registry.enablePreset('mc_fishing_default', { scopeKey: SCOPE }), isAgentErrorWithCode(PRESET_ERROR_CODES.CONFLICT));
  const enabled = await registry.enablePreset('mc_fishing_1', { scopeKey: SCOPE });
  assert.equal(enabled.manifest.enabled, true);
  const runnable = await registry.domainEntry('fishing', { preset: 'mc_fishing_1' }, makeContext());
  assert.equal(runnable.ok, true, JSON.stringify(runnable.error));

  const exported = await registry.exportPreset('mc_fishing_1', { scopeKey: SCOPE });
  assert.equal(exported.format, 'mc-agent-preset');
  assert.equal(exported.formatVersion, 1);
  assert.equal(exported.preset.name, 'mc_fishing_1');
  assert.equal(exported.exportId, 'fake-export-1');

  const imported = await registry.importPreset(exported, { scopeKey: SCOPE, source: 'ai', asName: 'mc_fishing_2' });
  assert.equal(imported.created, true);
  assert.equal(imported.preset.name, 'mc_fishing_2');
  assert.equal(imported.preset.version, 1);
  assert.equal(imported.preset.source, 'ai');
  assert.notEqual(await registry.getPreset('mc_fishing_2', { scopeKey: SCOPE }), null);

  const builtinExport = await registry.exportPreset('mc_fishing_default', { scopeKey: SCOPE });
  await assert.rejects(
    registry.importPreset(builtinExport, { scopeKey: SCOPE, source: 'ai' }),
    isAgentErrorWithCode(PRESET_ERROR_CODES.CONFLICT),
  );
  const importedBuiltin = await registry.importPreset(builtinExport, { scopeKey: SCOPE, source: 'owner', asName: 'mc_fishing_3' });
  assert.equal(importedBuiltin.preset.id, 'mc_fishing_3');
  assert.equal(importedBuiltin.preset.source, 'owner');
  assert.equal(importedBuiltin.preset.version, 1);

  await assert.rejects(
    registry.importPreset(exported, { scopeKey: SCOPE, source: 'ai', asName: 'mc_fishing_2' }),
    isAgentErrorWithCode(PRESET_ERROR_CODES.CONFLICT),
  );
  const overwritten = await registry.importPreset(exported, { scopeKey: SCOPE, source: 'ai', asName: 'mc_fishing_2', overwrite: true });
  assert.equal(overwritten.preset.version, 2);
  assert.equal(overwritten.previousVersion, 1);
  await assert.rejects(
    registry.importPreset(exported, { scopeKey: SCOPE, source: 'ai', asName: 'mc_fishing_default', overwrite: true }),
    isAgentErrorWithCode(PRESET_ERROR_CODES.CONFLICT),
  );
  await assert.rejects(
    registry.importPreset({ format: 'other-format', preset: exported.preset }, { scopeKey: SCOPE, source: 'ai' }),
    isAgentErrorWithCode(PRESET_ERROR_CODES.INVALID),
  );

  assert.equal(await registry.deletePreset('mc_fishing_2', { scopeKey: SCOPE }), true);
  assert.equal(await registry.getPreset('mc_fishing_2', { scopeKey: SCOPE }), null);
  assert.equal(await registry.deletePreset('mc_fishing_2', { scopeKey: SCOPE }), false);
  await assert.rejects(registry.deletePreset('mc_fishing_default', { scopeKey: SCOPE }), isAgentErrorWithCode(PRESET_ERROR_CODES.CONFLICT));

  const domainExported = await registry.domainEntry('fishing', { action: 'export', preset: 'mc_fishing_1' }, makeContext());
  assert.equal(domainExported.ok, true);
  assert.ok(domainExported.exportDocument);
  const domainImported = await registry.domainEntry(
    'fishing',
    { action: 'import', document: domainExported.exportDocument, asName: 'mc_fishing_9', source: 'ai' },
    makeContext(),
  );
  assert.equal(domainImported.ok, true, JSON.stringify(domainImported.error));
  assert.equal(domainImported.preset, 'mc_fishing_9');
  const domainDeleted = await registry.domainEntry('fishing', { action: 'delete', preset: 'mc_fishing_9' }, makeContext());
  assert.equal(domainDeleted.ok, true);
  assert.equal(domainDeleted.deleted, true);
  const domainConflict = await registry.domainEntry('fishing', { action: 'delete', preset: 'mc_fishing_default' }, makeContext());
  assert.equal(domainConflict.ok, false);
  assert.equal(domainConflict.error?.code, PRESET_ERROR_CODES.CONFLICT);

  // Importing through the domain rejects a manifest from another category.
  const crossCategory = await registry.domainEntry(
    'fishing',
    { action: 'save', manifest: { ...VALID_INPUT, name: 'mc_cooking_1', category: 'cooking' } },
    makeContext(),
  );
  assert.equal(crossCategory.ok, false);
  assert.equal(crossCategory.error?.code, PRESET_ERROR_CODES.INVALID);
});

/* -------------------------------------------------------------------------- */
/* Sandbox runtime                                                            */
/* -------------------------------------------------------------------------- */

void test('sandbox runs async scripts with params, allowlisted tools and safe logs', async () => {
  const sandbox = createPresetSandbox();
  const invokerBox = createFakeInvoker((toolName, args) => (toolName === 'mc_use'
    ? { ok: true, echo: args }
    : { ok: true, tool: toolName }));
  const gateway = createSandboxToolGateway({ invoker: invokerBox.invoker, allowedTools: ['mc_use', 'mc_status'], maxCalls: 5 });
  const sink: string[] = [];
  const loggingSandbox = createPresetSandbox({
    onLog: (message) => {
      sink.push(message);
    },
  });
  const result = await loggingSandbox.run({
    source: [
      'async function (mc, params, ctx, config) {',
      '  mc.log("starting " + params.attempt);',
      '  const status = await mc.status({});',
      '  const used = await mc.use({ item: config.rod, attempt: params.attempt });',
      '  const viaCall = await mc.call("mc_status", {});',
      '  return JSON.stringify({ status, used, viaCall, params, ctxTrace: ctx.traceId, tools: mc.tools, config });',
      '}',
    ].join('\n'),
    apiVersion: 1,
    params: { attempt: 2 },
    config: { rod: 'fishing_rod' },
    ctx: makeContext(),
    timeoutMs: 2000,
    maxSteps: 5,
    gateway,
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.ok(result.logs?.includes('starting 2'));
  assert.ok(sink.includes('starting 2'));
  assert.equal(result.stats?.calls, 3);
  assert.equal(invokerBox.calls.length, 3);
  assert.deepEqual(invokerBox.calls[0]?.args, {});

  const payload = parseJsonValue(result.value);
  assert.deepEqual(payload['params'], { attempt: 2 });
  assert.deepEqual(payload['tools'], ['mc_use', 'mc_status']);
  assert.deepEqual(payload['config'], { rod: 'fishing_rod' });
  assert.equal(payload['ctxTrace'], 'trace-1');
  const used = payload['used'];
  assert.ok(isPresetRecord(used));
  assert.deepEqual(used['echo'], { item: 'fishing_rod', attempt: 2 });
  const viaCall = payload['viaCall'];
  assert.ok(isPresetRecord(viaCall));
  assert.equal(viaCall['tool'], 'mc_status');

  // Expression form.
  const expression = await sandbox.run({
    source: 'params.a + params.b',
    apiVersion: 1,
    params: { a: 2, b: 3 },
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(expression.ok, true);
  assert.equal(expression.value, 5);

  // Async IIFE form with global access.
  const iife = await sandbox.run({
    source: '(async () => { const r = await mc.call("mc_status", {}); return r.tool + ":" + params.tag; })()',
    apiVersion: 1,
    params: { tag: 'iife' },
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(iife.ok, true, JSON.stringify(iife.error));
  assert.equal(iife.value, 'mc_status:iife');

  // Arrow function form.
  const arrow = await sandbox.run({
    source: 'async (mc, params) => (await mc.status({})).tool',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(arrow.ok, true, JSON.stringify(arrow.error));
  assert.equal(arrow.value, 'mc_status');

  // Tool failures surface as structured errors; the script may catch them.
  const failingInvoker = createFakeInvoker(() => {
    throw new AgentError('ACTION_FAILED', 'tool exploded');
  });
  const failingGateway = createSandboxToolGateway({ invoker: failingInvoker.invoker, allowedTools: ['mc_status'] });
  const caught = await sandbox.run({
    source: 'async (mc) => { try { await mc.status({}); return "unexpected"; } catch (error) { mc.log(error.code); return error.code; } }',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway: failingGateway,
    timeoutMs: 1000,
  });
  assert.equal(caught.ok, true, JSON.stringify(caught.error));
  assert.equal(caught.value, 'ACTION_FAILED');
  assert.ok(caught.logs?.includes('ACTION_FAILED'));

  // A runtime instance may bind a default gateway; runs without any gateway fail closed.
  const boundGateway = createSandboxToolGateway({ invoker: invokerBox.invoker, allowedTools: ['mc_status'] });
  const boundSandbox = createPresetSandbox({ gateway: boundGateway, defaultTimeoutMs: 500 });
  const bound = await boundSandbox.run({
    source: 'async (mc) => (await mc.status({})).tool',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
  });
  assert.equal(bound.ok, true, JSON.stringify(bound.error));
  assert.equal(bound.value, 'mc_status');
  const noGateway = await sandbox.run({
    source: '1 + 1',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
  });
  assert.equal(noGateway.ok, false);
  assert.equal(noGateway.error?.code, PRESET_ERROR_CODES.UNSUPPORTED);
});

void test('sandbox rejects non-allowlisted tools and blocks process/require/import/eval escape attempts', async () => {
  const sandbox = createPresetSandbox();
  const invokerBox = createFakeInvoker();
  const gateway = createSandboxToolGateway({ invoker: invokerBox.invoker, allowedTools: ['mc_status'] });

  await assert.rejects(
    gateway.call('mc_dig', {}, makeContext()),
    isAgentErrorWithCode(PRESET_ERROR_CODES.SANDBOX_VIOLATION),
  );
  assert.equal(invokerBox.calls.length, 0);

  const denied = await sandbox.run({
    source: 'async function (mc) { return await mc.call("mc_use", {}); }',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, PRESET_ERROR_CODES.SANDBOX_VIOLATION);
  assert.equal(invokerBox.calls.length, 0);

  // Sugar methods exist only for allowlisted tools.
  const sugar = await sandbox.run({
    source: 'typeof mc.status + "," + typeof mc.use',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(sugar.ok, true);
  assert.equal(sugar.value, 'function,undefined');

  const probes: readonly string[] = [
    'typeof process',
    'typeof require',
    'typeof module',
    'typeof fetch',
    'typeof setTimeout',
    'typeof console',
    'typeof Buffer',
  ];
  for (const probe of probes) {
    const probeResult = await sandbox.run({
      source: probe,
      apiVersion: 1,
      params: {},
      ctx: makeContext(),
      gateway,
      timeoutMs: 1000,
    });
    assert.equal(probeResult.ok, true, `${probe}: ${JSON.stringify(probeResult.error)}`);
    assert.equal(probeResult.value, 'undefined', probe);
  }

  for (const forbidden of [
    "import('node:fs')",
    "eval('1 + 1')",
    "new Function('return 1')()",
    'globalThis.constructor.constructor("return process")()',
    'mc.call.constructor("return process")()',
  ]) {
    const forbiddenResult = await sandbox.run({
      source: forbidden,
      apiVersion: 1,
      params: {},
      ctx: makeContext(),
      gateway,
      timeoutMs: 1000,
    });
    assert.equal(forbiddenResult.ok, false, forbidden);
  }

  // Frozen params: assignments fail in strict mode and never leak.
  const mutate = await sandbox.run({
    source: '(function () { "use strict"; params.x = 99; return params.x; })()',
    apiVersion: 1,
    params: { x: 1 },
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(mutate.ok, false);

  // Values returned by host tools are re-created in the context realm, so
  // their constructors are context intrinsics and Function code generation is disabled.
  const hostRealm = await sandbox.run({
    source: 'async () => { const r = await mc.status({}); return r.constructor === Object && mc.call.constructor === Function; }',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(hostRealm.ok, true, JSON.stringify(hostRealm.error));
  assert.equal(hostRealm.value, true);
  const hostEscape = await sandbox.run({
    source: 'async () => { const r = await mc.status({}); return typeof r.constructor.constructor("return process")(); }',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(hostEscape.ok, false);
  assert.match(hostEscape.error?.message ?? '', /Code generation from strings disallowed/);

  // Custom thenables are adopted inside the context with context-realm resolve functions.
  const thenableRealm = await sandbox.run({
    source: '({ then: function (resolve) { resolve(resolve.constructor === Function); } })',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(thenableRealm.ok, true, JSON.stringify(thenableRealm.error));
  assert.equal(thenableRealm.value, true);
  const thenableEscape = await sandbox.run({
    source: '({ then: function (resolve) { resolve(typeof resolve.constructor("return process")()); } })',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(thenableEscape.ok, false);
});

void test('sandbox enforces timeouts, call budgets, cancellation and rejects invalid sources', async () => {
  const sandbox = createPresetSandbox({ defaultTimeoutMs: 200 });
  const invokerBox = createFakeInvoker((toolName) => ({ ok: true, tool: toolName }));
  const gateway = createSandboxToolGateway({ invoker: invokerBox.invoker, allowedTools: ['mc_status'] });

  const syncLoop = await sandbox.run({
    source: '(() => { while (true) {} })()',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 50,
  });
  assert.equal(syncLoop.ok, false);
  assert.equal(syncLoop.error?.code, PRESET_ERROR_CODES.TIMEOUT);

  // Synchronous loops inside a callable source are also interrupted by the vm timeout.
  const asyncLoop = await sandbox.run({
    source: 'async function () { while (true) {} }',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 50,
  });
  assert.equal(asyncLoop.ok, false);
  assert.equal(asyncLoop.error?.code, PRESET_ERROR_CODES.TIMEOUT);

  const pending = await sandbox.run({
    source: 'async function () { await new Promise(function () {}); }',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 40,
  });
  assert.equal(pending.ok, false);
  assert.equal(pending.error?.code, PRESET_ERROR_CODES.TIMEOUT);

  const budget = await sandbox.run({
    source: 'async function (mc) { await mc.call("mc_status", {}); await mc.call("mc_status", {}); await mc.call("mc_status", {}); return "done"; }',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
    maxSteps: 2,
  });
  assert.equal(budget.ok, false);
  assert.equal(budget.error?.code, PRESET_ERROR_CODES.BUDGET_EXCEEDED);
  assert.equal(budget.stats?.calls, 3);
  assert.equal(invokerBox.calls.length, 2);

  const gatewayBudget = createSandboxToolGateway({ invoker: invokerBox.invoker, allowedTools: ['mc_status'], maxCalls: 1 });
  await gatewayBudget.call('mc_status', {}, makeContext());
  await assert.rejects(
    gatewayBudget.call('mc_status', {}, makeContext()),
    isAgentErrorWithCode(PRESET_ERROR_CODES.BUDGET_EXCEEDED),
  );
  assert.equal(gatewayBudget.callCount, 1);

  const syntax = await sandbox.run({
    source: 'async function ( {',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(syntax.ok, false);
  assert.equal(syntax.error?.code, PRESET_ERROR_CODES.INVALID);

  const multiStatement = await sandbox.run({
    source: 'const x = 1; x + 1;',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(multiStatement.ok, false);
  assert.equal(multiStatement.error?.code, PRESET_ERROR_CODES.INVALID);

  const emptySource = await sandbox.run({
    source: '   ',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(emptySource.ok, false);
  assert.equal(emptySource.error?.code, PRESET_ERROR_CODES.INVALID);

  const wrongVersion = await sandbox.run({
    source: '1 + 1',
    apiVersion: 2,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(wrongVersion.ok, false);
  assert.equal(wrongVersion.error?.code, PRESET_ERROR_CODES.UNSUPPORTED);

  const thrownError = await sandbox.run({
    source: '(() => { throw new Error("plain failure"); })()',
    apiVersion: 1,
    params: {},
    ctx: makeContext(),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(thrownError.ok, false);
  assert.equal(thrownError.error?.code, PRESET_ERROR_CODES.EXECUTION_FAILED);
  assert.equal(thrownError.error.message, 'plain failure');

  // Cancellation while a never-settling promise is pending.
  const controller = new AbortController();
  const pendingRun = sandbox.run({
    source: 'async function () { await new Promise(function () {}); }',
    apiVersion: 1,
    params: {},
    ctx: makeContext({ signal: controller.signal }),
    gateway,
    timeoutMs: 5000,
  });
  setTimeout(() => {
    controller.abort();
  }, 20);
  const cancelled = await pendingRun;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error?.code, PRESET_ERROR_CODES.CANCELLED);

  // Cancellation reaches an in-flight gateway call.
  let observedSignal: AbortSignal | undefined;
  const slowInvoker = createFakeInvoker(async (_toolName, _args, ctx) => {
    observedSignal = ctx.signal;
    await new Promise<never>((_resolve, reject) => {
      ctx.signal?.addEventListener('abort', () => {
        reject(new Error('aborted while waiting'));
      }, { once: true });
    });
    return { ok: true };
  });
  const slowGateway = createSandboxToolGateway({ invoker: slowInvoker.invoker, allowedTools: ['mc_status'] });
  const timeoutController = new AbortController();
  const timeoutRun = sandbox.run({
    source: 'async function (mc) { return await mc.call("mc_status", {}); }',
    apiVersion: 1,
    params: {},
    ctx: makeContext({ signal: timeoutController.signal }),
    gateway: slowGateway,
    timeoutMs: 5000,
  });
  setTimeout(() => {
    timeoutController.abort();
  }, 20);
  const timeoutCancelled = await timeoutRun;
  assert.equal(timeoutCancelled.ok, false);
  assert.equal(timeoutCancelled.error?.code, PRESET_ERROR_CODES.CANCELLED);
  assert.equal(observedSignal?.aborted, true);

  // Pre-aborted context short-circuits before any evaluation.
  const preAborted = new AbortController();
  preAborted.abort();
  const immediate = await sandbox.run({
    source: '1 + 1',
    apiVersion: 1,
    params: {},
    ctx: makeContext({ signal: preAborted.signal }),
    gateway,
    timeoutMs: 1000,
  });
  assert.equal(immediate.ok, false);
  assert.equal(immediate.error?.code, PRESET_ERROR_CODES.CANCELLED);
});

/* -------------------------------------------------------------------------- */
/* Sandbox presets through the registry                                       */
/* -------------------------------------------------------------------------- */

void test('custom sandbox presets execute through the registry with category allowlist and budgets', async () => {
  const { registry, invokerBox } = createHarness({
    handler: (toolName, args) => ({ ok: true, tool: toolName, args }),
  });
  const manifest = {
    name: 'mc_fishing_1',
    category: 'fishing',
    description: 'Sandbox fishing probe.',
    paramsSchema: {
      type: 'object',
      properties: { casts: { type: 'integer', default: 2, minimum: 1, maximum: 5 } },
      additionalProperties: false,
    },
    implementation: {
      kind: 'sandbox',
      language: 'javascript',
      apiVersion: 1,
      timeoutMs: 1000,
      maxSteps: 4,
      source: [
        'async function (mc, params, ctx, config) {',
        '  const seen = [];',
        '  for (let i = 0; i < params.casts; i += 1) { seen.push(await mc.status({ i })); }',
        '  mc.log("casts=" + params.casts);',
        '  return { rods: config.rod, seen: seen.length, traceId: ctx.traceId };',
        '}',
      ].join('\n'),
    },
  };
  const saved = await registry.saveCustomPreset(manifest, { scopeKey: SCOPE, source: 'ai' });
  assert.equal(saved.preset.version, 1);
  assert.equal(saved.preset.implementation.kind, 'sandbox');

  const executed = await registry.domainEntry('fishing', { preset: 'mc_fishing_1', args: { casts: 2 } }, makeContext());
  assert.equal(executed.ok, true, JSON.stringify(executed.error));
  assert.equal(executed.execution?.kind, 'sandbox');
  assert.equal(executed.execution.preset, 'mc_fishing_1');
  assert.equal(executed.execution.steps, undefined);
  assert.equal(invokerBox.calls.length, 2);
  assert.ok(executed.logs?.includes('casts=2'));
  assert.ok(isPresetRecord(executed.result));
  assert.equal(executed.result['rods'], 'fishing_rod');
  assert.equal(executed.result['seen'], 2);
  assert.equal(executed.result['traceId'], 'trace-1');
  assert.equal(executed.steps, undefined);

  // A tool outside the category API (mc_dig) is rejected before invocation.
  const rogue = await registry.saveCustomPreset(
    {
      ...manifest,
      name: 'mc_fishing_2',
      implementation: {
        kind: 'sandbox',
        language: 'javascript',
        apiVersion: 1,
        source: 'async function (mc) { return await mc.call("mc_dig", {}); }',
      },
    },
    { scopeKey: SCOPE, source: 'ai' },
  );
  assert.equal(rogue.preset.version, 1);
  const denied = await registry.domainEntry('fishing', { preset: 'mc_fishing_2' }, makeContext());
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, PRESET_ERROR_CODES.SANDBOX_VIOLATION);
  assert.equal(invokerBox.calls.length, 2);

  // Invalid params never reach the sandbox.
  const wrong = await registry.domainEntry('fishing', { preset: 'mc_fishing_1', args: { casts: 'many' } }, makeContext());
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error?.code, PRESET_ERROR_CODES.INVALID);

  // casts=5 is schema-valid, but the preset's maxSteps=4 stops the fifth call.
  const overBudget = await registry.domainEntry('fishing', { preset: 'mc_fishing_1', args: { casts: 5 } }, makeContext());
  assert.equal(overBudget.ok, false);
  assert.equal(overBudget.error?.code, PRESET_ERROR_CODES.BUDGET_EXCEEDED);

  // Missing execution ports produce a structured unsupported error.
  const bare = createPresetRegistry({
    repository: createMemoryPresetRepository(),
    clock: createFakeClock(),
    ids: createFakeIds(),
  });
  const noInvoker = await bare.domainEntry('fishing', { preset: 'mc_fishing_default' }, makeContext());
  assert.equal(noInvoker.ok, false);
  assert.equal(noInvoker.error?.code, PRESET_ERROR_CODES.UNSUPPORTED);
});

/* -------------------------------------------------------------------------- */
/* PostgreSQL repository integration                                          */
/* -------------------------------------------------------------------------- */

const integrationUrl = process.env['MC_AGENT_TEST_DATABASE_URL'];
const integrationOptions = {
  skip: integrationUrl === undefined ? 'MC_AGENT_TEST_DATABASE_URL is not configured' : false,
  timeout: 30_000,
};

void test('PostgreSQL preset repository upserts, versions, enables, deletes and isolates scopes', integrationOptions, async () => {
  assert.ok(integrationUrl !== undefined, 'MC_AGENT_TEST_DATABASE_URL must be configured');
  const pool = createPostgresPool({ connectionString: integrationUrl, max: 2 });
  const prefix = `preset-test-${randomUUID()}`;
  const scopeA = `${prefix}|a`;
  const scopeB = `${prefix}|b`;
  const name = 'mc_fishing_1';
  const sqlPool: SqlQueryable = pool;
  const repo = createPostgresPresetRepository(sqlPool);
  try {
    await applyPostgresMigrations(sqlPool);
    const tables = await sqlPool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('agent_presets', 'agent_preset_versions') ORDER BY table_name",
    );
    assert.deepEqual(tables.rows.map((row) => row.table_name), ['agent_preset_versions', 'agent_presets']);
    const migrations = await sqlPool.query<{ name: string }>(
      "SELECT name FROM mca_schema_migrations WHERE name = '003_preset_schema.sql'",
    );
    assert.equal(migrations.rows.length, 1);
    await applyPostgresMigrations(sqlPool); // idempotent

    const clockA = createFakeClock('2026-12-24T01:00:00.000Z');
    const registryA = createPresetRegistry({ repository: repo, clock: clockA, ids: createFakeIds() });
    const clockB = createFakeClock('2026-12-24T02:00:00.000Z');
    const registryB = createPresetRegistry({ repository: repo, clock: clockB, ids: createFakeIds() });
    const input: PresetManifestInput = {
      name,
      category: 'fishing',
      description: 'PG test preset v1.',
      paramsSchema: {
        type: 'object',
        properties: { casts: { type: 'integer', default: 1, minimum: 1 } },
      },
      implementation: {
        kind: 'declarative',
        steps: [
          { id: 'status', tool: 'mc_status', args: {} },
          { id: 'cast', tool: 'mc_use', args: { waitMs: '$params.casts' } },
        ],
      },
      tags: ['pg', 'test'],
      metadata: { note: 'integration' },
    };

    const v1 = await registryA.saveCustomPreset(input, { scopeKey: scopeA, source: 'ai' });
    assert.equal(v1.preset.version, 1);
    const rawV1 = await repo.get(scopeA, name);
    assert.ok(rawV1 !== null);
    assert.equal(rawV1.version, 1);
    assert.equal(rawV1.createdAt, '2026-12-24T01:00:00.000Z');
    assert.equal(rawV1.updatedAt, '2026-12-24T01:00:00.000Z');
    assert.equal(rawV1.source, 'ai');
    assert.equal(rawV1.enabled, true);
    assert.deepEqual(rawV1.paramsSchema, input.paramsSchema);
    assert.deepEqual(rawV1.implementation, input.implementation);
    assert.deepEqual(rawV1.tags, ['pg', 'test']);
    assert.deepEqual(rawV1.metadata, { note: 'integration' });
    assert.equal(rawV1.owner, undefined);

    // list returns only this scope's presets.
    const listA = await repo.list(scopeA);
    assert.deepEqual(listA.map((record) => record.name), [name]);
    assert.deepEqual(await repo.list(scopeB), []);
    assert.equal(await repo.get(scopeB, name), null);

    // Same preset id in another scope is independent.
    const b1 = await registryB.saveCustomPreset(
      { ...input, description: 'PG test preset in scope B.' },
      { scopeKey: scopeB, source: 'owner' },
    );
    assert.equal(b1.preset.version, 1);
    assert.equal(b1.preset.createdAt, '2026-12-24T02:00:00.000Z');
    const listB = await repo.list(scopeB);
    assert.equal(listB.length, 1);
    assert.equal(listB[0]?.source, 'owner');
    assert.equal(listB[0].description, 'PG test preset in scope B.');
    assert.equal((await repo.get(scopeA, name))?.description, 'PG test preset v1.');

    // Updating via the registry increments the version and archives the old one.
    clockA.advance(60_000);
    const v2 = await registryA.saveCustomPreset(
      { ...input, description: 'PG test preset v2.' },
      { scopeKey: scopeA, source: 'owner' },
    );
    assert.equal(v2.preset.version, 2);
    assert.equal(v2.previousVersion, 1);
    assert.equal(v2.preset.createdAt, '2026-12-24T01:00:00.000Z');
    assert.equal(v2.preset.updatedAt, '2026-12-24T01:01:00.000Z');
    const rawV2 = await repo.get(scopeA, name);
    assert.ok(rawV2 !== null);
    assert.equal(rawV2.version, 2);
    assert.equal(rawV2.description, 'PG test preset v2.');
    assert.equal(rawV2.source, 'owner');
    assert.equal(rawV2.createdAt, '2026-12-24T01:00:00.000Z');
    assert.equal(rawV2.updatedAt, '2026-12-24T01:01:00.000Z');

    const versions = await repo.listVersions?.(scopeA, name);
    assert.deepEqual(versions?.map((record) => record.version), [1]);
    const archivedV1 = await repo.getVersion?.(scopeA, name, 1);
    assert.equal(archivedV1?.description, 'PG test preset v1.');
    assert.equal(archivedV1.source, 'ai');
    const currentV2 = await repo.getVersion?.(scopeA, name, 2);
    assert.equal(currentV2?.description, 'PG test preset v2.');
    assert.equal(await repo.getVersion?.(scopeA, name, 99), null);

    // Disable / enable update the current row without bumping the version.
    const disabled = await repo.setEnabled(scopeA, name, false);
    assert.equal(disabled?.enabled, false);
    assert.equal(disabled.version, 2);
    const fetchedDisabled = await repo.get(scopeA, name);
    assert.equal(fetchedDisabled?.enabled, false);
    const hidden = await registryA.listPresets({ scopeKey: scopeA, category: 'fishing' });
    assert.equal(hidden.some((entry) => entry.manifest.id === name), false);
    const included = await registryA.listPresets({ scopeKey: scopeA, category: 'fishing', includeDisabled: true });
    assert.equal(included.find((entry) => entry.manifest.id === name)?.manifest.enabled, false);
    const reenabled = await repo.setEnabled(scopeA, name, true);
    assert.equal(reenabled?.enabled, true);
    assert.equal((await repo.get(scopeA, name))?.enabled, true);

    // Empty / unknown lookups.
    assert.equal(await repo.setEnabled(scopeA, 'mc_fishing_missing', true), null);
    assert.equal(await repo.get(scopeA, 'mc_fishing_missing'), null);
    assert.equal(await repo.delete(scopeA, 'mc_fishing_missing'), false);

    // Built-in sources are refused before touching the database.
    await assert.rejects(
      repo.upsert(scopeA, { ...v2.preset, name: 'mc_fishing_builtin_copy', id: 'mc_fishing_builtin_copy', source: 'builtin' }),
      isAgentErrorWithCode(PRESET_ERROR_CODES.INVALID),
    );

    // Delete archives the current revision and respects scope isolation.
    assert.equal(await repo.delete(scopeA, name), true);
    assert.equal(await repo.get(scopeA, name), null);
    assert.equal(await repo.delete(scopeA, name), false);
    assert.equal(await repo.setEnabled(scopeA, name, true), null);
    const versionsAfterDelete = await repo.listVersions?.(scopeA, name);
    assert.deepEqual(versionsAfterDelete?.map((record) => record.version), [2, 1]);
    assert.equal((await repo.get(scopeB, name))?.description, 'PG test preset in scope B.');
    assert.equal((await repo.list(scopeB)).length, 1);

    // Registry-level list after deletion only shows built-ins.
    const afterDelete = await registryA.listPresets({ scopeKey: scopeA, category: 'fishing' });
    assert.equal(afterDelete.every((entry) => entry.builtin), true);
  } finally {
    await sqlPool.query('DELETE FROM agent_presets WHERE scope_key LIKE $1', [`${prefix}%`]);
    await sqlPool.query('DELETE FROM agent_preset_versions WHERE scope_key LIKE $1', [`${prefix}%`]);
    await pool.end();
  }
});
