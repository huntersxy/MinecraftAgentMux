# 架构与路由

[返回首页](../README.md) · [配置](configuration.md) · [维护指南](../CONTRIBUTING.md)

## 一次连接经过哪些模块

```text
CLI ── HTTP /api/* 或进程内调用 ─┐
MCP ── HTTP /mcp 或 stdio ─────┴─ McAgent
                                  ├─ 读取配置及路由缓存
                                  ├─ Ping → 登录探测 → 适配器匹配 → 决策
                                  └─ 建立一个活动连接
                                     ├─ Mineflayer（普通或适配模式）
                                     └─ headlessmc-mcp → 真实游戏客户端
```

[入口](../src/index.js)解析参数，[传输层](../src/mcp/server.js)接收请求，[MCP 工具定义](../src/mcp/tools.js)负责参数验证和错误包装。[McAgent](../src/core/agent.js)统一管理探测、连接、动作分派和断开。客户端之间的 MCP 会话 ID 不隔离游戏连接。

`mode` 是路由结果，`backend` 是实际执行者。例如 `adapted:minecraftagentmux-compat` 仍由 [Mineflayer](../src/backends/mineflayer.js) 执行。只有 [HeadlessMC](../src/backends/headlessmc.js) 会启动游戏 JVM。服务端自己的 Java 进程不计入客户端。

## 自动模式

[probe.js](../src/core/probe.js) 先发 Server List Ping，分析版本、协议号、MOTD、`isModded` 和 Forge 数据。离线探测名取用户名前 14 个字符再加 `_p`，Microsoft 认证使用随机离线探测名。探测记录登录阶段和断开原因后退出。`joined` 或 `login-only` 都算协议探测成功，后者不保证已进入世界。

[router.js](../src/core/router.js) 按下列条件决策。`decision.evidence` 是具体依据，`warning` 和 `error` 说明不确定情况与失败原因。

| 条件 | 自动结果 |
| --- | --- |
| Ping 失败 | `SERVER_UNREACHABLE` |
| 协议登录成功且匹配适配器 | `adapted:<id>`，优先考虑显式标记 |
| 协议登录成功且没有适配器命中 | `mineflayer` |
| 拒绝离线认证 | 离线模式返回 `MODE_NOT_AVAILABLE`，显式配置 Microsoft 认证时尝试协议端 |
| 白名单拒绝探测账号 | 保留匹配的协议适配器，实际连接需使用获准账号 |
| 模组服因协议或模组要求拒绝登录 | `headlessmc` |
| 非模组服版本不兼容或其他登录失败 | `headlessmc` |

关闭登录探测时，支持的原版服优先选择协议端，有明确适配标记时使用对应适配器。没有适配依据的模组服或协议版本不受支持时会建议 HeadlessMC。只根据 Ping 做出的建议会带上提示，且不会覆盖已验证的缓存。禁用 HeadlessMC 后，需要它的自动路由和手动选择都会返回 `MODE_NOT_AVAILABLE`。

## 识别与兼容边界

[适配器注册表](../src/core/adapters.js)识别 MOTD 或版本名中的 `[minecraftagentmux:adapter=<id>]`，同时保留旧前缀 `[mc-agent:adapter=<id>]` 和旧 ID `mcagent-compat`。未知 ID 可落到通用协议配置，不会凭空获得额外能力。

| ID | 如何识别或处理 |
| --- | --- |
| `minecraftagentmux-compat` | [本项目服务端模组](../compat-mod/README.md)附加标记，并提供 `/mcagent` 命令与标准容器菜单 |
| `azalea-bridge` | 显式标记，可通过本地测试代理模拟 |
| `neoforge-bot-compat` | 显式标记，或模组服接受普通协议登录。这个签名不能证明服务端安装了某个特定模组。 |
| `youer` | 识别 Youer、Mohist、Arclight 等混合端 |
| `paper-recipe-compat` | 匹配 Paper 家族 1.20.6，规避不兼容的配方包 |

[协议兼容层](../src/core/mineflayer-compat.js)对原版 1.21.1 修正了配方序列化器编号，只有完整解析的包才采用修正结果。可通过 `mc_state.syncedRecipeCount` 查看收到的配方数量。已有适配器仍可按需跳过不兼容的 `declare_recipes` 帧，此时使用本地或模组注册表配方。Paper / Youer 1.20.6 路径有单元覆盖，缺少真实服端到端验证。

Compat 针对所有 `ConnectionType.OTHER` 连接放宽部分 NeoForge 检查，这个分类不区分机器人与其他原版协议客户端。被跳过的必需通道、数据映射、扩展枚举和功能标志不会同步给协议端。需要客户端注册表、专有界面或自定义交互时应选真实客户端。

## 缓存与失败重试

- `auto` 的新探测会按 `host:port` 写入[磁盘缓存](../src/core/cache.js)，默认有效 6 小时。缓存键不包含用户名和模组版本。
- `mc_probe` 默认重新探测，显式 `useCache:true` 才尝试读取缓存。`mc_connect` 默认优先读缓存，设 `forceProbe:true` 或 `useCache:false` 可跳过读取。
- 读缓存时会检查客户端版本，并按当前适配器和后端配置重新判断。按缓存连接失败时，清理本次连接、让缓存失效并重新探测一次。重试继续遵守 `loginProbe:false`。要避免进服，请只调用 `mc_probe` 并关闭登录探测。
- 同一进程的连接和断开操作按请求顺序执行。重复连接会先核实玩家仍在世界中。显式更换账号、模式、版本、认证方式或客户端模组时会重新连接。路由阶段发现新目标不可用时保留原会话，开始实际切换后原会话会断开。
- 服务端更换模组、升级版本或修改标记后应重新探测。查 `fromCache`、`decision.probeDigest` 和 `processModel` 可以区分缓存选择、探测与实际进程。
