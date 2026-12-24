# 四层代理架构与记忆/陪伴设计

[返回首页](../README.md) · [项目流程图](flowchart.md) · [系统架构与路由](architecture.md) · [陪伴模式插件计划](companion-harness-plugins-plan.md)

MinecraftAgentMux 将大语言模型决策与确定性游戏执行拆分为四层：模型负责高层目标选择与少量关键参数，物理寻路、挖矿安全、合成推演、建造核验与生存反射由可单元测试的确定性代码执行。

---

## 1. 连接与后端抽象层

`McAgent` 维护单个活动会话，根据自动路由结果选择 `mineflayer`、`adapted:<id>` 或 `headlessmc`。三种路径对外提供一致的观察、移动、导航、挖掘、容器、背包与交互契约；客户端差异通过 `mc_status.capabilities` 显式声明。

---

## 2. 感知层

`mc_world({ action: "describe_scene" })` 是面向规划的单次综合观测，将规划所需上下文聚合在一次调用中：

- 玩家位置、朝向、生命、饱食度、氧气、游戏时间与维度
- 局部精确方块名称、状态属性与 `stateId`
- 门、栅栏门、箱子、工作台、熔炉、床等交互目标
- 岩浆、火焰、仙人掌、粉雪、附近敌对实体及 `IncidentMemory` 记录的环境接触型地点危险（`rememberedHazards`）；实体攻击不会被硬编码成固定禁区，而是按其身份与当前位置进行动态规避
- 视线射线命中结果（`raycast`）
- 可配合 WebUI 3D 体素视图（`GET /api/world/view`）或 `render_structure` 做空间审计

截图适合确认视觉外观，精确方块读数适合确认门洞、朝向与连接状态，调用方按需选择。

---

## 3. 确定性执行层

- **高层助手入口**：`mc_assist` 按意图分发 16 类领域指令（`system` / `observe` / `navigate` / `collect` / `craft` / `storage` / `inventory` / `build` / `interact` / `survive` / `task` / `memory` / `chat` / `screen` / `companion` / `stop`），大幅降低模型需要记忆的工具数量。
- **结构化导航与矿井构筑**：`route-planner` 与统一执行器负责将地下挖掘与破块寻路转化为可原路返回的 45° 斜坡或 3×3 旋转楼梯矿井，动工前校验流体、下落方块、不可破坏方块与保护区，拒绝隐式 1×1 垂直下挖。
- **高阶生存技能**：`mc_obtain`（全科技树递归规划）、`mc_craft`（查箱+子配方推导+多工作台回退）、`mc_smelt`、`mc_container`、`mc_inventory` 均在确定性代码内完成细节执行。
- **可验证建造**：`mc_build` 支持参数化预设与自定义蓝图。结构角色（墙/地板/屋顶/桥面等）默认拒绝泥土、沙、砾石、树叶、雪、冰等非耐久材料（显式 `allowUnsuitableMaterials:true` 才放行）；执行前按完整剩余蓝图预检材料、工具、基础支撑与自身是否被困，缺口清单一次返回且不动工。按从低到高顺序逐块放置并回读验证名称与属性，失败后基于真实已校验方块续建且不重复计数；只有全部蓝图格（含成对建模的门上下半、屋顶、四面墙环、地板）校验通过才返回 `status:"complete"` 并登记建筑保护区，否则返回 `status:"incomplete"` 与按角色分组的缺口，半成品不会登记为 `starter_shelter`。

---

## 4. 监督、记忆与双层陪伴编排层

### 统一 RAG 记忆中枢（`MemoryHub`：`src/legacy/core/memory/`）与目标监督

