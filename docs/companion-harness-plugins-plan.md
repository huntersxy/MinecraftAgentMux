# 陪伴模式（Companion Mode）主流 Agent Harness 双层插件实施计划（Chat 层 + Worker 层）

[返回首页](../README.md) · [代理架构](agent-architecture.md) · [MCP 工具参考](tools.md)

> **定位说明**：本计划书定义了面向主流 Agent Harness（DeepSeek Harness / DSH、OpenCode、Claude Code、Codex CLI / App、Antigravity、OpenClaw / Orca、VS Code / Cursor / Windsurf / Cline 等）的**统一双层陪伴插件架构（Chat 层 + Worker 层）**。
> - **服务端底座（Phase 0，已在本仓库实现）**：`MinecraftAgentMux` 内置了注意力路由（按 `audience: chat | worker | both` 精准分流）、非破坏性指令收件箱（Directive Mailbox）、工具随路附带（`_pendingDirectives`）、Worker 汇报通道（`worker_report`）、极简简报、过滤后 SSE/Webhook 推送、以及 Chat/Worker 双角色 MCP Prompts 与聚焦工具集。
> - **目标 Harness 插件（Phase 1–3，本计划书覆盖）**：各插件在目标 Harness 内实现极薄的 Chat 接入层与 Worker 子代理托管层（**Worker 所用模型完全由宿主 Harness 提供**，不额外引入独立 API Key）。

---

## 1. 总体双层架构：Chat 层（主对话） + Worker 层（持续执行子代理）

```text
  主人（Harness 外部聊天）                              主人 / 搭子（Minecraft 游戏内聊天）
            │                                                          │
            ▼                                                          │ player_chat (audience=chat)
┌───────────────────────────────────────────┐                          │ 【直达 Chat 层，绝不绕经 Worker】
│           Chat 层（主对话 Agent）          │◀─────────────────────────┘
│  · 宿主主模型：统一陪伴人设、情感与完整记忆  │
│  · 接收 Harness 对话 + 游戏内聊天 + 里程碑汇报│◀─── worker_report / death / disconnected
│  · 通过 mc_chat 在游戏内自然回复            │     (SSE: /api/companion/stream?audience=chat)
│  · 下达/更新任务只做毫秒级非破坏性写入：     │
│    mc_companion(action="send_directive")  │
│  · 立即交还回合，永远不阻塞、不轮询          │
└─────────────────────┬─────────────────────┘
                      │ Directive Mailbox (mode="steer", revision++)
                      │ 【绝不强制结束当前运行中的任务】
                      ▼
┌───────────────────────────────────────────────────────────────────────────────┐
│                      MinecraftAgentMux 服务端（已内置）                        │
│  · Directive Mailbox (/api/companion/directives) + 工具随路附带 _pendingDirectives│
│  · 角色隔离 SSE/Webhook (/api/companion/stream?audience=chat | worker)         │
│  · 确定性执行引擎：IdleController / ActionQueue / GoalManager / 生存自卫反射     │
└─────────────────────┬─────────────────────────────────────────▲───────────────┘
                      │ owner_directive + 战术事件               │ 异步编排 & 自主决策
                      │ (SSE: /api/companion/stream?audience=worker)
                      ▼                                         │
┌───────────────────────────────────────────┐                   │
│         Worker 层（持续执行子代理）         ├───────────────────┘
│  · 模型由宿主 Harness 提供（可配高性价比模型）│
│  · 事件驱动休眠-唤醒（绝不忙等轮询烧 Token） │
│  · 看到新指令后由模型自主选择策略：         │
│    ├─ 平滑衔接：append / prepend / replace_pending（当前步零中断）
│    ├─ 暂缓保留：pause                       │
│    └─ 主动强停：stop_all / mc_stop（保留强制结束能力，完全由模型自主选择）
│  · 处理完调用 ack_directive + report 汇报   │
└───────────────────────────────────────────┘
```

### 1.1 为什么必须坚持这 4 条铁律

1. **游戏内聊天（`player_chat`）必须直达 Chat 层**：
   - 主人在 Harness 聊天窗说话和在 Minecraft 游戏内打字，面对的应该是**同一个有人设、有完整上下文记忆的伙伴**。
   - 若让低成本 Worker 模型直接接管游戏内聊天，会导致“外面聊着 A、游戏里回着像陌生机器人 B”的割裂感。
   - 因此 `mc-agent` 服务端已将 `player_chat`（及上线 `player_presence`）硬性路由至 `audience: "chat"`：Chat 层直接用 `mc_chat` 保持人设回话；如果聊天里包含行动需求或计划调整，再由 Chat 层发一条轻量 `send_directive` 给 Worker 执行。**离开事件不再唤醒 Chat**（已离线的玩家看不到游戏内回复），但会向 Worker 发送 `player_presence(action="left")` 唤醒，由 Worker 模型自行决定是否进入闲置模式以及选择哪种闲置预设。被跟踪玩家上线时，服务端会自动把 `posture` 切为 `bodyguard` 并启用闲置；玩家下发 `send_directive` 时，服务端自动关闭闲置并清除自动恢复，任务结束后不会自动恢复贴身守卫，只有模型可以显式重新启用。若未处于闲置模式且连续 30 分钟没有任何活动，服务端向 Worker 发送一次 `idle_opportunity` 唤醒（默认 30 分钟，`inactivityWakeupMs` 可配置），由模型决定。
