# `@mc-agent/dsh-companion`

DeepSeek Harness（DSH）原生双层陪伴插件：**Chat 层（当前 DSH 主会话）+ 任务级一次性 Worker 子代理**，接入 [docs/dsh-layered-integration.md](../../docs/dsh-layered-integration.md) 的新层间控制面。

- 全程通过自然对话驱动（**不注册任何斜杠命令**）。
- 控制面只使用新接口：`/api/layers/*`、`/api/context/pack`、`/api/presets*`、`/api/map/*`；**不再调用或暴露旧 MCP `mc_companion` 工具与旧 `/api/companion/*`**。
- Worker 使用新工具面（基础 15 + 进阶 6 + 动态领域入口 `mc_<category>`），通过插件原生 `mc_worker_report` / `mc_worker_ack` 汇报与回执。
- 内置 DSH 页面复用共享地图页 `/ui/index.html?embed=1`，并继续托管 MinecraftAgentMux 进程。

---

## 1. 双层结构（不变量）

- **Chat 层**：当前 DSH 主会话，是唯一面向玩家说话的层（仅通过 MCP `mc_chat`）。读取 Chat SSE 唤醒与 ContextPacket；通过原生控制工具 `mc_layers` 下发非破坏性指令、查看状态与上下文；只读，不直接操作世界。
- **Worker 层**：任务级一次性 DSH 子代理（预设 `mc-companion-worker`）。任务首个 Worker 唤醒时通过 `ctx.subagents.startActivation({provider:'spawn', delivery:'caller', ...})` 启动；同任务后续事件直接 `steer` 到同一个子代理；任务完成/显式 stop/空闲 TTL/插件卸载时销毁，不持久化独立 Worker Session。
- **安全边界**：Worker 不调用 `mc_chat`，不调用 `mc_connect`/`mc_disconnect`；意外掉线只通知 Chat，Chat 在主人明确要求后才尝试重连，不自动重连。Worker 自报只写经验记忆（experience），不记作策略胜场。
- **Directive Mailbox**：Chat 通过 `POST /api/layers/directives` 写入指令（`mode=steer|append|prepend|replace_pending|urgent_hint`），**绝不自动强停 Worker**；只有主人明确要求时 `mc_layers` 的 `stop_worker` 才调用 `POST /api/layers/worker/stop`。Worker 模型自行决定合并、暂停或 `mc_stop`。

## 2. 原生控制工具 `mc_layers`

取代旧的 `mc_companion_mode`，由模型在自然对话中调用（`cordis.patch.yml` 启动指引会提示模型使用它）：

| `action` | 行为 / 新接口 |
| --- | --- |
| `start`（别名 `bind`，可选 `owner`） | 本地绑定当前 DSH 会话为 Chat 层；校验 `GET /api/layers/status` 与 `/healthz`；准备一次性 Worker 能力；订阅 `/api/layers/stream?audience=chat` 与 `audience=worker`；预载 Chat 只读工具；注入初始 `GET /api/context/pack?audience=chat` |
| `status` | 本地绑定/Worker 子代理状态 + `GET /api/layers/status` 摘要（chat/worker/owner/posture/pendingDirectives/report） |
| `directive`（`text`、`mode`、`urgency`） | 校验本地新鲜主人来源（`DirectiveOrigin`）后 `POST /api/layers/directives`，只发送 `text/mode/urgency/source=chat`；不发送旧 `metadata/origin` 字段，不调用任何 stop |
| `posture`（可选 `posture`） | 省略时读取服务端 posture；提供时调用 `POST /api/layers/posture` 更新服务端 posture（`autoResumePosture=false`），失败时如实报告、不调用旧配置接口 |
| `stop_worker`（`reason` 备注） | 仅在主人明确要求时 `POST /api/layers/worker/stop`，服务端 stop reason 固定 `owner_request`（自由文本 `reason` 只作本地记录/提示），成功后销毁本地 Worker 子代理 |
| `stop` | 结束本地陪伴绑定：停止双流、销毁 Worker、清空游标；不调用服务端 stop/configure 路由 |
| `context`（`audience=chat|worker|plugin`，可选 `query`） | `GET /api/context/pack?audience=...`，按受众格式化 ContextPacket |

说明：`start` 会先调用 `POST /api/layers/chat/bind` 把当前 DSH 会话绑定为服务端 Chat 层（失败时降级为本地绑定并明确提示）；`posture` 写入调用 `POST /api/layers/posture`。`DirectiveOrigin` 与本地 Chat 会话归属仍由插件权威校验，插件不会伪造状态或调用旧接口。

## 3. Chat SSE 与 Worker SSE

- 订阅：
  - `GET /api/layers/stream?audience=chat&lastEventId=<cursor>`（`Last-Event-ID` 头同步携带）
  - `GET /api/layers/stream?audience=worker&lastEventId=<cursor>`