- **`MemoryHub` + `RagEngine`**：将原本分散的四大持久化记忆库——**世界记忆**（`WorldMemory`：基地、工作站、建筑保护区、矿井路线）、**经验记忆**（`ExperienceMemory`：Worker 终态报告自动提炼的可复用经验与坑点）、**事故危险记忆**（`IncidentMemory`：受伤/死亡事件、攻击者身份与仅限环境接触的自学习地点危险点；移动实体伤害发生的位置不是固定危险区）和**箱子记忆**（`ChestMemory`：盘点过的容器库存）——收拢为一个统一大模块。
- **混合 RAG 检索引擎**：内置离线可用的 **BM25 + 中英双语分词（ASCII 标识符拆词 + CJK 单字/双字）**，配合可选的 OpenAI 兼容远程 Embedding（持久化向量缓存 `memory-rag-index.json`，远程失败自动降级本地 BM25）与 **RRF（倒数排名融合）+ 作用域 + 空间距离 + 时效加权**。通过 `mc_memory({ action: "search" | "context_pack", query, domains? })` 一次跨库召回相关坐标、箱子物资、历史经验与周边风险。
- **`GoalManager`**：维护可恢复目标（启动、查询、暂停、恢复、取消、清理）并定期监视后台队列；当结果连续重复或失败达到阈值时自动进入 `blocked` 状态，防止无限重试。
- **自主求生与夜间反射**：导航会评估已加载区块的危险方块密度，密集区优先整体撤出；`bodyguard` 预设在主人离线的夜间触发 `night_safety` 反射，优先寻床或天然遮蔽且全程禁止挖掘与放置。

### 任务经历与可复用经验

[EpisodeMemory](../src/legacy/core/memory/episodes.js) 保存单次经历。[TaskLearning](../src/legacy/core/memory/learning.js) 从执行结果中挑选可计分的记录，更新 [ExperienceMemory](../src/legacy/core/experience-memory.js) 里的策略摘要。原始经历只提供给显式查询。自动检索和 Worker 唤醒使用摘要与教训。

| 记录 | 证据与用途 |
| --- | --- |
| 执行经历 `kind=execution` | 保存工具、目标、实际策略、状态、耗时、任务关联、数量或原因码。只保存约定字段，排除脚本源码、完整背包和原始日志 |
| 报告经历 `kind=report` | 保存 Worker 或手动提供的任务摘要与教训，保留指令 ID。作者自报的成功不会改变策略计分 |
| 可复用经验 | 同一范围、工具、目标和策略的实际结果汇总为一条 `performance` 记录。作者报告按任务文本和结果分别合并 |

**什么算成功。** 合成按背包净增量判断，递归获取按计划最后一步结束时的实际库存判断。采矿、移动、跟随和路线施工在任务结束时记账。队列和目标单独记录过程，避免重复计算子技能的成功率。只读预览、正在执行、取消、危险中断、跨存档返回、已有足够物品以及尚未核实的炉内产物均不增加策略成功次数。部分完成单列，计入尝试数。

**如何调整策略。** `successRate` 是完整成功次数除以可计分次数。排序另用近期分数，每次新结果把旧权重乘以 0.9，再加入本次结果。分数为 `(加权成功次数 + 1) / (加权尝试次数 + 2)`，未尝试方案的初值为 0.5。默认方案和备选方案中至少有一方积累 3 次样本，且备选分数至少高出 0.12，才允许切换。没有历史时沿用规划器原有排序。

- `craft` 在足量取成品、直接合成、取原料再合成之间选择。指定策略或配方编号时跳过历史排序。
- `obtain` 在能直接取成品时，还可评估不依赖目标成品库存的完整生产方案，保留中间材料的箱子来源。
- 矿道自动选型只比较通过安全检查且成本不超过最低成本 125% 的方案。指定形状时保持原选择。下降、到达矿点和续建分别统计。
- 建造、战斗、单物品存取、进食、丢弃、烧炼回收等可记录结果，暂不自动更改其执行策略。系统不会根据胜率取消安全防护、自动攻击玩家或盲目重试。

### 受伤事件与危险判断

- 受伤记录与危险地点分开处理。一次普通玩家轻击只产生 `damage_taken`，可在 recent 中查看，不会唤醒自卫、取消导航、激怒玩家目标或生成危险点。附近有怪物本身不足以确认攻击来源。
- 已确认的怪物攻击会触发防御判断。单次损失至少 6 HP、生命值降至 10 HP 或以下、同一来源 5 秒内累计 3 次受伤，或至少 2 次合计损失 5 HP，也会进入生存处理。低血量的 Worker 提醒仍由 dangerHealthThreshold 控制，重击或连续伤害可直接提醒。玩家不会成为自动反击对象或地形风险。
- Mineflayer 使用协议伤害来源。HeadlessMC 从桥接状态采样生命值，无法确认来源时按未知伤害处理，采样间隔内的多次掉血可能合并。环境候选需要关联死亡证据或重复接触才会提升为风险，跨存档和维度时清除短期关联。

