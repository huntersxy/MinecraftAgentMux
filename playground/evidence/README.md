# playground/evidence — 历史证据（改名前）

本目录中的 `results/bot-playground.json`、`logs/mcp-server-bot.log` 与 `screenshots/*` 由改名前（旧项目名 `mc-agent`、旧 compat mod `mcagent-compat` 0.2.0 之前）的游乐场脚本生成，保留旧文件名与旧内容作为历史证据。

当前命名为 **MinecraftAgentMux** / **MinecraftAgentMux-Compat** 0.2.1（mod id `minecraftagentmux_compat`、adapter id `minecraftagentmux-compat`、SLP 标记 `[minecraftagentmux:adapter=minecraftagentmux-compat]`、jar `minecraftagentmux-compat-0.2.1.jar`）。改名回归的最新证据见根目录 `evidence/`：

- `evidence/results/e2e-minecraftagentmux-compat.json`（69/69）
- `evidence/results/e2e-playground-registry.json`（71/71，隔离副本 25575）
- `evidence/results/live-25565-minecraftagentmux.json`（23/23，正式 playground 25565 短暂启动验证后已停止）
- `evidence/results/cleanup-minecraftagentmux-rename.json`（端口/进程清理与 jar 哈希）

注意：`playground/scripts/e2e-bot.mjs` 也是 0.2.0 之前行为的脚本（期望 auto 回退 `headlessmc`）；在 0.2.1 下正式 playground 服会路由 `adapted:minecraftagentmux-compat`。
