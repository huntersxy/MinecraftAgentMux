# MCP 工具参考

[返回首页](../README.md) · [配置与排错](configuration.md) · [导航示例](navigation.md)

通过客户端的 `tools/list` 查看当前进程注册的工具和输入约束。以下列出主要参数，`?` 表示可选。完整定义在 [src/mcp/tools.js](../src/mcp/tools.js)。日常使用建议启用 `MC_AGENT_TOOLSETS=assistant`，用 `mc_assist` 处理高层意图。

在 MCP、CLI 的 `tool` 子命令和 HTTP 的 `/api/tool` 中可以使用相同的工具名和参数。CLI 和 HTTP 也接受省略 `mc_` 的短名。HTTP 成功响应把结果放在 `result`，MCP 返回 `structuredContent`，CLI 直接输出结果。连接后用 `mc_status.capabilities` 确认当前后端支持的动作。

## 第一次调用

高层入口可以这样开始。连接以后，后续工作通常只需要 `mc_assist`。

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `mc_assist` | `{"command":"observe","args":{"radius":4}}` | 返回一次规划用场景观测 |
| `mc_assist` | `{"command":"collect","args":{"item":"furnace","count":1}}` | 递归规划并执行资源获取 |
| `mc_assist` | `{"command":"task","args":{"action":"start","goal":"obtain 1 iron_pickaxe"}}` | 创建可恢复目标并监视后台队列 |

需要连接参数时使用 `mc_assist` 的 `system` 命令，或者直接使用下面的生命周期工具。

| 顺序 | 参数 | 检查结果 |
| --- | --- | --- |
| 1. `mc_status` | `{}` | 先检查是否已在线；已在线时可直接继续游玩，无需重连 |
| 2. `mc_probe` | `{"hostPort":"127.0.0.1:25565"}` | 查看 `decision.mode`、`reason` 和 `evidence` |
| 3. `mc_connect` | `{"hostPort":"127.0.0.1:25565","username":"AgentBot"}` | 连接参数兼容且仍在世界中时返回 `reused:true`。用 `reconnect:true` 强制重连 |
| 4. `mc_state` | `{}` | 核对 `inWorld: true`、位置、生命值与手持物品 |
| 5. `mc_observe` | `{"radius":8,"chatLimit":5}` | 统一读取周围方块、实体、背包与聊天 |
| 6. `mc_assist` | `{"command":"craft","args":{"item":"golden_apple","count":1}}` | 规划并执行合成或熔炼 |
| （仅结束游玩时）`mc_disconnect` | `{}` | **不要在每轮任务结束后调用**，仅在明确退出服务器时断开 |

