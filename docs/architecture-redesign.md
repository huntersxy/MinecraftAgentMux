# 模块化重构与 TypeScript 严格迁移设计

> 状态：P0 完成、P1 基础域完成，P2 进行中。本文档是重构期间的决策记录与验收依据；完成后会合并回
> [architecture.md](architecture.md) 与 [agent-architecture.md](agent-architecture.md)。
> 感知世界模型、适配器 mod 上下文、DSH 上下文注入与持久 2D 地图的详细设计见
> [perception-context-atlas-design.md](perception-context-atlas-design.md)。
>
> 目录现状：旧单体内核（原 `src/core`、`src/mcp`、`src/backends`、`src/web`、旧 `src/tools/*.js`、
> 旧 `src/config.js`/`src/index.js`）已整体归档到 `src/legacy/`，只作过渡入口与旧测试兼容载体；
> 新代码在 `src/modules/`、`src/ports/`、`src/runtime/`、`src/tools/{core,definitions}/`、`src/app/`。
> 切勿在 `src/legacy/` 新增功能；完成新组合根与入口切换后整目录删除。

## 1. 为什么要重设计

当前代码已经有分层意识，但 `McAgent` 同时承担路由、会话、工具分发、安全闸门、
技能容器、记忆与陪伴入口，业务模块通过 `this.agent` / `agent.skills` 互相穿透：

- 一个模块「认识整个系统」，依赖边界只能靠约定；
- 工具分发是一条混合特例的 `if` 链，横切关注点（忙闲、抢占、取消、低血守卫）散落其中；
- 前端、MCP、REST、后端与业务逻辑放在同一棵 `src/` 树里，目录不表达职责；
- 纯 JavaScript 没有编译期契约约束，模块循环与隐式耦合只能靠 review 发现。

## 2. 已确定的设计决策

| 决策 | 内容 |
| --- | --- |
| 顶层布局 | `src/modules/<模块>/` 放领域模块；`app/`、`interfaces/`、`tools/`、`runtime/`、`ports/`、`backends/`、`shared/` 放基础设施 |
| 模块入口 | 每个模块只通过自己的 `index.ts` 对外；跨模块只能 import 对方的 `index.ts` |
| 依赖注入 | 模块在创建时显式接收依赖；**模块内零 `agent` / `McAgent` 引用**，不保留「先搬文件再断奶」的临时形态 |
| 会话生命周期 | 需要世界/后端能力的模块是**会话级**：连接建立时由组合根组装，断开或切后端时整批销毁重建；`knowledge`、`memory`、配置等跨会话资产为进程级单例 |
| 调用上下文 | 取消信号、超时、trace、记忆作用域（`SessionIdentity`）按次作为 `ActionContext` 显式传入，不存隐式「当前会话」全局 |
| 语言与约束 | 全部改为 TypeScript，开启最严格编译选项与 typescript-eslint 严格类型检查；模块内禁止 `any`、Node 内置模块、动态 import 与循环依赖 |
| 持久化 | `memory` 模块最终采用 PostgreSQL（本地开发库由 `npm run db:start` 启动）；领域模块只依赖异步仓库端口，SQL 与 `pg` 驱动位于 `src/runtime/storage/` |
| 扩展能力来源 | 服务端才知道的数据（主人饱食度/完整背包/视野外行为/方块归属事件等）统一由配套 `compat-mod` 通过可选 `AdapterContextPort` 提供；**无 mod 则不获取、不猜测、不轮询** |
| 被动感知与地图 | `perception` 升级为常驻被动感知 + WorldModel（地点/归属/威胁/LOD 聚类）+ ContextBroker + 持久 2D 地图 `MapService`；按服务器/存档/维度作用域持久化，WebUI 与 DSH 插件页共用，AI 通过 `mc_map` 读图与按热点下钻 |

## 3. 目标目录

