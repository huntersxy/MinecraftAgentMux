# 真实客户端与 Baritone

[返回首页](../README.md) · [配置](configuration.md) · [导航](navigation.md)

只用 Mineflayer 或服务端适配模式可以跳过本页。以下以 Windows x64、Minecraft 1.21.1 和 NeoForge 为例。真实客户端需要额外的内存、磁盘和网络，首次启动会下载游戏依赖。

## 启动客户端

1. 安装 JDK 21，设置 `JAVA_HOME` 指向 JDK 根目录。`MC_AGENT_JAVA_HOME` 可单独指定游戏使用的 Java 目录。程序默认关闭 HeadlessMC 的 Java 自动下载。
2. 从 [headlessmc-mcp Releases](https://github.com/headlesshq/headlessmc-mcp/releases) 获取后端。项目原测试使用 0.1.0。Windows 可把 `headlessmc-mcp-windows-x64.exe` 放在 `cache/headlessmc-mcp/`，或用 `MC_AGENT_HMC_BIN` 指向可执行文件。
3. 备用方式为 `cache/headlessmc-mcp/headlessmc-mcp.jar`（可用 `MC_AGENT_HMC_JAR` 修改）。设置 `MC_AGENT_HMC_RUNTIME=jar` 并用 `MC_AGENT_JAVA25` 指向实际存在的 Java 25 可执行文件。这个运行时与游戏用的 Java 分开配置。默认 `auto` 优先尝试 EXE。
4. 运行 `npm run doctor` 检查路径。它只检查文件存在性，不会实际启动 Java 或验证游戏登录。重启 MCP 服务，让配置生效。
5. 准备一个可连接的测试服。在另一个终端运行以下命令，按需更换地址。如果需要客户端模组，请在启动前先完成下一节的配置。

```sh
node src/index.js connect 127.0.0.1:25565 --mode headlessmc
node src/index.js status
node src/index.js disconnect
```

检查 `processModel.gamePid`、`inWorld` 和 `mc_state` 的实际玩家名。离线客户端可能以 `Offline` 进入游戏。`mc_disconnect` 默认会停止客户端。`keepClient:true` 会退出世界并在当前服务内保留客户端和控制进程。下次连接同名 profile 时，`info.reusedClient:true` 表示复用了客户端进程，`reused:true` 则表示原游戏会话仍在线，无需重新进服。更换模组时应先正常关闭客户端。服务关闭时会清理保留的进程。

## 隔离不同整合包

在本地 `config/servers.json` 里为每个整合包指定独立目录名和实际需要的 JAR。不要把仅限服务端的 Compat 安装到客户端。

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

- `MC_AGENT_HMC_HOME` 默认为 `.hmc-home/`。游戏文件位于 `mc/`，客户端 profile 位于 `xdg-data/headlessmc/client/<profile>/`，启动器设置位于 `xdg-config/headlessmc/config.properties`。已有设置只补缺失项，迁移机器后检查其中的路径。
- `MC_AGENT_HMC_VERSION`、`MC_AGENT_HMC_LOADER` 和 `MC_AGENT_HMC_PROFILE` 分别默认为 `1.21.1`、`neoforge`、`mc-agent-neoforge`。加载器实际小版本由后端解析，注意与服务端模组的要求匹配。
- `MC_AGENT_HMC_EXTRA_MODS` 接受分号分隔的路径，也可以在 `mc_connect` 传 `clientMods`。新实例启动前复制文件，缺失项会记警告。旧模组不会自动清空，同名同大小文件会跳过，替换模组后请检查 profile 或换用新名称。
- 默认 JVM 参数为 `-Xms256M -Xmx1536M`，可用 `MC_AGENT_HMC_JVM_ARGS` 修改。`MC_AGENT_HMC_LAUNCH_TIMEOUT` 和 `MC_AGENT_HMC_CONNECT_TIMEOUT` 默认分别为 600、180 **秒**。查看 `run/logs/headlessmc-mcp.log` 排查启动失败。

## 可选的客户端寻路

先用默认目录成功启动一次 NeoForge 客户端，生成 `.hmc-home/mc/libraries/`，然后停止客户端。在项目根目录运行：

```sh
node scripts/fetch-baritone.mjs
npm run build:baritone-bridge
```

第一条下载并校验 Baritone 1.11.3 的 SHA-256。第二条使用 JDK 21 和已有客户端库构建[预热桥](../client-mods/baritone-bridge/README.md)。构建脚本读取仓库内的默认缓存目录。下次新启动时，两个 JAR 会自动复制到 profile。

`MC_AGENT_BARITONE_JAR` 和 `MC_AGENT_BARITONE_BRIDGE_JAR` 可覆盖路径。`MC_AGENT_BARITONE_ENABLED=false` 停用驱动，`MC_AGENT_BARITONE_INSTALL=false` 停止自动复制。检查 `mc_connect.info.baritone` 中的 `loaded`、`bridgeLoaded` 和 `warmupReady`。挖掘需要桥完成预热，移动和跟随只依赖 Baritone。

客户端用 `mc_press_key`、`mc_click`、`mc_set_text` 操作界面。`mc_look` 和 `mc_interact` 仅支持协议端。无头环境通常没有 PNG 截图，请通过 `mc_screen` 和 `mc_observe` 的 `renderedText` 检查界面。
