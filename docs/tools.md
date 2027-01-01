# MCP 工具契约

[返回首页](../README.md) · [系统架构](architecture.md) · [工具层设计](tool-layer-redesign.md) · [架构状态](architecture-redesign.md) · [配置](configuration.md)

> 当前工具面：**21 个静态工具**（基础 15 + 进阶 6）+ 动态领域入口 `mc_<category>` + 预设资源。声明式契约以 [src/tools/definitions/base.ts](../src/tools/definitions/base.ts)、[advanced.ts](../src/tools/definitions/advanced.ts) 为准；运行时可通过 MCP `tools/list` 查看实际注册列表。

## 0. 调用方式、校验与结果

- 传输：MCP Streamable HTTP（stateless）`POST http://127.0.0.1:8767/mcp`；HTTP `POST /api/tool`（`{ "tool": "mc_status", "args": {} }`，接受 `mc_` 前缀或短名）；服务内部经 `ToolRuntime.invoke`。未连接时除 `mc_status`（及生命周期工具）外返回 `NOT_CONNECTED`，先调 `mc_connect`。
- 入参由 Zod 校验；参数错误为 `INVALID_ARGS`（`details.issues` 列出路径）。结果统一含可读 `content`（MCP）与 `structuredContent`/HTTP `result` 结构化体；`mc_observe(map_image)` 额外带 `image/png` 内容块。
- 能力缺失时返回结构化错误而非静默成功：`CAPABILITY_UNAVAILABLE`（依赖服务/端口未注入）、`UNSUPPORTED_BY_MODE`（后端不支持）、`GET_PORT_UNAVAILABLE`（取物执行器未接通）、`AUDIENCE_FORBIDDEN`（profile 不允许）等。
- 不要把 `mc_wait`/`mc_observe` 当长任务轮询器；长时动作留意取消/超时/`mc_stop`。`background:true` 的 `mc_goto`/`mc_follow` 立即返回 `taskId`，用 `mc_stop({taskId})` 取消。
- 调用者身份/取消/超时通过 `ToolCallContext` 的 `audience`、`caller`、`session`、`signal`、`deadlineMs`、`traceId` 传递；`mc_connect`/`mc_disconnect` 直接由 `SessionManager` 执行。

---

## 1. 基础工具（15，通用原语）

| 工具 | 主要参数 | 行为与边界 |
| --- | --- | --- |
| `mc_status` | `{}` | 会话/连接/能力/运行任务状态；断线时也可调用 |
| `mc_connect` | `host`/`port` 或 `hostPort`；`username?`、`mode?`（auto/mineflayer/adapted:* /headlessmc）、`version?`、`auth?`（offline/microsoft）、`reconnect?`、`forceProbe?`、`timeoutMs?` | 连接或幂等复用在线会话；不得在任务结束时随意断开 |
| `mc_disconnect` | `keepClient?` | 退出会话（仅主人明确要求时）；`headlessmc` 可保留客户端进程 |
| `mc_chat` | `message?` 或 `messageBase64?`、`force?` | 发送聊天或 `/命令`；Chat 层专属，Worker 硬禁止 |
| `mc_wait` | `ms?` 或 `ticks?`（二选一；1 tick=50ms，20 ticks=1s） | 等待并返回最新状态；不用于等待后台任务 |
| `mc_stop` | `taskId?`、`reason?` | 取消指定任务或全部运行中动作；幂等且安全 |
| `mc_look` | `yaw`/`pitch` 或 `target:{kind:"position",x,y,z}` / `{kind:"entity", entityId?|player?|type?}`（互斥） | 只转动视角，不移动；角度 yaw=0 朝南、90 朝西 |
| `mc_move` | `forward?`、`back?`、`strafe?`、`jump?`、`sneak?`、`sprint?`、`durationMs?`（50–60000）、`ticks?` | 开环局部移动：不寻路、不绕障、不保证到达；用 `mc_goto`/`mc_follow` 做导航 |
| `mc_use` | `target?`（省略=当前手持）：`{kind:"held"}`、`{kind:"item", item}`、`{kind:"block", x,y,z, face?}`、`{kind:"entity", entityId?|player?|type?}`；`holdMs?`、`button?`（left/right，默认 right）、`offhand?`、`slot?` | 右键/使用原语：吃什么/开什么由游戏决定，不在工具内写业务语义 |
| `mc_attack` | `entityId?`/`player?`/`type?`（至少一个）、`radius?`、`holdMs?`、`times?`、`intervalMs?` | 左键攻击指定实体；不选战斗策略、不自动索敌 |
| `mc_dig` | `target?`：`{kind:"look"}`（默认准星）、`{kind:"block", x,y,z}`、`{kind:"nearest", block, radius?}`；`holdMs?`、`allowDrop?` | 挖掘一个目标方块。三种寻靶方式都在执行前读取方块，遇到建筑类方块时返回 `PROTECTED_BLOCK`（错误详情中的 `reason`） |
| `mc_click` | `slot?` 或 `elementId?`（原生 GUI）；`button?`（left/right/middle）、`mode?`（click/shift/quick_move/number_key/swap/throw）、`key?`、`count?` | GUI/背包槽位点击，或用 `mc_screen` 返回的 `elementId` 点原生界面 |
| `mc_screen` | `slots?`、`minimize?`、`includeElements?` | 只读返回当前 GUI/容器类型、标题、槽位与可用元素，供 `mc_click` 使用 |
| `mc_observe` | 见第 3 节 | 只读感知/世界模型/地图入口（默认 `scene`） |
| `mc_inventory` | `action`：`summary`（默认）/`list`/`equip`/`eat`/`drop`；`item?`（支持 `best_pickaxe`/`best_sword`/`best_armor`/`food` 等选择器）、`count?`、`slot?`、`destination?`（hand/offhand/head/torso/legs/feet）、`all?`、`holdMs?` | 背包摘要/列表与装备/进食/丢弃；`summary/list` 只读 |

