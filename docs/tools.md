# MCP 工具参考

[返回首页](../README.md) · [配置与排错](configuration.md) · [导航示例](navigation.md)

通过客户端的 `tools/list` 查看当前进程注册的工具和输入约束。以下列出主要参数，`?` 表示可选。完整定义在 [src/mcp/tools.js](../src/mcp/tools.js)。

协议端（`mineflayer` / `adapted:<id>`）与真实客户端（`headlessmc` + 内置客户端桥接模组 `mcagent_baritone_bridge`）现已提供**统一的操作接口与返回结构**，AI 无需为不同连接方式编写两套操作逻辑。

## 第一次调用

| 顺序 | 参数 | 检查结果 |
| --- | --- | --- |
| 1. `mc_status` | `{}` | 先检查是否已在线；已在线时可直接继续游玩，无需重连 |
| 2. `mc_probe` | `{"hostPort":"127.0.0.1:25565"}` | 查看 `decision.mode`、`reason` 和 `evidence` |
| 3. `mc_connect` | `{"hostPort":"127.0.0.1:25565","username":"AgentBot"}` | 进服（若已在同一服在线则自动复用连接并返回 `reused: true`，传 `reconnect: true` 才会强行重连） |
| 4. `mc_state` | `{}` | 核对 `inWorld: true`、位置、生命值与手持物品 |
| 5. `mc_observe` | `{"radius":8,"chatLimit":5}` | 统一读取周围方块、实体、背包与聊天 |
| 6. `mc_craft` | `{"item":"golden_apple","count":1,"inspectChests":true}` | 规划获取方案并查看可选操作 |
| （仅结束游玩时）`mc_disconnect` | `{}` | **不要在每轮任务结束后调用**，仅在明确退出服务器时断开 |

## 会话管理

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_status` | 无 | 查会话、能力、适配器、缓存和 HeadlessMC/客户端桥状态 |
| `mc_probe` | `hostPort` 或 `host` + `port?`，`mode?`、`username?`、`version?`、`loginProbe?`、`useCache?` | 探测服务器并给出路由决策 |
| `mc_connect` | 同上，另有 `auth?`、`forceProbe?`、`timeoutMs?`、`clientMods?` | 按路由规则进服，自动连接客户端桥接 API |
| `mc_disconnect` | `keepClient?` | 断开并清理会话 |
| `mc_adapters` | 无 | 列出模式和已注册适配器 |
| `mc_cache` | `clear?` | 查看或清空路由缓存 |

## 统一观察与基础控制（协议端 & 真实客户端一致）

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_state` | 无 | 统一玩家与世界状态（`position`、`blockPosition`、`yawDeg`、`pitchDeg`、`health`、`food`、`oxygen`、`experience`、`game`、`time`、`weather`、`heldItem`、`quickBarSlot`、`players`） |
| `mc_observe` | `radius?`、`entityRadius?`、`includeBlocks?`、`includeEntities?`、`includeInventory?`、`chatLimit?`、`includeRender?` | 统一环境快照：状态 + 附近方块统计与最近坐标 + 附近实体 + 背包 + 聊天（客户端可选附加 `renderedText`） |
| `mc_screen` | 无 | 统一容器与界面状态（`open`、`menuType`、`title`、`containerSlotCount`、`slots[]`、`carried`，客户端附加 GUI `elements[]`） |
| `mc_chat` | `message` | 发送聊天或 `/命令` |
| `mc_move` | `forward?`、`strafe?`、`jump?`、`sprint?`、`sneak?`、`ticks?`/`durationMs?`、`yaw?`、`pitch?` | 短时移动 |
| `mc_look` | `yaw`、`pitch` 或 `x`、`y`、`z` | 转向指定角度或坐标（两种模式均支持） |
| `mc_interact` | `action` 与对应参数 | 统一世界交互：`use_item`、`use_block`、`dig_block`/`break_block`、`place_block`、`attack_entity`、`switch_hotbar`、`equip`、`respawn`、`drop_item` |
| `mc_click` | `slot`、`button?`、`mode?`（或客户端 `elementId`） | 统一容器/背包槽位点击（`left`/`right`/`shift`/`quick_move`/`swap`/`throw`），客户端亦可按 `elementId` 点击原生 GUI |
| `mc_wait` | `ms?` 或 `ticks?` | 等待并返回最新状态 |
| `mc_logs` | `lines?`、`filter?` | 聊天记录与客户端日志 |
| `mc_set_text` / `mc_press_key` / `mc_game_command` / `mc_backend_raw` | 见 schema | 真实客户端专属底层 GUI/HMC 扩展 |

