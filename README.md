# mc-agent — 统一 Minecraft Agent（一个入口，三种身体，进服智能路由 + 自研 NeoForge 兼容 mod）

一个统一的 **MCP 服务器 + CLI**：把「Mineflayer 协议 bot」「服务端适配后的协议 bot」「HeadlessMC 启动的真实无头客户端」合并到同一个入口，按目标服务器 `host:port` **自动探测并选择模式**；对外暴露统一的 `mc_*` MCP 工具（connect/status/disconnect、observe/state、screen/screenshot、chat、move/look/interact、GUI 控制等），能力随后端而异，不支持的能力返回清晰的结构化错误（`UNSUPPORTED_BY_MODE` + `mode`/`backend`/`capabilities`）。本项目还包含一个**自研的 NeoForge 1.21.1 服务端 compat mod**（`compat-mod/`，mod id `mcagent_compat`，适配器 id `mcagent-compat`）：让未装 NeoForge 的标准协议 bot（Mineflayer/Azalea 等）直连 NeoForge 模组服，并提供 SLP 显式标记、标准容器菜单、`/mcagent` 结构化 JSON 命令与载荷跳过可观测性（详见第 4 节）。

- 工作目录：`D:\CODE\mc-agent`（全部产物都在此目录内，含 `compat-mod/` 的 Gradle 工程、项目内 `.gradle-home`、本地测试服与 evidence；未改动 `D:\CODE\mc-headless-mcp`、`D:\Game\Minecraft\.minecraft` 或其他项目/存档）
- 运行时：Node.js v26.12.1、JDK 21（Temurin 21.0.12）已实测；Gradle 8.10.2 + ModDevGradle 2.0.150 在项目内 `.gradle-home` 构建 mod；HeadlessMC 通过官方 `headlessmc-mcp 0.1.0` Windows 原生 exe 接入（已按发布页 `SHA256SUMS.txt` 校验）
- 实测结论（本地离线服务器，2026-12-17）：**单元测试 31/31、stdio 11/11、vanilla 37/37、adapted 44/44、mcagent-compat 68/68、headlessmc 43/43**；另单独实测真实 NeoForge 客户端连 mcagent-compat 服 **12/12**；结束后端口 `25570–25574/8767` 全部释放，无残留 Java/HeadlessMC 进程（`evidence/results/cleanup.json`）

---

## 1. 架构

```
                    ┌──────────────────────────────────────────────────────────────┐
 MCP 客户端           │                      mc-agent (Node)                          │
 (Claude/Cursor/     │                                                              │
  SDK/CLI)           │  src/mcp/server.js   Streamable HTTP :8767/mcp + stdio       │
   │  HTTP /mcp      │  src/mcp/tools.js    21 个统一 mc_* 工具                      │
   └────────────────▶│  src/core/agent.js   单活动会话 + 适配器注册表 + 路由缓存       │
                     │  src/core/router.js  模式决策（auto / 手动覆盖）               │
                     │  src/core/probe.js   Server List Ping + 真实协议登录探测       │
                     │  src/core/adapters.js 服务端适配器注册/检测                    │
                     └───────────────┬──────────────────────────────┬───────────────┘
                                     │                              │
                     mode=mineflayer / adapted:<id>          mode=headlessmc
                                     ▼                              ▼
                     ┌────────────────────────────┐   ┌──────────────────────────────────┐
                     │ MineflayerBackend (进程内)  │   │ HeadlessMcBackend (MCP client)   │
                     │ mineflayer 4.39.1 +        │   │  spawn headlessmc-mcp (exe)      │
                     │ minecraft-protocol 1.68.0  │   │   └─ launch_client neoforge      │
                     │ 纯 TCP 协议 bot，无客户端   │   │      --headless --offline 1.21.1 │
                     │ 可选适配钩子（如 1.20.6     │   │   └─ 真实客户端 JVM（LWJGL 打补丁 │
                     │ declare_recipes 丢弃）      │   │      不渲染）                     │
                     └─────────────┬──────────────┘   │   └─ mods: hmc-specifics +        │
                                   │                  │      hmc-mcp-bridge (+clientMods) │
                                   ▼                  │   └─ hmc-mcp-bridge HTTP 127.0.0.1 │
                         Minecraft 服务器 ◀───────────│      ◀── get_state/get_screen/…   │
                         (vanilla/Paper/Youer/        └──────────────────────────────────┘
                          NeoForge/Forge/Fabric)
```

设计要点：

- **统一入口**：HTTP MCP（`http://127.0.0.1:8767/mcp`）、stdio MCP（`node src/index.js mcp --stdio`）和 CLI（`node src/index.js …`）共用同一个 `McAgent` 核心与同一份 `config/servers.json` 配置。
- **协议 bot 不碰游戏客户端**：`mineflayer` / `adapted:<id>` 由 `McAgent` Node 进程内的 `MineflayerBackend` 直接 TCP 连接，不启动任何 JVM/窗口；`mc_connect` 结果中 `processModel.launchesGameClient=false`，并有 OS 进程表证据。
- **自研服务端 compat mod**：`compat-mod/`（`mcagent_compat`）装在 NeoForge 21.1.x 服务端 `mods/` 中，只对未走 NeoForge 握手的协议连接精确放行必需 payload 协商、丢弃/记录未协商模组 payload，并通过 SLP 标记 + `/mcagent` JSON 命令 + 标准 9x6 箱子菜单把服务端能力暴露给 AI；`mc-agent` 内置 `mcagent-compat` 适配器识别 SLP marker 并路由到 `adapted:mcagent-compat`（仍为纯协议 bot，不启客户端）。真实 NeoForge 客户端保持原逻辑。
- **HeadlessMC 真实无头客户端**：`HeadlessMcBackend` 是官方 `headlessmc-mcp` 的 stdio MCP 客户端；由 `launch_client` 安装/启动真实 NeoForge 1.21.1 客户端（`--headless --offline`），`hmc-mcp-bridge + HMC-Specifics` 提供 `get_state/get_screen/click/set_text/press_key/chat/connect/wait_for/game_command/instance_log/stop_instance`，统一入口再把它们映射为 `mc_*` 工具。
- **项目内隔离**：HeadlessMC 通过 `XDG_*`、`APPDATA`、`LOCALAPPDATA`、`TMP/TEMP`、`HMC_FILES_MC` 和项目内 `config.properties`（`hmc.files.mc`、`hmc.java.versions`、`hmc.java.download=false`）把所有数据（数据目录、配置、缓存、`.minecraft`、日志）固定到 `D:\CODE\mc-agent\.hmc-home`；不会读写用户的 `%APPDATA%\.minecraft`。

---

## 2. 调研结论（决定架构的事实）

| 参考项目 / 组件 | 调研结论 | 本项目用法 |
|---|---|---|
| `PrismarineJS/mineflayer` 4.39.1 + `minecraft-protocol` 1.68.0 + `minecraft-data` 3.120.0 | npm 可装；支持 1.20.6/1.21.1 等；无渲染器、无客户端 GUI | vanilla/Paper/Youer 与适配模式的协议 bot 后端 |
| 千灯纪 `jcs130/minecraft-ai-friend` | Youer 1.21.1 混合端 + Mineflayer；`paper/docs/MINEFLAYER_CLIENT_COMPAT.md` 指出 Paper 1.20.6 的 `declare_recipes`(0x77) 会触发解析错误，需要客户端侧丢弃该包；其 AgentFriend 思路是把服务端能力通过**标准协议/容器/命令菜单**暴露给 Agent | 注册 `adapted:youer`（混合端）与 `adapted:paper-recipe-compat`（移植该 recipe 绕过，`src/core/mineflayer-compat.js`）；本项目的 `mcagent-compat` 借鉴「标准容器开窗 + 结构化命令菜单」思路，自研 `/mcagent` JSON 命令与 `minecraft:generic_9x6` 标准箱子菜单；未引入 RPG 逻辑；未连接千灯纪真实服务器 |
| `azalea-lab`（TargetedEntropy） | Rust/Azalea + Docker + NeoForge 三补丁；新版用单个 JS coremod `azalea-bridge-2.5.0.jar`（无需改 NeoForge jar）。反编译对照其原理：全局把协商失败改成成功、删除 3 个配置任务、把 `NetworkRegistry` 里的 `disconnect()` 调用和所有 `ATHROW` 粗暴中和；本机无 Rust/Docker，未构建 Azalea bot | 将 `azalea-bridge-2.5.0.jar` 作为对照服务端 coremod 留在 25572；**自研 compat mod 不照搬**其全局改写，改为只针对未走 NeoForge 握手的连接做精确处理（见第 4 节）；Rust/Azalea bot 本身未实测 |
| `dev-kai0602/neoforge-bot-compat` | GPL-3.0 项目，仅学习其「NeoForge 服务端兼容层 + 协议 bot」的行为设计，未下载/未复制任何代码（避免版权问题） | 概念参考；本项目的 `compat-mod/` 为从零自研的 MIT 实现 |
| `mcagent_compat`（本项目自研） | NeoForge 21.1.248 服务端自身已为 `ConnectionType.OTHER`（非 NeoForge 客户端）保留 vanilla 路径：`NetworkRegistry.initializeOtherConnection` 用空客户端通道协商，仅因模组注册了**必需 payload** 而失败；配置任务 `RegistryDataMapNegotiation/CheckExtensibleEnums/CheckFeatureFlags` 本身已对 OTHER 做了安全分支；真正风险是 `ServerCommonPacketListenerImpl.send` 中 `NetworkRegistry.checkPacket` 对无通道的 clientbound payload 抛异常 | `compat-mod/`：Mixin 精确拦截 `initializeOtherConnection` 协商结果、`handleConfigurationFinished` 的二次协商、`send` 中未协商 clientbound payload（丢弃并记录）、`handleModdedPayload` 入站模组 payload（忽略并记录）；MOTD 追加 SLP 标记；提供 `/mcagent` JSON 命令、标准 9x6 箱子菜单、配置与可观测统计；正常 NeoForge 客户端行为不变（实测） |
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
   - 显式适配标记：MOTD 或版本名里的 `[mc-agent:adapter=<id>]` 会进入 `adapterMarkers`。
