# MinecraftAgentMux-Compat（v0.4.1）

[返回首页](../README.md) · [系统架构与路由](../docs/architecture.md) · [本地测试服](../servers/README.md)

面向 **Minecraft 1.21.1 NeoForge 服务端**的可选兼容模组（玩家客户端无需安装）。它提供两项核心能力：

1. **协议端准入适配**：对原版协议连接（`ConnectionType.OTHER`）放宽部分 NeoForge 握手检查，让 Mineflayer 协议端能以 `adapted:minecraftagentmux-compat` 直接进服，无需启动完整游戏客户端。
2. **动态模组注册表桥（v0.3.0+）**：服务端启动时导出全部模组方块（含网络 `stateId`、碰撞箱、硬度、挖掘等级）、物品（含食物/护甲/工具属性）、实体、工作台与熔炉配方，通过只读 Gzip HTTP 接口与本地快照文件提供给协议端自动热注入。
3. **隔离式原版 PLAY 编码器与线协议净化（v0.4.0）**：仅对 `ConnectionType.OTHER` 原版协议 PLAY 连接替换独立 `VanillaCompatPacketEncoder`（绕过第三方 `PacketEncoder` 改写/封装器，如 `BandwidthOptimizer` 透明压缩通道），并在编码期按线程作用域剔除非原版 `DataComponentType`（含新增与移除）、裁剪扩展 `Rarity` 枚举、跳过非原版 `EntityDataSerializer` 与 `ParticleType`、过滤非原版 `RecipeSerializer` 及自定义 `Ingredient`。真实 NeoForge 客户端与存档完全不受影响。

> **部署提示**：请先在隔离测试服验证。准入放宽作用于所有 `ConnectionType.OTHER` 连接，不区分机器人与普通原版协议客户端；`/mcagent menu` 演示槽位与诊断命令默认对普通玩家开放，公网或多人服部署前请评估权限与配置项。

---

## 构建与安装

需要 **JDK 21**，首次构建需联网下载 Gradle 与 Maven 依赖（包装脚本会将 `GRADLE_USER_HOME` 指向 `compat-mod/.gradle-home/`）：

```powershell
# PowerShell（仓库根目录）
Push-Location compat-mod
try { .\build.ps1 clean build --no-daemon } finally { Pop-Location }

# 或 CMD（compat-mod 目录内）
build.cmd jar
```

构建环境：Gradle 8.10.2、ModDevGradle 2.0.150、NeoForge 21.1.248（NeoFormRuntime 启用 ECJ 避免部分 JDK 21 环境编译异常）。

1. 停止服务端，将产物 `compat-mod/build/libs/minecraftagentmux-compat-0.4.1.jar` 复制到 NeoForge 服务端 `mods/`（先清理旧版 `minecraftagentmux-compat-*.jar` / `mcagent-compat-*.jar`）。**切勿复制到客户端。**
2. 启动服务端，确认生成 `config/minecraftagentmux_compat-common.toml`，且 MOTD 附加了 `[minecraftagentmux:adapter=minecraftagentmux-compat]`。
3. 使用 `mc_probe` 或 `mc_connect({ forceProbe: true })` 验证自动路由为 `adapted:minecraftagentmux-compat`，进服后可发 `/mcagent status` 与 `/mcagent registry` 检查状态。

`testmod/build/libs/mcagent-testmod-0.1.0.jar` 仅用于验证必需网络通道与定时同步，非正式安装依赖。

---

## 配置项（`config/minecraftagentmux_compat-common.toml`）

