/**
 * Dynamic domain-entry tool definitions (`mc_<category>`) and handlers.
 *
 * One tool is generated per preset category manifest (e.g. `fishing` ->
 * `mc_fishing`). The handler delegates every call to
 * `PresetRegistry.domainEntry(category, args, ctx, options)`, which owns skill
 * documentation, preset execution, validation and custom-preset management.
 *
 * Read-only policy: audience `chat` or `plugin` sets `readOnly: true`, so
 * `domainEntry` rejects execute/save/delete/enable/disable/import with
 * `PRESET_READ_ONLY` while skill/list/get/validate/export stay available.
 * Worker calls are fully writable. `worker`/`admin`/`chat`/`plugin` are all
 * listed in `audiences` so the runtime gate does not reject chat before the
 * handler can apply the read-only policy.
 */
import { z } from 'zod';
import type { SurvivalTask } from './survival-task.ts';
import type { SessionIdentity } from '../../ports/index.ts';
import {
  presetScopeKey,
  type CustomPresetSource,
  type PresetCategoryManifest,
  type PresetDomainOptions,
  type PresetExecutionDeps,
  type PresetRegistry,
} from '../../modules/automation/index.ts';
import { defineTool } from '../../tools/core/index.ts';
import type {
  AnyToolDefinition,
  ToolAnnotations,
  ToolAudience,
  ToolExecution,
  ToolHandler,
} from '../../tools/core/index.ts';
import { bindingUnavailable, resolveToolAudience, toActionContext } from './session-tool-host.ts';

/* -------------------------------------------------------------------------- */
/* Input schema                                                               */
/* -------------------------------------------------------------------------- */

const DOMAIN_ACTION_NAMES = [
  'skill',
  'help',
  'doc',
  'manual',
  'describe',
  'execute',
  'run',
  'save',
  'list',
  'get',
  'validate',
  'delete',
  'enable',
  'disable',
  'export',
  'import',
] as const;

const presetRecordSchema = z.record(z.string(), z.unknown());

/**
 * Loose object: known fields get validation/descriptions, unknown fields are
 * preserved untouched so new preset/manifest fields are never silently
 * dropped before `PresetRegistry.domainEntry` inspects them.
 */
export const domainToolInputSchema = z.looseObject({
  action: z.enum(DOMAIN_ACTION_NAMES).optional()
    .describe('skill (default with no preset) | execute (default with preset) | list | get | validate | save | delete | enable | disable | export | import'),
  preset: z.union([z.string().min(1), presetRecordSchema]).optional()
    .describe('Preset id such as "mc_fishing_default" or "mc_fishing_1"; for save/validate a manifest object is also accepted'),
  name: z.string().min(1).optional().describe('Alias of preset id for get/delete/enable/disable/export/validate'),
  args: presetRecordSchema.optional().describe('预设的参数对象，例如 { logCount: 16 }（先用 action=skill 查每个预设支持哪些参数）'),
  params: presetRecordSchema.optional().describe('Alias of args for execute'),
  config: presetRecordSchema.optional().describe('Configuration overrides for execute'),
  manifest: presetRecordSchema.optional().describe('Custom preset manifest for save/validate'),
  definition: presetRecordSchema.optional().describe('Custom preset manifest body (combined with a string preset id) for save/validate'),
  document: z.unknown().optional().describe('Export document or bare manifest for import'),
  exportDocument: z.unknown().optional().describe('Alias of document for import'),
  asName: z.string().min(1).optional().describe('New custom preset id when importing a built-in or renaming an import'),
  overwrite: z.boolean().optional().describe('Allow replacing an existing custom preset on import'),
  source: z.enum(['ai', 'owner']).optional().describe('Attribution recorded for saved/imported presets (default ai)'),
  owner: z.string().min(1).optional().describe('Owner label recorded for saved/imported presets'),
  includeDisabled: z.boolean().optional().describe('Include disabled presets in skill/list output'),
});

export type DomainToolInput = z.infer<typeof domainToolInputSchema>;

