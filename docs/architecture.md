# 系统架构（新分层实现）

[返回首页](../README.md) · [代理层与记忆/陪伴设计](agent-architecture.md) · [工具契约](tools.md) · [重构状态与 TODO](architecture-redesign.md) · [开发指南](../CONTRIBUTING.md)

> 本文描述**当前已实现**的 TypeScript 分层架构。旧的 `McAgent` / `mc_assist` / 47 工具时代的内容已归档到 [src/legacy/](../src/legacy/README.md)，仅作过渡依赖与历史参考。仍有未完成项，集中列在文末。

## 1. 分层总览

```text
src/index.ts（启动包装）
  └─ src/app/main.ts  startApplication / runCli
       ├─ ProcessCore           进程级：DB + migrations、memory、presetRegistry、atlasRepository、adapterContext
       ├─ CompanionRuntime      进程级：layers 状态/指令/报告/上下文/SSE 中继
       ├─ SessionManager        连接/复用/切换/断开；当前会话 current() 动态解析
       │    └─ SessionRuntime   会话级：host、navigation、search、world、map、context、passive、tool runtime
       └─ AppServer             HTTP：REST + MCP Streamable HTTP POST /mcp + /api/map/* + /api/layers/* + /api/presets* + /ui/
```

- **`src/modules/**`**：12 个纯领域模块——`knowledge`、`memory`、`inventory`、`perception`、`navigation`、`building`、`acquisition`、`combat`、`reflex`、`idle`、`companion`、`automation`。全部严格 TypeScript、完全依赖注入；只经各自 `index.ts` 对外，禁止引用 `agent`/`McAgent`、`node:*`、动态 import、`require()`、显式 `any` 与旧 `core`；模块间只允许 import 对方 `index.ts` 且无环。
- **`src/ports/`**：`ActionContext`、`SessionIdentity`、`EnvPort`、`ClockPort`、`LoggerPort`、`AdapterContextPort` 等窄端口；模块自身的端口（如 `memory/repository.ts`、`perception/atlas-repository.ts`）由组合根注入实现。
- **`src/runtime/`**：端口实现与基础设施——`storage/`（PostgreSQL 仓库/迁移/连接池）、`platform/`、`adapters/`（compat-mod context 协议、memory sink/context provider）、`render/map-png.ts`、`tools/`（绑定、profiles、observe、domain entry）、`backends/`、`sandbox/`、`session/`。
- **`src/tools/{core,definitions}/`**：声明式工具契约（Zod、annotations、requirements、audiences、toolsets、执行策略）与注册表/运行时。
- **`src/interfaces/http/`**：`app-server.ts`、`map-api.ts`、`layer-api.ts`、`layer-stream.ts` 等 HTTP/SSE 与 MCP 入口。
- **`src/web/`**：新 2D 地图控制台静态页面与可复用模块。
- **`src/app/`**：唯一组合根；`main.ts`、`database.ts`、`runtime-core.ts`、`session-manager.ts`、`session-runtime.ts`、`companion-runtime.ts`。

架构规则由 [scripts/check-architecture.ts](../scripts/check-architecture.ts) 与 ESLint 自动校验；最近一次基线为 12/12 模块通过。

## 2. 启动、关闭与运行方式

- 新入口：`node src/index.ts serve [--host H] [--port P] [--web-root DIR] [--quiet]`，等价于 `npm start` / `npm run mcp:http`；解析器在 [src/app/main.ts](../src/app/main.ts)。只支持 HTTP serve CLI；`mcp:stdio`、`cli`、`doctor` 仍走旧 `src/legacy/index.js`（待迁移）。
- 默认监听 `127.0.0.1:8767`（`MC_AGENT_HOST` / `MC_AGENT_PORT` 可覆盖），无鉴权，请保持本机信任边界。
- `ProcessCore` 在启动时打开 PostgreSQL 并应用 `migrations/postgres/*.sql`；连接/迁移失败会让新入口**失败退出**。数据库 URL 取 `MC_AGENT_DATABASE_URL`，回退 `DATABASE_URL`，再回退 `postgresql://postgres@127.0.0.1:55432/mcagent`。
- `startApplication` 顺序：`process core` → `companion runtime` → `session manager` → 动态 HTTP 服务 → `createServer + listen` → companion `start()` → 可选 `autoConnect`。
- 优雅关闭（幂等、每步隔离失败）：**app server → companion runtime → session manager → process core**。`POST /api/shutdown` 先应答再延迟关闭；SIGINT/SIGTERM 注册/清理在组合根。