2. **真实协议登录探测**（可选，默认开）：用 Mineflayer 以随机离线名 `AgentBot_p` 实际登录，捕获 `login/spawn/kicked/error/end`：
   - `joined` / `login-only` = 协议 bot 能进入；
   - `rejected` + `stage=configuration` + 原因（如 *"You are trying to connect to a server that is running NeoForge, but you are not. Please install NeoForge Version: 21.1.248…"*）= `modded-reject`；
   - 其他分类：`whitelist` / `auth-required` / `version-mismatch` / `timeout` / `connection-closed`；Mineflayer 不支持的版本 → `unsupported-version`。
   - 登录探测连接在得出结论后立刻断开；不保留探测 bot。
3. **适配器预匹配**（探测前）：例如 Paper/Youer 1.20.6 会在探测前就挂上 `declare_recipes` 丢弃钩子，避免探测本身被配方包打断。

### 3.2 决策表（`src/core/router.js`，`mode=auto`）

| 探测事实 | 路由结果 | 是否启动游戏客户端 |
|---|---|---|
| 服务器显式 `[mc-agent:adapter=<id>]` + 登录探测成功 | `adapted:<id>`（已注册适配器优先；未知 id 走通用协议 bot profile；例如 `[mc-agent:adapter=mcagent-compat]` → `adapted:mcagent-compat`） | 否 |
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
| `mcagent-compat` | 显式标记 `[mc-agent:adapter=mcagent-compat]`（由自研 `mcagent_compat` mod 在 SLP MOTD 追加；priority 90） | 协议 bot 直连；服务端 mod 负责准入/丢弃未协商 payload/记录；连接后可用 `/mcagent status|payloads|menu` JSON 接口与标准 9x6 箱子菜单 |
| `azalea-bridge` | 显式标记 `[mc-agent:adapter=azalea-bridge]` | 协议 bot 直连（对应 azalea-lab 的 NeoForge 服务端 coremod） |
| `neoforge-bot-compat` | 显式标记，或**签名**：`modded` Ping + Mineflayer 登录成功 | 协议 bot 直连 |
| `youer` | Ping 版本/MOTD 含 Youer/Mohist/Arclight，或显式标记 | 协议 bot 直连；1.20.6 自动挂 recipe 绕过 |
| `paper-recipe-compat` | Paper 家族 + `mcVersion=1.20.6`，或显式标记 | 创建 bot 后同步安装 1.20.6 `declare_recipes`(0x77) 丢弃钩子 |

> 说明：`adapted:neoforge-bot-compat` 是**路由配置名**（按可观测签名匹配），无法仅凭外部探测区分服务端装了哪个兼容 coremod；若服务端在 MOTD/版本名加入 `[mc-agent:adapter=<id>]`，标记优先且为权威声明。

---

## 4. 自研 NeoForge compat mod（`compat-mod/`，mod id `mcagent_compat`）

### 4.1 定位与产物

- **名称**：`mc-agent Compat`（mod id `mcagent_compat`，version `0.1.0`，adapter id `mcagent-compat`，SLP 标记 `[mc-agent:adapter=mcagent-compat]`）。
- **平台**：NeoForge 21.1.x（实测 21.1.248）/ Minecraft 1.21.1；**server only、单 jar**；不修改服务器 jar、不依赖外部二进制补丁（不使用 azalea-bridge jar），仅使用 NeoForge 自带的 Sponge Mixin 0.8.7。
- **源码**：`compat-mod/src/main/java/dev/mcagent/compat/`（`McAgentCompatMod`、`CompatConfig`、`CompatState`、`CompatEvents`、`CompatJson`、`CompatCommands`、`AgentCompatMenu`、`mixin/NetworkRegistryMixin`、`mixin/ServerConfigurationPacketListenerImplMixin`、`mixin/ServerCommonPacketListenerImplMixin`）；资源 `META-INF/neoforge.mods.toml`、`mcagent_compat.mixins.json`。
- **构建产物**：`compat-mod/build/libs/mcagent-compat-0.1.0.jar`（已同步复制到 `servers/mods-build/mcagent-compat-0.1.0.jar` 与测试服 `servers/neoforge-1.21.1-mcagent/mods/`）。
- **测试用模组**：`compat-mod/testmod/`（mod id `mcagent_testmod`）：注册**必需（非 optional）** 的 `mcagent_test:sync`(playToClient) 与 `mcagent_test:hello`(playToServer)，并在玩家登录与每 100 tick 发送 `mcagent_test:sync`；用于确保测试真的走到「配置协商拒绝」与「clientbound 自定义 payload 发送」路径。产物 `compat-mod/testmod/build/libs/mcagent-testmod-0.1.0.jar`（仅测试用，不需要装到真实服）。

### 4.2 设计原理（为什么安全：只动 vanilla 协议连接）

反编译 NeoForge 21.1.248 服务端后确认：NeoForge 自身已经为**未走 NeoForge 握手的客户端**（`ConnectionType.OTHER`）保留了 vanilla 路径：

1. `ServerConfigurationPacketListenerImpl.handlePong(0)` 对非 NEOFORGE 连接调用 `NetworkRegistry.initializeOtherConnection(listener)`；它用空客户端通道列表调用 `NetworkComponentNegotiator.negotiate`，**只有**当服务端模组注册了 `optional=false` 的必需 payload 时才失败并踢出（题述 *"You are trying to connect to a server that is running NeoForge, but you are not…"* 就来自这里）。
2. `ConfigurationInitialization.configureModdedClient` 无条件注册的 `RegistryDataMapNegotiation` / `CheckExtensibleEnums` / `CheckFeatureFlags` 三个配置任务，在 `connectionType.isOther()` 时本来就有安全分支：只有服务端真的存在 mandatory data map / 客户端向扩展枚举 / 自定义 feature flag 时才拒绝 vanilla 客户端，否则正常完成任务。因此**不需要也不应该**像 azalea-bridge 那样把任务删掉或把 `disconnect()`/`ATHROW` 全局中和。
3. 真正的崩溃隐患在 `ServerCommonPacketListenerImpl.send`：它先调用 `NetworkRegistry.checkPacket`，对于客户端未协商通道的 clientbound 自定义 payload 抛 `UnsupportedOperationException`；任何模组（哪怕注册的是 optional payload）只要向 vanilla 连接发送自定义 payload，就可能导致服务端异常。
4. `handleConfigurationFinished` 对 OTHER 连接还会再调用一次 `NetworkRegistry.initializeNeoForgeConnection(listener, Map.of())`，同样会因为必需 payload 协商失败而踢出。

`mcagent_compat` 的 3 个 Mixin 精确处理以上点，**全部只在 `ConnectionType.OTHER` 或 vanilla 专用方法内生效**，真实 NeoForge 客户端走原逻辑：

| Mixin 目标 | 注入点 | 行为 | 作用范围 / 安全性 |
|---|---|---|---|
| `NetworkRegistry` | `initializeOtherConnection(ServerConfigurationPacketListener)` 中的 `NetworkComponentNegotiator.negotiate` 调用（`@Redirect`） | 先执行原始协商；成功则原样返回。失败时记录每个真正阻塞的**必需**通道/版本或 flow 不匹配（跳过本来就允许省略的 optional 通道），返回 `NegotiationResult(List.of(), true, Map.of())`，让 vanilla 路径继续安装空 payload setup、注入 `VanillaConnectionNetworkFilter` 并发送 `minecraft:register` | 仅 vanilla 专用方法；真实 NeoForge 客户端根本不走 `initializeOtherConnection`；不修改全局 `NetworkComponentNegotiator.negotiate`；可用配置 `admitVanillaClients=false` 恢复原版拒绝行为 |
| `ServerConfigurationPacketListenerImpl` | `handleConfigurationFinished` 中 `NetworkRegistry.initializeNeoForgeConnection(listener, Map.of())` 调用（`@Redirect`） | `OTHER` 连接：直接安装空 `NetworkPayloadSetup` + vanilla 过滤器并标记为 compat 会话，不再二次协商；非 OTHER 或配置关闭：调用原方法 | 真实 NeoForge 客户端保持原握手与协商 |
| `ServerCommonPacketListenerImpl` | `send(Packet, PacketSendListener)` 头部（`@Inject`，`cancellable`） | 对 `OTHER` 连接上的 `ClientboundCustomPayloadPacket`：`minecraft:*` 命名空间与 NeoForge 内置配置握手 payload（`neoforge:register/network/modded_network_setup_failed`、`c:version/register` 等）放行；其余（模组 payload 或未协商的 NeoForge play payload）在 `checkPacket` 之前**丢弃并记录**（id/方向/阶段/计数/首次时间/原因），避免 `UnsupportedOperationException` 与服务端刷屏 | 仅 `OTHER` 连接；真实 NeoForge 客户端不受影响；默认日志每个 payload **仅首次** INFO（后续静默累计，`logSkippedPayloads` 可关） |
| `NetworkRegistry` | `handleModdedPayload(ServerCommonPacketListener, ServerboundCustomPayloadPacket)` 头部（`@Inject`，`cancellable`） | 对 `OTHER` 连接发来的模组 payload（例如缺失客户端时协议 bot 误发的必需 serverbound payload）**忽略并记录**，不因 "No Channel" 断开连接 | 仅服务端入站重载；真实 NeoForge 客户端继续正常按通道处理；配置 `ignoreUnsupportedServerboundPayloads` 可关 |

其他实现要点：

