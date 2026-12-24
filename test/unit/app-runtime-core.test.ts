import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';

import type { ActionContext, SessionIdentity } from '../../src/ports/session.ts';
import type { AdapterContextPort } from '../../src/ports/context.ts';
import type { EnvPort, HttpResponsePort, PlatformPorts } from '../../src/ports/platform.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import {
  createProcessCore,
  type OpenDatabaseOptions,
  type ProcessCoreOptions,
  type SqlPoolLike,
} from '../../src/app/index.ts';
import {
  PRESET_ERROR_CODES,
  presetScopeKey,
  type PresetCategoryManifest,
  type PresetManifest,
  type PresetRepository,
  type PresetToolInvoker,
  clonePresetManifest,
} from '../../src/modules/automation/index.ts';
import {
  scopeKey as memoryScopeKey,
  type MemoryModule,
  type MemoryScope,
} from '../../src/modules/memory/index.ts';
import {
  createUnavailableCompatContextAdapter,
} from '../../src/runtime/adapters/compat-context.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import {
  type PgQueryResult,
} from '../../src/runtime/storage/postgres.ts';

/* -------------------------------------------------------------------------- */
/* Test doubles                                                               */
/* -------------------------------------------------------------------------- */

function createEnv(values: Record<string, string | undefined> = {}): EnvPort {
  return { get: (name: string): string | undefined => values[name] };
}

interface FakeMemory {
  readonly memory: MemoryModule;
  readonly disposeCount: () => number;
}

function createFakeMemory(): FakeMemory {
  let disposeCount = 0;
  const memory = {
    dispose: (): Promise<void> => {
      disposeCount += 1;
      return Promise.resolve();
    },
  } as unknown as MemoryModule;
  return { memory, disposeCount: () => disposeCount };
}

function clonePreset(preset: PresetManifest): PresetManifest {
  return clonePresetManifest(preset);
}

function createFakePresetRepository(): PresetRepository {
  const presets = new Map<string, PresetManifest>();
  const storageKey = (scopeKey: string, name: string): string => `${scopeKey}\u0000${name}`;
  return {
    list(scopeKey: string): Promise<PresetManifest[]> {
      const prefix = `${scopeKey}\u0000`;
      return Promise.resolve(
        [...presets.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([, preset]) => clonePreset(preset)),
      );
    },
    get(scopeKey: string, name: string): Promise<PresetManifest | null> {
      const found = presets.get(storageKey(scopeKey, name));
      return Promise.resolve(found === undefined ? null : clonePreset(found));
    },
    upsert(scopeKey: string, preset: PresetManifest): Promise<void> {
      presets.set(storageKey(scopeKey, preset.name), clonePreset(preset));
      return Promise.resolve();
    },
    delete(scopeKey: string, name: string): Promise<boolean> {
      return Promise.resolve(presets.delete(storageKey(scopeKey, name)));
    },
    setEnabled(scopeKey: string, name: string, enabled: boolean): Promise<PresetManifest | null> {
      const found = presets.get(storageKey(scopeKey, name));
      if (found === undefined) return Promise.resolve(null);
      const updated: PresetManifest = { ...clonePreset(found), enabled };
      presets.set(storageKey(scopeKey, name), updated);
      return Promise.resolve(clonePreset(updated));
    },
  };
}

interface FakePool {
  readonly pool: SqlPoolLike;
  readonly calls: string[];
  readonly endCount: () => number;
}

interface FakePoolOptions {
  readonly applied?: readonly string[];
  readonly failWhen?: (sql: string) => boolean;
}

const ALL_MIGRATIONS = [
  '001_memory_schema.sql',
  '002_atlas_schema.sql',
  '003_preset_schema.sql',
  '004_map_cache_no_expiry.sql',
] as const;

