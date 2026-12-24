# 开发与维护指南

[首页](README.md) · [架构总览](docs/architecture.md) · [工具契约](docs/tools.md) · [重构状态](docs/architecture-redesign.md)

## 1. 仓库目录与模块职责

| 路径 | 职责 |
| --- | --- |
| [src/index.ts](src/index.ts) · [src/app/main.ts](src/app/main.ts) | 新进程入口与组合根（`startApplication` / `runCli`，仅 `serve` 子命令） |
| [src/app/](src/app/) | 进程级 core/DB、`SessionManager`、`SessionRuntime`、`CompanionRuntime`、应用装配与关闭顺序 |
| [src/modules/](src/modules/) | 12 个严格 TS 领域模块：`knowledge`、`memory`、`inventory`、`perception`、`navigation`、`building`、`acquisition`、`combat`、`reflex`、`idle`、`companion`、`automation`；全部完全注入 |
| [src/ports/](src/ports/) | 平台/上下文/会话等端口契约；模块自己的 `ports.ts` 也由组合根注入实现 |
| [src/runtime/](src/runtime/) | 基础设施实现：`storage`（PostgreSQL 仓库与迁移）、`platform`、`adapters`、`render`、`tools`、`backends`、`sandbox`、`session` |
| [src/tools/core/](src/tools/core/) · [src/tools/definitions/](src/tools/definitions/) | 工具注册表/运行时与声明式契约（15 基础 + 6 进阶 + audience profiles） |
| [src/interfaces/http/](src/interfaces/http/) | 新 HTTP 服务：REST、MCP `/mcp`、`/api/map/*`、`/api/layers/*`、`/api/context/pack`、`/api/presets*`、静态 UI |
| [src/web/](src/web/) | 新 2D 地图控制台静态资源（无构建步骤） |
| [src/shared/](src/shared/) | 通用错误与文本编码 |
| [src/runtime/session/](src/runtime/session/index.ts) | 新 TS 会话连接基础设施：配置、探测、路由、适配器、缓存、后端注册表与 connector |
| [src/legacy/](src/legacy/README.md) | **过渡存档**：旧单体内核、旧 MCP/工具/技能/后端/WebUI、旧配置解析。`SessionManager` 仅过渡引用 legacy 的 `MineflayerBackend`/`HeadlessMcBackend` 构造器；旧测试仍引用；待迁移后删除 |
| [migrations/postgres/](migrations/postgres/) | PostgreSQL 迁移（`001_memory_schema` … `004_map_cache_no_expiry`） |
| [compat-mod/](compat-mod/README.md) | NeoForge 1.21.1 服务端兼容模组（注册表桥、`/context/v1/*`、Lua） |
| [client-mods/baritone-bridge/](client-mods/baritone-bridge/README.md) | HeadlessMC 真实客户端桥接模组 |
| [integrations/dsh-companion-plugin/](integrations/dsh-companion-plugin/README.md) | 重写后的 DSH Chat + Worker 插件（原生 `mc_layers`、`mc_worker_report`、`mc_worker_ack`，共享地图 iframe） |
| [integrations/companion-bridge/](integrations/companion-bridge/README.md) | 旧跨宿主陪伴桥接 SDK（随宿主迁移逐步淘汰） |
| [config/](config/) | 公开示例（`servers.example.json`）；本地真实配置 `config/servers.json` 被 git 忽略 |
| [scripts/](scripts/) | `local-postgres.mjs`（`db:*`）、`check-architecture.ts`、启停脚本等 |
| [test/unit/](test/unit/) · [test/e2e/](test/e2e/) | 无游戏服单元/集成测试与端到端脚本 |
| [servers/](servers/README.md) · [playground/](playground/README.md) | 本地测试服模板与 Playground 脚本（勿全量扫描，见 AGENTS.md） |
| [docs/](docs/) | 架构、工具、重构设计与历史文档（历史文档页首有标注） |

---

## 2. 工程原则

- **拒绝特判与 `if` 堆叠，优先抽象共性**：不要针对单个方块、物品、实体、模组或坐标写死；用数据驱动、注册表/标签属性、统一能力探测、状态机或通用算法解决同类问题（含模组内容）。
- **按职责边界修改**：
  - 工具契约在 `src/tools/definitions/`，运行时绑定在 `src/runtime/tools/`，领域能力落在 `src/modules/<domain>/`；详见 [docs/tools.md](docs/tools.md)。新工具不再注册进 `src/legacy/tools/` 或 `src/legacy/mcp/tools.js`。
  - 通信/平台/存储 I/O 经 `src/ports/` 注入；具体实现放 `src/runtime/` 或组合根 `src/app/`。
  - 会话级依赖在 `SessionRuntime` 装配，断开/切换会话即销毁；进程级资产在 `ProcessCore`（DB、memory、预设注册表、atlas 仓库、adapter context）。
