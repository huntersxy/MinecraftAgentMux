# 项目流程图

[返回首页](../README.md) · [系统架构与路由](architecture.md) · [四层代理架构](agent-architecture.md) · [MCP 工具参考](tools.md)

本页用 Mermaid 流程图梳理 MinecraftAgentMux 当前实现的关键链路。图中节点标注了核心模块或源码位置，便于从图反查代码；实线表示调用或数据流，虚线表示事件、上下文或异步反馈。

> GitHub、GitLab 与多数 Markdown 预览器可直接渲染 Mermaid。

---

## 1. 全景总览

```mermaid
flowchart TB
    subgraph ENTRY["接入层"]
        direction LR
        MCP["MCP 客户端<br/>Streamable HTTP /mcp"]
        HTTP["HTTP 服务与 WebUI<br/>/ui · /api/* · /api/layers/*"]
        CLI["CLI<br/>node src/index.ts serve"]
        HOST["陪伴宿主插件<br/>DSH 插件 / Codex 插件"]
    end

    REG["工具注册表与运行时<br/>src/tools/ · Zod · Audience Profile"]
    APP["应用装配与会话中枢<br/>SessionManager · SessionRuntime<br/>CompanionRuntime"]

    subgraph CONTROL["领域模块与控制"]
        direction LR
        DOM["领域入口与预设<br/>mc_fishing · 声明式 / 沙箱预设"]
        ACQ["采集与建造<br/>acquisition · building · inventory"]
        NAV["统一导航与反射<br/>navigation · reflex · idle"]
    end

    subgraph STATE["感知 · 上下文 · 记忆"]
        direction LR
        PERC["PassivePerceptionRuntime<br/>WorldModel · ContextBroker · MapService"]
        MEM["MemoryHub<br/>BM25 + 可选 Embedding · RRF"]
        DB[("SQLite (node:sqlite)<br/>memory · atlas · presets · sync")]
        ROUTE["探测与自动路由<br/>src/runtime/session/"]
    end

    subgraph GAME["游戏连接与执行层"]
        direction LR
        MF["MineflayerBackend<br/>协议机器人 + compat 适配"]
        HMC["HeadlessMcBackend<br/>真实无头客户端 + AgentBridgeServer"]
        COMPAT["compat-mod 服务端模组<br/>/context/v1/* · 注册表 HTTP · Lua"]
        SERVER[("Minecraft 服务器<br/>原版 / Paper / NeoForge 1.21.1")]
    end

    MCP --> REG
    HTTP --> REG
    CLI --> APP
    HOST -->|"REST + SSE"| HTTP
    REG --> APP
    APP --> DOM
    APP --> ACQ
    APP --> NAV
    APP --> PERC
    APP --> MEM
    APP -->|"connect / probe"| ROUTE
    PERC --> PG
    MEM --> PG
    DOM --> PG
    ACQ --> MF
    ACQ --> HMC
    NAV --> MF
    NAV --> HMC
    ROUTE -->|"mineflayer / adapted:*"| MF
    ROUTE -->|"headlessmc"| HMC
    MF -->|"Minecraft 协议"| SERVER
    HMC -->|"客户端连接"| SERVER
    MF -. "动态注册表 / 上下文" .-> COMPAT
    COMPAT --- SERVER

    classDef entry fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e;
    classDef core fill:#ffedd5,stroke:#ea580c,color:#7c2d12;
    classDef orchestration fill:#ede9fe,stroke:#7c3aed,color:#4c1d95;
    classDef state fill:#dcfce7,stroke:#16a34a,color:#14532d;
    classDef game fill:#fef3c7,stroke:#ca8a04,color:#713f12;
    classDef server fill:#e2e8f0,stroke:#475569,color:#0f172a;
    class MCP,HTTP,CLI,HOST entry;
    class REG,APP core;
    class DOM,ACQ,NAV orchestration;
    class PERC,MEM,PG,ROUTE state;
    class MF,HMC,COMPAT game;
    class SERVER server;
```

**主链路速记**：接入层（MCP / HTTP / CLI / 宿主插件）→ 工具注册表与 Zod 校验 → `SessionManager` / `SessionRuntime` → 领域模块与能力检查 → 当前活动后端 → 游戏服。

---

## 2. 连接与自动路由流程

实现位于 `src/app/session-manager.ts` 与 `src/runtime/session/`。