function createFakePool(options: FakePoolOptions = {}): FakePool {
  const calls: string[] = [];
  let ends = 0;
  const applied = options.applied ?? ALL_MIGRATIONS;
  const pool: SqlPoolLike = {
    query: <T extends QueryResultRow = QueryResultRow>(text: string): Promise<PgQueryResult<T>> => {
      calls.push(text);
      if (options.failWhen?.(text) === true) {
        return Promise.reject(new Error('fake pool query failed'));
      }
      if (text.includes('SELECT name FROM mca_schema_migrations')) {
        const rows = applied.map((name) => ({ name }));
        return Promise.resolve({
          rows: rows as unknown as T[],
          rowCount: rows.length,
          command: 'SELECT',
          oid: 0,
          fields: [],
        });
      }
      return Promise.resolve({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] });
    },
    end: (): Promise<void> => {
      ends += 1;
      return Promise.resolve();
    },
  };
  return { pool, calls, endCount: () => ends };
}

const TEST_IDENTITY: SessionIdentity = {
  serverKey: 'runtime-core-test-server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'overworld',
};

function createActionContext(): ActionContext {
  return { identity: TEST_IDENTITY, traceId: 'runtime-core-test-trace' };
}

const EXTRA_CATEGORY: PresetCategoryManifest = {
  category: 'runtime_test',
  toolName: 'mc_runtime_test',
  title: 'Runtime test category',
  summary: 'Synthetic category used by the process core tests.',
  defaultFlow: [{ title: 'Probe', detail: 'Run the deterministic probe preset.' }],
  usage: ['Call `mc_runtime_test({ preset: "mc_runtime_test_1" })`.'],
  customGuide: ['Keep probe presets deterministic.'],
  configSchema: { type: 'object', properties: {} },
  configDefaults: {},
  api: [{ name: 'mc_status', summary: 'Read the current status.' }],
};

