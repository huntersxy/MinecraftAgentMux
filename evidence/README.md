# evidence/ — 实测证据索引

最终一键验收命令（2026-12-17，本机 Windows + JDK 21 + Node 26.12.1）：

```powershell
node test/e2e/run-all.mjs
```

总体结果：**PASSED**（见 `results/e2e-summary.json`）。

v0.2.0 追加验收（2026-12-17，强制 registry data maps / 扩展枚举 / feature flag 兼容）：

```powershell
node --test --test-isolation=none test/unit/probe.test.mjs test/unit/router.test.mjs test/unit/cache-compat.test.mjs
node playground/scripts/registry-test-server.mjs start
$env:MC_AGENT_TEST_PORT='8791'; node test/e2e/playground-registry.mjs
node playground/scripts/registry-test-server.mjs stop
```

结果：**unit 34/34、vanilla 37/37、adapted 44/44、mcagent-compat 69/69、playground-registry 71/71**；0.2.0 副本测试后清理校验 `results/cleanup-registry-test.json`；正式 25565 服未停止/未改动。

Baritone 级导航（`mc_goto/mc_mine/mc_follow/mc_stop/mc_path`）自动 e2e 验证（2026-12-18 00:30–00:57 CST，本地独立端口，未触碰 25565/8767；机器空闲约 4.7 GB）：

```powershell
# 协议 bot 导航（独立 MCP 8795 + 独立缓存；脚本自动起停 vanilla 25570）
node test/e2e/nav.mjs
# 真实客户端 Baritone（独立 MCP 8796 + 独立 profile baritone-neoforge；脚本自动起停 vanilla 25570）
node scripts/fetch-baritone.mjs && node client-mods/baritone-bridge/build.mjs
node test/e2e/baritone-client.mjs
# 回归（独立 MCP 8790/8791/8792 + 独立缓存文件；测试服 25570–25574）
node scripts/servers.mjs start all
$env:MC_AGENT_TEST_PORT='8790'; $env:MC_AGENT_CACHE_FILE='run/state/server-cache-vanilla-regress.json'; node test/e2e/vanilla.mjs
$env:MC_AGENT_TEST_PORT='8791'; $env:MC_AGENT_CACHE_FILE='run/state/server-cache-adapted-regress.json'; node test/e2e/adapted.mjs
$env:MC_AGENT_TEST_PORT='8792'; $env:MC_AGENT_CACHE_FILE='run/state/server-cache-mcagent-compat-regress.json'; node test/e2e/mcagent-compat.mjs
node --test --test-isolation=none test/unit/probe.test.mjs test/unit/router.test.mjs test/unit/cache-compat.test.mjs test/unit/nav.test.mjs
node scripts/servers.mjs stop all
```

结果：**unit 52/52（probe 9 / router 22 / cache-compat 3 / nav 18）、e2e-nav 37/37、e2e-baritone-client 32/32、回归 vanilla 37/37、adapted 44/44、mcagent-compat 69/69**。全部报告见 `results/e2e-nav.json`、`results/e2e-baritone-client.json`、`results/nav-regression-summary.json`，控制台日志见 `logs/e2e-*.log`，真实客户端日志见 `logs/baritone-client-e2e-latest.log`。测试后清理：`servers.mjs stop all`，端口 25570–25574 与 8790–8796 全部关闭，无 Java/HeadlessMC 残留。

此前的手工探索记录保留在 `results/baritone-navigation-exploratory.json`（标注 `kind:"exploratory-manual"`），其数值与上面的自动报告一致；自动 e2e 额外暴露并修复了：helper 账号 `NavOp`/`BaritoneOp` 未加入 `servers/vanilla/ops.json`、Baritone 回执含 ANSI 颜色码导致 `[Baritone]` 匹配失败、失败导航任务未设 MCP `isError`、单次致命伤害被报成 `DANGER_LOW_HEALTH` 而非 `DEATH`、`/fill` 未加载区块失败、以及 `/clear` 查询/清除语义导致的测试夹具问题。

