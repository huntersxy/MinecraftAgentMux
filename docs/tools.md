# MCP 工具参考

无头客户端可请求 `GET /api/tools/mc_mine?compact=1`，只取参数名、类型、枚举和必填项。完整 JSON Schema 通过 `GET /api/tools/mc_mine` 或 `GET /api/tools?name=mine` 读取。无查询参数的 `GET /api/tools` 仍返回工具运行统计。

机器配方保留 `processing:true` 和 `station` 供检索，不能当作普通合成网格执行。`PROCESSING_REQUIRED` 表示需要查询该模组的加工流程。配方标签有多个合法材料时，规划器会回退不可行的材料选择。

[返回首页](../README.md) · [配置与排错](configuration.md) · [导航与矿井](navigation.md) · [四层代理架构](agent-architecture.md)

旧版工具名和参数 Schema 按领域归档在 [src/legacy/tools/](../src/legacy/tools/)，由[注册表](../src/legacy/tools/registry.js)汇总；新版工具层的声明式契约见 [tool-layer-redesign.md](tool-layer-redesign.md)。运行时可通过 MCP `tools/list` 查看当前 `MC_AGENT_TOOLSETS` 生效的完整列表。下表中 `?` 表示可选参数。

MCP、CLI（`node src/legacy/index.js tool <name> '<json>'`）与本地 HTTP（`POST /api/tool`）共用同一套工具名与参数（CLI 和 HTTP 也接受省略 `mc_` 前缀的短名）。HTTP 将结果放在 `result`，MCP 返回 `structuredContent`，CLI 直接输出 JSON。连接后请通过 `mc_status.capabilities` 确认当前后端支持的能力。

### 参数校验与兼容性

- MCP 由 SDK 校验。CLI 和 HTTP 在执行内置工具前检查已声明字段的类型、范围和必填项，保留额外字段供后端扩展使用。`/api/probe`、`/api/connect`、`/api/disconnect` 也使用对应工具的校验规则。
- 例如 `{"tool":"mc_goto","args":{"waitMs":-1}}` 会返回 HTTP 400，`error.code` 为 `INVALID_ARGS`，`error.details.issues[0].path` 为 `["waitMs"]`。需要后台执行请传数字 `0`。CLI 会输出同样的字段错误并以非零状态退出。
- CLI 和 HTTP 保留 `get_state`、`raw` 等别名。省略 `action` 时，`waypoint`、`container`、`inventory`、`smelt`、`queue`、`events` 仍分别默认执行 `list`、`scan`、`summary`、`plan`、`status`、`poll`。这些工具通过 MCP 调用时仍需明确传入 `action`。
- `MC_AGENT_TOOLSETS=readonly` 与 `all,readonly` 都只注册标有 `readOnlyHint` 的 MCP 工具。`build,readonly` 则从建造工具集中筛选。这个配置只影响 MCP 工具列表，HTTP 和 CLI 仍可调用完整工具集。

---

## 快速上手流程

日常推荐使用 `MC_AGENT_TOOLSETS=assistant`，多数场景只需 `mc_assist`：

| 入口 | 示例参数 | 作用 |
| --- | --- | --- |
| `mc_assist` | `{"command":"observe","args":{"radius":4}}` | 单次返回规划用场景观测 |
| `mc_assist` | `{"command":"collect","args":{"item":"furnace","count":1}}` | 递归规划并执行资源获取 |
| `mc_assist` | `{"command":"task","args":{"action":"start","goal":"obtain 1 iron_pickaxe"}}` | 创建可恢复目标并监督后台队列 |

标准连接与观测顺序：

1. `mc_status {}` — 检查是否已在线；若已 `connected && inWorld`，无需重连。
2. `mc_probe {"hostPort":"127.0.0.1:25565"}` — 可选，查看路由决策 `decision.mode` 与依据。
3. `mc_connect {"hostPort":"127.0.0.1:25565","username":"AgentBot"}` — 连接或幂等复用会话（`reused: true`）；传 `reconnect: true` 强制重连。
4. `mc_state {}` / `mc_observe {"blockRadius":12,"chatLimit":5}` — 确认进入世界并观测周边。
5. 仅在明确要求退出游戏时调用 `mc_disconnect {}`（**回合或任务结束不要断开**）。

