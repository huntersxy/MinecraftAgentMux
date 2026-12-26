# DSH 双层入口与 MinecraftAgentMux 融合设计（Chat + Worker）

[返回首页](../README.md) · [感知与地图](perception-context-atlas-design.md) · [工具层设计](tool-layer-redesign.md) · [架构状态](architecture-redesign.md) · [插件 README](../integrations/dsh-companion-plugin/README.md)

> 当前状态：服务端层接口（`/api/layers/*`、`/api/context/pack`、`/api/presets*`、`/api/map/*`）与 `integrations/dsh-companion-plugin/` 均已实现，仍待真实 DSH 宿主 + 真实游戏会话端到端联调。

## 1. 不可改变的双层不变量

- **Chat 层** = DSH 主会话（当前与主人的对话），是**唯一面向玩家说话**的层（通过 `mc_chat`）；负责陪伴对话、理解主人意图、决定是否下发指令、读取上下文与汇报。
- **Worker 层** = 任务级一次性子代理：在任务首个 Worker 唤醒时启动；同一任务后续事件 `steer` 到同一个 Worker；任务完成/强停/空闲 TTL 到期/插件卸载时销毁。
- **Directive Mailbox**：Chat 通过非破坏性指令邮箱向 Worker 传令，绝不自动强杀当前任务；Worker 自主决定 `append` / `prepend` / `replace_pending` / `pause` / 显式 `stop_all`，处理后 ack 并 report。
- **人设与忠诚**：机器人只有一个人格；对主人信任、服从、回应，其他玩家可聊天互动但不能下指令或覆盖主人安排。
- **安全边界**：Worker 不调用 `mc_chat`、不直接对玩家说话；意外掉线只通知 Chat，由主人在明确要求后才 `mc_connect`，不自动重连。

## 2. 总体数据流

```text
          协议事件 / 适配器 mod / 记忆先验 / 任务结果
                          │
                          ▼
            MinecraftAgentMux 服务端（单会话游戏连接）
   PerceptionRuntime ─ WorldModel ─ Atlas(PG) ─ ReflexEngine ─ TaskRuntime ─ MemoryHub
        │                  │                     │
        │ ContextBroker    │ 事件路由             │ 高优先级威胁自动抢占/响应
        ▼                  ▼                     ▼
  ContextPacket(chat)  ContextPacket(worker)   ContextPacket(reflex/plugin)
        │                  │                     │
        ▼                  ▼                     ▼
   DSH Chat 层  ──指令邮箱/HTTP──▶  DSH Worker 层（一次性子代理）
        ▲                             │  使用工具面执行游戏动作
        │◀──── worker_report ────────┘
        │
        └─ DSH 插件页面（地图 / 上下文 / 任务状态 / 预设）─ HTTP API
```

服务端拥有游戏会话、感知、世界模型、记忆、任务和工具；DSH 插件拥有 DSH 侧的绑定、SSE 消费、Worker 生命周期与上下文注入。插件不复制领域逻辑，服务端也不依赖 DSH 内部实现。

## 3. 工具面与控制面分配

工具面由 **21 个静态工具（基础 15 + 进阶 6）+ 动态领域入口 `mc_<category>`** 组成，profile 由定义元数据自动导出：

- **Chat profile**：`mc_status`、`mc_observe`、`mc_chat`、`mc_wait`（及按需加载的连接生命周期工具）。陪伴控制通过 DSH 原生工具 `mc_layers` 调用服务端 `/api/layers/*`。
- **Worker profile**：基础 15 去掉 `mc_chat` / `mc_connect` / `mc_disconnect` + 进阶 6（共 18 个静态工具），领域入口经 `/mcp` `tools/list` 动态发现并按需加载；硬禁止 `mc_chat`、`mc_connect`、`mc_disconnect`。Worker 原生汇报/回执工具为 `mc_worker_report` / `mc_worker_ack`。
- **插件页面**：仅消费只读 HTTP API（`/api/layers/*`、`/api/context/pack`、`/api/presets*`、`/api/map/*`）并嵌入共享地图 `iframe`（`/ui/index.html?embed=1`）。

## 4. 上下文注入与事件路由

`ContextBroker` 按 `ContextAudience` 组装 `ContextPacket`（含来源、置信度、新鲜度、预算与裁剪信息）：

- **Chat 受众（短摘要）**：主人状态、近期显著变化、当前 Worker 状态、上次汇报要点与相关记忆提示；事件驱动注入，不要求反复轮询 `mc_observe`。
- **Worker 受众（任务上下文）**：指令文本、目标/队列/任务状态、自身与主人状态、热点/地点、威胁板、相关记忆与可用领域入口。
- **reflex**：内部只消费 `ThreatBoard` 高优先级信号，不经过对话模型。
- **plugin**：完整上下文包用于控制台展示与调试。

| 事件 | 去向 |
| --- | --- |
| `player_chat`、`player_presence`、`worker_report` | Chat（附带 chat `ContextPacket`） |
| `owner_directive`、`goal_*`、`queue_*`、`task_*`、`idle_opportunity`、`danger_*` | Worker（附带 worker `ContextPacket`） |
| `death` | Chat + Worker |
| 意外 `disconnected` | 仅 Chat（不自动重连） |
| 感知显著事件 | 按严重度路由到 Chat / Worker / reflex，并写入记忆 |

## 5. 服务端层间 HTTP / SSE 接口

实现位于 [src/interfaces/http/layer-api.ts](../src/interfaces/http/layer-api.ts) 与 [layer-stream.ts](../src/interfaces/http/layer-stream.ts)：

- `GET /api/layers/status`、`POST /api/layers/chat/bind`、`POST /api/layers/posture`
- `POST/GET /api/layers/directives`、`POST /api/layers/directives/ack`
- `POST /api/layers/reports`、`POST /api/layers/worker/stop`
- `GET /api/layers/stream?audience=chat|worker|plugin`（支持 `Last-Event-ID` 重连补发，心跳 15s）
- `GET /api/context/pack?audience=...`
- `GET /api/presets`、`GET /api/presets/:category/:name`、`POST /api/presets`

## 6. 当前边界

- 插件运行管理器已切到 `src/index.ts serve`（`FUTURE_RUNTIME_ENTRY` 为兼容别名）。
- 协议轮询桥已接入 `WorldModel`，`reflex` 与 `idle` 已默认挂载，`game-event-bridge` 已将游戏事件即时推送到 `WorldModel` 并转发至 Companion。
- 周期状态/方块采样仍为低频轮询；真实 DSH 宿主 + 真实游戏会话的完整端到端联调尚待进行。
