# MinecraftAgentMux — 统一 Minecraft Agent（一个入口，三种身体，进服智能路由 + 自研 NeoForge 兼容 mod）

一个统一的 **MCP 服务器 + CLI**（项目 **MinecraftAgentMux**，npm 包 `minecraft-agent-mux`，MCP 服务器自报 name `minecraft-agent-mux`）：把「Mineflayer 协议 bot」「服务端适配后的协议 bot」「HeadlessMC 启动的真实无头客户端」合并到同一个入口，按目标服务器 `host:port` **自动探测并选择模式**；对外暴露统一的 `mc_*` MCP 工具（connect/status/disconnect、observe/state、screen/screenshot、chat、move/look/interact、GUI 控制等），能力随后端而异，不支持的能力返回清晰的结构化错误（`UNSUPPORTED_BY_MODE` + `mode`/`backend`/`capabilities`）。本项目还包含一个**自研的 NeoForge 1.21.1 服务端 compat mod**（`compat-mod/`，显示名 `MinecraftAgentMux-Compat`，mod id `minecraftagentmux_compat`，适配器 id `minecraftagentmux-compat`）：让未装 NeoForge 的标准协议 bot（Mineflayer/Azalea 等）直连 NeoForge 模组服，包括对 OTHER 连接跳过强制 registry data maps / 扩展 clientbound 枚举 / 自定义 feature flags（真实 NeoForge 客户端保持原逻辑），并提供 SLP 显式标记、标准容器菜单、`/mcagent` 结构化 JSON 命令与载荷/数据表跳过可观测性（详见第 4 节）。

- 工作目录：`D:\CODE\mc-agent`（全部产物都在此目录内，含 `compat-mod/` 的 Gradle 工程、项目内 `.gradle-home`、本地测试服与 evidence；未改动 `D:\CODE\mc-headless-mcp`、`D:\Game\Minecraft\.minecraft` 或其他项目/存档）
- 运行时：Node.js v26.12.1、JDK 21（Temurin 21.0.12）已实测；Gradle 8.10.2 + ModDevGradle 2.0.150 在项目内 `.gradle-home` 构建 mod；HeadlessMC 通过官方 `headlessmc-mcp 0.1.0` Windows 原生 exe 接入（已按发布页 `SHA256SUMS.txt` 校验）
- **改名回归（2026-12-17，MinecraftAgentMux-Compat 0.2.1）**：**unit 54/54**（probe 9 / router 23 / cache-compat 4 / nav 18，含新/旧 marker 与旧 adapter id 别名测试）、`test/e2e/mcagent-compat.mjs` **69/69**（`evidence/results/e2e-minecraftagentmux-compat.json`）、`test/e2e/playground-registry.mjs` **71/71**（隔离副本服 25575/RCON 25595，`evidence/results/e2e-playground-registry.json`）、正式 playground 25565 短暂启动验证 **23/23**（`test/e2e/live-25565-verify.mjs`、`evidence/results/live-25565-minecraftagentmux.json`：auto→`adapted:minecraftagentmux-compat`、协议 bot 进服、`/mcagent status` `mod=minecraftagentmux_compat, version=0.2.1`、新 marker）。验证后 25565 已停止并清理：`evidence/results/cleanup-minecraftagentmux-rename.json`（端口全部 closed、无 Java/HeadlessMC 进程、6 处新 jar 副本 SHA256 一致）。
- 历史实测（改名前 0.2.0 构建，旧名 mcagent-compat；历史报告/日志文件保留旧文件名）：**单元测试 34/34、stdout/stdio 11/11（既有）、vanilla 37/37、adapted 44/44、minecraftagentmux-compat 69/69、playground 注册表副本服（19 mods）71/71、headlessmc 43/43（既有，未重跑）**；真实 NeoForge 客户端连 minecraftagentmux-compat 服 12/12 为 0.1.0 既有证据（0.2.0/0.2.1 保持相同 `ConnectionType.OTHER` 守卫）；副本测试结束后端口 `25570–25575/25595` 与临时 MCP 端口全部释放，无残留 Java/HeadlessMC 进程（`evidence/results/cleanup-registry-test.json`、`evidence/results/e2e-playground-registry.json`）。
- **Baritone 级导航（见第 5.5 节，自动 e2e 已全绿）**：协议 bot 侧自研 `MineflayerNavigator`（mineflayer-pathfinder + 挖穿/垫脚/卡住恢复/危险中止）实现 `mc_goto/mc_mine/mc_follow/mc_stop/mc_path`；真实客户端侧用**官方 Baritone 1.11.3 NeoForge jar** + 自研 warm-up 桥 mod（规避 1.11.x `#mine` 客户端线程死锁）。历史自动验证结果（2026-12-18，独立端口/缓存/profile，未触碰 25565/8767；当时 unit 52/52）：**`test/e2e/nav.mjs` 37/37、`test/e2e/baritone-client.mjs` 32/32、回归 vanilla 37/37、adapted 44/44、minecraftagentmux-compat 69/69**（`evidence/results/e2e-nav.json`、`e2e-baritone-client.json`、`nav-regression-summary.json`）；改名回归 unit 54/54 覆盖 nav 18/18。
- **命名与兼容别名（2026-12-17 统一改名为 MinecraftAgentMux）**：
  - 项目/包/CLI：README 标题与说明用 **MinecraftAgentMux**；`package.json name = minecraft-agent-mux`；`bin` 主名 `minecraft-agent-mux`，保留旧 `mc-agent` 别名；CLI help 与 MCP 服务器自报 name 均为 `minecraft-agent-mux`。
  - 配套 mod：显示名 **MinecraftAgentMux-Compat**；mod id `minecraftagentmux_compat`；adapter id `minecraftagentmux-compat`；version `0.2.1`；jar `minecraftagentmux-compat-0.2.1.jar`；配置 `config/minecraftagentmux_compat-common.toml`；mixins 配置 `minecraftagentmux_compat.mixins.json`；SLP 标记 `[minecraftagentmux:adapter=minecraftagentmux-compat]`；服务端日志前缀 `[minecraftagentmux-compat]`；菜单标题 `MinecraftAgentMux-Compat`。
  - 明确保留的兼容别名/技术标识（不改，避免破坏既有功能与测试）：`/mcagent` 命令前缀与 `[mcagent:json] ` 聊天 JSON 前缀；`MC_AGENT_*` 环境变量；Java 包 `dev.mcagent.*` 与类名 `McAgentCompatMod`/`McAgent`；MinecraftAgentMux 的 SLP 分类器仍识别旧 `[mc-agent:adapter=<id>]` marker 与旧 adapter id `mcagent-compat`（映射到 `minecraftagentmux-compat`，见 `src/core/probe.js` / `src/core/adapters.js`）；测试专用模组 `mcagent_testmod` 及其载荷 `mcagent_test:sync`/`mcagent_test:hello`；客户端 Baritone bridge 的 mod id `mcagent_baritone_bridge`、jar 名与显示名/日志前缀 `mc-agent Baritone bridge`（未在本次 compat-mod 改名范围内重建，Baritone 检测保持兼容）；HeadlessMC profile `mc-agent-neoforge`；目录 `D:\CODE\mc-agent`、`servers/neoforge-1.21.1-mcagent` 与运行日志 `run/logs/neoforge-mcagent-server.log`；旧 jar 文件名 `mcagent-compat-0.1.0.jar`/`mcagent-compat-0.2.0.jar` 仅作为历史/迁移移除说明出现。
  - 旧证据保留：`evidence/results`、`evidence/logs`、`evidence/screenshots` 与 `playground/evidence` 中改名前生成的历史文件保留旧名称与旧内容（`mc-agent`/`mcagent-compat`/0.2.0）；本次改名回归生成的新文件使用新名称（如 `e2e-minecraftagentmux-compat.json`、`live-25565-minecraftagentmux.json`、`cleanup-minecraftagentmux-rename.json`）。

---

## 1. 架构

```
                    ┌──────────────────────────────────────────────────────────────┐
 MCP 客户端           │                      MinecraftAgentMux (Node)                         │
 (Claude/Cursor/     │                                                             │
  SDK/CLI)           │  src/mcp/server.js   Streamable HTTP :8767/mcp + stdio      │
   │  HTTP /mcp      │  src/mcp/tools.js    26 个统一 mc_* 工具                     │
   └────────────────▶│  src/core/agent.js   单活动会话 + 适配器注册表 + 路由缓存      │
                     │  src/core/router.js  模式决策（auto / 手动覆盖）              │
                     │  src/core/probe.js   Server List Ping + 真实协议登录探测      │
                     │  src/core/adapters.js 服务端适配器注册/检测                   │
                     └───────────────┬──────────────────────────────┬──────────────┘
                                     │                              │
                     mode=mineflayer / adapted:<id>          mode=headlessmc
                                     ▼                              ▼
                     ┌────────────────────────────┐   ┌──────────────────────────────────┐
                     │ MineflayerBackend (进程内)  │   │ HeadlessMcBackend (MCP client)   │
                     │ mineflayer 4.39.1 +        │   │  spawn headlessmc-mcp (exe)      │
                     │ minecraft-protocol 1.68.0  │   │   └─ launch_client neoforge      │
                     │ 纯 TCP 协议 bot，无客户端   │   │      --headless --offline 1.21.1 │
                     │ 可选适配钩子（如 1.20.6     │   │   └─ 真实客户端 JVM（LWJGL 打补丁 │
                     │ declare_recipes 丢弃）      │   │      不渲染）                    │
                     │ + MineflayerNavigator      │   │   └─ mods: hmc-specifics +       │
                     │   (pathfinder/挖穿/垫脚)    │   │      hmc-mcp-bridge (+clientMods)│
                     └─────────────┬──────────────┘   │      + baritone +                │
                                   │                  │        baritone-bridge           │
                                   │                  │   └─ HeadlessBaritoneDriver      │
                                   │                  │      (#goto/#mine/#follow/#stop) │
                                   ▼                  │   └─ hmc-mcp-bridge HTTP 127.0.0.1│
                         Minecraft 服务器 ◀───────────│      ◀── get_state/get_screen/…  │
                         (vanilla/Paper/Youer/        └──────────────────────────────────┘
                          NeoForge/Forge/Fabric)
```

设计要点：

- **统一入口**：HTTP MCP（`http://127.0.0.1:8767/mcp`）、stdio MCP（`node src/index.js mcp --stdio`）和 CLI（`node src/index.js …`）共用同一个 `McAgent` 核心与同一份 `config/servers.json` 配置。
- **协议 bot 不碰游戏客户端**：`mineflayer` / `adapted:<id>` 由 `McAgent` Node 进程内的 `MineflayerBackend` 直接 TCP 连接，不启动任何 JVM/窗口；`mc_connect` 结果中 `processModel.launchesGameClient=false`，并有 OS 进程表证据。
- **自研服务端 compat mod**：`compat-mod/`（`minecraftagentmux_compat` 0.2.1）装在 NeoForge 21.1.x 服务端 `mods/` 中，只对未走 NeoForge 握手的协议连接精确放行必需 payload 协商、按配置跳过强制 registry data maps / 扩展 clientbound 枚举 / 自定义 feature flags 并记录、丢弃/记录未协商模组 payload，并通过 SLP 标记 + `/mcagent` JSON 命令（含 `/mcagent datamaps`）+ 标准 9x6 箱子菜单把服务端能力暴露给 AI；`MinecraftAgentMux` 内置 `minecraftagentmux-compat` 适配器识别 SLP marker 并路由到 `adapted:minecraftagentmux-compat`（仍为纯协议 bot，不启客户端），并对模组服 1.21.1/1.20.6 丢弃 Mineflayer 无法解析的 `declare_recipes` 帧。真实 NeoForge 客户端保持原逻辑。
- **HeadlessMC 真实无头客户端**：`HeadlessMcBackend` 是官方 `headlessmc-mcp` 的 stdio MCP 客户端；由 `launch_client` 安装/启动真实 NeoForge 1.21.1 客户端（`--headless --offline`），`hmc-mcp-bridge + HMC-Specifics` 提供 `get_state/get_screen/click/set_text/press_key/chat/connect/wait_for/game_command/instance_log/stop_instance`，统一入口再把它们映射为 `mc_*` 工具。
- **项目内隔离**：HeadlessMC 通过 `XDG_*`、`APPDATA`、`LOCALAPPDATA`、`TMP/TEMP`、`HMC_FILES_MC` 和项目内 `config.properties`（`hmc.files.mc`、`hmc.java.versions`、`hmc.java.download=false`）把所有数据（数据目录、配置、缓存、`.minecraft`、日志）固定到 `D:\CODE\mc-agent\.hmc-home`；不会读写用户的 `%APPDATA%\.minecraft`。

---

## 2. 调研结论（决定架构的事实）

| 参考项目 / 组件 | 调研结论 | 本项目用法 |
|---|---|---|
| `PrismarineJS/mineflayer` 4.39.1 + `minecraft-protocol` 1.68.0 + `minecraft-data` 3.120.0 | npm 可装；支持 1.20.6/1.21.1 等；无渲染器、无客户端 GUI | vanilla/Paper/Youer 与适配模式的协议 bot 后端 |
| 千灯纪 `jcs130/minecraft-ai-friend` | Youer 1.21.1 混合端 + Mineflayer；`paper/docs/MINEFLAYER_CLIENT_COMPAT.md` 指出 Paper 1.20.6 的 `declare_recipes`(0x77) 会触发解析错误，需要客户端侧丢弃该包；其 AgentFriend 思路是把服务端能力通过**标准协议/容器/命令菜单**暴露给 Agent | 注册 `adapted:youer`（混合端）与 `adapted:paper-recipe-compat`（移植该 recipe 绕过，`src/core/mineflayer-compat.js`）；本项目的 `minecraftagentmux-compat` 借鉴「标准容器开窗 + 结构化命令菜单」思路，自研 `/mcagent` JSON 命令与 `minecraft:generic_9x6` 标准箱子菜单；未引入 RPG 逻辑；未连接千灯纪真实服务器 |
| `azalea-lab`（TargetedEntropy） | Rust/Azalea + Docker + NeoForge 三补丁；新版用单个 JS coremod `azalea-bridge-2.5.0.jar`（无需改 NeoForge jar）。反编译对照其原理：全局把协商失败改成成功、删除 3 个配置任务、把 `NetworkRegistry` 里的 `disconnect()` 调用和所有 `ATHROW` 粗暴中和；本机无 Rust/Docker，未构建 Azalea bot | 将 `azalea-bridge-2.5.0.jar` 作为对照服务端 coremod 留在 25572；**自研 compat mod 不照搬**其全局改写，改为只针对未走 NeoForge 握手的连接做精确处理（见第 4 节）；Rust/Azalea bot 本身未实测 |
| `dev-kai0602/neoforge-bot-compat` | GPL-3.0 项目，仅学习其「NeoForge 服务端兼容层 + 协议 bot」的行为设计，未下载/未复制任何代码（避免版权问题） | 概念参考；本项目的 `compat-mod/` 为从零自研的 MIT 实现 |
| `minecraftagentmux_compat`（本项目自研，0.2.1） | NeoForge 21.1.x 服务端自身已为 `ConnectionType.OTHER`（非 NeoForge 客户端）保留 vanilla 路径：`NetworkRegistry.initializeOtherConnection` 用空客户端通道协商，仅因模组注册了**必需 payload** 而失败；配置任务 `RegistryDataMapNegotiation/CheckExtensibleEnums/CheckFeatureFlags` 只在服务端存在强制 data map / 扩展 clientbound 枚举 / 自定义 feature flag 时拒绝 OTHER 客户端；`ServerCommonPacketListenerImpl.send` 中 `NetworkRegistry.checkPacket` 对无通道 clientbound payload 抛异常；Mineflayer 静态协议 schema 无法解码模组服的 `declare_recipes` 帧 | `compat-mod/`：Mixin 精确拦截 `initializeOtherConnection` 协商结果、`handleConfigurationFinished` 的二次协商、三个配置任务的 OTHER 拒绝分支（记录跳过并继续）、`send` 中未协商 clientbound payload（丢弃并记录）、`handleModdedPayload` 入站模组 payload（忽略并记录）；MOTD 追加 SLP 标记；提供 `/mcagent` JSON 命令（含 datamaps）、标准 9x6 箱子菜单、配置与可观测统计；`MinecraftAgentMux` 对模组服 1.21.1/1.20.6 在 probe/connect 丢弃 `declare_recipes`（0x77）；正常 NeoForge 客户端行为不变 |
| HeadlessMC `headlesshq/headlessmc` 3.0.0-RC9 + `headlessmc-mcp` 0.1.0 | Windows 原生 exe（98 MB）可用；`launch_client` 支持 `version/loader/profile/headless/offline/server/jvmArgs`；支持 `get_state/get_screen/click/set_text/press_key/chat/connect/wait_for/game_command/instance_log/stop_instance` | `headlessmc` 后端的官方控制桥；本机实测可无头启动 NeoForge 1.21.1 真实客户端并进服 |
| 本机环境 | JDK 21（`C:\Program Files\Eclipse Adoptium\jdk-21.0.12.8-hotspot`）、Node 26.12.1、NVIDIA GPU、Windows；无 Rust/Docker | HeadlessMC 无头模式不依赖 GPU；NeoForge 服务器/客户端均用 JDK 21 |
| HeadlessMC 在本机的坑（已解决） | ① 默认使用 `%APPDATA%\.minecraft` → 用 `hmc.files.mc`/`APPDATA` 改到项目内；② 自动通过 foojay API 下载 Java 21 时解析响应失败 → 写 `hmc.java.versions=<JDK21>` + `hmc.java.download=false` 复用系统 JDK 21；③ 首次下载 3890 个资源很慢 → 把本机已有的 `assets/objects` 复制到项目 `.hmc-home/mc/assets`（只读复制，不改原目录）；④ 新 profile 会停在 `AccessibilityOnboardingScreen` → 预写 headless 友好 `options.txt` 并在 `launch_client` 后自动等待标题界面/点击 Continue | 全部固化在 `src/backends/headlessmc.js` / `src/config.js` |

> 版本说明：HeadlessMC 的 `launch_client neoforge 1.21.1` 会自动解析到当时最新的 NeoForge 21.1.x（本机为 **21.1.268** 客户端），而本地服务端是 **21.1.248**；同 21.1.x 网络协议下实测可正常握手进服。`mcVersion/loader/profile/jvmArgs` 均可在 `config/servers.json` 的 `headlessmc` 或环境变量覆盖。

---

## 3. 模式路由：探测 → 决策

### 3.1 探测（`src/core/probe.js`）

1. **Server List Ping**（1.7+ 手写协议：handshake nextState=1 + status request；失败回退 1.6 legacy ping）：
   - 解析 `version.name/protocol`、`players`、`description`、`isModded`、`forgeData`、`modinfo`。
   - 分类 `classification.family`：`vanilla` / `paper` / `youer`（Youer/Mohist/Arclight 混合端）/ `neoforge` / `forge` / `fabric`；`modded`、`hybrid`、`mcVersion`、`protocol`、`adapterMarkers`。
   - 本机 NeoForge 21.1.248 实测只会给出 `"isModded": true`（无 `forgeData`），据此识别为 `neoforge`（modded）；`forgeData.channels` 含 `neoforge`/`fml` 时也能识别 Forge/NeoForge。
   - 显式适配标记：MOTD 或版本名里的 `[minecraftagentmux:adapter=<id>]` 会进入 `adapterMarkers`。
2. **真实协议登录探测**（可选，默认开）：用 Mineflayer 以随机离线名 `AgentBot_p` 实际登录，捕获 `login/spawn/kicked/error/end`：
   - `joined` / `login-only` = 协议 bot 能进入；
   - `rejected` + `stage=configuration` + 原因（如 *"You are trying to connect to a server that is running NeoForge, but you are not. Please install NeoForge Version: 21.1.248…"*）= `modded-reject`；
   - 其他分类：`whitelist` / `auth-required` / `version-mismatch` / `timeout` / `connection-closed`；Mineflayer 不支持的版本 → `unsupported-version`。
   - 登录探测连接在得出结论后立刻断开；不保留探测 bot。
3. **适配器预匹配**（探测前）：例如 Paper/Youer 1.20.6 会在探测前就挂上 `declare_recipes` 丢弃钩子，避免探测本身被配方包打断。

### 3.2 决策表（`src/core/router.js`，`mode=auto`）

| 探测事实 | 路由结果 | 是否启动游戏客户端 |
|---|---|---|
| 服务器显式 `[minecraftagentmux:adapter=<id>]` + 登录探测成功 | `adapted:<id>`（已注册适配器优先；未知 id 走通用协议 bot profile；例如 `[minecraftagentmux:adapter=minecraftagentmux-compat]` → `adapted:minecraftagentmux-compat`） | 否 |
| 非模组服（vanilla/Paper/Youer 等）+ 登录成功 + 匹配 Youer/Paper1.20.6 适配器 | `adapted:youer` / `adapted:paper-recipe-compat` | 否 |
| 非模组服 + 登录成功 + 无适配器 | `mineflayer` | 否 |
| 模组服（NeoForge/Forge/Fabric）+ 登录成功 | `adapted:neoforge-bot-compat`（签名：模组服居然接受原生协议登录 → 服务端适配或无客户端必需组件） | 否 |
| 模组服 + 登录被拒（`modded-reject` / 配置阶段断开 / 不支持的版本） | `headlessmc` | **是**，真实无头客户端 |
| 非模组服 + `whitelist` | `mineflayer`（提示用白名单用户名重试） | 否 |
| 非模组服 + `auth-required`（在线模式） | 结构化错误 `MODE_NOT_AVAILABLE` | — |
| 非模组服 + 其他失败（插件踢出等） | `headlessmc` 回退 | 是 |
| Ping 不可达 | 结构化错误 `SERVER_UNREACHABLE` | — |

每次决策都返回 `decision = { requestedMode, mode, backend, adapter, reason, confidence, override, warning, alternatives, evidence[], probeDigest }`，`evidence` 是逐条可核对的探测事实（Ping 结果、分类依据、登录探测结果与耗时、适配器命中依据、路由规则）。

### 3.3 手动覆盖、缓存与失败自愈

- **手动覆盖**：`mode` 优先级 `mc_connect/mc_probe` 参数 > `config/servers.json servers["host:port"].mode` > `defaults.mode` > `auto`。取值：
  - `auto`
  - `mineflayer`（强制协议 bot，即使探测显示会被 NeoForge 拒绝；失败返回 `CONNECT_FAILED`，错误带 `mode/backend/routing` 诊断）
  - `adapted:<name>`（强制某个适配器；未注册 id 也允许，使用通用 Mineflayer profile 并给出 `warning`）
  - `headlessmc`（强制真实无头客户端；即使 Ping 失败也会尝试让客户端连接）
- **缓存**：`auto` 的探测/决策按 `host:port` 写入 `run/state/server-cache.json`（默认 TTL 6h，含 `mode/backend/adapter/reason/evidence/probe` 摘要）。再次 `mc_connect` 命中缓存时返回 `fromCache=true`；**若按缓存模式连接失败，自动让缓存失效并发起一次重新探测/重新路由**。`mc_cache {clear:true}` 可清空；`forceProbe:true` 跳过缓存。
- **适配器注册**：`src/core/adapters.js` 的 `AdapterRegistry.register({id,title,match,prepare,install,botOptions,priority,...})` 可注册新适配器；内置 5 个：

