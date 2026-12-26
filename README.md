# MinecraftAgentMux

> 面向 AI Agent 的 Minecraft Java 版控制中枢：一个本地 HTTP 服务同时提供 **MCP Streamable HTTP、REST API、2D 地图控制台**，并为 DeepSeek Harness（DSH）提供 **Chat + Worker 双层陪伴** 插件。

当前入口为 `src/index.ts`（`serve` 子命令）；新架构由严格 TypeScript 领域模块、注入端口、会话级运行时、严格 TS 后端（`src/backends/`）与新的工具面组成，持久化落在本地 PostgreSQL。连接编排位于 `src/runtime/session/`（配置、探测、路由、适配器、缓存、后端注册表与默认 connector）。旧 `src/legacy/**` 已退役删除。

主要验证环境：Windows + Node.js ≥ 22.18 + Minecraft 1.21.1。连接服务器前请确认对方允许自动化客户端接入。

---

## 快速开始

要求：**Node.js ≥ 22.18**、npm。下面的命令使用 Windows 便携版 PostgreSQL（位于 `.local/pg/`，已被 git 忽略）。首次初始化建议选用纯英文路径。已有 PostgreSQL 的用户可配置数据库地址并跳过下载和 `db:*` 步骤。

```sh
npm ci
node scripts/local-postgres.mjs download  # Windows 首次使用便携版 PostgreSQL 时执行
npm run db:start        # 启动本地 PostgreSQL（127.0.0.1:55432 / 库 mcagent）
npm run db:status       # 查看状态；db:migrate / db:stop / db:url 同样可用
npm start               # 新入口：node src/index.ts serve，默认 127.0.0.1:8767
npm run start:watch     # 开发热更新：监听 src/config/migrations，变更后自动重启服务
```

- 启动时会连接数据库并自动执行 `migrations/postgres/*.sql`。如果连接或迁移失败，服务会输出 `using in-memory repositories` 警告并改用内存仓库，**重启后数据会丢失**。需要保存地图或记忆时，请先确认数据库启动成功，再启动服务。
- 数据库地址默认为 `postgresql://postgres@127.0.0.1:55432/mcagent`，可用 `MC_AGENT_DATABASE_URL`（或 `DATABASE_URL`）覆盖，示例见 [`.env.example`](.env.example)。
- `npm start`、`npm run dev` 和 `npm run mcp:http` 共用 `node src/index.ts serve`。命令行参数优先于环境变量 `MC_AGENT_HOST`、`MC_AGENT_PORT`，未指定时使用下方默认地址。
- `npm run start:watch` 是开发/运维监督器：监听 `src/`、`config/`、`migrations/`，检测到代码或迁移变化后通过 `/api/shutdown` 优雅重启并等待 `/healthz` 就绪。它会中断当前 MCP 进程和游戏会话，生产环境请使用 DSH 托管运行时的 `autoUpdate`，不要在游玩期间开启。

### 服务地址

服务默认监听 `http://127.0.0.1:8767`，控制接口无鉴权，请保持本机监听。若要改用其他端口，可运行 `npm start -- --port 3000`，并同步更新以下地址和 MCP 客户端配置。

| 路径 | 说明 |
| --- | --- |
| `GET /ui/`（或 `/`） | 新 2D 地图控制台（`src/web/` 静态资源，无构建步骤） |
| `POST /mcp` | MCP Streamable HTTP（stateless，JSON 响应） |
| `GET /healthz`、`GET /api/status` | 健康检查与运行状态 |
| `POST /api/tool` | 直接调用工具：`{ "tool": "mc_status", "args": {} }` |
| `POST /api/session/connect` · `disconnect` · `GET /api/session/status` | 会话控制（同样可经 `mc_connect` / `mc_disconnect` / `mc_status`） |
| `/api/layers/*`、`/api/context/pack` | Chat/Worker 层状态、指令邮箱、报告、事件 SSE 与按受众的上下文包 |
| `/api/presets`、`/api/presets/:category/:name` | 预设列表 / 详情 / 保存与导入 |
| `/api/map/*` | 持久地图：`scopes`、`scene`、`image`、`hotspots`、`inspect`、`legend`、`health`、`refresh` |

