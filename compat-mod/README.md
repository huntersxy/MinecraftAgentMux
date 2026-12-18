# MinecraftAgentMux-Compat

[返回首页](../README.md) · [路由原理](../docs/architecture.md) · [测试环境](../servers/README.md)

供 Minecraft 1.21.1 NeoForge **服务端**安装的可选模组。它放宽部分原版协议连接的握手检查，提供状态查询、统计和标准箱子菜单。协议机器人可以据此选择 `adapted:minecraftagentmux-compat`，无需启动游戏客户端。

> **先在隔离测试服使用。** 兼容逻辑作用于所有 `ConnectionType.OTHER` 连接，不鉴别是否为机器人。当前菜单允许普通玩家重复领取苹果，部分诊断命令也对普通玩家开放。部署到多人环境前请评估这些权限和玩法影响。

## 构建与安装

在仓库根目录打开 PowerShell，准备 JDK 21。首次构建需要联网下载 Gradle 和 Maven 依赖。

```powershell
Push-Location compat-mod
try { .\build.ps1 clean build --no-daemon } finally { Pop-Location }
```

也可以在 `compat-mod/` 运行 `build.cmd clean build --no-daemon`。包装脚本把 `GRADLE_USER_HOME` 指向本目录的 `.gradle-home/`。项目使用 Gradle 8.10.2、ModDevGradle 2.0.150 和 NeoForge 21.1.248。NeoFormRuntime 配置了 ECJ，避免部分 JDK 21 环境下重编译游戏源码失败。

1. 停止测试服，将 `compat-mod/build/libs/minecraftagentmux-compat-0.2.1.jar` 复制到服务端 `mods/`。先移出旧的 `mcagent-compat-*.jar` 和重复版本。无需修改游戏 JAR。
2. 启动服务端，确认生成 `config/minecraftagentmux_compat-common.toml`，并在 MOTD 中看到 `[minecraftagentmux:adapter=minecraftagentmux-compat]`。
3. 调用 `mc_probe`，检查 `decision.mode` 及登录探测结果。连接时传 `forceProbe:true` 可避免沿用旧路由。进服后发送 `/mcagent status` 验证。

`testmod/build/libs/mcagent-testmod-0.1.0.jar` 仅用于测试必需网络通道和定时同步，不是安装依赖。兼容模组本身不要复制到客户端。

## 配置

[CompatConfig.java](src/main/java/dev/mcagent/compat/CompatConfig.java) 定义 `[compat]` 下的选项。布尔项默认全部为 `true`。修改后重启测试服并重新探测。

| 字段 | 含义 |
| --- | --- |
| `enabled` | 兼容准入总开关。关闭后使用 NeoForge 原有检查。 |
| `admitVanillaClients` | 允许缺少必需模组通道的普通协议连接 |
| `dropUnsupportedClientboundPayloads` | 丢弃并记录客户端未协商的下行模组消息 |
| `ignoreUnsupportedServerboundPayloads` | 忽略并记录不支持的上行模组消息 |
| `ignoreMandatoryRegistryDataMaps` | 跳过强制注册表数据映射检查，记录映射和注册表 ID |
| `ignoreExtendedClientboundEnums` | 跳过客户端扩展枚举匹配，记录涉及的类型 |
| `ignoreCustomFeatureFlags` | 跳过自定义功能标志检查并记录 ID |
| `announceAdapterMarker` | 在服务器状态描述中附加路由标记 |
| `adapterId` | 标记和状态接口使用的适配器 ID，默认 `minecraftagentmux-compat` |
| `logSkippedPayloads` | 首次跳过时记录日志，后续累计次数 |

[Mixin](src/main/java/dev/mcagent/compat/mixin/) 按连接类型与对应开关决定是否放宽检查。真正的 NeoForge 客户端仍走正常协商。跳过检查不会补齐客户端缺少的数据。例如 Mekanism 的强制数据映射和扩展枚举不会因此在协议端可用。需要完整模组交互时使用[真实客户端](../docs/headlessmc.md)。

## 命令与菜单

[命令](src/main/java/dev/mcagent/compat/CompatCommands.java)沿用 `/mcagent` 前缀，聊天回执用 `[mcagent:json] ` 标识。长列表会压缩以适应聊天长度，统计总数见 `stats` 或 `totals`。

| 命令 | 作用 |
| --- | --- |
| `/mcagent help`、`version`、`status` | 查看帮助、版本、适配器和统计 |
| `/mcagent payloads`、`datamaps` | 检查跳过的通道、数据映射、枚举、功能标志 |
| `/mcagent sessions`、`players`、`where`、`nearby [radius]` | 查看会话、玩家、位置或附近情况 |
| `/mcagent menu` 或 `/mcagent open` | 打开 `minecraft:generic_9x6` 菜单 |
| `/mcagent reset` | 重置统计，需要权限等级 2 |

通过 `mc_screen` 读取[菜单](src/main/java/dev/mcagent/compat/AgentCompatMenu.java)后，用 `mc_click` 传入 `slot`。0–5 依次为状态、玩家、附近、通道、刷新、会话。8 发放一个苹果，53 关闭。45–47 展示数据映射、枚举和功能标志计数。

维护时留意不同标识。NeoForge 模组 ID 是 `minecraftagentmux_compat`，路由 ID 是 `minecraftagentmux-compat`，Java 包名保留 `dev.mcagent.compat`。测试模组仍用 `mcagent_testmod` 和 `mcagent_test:*`。