全部选项定义于 [CompatConfig.java](src/main/java/dev/mcagent/compat/CompatConfig.java) 的 `[compat]` 段，修改后需重启服务端并重新探测：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 兼容准入总开关；关闭后完全恢复 NeoForge 默认校验 |
| `admitVanillaClients` | `true` | 允许缺少必需模组网络通道的原版协议连接进入 |
| `dropUnsupportedClientboundPayloads` | `true` | 丢弃并统计未协商的下行模组网络包 |
| `ignoreUnsupportedServerboundPayloads` | `true` | 忽略并统计不支持的上行模组网络包 |
| `ignoreMandatoryRegistryDataMaps` | `true` | 跳过原版协议连接的强制注册表数据映射校验并记录 |
| `ignoreExtendedClientboundEnums` | `true` | 跳过客户端扩展枚举校验并记录 |
| `ignoreCustomFeatureFlags` | `true` | 跳过自定义功能标志校验并记录 |
| `isolateVanillaPipeline` | `true` | 对原版协议 PLAY 连接使用独立编码器，隔离第三方 `PacketEncoder` 封装/压缩改写 |
| `sanitizeVanillaPackets` | `true` | 对原版协议 PLAY 连接净化非原版数据组件、扩展稀有度、实体数据序列化器、粒子与配方 |
| `announceAdapterMarker` | `true` | 在 SLP MOTD 中附加路由标记 |
| `adapterId` | `minecraftagentmux-compat` | 路由标记与状态接口使用的适配器 ID |
| `logSkippedPayloads` | `true` | 首次跳过时打日志，后续静默计数 |
| `registryHttpEnabled` | `true` | 启动只读模组注册表 HTTP 桥（`/registry/summary`、`/registry/snapshot`） |
| `registryHttpBind` | `0.0.0.0` | HTTP 桥监听地址（仅本机访问建议改为 `127.0.0.1`） |
| `registryHttpPort` | `25595` | HTTP 桥端口（设 `0` 则按 `serverPort + 30` 自动选择；端口占用时顺延 `+1..+5`） |
| `registryWriteFile` | `true` | 同时在服务端目录写出 `mcagent-registry-snapshot.json` 作为零网络本地回退 |
| `luaPlayer` | 空 | 允许调用只读 `/lua` 端点的机器人玩家名（需与连接用户名一致）；留空时读取环境变量 `MC_AGENT_LUA_PLAYER` |
| `luaToken` | 空 | `/lua` 的 Bearer 令牌（32–128 位字母、数字、下划线或短横线）；留空时读取环境变量 `MC_AGENT_LUA_TOKEN`。配置文件含密钥，请限制其权限并用防火墙或内网保护 HTTP 桥 |
| `luaAllowRemote` | `false` | 允许来自非回环地址的已认证 `/lua` 请求。仅远程 Agent 通过可信网络/防火墙访问时启用；令牌随每次 HTTP 请求发送 |

> 真正的 NeoForge 客户端仍走标准完整协商。跳过协议校验不会让协议端拥有客户端专有渲染或原生模组 GUI；强依赖客户端专有交互的模组请使用 [HeadlessMC 真实客户端](../docs/headlessmc.md)。

---

## 模组清单与教程书页

注册表格式 v3 在 `/registry/summary` 与 `/registry/snapshot` 保留旧的 `mods` 命名空间列表，并增加 `loadedMods`（NeoForge 加载器报告的 ID、显示名、版本）和 `modListComplete`。纯服务端辅助模组即使没有注册物品也能出现在清单中。

完整快照还包含 `guides` 和 `guidesTruncated`。从已加载的模组包中读取 GuideME 风格 Markdown 与 Patchouli 的中文、英文条目，提取文本和物品引用。单个源文件最多 64 KiB，每页最多 6000 个字符，合计最多 600 页和 150 万字符。仅保留包内资源路径，不提供任意文件读取。纯客户端资料、动态界面和仅含图片的说明可能缺失。

启用注册表 HTTP 桥时，有权读取快照的客户端也能读取这些资料。更新服务端 JAR 后需重新启动该服务端，使新快照生效。

## 游戏内命令与标准菜单

[CompatCommands.java](src/main/java/dev/mcagent/compat/CompatCommands.java) 注册 `/mcagent` 命令族，每条回复均以 `[mcagent:json] ` 为前缀，便于协议端直接解析：

| 命令 | 作用 |
| --- | --- |
| `/mcagent help` · `version` · `status` | 查看帮助、版本、适配器 ID 与运行统计 |
| `/mcagent payloads` · `datamaps` | 查看跳过的网络通道、数据映射、扩展枚举与功能标志 |
| `/mcagent registry` | 查看已导出的模组注册表摘要与 HTTP 桥端口状态 |
| `/mcagent sessions` · `players` · `where` · `nearby [1..8]` | 查看活动会话、在线玩家、自身坐标或周边方块 |
| `/mcagent menu` 或 `/mcagent open` | 打开标准 `minecraft:generic_9x6` 状态与演示菜单 |
| `/mcagent reset` | 重置统计计数（需权限等级 2） |

[AgentCompatMenu.java](src/main/java/dev/mcagent/compat/AgentCompatMenu.java) 打开后可用 `mc_screen` 读取并用 `mc_click` 操作：槽位 `0–5` 依次为状态/玩家/附近/通道/刷新/会话，`8` 为测试发苹果，`45–47` 展示跳过的数据映射/枚举/标志计数，`53` 为关闭。

---

## 标识符兼容约定

- NeoForge 模组 ID：`minecraftagentmux_compat`
- 自动路由适配器 ID：`minecraftagentmux-compat`
- Java 包名：`dev.mcagent.compat`
- 测试模组 ID：`mcagent_testmod`（命名空间 `mcagent_test:*`）

## 可选 Lua 查询桥

参见 [启用说明、权限与热加载示例](../docs/lua.md)。默认关闭。配置服务端 `MC_AGENT_LUA_TOKEN` 和 `MC_AGENT_LUA_PLAYER` 后，注册表 HTTP 服务额外接受经过鉴权的本机 `POST /lua`。运行 `.\build.cmd testLua jar` 可在不启动游戏服的情况下验证独立 Lua 运行包和桥接协议。
