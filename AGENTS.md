# AGENTS.md

本文件为在本仓库（**MinecraftAgentMux**）中工作的 AI Agent 提供项目规则、目录边界与开发验证指南。新架构以严格 TypeScript 分层为核心（旧 `src/legacy/**` 已退役删除）。

---

## 1. 工作区扫描红线（最重要）

1. **禁止全量列出或递归扫描 `playground/` 和 `servers/` 目录**（包括但不限于 `list workspace files`、无过滤的 `Get-ChildItem -Recurse`、`find`、`glob`、`grep`/`rg` 等）。
   - `playground/` 下包含大量游戏客户端与服务端运行时、模组、世界存档、下载缓存与日志（`playground/client/`、`playground/server/`、`playground/server-*/`、`playground/downloads/`、`playground/run/`、`playground/tmp/`、`playground/evidence/`）。
   - `servers/` 下包含本地 Minecraft 服务端安装、模组构建产物、世界存档与运行日志（如 `servers/vanilla/`、`servers/neoforge-*/`、`servers/mods-build/` 等）。
   - 对上述目录全量遍历极慢且会直接塞爆上下文。若需了解这两个目录，**仅定向访问受版本控制的文件与目录**：
     - `playground/`：`playground/README.md`、`playground/mod-manifest.json`、`playground/scripts/` 以及顶层 `playground/*.ps1`
     - `servers/`：`servers/README.md` 与 `servers/templates/`
2. **同样禁止全量递归扫描其他运行时/缓存/产物目录**：
   - `node_modules/`、`cache/`、`run/`、`.hmc-home/`、`.tmp/`、`evidence/`、`playlog/`、`.local/`（含便携 PostgreSQL `.local/pg/`）
   - `compat-mod/.gradle/`、`compat-mod/.gradle-home/`、`compat-mod/build/`
3. **查找项目文件时优先使用受控范围**：
   - 查看仓库源码树优先使用 `git ls-files`（或限定路径到 `src/`、`docs/`、`scripts/`、`config/`、`compat-mod/src/`、`client-mods/`）。
   - 搜索代码时始终将路径限定在源码目录（如 `src/`、`docs/`、`scripts/`），避免对仓库根目录做无排除全盘扫描。
   - 注意 Windows PowerShell 中 `Get-ChildItem -Depth 1 -Exclude playground,servers` 仍会先进入这些目录再过滤，应显式指定安全目录列表而不是对根目录做 `-Recurse`/`-Depth`。

---

## 2. 项目概览与目录职责

**MinecraftAgentMux** 是面向 AI Agent 的 Minecraft Java 版控制中枢，通过本地 HTTP 服务提供 MCP Streamable HTTP、REST 与 2D 地图控制台，并为 DSH 提供 Chat + Worker 双层陪伴插件。运行环境为 **Node.js ≥ 22.18（ESM + 原生 TypeScript 擦除执行）**，主要验证环境为 Windows + Minecraft 1.21.1。

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | 仅进程启动包装：调用 `src/app/main.ts` 的 `runCli` |
| `src/app/` | 组合根：`main.ts`（`startApplication` / `runCli`）、`database.ts`、`runtime-core.ts`（进程级 core：DB、memory、preset registry、atlas 仓库、adapter context）、`session-manager.ts`、`session-runtime.ts`（会话级装配）、`companion-runtime.ts` |
| `src/modules/` | 12 个领域模块：`knowledge`、`memory`、`inventory`、`perception`、`navigation`、`building`、`acquisition`、`combat`、`reflex`、`idle`、`companion`、`automation`。只经各自 `index.ts` 对外，严格 TS、零 `agent` 引用、零 Node 内置导入、完全注入 |
| `src/ports/` | 上下文、会话身份、平台、存储/后端等窄端口契约（`ActionContext`、`SessionIdentity`、`EnvPort`、`ClockPort`、`LoggerPort` 等） |
| `src/runtime/` | 适配器与基础设施：`storage/`（PostgreSQL 仓库与迁移）、`platform/`、`adapters/`（compat-mod context、memory sink/provider）、`render/`（PNG）、`tools/`（绑定、profiles、observe、domain entry）、`backends/`、`sandbox/`、`session/` |
| `src/tools/core/` · `src/tools/definitions/` | 工具注册表/运行时（Zod 校验、audience、执行策略）与声明式工具契约：`base.ts`（15）、`advanced.ts`（6）、`profiles.ts` |
| `src/interfaces/http/` | 新 HTTP 服务：`app-server.ts`（REST + MCP `/mcp` + 静态 UI）、`map-api.ts`（`/api/map/*`）、`layer-api.ts` + `layer-stream.ts`（`/api/layers/*`、`/api/context/pack`、SSE、`/api/presets*`） |
| `src/web/` | 新 2D 地图控制台静态资源（`index.html`、`map-viewer.js`、`map-api-client.js`、`map-geometry.js`） |
| `src/shared/` | 无领域知识的通用件（错误码、文本编码） |
| `src/runtime/session/` | 会话连接基础设施：新 TS 的 `config`、`probe`、`router`、`adapters`、`cache`、`backend-registry`、`connector`、`identity`/`request`；`SessionManager` 默认使用这些模块 |
| `src/backends/` | 严格 TypeScript 协议与客户端后端：`mineflayer.ts`、`headlessmc.ts`、`client-bridge.ts`、`controls.ts`、`mineflayer-compat.ts`、`util.ts` |
| `migrations/postgres/` | PostgreSQL 迁移：`001_memory_schema`、`002_atlas_schema`、`003_preset_schema`、`004_map_cache_no_expiry` |
| `compat-mod/` | NeoForge 1.21.1 服务端兼容模组（注册表桥、`/context/v1/*`、Lua 等，Java/Gradle） |
| `client-mods/baritone-bridge/` | 真实客户端 Baritone 桥接模组 |
| `integrations/dsh-companion-plugin/` | 已重写的 DSH 双层插件：`mc_layers` 原生控制、`mc_worker_report`/`mc_worker_ack`、分层控制台页面 + 共享地图 iframe |
| `scripts/` | `local-postgres.mjs`（`db:start|stop|status|migrate|url`）、`check-architecture.ts`、`start-mcp.mjs`/`stop-mcp.mjs`、测试服辅助脚本 |
| `docs/` | 架构、工具契约、重构设计与历史文档（历史文档在页首有标注） |
| `config/` | 公开示例配置 `servers.example.json`；本地 `config/servers.json` 已被 git 忽略 |