---

## 1. 会话与路由管理（6 个）

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_status` | 无 | 查询当前会话、能力矩阵（`capabilities`）、适配器、缓存、模组注册表摘要及 HeadlessMC/客户端桥状态 |
| `mc_probe` | `hostPort` 或 `host`+`port?`, `mode?`, `username?`, `version?`, `auth?`, `loginProbe?`, `useCache?`, `forceProbe?`, `pingTimeoutMs?`, `probeTimeoutMs?` | 探测目标服务器与推荐路由模式；默认短暂登录探测，传 `loginProbe: false` 仅做 Server List Ping |
| `mc_connect` | 同 `mc_probe`，另有 `reconnect?`, `timeoutMs?`, `spawnWaitMs?`, `keepAliveTimeoutMs?`, `clientMods?` | 按自动路由或指定模式连接服务器；同服同账号同模式在线时幂等复用；`keepAliveTimeoutMs` 默认自动适配服务端心跳间隔（`0` 禁用客户端超时但仍回应心跳） |
| `mc_disconnect` | `keepClient?` | 断开当前连接；`headlessmc` 模式下传 `keepClient: true` 退出世界但保留客户端进程 |
| `mc_adapters` | 无 | 列出支持的连接模式与已注册协议适配器 |
| `mc_cache` | `action: "list" \| "clear"` 或 `clear?` | 查看或清空按服务器持久化保存的路由缓存 |

---

## 2. 感知与底层控制（15 个）

> **角度与时间约定**：朝向沿用游戏坐标系，`yaw = 0°` 朝南、`90°` 朝西，`pitch > 0` 向下看；直接传 `x, y, z` 时无需换算。移动与等待按每刻 50 ms 换算，同时指定 `ms` 与 `ticks` 时优先毫秒。

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_state` | 无 | 返回位置、方块坐标、朝向、生命、饱食度、氧气、经验、游戏模式、时间、天气、手持物品、快捷栏与在线玩家 |
| `mc_observe` | `radius?`/`blockRadius?`, `entityRadius?`, `includeBlocks?`, `includeEntities?`, `includeInventory?`, `chatLimit?`, `includeRender?` | 综合返回状态、周边方块、实体、背包与近期聊天；无客户端桥时 HeadlessMC 回退为界面渲染文本 |
| `mc_screen` | 无 | 返回当前打开容器/界面的槽位、标题与手持物；真实客户端附带原生 GUI `elements[]` |
| `mc_screenshot` | `save?`, `name?` | 尝试截取客户端画面（仅 `headlessmc` 尝试；协议端或无头环境返回结构化提示） |
| `mc_chat` | `message?`, `messageBase64?`, `force?` | 发送聊天或 `/命令`；内置乱码问号拦截，支持 Base64 无损传输中文 |
| `mc_move` | `forward?`, `strafe?`, `jump?`, `sprint?`, `sneak?`, `ticks?`/`durationMs?`, `yaw?`, `pitch?` | 短时底层键盘式移动 |
| `mc_look` | `yaw`, `pitch` 或 `x`, `y`, `z` | 转向指定角度或坐标（协议端与带桥客户端均支持） |
| `mc_interact` | `action`, `x,y,z?`, `face?`, `entityId?`, `slot?`, `item?` | 底层世界交互：`use_item` / `use_block` / `dig_block` / `break_block` / `place_block` / `attack_entity` / `switch_hotbar` / `equip` / `respawn` / `drop_item` |
| `mc_click` | `slot`, `button?`, `mode?`（或客户端 `elementId`） | 统一容器/背包槽位点击（`left` / `right` / `shift` / `quick_move` / `swap` / `throw`），客户端也可按 `elementId` 点原生 GUI |
| `mc_wait` | `ms?` 或 `ticks?` | 等待指定时长并返回最新状态（等待聊天/事件请用 `mc_events` 或陪伴总线） |
| `mc_logs` | `lines?`, `filter?` | 读取近期聊天记录与后端/客户端日志 |
| `mc_set_text` | 见 Schema | 真实客户端专属：向原生 GUI 输入框写入文本 |
| `mc_press_key` | 见 Schema | 真实客户端专属：发送原生客户端按键 |
| `mc_game_command` | 见 Schema | 真实客户端专属：执行 HeadlessMC/客户端级命令 |
| `mc_backend_raw` | 见 Schema | 底层后端原生调用透传（调试与高级扩展用） |