| 适配器 id | 检测方式 | 行为 |
|---|---|---|
| `minecraftagentmux-compat` | 显式标记 `[minecraftagentmux:adapter=minecraftagentmux-compat]`（由自研 `minecraftagentmux_compat` mod 在 SLP MOTD 追加；priority 90） | 协议 bot 直连；服务端 mod 负责准入/跳过强制 data map·扩展枚举·feature flag/丢弃未协商 payload/记录；`MinecraftAgentMux` 对模组服在 probe/connect 预装 `declare_recipes`(0x77) 丢弃；连接后可用 `/mcagent status|payloads|datamaps|menu` JSON 接口与标准 9x6 箱子菜单 |
| `azalea-bridge` | 显式标记 `[minecraftagentmux:adapter=azalea-bridge]` | 协议 bot 直连（对应 azalea-lab 的 NeoForge 服务端 coremod） |
| `neoforge-bot-compat` | 显式标记，或**签名**：`modded` Ping + Mineflayer 登录成功 | 协议 bot 直连 |
| `youer` | Ping 版本/MOTD 含 Youer/Mohist/Arclight，或显式标记 | 协议 bot 直连；1.20.6 自动挂 recipe 绕过 |
| `paper-recipe-compat` | Paper 家族 + `mcVersion=1.20.6`，或显式标记 | 创建 bot 后同步安装 1.20.6 `declare_recipes`(0x77) 丢弃钩子 |

> 说明：`adapted:neoforge-bot-compat` 是**路由配置名**（按可观测签名匹配），无法仅凭外部探测区分服务端装了哪个兼容 coremod；若服务端在 MOTD/版本名加入 `[minecraftagentmux:adapter=<id>]`，标记优先且为权威声明。

---

## 4. 自研 NeoForge compat mod（`compat-mod/`，mod id `minecraftagentmux_compat`）

### 4.1 定位与产物

- **名称**：`MinecraftAgentMux-Compat`（mod id `minecraftagentmux_compat`，version `0.2.1`，adapter id `minecraftagentmux-compat`，SLP 标记 `[minecraftagentmux:adapter=minecraftagentmux-compat]`）。0.2.1 是改名构建（仅显示名/mod id/adapter id/jar/marker/配置文件名/日志名更新为 MinecraftAgentMux 系列；功能与 0.2.0 相同）。
- **平台**：NeoForge 21.1.x（实测 21.1.248）/ Minecraft 1.21.1；**server only、单 jar**；不修改服务器 jar、不依赖外部二进制补丁（不使用 azalea-bridge jar），仅使用 NeoForge 自带的 Sponge Mixin 0.8.7。
- **源码**：`compat-mod/src/main/java/dev/mcagent/compat/`（Java 包名保留 `dev.mcagent.*`；`McAgentCompatMod`、`CompatConfig`、`CompatState`、`CompatInspect`、`CompatMixinUtil`、`CompatEvents`、`CompatJson`、`CompatCommands`、`AgentCompatMenu`、`mixin/NetworkRegistryMixin`、`mixin/ServerConfigurationPacketListenerImplMixin`、`mixin/ServerCommonPacketListenerImplMixin`、**0.2.0 新增（0.2.1 沿用）** `mixin/RegistryDataMapNegotiationMixin`、`mixin/CheckExtensibleEnumsMixin`、`mixin/CheckFeatureFlagsMixin`）；资源 `META-INF/neoforge.mods.toml`、`minecraftagentmux_compat.mixins.json`。
- **构建产物**：`compat-mod/build/libs/minecraftagentmux-compat-0.2.1.jar`（已同步复制到 `playground/downloads/minecraftagentmux-compat-0.2.1.jar`、`servers/mods-build/minecraftagentmux-compat-0.2.1.jar`、测试服 `servers/neoforge-1.21.1-mcagent/mods/minecraftagentmux-compat-0.2.1.jar`、隔离副本 `playground/server-registry-test/mods/minecraftagentmux-compat-0.2.1.jar` 与正式 `playground/server/mods/minecraftagentmux-compat-0.2.1.jar`；旧的 `mcagent-compat-*.jar` 已全部移除，6 处新 jar 副本 SHA256 一致 `701a71883c8a1dea1ac5e3fd28f11c2ba139f857c3d97b90286921b8a374057a`）。
- **验证环境**：除现有测试服 NeoForge 21.1.248 外，还在 `playground/server-registry-test`（从正式 playground 服复制的 19 个模组、NeoForge **21.1.268** 副本，端口 25575/RCON 25595）与正式 `playground/server`（25565，验证后已停止）上端到端实测通过。
- **测试用模组**：`compat-mod/testmod/`（mod id `mcagent_testmod`，测试专用、保留旧名）：注册**必需（非 optional）** 的 `mcagent_test:sync`(playToClient) 与 `mcagent_test:hello`(playToServer)，并在玩家登录与每 100 tick 发送 `mcagent_test:sync`；用于确保测试真的走到「配置协商拒绝」与「clientbound 自定义 payload 发送」路径。产物 `compat-mod/testmod/build/libs/mcagent-testmod-0.1.0.jar`（仅测试用，不需要装到真实服）。

### 4.2 设计原理（为什么安全：只动 vanilla 协议连接）

反编译/核对 NeoForge 21.1.248 与 21.1.268（playground 正式服版本）服务端后确认：NeoForge 自身已经为**未走 NeoForge 握手的客户端**（`ConnectionType.OTHER`）保留了 vanilla 路径：

1. `ServerConfigurationPacketListenerImpl.handlePong(0)` 对非 NEOFORGE 连接调用 `NetworkRegistry.initializeOtherConnection(listener)`；它用空客户端通道列表调用 `NetworkComponentNegotiator.negotiate`，**只有**当服务端模组注册了 `optional=false` 的必需 payload 时才失败并踢出（题述 *"You are trying to connect to a server that is running NeoForge, but you are not…"* 就来自这里）。
2. `ConfigurationInitialization.configureModdedClient` 无条件注册 `RegistryDataMapNegotiation` / `CheckExtensibleEnums` / `CheckFeatureFlags` 三个配置任务。21.1.x 在 `connectionType.isOther()` 时有安全分支，但服务端一旦真的存在 **mandatory data map / 扩展的 clientbound 枚举 / 自定义 feature flag**，对应任务会分别断开 vanilla 连接（原文 *"This server does not support vanilla clients as it has mandatory registry data maps: …"* / *"…extended enums used in clientbound networking"* / *"…custom FeatureFlags"*）。playground 服上 Mekanism 注册了 5 个 mandatory `mekanism:chemical_attribute_*` / `chemical_solid_tag` data map，模组还扩展了 6 个 clientbound networked enum。0.1.0 刻意保留这三项安全检查（协议 bot 因此被拒、auto 回退 headlessmc）；**0.2.1 只对 OTHER 连接增加逐项可开关的兼容**：
   - `RegistryDataMapNegotiation.run`：OTHER 连接跳过 `KnownRegistryDataMapsPayload` 协商/发送/校验，记录每个 mandatory data map 的 `id + registry`（`CompatState.DATA_MAPS`）并调用 `finishCurrentTask(TYPE)`；真实 NeoForge 客户端仍走原协商；`ignoreMandatoryRegistryDataMaps=false` 恢复原拒绝。
   - `CheckExtensibleEnums.start`：OTHER 连接记录扩展的 clientbound/BIDIRECTIONAL 枚举类并 finish task；`ignoreExtendedClientboundEnums=false` 恢复原拒绝。
   - `CheckFeatureFlags.start`：OTHER 连接记录 modded feature flag id 并 finish task；`ignoreCustomFeatureFlags=false` 恢复原拒绝。

   这些注入只在 `ConnectionType.OTHER` 分支生效，**不删除任务、不中和 `disconnect()`/`ATHROW`、不改全局协商语义**；非 OTHER 连接完全走原逻辑。
3. 真正的崩溃隐患在 `ServerCommonPacketListenerImpl.send`：它先调用 `NetworkRegistry.checkPacket`，对于客户端未协商通道的 clientbound 自定义 payload 抛 `UnsupportedOperationException`；任何模组（哪怕注册的是 optional payload）只要向 vanilla 连接发送自定义 payload，就可能导致服务端异常。
4. `handleConfigurationFinished` 对 OTHER 连接还会再调用一次 `NetworkRegistry.initializeNeoForgeConnection(listener, Map.of())`，同样会因为必需 payload 协商失败而踢出。
5. 客户端侧：19 模组 1.21.1 服发送的 `declare_recipes`（play 0x77）包含模组自定义 recipe serializer，Mineflayer 的静态 ProtoDef schema 无法解码（`Read error for undefined : array size is abnormally large`）。`MinecraftAgentMux` 的 `minecraftagentmux-compat` 适配器在 modded 服务器 probe/connect 时预装 `declare_recipes` 帧丢弃（`src/core/mineflayer-compat.js`，按 minecraft-data 取版本 packet id；1.20.6/1.21.1 均为 0x77）；代价是协议 bot 不同步服务端配方。

`minecraftagentmux_compat` 0.2.1 的 6 个 Mixin 精确处理以上点，**全部只在 `ConnectionType.OTHER` 或 vanilla 专用方法内生效**，真实 NeoForge 客户端走原逻辑：

| Mixin 目标 | 注入点 | 行为 | 作用范围 / 安全性 |
|---|---|---|---|
| `NetworkRegistry` | `initializeOtherConnection(ServerConfigurationPacketListener)` 中的 `NetworkComponentNegotiator.negotiate` 调用（`@Redirect`） | 先执行原始协商；成功则原样返回。失败时记录每个真正阻塞的**必需**通道/版本或 flow 不匹配（跳过本来就允许省略的 optional 通道），返回 `NegotiationResult(List.of(), true, Map.of())`，让 vanilla 路径继续安装空 payload setup、注入 `VanillaConnectionNetworkFilter` 并发送 `minecraft:register` | 仅 vanilla 专用方法；真实 NeoForge 客户端根本不走 `initializeOtherConnection`；不修改全局 `NetworkComponentNegotiator.negotiate`；可用配置 `admitVanillaClients=false` 恢复原版拒绝行为 |
| `ServerConfigurationPacketListenerImpl` | `handleConfigurationFinished` 中 `NetworkRegistry.initializeNeoForgeConnection(listener, Map.of())` 调用（`@Redirect`） | `OTHER` 连接：直接安装空 `NetworkPayloadSetup` + vanilla 过滤器并标记为 compat 会话，不再二次协商；非 OTHER 或配置关闭：调用原方法 | 真实 NeoForge 客户端保持原握手与协商 |
| `ServerCommonPacketListenerImpl` | `send(Packet, PacketSendListener)` 头部（`@Inject`，`cancellable`） | 对 `OTHER` 连接上的 `ClientboundCustomPayloadPacket`：`minecraft:*` 命名空间与 NeoForge 内置配置握手 payload（`neoforge:register/network/modded_network_setup_failed`、`c:version/register` 等）放行；其余（模组 payload 或未协商的 NeoForge play payload）在 `checkPacket` 之前**丢弃并记录**（id/方向/阶段/计数/首次时间/原因），避免 `UnsupportedOperationException` 与服务端刷屏 | 仅 `OTHER` 连接；真实 NeoForge 客户端不受影响；默认日志每个 payload **仅首次** INFO（后续静默累计，`logSkippedPayloads` 可关） |
| `NetworkRegistry` | `handleModdedPayload(ServerCommonPacketListener, ServerboundCustomPayloadPacket)` 头部（`@Inject`，`cancellable`） | 对 `OTHER` 连接发来的模组 payload（例如缺失客户端时协议 bot 误发的必需 serverbound payload）**忽略并记录**，不因 "No Channel" 断开连接 | 仅服务端入站重载；真实 NeoForge 客户端继续正常按通道处理；配置 `ignoreUnsupportedServerboundPayloads` 可关 |
| **`RegistryDataMapNegotiation`（0.2.1）** | `run(Consumer)` 头部（`@Inject`，`cancellable`） | 仅 `OTHER`：遍历 `RegistryManager.getDataMaps()`，记录所有 `mandatorySync()` data map（id/registry/次数），随后直接 `finishCurrentTask(TYPE)`，不发送 `KnownRegistryDataMapsPayload`、不等待 reply；非 OTHER 或开关关闭走原逻辑 | 仅 OTHER；真实 NeoForge 客户端继续协商 data map；`ignoreMandatoryRegistryDataMaps` 可关；协议 bot 因此没有这些同步数据表（见 4.7） |
| **`CheckExtensibleEnums`（0.2.1）** | `start(Consumer)` 头部（`@Inject`，`cancellable`） | 仅 `OTHER`：读取 NeoForge 枚举扩展表，记录所有 `isClientbound() && isExtended()` 的枚举类，随后 finish task；非 OTHER 或开关关闭走原逻辑 | 仅 OTHER；真实客户端继续枚举比对；`ignoreExtendedClientboundEnums` 可关 |
| **`CheckFeatureFlags`（0.2.1）** | `start(Consumer)` 头部（`@Inject`，`cancellable`） | 仅 `OTHER`：读取 `FeatureFlags.REGISTRY.getAllFlags()` 中 `isModded()` 的 flag，记录 id，随后 finish task；非 OTHER 或开关关闭走原逻辑 | 仅 OTHER；真实客户端继续 flag 比对；`ignoreCustomFeatureFlags` 可关 |

其他实现要点：

- **SLP 显式标记**：`CompatEvents.onServerStarted` 在 `ServerStartedEvent` 时把 `[minecraftagentmux:adapter=<adapterId>]`（默认 `minecraftagentmux-compat`）追加到服务器 MOTD 并 `invalidateStatus()`；`MinecraftAgentMux` 的 SLP 分类器识别该 marker 后由已注册的 `minecraftagentmux-compat` 适配器接管路由。`adapterId` 可在配置中改。
- **配置**（`config/minecraftagentmux_compat-common.toml`，`ModConfigSpec.COMMON`）：`[compat] enabled`(true)、`admitVanillaClients`(true)、`dropUnsupportedClientboundPayloads`(true)、`ignoreUnsupportedServerboundPayloads`(true)、**0.2.1 新增** `ignoreMandatoryRegistryDataMaps`(true)、`ignoreExtendedClientboundEnums`(true)、`ignoreCustomFeatureFlags`(true)、`announceAdapterMarker`(true)、`adapterId`("minecraftagentmux-compat")、`logSkippedPayloads`(true)。任一开关关闭即回到对应 NeoForge 原行为；旧配置文件启动时会自动补齐新键（默认 true）。
- **可观测状态**（`CompatState`）：按连接/全局统计 compat 加入次数、协商放行次数、必需通道跳过次数、丢弃的 clientbound payload、忽略的 serverbound payload、**data map 协商跳过 / mandatory data map 跳过 / 扩展枚举检查跳过 / 自定义 feature flag 检查跳过**、命令/菜单/点击计数、活跃 compat 会话；所有跳过日志按 id **仅首次 INFO**（后续静默累计），不刷屏。
- **聊天 JSON 大小约束**：Mineflayer/prismarine-chat 会把单条聊天消息扁平化截断到 4096 字符；`/mcagent status|payloads|datamaps` 返回紧凑列表（Top-N，省略时间戳/原因长文本，完整计数仍在 `stats`/`totals`），实测 playground 状态下长度分别为 3304 / 2865 / 1974 字符，可被 `JSON.parse` 正常解析。
- **不做的事**：不修改服务器 jar；不替换 `NetworkComponentNegotiator` 语义；不中和 `disconnect()`/异常抛掷；不伪造客户端；不发送任何未请求的客户端数据；**不把跳过的 data map / 枚举 / feature flag 数据伪造给协议 bot**（协议 bot 只是在服务端选择跳过校验，客户端确实没有这些数据）。

### 4.3 与现有方案对比

| 方案 | 实现/依赖 | 协议 bot 准入 | 影响范围与安全 | 模组 payload 处理 | 可观测/记录 | AI 友好接口 | 配置/构建 | 本机实测 |
|---|---|---|---|---|---|---|---|---|
| **本项目 `minecraftagentmux-compat`** | 自研 NeoForge 1.21.1 服务端 mod（Mixin，单 jar，server only，MIT）+ `MinecraftAgentMux` 侧 modded 1.21.1 recipe 帧丢弃 | 仅对 `ConnectionType.OTHER` 精确放行必需通道协商，并按配置跳过强制 registry data map / 扩展 clientbound 枚举 / 自定义 feature flag | 只改 OTHER 路径；真实 NeoForge 客户端原逻辑；不中和异常/断开；每个新绕过均有独立开关可恢复原拒绝 | 未协商 clientbound payload 在 `checkPacket` 前丢弃并计数；入站模组 payload 忽略并计数；data map/枚举/flag 跳过记录并按 id 去重日志；模组服 `declare_recipes` 帧在 ProtoDef 前丢弃 | SLP 标记 + `/mcagent status|payloads|datamaps|sessions|players|where|nearby` + 菜单统计 + 服务端日志 | 结构化 JSON 命令（紧凑有界，适配 4096 字符聊天限制）；标准 `minecraft:generic_9x6` 9x6 箱子菜单（可读槽位、可点击动作槽、给予物品可验证）；配置可调 | 配置 `minecraftagentmux_compat-common.toml`；ModDevGradle 2.0.150 + Gradle 8.10.2，项目内 `.gradle-home`，`build.ps1` 一键构建 | 0.2.1：minimal 服 **69/69**；19 模组 playground 副本服 **71/71**（NeoForge 21.1.268）；真实 NeoForge 客户端 **12/12**（0.1.0 既有，0.2.1 未重跑客户端） |
| `azalea-lab` / `azalea-bridge-2.5.0`（TargetedEntropy，对照） | 单 JS lowcodefml coremod（无需改 jar） | 全局把 `NetworkComponentNegotiator.negotiate` 的失败返回值改成成功；删除 3 个配置任务；把 `NetworkRegistry` 中所有 `disconnect()` 调用与所有 `ATHROW` 中和 | 改动是**全局/无条件**的：任何连接（含真实客户端路径与错误诊断）都可能被改变；中和所有 `ATHROW`/`disconnect` 会掩盖错误、隐藏踢出原因 | 不丢弃未知 clientbound payload：`checkPacket` 不再抛异常，payload 仍被发给 vanilla 协议 bot 让其自行忽略；不追踪跳过内容 | 仅有 coremod 自己的启动/补丁日志，无运行时载荷统计、无结构化接口 | 无命令/容器/JSON 标记（沿用外部 marker-proxy 或签名检测） | 无配置项；未提供可复现构建工程（本机仅有 jar） | 既有 adapted e2e **44/44**（25572 签名 / 25573 marker-proxy）；Rust/Azalea bot 未构建 |
| `dev-kai0602/neoforge-bot-compat`（GPL-3.0） | 第三方服务端兼容层 | 概念同类：让协议 bot 进 NeoForge 服 | 未调研其具体实现细节（避免接触/复制 GPL 代码） | 未验证 | 未验证 | 未验证 | 未下载/未构建 | **未实测**（仅在 MinecraftAgentMux 路由名 `adapted:neoforge-bot-compat` 中保留签名匹配） |
| HeadlessMC 真实无头客户端（`mode=headlessmc`） | 启动真实 NeoForge 客户端 JVM（`headlessmc-mcp` + HMC-Specifics） | 用真客户端走完整 NeoForge 握手，天然兼容所有必需模组 | 不影响服务端；但需下载/维护客户端 profile、安装与服务端一致的必需模组 | 客户端真实处理模组 payload（`clientMods` 自动复制） | `mc_state`/`mc_screen` GUI 树/`renderedText`/`instance_log` | 受 HMC 能力限制：无 `mc_look`/`mc_interact`/PNG 截图；`mc_move` 依赖按键；启动约 15–45s，占 1.5GB 堆 | 仅 `config/servers.json` 客户端配置；需联网准备客户端资源 | 既有回退场景 **43/43**；minecraftagentmux-compat 服上真实客户端 **12/12** |
| 千灯纪 `jcs130/minecraft-ai-friend`（Youer + AgentFriend） | Youer 混合服务端 + 原生后端协议/插件 | 面向 Youer 混合端（NeoForge+Paper），标准协议客户端可直接进 | 依赖特定服务端发行版与插件 | 服务端插件/后端协议处理 | 以指令菜单/标准背包等面向 Agent | 概念参考：标准容器开窗 + 指令菜单；本项目自研实现为 `/mcagent` JSON + 标准箱子菜单 | 与 NeoForge 模组服场景不同 | 未连接其真实服务器；仅借鉴思路 |
| 纯 `mineflayer` 协议 bot（无服务端适配） | Mineflayer 4.39 / minecraft-protocol | 只能进 vanilla/Paper/Youer 等无必需模组 payload 的服；NeoForge 服在配置阶段被拒 | — | — | 客户端侧聊天/状态 | `mc_*` MCP 工具 | — | vanilla **37/37**；未适配 NeoForge 回退 headlessmc（见 25571） |

> 结论：`minecraftagentmux-compat` 相对 azalea-bridge/azalea-lab 的优势是**作用域更窄（只影响 OTHER 连接）**、**不中和异常与踢出**、**未协商载荷丢弃并记录（可观测、可控、不刷屏）**、**强制 data map / 扩展枚举 / feature flag 跳过逐项可配置并记录**、**显式 SLP 标记 + 结构化 AI 接口/标准容器菜单**、**有配置项与可复现构建工程**；相对 HeadlessMC 的优势是**不启动游戏客户端 JVM/不占大内存/秒级连接**。代价是协议 bot 确实缺少这些服务端同步数据表/扩展枚举/feature flag 数据，只适合不依赖这些客户端数据的场景（如 AI 观察/移动/聊天/基础交互）；若模组玩法强依赖客户端数据，应关闭对应开关恢复 NeoForge 原拒绝或继续使用 HeadlessMC 真实客户端。不足还包括本机仅实测 NeoForge 21.1.248/21.1.268、MC 1.21.1 与离线模式，自定义 feature flag 路径因 playground 服未注册 modded flag 仅做了代码/单测级覆盖。

### 4.4 AI 友好接口（连接后立即可用）

1. **SLP/状态标记**：`descriptionText`/MOTD 含 `[minecraftagentmux:adapter=minecraftagentmux-compat]`；`mc_probe`/`mc_connect(auto)` 自动识别为 `adapted:minecraftagentmux-compat`。
2. **结构化命令**：通过 `mc_chat "/mcagent …"` 发送；回复是前缀为 `[mcagent:json] ` 的单行 JSON（Mineflayer `mc_logs`/聊天记录可直接解析）。为避免被 prismarine-chat 的 4096 字符扁平化限制截断，`status|payloads|datamaps` 默认返回紧凑 Top-N 列表（省略时间戳/长 reason，完整计数仍在 `stats`/`totals`）。命令一览：

