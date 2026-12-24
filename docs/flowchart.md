# 项目流程图

[返回首页](../README.md) · [系统架构与路由](architecture.md) · [四层代理架构](agent-architecture.md) · [MCP 工具参考](tools.md)

> **历史/legacy 图（旧入口与旧工具面）**：本页及 [flowchart.svg](flowchart.svg) 绘制的是重构前 `McAgent` + 47 工具的链路（`mc_companion`/`mc_assist`/旧队列/旧记忆存储等），不代表当前实现。当前分层与请求流见 [architecture.md](architecture.md) 与 [agent-architecture.md](agent-architecture.md)；新工具面见 [tools.md](tools.md)。

本页用 Mermaid 流程图梳理 MinecraftAgentMux 当前实现的关键链路。图中节点标注了核心模块或源码位置，便于从图反查代码；文档中的实线表示调用或数据流，虚线表示事件、上下文或异步反馈。

> GitHub、GitLab 与多数 Markdown 预览器可直接渲染 Mermaid。已渲染的总览 SVG 见 [flowchart.svg](flowchart.svg)。

---

## 1. 全景总览

```mermaid
flowchart TB
    subgraph ENTRY["接入层"]
        direction LR
        MCP["MCP 客户端<br/>Streamable HTTP /mcp · stdio"]
        HTTP["HTTP 服务与 WebUI<br/>/ui · /api/* · /api/companion/*"]
        CLI["CLI<br/>node src/legacy/index.js"]
        HOST["陪伴宿主插件<br/>DSH 插件 · companion-bridge"]
    end

    REG["工具定义与统一校验<br/>src/legacy/tools/registry.js · Zod"]
    AGENT["McAgent 会话中枢<br/>单一活动会话 · dispatch<br/>ToolMonitor · TaskRuntime"]

    subgraph CONTROL["编排与决策"]
        direction LR
        ORCH["编排与扩展入口<br/>mc_assist · goals · queue · sequence<br/>script · custom_tool · Lua"]
        SKILL["高阶生存技能 AgentSkills<br/>obtain · craft · smelt · build<br/>container · inventory · world · combat"]
        NAV["统一导航与安全执行<br/>UnifiedNavigator · route-planner<br/>寻路 · 安全矿井 · 保护区校验"]
    end

    subgraph STATE["支撑服务：状态 · 路由 · 事件 · 记忆"]
        direction LR
        MEM["MemoryHub<br/>World · Experience · Incident · Chest<br/>BM25 + 可选 Embedding · RRF"]
        COMP["CompanionController<br/>Chat / Worker 事件分流<br/>Directive Mailbox · SSE / Webhook"]
        IDLE["IdleController<br/>Layer A 常驻保命反射<br/>Layer B 姿态 / IdlePlan"]
        ROUTE["探测与自动路由<br/>probe · adapters · router<br/>ServerCache"]
    end

    subgraph GAME["游戏连接与执行层"]
        direction LR
        MF["MineflayerBackend<br/>协议机器人<br/>+ adapted 适配器 / 动态注册表"]
        HMC["HeadlessMcBackend<br/>HeadlessMC 启动真实无头客户端"]
        BRIDGE["客户端桥 AgentBridgeServer<br/>方块 · 背包 · 容器 · 交互 API"]
        COMPAT["compat-mod 服务端模组<br/>适配标记 · /mcagent · 动态注册表 HTTP · Lua"]
        SERVER[("Minecraft 服务器<br/>原版 / Paper / NeoForge 1.21.1")]
    end

    MCP --> REG
    HTTP --> REG
    CLI --> REG
    HOST -->|"REST + SSE"| HTTP
    REG --> AGENT
    AGENT --> ORCH
    AGENT --> COMP
    AGENT --> IDLE
    AGENT --> MEM
    AGENT -->|"connect / probe"| ROUTE
    ORCH --> SKILL
    ORCH --> NAV
    SKILL -->|"能力检查"| MF
    SKILL -->|"能力检查"| HMC
    NAV --> MF
    NAV --> HMC
    IDLE -->|"自主任务"| ORCH
    AGENT <-->|"上下文 · 经验 · 执行结果"| MEM
    ROUTE -->|"mineflayer / adapted:*"| MF
    ROUTE -->|"headlessmc"| HMC
    MF -->|"Minecraft 协议"| SERVER
    HMC -->|"child JVM"| BRIDGE
    BRIDGE -->|"客户端连接"| SERVER
    MF -. "拉取模组方块 / 物品 / 实体 / 配方" .-> COMPAT
    COMPAT --- SERVER

    classDef entry fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
    classDef core fill:#ffedd5,stroke:#ea580c,color:#7c2d12;
    classDef orchestration fill:#ede9fe,stroke:#7c3aed,color:#4c1d95;
    classDef state fill:#dcfce7,stroke:#16a34a,color:#14532d;
    classDef game fill:#fef3c7,stroke:#ca8a04,color:#713f12;
    classDef server fill:#e2e8f0,stroke:#475569,color:#0f172a;
    class MCP,HTTP,CLI,HOST entry;
    class REG,AGENT core;
    class ORCH,SKILL,NAV orchestration;
    class MEM,COMP,IDLE,ROUTE state;
    class MF,HMC,BRIDGE,COMPAT game;
    class SERVER server;
style ENTRY fill:#f0f9ff,stroke:#bae6fd,color:#0c4a6e
style CONTROL fill:#faf5ff,stroke:#d8b4fe,color:#4c1d95
style STATE fill:#f0fdf4,stroke:#bbf7d0,color:#14532d
style GAME fill:#fffbeb,stroke:#fde68a,color:#713f12
```