---

## 3. 统一导航、挖掘与路标（8 个）

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_goto` | `x,y?,z` / `y` (`goal:"y"`) / `block` / `waypoint` / `target`/`type` / `goal:"invert"`, `range?`, `allowBreak?`, `allowPlace?`, `progressive?`, `waitMs?` | 两端共用 A* 规划、分段移动和危险检查。可按配置清障或使用背包内方块补路，无可行路径返回 `NO_PATH` |
| `mc_mine` | `block`/`blocks`, `count?`, `countMode?`（默认 `delta`）, `x,y,z?`, `from`/`to?`, `radius?`, `resumeTaskId?`, `legitMine?`, `useHelpers?`, `allowBreak?`, `allowPlace?`, `collect?`, `routeShape?`, `routeWidth?`, `waitMs?` | 按注册表选工具、检查流体和建筑保护、尝试收集掉落。结果区分 `mined`/`collected`/`uncollectedDrops` 与 `route` 摘要；地下矿点自动修建校验过的可复走矿井，绝不隐式垂直下挖；超时可凭 `resumeTaskId` 续挖 |
| `mc_follow` | `target` 或 `type`, `stopDistance?`, `once?`, `waitMs?` | 持续跟随玩家或实体 |
| `mc_stop` | `taskId?`, `reason?` | 省略 `taskId` 会停止整个任务链、活动脚本、队列和主动闲置，传入时只取消该导航。已结束的导航任务 ID 不会取消新的导航任务。路线施工按完整台阶保存进度 |
| `mc_path` | `taskId?`, `probe?` | 查询活动任务进度、路径预览、路线施工级数与最近任务历史 |
| `mc_nav_config` | `allowBreak?`, `allowPlace?`, `allow1by1towers?`, `allowParkour?`, `allowSprint?`, `canOpenDoors?`, `maxFallHeight?`, `protectBuilds?`, `avoidHazards?`, `avoidHostileMobs?`, `legitMine?`, `autoTool?`, `dangerHealth?`, `routeShape?`, `routeWidth?`, `routeHeadroom?`, `routeSearchRadius?`, `protectRoutes?` | 读取或热更新统一 A* 配置。跑酷、自动开门和垂直垫高开关仅为兼容旧配置保留 |
| `mc_nav_action` | `action`: `surface` / `explore` / `tunnel` / `staircase_mine` / `route_plan` / `route_build` / `route_resume` / `route_list` / `route_forget` / `farm` / `flee` / `clear_area` / `pause` / `resume`，以及 `allowBreak?`, `allowPlace?`, `replant?`, `shape?`, `width?`, `headroom?`, `direction?`, `depth?`, `toY?`, `routeId?` | 高级导航与结构化矿井管理。`route_plan` 只读返回方案与拒绝原因，`route_build`/`staircase_mine` 施工可复走斜坡或螺旋楼梯，`route_resume`/`route_list`/`route_forget` 管理持久化路线记忆 |
| `mc_waypoint` | `action`: `set_home` / `home` / `save` / `list` / `get` / `delete` / `goto`, `name?`, `x,y,z?` | 持久化路标管理；绑定服务器 world identity，跨存档拒绝误用旧路点，导航前校验站立空间与地面支撑 |

---

## 4. 高阶生存、建造与记忆技能（10 个）

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_assist` | `command`: `system` / `observe` / `navigate` / `collect` / `craft` / `storage` / `inventory` / `build` / `interact` / `survive` / `task` / `memory` / `chat` / `screen` / `companion` / `stop`, `args?` | 高层意图总入口，统一分发 16 类领域能力，减少模型工具记忆负担 |
| `mc_obtain` | `item`, `count?`, `mode?`（`plan` \| `execute`）, `waitMs?`（执行默认 `0`） | 全科技树递归规划与后台执行，自动跳过背包/箱子/周边已有环节 |
| `mc_craft` | `item`, `count?`（增量，上限 2304）, `mode?`（`plan` \| `execute`）, `strategy?`（`auto`/`take_ready`/`craft_direct`/`withdraw_and_craft`/`smelt`/`cancel`）, `inspectChests?` | 分阶段智能合成：查背包、查箱子记忆、推导子配方与替代材料、按距离尝试多工作台，返回可选策略与准确增量计数 |
| `mc_smelt` | `action`: `plan` / `start` / `status` / `collect`, `item?`, `input?`, `fuel?`, `count?`, `fuelCount?`, `allowPlaceFurnace?`, `x,y,z?` | 熔炉规划、多炉分量装填开烧、查进度与收成品（默认不自动放新炉） |
| `mc_recipes` | `item` | 查询当前后端与模组注册表中的合成与烧炼配方 |
| `mc_container` | `action`: `scan` / `inspect` / `search` / `withdraw` / `deposit`, `item?`, `items?`, `allExcept?`, `x,y,z?`, `radius?` | 扫描与盘点箱子/木桶/潜影盒写入持久化 `ChestMemory`，支持跨箱检索与批量存取 |
| `mc_inventory` | `action`: `summary` / `equip` / `eat` / `drop` / `collect`, `item?`（支持 `best_armor`/`best_pickaxe`/`best_sword`/`shield`/`food`）, `count?`, `all?` | 背包总览、智能最优装备、自动进食、按精确数量丢弃与拾取附近掉落物 |
| `mc_world` | `action`: `describe_scene` / `find_blocks` / `blocks_at` / `raycast` / `region_scan` / `inspect_entrance` / `render_structure` / `enter_pen` / `modded_registry` / `find_entities` / `sleep` / `use_block` / `place_block` / `combat_engage` | 场景观测、方块/实体检索、射线检测、区域扫描、结构渲染、穿门核验、模组注册表查询、睡觉、带朝向校验的放置与低血保护战斗 |
| `mc_build` | `action`: `help` / `presets` / `plan` / `verify` / `prepare_site` / `execute` / `repair`, `preset?`, `origin?`, `blueprint?`/`blocks?`, `strictValidation?`, `allowUnsuitableMaterials?`, `requireMaterials?`, `requireTools?`, `checkSupport?`, `maxBlocks?`, `replaceMismatched?`, `protectionMargin?` | 参数化建筑预设（`starter_shelter`/`animal_pen`/`crop_farm`/`workstation_hub`/`bridge`/`staircase_entrance`）与蓝图建造：`help` 返回支持动作、参数、示例与预设摘要；墙/地板/屋顶/桥面等结构角色默认拒绝泥土、沙、砾石、树叶、雪、冰等松散或易碎材料（需显式 `allowUnsuitableMaterials:true` 才允许）；开工前按剩余蓝图全量核对材料与所需工具，缺口清单原样返回且不动工；已校验方块续建不重复计数，进度分母始终为完整蓝图；只有所有蓝图格逐项校验通过才返回 `status:"complete"`、`ok:true` 并登记建筑保护区，否则 `status:"incomplete"` 并给出按 `wall`/`roof`/`floor`/`door` 等角色分组的 `gaps` 与剩余数量。门按上下两半成对建模/计数，`bed`/`torch` 可用 `false`/`null`/`"air"` 关闭，带门预设不允许通过把 `door` 改为 `air` 绕过材料缺口 |
| `mc_memory` | `action`: `search` / `rag_search` / `context_pack` / `stats` / `reindex` + `remember` / `recall` / `forget` / `snapshot` / `stations` / `structures` / `is_protected` + `incidents` / `deaths` / `recent` / `candidates` / `risks` / `risk_at` + `remember_experience` / `search_experiences` / `experiences` / `forget_experience` / `experience_stats`，配合 `domains?`、`query?`、`position?`、`task?`、`summary?`、`lessons?`、`tags?`、`tools?`、`outcome?`、`id?` | **统一 RAG 记忆中枢（`MemoryHub`）**：融合世界记忆、任务经验、受伤死亡危险与箱子记忆四大库，底层由共享混合 RAG 引擎（BM25 + 中英双语分词 + 可选远程向量 Embedding + RRF + 空间/时效加权）驱动，支持单次 `search` / `context_pack` 跨库召回并输出可直接注入的 `contextBlock` |

