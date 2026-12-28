/**
 * Preset registry: built-in presets (read-only, shipped with the repository)
 * + custom presets persisted through an injected `PresetRepository` per scope.
 *
 * Responsibilities:
 *  - validation and versioned saving of custom presets (`mc_fishing_1`, ...)
 *  - listing / lookup with explicit precedence (built-ins cannot be overridden)
 *  - enable / disable / delete / export / import
 *  - generated skill documents (structured + Markdown) per category
 *  - `domainEntry`: the `mc_<domain>({ ... })` router used by the tool runtime
 *  - declarative and sandbox preset execution through injected narrow ports
 */
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, toAgentError } from '../../shared/errors.ts';
import { BUILTIN_CATEGORIES, BUILTIN_PRESETS } from './builtin-presets.ts';
import {
  runDeclarativePreset,
  type DeclarativeStepResult,
} from './declarative-runner.ts';
import {
  PRESET_ERROR_CODES,
  applySchemaDefaults,
  clonePresetManifest,
  clonePresetJsonValue,
  deepFreezePresetValue,
  emptyParamsSchema,
  formatPresetIssues,
  isPresetRecord,
  parseCategoryManifest,
  parsePresetManifest,
  presetErrorPayload,
  presetScopeKey,
  resolveSchemaValues,
  validatePresetManifest,
  validateSchemaValues,
  type CustomPresetSource,
  type PresetCategoryManifest,
  type PresetErrorPayload,
  type PresetImplementationKind,
  type PresetJsonValue,
  type PresetManifest,
  type PresetParamSpec,
  type PresetParamType,
  type PresetParamsSchema,
  type PresetSource,
  type PresetValidationIssue,
  type PresetValidationResult,
} from './preset-types.ts';
import {
  PRESET_SANDBOX_DEFAULTS,
  createSandboxToolGateway,
  type PresetSandboxPort,
  type PresetSandboxRunResult,
  type PresetSandboxStats,
  type PresetToolInvoker,
} from './sandbox.ts';

/* -------------------------------------------------------------------------- */
/* Repository port                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Persistence port for custom presets. Built-in presets are never stored.
 * `scopeKey` is an opaque scope identifier (session scope or user-qualified
 * scope, see `presetScopeKey` / `presetScopeKeyForUser`). Implementations must
 * treat `(scopeKey, name)` as the primary key and must never store built-ins.
 * Optional version methods expose superseded revisions when supported.
 */
export interface PresetRepository {
  list(scopeKey: string): Promise<PresetManifest[]>;
  get(scopeKey: string, name: string): Promise<PresetManifest | null>;
  upsert(scopeKey: string, preset: PresetManifest): Promise<void>;
  delete(scopeKey: string, name: string): Promise<boolean>;
  setEnabled(scopeKey: string, name: string, enabled: boolean): Promise<PresetManifest | null>;
  /** Superseded revisions, newest first (current revision lives in `get`). */
  listVersions?(scopeKey: string, name: string): Promise<PresetManifest[]>;
  getVersion?(scopeKey: string, name: string, version: number): Promise<PresetManifest | null>;
}

/* -------------------------------------------------------------------------- */
/* Public value types                                                         */
/* -------------------------------------------------------------------------- */

export interface PresetEntry {
  readonly manifest: PresetManifest;
  readonly builtin: boolean;
  readonly scopeKey?: string;
}

export interface PresetListOptions {
  readonly scopeKey: string;
  readonly category?: string;
  readonly includeDisabled?: boolean;
}

export interface PresetSaveResult {
  readonly preset: PresetManifest;
  readonly previousVersion: number | null;
  readonly created: boolean;
}

export interface SaveCustomPresetOptions {
  readonly scopeKey: string;
  readonly source: CustomPresetSource;
  readonly owner?: string;
  /** When set, the preset must belong to this category (domain entry writes). */
  readonly expectedCategory?: string;
}

export interface ImportPresetOptions extends SaveCustomPresetOptions {
  /** Import under a new id (required to import a built-in under a custom id). */
  readonly asName?: string;
  /** Allow replacing an existing custom preset; never applies to built-ins. */
  readonly overwrite?: boolean;
}

export interface PresetExportDocument {
  readonly format: 'mc-agent-preset';
  readonly formatVersion: 1;
  readonly exportId: string;
  readonly exportedAt: string;
  readonly preset: PresetManifest;
}

