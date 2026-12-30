/**
 * Process-level composition root core for the redesigned runtime.
 *
 * A `ProcessCore` owns everything that lives for the whole process:
 *  - the PostgreSQL pool and repositories (memory, atlas, presets);
 *  - the memory module (world/experience/incidents/chests/episodes/rag/hub);
 *  - the preset registry + sandbox (session layers bind the real tool invoker
 *    per call, e.g. via `bindToolRuntime({ presetRegistry, presetExecution })`);
 *  - the optional compat-mod adapter context (never enabled implicitly without
 *    an explicit URL, discovery hook or environment configuration).
 *
 * Sessions, HTTP/SSE servers, backends and tool runtimes are NOT created here.
 * The process core only wires process-wide singletons and can be shared by the
 * MCP, HTTP and DSH entry points. `close()` is idempotent: it flushes pending
 * memory work and closes the adapter context (if closable) and an owned pool.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { AdapterContextPort } from '../ports/context.ts';
import type { EnvPort, LoggerPort, PlatformPorts } from '../ports/platform.ts';
import { AgentError, CODES } from '../shared/errors.ts';
import {
  BUILTIN_CATEGORIES,
  BUILTIN_PRESETS,
  createPresetRegistry,
  type PresetCategoryManifest,
  type PresetExecutionDeps,
  type PresetManifest,
  type PresetRegistry,
  type PresetRepository,
  type PresetSandboxPort,
} from '../modules/automation/index.ts';
import {
  createMemoryDeps,
  createMemoryModule,
  type KnowledgeSyncRepository,
  type MemoryModule,
  type MemoryModuleOptions,
  type MemoryRepository,
} from '../modules/memory/index.ts';
import type { AtlasRepository } from '../modules/perception/index.ts';
import { createCompatContextAdapter } from '../runtime/adapters/compat-context.ts';
import {
  COMPAT_CONTEXT_ENV_LUA_PORT,
  COMPAT_CONTEXT_ENV_LUA_URL,
  COMPAT_CONTEXT_ENV_URL,
} from '../runtime/adapters/compat-context-protocol.ts';
import { nodePlatform } from '../runtime/platform/node.ts';
import { createPresetSandbox } from '../runtime/sandbox/preset-sandbox.ts';
import {
  createInMemoryAtlasRepository,
  createInMemoryMemoryRepository,
  createInMemoryPresetRepository,
} from '../runtime/storage/memory-repositories.ts';
import {
  createInMemoryKnowledgeSyncRepository,
  createPostgresKnowledgeSyncRepository,
  createSqliteKnowledgeSyncRepository,
} from '../runtime/storage/knowledge-sync-repository.ts';
import { createPostgresAtlasRepository } from '../runtime/storage/postgres-atlas-repository.ts';
import { createPostgresMemoryRepository } from '../runtime/storage/postgres-memory-repository.ts';
import { createPostgresPresetRepository } from '../runtime/storage/postgres-preset-repository.ts';
import {
  createSqliteAtlasRepository,
  createSqliteMemoryRepository,
  createSqlitePresetRepository,
} from '../runtime/storage/sqlite-repositories.ts';
import {
  applyPostgresMigrations,
  DEFAULT_MIGRATIONS_DIR,
  type SqlQueryable,
} from '../runtime/storage/postgres.ts';
import { openDatabase, type DatabaseKind, type OpenDatabaseOptions } from './database.ts';

/* -------------------------------------------------------------------------- */
/* Public option and result types                                             */
/* -------------------------------------------------------------------------- */

/** Narrow SQL pool accepted by the process core; `end` is optional for test doubles. */
export interface SqlPoolLike extends SqlQueryable {
  end?(): Promise<void>;
}

/** Result of the injectable database opener; the default `openDatabase` satisfies it. */
export interface ProcessOpenDatabaseResult {
  readonly pool: SqlPoolLike | null;
  readonly sqlite?: DatabaseSync | null;
  readonly kind?: DatabaseKind;
  readonly connectionString: string;
  readonly appliedMigrations: readonly string[];
}

export type ProcessOpenDatabase = (options: OpenDatabaseOptions) => Promise<ProcessOpenDatabaseResult>;

/** Memory module options forwarded by the process core (repository/platform/logger are wired here). */
export type ProcessCoreMemoryOptions = Omit<
  MemoryModuleOptions,
  'repository' | 'platform' | 'logger'
