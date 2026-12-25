# 模块化重构与 TypeScript 严格迁移：状态与设计记录

> 状态（重构收尾快照）：**核心迁移已完成，P4 收尾与真实后端接线进行中**。本文是重构决策与验收依据；当前运行方式与分层以 [architecture.md](architecture.md) 为准，感知/上下文/地图与 DSH 集成的已实现差异见 [perception-context-atlas-design.md](perception-context-atlas-design.md) 与 [dsh-layered-integration.md](dsh-layered-integration.md)。
>
> 目录现状：旧单体内核（原 `src/core`、`src/mcp`、`src/backends`、`src/web`、旧 `src/tools/*.js`、旧 `src/config.js`/`src/index.js`）已归档到 `src/legacy/`，只作旧测试兼容与低层后端构造过渡载体；**尚未删除**。配置/探测/路由/适配器/缓存/后端注册表已迁入 `src/runtime/session/**`；`SessionManager` 仅过渡引用 legacy 的 `MineflayerBackend`/`HeadlessMcBackend` 构造器。新代码在 `src/modules/`、`src/ports/`、`src/runtime/`、`src/tools/{core,definitions}/`、`src/app/`、`src/interfaces/http/`、`src/web/`。切勿在 `src/legacy/` 新增功能。

## 1. 为什么要重设计（历史动因）

旧代码已有分层意识，但 `McAgent` 同时承担路由、会话、工具分发、安全闸门、技能容器、记忆与陪伴入口，业务模块通过 `this.agent`/`agent.skills` 互相穿透：模块边界靠约定，分发是混合特例的 `if` 链，前端/MCP/REST/后端/业务混在同一棵树，纯 JS 缺乏编译期契约。重构目标是让目录表达职责、依赖显式注入、横切关注点由工具运行时统一处理，并以最严格 TypeScript 防止回退。

## 2. 已确定并落地的设计决策

| 决策 | 落实情况 |
| --- | --- |
| 顶层布局 | `src/modules/<模块>/` 领域模块；`app/`、`interfaces/`、`tools/`、`runtime/`、`ports/`、`shared/`、`web/` 分层已建立 |
| 模块入口 | 每个模块只通过 `index.ts` 对外；跨模块只能 import 对方 `index.ts`（架构守卫强制） |
| 依赖注入 | 模块构造/工厂显式接收依赖；**模块内零 `agent`/`McAgent` 引用、零 Node 内置导入**，不保留“先搬后断奶”形态 |
| 会话生命周期 | 世界/后端相关模块为会话级，连接时由 `SessionRuntime` 组装，断开/切换销毁重建；`knowledge`、`memory`、数据库、预设注册表等为进程级 `ProcessCore` |
| 调用上下文 | 取消、超时、trace、`SessionIdentity` 按次经 `ActionContext` 显式传入 |
| 语言与约束 | 全部严格 TS（`erasableSyntaxOnly`、`exactOptionalPropertyTypes` 等），模块禁 `any`/Node 内置/动态 import/循环依赖；由 `npm run verify` 检查 |
| 持久化 | PostgreSQL（本地库 `postgresql://postgres@127.0.0.1:55432/mcagent`，`npm run db:start`）；领域模块只依赖异步仓库端口，SQL 与 `pg` 在 `src/runtime/storage/` |
| 扩展能力来源 | 服务端数据经 `compat-mod` 的可选 `AdapterContextPort`（`/context/v1/*`）提供；无 mod 不获取、不猜测、不轮询 |
| 被动感知与地图 | `perception` 的常驻被动感知 + WorldModel + ContextBroker + `MapService` + PostgreSQL atlas；WebUI 与 DSH 插件页共用 `/api/map/*`；AI 经 `mc_observe` 的 `scene/features/blocks/hotspots/inspect/legend/map_image` 读图与下钻（原 `mc_map` 独立工具并入 `mc_observe`） |
| 工具面重建 | 旧 47 个业务工具/`mc_assist`/`mc_companion`/旧脚本工具不再保留；新面为 21 个静态工具（15 基础 + 6 进阶）+ `mc_<category>` 动态入口 + 声明式/沙箱预设 |
| DSH 插件重写 | 插件与页面已重写为 Chat + Worker 双层 + 共享地图 iframe，使用 `mc_layers`/`mc_worker_report`/`mc_worker_ack` 与新 `/api/layers/*`；不再调用旧 `mc_companion` |

