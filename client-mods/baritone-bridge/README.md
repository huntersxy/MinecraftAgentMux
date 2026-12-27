# MinecraftAgentMux 客户端桥接模组（`mcagent_baritone_bridge` v0.3.0）

[返回首页](../../README.md) · [HeadlessMC 配置](../../docs/headlessmc.md) · [导航与矿井](../../docs/navigation.md)

面向 **Minecraft 1.21.1 NeoForge 真实客户端（HeadlessMC）** 的客户端侧模组。Mineflayer 协议端与游戏服务端均不需要此模组。

> **命名说明**：为保持既有 HeadlessMC profile 的无缝原地升级，保留历史目录名 `client-mods/baritone-bridge/` 与模组 ID `mcagent_baritone_bridge`。从 v0.3.0 起，项目导航与挖掘已完全自主化，**不再依赖 Baritone**；本模组的核心职责是提供 `AgentBridgeServer` 客户端线程桥接 API。

---

## 核心职责（`AgentBridgeServer`）

[AgentBridgeServer.java](src/main/java/dev/mcagent/baritonebridge/AgentBridgeServer.java) 在客户端进程内启动仅监听回环地址、带随机 Token 鉴权的本地 HTTP JSON 桥接服务，所有读写均通过 `Minecraft.getInstance().execute(...)` 在客户端主线程安全执行，为 HeadlessMC 后端补齐与 Mineflayer 对齐的能力：

- 实时玩家状态、视角转向（`look`）与聊天消息记录
- 精确周边方块状态（含属性与 `stateId`）、实体检索与视线射线检测
- 背包与已打开容器的槽位读写、点击交互与物品转移
- 客户端同步配方读取与合成支持
- 精确方块挖掘（`dig_block`）、放置与世界交互（支撑统一结构化矿井施工与 `mc_build`）

---

## 离线构建

前置条件：
1. 安装 **JDK 21**（配置 `JAVA_HOME` 或确保 `javac`、`jar` 在 `PATH` 中）。
2. 按 [HeadlessMC 指南](../../docs/headlessmc.md) 先成功启动一次 NeoForge 1.21.1 客户端，生成 `.hmc-home/mc/libraries/`，然后停止客户端。

在仓库根目录执行（无需 Gradle、无需联网）：

```sh
npm run build:baritone-bridge
```

构建脚本 [build.mjs](build.mjs) 会编译源码并输出：

```text
client-mods/baritone-bridge/build/mcagent_baritone_bridge-0.3.0.jar
```

重启 HeadlessMC 客户端实例即可加载新 JAR（也可用环境变量 `MC_AGENT_BARITONE_BRIDGE_JAR` 覆盖默认路径）。

---

## 启动验证

查看客户端日志（`run/logs/headlessmc-mcp.log` 或客户端实例日志），确认出现以下加载日志：

```text
mc-agent client bridge v0.3.0 loaded (project-owned navigation API)
```

连接后调用 `mc_status`，核对客户端桥状态与 `capabilities` 即可确认精确世界读取、背包、容器与挖掘能力已就绪。