| 命令 | 返回 JSON 摘要 |
|---|---|
| `/mcagent help`（或 `/mcagent`） | `{ok, mod, version, adapter, marker, jsonPrefix, menuLayout, commands:[{usage,description}]}` |
| `/mcagent status` | `{ok, mod, version, adapter, marker, server:{onlinePlayers,maxPlayers,motd}, config:{...新开关...}, stats:{compatJoins,configNegotiationBypasses,requiredComponentSkips,dataMapNegotiationsBypassed,mandatoryDataMapsSkipped,extensibleEnumChecksBypassed,extensibleEnumsSkipped,customFeatureFlagChecksBypassed,customFeatureFlagsSkipped,clientboundPayloadsDropped,serverboundPayloadsIgnored,commandsExecuted,menusOpened,menuClicks,applesGiven,activeCompatSessions}, sessions:[{name,protocol,compatBypass,loginAt}], topRequiredComponents/topClientboundDropped/topServerboundIgnored:[{id,direction,count}], topDataMaps:[{kind,id,registry,mandatory,count}], topExtensibleEnums:[{kind,id,networkCheck,count}], topCustomFeatureFlags:[{kind,id,count}], capabilities}` |
| `/mcagent payloads` | `{ok, adapter, totals:{...同上 stats...}, requiredComponents/outbound/inbound:[{id,direction,count}], dataMaps:[{kind,id,registry,mandatory,count}], extensibleEnums:[{kind,id,networkCheck,count}], customFeatureFlags:[{kind,id,count}], note}`（紧凑 Top-N：载荷每类 4 条、data map/枚举/flag 各 6 条；`totals` 为完整计数） |
| `/mcagent datamaps`（新增） | `{ok, adapter, totals:{dataMapNegotiationsBypassed,mandatoryDataMapsSkipped,extensibleEnumChecksBypassed,extensibleEnumsSkipped,customFeatureFlagChecksBypassed,customFeatureFlagsSkipped}, skipped:[{kind,id,registry,mandatory,count}], extensibleEnums:[{kind,id,networkCheck,count}], customFeatureFlags:[{kind,id,count}], config:{ignoreMandatoryRegistryDataMaps,ignoreExtendedClientboundEnums,ignoreCustomFeatureFlags}, note}` |
| `/mcagent sessions` | `{ok, adapter, active:[{name,uuid,address,loginAt,protocol,compatBypass,connectionId}], stats}` |
| `/mcagent players` | `{ok, count, truncated, players:[{name,uuid,x,y,z,health,compat}]}` |
| `/mcagent where` | 执行者 `{ok,name,uuid,x,y,z,blockPosition,dimension,health,maxHealth,food,onGround,latencyMs,compat,address}` |
| `/mcagent nearby [radius 1-8]` | `{ok,radius,origin,dimension,nonAir,topBlocks:[{block,count}],nearbyPlayers:[{name,distance,x,y,z}]}`（默认 radius 3） |
| `/mcagent version` | `{ok, mod, version, adapter, marker, minecraft, neoforge, side}` |
| `/mcagent menu` / `/mcagent open` | 打开标准容器并返回 `{ok, action:"menu_opened", windowId, menuType:"minecraft:generic_9x6", title:"MinecraftAgentMux-Compat", layout}` |
| `/mcagent reset` | 需权限等级 ≥2；清空统计计数并返回 `{ok:true, action:"reset"}` |

3. **标准容器/GUI 窗口**：`/mcagent menu` 用 vanilla `MenuType.GENERIC_9x6` 打开标题为 `MinecraftAgentMux-Compat` 的 9×6 箱子窗口（90 槽：0–53 容器 + 54–89 玩家背包/快捷栏）。Mineflayer 可通过 `mc_screen` 读取全部槽位（本版本还增强了 `itemObj`，在 `customName` 字段返回物品自定义名），通过 `mc_click {slot}` 执行动作（动作槽会触发服务端处理、在聊天回 `[mcagent:json]` 回执并刷新窗口）；展示槽只读，点击会被吞掉不会拿走物品。

| 槽位 | 物品/自定义名 | 点击/含义 |
|---|---|---|
| 0 | book `action: status` | 返回完整 status JSON |
| 1 | paper `action: players` | 返回 online players JSON |
| 2 | compass `action: nearby` | 返回半径 3 的附近概览 JSON |
| 3 | barrier `action: payloads` | 返回跳过/丢弃/忽略载荷 JSON |
| 4 | clock `action: refresh` | 刷新窗口并返回统计 JSON |
| 5 | nether_star `action: sessions` | 返回活跃 compat 会话 JSON |
| 8 | apple `action: give_apple` | 向玩家背包 +1 苹果（同时广播 window 0 使协议 bot `mc_observe.inventory` 立刻可见），返回 `action:"give_apple"` JSON |
| 9–17 | emerald/iron_ingot/gold_ingot/redstone/diamond/experience_bottle/apple/player_head/map | 只读摘要：joins、required_skips、clientbound_dropped、serverbound_ignored、menu_clicks、commands、apples_given、player、adapter |
| 18–35 | string/paper/feather/ender_eye/enchanted_book/name_tag | 只读：跳过载荷/必需通道/data map/扩展枚举/feature flag Top 列表（kind + id + 次数，最多 18 条） |
| 36–44 | player_head | 只读：当前 compat 会话 |
| 45–47 | ender_eye / enchanted_book / name_tag | 只读：`data_map_skips=<n> (checks=<n>)`、`enum_checks_bypassed=<n>`、`feature_flag_checks_bypassed=<n>` |
| 53 | barrier `action: close` | 关闭容器窗口 |

4. **最小兼容策略与记录**：必需 payload/通道在配置阶段记录并放行；OTHER 连接的强制 data map / 扩展 clientbound 枚举 / 自定义 feature flag 按配置跳过校验并记录；运行期未协商的 clientbound 模组 payload 丢弃并计数；入站未协商模组 payload 忽略并计数；以上可通过 `/mcagent status|payloads|datamaps`、`menu` 槽 3/18–35/45–47 与服务端日志核对。
5. **客户端侧 recipe 帧丢弃**：`minecraftagentmux-compat` 适配器在 modded 服务器的 `prepare` 阶段（probe 与 connect 均生效）预装 `declare_recipes` 帧丢弃；`mc_state.recipeBypass` 暴露 `{enabled, skippedPackets}`，playground 副本实测 `skippedPackets=1`。该绕过仅在 `classification.modded` 且版本存在 `declare_recipes` 映射时启用（1.20.6/1.21.1 均为 0x77），vanilla 1.21.1 不启用；Paper 1.20.6 适配器的 `prepare` 也修正为仅对 Paper 1.20.6 生效。

### 4.5 构建、安装与配置

```powershell
# 构建（项目内 .gradle-home，不污染全局 ~/.gradle；Gradle 8.10.2 + ModDevGradle 2.0.150 + NeoForge 21.1.248）
cd D:\CODE\mc-agent\compat-mod
.\build.ps1 build --no-daemon          # 或 .\build.cmd build --no-daemon；等价的 GRADLE_USER_HOME=compat-mod\.gradle-home + gradlew.bat build
# 产物：
#   compat-mod\build\libs\minecraftagentmux-compat-0.2.1.jar        （主 mod，server only 单 jar；已复制到 playground\downloads\）
#   compat-mod\testmod\build\libs\mcagent-testmod-0.1.0.jar（仅测试用必需 payload 模组）

# 安装到 NeoForge 21.1.x 服务端（复制即用；无需改服务器 jar / 无外部 coremod）
Copy-Item compat-mod\build\libs\minecraftagentmux-compat-0.2.1.jar <server>\mods\
# 若 mods\ 中已有旧 mcagent-compat-0.1.0.jar，请先移除，避免同 modid 重复 jar

# 本地测试服（25574：NeoForge 21.1.248 + rollinggate-required + mcagent-testmod + minecraftagentmux-compat）
node scripts\servers.mjs start neoforge-mcagent
node src\index.js probe 127.0.0.1:25574      # 预期 adapted:minecraftagentmux-compat
```

- 构建说明：本机 JDK 21.0.12 的 javac 在 NeoFormRuntime `RecompileSourcesActionWithJDK` 编译 1.21.1 源码时报 `ERROR Line: 1 ..net.minecraft.ticks.package-info...: null`；`build.gradle` 中已设置 `neoFormRuntime { useEclipseCompiler = true }` 改用 NeoFormRuntime 自带的 ECJ，编译通过（Gradle 8.10.2 发行包已复制到 `compat-mod/.gradle-home/wrapper/dists/`，依赖缓存也在 `.gradle-home`；首次在新机器构建仍需联网下载 NeoForge/NeoForm 依赖）。
- 配置：首次启动生成 `config/minecraftagentmux_compat-common.toml`，键见 4.2；改 `adapterId` 时 `MinecraftAgentMux` 的 marker 探测仍按 `[minecraftagentmux:adapter=<id>]` 通用规则识别（已注册 id 为 `minecraftagentmux-compat`，自定义 id 走通用协议 bot profile）。
- 服务端日志示例（0.2.1 首启 + 首次 vanilla 连接）：`[minecraftagentmux-compat] v0.2.1 ready: adapterId=minecraftagentmux-compat marker=[minecraftagentmux:adapter=minecraftagentmux-compat]`、`[minecraftagentmux-compat] registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0`（playground 实测值）、`skipping mandatory registry data map mekanism:chemical_attribute_cooled_coolant (registry=mekanism:chemical)`、`skipping extended clientbound enum check for net.minecraft.world.damagesource.DamageEffects (networkCheck=CLIENTBOUND)`、`bypassing required network component ...`、`dropped unsupported clientbound mod payload ...`、`vanilla-protocol player joined: RegBot ... skippedDataMaps=5`。

### 4.5.1 正式 playground 服（25565）部署与改名验证（2026-12-17 已完成）

- **当前状态**：`playground/server/mods/` 已换用 `minecraftagentmux-compat-0.2.1.jar`（旧 `mcagent-compat-*.jar` 已移除）；`playground/server/config/minecraftagentmux_compat-common.toml` 中 `adapterId="minecraftagentmux-compat"`；`playground/server/server.properties` 的 MOTD 为 `[MinecraftAgentMux] Playground - 10 Mods NeoForge 1.21.1 - /help - bot: minecraft-agent-mux`。25565 服在验证完成后已停止（无残留进程/端口），需要时用 `node playground/scripts/server.mjs start` 启动。
- **已执行的改名验证**（`test/e2e/live-25565-verify.mjs`，独立 MCP 8793 + 独立缓存 `run/state/server-cache-live-25565.json`；报告 `evidence/results/live-25565-minecraftagentmux.json` **23/23**）：
  1. 启动官方 playground 服，日志：`[minecraftagentmux-compat] v0.2.1 ready: adapterId=minecraftagentmux-compat marker=[minecraftagentmux:adapter=minecraftagentmux-compat]`、`registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0`。
  2. `mc_probe 127.0.0.1:25565` → `mode=adapted:minecraftagentmux-compat, backend=mineflayer, adapter=minecraftagentmux-compat`；SLP 分类 `adapterMarkers=["minecraftagentmux-compat"]`；登录探测 `joined@spawn`；`preProbeAdapter=minecraftagentmux-compat`。
  3. `mc_connect {hostPort:"127.0.0.1:25565", username:"LiveBot"}` → 协议 bot 进服（`LiveBot joined the game`），`processModel.launchesGameClient=false`，无新 Java/headlessmc 进程；`mc_state` 显示 `inWorld=true`、`recipeBypass.enabled=true`。
  4. `mc_chat "/mcagent status"` 返回 `[mcagent:json]` JSON：`mod=minecraftagentmux_compat, version=0.2.1, adapter=minecraftagentmux-compat, marker=[minecraftagentmux:adapter=minecraftagentmux-compat]`，`capabilities.slpMarker` 为新值，`sessions` 含 `LiveBot compatBypass=true`，`stats.mandatoryDataMapsSkipped>=5`。
  5. `mc_disconnect` 后 `LiveBot left the game`；随后 `node playground/scripts/server.mjs stop` 停止 25565 并清理；端口/进程/新 jar 哈希校验见 `evidence/results/cleanup-minecraftagentmux-rename.json`（全部测试端口 closed、无 Java/HeadlessMC 残留、6 处新 jar SHA256 一致 `701a71883c8a1dea1ac5e3fd28f11c2ba139f857c3d97b90286921b8a374057a`）。
- **复现/回滚**：部署新 jar 时先移除 `playground/server/mods/` 中任何旧 `mcagent-compat-*.jar`，复制 `playground/downloads/minecraftagentmux-compat-0.2.1.jar`；配置键见 4.2，三个兼容开关可分别设为 `false` 恢复 NeoForge 原拒绝逻辑（此时 `auto` 回退 `headlessmc`）；回滚旧版本时删除新 jar 并放回旧 `mcagent-compat-0.2.0.jar`（旧 jar 不再随仓库保留，需要用旧源码重建）。

### 4.6 实测证据（详见第 10.3 / 10.5 / 10.7 / 10.8 节）

- `evidence/results/e2e-minecraftagentmux-compat.json`：**69/69**（0.2.1 改名回归：MCP 统一入口 auto→`adapted:minecraftagentmux-compat`、无客户端 JVM、state/observe/chat、9 个结构化命令含 `/mcagent datamaps`、菜单读取与点击/物品变化/关闭、入站 payload 忽略、周期 payload 重复丢弃计数与日志去重、move/look/interact、服务端无严重异常、断开清理、强制覆盖/缓存、未适配 25571 对照回退 headlessmc）。
- `evidence/results/e2e-playground-registry.json`：**71/71**（0.2.1 改名回归：19 模组 playground 副本服 127.0.0.1:25575 / NeoForge 21.1.268；auto→`adapted:minecraftagentmux-compat`、login probe joined@spawn、无客户端 JVM、5 个 Mekanism mandatory data map + 6 个扩展枚举被跳过并记录且日志按 id 去重、`/mcagent status|payloads|datamaps` JSON 可解析、9x6 菜单（含槽 45–47 data map/枚举计数）、move/look/dig/place/switch_hotbar/chat/observe、~8s 稳定性、断开、正式 25565 服状态未被本测试改变）。
- `evidence/results/live-25565-minecraftagentmux.json`：**23/23**（正式 `playground/server` 25565 短暂启动验证：auto→`adapted:minecraftagentmux-compat`、协议 bot `LiveBot` 进服、无游戏客户端 JVM、`/mcagent status` 返回 `mod=minecraftagentmux_compat/version=0.2.1/adapter/marker` 与 `mandatoryDataMapsSkipped>=5`）。
- `evidence/results/cleanup-minecraftagentmux-rename.json`：6 处新 jar 副本 SHA256 一致、测试端口全部 closed、无 Java/HeadlessMC 残留、无旧 `mcagent-compat-*.jar`、无残留 server pid 文件。
- `evidence/results/minecraftagentmux-rename-report.md`：本次改名完整报告（命名映射、保留别名、修改文件/jar 路径、测试与遗留项）。
- `evidence/logs/unit-tests-minecraftagentmux.log`：unit **54/54**（probe 9 / router 23 / cache-compat 4 / nav 18）。
- 历史 0.2.0 证据（文件保留旧名/旧内容）：`evidence/results/e2e-mcagent-compat-client.json` **12/12**、`e2e-vanilla.json`（37/37）、`e2e-adapted.json`（44/44）、`cleanup-registry-test.json`。

### 4.7 兼容范围与已知限制（摘要，完整见第 11 节）

- 实测 NeoForge **21.1.248**（测试服 25574）与 **21.1.268**（playground 副本 25575），MC 1.21.1、离线模式；Mixin 目标在 21.1.248 与 21.1.268 上均已核对/运行，其他 21.1.x 小版本与 21.2+ 未逐一验证。
- 强制 data map / 扩展 clientbound 枚举 / 自定义 feature flag **默认对 OTHER 连接跳过**（各自可配置关闭以恢复 NeoForge 原拒绝）。代价：协议 bot 不拥有这些同步数据表/扩展枚举/flag 数据，相关模组客户端表现可能退化；playground 副本实测强制 data map=5、扩展枚举=6、自定义 feature flag=0（feature flag 分支未在真实模组服触发，仅代码/单测级覆盖）。
- 模组服 1.21.1/1.20.6 下 `MinecraftAgentMux` 丢弃 `declare_recipes` 帧，协议 bot 不同步服务端配方（静态配方保留）。
- `/mcagent status|payloads|datamaps` 为适配 4096 字符聊天截断而返回紧凑 Top-N 列表；极长模组 id 或大量会话时仍可能接近上限，完整计数在 `stats`/`totals`。
- 依赖客户端逻辑/握手的模组功能（例如 RollingGate 规则同步）不会在 vanilla 协议 bot 上生效；其载荷被安全跳过/忽略并记录。
- `ClientboundBundlePacket` 内的模组自定义 payload 由 NeoForge 的 payloadSetup 过滤丢弃，但当前 `CompatState` 只统计**直接发送**的未协商 clientbound payload，未统计 bundle 内的丢弃（已知观测盲区）。
- Azalea bot 未构建；0.2.1 改名回归未重跑真实 NeoForge 客户端（0.1.0 已有 12/12 证据；0.2.1 是 0.2.0 的改名构建，保持相同 `type.isOther()` 守卫与功能）；在线模式/远程服务器未测试。

---

## 5. 三模式支持矩阵

| 能力 / 模式 | `mineflayer`（原版/Paper/Youer） | `adapted:<id>`（服务端适配） | `headlessmc`（真实无头客户端） |
|---|---|---|---|
| 后端 | Mineflayer（进程内协议 bot） | Mineflayer + 适配器钩子 | HeadlessMC 真实 NeoForge 客户端 + hmc-mcp/HMC-Specifics |
| 启动游戏客户端/JVM | **否** | **否** | **是**（实测 `javaCount +1`，游戏 PID 与 `processModel.gamePid` 一致） |
| `mc_connect/probe/status/disconnect` | ✅ | ✅ | ✅ |
| `mc_state` | ✅ 位置/朝向/血量/饥饿/XP/维度/时间/持物/玩家列表 | ✅ | ✅ HMC 指标归一化（位置/血量/维度/服务器地址/品牌/Ping/玩家/`metrics` 原始值） |
| `mc_observe` | ✅ state + 附近方块直方图/最近坐标 + 实体 + 背包 + 聊天 | ✅ | ✅ state + 当前 GUI + **`renderedText`**（`render` 抓取字体渲染文本：HUD/聊天/提示） |
| `mc_screen` | ✅ 打开的容器窗口（否则 `screen:null`） | ✅ | ✅ GUI 元素树（screen 类名 + 按钮/文本框/Slot：id/text/x/y/w/h/enabled） |
| `mc_screenshot` | ❌ `UNSUPPORTED_BY_MODE`（协议 bot 无渲染器） | ❌ 同左 | 尝试 HMC `screenshot`；无头模式渲染被禁用 → 结构化 `UNSUPPORTED_BY_MODE`（含 HMC 原始说明） |
| `mc_chat`（含 `/命令`） | ✅ | ✅ | ✅ |
| `mc_move` | ✅ 真实物理控制（forward/strafe/jump/sprint/sneak），返回位移 | ✅ | ✅ 通过 HMC `key` 按住/释放（w/s/a/d/space/left.control/left.shift），返回位置差（实测有效；受地形/按键绑定影响） |
| `mc_look` | ✅ yaw/pitch 或朝向坐标 | ✅ | ❌ `UNSUPPORTED_BY_MODE`（HMC-Specifics 无鼠标视角命令） |
| `mc_interact`（用物品/用方块/挖/放/攻击/切快捷栏/重生/丢弃） | ✅ | ✅ | ❌ `UNSUPPORTED_BY_MODE`（改用 `mc_press_key`/`mc_chat`/`mc_game_command`） |
| `mc_click` | ✅ 背包/容器槽位（`slot`，`bot.clickWindow`） | ✅ | ✅ 按 GUI 元素 `elementId` 点击并返回新 screen |
| `mc_set_text` | ❌ | ❌ | ✅ GUI 文本框（实测：`t` 打开 ChatScreen → 设置文本 → `enter` 发送） |
| `mc_press_key` | ❌ | ❌ | ✅ HMC `key`（如 `e` 开背包、`escape` 暂停/返回、`t` 开聊天） |
| `mc_game_command`（HMC 原始命令） | ❌ | ❌ | ✅ 如 `render 400 -t`、`metrics tps ping players`、`key w -indefinite` |
| `mc_wait` | ✅ | ✅ | ✅ |
| `mc_logs` | ✅ 聊天/系统消息环形缓冲（300 条） | ✅ | ✅ `instance_log` + headlessmc-mcp stderr |
| `mc_backend_raw`（直通 headlessmc-mcp 工具） | ❌ | ❌ | ✅（`get_state`/`get_screen`/`instance_log`/`list_instances`/`hmc` …） |
| `mc_goto`（高层寻路到坐标/玩家） | ✅ mineflayer-pathfinder：GoalNear/GoalXZ/GoalBlock，会挖穿/垫脚/绕路 | ✅（同左，经适配器） | ✅ 官方 Baritone `#goto x z` / `#goto x y z`，真实客户端执行 |
| `mc_mine`（按方块/坐标/区域/数量挖掘并收集） | ✅ 自研驱动：寻路→`GoalLookAtBlock`→最佳工具→挖掘→拾取掉落 | ✅ | ✅ Baritone `#mine <数量> <方块…>`（数量语义=目标背包总数；坐标/区域挖仅协议 bot） |
| `mc_follow`（跟随玩家/实体） | ✅ 动态 `GoalFollow`，可 `once` 到停距即完成 | ✅ | ✅ Baritone `#set followRadius N` + `#follow player <名>`/`#follow entity <类型>` |
| `mc_stop`（取消寻路/挖掘） | ✅ 清 pathfinder goal、停挖、释放按键、停用物品 | ✅ | ✅ Baritone `#stop`（同时清掉手工开始的 Baritone 路径） |
| `mc_path`（任务/路径状态） | ✅ taskId/state/距离/路径摘要/卡住次数 | ✅ | ✅ 任务快照 + `#proc`/`#eta` 回执解析（Baritone `#path` 只是开始寻路，不是查询） |

> `adapted:minecraftagentmux-compat` 使用同一套协议 bot 能力，并额外提供服务端模组接口：`/mcagent status|help|version|payloads|datamaps|sessions|players|where|nearby|menu` 返回 `[mcagent:json]` 结构化 JSON（数据 map/枚举/feature flag 跳过统计见 `status|payloads|datamaps`）；`/mcagent menu` 以标准 `minecraft:generic_9x6` 打开 90 槽箱子窗口，`mc_screen` 可读槽位（含 `customName`），`mc_click {slot}` 可触发动作槽（0/1/2/3/4/5/8/53）并在聊天返回 JSON 回执；模组服 probe/connect 预装 `declare_recipes` 帧丢弃，`mc_state.recipeBypass` 给出 `{enabled, skippedPackets}`。

---

## 5.5 Baritone 级寻路 / 挖掘 / 跟随（`mc_goto` / `mc_mine` / `mc_follow` / `mc_stop` / `mc_path`）

### 5.5.1 调研结论：Baritone 在 MC 1.21.1 + NeoForge 上确实可用（本机实测）

