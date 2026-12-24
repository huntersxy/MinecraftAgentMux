# 开发与维护指南

[首页](README.md) · [架构与路由](docs/architecture.md) · [工具契约](docs/tools.md)

## 仓库目录与模块职责

| 路径 | 职责 |
| --- | --- |
| [src/legacy/index.js](src/legacy/index.js) · [src/legacy/config.js](src/legacy/config.js) | CLI 入口、HTTP 委托、环境变量与配置路径解析 |
| [src/legacy/mcp/](src/legacy/mcp/) | MCP Streamable HTTP / stdio 服务、REST API、工具契约与陪伴引导 |
| [src/legacy/core/](src/legacy/core/) | `McAgent` 会话调度、路由、探测、适配器、缓存、导航规划与防护、记忆、目标与陪伴控制 |
| [src/legacy/core/skills/](src/legacy/core/skills/) | 高阶生存技能（采集规划、合成规划、建筑、箱子记忆、队列、流水线、快捷操作、转移） |
| [src/legacy/backends/](src/legacy/backends/) | Mineflayer 协议端、协议导航与 HeadlessMC 真实客户端后端实现 |
| [src/legacy/web/](src/legacy/web/) | 内置 WebUI 实时控制台与 3D 方块视口 |
| [compat-mod/](compat-mod/README.md) | NeoForge 1.21.1 服务端动态注册表兼容模组（含 `testmod/`） |
| [client-mods/baritone-bridge/](client-mods/baritone-bridge/README.md) | HeadlessMC 真实客户端本地 HTTP 桥接模组（`AgentBridgeServer`） |
| [integrations/](integrations/companion-bridge/README.md) | 跨 Harness 陪伴模式共享桥接 SDK 与宿主插件（如 DSH 插件） |
| [config/](config/) | 公开配置示例（`servers.example.json`）；本地真实配置放在被忽略的 `config/servers.json` |
| [scripts/](scripts/) | 后台启停 MCP、本地测试服管理及可选 Baritone 下载脚本（根目录 `start-mcp.ps1`/`stop-mcp.ps1` 为快捷入口） |
| [test/unit/](test/unit/) · [test/e2e/](test/e2e/) | 无游戏服单元测试与端到端实测脚本 |
| [servers/](servers/README.md) · [playground/](playground/README.md) | 本地测试服模板与多模组 Playground 脚本及清单 |
| [docs/](docs/) | 架构、配置、工具、导航、真实客户端与陪伴模式文档 |

---

## 工程原则与改动边界

- **拒绝特判与 `if` 堆叠，优先抽象共性**：
  - 修复问题或新增能力时，不要针对单个方块、物品、实体、模组或坐标写死特判。
  - 优先通过数据驱动、注册表/标签属性、统一能力探测、状态机或通用算法解决同类问题，使改动同时惠及原版与各类 Mod。
- **按模块职责联动修改**：
  - **新增/修改 MCP 工具**：新版工具层契约放在 `src/tools/definitions/`，声明式注册表与中间件管道在 `src/tools/core/`（见 `docs/tool-layer-redesign.md`），旧版实现已归档到 `src/legacy/tools/` 作为迁移参照。旧版 MCP 注册与返回格式见 `src/legacy/mcp/tools.js`；旧工具维护参数 Schema、监控标签和执行策略。直接调用后端时填写 `backendMethod`（能力名不同时另填 `capability`），调用高阶技能时填写 `skillMethod`。会打断闲置行为的工具需要声明 `busy` 布尔值或判断函数。检查 `McAgent.dispatch`、助手映射、工具集和各后端能力声明，更新 `docs/tools.md`，并运行 `node --test test/unit/tool-registry.test.mjs`。
  - **新增/修改协议适配器**：同步检查 `src/legacy/core/adapters.js` 的注册/匹配逻辑与 `src/legacy/core/router.js` 的优先级，测试覆盖命中、拒绝与手动指定模式。
- **保持向后兼容**：
  - 保留 `mc-agent` 命令别名、`MC_AGENT_*` 环境变量、旧适配标记 `[mc-agent:adapter=<id>]`、`/mcagent` 游戏内命令、已有 HeadlessMC profile 名称及模组 ID（`minecraftagentmux_compat`、`mcagent_baritone_bridge`），避免无预警破坏旧配置或日志解析。

---

## 开发验证流程

环境要求：Node.js 22+、npm（Java 模组构建需 JDK 21）。

```sh
# 1. 调试阶段仅运行相关单测
node --test test/unit/<file>.test.mjs
node --test --test-name-pattern="<关键词>" test/unit/<file>.test.mjs

# 2. 仅运行导航单测
npm run test:nav

# 3. 最终回归（无游戏服全量单元测试）
npm test
npm run doctor
```

- **端到端测试（`test/e2e/`）**：依赖本地 Minecraft 服务端、Java、模组与固定端口，不应在普通调试中随意全量运行；确需实测时按 [servers/README.md](servers/README.md) 启动对应场景并执行单个脚本。
- **Java 模组改动**：
  - 服务端兼容模组：在 `compat-mod/` 下运行 `build.cmd jar`（或 `.\build.ps1 clean build --no-daemon`）。
  - 客户端桥接模组：在根目录运行 `npm run build:baritone-bridge`。
- **Playground 清单改动**：修改 `playground/mod-manifest.json` 后运行 `node playground/scripts/resolve-mods.mjs --locked` 与 `node playground/scripts/validate-mods.mjs`。

---

## 仓库卫生与提交检查

| 允许进入版本库 | 严禁提交（留在本地） |
| --- | --- |
| 源码、文档、配置示例、服务端模板、测试脚本 | `config/servers.json`、`.env`、世界存档、白名单、真实服务器配置与凭据 |
| `package-lock.json`、Gradle Wrapper、`playground/mod-manifest.json` | `node_modules/`、Gradle 缓存、`build/`、第三方 `.jar`、`javac.*.args`、`*.log` |
| 可复现的验证步骤与预期结果 | `run/`、`cache/`、`.hmc-home/`、`evidence/`、`playlog/`、`playground/` 运行时目录 |

提交或发布前请执行以下检查：

1. 运行 `git status --short`、`git diff --check`、`git diff --cached --check` 与 `npm test`。
2. 使用 `git ls-files` 复核受控文件树，确认未误加二进制产物、本机绝对路径、玩家隐私、日志或凭据。
3. 如需打包纯净源码，使用 `git archive --format=zip -o ../minecraft-agent-mux.zip HEAD`，切勿直接压缩整个工作目录。
4. 根包当前设置 `"private": true`，不直接发布至 npm；子模组许可证与根仓库许可证分别维护。