export interface PresetParamDoc {
  readonly name: string;
  readonly type: PresetParamType;
  readonly description?: string;
  readonly required: boolean;
  readonly defaultValue?: PresetJsonValue;
  readonly enum?: readonly PresetJsonValue[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
}

export interface PresetCatalogParam {
  readonly name: string;
  readonly type: PresetParamType;
  readonly required?: boolean;
  readonly default?: PresetJsonValue;
  readonly enum?: readonly PresetJsonValue[];
  readonly min?: number;
  readonly max?: number;
  readonly desc?: string;
}

export interface PresetCatalogItem {
  readonly name: string;
  readonly description: string;
  readonly tags?: readonly string[];
  readonly exampleArgs: Record<string, PresetJsonValue>;
  readonly params: readonly PresetCatalogParam[];
}

/** Lean, model-facing preset catalog returned by domain `skill`. */
export interface PresetSkillDoc {
  readonly toolName: string;
  readonly summary: string;
  readonly howToRun: string;
  readonly presets: readonly PresetCatalogItem[];
}

export interface PresetExecutionDeps {
  readonly invoker?: PresetToolInvoker;
  readonly sandbox?: PresetSandboxPort;
  /** Overrides the category API allowlist; defaults to category API names. */
  readonly allowedTools?: readonly string[];
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxSteps?: number;
  readonly maxStepExecutions?: number;
  /** Optional runtime metadata used to enforce `manifest.requirements`. */
  readonly backend?: string;
  readonly adapter?: string;
  readonly capabilities?: readonly string[];
  readonly environment?: readonly string[];
  readonly itemCounts?: Readonly<Record<string, number>>;
}

export interface PresetExecutionResult {
  readonly preset: string;
  readonly version: number;
  readonly source: PresetSource;
  readonly builtin: boolean;
  readonly kind: PresetImplementationKind;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly steps?: readonly DeclarativeStepResult[];
  readonly logs?: readonly string[];
  readonly stats?: PresetSandboxStats;
  readonly error?: PresetErrorPayload;
  readonly durationMs: number;
}

export type PresetDomainAction =
  | 'skill'
  | 'execute'
  | 'save'
  | 'list'
  | 'get'
  | 'validate'
  | 'delete'
  | 'enable'
  | 'disable'
  | 'export'
  | 'import';

export interface PresetDomainOptions extends PresetExecutionDeps {
  /** Defaults to `presetScopeKey(ctx.identity)`. */
  readonly scopeKey?: string;
  /** Source recorded for save/import when the payload does not set one. */
  readonly source?: CustomPresetSource;
  readonly owner?: string;
  /**
   * Chat-style guard: skill/list/get/validate/export remain available while
   * execute/save/delete/enable/disable/import return PRESET_READ_ONLY.
   */
  readonly readOnly?: boolean;
  readonly includeDisabled?: boolean;
}

export interface PresetDomainResult {
  readonly ok: boolean;
  readonly category: string;
  readonly action: PresetDomainAction;
  readonly preset?: string;
  readonly presets?: readonly PresetEntry[];
  readonly entry?: PresetEntry;
  readonly validation?: PresetValidationResult;
  readonly exportDocument?: PresetExportDocument;
  readonly save?: PresetSaveResult;
  readonly execution?: PresetExecutionResult;
  readonly result?: unknown;
  readonly steps?: readonly DeclarativeStepResult[];
  readonly logs?: readonly string[];
  readonly deleted?: boolean;
  readonly error?: PresetErrorPayload;
}

export interface PresetRegistryOptions {
  readonly repository: PresetRepository;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly logger?: LoggerPort;
  /** Defaults to `BUILTIN_PRESETS`; pass `[]` for an empty registry. */
  readonly builtinPresets?: readonly PresetManifest[];
  /** Defaults to `BUILTIN_CATEGORIES`; extra categories can be appended. */
  readonly categories?: readonly PresetCategoryManifest[];
  /** Optional execution ports bound here; per-call overrides are also allowed. */
  readonly execution?: PresetExecutionDeps;
}

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

const ACTION_ALIASES: Readonly<Record<string, PresetDomainAction>> = Object.freeze({
  skill: 'skill',
  help: 'skill',
  doc: 'skill',
  manual: 'skill',
  describe: 'skill',
  execute: 'execute',
  run: 'execute',
  save: 'save',
  list: 'list',
  get: 'get',
  validate: 'validate',
  delete: 'delete',
  enable: 'enable',
  disable: 'disable',
  export: 'export',
  import: 'import',
});

const ACTION_NAMES: readonly PresetDomainAction[] = Object.freeze([
  'skill',
  'execute',
  'save',
  'list',
  'get',
  'validate',
  'delete',
  'enable',
  'disable',
  'export',
  'import',
]);

const READ_ONLY_ACTIONS: ReadonlySet<PresetDomainAction> = new Set<PresetDomainAction>([
  'execute',
  'save',
  'delete',
  'enable',
  'disable',
  'import',
]);

function hasOwnKey(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function normalizeDomainAction(raw: string): PresetDomainAction | undefined {
  const key = raw.trim().toLowerCase();
  return hasOwnKey(ACTION_ALIASES, key) ? ACTION_ALIASES[key] : undefined;
}

function issuePath(path: string, code: string, message: string): PresetValidationIssue {
  return { path, code, message, severity: 'error' };
}

/** Converts a schema into documentation rows (top-level properties). */
export function describePresetParams(schema: PresetParamsSchema): readonly PresetParamDoc[] {
  const topRequired = new Set(schema.required ?? []);
  return Object.entries(schema.properties).map(([name, spec]: [string, PresetParamSpec]): PresetParamDoc => ({
    name,
    type: spec.type,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    required: topRequired.has(name) || spec.required === true,
    ...(spec.default !== undefined ? { defaultValue: clonePresetJsonValue(spec.default) } : {}),
    ...(spec.enum !== undefined ? { enum: spec.enum.map((item) => clonePresetJsonValue(item)) } : {}),
    ...(spec.minimum !== undefined ? { minimum: spec.minimum } : {}),
    ...(spec.maximum !== undefined ? { maximum: spec.maximum } : {}),
    ...(spec.minLength !== undefined ? { minLength: spec.minLength } : {}),
    ...(spec.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
    ...(spec.pattern !== undefined ? { pattern: spec.pattern } : {}),
  }));
}

function readPresetName(args: Record<string, unknown>): string | undefined {
  const raw = args['preset'] ?? args['name'];
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
}

function extractManifestArg(args: Record<string, unknown>): unknown {
  if (isPresetRecord(args['manifest'])) return args['manifest'];
  if (isPresetRecord(args['preset'])) return args['preset'];
  if (isPresetRecord(args['definition'])) {
    return {
      ...args['definition'],
      ...(typeof args['preset'] === 'string' ? { name: args['preset'] } : {}),
    };
  }
  return undefined;
}

function resolveWriteSource(raw: unknown, fallback: CustomPresetSource | undefined): CustomPresetSource {
  if (raw === undefined) return fallback ?? 'ai';
  if (raw === 'ai' || raw === 'owner') return raw;
  throw new AgentError(PRESET_ERROR_CODES.INVALID, 'source must be "ai" or "owner" when provided.');
}

function assertCustomSource(source: unknown): CustomPresetSource {
  if (source === 'ai' || source === 'owner') return source;
  throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Custom preset source must be "ai" or "owner".');
}

function mergeExecutionDeps(base: PresetExecutionDeps, override: PresetExecutionDeps | undefined): PresetExecutionDeps {
  const invoker = override?.invoker ?? base.invoker;
  const sandbox = override?.sandbox ?? base.sandbox;
  const allowedTools = override?.allowedTools ?? base.allowedTools;
  const defaultTimeoutMs = override?.defaultTimeoutMs ?? base.defaultTimeoutMs;
  const defaultMaxSteps = override?.defaultMaxSteps ?? base.defaultMaxSteps;
  const maxStepExecutions = override?.maxStepExecutions ?? base.maxStepExecutions;
  return {
    ...(invoker !== undefined ? { invoker } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(defaultTimeoutMs !== undefined ? { defaultTimeoutMs } : {}),
    ...(defaultMaxSteps !== undefined ? { defaultMaxSteps } : {}),
    ...(maxStepExecutions !== undefined ? { maxStepExecutions } : {}),
  };
}

/**
 * Effective config schema of a preset: category-level config items plus (or
 * overridden by) preset-specific items declared in `manifest.configSchema`.
 */
function mergeConfigSchemas(categorySchema: PresetParamsSchema, presetSchema: PresetParamsSchema | undefined): PresetParamsSchema {
  if (presetSchema === undefined) return categorySchema;
  const description = presetSchema.description ?? categorySchema.description;
  const required = [...new Set([...(categorySchema.required ?? []), ...(presetSchema.required ?? [])])];
  return {
    type: 'object',
    ...(description !== undefined ? { description } : {}),
    properties: { ...categorySchema.properties, ...presetSchema.properties },
    ...(required.length > 0 ? { required } : {}),
    ...(categorySchema.additionalProperties === true || presetSchema.additionalProperties === true
      ? { additionalProperties: true }
      : {}),
  };
}

function requestedNameOf(input: unknown): string | undefined {
  if (!isPresetRecord(input)) return undefined;
  const rawName = input['name'];
  if (typeof rawName === 'string' && rawName.trim() !== '') return rawName.trim();
  const rawId = input['id'];
  if (typeof rawId === 'string' && rawId.trim() !== '') return rawId.trim();
  return undefined;
}

function compactExampleArgs(params: readonly PresetParamDoc[]): Record<string, PresetJsonValue> {
  const out: Record<string, PresetJsonValue> = {};
  let count = 0;
  for (const param of params) {
    if (count >= 4) break;
    if (param.defaultValue !== undefined && JSON.stringify(param.defaultValue).length <= 60) {
      out[param.name] = param.defaultValue;
      count += 1;
    } else if (param.required) {
      if (param.enum !== undefined && param.enum.length > 0) out[param.name] = param.enum[0] ?? '';
      else if (param.type === 'integer' || param.type === 'number') out[param.name] = param.minimum ?? 1;
      else if (param.type === 'boolean') out[param.name] = true;
      else continue;
      count += 1;
    }
  }
  return out;
}

function buildSkillCatalog(
  category: PresetCategoryManifest,
  entries: readonly PresetEntry[],
): PresetSkillDoc {
  const enabled = entries.filter((entry) => entry.manifest.enabled);
  return {
    toolName: category.toolName,
    summary: category.summary,
    howToRun: [
      `执行：${category.toolName}({ preset: "<预设名>", args: { ... } })（每个预设已附 exampleArgs 可直接参考改参）`,
      category.supportsBackground === true ? '长任务加 background:true 立即拿 taskId，再用 { action: "status", taskId } 查进度' : '',
      '列出全部预设：{ action: "list" }',
    ].filter(Boolean).join('；'),
    presets: enabled.map((entry) => {
      const manifest = entry.manifest;
      const params = describePresetParams(manifest.paramsSchema);
      return {
        name: manifest.name,
        description: manifest.description.length > 220 ? `${manifest.description.slice(0, 219)}…` : manifest.description,
        ...(manifest.tags && manifest.tags.length > 0 ? { tags: manifest.tags.slice(0, 5) } : {}),
        exampleArgs: compactExampleArgs(params),
        params: params.map((param): PresetCatalogParam => {
          const defaultJson = param.defaultValue !== undefined ? JSON.stringify(param.defaultValue) : undefined;
          return {
            name: param.name,
            type: param.type,
            ...(param.required ? { required: true } : {}),
            ...(defaultJson !== undefined && defaultJson.length <= 60 ? { default: param.defaultValue } : {}),
            ...(param.enum ? { enum: param.enum } : {}),
            ...(param.minimum !== undefined ? { min: param.minimum } : {}),
            ...(param.maximum !== undefined ? { max: param.maximum } : {}),
            ...(param.description ? { desc: param.description.length > 120 ? `${param.description.slice(0, 119)}…` : param.description } : {}),
          };
        }),
      };
    }),
  };
}

/* -------------------------------------------------------------------------- */

interface BuildCandidateOptions {
  readonly source: CustomPresetSource;
  readonly owner?: string;
  readonly expectedCategory?: string;
  readonly existing: PresetManifest | null;
  readonly nowIso: string;
}

interface BuildCandidateResult {
  readonly manifest: PresetManifest | null;
  readonly issues: PresetValidationIssue[];
}

export class PresetRegistry {
  private readonly repository: PresetRepository;
  private readonly clock: ClockPort;
  private readonly ids: IdPort;
  private readonly logger: LoggerPort | undefined;
  private categories: ReadonlyMap<string, PresetCategoryManifest>;
  private builtinPresets: ReadonlyMap<string, PresetManifest>;
  private readonly execution: PresetExecutionDeps;

  constructor(options: PresetRegistryOptions) {
    this.repository = options.repository;
    this.clock = options.clock;
    this.ids = options.ids;
    this.logger = options.logger;
    this.execution = options.execution ?? {};

    const tables = PresetRegistry.buildBuiltinTables(
      options.categories ?? BUILTIN_CATEGORIES,
      options.builtinPresets ?? BUILTIN_PRESETS,
    );
    this.categories = tables.categories;
    this.builtinPresets = tables.builtins;
  }

  /**
   * Atomically replaces built-in categories and presets (used by in-process
   * hot reload). Validation failures keep the previous tables intact.
   */
  reloadBuiltins(
    rawCategories: readonly PresetCategoryManifest[],
    rawBuiltins: readonly PresetManifest[],
  ): { readonly categories: number; readonly presets: number } {
    const tables = PresetRegistry.buildBuiltinTables(rawCategories, rawBuiltins);
    this.categories = tables.categories;
    this.builtinPresets = tables.builtins;
    return { categories: tables.categories.size, presets: tables.builtins.size };
  }

  private static buildBuiltinTables(
    rawCategories: readonly PresetCategoryManifest[],
    rawBuiltins: readonly PresetManifest[],
  ): {
    readonly categories: ReadonlyMap<string, PresetCategoryManifest>;
    readonly builtins: ReadonlyMap<string, PresetManifest>;
  } {
    const categories = new Map<string, PresetCategoryManifest>();
    for (const category of rawCategories) {
      const parsed = parseCategoryManifest(category);
      if (parsed.category === null) {
        throw new AgentError(
          PRESET_ERROR_CODES.INVALID,
          `Invalid category manifest: ${formatPresetIssues(parsed.issues)}`,
          { issues: parsed.issues },
        );
      }
      if (categories.has(parsed.category.category)) {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, `Duplicate category manifest "${parsed.category.category}".`);
      }
      categories.set(parsed.category.category, deepFreezePresetValue(parsed.category));
    }

    const builtins = new Map<string, PresetManifest>();
    for (const entry of rawBuiltins) {
      const parsed = parsePresetManifest(entry, { allowBuiltinSource: true });
      if (parsed.manifest === null) {
        throw new AgentError(
          PRESET_ERROR_CODES.INVALID,
          `Invalid built-in preset: ${formatPresetIssues(parsed.issues)}`,
          { issues: parsed.issues },
        );
      }
      const manifest = parsed.manifest;
      if (manifest.source !== 'builtin') {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, `Built-in preset "${manifest.name}" must use source "builtin".`);
      }
      if (builtins.has(manifest.name)) {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, `Duplicate built-in preset id "${manifest.name}".`);
      }
      const category = categories.get(manifest.category);
      if (category === undefined) {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, `Built-in preset "${manifest.name}" refers to unknown category "${manifest.category}".`);
      }
      const issues: PresetValidationIssue[] = [];
      if (manifest.configSchema !== undefined && manifest.configDefaults !== undefined) {
        issues.push(...validateSchemaValues(manifest.configSchema, manifest.configDefaults, { path: 'configDefaults', partial: true }).issues);
      }
      const effectiveConfigSchema = mergeConfigSchemas(category.configSchema, manifest.configSchema);
      const mergedConfig = applySchemaDefaults(effectiveConfigSchema, {
        ...category.configDefaults,
        ...(manifest.configDefaults ?? {}),
      });
      issues.push(...validateSchemaValues(effectiveConfigSchema, mergedConfig, { path: 'config' }).issues);
      if (issues.length > 0) {
        throw new AgentError(
          PRESET_ERROR_CODES.INVALID,
          `Built-in preset "${manifest.name}" has invalid configuration: ${formatPresetIssues(issues)}`,
          { issues },
        );
      }
      builtins.set(manifest.name, deepFreezePresetValue(manifest));
    }
    return { categories, builtins };
  }