2. **指令更新要极快，且绝不自动强制结束当前任务**：
   - 主人中途发新指令（无论在 Harness 里说还是在游戏内打字），Chat 层在毫秒内调用 `mc_companion(action="send_directive", text="...", mode="steer")`（或插件直接 `POST /api/companion/directives`），然后**立刻结束 Chat 回合**。
   - 该操作**绝不自动调用 `mc_stop` 或取消当前队列**。正在挖最后两块铁矿或走回基地的机器人继续稳稳执行。
3. **双通道即时触达 Worker + 由模型自主控制软更新 / 强制结束**：
   - **Worker 休眠中**：`mc-agent` 立刻推送 `owner_directive` 到 `audience=worker` SSE 流，由插件唤醒 Worker。
   - **Worker 正在连续调工具中**：`mc-agent` 在 MCP 工具返回值中自动随路附带 `_pendingDirectives`（仅存在未读指令时附加，平时 0 字节开销），Worker 下一步推理立刻可见，无需等整轮任务结束。
   - **自主决策权在模型手中**：Worker 模型结合当前进度自主判断：
     - 顺路/补充 → `mc_companion(action="update", operation="append" | "prepend" | "replace_pending")`（当前动作零打断）
     - 暂缓保存现场 → `mc_companion(action="update", operation="pause")`
     - 冲突/紧急取消 → **保留完整强制结束能力**，由 Worker 模型主动调用 `mc_companion(action="update", operation="stop_all")` 或 `mc_stop`（极端紧急时 Chat 层也保留可选 `mc_stop`，同样由模型自主选择而非插件写死强杀）。
4. **Worker 也是事件驱动的，不烧宿主 Token**：
   - Worker 派发完 `mc-agent` 异步技能（`waitMs: 0`）后立刻进入休眠，底层物理移动、挖掘、吃东西、防怪由 `mc-agent` 确定性运行时负责；只在收到 **新 `owner_directive`** 或 **战术/完成事件（`goal_blocked`/`goal_failed`/`queue_paused`/`queue_halted`/`danger_critical`/`death`/`goal_completed`/`queue_idle`/`task_completed`/`task_failed`）** 时唤醒一次短推理。`queue_idle` 与 `task_completed` 为 `normal` 优先级（不会被 Worker 的 normal SSE 阈值滤掉），而 `IdleController` 自有的导航任务完成事件由 Companion 按 taskId 过滤，不会打扰 Worker。

---

## 2. 服务端已就绪的双层协议契约（Shared Bridge Contract）

所有目标 Harness 插件都复用以下已内置于 `MinecraftAgentMux` 的标准接口，插件层自身保持极薄。

### 2.1 按角色隔离的 MCP 工具集与 Prompts（已实现）

| 角色 | 推荐 MCP 工具集（`MC_AGENT_TOOLSETS`） | 内置 MCP Prompt | 订阅的事件流（`audience`） |
| --- | --- | --- | --- |
| **Chat 层** | `companion_chat`（6 个工具：`mc_status`, `mc_connect`, `mc_disconnect`, `mc_companion`, `mc_chat`, `mc_stop`） | `companion_chat_layer` | `GET /api/companion/stream?audience=chat&format=prompt` |
| **Worker 层** | `companion_worker`（6 个工具：`mc_status`, `mc_companion`, `mc_assist`, `mc_stop`, `mc_events`, `mc_screenshot`） | `companion_worker_layer` | `GET /api/companion/stream?audience=worker&format=prompt` |

> 说明：由于单进程 `mc-agent` 支持多个并发 MCP 会话，若目标 Harness 限制客户端级工具白名单（如 Claude Code / OpenCode / Antigravity），服务端可保持 `MC_AGENT_TOOLSETS=companion` 或 `assistant`，由插件在 Chat 层与 Worker 层各自通过工具允许列表（allowlist）与 Prompt 进行角色隔离。

### 2.2 事件流路由表（已实现）

| 事件类型（`kind`） | 目标 `audience` | 优先级 | 接收层处理方式 |
| --- | --- | --- | --- |
| `player_chat` | **`chat`**（直达 Chat！） | `normal` | Chat 层保持人设用 `mc_chat` 回话；若含行动需求则发 `send_directive` 给 Worker |
| `player_presence`（上线） | **`chat`** | 主人 `normal` / 其他 `low` | 自动切换 `bodyguard` 闲置姿态；可选简短招呼 |
| `player_presence`（离开，被跟踪玩家） | **`worker`** | `normal` | 模型自行决定是否进入闲置模式及选择哪种预设；不唤醒 Chat |
| `idle_opportunity` | **`worker`** | `normal` | 未处于闲置模式且 30 分钟无活动时唤醒一次；模型决定是否进入闲置及哪种预设 |
| `worker_report` | **`chat`** | `normal` / 需拍板 `urgent` | Chat 层汇总里程碑或向主人转达阻塞提问 |
| `owner_directive` | **`worker`** | `normal` / `urgent` | Worker 醒来读取未读指令（非破坏性），自主决定平滑更新或主动强停，再 `ack_directive` |
| `goal_completed` | **`worker`** | `normal` | Worker 校验结果、按需发 `worker_report` 给 Chat、维持自主姿态并休眠 |
| `queue_idle` | **`worker`** | `normal` | 后台队列结束；Worker 检查结果，有剩余步骤则继续派发，否则 `report` 完成/里程碑 |
| `task_completed` / `task_failed` | **`worker`** | `normal` / `urgent` | 直接异步导航任务（mine/goto/follow）完成或失败；`IdleController` 自有任务按 taskId 过滤 |
| `goal_blocked` / `goal_failed` | **`worker`** | `urgent` | Worker 先尝试战术重规划；无法自愈则 `report(needsOwnerInput=true)` 上报 Chat |
| `queue_paused` / `queue_halted` | **`worker`** | `urgent` | Worker 检查原因，决定 `resume` / `replace_pending` / `cancel` 或上报 Chat |
| `danger_critical` | **`worker`** | `urgent`（冷却合并） | 底层自卫反射已接管；Worker 决定是否调整姿态或战术撤离 |
| `death` / `disconnected` | **`both`** | `urgent` | Worker 负责重生恢复/止损；Chat 层同步知情，第一时间安抚或告知主人 |

