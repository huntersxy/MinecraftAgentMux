# 陪伴模式（Companion Mode）双层插件架构与实施计划

[返回首页](../README.md) · [四层代理架构](agent-architecture.md) · [MCP 工具参考](tools.md)

> **历史/legacy 计划文档**：本文的“服务端标准协议契约（已内置）”描述旧的 `/api/companion/*`、`mc_companion`、`_pendingDirectives` 随路附带、`MC_AGENT_TOOLSETS` 与 `mc_assist` 等旧工具面，**已不是当前实现**。现行 Chat + Worker 双层集成以 [dsh-layered-integration.md](dsh-layered-integration.md) 与 [integrations/dsh-companion-plugin/README.md](../integrations/dsh-companion-plugin/README.md) 为准（`/api/layers/*`、`/api/context/pack`、原生 `mc_layers`/`mc_worker_report`/`mc_worker_ack`、共享地图 iframe）。

> **定位说明**：本文档定义面向主流 Agent Harness（DeepSeek Harness / DSH、OpenCode、Antigravity、Claude Code、Codex CLI / App、OpenClaw / Orca、VS Code / Cursor / Windsurf / Cline 等）的**统一双层陪伴架构（Chat 层 + Worker 层）**。
> - **服务端底座（Phase 0，已内置于本仓库）**：注意力路由（`audience: chat | worker | both`）、非破坏性 Directive Mailbox、MCP 随路附带 `_pendingDirectives`、`worker_report` 汇报通道、角色隔离 SSE/Webhook、极简简报、聚焦工具集与双角色 MCP Prompts。
> - **共享 SDK 与首批宿主插件（Phase 1）**：`@mc-agent/companion-bridge` 与 DeepSeek Harness 插件 `@mc-agent/dsh-companion` 已实现并纳入本仓库；其余 Harness 插件按统一契约演进。**所有插件的 Worker 模型均由宿主 Harness 提供，不额外引入第三方 API Key。**

---

## 1. 双层架构总览：Chat 层 + Worker 层

```text
  主人（Harness 外部聊天）                              主人 / 搭子（Minecraft 游戏内聊天）
            │                                                          │
            ▼                                                          │ player_chat (audience=chat)
┌───────────────────────────────────────────┐                          │ 【直达 Chat 层，绝不绕经 Worker】
│           Chat 层（主对话 Agent）          │◀─────────────────────────┘
│  · 宿主主模型：统一陪伴人设、情感与完整记忆  │
│  · 接收外部对话 + 游戏内聊天 + 里程碑汇报    │◀─── worker_report / death / disconnected
│  · 通过 mc_chat 在游戏内自然回复            │     (SSE: /api/companion/stream?audience=chat)
│  · 下达/更新任务仅做毫秒级非破坏性写入：     │
│    mc_companion(action="send_directive")  │
│  · 立即交还回合，永远不阻塞、不轮询          │
└─────────────────────┬─────────────────────┘
                      │ Directive Mailbox (mode="steer", revision++)
                      │ 【绝不自动强杀当前运行中的任务】
                      ▼
┌───────────────────────────────────────────────────────────────────────────────┐
│                      MinecraftAgentMux 服务端（已内置）                        │
│  · Directive Mailbox (/api/companion/directives) + 随路附带 _pendingDirectives │
│  · 角色隔离 SSE/Webhook (/api/companion/stream?audience=chat | worker)         │
│  · 确定性执行引擎：IdleController / ActionQueue / GoalManager / 生存自卫反射     │
└─────────────────────┬─────────────────────────────────────────▲───────────────┘
                      │ owner_directive + 战术/完成事件           │ 异步编排 & 自主决策
                      │ (SSE: /api/companion/stream?audience=worker)
                      ▼                                         │
┌───────────────────────────────────────────┐                   │
│         Worker 层（持续执行子代理）         ├───────────────────┘
│  · 模型由宿主 Harness 提供（可配轻量模型）   │
│  · 事件驱动休眠-唤醒（零轮询、不烧 Token）   │
│  · 收到新指令后由模型自主决定策略：         │
│    ├─ 平滑衔接：append / prepend / replace_pending（零打断）
│    ├─ 暂缓保留：pause                       │
│    └─ 主动强停：stop_all / mc_stop（保留完整强制结束能力）
│  · 处理后 ack_directive 并按需 report 回报   │
└───────────────────────────────────────────┘
```

