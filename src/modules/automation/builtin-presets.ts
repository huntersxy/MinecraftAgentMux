/**
 * Built-in presets and category (domain entry) manifests.
 *
 * Everything here ships with the repository, is versioned in source control
 * and is never written to PostgreSQL. Categories are pure data: adding a new
 * domain means adding a `PresetCategoryManifest` + presets to these arrays (or
 * passing extra entries to `createPresetRegistry`), with no branching in the
 * registry.
 *
 * Tool names follow the confirmed tool-layer redesign names. The exact tool
 * argument shapes below are a *reference flow* for the fishing domain and are
 * bound by the tool runtime through `PresetToolInvoker`; adjust the built-in
 * data when the tool runtime's final argument schema is frozen.
 */
import {
  deepFreezePresetValue,
  type PresetCategoryManifest,
  type PresetManifest,
  type PresetParamsSchema,
} from './preset-types.ts';

/* -------------------------------------------------------------------------- */
/* Category: fishing                                                          */
/* -------------------------------------------------------------------------- */

const FISHING_CONFIG_SCHEMA: PresetParamsSchema = {
  type: 'object',
  description: 'Fishing configuration shared by every preset in the fishing category.',
  properties: {
    rod: {
      type: 'string',
      default: 'fishing_rod',
      minLength: 1,
      description: 'Item name used as the fishing rod.',
    },
    bait: {
      type: 'string',
      default: '',
      description: 'Optional bait item name; an empty string disables bait.',
    },
    waterSearchRadius: {
      type: 'integer',
      default: 16,
      minimum: 2,
      maximum: 64,
      description: 'Radius (blocks) searched for a fishable water surface.',
    },
    requireOpenSky: {
      type: 'boolean',
      default: true,
      description: 'Only cast when the water surface has open sky above it.',
    },
    autoEquipRod: {
      type: 'boolean',
      default: true,
      description: 'Equip the configured rod into the main hand before casting.',
    },
  },
  additionalProperties: false,
};

const FISHING_CONFIG_DEFAULTS = {
  rod: 'fishing_rod',
  bait: '',
  waterSearchRadius: 16,
  requireOpenSky: true,
  autoEquipRod: true,
} as const;

const FISHING_API = [
  {
    name: 'mc_status',
    domain: 'base',
    summary: 'Read player status: position, health, food, dimension and held item.',
  },
  {
    name: 'mc_observe',
    domain: 'base',
    summary: 'Observe nearby blocks, entities, item drops and inventory contents.',
  },
  {
    name: 'mc_move',
    domain: 'base',
    summary: 'Short local body control: move, jump, sneak, sprint or wait for a duration.',
  },
  {
    name: 'mc_use',
    domain: 'base',
    summary: 'Use an item or block (right-click semantics): equip, cast, reel in, eat, place.',
  },
  {
    name: 'mc_goto',
    domain: 'advanced',
    summary: 'Reach a target once: position, block, entity, item drop or waypoint.',
  },
  {
    name: 'mc_search',
    domain: 'advanced',
    summary: 'Search indexed and nearby containers/item drops for a target item.',
  },
  {
    name: 'mc_get',
    domain: 'advanced',
    summary: 'Retrieve a previously searched item into the inventory.',
  },
  {
    name: 'mc_fishing',
    domain: 'domain',
    summary: 'Fishing domain entry: read this skill document, manage presets, or execute a fishing preset.',
  },
] as const;