### 2.3 共享客户端桥接 SDK（`integrations/companion-bridge/`，已实现）

所有 JS/TS Harness 插件共用一个零依赖薄库 `@mc-agent/companion-bridge`（`integrations/companion-bridge/src/index.js`，零 npm 依赖）：

- **`DualChannelCompanionBridge`**：
  - 同时（或按需单独）建立两条 SSE 长连接：
    - `chatStream` → `/api/companion/stream?audience=chat&format=prompt`
    - `workerStream` → `/api/companion/stream?audience=worker&format=prompt`
  - 各自独立维护 `Last-Event-ID` 游标与指数退避重连（1s → 2s → 5s → 15s → 30s）。
  - **突发聚合（Coalescer）**：
    - Chat 侧：玩家 1.5s 内连发多条游戏内短消息合并为一条唤醒输入，避免触发多次 Chat 回合。
    - Worker 侧：主人 1s 内连发多条修正指令时，由 `GET /api/companion/directives?pendingOnly=true` 一次性打包给 Worker，避免 Worker 刚动又翻盘。
  - **回合串行锁（Per-Role Turn Queue）**：Chat 侧与 Worker 侧各自独立串行，**互不阻塞**——Chat 正在陪用户聊天时，Worker 照样可以同时处理战术事件；Worker 正在推演建造方案时，主人在游戏内发的消息依然秒级直达 Chat！
- **快速直写 API**：提供 `bridge.sendDirective({ text, mode, urgency, source })` 供斜杠命令/UI 面板/Chat 工具 0 延迟写入 `POST /api/companion/directives`。
- **已实现导出**：`createCompanionHttpClient`、`openCompanionStream`、`DualChannelCompanionBridge`（含 Chat 侧 `player_chat` 连发合并、Worker 侧 `owner_directives` 聚合后以 `pendingOnly=true` 拉取、独立按角色串行队列、`?since=` + `Last-Event-ID` 断线重连）以及 `sendDirective` / `ackWakeups` / `ackDirective` / `report` 等 HTTP 辅助方法；单元测试见 `test/unit/companion-bridge.test.mjs`。

---

## 3. 主流 Harness 双层插件逐项实施计划

根据各 Harness 对“独立 Worker 子代理 + 宿主提供模型 + 异步消息注入”的原生支持能力，分为**持久子会话型（原生最优）**与**持久化按需续跑型（通用适配）**两类，均保证一致的 Chat + Worker 体验。

### 3.1 OpenCode 插件（优先级 P0 — 原生双 Session 体验最佳）

OpenCode 插件 SDK（`@opencode-ai/plugin`）原生支持创建子会话（`client.session.create({ body: { parentID } })`）、为单次调用指定宿主已配置的任意模型（`model: { providerID, modelID }`）、异步注入消息（`client.session.promptAsync()`）以及监听 `session.idle`。

- **双层落地方案**：
  - **Chat 层**：用户当前所在的 OpenCode 主 Session。
    - 插件订阅 `chatStream`（`audience=chat`）。游戏内 `player_chat` 与 `worker_report` 到达时：主 Session 空闲则 `promptAsync` 直接唤醒回复；主 Session 正忙则先 `tui.showToast` 轻提示，待 `session.idle` 时聚合注入。
    - 插件注入 `companion_chat_layer` 系统指令，并在 Chat 层暴露轻量转发（可直接调 `mc_companion(action="send_directive")` 或插件注册的自定义工具 `mc_tell_worker`）。
  - **Worker 层**：插件自动创建并持久化绑定的**独立子 Session**（`workerSessionId`，`parentID = mainSessionId`）。
    - **模型来源**：直接读取 OpenCode 宿主配置（默认复用用户配置的轻量/默认 model，支持在插件配置项 `workerModel: "provider/model"` 中由用户指定宿主内任意模型）。
    - 插件订阅 `workerStream`（`audience=worker`）。一旦收到 `owner_directive` 或 `goal_blocked`/`danger_critical`，向 `workerSessionId` 调用 `promptAsync` 唤醒 Worker（按 `session.idle` 串行排队，**绝不 abort 正在进行的 Worker 回合，也绝不强制调用 `mc_stop`**；若 Worker 正在运行中，新指令会同时通过 MCP `_pendingDirectives` 随路送达当前回合！）。
  - **零 Token 快捷命令**：`/mc-companion [owner]`、`/mc-tell <指令>`（直写 Directive Mailbox）、`/mc-posture <preset>`、`/mc-stop`。
- **目录规划**：`integrations/opencode-plugin/`（`plugin.ts`、`commands/`、`skills/mc-companion/SKILL.md`）。

