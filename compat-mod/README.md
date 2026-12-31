# MinecraftAgentMux-Compat（v0.4.2）

[返回首页](../README.md) · [系统架构与路由](../docs/architecture.md) · [本地测试服](../servers/README.md)

面向 **Minecraft 1.21.1 NeoForge 服务端**的可选兼容模组（玩家客户端无需安装）。它提供以下核心能力：

1. **协议端准入适配**：对原版协议连接（`ConnectionType.OTHER`）放宽部分 NeoForge 握手检查，让 Mineflayer 协议端能以 `adapted:minecraftagentmux-compat` 直接进服，无需启动完整游戏客户端。
2. **动态模组注册表桥（v0.3.0+）**：服务端启动时导出全部模组方块（含网络 `stateId`、碰撞箱、硬度、挖掘等级）、物品（含食物/护甲/工具属性）、实体、工作台与熔炉配方，通过只读 Gzip HTTP 接口与本地快照文件提供给协议端自动热注入。
3. **隔离式原版 PLAY 编码器与线协议净化（v0.4.0）**：仅对 `ConnectionType.OTHER` 原版协议 PLAY 连接替换独立 `VanillaCompatPacketEncoder`（绕过第三方 `PacketEncoder` 改写/封装器，如 `BandwidthOptimizer` 透明压缩通道），并在编码期按线程作用域剔除非原版 `DataComponentType`（含新增与移除）、裁剪扩展 `Rarity` 枚举、跳过非原版 `EntityDataSerializer` 与 `ParticleType`、过滤非原版 `RecipeSerializer` 及自定义 `Ingredient`。真实 NeoForge 客户端与存档完全不受影响。
4. **玩家与世界上下文 HTTP API（`/context/v1/*`）**：复用只读注册表 HTTP 桥暴露服务端 `ServerPlayer` 快照（含他人饱食度/饱和度、生命、装备、可选背包）与线程安全的事件环形缓冲（玩家进出、方块放置/破坏、使用物品、打开容器、合成、死亡、切换维度），供机器人端作为可选 `AdapterContextPort` 数据源，不另开端口。

> **部署提示**：请先在隔离测试服验证。准入放宽作用于所有 `ConnectionType.OTHER` 连接，不区分机器人与普通原版协议客户端；`/mcagent menu` 演示槽位与诊断命令默认对普通玩家开放，公网或多人服部署前请评估权限与配置项。

### 采集工具语义

方块注册表的 `material`（如 `mineable/axe`）只表示有效挖掘工具类别，用于计算或选择挖掘速度；不是获得掉落物的必要条件。现有导出器仅在方块有 `NEEDS_*_TOOL` 等级标签或 `requiresCorrectToolForDrops()` 为真时输出 `harvestTier`。协议端仅对这些有明确要求的方块合成必需工具列表；未知工具类别或等级不会被臆测为镐。实时 `dig-speed` 响应中的 `canHarvestDrops` 对当前手持物优先提供实际采收证据，若确认不能采收则提取型挖掘拒绝破坏目标；仅清障的挖掘不受这一掉落物要求影响。本修复兼容现有注册表快照，无需更新桥接模组。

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

1. 停止服务端，将产物 `compat-mod/build/libs/minecraftagentmux-compat-0.4.2.jar` 复制到 NeoForge 服务端 `mods/`（先清理旧版 `minecraftagentmux-compat-*.jar` / `mcagent-compat-*.jar`）。**切勿复制到客户端。**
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
| `luaPlayer` | 空 | 白名单沙箱内联 Lua（`/lua` 的 `code` 请求）自动查询的目标玩家名（客户端无需传 `player`/`serverPort`）；留空时读取环境变量 `MC_AGENT_LUA_PLAYER` |
| `luaAllowRemote` | `true` | 允许来自非回环地址的 `/lua` 请求；设 `false` 则只允许本机访问 |
| `luaAdminToken` | 空 | 可选 Bearer token：在统一 `/lua` 上解锁保存/重载服务器脚本和全权限内联执行；不带 token 也可自由调用 `lua-scripts/` 中已有脚本 |
| `luaScriptDir` | `lua-scripts` | 服务端全权限热加载 `.lua` 脚本目录（相对服务端目录），客户端按 `name` 调用即全权限运行 |
| `contextEnabled` | `true` | 启用 `/context/v1/*` 玩家与世界上下文 API 及事件收集；关闭后这些端点返回 HTTP 503 `context_disabled` 且不记录事件 |
| `contextExposeInventory` | `false` | 是否在玩家快照的 `inventory.slots` 中暴露完整非空物品栏（含护甲/副手槽）；默认 `false` 仅暴露汇总计数以及手持/护手/护甲摘要 |
| `contextAllowPlayers` | 空 | 允许通过上下文 API 的玩家名或 UUID 列表（逗号/分号/空白分隔）；留空或 `*` 允许所有在线玩家，设置后快照与事件均只对名单内玩家生效 |
| `contextEventBufferSize` | `2048` | `/context/v1/events` 的内存环形缓冲容量（保留最近 N 条事件，范围 64–65536）；修改后需重启服务端 |

