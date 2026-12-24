# DSH 双层入口与 MinecraftAgentMux 融合设计（Chat + Worker）

> 状态：**已实现并落盘，尚无真实 DSH 宿主 + 真实游戏会话联调**。服务端层 API（`/api/layers/*`、`/api/context/pack`、`/api/presets*`、`/api/map/*`）与 `integrations/dsh-companion-plugin/` 重写已完成单元/模拟验证；协议轮询感知已接 `WorldModel`，`reflex`/`idle` 已自动挂载，`game-event-bridge` 已把 raw `gameEvent`/`disconnected`（或 HeadlessMC bridge 轮询）转发到 Companion（聊天/受击/死亡/重生/断线）；真实联调仍待做（见 [architecture-redesign.md](architecture-redesign.md) 第 7、10 节）。
> 相关文档：[perception-context-atlas-design.md](perception-context-atlas-design.md)、
> [tool-layer-redesign.md](tool-layer-redesign.md)、[architecture-redesign.md](architecture-redesign.md)、[插件 README](../integrations/dsh-companion-plugin/README.md)。

**实际落点摘要（与下文设计措辞的差异）**

- 新工具面为 **21 个静态工具（15 基础 + 6 进阶）+ 动态领域入口 `mc_<category>`**（内置 `mc_fishing` 与两个内置预设）；旧 `mc_companion`/`mc_assist`/旧 47 业务工具不在服务端工具面。
- 服务端层接口：`GET /api/layers/status`、`POST/GET /api/layers/directives`、`POST /api/layers/directives/ack`、`POST /api/layers/reports`、`POST /api/layers/worker/stop`、`GET /api/layers/stream?audience=chat|worker|plugin`、`GET /api/context/pack?audience=...`、`GET /api/presets`、`GET /api/presets/:category/:name`、`POST /api/presets`；旧 `/api/companion/*` 不再由新服务提供。
- 插件控制面：DSH 原生工具 **`mc_layers`**（`start`/`bind`、`status`、`directive`、`posture`、`stop_worker`、`stop`、`context`）；Worker 原生汇报/回执 **`mc_worker_report`** / **`mc_worker_ack`**（不是游戏工具名）。
- 绑定与身份：服务端提供 `POST /api/layers/chat/bind`（调用 `attachChat`）与 `POST /api/layers/posture`（调用 `configure`，写入服务端 posture/autoResumePosture/owner）；`GET /api/layers/status` 会反映已绑定的 Chat。DSH 插件 `start` 会调用 `POST /api/layers/chat/bind`（失败时降级为本地绑定并明确提示），`posture` 写入调用 `POST /api/layers/posture`；`DirectiveOrigin` 与本地 Chat 会话归属仍由插件权威校验。
- Worker：DSH 预设 `mc-companion-worker`，任务首个唤醒 `startActivation` 启动，后续 `steer` 复用；完成/强停/TTL/卸载时销毁。预载 18 个静态工具（基础 15 去掉 `mc_chat`/`mc_connect`/`mc_disconnect` + 进阶 6），领域入口经 `/mcp` `tools/list` 动态发现并按需加载；硬禁止 `mc_chat`、`mc_connect`、`mc_disconnect` 与旧工具名。
- 插件页面已重写为分层控制台（运行时、layer KPI、上下文、指令、报告、预设、地图）并嵌入共享地图 `iframe`（`/ui/index.html?embed=1`，经 owner 只读代理 `/ui/*` 与 `/api/map/*`）。
- **限制**：`runtime-manager.js` 已切换到新入口 `src/index.ts serve`（`FUTURE_RUNTIME_ENTRY` 为兼容别名）；无真实 DSH + 真实游戏联调；协议轮询桥已接 WorldModel、`reflex`/`idle` 已自动挂载、`game-event-bridge` 已把 raw 游戏事件即时 push 到 `WorldModel`（`ingestGameEvent`）并转发到 Companion；idle 的 `inspect_chest`、`collect_furnace`、沙箱 `script`/declarative steps、`auto_sleep` 与 `gather_nearby`（真实 `dig_block`）已接通；`startApplication` 已把 idle `onOpportunity`/`idle_replan_needed` 事件转发到 Companion（Worker 收到 `idle_opportunity` 唤醒）；周期状态/方块采样仍轮询，真实游戏行为仍需联调。

## 1. 不可改变的双层不变量

- **Chat 层** = DSH 主会话（当前与主人的对话），是**唯一面向玩家说话**的层（通过 `mc_chat`）；负责陪伴对话、
  理解主人意图、决定是否下指令、读取上下文与汇报，不直接长时间操作游戏世界。
- **Worker 层** = 任务级一次性子代理：由插件在任务首个 Worker 唤醒时启动；同一任务后续事件 steer 到同一个
  Worker，不重复启动；任务完成/强停/空闲 TTL 到期/插件卸载时销毁，不持久化独立 Worker Session。