| 文件 | 内容 |
|---|---|
| `results/e2e-summary.json` | 全套步骤汇总（单元测试、stdio、vanilla、adapted、**mcagent-compat**、headlessmc、停止服务器、清理）与每项检查计数 |
| `results/route-matrix.json` | 5 条实际路由决策：vanilla→mineflayer；NeoForge+azalea-bridge 签名→adapted:neoforge-bot-compat；显式 marker→adapted:azalea-bridge；**自研 mcagent-compat 服（SLP marker）→adapted:mcagent-compat**；未适配 NeoForge→headlessmc |
| `results/e2e-stdio-smoke.json` | stdio MCP（官方 SDK StdioClientTransport）11/11 检查：tools/list、probe、connect→mineflayer、state、observe、chat、disconnect + 服务器日志 |
| `results/e2e-vanilla.json` | vanilla 1.21.1（25570，0.2.0 回归）37/37：自动选 mineflayer、无新 Java 进程（无客户端）、state/observe/chat/命令/move/look/switch_hotbar、不支持能力错误、缓存、断开清理 |
| `results/e2e-adapted.json` | 适配模式（0.2.0 回归）44/44：A) 25572 签名检测→adapted:neoforge-bot-compat；B) 25573 marker-proxy 显式标记→adapted:azalea-bridge；两者进程表 java 数不变（无客户端）；C) 手动覆盖/缓存/强制错误模式失败诊断 |
| `results/e2e-mcagent-compat.json` | **自研 compat mod 场景 0.2.0 回归 69/69**：25574（NeoForge 21.1.248 + rollinggate-required + mcagent-testmod + mcagent-compat-0.2.0）auto→adapted:mcagent-compat、无客户端 JVM、state/observe/chat、`/mcagent status|help|version|payloads|datamaps|sessions|players|where|nearby` JSON（紧凑且 <4096 字符）、标准 `minecraft:generic_9x6` 90 槽窗口读取 + 点击动作（0/4/8/53）+ 展示槽只读 + 苹果背包变化、入站 `mcagent_test:hello` 忽略、testmod 周期 `mcagent_test:sync` 重复丢弃计数且日志去重、`recipeBypass.skippedPackets=1`、服务端无严重异常、move/look/switch_hotbar、断开清理、手动覆盖/缓存、未适配 25571 对照回退 headlessmc |
| `results/e2e-playground-registry.json` | **19 模组 playground 副本服 71/71（0.2.0 新增）**：127.0.0.1:25575（NeoForge 21.1.268，5 个 Mekanism mandatory data map + 6 个扩展 clientbound 枚举）auto→adapted:mcagent-compat、probe joined@spawn 877ms、无客户端 JVM、`launchesGameClient=false`、`/mcagent status|payloads|datamaps` 可解析、菜单槽 45–47 计数、move/look/dig/place/switch_hotbar/chat/observe、~8s 稳定、5 个 data map 与 6 个枚举跳过日志按 id 去重、无严重异常、正式 25565 服未受影响 |
| `results/e2e-mcagent-compat-client.json` | **真实 NeoForge 客户端兼容 12/12**（0.1.0 既有证据；单独脚本 `test/e2e/mcagent-compat-client.mjs`，不在 run-all 默认流程）：强制 `mode=headlessmc` 启动真实 NeoForge 1.21.1 客户端（`rollinggate-required + mcagent-testmod`）连 25574，成功进服/聊天/处理 `mcagent_test:sync`；服务端未把其记录为 vanilla compat 会话；断开后进程归零 |
| `results/e2e-headlessmc.json` | HeadlessMC 回退 43/43：25571 被协议 bot 拒绝→自动回退；真实客户端 JVM（gamePid）与 headlessmc-mcp 进程出现；state/GUI 树/click/set_text/press_key/chat/命令/renderedText/render/metrics/move/screenshot 错误/断开后进程归零 |
| `results/hmc-direct-test.json` | 直接调用 HeadlessMcBackend 的探索性集成记录（首次启动 36.9s、move 7.576 格、press_key e 打开 InventoryScreen、render 400 -t 捕获聊天等） |
| `results/cleanup.json` | 既有 0.1.0 全套测试后端口 8767/25570–25574 全部关闭；`javaPids=[]`、`headlessmc=[]` |
| `results/cleanup-registry-test.json` | 0.2.0 副本测试后清理校验：25570–25575/25595 与临时 MCP 8791–8794 closed、无 headlessmc、正式服 25565/pid 23320 存活、正式服 mods 仍只有 0.1.0 jar |
| `results/baritone-navigation-exploratory.json` | **手写**的 Baritone 导航探索汇总（`kind:"exploratory-manual"`，**不是**自动报告；现已由 `e2e-nav.json`/`e2e-baritone-client.json` 取代，`supersededBy` 字段指向它们）：协议 bot 与真实客户端两侧的场景、数值、回执与失败原因，逐条指向下面的原始日志；保留 `notVerifiedAtArchiveTime`/`stillNotVerified` 说明历史与剩余未验证项 |
| `results/e2e-nav.json` | **协议 bot 导航自动 e2e 37/37**（`test/e2e/nav.mjs`，独立 MCP 8795）：tools/list 26 工具、mineflayer 能力、跨地形 goto (192,0) 存活且 >100 格、石墙挖穿、6 格高台自动垫脚、基岩盒 `NO_PATH`（isError + reason）、`mc_path` 实时路径 + `mc_stop` 取消（漂移 <1 格、pathfinder 停）、`/damage 15` → `DANGER_LOW_HEALTH` 未死亡、按类型(mined 4/collected ≥3)/区域(3 石头→3 圆石)/单坐标挖并收集、跟随移动玩家并停、未知参数 `INVALID_ARGS`、断开无新 JVM |
| `results/e2e-baritone-client.json` | **真实客户端 Baritone 自动 e2e 32/32**（`test/e2e/baritone-client.mjs`，独立 MCP 8796 + profile `baritone-neoforge`）：Baritone 1.11.3 加载/能力、`#goto 88 74 -49` 完成+`Going to:` 回执+位移 >10 格存活、`#mine 3 oak_planks` 完成（`Mining [...]`/`Have 3 valid items`，清空前后 `/clear` 计数 0→3）、`#follow player FollowTarget` + `#proc` 进程活跃 + 跟踪目标到 <8 格、`#stop` 回执+漂移 <1 格、`headlessmc` 参数错误指引、客户端日志回执与 bridge 加载、断开清理 |
| `results/nav-regression-summary.json` | 本次验证汇总：unit 52/52 拆分、e2e 五项计数、隔离端口/缓存、复跑暴露并修复的问题清单、清理校验（25570–25574/8790–8796 closed、0 Java/HeadlessMC）、未验证项 |
| `logs/unit-tests.log` | 单元测试输出（0.2.0）：probe 9/9、router 22/22、cache-compat 3/3（共 34/34，新增 data map 拒绝分类/回退、mcagent-compat modded recipe bypass 预匹配、1.21.1 recipe 帧丢弃测试） |
| `logs/e2e-*.log` | 各 e2e 场景控制台输出（由 run-all 捕获）；`e2e-mcagent-compat-client.log` 为真实客户端兼容测试输出 |
| `logs/mcp-server-*.log` | 各场景统一 MCP 服务器日志（会话、probe、连接、断开、关闭） |
| `logs/vanilla-server.log` / `neoforge-unpatched-server.log` / `neoforge-patched-server.log` / `neoforge-mcagent-server.log` | 本地四台测试服务器日志（含协议 bot 进出、NeoForge 拒绝原文、azalea-bridge coremod 日志、**自研 mcagent-compat 0.2.0 的 marker/必需通道放行/data map·枚举跳过/载荷丢弃与去重记录**） |
| `logs/playground-registry-test-server.log` | 19 模组 playground 副本服（25575，NeoForge 21.1.268 + mcagent-compat 0.2.0）完整日志：`registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0`、5 个 mandatory data map + 6 个扩展枚举跳过日志各仅 1 次、RegBot 进服/动作/离开、无严重异常 |
| `logs/mcp-server-playground-registry.log` | 副本测试独立 MCP 服务器（8791）日志：probe→adapted:mcagent-compat、connect、disconnect、二次 probe |
| `logs/neoforge-mcagent-client-server.log` / `logs/headlessmc-client-mcagent-compat-latest.log` | 真实客户端兼容测试（25574）的服务端日志与客户端 `latest.log`（含 testmod 加载/处理 `mcagent_test:sync`） |
| `logs/marker-proxy.log` | 测试代理注入 `[mc-agent:adapter=azalea-bridge]` 到 SLP 响应的记录 |
| `logs/headlessmc-mcp.log` / `headlessmc-launcher.log` / `headlessmc-client-latest.log` | HeadlessMC MCP stderr、HeadlessMC 启动器日志、真实客户端 `latest.log`（含 `[CHAT]` 与 `Stopping!`） |
| `logs/baritone-real-client-probe.log` | 真实客户端首次加载 Baritone 的探测记录：`Mod List: Baritone 1.11.3 (baritoe)`、`Successfully loaded Mixin Connector [baritone.launch.BaritoneMixinConnector]`、`#version` → `You are running Baritone v1.11.3`、`#help` 命令清单、`render` 抓取的 `[Baritone]` 文本 |
| `logs/e2e-nav.log` / `logs/e2e-baritone-client.log` / `logs/e2e-vanilla.log` / `logs/e2e-adapted.log` / `logs/e2e-mcagent-compat.log` | 本次自动 e2e 的控制台输出（37/37、32/32、37/37、44/44、69/69）；`logs/unit-tests-nav-session.log` 为 52/52 单测输出 |
| `logs/baritone-client-e2e-latest.log` | 32/32 真实客户端 Baritone e2e 的客户端 `latest.log`（含 ANSI 颜色的 `[CHAT] [Baritone]` 原文：`Going to: GoalBlock`、`Mining [...]`、`Have 3 valid items`、`Following these entities`、`ok canceled`、`No process in control`、warm-up READY） |
| `logs/mcp-server-nav.log` / `logs/mcp-server-baritone.log` | 独立 MCP 服务器（8795/8796）日志；回归用 `mcp-server-vanilla/adapted/mcagent-compat.log` 已刷新（8790–8792） |
| `logs/baritone-client-goto-170-38.log` | 真实客户端 `latest.log`（该次运行）：`[CHAT] [Baritone] > goto 170 -38` / `Going to: GoalXZ{x=170,z=-38}` 及整段寻路 |
| `logs/baritone-client-mine-blacklist-attempt.log` | 加桥后第一次 `#mine 3 oak_planks`（目标在未加载区块）：`Mining [BlockOptionalMeta…]` + `Unable to find any path … blacklisting`（记录 Baritone 的 blacklist 行为，非死锁） |
| `logs/baritone-client-latest.log` | 真实客户端 `#mine`/`#follow`/`#stop` 那次运行的 `latest.log`：`warm-up READY`、`Mining [BlockOptionalMeta…]`、`Have 3 valid items`、`Following these entities: RemotePlayer['FollowTarget'…]`、`ok canceled`、`No process in control` |
| `logs/baritone-real-client-goto-backend.log` / `baritone-real-client-mine-backend.log` / `baritone-real-client-mine-follow-backend.log` | mc-agent 后端日志（launch/`Baritone detection`/`respawn`/各次 `get_state` 结果），与上面客户端日志互补 |
| `logs/protocol-bot-goto-192-0.log` | 协议 bot 长距离 goto 的后端日志（连接 25570、61 s 后断开） |
| `screenshots/headlessmc-inventory-screen.json` | 真实客户端 `InventoryScreen` 的 GUI 元素树（47 个元素） |
| `screenshots/headlessmc-pause-screen.json` | 真实客户端 `PauseScreen` 的 GUI 元素树（含 Back to Game 按钮） |
| `screenshots/headlessmc-rendered-text.txt` / `headlessmc-observe.json` | `mc_observe`/`render` 抓取的真实字体渲染文本（HUD/聊天）与完整 observe 快照 |
| `screenshots/mcagent-compat-menu-screen.json` | `/mcagent menu` 在 Mineflayer 协议 bot 上（25574）打开的 `minecraft:generic_9x6` 标准容器窗口完整 `mc_screen` 输出（90 槽位，含 `customName`） |
| `screenshots/playground-registry-menu-screen.json` | 25575 副本 `/mcagent menu` 的完整 90 槽 `mc_screen` 输出（含槽 45–47 data_map/enum/feature_flag 计数） |