**主链路速记**：接入层（MCP / HTTP / CLI / 宿主插件）→ 共享工具契约 → `McAgent` 单会话中枢 → 编排器或高阶技能 → 能力检查 → 当前活动后端 → 游戏服。

- `adapted:<id>` 仍由 `MineflayerBackend` 执行，只是附加适配器配置与兼容钩子；只有 `headlessmc` 会启动真实客户端 JVM。
- `CompanionController`、`IdleController`、`MemoryHub` 围绕同一个 `McAgent` 协作，不各自维护独立游戏连接。
- 宿主插件（当前实现为 `integrations/dsh-companion-plugin`）通过 `integrations/companion-bridge` 的 REST + 双路 SSE 接入，不直接操作游戏协议。

---

## 2. 连接与自动路由流程

对应实现：[src/legacy/core/agent.js](../src/legacy/core/agent.js) 的 `_route` / `_connect`、[src/legacy/core/probe.js](../src/legacy/core/probe.js)、[src/legacy/core/router.js](../src/legacy/core/router.js)、[src/legacy/core/adapters.js](../src/legacy/core/adapters.js) 与 [src/legacy/core/backend-registry.js](../src/legacy/core/backend-registry.js)。

```mermaid
flowchart TD
    A["connect / probe 请求<br/>host:port · mode · username / auth · version"] --> B{"同服、同账号、同模式<br/>且当前会话仍在世界中？"}
    B -- "是（非强制重连/重探）" --> REUSE["幂等复用活动会话<br/>返回 reused: true"]
    B -- "否" --> C{"mode = auto 且存在有效缓存？<br/>未过期 · 版本匹配 · 已做登录探测"}
    C -- "是" --> D["读取 ServerCache 并重新执行 decideMode<br/>fromCache: true"]
    C -- "否" --> E["probeServer<br/>Server List Ping + 可选协议登录探测"]
    E --> F["decideMode 决策<br/>手动指定 / 适配标记 / 登录结果 / 认证 / HeadlessMC 可用性"]
    D --> F
    F --> G{"得到可用 mode / backend？"}
    G -- "否" --> ERR["返回结构化错误<br/>SERVER_UNREACHABLE / MODE_NOT_AVAILABLE / INVALID_ARGS"]
    G -- "是" --> H["准备切换：清理原活动会话（如有）<br/>BackendRegistry.create + connect"]
    H --> I{"连接成功且玩家进入世界？"}
    I -- "是" --> OK["保存 session · 绑定后端事件<br/>返回 mode / backend / adapter / capabilities"]
    I -- "否" --> J{"本次决策来自缓存<br/>且是首次尝试？"}
    J -- "是" --> K["清理失败后端 · 使缓存失效<br/>第 2 次尝试强制重新探测"] --> E
    J -- "否" --> ERR2["抛出结构化连接失败<br/>记录 lastConnectError 与 routing 证据"]
    F -. "自动路由成功且已做登录探测" .-> CACHE[("ServerCache<br/>run/state/server-cache.json<br/>默认 6 小时 TTL")]

    classDef decision fill:#eff6ff,stroke:#2563eb,color:#1e3a8a;
    classDef ok fill:#dcfce7,stroke:#16a34a,color:#14532d;
    classDef err fill:#fee2e2,stroke:#dc2626,color:#7f1d1d;
    classDef cache fill:#fef9c3,stroke:#ca8a04,color:#713f12;
    class G,I,J,B,C decision;
    class REUSE,OK ok;
    class ERR,ERR2 err;
    class CACHE cache;
```