| 问题 | 结论（2026-12-17 本机核对 + 实测） |
|---|---|
| 官方是否有 1.21.1 构建 | **有**。官方 release `v1.11.3`（`published_at 2026-09-01`）说明原文 *"For Minecraft 1.21 and 1.21.1. Forge is supported. Fabric is supported. NeoForge is supported."*，资产含 `baritone-standalone-neoforge-1.11.3.jar` / `baritone-api-neoforge-1.11.3.jar`；官方分支列表含 `1.21`、`1.21.1`。 |
| 是否需要 Sinytra Connector 之类的移植 | **不需要**。官方 jar 自带 `neoforge.mods.toml`（`modId="baritoe"`、`version="1.11.3"`、`versionRange="[1.21,1.21.1]"`）与 `MixinConnector: baritone.launch.BaritoneMixinConnector`；本机 NeoForge **21.1.268** 无头客户端直接加载成功。 |
| 本机是否真的加载了 | **是**。客户端 `latest.log`：`Found mod file "baritone-standalone-neoforge-1.11.3.jar"`、`Mod List: Baritone 1.11.3 (baritoe)`、`Successfully loaded Mixin Connector [baritone.launch.BaritoneMixinConnector]`、`Baritone settings file not found, resetting.`、`Baritone world data dir: …\baritone\127.0.0.1_25570\minecraft\overworld_384`；`#version` 回执 `You are running Baritone v1.11.3`。 |
| `#goto` / `#follow` / `#stop` 是否可用 | **可用**，见 5.5.4 实测。 |
| `#mine` 是否可用 | **默认会死锁**（Baritone 1.11.x 的 `BlockOptionalMeta$ServerLevelStub` 在客户端线程 `join()` 一个把 barrier 任务投递回客户端线程的 future）。**已用自研客户端桥 mod 规避**，规避后 `#mine` 正常，见 5.5.3 / 5.5.4。 |
| 许可 | Baritone 为 **LGPL-3.0**。本项目只把它当作**客户端 mod jar** 使用（放在 HeadlessMC profile 的 `mods/`），不复制、不修改、不静态链接其源码；`cache/baritone/` 已被 `.gitignore` 忽略，用 `scripts/fetch-baritone.mjs` 按官方 release 下载并校验 SHA-256。 |

> 兼容边界（如实说明）：只实测 **MC 1.21.1 + NeoForge 21.1.268 客户端**（HeadlessMC 解析到的最新 21.1.x）+ 本地 vanilla 1.21.1 服务端；未测 Forge/Fabric 客户端、未测 1.21.2+/1.20.x、未测模组服上的 Baritone（Baritone 在模组服通常也能跑，但本任务未验证）。

### 5.5.2 协议 bot（Mineflayer）实现：`src/backends/mineflayer-nav.js`

`mineflayer-pathfinder 2.4.5` 之前只是装了没接线；现在由 `MineflayerNavigator` 统一驱动，并在 `MineflayerBackend.connect()` 后自动挂载（`mc_connect` 后立即可用）。

**Movements 配置（生存级穿越）**：`canDig=true`、`allow1by1towers=true`、`allowParkour=true`、`allowSprinting=true`、`maxDropDown=3`、`dontCreateFlow=true`、`dontMineUnderFallingBlock=true`；`blocksToAvoid` 加入 `fire/soul_fire/lava/magma_block/campfire/cobweb/cactus/powder_snow/tnt` 等；`blocksCantBreak` 加入 `bedrock/barrier/命令方块/传送门/末影箱` 等；`scafoldingBlocks` 注册 30+ 种可垫脚方块（泥土/石头/圆石/深板岩/下界岩/各种木板…）。

**脚手架供应**：任务开始前 `_ensureScaffolding()` 在 2.2 s 预算内就近挖泥土/石头/原木（原木自动 `recipesFor`+`craft` 成木板），并写事件 `scaffolding{gathered, crafted, scaffoldBlocks}`；`mc_mine` 时会把**目标方块**从垫脚料里排除（挖原木不会把自己的目标变成木板）。

**目标驱动**：
- `goto`：`GoalNear`（给了 y）/`GoalXZ`（只给 x,z）/`GoalBlock`（`goal:"block"`）；`GoalNear` 无路时自动用**加宽 range** 的 fallback 重试一次（`path_fallback` 事件）。
- `mine`：候选方块来自 `block` 名（`bot.findBlocks`）、`x/y/z` 单点、或 `from/to` 区域（体积上限 200000），按距离排序；每个目标先 `GoalLookAtBlock` 走到可交互位置（`reach 4.5`），再用**自选最佳工具**（按 `block.digTime()` 比较背包内工具，而不是只用 pathfinder 的默认选择）`bot.dig(block,true)`，完成后多轮走到掉落物实体位置拾取（最多 3 轮、每轮 4 个），最后给出 `collected` 背包增量。
- `follow`：动态 `GoalFollow(entity, stopDistance)`（`dynamic=true`），每 250 ms 采样距离，目标实体消失 2.5 s 判 `TARGET_LOST`。

**卡住/危险恢复**：
- 卡住：6 s 没有 ≥0.4 格位移（挖掘/放置中不算）→ 释放按键、跳+侧移 0.45 s、清空 stuck 计数、按当前 goal 重新规划；最多 3 次，超过则 `STUCK` 失败并给出位置/attempts/lastPath。
- 低血：`health <= 6` 立即中止（`DANGER_LOW_HEALTH`，不会等死）；5 s 内累计掉血 ≥9 也中止。
- 岩浆：最多 2 次自救（找 4 格内无岩浆且有实心底的位置，朝它走+跳），失败 `DANGER_LAVA`。
- 溺水：`oxygen <= 6` 时上浮自救 2 次，失败 `DANGER_DROWNING`。
- 死亡/掉线：`death`/`end` 监听直接终止任务。

**任务模型**：每个任务有 `taskId`（`goto-<ts>-<rand>`）、`state`（running/completed/failed/cancelled）、`progress`（position/health/distanceToGoal/path 摘要/stuckAttempts/blocksDug）、`events[]`、`result`、`error{code,reason,message,details}`；新任务自动取消旧任务；`mc_stop` 立即取消并释放控制；`mc_path` 可查任意 `taskId`（含最近 10 条历史）。

### 5.5.3 真实客户端（HeadlessMC）实现：官方 Baritone + 自研 warm-up 桥

- **安装**：`config.headlessmc.baritone.{enabled,install,jar,bridgeJar}`（环境变量 `MC_AGENT_BARITONE_ENABLED/INSTALL/JAR/BRIDGE_JAR`）。启动客户端前 `_prepareExtraMods()` 把 `cache/baritone/baritone-standalone-neoforge-1.11.3.jar` 和 `client-mods/baritone-bridge/build/mcagent_baritone_bridge-0.1.0.jar` 复制进 profile 的 `mods/`（保留 `hmc-specifics`/`hmc-mcp-bridge`/`mchelms` 等既有 mod）。
- **加载检测**：`_detectBaritone()` 解析 `instance_log`，得到 `{loaded, version, jar, bridgeLoaded, warmupReady}`，并暴露在 `mc_connect.info.baritone` / `mc_status.baritone` / `mc_status.capabilities`。
- **死亡屏自愈**：真实客户端若在死亡屏进服（离线测试常见），`_respawnIfDead()` 用 HMC-Specifics `respawn now`（回退：点 Respawn 按钮）让玩家复活，`mc_connect.info.respawn.actions` 记录动作。
- **命令映射**：`mc_goto{x,z}`→`#goto x z`；`mc_goto{x,y,z}`→`#goto x y z`；`mc_mine{block,count}`→`#mine <count> <block…>`（`count:0`/`all:true`→`#mine <block>`）；`mc_follow{target}`→`#set followRadius N` + `#follow player <名>`；`mc_stop`→`#stop`；`mc_path`→`#proc`/`#eta` 回执。
- **回执与进度**：`HeadlessBaritoneDriver` 增量解析 `instance_log` 的 `[CHAT] [Baritone] …` 行（`Going to:`、`Mining […]`、`Have N valid items`、`No locations for …`、`Following these entities:`、`ok canceled`、`No process in control`、`Unable to find any path …`），配合 `get_state` 的 `player.position/health/dead` 判定到达/失败/卡住/低血；`#proc` 的 `No process in control` 用来区分“正常结束”和“静默停止”。真实客户端日志里的 Baritone 消息带 ANSI 颜色转义（如 `\x1b[95mBaritone`），驱动会先剥离 ANSI 再匹配（否则 `[Baritone]` 回执会漏识别，单测已覆盖）。每个 goto/mine/follow 开始前先发 `#stop` 清掉 Baritone 里可能残留的上一个进程；`#mine` 前显式 `#set legitMine <true|false>`（Baritone 设置会持久化在 profile 里）。失败/取消的任务仍返回完整 payload（`taskId/state/result/error.reason`），同时 MCP 结果标 `isError:true`。
- **warm-up 桥**（`client-mods/baritone-bridge/`，MIT，纯反射，不含 Baritone 代码）：玩家进世界后起后台线程触发 Baritone `ServerLevelStub` 静态初始化并 `join()`，日志打 `… warm-up READY (#mine will not deadlock)`。`mc_mine` 会先等这个标记（默认 90 s）：桥根本没装时能力矩阵里 `mine=false`，工具直接返回 `UNSUPPORTED_BY_MODE`（`capability:"mine"`）；桥在但预热超时/失败时返回 `WARMUP_REQUIRED`；Baritone 完全没加载时返回 `BARITONE_UNAVAILABLE`——都不会把客户端线程挂死。

### 5.5.4 用法示例

```jsonc
// MCP
mc_goto  { x: 192, z: 0 }                                   // 协议 bot：GoalXZ，跨地形
mc_goto  { x: 192, y: 88, z: 0, range: 2, timeoutMs: 300000 }
mc_goto  { target: "Steve", range: 2 }                      // 协议 bot：走到玩家附近（headlessmc 会提示用 mc_follow）
mc_mine  { block: "oak_log", count: 8, radius: 24 }         // 协议 bot：按类型挖并拾取
mc_mine  { from: {x:100,y:60,z:0}, to: {x:110,y:64,z:10}, block: "stone", max: 32 }
mc_mine  { x: 163, y: 101, z: -80 }                         // 协议 bot：单方块
mc_mine  { block: "diamond_ore", count: 0 }                 // headlessmc：Baritone 挖所有能挖的
mc_follow{ target: "FollowTarget", stopDistance: 3, timeoutMs: 60000 }
mc_follow{ type: "cow" }                                    // headlessmc: #follow entity cow
mc_stop  {}                                                 // 取消当前任务
mc_path  {}                                                 // 当前任务 + 路径 + #proc/#eta
```

```powershell
# CLI（委托给运行中的 MinecraftAgentMux serve；无 serve 时进程内执行）
node src/index.js goto 192 0
node src/index.js goto 192 88 0 --range 2 --timeout 300000
node src/index.js mine oak_log 8 --radius 24
node src/index.js mine stone --from 100,60,0 --to 110,64,10 --max 32   # 区域挖（--from/--to 为 x,y,z）
node src/index.js mine --x 163 --y 101 --z -80                         # 单方块
node src/index.js follow FollowTarget --stop-distance 3 --timeout 60000
node src/index.js nav-stop
node src/index.js path
```

### 5.5.5 两种模式支持矩阵（导航部分）

| 能力 | `mineflayer` / `adapted:<id>` | `headlessmc`（真实客户端） |
|---|---|---|
| 引擎 | 自研 `MineflayerNavigator` + `mineflayer-pathfinder 2.4.5` | 官方 Baritone 1.11.3（NeoForge）+ 自研 warm-up 桥 |
| `mc_goto` 坐标 | ✅ GoalNear/GoalXZ/GoalBlock | ✅ `#goto x z` / `#goto x y z` |
| `mc_goto` 到玩家/实体 | ✅ GoalNear(entity) | ❌ → `INVALID_ARGS`（提示改用 `mc_follow`） |
| `mc_mine` 按方块+数量 | ✅ | ✅（数量=目标背包总数） |
| `mc_mine` 坐标/区域 | ✅ | ❌ → `INVALID_ARGS`（Baritone `#mine` 不支持坐标） |
| `mc_mine` 掉落收集统计 | ✅ 背包增量 `collected` | ⚠️ 只给 Baritone 回执（`Have N valid items`），不读背包 |
| `mc_follow` | ✅ 动态 GoalFollow | ✅ `#follow player/entity` + `followRadius` |
| `mc_stop` | ✅ 清 goal/停挖/放键 | ✅ `#stop` |
| `mc_path` | ✅ 路径摘要/距离/卡住次数 | ✅ 任务快照 + `#proc`/`#eta` |
| 危险保护 | ✅ 低血/岩浆/溺水/掉血尖峰 | ✅ 低血/死亡即停（岩浆/溺水依赖 Baritone 自身规避） |
| 卡住恢复 | ✅ 3 次 nudge+重规划 | ⚠️ 无（Baritone 自带重算；只做“长时间无位移→`STUCK` 失败”） |

### 5.5.6 实测证据（2026-12-17，本地独立端口，未碰 25565/12984/8767）

协议 bot（vanilla 1.21.1，25570，`NavBot`，全程 health 20）：

| 场景 | 结果 |
|---|---|
| 出生点 → (192,0)（历史上贪心走路/裸 pathfinder 死掉的目标） | **到达** `(192.548, 61, 0.5)`，`traveledDistance=144.2`，`elapsedMs≈61 s`，health 20，`stuckRecoveries=0` |
| 石墙（x=132 实心 5×25 墙）后的目标 | **挖穿到达**，`blocksDug=1`，`dugPositions` 含 `(132,101,-76)` |
| 6 格高石台（需垫脚） | **到达 y=106**，`scaffold.gathered=6`（自动挖泥土），全程 health 20 |
| 基岩盒内目标 | **`NO_PATH` 结构化失败**（`lastPath.status=noPath`），无卡死 |
| 长距离 goto 中途 `mc_stop` | `stopped=true, state=cancelled, controlsReleased=true`，1.5 s 后位移漂移 **0.33 格**，`pathfinderMoving=false` |
| 导航中 `/damage 15` 掉到 5 血 | **`DANGER_LOW_HEALTH` 中止**，bot 存活（health 13，未死亡） |
| `mc_mine oak_log count:4` | `mined=4`，背包 `oak_log` 增加（`collected`），每块位置/工具均有记录 |
| `mc_mine` 区域（3×1×3 石头，count:3） | `mined=3`，`collected={cobblestone:3}` |
| `mc_mine` 单坐标（163,101,-80 木板） | `mined=1`，`collected={oak_planks:1}` |
| `mc_follow FollowTarget`（目标用真实按键向东跑 4.5 s） | 距离稳定在 4.4–5.0 格并跟随移动；`mc_stop` 后 `drift=0.00`、`pathfinderMoving=false` |

真实客户端（HeadlessMC NeoForge 21.1.268，profile `baritone-neoforge`，离线账号 `Offline`，vanilla 25570）：

| 场景 | 结果 |
|---|---|
| Baritone 加载 | `Mod List: Baritone 1.11.3 (baritoe)`；`#version` → `You are running Baritone v1.11.3`；`#help` 列出 goto/mine/follow/path/proc/eta 等命令 |
| `#goto 170 -38` | 从 `(58.5,72,-51.5)` 出发，36 s 到达 `(170.40,61.92,-37.50)`，**health 全程 20**（含 109 格跨地形与一段 6 格落差） |
| `#mine`（无桥） | **客户端线程死锁**：`get_state/get_screen/render` 全部 `MCP error -32001: Request timed out`，120 s+ 无恢复，无 crash 报告（这是接入 warm-up 桥的直接原因） |
| `#mine 3 oak_planks`（有桥，`warm-up READY`） | `Mining [BlockOptionalMeta{block=Block{minecraft:oak_planks}…}]` → `Have 3 valid items`；16/16 次 `get_state` 均响应，health 20，`/clear` 显示客户端背包有 3 个木板（含 1 个自动拾取） |
| `#follow player FollowTarget`（`followRadius 3`） | `Following these entities: RemotePlayer['FollowTarget'…]`；目标传送向东 5 次，客户端距离稳定 2.2–3.0 格 |
| `#stop` | `ok canceled`；`#proc` → `No process in control`；之后 2 s 位移漂移 **0.00** |
| `#proc` / `#eta` | 可解析（`Class: baritone.…`、`Priority`、`Display name`、`Last command`；无进程时 `No process in control`） |

日志：`run/logs/hmc-baritone-*.log`（后端日志）、`.hmc-home/xdg-data/headlessmc/client/baritone-neoforge/logs/latest.log`（真实客户端 `[CHAT] [Baritone]` 原文）、`run/logs/proto-goto-test.log`（协议 bot 长距离 goto）。一键复现脚本见第 12 节 `test/e2e/nav.mjs` 与 `test/e2e/baritone-client.mjs`。

归档后的证据（已复制到 `evidence/`，便于随仓库查看）：

| 证据 | 内容 |
|---|---|
| `evidence/results/e2e-nav.json` | **协议 bot 导航自动 e2e 37/37**（`test/e2e/nav.mjs`，独立 MCP 8795、缓存 `run/state/server-cache-nav.json`）：完整检查项、请求/响应、进程表基线、服务器日志尾部 |
| `evidence/results/e2e-baritone-client.json` | **真实客户端 Baritone 自动 e2e 32/32**（`test/e2e/baritone-client.mjs`，独立 MCP 8796、profile `baritone-neoforge`）：Baritone 加载/`#goto`/`#mine`/`#follow`/`#stop`/参数错误/客户端日志/断开清理 |
| `evidence/results/nav-regression-summary.json` | 本次验证汇总（unit 52/52 拆分、e2e 五项计数、隔离端口/缓存、复跑暴露并修复的问题、清理校验、未验证项） |
| `evidence/results/baritone-navigation-exploratory.json` | 手写汇总（`kind:"exploratory-manual"`，**不是**自动 e2e 报告）：两侧场景、数值、回执、失败原因，逐条指向原始日志；末尾 `notVerified` 列出未重编译/未重跑的部分 |
| `evidence/logs/e2e-nav.log` / `e2e-baritone-client.log` / `e2e-vanilla.log` / `e2e-adapted.log` / `e2e-minecraftagentmux-compat.log` / `unit-tests-nav-session.log` | 本次自动 e2e（37/32/37/44/69）与单测 52/52 的控制台输出 |
| `evidence/logs/baritone-client-e2e-latest.log` | 32/32 真实客户端 Baritone e2e 的客户端 `latest.log`（含 ANSI 颜色的 `[CHAT] [Baritone]` 原文） |
| `evidence/logs/baritone-real-client-probe.log` | Baritone 加载证据：`Mod List: Baritone 1.11.3 (baritoe)`、`Successfully loaded Mixin Connector`、`#version` → `You are running Baritone v1.11.3`、`#help` 清单、`render` 抓到的 `[Baritone]` 文本 |
| `evidence/logs/baritone-client-goto-170-38.log` | 真实客户端 `latest.log`：`> goto 170 -38` / `Going to: GoalXZ{x=170,z=-38}` 与整段寻路 |
| `evidence/logs/baritone-client-latest.log` | `#mine`（含 `warm-up READY`、`Mining [...]`、`Have 3 valid items`）、`#follow`（`Following these entities: RemotePlayer['FollowTarget'...]`）、`#stop`（`ok canceled`、`No process in control`） |
| `evidence/logs/baritone-client-mine-blacklist-attempt.log` | 加桥后第一次 `#mine`（目标在未加载区块）→ `Unable to find any path ... blacklisting`（Baritone 自身行为，非死锁） |
| `evidence/logs/baritone-real-client-{goto,mine,mine-follow}-backend.log` | 后端日志：launch、`Baritone detection`、`respawn`、每次 `get_state` 结果 |
| `evidence/logs/protocol-bot-goto-192-0.log` | 协议 bot 长距离 goto 后端日志 |

> **自动 e2e 验证（2026-12-18，独立 MCP 8795/8796 + 独立缓存 + profile `baritone-neoforge`，本地 vanilla 25570；未触碰 25565/8767）**：
> - `test/e2e/nav.mjs` → **37/37**（`evidence/results/e2e-nav.json`）：跨地形 goto (192,0) 到达且存活、石墙挖穿（给镐）、6 格高台自动垫脚、基岩盒 `NO_PATH`（`isError=true` + `error.reason=NO_PATH`）、`mc_path` 实时路径 + `mc_stop` 取消（`controlsReleased=true`，漂移 <1 格，pathfinder 停）、`/damage 15` → `DANGER_LOW_HEALTH` 且 health>0、按类型挖 4 原木（收集 ≥3）/区域 3 石头→3 圆石/单坐标 1 木板并收集、跟随移动玩家并停、未知参数 `INVALID_ARGS`、断开无新 JVM。
> - `test/e2e/baritone-client.mjs` → **32/32**（`evidence/results/e2e-baritone-client.json`）：真实 NeoForge 21.1.268 客户端加载 Baritone 1.11.3 + 桥（`warm-up READY`）、`#goto 88 74 -49` 完成且位移 >10 格（回执 `Going to: GoalBlock{...}`）、`#mine 3 oak_planks` 完成（`Mining [...]` → `Have 3 valid items`，客户端背包 `/clear` 计数 0→3）、`#follow player FollowTarget`（`Following these entities`，`#proc` 活跃，跟随目标到 <8 格）、`#stop`（`ok canceled`，漂移 <1 格）、客户端日志回执与桥加载、参数错误指引、断开清理无残留进程。
> - 复跑暴露并修复：`servers/vanilla/ops.json` 缺少 e2e helper 账号 `NavOp`/`BaritoneOp`（导致 `/fill`/`/tp` 静默失败、非 op 被 spam 踢出、NavBot 从浮空平台摔死）；Baritone 客户端日志回执含 ANSI 颜色码（`\x1b[95mBaritone`）导致 `[Baritone]` 匹配失败（`baritone-driver` 现统一 `stripAnsi`，并新增单测）；失败/取消导航任务现在返回 MCP `isError=true` 同时保留完整结构化 payload（`taskId/state/result/error.reason`）；单次致命伤害（`health<=0`）现在报 `DEATH` 而非 `DANGER_LOW_HEALTH`；`mc_mine` 启动前显式 `#stop` 并显式设置 `legitMine`（Baritone 会持久化设置）；e2e 夹具先传送到场地中心等待区块加载再 `/fill`（未加载区块会 `That position is not loaded`），并用客户端自身 `/clear` 让成功/失败回执进入日志。
> - 回归（独立 MCP 8790/8791/8792 + 独立缓存）：unit **52/52**（新增 18 个 nav 单测，含 ANSI 回执解析；原 34 个全绿）、vanilla **37/37**、adapted **44/44**、minecraftagentmux-compat **69/69**；汇总见 `evidence/results/nav-regression-summary.json`，日志见 `evidence/logs/e2e-*.log`、`unit-tests-nav-session.log`、`baritone-client-e2e-latest.log`。测试后 `servers.mjs stop all`，25570–25574 与 8790–8796 全部关闭，无 Java/HeadlessMC 残留。

---

## 6. 目录结构