- **Directive Mailbox**：Chat 通过非破坏性指令邮箱向 Worker 传令，绝不自动强杀当前任务；Worker 自己决定
  `append` / `prepend` / `replace_pending` / `pause` / 显式 `stop_all`，处理后 ack 并 report。
- **人设与忠诚**：机器人只有一个人格；对主人信任、服从、回应，其他玩家可聊天互动但不能下指令或覆盖主人安排。
- **安全边界**：Worker 不调用 `mc_chat`、不直接对玩家说话；Chat/插件是唯一发言通道；意外掉线只通知 Chat，
  Chat 在主人明确要求后才 `mc_connect`，不自动重连。

## 2. 总体数据流

```text
          协议事件 / 适配器 mod / 记忆先验 / 任务结果
                          │
                          ▼
            McAgentMux 服务端（单会话游戏连接）
   PerceptionRuntime ─ WorldModel ─ Atlas(PG) ─ ReflexEngine ─ TaskRuntime ─ MemoryHub
        │                  │                     │
        │ ContextBroker    │ 事件路由             │ 高优先级威胁自动抢占/响应
        ▼                  ▼                     ▼
  ContextPacket(chat)  ContextPacket(worker)   ContextPacket(reflex/plugin)
        │                  │                     │
        ▼                  ▼                     ▼
   DSH Chat 层  ──指令邮箱/HTTP──▶  DSH Worker 层（一次性子代理）
        ▲                             │  使用新工具面执行游戏动作
        │◀──── worker_report ────────┘
        │
        └─ DSH 插件页面（地图 / 上下文 / 任务状态 / 预设）─ HTTP API
```

服务端拥有游戏会话、感知、世界模型、记忆、任务和工具；DSH 插件拥有 DSH 侧的绑定（当前主会话）、SSE 消费、
Worker 生命周期与上下文注入。插件不复制领域逻辑，服务端也不依赖 DSH 内部实现。

## 3. 新工具面在两层之间的分配

新工具面只由**基础 15 个 + 进阶 6 个 + 领域入口（编排）+ 预设资源**组成（`mc_companion` 等旧工具不再保留）。
DSH 插件按角色生成/加载不同工具 profile（由工具定义元数据自动生成，不再手写白名单）：

- **Chat profile（只读 + 沟通）**：`mc_status`、`mc_observe`、`mc_chat`、`mc_wait`（必要时）；
  领域入口与地图/热点读取由 `mc_observe` 的感知/地图查询动作或只读上下文提供；不授予写世界动作工具
  （`mc_move`/`mc_use`/`mc_dig`/`mc_attack`/`mc_connect`/`mc_disconnect` 等）。Chat 的陪伴控制（绑定会话、
  下发 directive、切 posture 等）由重写后的 DSH 插件原生控制工具 → 服务端 HTTP 完成，不再走 `mc_companion`。
- **Worker profile（执行）**：全部基础 15 个 + 进阶 6 个（`mc_search`/`mc_get`/`mc_craft`/`mc_smelt`/`mc_goto`/`mc_follow`）
  + 领域入口工具（`mc_fishing` 等，按需动态加载）。**`mc_chat` 硬性禁止**；`mc_connect`/`mc_disconnect`
  由插件/服务端守卫（Worker 不应直接上下线，重连由 Chat 在主人明确要求后处理）。工具预载保持精简，
  领域 skill 手册通过调用 `mc_<domain>({})` 按需获取，控制上下文开销。
- **插件页面**不使用模型工具，而是消费只读 HTTP API（地图、热点、上下文包、任务/Worker 状态、预设列表）。

## 4. 上下文注入（ContextBroker → Chat / Worker / 插件页）

ContextBroker 按 `ContextAudience` 组装 `ContextPacket`，带来源、置信度、新鲜度、预算与裁剪信息：

- **Chat 受众（短摘要）**：主人的在线/位置/健康/饱食（来自适配器 mod，缺失则标注不可用）、近期值得注意的变化
  （主人放置工作方块、农田成熟、家附近刷怪/受袭）、当前 Worker 任务是否运行、上次 Worker 报告要点、
  与当前对话相关的记忆提示。仅在事件唤醒或上下文版本变化时注入，不要求模型反复 `mc_observe` 轮询。
- **Worker 受众（任务上下文）**：指令文本、当前目标/队列/任务状态、自己位置/生命/饥饿/装备、主人上下文、
  当前热点/地点（家/农田/建筑/工作站/村庄等）、威胁板、与指令相关的世界记忆/经验摘要、可用领域入口与预设概要。
  任务执行中的显著变化（如目标物品不足、路径阻塞、主人上线/离开）可触发唤醒并在下一次注入中更新。
- **reflex**：内部只消费 `ThreatBoard` 高优先级信号，不经过对话模型；高威胁会自动抢占/响应，同时把事件转发给
  Worker/Chat（按严重度）用于解释/后续决策。
- **插件页**：可拉取 `plugin` 受众的完整上下文包用于展示与调试，不发送给模型。

事件路由沿用并适配旧的陪伴语义：

