# 本地测试服和端到端测试

[返回首页](../README.md) · [维护指南](../CONTRIBUTING.md) · [多模组 Playground](../playground/README.md)

日常开发先在仓库根目录执行 `npm ci` 和 `npm test`，无需本页环境。下面的命令在 **Windows PowerShell** 中从项目根目录运行。测试服仅供本机使用，模板采用离线模式，绑定 `127.0.0.1`。测试会发言、改地形、切换游戏规则并停止进程，请使用独立世界。

## 最小场景：原版 1.21.1

1. 准备 JDK 21，检查 `java -version`。自行取得 Minecraft Java 版 1.21.1 服务端，保存为 `servers/vanilla/server.jar`。仓库不附带服务端、世界和玩家数据。
2. 在新目录内放入[原版模板](templates/server-vanilla.properties)。首次启动前阅读服务器提供的 EULA，只有同意后才在本地 `eula.txt` 设置 `eula=true`。可在该目录运行 `java -jar server.jar nogui` 生成文件，完成后用 `stop` 退出。
3. 通过项目脚本启动，确保端口 25570 空闲。下面的复制命令只适用于新实例，已有配置请手工对照。

```powershell
Copy-Item servers/templates/server-vanilla.properties servers/vanilla/server.properties
node scripts/servers.mjs start vanilla
node scripts/servers.mjs status
node test/e2e/stdio-smoke.mjs
node test/e2e/vanilla.mjs
node scripts/servers.mjs stop vanilla
```

测试读取 `run/logs/vanilla-server.log` 检查真实入服、聊天和退出。`stdio-smoke.mjs` 会自行启动 stdio MCP 进程，`vanilla.mjs` 会自行启动 HTTP MCP（默认 8767）。运行前先确认端口没有被其他服务占用。只想手工连接时，启动 vanilla 后用 `node src/index.js connect 127.0.0.1:25570 --mode mineflayer`。

## 导航测试

在专用离线测试服的交互式控制台执行 `op NavOp`。测试真实客户端时另需 `op BaritoneOp`。用 `stop` 保存并退出，再从项目根目录执行以下任一命令。项目辅助脚本以后台方式启动服务端，无法在其控制台输入命令。

| 命令 | MCP 端口 | 前置条件 |
| --- | --- | --- |
| `npm run test:e2e:nav` | 8795 | 原版 25570、NavOp 权限 |
| `npm run test:e2e:baritone` | 8796 | 原版 25570、BaritoneOp 权限、[真实客户端和预热桥](../docs/headlessmc.md) |

两个脚本都能按需起停原版服。不要把这些测试账号的权限带到对外服务器。

## NeoForge 场景

使用 NeoForge **21.1.248** 的安装器在下列三个独立目录分别安装服务端（`java -jar <安装器路径> --installServer`）。确认有 `user_jvm_args.txt` 和 `libraries/net/neoforged/neoforge/21.1.248/win_args.txt`。复制 [NeoForge 模板](templates/server-neoforge.properties)为各自的 `server.properties`，替换 `__PORT__` 和 `__MOTD__`，按原版场景自行处理 EULA。

| 脚本名称 | 端口 | 相对 `servers/` 的目录 | `mods/` 内容及预期 |
| --- | --- | --- | --- |
| `neoforge-unpatched` | 25571 | `neoforge-1.21.1/` | 必需通道版 RollingGate，拒绝协议登录，转真实客户端 |
| `neoforge-patched` | 25572 | `neoforge-1.21.1-patched/` | 同上加 `azalea-bridge-2.5.0.jar`，无标记时按签名适配 |
| `marker-proxy` | 25573 | 无，转发至 25572 | 由 [代理脚本](../test/e2e/marker-proxy.mjs)在状态响应中添加 `azalea-bridge` 标记 |
| `neoforge-mcagent` | 25574 | `neoforge-1.21.1-mcagent/` | 必需通道版 RollingGate、Compat 和 testmod，预期 `adapted:minecraftagentmux-compat` |

**外部依赖限制**：历史回归用的 `rollinggate-required.jar` 是针对 RollingGate 1.1.0+build.100 的专用测试变体，要求客户端具备 `rolling_gate:server_rules_hello` 和 `rolling_gate:server_rules_sync` 等通道。普通发行版不等价。仓库没有分发这个变体、构建它的脚本或第三方 azalea-bridge 包。没有这些文件时无法原样复现全套回归，可先运行原版测试或使用 [Playground](../playground/README.md)。

- [构建 Compat](../compat-mod/README.md) 后，25574 的 `mods/` 需要 `minecraftagentmux-compat-0.2.1.jar` 与 `mcagent-testmod-0.1.0.jar`。让 Compat 自行追加标记。
- 按 [E2E 配置](../test/e2e/servers.json)把 `rollinggate-required.jar` 和 `mcagent-testmod-0.1.0.jar` 另放一份到 `servers/mods-build/`，供真实客户端加载。标准测试子进程默认使用这份配置和独立的路由缓存，显式 `MC_AGENT_SERVERS_FILE` 可覆盖它。
- `node scripts/servers.mjs start <名称>` 会启动单个实例，`logs <名称> 50` 查日志，`stop <名称>` 停止。`start all` 和 `stop all` 涉及表中四项及原版服。停止时可能直接终止进程，勿用于需要保留存档的服务器。

| 脚本（相对 `test/e2e/`） | 需提前运行的测试服 |
| --- | --- |
| `adapted.mjs` | 25572、25573 及拒绝登录对照组 25571 |
| `mcagent-compat.mjs` | 25574 及对照组 25571 |
| `headlessmc.mjs` | 25571，另需真实客户端 |
| `mcagent-compat-client.mjs` | 25574，另需真实客户端 |

## 全套回归

准备好 25570–25574、8767、8795 端口、NavOp、额外模组与 HeadlessMC 后执行 `npm run test:e2e`。[run-all.mjs](../test/e2e/run-all.mjs) 会管理测试服、执行单元测试、stdio、原版、协议导航、适配、Compat 和 HeadlessMC 场景，结束时默认停止测试服，包括先前已由脚本启动的实例。异常中断后用 `node scripts/servers.mjs status` 核对状态。

真实客户端 Baritone、Compat 真实客户端和 Playground 测试单独运行。查看 `evidence/results/`、`evidence/logs/` 与 `evidence/screenshots/` 获取本次结果。报告可能含有本机路径、进程信息、玩家数据和聊天，默认不提交。