## 3. 模块表与实际目录

实际目录（以代码为准）：

```text
src/
  index.ts                 # 仅进程启动包装 → app/main.ts
  app/
    main.ts                # startApplication / runCli（组合根，HTTP + MCP + 动态服务）
    database.ts            # DB URL 解析、连接池、迁移
    runtime-core.ts        # 进程级 ProcessCore：memory、presetRegistry、atlasRepository、adapterContext
    session-manager.ts     # 连接/复用/切换/断开（使用 src/runtime/session 新 TS 组件；仅低层 backend 构造过渡）
    session-runtime.ts     # 会话级装配：host、world、map、context、passive、navigation、search、评测工具
    companion-runtime.ts   # 进程级 layers：指令/报告/上下文/SSE
    app-logger.ts, index.ts
  interfaces/http/
    app-server.ts          # REST + MCP POST /mcp + 静态 /ui/ + 动态路由
    map-api.ts, map-queries.ts, map-types.ts
    layer-api.ts, layer-stream.ts, layer-types.ts
  tools/
    core/                  # registry / runtime / defineTool / errors
    definitions/           # base(15), advanced(6), profiles
  runtime/
    storage/               # postgres、memory/atlas/preset repositories、迁移应用
    platform/node.ts
    adapters/              # compat-context*, perception-memory-sink, memory-context-provider
    render/map-png.ts
    sandbox/preset-sandbox.ts
    session/session-scope.ts
    tools/                 # bind-tools、service-adapters、observe-tools、domain-tools、profiles、session-tool-host
    backends/              # session-backend-adapter、search-ports、raw-backend-types
  ports/                   # context, platform, session
  modules/                 # 见下表（12 个）
  shared/                  # errors, text-encoding
  web/                     # 2D 地图控制台静态资源（index.html / map-viewer.js / map-api-client.js / map-geometry.js）
  legacy/                  # 旧内核、旧 MCP/工具/技能/后端/WebUI、旧配置解析（过渡存档）
```

| 模块 | 职责 | 新模块主要文件 | 备注 |
| --- | --- | --- | --- |
| `knowledge` | 静态游戏知识、方块/物品/食物/装备、模组注册表与指南、工具选择 | `blocks/{shape,taxonomy}`、`items/data`、`mods/*`、`tool-selection`、`localization` | 严格 TS，无 I/O |
| `memory` | 记录、RAG 检索、作用域、学习、经历/经验/事故/箱子记忆 | `hub`、`rag-engine`、`repository`、`episodes`、`learning`、`skill-outcomes`、`*memory`、`embedding-config` | PG 仓库适配器在 runtime；向量 `double precision[]` |
| `inventory` | 背包/装备/进食/丢弃/容器/转移等原子物品操作 | `service`、`plan`、`items`、`transfer`、`guards`、`ports` | 服务与端口已迁移；真实 host 适配器视后端 |
| `perception` | 被动感知、WorldModel、LOD 聚类、ContextBroker、MapService、Atlas 端口、PNG 渲染输入 | `world-model`、`lod`、`context-broker`、`passive-runtime`、`map-service`、`atlas-repository`、`builders` | 协议事件接入未完；地形 cells 投影未并入 MapService |
| `navigation` | 寻路、矿道/路线规划、执行/续跑/取消、守卫、路点、交互站位 | `service`、`pathfinder`、`route-planner`、`actions`、`waypoints`、`config`、`guard`、`block-search` | 会话中由 `SessionBackendAdapter.createNavigationService()` 或注入提供 |
| `building` | 蓝图/预设、材料预检、放置与回读、保护区、工作站放置 | `blueprint`、`presets`、`placement`、`placement-geometry`、`service`、`runtime`、`structure-renderer`、`workstation` | 新工具面未单列 build 工具（归领域/预设） |
| `acquisition` | 采矿/采集、合成、烧炼、递归获取、容器搜索与取物规划 | `search-service`、`search-ports`、`craft-service`/`craft-planner`、`smelt-service`/`smelt-plan`、`obtain-*`、`mining-plan`、`guards` | search 索引可用；真实 live 扫描/取物/craft/smelt 适配器缺口见 TODO |
| `combat` | 主动战斗、战术、伤害来源判定 | `service`、`combat-tactics`、`damage`、`damage-assessment` | 严格 TS，注入端口 |
| `reflex` | 常驻保命反射：低血拦截、进食、重生、溺水、危险撤离、自卫触发 | `engine`、`rules`、`threat-board`、`ports` | 已迁移，并通过 `runtime/backends/reflex-runtime-adapter.ts` 默认挂到 `SessionRuntime`（真实联调待做） |
| `idle` | Layer B 闲置自主：计划、预设、行为积木、计划持久化 | `controller`、`plan`、`plan-store`、`presets`、`behaviors`、`state`、`adapters` | 已迁移，已通过 `runtime/backends/idle-runtime-adapter.ts` 默认挂到有 raw backend 的 `SessionRuntime`（`options.idle: false` 可关闭；部分行为端口仍为 `UNSUPPORTED` 降级） |
| `companion` | 双层陪伴编排、指令邮箱、报告、audience 规则、路由 | `controller`、`directives`、`reports`、`router`、`ports`、`types` | 由 `CompanionRuntime` 与 `/api/layers/*` 驱动 |
| `automation` | 预设注册表/双形态执行、领域入口路由、行列与脚本资源模型 | `preset-registry`、`preset-types`、`builtin-presets`、`declarative-runner`、`sandbox` | 仅内置 `fishing` 类别目前随仓库；队列/管线旧实现仍在 legacy |