const survivalInput = domainToolInputSchema.extend({
  action: z.enum([...DOMAIN_ACTION_NAMES, 'status']).optional()
    .describe('执行预设/脚本默认走 execute（可不传）；查任务进度传 status（配 taskId）；查预设目录传 skill；列出预设传 list'),
  script: z.string().min(1).max(200000).optional()
    .describe('自定义脚本字符串，形如 async (mc, params) => { ... }。沙箱内用 mc.工具短名(参数对象) 调工具（不带 mc_ 前缀），如 mc.observe({action:"scene"})、mc.inventory({action:"summary"})、mc.goto({target:{kind:"position",x,y,z}})、mc.dig({target:{kind:"block",x,y,z}})，返回 Promise 需 await；检查返回的 ok:false 并抛错中止。'),
  preset: z.union([z.string().min(1), presetRecordSchema]).optional()
    .describe('内置预设名（字符串）：mc_survival_escape_to_shore（水中脱困）、mc_survival_chop_tree（args.logCount 砍树）、mc_survival_iron（args.ironCount 挖铁）、mc_survival_mine_shaft（args.steps/targetY 挖竖井）等，完整列表用 action=skill 查'),
  background: z.boolean().optional().describe('true 时立即返回 taskId 后台执行（推荐长任务使用），稍后用 { action: "status", taskId } 查结果'),
  taskId: z.string().min(1).optional().describe('background:true 返回的任务 id，用于 action=status 查询'),
  timeoutMs: z.number().int().min(1).max(600000).optional().describe('脚本/预设超时毫秒数'),
  maxSteps: z.number().int().min(1).max(10000).optional().describe('脚本最大工具调用步数上限'),
});

/* -------------------------------------------------------------------------- */
/* Category descriptors and definitions                                       */
/* -------------------------------------------------------------------------- */

export type DomainCategoryInput = string | PresetCategoryManifest;

export interface DomainCategoryDescriptor {
  readonly category: string;
  readonly title: string;
  readonly summary: string;
  readonly allowInlineScript?: boolean;
  readonly supportsBackground?: boolean;
}

export interface CreateDomainToolOptions {
  readonly presetRegistry?: PresetRegistry | null;
}

const DOMAIN_AUDIENCES: readonly ToolAudience[] = Object.freeze(['chat', 'worker', 'plugin', 'admin']);

const DOMAIN_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});

/**
 * One static entry handles both read-only inspection and mutations, so it is
 * conservatively classified as `mutate`; the handler's read-only guard and
 * `domainEntry` enforce per-action permissions.
 */
const DOMAIN_EXECUTION: ToolExecution = Object.freeze({
  mode: 'mutate',
  preemptible: true,
  preemptsIdle: true,
  priority: 100,
});