```
D:\CODE\mc-agent
├─ package.json / package-lock.json      Node 依赖（Mineflayer、MCP SDK、zod 等）
├─ config/servers.json                   默认模式、HeadlessMC 配置、按服务器覆盖 + 本地测试服务器条目
├─ start-mcp.ps1 / stop-mcp.ps1          启动/停止统一 MCP HTTP 服务器（调用 scripts/start-mcp.mjs / stop-mcp.mjs）
├─ compat-mod/                           自研 NeoForge 1.21.1 服务端 compat mod（Gradle/ModDevGradle 工程）
│  ├─ build.gradle / settings.gradle     ModDevGradle 2.0.150 + NeoForge 21.1.248（ECJ 编译器），含 testmod 子工程
│  ├─ build.ps1 / build.cmd             一键构建脚本（GRADLE_USER_HOME=compat-mod/.gradle-home，不污染全局）
│  ├─ gradlew / gradlew.bat / gradle/    Gradle 8.10.2 wrapper（发行包在 .gradle-home/wrapper/dists）
│  ├─ .gradle-home/                      项目内 Gradle home（wrapper + 依赖/NeoForm 缓存）
│  ├─ src/main/java/dev/mcagent/compat/  McAgentCompatMod/CompatConfig/CompatState/CompatInspect/CompatMixinUtil/CompatEvents/CompatJson/CompatCommands/AgentCompatMenu + mixin×6（含 RegistryDataMapNegotiation/CheckExtensibleEnums/CheckFeatureFlags）
│  ├─ src/main/resources/                META-INF/neoforge.mods.toml、minecraftagentmux_compat.mixins.json
│  ├─ build/libs/minecraftagentmux-compat-0.2.1.jar 构建产物（已复制到 playground/downloads、servers/mods-build 与测试服 mods）
│  └─ testmod/                           仅测试用必需 payload 模组（mcagent_testmod，产物 testmod/build/libs/mcagent-testmod-0.1.0.jar）
├─ src/
│  ├─ index.js                           CLI 入口（serve | mcp --stdio | probe | connect | status | disconnect | adapters | cache | doctor）
│  ├─ config.js                          配置加载（默认值 + config/servers.json + 环境变量）
│  ├─ core/
│  │  ├─ agent.js                        McAgent：会话、probe/connect/disconnect/status、dispatch
│  │  ├─ router.js                       模式决策引擎（auto / 手动覆盖）
│  │  ├─ probe.js                        SLP、分类、Mineflayer 协议登录探测、失败分类
│  │  ├─ adapters.js                     适配器注册表 + 内置适配器 + 通用 marker adapter
│  │  ├─ mineflayer-compat.js            通用 declare_recipes 帧丢弃（Paper 1.20.6 / 模组服 1.21.1，0x77）
│  │  ├─ nav-store.js                   导航任务模型（taskId/state/progress/events/waiters/历史）
│  │  ├─ nav-guard.js                   危险判定（低血/岩浆/溺水/掉血尖峰）+ 卡住检测（纯函数，可单测）
│  │  ├─ baritone-driver.js             HeadlessMC 真实客户端的 Baritone 驱动（#goto/#mine/#follow/#stop + 回执解析）
│  │  ├─ cache.js                        按服务器探测结果缓存（JSON 文件）
│  │  ├─ errors.js / logger.js / util.js 结构化错误、日志、NBT/聊天组件扁平化等
│  ├─ backends/
│  │  ├─ mineflayer.js                   协议 bot 后端（无客户端）
│  │  ├─ mineflayer-nav.js              协议 bot 的 Baritone 级导航（pathfinder + 挖穿/垫脚/卡住/危险恢复）
│  │  └─ headlessmc.js                   HeadlessMC 后端（headlessmc-mcp stdio 客户端）
│  └─ mcp/
│     ├─ server.js                       Streamable HTTP + stdio MCP 服务器 + /healthz + /api/*
│     └─ tools.js                        26 个统一 MCP 工具（zod schema，含 mc_goto/mc_mine/mc_follow/mc_stop/mc_path）
├─ client-mods/
│  └─ baritone-bridge/                   自研客户端 NeoForge mod（MIT）：Baritone 1.11.x loot/registry 预热桥
│     ├─ src/main/java/dev/mcagent/baritonebridge/BaritoneBridgeMod.java
│     ├─ src/main/resources/META-INF/neoforge.mods.toml
│     ├─ build.mjs                       用本机 JDK + .hmc-home/mc/libraries 直接 javac/jar（无需 Gradle/联网）
│     └─ README.md                       为什么需要它（客户端线程死锁）+ 构建/许可说明
├─ scripts/
│  ├─ start-mcp.mjs / stop-mcp.mjs       后台启动/优雅停止 MCP HTTP 服务器并校验端口
│  ├─ fetch-baritone.mjs                 下载官方 Baritone 1.21.1 NeoForge release 并校验 SHA-256（缓存到 cache/baritone）
│  └─ servers.mjs                        本地测试服务器 start/stop/restart/status/logs（vanilla/NeoForge×3/marker-proxy）
├─ servers/
│  ├─ vanilla/                           本地 vanilla 1.21.1 服务器（25570，离线）
│  ├─ neoforge-1.21.1/                   本地 NeoForge 21.1.248 服务器（25571）+ mods/rollinggate-required.jar
│  ├─ neoforge-1.21.1-patched/           同上 + mods/azalea-bridge-2.5.0.jar（25572）
│  ├─ neoforge-1.21.1-mcagent/           同上 + mods/minecraftagentmux-compat-0.2.1.jar + mods/mcagent-testmod-0.1.0.jar（25574）
│  ├─ mods-build/                        rollinggate-required.jar、minecraftagentmux-compat-0.2.1.jar、mcagent-testmod-0.1.0.jar（及原始 jar 与 azalea-bridge 2.5.0 来源留存）
│  └─ templates/                         server.properties 模板
├─ cache/                                headlessmc-mcp 发布物（exe/jar/SHA256SUMS）、NeoForge 安装器、baritone/（官方 mod jar + 校验元数据）
├─ .hmc-home/                            HeadlessMC 项目内数据目录（XDG/APPDATA/.minecraft/profile/日志，约 3.9 GB）
├─ run/                                  运行期状态：日志、PID 文件、截图目录、server-cache.json（run/state）
├─ evidence/                             实测证据（results JSON、logs 日志、screenshots GUI/渲染文本）
├─ playground/                            正式 10 玩法模组 playground 环境（server/ 25565 已装 MinecraftAgentMux-Compat 0.2.1 并验证后停止；downloads/ 含 minecraftagentmux-compat-0.2.1.jar；server-registry-test/ 为隔离副本 25575，同样换用新 jar；scripts/registry-test-server.mjs 与 rcon.mjs 等）
└─ test/
   ├─ unit/                              单元测试（改名回归共 54：probe 9 / router 23 / cache+recipe-bypass 4 / nav 18）
   └─ e2e/                               lib.mjs、marker-proxy.mjs、stdio-smoke.mjs、vanilla.mjs、adapted.mjs、mcagent-compat.mjs（历史文件名，验证 MinecraftAgentMux-Compat）、mcagent-compat-client.mjs、playground-registry.mjs、headlessmc.mjs、**nav.mjs（协议 bot 导航）**、**baritone-client.mjs（真实客户端 Baritone）**、**live-25565-verify.mjs**、run-all.mjs
```

---

## 7. 安装、启动与连接

### 7.1 依赖与准备

```powershell
cd D:\CODE\mc-agent
npm install --no-audit --no-fund        # 已安装；依赖：mineflayer 4.39.1、@modelcontextprotocol/sdk 1.32.2、zod 4 等
node src/index.js doctor                # 检查 Node/JDK/HeadlessMC 可执行文件/测试服务器目录
```

- HeadlessMC 二进制已放在 `cache/headlessmc-mcp/`（`headlessmc-mcp-windows-x64.exe` 98 MB，另有 `headlessmc-mcp.jar` 备用；SHA256 与官方 `SHA256SUMS.txt` 一致）。若缺失：从 <https://github.com/headlesshq/headlessmc-mcp/releases> 下载 `0.1.0` 的 Windows exe 到该目录，或设置 `MC_AGENT_HMC_BIN`。
- HeadlessMC 配置（自动生成/维护）：`.hmc-home/xdg-config/headlessmc/config.properties`
  ```
  hmc.files.mc=D:/CODE/mc-agent/.hmc-home/mc
  hmc.java.versions=C:/Program Files/Eclipse Adoptium/jdk-21.0.12.8-hotspot
  hmc.java.download=false
  ```
- 本地测试服务器（离线、项目内、独立端口）：
  - `servers/vanilla`：官方 1.21.1 server.jar（复制自 `D:\CODE\mc-headless-mcp\tools\vanilla-server\server.jar`，未改动原文件）
  - `servers/neoforge-1.21.1`：用 `cache/neoforge-21.1.248-installer.jar --installServer` 安装的 NeoForge 21.1.248 服务端；`mods/rollinggate-required.jar` 是把本机已有 `RollingGate 1.1.0+build.100` 的 `RollingGateNetwork.registerPayloadHandlers` 中 `PayloadRegistrar.optional()` 调用 NOP 掉（3 字节）得到的「必须客户端安装」测试模组（原始 jar 留在 `servers/mods-build/`，`rollinggate-required/` 是解包构建目录）。
  - `servers/neoforge-1.21.1-patched`：同上 + `mods/azalea-bridge-2.5.0.jar`（azalea-lab 的服务端兼容 coremod）。
  - `servers/neoforge-1.21.1-mcagent`：从 25571 复制出来的独立目录（`-Xmx1024M`）+ `mods/rollinggate-required.jar` + `mods/minecraftagentmux-compat-0.2.1.jar` + `mods/mcagent-testmod-0.1.0.jar`；MOTD 为 `MinecraftAgentMux local NeoForge compat test`，**运行期由 minecraftagentmux-compat 自动追加** `[minecraftagentmux:adapter=minecraftagentmux-compat]`。
  - `playground/server-registry-test`：从正式 `playground/server` 复制的独立副本（排除 logs、保留 mods/config/world/libraries，`-Xmx1400M`，端口 `25575`/RCON `25595`），mods 中换用 `minecraftagentmux-compat-0.2.1.jar`；由 `node playground/scripts/registry-test-server.mjs start|stop|status` 管理。**测试期间从未改动正式 `playground/server`（25565）。**
  - 自研 mod 构建/安装：`cd compat-mod && .\build.ps1 build --no-daemon`（项目内 `.gradle-home`；产物 `compat-mod/build/libs/minecraftagentmux-compat-0.2.1.jar`，测试模组在 `compat-mod/testmod/build/libs/mcagent-testmod-0.1.0.jar`）；把主 jar 复制到任意 NeoForge 21.1.x 服务端 `mods/` 即生效，无需改服务器 jar 或安装外部 coremod。详见第 4.5 节。
  - 端口：vanilla `25570`、NeoForge 未适配 `25571`、NeoForge+azalea-bridge `25572`、marker 测试代理 `25573`、NeoForge+自研 minecraftagentmux-compat `25574`、playground 副本注册表测试 `25575`（RCON `25595`）。自动化测试不使用 8765/8766/25565；只有 `test/e2e/live-25565-verify.mjs` 在短暂启动正式 playground 25565 服时连接 25565，验证后立即停止并清理。
- Baritone 导航的客户端准备（仅 `mode=headlessmc` 的真实客户端需要）：
  ```powershell
  node scripts/fetch-baritone.mjs            # → cache/baritone/baritone-standalone-neoforge-1.11.3.jar（校验 SHA-256）
  node client-mods/baritone-bridge/build.mjs # → client-mods/baritone-bridge/build/mcagent_baritone_bridge-0.1.0.jar
  ```
  两个 jar 都会在启动 HeadlessMC 客户端前自动复制到 profile 的 `mods/`（`cache/`、`client-mods/*/build/` 均在 `.gitignore` 中，换机器需重新执行上面两条）。专用 profile `baritone-neoforge` 在 `config/servers.json` 里通过 `127.0.0.1:25570.headlessmcProfile` 指定，不会污染 `mc-agent-neoforge` / `playground-neoforge`。若想关掉自动安装：`MC_AGENT_BARITONE_INSTALL=false`（此时 `mc_goto` 等仍可用，只要 profile 里已有 Baritone）。

### 7.2 启动统一 MCP 服务器

```powershell
# 方式 A：PowerShell 启动脚本（后台 + 健康检查 + PID 文件）
.\start-mcp.ps1                       # → http://127.0.0.1:8767/mcp ，健康检查 http://127.0.0.1:8767/healthz
.\stop-mcp.ps1                        # 调用 /api/shutdown，等待退出并校验 8767 释放

# 方式 B：直接运行（前台）
node src/index.js serve --port 8767   # Streamable HTTP MCP + /api/*
node src/index.js mcp --stdio         # stdio MCP（供 IDE/客户端直接 spawn）

# 本地测试服务器（需要跑实测/复现时）
node scripts/servers.mjs start all    # vanilla + 三个 NeoForge + marker-proxy（端口 25570–25574）
node scripts/servers.mjs status
node scripts/servers.mjs stop all
```

MCP 客户端配置（二选一）：

```json
{
  "mcpServers": {
    "MinecraftAgentMux": { "type": "http", "url": "http://127.0.0.1:8767/mcp" }
  }
}
```

```json
{
  "mcpServers": {
    "MinecraftAgentMux": {
      "command": "node",
      "args": ["D:\\CODE\\MinecraftAgentMux\\src\\index.js", "mcp", "--stdio"]
    }
  }
}
```

- HTTP 端点：`POST/GET/DELETE /mcp`（Streamable HTTP，有状态会话 `Mcp-Session-Id`，`enableJsonResponse=true` 单 JSON 响应，长耗时工具不受 Node 默认 5 分钟请求超时限制）；`GET /healthz`；供 CLI 使用的 `/api/status|probe|connect|disconnect|adapters|cache|shutdown`。
- stdio：stdout 仅承载 MCP 消息，日志写 stderr 与 `run/logs/`。

### 7.3 CLI 用法

```powershell
node src/index.js probe 127.0.0.1:25570                  # 只探测并打印路由决策/证据（不保持连接）
node src/index.js connect 127.0.0.1:25570 --username Bot # 委托给运行中的 serve（无 serve 时进程内一次性连接并自动断开；--stay 保持）
node src/index.js status                                 # 会话状态/能力/适配器/缓存/HeadlessMC 可用性
node src/index.js disconnect [--keep-client]             # 断开；headlessmc 默认停止客户端+headlessmc-mcp
node src/index.js adapters                               # 列出模式和已注册适配器
node src/index.js cache [--clear]                        # 查看/清空按服务器缓存
node src/index.js doctor                                 # 环境自检
# 指定模式：
node src/index.js connect 127.0.0.1:25571 --mode headlessmc
node src/index.js connect 127.0.0.1:25572 --mode adapted:azalea-bridge
node src/index.js probe 127.0.0.1:25574                  # 自研 minecraftagentmux-compat 服 → adapted:minecraftagentmux-compat
node src/index.js connect 127.0.0.1:25574 --mode adapted:minecraftagentmux-compat --stay
node src/index.js connect 127.0.0.1:25570 --mode mineflayer --force-probe
```

推荐 AI 使用流程：`mc_status`（空闲/连接状态）→ `mc_probe`（可选，查看决策与证据）→ `mc_connect {hostPort:"host:port"}`（auto；或手动 `mode`）→ `mc_state` / `mc_observe` / `mc_screen` → 连接 `adapted:minecraftagentmux-compat` 时可用 `mc_chat "/mcagent status|payloads|menu|nearby…"` 获取结构化 JSON，用 `mc_screen`/`mc_click {slot}` 操作标准 9x6 箱子菜单 → 动作（`mc_move`/`mc_look`/`mc_interact`/`mc_click`/`mc_set_text`/`mc_press_key`/`mc_chat`）→ `mc_disconnect`。

---

## 8. 统一 MCP 工具清单（26 个）

所有工具返回 `structuredContent` + `content[0].text`（同一份 JSON）；失败返回 `isError:true` + `{ok:false,error:{code,message,mode?,backend?,details?}}`。每个动作/观察结果都带 `mode`/`backend`（部分带 `adapter`）。

| 工具 | 参数（主要） | 说明 |
|---|---|---|
| `mc_status` | —（只读） | 会话（mode/backend/adapter/host/port/inWorld/实例/PID/capabilities）、适配器列表、缓存摘要、HeadlessMC 可用性；空闲时也可用 |
| `mc_probe` | `host?`/`port?`/`hostPort?`、`mode?`、`version?`、`loginProbe?`、`useCache?`、`ignoreExpiry?` | SLP 分类 + 真实协议登录探测 + 路由决策与证据；不保持连接；不启动任何客户端（headlessmc 仅决策） |
| `mc_connect` | `host?`/`port?`/`hostPort?`、`mode?=auto\|mineflayer\|adapted:<id>\|headlessmc`、`username?`、`version?`、`auth?`、`forceProbe?`、`useCache?`、`loginProbe?`、`timeoutMs?`、`clientMods?: string[]` | 智能路由并连接；返回 `mode/backend/adapter/fromCache/processModel/decision/evidence/capabilities/info`；缓存失败自动重探测一次 |
| `mc_disconnect` | `keepClient?: boolean` | 断开；headlessmc 默认 `stop_instance`（优雅 quit，失败才 force）→ 等退出 → 关闭 headlessmc-mcp 子进程；`keepClient=true` 只离开服务器 |
| `mc_adapters` | — | 列出模式与适配器（id、检测规则、后端、钩子、备注） |
| `mc_cache` | `clear?: boolean` | 查看/清空按服务器缓存（清空时返回 `cleared:true`） |
| `mc_state` | — | 当前玩家/世界状态（mineflayer：位置/朝向/血量/饥饿/XP/维度/时间/天气/持物/玩家；headlessmc：归一化指标 + 原始 `metrics`） |
| `mc_observe` | `radius?`(2..16, 8)、`entityRadius?`、`includeBlocks?`、`includeEntities?`、`includeInventory?`、`chatLimit?`、`includeRender?`、`renderMs?` | 组合观察；mineflayer：state+附近方块+实体+背包+聊天；headlessmc：state+当前 GUI+`renderedText`（HUD/聊天） |
| `mc_screen` | — | 当前界面：headlessmc 返回 GUI 元素树；mineflayer 返回容器窗口槽位（`screen` 规范化为 `minecraft:<type>`，如 `minecraft:generic_9x6`；槽位 item 含 `slot/name/displayName/customName?/count`；无界面 `screen:null`） |
| `mc_screenshot` | `save?`、`name?` | 返回 `image/png` content（若可用）；mineflayer 一律 `UNSUPPORTED_BY_MODE`；headlessmc 尝试 HMC `screenshot`，无头模式返回带 HMC 原始说明的 `UNSUPPORTED_BY_MODE` |
| `mc_chat` | `message`（≤256 单行，`/` 开头为命令） | 所有模式可用；mineflayer `bot.chat`，headlessmc `chat`；连接 `adapted:minecraftagentmux-compat` 时可用 `/mcagent status|help|version|payloads|sessions|players|where|nearby|menu|reset` 获取 `[mcagent:json]` 结构化回复 |
| `mc_move` | `forward?`(-1..1)、`strafe?`(-1..1，正=左)、`jump?`、`sprint?`、`sneak?`、`ticks?`、`durationMs?`、`yaw?`、`pitch?` | mineflayer：真实物理控制并返回位移；headlessmc：`key` 按住/释放并返回 `get_state` 位置差 |
| `mc_look` | `yaw?`、`pitch?` 或 `x?/y?/z?` | mineflayer/adapted 可用；headlessmc 返回 `UNSUPPORTED_BY_MODE` |
| `mc_interact` | `action`=`use_item\|use_block\|dig_block\|break_block\|place_block\|attack_entity\|switch_hotbar\|respawn\|drop_item` + 各动作参数（`x/y/z`、`face`、`entityId`/`type`/`radius`、`slot`、`holdTicks`、`offhand`、`all`、`timeoutMs`） | mineflayer/adapted 可用；headlessmc 返回 `UNSUPPORTED_BY_MODE` |
| `mc_click` | `elementId?`/`id?`（headlessmc GUI 元素）、`slot?`（mineflayer 槽位）、`button?`、`mode?` | headlessmc：点击按钮/控件并返回新 screen；mineflayer：`clickWindow` 点击背包/容器槽位（`adapted:minecraftagentmux-compat` 的 `/mcagent menu` 标准 9x6 菜单槽位 0–5/8/53 为动作槽，点击后返回新 screen 并在聊天回 JSON 回执） |
| `mc_set_text` | `elementId?`/`id?`、`text` | headlessmc GUI 文本框；mineflayer `UNSUPPORTED_BY_MODE` |
| `mc_press_key` | `key`（如 `escape`、`enter`、`e`、`t`、`key w -indefinite`） | headlessmc 原生按键；mineflayer `UNSUPPORTED_BY_MODE` |
| `mc_game_command` | `command`、`timeoutSeconds?` | headlessmc 执行 HMC-Specifics 原始命令（`render`/`metrics`/`key`/`respawn`/`screenshot` …）；mineflayer `UNSUPPORTED_BY_MODE` |
| `mc_wait` | `ms?` 或 `ticks?` | 等待并返回最新 state |
| `mc_logs` | `lines?`、`filter?`（正则，headlessmc） | mineflayer：聊天/系统消息环形缓冲；headlessmc：`instance_log` + headlessmc-mcp stderr |
| `mc_backend_raw` | `tool`、`args?`（仅允许白名单内的 headlessmc-mcp 工具） | 直通 `get_state/get_screen/click/set_text/press_key/chat/connect/disconnect/wait_for/game_command/instance_log/list_instances/hmc/...` |
| `mc_goto` | `x?`/`y?`/`z?`、`target?`/`player?`/`entityId?`/`type?`、`range?`、`goal?=near\|xz\|block`、`timeoutMs?`、`waitMs?`、`stuckMs?` | 高层寻路（详见 5.5）：协议 bot 用 pathfinder（挖穿/垫脚/绕路/卡住恢复/危险中止）；headlessmc 发 Baritone `#goto` |
| `mc_mine` | `block?`/`blocks?`、`x?`/`y?`/`z?`、`from?`/`to?`、`count?`、`max?`、`radius?`、`all?`、`collect?`、`legitMine?`、`timeoutMs?`、`waitMs?` | 高层挖掘并收集；协议 bot 支持方块/坐标/区域，headlessmc 支持方块+数量（Baritone `#mine`） |
| `mc_follow` | `target?`/`player?`/`username?`、`entityId?`、`type?`、`stopDistance?`/`distance?`、`once?`、`timeoutMs?`、`waitMs?` | 跟随玩家/实体；协议 bot 动态 GoalFollow，headlessmc `#follow player\|entity` |
| `mc_stop` | `taskId?`、`cancelReason?` | 取消导航任务并释放控制（headlessmc 同时发 `#stop`） |
| `mc_path` | `taskId?`、`probe?` | 任务/路径状态；headlessmc 额外解析 `#proc`/`#eta` |

### 错误码（节选）

`INVALID_ARGS`、`SERVER_UNREACHABLE`、`CONNECT_FAILED`（details 带 `stage/reason/logs/routing`）、`NOT_CONNECTED`、`NOT_IN_WORLD`、`UNSUPPORTED_BY_MODE`（带 `capability/supported/capabilities`）、`MODE_NOT_AVAILABLE`、`MODE_UNSUPPORTED`、`HEADLESSMC_UNAVAILABLE`、`HEADLESSMC_LAUNCH_FAILED`、`ACTION_FAILED`、`TIMEOUT`、`BACKEND_ERROR`。

导航失败还会在 `error.details.reason` 给出稳定原因码：`ARRIVED`、`NO_PATH`、`NO_LOCATIONS`、`STUCK`、`TIMEOUT`、`CANCELLED`、`DEATH`、`DANGER_LOW_HEALTH`、`DANGER_LAVA`、`DANGER_DROWNING`、`TARGET_NOT_FOUND`、`TARGET_LOST`、`DISCONNECTED`、`PARTIAL`、`BARITONE_UNAVAILABLE`、`WARMUP_REQUIRED`、`INTERNAL_ERROR`（实现见 `src/core/nav-guard.js` 的 `NAV_REASONS`）。

---

## 9. 配置与覆盖

`config/servers.json`（初始内容见文件）：