> 真正的 NeoForge 客户端仍走标准完整协商。跳过协议校验不会让协议端拥有客户端专有渲染或原生模组 GUI；强依赖客户端专有交互的模组请使用 [HeadlessMC 真实客户端](../docs/headlessmc.md)。

---

## 模组清单与教程书页

注册表格式 v3 在 `/registry/summary` 与 `/registry/snapshot` 保留旧的 `mods` 命名空间列表，并增加 `loadedMods`（NeoForge 加载器报告的 ID、显示名、版本）和 `modListComplete`。纯服务端辅助模组即使没有注册物品也能出现在清单中。

完整快照还包含 `guides` 和 `guidesTruncated`。从已加载的模组包中读取 GuideME 风格 Markdown 与 Patchouli 的中文、英文条目，提取文本和物品引用。单个源文件最多 64 KiB，每页最多 6000 个字符，合计最多 600 页和 150 万字符。仅保留包内资源路径，不提供任意文件读取。纯客户端资料、动态界面和仅含图片的说明可能缺失。

启用注册表 HTTP 桥时，有权读取快照的客户端也能读取这些资料。更新服务端 JAR 后需重新启动该服务端，使新快照生效。

## 玩家与世界上下文 HTTP API（`/context/v1/*`）

该 API 直接挂在现有只读注册表 HTTP 桥上，复用 `registryHttpPort` / `registryHttpBind` 与 SLP 的 `[minecraftagentmux:bridge=<port>]` 标记，**不新开端口、不新增 SLP 标记**。数据来自服务端已加载的 `ServerPlayer` 与 NeoForge 游戏事件，因此能提供原版协议 bot 看不到的他人饱食度/饱和度、完整状态及方块行为归属证据；纯服务端实现，无需客户端模组。

端点没有令牌认证，信任边界与注册表桥相同：建议设 `registryHttpBind=127.0.0.1` 或置于可信内网/防火墙后。`contextEnabled=false` 时三个端点返回 HTTP 503 `{"schemaVersion":1,"source":"adapter-mod","ok":false,"error":"context_disabled"}`；`registryHttpEnabled=false` 时整个桥不监听（无任何端点）。所有成功响应都是**顶层直接 JSON 对象**（无 `{ok,data}` 包装），统一带 `"schemaVersion":1`、`"source":"adapter-mod"`、`"ok":true`；所有时间戳均为 Unix epoch 毫秒（number）。

### 端点

| 方法与路径 | 说明 |
| --- | --- |
| `GET /context/v1/capabilities` | 协议版本、模组版本、能力 token、事件 epoch/游标范围与支持项 |
| `GET /context/v1/players/{uuidOrName}/snapshot` | 在线玩家的服务端状态快照（UUID 可带/不带连字符，名字大小写不敏感） |
| `GET /context/v1/events?since=<seq>&limit=<n>` | 按游标增量读取玩家/世界事件（`since` 含，默认 1；`limit` 默认 100，上限 500） |

非 `GET` 请求返回 HTTP 405 `method_not_allowed`。

### 能力声明

`GET /context/v1/capabilities` 返回字段：

- `protocolVersion`: `"1"`（字符串）；`modVersion`: 模组版本；`adapter`: `adapterId`。
- `capabilities`: `["player.snapshot","player.events","world.attribution"]`。
- `eventEpoch`: 本服务端生命周期的随机 epoch 字符串，每次启动/停止重置；重启后必变。
- `eventCursor`: `{ firstSeq, latestSeq, maxLimit: 500 }`；`firstSeq` 为当前最早可读 `seq`（空缓冲为 1），`latestSeq` 为最新已分配 `seq`（空为 0），`maxLimit` 为单次 `limit` 上限。
- `eventTypes`: `["player_joined","player_left","block_placed","block_broken","item_used","container_opened","crafted","death","dimension_changed"]`。
- `supports`: `{ snapshot:true, events:true, worldAttribution:true, inventory:<bool>, exposeInventory:<bool>, allowlistConfigured:<bool>, eventBufferSize:<int>, eventLimitDefault:100, eventLimitMax:500, cursorSemantics:"inclusive_since_next_seq", atFormat:"epoch_ms" }`。

