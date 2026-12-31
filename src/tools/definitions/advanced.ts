/**
 * Advanced tools (6): deterministic semantic shortcuts ("golden finger"
 * actions) that compose perception, inventory, navigation and acquisition.
 * Declarative contracts only; handlers are bound separately.
 */
import { z } from 'zod';
import { defineTool } from '../core/registry.ts';
import type { AnyToolDefinition } from '../core/types.ts';
import {
  ACTION_ANNOTATIONS,
  ALL_AUDIENCES,
  CHAT_EXECUTION,
  CHAT_WORKER_ADMIN_AUDIENCES,
  DESTRUCTIVE_ANNOTATIONS,
  LONG_EXCLUSIVE_EXECUTION,
  MUTATE_EXECUTION,
  READ_ANNOTATIONS,
  READ_EXECUTION,
  WORKER_ADMIN_AUDIENCES,
  blockPositionSchema,
  positionSchema,
} from './common.ts';

function requireEntitySelector(
  value: {
    readonly entityId?: number | undefined;
    readonly player?: string | undefined;
    readonly type?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (value.entityId === undefined && value.player === undefined && value.type === undefined) {
    ctx.addIssue({ code: 'custom', path: ['entityId'], message: 'entityId, player or type is required' });
  }
}

export const searchTool = defineTool({
  name: 'search',
  category: 'advanced',
  title: 'Search for items in containers',
  description:
    '查找箱子里存放的物品位置（只查不取，返回带序号的 id、坐标、数量、距离）。找到后用返回的 id 调 mc_get({ id, count }) 拿取。示例：{"item":"iron_ingot","count":32}。',
  inputSchema: z.object({
    item: z.string().min(1).describe('Item id/name to find (e.g. "iron_ingot")'),
    count: z.number().int().min(1).max(2304).optional().default(1).describe('Desired quantity (default 1)'),
    near: positionSchema.optional().describe('Search center; defaults to the current player position'),
    radius: z.number().min(1).max(256).optional().describe('Radius in blocks for live container scanning (default: backend/service default)'),
    includeUnloaded: z.boolean().optional().default(true)
      .describe('Also include persisted index hits for unloaded/out-of-range containers (default true); they are clearly marked'),
    limit: z.number().int().min(1).max(100).optional().describe('Maximum number of results to return'),
  }),
  annotations: { ...READ_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['search'] },
  execution: Object.freeze({ mode: 'read', preemptible: true, preemptsIdle: true, priority: 80 }),
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['acquisition', 'search', 'readonly'],
});

const getSourceSchema = z.union([
  z.enum(['auto', 'drops', 'inventory', 'containers']).describe('Where to look: auto (checks nearby ground drops then containers), drops (pick up dropped items on the ground), inventory or containers'),
  z.object({
    kind: z.literal('container'),
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
  }).describe('An explicit container block position'),
]);

export const getTool = defineTool({
  name: 'get',
  category: 'advanced',
  title: 'Pick up nearby drops or take items from a container',
  description:
    '把物品拿到背包里（自动校验数量变化）：① 捡地上掉落物 {"from":"drops","radius":16}（全捡附近安全干地掉落，不自动涉水）或加 item/count 筛选，如 {"from":"drops","item":"oak_log","count":16}；显式浅水拾取需 from:"drops"、item 和 allowWaterPickup:true，从已确认干岸短程往返，不潜水。'
    + '② 从容器拿物：优先传 mc_search 返回的 {"id":"结果id","count":16}，或传 item + from:"containers"。注意：from 不是 "drops" 时，id 和 item 至少要传一个。',
  inputSchema: z.object({
    id: z.union([z.string().min(1), z.number().int()]).optional().describe('Result id from mc_search (preferred for containers)'),
    item: z.string().min(1).optional().describe('Item id/name to pick up or withdraw (optional when from="drops" to pick up all nearby drops)'),
    count: z.number().int().min(1).max(2304).optional().default(1).describe('Quantity to take (default 1; ignored as a cap when from="drops" without item)'),
    from: getSourceSchema.optional().describe('Source: auto (default), drops (ground dropped items), containers, inventory, or a specific container position'),
    radius: z.number().min(1).max(48).optional().describe('Search radius in blocks when picking up nearby drops (default 16)'),
    allowWaterPickup: z.boolean().optional().describe('Explicit opt-in for bounded shallow-water pickup from a dry shore; requires from=drops and item'),
  }).superRefine((value, ctx) => {
    if (value.allowWaterPickup === true && (value.from !== 'drops' || value.item === undefined || value.id !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['allowWaterPickup'], message: 'Explicit shallow-water pickup requires from=drops and item, without a container id' });
    }
    if (value.from !== 'drops' && value.id === undefined && value.item === undefined) {
      ctx.addIssue({ code: 'custom', path: ['id'], message: 'id or item is required (unless from="drops")' });
    }
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['get'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['acquisition', 'container', 'items'],
});

export const craftTool = defineTool({
  name: 'craft',
  category: 'advanced',
  title: 'Plan or craft an item',
  description:
    '合成/获取物品（自动找配方、工作台、附近材料）。mode="plan"（默认）只查方案不消耗材料，返回 options / suggestedCall / bestRecipe / 材料缺口；mode="execute" 才真正执行合成。'
    + '推荐流程：先 {"item":"iron_pickaxe","count":1,"mode":"plan"} 看方案 → 再传 mode:"execute"（可加 strategy 或 plan 返回的 recipeIndex）执行。缺材料会返回 gaps 提示去挖/拿；某配方失败优先换 options 里的其他 recipeIndex，别原样连刷。',
  inputSchema: z.object({
    item: z.string().min(1).describe('Target item id/name (e.g. "iron_pickaxe", "torch")'),
    count: z.number().int().min(1).max(2304).optional().default(1)
      .describe('Incremental quantity to acquire in this call (default 1)'),
    mode: z.enum(['plan', 'execute']).optional().default('plan')
      .describe('plan (default): inspect and return options without crafting; execute: run the strategy'),
    strategy: z.enum(['auto', 'take_ready', 'craft_direct', 'withdraw_and_craft', 'smelt', 'cancel']).optional()
      .describe('Execution strategy for mode="execute" (auto ranks feasible options; cancel ends planning)'),
    recipeIndex: z.number().int().min(0).max(500).optional()
      .describe('Optional recipeIndex from mode="plan" recipes[] to execute a specific recipe'),
    inspectChests: z.boolean().optional().default(false)
      .describe('Allow opening nearby unindexed containers while planning (default false)'),
    searchRadius: z.number().int().min(4).max(64).optional().describe('Radius in blocks for container/workstation scans'),
    allowSubCraft: z.boolean().optional().describe('Allow intermediate sub-crafts such as planks/sticks (default true)'),
    allowPlaceCraftingTable: z.boolean().optional().describe('Allow placing a crafting table from inventory when none is nearby (default true)'),
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['craft'] },
  execution: LONG_EXCLUSIVE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['acquisition', 'crafting', 'workstation'],
});

export const smeltTool = defineTool({
  name: 'smelt',
  category: 'advanced',
  title: 'Plan, start, monitor or collect smelting',
  description:
    '熔炉烧炼流程。action：plan（默认，查方案与燃料）→ start（放入原料/燃料开始烧）→ status（查进度）→ collect（取出成品）。'
    +     '区分参数：plan 查方案时必须传 item 指定目标产物（如 {"action":"plan","item":"iron_ingot"}），可加 input 过滤原料；start 投料可传 input 指定原料（如 {"action":"start","input":"raw_iron","count":16}）或传 item 自动选原料。',
  inputSchema: z.object({
    action: z.enum(['plan', 'start', 'status', 'collect']).optional().default('plan')
      .describe('plan (default) | start | status | collect'),
    input: z.string().min(1).optional().describe('要烧的原料名（start 投料用，如 raw_iron；plan 里仅作过滤条件，不能单独让 plan 列出配方）'),
    item: z.string().min(1).optional().describe('想烧成的成品名（plan 必传才能列出 smeltingRecipes，如 iron_ingot）'),
    count: z.number().int().min(1).max(2304).optional().describe('Quantity to smelt or collect'),
    fuel: z.string().min(1).optional().describe('Fuel item id/name (default: best available fuel)'),
    fuelCount: z.number().int().min(1).max(2304).optional().describe('Fuel quantity to load (default: enough for count)'),
    pos: blockPositionSchema.optional().describe('Furnace block position; omit to find/remember the nearest usable furnace'),
    timeoutMs: z.number().int().min(1000).max(1800000).optional().describe('Timeout for start/wait operations in ms'),
  }).superRefine((value, ctx) => {
    if ((value.action === 'plan' || value.action === 'start') && value.input === undefined && value.item === undefined) {
      ctx.addIssue({ code: 'custom', path: ['input'], message: `input or item is required for action="${value.action}"` });
    }
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['smelt'] },
  execution: LONG_EXCLUSIVE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['acquisition', 'smelting', 'workstation'],
});

const gotoBlockTargetSchema = z.object({
  kind: z.literal('block'),
  block: z.string().min(1).describe('Block id/name to walk to (nearest match)'),
  radius: z.number().min(1).max(128).optional().describe('Search radius in blocks'),
});

const gotoEntityTargetSchema = z.object({
  kind: z.literal('entity'),
  player: z.string().min(1).optional(),
  entityId: z.number().int().optional(),
  type: z.string().min(1).optional(),
}).superRefine(requireEntitySelector);

const gotoPlaceTargetSchema = z.object({
  kind: z.literal('place'),
  placeId: z.string().min(1).optional(),
  placeType: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
}).superRefine((value, ctx) => {
  if (value.placeId === undefined && value.placeType === undefined && value.label === undefined) {
    ctx.addIssue({ code: 'custom', path: ['placeId'], message: 'placeId, placeType or label is required' });
  }
});

const gotoWaypointTargetSchema = z.object({
  kind: z.literal('waypoint'),
  name: z.string().min(1).describe('Saved waypoint name'),
});

export const gotoTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('position'),
    x: z.number(),
    y: z.number(),
    z: z.number(),
  }).describe('Exact world position'),
  gotoBlockTargetSchema,
  gotoEntityTargetSchema,
  gotoPlaceTargetSchema,
  gotoWaypointTargetSchema,
]);

export const gotoTool = defineTool({
  name: 'goto',
  category: 'advanced',
  title: 'Go to a position, block, entity, place or waypoint',
  description:
    '单次寻路走到目标（当前维度）。target 按 kind 填写：坐标 {"kind":"position","x":10,"y":64,"z":-5}；附近方块 {"kind":"block","block":"crafting_table","radius":32}；生物/玩家 {"kind":"entity","player":"Steve"}；区域地点 {"kind":"place","label":"基地"}；路点 {"kind":"waypoint","name":"家"}。'
    + '需挖墙开路传 allowBreak:true，需自动垫方块传 allowPlace:true（默认均 false）。background:true 立即返回 taskId。寻路不会因低血锁死：残血也可直接寻路去食物箱/水源/安全屋回血或撤离（仍保护岩浆/溺水/死亡）。卡住/NO_PATH 时按返回的 nextToolCall 调 mc_observe({"action":"drone_image","radius":10}) 看三视图（不能看图的模型用 action:"slices"）。',
  inputSchema: z.object({
    target: gotoTargetSchema.describe('Destination: position | block | entity | place | waypoint'),
    range: z.number().min(0).max(32).optional().describe('Arrival tolerance in blocks; for position targets, positive values use actual feet distance, zero means the target voxel (default: navigation default)'),
    timeoutMs: z.number().int().min(1000).max(3600000).optional().describe('Fail with timeout after this many ms (default 180000)'),
    dimension: z.string().min(1).optional().describe('Dimension the target belongs to; omit for the current dimension (no cross-dimension travel)'),
    allowBreak: z.boolean().optional().default(false).describe('Allow breaking blocks to open a route (default false)'),
    allowPlace: z.boolean().optional().default(false).describe('Allow placing temporary blocks to open a route (default false)'),
    allowWater: z.boolean().optional().default(false).describe('Allow swimming through water pools (default false; ordinary shallow wading may still be used)'),
    dryOnly: z.boolean().optional().default(false).describe('Require known dry path and verified dry arrival; never intentionally wade or swim (overrides allowWater)'),
    background: z.boolean().optional().default(false)
      .describe('Return immediately with a taskId instead of waiting for arrival (cancel with mc_stop)'),
    emergencyEscape: z.boolean().optional()
      .describe('低血撤退寻路：true 时解除低血与受伤峰值打断（仍保留死亡/岩浆/溺水/区域保护），用于残血逃回基地/水源/安全处'),
  }),
  annotations: { ...DESTRUCTIVE_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['goto'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['movement', 'navigation'],
});

const followTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('player'),
    player: z.string().min(1).describe('Player name to follow'),
  }).describe('Follow a player'),
  z.object({
    kind: z.literal('entity'),
    entityId: z.number().int().optional(),
    player: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
  }).superRefine(requireEntitySelector).describe('Follow an entity selected by id, player name or type'),
]);