```jsonc
{
  "defaults": { "mode": "auto", "username": "AgentBot", "auth": "offline", "version": null },
  "headlessmc": {
    "runtime": "auto",                 // auto | exe | jar
    "mcVersion": "1.21.1", "loader": "neoforge", "profile": "mc-agent-neoforge",
    "jvmArgs": "-Xms256M -Xmx1536M", "launchTimeoutSeconds": 600, "connectTimeoutSeconds": 180,
    "offline": true, "headless": true, "keepClientOnDisconnect": false
    "baritone": {                      // 官方 Baritone 1.21.1 NeoForge mod（客户端 mod jar）
      "enabled": true, "install": true,
      "jar": "cache/baritone/baritone-standalone-neoforge-1.11.3.jar",
      "bridgeJar": "client-mods/baritone-bridge/build/mcagent_baritone_bridge-0.1.0.jar"
    }
  },
  "navigation": {                      // 协议 bot 导航 guard（可选覆盖）
    "guard": { "dangerHealth": 6, "drowningOxygen": 6, "stuckMs": 6000, "maxStuckRecoveries": 3,
               "damageWindowMs": 5000, "damageWindowMax": 9 },
    "scaffolding": { "min": 8, "budgetMs": 2200 },
    "pathfinder": { "thinkTimeoutMs": 10000, "tickTimeoutMs": 50 }
  },
  "servers": {
    "127.0.0.1:25570": { "mode": "auto", "username": "AgentBot" },
    "127.0.0.1:25571": { "mode": "auto", "clientMods": ["servers/mods-build/rollinggate-required.jar"] },
    "127.0.0.1:25572": { "mode": "auto" },
    "127.0.0.1:25573": { "mode": "auto" },
    "127.0.0.1:25574": {
      "mode": "auto",
      "clientMods": ["servers/mods-build/rollinggate-required.jar", "servers/mods-build/mcagent-testmod-0.1.0.jar"]
    }
  }
}
```

- 按服务器键：`"host:port"`（也支持仅 `"host"` 与 `"*"` 兜底）；可用字段：`mode`、`username`、`version`、`auth`、`clientMods`（headlessmc 模式下复制到客户端 profile `mods/` 的 jar 路径数组，相对项目根或绝对路径；注意客户端 profile 的 mods 目录会被复用，强制 headlessmc 连接 25574 测试后应移除其中 `mcagent-testmod-0.1.0.jar` 再连 25571，测试脚本已自动处理）、`headlessmcProfile`（可为不同服务器指定独立 profile）、`note`。
- 25574 的 `clientMods` 只用于「强制 `mode=headlessmc` 验证真实 NeoForge 客户端也能连」时自动复制服务端所需模组；`mode=auto`（默认）会因 SLP 标记直接路由 `adapted:minecraftagentmux-compat`，不会读取/使用 `clientMods`，也不启动客户端。
- **手动覆盖优先级**：工具参数 `mode` > `servers["host:port"].mode` > `defaults.mode` > `auto`。
- 环境变量（主要）：`MC_AGENT_PORT`(8767)、`MC_AGENT_HOST`、`MC_AGENT_URL`（CLI 委托目标）、`MC_AGENT_MODE`、`MC_AGENT_USERNAME`、`MC_AGENT_VERSION`、`MC_AGENT_AUTH`、`MC_AGENT_CACHE_TTL_MS`、`MC_AGENT_LOGIN_PROBE`、`MC_AGENT_PING_TIMEOUT_MS`、`MC_AGENT_PROBE_TIMEOUT_MS`、`MC_AGENT_SERVERS_FILE`、`MC_AGENT_HMC_HOME`、`MC_AGENT_HMC_BIN`、`MC_AGENT_HMC_JAR`、`MC_AGENT_HMC_RUNTIME`、`MC_AGENT_HMC_VERSION`、`MC_AGENT_HMC_LOADER`、`MC_AGENT_HMC_PROFILE`、`MC_AGENT_HMC_JVM_ARGS`、`MC_AGENT_HMC_LAUNCH_TIMEOUT`、`MC_AGENT_HMC_CONNECT_TIMEOUT`、`MC_AGENT_HMC_EXTRA_MODS`（分号分隔）、`MC_AGENT_HMC_KEEP_CLIENT`、`MC_AGENT_HEADLESSMC_ENABLED`、`MC_AGENT_LOG_LEVEL`、`MC_AGENT_BARITONE_ENABLED`、`MC_AGENT_BARITONE_INSTALL`、`MC_AGENT_BARITONE_JAR`、`MC_AGENT_BARITONE_BRIDGE_JAR`、`MC_AGENT_NAV_DANGER_HEALTH`、`MC_AGENT_NAV_DROWNING_OXYGEN`、`MC_AGENT_NAV_STUCK_MS`、`MC_AGENT_NAV_MAX_STUCK_RECOVERIES`、`MC_AGENT_NAV_DAMAGE_WINDOW_MS`、`MC_AGENT_NAV_DAMAGE_WINDOW_MAX`、`MC_AGENT_NAV_SCAFFOLD_MIN`、`MC_AGENT_NAV_SCAFFOLD_BUDGET_MS`、`MC_AGENT_NAV_THINK_TIMEOUT_MS`、`MC_AGENT_NAV_TICK_TIMEOUT_MS`。
- 缓存文件：`run/state/server-cache.json`（可用 `MC_AGENT_CACHE_FILE` 改路径）。
- `config/servers.json` 中 `127.0.0.1:25565` 的 `note` 已更新：正式 `playground/server/mods/` 已换用 `minecraftagentmux-compat-0.2.1.jar`（旧 `mcagent-compat-*.jar` 已移除），服当前处于停止状态（验证后已停止）；启动后 auto→`adapted:minecraftagentmux-compat`（部署与验证见 4.5.1）。

---

## 10. 实测证据

> 说明：10.1–10.7 为改名前的历史实测记录（2026-12-17 0.2.0 构建与更早 0.1.0；当时旧名 `mc-agent`/`mcagent-compat`）。其中版本号/jar 名按当前统一命名写作 0.2.1/MinecraftAgentMux-Compat，但对应历史报告文件仍保留原名与旧内容；2026-12-17 改名后的回归结果汇总见 10.8。

既有 v0.1.0 一键验收（2026-12-17，本机；`run-all` 覆盖除单独真实客户端验证外的全部步骤）：

```powershell
node scripts/servers.mjs start all      # 或由 run-all 自动启动
node test/e2e/run-all.mjs               # 单元 → stdio → vanilla → adapted → minecraftagentmux-compat → headlessmc → stop servers → cleanup
```

结果：**PASSED**（`evidence/results/e2e-summary.json`、`evidence/results/cleanup.json`）：

| 步骤 | 结果 | 报告 / 日志 |
|---|---|---|
| 单元测试（0.2.1 回归） | **34/34**（probe 9、router 22、cache/compat 3；新增 data map 拒绝分类、强制 data map 回退、minecraftagentmux-compat 模组服 recipe bypass 预匹配、1.21.1 recipe 帧丢弃测试） | `evidence/logs/unit-tests.log` |
| stdio 传输冒烟（官方 SDK `StdioClientTransport`） | **11/11**（tools/list=21、idle status、probe→mineflayer、connect、state、observe、chat、disconnect；服务端日志记录 `StdioBot joined/left`） | `evidence/results/e2e-stdio-smoke.json`、`evidence/logs/e2e-stdio-smoke.log` |
| **场景 1：vanilla 1.21.1（25570，0.2.1 回归）** | **37/37** | `evidence/results/e2e-vanilla.json` |
| **场景 2：适配模式（25572 签名 / 25573 显式标记，0.2.1 回归）** | **44/44** | `evidence/results/e2e-adapted.json` |
| **场景 3：minecraftagentmux-compat 自研 mod（25574，0.2.1 回归）** | **69/69** | `evidence/results/e2e-minecraftagentmux-compat.json`、`evidence/logs/e2e-minecraftagentmux-compat.log` |
| **场景 4：HeadlessMC 回退（25571，既有 0.1.0 证据；0.2.1 未重跑耗内存全套）** | **43/43** | `evidence/results/e2e-headlessmc.json` |
| **场景 6（0.2.1 新增）：19 模组 playground 副本服（25575，NeoForge 21.1.268）** | **71/71** | `evidence/results/e2e-playground-registry.json`、`evidence/logs/playground-registry-test-server.log`、`evidence/screenshots/playground-registry-menu-screen.json` |
| **附加：真实 NeoForge 客户端连 minecraftagentmux-compat 服（25574，强制 `mode=headlessmc`，0.1.0 既有）** | **12/12**（单独脚本，不在 run-all 默认流程内，避免重复启动客户端） | `evidence/results/e2e-mcagent-compat-client.json`（历史文件名）、`evidence/logs/e2e-mcagent-compat-client.log` |
| 路由矩阵汇总 | 5 条实测决策（vanilla / neoforge-bot-compat / azalea-bridge / **minecraftagentmux-compat** / headlessmc） | `evidence/results/route-matrix.json` |
| 清理校验（0.2.0 历史） | 既有：端口 8767/25570–25574 全部关闭；Java 进程 0；headlessmc 进程 0。0.2.0 副本测试：临时 MCP 端口 8791–8794 与 25570–25575/25595 全部关闭，无 headlessmc 进程，当时正式服 25565/pid 23320 存活且 mods 仍为 0.1.0；改名回归后的清理见 10.8 | `evidence/results/cleanup.json`、`evidence/results/cleanup-registry-test.json`、`evidence/results/cleanup-minecraftagentmux-rename.json` |
| **Baritone 导航自动 e2e（2026-12-18）** | **e2e-nav 37/37**（协议 bot：跨地形 goto / 石墙挖穿 / 垫脚高台 / NO_PATH / stop / 低血中止 / 挖掘收集 / follow）、**e2e-baritone-client 32/32**（真实客户端：Baritone 1.11.3 + 桥，#goto / #mine / #follow / #stop / #proc） | `evidence/results/e2e-nav.json`、`evidence/results/e2e-baritone-client.json`、`evidence/logs/e2e-nav.log`、`evidence/logs/e2e-baritone-client.log`、`evidence/logs/baritone-client-e2e-latest.log` |
| **Baritone 导航回归 + 单测（2026-12-18）** | unit **52/52**（probe 9 / router 22 / cache-compat 3 / nav 18）；vanilla **37/37**、adapted **44/44**、minecraftagentmux-compat **69/69**；独立 MCP 8790–8792/8795/8796 与缓存；清理后 25570–25574/8790–8796 全关、0 Java/HeadlessMC | `evidence/results/nav-regression-summary.json`、`evidence/results/e2e-vanilla.json`、`e2e-adapted.json`、`e2e-minecraftagentmux-compat.json`、`evidence/logs/unit-tests-nav-session.log` |

### 10.1 场景 1：vanilla → 自动选 `mineflayer`，不启动游戏客户端

- 探测：SLP `version="1.21.1" protocol=767`；Mineflayer 登录探测 `joined@spawn 529ms` → 决策 `mode=mineflayer, backend=mineflayer, adapter=null`，原因 *"vanilla server accepted the Mineflayer protocol login probe … → direct protocol bot, no game client"*。
- 连接：`mc_connect {hostPort:"127.0.0.1:25570", username:"MCPBot"}` → `mode=mineflayer, fromCache=true, connectDurationMs=521, processModel.launchesGameClient=false`。**进程表证据**：连接前后 `javaCount=3→3`（仅 3 个测试服务器 JVM：vanilla + 2 个 NeoForge），`headlessmc` 进程 0；服务器日志出现 `MCPBot joined the game`。
- `mc_state`：`(68.5, 67, -61.504)`，health 20，`minecraft:overworld`，`serverBrand=vanilla`。
- `mc_observe {radius:6}`：state + 附近方块 360 个非空气（`sand/grass_block/dirt/sandstone`）+ 实体 + 背包 + 聊天。
- `mc_chat`：`hello from MinecraftAgentMux vanilla e2e` 出现在服务器日志 `<MCPBot> …`；`/list` 命令回复（`players online`）被 `mc_logs` 聊天缓冲捕获。
- `mc_move {forward:1, ticks:20, sprint:true, jump:true}`：位移 **5.577 格**（968 ms，真实物理 Δy=+0.252）；`mc_look {yaw:90,pitch:12}` → `yaw=90, pitch=12`；`mc_interact switch_hotbar 3` 生效且 `mc_observe.inventory.selectedSlot=3`。
- 不支持能力：`mc_screenshot` → `isError UNSUPPORTED_BY_MODE`（`mode=mineflayer, backend=mineflayer`）；`mc_press_key`、`mc_game_command` 同样返回结构化 `UNSUPPORTED_BY_MODE`；越界 `mc_interact use_block` 返回 `ACTION_FAILED` 而非崩溃。
- 断开后服务器日志 `MCPBot left the game`；进程计数恢复基线。

### 10.2 场景 2：适配模式（NeoForge + 服务端兼容 coremod → 协议 bot 直连，不起客户端）

测试服务器：NeoForge 21.1.248 + `rollinggate-required.jar`（必须客户端安装的 payload 模组）+ `azalea-bridge-2.5.0.jar`。作为对照，**未打 coremod 的 25571 会拒绝协议 bot**（`modded-reject`，NeoForge 原文 *"You are trying to connect to a server that is running NeoForge, but you are not. Please install NeoForge Version: 21.1.248…"*），证明拒绝确实由模组/协商导致。

- **A) 签名检测（25572，MOTD 无标记）**：
  - `mc_probe` → `mode=adapted:neoforge-bot-compat, backend=mineflayer, adapter=neoforge-bot-compat`；证据：`status.isModded=true` + 登录探测 `joined@spawn` + *"modded server family=neoforge … server-side compat or no client-required components"*；服务器日志含 `[AzaleaBridge] v2.5.0 loaded`、`Patching NetworkComponentNegotiator.negotiate()`、`negotiate() patched: 4 return point(s)`。
  - `mc_connect {username:"AdaptBot"}` → `mode=adapted:neoforge-bot-compat, fromCache=true, connectDurationMs=870`；**进程表证据**：连接前后 `javaCount=3→3`、`headlessmc=0`（未启动客户端）；服务器日志 `AdaptBot joined the game`。
  - `mc_state`：位置 `(73.5, 69, -40.36)`，`serverBrand=neoforge`；`mc_observe` 有真实方块；`mc_chat` 进入服务器日志；`mc_move` 在 1 个朝向受阻后换向成功移动 **2.989 格**（20 ticks）；`mc_look yaw=180` 生效；`mc_screenshot` → `UNSUPPORTED_BY_MODE` 且 `mode=adapted:neoforge-bot-compat`。
- **B) 显式标记（25573 = `marker-proxy` → 25572）**：测试用 TCP 代理只在 SLP 状态响应里注入 ` [minecraftagentmux:adapter=azalea-bridge]`，登录/游戏字节原样转发。`mc_probe` → `mode=adapted:azalea-bridge, adapter=azalea-bridge`，证据含 `explicit adapter marker: azalea-bridge` + 登录探测 `joined`；`mc_connect {username:"MarkerBot"}` → `adapted:azalea-bridge` 成功进服、聊天进服务器日志、`javaCount` 不变、`headlessmc=0`；断开后 `MarkerBot left the game`。
- **C) 手动覆盖 / 缓存 / 失败诊断**：
  - `mc_probe {mode:"adapted:azalea-bridge"}` / `{mode:"mineflayer"}` / `{mode:"headlessmc"}` 均返回 `override=true` 和手动原因；非法模式 `warp-drive` → `INVALID_ARGS`。
  - 在未适配的 25571 上强制 `mode=mineflayer` → `CONNECT_FAILED`，错误包含 NeoForge 拒绝原文、`mode/backend`、`details.routing`，且无任何 Java/HeadlessMC 残留，agent 保持空闲。
  - 缓存：`mc_probe useCache=true` 返回 `cached=true`；`mc_cache` 记录 `25572→adapted:neoforge-bot-compat`、`25573→adapted:azalea-bridge`；`clear:true` 后清空。

### 10.3 场景 3：minecraftagentmux-compat 自研 mod（NeoForge 25574 → 协议 bot 直连，不起客户端）

测试服务器：NeoForge 21.1.248 + `rollinggate-required.jar`（必需客户端 payload）+ `mcagent-testmod-0.1.0.jar`（必需 `mcagent_test:sync`/`hello` + 登录/周期发送 clientbound payload）+ `minecraftagentmux-compat-0.2.1.jar`；MOTD 原为 `MinecraftAgentMux local NeoForge compat test`，mod 启动时自动追加 `[minecraftagentmux:adapter=minecraftagentmux-compat]`。报告：`evidence/results/e2e-minecraftagentmux-compat.json`（0.2.1 回归 **69/69**）、完整日志 `evidence/logs/neoforge-mcagent-server.log`、菜单窗口快照 `evidence/screenshots/minecraftagentmux-compat-menu-screen.json`。

- **启动/标记**：服务端日志含 `[minecraftagentmux-compat] v0.2.1 ready: adapterId=minecraftagentmux-compat marker=[minecraftagentmux:adapter=minecraftagentmux-compat]`；`mc_probe 25574` 的 Ping 原始 JSON 含 `description: "MinecraftAgentMux local NeoForge compat test\n[minecraftagentmux:adapter=minecraftagentmux-compat]"`、`isModded:true`。
- **探测（auto）**：`mc_probe` → `mode=adapted:minecraftagentmux-compat, backend=mineflayer, adapter=minecraftagentmux-compat`；证据链：SLP `isModded=true` + `explicit adapter marker: minecraftagentmux-compat` + `Mineflayer login probe: joined at stage spawn (2327ms)` + adapter 证据（`modded server family=neoforge admitted by the minecraftagentmux_compat mod (vanilla-protocol connection path)`、`protocol login probe succeeded`）；probe 阶段已安装 modded `declare_recipes` 丢弃（`events` 含 `adapter minecraftagentmux-compat installed`）。探测不启动任何进程。
- **连接（auto，无客户端）**：`mc_connect {username:"CompatBot"}` → `mode=adapted:minecraftagentmux-compat, adapter=minecraftagentmux-compat, fromCache=true, connectDurationMs=1224, processModel.launchesGameClient=false`；**进程表证据**：连接前后 `javaCount` 不变、`headlessmcCount=0`；服务端日志 `CompatBot joined the game` 且 `[minecraftagentmux-compat] vanilla-protocol player joined: CompatBot ... compatBypass=true skippedRequiredComponents=...`；`mc_state.recipeBypass={enabled:true, skippedPackets:1}`。
- **state/observe/chat/动作**：`mc_state` 位置 `(55.5, 64, -67.082)`、`serverBrand=neoforge`；`mc_observe {radius:6}` 有真实方块/实体/背包/聊天；`mc_chat "hello from minecraftagentmux-compat e2e"` 进入服务端日志；`mc_move {forward:1, jump:true, ticks:20}` 位移 **3.072 格**（1015ms）；`mc_look yaw=180` 生效；`mc_interact switch_hotbar 3` 生效；`mc_screenshot` → 结构化 `UNSUPPORTED_BY_MODE`（`mode=adapted:minecraftagentmux-compat, backend=mineflayer`）。
- **结构化命令**（`mc_chat "/mcagent …"` + `mc_logs` 解析 `[mcagent:json]`）：
  - `/mcagent status`：`mod=minecraftagentmux_compat, version=0.2.1, adapter=minecraftagentmux-compat, marker=[minecraftagentmux:adapter=minecraftagentmux-compat]`，`config.admitVanillaClients=true` 且三个新开关均 true；`stats={compatJoins:2, configNegotiationBypasses:2, requiredComponentSkips:8, dataMapNegotiationsBypassed:0, mandatoryDataMapsSkipped:0, extensibleEnumChecksBypassed:0, customFeatureFlagChecksBypassed:0, clientboundPayloadsDropped:3, ...}`（含 probe + CompatBot 两次 vanilla 加入）；`sessions` 含 `CompatBot` 且 `compatBypass=true`。
  - `/mcagent help` 返回命令清单与 `menuLayout`；`/mcagent version`（0.2.1）、`datamaps`（config 三个新开关 true、`skipped=[]`、`extensibleEnums=[]`）、`where`（坐标/维度/血量/延迟/compat=true）、`players`（CompatBot `compat=true`）、`nearby 2`（`nonAir>0` + `topBlocks`）、`sessions` 均返回预期 JSON。
  - `/mcagent payloads`：紧凑列表 `requiredComponents` 记录 4 个被跳过的必需模组通道 `mcagent_test:sync`、`mcagent_test:hello`、`rolling_gate:server_rules_sync`、`rolling_gate:server_rules_hello`；`outbound` 记录被丢弃的 `mcagent_test:sync`；同时包含 `dataMaps/extensibleEnums/customFeatureFlags`（本最小测试服为空）。
- **入站模组 payload 安全忽略**：测试脚本用第二个协议 bot `InboundBot`（直连 Mineflayer）发送已注册的必需 serverbound payload `mcagent_test:hello`（空 body）→ 未被断开；服务端日志 `[minecraftagentmux-compat] ignored unsupported serverbound mod payload mcagent_test:hello ...`；`/mcagent payloads` 的 `inbound` 出现 `mcagent_test:hello`，`serverboundPayloadsIgnored >= 1`。
- **标准容器窗口（`minecraft:generic_9x6`）**：
  - `/mcagent menu` 返回 `{action:"menu_opened", windowId:1, menuType:"minecraft:generic_9x6", title:"MinecraftAgentMux-Compat", layout}`；`mc_screen` 返回 `screen:"minecraft:generic_9x6"`、`title:"MinecraftAgentMux-Compat"`、`slots.length=90`。
  - 槽位读取：0=`book` customName `action: status`、1=`paper action: players`、2=`compass action: nearby`、3=`barrier action: payloads`、4=`clock action: refresh`、5=`nether_star action: sessions`、8=`apple action: give_apple`、9=`emerald "compat: joins=..."`、17=`map "adapter: minecraftagentmux-compat"`、53=`barrier action: close`；18+ 显示被跳过载荷 Top 列表。
  - 点击动作：点展示槽 9 → 物品仍在槽内（只读）；`mc_click slot=4` → 返回 `action:"refresh"` JSON ack 且 `mc_screen` 槽 13 `menu_clicks>=1`；`mc_click slot=0` → 返回完整 status JSON；`mc_click slot=8` → ack `{action:"give_apple", applesGiven:1}`，`mc_observe` 背包苹果数 **1→2**（`invAfterItems: apple x2`）且窗口槽 15 显示 `apples_given=1`；`mc_click slot=53` → ack `{action:"close"}` 且随后 `mc_screen.screen=null`。完整窗口快照见 `evidence/screenshots/minecraftagentmux-compat-menu-screen.json`。
- **重复 payload 丢弃与日志去重**：testmod 每 100 tick 向玩家发送 `mcagent_test:sync`；测试中 `outbound` 的 `mcagent_test:sync` 计数增至 6、`clientboundPayloadsDropped=6`，但服务端日志中 `dropped unsupported clientbound mod payload mcagent_test:sync` **恰好 1 次**（首次 INFO，后续静默计数），`bypassing required network component mcagent_test:sync` 也恰好 1 次（多次登录只记首次）。
- **健康检查**：服务端日志无 `UnsupportedOperationException`、`ReportedException`、`Encountered an unexpected exception`、`Ticking entity`、`NullPointerException` 或 crash；断开后 `CompatBot left the game`，`mc_status` 空闲，`mc_probe` 仍可路由 `adapted:minecraftagentmux-compat`（服务端存活）。
- **覆盖/缓存/对照**：`mode=adapted:minecraftagentmux-compat` 覆盖 `override=true` 且无 warning；`mode=mineflayer`/`headlessmc` 覆盖正常；缓存记录 `127.0.0.1:25574→adapted:minecraftagentmux-compat`，`useCache=true` 命中；**未装 compat mod 的 25571** 仍 `failureKind=modded-reject`（原文 *"…Please install NeoForge Version: 21.1.248…"*），自动路由回退 `headlessmc`；缓存末尾清空。