### 3.2 Antigravity 插件（优先级 P0/P1 — 原生子代理 + MCP App 侧边栏）

Antigravity 原生具备 `invoke_subagent` / `send_message` 持久子代理通信机制、标准插件清单（`plugin.json` + `mcp.json` + `skills/` + `rules/` + `agents/`），以及 MCP App 侧边栏面板。

- **双层落地方案**：
  - **Chat 层**：用户当前主对话 Agent。
    - 通过插件内置 `rules/mc-companion.md` 与 `skills/mc-companion/SKILL.md` 约束：游戏内聊天直达主对话、主对话只管陪聊与通过 `mc_companion(action="send_directive")` + `send_message(workerConvId, ...)` 非破坏性更新指令。
  - **Worker 层**：插件内声明专用子代理 `agents/mc-worker.md`（绑定 `companion_worker_layer` 规范，默认选用宿主提供的 `flash` 等高性价比模型，支持用户指定 `inherit`/`pro`）。
    - 主对话启动陪伴时调用 `invoke_subagent(TypeName="mc-worker", ...)` 拉起持久 Worker；后续主人下新指令时，Chat 层**双写**：写 `mc_companion(action="send_directive")`（保证 Worker 即使正在调工具也能在 `_pendingDirectives` 立刻看到）+ 若 Worker 处于空闲等待则 `send_message` 立即唤醒，**不 kill/不重启 Worker**。
  - **MCP App 侧边栏面板（`ui/companion-panel/`）**：
    - 面板直连 `chatStream` 与 `GET /api/companion/brief`，实时显示机器人血量/位置/姿态/当前目标/未读游戏聊天与 Worker 汇报，并提供一键切换姿态、快捷发指令与紧急停止按钮。
- **目录规划**：`integrations/antigravity-plugin/`（`plugin.json`、`mcp.json`、`agents/mc-worker.md`、`skills/`、`rules/`、`ui/companion-panel/`）。

### 3.3 Claude Code 插件（优先级 P0 — Channel 推流 + 按需续跑 Worker）

Claude Code 原生支持标准 Plugin（`.claude-plugin/plugin.json` + `.mcp.json` + `skills/` + `hooks/` + `agents/`），新版并支持 MCP **Channels** 推流。因为 Claude Code 内置的 `Agent/Task` 子代理偏向单次调用，持久后台 Worker 最稳妥的做法是**“持久会话 ID + 事件驱动续跑（`claude -p --resume <workerSessionId>`）”**，依然 100% 复用 Claude Code 宿主自身的登录态与模型选择（如 `--model sonnet` / `--model haiku`）。

- **双层落地方案**：
  - **Chat 层**：用户当前交互式 Claude Code 会话。
    - **模式 A（Channels，首选）**：插件自带轻量 `chat-channel-server.mjs`，订阅 `GET /api/companion/stream?audience=chat`，把**游戏内 `player_chat`** 和 **`worker_report`** 实时推入主会话。
    - **模式 B（Hook 兜底，全版本兼容）**：`UserPromptSubmit` Hook 拉取 `GET /api/companion/wakeups?audience=chat&unackedOnly=true` 注入 `additionalContext`，确保游戏内聊天与 Worker 汇报 0 阻塞送达主对话。
    - `skills/mc-companion/SKILL.md` 引导主对话使用 `mc_companion(action="send_directive")` 把任务与变更交由 Worker，不亲自跑游戏循环。
  - **Worker 层**：插件内置轻量守护 `worker-runner.mjs`（随 `SessionStart` 按需启动，会话结束优雅退出）。
    - 订阅 `GET /api/companion/stream?audience=worker`。
    - 收到 `owner_directive` 或战术事件时，以串行队列调用 `claude -p "<wakeupPrompt>" --resume <workerSessionId> --model <configuredWorkerModel> --allowedTools mcp__minecraft-agent-mux__*`（首次自动创建并保存 `workerSessionId`）。
    - **关键保护**：若 Worker 正在运行一轮推理期间主人又发了新指令，守护进程**绝不 kill 正在跑的 `claude` 进程，也不调 `mc_stop`**——该指令已进入 `mc-agent` Directive Mailbox，Worker 在本轮下一次 MCP 工具返回体里通过 `_pendingDirectives` 立刻看到；若本轮恰好刚结束，则立刻开启下一轮短续跑消化剩余 `pending` 指令。
- **目录规划**：`integrations/claude-code-plugin/`（`.claude-plugin/plugin.json`、`.mcp.json`、`skills/`、`hooks/`、`commands/`、`bridge/chat-channel-server.mjs`、`bridge/worker-runner.mjs`）。

### 3.4 OpenAI Codex CLI / Codex App 插件（优先级 P1 — 双 Thread 架构）

Codex App Server（JSON-RPC）和 `codex exec resume` 天然支持多 Thread 并行与复用宿主模型配置。

- **双层落地方案**：
  - **Chat 层**：用户当前交互的 Codex 主 Thread / CLI 会话。
    - 安装 `~/.agents/skills/mc-companion/SKILL.md`（Chat 层角色），配合 `mc-codex-bridge.mjs` 订阅 `audience=chat`：在 App Server 模式下把游戏内 `player_chat` 与 `worker_report` 注入主 Thread（空闲时投递，不打断用户输入）；纯 CLI 模式下提供桌面通知 + 快捷注入。
  - **Worker 层**：`mc-codex-bridge.mjs` 维护一个独立的 `workerThreadId`（由宿主 Codex 提供模型，可在配置中指定轻量执行模型如 `gpt-5-mini` / `codex-mini` 等宿主可用模型）。
    - 订阅 `audience=worker` SSE，收到 `owner_directive` / 战术事件时向 `workerThreadId` 发起一轮非阻塞 Turn（或串行 `codex exec resume <workerThreadId>`），同样坚持**不 kill 运行中任务、由 Worker 模型通过 `_pendingDirectives` 和 `update`/`stop_all` 自主控制**。