进程/协议基础设施：`app/runtime-core.ts`、`app/session-manager.ts`、`app/session-runtime.ts`、`app/companion-runtime.ts` 替代旧 `McAgent` 组合；旧 `core/assistant.js`、`core/event-hub.js`、`core/tool-monitor.js`、`core/skills/*` 暂留 legacy 作为存档/旧测试依赖，待低层连接迁移后删除。依赖与注入规则由 [`scripts/check-architecture.ts`](../scripts/check-architecture.ts) 与 [`eslint.config.js`](../eslint.config.js) 强制，最近基线 **12/12 模块通过**。

## 4. 依赖与注入规则

三类依赖：**进程级**（`config`/`logger`/`clock`/storage/`knowledge`/`memory`/预设注册表）；**会话级**（每个连接一个 `SessionScope`：后端窄端口与 `perception`/`inventory`/`navigation`/`building`/`acquisition`/`combat`/`reflex`/`idle` 服务）；**调用级**（`ActionContext`：取消、超时、traceId、`SessionIdentity`）。

强制规则（已由守卫/ESLint 检查）：

- 模块内禁止 import/引用 `McAgent`、标识符 `agent`、`src/core`、`src/legacy`、`backends`、`runtime`、`interfaces`、`tools`；
- 模块内禁止 `node:*`/Node 内置、动态 `import()`、`require()`；I/O 经 `src/ports` 注入；
- 模块间只能 import 其他模块 `index.ts`，依赖图无环；
- 模块实现必须为 `.ts`，禁止显式 `any`、非空断言（ESLint）；
- 组合根（`src/app/`）是唯一同时知道所有模块与后端的层。

## 5. TypeScript、测试与工具链

- TypeScript 5.9.x；Node.js ≥ 22.18 原生类型擦除运行 `.ts`；`erasableSyntaxOnly` 不使用需要转译的 enum/namespace/参数属性，因此新入口无需构建即可 `npm start`。
- `tsconfig.json` 开启 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`noImplicitOverride`、`noPropertyAccessFromIndexSignature`、`noImplicitReturns`、`noFallthroughCasesInSwitch`、`noUnusedLocals`、`noUnusedParameters` 等。
- Lint：`typescript-eslint` strict/stylistic 类型检查，禁止 `any`、非空断言，要求显式返回类型与 `consistent-type-imports` 等。迁移期旧 `.js` 不纳入 lint，新 `.ts` 全量适用。
- 测试：新模块与新入口有 `.test.ts`/`.test.mjs` 单元与集成测试；旧 `.test.mjs` 仍引用 legacy 路径，迁移时改导入而非改断言含义。
- **验证结果（重构收尾基线）**：`npm run verify` 通过（`check:arch` 报告 12/12 模块）；`npm test` 使用 `MC_AGENT_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/mcagent_test` 开启集成后共 **910 项：907 pass、3 skip（旧 DSH runtime 测试标记跳过）、0 fail**。