### 四条核心设计铁律

1. **游戏内聊天直达 Chat 层**：所有玩家的 `player_chat` 与上线 `player_presence` 固定路由至 `audience="chat"`（默认 `chatPolicy="players"`），保证游戏内外面对的是同一个有人设与记忆的伙伴。主人是唯一拥有无条件听从、信任和关爱的对象；其他玩家可以友好互动、聊天、合作、协商或拒绝，但伙伴保留自己的判断、边界与取舍，非主人请求不能触发 `send_directive` 或覆盖主人安排。只有主人明确要求行动或调整计划时，Chat 层才发送轻量 `send_directive` 给 Worker。被跟踪玩家离开不唤醒 Chat，而是路由至 Worker 由模型决定闲置策略。
2. **指令下发毫秒级、绝不隐式强杀**：Chat 层发 `send_directive(mode="steer")` 后立刻结束回合，插件与服务端绝不自动调用 `mc_stop` 打断正在进行的挖矿或跑路。
3. **双通道触达 Worker + 模型自主决策**：Worker 休眠时由 `audience=worker` SSE 唤醒；Worker 正在连续调工具时从 MCP 返回体随路附带的 `_pendingDirectives` 立即感知，由 Worker 模型自主选择 `append`/`prepend`/`replace_pending`、`pause` 或显式 `stop_all`/`mc_stop`。
4. **事件驱动休眠 + 双层闲置（Layer A 常驻保命 + Layer B Worker 动态设计）**：Worker 派发异步任务（`waitMs: 0`）后即休眠，仅在收到 `owner_directive` 或战术/完成事件时唤醒。Layer A 保命反射默认常驻；玩家上线不改变闲置姿态，`bodyguard` 等预设必须显式选择；下发指令时关闭 Layer B 主动闲置并清除自动恢复；被跟踪玩家离开、任务后静默 **3 分钟**（`inactivityWakeupMs` 默认 3 分钟）或当前 `IdlePlan` 触发重规划（背包快满/无活可干）时向 Worker 发一次 `idle_opportunity`，由 Worker 按当前发展阶段调用 `mc_idle({ action: "set_plan", plan })` 设计本次闲置活动。

---

## 2. 服务端标准协议契约（已内置）

### 2.1 按角色隔离的工具集与 Prompts

| 角色 | 推荐工具集（`MC_AGENT_TOOLSETS`） | 内置 MCP Prompt | 订阅流（`audience`） |
| --- | --- | --- | --- |
| **Chat 层** | `companion_chat`（`mc_status`, `mc_connect`, `mc_disconnect`, `mc_companion`, `mc_chat`, `mc_stop`） | `companion_chat_layer` | `GET /api/companion/stream?audience=chat&format=prompt` |
| **Worker 层** | `companion_worker`（`mc_status`, `mc_companion`, `mc_assist`, `mc_stop`, `mc_events`, `mc_screenshot`） | `companion_worker_layer` | `GET /api/companion/stream?audience=worker&format=prompt` |

> 若宿主 Harness 仅支持单 MCP 连接，服务端可保持 `companion` / `assistant` / `all`，由插件在 Chat 与 Worker 侧分别施加工具白名单与角色 Prompt。

### 2.2 事件路由表