>;

/** Configuration object for the compat-mod HTTP adapter (never uses an implicit port). */
export interface AdapterContextOptions {
  readonly baseUrl?: string;
  readonly discover?: () => Promise<string | null>;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
}

export type ProcessCoreOptions = ProcessCoreMemoryOptions & {
  /** Environment port; defaults to the effective platform's env (`nodePlatform.env` by default). */
  readonly env?: EnvPort;
  /** Platform ports; defaults to `nodePlatform`. */
  readonly platform?: PlatformPorts;
  /** Optional structured logger (alias of `loggerPort`; `loggerPort` wins when both are set). */
  readonly logger?: LoggerPort;
  /** Optional structured logger; takes precedence over `logger`. */
  readonly loggerPort?: LoggerPort;
  /** Directory of `*.sql` migrations; defaults to the repository's PostgreSQL migrations. */
  readonly migrationsDir?: string;
  /** Explicit database URL; otherwise `openDatabase` resolves it from `env`. */
  readonly connectionString?: string;
  /** Injectable database opener (tests/fakes); defaults to `openDatabase`. */
  readonly openDatabase?: ProcessOpenDatabase;
  /**
   * Already-open SQL pool. When set, `openDatabase` is not called, migrations are
   * still applied to this pool and `ownsPool` (default `false`) controls whether
   * `close()` ends it.
   */
  readonly pool?: SqlPoolLike;
  /** Whether `close()` may end an injected `pool`; opened databases are always owned. */
  readonly ownsPool?: boolean;
  /**
   * Pre-built memory module (tests or custom wiring). When present and no
   * pool/database option is given, the database bootstrap is skipped entirely
   * and DB-backed repositories/registry stay `null` unless injected.
   */
  readonly memory?: MemoryModule;
  /** Override the PostgreSQL memory repository (or supply one without a pool). */
  readonly memoryRepository?: MemoryRepository;
  /** Override the PostgreSQL atlas repository (or supply one without a pool). */
  readonly atlasRepository?: AtlasRepository;
  /** Override the PostgreSQL preset repository (or supply one without a pool). */
  readonly presetRepository?: PresetRepository;
  /** Override the knowledge sync tombstone/watermark repository. */
  readonly knowledgeSyncRepository?: KnowledgeSyncRepository;
  /** Pre-built preset registry; when set, no registry is constructed. */
  readonly presetRegistry?: PresetRegistry;
  /** Sandbox port used by the preset registry; defaults to `createPresetSandbox({})`. */
  readonly presetSandbox?: PresetSandboxPort;
  /** Optional invoker/budgets bound as registry defaults (per-call overrides still win). */
  readonly presetExecution?: PresetExecutionDeps;
  /** Additional built-in categories appended after the shipped built-ins. */
  readonly builtinCategories?: readonly PresetCategoryManifest[];
  /** Additional built-in presets appended after the shipped built-ins. */
  readonly builtinPresets?: readonly PresetManifest[];
  /**
   * Compat-mod adapter context: an explicit port is used as-is; a config
   * object builds the HTTP adapter; omit to auto-build only when the env names
   * an adapter URL/port. No implicit port or discovery is ever added.
   */
  readonly adapterContext?: AdapterContextPort | AdapterContextOptions;
};

/** Process-wide PostgreSQL handle exposed by the core. */
export interface ProcessDatabase {
  readonly pool: SqlPoolLike | null;
  readonly sqlite?: DatabaseSync | null;
  readonly kind?: DatabaseKind;
  readonly connectionString?: string;
  readonly appliedMigrations: readonly string[];
  /** True when `close()` ends the pool (opened databases are always owned). */
  readonly owned: boolean;
  /** Idempotent; ends the pool only when owned and never rejects. */
  close(): Promise<void>;
}

