# 系统架构与自动路由

[返回首页](../README.md) · [项目流程图](flowchart.md) · [配置与排错](configuration.md) · [开发指南](../CONTRIBUTING.md)

## 1. 请求与会话流转

```text
CLI / WebUI ── HTTP /api/*（或进程内调用）─┐
MCP 客户端  ── HTTP /mcp 或 stdio ────────┴─ McAgent（单活动会话中枢）
                                             ├─ 读取配置与磁盘路由缓存
                                             ├─ Ping → 登录探测 → 适配器匹配 → 路由决策
                                             └─ 建立活动后端连接
                                                ├─ Mineflayer（原版协议端 / 服务端适配协议端）
                                                └─ HeadlessMC + AgentBridgeServer（真实客户端）
```

- [src/legacy/index.js](../src/legacy/index.js) 负责 CLI 解析与 HTTP 委托。[src/legacy/mcp/server.js](../src/legacy/mcp/server.js) 提供 MCP Streamable HTTP / stdio、WebUI 静态资源与本地 REST API。[src/legacy/mcp/tools.js](../src/legacy/mcp/tools.js) 负责按工具集向 SDK 注册工具、包装响应和附带待处理指令。
- [工具注册表](../src/legacy/tools/registry.js) 汇总按领域拆分的内置工具定义。MCP 注册、HTTP 与 CLI 入参校验、[工具监控](../src/legacy/core/tool-monitor.js)共用同一份清单。每个定义可声明后端方法、所需能力、技能方法与占用角色控制权的条件。内部任务和自定义工具仍按各自的规则校验。
- [McAgent](../src/legacy/core/agent.js) 统一管理探测、连接、动作分发、导航、技能、记忆、陪伴总线与断开。同一 HTTP 服务内的多个 MCP 会话共享同一个活动游戏连接。
- `mode` 表示路由选型结果，`backend` 表示底层执行引擎：例如 `adapted:minecraftagentmux-compat` 仍运行在 [Mineflayer](../src/legacy/backends/mineflayer.js) 上，只有 `headlessmc` 会通过 [HeadlessMC 后端](../src/legacy/backends/headlessmc.js) 启动游戏客户端 JVM。

### 高阶技能如何协作

每个 `McAgent` 持有一个 [AgentSkills](../src/legacy/core/skills/shortcuts.js)。工具注册表的 `skillMethod` 仍对应这个类的方法。它持有箱子记忆、路标和建造器，每次调用时从当前会话获取后端。技能之间通过同一个实例协作，例如战斗调用 `skills.inventory()` 换装，建造调用 `skills.world()` 放置方块。

| 要修改的行为 | [src/legacy/core/skills/](../src/legacy/core/skills/) 中的实现 |
| --- | --- |
| 合成、递归获取 | `craft.js`、`obtain.js` 分别调用原有规划器，通过 `craft-context.js` 共用材料、容器和工作站信息 |
| 容器存取、背包、烧炼 | `container.js`、`inventory.js`、`smelt.js`。合成和烧炼通过 `workstation.js` 复用或放置工作站 |
| 世界观察与交互 | `world.js` 的 `WORLD_ACTIONS` 分派各动作。`combat.js` 负责战斗，`placement.js` 负责放置 |
| 建造与路标 | `builder.js` 执行蓝图，`waypoint.js` 校验存档身份与落脚点 |
| 跨技能辅助逻辑 | `block-approach.js` 处理交互距离、站位和视线重试，`skill-data.js` 处理方块列表与物品计数 |

---

## 2. 自动路由决策（`mode: "auto"`）

[probe.js](../src/legacy/core/probe.js) 先执行 Server List Ping，提取版本、协议号、MOTD、`isModded` 与 Forge/NeoForge 信息；在 `loginProbe: true`（默认）下再进行短暂协议登录探测（离线探测名取用户名前 14 字符加 `_p`，Microsoft 认证使用随机离线探测名），记录登录阶段与断开原因后立即退出。`joined` 与 `login-only` 均视为协议登录探测成功。

[router.js](../src/legacy/core/router.js) 根据探测证据输出最终 `decision`（含 `mode`、`reason`、`evidence`、`warning`）：

| 探测条件 | 自动路由结果 |
| --- | --- |
| Ping 失败 | 返回 `SERVER_UNREACHABLE` |
| 协议登录成功且命中适配器 | `adapted:<id>`（优先显式标记） |
| 协议登录成功且无适配器命中 | `mineflayer` |
| 服务器拒绝离线认证 | 离线模式返回 `MODE_NOT_AVAILABLE`；显式配置 Microsoft 认证时尝试协议端 |
| 白名单拒绝探测账号 | 保留匹配的协议适配器，提示实际连接需使用获准账号 |
| 模组服因必需通道/数据映射/协议拒绝登录 | 回退至 `headlessmc` |
| 非模组服版本不兼容或其他协议登录失败 | 回退至 `headlessmc` |

