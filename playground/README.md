# 多模组 Playground（NeoForge 1.21.1）

[返回首页](../README.md) · [基础测试服](../servers/README.md) · [服务端 Compat](../compat-mod/README.md)

Windows 下的本地 NeoForge 1.21.1 多模组验证环境，服务端与可选 GUI 客户端脚本统一使用 **NeoForge 21.1.268**（基础回归服 25571–25574 使用 21.1.248）。以下命令均在仓库根目录的 PowerShell 中执行。

> **安全提醒**：仅在服务端与客户端全部停止后运行 `prepare.mjs`。该脚本会清理清单外模组、覆盖服务端配置与 OP 名单并重新生成 RCON 口令。默认离线管理员包含 `Boss`、`AgentBot`、`Offline`，请严格保持 `127.0.0.1` 回环监听，切勿对外开放游戏或 RCON 端口。

---

## 保留现有存档的升级和 Lua 联调

在仓库根目录执行。先确认没有其他玩家，再正常停止 MCP 和测试服。已有存档请勿运行下方全量 `prepare`，它会同步整个模组目录并重新生成服端配置。

```powershell
Push-Location compat-mod
try { .\build.cmd testLua jar } finally { Pop-Location }
node playground/scripts/server.mjs update-compat
node playground/scripts/start-with-mcp.mjs deepseek
node src/index.js connect 127.0.0.1:25565 --username deepseek --mode adapted:minecraftagentmux-compat
node src/index.js tool mc_lua '{"action":"run","code":"return mc.player.state()"}'
```

`update-compat` 仅替换已存在的兼容模组，按 SHA-256 备份和核对，拒绝在服端运行时操作。配对启动脚本检查本机端口，生成进程级随机令牌，传给服务端与 MCP。两者都需要新环境，单独重启一个进程不会继承令牌。请按实际玩家名替换示例的两处 `deepseek`。Lua 权限和查询范围见 [Lua 文档](../docs/lua.md)。

## 1. 仅启动多模组服务端（推荐）

1. **安装 NeoForge 服务端**：准备 JDK 21，使用 NeoForge 21.1.268 安装器在 `playground/server/` 安装服务端（确认存在 `libraries/net/neoforged/neoforge/21.1.268/win_args.txt`），阅读并同意 EULA 后自行配置本地 `eula.txt`。
2. **构建服务端 Compat**：按 [compat-mod/README.md](../compat-mod/README.md) 构建并保留 `compat-mod/build/libs/minecraftagentmux-compat-0.3.0.jar`。
3. **按锁定清单拉取并校验模组**：
   ```powershell
   node playground/scripts/resolve-mods.mjs --locked
   node playground/scripts/validate-mods.mjs
   node playground/scripts/prepare.mjs --server-only
   ```
   - `--locked` 严格按 [mod-manifest.json](mod-manifest.json) 的 URL、大小与 SHA-1 校验并复用本地缓存，不改写清单。
   - `validate-mods.mjs` 校验依赖范围并写出 `playground/mod-metadata.json`。
4. **启停与协议端验证**（验证脚本另起 MCP 端口 `8793`，监听游戏服 `127.0.0.1:25565`）：
   ```powershell
   .\playground\start-server.ps1
   .\playground\status.ps1
   node test/e2e/live-25565-verify.mjs
   .\playground\stop-server.ps1
   ```

服务端 RCON 端口为 `25585`，可用 `node playground/scripts/server.mjs rcon list` 执行 RCON 指令，运行日志位于 `playground/run/logs/`。

---

## 2. 可选 GUI 客户端

先按 [docs/headlessmc.md](../docs/headlessmc.md) 准备好 `.hmc-home/mc/` 下的 `assets`、`libraries`、`versions`（含 1.21.1 与 `neoforge-21.1.268`），然后执行完整准备并启动：

```powershell
node playground/scripts/prepare.mjs
.\playground\start-server.ps1
.\playground\start-client.ps1
```

默认以 `Boss` 自动连接 `127.0.0.1:25565`。退出时先关闭客户端或运行 `.\playground\stop-client.ps1`，再停止服务端。

---

## 3. 进阶场景

- **独立注册表测试服**：停服后将 `playground/server/` 复制为 `playground/server-registry-test/`（不要共用世界目录），将副本的 `server-port` 改为 `25575`、`rcon.port` 改为 `25595` 并设置独立 RCON 口令，随后运行：
  ```powershell
  node playground/scripts/registry-test-server.mjs start
  node test/e2e/playground-registry.mjs
  node playground/scripts/registry-test-server.mjs stop
  ```
- **升级模组清单**：仅在有意升级模组版本时运行不带 `--locked` 的 `node playground/scripts/resolve-mods.mjs`，完成依赖校验、重新准备并实测通过后再提交清单变更。
- **历史脚本说明**：[scripts/e2e-bot.mjs](scripts/e2e-bot.mjs) 针对旧版“强制数据映射拒绝协议端并回退真实客户端”场景编写，当前 `compat-mod` 默认放行该检查，不用于默认配置验收。