### 玩家快照

`GET /context/v1/players/{uuidOrName}/snapshot` 成功返回 HTTP 200：

```json
{
  "schemaVersion": 1, "source": "adapter-mod", "ok": true,
  "player": { "uuid": "…", "name": "…" },
  "position": { "x": 0.0, "y": 64.0, "z": 0.0 },
  "dimension": "minecraft:overworld",
  "health": 20.0, "maxHealth": 20.0, "food": 20, "saturation": 5.0,
  "xpLevel": 0, "gameMode": "survival", "sleeping": false,
  "vehicle": null,
  "selectedHotbarSlot": 0,
  "heldItem": null,
  "offhand": null,
  "armor": [],
  "inventory": { "summaryOnly": true, "slots": [], "totalSlots": 41, "usedSlots": 0, "itemCount": 0 },
  "timestamp": { "serverTime": 0, "observedAt": 0 },
  "at": 0
}
```

- 快照在服务端线程读取（避免与游戏 tick 竞争），`at` 与 `timestamp.serverTime/observedAt` 为采集时刻 epoch 毫秒。
- `food` 来自 `ServerPlayer.getFoodData().getFoodLevel()`，`saturation` 来自 `getSaturationLevel()`；`xpLevel` 为经验等级；`gameMode` 为 `survival`/`creative`/`adventure`/`spectator`。
- `heldItem`: 空手为 `null`，否则 `{ "id", "name", "count", "slot" }`；`id`/`name` 均为物品注册表 id（如 `minecraft:iron_pickaxe`），`slot` 为快捷栏选中索引 0–8。
- `offhand`: 空为 `null`，否则 `{ "id", "name", "count", "slot": 40 }`。
- `armor`: 仅列非空护甲，元素形如 `{ "slot": "feet"|"legs"|"chest"|"head", "id", "name", "count" }`。
- `vehicle`: 未骑乘为 `null`，否则 `{ "type": "<实体注册表 id>", "id": "<实体 UUID>", "name": "<显示名>" }`。
- `inventory`: `{ summaryOnly, slots, totalSlots, usedSlots, itemCount }`。`contextExposeInventory=false`（默认）时 `summaryOnly:true` 且 `slots:[]`，只暴露汇总；设为 `true` 后 `summaryOnly:false`，`slots` 列出全部非空物品栏（含护甲/副手，`slot` 索引 0–35 为主背包、36–39 为护甲、40 为副手，元素 `{ "slot", "id", "name", "count", "damage"?, "maxDamage"? }`）。
- 目标不在线：HTTP 404 `{ "schemaVersion":1, "source":"adapter-mod", "ok":false, "available":false, "error":"player_not_found" }`。
- 目标在线但被 `contextAllowPlayers` 排除：HTTP 403 `{ "schemaVersion":1, "source":"adapter-mod", "ok":false, "available":false, "error":"player_not_allowed" }`。
- 服务端线程 3 秒内未响应：HTTP 503 `server_timeout`；其他内部错误：HTTP 500 `snapshot_failed`。

### 事件增量

`GET /context/v1/events?since=<S>&limit=<L>` 返回：

```json
{
  "schemaVersion": 1, "source": "adapter-mod", "ok": true,
  "epoch": "<eventEpoch>",
  "events": [],
  "nextSeq": 1, "latestSeq": 0, "earliestSeq": 1,
  "hasMore": false, "truncated": false
}
```