- **保持兼容与安全边界**：保留 `mc-agent` 命令别名、`MC_AGENT_*` 环境变量、旧适配标记 `[mc-agent:adapter=<id>]`、`/mcagent`、既有 HeadlessMC profile 名称与模组 ID（`minecraftagentmux_compat`、`mcagent_baritone_bridge`）。新 HTTP 与 compat-mod 桥均无鉴权，仅限本机/可信内网。

---

## 3. 新增或修改功能的流程

### 3.1 新工具

1. 在 `src/tools/definitions/base.ts` 或 `advanced.ts` 声明契约（`defineTool`：Zod 入参、描述、annotations、requirements、execution、audiences、toolsets）；领域工具**不要**写进静态表，而是新增领域类别（见 3.3）。
2. 在 `src/runtime/tools/` 提供处理器/适配器（如 `service-adapters.ts`、`observe-tools.ts`），通过 `bindToolRuntime` 绑定；缺失依赖时调用返回明确的结构化错误（`CAPABILITY_UNAVAILABLE`），不要静默成功。
3. 能力放进对应 `src/modules/<domain>/` 并通过模块 `index.ts` 暴露；必要时在模块 `ports.ts` 定义窄端口，实现放 `src/runtime/`。
4. 更新 `docs/tools.md`、相关 profile/契约测试与定向单测；如果新增类别，还需更新 `src/modules/automation/builtin-presets.ts`（或注入自定义类别）与领域入口测试。

### 3.2 新模块 / 端口 / 适配器

- 模块只能放在 `src/modules/<name>/`，必须提供 `index.ts`，全部为 `.ts`。**禁止**引用 `McAgent`、标识符 `agent`、`src/legacy`、`src/app`、`src/runtime`、`src/interfaces`、`src/tools`；禁止 `node:*`/Node 内置、动态 `import()`、`require()`、显式 `any`、非空断言；模块间只能 import 对方的 `index.ts` 且依赖图无环。规则由 [scripts/check-architecture.ts](scripts/check-architecture.ts) 与 ESLint 检查。
- 跨模块依赖、平台能力（时间、随机、文件、网络）和外部世界访问一律通过构造函数/工厂注入的端口传入；模块单测放在 `test/unit/*.test.ts`（与现有 `acquisition-service.test.ts`、`app-session-runtime.test.ts` 等同级；可用 `git ls-files test/unit` 查看完整清单）。
- 新增端口放 `src/ports/` 或在模块内定义并从 `index.ts` 导出类型；真实适配器放 `src/runtime/`，在 `src/app/runtime-core.ts` / `session-runtime.ts` 接线。
- 会话配置/探测/路由/适配器在 `src/runtime/session/**`；改动时同步检查成功、拒绝、手动指定模式与缓存语义，并补定向测试。`src/legacy/core/adapters.js`/`router.js` 只供旧测试与对照。

### 3.3 领域入口与预设

- 领域入口由 `PresetRegistry` 的类别 manifest 动态生成 `mc_<category>`（无需手写 MCP 工具）；内置类别/预设定义在 `src/modules/automation/builtin-presets.ts`，随仓库版本化，不写数据库。
- 自定义预设（如 `mc_fishing_1`）支持声明式步骤与受限沙箱脚本，保存前完整校验，校验通过即生效并持久化到 PostgreSQL 的预设表（按会话作用域隔离）；内置预设只读，不能覆盖/删除/禁用。
- 修改 `PresetRegistry.domainEntry` 的动作集合或预设 schema 时，同步更新 `docs/tools.md`、`docs/tool-layer-redesign.md` 与相关单测；读取/列表/导出类动作对 chat/plugin 只读，写动作返回 `PRESET_READ_ONLY`。

### 3.4 数据库迁移与存储

- 新迁移加到 `migrations/postgres/`，按现有顺序编号（如 `005_xxx.sql`），不要改写已发布迁移；运行器 `src/runtime/storage/postgres.ts` 的 `applyPostgresMigrations` 自动记录并应用。
- 领域模块只接收异步仓库接口（如 `MemoryRepository`、`PresetRepository`、`AtlasRepository`），**不得接触 `pg`/SQL/文件系统**；PostgreSQL 实现放 `src/runtime/storage/`（`postgres-memory-repository`、`postgres-atlas-repository`、`postgres-preset-repository`）。
- **地图缓存永不过期**：`atlas_hotspots`、`atlas_cells`、`atlas_coverage`、`container_item_index` 等持久缓存没有 `expires_at`，不得按时间删除/隐藏；新观测用 upsert 覆写，或走显式删除/世界重置。`observedAt`/`lastSeen`/`updatedAt`/`lastVerifiedAt` 仅作新鲜度元数据。实时威胁/实体 TTL 只能留在 `WorldModel`/`ThreatBoard` 等内存层。
- 向量检索当前用 `memory_rag_vectors.vector double precision[]` 在 `RagEngine` 内算 BM25/RRF/余弦，pgvector 暂缓。