function humanizeCategory(category: string): string {
  const spaced = category.replace(/_/g, ' ').trim();
  return spaced === '' ? category : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function describeDomainCategory(
  input: DomainCategoryInput,
  presetRegistry?: PresetRegistry | null,
): DomainCategoryDescriptor {
  const manifest: PresetCategoryManifest | null = typeof input === 'string'
    ? (presetRegistry?.getCategory(input) ?? null)
    : input;
  if (manifest !== null) {
    return {
      category: manifest.category,
      title: manifest.title,
      summary: manifest.summary,
      ...(manifest.allowInlineScript === true ? { allowInlineScript: true } : {}),
      ...(manifest.supportsBackground === true ? { supportsBackground: true } : {}),
    };
  }
  const category = typeof input === 'string' ? input : input.category;
  return { category, title: humanizeCategory(category), summary: '' };
}

function buildDomainDescription(descriptor: DomainCategoryDescriptor): string {
  const parts: string[] = [];
  if (descriptor.allowInlineScript === true || descriptor.supportsBackground === true) {
    parts.push(
      'mc_survival 多步生存任务工具（可跑内置预设或自定义脚本，支持后台运行）。'
      + '最快用法：直接传 preset + args，例如 { preset: "mc_survival_chop_tree", args: { logCount: 16 } } 砍树、{ preset: "mc_survival_iron", args: { ironCount: 32 } } 挖铁。'
      + '查有哪些预设和参数：{ action: "skill" }（返回精简预设目录）；后台跑加 background:true 立即拿 taskId，再用 { action: "status", taskId } 查进度。'
      + '自定义脚本：传 script 字符串（格式见 script 字段说明）。',
    );
  } else {
    parts.push(
      `${descriptor.title} 领域入口（mc_${descriptor.category}）。查预设目录与参数用 {} 或 { action: "skill" }（返回预设列表、参数与 exampleArgs 示例参数）；执行预设用 { preset: "<预设名>", args: { ... } }。`
      + 'Chat/plugin 调用者只读：不能 execute/save/delete（会报 PRESET_READ_ONLY）。',
    );
  }
  if (descriptor.summary.trim() !== '') parts.push(descriptor.summary);
  return parts.join(' ');
}

function definitionFromDescriptor(descriptor: DomainCategoryDescriptor): AnyToolDefinition {
  return defineTool({
    name: descriptor.category,
    category: 'domain',
    title: `${descriptor.title} domain entry`,
    description: buildDomainDescription(descriptor),
    inputSchema: (descriptor.allowInlineScript === true || descriptor.supportsBackground === true)
      ? survivalInput
      : domainToolInputSchema,
    annotations: DOMAIN_ANNOTATIONS,
    requirements: { scope: 'session' },
    execution: DOMAIN_EXECUTION,
    audiences: DOMAIN_AUDIENCES,
    toolsets: ['domain', 'presets', descriptor.category],
  });
}

/** Builds the `mc_<category>` definition for one category. */
export function createDomainToolDefinition(
  input: DomainCategoryInput,
  options: CreateDomainToolOptions = {},
): AnyToolDefinition {
  return definitionFromDescriptor(describeDomainCategory(input, options.presetRegistry ?? null));
}

/**
 * Builds one domain-entry definition per category (duplicates are ignored).
 * When `presetRegistry` is supplied, string categories reuse the registry's
 * category manifest title/summary and built-in preset documentation context.
 */
export function createDomainToolDefinitions(
  categories: readonly DomainCategoryInput[],
  presetRegistry?: PresetRegistry | null,
): readonly AnyToolDefinition[] {
  const seen = new Set<string>();
  const definitions: AnyToolDefinition[] = [];
  for (const input of categories) {
    const descriptor = describeDomainCategory(input, presetRegistry ?? null);
    if (seen.has(descriptor.category)) continue;
    seen.add(descriptor.category);
    definitions.push(definitionFromDescriptor(descriptor));
  }
  return definitions;
}

/** Convenience: all categories currently registered in a preset registry. */
export function createDomainToolDefinitionsFromRegistry(
  presetRegistry: PresetRegistry,
): readonly AnyToolDefinition[] {
  return createDomainToolDefinitions(presetRegistry.listCategories(), presetRegistry);
}

/* -------------------------------------------------------------------------- */
/* Handler factory                                                            */
/* -------------------------------------------------------------------------- */

export interface DomainToolHandlerOptions {
  readonly survivalTask?: SurvivalTask;
  readonly presetRegistry?: PresetRegistry | null;
  /** Default write source passed to `domainEntry` (default `ai`). */
  readonly source?: CustomPresetSource;
  /** Owner label; falls back to `ToolCallContext.caller.userId`. */
  readonly owner?: string;
  /**
   * Execution overrides (invoker/sandbox/allowlist/budgets) forwarded to
   * `domainEntry`. When omitted, the registry's own configured execution is
   * used; if the registry has none, `domainEntry` returns an explicit
   * `PRESET_UNSUPPORTED` execution failure.
   */
  readonly execution?: PresetExecutionDeps;
  /** Host-level identity used when the tool call has no `session`. */
  readonly fallbackIdentity?: SessionIdentity;
}

/**
 * Creates the `mc_<category>` handler. Missing registry, missing identity and
 * missing execution deps all surface as explicit errors/results, never as a
 * silent success.
 */
export function createDomainToolHandler(
  category: string,
  options: DomainToolHandlerOptions = {},
): ToolHandler<DomainToolInput | z.infer<typeof survivalInput>> {
  return async (args, ctx) => {
    const registry = options.presetRegistry ?? null;
    if (registry === null) throw bindingUnavailable(`mc_${category}`, 'preset registry');
    const actionCtx = toActionContext(ctx, {
      tool: `mc_${category}`,
      ...(options.fallbackIdentity !== undefined ? { fallbackIdentity: options.fallbackIdentity } : {}),
    });
    const audience = resolveToolAudience(ctx);
    const readOnly = audience === 'chat' || audience === 'plugin';
    const owner = options.owner ?? ctx.caller?.userId;
    const identityForScope = ctx.session ?? options.fallbackIdentity;
    const domainOptions: PresetDomainOptions = {
      source: options.source ?? 'ai',
      readOnly,
      ...(owner !== undefined ? { owner } : {}),
      ...(identityForScope !== undefined
        ? { scopeKey: presetScopeKey({ serverKey: identityForScope.serverKey, host: identityForScope.host, port: identityForScope.port, dimension: identityForScope.dimension }) }
        : {}),
      ...(options.execution ?? {}),
    };
    const task = options.survivalTask;
    const categoryMeta = registry.getCategory(category);
    const supportsBackground = categoryMeta?.supportsBackground === true;
    const allowInlineScript = categoryMeta?.allowInlineScript === true;
    if ((supportsBackground || allowInlineScript) && !readOnly && task && domainOptions.invoker) {
      const parsed = survivalInput.safeParse(args);
      if (parsed.success) {
        const survivalArgs = parsed.data;
        if (supportsBackground && survivalArgs.action === 'status') return task.status(survivalArgs.taskId);
        if (survivalArgs.action === 'run' || survivalArgs.action === 'execute' ||
          (survivalArgs.action === undefined && (survivalArgs.preset !== undefined || (allowInlineScript && survivalArgs.script !== undefined)))) {
          return await task.run(supportsBackground && survivalArgs.background === true, actionCtx, domainOptions.invoker,
            (context, invoker) => registry.domainEntry(category, args, context, { ...domainOptions, invoker }));
        }
      }
    }
    return await registry.domainEntry(category, args, actionCtx, domainOptions);
  };
}
