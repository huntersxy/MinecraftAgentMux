# HeadlessMC 真实客户端与客户端桥接

[返回首页](../README.md) · [配置与排错](configuration.md) · [客户端桥接模组](../client-mods/baritone-bridge/README.md)

> **历史/legacy 文档（连接方式仍有效，工具示例为旧工具面）**：HeadlessMC 真实客户端 + 客户端桥仍是新 `SessionManager` 的 `headlessmc` 路由后端（当前通过 `src/legacy/backends/headlessmc.js` 过渡复用）。安装/Profile/桥接模组配置可继续参考；文中的 `mc_interact`、`mc_press_key`、`mc_set_text`、`mc_backend_raw`、`mc_screenshot`、`mc_game_command`、`mc_state` 等旧工具在新工具面中已不存在，新契约以 [tools.md](tools.md) 为准。

仅使用 Mineflayer 或服务端适配模式（`adapted:*`）时无需配置本页。以下以 Windows x64、Minecraft 1.21.1 与 NeoForge 为例。真实客户端需要额外内存、磁盘与网络，首次启动会自动下载游戏依赖。

---

## 1. 环境准备与首次启动

1. **安装 JDK 21**：配置 `JAVA_HOME` 指向 JDK 21 根目录（也可用 `MC_AGENT_JAVA_HOME` 单独指定游戏 Java 目录）。程序默认关闭 HeadlessMC 的自动 Java 下载（`HMC_JAVA_DOWNLOAD=false`）。
2. **获取 `headlessmc-mcp` 后端**：从 [headlessmc-mcp Releases](https://github.com/headlesshq/headlessmc-mcp/releases) 下载（验证基线 0.1.0）：
   - **EXE 方式（推荐）**：将 `headlessmc-mcp-windows-x64.exe` 放入 `cache/headlessmc-mcp/`，或通过 `MC_AGENT_HMC_BIN` 指定路径。
   - **JAR 方式（备用）**：放入 `cache/headlessmc-mcp/headlessmc-mcp.jar`（或 `MC_AGENT_HMC_JAR`），设置 `MC_AGENT_HMC_RUNTIME=jar` 并用 `MC_AGENT_JAVA25` 指定 Java 25 可执行文件（与游戏用 JDK 21 分开）。默认 `auto` 优先尝试 EXE。
3. **体检**：运行 `npm run doctor` 核对路径（仅检查文件存在性，不启动游戏），然后重启 MCP 服务。
4. **连接测试**：
   ```sh
   node src/legacy/index.js connect 127.0.0.1:25565 --mode headlessmc
   node src/legacy/index.js status
   node src/legacy/index.js disconnect
   ```

检查返回中的 `processModel.gamePid`、`inWorld` 与 `mc_state` 实际玩家名（离线客户端可能以 `Offline` 入服）。`mc_disconnect` 默认关闭客户端；传 `keepClient: true` 可退出世界但保留客户端进程，下次连接同 profile 时返回 `info.reusedClient: true`。更换客户端模组前请先正常停止客户端。

---

## 2. 按整合包隔离 Profile

在本地 `config/servers.json` 中为不同整合包配置独立的 `headlessmcProfile` 与 `clientMods`（**切勿把仅限服务端的 `compat-mod` 放入客户端**）：

```json
{
  "servers": {
    "127.0.0.1:25565": {
      "mode": "headlessmc",
      "headlessmcProfile": "local-pack",
      "jvmArgs": "-Xms256M -Xmx2048M",
      "clientMods": ["cache/mods/example.jar"]
    }
  }
}
```

- `MC_AGENT_HMC_HOME` 默认为 `.hmc-home/`，游戏资源位于 `mc/`，profile 位于 `xdg-data/headlessmc/client/<profile>/`，启动器配置位于 `xdg-config/headlessmc/config.properties`。
- 默认版本/加载器/Profile 为 `1.21.1` / `neoforge` / `mc-agent-neoforge`（对应环境变量 `MC_AGENT_HMC_VERSION` / `MC_AGENT_HMC_LOADER` / `MC_AGENT_HMC_PROFILE`）。
- 额外模组可通过 `MC_AGENT_HMC_EXTRA_MODS`（分号分隔）或单次 `mc_connect.clientMods` 指定。启动前会复制到 profile `mods/`（不会自动删除旧模组，替换模组后请检查 profile 或更换新 profile 名）。
- 默认 JVM 参数为 `-Xms256M -Xmx1536M`（`MC_AGENT_HMC_JVM_ARGS`）；启动/连服超时默认为 600 / 180 **秒**（`MC_AGENT_HMC_LAUNCH_TIMEOUT` / `MC_AGENT_HMC_CONNECT_TIMEOUT`）。启动失败请查 `run/logs/headlessmc-mcp.log`。

---

## 3. 构建客户端桥接模组（推荐）

本项目常规导航与世界交互已完全自主化，不再依赖 Baritone；真实客户端通过内置的客户端桥接模组（`mcagent_baritone_bridge` v0.3.0，内含 `AgentBridgeServer`）向 Node 后端提供客户端线程的精确方块、实体、背包、容器、配方、视线与交互 API，实现与 Mineflayer 的能力对齐。

先成功启动一次 NeoForge 客户端生成 `.hmc-home/mc/libraries/` 并停止客户端，然后在仓库根目录构建：

```sh
npm run build:baritone-bridge
```

构建产物位于 `client-mods/baritone-bridge/build/mcagent_baritone_bridge-0.3.0.jar`（可用 `MC_AGENT_BARITONE_BRIDGE_JAR` 覆盖路径），详见 [client-mods/baritone-bridge/README.md](../client-mods/baritone-bridge/README.md)。

### 可选：旧版 Baritone 兼容开关

默认配置下 `MC_AGENT_BARITONE_ENABLED=false` 且 `MC_AGENT_BARITONE_INSTALL=false`。仅在需要验证旧版 Baritone 集成时，可手动下载并启用：

```sh
node scripts/fetch-baritone.mjs
```

---

## 4. 界面操作与无头限制

- 原生模组 GUI 使用 `mc_screen`、`mc_click`（支持 `elementId`）、`mc_set_text`、`mc_press_key` 操作；标准容器与世界交互在加载 `AgentBridgeServer` 后与协议端完全一致。
- 纯无头环境通常无法生成 PNG 截图，请结合 `mc_screen`、`mc_observe` 的 `renderedText` 以及 `mc_world({ action: "describe_scene" })` 检查状态。