- **目录规划**：`integrations/codex-plugin/`（`skills/mc-companion/SKILL.md`、`config.snippet.toml`、`bin/mc-codex-bridge.mjs`）。

### 3.5 OpenClaw / Orca 多 Agent 平台插件（优先级 P1 — 原生双 Agent Webhook 闭环）

OpenClaw、Orca 等本身即面向多 Agent 协作与常驻消息总线，最适合直接注册两个角色隔离的 Webhook 订阅，实现 **0 轮询、7×24 双 Agent 协作**。

- **双层落地方案**：
  - **Chat Agent 通道**：注册 `POST /api/companion/webhooks`（`audience: "chat"`, `format: "prompt"`, HMAC 验签）指向主陪伴 Agent 的入站 Channel。
    - 游戏内 `player_chat` 与 `worker_report` 直达主陪伴 Agent，与 Discord / Telegram / 飞书等外部 IM 共用同一人格与记忆。
    - 主陪伴 Agent 下发任务或中途修订时，只需调用 `mc_companion(action="send_directive")`（或跨 Agent 消息），立即结束回合。
  - **Worker Agent 通道**：注册第二条 Webhook（`audience: "worker"`, `format: "prompt"`, HMAC 验签）指向独立的 Minecraft Worker Agent（由宿主平台分配专用执行模型与工具权限）。
    - Worker 收到 `owner_directive` 或战术事件后自动唤醒，结合 `_pendingDirectives` 自主选择平滑热改或强制结束，完成后通过 `mc_companion(action="report")` 回推给 Chat Agent。
- **目录规划**：`integrations/openclaw-orca-adapter/`（`channel-chat.ts`、`channel-worker.ts`、`manifest.json`、`SKILL.md`）。

### 3.6 IDE 类 Harness：VS Code / Cursor / Windsurf / Cline / Roo Code（优先级 P2）

IDE 环境的限制在于主 Chat 面板通常不支持外部后台无感自动提交，但 **VS Code 扩展宿主本身提供了 `vscode.lm`（Language Model API）** 以及外部命令行/扩展命令接口，使我们依然可以干净地拆出 Chat 层与 Worker 层：

- **Chat 层（IDE 主 Chat + 扩展通知桥）**：
  - 通过 `.cursor/rules/mc-companion.mdc` / `.windsurfrules` / `.clinerules` 引导 IDE 主 Chat 只做对话与 `send_directive`，不阻塞轮询。
  - 扩展订阅 `audience=chat` SSE：收到**游戏内 `player_chat`** 或 **`worker_report`** 时，立刻在状态栏高亮 + 弹出非打扰通知，提供「一键发给主 Chat 回复」（对支持命令触发的 Cline / Roo Code 可选开启自动注入）及「快捷输入游戏聊天」。
- **Worker 层（扩展内置轻量 Worker Runner，复用宿主模型）**：
  - 优先复用 VS Code 宿主提供的 `vscode.lm.selectChatModels()`（或用户配置指向本地 Codex/Claude/OpenCode 宿主 CLI）作为 Worker 推理引擎，订阅 `audience=worker` SSE 驱动 `mc-agent` MCP/HTTP 工具持续执行。
  - 状态栏实时展示 `[MC Worker: 挖铁矿 6/12 · 姿态: companion · 未读聊天: 1]`，点击即可不经 LLM 直接查看简报、下发软指令或紧急停止。
- **目录规划**：`integrations/vscode-companion-ext/`（`extension.ts`、`worker-host.ts`、`status-bar.ts`、`rules/`）。

### 3.7 DeepSeek Harness / DSH 插件（已实现 — 原生 Host 插件 + 宿主模型一次性 Worker 子代理）

DSH 的 Host 插件可直接使用 `ctx.agents`（创建/恢复 Agent、`agent.steer()`/`inject()`/`model.select()`）、`ctx.tools`（原生工具）、`ctx.systemPrompt.section`（按 Agent 作用域注入角色提示）以及标准 MCP 客户端，因此无需依赖额外独立 API Key 或外部 CLI 即可实现完整双层体验。DSH 插件**不注册任何斜杠命令**，完全依靠交互式自然对话驱动：用户正常聊天，模型在需要时调用原生 `mc_companion_mode` 工具。