**决策要点**

- **缓存策略**：`mc_connect` 默认优先读缓存，`mc_probe` 默认重新探测；`forceProbe: true` / `useCache: false` 可强制重探。缓存按 `host:port` 存储且不包含账号与模组版本，因此账号/版本不匹配时不会复用。
- **手动指定**：`mineflayer`、`adapted:<id>`、`headlessmc` 由 `parseRequestedMode` 识别并在 `decideMode` 中直接覆盖自动决策；`Ping` 不可达或显式配置 HeadlessMC 不可用时仍会返回结构化错误，强制重连见 `reconnect` / `forceReconnect`。
- **自动回退**：适配器标记 + 协议登录成功 → `adapted:<id>`；协议登录成功且无适配匹配 → `mineflayer`；需要在线认证 → `MODE_NOT_AVAILABLE`；模组服/版本等协议登录失败且未禁用 HeadlessMC → `headlessmc`。
- **不污染旧会话**：新目标不可用或连接失败时不会先断开仍工作的旧会话；原会话只在实际切换开始时清理（`_disconnect`）。同一进程内的连接/断开通过 `_changeSession` 串行化，`status` 与事件查询保持可用。

---

## 3. 工具调用与异步任务编排

对应实现：[src/legacy/mcp/tools.js](../src/legacy/mcp/tools.js)、[src/legacy/tools/registry.js](../src/legacy/tools/registry.js)、[src/legacy/core/agent.js](../src/legacy/core/agent.js) 的 `dispatch` / `_dispatchInner`、[src/legacy/core/task-runtime.js](../src/legacy/core/task-runtime.js)、[src/legacy/core/skills/queue.js](../src/legacy/core/skills/queue.js) 与 [src/legacy/core/goal-manager.js](../src/legacy/core/goal-manager.js)。

```mermaid
flowchart TD
    A["MCP / REST / CLI / 宿主插件调用 mc_* 工具"] --> B["统一工具契约校验<br/>TOOL_DEFINITIONS · validateToolArgs"]
    B --> C["McAgent.dispatch<br/>ToolMonitor.track 计时并记录"]
    C --> D{"busy 工具且不在脚本内？"}
    D -- "是" --> E["IdleController.beginBusy<br/>抢占并暂停 Layer B 闲置任务"]
    D -- "否" --> F
    E --> F["TaskRuntime.action<br/>继承取消信号 · 申请动作资源互斥"]
    F --> G{"分派目标"}
    G -- "mc_assist" --> H["dispatchAssistant<br/>16 类领域指令 → 委托具体工具"] --> C
    G -- "skillMethod 高阶技能" --> K["AgentSkills<br/>获取 · 合成 · 烧炼 · 建造 · 世界交互"]
    G -- "backendMethod 原子操作" --> L["能力检查 _requireCapability<br/>按 capability 路由到当前后端方法"]
    G -- "sequence / script / custom_tool / lua" --> X["顺序编排 / 沙盒脚本 / 持久化工具<br/>内部继续调用 mc_* API"]
    G -- "goals / queue / companion dispatch" --> Q["GoalManager / ActionQueue<br/>目标与后台作业"]
    K --> L
    X -. "子调用回到同一 dispatch" .-> C
    Q --> STEP["TaskRuntime.step 逐步执行<br/>携带 taskId / goalId 谱系 · 检查点可取消"]
    STEP -. "每步经同一 dispatch" .-> C
    L --> R["当前活动后端<br/>MineflayerBackend / HeadlessMcBackend<br/>或统一导航 UnifiedNavigator"]
    R --> O["动作结果 / 异步回执<br/>completed · running · partial · failed · cancelled"]
    O --> P["ToolMonitor 记录 · TaskLearning 计分<br/>MemoryHub 写入经历与策略统计"]
    P --> OUT["返回调用方<br/>Worker 场景随路附带 _pendingDirectives"]
    Q -. "队列与目标事件" .-> EVT["EventHub<br/>queue_* · task_* · goal_*"]
    EVT -. "CompanionController 按角色唤醒" .-> OUT

    classDef decision fill:#eff6ff,stroke:#2563eb,color:#1e3a8a;
    classDef skill fill:#ede9fe,stroke:#7c3aed,color:#4c1d95;
    classDef async fill:#fef9c3,stroke:#ca8a04,color:#713f12;
    classDef result fill:#dcfce7,stroke:#16a34a,color:#14532d;
    class D,G decision;
    class K,H skill;
    class Q,STEP,X async;
    class O,P,OUT result;
```