## 6. PostgreSQL 持久化与地图缓存语义

- 本地开发库：`npm run db:start`（便携 PostgreSQL 17 位于 `.local/pg`，默认 `postgresql://postgres@127.0.0.1:55432/mcagent`）；`db:stop`/`db:status`/`db:migrate`/`db:url` 管理生命周期。`.local/pg` 忽略入库；`.env.example` 给出 `MC_AGENT_DATABASE_URL`。新入口启动时打开数据库并应用迁移，连接失败即失败退出。
- 迁移清单：
  - [`001_memory_schema.sql`](../migrations/postgres/001_memory_schema.sql)：`memory_world_entries`、`memory_episodes`、`memory_experiences`、`memory_incidents`、`memory_hazards`、`memory_candidates`、`memory_chests`、`memory_rag_vectors`、`memory_meta`；向量用 `double precision[]`，余弦/BM25/RRF 在应用层 `RagEngine` 完成（pgvector 暂缓）。
  - [`002_atlas_schema.sql`](../migrations/postgres/002_atlas_schema.sql)：`atlas_hotspots`、`atlas_cells`、`atlas_coverage`、`container_item_index` 等地图/索引表。
  - [`003_preset_schema.sql`](../migrations/postgres/003_preset_schema.sql)：自定义预设表（按作用域/用户、版本、启用状态）。
  - [`004_map_cache_no_expiry.sql`](../migrations/postgres/004_map_cache_no_expiry.sql)：移除地图缓存的 `expires_at` 列与过期索引。
- 迁移运行器：[`src/runtime/storage/postgres.ts`](../src/runtime/storage/postgres.ts) 的 `applyPostgresMigrations` 以 `mca_schema_migrations` 记录已应用文件，可重复执行；集成测试用 `MC_AGENT_TEST_DATABASE_URL` 跑真实 PostgreSQL 往返。
- **地图缓存绝不按时间过期**：`atlas_hotspots`、`atlas_cells`、`atlas_coverage`、`container_item_index` 写入后一直有效，不设 `expires_at`、不按时间衰减/清理；只能由同作用域/主键的新观测 upsert 覆写，或由显式删除/世界重置路径移除。`observedAt`/`lastSeen`/`updatedAt`/`lastVerifiedAt` 仅作新鲜度元数据；实时威胁/实体的 `expiresAt`/TTL 只在 `WorldModel`/`ThreatBoard` 内存层与实时投影中生效，不写入持久缓存。
- 容器记录保留未加载/较早观测（标注新鲜度而非删除），`mc_search` 使用持久倒排索引；但真实 live 扫描与取物适配器尚未接通（见 TODO）。

## 7. 感知、上下文与地图完成度

详细契约见 [perception-context-atlas-design.md](perception-context-atlas-design.md)，当前实际：