说明：

- **没有 PNG 截图**：Mineflayer 协议 bot 没有渲染器；HeadlessMC 无头模式会打补丁禁用 LWJGL 渲染，HMC-Specifics 的 `screenshot` 命令明确返回 *"Screenshots are not available, because the game does not render (HeadlessMc's headless mode)"*。统一入口的 `mc_screenshot` 因此返回结构化 `UNSUPPORTED_BY_MODE`（带 mode/backend 和 HMC 原始说明），不伪造图片。画面证据改用 GUI 元素树（`mc_screen`）与真实渲染文本（`mc_observe.renderedText` / `mc_game_command render`）。
- 0.1.0 全套证据由 `node test/e2e/run-all.mjs` 生成（`e2e-stdio-smoke.json`、`e2e-vanilla.json`、`e2e-adapted.json`、`e2e-mcagent-compat.json`、`e2e-headlessmc.json` 中部分在 0.2.0 回归时被重新运行覆盖为最新结果，报告内含 0.2.0 检查项）；`e2e-playground-registry.json` 由 `test/e2e/playground-registry.mjs` 针对隔离副本服（25575）单独运行生成；`e2e-mcagent-compat-client.json`（真实客户端 12/12）与 `e2e-headlessmc.json`（43/43）为 0.1.0 既有证据，0.2.0 未重跑这两个耗内存场景。
- 本机受限沙箱中运行 `run-all` 需要放宽权限（`node --test`、stdio MCP、headlessmc-mcp 均通过管道 spawn 子进程）；普通 Windows 终端不需要。`test/e2e/lib.mjs` 的进程表在 `tasklist` 被拒时自动回退 PowerShell `Get-Process`。
- 复现：先 `node scripts/servers.mjs start all`（或让 run-all 自动启动），再运行 `node test/e2e/run-all.mjs`；自研 mod 构建见 `compat-mod/README.md` 与根 `README.md` 第 4.5 节。
- **注意**：`.gitignore` 里有 `*.log`，所以 `evidence/logs/*.log`（含本次新增的 `baritone-*.log`、`protocol-bot-*.log`）默认**不会进 git**；`evidence/results/*.json` 不受影响。若要把这些原始日志随仓库提交，需要 `git add -f evidence/logs/baritone-*.log evidence/logs/protocol-bot-*.log`。`cache/baritone/`、`client-mods/baritone-bridge/build/` 同样被忽略，换机器用 `node scripts/fetch-baritone.mjs` + `node client-mods/baritone-bridge/build.mjs` 重新生成。
