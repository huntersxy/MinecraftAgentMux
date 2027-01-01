/**
 * Base tools (15): generic, backend-agnostic primitives. Declarative contracts
 * only; handlers are bound separately by the composition root.
 */
import { z } from 'zod';
import { defineTool } from '../core/registry.ts';
import type { AnyToolDefinition } from '../core/types.ts';
import {
  ACTION_ANNOTATIONS,
  ALL_AUDIENCES,
  CHAT_ADMIN_AUDIENCES,
  CHAT_EXECUTION,
  DESTRUCTIVE_ANNOTATIONS,
  EXCLUSIVE_EXECUTION,
  MUTATE_EXECUTION,
  READ_ANNOTATIONS,
  READ_EXECUTION,
  STOP_EXECUTION,
  WORKER_ADMIN_AUDIENCES,
  WORKER_PLUGIN_ADMIN_AUDIENCES,
  blockFaceSchema,
  positionSchema,
} from './common.ts';

/** Shared entity selector fields (at least one selector must be provided by the caller). */
function refineEntitySelector(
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

export const statusTool = defineTool({
  name: 'status',
  category: 'base',
  title: 'Session and agent status',
  description:
    '查连接与会话状态（是否在线、服务器地址、后端类型、能力、后台任务、自动附带 memoryBriefing 历史简报）。注意：不返回实时坐标/血量/背包——查这些用 mc_observe。不确定是否在线时先调它。',
  inputSchema: z.object({}),
  annotations: READ_ANNOTATIONS,
  requirements: { scope: 'session' },
  execution: READ_EXECUTION,
  audiences: ALL_AUDIENCES,
  toolsets: ['lifecycle', 'readonly'],
});

export const connectTool = defineTool({
  name: 'connect',
  category: 'base',
  title: 'Connect to a Minecraft server',
  description:
    '连接 Minecraft 服务器（已连接同服会自动复用会话）。只在确认未连接时调用；连接后跨任务保持在线。示例：{"host":"example.org","port":25565} 或 {"hostPort":"example.org:25565"}。',
  inputSchema: z.object({
    host: z.string().min(1).optional().describe('Server host (required unless hostPort is given)'),
    port: z.number().int().min(1).max(65535).optional().describe('Server port; defaults to saved config or 25565'),
    hostPort: z.string().regex(/^.+:\d{1,5}$/, 'expected "host:port"').optional()
      .describe('Alternative to host+port, e.g. "127.0.0.1:25565"'),
    username: z.string().min(1).max(32).optional().describe('Player username (offline default: AgentBot)'),
    mode: z.string().min(1).optional().describe('auto (default) | mineflayer | adapted:<id> | headlessmc'),
    version: z.string().min(1).optional().describe('Minecraft version override (default: derived from server ping)'),
    auth: z.enum(['offline', 'microsoft']).optional().describe('Authentication mode (default offline)'),
    reconnect: z.boolean().optional().describe('Reconnect even if already connected to the same server'),
    forceProbe: z.boolean().optional().describe('Ignore cached server detection and probe again'),
    timeoutMs: z.number().int().min(1000).max(660000).optional().describe('Overall connect timeout in ms'),
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'session' },
  execution: EXCLUSIVE_EXECUTION,
  audiences: CHAT_ADMIN_AUDIENCES,
  toolsets: ['lifecycle'],
});

export const disconnectTool = defineTool({
  name: 'disconnect',
  category: 'base',
  title: 'Disconnect from the server',
  description:
    '断开服务器连接。仅限主人明确要求退出/换服时调用；日常任务结束绝对不要调用。',
  inputSchema: z.object({
    keepClient: z.boolean().optional().describe('headlessmc only: keep the real client running, disconnect from the server only'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  requirements: { scope: 'session' },
  execution: EXCLUSIVE_EXECUTION,
  audiences: CHAT_ADMIN_AUDIENCES,
  toolsets: ['lifecycle'],
});

export const chatTool = defineTool({
  name: 'chat',
  category: 'base',
  title: 'Send chat or a server command',
  description:
    '在 Minecraft 游戏内聊天栏发送消息（或 / 开头的服务器指令），不是在宿主 AI 对话里打字回复。message 单行最长 256 字。示例：{"message":"好嘞，我这就去"}。Worker 执行端禁用此工具。',
  inputSchema: z.object({
    message: z.string().min(1).max(256).optional().describe('Chat message or /command (single line, max 256 chars)'),
    messageBase64: z.string().min(1).max(1024).optional()
      .describe('UTF-8 base64 encoded message (lossless transport for non-ASCII text)'),
    force: z.boolean().optional().describe('Bypass the garbled "???" guard when question marks are intentional'),
  }).superRefine((value, ctx) => {
    if (value.message === undefined && value.messageBase64 === undefined) {
      ctx.addIssue({ code: 'custom', path: ['message'], message: 'message or messageBase64 is required' });
    }
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['chat'] },
  execution: CHAT_EXECUTION,
  audiences: CHAT_ADMIN_AUDIENCES,
  toolsets: ['communication'],
});

export const waitTool = defineTool({
  name: 'wait',
  category: 'base',
  title: 'Wait',
  description:
    '原地等待指定时长（ms 或 ticks，20 刻=1秒）后返回最新状态。禁止用它反复空轮询长任务进度。示例：{"ms":1000}。',
  inputSchema: z.object({
    ms: z.number().int().min(1).max(300000).optional().describe('Wait duration in milliseconds'),
    ticks: z.number().int().min(1).max(6000).optional().describe('Wait duration in game ticks (20 ticks = 1 second)'),
  }).superRefine((value, ctx) => {
    const hasMs = value.ms !== undefined;
    const hasTicks = value.ticks !== undefined;
    if (!hasMs && !hasTicks) {
      ctx.addIssue({ code: 'custom', path: ['ms'], message: 'ms or ticks is required' });
    } else if (hasMs && hasTicks) {
      ctx.addIssue({ code: 'custom', path: ['ticks'], message: 'provide only one of ms or ticks' });
    }
  }),
  annotations: READ_ANNOTATIONS,
  requirements: { scope: 'session' },
  execution: READ_EXECUTION,
  audiences: ALL_AUDIENCES,
  toolsets: ['lifecycle', 'readonly'],
});

export const stopTool = defineTool({
  name: 'stop',
  category: 'base',
  title: 'Stop running actions and tasks',
  description:
    '取消正在运行的动作/寻路/后台任务。传 taskId 只取消单个任务；不传 taskId 会全局停止所有后台工作（慎用）。可安全重复调用。',
  inputSchema: z.object({
    taskId: z.string().min(1).optional().describe('Cancel only the task with this id; omit to stop all running tasks/actions'),
    reason: z.string().min(1).max(500).optional().describe('Reason recorded with the cancellation'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  requirements: { scope: 'session' },
  execution: STOP_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['lifecycle', 'control'],
});

const lookTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('position'),
    x: z.number(),
    y: z.number(),
    z: z.number(),
  }).describe('Look at a world position'),
  z.object({
    kind: z.literal('entity'),
    entityId: z.number().int().optional(),
    player: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
  }).superRefine(refineEntitySelector).describe('Look at an entity selected by id, player name or type'),
]);

export const lookTool = defineTool({
  name: 'look',
  category: 'base',
  title: 'Turn the view (aim)',
  description:
    '转动视角瞄准（只转头不移动身体）：传 yaw/pitch 或 target 二选一（同时传会报错）。示例：{"target":{"kind":"position","x":10,"y":64,"z":20}} 或 {"target":{"kind":"entity","player":"Steve"}}。',
  inputSchema: z.object({
    yaw: z.number().optional().describe('Absolute yaw in degrees (0=south, 90=west, -90=east); normalized by the handler'),
    pitch: z.number().min(-90).max(90).optional().describe('Absolute pitch in degrees (-90=straight up, 90=straight down)'),
    target: lookTargetSchema.optional().describe('World position or entity to face; mutually exclusive with yaw/pitch'),
  }).superRefine((value, ctx) => {
    const hasAngles = value.yaw !== undefined || value.pitch !== undefined;
    const hasTarget = value.target !== undefined;
    if (hasAngles && hasTarget) {
      ctx.addIssue({ code: 'custom', path: ['target'], message: 'target cannot be combined with yaw/pitch' });
    } else if (!hasAngles && !hasTarget) {
      ctx.addIssue({ code: 'custom', path: ['yaw'], message: 'provide yaw/pitch or target' });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['look'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['movement', 'control'],
});

export const moveTool = defineTool({
  name: 'move',
  category: 'base',
  title: 'Local movement (open-loop)',
  description:
    '开环身体移动（按方向走一小段，不自动寻路、不避障、不保证到点）。到点用 mc_goto，跟随用 mc_follow。适用：上浮脱困 {"jump":true,"forward":0,"allowWater":true,"ticks":40} 或短距离微调。至少传一个动作参数（forward/back/strafe/jump/sneak/sprint）。',
  inputSchema: z.object({
    forward: z.number().min(0).max(1).optional().describe('Forward throttle 0..1'),
    back: z.number().min(0).max(1).optional().describe('Backward throttle 0..1 (cannot be combined with forward)'),
    strafe: z.number().min(-1).max(1).optional().describe('Sideways throttle: +1 left, -1 right'),
    jump: z.boolean().optional().describe('Hold jump for the duration (use a short duration for a tap)'),
    sneak: z.boolean().optional().describe('Hold sneak for the duration'),
    sprint: z.boolean().optional().describe('Hold sprint for the duration'),
    allowWater: z.boolean().optional().describe('Allow swimming/moving through water instead of aborting on water contact (e.g. to escape water)'),
    emergencyEscape: z.boolean().optional().describe('Continue moving even at critically low health so the player can escape danger or reach food/shelter'),
    durationMs: z.number().int().min(50).max(60000).optional().describe('How long to hold inputs in ms (default 250 when ticks is omitted)'),
    ticks: z.number().int().min(1).max(1200).optional().describe('How long to hold inputs in game ticks (takes precedence over durationMs)'),
  }).superRefine((value, ctx) => {
    const hasThrottle = (value.forward ?? 0) > 0 || (value.back ?? 0) > 0 || (value.strafe ?? 0) !== 0;
    const hasToggle = value.jump === true || value.sneak === true || value.sprint === true;
    if (!hasThrottle && !hasToggle) {
      ctx.addIssue({
        code: 'custom',
        path: ['forward'],
        message: 'at least one movement input (forward, back, strafe, jump, sneak or sprint) is required',
      });
    }
    if ((value.forward ?? 0) > 0 && (value.back ?? 0) > 0) {
      ctx.addIssue({ code: 'custom', path: ['back'], message: 'forward and back cannot both be set' });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['move'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['movement', 'control'],
});

const useTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('block'),
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
    face: blockFaceSchema.optional().describe('Clicked block face (default backend choice)'),
    item: z.string().min(1).optional().describe('右键方块前先自动从背包装备该物品到主手（如拿玻璃瓶/桶右键水源装水）'),
    fluidFill: z.boolean().optional().describe('明确装液意图：对准可见水/岩浆源后使用指定容器，核验背包转换；不用于放置方块。仅协议后端支持'),
    expectedItem: z.string().min(1).optional().describe('fluidFill 时可指定预期装液后的物品 ID，必须观察到其净增加'),
    expectedBlock: z.string().min(1).optional().describe('明确验证相邻格放置的方块 ID；须同时指定 item 和 face，成功需要实际新方块及物品净减少。不用于普通交互或 fluidFill。'),
  }).describe('Use/place against a block face or explicitly fill a fluid container'),
  z.object({
    kind: z.literal('entity'),
    entityId: z.number().int().optional(),
    player: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
  }).superRefine(refineEntitySelector).describe('Use an item on an entity'),
  z.object({
    kind: z.literal('item'),
    item: z.string().min(1).describe('Item id/name to use from the inventory'),
  }).describe('Use a specific inventory item'),
  z.object({ kind: z.literal('held') }).describe('Use the currently held item/block'),
]);

export const useTool = defineTool({
  name: 'use',
  category: 'base',
  title: 'Use (right-click primitive)',
  description:
    '右键使用/交互：kind:block 右键方块（可传 item 字段自动装备指定物品再右键，如 {kind:"block",x,y,z,face:"up",item:"glass_bottle"} 对水源装水；对漏斗/箱子/熔炉/工作台等带 GUI 容器贴面放方块时加 sneak:true 潜行放置避免打开界面；模组容器装液明确传 fluidFill:true，可选 expectedItem 核验产物；放置需要确认实际方块和物品消耗时传 expectedBlock（须指定 item、face），普通右键成功仅表示发出交互；普通液体交互没有观察到效果时返回未确认，不自动猜测或再次右键。对石头右键装水会报 USE_FLUID_TARGET_NOT_FLUID 并直接告诉你最近水源坐标）；kind:item 拿背包指定物品右键使用（钓鱼传 item:"fishing_rod", waitForBite:true, holdMs:30000 自动瞄准水面抛竿并检测浮漂咬钩收竿）；kind:held 用当前主手物品（拿玻璃瓶/桶时会自动在 4 格内找水源装水，找不到会报附近水源位置）。注意带饱食属性的食物/饮料在饱食满20时会被服务器拒吃，纯水瓶/水碗不受此限。',
  inputSchema: z.object({
    target: useTargetSchema.optional().describe('What to use; omit to use with the currently held item (same as kind="held")'),
    holdMs: z.number().int().min(0).max(60000).optional().describe('最大持握右键时间 ms（吃喝会自动在喝完瞬间松开；钓鱼 waitForBite:true 时为单次等咬超时，默认 30000ms）'),
    button: z.enum(['left', 'right']).optional().default('right').describe('Mouse button (default right)'),
    offhand: z.boolean().optional().describe('Use the offhand item instead of the main hand'),
    slot: z.number().int().min(0).max(45).optional().describe('Inventory/hotbar slot to use as the item source'),
    sneak: z.boolean().optional().describe('右键方块时按住潜行（Shift），用于对漏斗/箱子/工作台/熔炉等带 GUI 的方块贴面放置方块而不是打开界面'),
    waitForBite: z.boolean().optional().describe('钓鱼模式：手持鱼竿时自动瞄准附近水面抛竿、只跟踪自己的新浮漂，按协议咬钩状态（旧版本严格粒子）收竿，须检查 caught 和实际渔获，超时不是成功收获'),
    allowWaterApproach: z.boolean().optional().describe('普通 block 右键需要自动靠近时，明确允许涉水；默认只自动走已确认干路，不自动搭路。已触及的点击不受影响。'),
  }).superRefine((value, ctx) => {
    if (value.target?.kind === 'block' && value.target.expectedBlock !== undefined
      && (value.target.fluidFill === true || !value.target.face || !value.target.item || value.offhand === true)) {
      ctx.addIssue({ code: 'custom', path: ['target', 'expectedBlock'], message: 'expectedBlock requires item, face and main hand; incompatible with fluidFill' });
    }
    if (value.allowWaterApproach === true && (value.target?.kind !== 'block' || value.target.fluidFill === true)) {
      ctx.addIssue({ code: 'custom', path: ['allowWaterApproach'], message: 'allowWaterApproach requires a normal block target, not fluidFill' });
    }
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['use'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['interaction', 'control'],
});

export const attackTool = defineTool({
  name: 'attack',
  category: 'base',
  title: 'Attack an entity (left-click)',
  description:
    '近战攻击实体（entityId / player / type 至少传一个）。自动装备最佳武器、副手盾和缺失护甲，自动走近到近战距离并持续攻击直到目标死亡（或低血极危撤退），冷却期自动举盾格挡。times 是最大出刀上限（默认 20，击杀即提前停）。示例：{"type":"zombie"} 或 {"entityId":123}。',
  inputSchema: z.object({
    entityId: z.number().int().optional().describe('Entity id from mc_observe'),
    player: z.string().min(1).optional().describe('Player name to attack'),
    type: z.string().min(1).optional().describe('Entity type/name to attack (e.g. "zombie"); the nearest match is used'),
    radius: z.number().min(1).max(64).optional().describe('Search radius when selecting by player/type'),
    holdMs: z.number().int().min(0).max(30000).optional().describe('Deprecated: attack cadence is now cooldown-aware'),
    times: z.number().int().min(1).max(64).optional().default(20).describe('Maximum swing count cap (default 20, stops early when target dies)'),
    intervalMs: z.number().int().min(0).max(5000).optional().describe('Pause between hits in ms'),
  }).superRefine((value, ctx) => {
    if (value.entityId === undefined && value.player === undefined && value.type === undefined) {
      ctx.addIssue({ code: 'custom', path: ['entityId'], message: 'one of entityId, player or type is required' });
    }
  }),
  annotations: { ...DESTRUCTIVE_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['attack'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['interaction', 'combat', 'control'],
});

const digTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('block'),
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
  }).describe('Dig a block at exact coordinates'),
  z.object({
    kind: z.literal('nearest'),
    block: z.string().min(1).describe('Block id/name to find and dig'),
    radius: z.number().min(1).max(64).optional().describe('Search radius in blocks'),
  }).describe('Dig the nearest matching block'),
  z.object({ kind: z.literal('look') }).describe('Dig the block under the crosshair'),
]);

export const digTool = defineTool({
  name: 'dig',
  category: 'base',
  title: 'Dig / break a block (left-click)',
  description:
    '挖掉 1 个方块（自动走近、自动换对应工具：泥土/沙子/沙砾/草方块→铲子，木头→斧，石头/矿石→镐；自动捡掉落物）。背包没有铲子时会自动切换空手/非耐久物品挖土，不会拿镐子硬挖耗镐耐久。target 三选一：{kind:"block",x,y,z}、{kind:"nearest",block:"dirt",radius:16}、{kind:"look"}（默认）。批量用 mc_survival 预设。',
  inputSchema: z.object({
    target: digTargetSchema.optional().describe('Block to dig; omit for the block under the crosshair'),
    tool: z.string().trim().min(1).optional().describe('明确使用的主手物品 ID，例如 minecraft:shears；须在背包中、满足真实采收要求，失败不自动换工具（仅协议后端）'),
    holdMs: z.number().int().min(0).max(300000).optional().describe('Maximum hold time per block in ms'),
    allowDrop: z.boolean().optional().describe('Leave drops on the ground instead of collecting them (default false: automatically collect safely reachable dry drops after digging; no automatic swimming)'),
  }),
  annotations: { ...DESTRUCTIVE_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['dig'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['interaction', 'mining', 'control'],
});

export const clickTool = defineTool({
  name: 'click',
  category: 'base',
  title: 'Click a GUI/inventory slot or element',
  description:
    '点击容器/背包槽位或关闭窗口。先用 mc_screen 查槽位号 slot。常用：快速在箱子和背包间转移 {"slot":0,"mode":"quick_move"}；关窗 {"mode":"close"}（无需 slot）。',
  inputSchema: z.object({
    slot: z.number().int().min(0).max(255).optional().describe('Inventory/container slot index from mc_screen (omit when mode="close")'),
    elementId: z.number().int().optional().describe('Native GUI element id from mc_screen elements[] (headless clients)'),
    button: z.enum(['left', 'right', 'middle']).optional().default('left').describe('Mouse button (default left)'),
    mode: z.enum(['click', 'shift', 'quick_move', 'number_key', 'swap', 'throw', 'close']).optional().default('click')
      .describe('Slot click mode (default click): click, shift, quick_move, number_key, swap, throw, or close (closes open container/menu)'),
    key: z.number().int().min(0).max(8).optional().describe('Hotbar key 0-8 for mode="number_key" or "swap"'),
    count: z.number().int().min(1).max(64).optional().describe('For mode="throw": number of items to drop (default 1)'),
  }).superRefine((value, ctx) => {
    if (value.mode !== 'close' && value.slot === undefined && value.elementId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['slot'], message: 'slot or elementId is required' });
    }
    if ((value.mode === 'number_key' || value.mode === 'swap') && value.key === undefined) {
      ctx.addIssue({ code: 'custom', path: ['key'], message: `key is required for mode="${value.mode}"` });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['click'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['interaction', 'gui', 'control'],
});

export const screenTool = defineTool({
  name: 'screen',
  category: 'base',
  title: 'Read the current GUI/container screen',
  description:
    '读取当前已打开的箱子/容器界面（槽位号、物品、数量）。只读；看完用 mc_click 操作槽位，结束用 mc_click({"mode":"close"}) 关窗。',
  inputSchema: z.object({
    slots: z.boolean().optional().default(true).describe('Include slot details (default true); false omits the slot list'),
    minimize: z.boolean().optional().default(false).describe('Return a compact view: omit empty slots and verbose item metadata'),
    includeElements: z.boolean().optional().describe('Include clickable GUI elements when the backend exposes them'),
  }),
  annotations: READ_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['screen'] },
  execution: READ_EXECUTION,
  audiences: WORKER_PLUGIN_ADMIN_AUDIENCES,
  toolsets: ['observation', 'gui', 'readonly'],
});

export const observeTool = defineTool({
  name: 'observe',
  category: 'base',
  title: 'Observe the world, RTS 3D view, terrain views and 2D map',
  description:
    '只读环境感知、RTS 3D 全域视图、精细 2D 地图与三视图工具。\n'
    + '★【RTS 视角渲染 rts_image（强烈推荐，建造/规划/勘察/机械动力流水线检查首选！）】：\n'
    + '  - rts_image 默认 atlas 数据源可以渲染**已走过的任意区域**（不受当前视距限制，传 center 或 bounds 或 placeId/zone 即可回看远处基地/矿区/农田！），并直接加载适配器 mod 传输的真实方块贴图，精准渲染**机械动力（水车/齿轮/大齿轮/传动轴/传送带/石磨/压片机/搅拌器/工作盆/置物台/齿轮箱/漏斗/流体管道）等不规则结构与 3D 实体**！\n'
    + '  - 极其灵活的视角与剔除参数：preset(rts_se/rts_sw/rts_ne/rts_nw/top_down/front_n/s/e/w/low_hero/cinematic/factory_inspect/underground/orbit_quad)、yaw(0..360 旋转)、pitch(-60..90 俯仰)、zoom(0.25..8 放大/缩小特写)、projection(isometric|perspective)、cutawayY(水平剖切)、sliceAxis+sliceMin+sliceMax(任意轴切片)、hideLeaves/hideTrees/hideWater/waterOpacity/hideFoliage/hideRoof/structuresOnly(仅显示人工建筑与机械动力)/hideBlocks/onlyBlocks/highlightBlocks/xrayBlocks/showGrid/showZones/showEntities/lighting。\n'
    + '  - 建造房屋、农田、工作区或 Create 流水线时，**务必在开工前看全景、施工中多角度旋转/剖切核对、完工后用 orbit_quad 或对角 RTS 视角自检美观度与对齐度**！\n'
    + '★【RTS 稀疏2D地图 terrainMode:"surface"（map_image 兼容别名）】：带真实贴图采样、西北-东南地形浮雕阴影、水岸线、世界坐标刻度、指南针与比例尺的高清 2D 区域地图（支持 center/radius/bounds/zoom/layers/showRelief/showTextures/grid）。\n'
    + '★【RTS 实时近身视图 sourceMode:"live"（drone_image兼容四格）】：卡住/找不到路/看不清矿道时调 {"action":"drone_image","radius":10}（四格 PNG）；纯文字模型用 {"action":"slices","radius":10}。\n'
    + '★ 其他 action：scene（默认概览+状态）、explored_areas（查已探索可 RTS 渲染的持久化区块范围）、entities（附近生物/敌对怪）、blocks（按 blockTypes 找方块坐标，radius≤32）、drops（地上掉落物）、state（详细状态）、views（列出所有视图）。装兼容服时 modVitals 带服务端真实口渴 thirst(满分20)/quenched 和动态营养 nutrition。',
  inputSchema: z.object({
    action: z.enum([
      'state', 'scene', 'drops', 'features', 'blocks', 'hotspots', 'inspect', 'legend',
      'map_image', 'rts_image', 'explored_areas', 'views', 'drone', 'drone_image', 'slices', 'three_view', 'entities',
    ]).optional().default('scene')
      .describe('rts_image(RTS全域贴图3D视角，不受视距限制、支持机械动力/实体/旋转缩放剔除，建筑与规划首选!) | map_image(精致浮雕+贴图2D地图) | drone_image(近身四格三视图PNG) | slices/three_view(纯文字ASCII三视图) | explored_areas(已持久化可RTS查看的区域) | scene(默认概览) | entities | blocks | drops | state | views'),
    radius: z.number().min(1).max(256).optional().describe('观察半径（格）：rts_image 建议 12~48（上限 96，可放大缩小看全局或特写），map_image 建议 32~128，drone_image 建议 8~14，blocks 上限 32'),
    center: positionSchema.optional().describe('目标世界坐标中心 {x,y,z}（默认玩家位置；rts_image/map_image 可传已走过的任意远处坐标，不受视距限制！）'),
    bounds: z.object({
      min: positionSchema,
      max: positionSchema,
    }).optional().describe('精确世界包围盒 {min:{x,y,z}, max:{x,y,z}}，用于 rts_image / map_image / blocks'),
    zone: z.string().min(1).optional().describe('rts_image 快捷定位：按区域/地点名称或 ID（如 "研究站"、"Workbuddy 的家"）自动对准该区域中心与范围'),
    yMin: z.number().int().min(-64).max(319).optional().describe('rts_image 垂直渲染下界 Y'),
    yMax: z.number().int().min(-64).max(319).optional().describe('rts_image 垂直渲染上界 Y'),
    yBelow: z.number().int().min(1).max(128).optional().describe('rts_image 相对 center.y 向下包含的格数（默认 10）'),
    yAbove: z.number().int().min(1).max(128).optional().describe('rts_image 相对 center.y 向上包含的格数（默认 22）'),
    terrainMode: z.enum(['surface', 'volume']).optional().describe('RTS 数据表示：surface=稀疏北向正俯视地图（大范围/坐标/热点），volume=真实3D体素（旋转/剖切/机械）'),
    sourceMode: z.enum(['atlas', 'live']).optional().describe('volume 数据源：atlas 合并已探索和实时区块（默认）；live 直接采集近身体素'),
    panels: z.array(z.object({
      yaw: z.number().min(-360).max(360).optional(),
      pitch: z.number().min(-60).max(90).optional(),
      zoom: z.number().min(0.25).max(8).optional(),
      projection: z.enum(['isometric', 'perspective']).optional(),
      fov: z.number().min(20).max(85).optional(),
      cutawayY: z.number().int().min(-64).max(319).nullable().optional(),
      label: z.string().max(96).optional(),
    })).min(1).max(4).optional().describe('volume 自定义1~4格视图，每格独立相机和水平剖切；未填继承全局设置，cutawayY:null明确不剖切'),
    pixelsPerBlock: z.number().min(0.1).max(128).optional().describe('volume 正交精确像素/格比例，覆盖自适应zoom'),
    showCompass: z.boolean().optional(),
    showScaleBar: z.boolean().optional(),
    showHud: z.boolean().optional(),
    // RTS camera controls
    preset: z.enum([
      'rts_se', 'rts_sw', 'rts_ne', 'rts_nw', 'top_down',
      'front_n', 'front_s', 'front_e', 'front_w',
      'low_hero', 'cinematic', 'factory_inspect', 'underground', 'orbit_quad', 'diagnostic_quad',
    ]).optional().describe('rts_image 视角预设：rts_se/sw/ne/nw(经典RTS四向等轴) | orbit_quad(四向RTS拼接审图) | diagnostic_quad(双斜视/俯视/脚下切面) | low_hero/cinematic(低角度透视建筑立面审美) | factory_inspect(机械动力产线检查) | top_down | front_n/s/e/w(正立面) | underground'),
    yaw: z.number().min(-360).max(360).optional().describe('rts_image 水平旋转角（度）：0=南看北, 45=东南RTS, 90=东看西, 135=东北, 180=北看南, 225=西北, 270=西看东, 315=西南'),
    pitch: z.number().min(-60).max(90).optional().describe('rts_image 俯仰角（度）：90=正俯视, 35~45=经典RTS斜俯视, 12~25=低角度建筑立面, 0=平视, 负值=仰视'),
    zoom: z.number().min(0.1).max(16).optional().describe('缩放倍率（rts_image 支持 0.25~8：>1 放大局部特写看机械动力细节，<1 拉远看全域；map_image 支持缩放）'),
    projection: z.enum(['isometric', 'perspective']).optional().describe('rts_image 投影模式：isometric(正交RTS，网格对齐精准) | perspective(透视，适合建筑外观审美)'),
    fov: z.number().min(20).max(85).optional().describe('rts_image 透视视场角（度，默认 46）'),
    width: z.number().int().min(256).max(1920).optional().describe('输出图片宽度像素（默认 1024）'),
    height: z.number().int().min(192).max(1440).optional().describe('输出图片高度像素（默认 rts_image=768, map_image=1024）'),
    // RTS culling & slicing controls
    cutawayY: z.number().int().min(-64).max(319).nullable().optional().describe('rts_image 水平剖切高度：隐藏 y > cutawayY 的方块，看清屋顶下方/地下室/矿井'),
    sliceAxis: z.enum(['x', 'y', 'z']).optional().describe('rts_image 任意轴向切片轴（配合 sliceMin / sliceMax 切开建筑剖面）'),
    sliceMin: z.number().int().optional().describe('rts_image 切片范围下界（含）'),
    sliceMax: z.number().int().optional().describe('rts_image 切片范围上界（含）'),
    hideLeaves: z.boolean().optional().describe('rts_image 剔除所有树叶，看清树冠下方建筑、农田与机械动力'),
    hideTrees: z.boolean().optional().describe('rts_image 同时剔除树叶与自然原木'),
    hideWater: z.boolean().optional().describe('rts_image 剔除水体，看清水槽/河底/水车下方结构'),
    waterOpacity: z.number().min(0).max(1).optional().describe('rts_image 水体透明度 0..1（默认 0.58）'),
    hideFoliage: z.boolean().optional().describe('rts_image 剔除杂草/花/蕨等植被'),
    hideRoof: z.boolean().optional().describe('rts_image 自动剔除建筑屋顶层，露出室内布局'),
    structuresOnly: z.boolean().optional().describe('rts_image 仅保留人工建筑、工作方块、农田与机械动力（剔除自然泥土/石头/草/树叶）'),
    surfaceOnly: z.boolean().optional().describe('rts_image 仅渲染地表附近薄层，加速大范围全景渲染'),
    hideBlocks: z.array(z.string().min(1)).optional().describe('rts_image 自定义剔除方块列表（支持通配符 *，如 ["*leaves*","dirt","stone"]）'),
    onlyBlocks: z.array(z.string().min(1)).optional().describe('rts_image 仅渲染指定方块白名单（如 ["create:*","water","chest","barrel"] 专看机械动力与物流）'),
    highlightBlocks: z.array(z.string().min(1)).optional().describe('rts_image 高亮强调指定方块并压暗其余方块（如 ["create:*"] 或 ["torch","lantern"]）'),
    xrayBlocks: z.array(z.string().min(1)).optional().describe('rts_image 透视穿透显示指定方块（如 ["*ore*","chest","create:millstone"]）'),
    // Visual & overlay controls
    useTextures: z.boolean().optional().describe('是否使用从适配器 mod 传输的真实方块贴图（默认 true）'),
    lighting: z.enum(['day', 'noon', 'golden_hour', 'night', 'flat', 'studio']).optional().describe('rts_image 光照风格（day/noon/golden_hour/night/flat/studio）'),
    ambientOcclusion: z.boolean().optional().describe('rts_image 环境光遮蔽 AO（默认 true）'),
    shadows: z.boolean().optional().describe('rts_image 太阳投影（默认半径<=56时开启）'),
    blockEdges: z.boolean().optional().describe('rts_image 显示方块边缘线（便于精确数格对齐）'),
    background: z.enum(['sky', 'dark', 'blueprint', 'studio']).optional().describe('rts_image 背景样式（sky/dark/blueprint/studio）'),
    showGrid: z.boolean().optional().describe('显示世界坐标网格（map_image 默认 true，rts_image 可选开启）'),
    gridStep: z.number().min(2).max(64).optional().describe('世界网格间距（格）'),
    showCoords: z.boolean().optional().describe('显示世界坐标刻度标签（默认 true）'),
    showZones: z.boolean().optional().describe('rts_image 在 3D 空间叠加区域/保护区边界框'),
    showEntities: z.boolean().optional().describe('rts_image 渲染 3D 实体（玩家/生物/掉落物/机械动力实体，默认 true）'),
    entityLabels: z.boolean().optional().describe('rts_image 显示实体头顶名称标签（默认 true）'),
    showRelief: z.boolean().optional().describe('map_image 启用地形浮雕阴影与水岸高光（默认 true）'),
    showTextures: z.boolean().optional().describe('map_image 放大时使用真实方块顶部贴图（默认 true）'),
    // Existing observe parameters
    level: z.number().int().min(0).max(4).optional().describe('Semantic LOD level for features/map queries (0 overview .. 4 detail)'),
    placeId: z.string().min(1).optional().describe('Hotspot/place id to inspect (action="inspect") or target for rts_image'),
    layers: z.array(z.string().min(1)).optional().describe('Map layer names for map_image (e.g. terrain, hotspots, players)'),
    blockTypes: z.array(z.string().min(1)).optional().describe('Block names to filter in blocks queries'),
    hotspotTypes: z.array(z.string().min(1)).optional().describe('Hotspot types to filter in hotspots queries'),
    limit: z.number().int().min(1).max(500).optional().describe('Maximum entries to return'),
    includeStale: z.boolean().optional().describe('Include previously observed atlas records even when not recently seen; map cache never expires by time'),
    dimension: z.string().min(1).optional().describe('Dimension scope to query; defaults to the current dimension'),
  }).superRefine((value, ctx) => {
    if (value.action === 'inspect' && value.placeId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['placeId'], message: 'placeId is required for action="inspect"' });
    }
  }),
  annotations: { ...READ_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['observe'] },
  execution: READ_EXECUTION,
  audiences: ALL_AUDIENCES,
  toolsets: ['observation', 'perception', 'map', 'readonly'],
});

export const inventoryTool = defineTool({
  name: 'inventory',
  category: 'base',
  title: 'Inspect and manage the inventory',
  description:
    '背包管理与吃饭装备：summary（默认，物品计数/最佳工具/食物）、list（逐槽位）、equip（装备或拿手上，支持 item:"best_shovel"(铲子)/"best_axe"(斧)/"best_pickaxe"(镐)/"best_sword"/"best_armor" 智能选择）、eat（吃饭：直接 {"action":"eat"} 自动选最佳食物）、drop（丢弃，需 item 或 slot）。挖泥土沙子直接用 mc_dig 即可（自动选铲或空手，不必先手动 equip）。equip 需 item 或 slot。喝水/饮品也可用 action:eat（会自动持握到喝完再松手）；若返回 EAT_NOT_CONSUMED 且饱食满20，说明该饮品带饱食属性被服务器拒食，改喝纯水/净化水碗。',
  inputSchema: z.object({
    action: z.enum(['summary', 'list', 'equip', 'eat', 'drop']).optional().default('summary')
      .describe('summary (default: counts, tools, food/foods, bestTools) | list | equip | eat (auto-selects best food when item omitted; verifies consumption) | drop'),
    item: z.string().min(1).optional().describe('Item id/name or smart selector (best_pickaxe, best_sword, best_armor, food, ...) for equip/eat/drop'),
    count: z.number().int().min(1).max(2304).optional().describe('Exact quantity for drop'),
    slot: z.number().int().min(0).max(45).optional().describe('Inventory/hotbar slot index'),
    destination: z.enum(['hand', 'offhand', 'head', 'torso', 'legs', 'feet']).optional().describe('Equip destination (auto-detected for armor pieces and shield; default hand for other items)'),
    all: z.boolean().optional().describe('For drop: drop the full stack when count is omitted'),
    holdMs: z.number().int().min(0).max(10000).optional().describe('For eat: how long to hold use in ms'),
  }).superRefine((value, ctx) => {
    if (value.action === 'equip' && value.item === undefined && value.slot === undefined) {
      ctx.addIssue({ code: 'custom', path: ['item'], message: 'equip requires item or slot' });
    }
    if (value.action === 'drop' && value.item === undefined && value.slot === undefined) {
      ctx.addIssue({ code: 'custom', path: ['item'], message: 'drop requires item or slot' });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['inventory'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['inventory', 'items'],
});

/** All 15 base tools in canonical order. */
export const BASE_TOOLS: readonly AnyToolDefinition[] = Object.freeze([
  statusTool,
  connectTool,
  disconnectTool,
  chatTool,
  waitTool,
  stopTool,
  lookTool,
  moveTool,
  useTool,
  attackTool,
  digTool,
  clickTool,
  screenTool,
  observeTool,
  inventoryTool,
]);
