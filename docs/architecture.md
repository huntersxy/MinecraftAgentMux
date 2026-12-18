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

[probe.js](../src/core/probe.js) 先发 Server List Ping，分析版本、协议号、MOTD、`isModded` 和 Forge 数据。登录探测默认使用离线名 `<username>_p`（截到 16 字符），记录登录阶段和断开原因后退出。`joined` 或 `login-only` 都算协议探测成功，后者不保证已进入世界。

[router.js](../src/core/router.js) 按下列条件决策。`decision.evidence` 是具体依据，`warning` 和 `error` 说明不确定情况与失败原因。

| 条件 | 自动结果 |
| --- | --- |
| Ping 失败 | `SERVER_UNREACHABLE` |
| 协议登录成功且匹配适配器 | `adapted:<id>`，优先考虑显式标记 |
| 协议登录成功且没有适配器命中 | `mineflayer` |
| 模组服未能完成协议登录 | `headlessmc` |
| 非模组服拒绝离线认证 | `MODE_NOT_AVAILABLE` |
| 非模组服因白名单拒绝探测账号 | `mineflayer`，实际连接需使用获准账号 |
| 非模组服版本不兼容或其他登录失败 | `headlessmc` |

跳过登录探测会缺少协议成功的证据，自动模式可能因此建议 HeadlessMC。选择该模式并不保证二进制、Java 和所需模组都已就绪。手动 `mode` 可指定后端，但无法令服务器接受它原本不支持的连接。

## 识别与兼容边界

[适配器注册表](../src/core/adapters.js)识别 MOTD 或版本名中的 `[minecraftagentmux:adapter=<id>]`，同时保留旧前缀 `[mc-agent:adapter=<id>]` 和旧 ID `mcagent-compat`。未知 ID 可落到通用协议配置，不会凭空获得额外能力。

| ID | 如何识别或处理 |
| --- | --- |
| `minecraftagentmux-compat` | [本项目服务端模组](../compat-mod/README.md)附加标记，并提供 `/mcagent` 命令与标准容器菜单 |
| `azalea-bridge` | 显式标记，可通过本地测试代理模拟 |
| `neoforge-bot-compat` | 显式标记，或模组服接受普通协议登录。这个签名不能证明服务端安装了某个特定模组。 |
| `youer` | 识别 Youer、Mohist、Arclight 等混合端 |
| `paper-recipe-compat` | 匹配 Paper 家族 1.20.6，规避不兼容的配方包 |

部分适配会在登录探测前生效。[协议兼容层](../src/core/mineflayer-compat.js)可在解析前丢弃特定版本的 `declare_recipes` 帧，代价是丢失服务器同步的配方。Paper / Youer 1.20.6 路径有单元覆盖，缺少真实服端到端验证。

Compat 针对所有 `ConnectionType.OTHER` 连接放宽部分 NeoForge 检查，这个分类不区分机器人与其他原版协议客户端。被跳过的必需通道、数据映射、扩展枚举和功能标志不会同步给协议端。需要客户端注册表、专有界面或自定义交互时应选真实客户端。

## 缓存与失败重试

- `auto` 的新探测会按 `host:port` 写入[磁盘缓存](../src/core/cache.js)，默认有效 6 小时。缓存键不包含用户名和模组版本。
- `mc_probe` 默认重新探测，显式 `useCache:true` 才尝试读取缓存。`mc_connect` 默认优先读缓存，设 `forceProbe:true` 或 `useCache:false` 可跳过读取。
- 按缓存连接失败会使该项失效，再做一次**实际登录探测**并重试。若只希望 Ping，请单独调用 `mc_probe` 并设 `loginProbe:false`，不要调用 `mc_connect`。
- 服务端更换模组、升级版本或修改标记后应重新探测。查 `fromCache`、`decision.probeDigest` 和 `processModel` 可以区分缓存选择、探测与实际进程。