```text
src/
  index.ts                       # 仅进程启动
  app/
    config.ts
    compose.ts                   # 唯一组合根：创建并注入所有模块、端口与后端
  interfaces/
    mcp/                         # MCP 协议
    http/                        # REST、SSE、WebUI 静态服务
    cli/                         # CLI 命令解析
  web/                           # 前端资源
  tools/
    definitions/                 # Zod schema、annotations、toolsets、handler 绑定
    registry.ts
    middleware/                  # 能力检查、busy/抢占、取消、低血守卫、遥测
  runtime/
    session/                     # 会话生命周期、路由、探测、适配器、缓存
    task/                        # TaskRuntime、GoalManager
    events/                      # EventHub、audience 路由
    telemetry/                   # 工具调用追踪
  ports/                         # BackendPort、StoragePort、EventSink、Clock 等契约
  backends/
    mineflayer/                  # 实现端口
    headlessmc/
    baritone/
  modules/                       # 领域模块，只能经 index.ts 对外
    knowledge/                   # 静态游戏知识与注册表
    memory/                      # 持久记忆、检索、学习
    inventory/                   # 背包、装备、容器、转移
    perception/                  # 被动感知、世界模型、上下文投影、2D 地图
    navigation/                  # 寻路、矿道、路点、站位
    building/                    # 蓝图、预设、放置、校验、保护区
    acquisition/                 # 采矿、采集、合成、烧炼、递归获取
    combat/                      # 主动战斗与伤害判定
    reflex/                      # 常驻保命反射（与 idle 解耦）
    idle/                        # Layer B 闲置自主与 IdlePlan
    companion/                   # 双层陪伴、指令邮箱、audience 规则
    automation/                  # 队列、管线、脚本、Lua、自定义工具
  shared/                        # 无领域知识通用件
```

每个模块内部推荐结构：

```text
modules/navigation/
  index.ts          # 唯一公开 API
  service.ts        # 用例编排
  planner/          # 纯算法：无 I/O、无会话对象
  executor/         # 状态机与执行
  guard/            # 安全约束策略
```

## 4. 模块职责与现有代码归属

| 模块 | 职责 | 现有来源（迁移时逐步删除旧路径） |
| --- | --- | --- |
| `knowledge` | 静态游戏知识、配方/物品/食物/装备、方块分类、模组注册表与指南、工具选择 | `core/block-taxonomy.js`、`core/world-perception.js`、`core/smelting-data.js`、`core/item-localization.js`、`core/tool-selection.js`、`core/modded-registry.js`、`core/mods/` |
| `memory` | 记录、检索、作用域、学习；不替业务做决策 | `core/memory/`、`core/world-memory.js`、`core/experience-memory.js`、`core/incident-memory.js`、`core/skills/chest-memory.js` |
| `inventory` | 背包/装备/进食/丢弃/容器存取/转移等原子物品操作 | `core/skills/inventory.js`、`core/skills/container.js`、`core/skills/transfer.js`、`core/skills/skill-data.js` |
| `perception` | 被动感知与世界模型：观测/场景/射线/区域扫描、分层语义聚类（区域→特征→方块）、地点/归属/威胁板、ContextBroker、持久 2D 地图（World Atlas）；详见 [perception-context-atlas-design.md](perception-context-atlas-design.md) | `core/scene-observer.js`、`core/world-view.js`、`core/survey.js`，以及 `skills/world.js` 的只读动作 |
| `navigation` | 寻路与矿道规划、执行/续跑/取消、导航守卫、路点、交互站位 | `core/route-planner.js`、`core/route-executor.js`、`core/unified-pathfinder.js`、`core/unified-navigator.js`、`core/navigation-tasks.js`、`core/navigation-actions.js`、`core/nav-guard.js`、`core/nav-config.js`、`core/nav-store.js`、`core/waypoints.js`、`core/skills/block-approach.js`、`backends/block-search.js` |
| `building` | 建造规划、材料预检、逐块放置与回读、保护区、工作站放置 | `core/skills/builder.js`、`core/skills/build-presets.js`、`core/skills/placement.js`、`core/placement-geometry.js`、`core/skills/workstation.js`、`core/structure-renderer.js` |
| `acquisition` | 资源获取策略：采矿、采集、合成、烧炼、递归获取 | `core/mining.js`、`core/unified-mining.js`、`core/bridge-mining.js`、`core/mods/harvest.js`、`core/skills/craft*.js`、`core/skills/smelt.js`、`core/skills/obtain*.js` |
| `combat` | 主动战斗、战术、伤害来源判定 | `core/combat-tactics.js`、`core/skills/combat.js`、`core/damage-assessment.js` |
| `reflex` | 常驻保命反射：低血拦截、进食、重生、溺水、危险撤离、自卫触发 | `core/idle/reflexes.js`、`core/agent.js` 中的低血闸门等 |
| `idle` | Layer B 闲置自主：计划、预设、行为积木、计划持久化 | `core/idle/` 中除反射外的部分、`core/idle-controller.js` 兼容入口 |
| `companion` | 双层陪伴编排、指令、audience 规则 | `core/companion.js`、`core/companion-events.js`、`mcp/companion-guidance.js` |
| `automation` | 可编程编排：队列、管线、sequence、script、Lua、自定义工具 | `core/skills/queue*.js`、`core/skills/pipeline.js`、`core/script`/Lua 相关、自定义工具注册 |

