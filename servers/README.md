# 本地测试服与端到端测试（E2E）

[返回首页](../README.md) · [开发指南](../CONTRIBUTING.md) · [多模组 Playground](../playground/README.md)

日常开发只需在仓库根目录运行 `npm test`（纯无服单元测试），无需搭建本页环境。以下命令面向 **Windows PowerShell**（仓库根目录执行）。所有测试模板默认离线模式并仅绑定 `127.0.0.1`，测试过程会改地形、发消息、改规则并启停进程，请使用独立测试存档。

---

## 1. 最小场景：原版 1.21.1

1. 准备 JDK 21，自行获取 Minecraft Java 版 1.21.1 服务端保存为 `servers/vanilla/server.jar`。
2. 首次启动前阅读并同意 EULA，在 `servers/vanilla/eula.txt` 写入 `eula=true`。
3. 复制模板并运行原版端到端测试（确保端口 `25570` 与 `8767` 空闲）：

```powershell
Copy-Item servers/templates/server-vanilla.properties servers/vanilla/server.properties
node scripts/servers.mjs start vanilla
node scripts/servers.mjs status
node test/e2e/stdio-smoke.mjs
node test/e2e/vanilla.mjs
node scripts/servers.mjs stop vanilla
```

日志位于 `run/logs/vanilla-server.log`。启动服务（`npm start`）后可通过 MCP `mc_connect` 或 HTTP `POST /api/session/connect` 连接 `127.0.0.1:25570`（`mode: "mineflayer"`）。

---

## 2. 导航端到端测试

先在专用离线原版服交互控制台授予权限（`op NavOp`，测真实客户端另需 `op BaritoneOp`）后 `stop` 保存，再运行：

| 命令 | MCP 端口 | 前置条件 |
| --- | --- | --- |
| `npm run test:e2e:nav` | 8795 | 原版 25570、`NavOp` 权限 |
| `npm run test:e2e:baritone` | 8796 | 原版 25570、`BaritoneOp` 权限、[HeadlessMC 与客户端桥](../docs/headlessmc.md) |

---

## 3. NeoForge 21.1.248 多场景回归

使用 NeoForge **21.1.248** 安装器分别在以下三个目录安装服务端（`java -jar <installer> --installServer`），复制 [templates/server-neoforge.properties](templates/server-neoforge.properties) 替换 `__PORT__` 与 `__MOTD__` 并配置 `eula.txt`：

| 脚本名 | 端口 | 目录（相对 `servers/`） | `mods/` 与预期路由 |
| --- | --- | --- | --- |
| `neoforge-unpatched` | 25571 | `neoforge-1.21.1/` | 必需通道测试模组，拒绝协议登录并回退 `headlessmc` |
| `neoforge-patched` | 25572 | `neoforge-1.21.1-patched/` | 同上 + `azalea-bridge-2.5.0.jar`，按签名适配 |
| `marker-proxy` | 25573 | 无（转发至 25572） | 由 [marker-proxy.mjs](../test/e2e/marker-proxy.mjs) 附加 `azalea-bridge` 标记 |
| `neoforge-mcagent` | 25574 | `neoforge-1.21.1-mcagent/` | 必需通道模组 + `minecraftagentmux-compat-0.3.0.jar` + `mcagent-testmod-0.1.0.jar`，路由至 `adapted:minecraftagentmux-compat` |

> **外部依赖说明**：历史回归使用的 `rollinggate-required.jar` 与第三方 `azalea-bridge` 包未随仓库分发；缺少这些文件时可优先运行原版测试或使用 [多模组 Playground](../playground/README.md)。

常用服务管理命令与对应脚本：

```powershell
node scripts/servers.mjs start <名称>
node scripts/servers.mjs logs <名称> 50
node scripts/servers.mjs stop <名称>
```

| 端到端脚本（`test/e2e/`） | 需提前启动的服务 |
| --- | --- |
| `adapted.mjs` | `25572`、`25573` 及对照组 `25571` |
| `mcagent-compat.mjs` | `25574` 及对照组 `25571` |
| `headlessmc.mjs` | `25571` + 真实客户端 |
| `mcagent-compat-client.mjs` | `25574` + 真实客户端 |

---

## 4. 全套回归（`npm run test:e2e`）

准备好端口 `25570–25574`、`8767`、`8795`、`NavOp`、所需模组与 HeadlessMC 后执行 `npm run test:e2e`（入口为 [test/e2e/run-all.mjs](../test/e2e/run-all.mjs)）。运行结果与日志写入被忽略的 `evidence/` 目录，切勿提交。