## 3. 会话生命周期与连接路由

- **`SessionManager`**（`src/app/session-manager.ts`）持有单个活动游戏会话：串行化连接/断开，同服同账号同模式的在线会话幂等复用（`reused: true`），切换目标时先路由/探测再断开旧会话，最终创建 `SessionRuntime` 并在进入世界后启动它。
- 连接路由使用 `src/runtime/session/**` 的新 TypeScript 实现（config/probe/router/adapters/cache/backend-registry/connector）；仅 `MineflayerBackend`/`HeadlessMcBackend` 低层客户端构造仍过渡引用 `src/legacy/backends/{mineflayer,headlessmc}.js`。`SessionManager` 不 import 旧 `McAgent`/`agent.js`。`mode` 是路由结果（`mineflayer`、`adapted:<id>`、`headlessmc`），`backend` 是实际执行引擎；自动探测、登录探测、路由缓存（`run/state/server-cache.json`，TTL 6 小时）与失败重探语义保持一致。
- **`SessionRuntime`**（`src/app/session-runtime.ts`）按连接装配：`SessionIdentity`/作用域、`SessionBackendAdapter` 与 `SessionToolHost`、`WorldModel`、`MapService`（预载当前作用域持久热点）、`PassivePerceptionRuntime`、`ContextBroker`、`SearchService`（atlas 持久索引 + 可选 live scanner/getExecutor）、`NavigationService`、`CraftToolService`/`SmeltToolService`（可选注入）、`bindToolRuntime` 生成的工具运行时与 profiles；断开/切换时 `stop()` 停被动循环与导航任务，`dispose()` 销毁运行时。
- **动态解析**：HTTP 服务只创建一次；每次请求通过 `manager.current()` 取当前会话的 tool runtime、map service、context broker 与 identity，因此连接/断开/重连不需要重建 HTTP 服务。
- 作用域：`SessionIdentity` 派生 `serverKey|dimension[|worldId]` 类作用域，用于记忆、地图、预设隔离；跨服务器/存档不混用。
- 进程/会话/调用三层：进程级（DB、memory、knowledge、preset registry）构造注入；会话级每连接一份；取消信号/超时/trace/identity 按次经 `ActionContext` 传入。

## 4. 工具运行时

- 静态工具面 21 个：**基础 15**（`status,connect,disconnect,chat,wait,stop,look,move,use,attack,dig,click,screen,observe,inventory`）+ **进阶 6**（`search,get,craft,smelt,goto,follow`），声明在 `src/tools/definitions/{base,advanced}.ts`；另有按预设类别动态生成的领域入口 `mc_<category>`（内置 `mc_fishing`）。
- `src/tools/core/` 提供 `defineTool`、`ToolRegistry`、`ToolRuntime`（Zod 校验、audience 门禁、execution 策略、结构化错误与遥测钩子）。`bindToolRuntime`（`src/runtime/tools/bind-tools.ts`）把每个工具绑定到注入的 host/服务，缺失依赖时注册仍然存在、调用返回 `CAPABILITY_UNAVAILABLE`，不会静默成功。
- **audience profiles** 由声明元数据导出（`src/tools/definitions/profiles.ts`）：`chat`（status/observe/chat/wait 等只读与沟通）、`worker`（全部基础+进阶，硬禁止 `chat/connect/disconnect`）、`plugin`（只读检查子集）、`admin`（全量）。领域入口对 `chat/plugin` 以只读方式调用 `domainEntry`，写动作返回 `PRESET_READ_ONLY`。
- **领域入口与预设**：`mc_<category>` 由 `src/runtime/tools/domain-tools.ts` 生成，转发到 `PresetRegistry.domainEntry`。无参/`action:"skill"` 返回 skill 手册；`{preset,args?,config?}` 执行；`list/get/validate/save/delete/enable/disable/export/import` 管理。内置预设（`mc_fishing_default`、`mc_fishing_patience`）随仓库，只读；自定义预设校验通过即生效并按作用域存 PostgreSQL（声明式步骤或受限沙箱脚本）。调用工具的循环由 `deferredInvoker` 在绑定后打破。
- `mc_observe` 在 `src/runtime/tools/observe-tools.ts` 单独实现：`state`（委托 host）、`scene/features/blocks/hotspots/inspect/legend/map_image`（读取 `WorldModel`/`MapService`/Atlas 仓库，`map_image` 返回 MCP 图片内容块 + 文本元数据）。
- 旧 47 个业务工具、`mc_assist`、`mc_companion`、`mc_script`、`mc_custom_tool`、`mc_memory` 等**不在新工具面**；旧实现仅存于 `src/legacy/`。