进程/协议基础设施：`core/agent.js` 拆入 `runtime/` 与 `app/compose.ts`；
`core/assistant.js` 成为 `interfaces`/应用层分发；`core/event-hub.js`、
`core/session-events.js` → `runtime/events`；`core/tool-monitor.js` →
`runtime/telemetry` 与 `automation`；`core/skills/world.js` 与
`core/skills/shortcuts.js` 是旧分发壳，最终删除。

## 5. 依赖与注入模型

### 三类依赖

1. **进程级（构造注入）**：`config`、`logger`、`clock`、`eventBus`、存储、`knowledge`、`memory` 等；
2. **会话级（每个连接一个 `SessionScope`）**：后端窄端口（如 `WorldReader`、`Mover`、`InventoryAccess`）
   与 `perception`、`inventory`、`navigation`、`building`、`acquisition`、`combat`、`reflex`、`idle` 等服务实例；
3. **调用级（`ActionContext`）**：取消信号、超时、traceId、`SessionIdentity` 等，按次显式传递。

模块工厂示例：

```ts
export function createNavigationModule(deps: {
  world: WorldReader;
  mover: Mover;
  inventory: InventoryAccess;
  memory: MemoryService;
  events: EventSink;
  clock: Clock;
}): NavigationService {
  // ...
}
```

### 强制规则

- 模块内禁止 import 或引用 `McAgent`、标识符 `agent`、`src/core`、`backends`、`runtime`、`interfaces`、`tools`；
- 模块内禁止 `node:*` / Node 内置模块，文件与网络 I/O 通过 `src/ports` 注入；
- 模块间只能 import 其他模块的 `index.ts`，模块依赖图必须无环；
- 模块实现必须是 TypeScript，禁止显式 `any`、非空断言（ESLint）与动态/CommonJS import；
- 组合根是唯一允许同时知道所有模块与后端的地方。

以上规则由 [`scripts/check-architecture.ts`](../scripts/check-architecture.ts) 与
[`eslint.config.js`](../eslint.config.js) 自动检查；架构守卫自带回归测试。

## 6. TypeScript 与最严格约束

- 编译器：TypeScript `5.9.x`（与 typescript-eslint 兼容的严格版本线）。
- 运行方式：Node.js `>=22.18` 原生类型擦除执行 `.ts`；`erasableSyntaxOnly` 保证不使用
  需要转译的 enum/namespace/参数属性；因此不再需要构建即可运行。