---

## 2. 进阶工具（6，确定性语义捷径）

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_search` | `item`、`count?`（默认 1）、`near?`{x,y,z}、`radius?`（1–256）、`includeUnloaded?`（默认 true）、`limit?`（1–100） | 合并附近容器实时扫描与持久容器索引，返回带编号的结果（物品、数量、容器类型/坐标、距离、来源、新鲜度）；只读，不取物 |
| `mc_get` | `id?`（来自 `mc_search` 结果）或 `item?`（至少一个）；`count?`、`from?`（`auto`/`inventory`/`containers` 或 `{kind:"container",x,y,z}`） | 按编号/物品前往容器取出并核对背包；目标移动/不足/受保护时结构化失败并提示重新搜索。**当前限制**：入口未注入 `getExecutor` 时返回 `GET_PORT_UNAVAILABLE` |
| `mc_craft` | `item`、`count?`、`mode?`（`plan` 默认 / `execute`）、`strategy?`（auto/take_ready/craft_direct/withdraw_and_craft/smelt/cancel）、`inspectChests?`、`searchRadius?`、`allowSubCraft?`、`allowPlaceCraftingTable?` | 规划或执行合成（背包/附近或已索引工作站/配方）；缺料返回缺口与下一步建议。**当前限制**：真实后端 craft 适配器未在入口默认接通时返回 `CAPABILITY_UNAVAILABLE` |
| `mc_smelt` | `action`：`plan`（默认）/`start`/`status`/`collect`；`input?` 或 `item?`（plan/start 至少一个）、`count?`、`fuel?`、`fuelCount?`、`pos?`、`timeoutMs?` | 熔炉规划/装填开烧/查状态/收成品；缺料或燃料返回结构化缺口。**当前限制**：真实后端 smelt 适配器未接通时返回 `CAPABILITY_UNAVAILABLE` |
| `mc_goto` | `target`（必填，见下）、`range?`（0–32）、`timeoutMs?`（默认 180000）、`dimension?`、`allowBreak?`（默认 false）、`allowPlace?`（默认 false）、`background?`（默认 false） | 一次性到达并校验；position 目标的正数 range 按实际脚部三维距离判断，range=0 表示到达目标所在方格；`allowBreak:true` 时，默认建筑保护仍会在规划和实际破坏前检查方块。`background:true` 返回 `taskId`，不跨维度，目标过期或缺失时返回结构化失败 |
| `mc_follow` | `target`（见下）、`distance?`（默认 3，1–64）、`range?`（默认 2，0.5–32）、`timeoutMs?`（默认 180000）、`background?` | 持续跟随移动目标直到停止条件/超时/丢失/`mc_stop`，返回终止原因；不要用循环 `mc_goto` 模拟 |

**显式浅水拾取（Mineflayer）**：默认 `mc_dig` 自动拾取和 `mc_get({from:"drops"})` 均保持干地模式。用 `mc_get({from:"drops",item:"clay_ball",count:4,allowWaterPickup:true})` 明确允许一次浅水短程拾取；必须指定物品，不适用于容器、auto 或无目标全捡。从已观察干岸选择最多两格相邻、已确认安全底部且脚部仅一格静止水源、头部及上方为空气的站位；不要求站在掉落物正下方，也不进入挖掘留下的深坑。实时检查路线状态、低血量和已知低氧等风险；氧气不可观测时不假定满氧，仅在头部明确处于空气且已确认浅水地形时行动。尝试按原有界路线返岸，必要时向原岸点进行有界紧急导航；出水但未落地时短暂观察，不再为落地额外发送移动。仅实际干岸稳定且达到请求数量才报告成功。查看 `withdrawn`、`pickedUp`、`remainingDrops`、`safe`、`escaped`、`movementStopped`；未达到数量时仍返回已确认库存增量。若 `escaped:false`，停止继续收集并使用 `mc_survival({preset:"mc_survival_escape_to_shore"})`。这不是潜水采集功能；其他后端暂不支持。

**普通方块右键的自动靠近**：`mc_use` 仅在点击目标（指定面时取面中心）的估算眼部距离大于 4.2 格时尝试一次自动靠近。默认只从已确认干燥位置走已确认干路，不自动涉水、不挖方块或搭路。已可触及的显式点击保持原动作；需要涉水自动接近时，普通 block 目标可明确传入顶层 `allowWaterApproach:true`，此选项不适用于 `fluidFill:true`，也不保证水路安全。需要挖掘或搭路时请先显式导航或放置。返回的 `approach` 包含是否尝试移动与点击、策略、估算眼部距离、移动前后实际状态及导航结果；路径失败但仍处于安全位置时，底层只尝试一次原有点击并校验实际触及和视线。自动靠近后状态未知或不满足干地要求时在点击前停止。

**显式放置核验**：普通 `mc_use` 的 `used:true` 表示已发送右键交互，不保证新方块放置成功。对于确切的单个目的格，可以用 `mc_use({target:{kind:"block",x,y,z,face:"up",item:"dirt",expectedBlock:"dirt"}})`；必须指定物品、点击面、主手（与 fluidFill 互斥）。目的格为所点支撑方块的指定面相邻格（对交互容器贴面放置需 `sneak:true`）。实际点击前后检查目的块和背包物品；只有旧块不同、新块名称与预期匹配且物品真实净减才返回 `placed:true`，并记录此确证位置。已是预期块时直接返回 `USE_PLACEMENT_ALREADY_PRESENT`；无新方块、仅消耗物品、创意模式不消耗物品或观测不充分时返回 `USE_PLACEMENT_NOT_CONFIRMED` 或状态不可用错误，携带 `placement.before/after/consumed`。块与物品计数独立并行观察，点击前最多 3 秒、点击后最多 4.8 秒且最多 7 轮，受调用总截止时间限制；同轮双方证据齐全立即返回。若一侧观测失败，不丢弃另一侧已知值；`blockMatchesExpected`、`consumptionConfirmed` 分别报告确认状态（未知为 null），`lastKnownBlock/lastKnownItemCount` 仅供诊断，不能代替同轮证据。方块名称按实际 ID 精确核验，壁面/地面等变体不相互替代。底层原有触及、视线等错误仍保留，附核验信息。不自动重发点击；先观察再决定。多方块结构仅核验指定中心格和物品消耗，其他组成方块仍需独立观察。

**普通水桶倒水（Mineflayer）**：`mc_use({target:{kind:"block",x,y,z,face:"up",item:"water_bucket"}})` 倒水只支持主手、明确指定面；持水桶点击交互型方块也须指定面并获目标及六个直接相邻格的放置授权（普通非水桶交互不变），该点击仍按原交互语义而非自动倒水。成功核验 `waterPlacement`：指定目标本体的真实 `waterlogged:false→true` 且同方块 ID、stateId 改变，或者指定面的相邻格出现新静止水源（可由非水方块变成 `water`、level=0，也可由已知 level>0 的流水变成 level=0；必须有实际 stateId 变化）；同时必须观察水桶净减少和空桶净增加。根据当前协议只发送一次物品使用右键（Mineflayer `activateItem`），不先发送方块点击。在真实碰撞形状的指定面内选择瞄准点（半砖按实际表面），转向稳定后重新核验实际视线命中位置及面、可达距离、目标/相邻状态和手持库存；被点击格及六个直接相邻格均须通过当前区域的放置权限判定：服务端轮廓与本地碰撞可能不一致，水可能改变本格或其他面相邻格；这不保证自然水流不会传播到别处。未经过权限适配的原生导航等内部调用持水桶时安全拒绝，可改用明确工具或先切换持物。用有限逐格射线遍历拒绝路径中的未知或非空气/水轮廓候选；碰撞射线不是服务端轮廓的完全等价模型，未知/模组形状、无遮挡命中不确定时在发送前拒绝。初次观察未确认时仅做有界只读复核。即便两次状态均未变化、等待超时或返回未知，也不能证明服务端未执行，不自动重发。部分协议或服务端若不接受首次交互，会返回未确认而非自动改发另一种右键。返回前后状态、首次观察（如有复核）、实际瞄准证据、是否尝试发送及异常、消耗和空桶增量；未确认时返回 `WATER_POUR_NOT_CONFIRMED` 或前置状态不可用错误，请检查实际水源及背包再决定。此前已水浸、邻格既有静止水源、未知 level 或只消耗桶均不足以证明新的倒水效果。取水及其他液体容器保留原路径。

**显式装液（Mineflayer / 协议适配模式）**：模组液体容器不一定走方块交互事件。使用 `mc_use({target:{kind:"block",x,y,z,face:"up",item:"容器ID",fluidFill:true,expectedItem:"预期装液后的物品ID"},holdMs:350})`。仅接受可达、无遮挡的静止水/岩浆源，不自动寻路或重复右键；支持已有 `offhand` 参数。发送一次视线物品使用，并同时核验输入物品净减少及另一物品净增加；`expectedItem` 可选，建议填写以排除无关拾取。未观察到转换则返回 `FLUID_FILL_NOT_CONFIRMED`（包含实际背包差值，先重新观察再决定下一步），同 ID 仅改变 NBT/组件等情况也不会被猜成成功。普通 `target: block` 仍使用原方块交互逻辑；协议端对液体明确指定物品却未观测到背包或方块效果时返回 `USE_FLUID_EFFECT_UNCONFIRMED`，不会自动执行额外的物品使用。HeadlessMC 暂不支持显式装液，返回能力错误。

**单次钓鱼（Mineflayer）**：`mc_use({target:{kind:"item",item:"fishing_rod"},waitForBite:true,holdMs:30000})` 在当前位置瞄准水面、抛竿后仅关联服务器生成的当前玩家新浮漂。使用版本对应的协议 biting 元数据；1.14 前按 Mineflayer 的协议能力和旧版对象注册表识别真实 fishing hook/float（对象 ID 90），不误用同名实体 ID。没有 biting 字段时，仅对已确认自己的稳定水中浮漂使用该版本的严格粒子特征（旧版 particleId/particles 也支持），不把普通下沉当咬钩。检查 `ownBobberConfirmed`、`biteBy`、`biteSchema`、`reeled`（已发收线）、`reelConfirmed`（实际自有漂消失）和 `caughtItems`；`caught:true` 要求确认咬钩、自有漂实际消失和收线后背包净增加，`ok:true` 可仅表示正常完成一次未获渔获的等待。自然超时仍是 `bite:false,caught:false`，未知浮漂不重复右键；仅对仍确认存在的自有浮漂执行一次清理收线。等待时间不保证钓获，`holdMs` 为等咬预算，收线后的物品观测有独立短预算且受工具总截止时间限制。


**模组熔炼配方**：Mineflayer 使用当前会话的服务端配方目录补充原版配方。`mc_smelt` 的 plan 会返回可见的配方、`automaticRecipeCount` 以及无法自动执行时的 `recipeHint`。兼容桥配方可包含 ID、烧制时间（游戏 tick）、来源和 `stationVerified`；旧版兼容桥未精确区分全部烹饪站类型，因此不应将 `stationVerified:false` 视为已确认炉型。同一物品 ID 的输入与产出可能仅由 NBT 或组件状态区分，此类配方标记 `stackStateDependent:true`，自动合成/获取规划不选用；`start` 无法可靠选择状态时返回 `RECIPE_REQUIRES_MANUAL_SELECTION`，请在实际可用的工作站菜单中明确选择输入槽中的物品。普通不同 ID 的配方仍可规划，实际装料不代表已烧成。

**多态合成配方（Mineflayer / 兼容适配）**：保留服务器导出的原始有形/无形格局和每格真实材料候选。规划不以物品名称后缀扩展已知配方；执行使用库存容量匹配原格局，按需构造一次合法材料分配。每轮执行后验证库存增减，再从实际库存分配剩余次数，不枚举标签的笛卡儿积。普通原版具体配方保持独立候选；若兼容桥提供真实标签配方，则保留其独立 ID。指定配方 ID 后不回退执行无关配方。组件/NBT 条件仍需服务端真实接受，规划并非全部自定义配方的完备模型。

**多配方联合直产**：同一产物的多个确定材料配方可共用背包库存，以完整满足请求数量为目标，保持各配方 ID 独立。详见 [直接库存多配方合成](craft-combination.md)。

**明确采收工具（Mineflayer / 协议适配）**：默认 `mc_dig` 自动选工具。为采完整叶片或其它特殊掉落，通过 `mc_dig({target:{kind:"block",x,y,z},tool:"minecraft:shears",allowDrop:false})` 明确指定背包中的主手物品 ID；不会因速度改用其它工具，也不会自动挖遮挡物或采用破坏式靠近。已知强制采收等级、区域保护及服务端实时采收判定继续生效；未找到物品或未装备确认即失败。返回实际工具及 `toolSource:"explicit"`，具体掉落以独立库存/收集结果为准。HeadlessMC 当前不支持该参数。

对于本地版本工具表不认识的明确指定工具，只有现有兼容服务的一次新请求对当前手持物品 ID 和指定坐标的方块 ID 返回 `canHarvestDrops:true`，且客户端连接、生命、维度、实际方块状态、装备语义快照一致并重新通过距离/视线检查时，才允许本次采收（`harvestValidation:"server"`）。现有服务不返回服务端状态 ID 或完整物品组件，仅允许实际注册表及原始模组范围或协商版本原版定义均确认的单状态方块；未知、多状态或不可比较装备继续拒绝。只有服务端挖掘时间估算加短余量能容纳在剩余调用预算内才开始，发出挖掘后若取消/超时仅能尽力停止、不能撤销已经发生的变化。该查验不读写共享挖掘速度缓存；未配置服务、请求失败、结果缺失或不匹配、明确 false 均拒绝，错误详情 `validationDetail` 标明失败环节。不会按工具名称猜测等级，也不会修改本地工具表、扩大区域权限或跳过实际掉落核验。自动选工具保持原路径。


当 `mc_craft` 的 `allowSubCraft=true` 时，规划器可为中间材料递归分解配方（如原木→木板→木棍）。同一规划共享背包/容器余量，执行按依赖顺序合成；`allowSubCraft=false` 不展开中间配方。中间配方搜索每个候选配方、每次库存来源分配（仅背包或背包加箱子）最多 6 层、512 次试配，避免循环配方与模组替代项组合无限扩张。未找到可执行计划且触及预算时返回 `subCraftSearchLimited: true`，表示未完成搜索，不证明材料不存在；可先显式合成中间材料再规划。现有内置/动态中间配方仍由真实后端核验，本规划不是对全部游戏配方的完备求解器。

**真实中间配方按需解析（Mineflayer / 兼容适配）**：先判断现有材料能否直接完成目标或多配方联合直产，只有仍缺料且允许子合成才按真实配方的材料候选查找中间品；库存同族名称仅用于优先查询，不扩大标签。每次请求缓存结果，最多查询 48 种物品，最多 6 层、512 次试配，每组最多考察 12 种合法候选和每物品最多 16 条固定材料配方。每个试配共享并可回滚背包、已索引箱子余量。真实中间步骤包含配方 ID、单次产量、操作次数及固定材料分配，执行逐批核验库存增减，失配保留已完成进度并停止；未完整搜索返回 `subCraftSearchLimited`。本次真实递归限普通格子固定材料子配方，目标配方仍可用实际多态标签；不自动采集、处理炉或新增开箱，不将未发现的配方猜成可执行。其他后端保留原内置路径。

`mc_dig` 和 `mc_goto` 的建筑方块分类依据方块名称及后端可提供的方块信息。天然原木、石头和矿石保持可挖；使用这些材料建造且缺少其他保护信息的方块也可能通过检查。

Mineflayer 在 Java 1.21/1.21.1 的背包或容器更新包解码失败后，将该窗口暂标为 `INVENTORY_UNSYNCED`（错误详情中的 `reason`），而不会把未知内容当成空背包或空箱。成功收到该窗口的完整快照后恢复读取。

**`mc_goto.target` 形状**

```ts
type GotoTarget =
  | { kind: 'position'; x: number; y: number; z: number }
  | { kind: 'block'; block: string; radius?: number }          // 最近匹配；半径 1..128
  | { kind: 'entity'; player?: string; entityId?: number; type?: string } // 至少一个选择器
  | { kind: 'place'; placeId?: string; placeType?: string; label?: string } // 至少一个
  | { kind: 'waypoint'; name: string };