- 帧格式（`CompanionStreamFrame`）：
  ```json
  { "id": 42, "event": "wakeup|directive|layer_state", "audience": "chat|worker|plugin",
    "emittedAt": "ISO", "context": { "audience": "...", "generatedAt": 0, "items": [], "truncated": false },
    "payload": { "wakeup": {}, "directive": {}, "report": {} } }
  ```
  - Chat `event=wakeup`：`payload.wakeup` 为 `CompanionWakeupView`；玩家聊天窗口（`chat.coalesceWindowMs`，默认 1500ms）内合并为一批；其他唤醒立即按会话队列串行投递（`agent.steer()`，`source.kind='mc-companion'`）。
  - Worker `event=directive` 与 `payload.wakeup.kind=owner_directive` 的 `event=wakeup` 按同一指令内部键合并，在 `worker.coalesceWindowMs`（默认 1000ms）后刷新；刷新时尝试 `GET /api/layers/directives?audience=worker&pending=true&limit=100` 获取权威待处理列表，失败则用帧内指令回退。
  - 每个唤醒都把帧的 `context`（ContextPacket）按受众格式化注入提示：Chat 精简（最多 8 条、无原始 data、带来源/置信度）；Worker 丰富（最多 24 条、含 data 与 provenance observedAt）。Worker 帧无 context 时按需回退 `GET /api/context/pack?audience=worker`。
  - SSE 游标写入状态文件 `lastChatWakeupId` / `lastWorkerWakeupId`，传输层断线以 `Last-Event-ID` 指数退避重连（不是 Minecraft 自动重连；`disconnected` 唤醒不会发给 Worker）。
- 关系规则沿用旧语义：所有玩家聊天都进入 Chat；`isOwner=true` 才是主人指令来源，其他玩家请求只是社交信息，不能转成 directive/stop_worker。
- 长任务陪伴旁白：不再轮询旧 `/api/events` 或 brief 接口；改为消化双流中新的 Worker 事件/报告摘要，在 `_commentaryTick` 中**仅当有新内容且存在活跃 Worker** 时才 `steer` Chat（`chat.commentaryIntervalMs`，默认 15000ms，`0` 关闭）；提示模板保持第一人称、可静默、最多 80 字、禁止提及 Worker/工具。

## 4. Worker 工具 profile（`lib/worker-tools.js`）

- 静态核心（18，预载）：基础 15 去掉 `mc_chat`/`mc_connect`/`mc_disconnect`（12）+ 进阶 6（`mc_search`/`mc_get`/`mc_craft`/`mc_smelt`/`mc_goto`/`mc_follow`）。
  ```
  mc_status, mc_wait, mc_stop, mc_look, mc_move, mc_use, mc_attack, mc_dig, mc_click, mc_screen,
  mc_observe, mc_inventory, mc_search, mc_get, mc_craft, mc_smelt, mc_goto, mc_follow
  ```
- 领域入口（如 `mc_fishing`）：插件 `start` 时通过新 MCP `/mcp`（`initialize` → `tools/list`）动态发现，只接受 `mc_<category>` 且不在移除清单/核心/硬禁止集合中的名字；**不预载**、在 Worker 需要时由 `load_tools` 按需加载。发现失败时退回静态 18 个。
- 硬禁止：`mc_chat`、`mc_connect`、`mc_disconnect`。旧工具（`mc_companion`、`mc_assist`、`mc_lua`、`mc_script`、`mc_memory`、`mc_idle`、`mc_mine`、`mc_world`、`mc_nav_action` 等）在 `LEGACY_REMOVED_MCP_TOOLS` 中显式拒绝，不进入预载或白名单。
- 工具隔离：子代理创建时（`agent/created`）`restrict({allow})` + 调用级 `guard` 双重限制；`allow` 仅含 `load_tools`、核心 18、已发现领域工具、原生 `mc_worker_report`/`mc_worker_ack`；其他（连接、聊天、旧工具、终端/SSH/Magpie 等）一律拒绝。Worker 推理等级锁定 `low`。
- Chat 通过 `minecraft-agent-mux-chat` 连接（`x-mc-audience: chat`）预载 `mc_status`、`mc_observe`、`mc_chat`、`mc_wait`。Worker 使用 `minecraft-agent-mux` 连接（`x-mc-audience: worker`）。两条连接复用同一个游戏会话。

## 5. Worker 汇报与回执（原生插件工具，不经旧工具）

- `mc_worker_report`（仅 Worker 子代理可调用，Chat 调用会报错）：内部 `POST /api/layers/reports`。字段映射：`summary`（必填）、`status`、`directiveId`（外部字符串或内部数字）、`goalId`、`taskId`、`priority`、`needsOwnerInput`、`data`、`experience`、`lessons`、`tags`、`tools`。`status="completed"` 的最终汇报会触发 Chat 侧回收当前任务子代理；经验只落 `experience`，不写策略胜场。
- `mc_worker_ack`（仅 Worker）：内部 `POST /api/layers/directives/ack`。`directiveId` 为字符串时发送 `directiveId`，为数字内部 id 时发送层 API 要求的 `id` 字段；`status` 取 `accepted|applied|deferred|superseded|rejected`，可带 `resolution`/`note`。
- 帧载荷里的 `payload.report`/`payload.directive` 直接进入对应唤醒提示；Worker 不通过 MCP 旧工具汇报，也不调用 `mc_chat`。