export interface ProcessCore {
  readonly platform: PlatformPorts;
  readonly env: EnvPort;
  readonly db: ProcessDatabase;
  readonly memory: MemoryModule;
  /** Null only for injected-memory setups without a database or repository override. */
  readonly memoryRepository: MemoryRepository | null;
  /** Null only for injected-memory setups without a database or repository override. */
  readonly atlasRepository: AtlasRepository | null;
  /** Null only for injected-memory setups without a database or repository override. */
  readonly presetRepository: PresetRepository | null;
  /** Null only for injected-memory setups without a database or repository override. */
  readonly knowledgeSyncRepository: KnowledgeSyncRepository | null;
  /** Null only when no preset repository/registry was injected or opened. */
  readonly presetRegistry: PresetRegistry | null;
  readonly presetSandbox: PresetSandboxPort;
  readonly adapterContext: AdapterContextPort | null;
  /** Idempotent; flushes memory, closes the adapter context (if closable) and owned DB. */
  close(): Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Internal helpers                                                           */
/* -------------------------------------------------------------------------- */

interface BootstrappedDatabase {
  readonly pool: SqlPoolLike | null;
  readonly sqlite?: DatabaseSync | null;
  readonly kind?: DatabaseKind;
  readonly connectionString?: string;
  readonly appliedMigrations: readonly string[];
  readonly owned: boolean;
}

interface ClosableAdapterContext extends AdapterContextPort {
  readonly close?: () => Promise<void> | void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}

function logWarning(logger: LoggerPort | undefined, message: string): void {
  try {
    logger?.warn(message);
  } catch {
    // A logging sink must never break shutdown or rollback.
  }
}

async function safely(
  label: string,
  action: () => Promise<void> | void,
  logger: LoggerPort | undefined,
): Promise<void> {
  try {
    await action();
  } catch (error: unknown) {
    logWarning(logger, `process-core: failed to close ${label}: ${errorMessage(error)}`);
  }
}

async function endPool(pool: SqlPoolLike): Promise<void> {
  if (pool.end !== undefined) await pool.end();
}

async function bootstrapDatabase(
  options: ProcessCoreOptions,
  env: EnvPort,
  logger: LoggerPort | undefined,
): Promise<BootstrappedDatabase> {
  // An injected memory module is the explicit "no database needed" signal unless
  // the caller also supplied a pool/database option.
  const shouldOpen = options.memory === undefined
    || options.pool !== undefined
    || options.openDatabase !== undefined
    || options.connectionString !== undefined;

  if (!shouldOpen) {
    if (options.ownsPool === true) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'ProcessCoreOptions.ownsPool requires ProcessCoreOptions.pool when no database is opened.',
      );
    }
    return { pool: null, appliedMigrations: [], owned: false };
  }

  if (options.pool !== undefined) {
    const pool = options.pool;
    const owned = options.ownsPool ?? false;
    try {
      const appliedMigrations = await applyPostgresMigrations(
        pool,
        options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR,
      );
      return {
        pool,
        ...(options.connectionString !== undefined ? { connectionString: options.connectionString } : {}),
        appliedMigrations,
        owned,
      };
    } catch (error: unknown) {
      if (owned) await safely('database pool', () => endPool(pool), logger);
      throw error;
    }
  }

  const open = options.openDatabase ?? openDatabase;
  const openOptions: OpenDatabaseOptions = {
    env,
    ...(options.migrationsDir !== undefined ? { migrationsDir: options.migrationsDir } : {}),
    ...(options.connectionString !== undefined ? { connectionString: options.connectionString } : {}),
  };
  const opened = await open(openOptions);
  const sqlite = opened.sqlite ?? null;
  const kind: DatabaseKind = opened.kind ?? (opened.pool !== null ? 'postgres' : (sqlite !== null ? 'sqlite' : 'memory'));
  return {
    pool: opened.pool,
    sqlite,
    kind,
    connectionString: opened.connectionString,
    appliedMigrations: opened.appliedMigrations,
    owned: opened.pool !== null || sqlite !== null,
  };
}

function createDatabaseHandle(
  boot: BootstrappedDatabase,
  logger: LoggerPort | undefined,
): ProcessDatabase {
  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closePromise ??= (async (): Promise<void> => {
      const pool = boot.pool;
      if (pool !== null && boot.owned && pool.end !== undefined) {
        await safely('database pool', () => endPool(pool), logger);
      }
      const sqlite = boot.sqlite ?? null;
      if (sqlite !== null && boot.owned) {
        await safely('sqlite database', () => { sqlite.close(); }, logger);
      }
    })();
    return closePromise;
  };
  return {
    pool: boot.pool,
    ...(boot.sqlite !== undefined ? { sqlite: boot.sqlite } : {}),
    ...(boot.kind !== undefined ? { kind: boot.kind } : {}),
    ...(boot.connectionString !== undefined ? { connectionString: boot.connectionString } : {}),
    appliedMigrations: boot.appliedMigrations,
    owned: boot.owned,
    close,
  };
}