- **双层落地方案**（`integrations/dsh-companion-plugin/`，包名 `@mc-agent/dsh-companion`）：
   - **Chat 层**：用户当前所在的 DSH 主对话 Session。模型在交互式对话中调用原生 `mc_companion_mode(action="start", owner?)` 将当前 Session 绑定为 Chat 层并启动陪伴模式；`audience=chat` SSE 上的 `player_chat` / `player_presence`（仅上线）/ `worker_report` / `death` / `disconnected` 通过 `agent.steer()` 送达，连发的 `player_chat` 在插件侧合并为一条（默认 1.5s 窗口）；玩家离开事件不会进入 Chat 流（服务端路由至 Worker），插件仍对残留的离开信封 ack 丢弃。聊天回复用 `mc_chat`，行动需求用 `mc_companion_mode(action="directive", mode="steer")`（或 MCP `mc_companion(action="send_directive")`）非破坏性转发给 Worker。
  - **Worker 层**：不再是独立持久 DSH Session，而是**按任务复用的一次性子代理**。任务第一个 `audience=worker` 唤醒（`owner_directive` / `danger_critical` 等）通过 `ctx.subagents.startActivation({provider:"spawn", parent: chatAgent, delivery:"caller", agentPreset:"mc-companion-worker", ...})` 启动全新子代理并保留该任务的 child 映射；同一任务的后续事件钩子（`goal_completed`/`goal_blocked`/`goal_failed`、`queue_idle`/`queue_paused`/`queue_halted`、`task_completed`/`task_failed`，以及任务存活期间的新 `owner_directive`）不再新开子代理，也不借 Chat/用户 Agent 作发送方，而是直接向该 child 自己的内部 inbox 调用 `childAgent.steer(...)`（若 live Agent 已卸载，先用 `ctx.agents.resume({resumeSessionId: childId})` 恢复同一子代理会话，再投递到它的 inbox）。所有插件注入消息使用 `source.kind = "mc-companion"`，不冒充 `source.kind = "user"`；DSH 内部 inbox 仍以 user-role 消息承载模型可见输入，但来源归属为插件，不是主人/用户。该机制回触发同一个子代理上下文（运行中则下一步 steer，空闲/冷态则继续同一会话）。任务通过 `mc_companion(action="report", status="completed")` 报告完成、显式 `stop_worker`、空闲 TTL 过期或插件卸载时 `interrupt` + `dispose()` 该 child；下一个任务才获得全新的子代理。不保存 `workerSessionId`，不恢复独立 Worker 会话。默认复用宿主 `agentDefaultModel.currentSelection()`，也可在插件行配置 `worker.provider` / `worker.model` / `worker.reasoningEffort` 指定宿主内的任意模型。连续指令在插件侧合并后以 `GET /api/companion/directives?pendingOnly=true` 一次性打包；Worker 通过 `mc_companion(action="update", operation="append"|"prepend"|"replace_pending"|"pause"|"stop_all")` 自主决定平滑更新或显式强停，并用 `ack_directive` 确认；里程碑用 `mc_companion(action="report")` 回推 Chat。
  - **零轮询与角色隔离**：所有普通会话获得一份精简启动提示（必须用原生 `mc_companion_mode(action="start")` 绑定当前对话，不能只用 MCP `mc_companion enable/configure`）；绑定后的 Chat Session 及当前存活的 Worker 子代理 ID 各自通过 `ctx.systemPrompt.section` 获得完整、自包含的角色提示与逐条唤醒处理流程，模型无需查看源码即可知道聊天互通方式。Chat 与 Worker 是**同一个陪伴人格的左右脑**：Chat 层是唯一对主人/玩家说话的层（游戏内回复只通过 MCP `mc_chat`，对玩家绝不提 Worker/内部分层/模型/工具，统一用“我/咱们”），Worker 是静默执行层，严禁调用 `mc_chat`、传 `announce` 或执行“去和玩家聊天/角色扮演”类指令，只能通过 `mc_companion(action="report")` 用第一人称向 Chat 汇报。插件绝不自动调用 `mc_stop` 或取消 Worker 回合。
  - **低延迟一次性 Worker**：绑定/唤醒时插件为 Chat 预加载 `mc_chat`；每个新任务 Worker 子代理在 **`agent/created` 创建监听器内、首轮模型请求之前**完成准备：用 `agent.ctx.tools.restrict` 在子代理作用域只放行 Minecraft 动作工具与 `load_tools`，屏蔽 DSH 桌面/CUA、magpie、SSH、终端、编码及直接聊天/原始控制工具；并调用 MCP on-demand loader 预加载常用动作工具（`mc_companion` / `mc_assist` / `mc_status` / `mc_stop` / `mc_events` / `mc_screenshot` / `mc_observe` / `mc_state` / `mc_world` / `mc_inventory` / `mc_mine` / `mc_craft` / `mc_queue` / `mc_goto` / `mc_follow` / `mc_move` / `mc_look` / `mc_nav_action` / `mc_script` / `mc_obtain`）。恢复同一子代理会话用于后续钩子时也在创建/恢复监听器内重新应用，避免旧版在 activation 返回后才准备导致首个请求看不到工具、浪费数轮调 `load_tools`/猜测工具。**Worker 思考等级硬锁定为 `low`**：新子代理的 `agentOptions.reasoningEffort`、默认模型回退选择、后续恢复/steer 前的 `agent.model.select(...)` 都强制 `reasoningEffort:"low"`；旧的 `worker.reasoningEffort` 配置只为兼容接收，实际被忽略。bundle patch 声明精简预设 `mc-companion-worker`（`plugins: []`，不带仓库指令、文件系统或编码工具），可通过 `worker.agentPreset` 覆盖。Worker 提示与唤醒中强制 **ACT NOW, NOT RESEARCH**：预加载工具已就绪，禁止为探索能力而调用 `load_tools`/`guide`/`brief`/`status`，第一个响应就必须发起首个游戏内工具调用或提交**完整任务计划**（链式 ActionQueue 或 goal，覆盖采集→合成→放置→校验）；只有确实缺坐标时允许最多一次廉价读取，只有单步请求才使用单个原子任务；短任务在一轮内完成，随后 ack/汇报并结束回合，依赖 `goal_completed`/`queue_idle`/`task_completed` 事件回触发同一个任务子代理继续。若工具/路线受阻，要求立即汇报具体 blocker 而不是继续试错或空想。
  - **纯交互式对话（无斜杠指令）**：不注册任何 slash command；原生 `mc_companion_mode` 工具提供 `start` / `status` / `stop` / `directive` / `posture` / `stop_worker` 动作，由模型从自然语言对话自动决定调用——例如用户说“陪我玩 Minecraft 吧”即 `start`，说“挖完顺路砍点橡木”即 `directive`，说“先别挖了快回来”由模型按紧急度决定 `directive`/`stop_worker`，说“别玩了”即 `stop`。Chat 层角色提示明确要求模型引导用户继续自然聊天，不提及任何命令格式。
  - **长任务陪伴旁白**：Worker 任务运行中且有被跟踪玩家在线时，插件按 `chat.commentaryIntervalMs`（默认 15000ms，0 禁用）节拍唤醒 Chat Layer，从 `/api/events` 与 `/api/companion/brief` 汇总 Worker 最近的真实经历（当前队列步骤、动作工具事件、步骤失败、建造进度/失败、血量与危险、新汇报），以 `source.kind="mc-companion"` 的 `长任务陪伴旁白` 消息通过 `agent.steer()` 注入。提示词要求 Chat 把这些经历当作自己的亲身经历，用一条简短可爱的 `mc_chat` 回应（如发现农田莫名被拆时可爱地震惊），不提 Worker/工具/日志，不派发/修改/停止任务；任务结束、无被跟踪玩家在线或仅闲置自主行为时不发送。
  - **随附 MCP 连接**：bundle patch 同时插入 `@deepseek-ai/dsh-mcp-client` 行（`serverName: minecraft-agent-mux`、`transport: streamable-http`、`url: http://127.0.0.1:8767/mcp`、`toolLoading: on-demand`、自动重连），对未绑定 Minecraft 的普通 Session 只增加按需加载目录，不注入完整工具 schema。
  - **状态持久化**：仅绑定 Chat Session ID 与 SSE 游标写入 `$DSH_HOME/mc-companion/state.json`；旧文件中的 `workerSessionId` 字段会被忽略并在下次写入时移除，不存在 Worker 会话恢复路径。
  - **卸载与失败保护**：插件卸载时停止双流、中止并 `dispose()` 当前一次性 Worker 子代理（清空其子代理提示作用域）并请求 `configure({enabled:false, stopIdle:true})`，避免宿主退出后机器人仍保持陪伴姿态；重新绑定失败时保留原有健康绑定，`directive` / `posture` / `stop_worker` 要求处于活动且已绑定的 Chat 对话，`stop` 只接受已绑定 Chat 对话发起。
  - **验证**：`node --test test/unit/companion-bridge.test.mjs test/unit/dsh-companion-plugin.test.mjs test/unit/dsh-companion-client.test.mjs test/unit/dsh-runtime-manager.test.mjs` 覆盖双流合并、指令邮箱、非破坏性语义、Session 恢复、无斜杠指令注册与交互式工具动作、Client 槽注册、运行时下载解压/安装目录保护/启停/PID 生命周期/owner 鉴权代理与设置保存；安装与真实 DSH 运行态验证记录见交付说明。
  - **DSH 内建页面与设置**：Client 模块在左侧 `sidebar.panellist` 注册 `Minecraft` 标签，并在 `main` keyed 槽以 `mc-companion` 渲染遵循 DSH 主题 token（`--dsw-alias-*`）的原生 React 控制台，覆盖与独立 WebUI 相同的功能板块：顶部连接状态与操作、3D 第三人称/自由旋转/俯视 voxel 视口、生命/饱食/氧气/经验与背包、闲置模式控制、导航/队列、内置工具 KPI/卡片/调用表、自定义工具管理（新建/编辑/校验/运行/启停/删除/导入导出）、实时事件与聊天。页面通过 owner 鉴权的同源代理轮询 mc-agent HTTP API；3D 视口不再自绘 Canvas，而是通过该代理动态加载独立 WebUI 自带的 `/ui/voxel-viewer.js` 并驱动同一个 `VoxelViewer` 类（WebGL 网格、方块材质、机器人模型、实体/路径/信标、HUD 罗盘/标签与离线演示场景完全一致；支持拖拽旋转、滚轮缩放、相机模式、透明度、重置相机、半径/刷新率切换）。同时在 `settings.section` 注册 `Minecraft companion` 设置页，页面底部也有同一运行环境卡片。
  - **安装托管与自更新**：`RuntimeManager` 在插件加载时自动探测健康实例（外部模式则不改动）；优先使用本地仓库检查（`useLocalCheckout`，适合源码链接安装），否则从配置的 GitHub codeload tarball 下载到 `$DSH_HOME/mc-companion/runtime`，用 DSH 启动器的包管理器（回退 pnpm/npm）安装生产依赖，并以 DSH 自带 Node/Electron 运行时启动 `src/index.js serve`。支持阶段化更新（解压/装依赖成功后才替换）、内容哈希比较（同版本号的新提交也能识别）、可选定时检查/自更新、安装/启动/停止/重启/更新/检查更新 HTTP 接口（owner 鉴权）与页内日志/错误展示。插件卸载时停止托管子进程；外部服务不会被停止或更新。