- 编译检查：[`tsconfig.json`](../tsconfig.json) 开启
  `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、
  `noImplicitOverride`、`noPropertyAccessFromIndexSignature`、`noImplicitReturns`、
  `noFallthroughCasesInSwitch`、`noUncheckedSideEffectImports`、`noUnusedLocals`、
  `noUnusedParameters`、`allowUnreachableCode: false`、`useUnknownInCatchVariables`、
  `strictBuiltinIteratorReturn`、`verbatimModuleSyntax`、`isolatedModules`、
  `erasableSyntaxOnly` 等。
- Lint：`typescript-eslint` 的 `strictTypeChecked` + `stylisticTypeChecked`，额外禁止
  `any`、非空断言，要求显式函数返回类型、`consistent-type-imports`、`switch-exhaustiveness-check` 等。
- 迁移期：旧 `.js` 由 `allowJs: true` / `checkJs: false` 暂时共存，不纳入 lint；所有新增或
  迁移后的 `.ts` 立即适用全部严格规则。旧路径仅保留 `export * from '...ts'` 兼容 shim，
  并随模块迁移逐步删除；最终目标是 `checkJs` 也无 JS 可检查（`.js` 源码清零）。
- 测试：新模块测试使用 `.test.ts`/TypeScript；现有 `.test.mjs` 在迁移过程中同步改为目标路径，
  收尾时全量转为 TypeScript。

## 6.1 PostgreSQL 持久化（最终方案）

- 本地开发库：`npm run db:start`（便携 PostgreSQL 17 位于 `.local/pg`，默认
  `postgresql://postgres@127.0.0.1:55432/mcagent`）；`db:stop` / `db:status` /
  `db:migrate` / `db:url` 管理生命周期。`.env.example` 给出 `MC_AGENT_DATABASE_URL`。
- Schema：[`migrations/postgres/001_memory_schema.sql`](../migrations/postgres/001_memory_schema.sql)
  直接建立最终规范化表（不经过 JSON 文件/文档表过渡）：`memory_world_entries`、
  `memory_episodes`、`memory_experiences`、`memory_incidents`、`memory_hazards`、
  `memory_candidates`、`memory_chests`、`memory_rag_vectors`、`memory_meta`，
  带作用域、更新时间、过期与去重索引。向量使用 `double precision[]`，余弦由确定性代码计算。
- 迁移运行器：[`src/runtime/storage/postgres.ts`](../src/runtime/storage/postgres.ts)
  的 `applyPostgresMigrations` 以 `mca_schema_migrations` 记录已应用文件，可重复执行；
  单测用注入的假查询器验证，设置 `MC_AGENT_TEST_DATABASE_URL` 时跑真实 PostgreSQL 往返测试。
- 领域模块：`src/modules/memory/**` 只接收异步仓库接口（`repository.ts`），不接触 `pg`、SQL、
  `node:*` 或文件系统；PostgreSQL 实现位于 `src/runtime/storage/`，组合根注入。
- 向量能力：当前向量存 `double precision[]`，余弦/BM25/RRF 在应用层 `RagEngine` 完成；
  pgvector 暂缓，待 embedding 常态启用或单作用域记忆规模达到数千条以上时再接入，届时只下推稠密向量候选召回。
- 地图持久层：World Atlas 的热点/地形栅格/覆盖范围/容器物品索引按作用域持久化到 PostgreSQL，
  `atlas_hotspots`、`atlas_cells`、`atlas_coverage`、`container_item_index`（见详细设计文档第 6 节）。
  持久地图缓存不设 `expires_at`、不按时间过期或清理，只能由新观测覆写（upsert）或显式删除/世界重置移除；
  `lastSeen`/`updatedAt`/`lastVerifiedAt` 仅作新鲜度元数据，实时威胁 TTL 留在实时层。
  `004_map_cache_no_expiry.sql` 移除旧的 `expires_at` 列与过期索引。

## 6.2 感知、上下文与地图