## 5. 感知、上下文与持久地图

- `perception` 模块提供：LOD 语义聚类（区域/地标 → 特征 → 方块）、`WorldModel`、`ThreatBoard`、`ContextBroker`、`PassivePerceptionRuntime`、`MapService`、`createLiveContainerScannerPort`、`AtlasRepository` 端口；PNG 渲染在 `src/runtime/render/map-png.ts`，PostgreSQL atlas 仓库在 `src/runtime/storage/postgres-atlas-repository.ts`。
- `CompatContextAdapter`（`src/runtime/adapters/compat-context*.ts`）实现 `AdapterContextPort`，消费 compat-mod 的 `/context/v1/{capabilities,players,events}`（配置项 `contextEnabled`、`contextExposeInventory`、`contextAllowPlayers`、`contextEventBufferSize` 位于 `compat-mod` 的 `[compat]` 段；无 mod/无桥/关闭时视为不可用并降级，不轮询不猜测）。`main.ts` 仅在存在 adapter context 时为被动感知注入 unref 调度器并启动。
- 记忆联动适配器已实现：`src/runtime/adapters/perception-memory-sink.ts` 与 `memory-context-provider.ts`，把显著感知变化写入记忆并把记忆先验作为 `ContextProvider` 提供给 `ContextBroker`。
- `ContextBroker` 按受众（chat/worker/plugin/reflex）构建 `ContextPacket`；`/api/context/pack?audience=...` 和 `/api/layers/stream` 帧内 `context` 使用它。
- 地图：`MapService` 产出 `MapScene`，`/api/map/*` 提供 `scopes/scene|snapshot/image/hotspots/hotspots/:id/inspect/legend/health/refresh`，`src/web/` 页面消费。持久缓存表（`atlas_hotspots`、`atlas_cells`、`atlas_coverage`、`container_item_index` 等，见 `002_atlas_schema.sql`）**只能被新观测 upsert 覆写或被显式删除/世界重置移除，绝不按时间过期**；`004_map_cache_no_expiry.sql` 已移除旧的 `expires_at` 列与索引。`observedAt`/`lastSeen`/`updatedAt`/`lastVerifiedAt` 只是新鲜度元数据；实时威胁/实体层可保留内存 TTL，不进入持久缓存。
- **当前限制**：`runtime/backends/protocol-perception-bridge.ts` 的协议轮询桥已在 `SessionRuntime` 有 raw backend 时默认启用（自身状态/局部方块样本/邻近敌对实体 → `WorldModel`），`game-event-bridge` 的聊天/受击/死亡/重生/断线事件会即时 `ingestGameEvent` 写入 `WorldModel`（敌对攻击者同时写入威胁），周期状态/方块采样仍为轮询；被动感知富上下文仍主要依赖适配器 mod；`reflex-runtime-adapter.ts` 已把 `ReflexEngine` 默认挂载到 `SessionRuntime`（周期自保 + 协议威胁订阅）；`idle-runtime-adapter.ts` 已把 `IdleController` 默认挂载到有 raw backend 的会话（`options.idle: false` 可关闭，默认预设 `survival_chill`，与 reflex/navigation/memory 共用端口），`inspect_chest`、`collect_furnace`、沙箱 `script`/declarative steps、`auto_sleep`（需后端确认 `sleeping` 状态）与 `gather_nearby`（`createIdleMiningPort` 实际挖方块）均已接通；仍缺真实游戏联调；Atlas cells 的 terrain 投影已接入 `MapService`，且有 atlas 仓库时由 `atlas-terrain-writer.ts` 从协议方块采样自动 upsert terrain cells。

## 6. 记忆、RAG 与 PostgreSQL