### 模组清单、教程和辅助采集

先用 `mc_memory` 查询当前服务器的模组信息。`mc_world` 的 `modded_registry` 加 `kind:"mods"` 也会返回这份清单。以下为独立的 HTTP 工具请求。

```json
{"tool":"mc_memory","args":{"action":"mods","limit":30,"offset":0}}
```

`mods` 列出探测结果，`reports` 是玩家或手动补充的记录，`helpers` 是与采集相关的提示。`complete:true` 表示服务端完成了加载器枚举。来源 `loader` 表示模组实际加载，`namespace` 仅代表注册内容的命名空间，`ping` 可能只是部分信息。安装情况不能证明当前开关、绑定或权限。`mc_status.serverMods` 和 `mc_companion brief` 会给出简要信息。

**读教程。** 例如想知道 AE2 充能器没有电网时怎么用，可以这样查。

```json
{"tool":"mc_world","args":{"action":"mod_guide","mod":"ae2","query":"充能器 手摇供电"}}
```

`source:"book"` 是模组随附书页，`source:"reference"` 是有出处的攻略摘要。继续阅读时，传入上一次的 `page`（结果中的 `path` 或 `url`）和 `offset`（结果中的 `nextOffset`）。`online:true` 会尝试读取最相关的预设 HTTPS 参考文章，正文在 `onlineText` 中。未匹配、超时或离线时保留本地结果。`versionMismatch` 标记跨版本参考。精简工具集可使用 `mc_assist` 的 `observe` 命令，在 `args` 中传入同样的参数。

