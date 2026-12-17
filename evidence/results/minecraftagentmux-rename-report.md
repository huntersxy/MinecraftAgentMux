# MinecraftAgentMux 统一改名报告（2026-12-17）

工作目录：`D:\CODE\mc-agent`（目录名保持不变；未 git commit / push）。

## 1. 新命名映射

| 项 | 旧 | 新 |
|---|---|---|
| 项目名（README 标题/说明/品牌） | `mc-agent` / 统一 Minecraft Agent | **MinecraftAgentMux** |
| npm 包名 | `mc-agent` | `minecraft-agent-mux` |
| CLI bin | `mc-agent` | 主名 `minecraft-agent-mux`；保留旧 `mc-agent` 别名（同一入口） |
| MCP 服务器自报 name / healthz name / status agent.name | `mc-agent` | `minecraft-agent-mux` |
| 默认日志器 name / 日志文件名 | `mc-agent` | `minecraft-agent-mux`（`run/logs/minecraft-agent-mux.log`） |
| 配套 mod 显示名 | `mc-agent Compat` / menu title `mc-agent compat` | **MinecraftAgentMux-Compat**（menu title 同名） |
| mod id | `mcagent_compat` | `minecraftagentmux_compat` |
| adapter id | `mcagent-compat` | `minecraftagentmux-compat` |
| 版本 | `0.2.0` | `0.2.1`（仅改名构建，功能与 0.2.0 相同） |
| jar | `mcagent-compat-0.2.0.jar` | `minecraftagentmux-compat-0.2.1.jar` |
| 配置文件 | `config/mcagent_compat-common.toml` | `config/minecraftagentmux_compat-common.toml` |
| mixins 配置 | `mcagent_compat.mixins.json` | `minecraftagentmux_compat.mixins.json` |
| SLP 标记 | `[mc-agent:adapter=mcagent-compat]` | `[minecraftagentmux:adapter=minecraftagentmux-compat]` |
| 服务端日志前缀/logger 名 | `[mcagent-compat]` | `[minecraftagentmux-compat]` |

### 明确保留的兼容别名 / 技术标识（避免破坏功能与既有测试）

- `/mcagent` 命令前缀与 `[mcagent:json] ` 聊天 JSON 前缀（命令/菜单接口兼容）。
- `MC_AGENT_*` 环境变量（脚本/测试/历史文档沿用）。
- Java 包 `dev.mcagent.compat` / `dev.mcagent.testmod`、类名 `McAgentCompatMod` / `McAgent` 等。
- SLP 分类器同时识别旧 `[mc-agent:adapter=<id>]` 命名空间；旧 adapter id `mcagent-compat` 通过 `ADAPTER_ALIASES` 映射到 `minecraftagentmux-compat`（`src/core/adapters.js`，`src/core/probe.js`、`src/core/router.js` 使用），并保留旧手动覆盖 `adapted:mcagent-compat` → `adapted:minecraftagentmux-compat`。
- 测试专用模组 `mcagent_testmod` 及载荷 `mcagent_test:sync` / `mcagent_test:hello`（仅测试用，未重建改名）。
- 客户端 Baritone warm-up bridge：mod id `mcagent_baritone_bridge`、jar `mcagent_baritone_bridge-0.1.0.jar`、显示名/日志前缀 `mc-agent Baritone bridge`（未重建，Baritone 导航检测保持兼容）。
- HeadlessMC profile `mc-agent-neoforge`、目录 `servers/neoforge-1.21.1-mcagent` 与运行日志 `run/logs/neoforge-mcagent-server.log`。
- 历史测试脚本文件名 `test/e2e/mcagent-compat.mjs`、`test/e2e/mcagent-compat-client.mjs`（内容/断言已更新为新命名；脚本内已注释说明历史文件名）。
- 历史证据文件（改名前）保留旧文件名/旧内容（`evidence/results/e2e-mcagent-compat*.json`、`evidence/screenshots/mcagent-compat-menu-screen.json`、`evidence/logs/neoforge-mcagent-server.log`、`headlessmc-client-mcagent-compat-latest.log`、`route-matrix.json`、`e2e-summary.json` 等）；已在 `evidence/README.md` 与根 README 顶部注明历史名称。

## 2. 修改的主要文件