- **目录规划**：`integrations/dsh-companion-plugin/`（`index.js`、`client.js`、`lib/runtime.js`、`lib/runtime-manager.js`、`lib/companion-bridge.js`、`cordis.patch.yml`、`locale/`、`docs/`、`icon.svg`）。

---

## 4. 推荐仓库布局（面向后续逐个 Harness 落地）

```text
integrations/                          # （规划目录，按目标 Harness 分包实现，不污染核心依赖）
├── companion-bridge/                  # 共享零依赖 TS/ESM SDK (已实现：双流 audience=chat/worker, 重连, 聚合, 串行锁)
├── shared-prompts/
│   ├── chat-layer.SKILL.md            # Chat 层通用引导（游戏内聊天直达 + 非破坏性 send_directive）
│   └── worker-layer.SKILL.md          # Worker 层通用引导（事件驱动 + 软更新/自主强停 + report）
├── dsh-companion-plugin/              # DSH Host 插件（已实现：Chat Session + 一次性 Worker 子代理 + SSE 唤醒 + MCP 连接）
├── opencode-plugin/                   # OpenCode 双 Session 原生插件
├── antigravity-plugin/                # Antigravity 插件包 (mc-worker 子代理 + MCP App 侧边栏)
├── claude-code-plugin/                # Claude Code 插件 (Channel/Hook Chat 层 + --resume Worker 守护)
├── codex-plugin/                      # Codex CLI / App 双 Thread 桥接与 Skill
├── openclaw-orca-adapter/             # OpenClaw / Orca 双 Webhook 通道适配器
└── vscode-companion-ext/              # VS Code / Cursor / Windsurf / Cline 通用扩展
```

