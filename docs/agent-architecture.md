# MinecraftAgentMux 代理架构

本项目把模型和游戏执行拆成四层。模型负责目标选择和少量参数，物理动作由可测试的确定性代码完成。

## 1. 连接层

`McAgent` 维护一个活动会话，并根据服务器探测结果选择 Mineflayer、适配协议端或 HeadlessMC。三种后端通过统一接口提供状态、观察、寻路、交互、背包和容器能力。

## 2. 感知层

`mc_world action=describe_scene` 是面向规划的单次观测。它组合以下信息

- 玩家位置、朝向、生命、饥饿、氧气、时间和维度
- 局部精确方块与方块属性
- 门、栅栏门、箱子、工作台、床和其他交互目标
- 岩浆、火焰、仙人掌、粉雪和附近敌对实体
- 视线射线命中结果
- 可选的 WebUI 体素视图

截图适合确认外观，精确方块读数适合确认朝向、连接和门洞。两者由调用方按需选择。

## 3. 执行层

现有技能继续负责采集、合成、熔炼、容器、导航和求生。`mc_assist` 按意图把请求分发给这些技能，减少模型需要记忆的入口数量。

`mc_build` 接受带坐标和属性的蓝图。它先读取目标区域，再按从低到高的顺序放置，最后读取每个目标方块确认名称和要求的属性。材料不足会在第一次写操作前报告，放置失败会停止后续写操作并给出实际读回结果。

## 4. 监督、记忆与异步陪伴编排层

`CompanionController` 提供“自机”之外的**非阻塞陪伴模式（Companion Mode）**，并原生支持 **Chat 层（主对话）+ Worker 层（持续执行子代理）** 双层插件对接：

- **角色隔离注意力路由（`audience: chat | worker | both`）**：订阅 `EventHub` 原始事件，自动过滤机器人自聊回显、高频闲置/步骤噪声与短窗重复告警。**游戏内 `player_chat`（及上线 `player_presence`、`worker_report`）直达 Chat 层（`audience="chat"`）**以保持统一陪伴人设与记忆；被跟踪玩家（主人/同伴，未配置 owner 时任意玩家）**离开不再唤醒 Chat**（已离线无法回复），而是生成 `audience="worker"` 的 `player_presence` 唤醒，由 Worker 模型自行决定是否进入闲置模式及选择哪种预设。`owner_directive`、`goal_*`、`queue_*`、`task_completed`/`task_failed`、`danger_critical` 路由至 Worker 层（`audience="worker"`）；后台任务（直接 `mine`/`goto`/`follow`）在完成时发出 `task_completed`/`task_failed` 生命周期事件并过滤 `IdleController` 自有任务，`queue_idle` 与 `task_completed` 使用 `normal` 优先级以免被 Worker SSE 阈值丢弃；`death`/`disconnected` 同步通知双层（`audience="both"`）。
- **闲置策略生命周期（模型可控）**：被跟踪玩家上线时，`CompanionController` 自动把 `posture` 切为 `bodyguard` 并启用闲置；玩家通过 `send_directive` 下发指令时，自动关闭 IdleController 并清除 `autoResumePosture`（`posture="off"`），任务结束后不会自动恢复贴身守卫，只有模型可以显式重新启用或选择其他预设（显式 `configure({posture})` 会重新启用自动恢复）。若机器人未处于闲置模式且连续 30 分钟没有任何活动，则向 Worker 发送一次 `idle_opportunity` 唤醒（`inactivityWakeupMs` 可配置，默认 30 分钟，0 禁用；同一静默窗口不重复唤醒，出现新活动后重新计时），由模型决定是否进入闲置及选择哪种闲置预设。
- **长任务陪伴旁白**：Worker 任务运行中且被跟踪玩家在线时，DSH 插件每 15 秒（`chat.commentaryIntervalMs`，默认 15000ms，0 禁用）从 `/api/events` 与 `/api/companion/brief` 汇总 Worker 的真实近期经历（当前队列步骤、动作工具事件、步骤失败、建造进度/失败、血量与危险、新汇报），以 `source.kind="mc-companion"` 的 Chat Layer 旁白节拍投递。Chat 被要求把这些经历当作自己的亲身经历，用一条简短可爱的 `mc_chat` 回应（例如发现农田莫名被拆时可爱地震惊），不提 Worker/工具/日志，也不派发、修改或停止任务。任务结束、无被跟踪玩家在线或只是闲置自主行为时不会发送旁白。
- **非破坏性指令收件箱（Directive Mailbox）与模型自主抢占**：Chat 层通过 `send_directive`（`POST /api/companion/directives`）毫秒级写入指令，**绝不自动强杀运行中任务**；Worker 既可通过 `audience=worker` SSE 即时唤醒，也可在工具返回体随路附带的 `_pendingDirectives` 中立即感知，由 Worker 模型自主选择平滑衔接（`append`/`prepend`/`replace_pending`）、暂缓（`pause`）还是主动强制结束（`stop_all`/`mc_stop`），处理后调用 `ack_directive` 并按需通过 `report` 向 Chat 层精炼汇报。
- **多通道推送与模型引导**：对外提供按 `audience` 过滤的 SSE 流（`GET /api/companion/stream?audience=chat|worker`，支持 `Last-Event-ID` 断点续传）、HMAC 签名 Webhook（`/api/companion/webhooks`）、极简简报（`GET /api/companion/brief`），并在 MCP 层提供双层 `instructions`、Prompts（`companion_chat_layer`、`companion_worker_layer`、`companion_orchestrator`、`companion_wakeup_handler`）、Resources（`mc://companion/brief`、`mc://companion/directives`、`mc://companion/guide`）和可选的 MCP Logging Notification。主流 Harness 双层插件计划见 [companion-harness-plugins-plan.md](companion-harness-plugins-plan.md)。