### 10.4 场景 4：HeadlessMC 回退（NeoForge 25571，未打兼容 coremod）

- 探测：`mc_probe` → `mode=headlessmc, backend=headlessmc`；证据：`status.isModded=true` + Mineflayer 登录 `rejected@configuration`、`failureKind=modded-reject`、原因含 *"You are trying to connect to a server that is running NeoForge, but you are not. Please install NeoForge Version: 21.1.248…"*；原因 *"… → fallback to real headless client via HeadlessMC"*。探测本身不启动任何进程。
- `mc_connect {hostPort:"127.0.0.1:25571"}`（自动；`fromCache=true`）→ `mode=headlessmc`；`processModel={launchesGameClient:true, gamePid:26188, instance:"1", hmcMcpPid:13720}`；`connectDurationMs=37349`（`launch_client` 32012 ms 含加载 profile/模组/进标题界面；随后 `connect+wait_for in_world` 与等待 world 加载完成）。**进程表证据**：连接后 `javaPids` 由 3 个变为 4 个且包含 `26188`（真实游戏 JVM），`headlessmc-mcp-windows-x64.exe` 进程 1 个；未适配服务器日志出现 `Offline joined the game`。
- 客户端 profile：`.hmc-home/xdg-data/headlessmc/client/mc-agent-neoforge/mods/` 含 `hmc-specifics-1.21.1-3.0.1-neoforge-release.jar`、`hmc-mcp-bridge.jar`、`rollinggate-required.jar`（由 `config/servers.json` 的 `clientMods` 自动复制；真实客户端需要与服务端相同的必需模组）。
- `mc_state`：`playerName=Offline`、`position=(58.5, 67, -20.708)`、`health=20`、`dimension=minecraft:overworld`、`serverAddress=127.0.0.1:25571`、`serverBrand=neoforge`、`clientFps=57`、`players` 含本人。
- 屏幕/画面：
  - `mc_screen` 在世界中 `screen:null`；`mc_press_key "e"` → `InventoryScreen`（`mc_screen` 返回 47 个元素：Slot/ImageButton，含 id/x/y/w/h → `evidence/screenshots/headlessmc-inventory-screen.json`）；`escape` 关闭。
  - `mc_press_key "escape"` → `PauseScreen`（`evidence/screenshots/headlessmc-pause-screen.json`）；`mc_click` 点击 `Back to Game` 按钮 → 新 screen 为 `null`（回到世界）。
  - `mc_press_key "t"` → `ChatScreen`（暴露 textField）；`mc_set_text` 设置文本；`mc_press_key "enter"` 发送；服务器日志记录 `<Offline> chat typed via mc_set_text`。
  - `mc_observe {renderMs:500}`：state + screen + **`renderedText`**（`render` 抓取真实字体渲染文本；报告样本含 `<Offline> chat typed via mc_set_text` 与系统提示；`evidence/screenshots/headlessmc-rendered-text.txt`、`headlessmc-observe.json`）。
  - `mc_screenshot` → `isError UNSUPPORTED_BY_MODE`，消息 *"Screenshot is unavailable in HeadlessMC headless mode: LWJGL is patched so nothing is rendered, and HMC-Specifics disables its screenshot command…"*（不产生假图片；报告保留 HMC 原始输出）。
- 聊天/命令：`mc_chat` 文本进入服务器日志 `<Offline> hello from MinecraftAgentMux headlessmc e2e`；`/list` 命令回复（`players online`）出现在 `render` 文本与客户端 `latest.log`；`mc_logs` 返回真实客户端 `instance_log`。
- 移动：`mc_move` 通过 HMC `key` 按住 `w`+`space` 0.9 s，位置移动 **0.408 格**（`movedDistance=0.408`，首次朝向受阻后重试成功）；`get_state` 前后位置差为证据。
- 原始命令：`mc_game_command "render 400 -t"` 返回带坐标的渲染文本行（含聊天/HUD 文本）；`metrics tps ping players` 返回指标表；`mc_backend_raw {tool:"list_instances"}` 显示 `instance 1: ... running ... controllable`。
- 不支持能力：`mc_look`、`mc_interact` → 结构化 `UNSUPPORTED_BY_MODE`（`mode=headlessmc`）。
- 断开：`mc_disconnect` → `stopped=true, forcedKill=false`（`stop_instance` → `Exited with code 0`）；服务器日志 `Offline left the game`；**进程表**：`javaCount 4→3`、`headlessmc 1→0`；客户端 `latest.log` 含 `[CHAT]` 记录与 `Stopping!`；MCP 服务器仍可响应 idle `mc_status`。
- 补充探索记录：`evidence/results/hmc-direct-test.json`（直接后端测试：首次启动 36.9 s；`w` 键 1.2 s 移动 7.576 格；`press_key e` 打开 InventoryScreen；`render 400 -t` 捕获聊天文本）。

### 10.5 场景 5：真实 NeoForge 客户端连 minecraftagentmux-compat 服（单独验证）

`test/e2e/mcagent-compat-client.mjs`（历史报告 `evidence/results/e2e-mcagent-compat-client.json`，**12/12**）：在仅启动 25574 的情况下，经统一 MCP 强制 `mc_connect {hostPort:"127.0.0.1:25574", mode:"headlessmc", forceProbe:true}`，用 HeadlessMC 启动真实 NeoForge 1.21.1 客户端（`clientMods` 自动复制 `rollinggate-required.jar` + `mcagent-testmod-0.1.0.jar`）：

- `mode=headlessmc, backend=headlessmc, processModel.launchesGameClient=true, gamePid` 存在；进程表 `javaCount +1` 且出现 `headlessmc-mcp`。
- 服务端日志 `Offline joined the game`、`<Offline> hello from real neoforge client`；**未**出现 `[minecraftagentmux-compat] vanilla-protocol player joined: Offline`（真实客户端走 NEOFORGE 路径，不是 OTHER，说明 compat 逻辑不影响正常 NeoForge 客户端）；服务端日志出现 testmod 发送的 `mcagent_test:sync` 且无异常；真实客户端 `latest.log` 含 testmod 加载/处理记录（历史文件 `evidence/logs/headlessmc-client-mcagent-compat-latest.log`、`neoforge-mcagent-client-server.log`）。
- `mc_disconnect` 优雅停止客户端（`stopped=true`），服务端日志 `Offline left the game`，进程表恢复到基线（`javaCount` 回基线、`headlessmc=0`）。
- 测试脚本在结束时移除共享 HeadlessMC profile 中的 `mcagent-testmod-0.1.0.jar`，避免影响其它测试服（25571/25572 没有该模组）。

### 10.6 清理证据

`evidence/results/cleanup.json`（既有 0.1.0 全套）：`ports {8767, 25570, 25571, 25572, 25573, 25574} = "closed"`，`portsAllClosed=true`，`javaPids=[]`、`headlessmc=[]`。`scripts/servers.mjs stop all` 与 `stop-mcp.ps1` 均验证过。

`evidence/results/cleanup-registry-test.json`（0.2.0 历史副本测试）：临时 MCP 端口 `8791–8794`、副本服端口 `25575`/RCON `25595`、测试服端口 `25570–25574` 全部 closed；`headlessmcPids=[]`；当时 `ports[25565]="open"`、正式服 pid `23320` 存活、`playground/server/mods/` 仍只有旧 `mcagent-compat-0.1.0.jar`；副本服 pid 文件已清理，无残留 Java 测试服进程（仅正式服 JVM 存活）。

`evidence/results/cleanup-minecraftagentmux-rename.json`（2026-12-17 改名回归后）：端口 `25565/25570–25575/25585/25595/8767/8791–8793` 全部 closed；`javaPids=[]`、`headlessmc=[]`；无残留 server pid 文件；无旧 `mcagent-compat-*.jar`；6 处新 jar 副本 SHA256 全部一致 `701a71883c8a1dea1ac5e3fd28f11c2ba139f857c3d97b90286921b8a374057a`。

### 10.7 场景 6（0.2.1 新增）：19 模组 playground 副本服（强制 registry data maps / 扩展枚举支持）

测试环境：`playground/server-registry-test`（从正式 `playground/server` 复制：19 个模组、NeoForge **21.1.268**、保留 mods/config/world、排除 logs；端口 `25575`、RCON `25595`、`-Xmx1400M`），`mods/` 中换用 `minecraftagentmux-compat-0.2.1.jar`。测试脚本：`test/e2e/playground-registry.mjs`（使用独立 MCP 端口 **8791** 与独立缓存 `run/state/server-cache-playground-registry.json`，不触碰运行中的 8767 `serve` 与正式 25565 服）。报告：`evidence/results/e2e-playground-registry.json`（**71/71**）、服务端日志 `evidence/logs/playground-registry-test-server.log`、菜单快照 `evidence/screenshots/playground-registry-menu-screen.json`。

- **服务端启动/注册表检查**：日志 `[minecraftagentmux-compat] v0.2.1 ready ...`、`dataMapAdmission=true enumAdmission=true featureFlagAdmission=true`、`registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0`。5 个 mandatory data map 均为 `mekanism:chemical_attribute_*` / `chemical_solid_tag`（registry `mekanism:chemical`）；6 个扩展 clientbound 枚举为 `DamageEffects`、`Boat$Type`、`RecipeBookType`、`ItemDisplayContext`、`Rarity`(BIDIRECTIONAL)、`BiomeSpecialEffects$GrassColorModifier`。
- **探测/路由**：`mc_probe 127.0.0.1:25575` → `mode=adapted:minecraftagentmux-compat, backend=mineflayer, adapter=minecraftagentmux-compat`；SLP `isModded=true` + `[minecraftagentmux:adapter=minecraftagentmux-compat]`；登录探测 `joined@spawn 877ms`（`preProbeAdapter=minecraftagentmux-compat`，已预装 `declare_recipes` 丢弃）；不再出现 *"mandatory registry data maps"* 拒绝。
- **连接（无客户端）**：`mc_connect {username:"RegBot"}` → `adapted:minecraftagentmux-compat, fromCache=true, connectDurationMs=760, processModel.launchesGameClient=false`；进程表连接前后 `javaPids=[23320(正式服), 副本服 pid]` 完全不变、`headlessmc=0`（没有启动任何新 JVM）；服务端日志 `RegBot joined the game`、`[minecraftagentmux-compat] vanilla-protocol player joined: RegBot ... compatBypass=true ...`。
- **state/observe/chat**：`mc_state` `inWorld=true`、`serverBrand=neoforge`、`recipeBypass={enabled:true, skippedPackets:1}`；`mc_observe {radius:5}` 有非空气方块/实体/背包/聊天；`mc_chat` 文本进入服务端日志 `<RegBot> hello from minecraftagentmux-compat registry e2e`。
- **命令/统计（JSON 均在 4096 字符内可解析）**：
  - `/mcagent status`（3304 chars）：`version=0.2.1`；`config.ignoreMandatoryRegistryDataMaps/ignoreExtendedClientboundEnums/ignoreCustomFeatureFlags=true`；`stats={compatJoins:2, configNegotiationBypasses:4, dataMapNegotiationsBypassed:2, mandatoryDataMapsSkipped:10, extensibleEnumChecksBypassed:2, extensibleEnumsSkipped:12, requiredComponentSkips:752, clientboundPayloadsDropped:71, ...}`（含 probe 登录 + RegBot 两次 OTHER 连接）；`topDataMaps` 列出全部 5 个 Mekanism mandatory map（`registry=mekanism:chemical, mandatory=true`），`topExtensibleEnums` 列出扩展枚举；`sessions` 含 `RegBot compatBypass=true`；`capabilities.dataMapObservability=true`。
  - `/mcagent payloads`（2865 chars）：`dataMaps` 5 条（各 count=2）、`extensibleEnums` 6 条、`customFeatureFlags=[]`、`requiredComponents/outbound` 紧凑 Top-4；`totals` 含全部新计数器。
  - `/mcagent datamaps`（1974 chars）：`skipped=5`、`extensibleEnums=6`、`customFeatureFlags=[]`、三个 config 开关 true、`totals` 新计数器。
  - `/mcagent help`、`version`、`where`、`players`、`nearby 2` 均返回预期 JSON。
- **标准 9x6 菜单**：`/mcagent menu` 打开 90 槽 `minecraft:generic_9x6`；槽 45/46/47 分别显示 `compat: data_map_skips=10 (checks=2)`、`compat: enum_checks_bypassed=2`、`compat: feature_flag_checks_bypassed=0`；点击槽 3（payloads）返回含 `dataMaps` 的 JSON；点击槽 53 关闭窗口。
- **真实动作（受控石平台 + RCON 布置）**：`mc_move` 位移 **1.456 格**（12 ticks，607ms）；`mc_look yaw=180,pitch=5` 生效；`mc_interact dig_block` 把 `dirt` 挖成 `air`（798ms，距离 2）；`switch_hotbar slot=0` 选中 `dirt`；`mc_interact place_block` 在石头上放置 `dirt` 成功；`mc_screenshot` 返回结构化 `UNSUPPORTED_BY_MODE`。随后 ~8 秒移动/观察循环后 bot 仍在线且 `inWorld=true`。
- **日志去重/健康**：5 个 mandatory data map 的 `skipping mandatory registry data map ...` 各**恰好 1 次**（多次登录静默计数）；6 个扩展枚举的 `skipping extended clientbound enum check ...` 各恰好 1 次；`bypassing required network component` 按通道 id 无重复（752+ 唯一通道）；无 `UnsupportedOperationException`/`ReportedException`/`Encountered an unexpected exception`/`FATAL`/`Ticking entity`/`NullPointerException`/crash；无旧的 *"This server does not support vanilla clients..."* 拒绝文本；被丢弃的模组 play payload 首次按 id 记录。
- **断开/健康**：`mc_disconnect` 成功，日志 `RegBot left the game`，无新 Java/headlessmc 进程，`mc_status` 空闲；再次 `mc_probe` 仍路由 `adapted:minecraftagentmux-compat` 且登录探测 `joined`。
- **正式服未被本副本测试触碰**：改名回归时正式 `playground/server` 处于停止状态（测试开始/结束均未启动 25565），`playground/server/mods/` 已含 `minecraftagentmux-compat-0.2.1.jar` 且无旧 `mcagent-compat-*.jar`；测试只使用隔离副本 25575/RCON 25595，结束前关闭副本服与临时 MCP 进程（见 10.6/10.8）。0.2.0 历史测试时正式服曾保持运行，见 `cleanup-registry-test.json`。

### 10.8 改名回归（2026-12-17，MinecraftAgentMux-Compat 0.2.1）

本轮任务只做命名统一 + 必要重建/测试，不改功能设计；验证命令与结果：

| 验证项 | 结果 | 报告 / 日志 |
|---|---|---|
| 全套 unit tests（`probe/router/cache-compat/nav`） | **54/54**（probe 9 / router 23 / cache-compat 4 / nav 18；新增 `[minecraftagentmux:adapter=...]` marker、旧 `[mc-agent:adapter=...]`/旧 id `mcagent-compat` 别名与手动覆盖规范化测试） | `evidence/logs/unit-tests-minecraftagentmux.log` |
| `test/e2e/mcagent-compat.mjs`（25574 + 25571 对照，独立 MCP 8792 + 独立缓存） | **69/69**（auto→`adapted:minecraftagentmux-compat`、`/mcagent status` 返回 `mod=minecraftagentmux_compat, version=0.2.1, adapter=minecraftagentmux-compat, marker=[minecraftagentmux:adapter=minecraftagentmux-compat]`、菜单标题 `MinecraftAgentMux-Compat`、无客户端 JVM、25571 对照回退 headlessmc） | `evidence/results/e2e-minecraftagentmux-compat.json`、`evidence/logs/e2e-minecraftagentmux-compat.log`、`evidence/logs/neoforge-minecraftagentmux-server.log` |
| `test/e2e/playground-registry.mjs`（隔离副本 `playground/server-registry-test` 25575/RCON 25595，独立 MCP 8791 + 独立缓存） | **71/71**（auto→`adapted:minecraftagentmux-compat`、5 个 mandatory data map + 6 个扩展枚举跳过与日志去重、`/mcagent status|payloads|datamaps` + 9x6 菜单（标题 `MinecraftAgentMux-Compat`）、动作测试、25565 状态前后一致且正式服未启动、新 jar 0.2.1 且无旧 jar） | `evidence/results/e2e-playground-registry.json`、`evidence/logs/playground-registry-test-server.log`、`evidence/screenshots/playground-registry-menu-screen.json` |
| 正式 `playground/server` 25565 短暂启动 + `test/e2e/live-25565-verify.mjs`（独立 MCP 8793 + 独立缓存） | **23/23**（`[minecraftagentmux-compat] v0.2.1 ready`、`registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0`、`mc_probe`/`mc_connect(auto)`→`adapted:minecraftagentmux-compat`、协议 bot `LiveBot` 进服、无客户端 JVM、`/mcagent status` 新 mod/版本/adapter/marker 与 `sessions`/`mandatoryDataMapsSkipped>=5`、断开后清理） | `evidence/results/live-25565-minecraftagentmux.json`、`evidence/logs/playground-server-minecraftagentmux-live.log`、`evidence/logs/mcp-server-live-25565.log` |
| 清理与 jar 校验 | 端口 `25565/25570–25575/25585/25595/8767/8791–8793` 全部 closed；无 Java/HeadlessMC 残留；无残留 pid 文件；无旧 `mcagent-compat-*.jar`；6 处 `minecraftagentmux-compat-0.2.1.jar` SHA256 一致 `701a71883c8a1dea1ac5e3fd28f11c2ba139f857c3d97b90286921b8a374057a` | `evidence/results/cleanup-minecraftagentmux-rename.json` |

未在本轮重跑（原有代码路径仅命名/资源变更，未改功能）：vanilla/adapted/stdio-smoke/headlessmc/真实客户端兼容/Baritone e2e（既有证据见 `evidence/results/e2e-*.json`，其中历史文件保留旧名）；`test/e2e/run-all.mjs` 未在受限沙箱内整体重跑（会启动 5 台本地服 + 真实客户端，内存与沙箱管道限制；各必需场景已用独立端口单独通过）。

---

## 11. 已验证 / 未验证 / 已知限制（如实说明）

**已在本机端到端验证（有日志/JSON/进程表证据）：**
- vanilla 1.21.1 离线服自动路由 `mineflayer`，不启动游戏客户端（java 进程数不变），state/observe/chat/命令/移动/转向/切快捷栏/不支持能力错误/断开清理。
- NeoForge 21.1.248 + 必需 payload 模组 + `azalea-bridge-2.5.0` coremod：未适配时协议 bot 在 configuration 阶段被 NeoForge 拒绝；加 coremod 后自动路由 `adapted:neoforge-bot-compat`（签名）或 `adapted:azalea-bridge`（显式标记）并用协议 bot 直连，全程无客户端 JVM；世界数据、聊天、移动、转向、断开均正常。
- **自研 `minecraftagentmux_compat` mod（0.2.1 改名回归：25574，NeoForge 21.1.248 + rollinggate-required + mcagent-testmod）**：69/69 通过；`mc_probe`/`mc_connect(auto)` 依据 SLP `[minecraftagentmux:adapter=minecraftagentmux-compat]` 自动路由 `adapted:minecraftagentmux-compat`（协议 bot 直连，无客户端 JVM、无 headlessmc）；必需通道（rolling_gate 2 个 + mcagent_test 2 个）被记录放行；state/observe/chat/move/look/interact/switch_hotbar/`mc_screenshot` 结构化错误/断开清理均通过；`/mcagent status|help|version|payloads|datamaps|sessions|players|where|nearby` 返回可解析（<4096 字符）JSON；`/mcagent menu` 打开标准 `minecraft:generic_9x6` 90 槽窗口，`mc_screen` 读取槽位与 `customName`，`mc_click` 槽 4/0/8/53 动作生效（苹果 1→2、窗口关闭），展示槽只读；入站 `mcagent_test:hello` 被安全忽略并记录；testmod 周期 clientbound `mcagent_test:sync` 被重复丢弃计数（`outbound count=6`）且服务端日志仅首次记录（不刷屏）；`mc_state.recipeBypass={enabled:true, skippedPackets:1}`；服务端无 `UnsupportedOperationException`/`ReportedException`/crash；未装 compat mod 的 25571 仍被拒并自动回退 `headlessmc`。
- **自研 `minecraftagentmux_compat` 0.2.1 在 19 模组 playground 副本服（25575，NeoForge 21.1.268，NeoForge 21.1.248 的正式服未动）**：71/71 通过；SLP marker + probe `joined@spawn 367ms` → auto 路由 `adapted:minecraftagentmux-compat`；`mc_connect` 无客户端 JVM（java PIDs 不变、headlessmc=0）；服务端识别 5 个 mandatory registry data map（Mekanism `mekanism:chemical_attribute_*`/`chemical_solid_tag`）与 6 个扩展 clientbound 枚举，对其余非 OTHER 逻辑不作改动；协议 bot 真实 spawn 并可 state/observe/chat/move/look/dig/place/switch_hotbar，~8s 循环稳定；`/mcagent status|payloads|datamaps` 与菜单槽 3/45–47 可读取 data map/枚举计数；5 个 data map 与 6 个枚举的跳过日志按 id 各仅记录 1 次；服务端日志无严重异常/crash；断开清理与再次探测正常。
- **真实 NeoForge 客户端兼容（0.1.0 既有证据）**：强制 `mode=headlessmc` 用 HeadlessMC 启动真实 NeoForge 1.21.1 客户端（`rollinggate-required + mcagent-testmod`）连 25574 成功进服、聊天、处理 `mcagent_test:sync`；服务端未将其记录为 vanilla compat 会话（证明只影响 `ConnectionType.OTHER`）；断开后进程归零（`evidence/results/e2e-mcagent-compat-client.json` 12/12，历史文件名）。0.2.1 未重跑该耗内存场景：0.2.0/0.2.1 的三个配置任务 Mixin 同样以 `ConnectionType.OTHER` 守卫，非 OTHER 连接不进入注入分支。
- NeoForge 21.1.248 + 必需 payload 模组（无 coremod）：自动回退 `headlessmc`，HeadlessMC 无头启动真实 NeoForge 客户端（含所需客户端模组）进服；state/screen/click/set_text/press_key/chat/命令/GUI/`renderedText`/`render`/`metrics`/移动/断开清理全部通过；`mc_screenshot` 返回带 HMC 说明的结构化错误。
- HTTP Streamable 与 stdio 两种 MCP 传输均被官方 SDK 客户端驱动；`start-mcp.ps1`/`stop-mcp.ps1` 与 CLI 委托（connect/status/disconnect）验证通过。
- 单元测试覆盖（改名回归 **54/54**；原 0.2.0 为 34/34，后补 nav 18 项）：SLP 分类（vanilla/isModded NeoForge/forgeData/Forge/Youer/Paper 1.20.6/新 `[minecraftagentmux:adapter=...]` marker/旧 `[mc-agent:adapter=...]` 与旧 id `mcagent-compat` 别名）、NBT 踢出原因扁平化、失败分类（含 mandatory data map / extended enums / custom FeatureFlags 文本归为 modded-reject）、强制 data map 拒绝（配置关闭/旧 mod）回退 headlessmc、所有路由分支与手动覆盖、**minecraftagentmux-compat 显式 marker/旧别名路由、手动 `adapted:minecraftagentmux-compat`/`adapted:mcagent-compat`、modded 1.21.1 预匹配 recipe bypass**、缓存、adapter 注册、registry 优先级、recipe 帧丢弃的逐字节行为（1.20.6 **与 1.21.1** 均为 0x77，其它未知版本不生效）、Baritone 驱动/解析与导航护栏。
- **Baritone 级导航（本次新增，协议 bot 侧已实测）**：vanilla 25570 上 `NavBot` 从出生点跨地形 goto 到 **(192,0)**（历史失败目标）144.2 格 61 s 到达且 health 全程 20；石墙后目标靠挖穿到达（`blocksDug=1`，含 x=132 墙）；6 格高台靠自动挖泥土垫脚到达 y=106；基岩盒内目标返回结构化 `NO_PATH`；`mc_stop` 取消后 1.5 s 漂移 0.33 格且 `pathfinderMoving=false`；`/damage 15` 掉到 5 血时 `DANGER_LOW_HEALTH` 中止且未死亡；`mc_mine` 按类型/区域/单坐标分别挖到 4 原木、3 石头、1 木板并统计 `collected`；`mc_follow` 跟随真实移动的第二个 bot 距离稳定 4.4–5.0 格、stop 后零漂移。
- **Baritone 级导航（真实客户端侧已实测）**：官方 Baritone `v1.11.3` NeoForge jar 在 HeadlessMC NeoForge 21.1.268 客户端加载成功（`Mod List: Baritone 1.11.3 (baritoe)`、`#version` 回执）；`#goto 170 -38` 36 s 跨 109 格到达且 health 20；`#follow player FollowTarget` 距离稳定 2.2–3.0 格；`#stop` → `ok canceled` + `No process in control` + 0.00 漂移；`#mine` 在**未加桥**时会把客户端线程挂死（`get_state/get_screen/render` 全部 -32001 超时 120 s+），加自研 warm-up 桥后 `#mine 3 oak_planks` 正常（`Mining […]` → `Have 3 valid items`，16/16 次状态查询均有响应，health 20）。