关闭登录探测（`loginProbe: false`）时，支持的原版服默认选择 `mineflayer`，带显式适配标记的服选择对应 `adapted:<id>`，无适配依据的模组服或不支持的协议版本建议 `headlessmc`。仅靠 Ping 做出的建议会附带提示，且不会覆盖已验证缓存。若通过 `MC_AGENT_HEADLESSMC_ENABLED=false` 禁用了 HeadlessMC，需要真实客户端的路由会返回 `MODE_NOT_AVAILABLE`。

---

## 3. 协议适配器与兼容边界

[适配器注册表](../src/legacy/core/adapters.js) 识别 MOTD 或版本名中的 `[minecraftagentmux:adapter=<id>]`（兼容旧前缀 `[mc-agent:adapter=<id>]` 与旧 ID `mcagent-compat`）。未知 ID 会落到通用协议配置，不会凭空获得额外能力。

| 适配器 ID | 识别方式与能力 |
| --- | --- |
| `minecraftagentmux-compat` | 由 [compat-mod](../compat-mod/README.md) 附加标记，放宽握手校验，提供 `/mcagent` 命令、标准箱子菜单与动态模组注册表 HTTP 桥 |
| `azalea-bridge` | 显式标记（或本地代理测试标记） |
| `neoforge-bot-compat` | 显式标记，或模组服接受普通协议登录时的泛化签名 |
| `youer` | 识别 Youer、Mohist、Arclight 等混合端 |
| `paper-recipe-compat` | 匹配 Paper 家族 1.20.6，规避不兼容的配方数据包 |

### 协议兼容层与动态模组注册表

- [mineflayer-compat.js](../src/legacy/core/mineflayer-compat.js) 针对 1.21.1 修正配方序列化器编号（仅采用完整解析的数据包），并允许特定适配器按需跳过不兼容的 `declare_recipes` 帧，回退至本地或模组注册表配方。可通过 `mc_state.syncedRecipeCount` 确认同步配方数。
- 配合 `compat-mod` v0.4.0 时，协议端连入后自动拉取服务端导出的模组方块（含 stateId/碰撞箱/硬度/挖掘等级）、物品（含食物/护甲/工具属性）、实体与配方，按 SHA-256 缓存于 `cache/registries/` 并热注入运行时；同时服务端对 `ConnectionType.OTHER` 的 PLAY 连接启用独立 `VanillaCompatPacketEncoder`（隔离 `BandwidthOptimizer` 等第三方 `PacketEncoder` 改写器）并在编码期净化非原版数据组件、扩展稀有度、实体数据序列化器、粒子与配方。
- 边界说明：`compat-mod` 对所有 `ConnectionType.OTHER` 连接放宽部分 NeoForge 检查，被跳过的客户端专有网络通道、自定义渲染与原生模组 GUI 不会同步给协议端；若场景强依赖客户端专有交互或原生模组界面，请切换 `headlessmc`。

---

## 4. 路由缓存、重试与并发模型

- **磁盘缓存**：`auto` 模式的新探测按 `host:port` 写入 [server-cache.js](../src/legacy/core/cache.js)（默认 `run/state/server-cache.json`，有效期 6 小时）。缓存键不包含用户名与模组版本。
- **读写策略**：`mc_probe` 默认重新探测（传 `useCache: true` 才读缓存）；`mc_connect` 默认优先读缓存（传 `forceProbe: true` 或 `useCache: false` 强制重探）。
- **失败自动失效重试**：按缓存连接失败时，系统会自动清理失败连接、使对应缓存失效并重新探测一次（重试仍遵守 `loginProbe: false`）。服务端更换模组或版本后建议显式传 `forceProbe: true` 或执行 `mc_cache({ action: "clear" })`。
- **会话串行与幂等复用**：同一进程内的连接/断开操作串行执行。若重复连接同一服务器、账号与模式且玩家仍在世界中，会幂等复用当前会话并返回 `reused: true`；路由阶段发现新目标不可用时保留原会话，实际开始切换后才断开旧会话。
- **排错字段**：查看返回体中的 `fromCache`、`decision.probeDigest` 与 `processModel`，可快速区分命中缓存、现场探测与实际后端进程。