### 运行时 / 包
- `package.json`、`package-lock.json`（name/description/bin）。
- `src/core/probe.js`：双命名空间 marker 解析（`[minecraftagentmux:adapter=...]` + 旧 `[mc-agent:adapter=...]`）、旧 id 别名规范化。
- `src/core/adapters.js`：adapter id 改为 `minecraftagentmux-compat`；`ADAPTER_ALIASES`/`canonicalAdapterId`；全部适配器描述/证据/检测字符串更新；registry get/resolve/match/pickForProbe 规范化别名；priority/botOptions/recipe bypass 逻辑不变。
- `src/core/router.js`：手动模式与 marker 规范化（旧 id → 新 id），路由逻辑不变。
- `src/core/agent.js`、`src/mcp/server.js`、`src/mcp/tools.js`、`src/mcp/server.js`、`src/index.js`、`src/config.js`、`src/core/logger.js`、`src/backends/mineflayer.js`、`src/backends/headlessmc.js`、`src/core/baritone-driver.js`：项目名/CLI help/MCP 自报 name/日志前缀/描述与注释更新；保留内部标识与 legacy bridge 检测。
- `scripts/servers.mjs`、`scripts/start-mcp.mjs`、`scripts/stop-mcp.mjs`、`scripts/fetch-baritone.mjs`、`start-mcp.ps1`、`stop-mcp.ps1`。

### compat-mod（已重新构建）
- `compat-mod/src/main/java/dev/mcagent/compat/`：`McAgentCompatMod.java`（MODID/VERSION/DEFAULT_ADAPTER_ID/DISPLAY_NAME）、`CompatConfig.java`（marker 新命名空间/配置注释）、`CompatEvents.java`、`CompatInspect.java`、`CompatState.java`、`CompatJson.java`、`CompatCommands.java`、`AgentCompatMenu.java`（新显示名/日志前缀/菜单标题，`/mcagent` 与 `[mcagent:json]` 保留）。
- `compat-mod/src/main/resources/META-INF/neoforge.mods.toml`（modId/version/displayName/description/dependencies）。
- `compat-mod/src/main/resources/mcagent_compat.mixins.json` → `minecraftagentmux_compat.mixins.json`。
- `compat-mod/build.gradle`、`compat-mod/settings.gradle`、`compat-mod/README.md`。
- 构建命令：`cd compat-mod; .\build.ps1 clean build --no-daemon`（项目内 `.gradle-home` + ECJ；在受限沙箱中因 Gradle/JVM 管道访问需要放宽权限；构建成功）。
- 新 jar SHA256（6 处副本一致）：`701a71883c8a1dea1ac5e3fd28f11c2ba139f857c3d97b90286921b8a374057a`（57082 bytes）。

### jar 部署路径（旧 `mcagent-compat-*.jar` 已全部删除）
- `compat-mod/build/libs/minecraftagentmux-compat-0.2.1.jar`（构建产物）
- `playground/downloads/minecraftagentmux-compat-0.2.1.jar`
- `servers/mods-build/minecraftagentmux-compat-0.2.1.jar`
- `playground/server/mods/minecraftagentmux-compat-0.2.1.jar`（正式 playground 25565 服）
- `playground/server-registry-test/mods/minecraftagentmux-compat-0.2.1.jar`（隔离副本 25575）
- `servers/neoforge-1.21.1-mcagent/mods/minecraftagentmux-compat-0.2.1.jar`（测试服 25574）

### 配置 / 脚本 / 测试
- `config/servers.json`：25565/25574/25573 备注与 marker 更新（25565 备注改为已装 0.2.1、当前停止）。
- `playground/scripts/prepare.mjs`、`registry-test-server.mjs`、`client.mjs`、`resolve-mods.mjs`、`e2e-bot.mjs`（历史脚本加说明）：新 jar/config/MOTD（`[MinecraftAgentMux] Playground ...`）/名称与启动器名。
- 服务端配置/属性：`servers/neoforge-1.21.1-mcagent/config/minecraftagentmux_compat-common.toml`、`servers/neoforge-1.21.1-mcagent/server.properties`（MOTD）、`playground/server/config/minecraftagentmux_compat-common.toml`、`playground/server/server.properties`、`playground/server-registry-test/config/minecraftagentmux_compat-common.toml`、`playground/server-registry-test/server.properties`；旧 `mcagent_compat-common*.toml` 已移除。
- 测试：`test/unit/probe.test.mjs`（新 marker 与旧 namespace/旧 id 别名测试）、`test/unit/router.test.mjs`（新 adapter/旧别名与手动覆盖）、`test/unit/cache-compat.test.mjs`、`test/unit/nav.test.mjs`（临时目录前缀）、`test/e2e/mcagent-compat.mjs`（新名称/0.2.1/新 marker/新菜单标题/新报告名/历史文件注释，并保留 25571 对照）、`test/e2e/playground-registry.mjs`（新名称/0.2.1/新 marker/菜单标题/新 jar 与旧 jar 断言；正式 25565 不再要求运行，改为隔离 25575 且状态前后一致）、`test/e2e/adapted.mjs`、`marker-proxy.mjs`、`stdio-smoke.mjs`（断言 MCP 自报 name `minecraft-agent-mux`）、`vanilla.mjs`、`headlessmc.mjs`、`nav.mjs`、`baritone-client.mjs`、`mcagent-compat-client.mjs`、`run-all.mjs`（scenario 路径/报告/日志名）、`live-25565-verify.mjs`（新增正式 25565 改名验证脚本）。