const FISHING_CATEGORY: PresetCategoryManifest = {
  category: 'fishing',
  toolName: 'mc_fishing',
  title: 'Fishing',
  summary:
    'Catch fish (and junk or treasure) with a fishing rod. The default flow finds water, equips the rod, then repeats cast -> wait for bite -> reel in -> collect drops.',
  defaultFlow: [
    {
      title: 'Inspect status and surroundings',
      detail: 'Read player status and nearby blocks/entities to confirm a rod, a free hand and a fishable water surface.',
      tools: ['mc_status', 'mc_observe'],
    },
    {
      title: 'Equip the rod',
      detail: 'When autoEquipRod is enabled, move the configured rod into the main hand.',
      tools: ['mc_use'],
    },
    {
      title: 'Cast toward water',
      detail: 'Use the rod toward a water surface within waterSearchRadius, optionally honouring requireOpenSky and bait.',
      tools: ['mc_use'],
    },
    {
      title: 'Wait for a bite',
      detail: 'Wait in place for waitMs; stop early when a bite is observed (the tool runtime returns once the bite event arrives or the wait elapses).',
      tools: ['mc_move', 'mc_observe'],
    },
    {
      title: 'Reel in',
      detail: 'Use the rod again to reel in the catch.',
      tools: ['mc_use'],
    },
    {
      title: 'Collect drops',
      detail: 'When collectDrops is enabled, walk to nearby item drops and pick them up; collection failures are non-fatal and reported.',
      tools: ['mc_goto', 'mc_observe'],
    },
    {
      title: 'Repeat and report',
      detail: 'Repeat the cast cycle for the preset configured count, then refresh status and report the collected drops.',
      tools: ['mc_status'],
    },
  ],
  usage: [
    'Read this manual first: `mc_fishing({})`.',
    'Execute a preset: `mc_fishing({ preset: "mc_fishing_default", args: { waitMs: 9000, collectDrops: true } })` (optional `config` overrides: `{ "requireOpenSky": false }`).',
    'List or inspect presets: `mc_fishing({ action: "list" })`, `mc_fishing({ action: "get", preset: "mc_fishing_default" })`.',
    'Save a custom preset: `mc_fishing({ action: "save", manifest: { ... } })`; validation failures return structured issues and persist nothing.',
    'Manage presets: `action: "enable" | "disable" | "delete" | "export" | "import"` with `preset` (and `asName` / `overwrite` for import).',
  ],
  customGuide: [
    'Preset ids use `mc_<category>_<suffix>`, for example `mc_fishing_1`; built-in ids (for example `mc_fishing_default`) are read-only and cannot be overridden, disabled or deleted.',
    'Declarative implementation: `{ "kind": "declarative", "steps": [ ... ] }`. A tool step is `{ id, tool, args?, when?, repeat?, delayMs?, onError? }`; a group step is `{ kind: "group", id, steps: [...], when?, repeat?, delayMs?, onError? }` and repeats its nested steps as a unit.',
    'Step arguments are JSON with templates: `$params.x`, `$config.x`, `$prev`, `$prev.path`, `$steps.<id>.path`, `$steps.<id>`, arrays via numeric segments (`$steps.find.items.0.name`) and `$$` for a literal dollar sign. A string that is exactly one reference keeps its original type; embedded references are interpolated as text.',
    '`when` accepts a boolean, a template reference (`"$params.collectDrops"`, `"!$prev.ok"`) or literal text; conditions are re-evaluated before every attempt and missing references are falsy.',
    'Failures (thrown errors or a tool returning `{ ok: false, ... }`) stop the preset by default; `onError: "continue"` continues with the next attempt/step. Cancellation and budget exhaustion are always fatal. Every attempt is recorded in `steps`.',
    'Sandbox implementation: `{ "kind": "sandbox", "language": "javascript", "apiVersion": 1, "source": "async function (mc, params, ctx, config) { ... }", "timeoutMs"?: number, "maxSteps"?: number }`. The script may call only the API tools listed below (allowlist), with `await mc.call("mc_search", { ... })` or sugar `await mc.search({ ... })`; it never gets `require`, `import`, `process`, `fs`, network or timers.',
    'Every save validates the full manifest, then persists and activates it immediately with version = previous version + 1 (new presets start at version 1). `createdAt` is preserved on updates; `updatedAt` is set by the registry clock. Disabled presets stay listed but refuse execution.',
    'Import accepts an export document (`format: "mc-agent-preset"`, `formatVersion: 1`) or a bare manifest. Importing a built-in or an existing name requires `asName` / `overwrite: true` respectively; built-in ids can never be overwritten.',
    'The sandbox whitelist for this category is exactly the API table in this document. A tool runtime may narrow it further via execution options but should not silently widen it.',
  ],
  configSchema: FISHING_CONFIG_SCHEMA,
  configDefaults: FISHING_CONFIG_DEFAULTS,
  api: FISHING_API,
  examples: [
    {
      title: 'Declarative variant (mc_fishing_1)',
      description: 'Cast twice with a shorter wait and skip drop collection.',
      code: [
        '{',
        '  "name": "mc_fishing_1",',
        '  "category": "fishing",',
        '  "description": "Quick two-cast fishing variant.",',
        '  "paramsSchema": { "type": "object", "properties": { "waitMs": { "type": "integer", "default": 4000, "minimum": 500 } } },',
        '  "implementation": {',
        '    "kind": "declarative",',
        '    "steps": [',
        '      { "id": "equip", "tool": "mc_use", "args": { "item": "$config.rod", "intent": "equip", "hand": "main_hand" } },',
        '      { "kind": "group", "id": "cycle", "repeat": 2, "steps": [',
        '        { "id": "cast", "tool": "mc_use", "args": { "item": "$config.rod", "intent": "cast", "target": { "kind": "water", "searchRadius": "$config.waterSearchRadius" } } },',
        '        { "id": "wait", "tool": "mc_move", "args": { "mode": "wait", "durationMs": "$params.waitMs" } },',
        '        { "id": "reel", "tool": "mc_use", "args": { "item": "$config.rod", "intent": "reel" } }',
        '      ] }',
        '    ]',
        '  }',
        '}',
      ].join('\n'),
    },
    {
      title: 'Sandbox variant',
      description: 'A script that checks status, casts once and logs the result.',
      code: [
        'async function (mc, params, ctx, config) {',
        '  const status = await mc.status({});',
        '  await mc.use({ item: config.rod, intent: "equip", hand: "main_hand" });',
        '  const cast = await mc.use({ item: config.rod, intent: "cast", target: { kind: "water", searchRadius: config.waterSearchRadius } });',
        '  mc.log({ attempt: 1, castOk: cast && cast.ok !== false, traceId: ctx.traceId });',
        '  return { status, cast };',
        '}',
      ].join('\n'),
    },
  ],
  metadata: {
    'toolLayer': 'redesign-v1',
    'referenceFlow': true,
  },
};