async function buildMemory(
  options: ProcessCoreOptions,
  repository: MemoryRepository,
  knowledgeSyncRepository: KnowledgeSyncRepository | null,
  platform: PlatformPorts,
  logger: LoggerPort | undefined,
): Promise<MemoryModule> {
  const deps = createMemoryDeps(repository, platform, logger);
  return createMemoryModule({
    repository: deps.repository,
    platform: deps.platform,
    ...(knowledgeSyncRepository !== null ? { syncRepository: knowledgeSyncRepository } : {}),
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    ...(options.embedding !== undefined ? { embedding: options.embedding } : {}),
    ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
    ...(options.maxExperiences !== undefined ? { maxExperiences: options.maxExperiences } : {}),
    ...(options.maxEpisodes !== undefined ? { maxEpisodes: options.maxEpisodes } : {}),
    ...(options.maxVectors !== undefined ? { maxVectors: options.maxVectors } : {}),
    ...(options.damage !== undefined ? { damage: options.damage } : {}),
    ...(options.mods !== undefined ? { mods: options.mods } : {}),
    ...(options.currentScope !== undefined ? { currentScope: options.currentScope } : {}),
    ...(options.incidentLimit !== undefined ? { incidentLimit: options.incidentLimit } : {}),
    ...(options.hazardLimit !== undefined ? { hazardLimit: options.hazardLimit } : {}),
    ...(options.candidateLimit !== undefined ? { candidateLimit: options.candidateLimit } : {}),
  });
}

function createRegistry(
  options: ProcessCoreOptions,
  presetRepository: PresetRepository,
  presetSandbox: PresetSandboxPort,
  platform: PlatformPorts,
  logger: LoggerPort | undefined,
): PresetRegistry {
  // Without an invoker the registry already returns PRESET_UNSUPPORTED on
  // execution; the session layer binds the real invoker per call via
  // `domainEntry(..., { invoker })` / `bindToolRuntime({ presetExecution })`.
  const execution: PresetExecutionDeps = {
    ...(options.presetExecution ?? {}),
    sandbox: options.presetExecution?.sandbox ?? presetSandbox,
  };
  return createPresetRegistry({
    repository: presetRepository,
    clock: platform.clock,
    ids: platform.ids,
    ...(logger !== undefined ? { logger } : {}),
    builtinPresets: [...BUILTIN_PRESETS, ...(options.builtinPresets ?? [])],
    categories: [...BUILTIN_CATEGORIES, ...(options.builtinCategories ?? [])],
    execution,
  });
}

function isAdapterContextPort(
  value: AdapterContextPort | AdapterContextOptions,
): value is AdapterContextPort {
  return 'availability' in value && typeof value.availability === 'function';
}

function envHasAdapterConfig(env: EnvPort): boolean {
  return [COMPAT_CONTEXT_ENV_URL, COMPAT_CONTEXT_ENV_LUA_URL, COMPAT_CONTEXT_ENV_LUA_PORT].some(
    (name: string): boolean => (env.get(name)?.trim() ?? '') !== '',
  );
}

function resolveAdapterContext(
  option: AdapterContextPort | AdapterContextOptions | undefined,
  platform: PlatformPorts,
  env: EnvPort,
  logger: LoggerPort | undefined,
): AdapterContextPort | null {
  if (option !== undefined && isAdapterContextPort(option)) return option;
  if (option === undefined && !envHasAdapterConfig(env)) return null;
  const config: AdapterContextOptions = option ?? {};
  return createCompatContextAdapter({
    http: platform.http,
    clock: platform.clock,
    env,
    ...(logger !== undefined ? { logger } : {}),
    ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
    ...(config.discover !== undefined ? { discover: config.discover } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.cacheTtlMs !== undefined ? { cacheTtlMs: config.cacheTtlMs } : {}),
  });
}