export const followTool = defineTool({
  name: 'follow',
  category: 'advanced',
  title: 'Follow a player or entity',
  description:
    '持续跟随一个移动目标（玩家或实体），保持指定距离，直到超时、跟丢或被 mc_stop 停止。不要反复调 mc_goto 模拟跟随。示例：{"target":{"kind":"player","player":"Steve"},"distance":3}；后台跟随加 background:true。',
  inputSchema: z.object({
    target: followTargetSchema.describe('Moving target: kind="player" with player, or kind="entity" with entityId/player/type'),
    distance: z.number().min(1).max(64).optional().describe('Preferred follow distance in blocks (default 3)'),
    range: z.number().min(0.5).max(32).optional().describe('Distance tolerance around the preferred distance in blocks (default 2)'),
    timeoutMs: z.number().int().min(1000).max(86400000).optional().describe('Stop following after this many ms (default 180000)'),
    background: z.boolean().optional().default(false)
      .describe('Return immediately with a taskId instead of waiting for the follow to end (cancel with mc_stop)'),
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['follow'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['movement', 'navigation'],
});

const zoneKindSchema = z.enum(['player_build', 'public_building', 'mine', 'base', 'farm', 'protected']);
const zoneOriginSchema = z.enum(['active', 'passive']);
const zoneActionSchema = z.enum(['enter', 'break', 'mine', 'place', 'place_utility', 'interact', 'take', 'store']);
const zonePolicyOverrideSchema = z.object({
  allowEnter: z.boolean().optional(),
  allowBreak: z.boolean().optional().describe('对 player_build/protected 强制为 false（保护建筑），传 true 也会被忽略；base 默认 true'),
  allowMine: z.boolean().optional().describe('对 player_build/protected 强制为 false（禁止在房屋内挖矿），传 true 也会被忽略；base 默认 false'),
  allowPlace: z.boolean().optional(),
  allowPlaceUtility: z.boolean().optional(),
  allowInteract: z.boolean().optional(),
  allowTake: z.boolean().optional(),
  allowStore: z.boolean().optional(),
  miningPreferred: z.boolean().optional(),
}).describe('Optional per-action policy overrides');

const mineShaftConfigSchema = z.object({
  entry: positionSchema.optional().describe('Shaft entrance coordinate inside the mine zone'),
  direction: z.enum(['north', 'south', 'east', 'west']).optional().describe('Initial descending direction'),
  style: z.enum(['staircase', 'quarry', 'branch']).optional().describe('Mine excavation style (default staircase)'),
  targetY: z.number().int().min(-58).max(319).optional().describe('Target depth Y level (default 16, e.g. -54 for diamonds)'),
});

export const zoneTool = defineTool({
  name: 'zone',
  category: 'advanced',
  title: 'Manage passive/active world zones and nearby signs',
  description:
    '区域标记与权限查询（自动读取附近告示牌）。常用 action：list（默认，列出区域与告示牌）、mark（标记区域，需 kind）、scan（扫描建筑/告示牌）、check（行动前检查某坐标能不能做，传 checkAction 与 position）、mining_plan（矿区下一步挖矿计划）。'
    + 'kind 说明：mine 矿区（优先采矿）、public_building 公共建筑（可用工具方块/拿取，但禁破坏、周边24格禁挖矿）、base 自有基地（仅该角色可建造与改建，默认禁自动挖矿；其他或归属未知的角色仅观察）、player_build 他人建筑（自动发现，禁破坏/私拿）、farm 农场、protected 保护区（禁入/禁破坏，如出生点房子）。'
    + '示例：自检 {"action":"check","checkAction":"mine","position":{"x":-20,"y":50,"z":10}}；标矿区 {"action":"mark","kind":"mine","label":"一号矿区","radius":8}。挖矿井直接用 mc_survival({preset:"mc_survival_mine_shaft",...})。保护出生点房子等不可破坏建筑请用 kind:"protected" 或 kind:"public_building"（或为 base 传 policy:{allowBreak:false}）。',
  inputSchema: z.object({
    action: z.enum(['list', 'mark', 'update', 'unmark', 'delete', 'check', 'scan', 'mining_plan']).optional().default('list')
      .describe('list (default) | mark | update | unmark | delete | check | scan | mining_plan'),
    zoneId: z.string().min(1).optional().describe('Existing zone id (for update/unmark/delete, promoting a passive zone, or mining_plan)'),
    kind: zoneKindSchema.optional().describe('Zone kind: player_build | public_building | mine | base | farm | protected'),
    origin: zoneOriginSchema.optional().describe('Filter list by origin: active | passive'),
    label: z.string().min(1).max(120).optional().describe('Human-readable label (e.g. "出生点公共屋", "一号矿区")'),
    bounds: z.object({
      min: positionSchema,
      max: positionSchema,
    }).optional().describe('Explicit 3D bounding box for the zone'),
    center: positionSchema.optional().describe('Center coordinate (used with radius when bounds is omitted; defaults to current player position)'),
    position: positionSchema.optional().describe('Position to check/plan from (alias of center)'),
    radius: z.number().min(1).max(128).optional().describe('Horizontal radius in blocks for mark/list/scan'),
    yMin: z.number().int().min(-64).max(319).optional().describe('Optional lower Y bound when marking by center+radius'),
    yMax: z.number().int().min(-64).max(319).optional().describe('Optional upper Y bound when marking by center+radius'),
    bufferRadius: z.number().int().min(0).max(128).optional()
      .describe('Horizontal no-mining buffer radius around non-mine zones (default: public_building=24, protected/base=16, player_build=4, farm=12, mine=0; extends at most 10 blocks below foundation, setting 0 disables buffer)'),
    ownerRef: z.string().min(1).max(64).optional().describe('Optional descriptive player name associated with the zone; not identity evidence'),
    note: z.string().max(500).optional().describe('Optional notes or instructions for AI'),
    policy: zonePolicyOverrideSchema.optional().describe('可选策略覆盖；base 默认允许建造与破坏(allowBreak:true)、禁自动挖矿(allowMine:false)，需保护的房子请传 {allowBreak:false} 或改标为 protected/public_building'),
    checkAction: zoneActionSchema.optional().describe('Action to check for action="check" (default "mine")'),
    blockName: z.string().min(1).optional().describe('Target block name when checking break/mine'),
    itemName: z.string().min(1).optional().describe('Item/block name being placed when checking place'),
    mineShaft: mineShaftConfigSchema.optional().describe('Deep mine shaft configuration for kind="mine"'),
    maxSteps: z.number().int().min(1).max(32).optional().describe('Number of next shaft steps to plan (action="mining_plan")'),
    targetY: z.number().int().min(-58).max(319).optional().describe('Override target Y depth for action="mining_plan"'),
    recordProgress: z.object({
      currentY: z.number().int().min(-64).max(319).optional(),
      stepsDug: z.number().int().min(0).max(10000).optional(),
      targetY: z.number().int().min(-58).max(319).optional(),
    }).optional().describe('Persist updated shaft progress during action="mining_plan"'),
  }).superRefine((value, ctx) => {
    if (value.action === 'mark' && value.kind === undefined) {
      ctx.addIssue({ code: 'custom', path: ['kind'], message: 'kind is required for action="mark"' });
    }
    if ((value.action === 'update' || value.action === 'unmark' || value.action === 'delete') && value.zoneId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['zoneId'], message: `zoneId is required for action="${value.action}"` });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'session' },
  execution: CHAT_EXECUTION,
  audiences: CHAT_WORKER_ADMIN_AUDIENCES,
  toolsets: ['perception', 'map', 'mining', 'control'],
});

export const memoryTool = defineTool({
  name: 'memory',
  category: 'advanced',
  title: 'Cross-session memory, experience and onboarding briefing',
  description:
    '跨会话长期记忆与经验库。常用 action：briefing（开局简报）、search（按 query 搜经验）、remember（存坐标/事实：key/category/note/pos，坐标用 pos）、remember_experience（存稳定经验：task 与 summary 至少一个 + lessons；outcome 默认 completed，失败须传 failed/blocked）、forget_experience（清理过期经验：传 id 或 task）。'
    + '写入铁律：只记稳定的游戏规则/配方/地理/通用操作技巧；禁止记录 MCP 或某工具的临时 bug、保护拦截、临时失败计数或“以后都别用某工具”的结论（修复后会误导后续 bot），这类请求会被拒绝。'
    + '示例：{"action":"remember","key":"chest:home","category":"station","pos":{"x":-255,"y":67,"z":-11},"note":"基地箱子"}；{"action":"remember_experience","task":"挖石镐","summary":"可达工作台直接合成","lessons":["先确认站位靠近工作台"],"tags":["craft"],"outcome":"completed"}。'
    + '注意：chat/plugin 视角为只读，remember 等写入动作会被拒绝。',
  inputSchema: z.looseObject({
    action: z.string().min(1).max(40).optional()
      .describe('briefing(默认) | search | remember | recall | forget | remember_experience | search_experiences | experiences | forget_experience | strategy_stats | sync_now | sync_status | stats'),
    query: z.string().max(500).optional().describe('search 的自然语言关键词（中英文、工具名如 mc_dig / NO_PATH 均可）'),
    task: z.string().max(500).optional().describe('remember_experience 的任务/主题名（task 与 summary 至少传一个）'),
    summary: z.string().max(2000).optional().describe('remember_experience 的经验摘要（task 与 summary 至少传一个）'),
    lessons: z.array(z.string().min(1).max(500)).max(20).optional().describe('remember_experience 的可复用教训列表（每条一句具体做法）'),
    tags: z.array(z.string().min(1).max(80)).max(20).optional().describe('检索标签（含工具名与关键词，如 mc_craft）'),
    tools: z.array(z.string().min(1).max(60)).max(20).optional().describe('Related mc_* tool names'),
    outcome: z.string().max(30).optional().describe('经验结果：completed(默认) / failed / blocked / partial；失败教训务必传 failed 或 blocked'),
    key: z.string().max(200).optional().describe('remember 的世界记忆键（如 chest:home）；不传自动生成'),
    category: z.string().max(60).optional().describe('世界记忆分类：station / base / mine / hazard / route / tip / general'),
    value: z.unknown().optional().describe('remember 存的结构化内容（不传 value 时会把 note 存成 {note}）'),
    note: z.string().max(1000).optional().describe('remember 的文字说明'),
    pos: positionSchema.optional().describe('remember 保存坐标/位置事实时用这个字段（形如 {x,y,z}）'),
    position: positionSchema.optional().describe('仅 search/recall 检索时的距离排序参考点；remember 存坐标请用 pos'),
    domains: z.union([z.array(z.string()), z.string()]).optional().describe('Restrict RAG domains: world, experience, incidents, chests'),
    limit: z.number().int().min(1).max(50).optional().describe('Maximum results to return'),
    minScore: z.number().min(0).max(1).optional().describe('Minimum RAG score threshold'),
    global: z.boolean().optional().describe('Save lesson under cross-server global scope (same dimension) so all servers inherit it'),
    portability: z.enum(['vanilla', 'mod', 'server', 'world']).optional().describe('Explicit portability scope for remember_experience: vanilla (all servers), mod (requires relatedMods), server (this server only), world (this save only)'),
    relatedMods: z.array(z.string().min(1).max(64)).max(32).optional().describe('Explicit mod IDs required by this experience (auto-extracted from namespace:id if omitted)'),
    includeIncompatible: z.boolean().optional().describe('Include mod-incompatible experiences in search/list marked with missingMods (default false)'),
    allScopes: z.boolean().optional().describe('Search/list across all scopes (default false: current server family + global lessons)'),
    id: z.string().optional().describe('Entry id for forget_experience'),
    tool: z.string().optional().describe('Tool filter for strategy_stats or episodes'),
    target: z.string().optional().describe('Target filter for strategy_stats or episodes'),
    strategy: z.string().optional().describe('Strategy filter for strategy_stats or episodes'),
    includeHistory: z.boolean().optional().describe('Include raw episode history in experiences list (default false)'),
    confirm: z.boolean().optional().describe('Confirmation flag for clear/delete actions'),
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'session' },
  execution: READ_EXECUTION,
  audiences: ALL_AUDIENCES,
  toolsets: ['memory', 'learning', 'context'],
});

/** All 8 advanced tools in canonical order. */
export const ADVANCED_TOOLS: readonly AnyToolDefinition[] = Object.freeze([
  searchTool,
  getTool,
  craftTool,
  smeltTool,
  gotoTool,
  followTool,
  zoneTool,
  memoryTool,
]);