### 非阻塞双层陪伴编排（`CompanionController`）

`CompanionController` 原生支持 **Chat 层（主对话）+ Worker 层（持续执行子代理）** 协作架构，详见 [companion-harness-plugins-plan.md](companion-harness-plugins-plan.md)：

1. **角色隔离注意力路由（`audience: chat | worker | both`）**：
   - 自动过滤机器人自聊回显、高频闲置噪声与短窗重复告警。
   - 所有玩家的 `player_chat`、上线 `player_presence` 与 `worker_report` 直达 Chat 层（`audience="chat"`），保证游戏内外人设统一。默认 `chatPolicy="players"`；主人是唯一无条件听从、信任和关爱的对象，其他玩家可互动但伙伴保留自主判断与边界，且非主人聊天不能授权指令。
   - 被跟踪玩家离开（`player_presence(left)`）、`idle_opportunity`、`owner_directive`、`goal_*`、`queue_*`、`task_completed`/`task_failed`、`danger_critical` 路由至 Worker 层（`audience="worker"`）；`IdleController` 自有任务按 `taskId` 过滤，不打扰 Worker。
   - `death` 同步通知双层（`audience="both"`）；意外掉线 `disconnected` 只通知 Chat（`audience="chat"`），不唤醒 Worker、不自动重连；显式 `mc_disconnect` 标记为有意断开，不产生恢复唤醒。
2. **非破坏性 Directive Mailbox**：
   - Chat 层通过 `mc_companion({ action: "send_directive" })` 毫秒级写入指令，**绝不自动强杀当前运行中的任务**。
   - Worker 休眠时通过 `audience=worker` SSE 即时唤醒；正在连续调工具时则从 MCP 返回体随路附带的 `_pendingDirectives` 立即感知，由 Worker 模型自主选择平滑热改（`append` / `prepend` / `replace_pending`）、暂缓（`pause`）或主动强停（`stop_all` / `mc_stop`），处理后 `ack_directive` 并按需 `report` 回报 Chat 层。
3. **双层闲置自主与 Worker 动态设计（Idle v2）**：
   - **Layer A（常驻保命反射）**：进食、重生避险、溺水自救、危险密度区撤离与遇袭自卫独立于闲置开关默认常驻（可通过 `mc_idle({ action: "reflexes" })` 独立配置），确保关掉闲置或任务空窗期不会原地挨打或饿死。
   - **Layer B（Worker 动态设计的 `IdlePlan` 与持久化自编行为）**：被跟踪玩家上线只产生信息提醒，不改变当前闲置姿态，切到 `bodyguard` 必须显式选择；下发指令时关闭 Layer B 主动闲置并禁用自动恢复；被跟踪玩家离开或未闲置且连续 **3 分钟**（`inactivityWakeupMs` 默认 `180000` ms，0 禁用）无活动时，唤醒 Worker 一次（`idle_opportunity`），由 Worker 按当前进度（`plan_context`）通过 `mc_idle({ action: "set_plan", plan, persist: true })` 自由组合 `gather_nearby`、`tend_farm`、`collect_furnace`、`inspect_chest`、`explore`、`auto_sleep` 等积木，也可临时编写内联 `script` 沙盒行为并一键持久化落盘至 `custom-tools.json` 与 `idle-plans.json` 跨重启复用；背包快满、无活可干或到达复盘时长时自动发 `idle_replan_needed` 回调 Worker 重设计。
4. **多通道推送与模型引导**：
   - 提供按 `audience` 过滤的 SSE（`/api/companion/stream?audience=chat|worker`，支持 `Last-Event-ID`）、HMAC 签名 Webhook、极简简报（`/api/companion/brief`），以及 MCP Prompts（`companion_chat_layer` / `companion_worker_layer` / `companion_orchestrator` / `companion_wakeup_handler`）和 Resources（`mc://companion/brief`、`mc://companion/directives`、`mc://companion/guide`）。