- **SLP 显式标记**：`CompatEvents.onServerStarted` 在 `ServerStartedEvent` 时把 `[mc-agent:adapter=<adapterId>]`（默认 `mcagent-compat`）追加到服务器 MOTD 并 `invalidateStatus()`；`mc-agent` 的 SLP 分类器识别该 marker 后由已注册的 `mcagent-compat` 适配器接管路由。`adapterId` 可在配置中改。
- **配置**（`config/mcagent_compat-common.toml`，`ModConfigSpec.COMMON`）：`[compat] enabled`(true)、`admitVanillaClients`(true)、`dropUnsupportedClientboundPayloads`(true)、`ignoreUnsupportedServerboundPayloads`(true)、`announceAdapterMarker`(true)、`adapterId`("mcagent-compat")、`logSkippedPayloads`(true)。任一开关关闭即回到对应 NeoForge 原行为。
- **可观测状态**（`CompatState`）：按连接/全局统计 compat 加入次数、协商放行次数、必需通道跳过次数、丢弃的 clientbound payload、忽略的 serverbound payload、命令/菜单/点击计数、活跃 compat 会话；日志按 id 去重，不随每次发送刷屏。
- **不做的事**：不修改服务器 jar；不替换 `NetworkComponentNegotiator` 语义；不中和 `disconnect()`/异常抛掷；不伪造客户端；不发送任何未请求的客户端数据。

### 4.3 与现有方案对比

| 方案 | 实现/依赖 | 协议 bot 准入 | 影响范围与安全 | 模组 payload 处理 | 可观测/记录 | AI 友好接口 | 配置/构建 | 本机实测 |
|---|---|---|---|---|---|---|---|---|
| **本项目 `mcagent-compat`** | 自研 NeoForge 1.21.1 服务端 mod（Mixin，单 jar，server only，MIT） | 仅对 `ConnectionType.OTHER` 精确放行必需通道协商 | 只改 OTHER 路径；真实 NeoForge 客户端原逻辑；不中和异常/断开 | 未协商 clientbound payload 在 `checkPacket` 前丢弃并计数；入站模组 payload 忽略并计数；日志按 id 去重 | SLP 标记 + `/mcagent status|payloads|sessions|players|where|nearby` + 菜单统计 + 服务端日志 | 结构化 JSON 命令；标准 `minecraft:generic_9x6` 9x6 箱子菜单（可读槽位、可点击动作槽、给予物品可验证）；配置可调 | 配置 `mcagent_compat-common.toml`；ModDevGradle 2.0.150 + Gradle 8.10.2，项目内 `.gradle-home`，`build.ps1` 一键构建 | **68/68**；真实 NeoForge 客户端连该服 **12/12** |
| `azalea-lab` / `azalea-bridge-2.5.0`（TargetedEntropy，对照） | 单 JS lowcodefml coremod（无需改 jar） | 全局把 `NetworkComponentNegotiator.negotiate` 的失败返回值改成成功；删除 3 个配置任务；把 `NetworkRegistry` 中所有 `disconnect()` 调用与所有 `ATHROW` 中和 | 改动是**全局/无条件**的：任何连接（含真实客户端路径与错误诊断）都可能被改变；中和所有 `ATHROW`/`disconnect` 会掩盖错误、隐藏踢出原因 | 不丢弃未知 clientbound payload：`checkPacket` 不再抛异常，payload 仍被发给 vanilla 协议 bot 让其自行忽略；不追踪跳过内容 | 仅有 coremod 自己的启动/补丁日志，无运行时载荷统计、无结构化接口 | 无命令/容器/JSON 标记（沿用外部 marker-proxy 或签名检测） | 无配置项；未提供可复现构建工程（本机仅有 jar） | 既有 adapted e2e **44/44**（25572 签名 / 25573 marker-proxy）；Rust/Azalea bot 未构建 |
| `dev-kai0602/neoforge-bot-compat`（GPL-3.0） | 第三方服务端兼容层 | 概念同类：让协议 bot 进 NeoForge 服 | 未调研其具体实现细节（避免接触/复制 GPL 代码） | 未验证 | 未验证 | 未验证 | 未下载/未构建 | **未实测**（仅在 mc-agent 路由名 `adapted:neoforge-bot-compat` 中保留签名匹配） |
| HeadlessMC 真实无头客户端（`mode=headlessmc`） | 启动真实 NeoForge 客户端 JVM（`headlessmc-mcp` + HMC-Specifics） | 用真客户端走完整 NeoForge 握手，天然兼容所有必需模组 | 不影响服务端；但需下载/维护客户端 profile、安装与服务端一致的必需模组 | 客户端真实处理模组 payload（`clientMods` 自动复制） | `mc_state`/`mc_screen` GUI 树/`renderedText`/`instance_log` | 受 HMC 能力限制：无 `mc_look`/`mc_interact`/PNG 截图；`mc_move` 依赖按键；启动约 15–45s，占 1.5GB 堆 | 仅 `config/servers.json` 客户端配置；需联网准备客户端资源 | 既有回退场景 **43/43**；mcagent-compat 服上真实客户端 **12/12** |
| 千灯纪 `jcs130/minecraft-ai-friend`（Youer + AgentFriend） | Youer 混合服务端 + 原生后端协议/插件 | 面向 Youer 混合端（NeoForge+Paper），标准协议客户端可直接进 | 依赖特定服务端发行版与插件 | 服务端插件/后端协议处理 | 以指令菜单/标准背包等面向 Agent | 概念参考：标准容器开窗 + 指令菜单；本项目自研实现为 `/mcagent` JSON + 标准箱子菜单 | 与 NeoForge 模组服场景不同 | 未连接其真实服务器；仅借鉴思路 |
| 纯 `mineflayer` 协议 bot（无服务端适配） | Mineflayer 4.39 / minecraft-protocol | 只能进 vanilla/Paper/Youer 等无必需模组 payload 的服；NeoForge 服在配置阶段被拒 | — | — | 客户端侧聊天/状态 | `mc_*` MCP 工具 | — | vanilla **37/37**；未适配 NeoForge 回退 headlessmc（见 25571） |

> 结论：`mcagent-compat` 相对 azalea-bridge/azalea-lab 的优势是**作用域更窄（只影响 OTHER 连接）**、**不中和异常与踢出**、**未协商载荷丢弃并记录（可观测、可控、不刷屏）**、**显式 SLP 标记 + 结构化 AI 接口/标准容器菜单**、**有配置项与可复现构建工程**；相对 HeadlessMC 的优势是**不启动游戏客户端 JVM/不占大内存/秒级连接**；相对 neoforge-bot-compat（GPL）是**自研 MIT 实现、源码与测试完整可审计**。不足是本机仅实测 NeoForge 21.1.248/MC 1.21.1 与离线模式，且服务端若真的依赖 mandatory data map / 扩展客户端枚举 / 自定义 feature flag，仍会按 NeoForge 设计拒绝 vanilla 客户端（这是安全限制而非缺陷）。

### 4.4 AI 友好接口（连接后立即可用）

1. **SLP/状态标记**：`descriptionText`/MOTD 含 `[mc-agent:adapter=mcagent-compat]`；`mc_probe`/`mc_connect(auto)` 自动识别为 `adapted:mcagent-compat`。
2. **结构化命令**：通过 `mc_chat "/mcagent …"` 发送；回复是前缀为 `[mcagent:json] ` 的单行 JSON（Mineflayer `mc_logs`/聊天记录可直接解析）。命令一览：

| 命令 | 返回 JSON 摘要 |
|---|---|
| `/mcagent help`（或 `/mcagent`） | `{ok, mod, version, adapter, marker, jsonPrefix, menuLayout, commands:[{usage,description}]}` |
| `/mcagent status` | `{ok, mod, adapter, marker, server:{onlinePlayers,maxPlayers,motd}, config:{...}, stats:{compatJoins,configNegotiationBypasses,requiredComponentSkips,clientboundPayloadsDropped,serverboundPayloadsIgnored,commandsExecuted,menusOpened,menuClicks,applesGiven,activeCompatSessions}, sessions:[...], topRequiredComponents/topClientboundDropped/topServerboundIgnored:[{id,direction,count,phase,version,flow,optional,firstAt,lastAt,reason}], capabilities}` |
| `/mcagent payloads` | `{ok, adapter, totals, requiredComponents:[...], outbound:[...], inbound:[...], note}`（当前记录全部跳过/丢弃/忽略载荷） |
| `/mcagent sessions` | `{ok, adapter, active:[{name,uuid,address,loginAt,protocol,compatBypass,connectionId}], stats}` |
| `/mcagent players` | `{ok, count, truncated, players:[{name,uuid,x,y,z,health,compat}]}` |
| `/mcagent where` | 执行者 `{ok,name,uuid,x,y,z,blockPosition,dimension,health,maxHealth,food,onGround,latencyMs,compat,address}` |
| `/mcagent nearby [radius 1-8]` | `{ok,radius,origin,dimension,nonAir,topBlocks:[{block,count}],nearbyPlayers:[{name,distance,x,y,z}]}`（默认 radius 3） |
| `/mcagent version` | `{ok, mod, version, adapter, marker, minecraft, neoforge, side}` |
| `/mcagent menu` / `/mcagent open` | 打开标准容器并返回 `{ok, action:"menu_opened", windowId, menuType:"minecraft:generic_9x6", title:"mc-agent compat", layout}` |
| `/mcagent reset` | 需权限等级 ≥2；清空统计计数并返回 `{ok:true, action:"reset"}` |

3. **标准容器/GUI 窗口**：`/mcagent menu` 用 vanilla `MenuType.GENERIC_9x6` 打开标题为 `mc-agent compat` 的 9×6 箱子窗口（90 槽：0–53 容器 + 54–89 玩家背包/快捷栏）。Mineflayer 可通过 `mc_screen` 读取全部槽位（本版本还增强了 `itemObj`，在 `customName` 字段返回物品自定义名），通过 `mc_click {slot}` 执行动作（动作槽会触发服务端处理、在聊天回 `[mcagent:json]` 回执并刷新窗口）；展示槽只读，点击会被吞掉不会拿走物品。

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
| 18–35 | string/paper/feather | 只读：跳过载荷 Top 列表（direction + id + 次数，最多 18 条） |
| 36–44 | player_head | 只读：当前 compat 会话 |
| 53 | barrier `action: close` | 关闭容器窗口 |

