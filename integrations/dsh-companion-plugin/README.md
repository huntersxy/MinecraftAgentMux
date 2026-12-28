# `@mc-agent/dsh-companion`

DeepSeek Harness（DSH）原生双层陪伴插件：**Chat 层（当前 DSH 主会话）+ 任务级一次性 Worker 子代理**，接入 [docs/dsh-layered-integration.md](../../docs/dsh-layered-integration.md) 的新层间控制面。

- 全程通过自然对话驱动（**不注册任何斜杠命令**）。
- 控制面只使用新接口：`/api/layers/*`、`/api/context/pack`、`/api/presets*`、`/api/map/*`；**不再调用或暴露旧 MCP `mc_companion` 工具与旧 `/api/companion/*`**。
- Worker 使用新工具面（基础 15 + 进阶 6 + 动态领域入口 `mc_<category>`），通过插件原生 `mc_worker_report` / `mc_worker_ack` 汇报与回执。
- 内置 DSH 页面复用共享地图页 `/ui/index.html?embed=1`，并继续托管 MinecraftAgentMux 进程。

---

## 实时临时上下文注入（`llm/stream` 尾部注入，不破坏缓存、不写历史）

在保持 `mc_status` / `mc_layers({action:"status"|"context"})` 和 SSE `ContextPacket` 支持不变的基础上，插件对绑定后的 Chat 与 Worker 会话自动做底层实时状态注入：

- **机制**：在 `llm/stream` waterfall 最外层（`{global:true, prepend:true}`）拦截目标会话的**主模型请求**（跳过 `purpose` 非空的辅助/压缩请求），派生新请求对象 `{...options, messages: [...options.messages, 临时快照消息]}` 并调用 `ctx.llm.stream(derived)` 返回其流，不调用外层 `next()`。
- **缓存友好**：`systemPrompt.section` 角色段保持纯静态；系统提示词、工具 schema 与 `options.messages` 中的历史消息保持引用不变、顺序不变，只在请求最末尾追加一条 `<system-reminder>`——前缀缓存保留，只有末尾小快照不命中。
- **不持久化**：快照不调用 `session.append`、不进入会话日志，不会在历史里堆积过期快照，每次推理只看到最新一份。
- **跨通道去重（同一信息只走一个通道）**：开启 `liveContext.enabled`（默认）时自动启用，关闭时回退原格式：
  - **指令原文 / 任务目标**：只由 wakeup / 指令更新 / 陪伴节拍消息传递；临时快照不再输出 `当前目标`，也不再重复每轮的“用法说明”教学句（已写入静态指南）。
  - **ContextPacket**：`self`（自身坐标/血/饱食）与 `threat`（敌对怪）项不再写入会话历史，改由更及时的临时快照承担；ContextPacket 只携带快照没有的 `memory`（经验）、`zone`（区域政策/边界）、`signal` 等。手动 `mc_layers({action:"context"})` 与初始绑定上下文同样过滤这两项。
  - **wakeup 的 `Bot state`**：省略已由临时快照覆盖的 `online/posture/hp/food/pos/pendingDirectives`，只在队列运行中或有活动目标时输出一行精简 `Queue state: ...`（避免历史里残留过期血量/坐标误导后续轮次）。
  - **陪伴节拍 `formatCompanionBeat`**：`当前进展` 去掉重复的 `血量`/`姿态`，保留进度、在线玩家与最近经历。
  - **同轮工具结果去重**：扫描最近一次真实 user/wakeup 消息之后的 `role:"tool"` 结果——若本回合工具结果（如 `mc_observe`）已包含 `position/health/food/heldItem`，临时快照自动省略生命/坐标/主手/威胁行，只补工具结果没有的 `姿态/Worker 忙闲/待处理指令数`；若工具结果已带 `_awareness.currentZones`（MCP 通用附带字段），同时省略 `当前区域` 和 `区域提醒`，不重复传递。
- **实时数据源**：`GET /api/layers/live?audience=chat|worker` 在服务端纯内存直读 bot 坐标/血/饱食/氧气/主手耐久/姿态/Worker 任务/附近 14 格敌对怪/区域提醒（服务端 1s 缓存）；插件侧再做 `maxAgeMs`（默认 1.5s）单飞缓存与 `fetchTimeoutMs`（默认 180ms）有界超时降级——超时优先用带时间标记的旧快照，无旧快照直接原样走 `next()`，不阻塞模型请求。
- **配置**：插件配置 `liveContext`（`enabled`、`maxAgeMs`、`fetchTimeoutMs`、`maxChars`）。`mc_layers({action:"status"})` 会显示 `Ephemeral live context` 注入统计。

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

- 静态核心（19，预载）：基础 15 去掉 `mc_chat`/`mc_connect`/`mc_disconnect`（12）+ 进阶 7（`mc_search`/`mc_get`/`mc_craft`/`mc_smelt`/`mc_goto`/`mc_follow`/`mc_survival`）。
  ```
  mc_status, mc_wait, mc_stop, mc_look, mc_move, mc_use, mc_attack, mc_dig, mc_click, mc_screen,
  mc_observe, mc_inventory, mc_search, mc_get, mc_craft, mc_smelt, mc_goto, mc_follow, mc_survival, mc_memory
  ```
- 领域入口（如 `mc_fishing`）：插件 `start` 时通过新 MCP `/mcp`（`initialize` → `tools/list`）动态发现，只接受 `mc_<category>` 且不在移除清单/核心/硬禁止集合中的名字；**不预载**、在 Worker 需要时由 `load_tools` 按需加载。发现失败时退回静态 19 个。
- 硬禁止：`mc_chat`、`mc_connect`、`mc_disconnect`。旧工具（`mc_companion`、`mc_assist`、`mc_lua`、`mc_script`、`mc_idle`、`mc_mine`、`mc_world`、`mc_nav_action` 等）在 `LEGACY_REMOVED_MCP_TOOLS` 中显式拒绝，不进入预载或白名单（`mc_memory` 已作为跨会话记忆工具回归并纳入预载）。
- 工具隔离：子代理创建时（`agent/created`）`restrict({allow})` + 调用级 `guard` 双重限制；`allow` 仅含 `load_tools`、核心 19、已发现领域工具、原生 `mc_worker_report`/`mc_worker_ack`；其他（连接、聊天、旧工具、终端/SSH/Magpie 等）一律拒绝。Worker 推理等级锁定 `low`。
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

状态文件只保存本地 Chat Session ID、双流游标与上次服务端 pid（pid 变化时重置游标）。插件卸载时停止双流并释放子代理，只依赖 `lib/layer-client.js`。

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
```

## 10. 指令来源与安全边界

- `DirectiveOrigin` 继续在 `agent/pre-step` 核对实际接收消息：仅当前用户输入或插件本地关联的主人游戏聊天可触发 `directive`/`stop_worker`/`posture` 写入；同一消息只能使用一次；自动唤醒、报告、失败通知、定时旁白及非主人聊天均不能创建指令或停止 Worker。
- 控制工具不再向服务端传旧 `metadata.origin`（层 API 不接受该字段）；来源校验完全在插件本地完成，不是跨进程身份认证，请仅向可信本机调用方开放接口。
- Chat 连接操作：只在主人明确要求后由 Chat 通过 MCP `mc_connect`/`mc_disconnect` 处理；Worker 硬禁止两者；`disconnected` 不会唤醒 Worker，也不会自动重连。