**记录服务器规则。** 游戏聊天和玩家指令中的明确陈述会被提取为服务器级提示，提问和猜测会被过滤。普通玩家说法仅供参考。无法自动识别的模组，也可以明确记录名称和用法。下例仅适用于已经核实需要潜行的服务器。

```json
{"tool":"mc_memory","args":{"action":"remember_mod","mod":"本服的伐木助手","capability":"tree_felling","trigger":"sneak","enabled":true}}
```

- `capability` 可省略，已接入的批量采集能力为 `tree_felling` 和 `vein_mining`。`trigger` 支持 `unknown`、`automatic`、`sneak`、`standing`、`key`。可用 `note` 记录补充信息。`enabled:false` 表示停用。`forget_mod` 需要提供 `mod`，只清除当前服务器的提示。
- 手动记录、配置的主人、指令、普通玩家按此顺序优先。自动潜行仅使用主人或手动确认的规则。专用客户端热键只提示，不会直接执行聊天或网页中的按键、命令和脚本。
- `mc_mine` 对批量按名称采集进行检查。只有工具合适、同类连通方块已知且数量不超过剩余需求时才尝试主动触发。单点、区域、精确开采和施工禁用辅助触发。`useHelpers:false` 关闭本次 AI 辅助，服务器自身的自动连锁仍可能生效。
- 返回的 `result.helper` 给出来源、触发方式、是否主动潜行及实际观察到的额外破块数。连续两次未观察到额外破块会在本次任务中回退。`collected` 单独报告背包净增量。请以服务端实际配方、现场方块和背包结果为准。

### 记忆的查询与删除

`mc_assist` 的 memory 命令和 `mc_memory` 共用 MemoryHub。`search`、`rag_search` 和 `context_pack` 默认只检索当前服务器、存档及维度。`search_experiences` 仅返回可复用经验。`experiences` 的 `history` 从独立经历库关联返回最近最多 20 条仍保留的记录。

**查看机器人为什么换了策略。** 以下是 3 个独立的 `POST /api/tool` 请求。最后一个请求只做规划。

```json
{"tool":"mc_memory","args":{"action":"episodes","tool":"craft","target":"stick","limit":10}}
```

```json
{"tool":"mc_memory","args":{"action":"strategy_stats","tool":"craft","target":"stick"}}
```

```json
{"tool":"mc_craft","args":{"mode":"plan","item":"stick","count":4}}
```

