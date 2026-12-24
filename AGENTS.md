# AGENTS.md

本文件为在本仓库（**MinecraftAgentMux**）中工作的 AI Agent 提供项目规则、目录边界与开发验证指南。

---

## 1. 工作区扫描红线（最重要）

1. **禁止全量列出或递归扫描 `playground/` 和 `servers/` 目录**（包括但不限于 `list workspace files`、无过滤的 `Get-ChildItem -Recurse`、`find`、`glob`、`grep`/`rg` 等）。
   - `playground/` 下包含大量游戏客户端与服务端运行时、模组、世界存档、下载缓存与日志（`playground/client/`、`playground/server/`、`playground/server-*/`、`playground/downloads/`、`playground/run/`、`playground/tmp/`、`playground/evidence/`）。
   - `servers/` 下包含本地 Minecraft 服务端安装、模组构建产物、世界存档与运行日志（如 `servers/vanilla/`、`servers/neoforge-*/`、`servers/mods-build/` 等）。
   - 对上述目录全量遍历极慢且会直接塞爆上下文。若需了解这两个目录，**仅定向访问受版本控制的文件与目录**：
     - `playground/`：`playground/README.md`、`playground/mod-manifest.json`、`playground/scripts/` 以及顶层 `playground/*.ps1`
     - `servers/`：`servers/README.md` 与 `servers/templates/`
2. **同样禁止全量递归扫描其他运行时/缓存/产物目录**：
   - `node_modules/`、`cache/`、`run/`、`.hmc-home/`、`.tmp/`、`evidence/`、`playlog/`
   - `compat-mod/.gradle/`、`compat-mod/.gradle-home/`、`compat-mod/build/`
3. **查找项目文件时优先使用受控范围**：
   - 查看仓库源码树优先使用 `git ls-files`（或限定路径到 `src/`、`test/`、`docs/`、`scripts/`、`config/`、`compat-mod/src/`、`client-mods/`）。
   - 搜索代码时始终将路径限定在源码目录（如 `src/`、`test/`、`docs/`、`scripts/`），避免对仓库根目录做无排除全盘扫描。
   - 注意 Windows PowerShell 中 `Get-ChildItem -Depth 1 -Exclude playground,servers` 仍会先进入这些目录再过滤，应显式指定安全目录列表而不是对根目录做 `-Recurse`/`-Depth`。

---

## 2. 项目概览与目录职责

**MinecraftAgentMux** 是面向 AI Agent 的统一 Minecraft Java 版控制中枢（MCP / HTTP API / WebUI / CLI），运行环境为 **Node.js 22+（ESM, `"type": "module"`）**，主要验证环境为 Windows + Minecraft 1.21.1。

| 路径 | 职责 |
| --- | --- |
| `src/legacy/index.js`, `src/legacy/config.js` | CLI 入口、HTTP 委托、环境变量与配置路径解析 |
| `src/legacy/mcp/` | MCP Streamable HTTP / stdio 服务、REST API 与工具 Schema（`tools.js`, `server.js`） |
| `src/legacy/core/` | `McAgent` 会话调度、路由、探测、适配器、缓存、导航防护、事件总线、记忆与目标管理 |
| `src/legacy/core/skills/` | 高阶生存技能（`obtain-planner`, `craft-planner`, `builder`, `build-presets`, `chest-memory`, `queue`, `pipeline`, `shortcuts`, `transfer`） |
| `src/legacy/backends/` | `mineflayer`、协议导航（`mineflayer-nav`）与 `headlessmc` 后端实现 |
| `src/legacy/web/` | 内置 WebUI 实时控制台与 3D 方块视口 |
| `compat-mod/` | NeoForge 1.21.1 服务端动态注册表兼容模组（Java / Gradle） |
| `client-mods/baritone-bridge/` | 真实客户端 Baritone 桥接模组 |
| `test/unit/`, `test/e2e/` | 无游戏服单元测试与端到端测试 |
| `scripts/` | 启停 MCP、测试服管理、Baritone 下载等辅助脚本（根目录 `start-mcp.ps1` / `stop-mcp.ps1` 为快捷入口） |
| `docs/` | 架构、工具契约、配置、导航与 HeadlessMC 文档 |
| `config/` | 公开示例配置（`servers.example.json`）；本地真实配置在 `config/servers.json`（已被 git 忽略） |

---

## 3. 开发规范与改动原则