```

**`mc_follow.target` 形状**

```ts
type FollowTarget =
  | { kind: 'player'; player: string }
  | { kind: 'entity'; entityId?: number; player?: string; type?: string }; // 至少一个选择器
```

> 目标语义与设计边界见 [tool-layer-redesign.md](tool-layer-redesign.md) 第 3.2 节；`mc_move` 是动作、`mc_goto` 是到达、`mc_follow` 是持续关系。

---

## 3. `mc_observe` 动作

只读；不修改世界/任务。过滤参数：`radius?`（1–256）、`center?`{x,y,z}、`bounds?`{min,max}、`level?`（0–4 语义 LOD）、`layers?`（地图图层名数组）、`blockTypes?`、`hotspotTypes?`、`limit?`（1–500）、`includeStale?`、`dimension?`。

| `action` | 输入 | 输出 |
| --- | --- | --- |
| `state` | 无（可带 `dimension`） | 自身/世界状态（委托会话 host） |
| `scene`（默认） | 查询范围/图层 | 世界模型、2D 地图场景、实时角色状态与可用视图列表 |
| `views` | 无 | 列出 2D 地图、实时 3D 体素和四视图的可用状态及对应动作 |
| `drone` | `radius?` | 角色周围的实时 3D 体素、实体和坐标，可用于读取地形结构 |
| `features` | `bounds?`、`level?`、`limit?` | LOD 语义特征/地点摘要与投影热点 |
| `blocks` | `radius?`、`center?`/`bounds?`、`blockTypes?`、`limit?` | 附近方块查询（优先 host 读取；无 host 时回退到感知结果） |
| `hotspots` | `hotspotTypes?`、`includeStale?`、`limit?` 等 | 实时 `MapService` 热点与 Atlas 持久热点合并（live 优先），带来源/新鲜度元数据；持久记录不会因时间被隐藏 |
| `inspect` | `placeId`（必填） | 热点/地点详情（含持久 atlas 记录、证据、时间线等可用字段） |
| `legend` | 查询范围/图层 | 图层/符号图例 |
| `rts_image` | `terrainMode?`, `sourceMode?`, `preset?`, `panels?`, 相机、剖切、材质和图层参数 | 统一 PNG，默认 volume/atlas；surface 为稀疏北向地图；live 为实时近身捕获 |
| `map_image` | 范围/图层 | PNG 图片块（`image/png`）+ 元数据文本块：legend、热点编号索引、坐标变换/中心/缩放/像素尺寸、截断与范围信息；无 `MapService` 时返回 `CAPABILITY_UNAVAILABLE` |
| `drone_image` | `radius?` | 读取当前后端已加载体素，返回四视图 PNG（两个斜视、俯视、切面）与玩家坐标/状态；地形不清楚或导航受阻时可直接调用。无活动会话或后端体素读取不可用时返回明确错误 |

**统一 RTS 渲染**：
- `mc_observe({action:"rts_image",terrainMode:"surface",radius:64,showGrid:true})` 与 `map_image` 相同使用稀疏地表、高度/浮雕/贴图、图层和精确的世界到像素变换，保留原 legend、markerIndex 与 Web overlay 对齐。此模式固定北向正俯视；使用 `center/radius/bounds/zoom/width/height/layers/showRelief/showTextures/showGrid/gridStep/showCoords/showCompass/showScaleBar/showHud`。体素切面、旋转透视、体素过滤等不支持的组合明确报错，避免把未观测体素假造为地表。
- `mc_observe({action:"rts_image",sourceMode:"live",preset:"diagnostic_quad",radius:10,useTextures:false})` 对应旧 `drone_image` 四格诊断；最后一格默认切到自身脚下 Y+1。原 HTTP drone/replay 也使用同一 volume 渲染核心。Live 只捕获已加载近身体素，远处用 atlas；默认诊断仍为轻量暴露体素，默认切面与旧录像可能缺内部方块。显式剖切/剔除才请求完整有界体素，后端半径、高度限制与实际 bounds/radius/yMin/yMax/captureClamped 随结果返回。live palette 仅方块名称，即便启用贴图也不宣称精确状态属性。中心十字为相机焦点。
- `mc_observe({action:"rts_image",center:{x:0,y:64,z:0},radius:22,panels:[{yaw:0,pitch:90},{yaw:45,pitch:35,cutawayY:65}]})`：1–4 格同来源独立相机，可设 yaw、pitch、zoom、projection、fov、cutawayY、label；未填继承全局参数，显式 null 为不剖切。不同切面重新计算遮挡，其他全局过滤共享；返回实际生效的 panelViews，单图 camera 与其一致，多图顶层 camera 代表第一格；绝对比例覆盖正交 zoom，透视面板不使用绝对比例；`pixelsPerBlock` 可锁定正交比例（旧 HTTP drone zoom 为绝对像素/格，极值只设数值安全上限 100 万）。
- 旧 `map_image` 和 `drone_image` 仍有原数据表示及默认尺寸，兼容结果契约，继续忽略旧入口不适用的参数；新参数组合请使用 rts_image。不再维护独立无人机像素渲染算法。文字 `slices`、原始 `drone` 与 Web 地图坐标 API 不变。


Mineflayer（含 `adapted:*`）的 `blocks` 返回 `nearbyBlocks` 摘要。实时扫描半径默认 8 格，限制在 1–16 格。扫描中心取 `center` 所在方块，省略时取 `bounds` 中点或玩家所在方块。指定 `bounds` 后只统计球形范围与边界框的交集。先按 `blockTypes` 过滤，再按数量降序取最多 `limit` 种方块（默认 40）。`counts`、`nearest` 和可用的 `labels` 使用同一组类型，`scanned` 与 `nonAir` 表示过滤前的扫描量。`unloaded` 是未加载而无法读取的方块位置数，`complete` 仅在扫描范围内的位置全部已加载时为 `true`；空的 `counts` 且 `complete: false` 表示结果不完整。

Mineflayer 的显式小范围方块详情（`action:"blocks"`，指定 `bounds`，实际扫描至多 64 格）还返回位置的 `stateId`、`properties`、`propertiesSource`、`boundingBox` 和有界 `clientCollisionShapes`。常规半径扫描及大范围查询保持原输出。适配模式通过现有 compat 资产接口按真实 wire state ID 批量补齐模组方块属性；`compat_wire_state` 表示由桥确认的属性，`unresolved_compat_state` 表示桥无可用结果，不能推断开关状态。碰撞盒为客户端当前使用的数据，**不等价于服务端精确物理形状**。

`mc_use` 右键可开合方块时，`used:true` 表示已发起交互，不保证开关发生变化。返回观察到的 `previousStateId`、`stateId` 和 `stateChanged`；`opened` 为已确认的开合值，无法确认时为 `null`（不是 `false`）。旧桥无法提供属性时保持已有保守碰撞，不猜测门已经打开；对已确认打开的门和栅栏门复用既有通行兼容规则，活板门及其他复杂模组形状不擅自清空。

> `includeStale` 仅是查询过滤命名（是否包含较早观测的记录）；缓存本身**不会因 `observedAt` 过期被删除**。`atlas_cells` 的 terrain 投影已由 `runtime/adapters/atlas-map-source.ts` 接入 `MapService`（仍需真实写入端数据）。

---

## 4. 动态领域入口 `mc_<category>`

- 入口由 `PresetRegistry` 的类别 manifest 动态生成（当前内置 `fishing` → `mc_fishing`；自定义类别可注入注册表）；每个入口一个 MCP 工具，**预设本身不注册成工具**。
- 输入为宽松对象（保留未知字段），主要字段：`action?`、`preset?`（字符串 id 或 manifest 对象）、`name?`（id 别名）、`args?`（执行参数，按预设 `paramsSchema` 校验）、`params?`（`args` 别名）、`config?`（类别配置覆盖）、`manifest?`/`definition?`（保存/校验的 manifest）、`document?`/`exportDocument?`（导入文档）、`asName?`、`overwrite?`、`source?`（`ai`/`owner`）、`owner?`、`includeDisabled?`。
- 路由：无 `preset` 且无 `action`，或 `action` 为 `skill`/`help`/`doc`/`manual`/`describe` → 返回 skill 文档（含默认流程、配置、API 白名单、预设列表、自定义指南）；带 `preset` 且无 `action` 或 `action:"execute"`/`"run"` → 执行；其余见下表。
- 失败不抛异常，统一返回 `{ok:false, category, action, preset?, error:{code,message,...}}`；常见错误码：`PRESET_NOT_FOUND`、`PRESET_INVALID`、`PRESET_CONFLICT`、`PRESET_READ_ONLY`、`PRESET_DISABLED`、`PRESET_TIMEOUT`、`PRESET_BUDGET_EXCEEDED`、`PRESET_SANDBOX_VIOLATION`、`PRESET_UNSUPPORTED`、`PRESET_EXECUTION_FAILED`。

| `action` | 需要的字段 | 行为 |
| --- | --- | --- |
| `skill`（默认无 preset） | `includeDisabled?` | 返回类别 skill 文档与 `markdown` |
| `list` | `includeDisabled?` | 列出本作用域内置（只读）+ 自定义预设（含启用/禁用状态） |
| `get` | `preset`/`name` | 取单个预设条目（manifest、builtin 标志、作用域） |
| `validate` | `manifest`（或 `preset` 对象，或 `preset` ID 校验已存条目） | 校验 manifest/已存条目并返回 `validation.issues`；不写入 |
| `save` | `manifest` 或 `preset` ID + `definition` | 校验并保存自定义预设（新建 version=1，更新 version+1，保留 `createdAt`）；**校验通过即生效**并持久化 SQLite |
| `delete` | `preset`/`name` | 删除自定义预设；内置返回 `PRESET_CONFLICT` |
| `enable` / `disable` | `preset`/`name` | 切换自定义预设启用状态；禁用后仍可见但拒绝执行；内置不可改 |
| `export` | `preset`/`name` | 导出 `{format:"mc-agent-preset", formatVersion:1, preset}` 文档 |
| `import` | `document`（或 `manifest`/`exportDocument`/对象 `preset`），`asName?`、`overwrite?` | 导入导出文档或裸 manifest；重名内置或已存自定义需 `asName`/`overwrite:true`；内置 ID 永不可覆盖 |
| `execute` | `preset` + 可选 `args`/`params`/`config` | 在类别执行环境中运行；返回 `execution`、`result`/`steps`/`logs`/`error` |

**只读策略**：`chat` 与 `plugin` audience 调用领域入口时 `readOnly:true`，`execute`/`save`/`delete`/`enable`/`disable`/`import` 返回 `PRESET_READ_ONLY`；`skill`/`list`/`get`/`validate`/`export` 可用。`worker`/`admin` 可写。

---

### 掉落物拾取的水域安全边界

`mc_dig` 的默认自动拾取和 `mc_get({from:"drops"})` 只主动接近可安全到达的干地掉落物。跳过水中/岩浆中掉落物；寻路必须使用已确认干燥的脚部、头部及支撑方块，路径中重新检查，水接触或危险状态时停止。普通干地拾取仍以背包实际净增验证。 对刚挖的圆石，只有在挖前正交同层相邻格分别观测到原版水和岩浆时，自动拾取不主动接近这一可能重新生成的生产格；仍记录静止期间实际库存净增，不论是否拾到都会标记 `approachSkipped:"PICKUP_REGENERATING_DIG_TARGET"`。首次未确认且实际近身仍有原版圆石掉落物时，仅在安全干地且预算允许的情况下可短暂补观察一次库存（额外等待约 1–1.25 秒，可选观察窗口至多 2 秒，不主动移动）；`additionalInventoryObservation` 标记额外库存观测。精确按原版圆石净增及可核验的连接、重生身份确认数量，未拾到、证据不完整或站位不稳不会将收集标为成功。若相邻观测未知或不完整而缺少任一流体正证，仍按原逻辑，不保证此项特殊保护；显式拾取和其他挖掘行为不变。挖掘成功不等于掉落物已收集，检查 `collectedDrops` / `remainingDrops` / `skippedDrops`，例如原因 `IN_WATER`。有明确水中活动目的时，仍可通过显式 `mc_move` 或 `mc_goto({allowWater:true,...})` 和 `mc_dig({allowDrop:true,...})` 操作；拾取不会自行追入水中。

### 生存：水中脱困

`mc_survival({preset:"mc_survival_escape_to_shore",args:{radius:8,timeoutMs:15000}})` 是显式调用的内置脱困流程，采用独立内置名称，不改写已有自定义预设，也不改变常驻 reflex/idle 的触发条件。优先以短上浮动作恢复呼吸；只有完整观测到头顶水/空气时才上浮，遇到遮挡或未知地形停止。恢复呼吸后在有限的附近方块盒中寻找干燥、足够净空的落脚点，检查区域进入权限，交给现有安全寻路（允许水路，不允许挖放）。仅当实时状态确认完全离水且站稳时，`result.escaped=true`；仍在水中但能呼吸时 `breathing=true` 只是部分恢复，不代表脱险。缺失实时水状态或方块覆盖、冰下封闭、深水无可达岸等情况会明确报告失败或能力不可用，不盲目朝某方向长冲刺。支持现有生存任务的取消与预算约束，调用者仍需查看实际输出。

---

## 5. 预设：双形态与生效规则

- **内置预设**：随仓库源码版本化（`src/modules/automation/builtin-presets.ts`），只读、不写数据库。当前内置：`mc_fishing_default`（默认钓鱼流程：status → 装备鱼竿 → 找水域 → 3 次 cast/wait/reel）、`mc_fishing_patience`（更长等待/更耐心的变体）。类别 `fishing` 的配置含 `rod`、`waterSearchRadius`、`autoEquipRod`。
- **自定义预设**：ID 形如 `mc_<category>_<suffix>`（例如 `mc_fishing_1`），带 `category`、`description`、`paramsSchema`、`configDefaults`、`implementation`、`requirements`、`source`（`ai`/`owner`）与归属/版本/启用状态。按 `SessionIdentity` 派生的作用域持久化到 SQLite，不能占用内置 ID。
- **声明式实现**：`{ kind:"declarative", steps:[...] }`。普通步骤 `{id, tool, args?, when?, repeat?, delayMs?, onError?}`；组步骤 `{kind:"group", id, steps:[...], when?, repeat?, delayMs?, onError?}`（整组重复）。参数模板：`$params.x`、`$config.x`、`$prev`、`$prev.path`、`$steps.<id>.path`、数组数字下标、`$$` 转义；`when` 支持布尔/模板表达式（如 `"$config.autoEquipRod"`、`"!$prev.ok"`）；默认失败即停，`onError:"continue"` 继续，取消/预算耗尽始终终止；每次尝试记入 `steps`。上限 `maxSteps:128`、`repeat≤100`、`delayMs≤600000`。
- **沙箱脚本实现**：`{ kind:"sandbox", language:"javascript", apiVersion:1, source:"async function (mc, params, ctx, config) { ... }", timeoutMs?, maxSteps? }`。只能调用类别 skill 文档 API 白名单中的 `mc.<tool>(...)`/`mc.call("mc_x", ...)` 与 `mc.log`；无 `require`/`import`/`process`/`fs`/网络/定时器；超时、步数与取消受限（失败码 `PRESET_TIMEOUT`/`PRESET_BUDGET_EXCEEDED`/`PRESET_SANDBOX_VIOLATION`）。执行依赖会话工具运行时的 `deferredInvoker` 与沙箱端口，由组合根注入。
- **生效与持久化**：`validate` 只校验不改状态；`save`/`import` 在完整校验通过后写入即启用；更新版本号递增；禁用不删除；删除/导出的作用域与读取一致。内置预设永不落库、不可覆盖/禁用/删除。预设可经 HTTP `/api/presets`、`/api/presets/:category/:name` 与领域入口两条路径访问。
- **未完成/注意**：预设执行质量取决于所调用基础/进阶工具的后端适配器是否接通（如 `mc_get`/`mc_craft` 的缺口会影响 `mc_fishing` 的取物收集步骤）；skill 文档中的 API 表是白名单与调用示例，不代表每个工具当前都已连接真实后端。

---

## 6. 工具 profile（由定义元数据生成）

生成逻辑在 [src/tools/definitions/profiles.ts](../src/tools/definitions/profiles.ts) 与 [src/runtime/tools/profiles.ts](../src/runtime/tools/profiles.ts)；`getToolProfile(audience, definitions)` 按 `audiences` + `AUDIENCE_HARD_BLOCK` 导出，领域入口对 `chat/worker/plugin/admin` 可见但由处理器施加只读限制。

| audience | 默认 profile（近似） | 说明 |
| --- | --- | --- |
| `chat` | `mc_status`、`mc_observe`、`mc_chat`、`mc_wait`、`mc_connect`、`mc_disconnect` + 领域入口（只读） | 只读/沟通与显式连接生命周期；DSH 插件默认只预载前 4 个，`mc_connect`/`mc_disconnect` 仅在主人明确要求时按需加载 |
| `worker` | 基础 15 去掉 `mc_chat`/`mc_connect`/`mc_disconnect`（12）+ 进阶 6 + 领域入口（共 18 静态 + 领域） | 逻辑上允许全部基础+进阶，但 profile 硬阻断聊天与生命周期；Worker 实际加载与 DSH 预载见插件 README |
| `plugin` | `mc_status`、`mc_observe`、`mc_screen`、`mc_wait` + 领域入口（只读） | 插件页/只读检查 |
| `admin` | 全部 21 + 领域入口 | 完整调试与管理 |

> `mc_connect`/`mc_disconnect` 对 `chat` 与 `admin` 可见（对 `worker`/`plugin` 硬阻断），DSH 插件默认仅预载 `mc_status`/`mc_observe`/`mc_chat`/`mc_wait`，仅在主人明确要求连接或退出时按需加载连接生命周期工具。

---

## 7. 当前限制与运行状态

1. `mc_get`：在未注入 `getExecutor` 时返回 `GET_PORT_UNAVAILABLE` 或 `CAPABILITY_UNAVAILABLE`；有 raw backend 时由 `acquisition-runtime-adapter` 默认装配。
2. `mc_search`：持久容器索引（Atlas/SQLite）已可用；在未接通 live 容器读取器（`ContainerSnapshotReader`/`liveScanner`）时仅检索索引。
3. `mc_craft`/`mc_smelt`：有 raw backend 时由 `acquisition-runtime-adapter` 接入，部分可选端口（如工作站放置、`collectDrops`）未接通时返回 `CAPABILITY_UNAVAILABLE`。
4. `mc_goto`/`mc_follow` 依赖会话 `NavigationService`（由 `SessionBackendAdapter` 创建）；具体能力以 `mc_status.capabilities` 为准。
5. 被动感知与地图：协议轮询桥（`runtime/backends/protocol-perception-bridge.ts`）把自身状态、局部方块样本与邻近敌对实体喂入 `WorldModel`（`reflex` 默认挂载并订阅协议威胁），`atlas_cells` terrain 投影已接入 `MapService`；无真实会话或适配器 mod 时地图与热点可能为空。

### 本地记忆检索与路线摘要

未配置或无法使用 embedding 时，`mc_memory({action:"search"})` 的本地 BM25 排序结合独立文字覆盖度：中文按实际词语分段、多字词/短语匹配，单字仅作为较弱辅助线索；英文及标识符按词边界匹配。弱匹配不因排名第一就获得高分。`lexicalCoverage` / `matchedTerms` 表示实际匹配的查询词语加权比例（多字词为主，单字为弱证据）与词语，`score` 是排序分而非语义置信概率；跨语种无实际匹配时可能没有结果。

世界记录的 `key`、`category`、`updatedAt` 独立返回。`summaryTruncated:true` 表示预览省略了内容，应用原 `key` 执行 `mc_memory({action:"recall",key:"..."})` 获取完整记录，不能把截断后的坐标当完整路线。可将可信的中英文关键词、规范游戏实体 ID、地名或实际同义名称写入记录的 note 或 value.name/value.aliases；不会自动翻译旧记忆或修改原文。