- `episodes` 按时间倒序列出单次经历。可通过 `taskId` 追踪导航任务、队列或目标，也可按 `experienceId`、`tool`、`target`、`strategy`、`outcome` 筛选。`scored` 表示实际执行是否参与评分。
- `strategy_stats` 返回各策略的尝试数、成功数、失败数、部分完成数、累计成功率 `successRate` 和近期排序分数 `score`。可按 `tool`、`target`、`strategy` 筛选。工具名使用短名。
- 自动方案的 `strategyDecision` 记录原先选择 `baseline`、最终选择 `selected`、是否改变 `changed` 和候选依据 `evidence`。矿道方案中可在 `route.strategyDecision` 查看。具体规则见[代理架构](agent-architecture.md)。

| 操作 | 需要的参数 | 影响范围 |
| --- | --- | --- |
| forget | 非空 key | 当前范围内的一条世界事实 |
| forget_experience | 非空 id | 当前范围内的一条经验 |
| clear_world | confirm=true，可选非空 category | 当前范围内的世界记忆，包含建筑保护和路线，谨慎使用 |
| clear_experiences | confirm=true | 当前范围内的经验与策略分数，保留独立经历，不会根据旧经历自动恢复分数 |
| clear_episodes | confirm=true | 当前范围内的单次经历，保留经验摘要、累计次数和策略分数 |

删除单条经验会移除该摘要及其分数，已保存的独立经历仍可在经历库查询。省略删除目标不会清空数据。批量清理不接受 allScopes=true。跨范围读取必须显式使用 allScopes=true，空间距离只对当前范围计算。reindex 默认只处理当前范围，过期世界事实和失效危险点不再参与检索。


---