async function closeAdapterContext(
  adapterContext: AdapterContextPort | null,
  logger: LoggerPort | undefined,
): Promise<void> {
  if (adapterContext === null) return;
  const closable: ClosableAdapterContext = adapterContext;
  const close = closable.close;
  if (close === undefined) return;
  await safely('adapter context', () => close.call(closable), logger);
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Creates the process-wide runtime core: applies PostgreSQL migrations (or
 * uses an injected pool/database/memory module), builds the PostgreSQL
 * repositories, the memory module, the preset registry + sandbox and the
 * optional adapter context. Does not start any session, HTTP or SSE server.
 *
 * On failure, anything created during this call is rolled back (injected
 * collaborators are left untouched, except an owned injected pool).
 */
export async function createProcessCore(options: ProcessCoreOptions = {}): Promise<ProcessCore> {
  const basePlatform = options.platform ?? nodePlatform;
  const resolvedEnv = options.env ?? basePlatform.env;
  // Keep the effective env consistent across DB resolution, memory, presets and
  // adapter context, even when only `env` was overridden.
  const platform: PlatformPorts = resolvedEnv === basePlatform.env
    ? basePlatform
    : { ...basePlatform, env: resolvedEnv };
  const env = resolvedEnv;
  const logger = options.loggerPort ?? options.logger;

  const boot = await bootstrapDatabase(options, env, logger);
  const db = createDatabaseHandle(boot, logger);

  let createdMemory: MemoryModule | null = null;
  let activeAdapter: AdapterContextPort | null = null;

  try {
    const pool = boot.pool;
    const sqlite = boot.sqlite ?? null;
    const memoryFallback = pool === null && sqlite === null && options.memory === undefined;
    const memoryRepository = options.memoryRepository
      ?? (pool !== null
        ? createPostgresMemoryRepository(pool)
        : sqlite !== null
          ? createSqliteMemoryRepository(sqlite)
          : (memoryFallback ? createInMemoryMemoryRepository() : null));
    const atlasRepository = options.atlasRepository
      ?? (pool !== null
        ? createPostgresAtlasRepository(pool)
        : sqlite !== null
          ? createSqliteAtlasRepository(sqlite)
          : (memoryFallback ? createInMemoryAtlasRepository() : null));
    const presetRepository = options.presetRepository
      ?? (pool !== null
        ? createPostgresPresetRepository(pool)
        : sqlite !== null
          ? createSqlitePresetRepository(sqlite)
          : (memoryFallback ? createInMemoryPresetRepository() : null));
    const knowledgeSyncRepository = options.knowledgeSyncRepository
      ?? (pool !== null
        ? createPostgresKnowledgeSyncRepository(pool)
        : sqlite !== null
          ? createSqliteKnowledgeSyncRepository(sqlite)
          : (memoryFallback ? createInMemoryKnowledgeSyncRepository() : null));

    let memory = options.memory ?? null;
    if (memory === null) {
      if (memoryRepository === null) {
        throw new AgentError(
          CODES.INVALID_ARGS,
          'A MemoryModule or an open database is required to create the process core.',
        );
      }
      memory = await buildMemory(options, memoryRepository, knowledgeSyncRepository, platform, logger);
      createdMemory = memory;
    }
    const memoryForCore: MemoryModule = memory;

    const presetSandbox = options.presetSandbox ?? createPresetSandbox({});
    const presetRegistry = options.presetRegistry
      ?? (presetRepository !== null
        ? createRegistry(options, presetRepository, presetSandbox, platform, logger)
        : null);

    activeAdapter = resolveAdapterContext(options.adapterContext, platform, env, logger);
    const adapterContext: AdapterContextPort | null = activeAdapter;

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      closePromise ??= (async (): Promise<void> => {
        await closeAdapterContext(adapterContext, logger);
        await safely('memory module', () => memoryForCore.dispose(), logger);
        await db.close();
      })();
      return closePromise;
    };

    return {
      platform,
      env,
      db,
      memory: memoryForCore,
      memoryRepository,
      atlasRepository,
      presetRepository,
      knowledgeSyncRepository,
      presetRegistry,
      presetSandbox,
      adapterContext,
      close,
    };
  } catch (error: unknown) {
    const adapterToClose = activeAdapter;
    if (adapterToClose !== null) await closeAdapterContext(adapterToClose, logger);
    const memoryToDispose = createdMemory;
    if (memoryToDispose !== null) {
      await safely('memory module', () => memoryToDispose.dispose(), logger);
    }
    await db.close();
    throw error;
  }
}