**执行语义**

- **同步与异步同一套契约**：`mc_queue`、`mc_obtain`、`mc_mine`、`mc_companion(dispatch)` 等长任务通过 `waitMs: 0` 立即返回任务回执；真正完成由队列/导航事件推进，`completed` 才表示成功，`partial` 表示仍有未完成步骤。目标监控以事件驱动为主，最长 5 秒做一次兜底复查。
- **取消与互斥**：`TaskRuntime` 用 `AsyncLocalStorage` 在调用链中传递取消信号与资源占用；移动、视角、交互、背包、容器等动作按 `resources` 申请互斥。`mc_stop` 省略 `taskId` 时全局停止当前运行时、队列、目标和脚本；指定 `taskId` 时仅停止对应导航任务。
- **高阶技能复用**：`AgentSkills` 内的技能（如 `obtain`、`craft`、`build`）共享同一个 `McAgent`、`ChestMemory` 与 `WorldMemory`，最终通过后端方法或统一导航执行并回读验证结果。
- **低血量保护**：`_dispatchInner` 对破坏/攻击类 `interact` 动作检查危险血量，低血量时拒绝世界变更，保留进食、换装、重生等恢复动作。

---

## 4. 双层陪伴与闲置控制

对应实现：[src/legacy/core/companion.js](../src/legacy/core/companion.js)、[src/legacy/core/companion-events.js](../src/legacy/core/companion-events.js)、[src/legacy/core/idle/](../src/legacy/core/idle/)、[src/legacy/mcp/companion-guidance.js](../src/legacy/mcp/companion-guidance.js) 以及 [integrations/](../integrations/) 下的桥接 SDK 与 DSH 插件。

### 4.1 Chat 层 + Worker 层协作

```mermaid
flowchart TD
    subgraph CHAT["Chat 层（主对话 Agent · 唯一对玩家发言）"]
        C1["接收游戏内聊天 / Worker 汇报 / 主人外部对话"]
        C2["mc_chat 自然回复<br/>有行动意图时调用 mc_companion(send_directive)"]
        C1 --> C2
    end

    subgraph SERVER["MinecraftAgentMux 服务端"]
        MAIL[("Directive Mailbox<br/>非破坏性写入 · revision++<br/>绝不自动强停当前任务")]
        ROUTER["CompanionController<br/>事件路由 + 角色隔离推送<br/>SSE / Webhook / MCP 通知<br/>chat · worker · both"]
        EXEC["确定性执行引擎<br/>TaskRuntime · ActionQueue<br/>GoalManager · Skills · 导航"]
    end

    subgraph WORKER["Worker 层（任务级执行子代理 · 宿主提供模型）"]
        W1["事件驱动唤醒<br/>audience = worker"]
        W2{"读取唤醒载荷 / _pendingDirectives<br/>模型自主决策"}
        W3["平滑衔接或暂缓<br/>append · prepend · replace_pending · pause"]
        W4["显式强停<br/>stop_all · mc_stop"]
        W5["派发异步任务（waitMs: 0）<br/>ack_directive · report"]
        W1 --> W2
        W2 --> W3 --> W5
        W2 --> W4 --> W5
    end

    GAME["游戏内聊天 / 玩家上下线"] -->|"player_chat 直达 chat"| C1
    C2 -->|"send_directive"| MAIL
    MAIL -->|"owner_directive 唤醒"| W1
    MAIL -. "工具返回体随路附带 _pendingDirectives" .-> W2
    W5 -->|"mc_queue / mc_goal / mc_idle / mc_chat"| EXEC
    W5 -->|"report / ack_directive"| ROUTER
    EXEC -->|"真实执行结果与终态事件"| ROUTER
    ROUTER -->|"audience = chat 或 both"| C1
    ROUTER -->|"audience = worker 或 both"| W1

    classDef chat fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
    classDef server fill:#dcfce7,stroke:#16a34a,color:#14532d;
    classDef worker fill:#ede9fe,stroke:#7c3aed,color:#4c1d95;
    classDef mailbox fill:#fef9c3,stroke:#ca8a04,color:#713f12;
    class C1,C2 chat;
    class ROUTER,EXEC server;
    class W1,W2,W3,W4,W5 worker;
    class MAIL mailbox;
style CHAT fill:#f0f9ff,stroke:#bae6fd,color:#0c4a6e
style SERVER fill:#f0fdf4,stroke:#bbf7d0,color:#14532d
style WORKER fill:#faf5ff,stroke:#d8b4fe,color:#4c1d95
```