### 接入 MCP 客户端

推荐直接连接运行中的 HTTP 服务（无需为每个会话重复登录游戏）：

```json
{
  "mcpServers": {
    "minecraft-agent-mux": {
      "type": "http",
      "url": "http://127.0.0.1:8767/mcp"
    }
  }
}
```

当前仅支持 MCP Streamable HTTP，旧的 stdio 入口已移除。默认调用角色是 `worker`，可查看 `mc_status` 和操作已连接的角色。首次连接请使用 `POST /api/session/connect`，或由 Chat 层带上请求头 `x-mc-audience: chat` 调用 `mc_connect`。角色用于区分工具权限，不能替代网络鉴权。

---

## 2D 地图控制台（Chrome）

启动后打开 `http://127.0.0.1:8767/ui/`：可切换作用域、平移/缩放、开关图层（terrain / coverage / places / hotspots / threats / live-entities / routes）、点击热点查看归属/证据/时间线/关联记忆，并手动刷新或请求重扫。页面只读消费 `/api/map/*`，列出服务端真实返回的数据而不伪造地图内容。

- 地图缓存（`atlas_cells`、`atlas_hotspots`、`atlas_coverage`、`container_item_index` 等）**永不到期**：`observedAt` 等时间只是元数据，记录只能被新观测覆写或被显式删除；实时威胁/实体层保留内存 TTL，不写入持久缓存。
- 当前限制：`atlas_cells` 的 terrain / `atlas_coverage` 投影已接入 `MapService`（`src/runtime/adapters/atlas-map-source.ts`），协议方块采样经 `atlas-terrain-writer.ts` 按最高方块/列自动写入 terrain cells（需有真实方块观测才会产生数据）；页面尚无 SSE 自动更新；没有真实游戏会话时地图为空态。

---

## 数据库、记忆与上下文

- **PostgreSQL 迁移**：`001_memory_schema`（世界/经历/经验/事故/箱子/RAG 向量）、`002_atlas_schema`（地图缓存与容器索引）、`003_preset_schema`（自定义预设）、`004_map_cache_no_expiry`（移除地图缓存的时间过期列）。`npm run db:migrate` 可重复执行。
- **记忆**：`modules/memory` 提供统一 `MemoryHub` 与 `RagEngine`——BM25 + 中英文分词 + 可选远程 embedding + RRF + 空间/时效加权；向量以 `double precision[]` 存于 `memory_rag_vectors`（pgvector 暂缓）。领域模块只依赖仓库端口，SQL 与 `pg` 驱动位于 `src/runtime/storage/`。
- **感知与上下文**：`perception` 含 LOD 语义聚类、`WorldModel`、`ContextBroker`、`PassivePerceptionRuntime`、`MapService` 与 PNG 渲染、PostgreSQL atlas 仓库；`compat-mod` 的 `/context/v1/*` 通过 `AdapterContextPort` 提供玩家快照/事件/方块归属（未安装 mod 或未开启时不轮询、不猜测）。协议事件与状态迁入 WorldModel/reflex 仍在进行中，详见下文限制。
- **自定义预设**：声明式流程或受限沙箱脚本双形态；校验通过即生效，按会话作用域持久化到 PostgreSQL。

---

## 工具面：21 个工具 + 动态领域入口

新工具面不再保留旧的 47 个业务 `mc_*` 工具、`mc_assist`、`mc_companion` 或旧 `mc_script`/`mc_custom_tool` 等入口。完整契约见 [docs/tools.md](docs/tools.md)。

| 类别 | 工具 |
| --- | --- |
| 基础原语（15） | `mc_status`, `mc_connect`, `mc_disconnect`, `mc_chat`, `mc_wait`, `mc_stop`, `mc_look`, `mc_move`, `mc_use`, `mc_attack`, `mc_dig`, `mc_click`, `mc_screen`, `mc_observe`, `mc_inventory` |
| 进阶语义捷径（6） | `mc_search`, `mc_get`, `mc_craft`, `mc_smelt`, `mc_goto`, `mc_follow` |
| 动态领域入口 | `mc_<category>`，内置 `mc_fishing`（随仓库预设 `mc_fishing_default`、`mc_fishing_patience`）；自定义预设如 `mc_fishing_1` 保存在 PostgreSQL |