- ✅ `AdapterContextPort` + compat-mod `/context/v1/{capabilities,players,events}` 归一化适配器（`src/runtime/adapters/compat-context*.ts`）；配置 `contextEnabled`、`contextExposeInventory`、`contextAllowPlayers`、`contextEventBufferSize` 在 compat-mod `[compat]`；无 mod 不获取。
- ✅ `perception` 的 LOD 聚类、`WorldModel`、`ThreatBoard`、`PassivePerceptionRuntime`、`ContextBroker`、`MapService`；`main.ts` 在 adapter context 存在时为被动感知注入 unref 调度器。
- ✅ 感知记忆 sink（`perception-memory-sink.ts`）与记忆上下文提供者（`memory-context-provider.ts`）适配器已实现；`MemoryHub`/`RagEngine`/PG 仓库已实现。
- ✅ `MapService` + `src/runtime/render/map-png.ts` + atlas PG 仓库 + `/api/map/*` + `src/web/` 地图控制台；`mc_observe` 提供 `scene/features/blocks/hotspots/inspect/legend/map_image`。
- ✅ 协议轮询桥（`runtime/backends/protocol-perception-bridge.ts`，`SessionRuntime` 有 raw backend 时默认启用）已把自身状态/局部方块样本/邻近敌对实体喂入 `WorldModel`；✅ `reflex-runtime-adapter` 默认启动 ReflexEngine（1s 周期自保 + 订阅协议威胁 `subscribeThreats` + 自动进食/溺水/危险撤离/基础自卫/夜间安全）；✅ `idle-runtime-adapter` 默认挂载 IdleController；✅ `game-event-bridge` 订阅 raw `gameEvent`/`disconnected`（或轮询 HeadlessMC bridge）并把聊天/受击/死亡/重生/断线即时 `ingestGameEvent` 进 `WorldModel`（`protocol-observed` 信号；敌对攻击者写入 `hostile-entity` 威胁）且转发给 Companion（`main.ts` 接 `companion.publishEvent`，`mc_chat` 成功调用 `noteOutgoingChat`）；⚠️ 周期状态/方块/实体采样仍为轮询，富上下文主要依赖适配器 mod。
- ✅ `atlas_cells` 的 terrain 投影已接入 `MapService`（`runtime/adapters/atlas-map-source.ts`）；`runtime/adapters/atlas-terrain-writer.ts` 在 `SessionRuntime` 有 atlas 仓库时订阅协议方块采样并 upsert terrain cells（最高方块/列）；WebUI 无 SSE 实时更新。
- ✅ `reflex` 已自动挂到新 session 并订阅协议威胁（`SessionReflexOptions` 可配置/关闭）；✅ `idle` 已通过 `idle-runtime-adapter` 默认挂到有 raw backend 的 session（`SessionIdleOptions` 可配置/关闭，默认预设 `survival_chill`）；✅ idle 的 `containers.scan/inspect`、`furnaces.collect`、沙箱 `scripts`/declarative steps、`rest.sleep` 与 `acquisition.mine`（`createIdleMiningPort`：findBlocks→导航→`interact dig_block`→仅统计确认破坏的方块，异步执行并以 `lastResult()` 暴露结果）均已接通；⚠️ 真实游戏联调待做，`collect_drops` 掉落物收集由 idle 自身行为处理而非 mining 端口；`WorldModel → reflex` 的全量抢占链路仍为简化/待联调。

## 8. DSH 插件重写（Chat + Worker）

- `integrations/dsh-companion-plugin/` 已按新控制面重写：Chat = 当前 DSH 主会话（唯一发言层，只读 + `mc_chat`）；Worker = 任务级一次性子代理（不调用 `mc_chat`/`mc_connect`/`mc_disconnect`）；Directive Mailbox 非破坏性、只有主人明确要求才 `stop_worker`。
- 原生控制工具 `mc_layers`（start/status/directive/posture/stop_worker/stop/context），Worker 汇报/回执为 `mc_worker_report`/`mc_worker_ack`；Worker profile 预载 18 个静态工具，领域入口经 `/mcp` `tools/list` 动态发现并按需加载；旧工具名在移除清单中显式拒绝。
- 插件页面已重写为分层控制台（运行时、layer 状态、上下文、指令、报告、预设、地图摘要）并嵌入共享地图 `iframe`（`/ui/index.html?embed=1`，经 owner 代理只读访问 `/ui/*`）。插件只调用 `/api/layers/*`、`/api/context/pack`、`/api/presets*`、`/api/map/*`。
- 服务端 `layer-api.ts` 暴露 `/api/layers/status|directives[/ack]|reports|worker/stop|stream`、`/api/context/pack`、`/api/presets[/:category/:name]`；Chat 绑定/身份校验在插件本地，服务端 status 的 chat 字段可能为空（只读姿态）。
- **未完成**：重写后的插件/页面没有真实 DSH 宿主 + 真实游戏会话的联调；插件运行管理器 (`runtime-manager.js`) 仍按旧入口启动服务（`FUTURE_RUNTIME_ENTRY` 预留），待切到 `src/index.ts` 并验证迁移。

## 9. 阶段状态