### 3.5 测试与验证

环境：Node.js ≥ 22.18、npm；本地数据库由 `npm run db:start` 启动（便携 PostgreSQL 位于 `.local/pg/`，忽略入库）。

```sh
# 1. 调试阶段只跑定向测试
node --test test/unit/<file>.test.mjs
node --test --test-name-pattern="<关键词>" test/unit/<file>.test.mjs

# 2. 静态检查 + 架构守卫收尾（12 个模块）
npm run verify            # typecheck + eslint + check:arch

# 3. 全量测试（需 PostgreSQL；集成测试读取 MC_AGENT_TEST_DATABASE_URL）
npm run db:start
$env:MC_AGENT_DATABASE_URL="postgresql://postgres@127.0.0.1:55432/mcagent"
$env:MC_AGENT_TEST_DATABASE_URL="postgresql://postgres@127.0.0.1:55432/mcagent_test"
npm test
```

- 最近基线：`npm run verify` 通过（架构检查 12/12 模块）；`npm test` 910 项：907 pass、3 skip（旧 DSH runtime 测试标记跳过）、0 fail。
- **端到端测试（`test/e2e/`）** 依赖本地 Minecraft 服务端、Java、模组与固定端口，不在普通调试中全量运行；确需实测时按 [servers/README.md](servers/README.md) 启动场景，只跑对应脚本（并先获得明确授权）。
- `npm run doctor`、`npm run mcp:stdio`、`npm run cli` 仍走旧入口 `src/legacy/index.js`，属待迁移脚本；新架构请用 `npm start` / `npm run mcp:http`。
- 修改架构规则（模块白名单、导入边界、禁止模式）时，必须同步更新 `scripts/check-architecture.ts`、它的回归测试与 `docs/architecture.md`。新增/删除模块会改变 `verify` 输出的模块计数（当前 12/12）。

### 3.6 legacy 维护说明

- `src/legacy/**` 是待退役的过渡实现，**禁止新增功能或新工具**；只做维持旧脚本/旧测试/`SessionManager` 低层依赖所需的最小修复。
- `SessionManager` 已改用 `src/runtime/session/**` 的新配置/探测/路由/缓存/注册表；仍过渡引用 `src/legacy/backends/{mineflayer,headlessmc}.js` 的后端构造器及它们内部旧依赖，不要误删或假设新架构已完全摆脱它们。
- 迁移顺序建议：先把真实后端适配器（容器读取、`getExecutor`、craft/smelt、协议事件）接到 `src/runtime/` 与 `SessionRuntime`，再迁移低层客户端后端，最后在测试不再引用后删除 `src/legacy/` 并清理旧脚本。
- 旧文档（[configuration.md](docs/configuration.md)、[navigation.md](docs/navigation.md)、[lua.md](docs/lua.md)、[flowchart.md](docs/flowchart.md) 等）仅供 historical 参考，页首已标注；新行为以新架构文档与 `docs/tools.md` 为准。

---

## 4. 仓库卫生与提交检查

| 允许进入版本库 | 严禁提交（留在本地） |
| --- | --- |
| 源码、文档、配置示例、服务端模板、测试脚本 | `config/servers.json`、`.env`、世界存档、白名单、真实服务器配置与凭据 |
| `package-lock.json`、Gradle Wrapper、`playground/mod-manifest.json` | `node_modules/`、`.local/`、Gradle 缓存、`build/`、第三方 `.jar`、`javac.*.args`、`*.log` |
| 可复现的验证步骤与预期结果 | `run/`、`cache/`、`.hmc-home/`、`evidence/`、`playlog/`、`playground/` 运行时目录 |

提交或发布前：

1. 执行 `git status --short`、`git diff --check`、`git diff --cached --check`、`npm run verify` 与 `npm test`。
2. 用 `git ls-files` 复核受控文件树，确认未误加二进制产物、本机绝对路径、玩家隐私、日志或凭据；不要提交 `.local/pg` 数据目录。
3. 如需打包纯净源码，使用 `git archive --format=zip -o ../minecraft-agent-mux.zip HEAD`，不要压缩整个工作目录。
4. 根包为 `"private": true`，不直接发布 npm；子模组许可证与根仓库许可证分别维护。