- `mc_observe` 是只读感知/地图入口：`state`、`scene`（默认）、`features`、`blocks`、`hotspots`、`inspect`、`legend`、`map_image`（PNG 图片内容块 + 图例/热点编号/坐标变换）。
- 领域入口调用：`mc_fishing({})` 或 `action:"skill"` 读取 skill 手册；`{ preset, args?, config? }` 执行预设；`list/get/validate/save/delete/enable/disable/export/import` 管理自定义预设。Chat/plugin 调用为只读，写动作返回 `PRESET_READ_ONLY`。
- 工具按 audience 生成 profile（chat / worker / plugin / admin），由 `src/tools/definitions/profiles.ts` 的声明式元数据导出，不手写白名单；Worker 硬性禁止 `mc_chat`、`mc_connect`、`mc_disconnect`。
- 工具可用性取决于会话是否接入了对应服务：见“已知限制”。

---

## 架构亮点

- **分层与注入**：`src/modules/{knowledge,memory,inventory,perception,navigation,building,acquisition,combat,reflex,idle,companion,automation}` 全部为严格 TypeScript、零 `agent`/Node 内置导入；端口在 `src/ports/`，平台/存储/渲染/工具绑定在 `src/runtime/`，组合根在 `src/app/`，HTTP/MCP 在 `src/interfaces/http/`。
- **会话生命周期**：`SessionManager` 负责连接、幂等复用、切换与断开，使用 `src/runtime/session/**` 的新 TS 配置/探测/路由/适配器/缓存/后端注册表，并直接构造 `src/backends/` 下的严格 TS `MineflayerBackend`/`HeadlessMcBackend`；`SessionRuntime` 按连接装配 host、navigation、search、world、map、context、passive 与 tool runtime；`CompanionRuntime` 为进程级，按当前会话动态取上下文。关闭顺序为 app → companion → manager → core。
- **双后端统一**：`mineflayer` / `adapted:<id>`（服务端 compat-mod）与 `headlessmc`（真实无头客户端 + 客户端桥）共用同一工具契约，后端差异通过能力声明暴露。
- **DSH Chat + Worker 双层**：Chat 是唯一面向玩家发言的层（`mc_chat`）；Worker 为任务级一次性子代理，通过非破坏性指令邮箱接收 steer 并回报。插件原生控制工具为 `mc_layers`，汇报/回执为 `mc_worker_report` / `mc_worker_ack`，不再调用旧 `mc_companion`/`mc_assist`。插件页面已重写为分层控制台并嵌入共享地图 iframe；**尚未与真实 DSH 宿主和真实游戏会话完成联调**。

---

## 已知限制与非目标（如实）