4. **最小兼容策略与记录**：必需 payload/通道在配置阶段记录并放行；运行期未协商的 clientbound 模组 payload 丢弃并计数；入站未协商模组 payload 忽略并计数；以上可通过 `/mcagent payloads`、`menu` 槽 3/18–35 与服务端日志核对。

### 4.5 构建、安装与配置

```powershell
# 构建（项目内 .gradle-home，不污染全局 ~/.gradle；Gradle 8.10.2 + ModDevGradle 2.0.150 + NeoForge 21.1.248）
cd D:\CODE\mc-agent\compat-mod
.\build.ps1 build --no-daemon          # 或 .\build.cmd build --no-daemon；等价的 GRADLE_USER_HOME=compat-mod\.gradle-home + gradlew.bat build
# 产物：
#   compat-mod\build\libs\mcagent-compat-0.1.0.jar        （主 mod，server only 单 jar）
#   compat-mod\testmod\build\libs\mcagent-testmod-0.1.0.jar（仅测试用必需 payload 模组）

# 安装到 NeoForge 21.1.x 服务端（复制即用；无需改服务器 jar / 无外部 coremod）
Copy-Item compat-mod\build\libs\mcagent-compat-0.1.0.jar <server>\mods\

# 本地测试服（25574：NeoForge 21.1.248 + rollinggate-required + mcagent-testmod + mcagent-compat）
node scripts\servers.mjs start neoforge-mcagent
node src\index.js probe 127.0.0.1:25574      # 预期 adapted:mcagent-compat
```

- 构建说明：本机 JDK 21.0.12 的 javac 在 NeoFormRuntime `RecompileSourcesActionWithJDK` 编译 1.21.1 源码时报 `ERROR Line: 1 ..net.minecraft.ticks.package-info...: null`；`build.gradle` 中已设置 `neoFormRuntime { useEclipseCompiler = true }` 改用 NeoFormRuntime 自带的 ECJ，编译通过（Gradle 8.10.2 发行包已复制到 `compat-mod/.gradle-home/wrapper/dists/`，依赖缓存也在 `.gradle-home`；首次在新机器构建仍需联网下载 NeoForge/NeoForm 依赖）。
- 配置：首次启动生成 `config/mcagent_compat-common.toml`，键见 4.2；改 `adapterId` 时 `mc-agent` 的 marker 探测仍按 `[mc-agent:adapter=<id>]` 通用规则识别（已注册 id 为 `mcagent-compat`，自定义 id 走通用协议 bot profile）。
- 服务端日志示例（首启 + 首次 vanilla 连接）：`[mcagent-compat] v0.1.0 ready: adapterId=mcagent-compat marker=[mc-agent:adapter=mcagent-compat]`、`[mcagent-compat] vanilla-protocol connection: bypassing required network component mcagent_test:sync ...`、`[mcagent-compat] dropped unsupported clientbound mod payload mcagent_test:sync ...`、`[mcagent-compat] vanilla-protocol player joined: CompatBot ...`。

### 4.6 实测证据（详见第 10.3 / 10.5 节）

- `evidence/results/e2e-mcagent-compat.json`：**68/68**（MCP 统一入口 auto→`adapted:mcagent-compat`、无客户端 JVM、state/observe/chat/8 个结构化命令、菜单读取与 5 种点击/物品变化/关闭、入站 payload 忽略、周期 payload 重复丢弃计数与日志去重、move/look/interact、服务端无严重异常、断开清理、强制覆盖/缓存、未适配 25571 对照回退 headlessmc）。
- `evidence/results/e2e-mcagent-compat-client.json`：**12/12**（强制 `mode=headlessmc` 启动真实 NeoForge 客户端带 `rollinggate-required + mcagent-testmod` 连 25574：正常进服、`mcagent_test:sync` 由真实客户端处理、服务端未把其当作 vanilla compat 会话、断开后进程恢复）。

### 4.7 兼容范围与已知限制（摘要，完整见第 11 节）

- 仅实测 NeoForge **21.1.248 / MC 1.21.1** 服务端离线模式；Mixin 目标按 21.1.248 反编译方法签名编写，其他 21.1.x 版本未逐一验证。
- 服务端若真的依赖 mandatory registry data map / 客户端向扩展枚举 / 自定义 feature flag，NeoForge 原配置任务仍会拒绝 vanilla 协议客户端（未绕过，属安全限制）。
- 依赖客户端逻辑/握手的模组功能（例如 RollingGate 规则同步）不会在 vanilla 协议 bot 上生效；其载荷被安全跳过/忽略并记录。
- `ClientboundBundlePacket` 内的模组自定义 payload 由 NeoForge 的 payloadSetup 过滤丢弃，但当前 `CompatState` 只统计**直接发送**的未协商 clientbound payload，未统计 bundle 内的丢弃（已知观测盲区）。
- Azalea bot 未构建；菜单/命令仅通过 Mineflayer 协议 bot 与真实 NeoForge 客户端验证；在线模式/远程服务器未测试。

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