- `modules/memory` 经 `MemoryRepository` 端口访问存储，内含 `MemoryHub`、`WorldMemory`、`ExperienceMemory`、`IncidentMemory`、`ChestMemory`、`RagEngine`、`learning`/`episodes`/`skill-outcomes` 等；不 import `pg`、SQL 或文件系统。
- 检索：BM25 + 中英文分词 + 可选远程 OpenAI 兼容 embedding + RRF + 空间/时效加权；向量缓存存于 `memory_rag_vectors.vector double precision[]`，由确定性 Node 代码计算余弦（pgvector 暂缓）。embedding 配置环境变量为 `MC_AGENT_EMBEDDING_MODE/URL/MODEL/API_KEY/TIMEOUT_MS`（延迟、远程失败降级本地词法召回由 `RagEngine` 处理）。
- 迁移：`001_memory_schema`（世界/经历/经验/事故/危险点/候选/箱子/RAG 向量/元数据）、`002_atlas_schema`、`003_preset_schema`、`004_map_cache_no_expiry`；运行器 `src/runtime/storage/postgres.ts` 可重复执行，记录在 `mca_schema_migrations`。
- 旧 `run/state/task-episodes.json` 等 JSON 存储属于 legacy 路径，不是新入口的持久化方案。

## 7. 双层陪伴与 DSH 接入

- `CompanionRuntime`（`src/app/companion-runtime.ts`）为进程级，管理分层状态、指令邮箱（非破坏性 `POST /api/layers/directives`）、ack、Worker 报告、上下文包构建、SSE 流（`/api/layers/stream?audience=chat|worker|plugin`，heartbeat 15s）与 worker 生命周期信号；`layer-api.ts` 暴露 `/api/layers/status`、`/api/layers/directives[/ack]`、`/api/layers/reports`、`/api/layers/worker/stop`、`/api/context/pack`、`/api/presets[/:category/:name]`。
- **Chat + Worker 不变量**：Chat 是唯一面向玩家发言的层（`mc_chat`）；Worker 为任务级一次性子代理，不调用 `mc_chat`、`mc_connect`、`mc_disconnect`；指令写入不自动强杀当前任务，只有主人明确要求才 `stop`；意外掉线只通知 Chat，不自动重连。
- DSH 插件（`integrations/dsh-companion-plugin/`）已按新控制面重写：原生控制工具 `mc_layers`（start/status/directive/posture/stop_worker/stop/context），Worker 汇报/回执用插件原生 `mc_worker_report` / `mc_worker_ack`；页面是分层控制台并嵌入共享地图 `iframe`（`/ui/index.html?embed=1`）；不再调用 `mc_companion`/`mc_assist` 或旧 `/api/companion/*`。聊天绑定/身份校验在插件本地完成，服务端 `GET /api/layers/status` 的 chat 字段可能为空（无绑定写路由）。
- **当前限制**：重写后的插件与页面尚无真实 DSH 宿主 + 真实游戏会话的联调；插件运行管理器仍可能通过旧入口启动服务（以插件 README 为准）。详见 [dsh-layered-integration.md](dsh-layered-integration.md)。

## 8. 未完成项与已知缺口

1. **真实后端适配器**：`mc_get` 的 `getExecutor`、live 容器读取器、`mc_craft`/`mc_smelt` 的真实后端适配器尚未在入口默认接通，调用可能返回 `GET_PORT_UNAVAILABLE` / `CAPABILITY_UNAVAILABLE`；`mc_search` 的持久索引/仓库可用，但真实扫描与取物仍缺。
2. **感知、反射与空闲自主**：协议轮询桥、`reflex` 与 `idle` 已自动挂到 `SessionRuntime`（idle 受 `options.idle` 控制）；`game-event-bridge` 已转发 raw 游戏事件给 Companion/reflex/idle；仍缺协议感知事件 push、idle 部分行为端口（采集/容器/熔炉/睡眠/脚本）实现与真实联调。
3. **地图**：Atlas cells 的 terrain 投影已接入 `MapService`，并有 `atlas-terrain-writer.ts` 写入协议方块采样；页面无 SSE 实时更新。
4. **legacy 清理**：`SessionManager` 仅过渡依赖 legacy 低层客户端后端构造器；`src/legacy/**`、旧测试、`mcp:stdio`/`cli`/`doctor` 旧脚本待迁移删除。
5. **联调**：DSH 插件重写版无真实宿主/游戏联调记录。

> 上述缺口意味着新入口可以启动并提供工具/地图/层 API，但部分进阶工具与被动感知链路尚未达到“真实游戏后端全量可用”。以 [architecture-redesign.md](architecture-redesign.md) 的完成度表与 `npm run verify` / `npm test` 结果为准。