- **CLI 入口**：当前仅提供 HTTP `serve` CLI（旧 `src/legacy/**` 已删除，不再提供 stdio MCP 或 legacy 子命令）。
- **协议感知/反射/闲置自主/游戏事件接线**：协议轮询桥（自身状态/样本/邻近敌对实体）已默认喂入 `WorldModel` 与威胁信号；`game-event-bridge` 订阅 raw backend 的 `gameEvent`/`disconnected`（Mineflayer）或轮询 HeadlessMC bridge，把聊天/受击/死亡/重生/断线**即时 push** 进 `WorldModel`（`protocol-observed` 信号；受击者若为敌对生物还会写入 `hostile-entity` 威胁并通知订阅者），同时转发给 Companion（`startApplication` 已接 `companion.publishEvent`，`mc_chat` 成功调用 `noteOutgoingChat` 防回显）；`reflex` 已通过 `reflex-runtime-adapter` 默认随 `SessionRuntime` 启动（周期 1s 自保 + 订阅协议威胁）；`idle` 已通过 `idle-runtime-adapter` 默认挂到有 raw backend 的 `SessionRuntime`（`options.idle: false` 可关闭，默认预设 `survival_chill`；`inspect_chest`、`collect_furnace`、沙箱 `script`/declarative steps、`auto_sleep` 与 `gather_nearby` 已接通——采集由 `createIdleMiningPort` 执行 findBlocks→导航→`interact dig_block` 并只统计确认破坏的方块；`collect_drops` 的掉落物收集仍由 idle 自身行为处理）。周期状态/方块/实体采样仍为低频轮询，真实游戏联调待做。
- **进阶工具后端适配器**：`src/runtime/backends/acquisition-runtime-adapter.ts` 已把 `mc_craft`、`mc_smelt`、`mc_search` 的 live 容器扫描与 `mc_get` 的 `getExecutor` 接到 raw backend（有 raw 后端时由 `SessionRuntime` 默认装配）；仍待真实游戏联调。未实现可选 `InventoryService` 组合、同步 `MemoryPort`、`smelt` 的 `collectDrops`、工作站放置注入与 LOS 重试；这些能力缺失时会返回明确错误/降级。
- **地图**：Atlas `cells` 的 terrain 投影已接入 `MapService`（`src/runtime/adapters/atlas-map-source.ts`）；`SessionRuntime` 在存在 atlas 仓库时用 `atlas-terrain-writer.ts` 把协议方块采样按最高方块/列写入 terrain cells；实时层（玩家/实体/威胁）未持久化。
- **验证边界**：DSH 插件重写与共享地图页尚无真实 DSH/游戏联调；`npm run verify` 与单元/集成测试状态见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 文档索引

**当前有效**

| 主题 | 文档 |
| --- | --- |
| 架构总览 / 代理层与记忆陪伴 | [docs/architecture.md](docs/architecture.md) · [docs/agent-architecture.md](docs/agent-architecture.md) |
| MCP 工具契约 | [docs/tools.md](docs/tools.md) |
| 重构状态、模块表与剩余 TODO | [docs/architecture-redesign.md](docs/architecture-redesign.md) |
| 工具层重设计（已实现与差异） | [docs/tool-layer-redesign.md](docs/tool-layer-redesign.md) |
| 感知、上下文与持久 2D 地图（已实现与差异） | [docs/perception-context-atlas-design.md](docs/perception-context-atlas-design.md) |
| DSH Chat + Worker 集成（已实现与限制） | [docs/dsh-layered-integration.md](docs/dsh-layered-integration.md) |
| Codex Minecraft Companion | [docs/codex-companion.md](docs/codex-companion.md) · [integrations/codex-plugin/README.md](integrations/codex-plugin/README.md) |
| DSH 插件 README | [integrations/dsh-companion-plugin/README.md](integrations/dsh-companion-plugin/README.md) |
| 开发、验证与提交规范 | [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) |
| Agent 辅助规则 | [AGENTS.md](AGENTS.md) |
| 地图前端模块 | [src/web/README.md](src/web/README.md)（新入口已挂载 `/ui/`，见本页服务地址） |
| 服务端 compat-mod（含 `/context/v1/*`） | [compat-mod/README.md](compat-mod/README.md) |
| 客户端 Baritone 桥 | [client-mods/baritone-bridge/README.md](client-mods/baritone-bridge/README.md) |
| 独立辅助工具 | [tools/README.md](tools/README.md) |

**历史 / legacy 参考**（描述旧入口、旧工具面或旧存储，迁移完成前仅供查阅）

| 主题 | 文档 |
| --- | --- |
| 旧配置、环境变量与排错 | [docs/configuration.md](docs/configuration.md) |
| 旧导航、矿井与高阶技能 | [docs/navigation.md](docs/navigation.md) |
| HeadlessMC 真实客户端 | [docs/headlessmc.md](docs/headlessmc.md)（连接方式仍有效，操作示例为旧工具面） |
| 旧 Lua 查询脚本 `mc_lua` | [docs/lua.md](docs/lua.md) |
| 旧全景流程图与 SVG | [docs/flowchart.md](docs/flowchart.md) · [docs/flowchart.svg](docs/flowchart.svg) |
| 旧陪伴模式插件计划 / 旧 MCP 兼容层 | [docs/companion-harness-plugins-plan.md](docs/companion-harness-plugins-plan.md) · [docs/mcpfabric-parity.md](docs/mcpfabric-parity.md) |