## 6. 内置 DSH 页面与设置

- **左侧边栏 `Minecraft` 控制台**（`client.js`，跟随 DSH `--dsw-alias-*` 主题变量）：
  - 运行时卡片：状态、阶段、安装信息、日志、启动/停止/重启/安装/更新/检查更新、运行配置（原有能力保留）。
  - 分层状态 KPI：`GET /api/layers/status` → state / chat（服务端摘要）/ worker 任务 / pendingDirectives / unacknowledgedWakeups / reportCount / owner / posture / lastActivity。
  - 上下文：`GET /api/context/pack?audience=plugin` 展示条目、来源、置信度。
  - 指令：`GET /api/layers/directives?audience=plugin&limit=50`。
  - 报告：状态中的 `latestReport`。
  - 预设：`GET /api/presets`。
  - 地图：`GET /api/map/health`、`GET /api/map/scene` 摘要 + iframe 嵌入 `${NETWORK}/proxy/ui/index.html?embed=1&apiBase=/api/mc-companion/proxy`（owner 代理只读转发 `/ui/*` 静态资源，并把地图页的 API 基址指回代理，复用共享 2D 地图页）。
  - 页面只读消费新 API，不含任何旧接口或旧工具名。
- **DSH 设置页 `Minecraft companion`**：运行环境托管、自动启动与自更新（保留）。

## 7. 配置（`cordis.patch.yml`）

```yaml
config:
  baseUrl: http://127.0.0.1:8767
  mcpServerName: minecraft-agent-mux
  posture: companion                 # 初始 posture 偏好（posture 工具会通过 /api/layers/posture 更新服务端）
  commandTimeoutMs: 8000
  stateFile: <DSH_HOME>/mc-companion/state.json
  chat:
    mcpServerName: minecraft-agent-mux-chat   # 应与 Chat 连接的 serverName 一致
    coalesceWindowMs: 1500
    minPriority: normal              # 保留配置字段
    commentaryIntervalMs: 15000      # 0 禁用长任务陪伴旁白
  worker:
    coalesceWindowMs: 1000
    minPriority: normal
    provider: null                   # 可选；与 model 成对配置
    model: null
    reasoningEffort: low             # Worker 始终硬锁定 low
    agentPreset: mc-companion-worker
    cwd: null
    title: Minecraft Worker (Companion)
    threadIdleTtlMs: 600000
    maxThreads: 4
```

状态文件只保存本地 Chat Session ID、双流游标与上次服务端 pid（pid 变化时重置游标）。插件卸载时停止双流/释放子代理，不再调用旧 configure 接口。旧的插件内嵌 `lib/companion-bridge.js` 已移除，插件只依赖新的 `lib/layer-client.js`。

## 8. 托管运行时与管理接口

- 复用/自动启动 MinecraftAgentMux：默认 `http://127.0.0.1:8767`，与 AppServer 默认一致。`runtime-manager.js` 已切换为新入口 `src/index.ts`（`RUNTIME_ENTRY='src/index.ts'`，`FUTURE_RUNTIME_ENTRY` 保留作兼容别名）。
- 管理接口 `/api/mc-companion/*`（`status/start/stop/restart/install/update/check-update/settings/logs`）与同源 owner 代理 `/api/mc-companion/proxy/*`：
  - 允许 `/api/*`、`/healthz`，以及只读 `GET/HEAD` 的 `/ui/*` 静态资源（共享地图页与查看器）；
  - 禁止 `POST /ui/*`、代理 `/api/shutdown`、非本 origin 目标。
- 自更新/安装/校验逻辑保持不变。

## 9. 开发与验证

```sh
node --check integrations/dsh-companion-plugin/index.js
node --check integrations/dsh-companion-plugin/client.js
node --check integrations/dsh-companion-plugin/lib/runtime.js
node --check integrations/dsh-companion-plugin/lib/layer-client.js
node --check integrations/dsh-companion-plugin/lib/worker-tools.js
node --check integrations/dsh-companion-plugin/lib/runtime-manager.js
node --test test/unit/dsh-companion-plugin.test.mjs test/unit/dsh-companion-client.test.mjs test/unit/dsh-runtime-manager.test.mjs
```

## 10. 指令来源与安全边界

- `DirectiveOrigin` 继续在 `agent/pre-step` 核对实际接收消息：仅当前用户输入或插件本地关联的主人游戏聊天可触发 `directive`/`stop_worker`/`posture` 写入；同一消息只能使用一次；自动唤醒、报告、失败通知、定时旁白及非主人聊天均不能创建指令或停止 Worker。
- 控制工具不再向服务端传旧 `metadata.origin`（层 API 不接受该字段）；来源校验完全在插件本地完成，不是跨进程身份认证，请仅向可信本机调用方开放接口。
- Chat 连接操作：只在主人明确要求后由 Chat 通过 MCP `mc_connect`/`mc_disconnect` 处理；Worker 硬禁止两者；`disconnected` 不会唤醒 Worker，也不会自动重连。