> `adapted:mcagent-compat` 使用同一套协议 bot 能力，并额外提供服务端模组接口：`/mcagent status|help|version|payloads|sessions|players|where|nearby|menu` 返回 `[mcagent:json]` 结构化 JSON；`/mcagent menu` 以标准 `minecraft:generic_9x6` 打开 90 槽箱子窗口，`mc_screen` 可读槽位（含 `customName`），`mc_click {slot}` 可触发动作槽（0/1/2/3/4/5/8/53）并在聊天返回 JSON 回执。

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
│  ├─ src/main/java/dev/mcagent/compat/  McAgentCompatMod/CompatConfig/CompatState/CompatEvents/CompatJson/CompatCommands/AgentCompatMenu + mixin×3
│  ├─ src/main/resources/                META-INF/neoforge.mods.toml、mcagent_compat.mixins.json
│  ├─ build/libs/mcagent-compat-0.1.0.jar 构建产物（已复制到 servers/mods-build 与测试服 mods）
│  └─ testmod/                           仅测试用必需 payload 模组（mcagent_testmod，产物 testmod/build/libs/mcagent-testmod-0.1.0.jar）
├─ src/
│  ├─ index.js                           CLI 入口（serve | mcp --stdio | probe | connect | status | disconnect | adapters | cache | doctor）
│  ├─ config.js                          配置加载（默认值 + config/servers.json + 环境变量）
│  ├─ core/
│  │  ├─ agent.js                        McAgent：会话、probe/connect/disconnect/status、dispatch
│  │  ├─ router.js                       模式决策引擎（auto / 手动覆盖）
│  │  ├─ probe.js                        SLP、分类、Mineflayer 协议登录探测、失败分类
│  │  ├─ adapters.js                     适配器注册表 + 内置适配器 + 通用 marker adapter
│  │  ├─ mineflayer-compat.js            Paper 1.20.6 recipe 包绕过（移植自千灯纪兼容模块）
│  │  ├─ cache.js                        按服务器探测结果缓存（JSON 文件）
│  │  ├─ errors.js / logger.js / util.js 结构化错误、日志、NBT/聊天组件扁平化等
│  ├─ backends/
│  │  ├─ mineflayer.js                   协议 bot 后端（无客户端）
│  │  └─ headlessmc.js                   HeadlessMC 后端（headlessmc-mcp stdio 客户端）
│  └─ mcp/
│     ├─ server.js                       Streamable HTTP + stdio MCP 服务器 + /healthz + /api/*
│     └─ tools.js                        21 个统一 MCP 工具（zod schema）
├─ scripts/
│  ├─ start-mcp.mjs / stop-mcp.mjs       后台启动/优雅停止 MCP HTTP 服务器并校验端口
│  └─ servers.mjs                        本地测试服务器 start/stop/restart/status/logs（vanilla/NeoForge×3/marker-proxy）
├─ servers/
│  ├─ vanilla/                           本地 vanilla 1.21.1 服务器（25570，离线）
│  ├─ neoforge-1.21.1/                   本地 NeoForge 21.1.248 服务器（25571）+ mods/rollinggate-required.jar
│  ├─ neoforge-1.21.1-patched/           同上 + mods/azalea-bridge-2.5.0.jar（25572）
│  ├─ neoforge-1.21.1-mcagent/           同上 + mods/mcagent-compat-0.1.0.jar + mods/mcagent-testmod-0.1.0.jar（25574）
│  ├─ mods-build/                        rollinggate-required.jar、mcagent-compat-0.1.0.jar、mcagent-testmod-0.1.0.jar（及原始 jar 与 azalea-bridge 2.5.0 来源留存）
│  └─ templates/                         server.properties 模板
├─ cache/                                headlessmc-mcp 发布物（exe/jar/SHA256SUMS）、NeoForge 安装器
├─ .hmc-home/                            HeadlessMC 项目内数据目录（XDG/APPDATA/.minecraft/profile/日志，约 3.9 GB）
├─ run/                                  运行期状态：日志、PID 文件、截图目录、server-cache.json（run/state）
├─ evidence/                             实测证据（results JSON、logs 日志、screenshots GUI/渲染文本）
└─ test/
   ├─ unit/                              31 个单元测试（probe 8 / router 20 / cache+recipe-bypass 3）
   └─ e2e/                               lib.mjs、marker-proxy.mjs、stdio-smoke.mjs、vanilla.mjs、adapted.mjs、mcagent-compat.mjs、mcagent-compat-client.mjs、headlessmc.mjs、run-all.mjs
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
  - `servers/neoforge-1.21.1-mcagent`：从 25571 复制出来的独立目录（`-Xmx1024M`）+ `mods/rollinggate-required.jar` + `mods/mcagent-compat-0.1.0.jar` + `mods/mcagent-testmod-0.1.0.jar`；MOTD 为 `mc-agent local NeoForge compat test`，**运行期由 mcagent-compat 自动追加** `[mc-agent:adapter=mcagent-compat]`。
  - 自研 mod 构建/安装：`cd compat-mod && .\build.ps1 build --no-daemon`（项目内 `.gradle-home`；产物 `compat-mod/build/libs/mcagent-compat-0.1.0.jar`，测试模组在 `compat-mod/testmod/build/libs/mcagent-testmod-0.1.0.jar`）；把主 jar 复制到任意 NeoForge 21.1.x 服务端 `mods/` 即生效，无需改服务器 jar 或安装外部 coremod。详见第 4.5 节。
  - 端口：vanilla `25570`、NeoForge 未适配 `25571`、NeoForge+azalea-bridge `25572`、marker 测试代理 `25573`、NeoForge+自研 mcagent-compat `25574`。**不使用 8765/8766/25565。**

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
    "mc-agent": { "type": "http", "url": "http://127.0.0.1:8767/mcp" }
  }
}
```

```json
{
  "mcpServers": {
    "mc-agent": {
      "command": "node",
      "args": ["D:\\CODE\\mc-agent\\src\\index.js", "mcp", "--stdio"]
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
node src/index.js probe 127.0.0.1:25574                  # 自研 mcagent-compat 服 → adapted:mcagent-compat
node src/index.js connect 127.0.0.1:25574 --mode adapted:mcagent-compat --stay
node src/index.js connect 127.0.0.1:25570 --mode mineflayer --force-probe
```

推荐 AI 使用流程：`mc_status`（空闲/连接状态）→ `mc_probe`（可选，查看决策与证据）→ `mc_connect {hostPort:"host:port"}`（auto；或手动 `mode`）→ `mc_state` / `mc_observe` / `mc_screen` → 连接 `adapted:mcagent-compat` 时可用 `mc_chat "/mcagent status|payloads|menu|nearby…"` 获取结构化 JSON，用 `mc_screen`/`mc_click {slot}` 操作标准 9x6 箱子菜单 → 动作（`mc_move`/`mc_look`/`mc_interact`/`mc_click`/`mc_set_text`/`mc_press_key`/`mc_chat`）→ `mc_disconnect`。

---

## 8. 统一 MCP 工具清单（21 个）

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
| `mc_chat` | `message`（≤256 单行，`/` 开头为命令） | 所有模式可用；mineflayer `bot.chat`，headlessmc `chat`；连接 `adapted:mcagent-compat` 时可用 `/mcagent status|help|version|payloads|sessions|players|where|nearby|menu|reset` 获取 `[mcagent:json]` 结构化回复 |
| `mc_move` | `forward?`(-1..1)、`strafe?`(-1..1，正=左)、`jump?`、`sprint?`、`sneak?`、`ticks?`、`durationMs?`、`yaw?`、`pitch?` | mineflayer：真实物理控制并返回位移；headlessmc：`key` 按住/释放并返回 `get_state` 位置差 |
| `mc_look` | `yaw?`、`pitch?` 或 `x?/y?/z?` | mineflayer/adapted 可用；headlessmc 返回 `UNSUPPORTED_BY_MODE` |
| `mc_interact` | `action`=`use_item\|use_block\|dig_block\|break_block\|place_block\|attack_entity\|switch_hotbar\|respawn\|drop_item` + 各动作参数（`x/y/z`、`face`、`entityId`/`type`/`radius`、`slot`、`holdTicks`、`offhand`、`all`、`timeoutMs`） | mineflayer/adapted 可用；headlessmc 返回 `UNSUPPORTED_BY_MODE` |
| `mc_click` | `elementId?`/`id?`（headlessmc GUI 元素）、`slot?`（mineflayer 槽位）、`button?`、`mode?` | headlessmc：点击按钮/控件并返回新 screen；mineflayer：`clickWindow` 点击背包/容器槽位（`adapted:mcagent-compat` 的 `/mcagent menu` 标准 9x6 菜单槽位 0–5/8/53 为动作槽，点击后返回新 screen 并在聊天回 JSON 回执） |
| `mc_set_text` | `elementId?`/`id?`、`text` | headlessmc GUI 文本框；mineflayer `UNSUPPORTED_BY_MODE` |
| `mc_press_key` | `key`（如 `escape`、`enter`、`e`、`t`、`key w -indefinite`） | headlessmc 原生按键；mineflayer `UNSUPPORTED_BY_MODE` |
| `mc_game_command` | `command`、`timeoutSeconds?` | headlessmc 执行 HMC-Specifics 原始命令（`render`/`metrics`/`key`/`respawn`/`screenshot` …）；mineflayer `UNSUPPORTED_BY_MODE` |
| `mc_wait` | `ms?` 或 `ticks?` | 等待并返回最新 state |
| `mc_logs` | `lines?`、`filter?`（正则，headlessmc） | mineflayer：聊天/系统消息环形缓冲；headlessmc：`instance_log` + headlessmc-mcp stderr |
| `mc_backend_raw` | `tool`、`args?`（仅允许白名单内的 headlessmc-mcp 工具） | 直通 `get_state/get_screen/click/set_text/press_key/chat/connect/disconnect/wait_for/game_command/instance_log/list_instances/hmc/...` |

### 错误码（节选）

`INVALID_ARGS`、`SERVER_UNREACHABLE`、`CONNECT_FAILED`（details 带 `stage/reason/logs/routing`）、`NOT_CONNECTED`、`NOT_IN_WORLD`、`UNSUPPORTED_BY_MODE`（带 `capability/supported/capabilities`）、`MODE_NOT_AVAILABLE`、`MODE_UNSUPPORTED`、`HEADLESSMC_UNAVAILABLE`、`HEADLESSMC_LAUNCH_FAILED`、`ACTION_FAILED`、`TIMEOUT`、`BACKEND_ERROR`。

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
- 25574 的 `clientMods` 只用于「强制 `mode=headlessmc` 验证真实 NeoForge 客户端也能连」时自动复制服务端所需模组；`mode=auto`（默认）会因 SLP 标记直接路由 `adapted:mcagent-compat`，不会读取/使用 `clientMods`，也不启动客户端。
- **手动覆盖优先级**：工具参数 `mode` > `servers["host:port"].mode` > `defaults.mode` > `auto`。
- 环境变量（主要）：`MC_AGENT_PORT`(8767)、`MC_AGENT_HOST`、`MC_AGENT_URL`（CLI 委托目标）、`MC_AGENT_MODE`、`MC_AGENT_USERNAME`、`MC_AGENT_VERSION`、`MC_AGENT_AUTH`、`MC_AGENT_CACHE_TTL_MS`、`MC_AGENT_LOGIN_PROBE`、`MC_AGENT_PING_TIMEOUT_MS`、`MC_AGENT_PROBE_TIMEOUT_MS`、`MC_AGENT_SERVERS_FILE`、`MC_AGENT_HMC_HOME`、`MC_AGENT_HMC_BIN`、`MC_AGENT_HMC_JAR`、`MC_AGENT_HMC_RUNTIME`、`MC_AGENT_HMC_VERSION`、`MC_AGENT_HMC_LOADER`、`MC_AGENT_HMC_PROFILE`、`MC_AGENT_HMC_JVM_ARGS`、`MC_AGENT_HMC_LAUNCH_TIMEOUT`、`MC_AGENT_HMC_CONNECT_TIMEOUT`、`MC_AGENT_HMC_EXTRA_MODS`（分号分隔）、`MC_AGENT_HMC_KEEP_CLIENT`、`MC_AGENT_HEADLESSMC_ENABLED`、`MC_AGENT_LOG_LEVEL`。
- 缓存文件：`run/state/server-cache.json`（可用 `MC_AGENT_CACHE_FILE` 改路径）。

---

## 10. 实测证据

最终一键验收（2026-12-17，本机；`run-all` 覆盖除单独真实客户端验证外的全部步骤）：

```powershell
node scripts/servers.mjs start all      # 或由 run-all 自动启动
node test/e2e/run-all.mjs               # 单元 → stdio → vanilla → adapted → mcagent-compat → headlessmc → stop servers → cleanup
```

结果：**PASSED**（`evidence/results/e2e-summary.json`、`evidence/results/cleanup.json`）：

| 步骤 | 结果 | 报告 / 日志 |
|---|---|---|
| 单元测试 | **31/31**（probe 8、router 20、cache/compat 3；新增 mcagent-compat adapter 路由/手动覆盖测试） | `evidence/logs/unit-tests.log` |
| stdio 传输冒烟（官方 SDK `StdioClientTransport`） | **11/11**（tools/list=21、idle status、probe→mineflayer、connect、state、observe、chat、disconnect；服务端日志记录 `StdioBot joined/left`） | `evidence/results/e2e-stdio-smoke.json`、`evidence/logs/e2e-stdio-smoke.log` |
| **场景 1：vanilla 1.21.1（25570）** | **37/37** | `evidence/results/e2e-vanilla.json` |
| **场景 2：适配模式（25572 签名 / 25573 显式标记）** | **44/44** | `evidence/results/e2e-adapted.json` |
| **场景 3：mcagent-compat 自研 mod（25574）** | **68/68** | `evidence/results/e2e-mcagent-compat.json`、`evidence/logs/e2e-mcagent-compat.log` |
| **场景 4：HeadlessMC 回退（25571）** | **43/43** | `evidence/results/e2e-headlessmc.json` |
| **附加：真实 NeoForge 客户端连 mcagent-compat 服（25574，强制 `mode=headlessmc`）** | **12/12**（单独脚本，不在 run-all 默认流程内，避免重复启动客户端） | `evidence/results/e2e-mcagent-compat-client.json`、`evidence/logs/e2e-mcagent-compat-client.log` |
| 路由矩阵汇总 | 5 条实测决策（vanilla / neoforge-bot-compat / azalea-bridge / **mcagent-compat** / headlessmc） | `evidence/results/route-matrix.json` |
| 清理校验 | 端口 8767/25570–25574 全部关闭；Java 进程 0；headlessmc 进程 0 | `evidence/results/cleanup.json` |

### 10.1 场景 1：vanilla → 自动选 `mineflayer`，不启动游戏客户端

- 探测：SLP `version="1.21.1" protocol=767`；Mineflayer 登录探测 `joined@spawn 529ms` → 决策 `mode=mineflayer, backend=mineflayer, adapter=null`，原因 *"vanilla server accepted the Mineflayer protocol login probe … → direct protocol bot, no game client"*。
- 连接：`mc_connect {hostPort:"127.0.0.1:25570", username:"MCPBot"}` → `mode=mineflayer, fromCache=true, connectDurationMs=521, processModel.launchesGameClient=false`。**进程表证据**：连接前后 `javaCount=3→3`（仅 3 个测试服务器 JVM：vanilla + 2 个 NeoForge），`headlessmc` 进程 0；服务器日志出现 `MCPBot joined the game`。
- `mc_state`：`(68.5, 67, -61.504)`，health 20，`minecraft:overworld`，`serverBrand=vanilla`。
- `mc_observe {radius:6}`：state + 附近方块 360 个非空气（`sand/grass_block/dirt/sandstone`）+ 实体 + 背包 + 聊天。
- `mc_chat`：`hello from mc-agent vanilla e2e` 出现在服务器日志 `<MCPBot> …`；`/list` 命令回复（`players online`）被 `mc_logs` 聊天缓冲捕获。
- `mc_move {forward:1, ticks:20, sprint:true, jump:true}`：位移 **5.577 格**（968 ms，真实物理 Δy=+0.252）；`mc_look {yaw:90,pitch:12}` → `yaw=90, pitch=12`；`mc_interact switch_hotbar 3` 生效且 `mc_observe.inventory.selectedSlot=3`。
- 不支持能力：`mc_screenshot` → `isError UNSUPPORTED_BY_MODE`（`mode=mineflayer, backend=mineflayer`）；`mc_press_key`、`mc_game_command` 同样返回结构化 `UNSUPPORTED_BY_MODE`；越界 `mc_interact use_block` 返回 `ACTION_FAILED` 而非崩溃。
- 断开后服务器日志 `MCPBot left the game`；进程计数恢复基线。

### 10.2 场景 2：适配模式（NeoForge + 服务端兼容 coremod → 协议 bot 直连，不起客户端）

测试服务器：NeoForge 21.1.248 + `rollinggate-required.jar`（必须客户端安装的 payload 模组）+ `azalea-bridge-2.5.0.jar`。作为对照，**未打 coremod 的 25571 会拒绝协议 bot**（`modded-reject`，NeoForge 原文 *"You are trying to connect to a server that is running NeoForge, but you are not. Please install NeoForge Version: 21.1.248…"*），证明拒绝确实由模组/协商导致。

- **A) 签名检测（25572，MOTD 无标记）**：
  - `mc_probe` → `mode=adapted:neoforge-bot-compat, backend=mineflayer, adapter=neoforge-bot-compat`；证据：`status.isModded=true` + 登录探测 `joined@spawn` + *"modded server family=neoforge … server-side compat or no client-required components"*；服务器日志含 `[AzaleaBridge] v2.5.0 loaded`、`Patching NetworkComponentNegotiator.negotiate()`、`negotiate() patched: 4 return point(s)`。
  - `mc_connect {username:"AdaptBot"}` → `mode=adapted:neoforge-bot-compat, fromCache=true, connectDurationMs=870`；**进程表证据**：连接前后 `javaCount=3→3`、`headlessmc=0`（未启动客户端）；服务器日志 `AdaptBot joined the game`。
  - `mc_state`：位置 `(73.5, 69, -40.36)`，`serverBrand=neoforge`；`mc_observe` 有真实方块；`mc_chat` 进入服务器日志；`mc_move` 在 1 个朝向受阻后换向成功移动 **2.989 格**（20 ticks）；`mc_look yaw=180` 生效；`mc_screenshot` → `UNSUPPORTED_BY_MODE` 且 `mode=adapted:neoforge-bot-compat`。
- **B) 显式标记（25573 = `marker-proxy` → 25572）**：测试用 TCP 代理只在 SLP 状态响应里注入 ` [mc-agent:adapter=azalea-bridge]`，登录/游戏字节原样转发。`mc_probe` → `mode=adapted:azalea-bridge, adapter=azalea-bridge`，证据含 `explicit adapter marker: azalea-bridge` + 登录探测 `joined`；`mc_connect {username:"MarkerBot"}` → `adapted:azalea-bridge` 成功进服、聊天进服务器日志、`javaCount` 不变、`headlessmc=0`；断开后 `MarkerBot left the game`。
- **C) 手动覆盖 / 缓存 / 失败诊断**：
  - `mc_probe {mode:"adapted:azalea-bridge"}` / `{mode:"mineflayer"}` / `{mode:"headlessmc"}` 均返回 `override=true` 和手动原因；非法模式 `warp-drive` → `INVALID_ARGS`。
  - 在未适配的 25571 上强制 `mode=mineflayer` → `CONNECT_FAILED`，错误包含 NeoForge 拒绝原文、`mode/backend`、`details.routing`，且无任何 Java/HeadlessMC 残留，agent 保持空闲。
  - 缓存：`mc_probe useCache=true` 返回 `cached=true`；`mc_cache` 记录 `25572→adapted:neoforge-bot-compat`、`25573→adapted:azalea-bridge`；`clear:true` 后清空。

### 10.3 场景 3：mcagent-compat 自研 mod（NeoForge 25574 → 协议 bot 直连，不起客户端）

测试服务器：NeoForge 21.1.248 + `rollinggate-required.jar`（必需客户端 payload）+ `mcagent-testmod-0.1.0.jar`（必需 `mcagent_test:sync`/`hello` + 登录/周期发送 clientbound payload）+ `mcagent-compat-0.1.0.jar`；MOTD 原为 `mc-agent local NeoForge compat test`，mod 启动时自动追加 `[mc-agent:adapter=mcagent-compat]`。报告：`evidence/results/e2e-mcagent-compat.json`（**68/68**）、完整日志 `evidence/logs/neoforge-mcagent-server.log`、菜单窗口快照 `evidence/screenshots/mcagent-compat-menu-screen.json`。

- **启动/标记**：服务端日志含 `[mcagent-compat] v0.1.0 ready: adapterId=mcagent-compat marker=[mc-agent:adapter=mcagent-compat]`；`mc_probe 25574` 的 Ping 原始 JSON 含 `description: "mc-agent local NeoForge compat test\n[mc-agent:adapter=mcagent-compat]"`、`isModded:true`。
- **探测（auto）**：`mc_probe` → `mode=adapted:mcagent-compat, backend=mineflayer, adapter=mcagent-compat`；证据链：SLP `isModded=true` + `explicit adapter marker: mcagent-compat` + `Mineflayer login probe: joined at stage spawn (1832ms)` + adapter 证据（`modded server family=neoforge admitted by the mcagent_compat mod (vanilla-protocol connection path)`、`protocol login probe succeeded`）。探测不启动任何进程。
- **连接（auto，无客户端）**：`mc_connect {username:"CompatBot"}` → `mode=adapted:mcagent-compat, adapter=mcagent-compat, fromCache=true, connectDurationMs=1997, processModel.launchesGameClient=false`；**进程表证据**：连接前后 `javaCount` 不变、`headlessmcCount=0`；服务端日志 `CompatBot joined the game` 且 `[mcagent-compat] vanilla-protocol player joined: CompatBot ... compatBypass=true skippedRequiredComponents=...`。
- **state/observe/chat/动作**：`mc_state` 位置 `(55.5, 65, -60.694)`、`serverBrand=neoforge`；`mc_observe {radius:6}` 有真实方块/实体/背包/聊天；`mc_chat "hello from mcagent-compat e2e"` 进入服务端日志；`mc_move {forward:1, jump:true, ticks:20}` 位移 **3.056 格**（959ms）；`mc_look yaw=180` 生效；`mc_interact switch_hotbar 3` 生效；`mc_screenshot` → 结构化 `UNSUPPORTED_BY_MODE`（`mode=adapted:mcagent-compat, backend=mineflayer`）。
- **结构化命令**（`mc_chat "/mcagent …"` + `mc_logs` 解析 `[mcagent:json]`）：
  - `/mcagent status`：`mod=mcagent_compat, version=0.1.0, adapter=mcagent-compat, marker=[mc-agent:adapter=mcagent-compat]`，`config.admitVanillaClients=true`；`stats={compatJoins:2, configNegotiationBypasses:2, requiredComponentSkips:8, clientboundPayloadsDropped:3, ...}`（含 probe + CompatBot 两次 vanilla 加入）；`sessions` 含 `CompatBot` 且 `compatBypass=true`。
  - `/mcagent help` 返回命令清单与 `menuLayout`；`/mcagent version`、`where`（坐标/维度/血量/延迟/compat=true）、`players`（CompatBot `compat=true`）、`nearby 2`（`nonAir>0` + `topBlocks`）、`sessions` 均返回预期 JSON。
  - `/mcagent payloads`：`requiredComponents` 记录 4 个被跳过的必需模组通道 `mcagent_test:sync`、`mcagent_test:hello`、`rolling_gate:server_rules_sync`、`rolling_gate:server_rules_hello`；`outbound` 记录被丢弃的 `mcagent_test:sync`。
- **入站模组 payload 安全忽略**：测试脚本用第二个协议 bot `InboundBot`（直连 Mineflayer）发送已注册的必需 serverbound payload `mcagent_test:hello`（空 body）→ 未被断开；服务端日志 `[mcagent-compat] ignored unsupported serverbound mod payload mcagent_test:hello ...`；`/mcagent payloads` 的 `inbound` 出现 `mcagent_test:hello`，`serverboundPayloadsIgnored >= 1`。
- **标准容器窗口（`minecraft:generic_9x6`）**：
  - `/mcagent menu` 返回 `{action:"menu_opened", windowId:1, menuType:"minecraft:generic_9x6", title:"mc-agent compat", layout}`；`mc_screen` 返回 `screen:"minecraft:generic_9x6"`、`title:"mc-agent compat"`、`slots.length=90`。
  - 槽位读取：0=`book` customName `action: status`、1=`paper action: players`、2=`compass action: nearby`、3=`barrier action: payloads`、4=`clock action: refresh`、5=`nether_star action: sessions`、8=`apple action: give_apple`、9=`emerald "compat: joins=..."`、17=`map "adapter: mcagent-compat"`、53=`barrier action: close`；18+ 显示被跳过载荷 Top 列表。
  - 点击动作：点展示槽 9 → 物品仍在槽内（只读）；`mc_click slot=4` → 返回 `action:"refresh"` JSON ack 且 `mc_screen` 槽 13 `menu_clicks>=1`；`mc_click slot=0` → 返回完整 status JSON；`mc_click slot=8` → ack `{action:"give_apple", applesGiven:1}`，`mc_observe` 背包苹果数 **1→2**（`invAfterItems: apple x2`）且窗口槽 15 显示 `apples_given=1`；`mc_click slot=53` → ack `{action:"close"}` 且随后 `mc_screen.screen=null`。完整窗口快照见 `evidence/screenshots/mcagent-compat-menu-screen.json`。
- **重复 payload 丢弃与日志去重**：testmod 每 100 tick 向玩家发送 `mcagent_test:sync`；测试中 `outbound` 计数增至 7、`clientboundPayloadsDropped>=2`，但服务端日志中 `dropped unsupported clientbound mod payload mcagent_test:sync` **恰好 1 次**（首次 INFO，后续静默计数），`bypassing required network component mcagent_test:sync` 也恰好 1 次（多次登录只记首次）。
- **健康检查**：服务端日志无 `UnsupportedOperationException`、`ReportedException`、`Encountered an unexpected exception`、`Ticking entity`、`NullPointerException` 或 crash；断开后 `CompatBot left the game`，`mc_status` 空闲，`mc_probe` 仍可路由 `adapted:mcagent-compat`（服务端存活）。
- **覆盖/缓存/对照**：`mode=adapted:mcagent-compat` 覆盖 `override=true` 且无 warning；`mode=mineflayer`/`headlessmc` 覆盖正常；缓存记录 `127.0.0.1:25574→adapted:mcagent-compat`，`useCache=true` 命中；**未装 compat mod 的 25571** 仍 `failureKind=modded-reject`（原文 *"…Please install NeoForge Version: 21.1.248…"*），自动路由回退 `headlessmc`；缓存末尾清空。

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
- 聊天/命令：`mc_chat` 文本进入服务器日志 `<Offline> hello from mc-agent headlessmc e2e`；`/list` 命令回复（`players online`）出现在 `render` 文本与客户端 `latest.log`；`mc_logs` 返回真实客户端 `instance_log`。
- 移动：`mc_move` 通过 HMC `key` 按住 `w`+`space` 0.9 s，位置移动 **0.408 格**（`movedDistance=0.408`，首次朝向受阻后重试成功）；`get_state` 前后位置差为证据。
- 原始命令：`mc_game_command "render 400 -t"` 返回带坐标的渲染文本行（含聊天/HUD 文本）；`metrics tps ping players` 返回指标表；`mc_backend_raw {tool:"list_instances"}` 显示 `instance 1: ... running ... controllable`。
- 不支持能力：`mc_look`、`mc_interact` → 结构化 `UNSUPPORTED_BY_MODE`（`mode=headlessmc`）。
- 断开：`mc_disconnect` → `stopped=true, forcedKill=false`（`stop_instance` → `Exited with code 0`）；服务器日志 `Offline left the game`；**进程表**：`javaCount 4→3`、`headlessmc 1→0`；客户端 `latest.log` 含 `[CHAT]` 记录与 `Stopping!`；MCP 服务器仍可响应 idle `mc_status`。
- 补充探索记录：`evidence/results/hmc-direct-test.json`（直接后端测试：首次启动 36.9 s；`w` 键 1.2 s 移动 7.576 格；`press_key e` 打开 InventoryScreen；`render 400 -t` 捕获聊天文本）。

### 10.5 场景 5：真实 NeoForge 客户端连 mcagent-compat 服（单独验证）

`test/e2e/mcagent-compat-client.mjs`（报告 `evidence/results/e2e-mcagent-compat-client.json`，**12/12**）：在仅启动 25574 的情况下，经统一 MCP 强制 `mc_connect {hostPort:"127.0.0.1:25574", mode:"headlessmc", forceProbe:true}`，用 HeadlessMC 启动真实 NeoForge 1.21.1 客户端（`clientMods` 自动复制 `rollinggate-required.jar` + `mcagent-testmod-0.1.0.jar`）：

- `mode=headlessmc, backend=headlessmc, processModel.launchesGameClient=true, gamePid` 存在；进程表 `javaCount +1` 且出现 `headlessmc-mcp`。
- 服务端日志 `Offline joined the game`、`<Offline> hello from real neoforge client`；**未**出现 `[mcagent-compat] vanilla-protocol player joined: Offline`（真实客户端走 NEOFORGE 路径，不是 OTHER，说明 compat 逻辑不影响正常 NeoForge 客户端）；服务端日志出现 testmod 发送的 `mcagent_test:sync` 且无异常；真实客户端 `latest.log` 含 testmod 加载/处理记录（见 `evidence/logs/headlessmc-client-mcagent-compat-latest.log`、`neoforge-mcagent-client-server.log`）。
- `mc_disconnect` 优雅停止客户端（`stopped=true`），服务端日志 `Offline left the game`，进程表恢复到基线（`javaCount` 回基线、`headlessmc=0`）。
- 测试脚本在结束时移除共享 HeadlessMC profile 中的 `mcagent-testmod-0.1.0.jar`，避免影响其它测试服（25571/25572 没有该模组）。

### 10.6 清理证据

`evidence/results/cleanup.json`：`ports {8767, 25570, 25571, 25572, 25573, 25574} = "closed"`，`portsAllClosed=true`，`javaPids=[]`、`headlessmc=[]`。`scripts/servers.mjs stop all` 与 `stop-mcp.ps1` 均验证过。当前无残留测试服务器/MCP/客户端进程。

---

## 11. 已验证 / 未验证 / 已知限制（如实说明）

**已在本机端到端验证（有日志/JSON/进程表证据）：**
- vanilla 1.21.1 离线服自动路由 `mineflayer`，不启动游戏客户端（java 进程数不变），state/observe/chat/命令/移动/转向/切快捷栏/不支持能力错误/断开清理。
- NeoForge 21.1.248 + 必需 payload 模组 + `azalea-bridge-2.5.0` coremod：未适配时协议 bot 在 configuration 阶段被 NeoForge 拒绝；加 coremod 后自动路由 `adapted:neoforge-bot-compat`（签名）或 `adapted:azalea-bridge`（显式标记）并用协议 bot 直连，全程无客户端 JVM；世界数据、聊天、移动、转向、断开均正常。
- **自研 `mcagent_compat` mod（25574，NeoForge 21.1.248 + rollinggate-required + mcagent-testmod）**：`mc_probe`/`mc_connect(auto)` 依据 SLP `[mc-agent:adapter=mcagent-compat]` 自动路由 `adapted:mcagent-compat`（协议 bot 直连，无客户端 JVM、无 headlessmc）；必需通道（rolling_gate 2 个 + mcagent_test 2 个）被记录放行；state/observe/chat/move/look/interact/switch_hotbar/`mc_screenshot` 结构化错误/断开清理均通过；`/mcagent status|help|version|payloads|sessions|players|where|nearby` 返回可解析 JSON；`/mcagent menu` 打开标准 `minecraft:generic_9x6` 90 槽窗口，`mc_screen` 读取槽位与 `customName`，`mc_click` 槽 4/0/8/53 动作生效（苹果 1→2、窗口关闭），展示槽只读；入站 `mcagent_test:hello` 被安全忽略并记录；testmod 周期 clientbound `mcagent_test:sync` 被重复丢弃计数（7 次）且服务端日志仅首次记录（不刷屏）；服务端无 `UnsupportedOperationException`/`ReportedException`/crash；未装 compat mod 的 25571 仍被拒并自动回退 `headlessmc`。
- **真实 NeoForge 客户端兼容**：强制 `mode=headlessmc` 用 HeadlessMC 启动真实 NeoForge 1.21.1 客户端（`rollinggate-required + mcagent-testmod`）连 25574 成功进服、聊天、处理 `mcagent_test:sync`；服务端未将其记录为 vanilla compat 会话（证明只影响 `ConnectionType.OTHER`）；断开后进程归零（`evidence/results/e2e-mcagent-compat-client.json` 12/12）。
- NeoForge 21.1.248 + 必需 payload 模组（无 coremod）：自动回退 `headlessmc`，HeadlessMC 无头启动真实 NeoForge 客户端（含所需客户端模组）进服；state/screen/click/set_text/press_key/chat/命令/GUI/`renderedText`/`render`/`metrics`/移动/断开清理全部通过；`mc_screenshot` 返回带 HMC 说明的结构化错误。
- HTTP Streamable 与 stdio 两种 MCP 传输均被官方 SDK 客户端驱动；`start-mcp.ps1`/`stop-mcp.ps1` 与 CLI 委托（connect/status/disconnect）验证通过。
- 单元测试覆盖：SLP 分类（vanilla/isModded NeoForge/forgeData/Forge/Youer/Paper 1.20.6/显式 marker/legacy）、NBT 踢出原因扁平化、失败分类、所有路由分支与手动覆盖、**mcagent-compat 显式 marker 路由与手动 `adapted:mcagent-compat`**、缓存、adapter 注册、registry 优先级、recipe 包绕过的逐字节行为。

**未做端到端验证 / 限制：**
- **仅本地离线服务器**：未登录真实 Microsoft 账号，未连接任何远程/他人服务器；`mc_connect auth:"microsoft"` 仅透传给 Mineflayer，未测试；在线模式服务器探测会返回 `MODE_NOT_AVAILABLE`（或需要真实账号配置）。HeadlessMC 离线账号名固定为 `Offline`（仅用于无头测试）。
- **mcagent-compat 版本/环境边界**：仅实测 **NeoForge 21.1.248 / MC 1.21.1** 服务端与离线模式；Mixin 目标按 21.1.248 方法描述符编写，未验证 21.1.x 其他小版本、21.2+、Forge/Fabric；不保证与其它同样修改网络层的 coremod（如同时安装 azalea-bridge）共存。
- **mcagent-compat 未绕过的服务端特性**：若服务端模组真的注册了 mandatory registry data map、客户端向扩展枚举（clientbound extensible enum）或自定义 feature flag，NeoForge 原生配置任务仍会拒绝 vanilla 协议客户端（设计上保留安全检查，不视为 bug）；仅“必需网络 payload 通道”会被放行。
- **mcagent-compat 功能边界**：被跳过的客户端逻辑/握手（如 RollingGate 规则同步）不会在 vanilla 协议 bot 上生效，仅记录；`ClientboundBundlePacket` 内部的模组 payload 由 NeoForge payloadSetup 过滤但未计入 `CompatState` 统计（直接 `ClientboundCustomPayloadPacket` 才计数）；`/mcagent` 查询/菜单命令对普通玩家开放（`reset` 需权限 2），未提供按玩家权限限制查询的配置；会话/统计仅内存保存，重启清零；菜单/命令只在 Mineflayer 协议 bot 与真实 NeoForge 客户端验证，未用 Azalea bot 实测；`customName` 读取依赖 Mineflayer `prismarine-item` 对 1.21.1 组件/item data 的解析。
- **千灯纪 Youer 真实服务器 / Paper 1.20.6 真实服务器未实测**：`adapted:youer` 与 `adapted:paper-recipe-compat` 的路由、预匹配与 recipe 绕过逻辑已实现并有单元测试（假 client 逐字节验证 0x77 丢弃与恢复），但未下载/启动真实 Paper 1.20.6 或 Youer 服务器做端到端连接；千灯纪服务器上的插件/自定义配方行为未验证。
- **azalea-lab 的 Rust/Azalea bot 未构建未实测**（本机无 Rust nightly/Docker）；只用其 Java 服务端 coremod `azalea-bridge-2.5.0.jar` 做适配端到端验证。本机测试模组为 RollingGate + mcagent-testmod（2 个需客户端 payload 的模组），未测试 100+ 模组打包场景；`adapted` 模式对大量自定义 payload（尤其 bundle/registry/菜单同步类模组）的协议 bot 兼容性未知。
- `adapted:neoforge-bot-compat` 是签名检测路由名，不能证明服务端实际安装的是哪一个兼容 coremod/模组；显式 marker 才是权威声明。`neoforge-bot-compat` 这个具体第三方模组本身没有下载/实测（本地用 azalea-bridge 验证了同类服务端兼容机制）。
- **HeadlessMC 模式能力边界**：无 `mc_look`、无 `mc_interact`（HMC-Specifics 没有鼠标视角/世界交互命令）；`mc_move` 基于 `key` 按键按住/释放，依赖游戏按键绑定且会被地形阻挡（不是寻路）；无 PNG 截图（无头模式禁用渲染；`mc_screenshot` 结构化说明原因）；无方块/实体/背包快照（只有 `player.*` 指标、GUI 树与 `renderedText`）。
- HeadlessMC 的 `launch_client` 对 1.21.1 会解析最新 NeoForge 21.1.x（本次 21.1.268 客户端连接 21.1.248 服务端成功）；如需严格同版本或其它 MC 版本/加载器，可改 `headlessmc.mcVersion/loader` 或使用 profile，但只有 1.21.1 + neoforge 路径经过实测。真实客户端必须安装与服务端一致的必需模组（用 `clientMods` 自动复制）。
- Mineflayer 模式仅支持 `minecraft-protocol` 有数据的版本（实测 1.21.1；1.20.6 recipe 绕过为单元验证）；不支持版本会在探测后回退 `headlessmc`；协议 bot 的 `mc_screenshot` 永远不可用；`mc_observe` 方块扫描仅限已加载区块与半径 ≤16；容器/合成/实体交互仅覆盖已实现动作。
- 本机首次运行 HeadlessMC 需要联网下载客户端/依赖（实测首次约 37–75 s；之后更快）；`.hmc-home` 约 3.9 GB（含从本机只读复制的 Minecraft `assets/objects`，用于避免逐文件慢速下载；可删除让 HeadlessMC 按需重下），`servers/` 约 0.9 GB（新增独立 25574 服务端目录），`compat-mod/.gradle-home` 为项目内 Gradle/NeoForm 依赖缓存（首次在新机器构建需联网），`node_modules` 约 0.5 GB。
- 本机调研中遇到的两个外部问题及规避：① 当前 HeadlessMC 3.0.0-RC8 内置的 foojay Java 下载响应解析失败（返回体过长），已用 `hmc.java.versions` + `hmc.java.download=false` 规避；② 无头 profile 首次启动停在 `AccessibilityOnboardingScreen`，已用 `options.txt` + 自动菜单等待规避。
- 单会话：同一 `McAgent` 同时只保留一个活动连接（重连会先断开旧会话）；`mc_connect` 为 `auto` 时若已有缓存会直接复用（`forceProbe:true` 强制重探测）。MCP 服务器只监听 `127.0.0.1`、无认证，且所有 HTTP 会话共享同一个 agent 会话状态。
- 测试脚本面向 Windows（进程表用 `tasklist`，在当前沙箱被拒时回退 PowerShell `Get-Process`）；`node --test`、stdio MCP 与 HeadlessMC 客户端需要通过管道 spawn 子进程，在本任务的受限沙箱里需要放宽权限（`danger-full-access`）才能运行；普通 Windows 终端不受影响。`run-all` 默认不包含真实客户端兼容测试脚本，需单独运行；运行真实客户端测试后要确保 HeadlessMC 共享 profile 不含 `mcagent-testmod` 再跑 25571 回退场景（脚本已自动清理）。
- 构建环境限定：本机 JDK 21.0.12 下 NeoFormRuntime  JDK 编译 1.21.1 源码失败，因此 `build.gradle` 使用 ECJ（`useEclipseCompiler = true`）；已验证 `build.ps1`/`gradlew.bat` 在项目内 `.gradle-home` 可重复构建且产物哈希一致。
- `public` 端口约定：本地测试固定 25570–25574 与 8767；未改动 25565/8765/8766。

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
# 真实 NeoForge 客户端连 mcagent-compat 服（单独；需先启动 neoforge-mcagent 25574）
node test/e2e/mcagent-compat-client.mjs
node --test test/unit/probe.test.mjs test/unit/router.test.mjs test/unit/cache-compat.test.mjs
# 受限沙箱中可用进程内测试运行器避免 spawn EPERM：
node --test --test-isolation=none test/unit/probe.test.mjs test/unit/router.test.mjs test/unit/cache-compat.test.mjs

# 重新构建自研 compat mod（项目内 .gradle-home，不污染全局）
cd compat-mod; .\build.ps1 build --no-daemon
```

- `evidence/results/e2e-*.json`：每个场景的全部检查项、请求/响应摘要、决策与证据、进程表基线/前后对比、服务器/客户端日志尾部。
- `evidence/results/e2e-mcagent-compat.json`：自研 mcagent-compat 场景 68 项检查（含 `/mcagent` JSON 输出、菜单窗口快照摘要、payload 跳过/丢弃/忽略统计、日志去重、服务端健康、未适配 25571 对照）。
- `evidence/results/e2e-mcagent-compat-client.json`：真实 NeoForge 客户端连 25574 的 12 项检查（进程表 + 服务端/客户端日志尾部）。
- `evidence/results/route-matrix.json`：五条实际路由决策（vanilla→mineflayer；25572 签名→adapted:neoforge-bot-compat；25573 marker→adapted:azalea-bridge；**25574 marker→adapted:mcagent-compat**；25571 未适配→headlessmc）。
- `evidence/results/cleanup.json`：端口释放与残留进程检查。
- `evidence/logs/`：单元测试、各场景控制台、MCP 服务器（vanilla/adapted/mcagent-compat/headlessmc）、四台服务器日志（含新增 `neoforge-mcagent-server.log`）、marker-proxy、HeadlessMC launcher/MCP 日志、真实客户端 `latest.log`（含 `headlessmc-client-mcagent-compat-latest.log`）。
- `evidence/screenshots/`：HeadlessMC 模式的 GUI 元素树 JSON（InventoryScreen / PauseScreen）、`renderedText` 文本与 `mc_observe` 快照；新增 `mcagent-compat-menu-screen.json`（`/mcagent menu` 标准 9x6 容器窗口的完整 `mc_screen` 90 槽输出）。**没有伪造的 PNG 截图**：无头模式禁用渲染，协议 bot 无渲染器，已在工具中如实返回结构化错误。
- `evidence/results/hmc-direct-test.json`：后端直接集成探索记录（补充证据）。
- 证据说明见 `evidence/README.md`。