5. **与 DSH 插件的记忆联动**：
   - `send_directive` 通过 `MemoryHub.directiveHints` 按当前作用域附带跨库上下文与可复用经验；DSH 插件把 `Memory for directive` 与 `Past reusable experiences` 注入 Worker 唤醒。
   - DSH Chat 与 Worker 都预加载 `mc_memory`，可调用 `search` / `context_pack`（Worker 另可查 `search_experiences`、`episodes`、`strategy_stats`）。Worker 终态 `report` 自动提炼并合并经验；DSH 控制台展示各记忆域条目数与 RAG / 向量缓存状态。

---

## MCP 工具集

通过环境变量 `MC_AGENT_TOOLSETS`（逗号分隔）裁剪注册的 MCP 工具，降低小模型或专用角色上下文开销：

| 工具集 | 工具数 | 说明与包含入口 |
| --- | --- | --- |
| `all`（默认） | 47 | 注册全部工具，适合完整调试与自由编排 |
| `assistant` | 9 | 日常推荐：`mc_status`, `mc_connect`, `mc_disconnect`, `mc_companion`, `mc_assist`, `mc_stop`, `mc_events`, `mc_screenshot`, `mc_lua` |
| `companion` | 8 | 单 Agent 陪伴：`mc_status`, `mc_connect`, `mc_disconnect`, `mc_companion`, `mc_assist`, `mc_stop`, `mc_chat`, `mc_events` |
| `companion_chat` | 6 | 双层插件 Chat 层：`mc_status`, `mc_connect`, `mc_disconnect`, `mc_companion`, `mc_chat`, `mc_stop` |
| `companion_worker` | 7 | 双层插件 Worker 层：`mc_status`, `mc_companion`, `mc_assist`, `mc_stop`, `mc_events`, `mc_screenshot`, `mc_lua` |
| `compact` | 33 | 高频核心工具合集（保留传统分项工具） |
| `play` | 28 | 生存游玩常用工具 |
| `build` | 28 | 观察、导航、挖掘、交互、建筑与记忆工具 |
| `admin` | 16 | 探测、连接、管理与底层命令工具 |
| `readonly` | 11（单独使用） | 等价于 `all,readonly`，也可搭配其他工具集，仅在 MCP 注册时保留带 `readOnlyHint` 的工具 |

## 任务执行与结果

- `GoalManager` 用 `goal-input.js` 归一化显式 `kind`、`target`、兼容字段和可识别的自然语言指令。例如 `{"kind":"craft","target":{"item":"minecraft:torch","count":4}}`。优先显式意图，不猜测未知中文物品名。
- `TaskRuntime` 维护执行上下文、取消信号和动作资源。背包、容器、手持、移动、视角互斥按动作分配。挂起的导航保留资源到任务结束。已发给游戏的操作无法撤回，停止会阻断后续动作，并请求释放导航控制。
- `mc_stop` 不带 ID 时全局停止。携带 ID 时仅停止对应导航。`mc_queue cancel` 处理当前队列，`pendingOnly:true` 只清待执行步骤。按目标取消时，仅移除该目标拥有的队列步骤。暂停后恢复原执行，不重新派发；进程重启后中断的目标需要重新规划。
- 前台 Sequence 和后台 Queue 都使用同一个步骤完成判定。嵌套获取计划在父步骤内执行，验证背包后才允许后续步骤运行。导航启动回执只说明任务已接收。检查 `state`，只有 `completed` 代表成功完成；`partial` 表示存在未完成步骤。查询状态本身成功不表示被查任务成功。
- 默认低血量警戒线为 10 HP，允许在单次工作中配置队列覆盖值。死亡、岩浆、溺水及短时大量失血按导航危险评估处理。普通玩家单次轻击仍按普通受伤记录，不触发主动 PvP。
- 队列事件驱动目标监控，最长 5 秒做一次兜底复查。进度未改变时跳过磁盘写入。查询 `mc_memory episodes` 可按目标、作业、步骤或尝试 ID 追踪。父目标不重复计分。策略比较保留可行性和安全限制，样本充足才会使用耗时、移动次数辅助选择。
