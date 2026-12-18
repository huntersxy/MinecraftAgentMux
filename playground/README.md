# 多模组 Playground

[返回首页](../README.md) · [基础测试服](../servers/README.md) · [服务端 Compat](../compat-mod/README.md)

这是 Windows 下的本地 NeoForge 1.21.1 多模组测试环境。服务器和 GUI 脚本都使用 **NeoForge 21.1.268**。单独的 25571–25574 回归环境使用 21.1.248。以下命令从仓库根目录运行。

> 只在专用目录、服务端和客户端均已停止时执行 `prepare.mjs`。它会移除清单外的模组，覆盖配置、OP 名单和 JVM 参数，并重新生成 RCON 口令。离线玩家 `Boss`、`AgentBot`、`Offline` 具有管理权限，保持本机回环监听，不要对外开放游戏和 RCON 端口。

## 仅启动服务端

1. 运行 `npm ci`，安装 JDK 21，用 NeoForge 21.1.268 安装器在 `playground/server/` 安装服务端。确认 `libraries/net/neoforged/neoforge/21.1.268/win_args.txt` 存在。自行阅读并同意服务器 EULA 后在本地设置 `eula.txt`。准备脚本不会替你接受。
2. [构建 Compat](../compat-mod/README.md)，保留 `compat-mod/build/libs/minecraftagentmux-compat-0.2.1.jar`。
3. 按[固定清单](mod-manifest.json)恢复下载，检查依赖，再生成服务端配置：

```powershell
node playground/scripts/resolve-mods.mjs --locked
node playground/scripts/validate-mods.mjs
node playground/scripts/prepare.mjs --server-only
```

`--locked` 读取清单里的 URL、大小和 SHA-1，复用匹配的本地下载，不改写清单。下载失败时可将对应版本按清单文件名放入 `playground/downloads/` 再重试。`validate-mods.mjs` 检查声明的依赖与版本范围，输出 `playground/mod-metadata.json`。这一步不能替代实际启动测试。

4. 启动后检查 `127.0.0.1:25565`，用下面的命令验证协议端可以通过 Compat 进服。验证脚本另用 MCP 8793，不代管游戏服。

```powershell
.\playground\start-server.ps1
.\playground\status.ps1
node test/e2e/live-25565-verify.mjs
.\playground\stop-server.ps1
```

服务端的 RCON 端口为 25585。`node playground/scripts/server.mjs rcon list` 从本地 `server.properties` 读取口令。运行日志在 `playground/run/logs/`。既有安装不会因为更新源码自动轮换口令，需自行更换并重启，或在备份后重新准备。

## 可选 GUI 客户端

先按 [HeadlessMC 指南](../docs/headlessmc.md)准备好 `.hmc-home/mc/` 下的 `assets`、`libraries`、`versions`，包括 1.21.1 和 `neoforge-21.1.268` 版本文件。完整准备会为 `playground/client/.minecraft/` 创建指向这些目录的 Windows 联接，并同步客户端模组。无需 GUI 时继续使用 `--server-only` 即可。

```powershell
node playground/scripts/prepare.mjs
.\playground\start-server.ps1
.\playground\start-client.ps1
```

默认以 `Boss` 自动连接本机 25565。退出时先关闭游戏或运行 `.\playground\stop-client.ps1`，再停止服务器。

## 其他场景

- **独立副本**：停服后将 `playground/server/` 复制到 `playground/server-registry-test/`，不要共用世界目录。把副本 `server.properties` 的 `server-port` 改为 25575、`rcon.port` 改为 25595，使用独立口令并确认绑定回环。运行 `node playground/scripts/registry-test-server.mjs start`、`node test/e2e/playground-registry.mjs`、`node playground/scripts/registry-test-server.mjs stop`。测试使用 MCP 8791，还会读取原目录的模组列表检查隔离情况。
- **历史场景**：[e2e-bot.mjs](scripts/e2e-bot.mjs) 期望强制数据映射导致协议端被拒绝并回退真实客户端。当前 Compat 默认跳过这项检查，所以它不适用于默认配置验收。其真实客户端清单还引用额外的 `mchelms-0.1.0.jar`，固定下载清单不包含此文件。
- **升级模组**：只有在有意更新版本时才运行不带 `--locked` 的 `resolve-mods.mjs`。它会重新解析依赖、下载文件并改写清单。检查 Git 差异、版本验证结果与 [E2E 配置](../test/e2e/servers.json) 中的客户端列表，重新准备并实测后再提交清单。