/* -------------------------------------------------------------------------- */
/* Built-in presets                                                           */
/* -------------------------------------------------------------------------- */

const FISHING_DEFAULT: PresetManifest = {
  id: 'mc_fishing_default',
  name: 'mc_fishing_default',
  category: 'fishing',
  version: 1,
  description:
    'Default fishing flow: inspect status, equip the configured rod, then run three cast -> wait -> reel cycles with optional non-fatal drop collection.',
  paramsSchema: {
    type: 'object',
    description: 'Parameters for the default fishing flow.',
    properties: {
      waitMs: {
        type: 'integer',
        default: 8000,
        minimum: 1000,
        maximum: 30000,
        description: 'How long to wait for a bite on each cast (milliseconds).',
      },
      collectDrops: {
        type: 'boolean',
        default: true,
        description: 'Walk to nearby item drops after reeling in.',
      },
      dropFilter: {
        type: 'string',
        default: '',
        description: 'Item name to collect (empty string means any item drop).',
      },
    },
    additionalProperties: false,
  },
  configDefaults: {
    requireOpenSky: true,
  },
  implementation: {
    kind: 'declarative',
    steps: [
      {
        id: 'status',
        tool: 'mc_status',
        args: {},
      },
      {
        id: 'equip_rod',
        tool: 'mc_use',
        args: { item: '$config.rod', intent: 'equip', hand: 'main_hand' },
        when: '$config.autoEquipRod',
      },
      {
        kind: 'group',
        id: 'cast_cycle',
        repeat: 3,
        steps: [
          {
            id: 'cast',
            tool: 'mc_use',
            args: {
              item: '$config.rod',
              intent: 'cast',
              bait: '$config.bait',
              target: {
                kind: 'water',
                searchRadius: '$config.waterSearchRadius',
                requireOpenSky: '$config.requireOpenSky',
              },
            },
          },
          {
            id: 'wait_for_bite',
            tool: 'mc_move',
            args: { mode: 'wait', durationMs: '$params.waitMs' },
          },
          {
            id: 'reel_in',
            tool: 'mc_use',
            args: { item: '$config.rod', intent: 'reel' },
          },
          {
            id: 'collect_drops',
            tool: 'mc_goto',
            args: {
              target: { kind: 'nearest_item_drop', radius: 6, name: '$params.dropFilter' },
            },
            when: '$params.collectDrops',
            onError: 'continue',
          },
        ],
      },
      {
        id: 'report',
        tool: 'mc_status',
        args: {},
      },
    ],
  },
  requirements: {
    capabilities: ['use_item', 'inventory_read', 'movement_wait'],
    items: [{ name: 'fishing_rod', count: 1 }],
    environment: ['water_nearby'],
  },
  source: 'builtin',
  enabled: true,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
  tags: ['fishing', 'default', 'gathering'],
  metadata: {
    'referenceFlow': true,
    'castsPerRun': 3,
  },
};