| 阶段 | 状态 | 说明 |
| --- | --- | --- |
| P0 | ✅ 完成 | 架构决策、TS 严格配置 + ESLint + 架构守卫、共享叶子模块 |
| P1 | ✅ 完成 | 本地 PostgreSQL + schema/迁移、`knowledge`、`memory`、仓库端口、PG 适配器、`app/database`、`SessionScope`/`ports` |
| P2 | ✅ 模块迁移完成，✅ 采集后端接线已接通 | 12 个领域模块均已迁入严格 TS/注入；`acquisition-runtime-adapter` 已默认接通 raw backend 的 `mc_craft`/`mc_smelt`/live scanner/`mc_get` getExecutor（仍有可选端口限制与真实联调待做） |
| P3 | ✅ 完成 | `reflex`/`idle`/`companion`/`automation` 已迁移；`SessionManager`+`SessionRuntime`+动态工具运行时替代 `McAgent`；`reflex` 已自动挂载并接协议威胁，`idle` 已通过 `idle-runtime-adapter` 默认挂载（部分端口降级，真实联调遗留）；旧文件仍留 legacy 作为旧测试/脚本依赖 |
| P4 | ⏳ 进行中 | 新入口/HTTP/地图/层 API/插件/协议感知/reflex/idle/真实工具链已完成并真实联调；legacy 低层协议后端已收敛到唯一 seam `src/backends/default-backends.ts`，尚待用严格 TS 实现替换该 seam 并删除 `src/legacy/**` |

## 10. 剩余 TODO（按依赖顺序）

1. **真实后端适配器**：`acquisition-runtime-adapter` 已接通 `getExecutor`（`mc_get`）、live 容器读取器（`mc_search`）、`mc_craft`/`mc_smelt` 会话服务；下一步做真实 Minecraft 后端联调，并补齐可选 `InventoryService`/`MemoryPort`/工作站放置/`collectDrops`/LOS 重试。
2. **协议感知与 reflex 接入**：把协议方块/实体/状态事件规范化为 `WorldSignal` 喂入 `WorldModel`；实现自动被动循环的协议输入；把 `Permitted` 的威胁信号接到 `reflex` 引擎并挂载到 `SessionRuntime`；`idle` 已完成自动挂载与 Controller 生命周期接线，剩余采集/容器/熔炉/睡眠/脚本等行为端口实现与真实联调。
3. **地图收尾**：`atlas_cells` terrain 投影已接入 `MapService`；补地图 SSE/刷新端到端验证。
4. **legacy 清理**：`SessionManager` 的 config/probe/router/adapters/cache/backend-registry 已迁到 `src/runtime/session/`；剩余低层 `MineflayerBackend`/`HeadlessMcBackend`（及其内部依赖）待迁出；迁移旧测试与旧脚本（`mcp:stdio`、`cli`、`doctor`、`test:nav`）到新入口或正式移除；删除 `src/legacy/**`。
5. **DSH 联调**：用真实 DSH 宿主 + 真实 Minecraft 会话验证 Chat/Worker 双流、指令邮箱、报告、地图 iframe；把插件运行管理器从旧入口切到 `src/index.ts`。
6. **文档与辅助 README 同步**：`src/web/README.md`（“服务端尚未挂载”已过时）、`integrations/README.md`（插件仍标“重写中”）、`integrations/dsh-companion-plugin/README.md` 的运行入口说明；旧配置脚本的显式迁移说明。
7. **待评估**：`mc_observe`/地图在真实无视觉模型下的上下文预算与裁剪；pgvector 在 embedding 常态化后的接入；领域类别清单的扩展（当前仅内置 `fishing`）。

## 11. 迁移约束（仍是规则）

- 对外工具面按 [tool-layer-redesign.md](tool-layer-redesign.md) 重建：不保留旧业务工具/别名、`mc_assist`/`mc_companion`；新工具面只由通用原语 + 进阶工具 + 领域入口 + 预设资源组成。
- 每个阶段独立可运行、可测试、不长时间停在编译不过的中间状态；
- 不针对单个方块/物品/模组写特判或堆 `if` 分支；
- 旧测试是回归安全网：迁移期间不改断言含义，只改导入路径与必要的类型标注；新代码不新增对 `src/legacy/` 的依赖。