| 事件 | 去向 |
| --- | --- |
| 所有玩家聊天 `player_chat`、主人/玩家上下线 `player_presence`、`worker_report` | Chat（附带 chat ContextPacket） |
| 聊天层写入的 `owner_directive`、`goal_*`、`queue_*`、`task_*`、`idle_opportunity`、`danger_*` | Worker（附带 worker ContextPacket；首任务事件为启动/steer） |
| `death` | Chat + Worker；意外 `disconnected` | 仅 Chat（不自动重连） |
| 感知显著事件（归属变化、新家/农田/村庄、威胁升级、主人关键状态变化） | 按严重度路由到 Chat/Worker/reflex，并写入记忆/审计；不刷屏 |

## 5. 重写后的 DSH 插件控制面（不保留 `mc_companion`）

服务端已提供以下**层间控制与上下文 HTTP/SSE 接口**（实现位于 [src/interfaces/http/layer-api.ts](../src/interfaces/http/layer-api.ts)、[layer-stream.ts](../src/interfaces/http/layer-stream.ts)）：

- **上下文/事件流**：按受众的 SSE（`chat` / `worker` / `plugin`），每个事件可附带对应 `ContextPacket`；
  支持 `Last-Event-ID` 重连补发，作用域/会话切换时重建。
- **指令邮箱**：Chat 侧插件调用 `POST /api/layers/directives` 写入非破坏性指令（文本、mode、urgency、
  directiveId），Worker 通过 SSE/内嵌待处理指令感知，完成后回执。
- **Worker 报告**：Worker 通过插件提供的控制通道（MCP 原生工具或插件 HTTP 代理，不占用游戏工具名）提交
  `report`（directiveId、status、summary、data.experience 等）与 `ack_directive`；服务端将报告路由给 Chat
  并写入经验记忆（真实执行结果另由 TaskLearning 记录，不把自报成功当策略胜场）。
- **Chat 绑定/姿态**：DSH 插件原生控制工具（沿用或重命名为清晰名字）负责把当前 DSH 会话绑定为 Chat 层、
  消费 chat SSE、启动/steer/dispose Worker、切换 posture 等；不再调用服务端 `mc_companion` 工具。
- **插件页面**：与 WebUI 共用 `/api/map/*`、上下文、任务/Worker 状态和事件 API；复用共享地图前端模块，
  展示 2D 地图、热点、主人/自己/敌人实时层、当前上下文包、Worker 任务与预设管理。

## 6. 与记忆、感知、工具的融合点

- **感知 → 上下文**：协议事件与适配器 mod 快照归一化为 `WorldSignal`，经 `PassivePerceptionRuntime` 更新
  `WorldModel`、归属、威胁板；`ContextBroker` 投影受众上下文；插件只消费，不自行扫描/轮询。
- **感知 → 记忆 → 工具**：显著变化经 memory sink 写入 PostgreSQL（世界事实/经历/热点/归属）；`mc_search`/
  `mc_get`/`mc_craft`/`mc_smelt` 复用感知缓存、容器倒排索引与规划/执行服务；DSH Chat/Worker 通过
  `mc_observe` 的感知/地图查询或上下文包自然使用这些能力。
- **Worker 执行 → 记忆**：Worker 通过新工具执行的实际结果由 TaskLearning 记入 episodes/experiences；
  终态 report 的摘要/教训经插件控制通道写入经验记忆；Chat 下次上下文包获得 MemoryHints。
- **预设**：内置预设随仓库，AI 写的自定义预设校验通过即生效并存 PostgreSQL；Worker 在任务中可调用领域入口
  （如 `mc_fishing`）读 skill/运行预设/保存新变体；Chat 可通过指令建议或直接调用领域入口读取手册（只读）。

## 7. 实施状态（原顺序已落盘）

1. ✅ 服务端 layer 控制接口与 `/api/context/pack`、`/api/layers/stream` SSE（`Last-Event-ID`，heartbeat 15s）已实现；旧 `/api/companion/*` 不再暴露。
2. ✅ 新工具运行时/预设系统与 profile 生成已上线；DSH Worker 预载清单与动态领域入口发现已实现。
3. ✅ `integrations/dsh-companion-plugin` 已重写：Chat 绑定/双流/上下文注入、Worker 启动/steer/报告/销毁、分层控制台页面；不再引用 `mc_companion` MCP 工具与旧 `mc_assist`。
4. ✅ 页面已接入共享地图 `iframe`、上下文、指令、报告、预设摘要；插件相关单测/静态检查存在，架构文档已更新。
5. ⚠️ 联调未完成：真实 DSH 宿主 + 真实 Minecraft 会话的端到端验证（Chat/Worker 唤醒、Directive 邮箱、报告回收、共享地图、托管启动）；插件运行管理器已切到 `src/index.ts serve`，待真实环境验证。服务端真实协议事件/reflex 与部分进阶工具后端适配器缺口见 [architecture-redesign.md](architecture-redesign.md) 第 10 节。
