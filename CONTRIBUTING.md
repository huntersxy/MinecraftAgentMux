# 维护指南

[使用说明](README.md) · [架构与路由](docs/architecture.md) · [工具契约](docs/tools.md)

## 从哪里改

| 目录或文件 | 职责 |
| --- | --- |
| [src/index.js](src/index.js) · [src/config.js](src/config.js) | CLI 参数、HTTP 委托、配置加载和路径解析 |
| [src/mcp/](src/mcp/) | HTTP、stdio、REST 接口及 MCP 工具输入与返回值 |
| [src/core/](src/core/) | 会话、探测、路由、适配器、缓存、导航任务与保护逻辑 |
| [src/backends/](src/backends/) | Mineflayer、协议导航和 HeadlessMC 的具体操作 |
| [config/](config/) | 可复制的公开示例。日常配置放本地 `servers.json` |
| [scripts/](scripts/) | 管理后台 MCP、测试服及可选的 Baritone 下载。根目录 PowerShell 脚本保留为快捷入口。 |
| [compat-mod/](compat-mod/README.md) | NeoForge 服务端模组，含仅供测试的 `testmod/` |
| [client-mods/baritone-bridge/](client-mods/baritone-bridge/README.md) | 真实客户端的 Baritone 预热桥 |
| [test/unit/](test/unit/) · [test/e2e/](test/e2e/) | 无游戏服单元测试、真实进程与游戏服测试、专用连接配置 |
| [servers/](servers/README.md) · [playground/](playground/README.md) | 基础测试服模板与可选多模组环境 |
| [docs/](docs/) | 配置、工具、架构、导航和真实客户端说明 |

尽量在职责所在的模块改动。新增工具时，从 `src/mcp/tools.js` 的输入和返回结构开始，检查 `McAgent.dispatch`、各后端能力声明与不支持时的错误，再更新工具参考。新增适配器时，检查 `adapters.js` 的注册、探测前钩子和 `router.js` 的优先级，分别覆盖成功、拒绝与手动选择。

兼容性涉及 `mc-agent` 命令别名、`MC_AGENT_*` 环境变量、旧适配标记、`/mcagent` 命令、已有客户端 profile 名和模组 ID。更名时注意旧配置、日志解析与测试路径。

## 验证改动

在根目录使用 Node.js 22+ 和 npm：

```sh
npm ci
npm test
npm run doctor
```

- `npm test` 运行探测、路由、缓存与兼容、导航测试。`npm run test:nav` 只运行导航单测。若新增测试文件，同步检查 [package.json](package.json) 与 [run-all.mjs](test/e2e/run-all.mjs) 中显式列出的文件。
- 改动 MCP 后，按[快速开始](README.md)核对 `/healthz`、`tools/list` 和空闲状态。验证进服行为时，按[测试服指南](servers/README.md)选择对应场景。`npm run test:e2e` 需要额外模组、端口和 Java，不能只靠 `npm ci` 完成。
- 改动 Java 模组后按各子目录说明重新构建。修改 Playground 清单后运行 `node playground/scripts/resolve-mods.mjs --locked` 和 `node playground/scripts/validate-mods.mjs` 并复核客户端模组列表。
- 说明测试环境、操作、预期结果、实际结果以及尚未验证的部分。报告连接问题时可附脱敏的 `decision`、`error.code` 和必要日志片段。

## 文件边界与发布检查

| 进入版本库 | 留在本地 |
| --- | --- |
| 源码、文档、配置示例、服务端模板、测试脚本 | `config/servers.json`、`.env`、世界、名单、实际服务端配置和凭据 |
| `package-lock.json`、Gradle Wrapper、`playground/mod-manifest.json` | `node_modules/`、Gradle 缓存、构建目录、游戏与第三方模组 JAR |
| 可重复的检查步骤与预期 | `run/`、`cache/`、`.hmc-home/`、`evidence/`、`playground/evidence/`、`playground/mod-metadata.json` |

1. 提交前运行 `git status --short`、`git diff --check` 和 `git diff --cached --check`。用 `git ls-files` 核对公开文件树，特别检查新加入的二进制、绝对路径、玩家信息、日志和访问凭据。
2. 在干净目录按 README 验证安装、单测和启动，检查文档链接与脚本路径。只发布已审查的源码文件，不要压缩整个工作目录。
3. `.gitignore` 不清除旧提交。已有仓库改为公开前还要检查将公开的分支、标签和提交历史，替换曾进入历史且仍在使用的口令。若只分发当前源码，可在确认整理已提交后用 `git archive --format=zip -o ../minecraft-agent-mux.zip HEAD`。
4. 公开前确认根项目的授权方式和第三方资产的分发范围。Node 包目前设置 `private: true`，不通过 npm 发布。子模组的许可证声明与仓库整体授权分别维护。