## 会话管理

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_status` | 无 | 查会话、能力、适配器、缓存和 HeadlessMC/客户端桥状态 |
| `mc_probe` | `hostPort` 或 `host` + `port?`，`mode?`、`username?`、`version?`、`auth?`、`loginProbe?`、`useCache?`、`forceProbe?`、`pingTimeoutMs?`、`probeTimeoutMs?` | 默认会短暂登录，设 `loginProbe:false` 只做 Ping |
| `mc_connect` | 同上，另有 `reconnect?`、`timeoutMs?`、`spawnWaitMs?`、`clientMods?` | 按路由规则进服。HeadlessMC 使用实际客户端账号，登录名称看返回的 `username` |
| `mc_disconnect` | `keepClient?` | 断开并清理会话 |
| `mc_adapters` | 无 | 列出模式和已注册适配器 |
| `mc_cache` | `action: "list" / "clear"` 或 `clear?` | 查看或清空路由缓存 |

## 观察与基础控制

朝向沿用游戏界面。水平角 `yaw` 为 0° 时朝南，90° 朝西，俯仰角 `pitch` 为正时向下看。旧版直接传给 Mineflayer 的角度可按 `新 yaw = 180 - 旧 yaw`、`新 pitch = -旧 pitch` 换算。使用 `x,y,z` 看向坐标时无需换算。

移动和等待按每刻 50 毫秒换算，同时给出两种时长时优先毫秒。移动返回 `ticks` 和 `durationMs`，等待返回 `waitedTicks` 和 `waitedMs`。容器点击支持 `mode:"right"`，切换快捷栏的 `swap` 和 `number_key` 可用 `button:0..8`。

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_state` | 无 | 统一玩家与世界状态（`position`、`blockPosition`、`yawDeg`、`pitchDeg`、`health`、`food`、`oxygen`、`experience`、`game`、`time`、`weather`、`heldItem`、`quickBarSlot`、`players`） |
| `mc_observe` | `radius?`（也接受 `blockRadius`）、`entityRadius?`、`includeBlocks?`、`includeEntities?`、`includeInventory?`、`chatLimit?`、`includeRender?` | 返回状态、附近方块、实体、背包与聊天。无桥接模组时，HeadlessMC 回退到屏幕和渲染文字 |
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
| `mc_goto` | `x`、`y?`、`z` / 仅 `y` (`goal:"y"`) / `block` / `waypoint` / `target`/`type` / `goal:"invert"`，以及 `allowBreak?`、`allowPlace?`、`progressive?` | 统一寻路：优先纯步行/禁挖寻路；确需改造地形才能到达坐标目标时改走结构化路线规划（45° 斜坡 / 旋转楼梯 / 水平巷道），无安全路线返回 `NO_SAFE_ROUTE`，不再让寻路器自由挖竖井。远距离目标会分段预热并有限绕行接触危险；`allowBreak:false` 完全禁止挖掘 |
| `mc_mine` | `block`/`blocks`、`count?`、`countMode?`（默认 `delta`）、`x,y,z`、`from`/`to`、`radius?`、`legitMine?`、`allowPlace?`、`routeShape?`（`auto`/`ramp`/`spiral`）、`routeWidth?` | 统一挖掘：自动选工具、避熔岩、捡掉落，结果记录 `mined`、`collected`、`uncollectedDrops` 和 `route`。地下目标先修建并校验可双向通行的 45° 斜坡或 3×3 旋转楼梯矿井（保留楼板/中心柱），再接近开采；不会回退到自由掘进或 1×1 垂直竖井，无方案返回 `NO_SAFE_ROUTE` 与各方向拒绝原因。`allowPlace:false` 仍禁止垫块 |
| `mc_follow` | `target` 或 `type`、`stopDistance?`、`once?` | 跟随玩家或实体 |
| `mc_nav_config` | `allowBreak?`、`allowPlace?`、`allowParkour?`、`allowSprint?`、`canOpenDoors?`、`maxFallHeight?`、`avoidHazards?`、`avoidHostileMobs?`、`legitMine?`、`autoTool?`、`dangerHealth?`、`routeShape?`（`auto`/`ramp`/`spiral`）、`routeWidth?`、`routeHeadroom?`、`routeSearchRadius?`、`protectRoutes?` 等 | 读取或热更新寻路、避障与路线构筑参数；`noVerticalShaft` 仅保留兼容，隐式自由竖挖已始终禁止 |
| `mc_nav_action` | `action`: `explore` / `surface` / `tunnel` / `staircase_mine` / `route_plan` / `route_build` / `route_resume` / `route_list` / `route_forget` / `farm` / `flee` / `clear_area` / `pause` / `resume`；路线参数含 `shape?`、`layout?`、`width?`、`headroom?`、`direction?`、`depth?`、`toY?`、`routeId?` | 高级自主导航动作。`staircase_mine` 兼容旧名，可用 `shape:"ramp"` 或 `shape:"spiral"` 修 45° 斜坡 / 3×3 旋转楼梯矿井；`route_plan` 只读返回计划与拒绝原因，`route_build` 异步施工，`route_resume` 续建持久化路线，`route_list`/`route_forget` 管理路线记忆。所有路线保留楼板并保证可原路返回，绝不再逐块调用 `mine()` 自由开挖 |
| `mc_waypoint` | `action`: `save` / `list` / `get` / `delete` / `goto` | 持久化命名路点。新路点记录服务器加入包里的 world identity，跨新存档时拒绝复用未验证旧路点，导航前检查两格站立空间和支撑高度 |
| `mc_path` / `mc_stop` | `taskId?`、`probe?` / `cancelReason?` | 查询任务进度/路径（含路线 taskId、当前施工级数、下一施工格与出口是否保持连通），取消时停在最后一个完整台阶并保存可恢复进度 |

