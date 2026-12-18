# MinecraftAgentMux

通过 **MCP 或命令行**让 Agent 进入 Minecraft Java 版服务器，读取周围环境、聊天、移动、挖掘和跟随玩家。可以直接使用 Mineflayer 协议机器人，也可以在需要客户端模组时启动 HeadlessMC。

主要测试环境为 Windows、Minecraft 1.21.1 和本地离线测试服。连接前请确认服务器允许机器人和自动化操作。

## 快速开始

在项目根目录运行以下命令。只需 **Node.js 22+ 和 npm** 即可启动 MCP 并检查工具，无需 Java、游戏文件或配置文件。

```sh
npm ci
npm run doctor
npm start
```

默认在 `http://127.0.0.1:8767/mcp` 提供 Streamable HTTP。浏览器打开 [健康检查](http://127.0.0.1:8767/healthz)，看到 `"ok": true` 表示服务已启动。`doctor` 中可选客户端或测试服显示缺失不影响协议机器人。

**接入 MCP** 时，把上面的 `/mcp` 地址填入支持 Streamable HTTP 的客户端，先调用 `mc_status`。如果客户端只支持 stdio，见[启动配置示例](docs/configuration.md#stdio)。

**使用 CLI** 时，保留第一个终端，再开一个终端。前两条命令无需游戏服。其余命令假设你已有一个允许离线登录的本地原版服，请按实际情况替换地址。

```sh
node src/index.js status
node src/index.js adapters

node src/index.js probe 127.0.0.1:25565
node src/index.js connect 127.0.0.1:25565 --mode mineflayer --username AgentBot
node src/index.js status
node src/index.js disconnect
```

- `probe` 默认会短暂登录一次。只查服务器状态时加 `--no-login-probe`，此时自动选型可能不准。
- 连接后检查 `connected` 和 `inWorld`。每个服务进程只维护一个游戏连接，再次连接会断开上一个。结束后用 Ctrl+C 停止前台服务。
- HTTP 接口没有登录验证，能控制游戏、读取日志和关闭服务。保持默认回环地址，仅供可信本地客户端使用。

## 选择连接方式

省略 `--mode` 时默认使用 `auto`。先看 `probe` 返回的 `decision.mode` 和 `decision.reason`，再决定是否覆盖。探测本身不会启动游戏客户端。

| 模式 | 适用场景 | 额外准备 |
| --- | --- | --- |
| `mineflayer` | 能接受普通协议登录的服务器 | 无需游戏客户端 |
| `adapted:<id>` | 需要协议适配，如装有 [MinecraftAgentMux-Compat](compat-mod/README.md) 的 NeoForge 服 | 按服务器选择适配器，仍使用 Mineflayer |
| `headlessmc` | 需要真实客户端模组或 GUI 操作 | [Java、HeadlessMC 及匹配的模组](docs/headlessmc.md) |

默认账号为离线 `AgentBot`。自动路由可能选择未安装的 HeadlessMC。只想使用协议机器人时请指定模式。在线认证、任意整合包和所有游戏版本均未全面验证。

## 继续阅读

| 想做什么 | 从这里开始 |
| --- | --- |
| 接入 MCP、改端口、配置不同服务器、排查连接问题 | [配置与排错](docs/configuration.md) · [配置示例](config/servers.example.json) |
| 查看工具参数和返回值、让机器人挖矿或跟随 | [MCP 工具](docs/tools.md) · [导航示例](docs/navigation.md) |
| 理解选型、缓存和兼容限制 | [架构与路由](docs/architecture.md) |
| 配置 NeoForge 服务器或真实客户端 | [服务端兼容模组](compat-mod/README.md) · [HeadlessMC](docs/headlessmc.md) · [Baritone 桥](client-mods/baritone-bridge/README.md) |
| 搭建本地环境 | [测试服与端到端测试](servers/README.md) · [多模组 Playground](playground/README.md) |
| 参与开发、查看目录分工和提交前检查 | [维护指南](CONTRIBUTING.md) |

仓库提供源代码、构建脚本和配置模板。游戏本体、服务器实例、模组下载、个人配置及运行报告由本地准备或生成。