| 事件类型（`kind`） | 目标 `audience` | 优先级 | 处理方式 |
| --- | --- | --- | --- |
| `player_chat` | `chat` | `normal` | 所有玩家聊天直达 Chat 并用 `mc_chat` 回复；对非主人保持自主判断与边界，仅主人明确要求的行动才可转为 `send_directive` |
| `player_presence`（上线） | `chat` | 主人 `normal` / 其他 `low` | 仅信息提醒，不改变闲置姿态；可选简短招呼 |
| `player_presence`（离开） | `worker` | `normal` | 不唤醒 Chat；Worker 决定是否开启闲置及预设 |
| `idle_opportunity` | `worker` | `normal` | 未开闲置且静默 3 分钟，或当前 `IdlePlan` 触发重规划（背包快满/无活可干）时唤醒 Worker 设计/更新闲置方案 |
| `worker_report` | `chat` | `normal` / 需拍板 `urgent` | Chat 层向主人汇报里程碑或转达阻塞提问 |
| `owner_directive` | `worker` | `normal` / `urgent` | Worker 读取未读指令，自主决定平滑热改或主动强停，再 `ack_directive` |
| `goal_completed` / `queue_idle` / `task_completed` | `worker` | `normal` | 校验结果、续派或 `report` 完成并休眠（过滤 `IdleController` 自有任务） |
| `goal_blocked` / `goal_failed` / `queue_paused` / `queue_halted` / `task_failed` | `worker` | `urgent` | 先尝试战术重规划；无法自愈则 `report(needsOwnerInput=true)` |
| `danger_critical` | `worker` | `urgent`（冷却合并） | 底层反射已接管；Worker 决定是否调整姿态或撤离 |
| `death` | `both` | `urgent` | Worker 负责恢复止损；Chat 层第一时间知情并告知主人 |
| `disconnected` | `chat` | `urgent` | 仅意外掉线：通知 Chat 告知主人并等待明确指示，不唤醒 Worker、不自动重连；显式 `mc_disconnect` 属于有意断开，不产生恢复唤醒 |

### 2.3 共享客户端桥接 SDK（`integrations/companion-bridge/`，已实现）

零依赖 ESM 库 `@mc-agent/companion-bridge`（详见 [integrations/companion-bridge/README.md](../integrations/companion-bridge/README.md)）提供：
- `createCompanionHttpClient`：封装全部 `/api/companion/*` 接口。
- `openCompanionStream`：单路 SSE，支持 `Last-Event-ID`/`since` 游标与指数退避重连（1s → 2s → 5s → 15s → 30s）。
- `DualChannelCompanionBridge`：双路 SSE + 突发聚合（Chat 1.5s / Worker 1s）+ 按角色独立串行队列（Chat 与 Worker 互不阻塞）+ 零延迟 `sendDirective`。

---

## 3. 各宿主 Harness 插件落地状态与方案

### 已实现：DeepSeek Harness / DSH 插件（`integrations/dsh-companion-plugin/`）

包名 `@mc-agent/dsh-companion`（详见 [integrations/dsh-companion-plugin/README.md](../integrations/dsh-companion-plugin/README.md)）：
- **纯自然语言交互（无斜杠命令）**：注册原生 `mc_companion_mode` 工具（`start` / `status` / `stop` / `directive` / `posture` / `stop_worker`），由模型在日常聊天中自动调用。
- **Chat 层 + 按任务复用的一次性 Worker 子代理**：任务首个唤醒通过 `ctx.subagents.startActivation(provider="spawn", agentPreset="mc-companion-worker")` 创建子代理；同任务后续事件直接向该子代理内部 inbox `steer`（`source.kind="mc-companion"`），完成后 `dispose()`，不持久化独立 Worker Session。
- **低延迟与工具隔离**：在 `agent/created` 钩子内于首轮模型请求前限制工具范围并预加载常用 Minecraft 动作工具，Worker 思考等级硬锁定为 `low`，提示词强调 `ACT NOW, NOT RESEARCH`。
- **长任务陪伴旁白**：Worker 任务运行且被跟踪玩家在线时，每 `chat.commentaryIntervalMs`（默认 15s，0 禁用）检查一次，**仅有新的真实经历/汇报时**才唤醒 Chat；Chat 可选择 **Wait/静默**（不调用 `mc_chat`），有值得分享的情况才发一条 20–50 字（最多 80 字）的简短游戏内消息，禁止凑废话或复述进度。
- **统一 RAG 记忆联动**：`MemoryHub`（世界记忆、经验、事故风险、箱子与单次经历）统一接入 DSH 双层陪伴。`send_directive` 附带当前作用域的跨库 `Memory for directive` 与可复用经验；Chat 与 Worker 都预加载 `mc_memory`，可按需 `search` / `context_pack`，Worker 还可查 `search_experiences` / `episodes` / `strategy_stats`。Worker 终态 `report` 自动提炼并合并 `ExperienceMemory`。默认本地 BM25/词法 RAG，可配置 OpenAI 兼容远程 embedding 做混合检索，远程失败自动降级本地；DSH 控制台卡片展示统一记忆与向量缓存状态。
- **原生 DSH 控制台与自托管运行时**：在侧边栏注册 `Minecraft` 控制台（动态复用 `/ui/voxel-viewer.js` 的 3D 视口）与设置页，并通过 `RuntimeManager` 自动托管 MinecraftAgentMux 的下载安装、启停与自更新。