---

## 3. 开发规范与改动原则

- **禁止编写任何测试，一切功能通过真实使用验证**：
  - 禁止编写任何测试（包括单元测试、集成测试、端到端测试等）。
  - 一切功能的落地验证都要通过真实使用来确认。
- **拒绝特判与 `if` 堆叠，修复应惠及同类问题（核心工程原则）**：
  - 改动一般情况下**不能针对单个方块、单个物品、单个实体、单个模组、单个坐标或单一场景写死特判**，也**不能通过不断堆叠大量 `if`/`else if` 分支来凑合修复**。
  - 修复问题或新增能力时，应优先定位根因并抽象共性规律（例如数据驱动、注册表/标签属性、统一能力探测、状态机/策略规则或通用算法），使一次改动能够惠及同类场景与后续新增的同类内容（含原版与各类 Mod）。
  - 仅在协议/底层库本身存在明确不可泛化的硬性差异时，才允许极少数有清晰注释说明原因的例外处理。
- **新模块红线（`src/modules/**`）**：
  - 禁止引用 `McAgent`、标识符 `agent`、`src/legacy`、`src/core`、`src/app`、`src/runtime`、`src/interfaces`、`src/tools`。
  - 禁止 `node:*`/Node 内置模块、动态 `import()`、`require()`、显式 `any`、非空断言；文件与网络 I/O 必须经 `src/ports/` 注入。
  - 只能依赖 `src/shared/**`、`src/ports/**`、其他模块的 `index.ts` 或白名单 npm 包；模块依赖图不得有环；必须为 `.ts` 且经各模块 `index.ts` 对外。
  - 以上由 `npm run check:arch`（`scripts/check-architecture.ts`）与 ESLint 强制检查。
- **按职责边界修改**：
  - **新增/修改工具**：先改 `src/tools/definitions/` 的声明（Zod 入参、描述、annotations、requirements、audiences、toolsets、执行策略），处理器在 `src/runtime/tools/` 绑定或由 `service-adapters.ts`/`observe-tools.ts` 适配；服务能力放进对应 `src/modules/<domain>/` 并经端口注入；同步更新 `docs/tools.md`，并通过真实使用确认功能。旧 47 工具/`mc_assist`/`mc_companion` 不属于新工具面。
  - **新增/修改模块**：放在 `src/modules/<name>/`，通过构造函数/工厂显式接收依赖；跨模块只能 import 对方 `index.ts`；对外类型与工厂从 `index.ts` 导出；在 `src/app/` 组合根接线；同步文档，并通过 `npm run check:arch` 与真实使用验证。
  - **新增/修改端口或适配器**：端口放 `src/ports/`（或模块自己的 `ports.ts` 且可被组合根注入），实现放 `src/runtime/`；会话配置/探测/自动路由/适配器/缓存/后端注册表使用 `src/runtime/session/**` 的 TS 实现。
  - **会话级与进程级分清**：需要世界/后端连接的模块属于会话级（`SessionRuntime`，断开/切换时销毁重建）；`knowledge`、`memory`、预设注册表、DB、atlas 仓库等属于进程级（`ProcessCore`）。调用级取消/超时/identity 通过 `ActionContext` 显式传递，不存隐式全局“当前会话”。
  - **数据库迁移**：在 `migrations/postgres/` 新增顺序编号 SQL，不改写已发布迁移；运行器 `src/runtime/storage/postgres.ts` 负责记录与应用；领域模块只接仓库端口，SQL/`pg` 只在 `src/runtime/storage/`。地图缓存表**不得添加按时间过期/清理逻辑**（只在 `004` 去掉了 `expires_at`），实时 TTL 留在内存层。