详细契约与清单见 [perception-context-atlas-design.md](perception-context-atlas-design.md)，要点：

- `perception` 成为会话级常驻被动感知：协议观测 + 适配器 mod 富上下文 + 记忆先验 → `WorldModel`；
  方块感知先集合（区域/地标）再特征（树/农田/工作台群/建筑）后个体方块；地点带归属
  （`self`/`owner`/`shared`/`discovered`）与证据；显著变化写入记忆形成「家与经历」，记忆反哺先验。
- 威胁信号进入 `ThreatBoard`，`reflex` 订阅后立即战斗/撤退/回家并可按优先级抢占任务；感知与反射职责分离、事件联动。
- `ContextBroker` 按 Chat/Worker/reflex 受众裁剪 `ContextPacket` 注入 DSH 插件；DSH 插件页与 WebUI 共用
  持久 2D 地图 API 与前端组件。
- 配套 `compat-mod` 提供版本化的玩家快照/增量事件/归属能力（候选 `player.snapshot`、`player.events`、`world.attribution`）；
  无 mod 时协议可见信息照常，富上下文标注不可用。
- AI 工具 `mc_map`（image/hotspots/inspect/refresh/legend）：返回 PNG 读图 + 图例/编号/坐标变换，
  或直接查询热点详情；`/api/map/*` 服务 WebUI 与 DSH 插件页。

## 7. 迁移与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **P0**（✅ 完成） | 基线全量单测；架构决策文档；TS 最严格配置 + ESLint + 架构守卫；共享叶子模块试点（`shared/errors`、`shared/text-encoding`） | `npm run verify` 通过；基线 429 测试全绿；架构守卫回归测试通过 |
| **P1**（✅ 基础域完成） | 已完成：本地 PostgreSQL 17 + 最终 schema/迁移、`knowledge` 基础与模组内容层、`memory` 全套领域服务/仓库端口/PG 适配器/`app/database`；`SessionScope`/`ports` 已建。待随 P2 服务落地补齐完整 `app/compose` 与旧应用切换 | 新模块严格 TS 零 agent、架构守卫 2/12 模块通过；`npm run verify` 通过；开启 PG 集成测试全量 455 项通过 |
| **P2**（进行中） | 会话级模块 `perception`（含被动感知/WorldModel/上下文/地图）、`inventory` → `navigation` → `combat` → `building` → `acquisition`，补齐后端窄端口与 `AdapterContextPort` | 每个模块落地即完全注入；35+ 工具行为回归；契约测试覆盖双后端 |
| **P3** | `reflex`/`idle` 拆分，`companion`、`automation` 迁移；拆 `McAgent` 为 `SessionManager` + `ToolRuntime` + 中间件；删除 `AgentSkills`、`skills/world.js`、`shortcuts.js` | 工具契约与行为无回归；旧 `core/` 业务文件清零；全量测试绿 |
| **P4** | `interfaces/`（MCP/REST/WebUI）、`backends/`、`web/`、`runtime/` 收尾；删除兼容 shim 与旧路径；文档更新、全量严格检查 | 仓库无 `.js` 源码；`npm run verify`、`npm test` 全绿；提交 |

## 8. 迁移约束

- 对外工具面按 [tool-layer-redesign.md](tool-layer-redesign.md) 重建：不保留旧 47 个业务 `mc_*` 工具/别名、不设 `legacy` 兼容层、不保留 `mc_assist`；新工具面仅由通用原语 + 领域入口 + 预设资源组成（连接/状态/聊天/停止等基础原语仍沿用基础工具名）。HTTP API/CLI/环境变量在未单独决定的范围内尽量保持稳定；
- 每个阶段独立可运行、可测试、可提交；不长时间停在「编译不过」的中间状态；
- 不针对单个方块/物品/模组写特判或堆 `if` 分支；模块边界也按通用职责划分；
- 旧测试是回归安全网：迁移期间不改断言含义，只改导入路径与必要的类型标注。
