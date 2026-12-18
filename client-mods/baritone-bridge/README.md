# Baritone 客户端预热桥

[返回首页](../../README.md) · [HeadlessMC 安装](../../docs/headlessmc.md) · [导航工具](../../docs/navigation.md)

这是 Minecraft 1.21.1 NeoForge 的**客户端**模组，供 HeadlessMC 内的 Baritone 1.11.3 使用。Mineflayer 和游戏服务端都不需要它。

## 构建

准备 JDK 21（`JAVA_HOME` 或 PATH 上的 `javac`、`jar`），先运行一次 NeoForge 客户端，确认已有 `.hmc-home/mc/libraries/`。在项目根目录执行：

```sh
node scripts/fetch-baritone.mjs
npm run build:baritone-bridge
```

第一条命令单独下载官方 Baritone。第二条使用本地库离线编译，生成 `client-mods/baritone-bridge/build/mcagent_baritone_bridge-0.1.0.jar`。重启客户端实例以加载新文件。桥的路径可用 `MC_AGENT_BARITONE_BRIDGE_JAR` 指定。

## 为什么需要预热

Baritone 首次执行 `#mine` 等需要掉落表的命令时，会延迟加载服务端注册表。加载过程需要客户端主线程推进资源重载。如果聊天命令处理器在主线程同步等待该任务，游戏可能卡住，`get_state` 和 `get_screen` 也会超时。

[BaritoneBridgeMod.java](src/main/java/dev/mcagent/baritonebridge/BaritoneBridgeMod.java) 在玩家出现后启动后台线程，用反射触发 `BlockOptionalMeta$ServerLevelStub` 的初始化并等待完成，主线程可继续处理重载。混淆类名会尝试 `BlockOptionalMeta$a`。未安装 Baritone 时跳过预热。

## 检查日志

保留 `mcagent_baritone_bridge` 模组 ID 和以下日志前缀，客户端能力检测依赖它们：

```text
mc-agent Baritone bridge v0.1.0 loaded (client-side Baritone registry warm-up)
mc-agent Baritone bridge: Baritone loot/registry warm-up READY (#mine will not deadlock)
mc-agent Baritone bridge: Baritone classes not present; warm-up skipped
mc-agent Baritone bridge: warm-up failed: <error>
```

出现 `READY` 后再尝试挖掘。若只看到 `loaded`，检查实例日志和 Baritone 版本。桥的模组元数据声明 MIT，Baritone 为单独下载的 LGPL-3.0 模组，桥不包含其代码。