- **保持兼容与安全边界**：
  - 保留 `mc-agent` 命令别名、`MC_AGENT_*` 环境变量、旧适配标记 `[mc-agent:adapter=<id>]`、`/mcagent` 命令、已有 HeadlessMC profile 名称及模组 ID（`minecraftagentmux_compat`、`mcagent_baritone_bridge`）。
  - 新 HTTP 服务默认无鉴权、仅限本机回环；不要把服务或 compat-mod HTTP 桥暴露到公网。
- **Windows / PowerShell 注意事项**：
  - 本地服配置 `server-ip=127.0.0.1` 时使用 `127.0.0.1:25565`，避免 `localhost` 解析到 IPv6 `::1`。
  - PowerShell 5.1 调用 `/api/tool` 发送中文时需显式使用 UTF-8 字节流（`[System.Text.Encoding]::UTF8.GetBytes(...)` + `charset=utf-8`），或直接通过 MCP 调用。

---

## 4. 验证方式与常用命令

### 验证原则与边界

- **禁止编写任何测试**：不得新增或编写任何测试文件、测试用例或测试脚本（包括单元测试、集成测试、端到端测试等）；既有测试目录已删除。
- **通过真实使用验证**：一切功能的落地与修复验证，都必须通过真实使用来确认（结合 `npm run verify` 进行类型检查、ESLint 与架构守卫校验）。
- **禁止随意启停本地游戏服**：本地 Minecraft 服务端、Java 与模组耗时长且会干扰运行中的环境；除非用户明确要求或任务需要实机使用验证，否则不要自行启停本地测试服。
- **数据库环境**：真实运行使用 PostgreSQL，需先 `npm run db:start` 并配置数据库连接（默认 `postgresql://postgres@127.0.0.1:55432/mcagent`）：
  ```sh
  $env:MC_AGENT_DATABASE_URL="postgresql://postgres@127.0.0.1:55432/mcagent"
  ```

### 常用命令

```sh
# 类型检查 + ESLint + 架构守卫（12 个模块）
npm run verify

# 本地数据库生命周期（.local/pg 便携版，已被 git 忽略）
npm run db:start
npm run db:status
npm run db:migrate

# 前台启动新 HTTP / MCP / 地图服务（默认 127.0.0.1:8767）
npm start
```

- 后台启停脚本：`node scripts/start-mcp.mjs` / `node scripts/stop-mcp.mjs`。
- Java 模组构建：`compat-mod` 内执行 `build.cmd jar`（需 JDK 21）；`baritone-bridge` 用 `npm run build:baritone-bridge`。
- 修改 `playground/mod-manifest.json` 后：运行 `node playground/scripts/resolve-mods.mjs --locked` 与 `node playground/scripts/validate-mods.mjs`。
- 静态检查基线：`npm run verify` 通过（架构检查 12/12 模块）。

---

## 5. 仓库卫生与提交检查

- **严禁提交本地运行时、敏感信息或二进制产物**：包括 `config/servers.json`、`.env`、`.local/`（便携 PostgreSQL 与数据）、`run/`、`cache/`、`.hmc-home/`、`evidence/`、`playlog/`、`servers/` 本地安装、`playground/` 运行时目录、`*.log`、`javac.*.args` 以及第三方 `.jar`。
- 提交或汇报改动前，应使用 `git status --short`、`git diff --check`（暂存后加 `git diff --cached --check`）、`npm run verify` 与真实使用验证结果确认工作区与验证状态；不要随手提交或改写他人改动。

---

## 6. 作为玩家 Agent 使用本项目的提示

- 先调 `mc_status`；已在线则直接复用会话，任务结束**不要调用 `mc_disconnect`**，仅在主人明确要求退出时断开。
- 工具面是 **21 个原语/进阶工具 + 动态领域入口 `mc_<category>`**：先读 `mc_<domain>({})` 返回的 skill 手册，再用 `preset`/`args`/`config` 执行；不要调用已移除的 `mc_assist`、`mc_companion`、`mc_obtain` 等旧工具。
- 遇到 `CAPABILITY_UNAVAILABLE` / `GET_PORT_UNAVAILABLE` 不要循环重试：说明当前后端适配器未接通，改用 `mc_status` 查看能力或走未受影响的工具。
- DSH Chat 层使用 `mc_layers`，Worker 使用 `mc_worker_report` / `mc_worker_ack`；Worker 不得调用 `mc_chat`、`mc_connect`、`mc_disconnect`。

完整项目入口与文档索引见 [README.md](README.md)。