### 文档 / 证据
- `README.md`（标题/说明、命名映射与保留别名、4.1/4.5/4.5.1/4.6/4.7、目录结构、配置说明、10.8 改名回归、11 限制、12 命令与证据索引）。
- `compat-mod/README.md`（重写为新命名/0.2.1/构建部署/保留别名）。
- `evidence/README.md`（顶部改名说明 + 改名回归命令/结果 + 历史证据说明 + 新证据行）。
- `evidence/results/delivery-report.md`（加历史交付报告说明）、`client-mods/baritone-bridge/README.md`（说明 bridge 保留旧标识）、`playground/evidence/README.md`（历史证据说明）。

## 3. 测试结果与证据路径

| 测试 | 结果 | 证据 |
|---|---|---|
| 全套 unit tests（`node --test --test-isolation=none test/unit/{probe,router,cache-compat,nav}.test.mjs`） | **54/54**（probe 9 / router 23 / cache-compat 4 / nav 18） | `evidence/logs/unit-tests-minecraftagentmux.log` |
| `test/e2e/mcagent-compat.mjs`（25574 + 25571 对照；独立 MCP 8792 + 缓存 `run/state/server-cache-minecraftagentmux-compat.json`） | **69/69** | `evidence/results/e2e-minecraftagentmux-compat.json`、`evidence/logs/e2e-minecraftagentmux-compat.log`、`evidence/logs/neoforge-minecraftagentmux-server.log`、`evidence/logs/mcp-server-minecraftagentmux-compat.log`、`evidence/screenshots/minecraftagentmux-compat-menu-screen.json` |
| `test/e2e/playground-registry.mjs`（隔离副本 `playground/server-registry-test`，25575 / RCON 25595；独立 MCP 8791 + 独立缓存） | **71/71** | `evidence/results/e2e-playground-registry.json`、`evidence/logs/playground-registry-test-server.log`、`evidence/logs/mcp-server-playground-registry.log`、`evidence/screenshots/playground-registry-menu-screen.json` |
| 正式 `playground/server` 25565 短暂启动 + `test/e2e/live-25565-verify.mjs`（独立 MCP 8793 + 独立缓存） | **23/23**（`v0.2.1 ready`、`registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0`、`mc_probe`/`mc_connect(auto)`→`adapted:minecraftagentmux-compat`、协议 bot `LiveBot` 进服、无客户端 JVM、`/mcagent status` 新 mod id/version/adapter/marker、`mandatoryDataMapsSkipped>=5`、断开清理） | `evidence/results/live-25565-minecraftagentmux.json`、`evidence/logs/playground-server-minecraftagentmux-live.log`、`evidence/logs/mcp-server-live-25565.log` |
| 清理 / jar 校验 | 所有测试端口（25565/25570–25575/25585/25595/8767/8791–8793）closed；Java/HeadlessMC 残留 0；无残留 pid 文件；无旧 `mcagent-compat-*.jar`；6 处新 jar SHA256 一致 | `evidence/results/cleanup-minecraftagentmux-rename.json` |

## 4. 遗留 / 未验证项

- 未执行 `git commit` / `git push`；工作区保留全部修改/新增文件。
- 25565 正式 playground 服已在验证后停止（当前无 Java/Node 服务进程；仅环境原有 Orca Node 进程存在），未留下任何测试进程/端口。
- 本轮未重跑：`test/e2e/run-all.mjs` 整套流程、`stdio-smoke.mjs`、`vanilla.mjs`、`adapted.mjs`、`headlessmc.mjs`、`mcagent-compat-client.mjs`（真实 NeoForge 客户端 12/12 仍是 0.1.0 历史证据）、`nav.mjs`、`baritone-client.mjs`；原因：任务只要求改名 + 必要重建/测试，且 run-all/真实客户端/HeadlessMC 耗内存、受限沙箱需要放宽权限；这些路径仅改名称/文档/测试断言，未改功能设计，相关路由/适配器/Baritone 解析由 unit 覆盖。
- 0.2.0 历史证据文件与旧日志/旧报告中的旧名称按任务要求保留并注明为历史；旧 `mcagent-compat-0.1.0/0.2.0.jar` 不再随仓库保留（仅文档作为迁移/回滚说明）。
- 保留旧标识的技术原因：`/mcagent` + `[mcagent:json]` 为既有 AI 接口；`mcagent_testmod` 为测试夹具；`mcagent_baritone_bridge` 为既有客户端桥（避免重建后破坏 Baritone 检测与既有测试）；`mc-agent-neoforge` 为已有 HeadlessMC profile 目录；旧 marker/旧 adapter id 解析用于兼容旧 jar/旧配置。