- **游标语义（含 `since`）**：`since` 表示「下一个期望的 `seq`（含）」，服务端返回 `seq >= since` 的事件，按 `seq` 升序最多 `limit` 条；`since` 缺省为 1（`since=0` 等价从首个事件开始）。`nextSeq` 为最后返回事件的 `seq + 1`，空批次回显 `since`。`hasMore` 表示当前缓冲中还有更多未返回事件。`limit` 缺省 100，超过 500 自动钳制到 500；非法 `since`/`limit` 返回 HTTP 400 `invalid_since` / `invalid_limit`。
- **单调与重启**：每个服务端生命周期内 `seq` 从 1 开始单调递增且不复用；服务端重启后 `eventEpoch`/`epoch` 改变、`seq` 从 1 重新开始。客户端应按 `eventEpoch`（或 events 响应的 `epoch`）变化重置游标到 `firstSeq`；不要跨重启沿用旧游标。
- **环形缓冲**：默认保留最近 2048 条（`contextEventBufferSize`，范围 64–65536），写满后丢弃最旧事件；`earliestSeq` 为当前最早可读 `seq`。若请求的 `since` 早于最早保留（中间有事件已被覆盖），响应 `truncated:true`，从当前最早保留事件开始返回并按实际返回批次推进 `nextSeq`。
- **事件对象**：`{ "seq", "at", "type", "player": { "uuid", "name" }, "position": { "x", "y", "z" }, "dimension", "block"?: { "x", "y", "z", "name" }, "item"?: { "id", "name", "count" }, "payload"?: { … } }`；`at` 为事件发生时刻 epoch 毫秒，`block.name` 为方块注册表 id，`item.id`/`item.name` 均为物品注册表 id，`position` 保留 3 位小数。

| `type` | 触发来源 | 附加数据 |
| --- | --- | --- |
| `player_joined` | `PlayerEvent.PlayerLoggedInEvent` | 玩家、当时位置与维度 |
| `player_left` | `PlayerEvent.PlayerLoggedOutEvent` | 玩家、离开前位置与维度 |
| `block_placed` | `BlockEvent.EntityPlaceEvent`（玩家放置且未被取消） | `block`: 坐标 + 方块注册表 id |
| `block_broken` | `BlockEvent.BreakEvent`（玩家破坏且未被取消） | `block`: 坐标 + 方块注册表 id |
| `item_used` | `LivingEntityUseItemEvent.Finish`（玩家完成使用） | `item`，`payload.useDuration` |
| `container_opened` | `PlayerContainerEvent.Open` | `payload.container`（菜单注册表 id） |
| `crafted` | `PlayerEvent.ItemCraftedEvent`（合成取出产物） | `item`，`payload.slotCount`（合成格容器大小，若可得） |
| `death` | `LivingDeathEvent`（玩家死亡） | `payload.damageType`（伤害类型 id，若可得） |
| `dimension_changed` | `PlayerEvent.PlayerChangedDimensionEvent` | `payload.from` / `payload.to`（维度 id） |

说明：NeoForge 1.21.1 没有干净的服务端玩家丢物品事件，因此 `item_dropped` 暂不提供；未列出的类型不会发出。事件写入（服务端线程）与查询（HTTP 线程）均加锁保护；事件不记录玩家 IP、连接地址或登录凭据，`/mcagent status` 与 `/health` 的上下文字段只包含开关、游标与计数。

### 隐私、配置与降级

- 新增配置项全部位于 `[compat]` 段（见上表）：`contextEnabled`、`contextExposeInventory`、`contextAllowPlayers`、`contextEventBufferSize`；修改后需重启服务端生效。
- `contextAllowPlayers` 非空时同时过滤快照与事件采集：名单外玩家的进出、方块、物品等事件不会进入缓冲，快照请求返回 403。支持玩家名（大小写不敏感）、带或不带连字符的 UUID，以及 `*`（显式允许全部）。
- 默认 `contextExposeInventory=false`，仅暴露物品栏汇总与手持/副手/护甲摘要；需要完整物品栏时显式开启。`/lua`、注册表桥原有路径与字段保持兼容，不受上述开关影响。
- **无桥/无模组降级**：未安装本模组、`registryHttpEnabled=false`、端口不可达、`contextEnabled=false`（503）或能力声明缺少所需 token/字段时，机器人端应视为适配器上下文不可用并降级使用协议可见数据（自身状态、视野内玩家位置/动作/聊天），不要轮询不存在的端点或刷错误日志。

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

参见 [启用说明与热加载示例](../docs/lua.md)。所有客户端统一访问 `POST /lua`：服务器 `luaScriptDir` 里的 `.lua` 文件全权限运行、任意客户端可按名调用；客户端内联 `code` 在同一 `/lua` 内走白名单沙箱；管理员 token 可在同一 `/lua` 上上传/热重载脚本或全权限执行内联代码。`luaAllowRemote` 默认为 `true`。