## 智能分步快捷操作（减少思考耗时）

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_craft` | `item`、`count?`（本次增量，最多 2304）、`mode?`（默认 `plan`，可选 `execute`）、`strategy?`（`auto`/`take_ready`/`craft_direct`/`withdraw_and_craft`/`smelt`/`cancel`）、`inspectChests?` | **先规划、再决策、后执行**：`count` 是本次要额外获得的增量，背包已有更多同类物品时仍可继续按原木/材料批量合成；执行结果返回准确的 `requestedCount`/`beforeCount`/`afterCount`/`acquiredCount`/`remaining`。自动检查背包、附近箱子（含持久化箱子记忆，可选自动开箱索引）、合成配方（含子配方如金块→金锭、原木→木板→木棍）、熔炉和工作台，返回带建议调用的 `options[]`，AI 可直接选择取现成/拿材料去工作台合成/冶炼/收集缺失材料/取消。模组配方提供原版替代材料时会优先复用背包中的可用材料，多个工作台会按距离逐个尝试，危险路线会被跳过 |
| `mc_obtain` | `item`、`count?`、`mode?`（默认 `plan`，可选 `execute`）、`waitMs?`（执行默认 `0` 非阻塞） | **递归全科技树一键获取**（如 `furnace` 自动拆解：砍树→木板→工作台→木棍→木镐→挖圆石→合熔炉，并自动跳过背包/箱子/附近已有的步骤），执行时直接入后台队列立即返回 `jobId` |
| `mc_container` | `action`: `scan` / `inspect` / `search` / `withdraw` / `deposit` | 附近箱子/木桶/潜影盒扫描、自动走近开箱索引（写入箱子记忆）、跨箱搜索、按清单取物/存物（支持 `allExcept` 保留清单） |
| `mc_inventory` | `action`: `summary` / `equip` / `eat` / `drop` / `collect`，丢弃时 `item` 与可选 `count` | 背包总览（含最优工具/食物）、智能装备（`best_pickaxe`/`best_sword`/`best_armor`/`shield`/`food`）、自动进食、丢弃与捡起附近掉落物。`drop` 指定 `count` 时按精确数量丢弃（不误丢整组），未指定时再用 `all` 控制整组/单个 |
| `mc_smelt` | `action` 为 `plan` / `start` / `status` / `collect`，可传 `item`、`input`、`count`、`fuel`、`fuelCount`、`allowPlaceFurnace`、`x,y,z` | 装填数量见 `inputLoaded`、`fuelLoaded`。默认不自动放炉子，指定坐标时只操作该处 |
| `mc_recipes` | `item` | 读取当前后端和模组注册表中的 crafting 与 smelting 配方，协议端和 headlessmc 共用 |
| `mc_world` | `action`: `describe_scene` / `find_blocks` / `find_entities` / `sleep` / `use_block` / `place_block` / `combat_engage` | 规划用场景脉冲、方块/实体搜索、找床睡觉、自动靠近交互/放置、带低血保护的战斗。`describe_scene` 同时返回当前方块危险和 rememberedHazards，`combat_engage` 支持 64 格目标搜索，安全路径失败会返回具体原因并停止攻击 |
| `mc_build` | `action`: `plan` / `verify` / `execute` / `repair`，`blueprint.blocks[]` | 蓝图材料预检、逐块建造、属性回读和维修 |
| `mc_memory` | `action`: `remember` / `recall` / `forget` / `snapshot` / `incidents` / `deaths` / `candidates` / `risks` / `risk_at` | 按服务器和维度保存世界事实，并记录受伤现场、死亡窗口、伤害来源候选和已确认危险 |

`GET /api/world/view` 返回的体素使用 `[x,y,z,paletteIndex]` 压缩数组，`palette` 保存方块名。它还提供实体、活动路径、目标、home 路标和危险记忆。`voxelStates` 只包含表面可见方块的状态数据，字段为相对坐标、方块名、`stateId` 和可读的方块属性，适合审计门、栅栏门、台阶、原木轴向与连接状态。危险记忆使用水平圆形范围并保留两格安全余量。

## 并行队列、非阻塞陪伴、实时事件、待机自主行为与自主编程

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `mc_companion` | `action`: `status` / `brief` / `enable` / `disable` / `configure` / `send_directive` / `directives` / `ack_directive` / `report` / `reports` / `dispatch` / `update` / `wakeups` / `ack` / `subscribe` / `unsubscribe` / `subscriptions` / `guide`，配合 `audience?`、`text?`、`mode?`、`urgency?`、`resolution?`、`summary?`、`owner?`、`posture?`、`autoResumePosture?`、`inactivityWakeupMs?`、`chatPolicy?`、`directive?`、`operation?`、`announce?` 等 | **非阻塞异步陪伴编排与双层（Chat + Worker）消息总线**：游戏内 `player_chat` 按 `audience="chat"` 直达 Chat 层；Chat 层通过 `send_directive` 毫秒级向 Worker 下发非破坏性指令（绝不自动强杀当前任务，Worker 同时通过 `audience="worker"` SSE 与 MCP 返回体随路 `_pendingDirectives` 即时感知，由模型自主决定 `append`/`replace_pending`/`pause` 或主动 `stop_all`/`mc_stop`）。**闲置策略生命周期**：被跟踪玩家上线自动切 `bodyguard` 并启用闲置；`send_directive` 自动关闭闲置、置 `posture="off"` 且禁用自动恢复，任务结束后不自动恢复贴身守卫，模型可显式重新启用或选择预设；被跟踪玩家离开会向 Worker 发送 `player_presence(left)`，未处于闲置且 30 分钟无活动会发送一次 `idle_opportunity`，均由模型自行决定是否进入闲置及选择哪种预设（`inactivityWakeupMs` 默认 30 分钟，0 禁用）。Worker 通过 `report` 向 Chat 汇报里程碑。配合双角色 MCP Prompts（`companion_chat_layer`/`companion_worker_layer`）、Resources（`mc://companion/brief`、`mc://companion/directives`、`mc://companion/guide`）与 HTTP `/api/companion/*`。详见 [companion-harness-plugins-plan.md](companion-harness-plugins-plan.md) |
| `mc_queue` | `action`: `enqueue` / `append` / `prepend` / `insert` / `replace_pending` / `status` / `pause` / `resume` / `cancel` / `wait` | **后台可热改动作队列**：第 1 步在后台跑路/挖矿时，AI 可边思考边追加/插队/替换第 2~N 步而不打断当前步；支持 `parallel[]` 与 `lookahead[]` 边走边预规划 |
| `mc_sequence` | `steps[]`（支持 `parallel[]`/`lookahead[]`）、`background?`、`waitMs?`、`dryRun?`、`stopOnDanger?` | 一次调用串联多步操作；支持 `$prev.<path>` / `$steps.<id>.<path>` 结果引用、条件分支 `when`、并行预规划与低血量自动熔断 |
| `mc_events` | `action`: `poll` / `wait` / `subscribe_webhook` / `unsubscribe_webhook` / `list_webhooks` | 底层原始事件中心（聊天、死亡、低血、队列状态），支持轮询、HTTP SSE (`/api/events/stream`) 与 Webhook。**陪伴模式下不要循环调用 `wait` 占用主 Agent 回合**，应改用 `mc_companion` 与 `/api/companion/stream` |
| `mc_idle` | `enabled?`（AI 总开关）、`action`: `enable`/`disable`/`on`/`off`/`toggle`/`pause`/`resume`/`stop`/`status`/`presets`/`set_home`、`preset?`、`mode?`、`target?`、`homeWaypoint?`、`idleDelayMs?`、`autoEat?`、`autoRespawn?`、`autoEquip?`、`autoSleep?`、`preferSurface?` | AI 可随时一键开关的自主闲置模式（模型可控）：`bodyguard`/`companion`/`camp_caretaker`/`survival_chill`/`gatherer`/`explorer`/`statue_safe`；bodyguard 在主人离线的夜间还会寻找床或天然遮蔽。执行显式指令或队列时自动挂起并让出控制权，但玩家指令会直接关闭闲置并禁用自动恢复，只有模型可显式重新启用；受伤事件会抢占当前导航并重新进入自卫流程 |
| `mc_script` | `code`、`params?`、`timeoutMs?`、`maxCalls?` | 保留 AI 自行编程能力：在受控 VM 沙箱中运行异步 JS，通过统一 `mc` SDK 编排任意逻辑，协议端与真实客户端代码完全一致，可随时由 `mc_stop` 中止 |