const FISHING_PATIENCE: PresetManifest = {
  id: 'mc_fishing_patience',
  name: 'mc_fishing_patience',
  category: 'fishing',
  version: 1,
  description:
    'Patient fishing variant: five cast cycles with a longer wait, open-sky preference disabled and no automatic drop collection.',
  paramsSchema: {
    type: 'object',
    description: 'Parameters for the patient fishing flow.',
    properties: {
      waitMs: {
        type: 'integer',
        default: 12000,
        minimum: 1000,
        maximum: 60000,
        description: 'How long to wait for a bite on each cast (milliseconds).',
      },
      collectDrops: {
        type: 'boolean',
        default: false,
        description: 'Walk to nearby item drops after reeling in.',
      },
    },
    additionalProperties: false,
  },
  configDefaults: {
    requireOpenSky: false,
    bait: '',
  },
  implementation: {
    kind: 'declarative',
    steps: [
      {
        id: 'status',
        tool: 'mc_status',
        args: {},
      },
      {
        id: 'equip_rod',
        tool: 'mc_use',
        args: { item: '$config.rod', intent: 'equip', hand: 'main_hand' },
        when: '$config.autoEquipRod',
      },
      {
        kind: 'group',
        id: 'cast_cycle',
        repeat: 5,
        steps: [
          {
            id: 'cast',
            tool: 'mc_use',
            args: {
              item: '$config.rod',
              intent: 'cast',
              target: {
                kind: 'water',
                searchRadius: '$config.waterSearchRadius',
                requireOpenSky: '$config.requireOpenSky',
              },
            },
          },
          {
            id: 'wait_for_bite',
            tool: 'mc_move',
            args: { mode: 'wait', durationMs: '$params.waitMs' },
          },
          {
            id: 'reel_in',
            tool: 'mc_use',
            args: { item: '$config.rod', intent: 'reel' },
          },
          {
            id: 'collect_drops',
            tool: 'mc_goto',
            args: { target: { kind: 'nearest_item_drop', radius: 6 } },
            when: '$params.collectDrops',
            onError: 'continue',
          },
        ],
      },
    ],
  },
  requirements: {
    capabilities: ['use_item', 'movement_wait'],
    items: [{ name: 'fishing_rod', count: 1 }],
    environment: ['water_nearby'],
  },
  source: 'builtin',
  enabled: true,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
  tags: ['fishing', 'patience', 'gathering'],
  metadata: {
    'referenceFlow': true,
    'castsPerRun': 5,
  },
};

/* -------------------------------------------------------------------------- */
/* Frozen registries and data-driven helpers                                  */
/* -------------------------------------------------------------------------- */

export const BUILTIN_CATEGORIES: readonly PresetCategoryManifest[] = deepFreezePresetValue([
  FISHING_CATEGORY,
] satisfies PresetCategoryManifest[]);

export const BUILTIN_PRESETS: readonly PresetManifest[] = deepFreezePresetValue([
  FISHING_DEFAULT,
  FISHING_PATIENCE,
] satisfies PresetManifest[]);

export const BUILTIN_PRESET_IDS: readonly string[] = Object.freeze(
  BUILTIN_PRESETS.map((preset) => preset.id),
);

export function listBuiltinCategories(): readonly PresetCategoryManifest[] {
  return BUILTIN_CATEGORIES;
}

export function getBuiltinCategory(category: string): PresetCategoryManifest | null {
  return BUILTIN_CATEGORIES.find((entry) => entry.category === category) ?? null;
}

export function listBuiltinPresets(category?: string): readonly PresetManifest[] {
  if (category === undefined) return BUILTIN_PRESETS;
  return BUILTIN_PRESETS.filter((preset) => preset.category === category);
}

export function getBuiltinPreset(name: string): PresetManifest | null {
  return BUILTIN_PRESETS.find((preset) => preset.id === name) ?? null;
}

export function isBuiltinPresetId(name: string): boolean {
  return BUILTIN_PRESETS.some((preset) => preset.id === name);
}