## Baritone 级统一导航

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_goto` | `x`、`y?`、`z` / 仅 `y` (`goal:"y"`) / `block` / `waypoint` / `target`/`type` / `goal:"invert"` | 统一寻路：支持坐标、指定高度、最近方块（如 `crafting_table`）、路点、玩家/实体、反向逃离 |
| `mc_mine` | `block`/`blocks`、`count?`、`countMode?`（默认 `delta`）、`x,y,z`、`from`/`to`、`radius?`、`legitMine?` | 统一挖掘：按种类/单点/区域挖掘，自动选工具、避熔岩、捡掉落 |
| `mc_follow` | `target` 或 `type`、`stopDistance?`、`once?` | 跟随玩家或实体 |
| `mc_nav_config` | `allowBreak?`、`allowPlace?`、`allowParkour?`、`allowSprint?`、`canOpenDoors?`、`maxFallHeight?`、`avoidHazards?`、`avoidHostileMobs?`、`legitMine?`、`autoTool?`、`dangerHealth?` 等 | 读取或热更新 Baritone 风格寻路与避障参数（同步至 Mineflayer Movements 与真实客户端 Baritone `#set`） |
| `mc_nav_action` | `action`: `explore` / `surface` / `tunnel` / `farm` / `flee` / `clear_area` / `pause` / `resume` | Baritone 风格高级自主导航动作 |
| `mc_waypoint` | `action`: `save` / `list` / `get` / `delete` / `goto` | 持久化命名路点（按服务器和维度存储） |
| `mc_path` / `mc_stop` | `taskId?`、`probe?` / `cancelReason?` | 查询任务进度/路径，随时取消导航或运行中的脚本 |

## 智能分步快捷操作（减少思考耗时）

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_craft` | `item`、`count?`、`mode?`（默认 `plan`，可选 `execute`）、`strategy?`（`auto`/`take_ready`/`craft_direct`/`withdraw_and_craft`/`smelt`/`cancel`）、`inspectChests?` | **先规划、再决策、后执行**：自动检查背包、附近箱子（含持久化箱子记忆，可选自动开箱索引）、合成配方（含子配方如金块→金锭、原木→木板→木棍）、熔炉和工作台，返回带建议调用的 `options[]`，AI 可直接选择取现成/拿材料去工作台合成/冶炼/收集缺失材料/取消 |
| `mc_obtain` | `item`、`count?`、`mode?`（默认 `plan`，可选 `execute`）、`waitMs?`（执行默认 `0` 非阻塞） | **递归全科技树一键获取**（如 `furnace` 自动拆解：砍树→木板→工作台→木棍→木镐→挖圆石→合熔炉，并自动跳过背包/箱子/附近已有的步骤），执行时直接入后台队列立即返回 `jobId` |
| `mc_container` | `action`: `scan` / `inspect` / `search` / `withdraw` / `deposit` | 附近箱子/木桶/潜影盒扫描、自动走近开箱索引（写入箱子记忆）、跨箱搜索、按清单取物/存物（支持 `allExcept` 保留清单） |
| `mc_inventory` | `action`: `summary` / `equip` / `eat` / `drop` / `collect` | 背包总览（含最优工具/食物）、智能装备（`best_pickaxe`/`best_sword`/`best_armor`/`shield`/`food`）、自动进食、丢弃与捡起附近掉落物 |
| `mc_smelt` | `action`: `plan` / `start` / `status` / `collect` | 熔炉/高炉/烟熏炉规划、自动装料与燃料、查看进度、收取成品 |
| `mc_world` | `action`: `find_blocks` / `find_entities` / `sleep` / `use_block` / `place_block` / `combat_engage` | 方块/实体搜索（支持敌对/玩家/掉落物过滤）、找床睡觉、自动靠近交互/放置（自动选支撑面）、带低血保护的战斗 |

## 并行队列、实时事件、待机自主行为与自主编程

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_queue` | `action`: `enqueue` / `append` / `prepend` / `insert` / `replace_pending` / `status` / `pause` / `resume` / `cancel` / `wait` | **后台可热改动作队列**：第 1 步在后台跑路/挖矿时，AI 可边思考边追加/插队/替换第 2~N 步而不打断当前步；支持 `parallel[]` 与 `lookahead[]` 边走边预规划 |
| `mc_sequence` | `steps[]`（支持 `parallel[]`/`lookahead[]`）、`background?`、`waitMs?`、`dryRun?`、`stopOnDanger?` | 一次调用串联多步操作；支持 `$prev.<path>` / `$steps.<id>.<path>` 结果引用、条件分支 `when`、并行预规划与低血量自动熔断 |
| `mc_events` | `action`: `poll` / `wait` / `subscribe_webhook` / `unsubscribe_webhook` / `list_webhooks` | 实时游戏事件中心（聊天、死亡、低血、队列状态），支持长轮询 `wait`、HTTP SSE (`/api/events/stream`) 与 Webhook 主动推送 |
| `mc_idle` | `mode`: `off` / `follow` / `guard` / `wander`，`target?`、`autoEat?`、`autoRespawn?` | 空闲待机行为（没事自动跟随玩家/防身/自动进食/自动重生），收到新指令或队列启动时立刻让出控制权 |
| `mc_script` | `code`、`params?`、`timeoutMs?`、`maxCalls?` | 保留 AI 自行编程能力：在受控 VM 沙箱中运行异步 JS，通过统一 `mc` SDK 编排任意逻辑，协议端与真实客户端代码完全一致，可随时由 `mc_stop` 中止 |