**收尾改动已重新验证（2026-12-18，独立端口/缓存/profile，未触碰 25565/8767）：** `test/unit/nav.test.mjs` **18/18**（共 unit 52/52；修复了 `_parseMineArgs` 断言中大小写敏感的过度约束——实现是对的，并新增 ANSI 回执解析回归测试）、`test/e2e/nav.mjs` **37/37**（含真实 `DANGER_LOW_HEALTH` 中止未死亡、`NO_PATH` 为 `isError` + `reason`、挖穿/垫脚/挖掘收集/跟随/停止/参数错误）、`test/e2e/baritone-client.mjs` **32/32**（`#goto`/`#mine`/`#follow`/`#stop`/`#proc` 全部用解析后的回执验证）、回归 unit **52/52**、vanilla **37/37**、adapted **44/44**、minecraftagentmux-compat **69/69**。汇总与日志见 `evidence/results/nav-regression-summary.json`、`evidence/results/e2e-nav.json`、`evidence/results/e2e-baritone-client.json`、`evidence/logs/e2e-*.log`、`evidence/logs/baritone-client-e2e-latest.log`。

**仍未验证（如实说明）：** Baritone 只在 **MC 1.21.1 + NeoForge 21.1.268 客户端 + 本地 vanilla 25570** 上实测，未测 Forge/Fabric 客户端、其它 MC 版本、模组服（含正式 25565 playground）上的 Baritone；`test/e2e/run-all.mjs` 整体一键流程未在改名回归中重跑（必需场景以独立端口/缓存单独执行并通过，见 10.8）；`stdio-smoke`、25571 HeadlessMC 回退 e2e、真实 NeoForge 客户端兼容与 Baritone e2e 本轮未重跑（本轮未改这些功能；unit 覆盖路由/适配器/Baritone 驱动解析与护栏）。

**未做端到端验证 / 限制：**
- **仅本地离线服务器**：未登录真实 Microsoft 账号，未连接任何远程/他人服务器；`mc_connect auth:"microsoft"` 仅透传给 Mineflayer，未测试；在线模式服务器探测会返回 `MODE_NOT_AVAILABLE`（或需要真实账号配置）。HeadlessMC 离线账号名固定为 `Offline`（仅用于无头测试）。
- **minecraftagentmux-compat 版本/环境边界**：实测 **NeoForge 21.1.248**（25574，发布前测试服）与 **NeoForge 21.1.268**（playground 副本 25575 与正式 25565）服务端 + **MC 1.21.1** + 离线模式；Mixin 目标已在 21.1.248 与 21.1.268 上核对/运行（`RegistryDataMapNegotiation.run`、`CheckExtensibleEnums.start`、`CheckFeatureFlags.start` 在两版中方法签名/拒绝逻辑一致）；未验证 21.1.x 其他小版本、21.2+、Forge/Fabric；不保证与其它同样修改网络层的 coremod（如同时安装 azalea-bridge）共存。
- **minecraftagentmux-compat 强制 data map / 枚举 / feature flag 兼容（0.2.1）**：默认对 OTHER 连接跳过三项校验，按 `ignoreMandatoryRegistryDataMaps` / `ignoreExtendedClientboundEnums` / `ignoreCustomFeatureFlags` 可逐项关闭恢复原拒绝。代价是协议 bot 没有这些服务端同步数据表、扩展枚举项、自定义 feature flag 定义；依赖这些客户端数据的模组玩法（如 Mekanism 化学品属性客户端展示、扩展枚举渲染、feature-flag 门控内容）在协议 bot 上不可用或近似。playground 副本实测强制 data map=5、扩展枚举=6、custom feature flag=**0**：feature flag 分支未在真实模组服触发，仅代码/单测级覆盖（用 `FeatureFlags.REGISTRY` 同一 API 逻辑实现）；`CheckExtensibleEnums` 枚举表读取用反射访问 NeoForge 私有缓存方法，失败时降级为仍跳过任务但不列枚举类（本次实测成功列出 6 项）。
- **minecraftagentmux-compat 功能边界**：被跳过的客户端逻辑/握手（如 RollingGate 规则同步、模组配方同步）不会在 vanilla 协议 bot 上生效，仅记录；`ClientboundBundlePacket` 内部的模组 payload 由 NeoForge payloadSetup 过滤但未计入 `CompatState` 统计（直接 `ClientboundCustomPayloadPacket` 才计数）；`/mcagent` 查询/菜单命令对普通玩家开放（`reset` 需权限 2），未提供按玩家权限限制查询的配置；会话/统计仅内存保存，重启清零；`/mcagent status|payloads|datamaps` 为紧凑 Top-N 以适配 4096 字符聊天截断，完整明细未提供分页命令；菜单/命令只在 Mineflayer 协议 bot 验证（0.2.1 未重跑真实客户端），未用 Azalea bot 实测；`customName` 读取依赖 Mineflayer `prismarine-item` 对 1.21.1 组件/item data 的解析。
- **modded 1.21.1 配方包**：`declare_recipes`（0x77）帧被客户端丢弃以绕过 ProtoDef 解析失败；协议 bot 不同步服务端模组配方（本地静态配方保留）；该绕过仅对 `classification.modded` 的 `minecraftagentmux-compat` 连接及 1.20.6 Paper/Youer 路径启用。
- **千灯纪 Youer 真实服务器 / Paper 1.20.6 真实服务器未实测**：`adapted:youer` 与 `adapted:paper-recipe-compat` 的路由、预匹配与 recipe 绕过逻辑已实现并有单元测试（假 client 逐字节验证 0x77 丢弃与恢复），但未下载/启动真实 Paper 1.20.6 或 Youer 服务器做端到端连接；千灯纪服务器上的插件/自定义配方行为未验证。
- **azalea-lab 的 Rust/Azalea bot 未构建未实测**（本机无 Rust nightly/Docker）；只用其 Java 服务端 coremod `azalea-bridge-2.5.0.jar` 做适配端到端验证。0.2.1 已在 19 模组 playground 副本（10 玩法模组 + 依赖）上实测协议 bot 进服与基础动作，但未测试 100+ 模组打包场景；`adapted` 模式对大量自定义 payload（尤其 bundle/registry/菜单同步类模组）的协议 bot 兼容性仍有限（丢弃并记录）。
- `adapted:neoforge-bot-compat` 是签名检测路由名，不能证明服务端实际安装的是哪一个兼容 coremod/模组；显式 marker 才是权威声明。`neoforge-bot-compat` 这个具体第三方模组本身没有下载/实测（本地用 azalea-bridge 验证了同类服务端兼容机制）。
- **HeadlessMC 模式能力边界**：无 `mc_look`、无 `mc_interact`（HMC-Specifics 没有鼠标视角/世界交互命令）；`mc_move` 基于 `key` 按键按住/释放，依赖游戏按键绑定且会被地形阻挡（不是寻路）；无 PNG 截图（无头模式禁用渲染；`mc_screenshot` 结构化说明原因）；无方块/实体/背包快照（只有 `player.*` 指标、GUI 树与 `renderedText`）。
- **Baritone 导航边界（headlessmc）**：只能按坐标 goto（Baritone `#goto` 不支持“到某玩家”，需先 `mc_follow`）；`mc_mine` 只能用方块名+数量（Baritone 不支持坐标/区域挖），且数量是“背包中该方块目标总数”而非“本次挖多少个”；不读客户端背包，`collected` 只能靠 Baritone 的 `Have N valid items` 回执间接判断；卡住只做“长时间无位移 → `STUCK` 失败”，没有 nudge/重规划（依赖 Baritone 自身重算）；岩浆/溺水不做主动自救（依赖 Baritone 的 lava/fire 规避设置）；`#mine` 必须配合 warm-up 桥（否则 1.11.x 在客户端线程死锁），桥是反射实现，若 Baritone 后续版本改掉 `ServerLevelStub`/`registryAccess` 结构会退化为 `WARMUP_REQUIRED`；只在 NeoForge 21.1.268 客户端 + MC 1.21.1 实测，未测 Fabric/Forge/其它 MC 版本/模组服。
- **Baritone 导航边界（协议 bot）**：`mc_follow` 跟随依赖实体在已加载区块内，超出视距会 `TARGET_LOST`；`mc_mine` 区域挖掘有 200000 方块体积上限、候选数上限（`count*3+64`）与 `max` 512 上限，超大区域不会全量扫描；垫脚料只在任务开始时用 2.2 s 预算收集，长任务中途耗尽会因 `no_scaffolding_blocks` 重新规划（表现为进度变慢或 `STUCK`）；`allowParkour`/`allowSprinting` 在 1x1 窄地形可能因跳跃失败触发一次卡住恢复；掉落物拾取最多 3 轮×4 个，掉落过多时 `collected` 会小于 `mined`（`minedBlocks` 仍完整）；危险阈值（`dangerHealth=6` 等）是保守默认值，PvP/爆炸场景可能需要调高。
- HeadlessMC 的 `launch_client` 对 1.21.1 会解析最新 NeoForge 21.1.x（本次 21.1.268 客户端连接 21.1.248 服务端成功）；如需严格同版本或其它 MC 版本/加载器，可改 `headlessmc.mcVersion/loader` 或使用 profile，但只有 1.21.1 + neoforge 路径经过实测。真实客户端必须安装与服务端一致的必需模组（用 `clientMods` 自动复制）。
- Mineflayer 模式仅支持 `minecraft-protocol` 有数据的版本（实测 1.21.1；1.20.6 recipe 绕过为单元验证）；不支持版本会在探测后回退 `headlessmc`；协议 bot 的 `mc_screenshot` 永远不可用；`mc_observe` 方块扫描仅限已加载区块与半径 ≤16；容器/合成/实体交互仅覆盖已实现动作。
- 本机首次运行 HeadlessMC 需要联网下载客户端/依赖（实测首次约 37–75 s；之后更快）；`.hmc-home` 约 3.9 GB（含从本机只读复制的 Minecraft `assets/objects`，用于避免逐文件慢速下载；可删除让 HeadlessMC 按需重下），`servers/` 约 0.9 GB（新增独立 25574 服务端目录），`compat-mod/.gradle-home` 为项目内 Gradle/NeoForm 依赖缓存（首次在新机器构建需联网），`node_modules` 约 0.5 GB。
- 本机调研中遇到的两个外部问题及规避：① 当前 HeadlessMC 3.0.0-RC8 内置的 foojay Java 下载响应解析失败（返回体过长），已用 `hmc.java.versions` + `hmc.java.download=false` 规避；② 无头 profile 首次启动停在 `AccessibilityOnboardingScreen`，已用 `options.txt` + 自动菜单等待规避。
- 单会话：同一 `McAgent` 同时只保留一个活动连接（重连会先断开旧会话）；`mc_connect` 为 `auto` 时若已有缓存会直接复用（`forceProbe:true` 强制重探测）。MCP 服务器只监听 `127.0.0.1`、无认证，且所有 HTTP 会话共享同一个 agent 会话状态。
- 测试脚本面向 Windows（进程表用 `tasklist`，在当前沙箱被拒时回退 PowerShell `Get-Process`）；`node --test`、stdio MCP 与 HeadlessMC 客户端需要通过管道 spawn 子进程，在本任务的受限沙箱里需要放宽权限（`danger-full-access`）才能运行；普通 Windows 终端不受影响。`run-all` 默认不包含真实客户端兼容测试脚本，需单独运行；运行真实客户端测试后要确保 HeadlessMC 共享 profile 不含 `mcagent-testmod` 再跑 25571 回退场景（脚本已自动清理）。
- 构建环境限定：本机 JDK 21.0.12 下 NeoFormRuntime  JDK 编译 1.21.1 源码失败，因此 `build.gradle` 使用 ECJ（`useEclipseCompiler = true`）；已验证 `build.ps1`/`gradlew.bat` 在项目内 `.gradle-home` 可重复构建且产物哈希一致。
- `public` 端口约定：本地测试固定 25570–25574 与 8767；0.2.0 历史副本测试使用 25575/RCON 25595 与临时 MCP 8791–8794；改名回归使用隔离端口 8791/8792/8793 与缓存文件，并在最后短暂启动正式 `playground/server` 25565 做 `live-25565-verify.mjs` 验证（23/23）后立即 `server.mjs stop`，清理校验见 `cleanup-minecraftagentmux-rename.json`；未改动 8765/8766。

---

## 12. 复现测试与证据索引

```powershell
# 一键全套（自动启动/停止本地测试服并校验清理）
node test/e2e/run-all.mjs
# 单独运行（需要对应测试服已启动：node scripts/servers.mjs start all）
node test/e2e/vanilla.mjs
node test/e2e/adapted.mjs
node test/e2e/mcagent-compat.mjs
node test/e2e/headlessmc.mjs
node test/e2e/stdio-smoke.mjs
# Baritone 级导航（协议 bot；自带独立 MCP 8795 与缓存文件，自动起停 25570）
node test/e2e/nav.mjs
# Baritone 真实客户端（HeadlessMC NeoForge 21.1.268 + 官方 Baritone 1.11.3 + warm-up 桥；
# 独立 MCP 8796、独立 profile baritone-neoforge；耗内存，不在 run-all 里）
node scripts/fetch-baritone.mjs                                   # 首次：按官方 release 下载并校验 SHA-256
node client-mods/baritone-bridge/build.mjs                        # 首次：构建 warm-up 桥 jar
node test/e2e/baritone-client.mjs
# 回归（与运行中的 8767 隔离：独立 MCP 端口与独立缓存文件；先起对应本地测试服）
node scripts/servers.mjs start all
$env:MC_AGENT_TEST_PORT='8790'; $env:MC_AGENT_CACHE_FILE='run/state/server-cache-vanilla-regress.json'; node test/e2e/vanilla.mjs
$env:MC_AGENT_TEST_PORT='8791'; $env:MC_AGENT_CACHE_FILE='run/state/server-cache-adapted-regress.json'; node test/e2e/adapted.mjs
$env:MC_AGENT_TEST_PORT='8792'; $env:MC_AGENT_CACHE_FILE='run/state/server-cache-minecraftagentmux-compat-regress.json'; node test/e2e/mcagent-compat.mjs
node scripts/servers.mjs stop all
# 真实 NeoForge 客户端连 minecraftagentmux-compat 服（单独；需先启动 neoforge-mcagent 25574）
node test/e2e/mcagent-compat-client.mjs
# 19 模组 playground 副本服（25575）强制 data map / 扩展枚举 e2e（需先启动副本服）
node playground/scripts/registry-test-server.mjs start
$env:MC_AGENT_TEST_PORT='8791'; node test/e2e/playground-registry.mjs
node playground/scripts/registry-test-server.mjs stop
# 正式 playground 25565 短暂启动 + 改名验证（独立 MCP 8793；验证后立即停止）
node playground/scripts/server.mjs start
$env:MC_AGENT_TEST_PORT='8793'; node test/e2e/live-25565-verify.mjs
node playground/scripts/server.mjs stop
node --test test/unit/probe.test.mjs test/unit/router.test.mjs test/unit/cache-compat.test.mjs test/unit/nav.test.mjs
# 受限沙箱中可用进程内测试运行器避免 spawn EPERM：
node --test --test-isolation=none test/unit/probe.test.mjs test/unit/router.test.mjs test/unit/cache-compat.test.mjs test/unit/nav.test.mjs

# 重新构建自研 compat mod（项目内 .gradle-home，不污染全局）
cd compat-mod; .\build.ps1 build --no-daemon
```

- `evidence/results/e2e-*.json`：每个场景的全部检查项、请求/响应摘要、决策与证据、进程表基线/前后对比、服务器/客户端日志尾部。
- `evidence/results/e2e-minecraftagentmux-compat.json`：自研 minecraftagentmux-compat 场景 0.2.1 回归 69 项检查（含 `/mcagent` JSON 输出含 `datamaps`、紧凑响应、菜单窗口快照摘要、payload/data map/枚举/feature flag 统计、日志去重、服务端健康、未适配 25571 对照）。
- `evidence/results/e2e-playground-registry.json`：19 模组 playground 副本服（25575，NeoForge 21.1.268）71 项检查（auto 路由、登录探测 joined@spawn、无客户端 JVM、5 个 mandatory Mekanism data map + 6 个扩展枚举跳过与日志去重、`/mcagent status|payloads|datamaps` 可解析、9x6 菜单含槽 45–47 与标题 `MinecraftAgentMux-Compat`、move/look/dig/place/switch_hotbar/chat/observe、~8s 稳定、断开后探测、25565 状态前后一致且正式服未启动、instructions/新 jar 0.2.1 且无旧 jar）。
- `evidence/results/live-25565-minecraftagentmux.json`：正式 playground 25565 短暂启动验证 23 项检查（`v0.2.1 ready`、registry checks、probe/connect→`adapted:minecraftagentmux-compat`、协议 bot `LiveBot` 进服、无客户端 JVM、`/mcagent status` 新 mod/版本/adapter/marker、`mandatoryDataMapsSkipped>=5`、断开清理）。
- `evidence/results/cleanup-minecraftagentmux-rename.json`：改名回归后的端口/进程/jar 校验（25565/25570–25575/25585/25595/8767/8791–8793 closed、无 Java/HeadlessMC、无旧 jar、6 处新 jar SHA256 一致）。
- `evidence/results/cleanup-registry-test.json`：0.2.0 历史副本测试后的端口/进程校验（旧名保留；当时正式服 25565/pid 23320 存活且 mods 仍为旧 0.1.0 jar）。
- `evidence/results/e2e-mcagent-compat-client.json`（历史文件名）：真实 NeoForge 客户端连 25574 的 12 项检查（进程表 + 服务端/客户端日志尾部）。
- `evidence/results/route-matrix.json`：五条实际路由决策（vanilla→mineflayer；25572 签名→adapted:neoforge-bot-compat；25573 marker→adapted:azalea-bridge；**25574 marker→adapted:minecraftagentmux-compat**；25571 未适配→headlessmc）。
- `evidence/results/cleanup.json`：端口释放与残留进程检查。
- `evidence/logs/`：改名前历史单元测试（`unit-tests.log` 34/34）与改名回归单元测试 `unit-tests-minecraftagentmux.log`（54/54）、各场景控制台（含 `e2e-minecraftagentmux-compat.log`）、MCP 服务器（`mcp-server-minecraftagentmux-compat.log`、`mcp-server-live-25565.log` 等）、服务器日志（`neoforge-minecraftagentmux-server.log`、`playground-registry-test-server.log`、`playground-server-minecraftagentmux-live.log`；历史 `neoforge-mcagent-server.log` 保留旧名）、marker-proxy、HeadlessMC launcher/MCP 日志、真实客户端 `latest.log`（含历史 `headlessmc-client-mcagent-compat-latest.log`）。
- `evidence/screenshots/`：HeadlessMC 模式的 GUI 元素树 JSON（InventoryScreen / PauseScreen）、`renderedText` 文本与 `mc_observe` 快照；`minecraftagentmux-compat-menu-screen.json`（25574 `/mcagent menu` 的完整 `mc_screen` 90 槽输出）与新增 `playground-registry-menu-screen.json`（25575 副本菜单，含槽 45–47 data map/枚举/flag 计数）。**没有伪造的 PNG 截图**：无头模式禁用渲染，协议 bot 无渲染器，已在工具中如实返回结构化错误。
- `evidence/results/hmc-direct-test.json`：后端直接集成探索记录（补充证据）。
- `evidence/results/e2e-nav.json`（协议 bot 37/37）、`evidence/results/e2e-baritone-client.json`（真实客户端 Baritone 32/32）、`evidence/results/nav-regression-summary.json`：本轮自动验证的完整报告与汇总；控制台输出见 `evidence/logs/e2e-nav.log`、`e2e-baritone-client.log`、`e2e-vanilla.log`、`e2e-adapted.log`、`e2e-minecraftagentmux-compat.log`、`unit-tests-nav-session.log`，真实客户端日志见 `evidence/logs/baritone-client-e2e-latest.log`。
- `evidence/logs/baritone-*.log`、`evidence/logs/protocol-bot-goto-192-0.log`、`evidence/results/baritone-navigation-exploratory.json`：较早的手工探索日志与汇总（原始来源在 `run/logs/hmc-baritone-*.log`、`run/logs/proto-goto-test.log`、`.hmc-home/xdg-data/headlessmc/client/baritone-neoforge/logs/`），数值与自动 e2e 一致，保留作为过程证据。注意 `.gitignore` 的 `*.log` 会让 `evidence/logs/*.log` 默认不进 git，需要时用 `git add -f`。
- 运行导航 e2e 的 helper 账号 `NavOp`、`BaritoneOp` 需要是本地 vanilla 测试服（25570）的 op，已写入 `servers/vanilla/ops.json`；脚本启动时会用 `/gamerule` 回执自检 op 权限。真实客户端 profile 的 `mods/` 需含 `baritone-standalone-neoforge-1.11.3.jar` 与 `mcagent_baritone_bridge-0.1.0.jar`（`mc_connect` 的 `clientMods` / 自动安装会自动复制）。
- 证据说明见 `evidence/README.md`。
