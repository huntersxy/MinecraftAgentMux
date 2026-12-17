# evidence/ — 实测证据索引

最终一键验收命令（2026-12-17，本机 Windows + JDK 21 + Node 26.12.1）：

```powershell
node test/e2e/run-all.mjs
```

总体结果：**PASSED**（见 `results/e2e-summary.json`）。

| 文件 | 内容 |
|---|---|
| `results/e2e-summary.json` | 全套步骤汇总（单元测试、stdio、vanilla、adapted、**mcagent-compat**、headlessmc、停止服务器、清理）与每项检查计数 |
| `results/route-matrix.json` | 5 条实际路由决策：vanilla→mineflayer；NeoForge+azalea-bridge 签名→adapted:neoforge-bot-compat；显式 marker→adapted:azalea-bridge；**自研 mcagent-compat 服（SLP marker）→adapted:mcagent-compat**；未适配 NeoForge→headlessmc |
| `results/e2e-stdio-smoke.json` | stdio MCP（官方 SDK StdioClientTransport）11/11 检查：tools/list、probe、connect→mineflayer、state、observe、chat、disconnect + 服务器日志 |
| `results/e2e-vanilla.json` | vanilla 1.21.1（25570）37/37：自动选 mineflayer、无新 Java 进程（无客户端）、state/observe/chat/命令/move/look/switch_hotbar、不支持能力错误、缓存、断开清理 |
| `results/e2e-adapted.json` | 适配模式 44/44：A) 25572 签名检测→adapted:neoforge-bot-compat；B) 25573 marker-proxy 显式标记→adapted:azalea-bridge；两者进程表 java 数不变（无客户端）；C) 手动覆盖/缓存/强制错误模式失败诊断 |
| `results/e2e-mcagent-compat.json` | **自研 compat mod 场景 68/68**：25574（NeoForge 21.1.248 + rollinggate-required + mcagent-testmod + mcagent-compat）auto→adapted:mcagent-compat、无客户端 JVM、state/observe/chat、`/mcagent status|help|version|payloads|sessions|players|where|nearby` JSON、标准 `minecraft:generic_9x6` 90 槽窗口读取 + 点击动作（0/4/8/53）+ 展示槽只读 + 苹果背包变化、入站 `mcagent_test:hello` 忽略、testmod 周期 `mcagent_test:sync` 重复丢弃计数且日志去重、服务端无严重异常、move/look/switch_hotbar、断开清理、手动覆盖/缓存、未适配 25571 对照回退 headlessmc |
| `results/e2e-mcagent-compat-client.json` | **真实 NeoForge 客户端兼容 12/12**（单独脚本 `test/e2e/mcagent-compat-client.mjs`，不在 run-all 默认流程）：强制 `mode=headlessmc` 启动真实 NeoForge 1.21.1 客户端（`rollinggate-required + mcagent-testmod`）连 25574，成功进服/聊天/处理 `mcagent_test:sync`；服务端未把其记录为 vanilla compat 会话；断开后进程归零 |
| `results/e2e-headlessmc.json` | HeadlessMC 回退 43/43：25571 被协议 bot 拒绝→自动回退；真实客户端 JVM（gamePid）与 headlessmc-mcp 进程出现；state/GUI 树/click/set_text/press_key/chat/命令/renderedText/render/metrics/move/screenshot 错误/断开后进程归零 |
| `results/hmc-direct-test.json` | 直接调用 HeadlessMcBackend 的探索性集成记录（首次启动 36.9s、move 7.576 格、press_key e 打开 InventoryScreen、render 400 -t 捕获聊天等） |
| `results/cleanup.json` | 测试后端口 8767/25570–25574 全部关闭；`javaPids=[]`、`headlessmc=[]` |
| `logs/unit-tests.log` | 单元测试输出：probe 8/8、router 20/20、cache-compat 3/3（共 31/31，新增 mcagent-compat adapter 路由/手动覆盖测试） |
| `logs/e2e-*.log` | 各 e2e 场景控制台输出（由 run-all 捕获）；`e2e-mcagent-compat-client.log` 为真实客户端兼容测试输出 |
| `logs/mcp-server-*.log` | 各场景统一 MCP 服务器日志（会话、probe、连接、断开、关闭） |
| `logs/vanilla-server.log` / `neoforge-unpatched-server.log` / `neoforge-patched-server.log` / `neoforge-mcagent-server.log` | 本地四台测试服务器日志（含协议 bot 进出、NeoForge 拒绝原文、azalea-bridge coremod 日志、**自研 mcagent-compat 的 marker/必需通道放行/载荷丢弃与去重记录**） |
| `logs/neoforge-mcagent-client-server.log` / `logs/headlessmc-client-mcagent-compat-latest.log` | 真实客户端兼容测试（25574）的服务端日志与客户端 `latest.log`（含 testmod 加载/处理 `mcagent_test:sync`） |
| `logs/marker-proxy.log` | 测试代理注入 `[mc-agent:adapter=azalea-bridge]` 到 SLP 响应的记录 |
| `logs/headlessmc-mcp.log` / `headlessmc-launcher.log` / `headlessmc-client-latest.log` | HeadlessMC MCP stderr、HeadlessMC 启动器日志、真实客户端 `latest.log`（含 `[CHAT]` 与 `Stopping!`） |
| `screenshots/headlessmc-inventory-screen.json` | 真实客户端 `InventoryScreen` 的 GUI 元素树（47 个元素） |
| `screenshots/headlessmc-pause-screen.json` | 真实客户端 `PauseScreen` 的 GUI 元素树（含 Back to Game 按钮） |
| `screenshots/headlessmc-rendered-text.txt` / `headlessmc-observe.json` | `mc_observe`/`render` 抓取的真实字体渲染文本（HUD/聊天）与完整 observe 快照 |
| `screenshots/mcagent-compat-menu-screen.json` | `/mcagent menu` 在 Mineflayer 协议 bot 上打开的 `minecraft:generic_9x6` 标准容器窗口完整 `mc_screen` 输出（90 槽位，含 `customName`） |

说明：

- **没有 PNG 截图**：Mineflayer 协议 bot 没有渲染器；HeadlessMC 无头模式会打补丁禁用 LWJGL 渲染，HMC-Specifics 的 `screenshot` 命令明确返回 *"Screenshots are not available, because the game does not render (HeadlessMc's headless mode)"*。统一入口的 `mc_screenshot` 因此返回结构化 `UNSUPPORTED_BY_MODE`（带 mode/backend 和 HMC 原始说明），不伪造图片。画面证据改用 GUI 元素树（`mc_screen`）与真实渲染文本（`mc_observe.renderedText` / `mc_game_command render`）。
- 除 `e2e-mcagent-compat-client.json` 外，所有证据均由最终代码运行 `node test/e2e/run-all.mjs` 生成；`hmc-direct-test.json` 为同一代码路径的补充探索记录；真实客户端兼容测试因需额外启动一次 HeadlessMC 客户端，单独用 `test/e2e/mcagent-compat-client.mjs` 运行，报告与日志已一并保存。
- 本机受限沙箱中运行 `run-all` 需要放宽权限（`node --test`、stdio MCP、headlessmc-mcp 均通过管道 spawn 子进程）；普通 Windows 终端不需要。`test/e2e/lib.mjs` 的进程表在 `tasklist` 被拒时自动回退 PowerShell `Get-Process`。
- 复现：先 `node scripts/servers.mjs start all`（或让 run-all 自动启动），再运行 `node test/e2e/run-all.mjs`；自研 mod 构建见 `compat-mod/README.md` 与根 `README.md` 第 4.5 节。