`IdleController` 与执行引擎、Worker 的协作见 [4.2 双层闲置控制](#42-双层闲置控制)。

**四条运行规则**

1. **游戏内聊天直达 Chat 层**：`player_chat` 与 `worker_report` 以 `audience="chat"` 到达主对话，保证人设统一；被跟踪玩家上线只提醒 Chat、不改变闲置姿态，离开事件路由到 Worker，不唤醒 Chat。`death` 同步通知 Chat 与 Worker；意外 `disconnected` 只通知 Chat 并等待主人明确指示，不自动重连，显式 `mc_disconnect` 的有意断开不产生恢复唤醒。
2. **指令邮箱不打断任务**：`send_directive` 只写入信箱并使 `revision++`，由 Worker 模型自主选择平滑热改、暂缓或显式强停；桥接 SDK 与服务端插件不会隐式调用 `mc_stop`。
3. **事件驱动而非轮询**：Worker 派发异步任务后即可休眠；`owner_directive`、`goal_*`、`queue_*`、`task_*`、`danger_critical` 等事件经 SSE / Webhook / MCP 通知唤醒，正在连续调用工具时则从 MCP 返回体的 `_pendingDirectives` 随路获知新指令。
4. **双层闲置**：Layer A 的进食、重生避险、溺水自救、危险撤离与遇袭自卫默认常驻，独立于闲置开关；Layer B 的 7 套姿态预设或 Worker 自定义 `IdlePlan` 负责主动闲置，静默 3 分钟（`inactivityWakeupMs`）、背包快满或无活可干时发 `idle_opportunity` 唤醒 Worker 重新设计。

当前宿主实现见 [integrations/dsh-companion-plugin/README.md](../integrations/dsh-companion-plugin/README.md)：DSH 主会话作为 Chat 层，Worker 按任务启动一次性子代理；共享客户端封装与双路 SSE 见 [integrations/companion-bridge/README.md](../integrations/companion-bridge/README.md)。

### 4.2 双层闲置控制

```mermaid
flowchart LR
    REAL["真实工具调用"] -. "beginBusy 抢占并暂停 Layer B" .-> B
    subgraph IDLE["IdleController"]
        A["Layer A 常驻保命反射<br/>自动进食 · 重生避险 · 溺水自救<br/>危险密度撤离 · 遇袭自卫"]
        B["Layer B 主动闲置<br/>7 套姿态预设 / 自定义 IdlePlan"]
        C["Worker 收到 idle_opportunity<br/>按发展阶段 set_plan · persist: true"]
        C --> B
    end
    B -->|"自主任务经 dispatch"| T["同一条确定性执行链路<br/>技能 · 导航 · 生存反射"]
    A -->|"保命动作优先"| T
    T -->|"背包快满 / 无活可干 / 超时<br/>发出 idle_opportunity"| C

    classDef reflex fill:#fee2e2,stroke:#dc2626,color:#7f1d1d;
    classDef plan fill:#ede9fe,stroke:#7c3aed,color:#4c1d95;
    class A reflex;
    class B,C plan;
style IDLE fill:#f8fafc,stroke:#cbd5e1,color:#0f172a
```

---

## 5. 记忆与学习闭环

对应实现：[src/legacy/core/memory/](../src/legacy/core/memory/)、[src/legacy/core/skills/chest-memory.js](../src/legacy/core/skills/chest-memory.js)、[src/legacy/core/world-memory.js](../src/legacy/core/world-memory.js)、[src/legacy/core/experience-memory.js](../src/legacy/core/experience-memory.js) 与 [src/legacy/core/incident-memory.js](../src/legacy/core/incident-memory.js)。

```mermaid
flowchart LR
    subgraph SOURCE["记录来源"]
        W1["任务执行经历<br/>工具 · 目标 · 策略 · 状态"]
        W2["WorldMemory<br/>基地 · 工作站 · 建筑保护区 · 路线"]
        W3["ChestMemory<br/>容器位置与盘点库存"]
        W4["IncidentMemory<br/>受伤 / 死亡现场与危险点"]
        W5["Worker 终态报告<br/>任务摘要 · 教训 · directiveId"]
    end

    EP["EpisodeMemory<br/>execution / report 经历"]
    LEARN["TaskLearning<br/>任务结束时核验实际结果与策略计分"]
    EXP["ExperienceMemory<br/>可复用经验与策略绩效"]

    subgraph HUB["MemoryHub 统一检索"]
        RAG["RagEngine<br/>BM25 + 中英文分词<br/>可选远程 Embedding · RRF 融合<br/>作用域 / 空间 / 时效加权"]
    end

    QUERY["mc_memory / mc_assist(memory)<br/>search · context_pack · episodes · strategy_stats"]
    CTX["短任务或 Worker 的上下文包<br/>相关经验 · 世界事实 · 箱子 · 风险"]

    W1 --> EP
    W5 --> EP
    EP --> LEARN --> EXP
    W2 --> RAG
    W3 --> RAG
    W4 --> RAG
    EXP --> RAG
    QUERY --> RAG
    RAG --> CTX

    classDef source fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
    classDef store fill:#dcfce7,stroke:#16a34a,color:#14532d;
    classDef query fill:#ffedd5,stroke:#ea580c,color:#7c2d12;
    class W1,W2,W3,W4,W5 source;
    class EP,EXP store;
    class LEARN,RAG query;
style SOURCE fill:#f0f9ff,stroke:#bae6fd,color:#0c4a6e
style HUB fill:#fff7ed,stroke:#fed7aa,color:#7c2d12
```

- **成功口径**：只有任务到达终态且实际结果可核验时才计入策略成功；只读预览、仍在执行、取消、跨存档返回、已有足够物品与未核实炉内产物不计成功。`partial` 单列为尝试。
- **策略自适应**：同一作用域、工具、目标与策略的结果聚合为 `performance`；近期结果按 0.9 衰减后进入平滑评分，默认与备选方案都至少积累 3 次样本且备选分数至少领先 0.12 时才切换策略。安全限制与用户显式指定的策略（配方编号、形状等）不会被历史分数覆盖。
- **持久化与降级**：记忆按服务器/存档/维度作用域隔离；远程 Embedding 失败时自动降级为本地 BM25。详细字段和公式见 [docs/agent-architecture.md](agent-architecture.md)。

---

## 6. 模组服兼容数据流

对应实现：[compat-mod/](../compat-mod/)、[src/legacy/core/modded-registry.js](../src/legacy/core/modded-registry.js)、[src/legacy/core/mods/](../src/legacy/core/mods/)、[src/legacy/core/mineflayer-compat.js](../src/legacy/core/mineflayer-compat.js) 与 [docs/headlessmc.md](headlessmc.md)。

```mermaid
flowchart LR
    subgraph SRV["NeoForge 1.21.1 服务端"]
        COMPAT["compat-mod<br/>握手兼容 · 标准箱子菜单 · /mcagent<br/>Lua 端点 · 动态注册表 HTTP"]
        REG[("运行时注册表<br/>模组方块 / 物品 / 实体 / 配方 / 辅助攻略")]
        COMPAT --> REG
    end

    subgraph PROTO["协议端路径 adapted:minecraftagentmux-compat"]
        MARK["MOTD 适配标记<br/>[minecraftagentmux:adapter=...]"]
        MF["MineflayerBackend<br/>+ mineflayer-compat 配方兼容"]
        FETCH["动态注册表同步<br/>SHA-256 快照缓存 cache/registries/"]
        INJECT["modded-registry 注入<br/>方块的 stateId / 硬度 / 工具<br/>物品属性 · 实体 · 配方"]
    end

    subgraph CLIENT["真实客户端路径 headlessmc"]
        HMC["HeadlessMcBackend<br/>启动无头客户端 JVM"]
        BRIDGE["AgentBridgeServer 客户端桥"]
        NORMAL["客户端原生模组同步"]
    end

    UNIFIED["统一 mc_* 工具与高层技能<br/>按当前服务器注册表识别模组内容"]

    COMPAT -->|"Server List Ping 标记 / 登录 / 命令"| MARK --> MF
    MF -->|"拉取注册表 HTTP"| FETCH
    COMPAT -->|"Gzip 导出"| FETCH
    FETCH --> INJECT --> UNIFIED
    REG -->|"真实客户端正常同步"| HMC
    HMC --> NORMAL --> BRIDGE --> UNIFIED

    classDef server fill:#e2e8f0,stroke:#475569,color:#0f172a;
    classDef proto fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
    classDef client fill:#fef3c7,stroke:#ca8a04,color:#713f12;
    classDef unified fill:#dcfce7,stroke:#16a34a,color:#14532d;
    class COMPAT,REG server;
    class MARK,MF,FETCH,INJECT proto;
    class HMC,BRIDGE,NORMAL client;
    class UNIFIED unified;
style SRV fill:#f8fafc,stroke:#cbd5e1,color:#0f172a
style PROTO fill:#f0f9ff,stroke:#bae6fd,color:#0c4a6e
style CLIENT fill:#fffbeb,stroke:#fde68a,color:#713f12
```

- 协议端适配器通过 MOTD 标记、登录结果与 `AdapterRegistry` 命中；`adapted:minecraftagentmux-compat` 仍运行在 `MineflayerBackend` 上，不启动游戏客户端。
- 安装了 `compat-mod` 的 NeoForge 服会通过只读 HTTP 接口导出动态注册表；协议端按 SHA-256 快照缓存并注入运行时，使 `mc_mine` / `mc_craft` / `mc_smelt` / `mc_container` / `mc_inventory` / `mc_world` 等技能能直接识别模组内容。
- 强依赖客户端专有逻辑、原生模组 GUI 或自定义渲染的场景，自动路由回退到 `headlessmc`：由 `AgentBridgeServer` 在真实客户端线程暴露方块、实体、背包、容器、配方、视线与交互 API，再由后端统一映射到 `mc_*` 工具。
- 详细安装与排错见 [compat-mod/README.md](../compat-mod/README.md)、[docs/headlessmc.md](headlessmc.md) 与 [client-mods/baritone-bridge/README.md](../client-mods/baritone-bridge/README.md)。

---

## 7. 维护对照

| 若修改了…… | 优先同步检查 |
| --- | --- |
| 入口端点、MCP 注册、工具集裁剪 | 第 1 节总览与 [docs/tools.md](tools.md)、[docs/agent-architecture.md](agent-architecture.md#mcp-工具集) |
| 探测、适配器、回退或缓存策略 | 第 2 节流程图与 [docs/architecture.md](architecture.md) |
| `dispatch`、`AgentSkills`、队列、`TaskRuntime` 或停止语义 | 第 3 节流程图与 [src/legacy/tools/registry.js](../src/legacy/tools/registry.js)、[src/legacy/core/task-runtime.js](../src/legacy/core/task-runtime.js) |
| 陪伴事件路由、指令邮箱、闲置反射或插件契约 | 第 4 节流程图与 [docs/companion-harness-plugins-plan.md](companion-harness-plugins-plan.md) |
| 记忆域、RAG、计分口径或持久化字段 | 第 5 节流程图与 [docs/agent-architecture.md](agent-architecture.md) |
| 服务端兼容模组、注册表桥或客户端桥 | 第 6 节流程图与 [docs/headlessmc.md](headlessmc.md) |