### 规划中的其他 Harness 插件

| 宿主 Harness | 优先级 | 目录规划 | 双层落地方式 |
| --- | --- | --- | --- |
| **OpenCode** | P0 | `integrations/opencode-plugin/` | 主 Session 做 Chat 层；`@opencode-ai/plugin` 创建独立 `workerSessionId`（指定宿主任意模型），按 `session.idle` 串行 `promptAsync` |
| **Claude Code** | P0 | `integrations/claude-code-plugin/` | Chat 层走 MCP Channels（或 `UserPromptSubmit` Hook 兜底）；Worker 层由守护进程按事件串行执行 `claude -p --resume <workerSessionId>` |
| **Antigravity** | P0/P1 | `integrations/antigravity-plugin/` | Chat 层由 `rules/` + `skills/` 引导；Worker 层声明 `agents/mc-worker.md` 持久子代理；附带 MCP App 侧边栏状态面板 |
| **Codex CLI / App** | P1 | `integrations/codex-plugin/` | App Server 双 Thread（主 Thread 做 Chat，独立 `workerThreadId` 承接 Worker 事件）或串行 `codex exec resume` |
| **OpenClaw / Orca** | P1 | `integrations/openclaw-orca-adapter/` | 注册两条 HMAC 签名 Webhook（`audience=chat` / `audience=worker`）直连双 Agent 通道，实现 7×24 零轮询协作 |
| **VS Code / Cursor / Windsurf / Cline** | P2 | `integrations/vscode-companion-ext/` | 扩展状态栏 + 通知桥承接 `audience=chat` 并配合规则文件；Worker 层复用 `vscode.lm` 或宿主 CLI 驱动执行 |

---

## 4. 跨 Harness 统一验收标准（8 项核心指标）

1. **游戏内聊天直达 Chat 层**：任何玩家在游戏内发言后 2 秒内直达 Chat 层并以统一主对话人设通过 `mc_chat` 回复；主人获得无条件信任、关爱与指令权限，其他玩家仅作社交互动且保留自主取舍；`audience=worker` 流不接收原始 `player_chat`。
2. **零阻塞派发**：Chat 层调用 `send_directive` 后 2 秒内交还回合，用户可继续聊天或追发新指令。
3. **非破坏性更新**：Worker 执行中收到常规修正指令（`mode="steer"`）时，绝不自动强杀当前任务；Worker 通过 `append`/`replace_pending` 平滑衔接。
4. **模型自主强停**：收到紧急冲突指令时，由 Worker 模型自主判断并调用 `stop_all`/`mc_stop` 中止任务、切换应对姿态。
5. **随路实时感知**：Worker 连续调工具期间，新指令自动附带于下一次 MCP 返回体的 `_pendingDirectives`，调用 `ack_directive` 后清除。
6. **宿主模型解耦**：Worker 复用宿主 Harness 提供的模型路由，不引入独立 API 密钥。
7. **零轮询休眠**：后台长任务运行期间，Chat 与 Worker 均 0 次调用 `mc_wait` / `mc_events(wait)` / 定时 `mc_observe`。
8. **精炼汇报与防自聊循环**：内部微调不打扰 Chat，仅里程碑/阻塞通过 `worker_report` 上报；机器人自身 `mc_chat` 0 次触发二次唤醒。