---

## 5. 分阶段路线图与跨 Harness 统一验收标准

### 阶段规划

| 阶段 | 目标 | 状态 | 核心产出 |
| --- | --- | --- | --- |
| **Phase 0** | `mc-agent` 服务端双层协议底座与模型引导 | **已完成** | `audience` 角色路由（`player_chat` 直达 `chat`）、Directive Mailbox（`send_directive`/`directives`/`ack_directive`）、MCP 工具 `_pendingDirectives` 随路附带、`worker_report` 通道、`companion_chat`/`companion_worker` 工具集、双角色 Prompts、单元测试 |
| **Phase 1 (P0)** | 共享桥接 SDK + **DeepSeek Harness (DSH)** 双层插件 + **OpenCode** & **Claude Code** 双层插件 | SDK 与 DSH 插件已实现；OpenCode / Claude Code 待实施 | `@mc-agent/companion-bridge`、`dsh-companion-plugin`、`opencode-plugin`、`claude-code-plugin` |
| **Phase 2 (P1)** | **Antigravity**、**Codex CLI / App**、**OpenClaw / Orca** 双层插件 | 待在目标 Harness 实施 | `antigravity-plugin`（含侧边栏）、`codex-plugin`、`openclaw-orca-adapter` |
| **Phase 3 (P2)** | **VS Code / Cursor / Windsurf / Cline** 通用双层扩展 | 待在目标 Harness 实施 | `vscode-companion-ext`（状态栏 + 游戏聊天直达桥 + 宿主模型 Worker） |

### 跨 Harness 统一验收矩阵（8 项核心指标）

1. **游戏内聊天直达 Chat 层**：主人在 Minecraft 内发送 `<Alex> 喂，今天盖个木屋吧`，**Chat 层（而非 Worker）** 在 **< 2 秒**内收到并保持主对话人设通过 `mc_chat` 回复；Worker 流（`audience=worker`）**不会**收到该原始 `player_chat`。
2. **零阻塞派发**：Chat 层调用 `send_directive` 后 **< 2 秒内结束回合**，主人可立刻继续聊天或追发下一条指令。
3. **非破坏性快速更新（不强制打断）**：Worker 正在挖铁矿（如 8/12）期间，主人说“挖完顺路砍点橡木”，Chat 层下发 `send_directive(mode="steer")` 后，**当前挖矿任务绝不被强杀**；Worker 立即收到新指令并通过 `append` 无缝接续砍树。
4. **模型自主选择强制结束**：当主人改口“别挖了，我快死了马上回来救我”时，Chat 层同样走非破坏性 `send_directive(urgency="immediate")`，**由 Worker 模型自行判断冲突与紧急度**，主动调用 `stop_all`/`mc_stop` 中止挖矿并切 `bodyguard` 赶来救援。
5. **工具中实时感知（`_pendingDirectives` 随路附带）**：Worker 正在连续执行多步规划工具时，新指令写入 Directive Mailbox 后，下一次任意非错误 MCP 工具返回体即携带 `_pendingDirectives`；Worker 调用 `ack_directive` 后该字段自动消失。
6. **宿主模型注入隔离**：Worker 使用宿主 Harness 提供的指定模型（如轻量化执行模型），与 Chat 层主对话模型解耦且无需单独配置第三方密钥。
7. **Worker 零轮询休眠**：2 分钟后台挖矿/跑路期间，Chat 层与 Worker 层均 **0 次**调用 `mc_wait` / `mc_events(wait)` / 定时 `mc_observe`。
8. **精炼汇报与自聊防循环**：Worker 内部换工作台、绕路等小波折不打扰 Chat 层；仅任务完成/阻塞/需拍板通过 `worker_report` 上报 Chat；机器人自身 `mc_chat` 发言 **0 次**触发二次唤醒。