- **拒绝特判与 `if` 堆叠，修复应惠及同类问题（核心工程原则）**：
  - 改动一般情况下**不能针对单个方块、单个物品、单个实体、单个模组、单个坐标或单一场景写死特判**，也**不能通过不断堆叠大量 `if`/`else if` 分支来凑合修复**。
  - 修复问题或新增能力时，应优先定位根因并抽象共性规律（例如通过数据驱动、注册表/标签属性、统一能力探测、状态机/策略规则或通用算法），使一次改动能够**惠及同一类场景与后续新增的同类内容（含原版与各类 Mod）**。
  - 仅在协议/底层库本身存在明确不可泛化的硬性差异时，才允许极少数有清晰注释说明原因的例外处理。
- **按职责边界修改**：
  - 新增或修改 MCP 工具时，从 `src/legacy/mcp/tools.js` 的入参与返回契约入手，同步检查 `src/legacy/core/agent.js`（`McAgent.dispatch`）、`src/legacy/core/assistant.js`（如涉及高层助手）、各后端能力声明与降级报错，并更新 `docs/tools.md` 与单元测试。
  - 修改协议适配器或自动路由时，检查 `src/legacy/core/adapters.js` 与 `src/legacy/core/router.js`，覆盖成功、拒绝与手动指定模式。
- **保持向后兼容**：注意保留 `mc-agent` 命令别名、`MC_AGENT_*` 环境变量、`/mcagent` 命令、已有客户端 profile 名称与模组 ID，不要在未确认前破坏旧配置或日志解析。
- **Windows / PowerShell 注意事项**：
  - 本地服配置 `server-ip=127.0.0.1` 时使用 `127.0.0.1:25565`，避免 `localhost` 解析到 IPv6 `::1`。
  - PowerShell 5.1 调用 `/api/tool` 发送中文时需显式使用 UTF-8 字节流（`[System.Text.Encoding]::UTF8.GetBytes(...)` + `charset=utf-8`），或直接通过 MCP / `node src/legacy/index.js tool` 调用。

---

## 4. 测试集限制与验证命令

### 测试运行范围限制

- **调试阶段只跑定向单测**：开发和排查问题期间，仅运行与改动直接相关的单个测试文件或用例，不要频繁全量运行整个测试集：
  ```sh
  # 定向运行单个单元测试文件
  node --test test/unit/<file>.test.mjs

  # 定向运行单个文件中匹配名称的用例
  node --test --test-name-pattern="<关键词>" test/unit/<file>.test.mjs
  ```
- **禁止随意跑 `test:e2e` 或拉起本地游戏服**：`test/e2e/` 依赖本地 Minecraft 服务端、Java 与模组，耗时长且会干扰运行中的环境。**除非用户明确要求，否则不要运行 `npm run test:e2e` 或自行启停本地测试服**；确需端到端验证时，也应只运行对应的单个 `test/e2e/*.mjs` 脚本。
- **收尾再跑全量单测**：仅在完成全部修改、准备汇报或提交前，执行一次 `npm test`（纯无服单元测试 `test/unit/*.test.mjs`）做最终回归验证。

### 常用命令

```sh
# 仅运行导航相关单元测试
npm run test:nav

# 全量单元测试（收尾回归用，无需启动 Minecraft 服务端）
npm test

# 环境体检
npm run doctor

# 前台启动 MCP / WebUI / REST 服务（默认 127.0.0.1:8767）
npm start
```

- 后台启停 MCP（Windows）：`.\start-mcp.ps1` / `.\stop-mcp.ps1`（或 `node scripts/start-mcp.mjs` / `node scripts/stop-mcp.mjs`）。
- Java 模组构建：
  - `compat-mod`：进入 `compat-mod/` 执行 `build.cmd jar`（需 JDK 21）。
  - `baritone-bridge`：`npm run build:baritone-bridge`。
- 修改 `playground/mod-manifest.json` 后：运行 `node playground/scripts/resolve-mods.mjs --locked` 与 `node playground/scripts/validate-mods.mjs`。

---

## 5. 仓库卫生与提交检查

- **严禁提交本地运行时、敏感信息或二进制产物**：包括 `config/servers.json`、`.env`、`run/`、`cache/`、`.hmc-home/`、`evidence/`、`playlog/`、`servers/` 本地安装、`playground/` 运行时目录、`*.log`、`javac.*.args` 以及第三方 `.jar`。
- 提交或汇报改动前，建议使用 `git status --short`、`git diff --check` 与 `npm test` 确认工作区干净且测试通过。

---

## 6. 作为玩家 Agent 使用本项目的提示

如果你是通过 MCP 工具游玩 Minecraft 的 Agent，请参考 [README.md](README.md) 中的 **Agent 上手黄金法则**（会话长驻不反复重登、优先 `mc_assist` / 高阶技能、长任务 `waitMs: 0` 异步执行、善用 `mc_idle` 与 `protectBuilds`）。


修改后提交