# 模块化架构状态与设计决策

[返回首页](../README.md) · [系统架构](architecture.md) · [工具契约](tools.md) · [感知与地图](perception-context-atlas-design.md) · [DSH 双层集成](dsh-layered-integration.md)

> 当前代码位于严格 TypeScript 分层结构：`src/modules/`、`src/ports/`、`src/runtime/`、`src/backends/`、`src/tools/{core,definitions}/`、`src/app/`、`src/interfaces/http/`、`src/web/`。连接编排位于 `src/runtime/session/**`。

## 1. 核心设计决策

| 决策 | 落实情况 |
| --- | --- |
| 顶层布局 | `src/modules/<模块>/` 领域模块；`app/`、`interfaces/`、`tools/`、`runtime/`、`ports/`、`shared/`、`web/` 分层 |
| 模块入口 | 每个模块只通过 `index.ts` 对外；跨模块只能 import 对方 `index.ts`（架构守卫强制） |
| 依赖注入 | 模块构造/工厂显式接收依赖；模块内零 `agent` 引用、零 Node 内置导入 |
| 会话生命周期 | 世界/后端相关模块为会话级，连接时由 `SessionRuntime` 组装，断开/切换销毁重建；`knowledge`、`memory`、数据库、预设注册表等为进程级 `ProcessCore` |
| 调用上下文 | 取消、超时、trace、`SessionIdentity` 按次经 `ActionContext` 显式传入 |
| 语言与约束 | 全部严格 TS（`erasableSyntaxOnly`、`exactOptionalPropertyTypes` 等），模块禁 `any`/Node 内置/动态 import/循环依赖；由 `npm run verify` 检查 |
| 持久化 | PostgreSQL（默认 `postgresql://postgres@127.0.0.1:55432/mcagent`，`npm run db:start`）；领域模块只依赖异步仓库端口，SQL 与 `pg` 仅在 `src/runtime/storage/` |
| 扩展能力来源 | 服务端数据经 `compat-mod` 的可选 `AdapterContextPort`（`/context/v1/*`）提供；无 mod 不获取、不猜测、不轮询 |
| 被动感知与地图 | `perception` 的常驻被动感知 + WorldModel + ContextBroker + `MapService` + PostgreSQL atlas；WebUI 与 DSH 插件页共用 `/api/map/*`；AI 经 `mc_observe` 读图与下钻 |
| 工具面 | 21 个静态工具（15 基础 + 6 进阶）+ `mc_<category>` 动态入口 + 声明式/沙箱双形态预设 |
| DSH 插件 | Chat + Worker 双层 + 共享地图 iframe，使用 `mc_layers`/`mc_worker_report`/`mc_worker_ack` 与 `/api/layers/*` |

## 2. 实际目录与模块表

```text
src/
  index.ts                 # 进程启动包装 → app/main.ts
  app/
    main.ts                # startApplication / runCli（组合根，HTTP + MCP + 动态服务）
    database.ts            # DB URL 解析、连接池、迁移
    runtime-core.ts        # 进程级 ProcessCore：memory、presetRegistry、atlasRepository、adapterContext
    session-manager.ts     # 连接/复用/切换/断开（基于 src/runtime/session）
    session-runtime.ts     # 会话级装配：host、world、map、context、passive、navigation、search、tools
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
    adapters/              # compat-context*, perception-memory-sink, memory-context-provider, atlas-*
    render/map-png.ts
    sandbox/preset-sandbox.ts
    session/               # 配置、探测、路由、适配器、缓存、后端注册表、connector
    tools/                 # bind-tools、service-adapters、observe-tools、domain-tools、profiles
    backends/              # session-backend-adapter、protocol-perception-bridge、game-event-bridge、acquisition/reflex/idle adapters
  ports/                   # context, platform, session
  modules/                 # 12 个严格 TS 领域模块
  shared/                  # errors, text-encoding
  web/                     # 2D 地图控制台静态资源
```

| 模块 | 职责 |
| --- | --- |
| `knowledge` | 静态游戏知识、方块/物品/食物/装备、模组注册表与指南、工具选择 |
| `memory` | 记录、RAG 检索、作用域、学习、经历/经验/事故/箱子记忆 |
| `inventory` | 背包/装备/进食/丢弃/容器/转移等原子物品操作 |
| `perception` | 被动感知、WorldModel、LOD 聚类、ContextBroker、MapService、Atlas 端口 |
| `navigation` | 寻路、矿道/路线规划、执行/续跑/取消、守卫、路点、交互站位 |
| `building` | 蓝图/预设、材料预检、放置与回读、保护区、工作站放置 |
| `acquisition` | 采矿/采集、合成、烧炼、递归获取、容器搜索与取物规划 |
| `combat` | 主动战斗、战术、伤害来源判定 |
| `reflex` | 常驻保命反射：低血拦截、进食、重生、溺水、危险撤离、自卫触发 |
| `idle` | Layer B 闲置自主：计划、预设、行为积木、计划持久化 |
| `companion` | 双层陪伴编排、指令邮箱、报告、audience 规则、路由 |
| `automation` | 预设注册表/双形态执行、领域入口路由、内置 `fishing` 类别 |

## 3. 依赖与工具链规则

- **进程级**（`config`/`logger`/`clock`/storage/`knowledge`/`memory`/预设注册表）、**会话级**（`SessionScope`）、**调用级**（`ActionContext`）三层边界清晰。
- `src/modules/**` 禁止引用外部基础设施层、`node:*`/Node 内置、动态 `import()`、`require()`、显式 `any`、非空断言；模块间只能 import 对方 `index.ts` 且无环。
- TypeScript 5.9.x + Node.js ≥ 22.18 原生类型擦除执行；通过 `npm run verify`（`typecheck` + `eslint` + `check:arch`，12/12 模块）与真实使用验证。

## 4. PostgreSQL 持久化与地图缓存语义

- 迁移文件位于 `migrations/postgres/`：`001_memory_schema.sql`、`002_atlas_schema.sql`、`003_preset_schema.sql`、`004_map_cache_no_expiry.sql`。
- 持久地图缓存（`atlas_hotspots`、`atlas_cells`、`atlas_coverage`、`container_item_index`）**不按时间过期**，没有 `expires_at` 列，只能由新观测 upsert 覆写或显式删除；`observedAt`/`lastSeen`/`updatedAt`/`lastVerifiedAt` 仅作新鲜度元数据。实时威胁/实体 TTL 仅存在于内存层。
- 向量检索当前在 `RagEngine` 内使用 `memory_rag_vectors.vector double precision[]` 计算 BM25/RRF/余弦。

## 5. 当前待办

1. **真实后端联调**：在真实 Minecraft 会话中联调 `acquisition-runtime-adapter`（`mc_search` live 扫描、`mc_get`、`mc_craft`、`mc_smelt`）并补齐可选 `InventoryService`/工作站放置/`collectDrops`/LOS 重试。
2. **协议感知与自主行为**：持续完善真实游戏下的 `reflex` 抢占与 `idle` 自主行为表现。
3. **地图与 DSH 联调**：补齐地图 SSE 自动更新，并在真实 DSH 宿主 + 真实游戏会话中完成 Chat/Worker 双流、指令邮箱、报告与共享地图 iframe 联调。
4. **后续评估**：无视觉模型下的地图上下文预算、`pgvector` 扩展以及更多内置领域类别（当前内置 `fishing`）。