```mermaid
flowchart TD
    A["connect / probe 请求<br/>host:port · mode · username / auth · version"] --> B{"同服、同账号、同模式<br/>且当前会话仍在世界中？"}
    B -- "是（非强制重连/重探）" --> REUSE["幂等复用活动会话<br/>返回 reused: true"]
    B -- "否" --> C{"mode = auto 且存在有效缓存？<br/>未过期 · 版本匹配 · 已做登录探测"}
    C -- "是" --> D["读取 ServerCache 并重新执行 decideMode<br/>fromCache: true"]
    C -- "否" --> E["probeServer<br/>Server List Ping + 可选协议登录探测"]
    E --> F["decideMode 决策<br/>手动指定 / 适配标记 / 登录结果 / HeadlessMC 可用性"]
    D --> F
    F --> G{"得到可用 mode / backend？"}
    G -- "否" --> ERR["返回结构化错误<br/>SERVER_UNREACHABLE / MODE_NOT_AVAILABLE"]
    G -- "是" --> H["切换会话：清理原会话<br/>BackendRegistry.create + connect"]
    H --> I{"连接成功且玩家进入世界？"}
    I -- "是" --> OK["装配 SessionRuntime<br/>返回 mode / backend / capabilities"]
    I -- "否" --> J{"本次决策来自缓存<br/>且是首次尝试？"}
    J -- "是" --> K["清理失败后端 · 使缓存失效<br/>强制重新探测"] --> E
    J -- "否" --> ERR2["抛出结构化连接失败<br/>记录 routing 证据"]
    F -. "自动路由成功" .-> CACHE[("ServerCache<br/>run/state/server-cache.json")]
```

---

## 3. 工具调用与执行管道

实现位于 `src/tools/` 与 `src/runtime/tools/`。

```mermaid
flowchart TD
    A["MCP / REST / 宿主插件调用 mc_* 工具"] --> B["Zod 入参校验<br/>src/tools/definitions/"]
    B --> C["ToolRuntime.invoke<br/>Audience Profile 权限检查"]
    C --> D["ActionContext + 能力预检<br/>signal · deadlineMs · session"]
    D --> E{"工具类别"}
    E -- "基础原语（15）" --> F["mc_status / observe / chat / move<br/>look / use / attack / dig / click / screen / inventory"]
    E -- "进阶语义（6）" --> G["mc_search / get / craft / smelt<br/>mc_goto / mc_follow"]
    E -- "动态领域入口" --> H["mc_&lt;category&gt;<br/>PresetRegistry（声明式 / 沙箱预设）"]
    F --> I["SessionBackendAdapter<br/>MineflayerBackend / HeadlessMcBackend"]
    G --> I
    H -. "白名单调用工具" .-> C
    I --> O["结构化结果 / 错误码<br/>image/png 多内容块（map_image）"]
```

---

## 4. DSH 双层陪伴协作

实现位于 `src/modules/companion/`、`src/interfaces/http/layer-api.ts` 与 `integrations/dsh-companion-plugin/`。

```mermaid
flowchart TD
    subgraph CHAT["Chat 层（DSH 主会话 · 唯一对玩家发言）"]
        C1["接收游戏内聊天 / Worker 汇报 / 主人对话"]
        C2["mc_chat 回复 · mc_layers 下发 directive"]
        C1 --> C2
    end

    subgraph SERVER["MinecraftAgentMux 服务端"]
        MAIL[("Directive Mailbox<br/>/api/layers/directives")]
        ROUTER["CompanionRuntime<br/>/api/layers/stream SSE<br/>chat · worker · plugin"]
        CTX["ContextBroker<br/>/api/context/pack"]
    end

    subgraph WORKER["Worker 层（任务级一次性子代理）"]
        W1["事件驱动唤醒（audience = worker）"]
        W2["执行 18 个静态工具 + 领域入口<br/>禁止 mc_chat / mc_connect / mc_disconnect"]
        W3["mc_worker_report · mc_worker_ack"]
        W1 --> W2 --> W3
    end

    GAME["游戏事件（game-event-bridge）"] -->|"player_chat"| ROUTER
    C2 -->|"POST /api/layers/directives"| MAIL
    MAIL -->|"owner_directive"| ROUTER
    ROUTER -->|"chat SSE"| C1
    ROUTER -->|"worker SSE"| W1
    W3 -->|"POST /api/layers/reports"| ROUTER
    CTX -. "ContextPacket" .-> ROUTER
```

---

## 5. 维护对照

| 若修改了…… | 优先同步检查 |
| --- | --- |
| 入口端点、MCP 注册、工具 profile | 第 1、3 节与 [docs/tools.md](tools.md) |
| 探测、适配器、回退或缓存策略 | 第 2 节与 [docs/architecture.md](architecture.md) |
| 双层事件路由、指令邮箱或插件契约 | 第 4 节与 [docs/dsh-layered-integration.md](dsh-layered-integration.md) |
| 感知、地图缓存或 SQLite 存储 | [docs/perception-context-atlas-design.md](perception-context-atlas-design.md) |