## 5. 异步编排、陪伴总线、事件、闲置与可编程接口（7 个）

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_companion` | `action`: `status` / `brief` / `enable` / `disable` / `configure` / `send_directive` / `directives` / `ack_directive` / `report` / `reports` / `dispatch` / `update` / `wakeups` / `ack` / `subscribe` / `unsubscribe` / `subscriptions` / `guide`, `audience?`, `text?`, `mode?`, `urgency?`, `owner?`, `posture?`, `inactivityWakeupMs?`, `operation?`, `announce?` | 非阻塞双层（Chat + Worker）陪伴编排与消息总线：游戏内聊天直达 `chat`，`send_directive` 非破坏性写入指令邮箱并随路附带 `_pendingDirectives`，Worker 自主决定软改或强停并用 `report` 回报；管理模型可控闲置生命周期 |
| `mc_queue` | `action`: `enqueue` / `append` / `prepend` / `insert` / `replace_pending` / `status` / `pause` / `resume` / `cancel` / `clear` / `wait`, `steps`, `waitMs?` | 可热编辑后台动作队列：运行中可修改后续步骤而不打断当前步，支持 `parallel[]` 与 `lookahead[]` 边跑边规划 |
| `mc_sequence` | `steps[]`, `background?`, `waitMs?`, `dryRun?`, `dangerHealth?` | 多步流水线，支持 `$prev.*` / `$steps.<id>.*` 插值、条件分支 `when`、并行与低血自动熔断 |
| `mc_events` | `action`: `poll` / `wait` / `subscribe_webhook` / `unsubscribe_webhook` / `list_webhooks`, `sinceId?`, `types?`, `filter?` | 底层实时事件总线（聊天/死亡/残血/队列状态），支持轮询、SSE 与 Webhook（陪伴场景请优先使用 `mc_companion`） |
| `mc_idle` | `enabled?`, `action`: `set_plan`/`save_plan`/`list_plans`/`load_plan`/`delete_plan`/`plan_context`/`behaviors`/`reflexes`/`enable`/`disable`/`toggle`/`pause`/`resume`/`stop`/`status`/`presets`/`set_home`, `plan?`, `persist?`, `planName?`, `reflexes?`, `preset?`, `homeWaypoint?`, `preferSurface?`, `idleDelayMs?`, `radius?`, `activities?`, `gatherBlocks?` | 双层闲置自主引擎：Layer A 常驻保命反射（进食/重生/危险撤离/遇袭自卫，关闲置仍生效，可经 `action="reflexes"` 独立配置）；Layer B 执行 Worker 动态设计的 `IdlePlan`（`plan_context` 查当前进度与已保存方案、`set_plan` 提交按权重/冷却组合的行为积木如 `gather_nearby`/`tend_farm`/`collect_furnace`/`inspect_chest`/`explore`/`auto_sleep`/`script`/`custom_tool`），支持 AI 临时编写沙盒 JS 行为并设 `persist: true` / `saveAs` 持久化落盘至 `custom-tools.json` 与 `idle-plans.json`，跨重启复用；达标/背包满时触发 `idle_replan_needed` 回调 Worker 重设计 |
| [`mc_lua`](lua.md) | `action`, `name?`, `code?`, `params?`, `query?` | 本机 NeoForge 兼容模组的 Lua 查询脚本。支持 discover、check、run、load、list、get、unload、stop、search、history、verify、rollback、forget |
| `mc_script` | `code`, `params?`, `timeoutMs?`, `maxCalls?` | 沙盒化异步 JS 环境，通过统一 `mc.*` SDK（及 `mc.runCustom`）编写任意自定义逻辑，支持 `mc_stop` 中止 |
| `mc_custom_tool` | `action`: `list` / `get` / `register` / `update` / `enable` / `disable` / `delete` / `validate` / `run` / `export` / `import`, `name`, `kind`, `code`/`steps`, `paramsSchema`, `defaultArgs`, `params` | 持久化自定义工具全生命周期管理，可通过 `custom:<name>` 在 HTTP/WebUI/脚本中复用 |

---

## WebUI 与 3D 体素视图数据说明

`GET /api/world/view?radius=9` 返回压缩体素数组 `[x, y, z, paletteIndex]`、`palette`、实体、活动路径、路标与记忆危险点；`voxelStates` 返回表面可见方块的相对坐标、名称、`stateId` 与可读属性，用于空间与朝向审计。

### 长途勘察与精确落脚

`mc_nav_action` 使用 `action:"explore"` 并传入 `blocks` 时，先搜索当前角色已接收的区块，未发现目标才分段步行。每段沿途复查，看到任一目标就停，不挖掘、不垫方块，规划下坡时每步最多降低一格。普通 `mc_goto` 也可通过 `reversible:true` 启用该高度限制。无 `blocks` 时保留原有的定向移动。

```json
{"action":"explore","direction":"south","distance":96,"blocks":["ae2:mysterious_cube","ae2:sky_stone_block"],"radius":160,"waitMs":0}
```

- `found` 列出命中坐标。命中只说明看到了目标，不保证可达或工具满足采集要求。
- `scans` 记录探测位置、实际半径及可用的区块覆盖数据。Mineflayer 的 `mc_world find_blocks` 半径最大 160 格，HeadlessMC 仍限制 64 格。`coverage.complete=false` 时只能判断已加载区域。不会要求服务器生成额外区块。
- `direction` 支持 16 方位（与 `mc.player.compass()` 返回值一致，如 `northwest`、`north-northwest`），也可直接传 `yaw` 角度；`allowNight:true` 可在夜间继续勘察。省略 `direction`/`yaw` 时默认依据 `WorldMemory` 已勘察的 32×32 网格自动选择未探索方向（`avoidVisited:true`），并返回 `heading`、`mode`（`foot`/`boat`）与 `suggestedNextDirections`。乘船状态下执行 `explore` 会自动走水上/冰面划船巡航扫描。
- 遇到夜间、低食物、危险或无法安全前进时停下。根据 `reason` 决定扎营或换方向；返回 `NOT_FOUND` 只表示本段未发现。
- 向窄门或工作台移动可用 `mc_goto` 参数 `goal:"block", center:true, allowBreak:false, allowPlace:false`。到达后将水平两轴与方格中心的偏差分别限制在 0.15 格内，无法确认则给出 `CENTER_NOT_REACHED`。

### 载具与乘船渡海

- `mc_interact` 新增通用载具动作：`action:"mount"`（骑乘指定 `entityId`/`type` 或附近最近的船/竹筏/矿车/坐骑）与 `action:"dismount"`（离开当前载具）；`mc_state` 返回 `vehicle` 字段。乘船时水上移动不因水体接触误报 `DANGER_DROWNING`（仍保留低氧、岩浆与低血量保护）。
- `mc_world` 新增 `action:"boat_deploy"`（背包无船且 `autoCraft !== false` 时按现有木料自动合成对应木船/竹筏，寻找附近开阔水面或冰面放船并自动上船）与 `action:"boat_recover"`（靠岸下船、收回船实体并核对背包船数量增加）。