  /* ------------------------------ metadata ------------------------------- */

  listCategories(): readonly PresetCategoryManifest[] {
    return [...this.categories.values()];
  }

  getCategory(category: string): PresetCategoryManifest | null {
    return this.categories.get(category) ?? null;
  }

  /** Returns a defensive copy of a built-in preset, or null. */
  getBuiltinPreset(name: string): PresetManifest | null {
    const preset = this.builtinPresets.get(name);
    return preset === undefined ? null : clonePresetManifest(preset);
  }

  /* -------------------------------- reads -------------------------------- */

  async listPresets(options: PresetListOptions): Promise<PresetEntry[]> {
    const scopeKey = this.assertScopeKey(options.scopeKey);
    const includeDisabled = options.includeDisabled === true;
    const builtinEntries: PresetEntry[] = [];
    for (const preset of this.builtinPresets.values()) {
      if (options.category !== undefined && preset.category !== options.category) continue;
      if (!includeDisabled && !preset.enabled) continue;
      builtinEntries.push({ manifest: preset, builtin: true });
    }
    builtinEntries.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));

    const custom = await this.readRepository(() => this.repository.list(scopeKey));
    const customEntries: PresetEntry[] = [];
    for (const record of custom) {
      if (this.builtinPresets.has(record.name)) {
        this.logger?.warn('Ignoring custom preset that conflicts with a built-in id', {
          name: record.name,
          scopeKey,
        });
        continue;
      }
      if (options.category !== undefined && record.category !== options.category) continue;
      if (!includeDisabled && !record.enabled) continue;
      customEntries.push({ manifest: clonePresetManifest(record), builtin: false, scopeKey });
    }
    customEntries.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
    return [...builtinEntries, ...customEntries];
  }

  /**
   * Resolves a preset by id: built-ins first (they can never be shadowed) and
   * then the scoped custom repository.
   */
  async getPreset(name: string, options: { readonly scopeKey: string }): Promise<PresetEntry | null> {
    const checkedName = this.assertPresetName(name);
    const scopeKey = this.assertScopeKey(options.scopeKey);
    const builtin = this.builtinPresets.get(checkedName);
    if (builtin !== undefined) return { manifest: builtin, builtin: true };
    const custom = await this.readRepository(() => this.repository.get(scopeKey, checkedName));
    if (custom === null) return null;
    if (this.builtinPresets.has(custom.name)) {
      this.logger?.warn('Ignoring custom preset that conflicts with a built-in id', {
        name: custom.name,
        scopeKey,
      });
      const winning = this.builtinPresets.get(custom.name);
      return winning === undefined ? null : { manifest: winning, builtin: true };
    }
    return { manifest: clonePresetManifest(custom), builtin: false, scopeKey };
  }

  resolvePreset(name: string, options: { readonly scopeKey: string }): Promise<PresetEntry | null> {
    return this.getPreset(name, options);
  }

  /* ------------------------------ validation ----------------------------- */

  /** Validates a custom draft exactly as `saveCustomPreset` would (no I/O). */
  validateCustomPreset(input: unknown, options: { readonly expectedCategory?: string } = {}): PresetValidationResult {
    const built = this.buildCustomCandidate(input, {
      source: 'ai',
      existing: null,
      nowIso: this.clock.nowIso(),
      ...(options.expectedCategory !== undefined ? { expectedCategory: options.expectedCategory } : {}),
    });
    return { ok: built.manifest !== null && !built.issues.some((issue) => issue.severity === 'error'), issues: built.issues };
  }

  /* -------------------------------- writes ------------------------------- */

  /**
   * Validates, persists and activates a custom preset. `version` is managed by
   * the registry: new presets start at 1, updates increment by one and keep
   * `createdAt`. Built-in ids are rejected with PRESET_CONFLICT. Validation
   * failures throw AgentError(PRESET_INVALID) with `details.issues`.
   */
  async saveCustomPreset(input: unknown, options: SaveCustomPresetOptions): Promise<PresetSaveResult> {
    const scopeKey = this.assertScopeKey(options.scopeKey);
    const source = assertCustomSource(options.source);
    const requestedName = requestedNameOf(input);
    if (requestedName !== undefined && this.builtinPresets.has(requestedName)) {
      throw new AgentError(
        PRESET_ERROR_CODES.CONFLICT,
        `Preset id "${requestedName}" belongs to a built-in preset and cannot be overridden. Choose a new id such as "mc_${this.categoryHintFor(requestedName)}_1".`,
        { name: requestedName, reason: 'builtin-readonly' },
      );
    }
    const existing = requestedName === undefined
      ? null
      : await this.readRepository(() => this.repository.get(scopeKey, requestedName));
    const nowIso = this.clock.nowIso();
    const built = this.buildCustomCandidate(input, {
      source,
      ...(options.owner !== undefined ? { owner: options.owner } : {}),
      ...(options.expectedCategory !== undefined ? { expectedCategory: options.expectedCategory } : {}),
      existing,
      nowIso,
    });
    if (built.manifest === null) {
      throw new AgentError(
        PRESET_ERROR_CODES.INVALID,
        `Invalid preset manifest: ${formatPresetIssues(built.issues)}`,
        { issues: built.issues },
      );
    }
    const stored = built.manifest;
    if (this.builtinPresets.has(stored.name)) {
      throw new AgentError(
        PRESET_ERROR_CODES.CONFLICT,
        `Preset id "${stored.name}" belongs to a built-in preset and cannot be overridden.`,
        { name: stored.name, reason: 'builtin-readonly' },
      );
    }
    await this.readRepository(() => this.repository.upsert(scopeKey, clonePresetManifest(stored)));
    this.logger?.info('Saved custom preset', {
      name: stored.name,
      category: stored.category,
      version: stored.version,
      source: stored.source,
      scopeKey,
    });
    return {
      preset: clonePresetManifest(stored),
      previousVersion: existing?.version ?? null,
      created: existing === null,
    };
  }

  async enablePreset(name: string, options: { readonly scopeKey: string }): Promise<PresetEntry> {
    return this.setCustomEnabled(name, true, options);
  }

  async disablePreset(name: string, options: { readonly scopeKey: string }): Promise<PresetEntry> {
    return this.setCustomEnabled(name, false, options);
  }

  /** Deletes a custom preset; returns false when it does not exist. Built-ins throw PRESET_CONFLICT. */
  async deletePreset(name: string, options: { readonly scopeKey: string }): Promise<boolean> {
    const checkedName = this.assertPresetName(name);
    const scopeKey = this.assertScopeKey(options.scopeKey);
    this.assertNotBuiltin(checkedName, 'deleted');
    const deleted = await this.readRepository(() => this.repository.delete(scopeKey, checkedName));
    if (deleted) this.logger?.info('Deleted custom preset', { name: checkedName, scopeKey });
    return deleted;
  }

  async exportPreset(name: string, options: { readonly scopeKey: string }): Promise<PresetExportDocument> {
    const entry = await this.getPreset(name, options);
    if (entry === null) {
      throw new AgentError(PRESET_ERROR_CODES.NOT_FOUND, `Preset "${name}" was not found in this scope.`, { name });
    }
    return {
      format: 'mc-agent-preset',
      formatVersion: 1,
      exportId: this.ids.uuid(),
      exportedAt: this.clock.nowIso(),
      preset: clonePresetManifest(entry.manifest),
    };
  }

  /**
   * Imports an export document or bare manifest. Built-in ids can never be
   * targeted; use `asName` to save a built-in under a fresh custom id.
   * Existing custom presets require `overwrite: true` (version increments).
   */
  async importPreset(input: unknown, options: ImportPresetOptions): Promise<PresetSaveResult> {
    const scopeKey = this.assertScopeKey(options.scopeKey);
    const source = assertCustomSource(options.source);
    const raw = this.extractImportRecord(input);
    const rawName = typeof raw['name'] === 'string'
      ? raw['name'].trim()
      : typeof raw['id'] === 'string' ? raw['id'].trim() : '';
    const rawId = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
    if (rawId !== '' && rawName !== '' && rawId !== rawName) {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Imported preset id and name must be identical.');
    }
    const asName = options.asName !== undefined ? options.asName.trim() : undefined;
    if (options.asName !== undefined && (asName === undefined || asName === '')) {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, 'asName must be a non-empty preset id when provided.');
    }
    const targetName = asName ?? rawName;
    if (targetName === '') {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Imported preset needs a name (or an explicit asName).');
    }
    if (this.builtinPresets.has(targetName)) {
      throw new AgentError(
        PRESET_ERROR_CODES.CONFLICT,
        asName === undefined
          ? `Preset "${targetName}" is built in and cannot be overwritten. Pass asName (for example "mc_fishing_1") to import it as a new custom preset.`
          : `Cannot import onto built-in preset id "${targetName}". Choose a custom id.`,
        { name: targetName, reason: 'builtin-readonly' },
      );
    }
    const existing = await this.readRepository(() => this.repository.get(scopeKey, targetName));
    if (existing !== null && options.overwrite !== true) {
      throw new AgentError(
        PRESET_ERROR_CODES.CONFLICT,
        `Preset "${targetName}" already exists in this scope. Pass overwrite: true or a different asName.`,
        { name: targetName, existingVersion: existing.version },
      );
    }
    const importInput: Record<string, unknown> = { ...raw, id: targetName, name: targetName };
    return this.saveCustomPreset(importInput, {
      scopeKey,
      source,
      ...(options.owner !== undefined ? { owner: options.owner } : {}),
      ...(options.expectedCategory !== undefined ? { expectedCategory: options.expectedCategory } : {}),
    });
  }

  /* ------------------------------ skill docs ----------------------------- */

  async buildSkillCatalog(
    category: string,
    options: { readonly scopeKey: string },
  ): Promise<PresetSkillDoc> {
    const categoryManifest = this.categories.get(category);
    if (categoryManifest === undefined) {
      throw new AgentError(PRESET_ERROR_CODES.NOT_FOUND, `Unknown preset category "${category}".`, {
        category,
        availableCategories: [...this.categories.keys()],
      });
    }
    const scopeKey = this.assertScopeKey(options.scopeKey);
    const entries = await this.listPresets({ scopeKey, category, includeDisabled: false });
    return buildSkillCatalog(categoryManifest, entries);
  }

  /* ------------------------------ domain entry --------------------------- */

  /**
   * `mc_<category>(args)` router. Never throws for expected failures: every
   * outcome is a `PresetDomainResult` carrying an AgentError-shaped payload.
   *
   * Routing:
   *  - `{}` / `{ action: "skill" | "help" | "doc" }` -> skill document
   *  - `{ preset, args?, config? }` -> execute that preset
   *  - `{ action: "list" | "get" | "validate" | "save" | "delete" | "enable" |
   *    "disable" | "export" | "import" | "execute", ... }` -> management
   */
  async domainEntry(
    category: string,
    rawArgs: unknown,
    ctx: ActionContext,
    options: PresetDomainOptions = {},
  ): Promise<PresetDomainResult> {
    let action: PresetDomainAction = 'skill';
    let presetForResponse: string | undefined;
    try {
      const categoryManifest = this.categories.get(category);
      if (categoryManifest === undefined) {
        throw new AgentError(PRESET_ERROR_CODES.NOT_FOUND, `Unknown preset category "${category}".`, {
          category,
          availableCategories: [...this.categories.keys()],
        });
      }
      if (rawArgs !== undefined && rawArgs !== null && !isPresetRecord(rawArgs)) {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Domain arguments must be a plain object.');
      }
      const args: Record<string, unknown> = isPresetRecord(rawArgs) ? rawArgs : {};
      const rawAction = args['action'];
      if (rawAction !== undefined) {
        if (typeof rawAction !== 'string') {
          throw new AgentError(PRESET_ERROR_CODES.INVALID, 'action must be a string.', { actions: ACTION_NAMES });
        }
        const normalized = normalizeDomainAction(rawAction);
        if (normalized === undefined) {
          throw new AgentError(PRESET_ERROR_CODES.INVALID, `Unknown domain action "${rawAction}".`, { actions: ACTION_NAMES });
        }
        action = normalized;
      } else {
        action = args['preset'] === undefined && args['script'] === undefined ? 'skill' : 'execute';
      }

      if (action === 'execute' || action === 'get' || action === 'export' || action === 'delete' || action === 'enable' || action === 'disable') {
        const name = readPresetName(args);
        if (name !== undefined) presetForResponse = name;
      }

      if (options.readOnly === true && READ_ONLY_ACTIONS.has(action)) {
        throw new AgentError(
          PRESET_ERROR_CODES.READ_ONLY,
          `This domain entry is read-only; action "${action}" is not allowed here.`,
          { action, readOnly: true },
        );
      }

      const scopeKey = this.assertScopeKey(options.scopeKey ?? presetScopeKey(ctx.identity));
      const includeDisabled = options.includeDisabled === true || args['includeDisabled'] === true;

      switch (action) {
        case 'skill': {
          const skill = await this.buildSkillCatalog(category, { scopeKey });
          return { ok: true, category, action, result: skill };
        }
        case 'list': {
          const presets = await this.listPresets({ scopeKey, category, includeDisabled });
          return { ok: true, category, action, presets };
        }
        case 'get': {
          const name = this.requirePresetName(args, 'get');
          presetForResponse = name;
          const entry = await this.getEntryInCategory(name, scopeKey, category);
          if (entry === null) {
            throw new AgentError(PRESET_ERROR_CODES.NOT_FOUND, `Preset "${name}" was not found in category "${category}" for this scope.`, { name, category });
          }
          return { ok: true, category, action, preset: entry.manifest.name, entry };
        }
        case 'validate': {
          const manifestInput = extractManifestArg(args);
          if (manifestInput !== undefined) {
            const validation = this.validateCustomPreset(manifestInput, { expectedCategory: category });
            if (!validation.ok) {
              const error = new AgentError(
                PRESET_ERROR_CODES.INVALID,
                `Invalid preset manifest: ${formatPresetIssues(validation.issues)}`,
                { issues: validation.issues },
              );
              return { ...this.domainError(category, action, error), validation };
            }
            const validName = requestedNameOf(manifestInput);
            return {
              ok: true,
              category,
              action,
              validation,
              ...(validName !== undefined ? { preset: validName } : {}),
            };
          }
          const name = readPresetName(args);
          if (name === undefined) {
            throw new AgentError(PRESET_ERROR_CODES.INVALID, 'validate requires a manifest object (or "preset" id) to validate.');
          }
          presetForResponse = name;
          const entry = await this.getEntryInCategory(name, scopeKey, category);
          if (entry === null) {
            throw new AgentError(PRESET_ERROR_CODES.NOT_FOUND, `Preset "${name}" was not found in category "${category}" for this scope.`, { name, category });
          }
          const validation = validatePresetManifest(entry.manifest, { allowBuiltinSource: true, expectedCategory: category });
          if (!validation.ok) {
            return {
              ...this.domainError(category, action, new AgentError(PRESET_ERROR_CODES.INVALID, `Stored preset "${name}" is invalid: ${formatPresetIssues(validation.issues)}`, { issues: validation.issues })),
              validation,
            };
          }
          return { ok: true, category, action, preset: name, validation, entry };
        }
        case 'save': {
          const manifestInput = extractManifestArg(args);
          if (manifestInput === undefined) {
            throw new AgentError(PRESET_ERROR_CODES.INVALID, 'action "save" requires a manifest object (or a preset name plus definition).');
          }
          const source = resolveWriteSource(args['source'], options.source);
          const owner = typeof args['owner'] === 'string' && args['owner'].trim() !== ''
            ? args['owner']
            : options.owner;
          presetForResponse = requestedNameOf(manifestInput) ?? presetForResponse;
          const saved = await this.saveCustomPreset(manifestInput, {
            scopeKey,
            source,
            expectedCategory: category,
            ...(owner !== undefined ? { owner } : {}),
          });
          const entry: PresetEntry = { manifest: saved.preset, builtin: false, scopeKey };
          return { ok: true, category, action, preset: saved.preset.name, save: saved, entry };
        }
        case 'import': {
          const rawInput = isPresetRecord(args['document'])
            ? args['document']
            : isPresetRecord(args['manifest'])
              ? args['manifest']
              : isPresetRecord(args['exportDocument'])
                ? args['exportDocument']
                : isPresetRecord(args['preset'])
                  ? args['preset']
                : undefined;
          if (rawInput === undefined) {
            throw new AgentError(PRESET_ERROR_CODES.INVALID, 'action "import" requires an export document in "document".');
          }
          const source = resolveWriteSource(args['source'], options.source);
          const rawAsName = args['asName'];
          if (rawAsName !== undefined && (typeof rawAsName !== 'string' || rawAsName.trim() === '')) {
            throw new AgentError(PRESET_ERROR_CODES.INVALID, 'asName must be a non-empty preset id when provided.');
          }
          const owner = typeof args['owner'] === 'string' && args['owner'].trim() !== ''
            ? args['owner']
            : options.owner;
          const saved = await this.importPreset(rawInput, {
            scopeKey,
            source,
            expectedCategory: category,
            ...(rawAsName !== undefined ? { asName: rawAsName } : {}),
            ...(args['overwrite'] === true ? { overwrite: true } : {}),
            ...(owner !== undefined ? { owner } : {}),
          });
          const entry: PresetEntry = { manifest: saved.preset, builtin: false, scopeKey };
          presetForResponse = saved.preset.name;
          return { ok: true, category, action, preset: saved.preset.name, save: saved, entry };
        }
        case 'delete': {
          const name = this.requirePresetName(args, 'delete');
          presetForResponse = name;
          await this.requireEntryInCategory(name, scopeKey, category, 'delete');
          const deleted = await this.deletePreset(name, { scopeKey });
          return { ok: true, category, action, preset: name, deleted };
        }
        case 'enable':
        case 'disable': {
          const name = this.requirePresetName(args, action);
          presetForResponse = name;
          await this.requireEntryInCategory(name, scopeKey, category, action);
          const entry = action === 'enable'
            ? await this.enablePreset(name, { scopeKey })
            : await this.disablePreset(name, { scopeKey });
          return { ok: true, category, action, preset: name, entry };
        }
        case 'export': {
          const name = this.requirePresetName(args, 'export');
          presetForResponse = name;
          await this.requireEntryInCategory(name, scopeKey, category, 'export');
          const exportDocument = await this.exportPreset(name, { scopeKey });
          return { ok: true, category, action, preset: name, exportDocument };
        }
        case 'execute': {
          let entry: PresetEntry;
          if (args['script'] !== undefined) {
            if (categoryManifest.allowInlineScript !== true || args['preset'] !== undefined || args['name'] !== undefined) {
              throw new AgentError(PRESET_ERROR_CODES.INVALID, `Category "${category}" does not accept inline scripts alongside or without a preset.`);
            }
            const built = this.buildCustomCandidate({
              name: `mc_${category}_inline`, description: `One-shot ${category} script`,
              paramsSchema: { type: 'object', properties: {}, additionalProperties: true },
              implementation: {
                kind: 'sandbox', language: 'javascript', apiVersion: 1, source: args['script'],
                maxSteps: args['maxSteps'] ?? 1000, timeoutMs: args['timeoutMs'] ?? 600000,
              },
            }, { source: 'ai', existing: null, nowIso: this.clock.nowIso(), expectedCategory: category });
            if (built.manifest === null) throw new AgentError(PRESET_ERROR_CODES.INVALID, formatPresetIssues(built.issues));
            entry = { manifest: built.manifest, builtin: false, scopeKey };
          } else {
            const name = this.requirePresetName(args, 'execute');
            presetForResponse = name;
            entry = await this.requireEntryInCategory(name, scopeKey, category, action);
          }
          const paramsInput = args['args'] ?? args['params'];
          const deps = mergeExecutionDeps(this.execution, options);
          const execution = await this.executeEntry(entry, paramsInput, args['config'], ctx, deps);
          return {
            ok: execution.ok,
            category,
            action,
            preset: execution.preset,
            execution,
            ...(execution.result !== undefined ? { result: execution.result } : {}),
            ...(execution.steps !== undefined ? { steps: execution.steps } : {}),
            ...(execution.logs !== undefined ? { logs: execution.logs } : {}),
            ...(execution.error !== undefined ? { error: execution.error } : {}),
          };
        }
        default:
          throw new AgentError(PRESET_ERROR_CODES.INVALID, `Unsupported domain action "${String(action)}".`);
      }
    } catch (error: unknown) {
      const payload = presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED);
      return {
        ok: false,
        category,
        action,
        ...(presetForResponse !== undefined ? { preset: presetForResponse } : {}),
        error: payload,
      };
    }
  }

  /* ------------------------------- internals ----------------------------- */

  private assertScopeKey(scopeKey: string): string {
    if (typeof scopeKey !== 'string' || scopeKey.trim() === '') {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, 'scopeKey must be a non-empty string.');
    }
    return scopeKey;
  }

  private assertPresetName(name: string): string {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (trimmed === '') {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Preset name must be a non-empty string.');
    }
    return trimmed;
  }

  private assertNotBuiltin(name: string, verb: string): void {
    if (this.builtinPresets.has(name)) {
      throw new AgentError(
        PRESET_ERROR_CODES.CONFLICT,
        `Built-in preset "${name}" is read-only and cannot be ${verb}.`,
        { name, reason: 'builtin-readonly' },
      );
    }
  }

  private requirePresetName(args: Record<string, unknown>, action: PresetDomainAction): string {
    const name = readPresetName(args);
    if (name === undefined) {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, `action "${action}" requires a "preset" id (string).`);
    }
    return name;
  }

  private categoryHintFor(name: string): string {
    const parts = name.split('_');
    return parts[1] !== undefined && parts[1] !== '' ? parts[1] : 'domain';
  }

  private async readRepository<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error: unknown) {
      throw toAgentError(error, PRESET_ERROR_CODES.EXECUTION_FAILED);
    }
  }

  private async getEntryInCategory(name: string, scopeKey: string, category: string): Promise<PresetEntry | null> {
    const entry = await this.getPreset(name, { scopeKey });
    return entry?.manifest.category === category ? entry : null;
  }

  private async requireEntryInCategory(name: string, scopeKey: string, category: string, action: PresetDomainAction): Promise<PresetEntry> {
    const entry = await this.getEntryInCategory(name, scopeKey, category);
    if (entry === null) {
      throw new AgentError(
        PRESET_ERROR_CODES.NOT_FOUND,
        `Preset "${name}" was not found in category "${category}" for this scope.`,
        { name, category, action },
      );
    }
    return entry;
  }

  private async setCustomEnabled(
    name: string,
    enabled: boolean,
    options: { readonly scopeKey: string },
  ): Promise<PresetEntry> {
    const checkedName = this.assertPresetName(name);
    const scopeKey = this.assertScopeKey(options.scopeKey);
    this.assertNotBuiltin(checkedName, enabled ? 'enabled' : 'disabled');
    const existing = await this.readRepository(() => this.repository.get(scopeKey, checkedName));
    if (existing === null) {
      throw new AgentError(PRESET_ERROR_CODES.NOT_FOUND, `Custom preset "${checkedName}" was not found in this scope.`, { name: checkedName, scopeKey });
    }
    const updated = await this.readRepository(() => this.repository.setEnabled(scopeKey, checkedName, enabled));
    if (updated === null) {
      throw new AgentError(PRESET_ERROR_CODES.NOT_FOUND, `Custom preset "${checkedName}" was not found in this scope.`, { name: checkedName, scopeKey });
    }
    this.logger?.info(enabled ? 'Enabled custom preset' : 'Disabled custom preset', { name: checkedName, scopeKey });
    const normalized: PresetManifest = updated.enabled === enabled
      ? updated
      : { ...updated, enabled, updatedAt: this.clock.nowIso() };
    return { manifest: clonePresetManifest(normalized), builtin: false, scopeKey };
  }

  private extractImportRecord(input: unknown): Record<string, unknown> {
    if (!isPresetRecord(input)) {
      throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Import requires an export document or a preset manifest object.');
    }
    if (input['format'] !== undefined) {
      if (input['format'] !== 'mc-agent-preset') {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Unsupported preset export format; expected "mc-agent-preset".');
      }
      if (input['formatVersion'] !== undefined && input['formatVersion'] !== 1) {
        throw new AgentError(PRESET_ERROR_CODES.UNSUPPORTED, 'Unsupported preset export formatVersion; expected 1.');
      }
      const inner = input['preset'];
      if (!isPresetRecord(inner)) {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Preset export document is missing its "preset" object.');
      }
      return inner;
    }
    if (isPresetRecord(input['preset']) && input['name'] === undefined && input['id'] === undefined && input['category'] === undefined) {
      return input['preset'];
    }
    return input;
  }

  private buildCustomCandidate(input: unknown, options: BuildCandidateOptions): BuildCandidateResult {
    if (!isPresetRecord(input)) {
      return { manifest: null, issues: [issuePath('$', 'INVALID_MANIFEST', 'Preset manifest must be a plain object.')] };
    }
    const issues: PresetValidationIssue[] = [];
    const add = (path: string, code: string, message: string): void => {
      issues.push(issuePath(path, code, message));
    };

    const rawName = input['name'];
    const rawId = input['id'];
    if (rawName !== undefined && typeof rawName !== 'string') add('name', 'INVALID_NAME', 'name must be a non-empty string.');
    else if (typeof rawName === 'string' && rawName.trim() === '') add('name', 'INVALID_NAME', 'name must be a non-empty string.');
    if (rawId !== undefined && typeof rawId !== 'string') add('id', 'INVALID_ID', 'id must be a non-empty string.');
    else if (typeof rawId === 'string' && rawId.trim() === '') add('id', 'INVALID_ID', 'id must be a non-empty string.');
    const nameText = typeof rawName === 'string' ? rawName.trim() : '';
    const idText = typeof rawId === 'string' ? rawId.trim() : '';
    if (typeof rawName === 'string' && typeof rawId === 'string' && nameText !== idText) {
      add('id', 'ID_NAME_MISMATCH', 'id and name must be identical.');
    }
    const name = nameText !== '' ? nameText : idText !== '' ? idText : undefined;

    let category: unknown = input['category'];
    if (options.expectedCategory !== undefined) {
      if (category !== undefined && category !== options.expectedCategory) {
        add('category', 'CATEGORY_MISMATCH', `Preset category "${typeof category === 'string' ? category : '(invalid)'}" does not match domain category "${options.expectedCategory}".`);
      }
      category = options.expectedCategory;
    }

    const existing = options.existing;
    const version = existing !== null ? existing.version + 1 : 1;
    const createdAt = existing !== null ? existing.createdAt : options.nowIso;
    const enabled = typeof input['enabled'] === 'boolean'
      ? input['enabled']
      : existing?.enabled ?? true;
    const ownerValue: unknown = input['owner'] !== undefined
      ? input['owner']
      : options.owner ?? existing?.owner;

    const candidate: Record<string, unknown> = {
      id: name ?? rawId,
      name: name ?? rawName,
      category,
      version,
      description: input['description'],
      paramsSchema: input['paramsSchema'] === undefined ? emptyParamsSchema() : input['paramsSchema'],
      implementation: input['implementation'],
      source: options.source,
      enabled,
      createdAt,
      updatedAt: options.nowIso,
    };
    for (const key of ['configSchema', 'configDefaults', 'requirements', 'tags', 'metadata']) {
      if (input[key] !== undefined) candidate[key] = input[key];
    }
    if (ownerValue !== undefined) candidate['owner'] = ownerValue;

    const parsed = parsePresetManifest(candidate, {
      allowBuiltinSource: false,
      ...(options.expectedCategory !== undefined ? { expectedCategory: options.expectedCategory } : {}),
    });
    issues.push(...parsed.issues);
    const manifest = parsed.manifest;
    if (manifest === null) return { manifest: null, issues };

    if (this.builtinPresets.has(manifest.name)) {
      add('name', 'BUILTIN_CONFLICT', `Preset id "${manifest.name}" belongs to a built-in preset and cannot be overridden.`);
    }
    const categoryManifest = this.categories.get(manifest.category);
    if (categoryManifest === undefined) {
      add('category', 'UNKNOWN_CATEGORY', `Unknown preset category "${manifest.category}". Available: ${[...this.categories.keys()].join(', ')}.`);
    } else {
      const effectiveConfigSchema = mergeConfigSchemas(categoryManifest.configSchema, manifest.configSchema);
      const mergedDefaults = applySchemaDefaults(effectiveConfigSchema, {
        ...categoryManifest.configDefaults,
        ...(manifest.configDefaults ?? {}),
      });
      issues.push(...validateSchemaValues(effectiveConfigSchema, mergedDefaults, { path: 'config' }).issues);
    }
    if (issues.some((issue) => issue.severity === 'error')) return { manifest: null, issues };
    return { manifest, issues };
  }

  private async executeEntry(
    entry: PresetEntry,
    paramsInput: unknown,
    configInput: unknown,
    ctx: ActionContext,
    deps: PresetExecutionDeps,
  ): Promise<PresetExecutionResult> {
    const manifest = entry.manifest;
    const startedAt = this.clock.nowMs();
    const elapsed = (): number => Math.max(0, this.clock.nowMs() - startedAt);
    const baseInfo = {
      preset: manifest.name,
      version: manifest.version,
      source: manifest.source,
      builtin: entry.builtin,
      kind: manifest.implementation.kind,
    };
    const failResult = (
      error: PresetErrorPayload,
      extra: { readonly steps?: readonly DeclarativeStepResult[]; readonly logs?: readonly string[]; readonly stats?: PresetSandboxStats } = {},
    ): PresetExecutionResult => ({
      ...baseInfo,
      ok: false,
      error,
      ...(extra.steps !== undefined ? { steps: extra.steps } : {}),
      ...(extra.logs !== undefined ? { logs: extra.logs } : {}),
      ...(extra.stats !== undefined ? { stats: extra.stats } : {}),
      durationMs: elapsed(),
    });

    try {
      if (!manifest.enabled) {
        return failResult({ code: PRESET_ERROR_CODES.DISABLED, message: `Preset "${manifest.name}" is disabled; enable it before executing.` });
      }
      const category = this.categories.get(manifest.category);
      if (category === undefined) {
        return failResult({ code: PRESET_ERROR_CODES.INVALID, message: `Preset "${manifest.name}" belongs to unknown category "${manifest.category}".` });
      }
      const reqs = manifest.requirements;
      if (reqs !== undefined) {
        const unmet: string[] = [];
        if (reqs.backends !== undefined && reqs.backends.length > 0 && deps.backend !== undefined) {
          if (!reqs.backends.includes(deps.backend)) unmet.push(`backend(${reqs.backends.join('|')})`);
        }
        if (reqs.adapters !== undefined && reqs.adapters.length > 0 && deps.adapter !== undefined) {
          if (!reqs.adapters.includes(deps.adapter)) unmet.push(`adapter(${reqs.adapters.join('|')})`);
        }
        if (reqs.capabilities !== undefined && reqs.capabilities.length > 0 && deps.capabilities !== undefined) {
          for (const cap of reqs.capabilities) {
            if (!deps.capabilities.includes(cap)) unmet.push(`capability:${cap}`);
          }
        }
        if (reqs.environment !== undefined && reqs.environment.length > 0 && deps.environment !== undefined) {
          for (const envTag of reqs.environment) {
            if (!deps.environment.includes(envTag)) unmet.push(`env:${envTag}`);
          }
        }
        if (reqs.items !== undefined && reqs.items.length > 0 && deps.itemCounts !== undefined) {
          for (const reqItem of reqs.items) {
            const need = reqItem.count ?? 1;
            const have = deps.itemCounts[reqItem.name] ?? 0;
            if (have < need) unmet.push(`item:${reqItem.name}<${String(need)}`);
          }
        }
        if (unmet.length > 0) {
          return failResult({
            code: PRESET_ERROR_CODES.REQUIREMENTS_UNMET,
            message: `Preset "${manifest.name}" requirements unmet: ${unmet.join(', ')}.`,
            details: { unmet },
          });
        }
      }

      const resolvedParams = resolveSchemaValues(manifest.paramsSchema, paramsInput ?? {}, { path: 'args' });
      if (!resolvedParams.validation.ok) {
        return failResult({
          code: PRESET_ERROR_CODES.INVALID,
          message: `Invalid arguments for preset "${manifest.name}": ${formatPresetIssues(resolvedParams.validation.issues)}`,
          details: { issues: resolvedParams.validation.issues },
        });
      }
      if (configInput !== undefined && configInput !== null && !isPresetRecord(configInput)) {
        return failResult({ code: PRESET_ERROR_CODES.INVALID, message: 'Preset config overrides must be a plain object.' });
      }
      const overrides: Record<string, unknown> = isPresetRecord(configInput) ? { ...configInput } : {};
      const mergedConfig: Record<string, unknown> = {
        ...category.configDefaults,
        ...(manifest.configDefaults ?? {}),
        ...overrides,
      };
      const effectiveConfigSchema = mergeConfigSchemas(category.configSchema, manifest.configSchema);
      const resolvedConfig = resolveSchemaValues(effectiveConfigSchema, mergedConfig, { path: 'config' });
      if (!resolvedConfig.validation.ok) {
        return failResult({
          code: PRESET_ERROR_CODES.INVALID,
          message: `Invalid configuration: ${formatPresetIssues(resolvedConfig.validation.issues)}`,
          details: { issues: resolvedConfig.validation.issues },
        });
      }

      if (manifest.implementation.kind === 'declarative') {
        if (deps.invoker === undefined) {
          return failResult({
            code: PRESET_ERROR_CODES.UNSUPPORTED,
            message: 'No PresetToolInvoker is bound; declarative preset execution is unavailable.',
          });
        }
        const run = await runDeclarativePreset(manifest.implementation, {
          invoker: deps.invoker,
          ctx,
          params: resolvedParams.values,
          config: resolvedConfig.values,
          ...(deps.maxStepExecutions !== undefined ? { maxStepExecutions: deps.maxStepExecutions } : {}),
        });
        return {
          ...baseInfo,
          ok: run.ok,
          result: run.result,
          steps: run.steps,
          ...(run.error !== undefined ? { error: run.error } : {}),
          durationMs: elapsed(),
        };
      }

      if (deps.sandbox === undefined) {
        return failResult({
          code: PRESET_ERROR_CODES.UNSUPPORTED,
          message: 'No PresetSandboxPort is bound; sandbox preset execution is unavailable.',
        });
      }
      if (deps.invoker === undefined) {
        return failResult({
          code: PRESET_ERROR_CODES.UNSUPPORTED,
          message: 'No PresetToolInvoker is bound; sandbox presets cannot call tools.',
        });
      }
      const implementation = manifest.implementation;
      const maxSteps = implementation.maxSteps ?? deps.defaultMaxSteps ?? PRESET_SANDBOX_DEFAULTS.maxSteps;
      const timeoutMs = implementation.timeoutMs ?? deps.defaultTimeoutMs ?? PRESET_SANDBOX_DEFAULTS.timeoutMs;
      const allowedTools = deps.allowedTools ?? category.api.map((apiDoc) => apiDoc.name);
      let gateway;
      try {
        gateway = createSandboxToolGateway({ invoker: deps.invoker, allowedTools, maxCalls: maxSteps });
      } catch (error: unknown) {
        return failResult(presetErrorPayload(error, PRESET_ERROR_CODES.INVALID));
      }
      let run: PresetSandboxRunResult;
      try {
        run = await deps.sandbox.run({
          source: implementation.source,
          apiVersion: implementation.apiVersion,
          params: resolvedParams.values,
          config: resolvedConfig.values,
          ctx,
          timeoutMs,
          maxSteps,
          gateway,
        });
      } catch (error: unknown) {
        return failResult(presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED));
      }
      return {
        ...baseInfo,
        ok: run.ok,
        ...(run.ok && run.value !== undefined ? { result: run.value } : {}),
        ...(run.logs !== undefined ? { logs: run.logs } : {}),
        ...(run.stats !== undefined ? { stats: run.stats } : {}),
        ...(!run.ok
          ? {
              error: run.error ?? {
                code: PRESET_ERROR_CODES.EXECUTION_FAILED,
                message: 'Sandbox preset failed without an error payload.',
              },
            }
          : {}),
        durationMs: elapsed(),
      };
    } catch (error: unknown) {
      return failResult(presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED));
    }
  }

  private domainError(category: string, action: PresetDomainAction, error: unknown): PresetDomainResult {
    return {
      ok: false,
      category,
      action,
      error: presetErrorPayload(error, PRESET_ERROR_CODES.EXECUTION_FAILED),
    };
  }
}

export function createPresetRegistry(options: PresetRegistryOptions): PresetRegistry {
  return new PresetRegistry(options);
}