`GoalManager` 保存目标状态，支持启动、查询、暂停、恢复、取消和清理。后台队列工作时，监督器会定期检查队列。结果连续重复或失败达到阈值后，目标会进入 `blocked`，避免无限重试。

`WorldMemory` 使用服务器地址和维度作为作用域，保存基地入口、农场位置、危险和项目笔记。精确的当前方块状态仍然需要实时读取。

`IncidentMemory` 记录每次受伤和死亡。事件没有明确来源时，它会保存附近方块、实体和方块属性作为候选证据。死亡消息或重复证据匹配到候选后，候选才会提升为导航危险点。这样自定义模组方块可以被学习，系统也不会因为一份固定名单而漏掉新危险或误伤普通方块。

导航还会统计当前加载区块中的危险方块密度。危险形成密集区域时，闲置反射会先撤出整个区域，再执行跟随和战斗。路径继续保持禁止挖掘和禁止放置。

闲置守护包含 `night_safety` 反射。主人不在线且处于夜间时，机器人优先使用已有床，没有床则寻找天然遮蔽位置。这个动作只读世界并使用禁止挖掘、禁止放置的导航参数，避免求生逻辑再次制造随机地形。

## MCP 工具集

日常使用建议设置 `$env:MC_AGENT_TOOLSETS='assistant'`（或纯陪伴场景设置 `companion`）。`assistant` 模式只注册以下入口

- `mc_status`
- `mc_connect`
- `mc_disconnect`
- `mc_companion`
- `mc_assist`
- `mc_stop`
- `mc_events`
- `mc_screenshot`

`companion` 工具集进一步聚焦为 `mc_status`、`mc_connect`、`mc_disconnect`、`mc_companion`、`mc_assist`、`mc_stop`、`mc_chat`、`mc_events`；双层插件场景还可分别使用 `companion_chat`（`mc_status`、`mc_connect`、`mc_disconnect`、`mc_companion`、`mc_chat`、`mc_stop`）与 `companion_worker`（`mc_status`、`mc_companion`、`mc_assist`、`mc_stop`、`mc_events`、`mc_screenshot`）。`mc_assist` 的 `command` 覆盖系统、观察、导航、采集、合成、存储、背包、建造、交互、求生、任务、记忆、聊天、界面、陪伴和停止。需要精细调试时可以切换到 `compact` 或 `all`，旧工具保持兼容。

## 参考设计

- Mindcraft Unleashed 的 Brain、Task、WorldMemory、求生反射和蓝图检查
- Mindcraft CE 的目标监督、工具权限、进度熔断和按需观察
- Mineflayer AI Assistant 的高层规划器、确定性控制器、可校验蓝图和断线恢复