const EXTRA_BUILTIN_PRESET: PresetManifest = {
  id: 'mc_fishing_core_test',
  name: 'mc_fishing_core_test',
  category: 'fishing',
  version: 1,
  description: 'Extra built-in sandbox preset supplied to the process core.',
  paramsSchema: { type: 'object', properties: {} },
  implementation: {
    kind: 'sandbox',
    language: 'javascript',
    apiVersion: 1,
    source: '41 + 1',
  },
  source: 'builtin',
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function customPresetInput(name: string): Record<string, unknown> {
  return {
    name,
    category: 'fishing',
    description: 'Process core integration preset.',
    implementation: {
      kind: 'declarative',
      steps: [{ id: 'status', tool: 'mc_status', args: {} }],
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Pure unit tests (no PostgreSQL required)                                   */
/* -------------------------------------------------------------------------- */

void test('injected memory skips database bootstrap and closes idempotently', async () => {
  const fake = createFakeMemory();
  const env = createEnv();
  const core = await createProcessCore({ memory: fake.memory, env });

  assert.equal(core.platform.clock, nodePlatform.clock);
  assert.equal(core.platform.ids, nodePlatform.ids);
  assert.equal(core.platform.env, env);
  assert.equal(core.env, env);
  assert.equal(core.memory, fake.memory);
  assert.equal(core.db.pool, null);
  assert.equal(core.db.owned, false);
  assert.equal(core.db.connectionString, undefined);
  assert.deepEqual(core.db.appliedMigrations, []);
  assert.equal(core.memoryRepository, null);
  assert.equal(core.atlasRepository, null);
  assert.equal(core.presetRepository, null);
  assert.equal(core.presetRegistry, null);
  assert.equal(core.adapterContext, null);
  assert.equal(typeof core.presetSandbox.run, 'function');
  assert.equal(fake.disposeCount(), 0);

  const firstClose = core.close();
  const secondClose = core.close();
  assert.equal(firstClose, secondClose);
  await Promise.all([firstClose, secondClose]);
  await core.close();
  await core.db.close();
  assert.equal(fake.disposeCount(), 1);
});

void test('default platform and env fall back to nodePlatform', async () => {
  const fake = createFakeMemory();
  const core = await createProcessCore({ memory: fake.memory });
  assert.equal(core.platform, nodePlatform);
  assert.equal(core.env, nodePlatform.env);
  assert.equal(core.adapterContext, null);
  await core.close();
});

void test('ownsPool without a pool or opened database is rejected', async () => {
  const fake = createFakeMemory();
  await assert.rejects(
    createProcessCore({ memory: fake.memory, ownsPool: true, env: createEnv() }),
    (error: unknown): boolean => error instanceof AgentError && error.code === CODES.INVALID_ARGS,
  );
  assert.equal(fake.disposeCount(), 0);
});

void test('injected pool runs pending migrations and is closed only when owned', async () => {
  const fake = createFakeMemory();
  const fakePool = createFakePool({ applied: ['001_memory_schema.sql'] });
  const core = await createProcessCore({
    memory: fake.memory,
    pool: fakePool.pool,
    env: createEnv(),
    presetRepository: createFakePresetRepository(),
  });

  assert.equal(core.db.pool, fakePool.pool);
  assert.equal(core.db.owned, false);
  assert.equal(core.db.connectionString, undefined);
  assert.deepEqual(core.db.appliedMigrations, [
    '002_atlas_schema.sql',
    '003_preset_schema.sql',
    '004_map_cache_no_expiry.sql',
  ]);
  assert.ok(fakePool.calls.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS mca_schema_migrations')));
  assert.ok(fakePool.calls.some((sql) => sql.includes('agent_presets')));
  assert.ok(core.presetRegistry !== null);
  assert.ok(core.memoryRepository !== null);
  assert.ok(core.atlasRepository !== null);

  await core.close();
  await core.close();
  assert.equal(fakePool.endCount(), 0);
  assert.equal(fake.disposeCount(), 1);

  const owned = createFakePool();
  const ownedMemory = createFakeMemory();
  const ownedCore = await createProcessCore({
    memory: ownedMemory.memory,
    pool: owned.pool,
    ownsPool: true,
    env: createEnv(),
  });
  await ownedCore.close();
  await ownedCore.close();
  assert.equal(owned.endCount(), 1);
  assert.equal(ownedMemory.disposeCount(), 1);
});

void test('createProcessCore rolls back an opened pool when memory initialization fails', async () => {
  const env = createEnv({ MC_AGENT_EMBEDDING_MODE: 'local' });
  const fakePool = createFakePool({ failWhen: (sql) => sql.includes('memory_rag_vectors') });
  const seen: { options?: OpenDatabaseOptions } = {};
  const corePromise = createProcessCore({
    openDatabase: (openOptions: OpenDatabaseOptions): Promise<{
      pool: SqlPoolLike;
      connectionString: string;
      appliedMigrations: readonly string[];
    }> => {
      seen.options = openOptions;
      return Promise.resolve({
        pool: fakePool.pool,
        connectionString: 'postgresql://fake/process-core',
        appliedMigrations: ALL_MIGRATIONS,
      });
    },
    env,
  });

  await assert.rejects(corePromise, /fake pool query failed/);
  assert.equal(seen.options?.env, env);
  assert.equal(seen.options.connectionString, undefined);
  assert.equal(fakePool.endCount(), 1);
  assert.ok(fakePool.calls.some((sql) => sql.includes('memory_rag_vectors')));
});

void test('preset registry keeps built-in extensions and receives sandbox/execution wiring', async () => {
  const fake = createFakeMemory();
  const presetRepository = createFakePresetRepository();
  const invokedTools: string[] = [];
  const invoker: PresetToolInvoker = {
    invoke: (toolName: string): Promise<unknown> => {
      invokedTools.push(toolName);
      return Promise.resolve({ ok: true });
    },
  };
  const core = await createProcessCore({
    memory: fake.memory,
    env: createEnv(),
    presetRepository,
    presetExecution: { invoker },
    builtinCategories: [EXTRA_CATEGORY],
    builtinPresets: [EXTRA_BUILTIN_PRESET],
  });
  const registry = core.presetRegistry;
  assert.ok(registry !== null);
  assert.equal(core.presetRepository, presetRepository);

  const categoryNames = registry.listCategories().map((category) => category.category);
  assert.ok(categoryNames.includes('fishing'));
  assert.ok(categoryNames.includes('runtime_test'));
  assert.equal(registry.getBuiltinPreset('mc_fishing_core_test')?.name, 'mc_fishing_core_test');

  const ctx = createActionContext();
  const unitScope = presetScopeKey(ctx.identity);
  const skill = await registry.buildSkillDoc('fishing', { scopeKey: unitScope });
  assert.equal(skill.toolName, 'mc_fishing');
  assert.match(skill.markdown, /mc_fishing_core_test/);

  // The registry default execution deps must include both the process sandbox
  // and the injected invoker: the sandbox preset executes to 42.
  const executed = await registry.domainEntry('fishing', { preset: 'mc_fishing_core_test' }, ctx);
  assert.equal(executed.ok, true);
  assert.equal(executed.execution?.kind, 'sandbox');
  assert.equal(executed.execution.ok, true);
  assert.equal(executed.execution.result, 42);
  assert.deepEqual(invokedTools, []);

  const saved = await registry.saveCustomPreset({
    name: 'mc_runtime_test_1',
    category: 'runtime_test',
    description: 'Declarative preset in the extended category.',
    implementation: {
      kind: 'declarative',
      steps: [{ id: 'status', tool: 'mc_status', args: {} }],
    },
  }, { scopeKey: unitScope, source: 'ai' });
  assert.equal(saved.preset.category, 'runtime_test');
  const listed = await registry.listPresets({
    scopeKey: unitScope,
    category: 'runtime_test',
  });
  assert.deepEqual(listed.map((entry) => entry.manifest.name), ['mc_runtime_test_1']);

  const declarative = await registry.domainEntry('runtime_test', { preset: 'mc_runtime_test_1' }, ctx);
  assert.equal(declarative.ok, true);
  assert.equal(declarative.execution?.kind, 'declarative');
  assert.deepEqual(invokedTools, ['mc_status']);

  await core.close();
  assert.equal(fake.disposeCount(), 1);
});

void test('preset execution without an invoker fails explicitly instead of using a fake tool runtime', async () => {
  const fake = createFakeMemory();
  const core = await createProcessCore({
    memory: fake.memory,
    env: createEnv(),
    presetRepository: createFakePresetRepository(),
  });
  const registry = core.presetRegistry;
  assert.ok(registry !== null);
  const result = await registry.domainEntry('fishing', { preset: 'mc_fishing_default' }, createActionContext());
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, PRESET_ERROR_CODES.UNSUPPORTED);
  assert.equal(typeof core.presetSandbox.run, 'function');
  await core.close();
});

void test('close swallows cleanup failures and still ends the owned pool', async () => {
  let disposeCalls = 0;
  const memory = {
    dispose: (): Promise<void> => {
      disposeCalls += 1;
      return Promise.reject(new Error('memory dispose failed'));
    },
  } as unknown as MemoryModule;
  let adapterCloseCalls = 0;
  const adapter: AdapterContextPort & { close(): Promise<void> } = {
    ...createUnavailableCompatContextAdapter(),
    close: (): Promise<void> => {
      adapterCloseCalls += 1;
      return Promise.reject(new Error('adapter close failed'));
    },
  };
  const fakePool = createFakePool();
  const core = await createProcessCore({
    memory,
    pool: fakePool.pool,
    ownsPool: true,
    env: createEnv(),
    adapterContext: adapter,
  });

  await core.close();
  await core.close();
  await core.db.close();
  assert.equal(adapterCloseCalls, 1);
  assert.equal(disposeCalls, 1);
  assert.equal(fakePool.endCount(), 1);
});

void test('adapter context is built only when configured or explicitly injected', async () => {
  const fake = createFakeMemory();
  const env = createEnv();
  const requestedUrls: string[] = [];
  const platform: PlatformPorts = {
    ...nodePlatform,
    env,
    http: {
      fetch: (url: string): Promise<HttpResponsePort> => {
        requestedUrls.push(url);
        return Promise.resolve({
          ok: false,
          status: 503,
          arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(new ArrayBuffer(0)),
          text: (): Promise<string> => Promise.resolve(''),
          json: (): Promise<unknown> => Promise.resolve({}),
        });
      },
    },
  };

  const silent = await createProcessCore({ memory: fake.memory, platform });
  assert.equal(silent.adapterContext, null);
  assert.deepEqual(requestedUrls, []);
  await silent.close();

  const configured = await createProcessCore({
    memory: fake.memory,
    platform,
    adapterContext: { baseUrl: 'http://127.0.0.1:25595', cacheTtlMs: 0, timeoutMs: 1000 },
  });
  assert.ok(configured.adapterContext !== null);
  const status = await configured.adapterContext.availability();
  assert.equal(status.available, false);
  assert.deepEqual(requestedUrls, ['http://127.0.0.1:25595/context/v1/capabilities']);
  await configured.close();

  const injected = createUnavailableCompatContextAdapter();
  const custom = await createProcessCore({
    memory: fake.memory,
    env,
    adapterContext: injected,
  });
  assert.equal(custom.adapterContext, injected);
  await custom.close();

  const envConfigured = await createProcessCore({
    memory: fake.memory,
    platform: { ...platform, env: createEnv({ MC_AGENT_ADAPTER_CONTEXT_URL: 'http://127.0.0.1:25596' }) },
    env: createEnv({ MC_AGENT_ADAPTER_CONTEXT_URL: 'http://127.0.0.1:25596' }),
  });
  assert.ok(envConfigured.adapterContext !== null);
  const envStatus = await envConfigured.adapterContext.availability();
  assert.equal(envStatus.available, false);
  const lastRequestedUrl = requestedUrls[requestedUrls.length - 1];
  assert.equal(lastRequestedUrl, 'http://127.0.0.1:25596/context/v1/capabilities');
  await envConfigured.close();
});

void test('invalid adapter configuration still assembles an unavailable adapter without network I/O', async () => {
  const fake = createFakeMemory();
  let fetchCalls = 0;
  const platform: PlatformPorts = {
    ...nodePlatform,
    env: createEnv(),
    http: {
      fetch: (): Promise<never> => {
        fetchCalls += 1;
        return Promise.reject(new Error('network must not be reached'));
      },
    },
  };
  const core = await createProcessCore({
    memory: fake.memory,
    platform,
    adapterContext: { baseUrl: 'ftp://invalid.example' },
  });
  assert.ok(core.adapterContext !== null);
  const status = await core.adapterContext.availability();
  assert.equal(status.available, false);
  assert.equal(status.reason, 'invalid-endpoint');
  assert.equal(fetchCalls, 0);
  await core.close();
});

/* -------------------------------------------------------------------------- */
/* PostgreSQL integration test                                                */
/* -------------------------------------------------------------------------- */

const integrationUrl = process.env['MC_AGENT_TEST_DATABASE_URL'];
const integrationOptions = {
  skip: integrationUrl === undefined ? 'MC_AGENT_TEST_DATABASE_URL is not configured' : false,
  timeout: 30_000,
};

void test('createProcessCore assembles PostgreSQL memory, atlas, presets and closes idempotently', integrationOptions, async () => {
  assert.ok(integrationUrl !== undefined, 'MC_AGENT_TEST_DATABASE_URL must be configured');
  const options: ProcessCoreOptions = {
    connectionString: integrationUrl,
    embedding: { mode: 'local' },
    // Keep trimming from evicting another test's rows: the trim is a global cap.
    maxEntries: 100_000,
    env: createEnv(),
  };
  const core = await createProcessCore(options);
  const suffix = randomUUID();
  const scope: MemoryScope = { serverKey: `runtime-core-test-${suffix}`, dimension: 'overworld' };
  const memoryScope = memoryScopeKey(scope);
  const worldKey = `core-${suffix}`;
  const presetScope = memoryScope;
  const customPresetName = `mc_fishing_core_${suffix.replace(/-/g, '_')}`;
  const pool = core.db.pool;
  assert.ok(pool !== null);

  try {
    assert.equal(core.db.owned, true);
    assert.equal(core.db.connectionString, integrationUrl);

    const migrations = await pool.query<{ name: string }>(
      'SELECT name FROM mca_schema_migrations WHERE name = ANY($1::text[]) ORDER BY name',
      [ALL_MIGRATIONS],
    );
    assert.deepEqual(migrations.rows.map((row) => row.name), [...ALL_MIGRATIONS]);

    const memoryRepository = core.memoryRepository;
    const atlasRepository = core.atlasRepository;
    const registry = core.presetRegistry;
    assert.ok(memoryRepository !== null);
    assert.ok(atlasRepository !== null);
    assert.ok(registry !== null);
    await memoryRepository.ping();
    await atlasRepository.ping();

    const before = await core.memory.hub.stats({ scope });
    assert.equal(before.ok, true);
    assert.equal(before.domains.chests.source, 'postgres');

    const remembered = await core.memory.world.remember({
      key: worldKey,
      scope,
      category: 'runtime-core-test',
      value: { suffix },
      note: `runtime core integration ${suffix}`,
    });
    assert.equal(remembered.ok, true);
    const recalled = await core.memory.world.recall({ scope, key: worldKey });
    assert.equal(recalled.count, 1);
    assert.equal(recalled.entries[0]?.key, worldKey);

    const searched = await core.memory.hub.search({
      query: `runtime core integration ${suffix}`,
      scope,
      domains: ['world'],
      limit: 5,
    });
    assert.equal(searched.ok, true);
    assert.ok(searched.hits.some(
      (hit) => hit.domain === 'world' && hit.docId === `world:${memoryScope}:${worldKey}`,
    ));

    const categoryNames = registry.listCategories().map((category) => category.category);
    assert.ok(categoryNames.includes('fishing'));
    const skill = await registry.buildSkillDoc('fishing', { scopeKey: presetScope });
    assert.equal(skill.toolName, 'mc_fishing');
    assert.match(skill.markdown, /mc_fishing_default/);

    const saved = await registry.saveCustomPreset(customPresetInput(customPresetName), {
      scopeKey: presetScope,
      source: 'ai',
    });
    assert.equal(saved.preset.name, customPresetName);
    assert.equal(saved.preset.version, 1);
    const listed = await registry.listPresets({ scopeKey: presetScope, category: 'fishing' });
    assert.ok(listed.some((entry) => !entry.builtin && entry.manifest.name === customPresetName));

    const sandboxRun = await core.presetSandbox.run({
      source: 'params.x * 2',
      apiVersion: 1,
      params: { x: 21 },
      config: {},
      ctx: createActionContext(),
      gateway: {
        allowedTools: [],
        callCount: 0,
        call: (): Promise<never> => Promise.reject(new Error('sandbox gateway must not be called')),
      },
    });
    assert.equal(sandboxRun.ok, true);
    assert.equal(sandboxRun.value, 42);

    const ping = await pool.query<{ ok: number }>('SELECT 1 AS ok');
    assert.equal(ping.rows[0]?.ok, 1);
  } finally {
    try {
      await pool.query('DELETE FROM memory_world_entries WHERE scope_key = $1', [memoryScope]);
      await pool.query('DELETE FROM agent_presets WHERE scope_key = $1', [presetScope]);
      await pool.query('DELETE FROM agent_preset_versions WHERE scope_key = $1', [presetScope]);
    } finally {
      await core.close();
    }
  }

  await core.close();
  await core.db.close();
  await assert.rejects(pool.query('SELECT 1 AS ok'));
  assert.equal(core.adapterContext, null);
});
