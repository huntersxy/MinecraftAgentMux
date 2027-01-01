# 被动感知、上下文注入与持久 2D 地图设计

> 状态：**设计已定稿，主体代码已落地；协议事件接入与部分地图投影未完成**。本文保留设计契约，已实现差异集中在第 9 节；总体架构与迁移状态见 [architecture-redesign.md](architecture-redesign.md)。

**当前实现快照（与下文设计的差异）**

- ✅ 已实现：`perception` 严格 TS 模块（`lod`、`world-model`、`threat-board`、`context-broker`、`passive-runtime`、`map-service`、`atlas-repository` 端口等）；`AdapterContextPort` 与 compat-mod `/context/v1/*` 归一化适配器；记忆感知 sink / memory context provider；SQLite atlas 仓库；`MapService` + `runtime/render/map-png.ts` + `/api/map/*` + `src/web/` 2D 控制台 + DSH 插件页 iframe；`mc_observe` 的 `scene/features/blocks/hotspots/inspect/legend/map_image` 动作。
- ⚠️ 未完成/有差异：`runtime/backends/protocol-perception-bridge.ts` 的协议轮询桥已在有 raw backend 时由 `SessionRuntime` 默认装配，把自身状态（`protocol-self`）、局部方块样本/邻近敌对实体（`protocol-observed`）喂入 `WorldModel` 并提供 `protocol.self` 上下文；周期采样仍是低频轮询（默认 state 1.5s / 方块样本 8s，带半径与样本预算）；`game-event-bridge.ts` 已订阅 raw backend 的 `gameEvent`/`disconnected`（或轮询 HeadlessMC bridge），通过 `ingestGameEvent` 把聊天/受击/死亡/重生/断线**即时 push** 为 `protocol-observed` 信号（敌对攻击者同时写入 `hostile-entity` 威胁），并转发给 Companion/reflex/idle（`main.ts` 接 `companion.publishEvent`）；`reflex-runtime-adapter.ts` 默认挂载 `ReflexEngine` 并订阅协议威胁；`idle-runtime-adapter.ts` 默认挂载 `IdleController`（`options.idle` 可配置/关闭，默认 `survival_chill`；`containers.scan/inspect`、`furnaces.collect`、沙箱 `scripts`/declarative steps、`rest.sleep` 与 `acquisition.mine` 已接通）；被动感知富上下文仍主要依赖适配器 mod；`atlas_cells` terrain 投影已接入 `MapService`，并由 `atlas-terrain-writer.ts` 从协议方块采样自动 upsert terrain cells；`container_item_index`/`liveScanner`/`getExecutor` 已由 `acquisition-runtime-adapter` 接通 raw backend；页面无 SSE 自动更新；真实游戏联调待做。
- 命名说明：地图读图与热点/详情/图例能力统一并入只读工具 `mc_observe`（`map_image`/`hotspots`/`inspect`/`legend`）；层间接口位于 `/api/layers/*` 与 `/api/context/pack`。

## 1. 目标

把 `perception` 从「按需调用的观测工具」升级为**常驻的被动感知 + 世界模型**，成为：

- DSH 插件 Chat/Worker 层、后续行为与反射共享的**事实源**；
- 记忆（`memory`）的上游：从观察中沉淀「家与经历」，记忆又为感知提供先验；
- WebUI 与 DSH 插件页的**持久 2D 地图**（同一服务器/存档/维度下跨重启保留）的数据来源；
- AI 可直接读图、按热点下钻查询的工具面。

核心原则不变：模型负责高层决策，确定性代码负责感知、归属、索引与策略；不针对单个方块/物品/模组写特判。

## 2. 总体数据流

```text
协议观测（后端事件/状态/方块/实体） ──┐
配套适配器 mod（主人/玩家富上下文） ───┼─→ perception 感知输入 → WorldModel 世界模型
记忆先验（已知家/农田/危险点） ────────┘                              │
                                       ┌─────────────────────────────┼──────────────────┐
                                       ▼                             ▼                  ▼
                              ContextBroker / ContextPacket   reflex / combat      MemoryWriter
                              （DSH 插件 Chat/Worker 注入）    （即时威胁响应）     （家与经历）
                                       │
                                       ▼
                              World Atlas（持久 2D 地图）
                              ├─ WebUI / DSH 插件页交互地图
                              └─ mc_map：PNG 读图 + 热点下钻工具
```

**模块职责边界**：`perception` 负责事实、信号、世界模型、地图数据与上下文投影；`reflex` 负责「感知到威胁后做什么」的策略与抢占；`combat` 提供战斗能力；`memory` 负责长期保存与检索；DSH 插件页面是消费者（也可作为主人侧上下文的补充来源）。

## 3. 被动感知与 WorldModel

### 3.1 输入信号

统一为带元数据的 `WorldSignal`（名称可在实现时微调）：

- `seq`/时间戳、`scope`（`SessionIdentity`：服务器/存档/维度）、`source`、`confidence`、`freshness`/TTL；
- `source` 至少区分：`protocol-self`（自身状态）、`protocol-observed`（视野内实体/方块/聊天/事件）、`adapter-mod`（服务端适配器 mod 上报）、`memory-prior`（记忆先验）、`runtime`（自身任务/动作结果）。

感知循环是**会话级常驻服务**：连接建立时随 `SessionScope` 启动，断开/切后端时销毁。优先消费后端事件（实体出现/移动、方块变化、物品变化、玩家动作、聊天、时间天气、伤害等），后端不支持事件的部分用低频差分/轮询兜底。不得假定能感知未加载区块或视野/模拟距离外的实体。

### 3.2 分层语义感知：先集合，再个体

方块感知按 LOD（细节层级）组织，直接复用 `knowledge` 的方块标签与注册表（含模组方块）：

| 层级 | 含义 | 示例 |
| --- | --- | --- |
| L0 区域/地标 | 区域轮廓与类别 | 前方有片树林、一座房子、一块农田、一个村庄、家 |
| L1 特征/物体 | 从区域聚出的对象 | 一棵橡树（树干/冠层范围、树种）、一片成熟小麦、一组工作台、一栋小屋 |
| L2 方块/个体 | 具体方块与状态 | `oak_log@(x,y,z)`、`minecraft:wheat[age=7]`、熔炉是否点燃 |

实现要求：

- 用方块分类/标签驱动连通分量或空间聚类，**不得**为「树」「房子」逐个写死方块名列表；
- 先做便宜的低分辨率/局部扫描得到 L0/L1，L2 细节在查询、聚焦或交互时懒加载；缓存按区块/世界版本/方块事件失效；
- 明确 `blockSample` 扫描预算，返回 `truncated` 与采样范围，避免大半径全量扫描。

### 3.3 地点、归属与「家与经历」

- `Place`（地点）：`id`、类型（home/farm/building/storage/mine/village/workstation_cluster/owner_dwell 等）、标签、边界或锚点、`affiliation: self | owner | shared | discovered`、证据来源列表、置信度、首次/最后发现时间、关联的记忆条目。
- `OwnedThing`（归属对象）：工作台/熔炉/箱子/门/作物地块等，关联所属 `Place`，记录放置者与证据。
- 归属规则来自事件证据，不写死：
  - 自己放方块/种作物/完成建筑 → `self`（相对于当前实际连接的游戏角色，而非同服所有机器人）；
  - 观察到主人放置/破坏/合成/使用 → `owner`（协议可见时）或 `adapter-mod` 上报的玩家方块事件（更可靠，含玩家 UUID）；
  - 蓝图完成与建筑保护区 → 建筑并关联保护区；
  - 探索发现的村庄/遗迹 → `discovered`，不冒充「亲手建造」。
- **同服多角色区域策略**：主动标记的私有基地/矿区在现有 `metadata.zone` 中记录 `selfActorRef`（服务端返回的 UUID 优先；后端没有 UUID 时仅匹配实际观测到的精确角色名，绝不以请求名或大小写模糊匹配认领；离线服仍依赖服务器信任边界）。同角色重连在身份数据一致时继续使用原策略；身份数据缺失或后端更换导致身份凭据类型不一致时保守拒绝；其他角色或未能证明归属时，视图返回 `discovered`，保留原进入规则但禁止取物、交互、放置、挖掘和破坏，且不作为推荐深矿井。公共建筑和农田的既有 `shared` 策略及覆盖不变。告示牌推断的私有基地/矿区不是本人建造证据。
- 兼容旧记录：没有 `selfActorRef` 时不会推断所有权；`ownerRef` 是用户可填写的关联名称，`_sync.updatedBy` 是最后修改者，不是产权证明。不提供在线一键认领。旧区域需要迁移时，主人先明确核对原始区域范围和所需策略，然后在受信任的本机管理端以 `admin` audience 删除对应旧标记，等待同步确认，再连接正确角色、按原范围与明确策略新建标记。普通 Worker/Chat 不能覆盖、修改或删除其他角色及归属未确认的私有区域，不会自动迁移。管理 audience 不是网络鉴权，控制服务仍仅限可信本机。公共用途请明确标记公共建筑或农田。视图投影不会回写同步数据，旧客户端不理解新字段，因此应升级所有参与协作的客户端后再依赖此保护。
- 自放置坐标元数据以角色身份隔离；不再将旧无角色元数据或无放置者的共享 `world_entries` 当作自己的放置证据。旧世界事实仍保留，可能重新发现曾建建筑。
- 农田：记录种植者、作物种类、地块边界、成熟阶段与收获/破坏变化；房子：蓝图/边界/破坏变化；工作台群：按方块标签聚类；主人常待地点：由位置采样聚合的停留时长得到（协议位置或适配器快照）。
- 见证显著变化（第一次有家、种下农田、建成房子、发现村庄、家被袭击）→ 交给记忆写入 episode/世界记忆摘要，形成「经历」。记忆先验反哺感知（家的范围、已知危险点/农田），指导注意力与扫描预算。

### 3.4 威胁感知与 reflex 的边界

- `ThreatBoard` 订阅感知事件，维护相对自己/主人/家的敌对实体与危险信号；`ThreatSignal` 带优先级、目标、距离、位置、置信度、新鲜度。
- 感知只回答「有什么/在哪里/变了什么」，不决定打不打；`reflex` 订阅高优先级信号（如附近刷怪、主人受击、家附近敌对实体）并根据生命/装备/距离采取战斗、撤退、回家等策略，必要时通过任务运行时抢占/中断导航或闲置。
- **被动感知与反射联系紧密但职责分开**：战斗、闲置、Worker 也能消费同一份感知；代码上保持 `perception`（事实与信号）与 `reflex`（策略与执行）独立模块，运行时由会话级感知循环持续驱动。
- 规避告警风暴：去抖、按威胁等级合并、旧信号过期；只有已加载/已跟踪实体能成为信号，视野外限制必须体现在置信度/新鲜度上。

## 4. 上下文注入与 DSH 插件

定义 `ContextBroker`：注册多个 `ContextProvider`，按受众组装 `ContextPacket`：

| Provider | 内容 |
| --- | --- |
| `SelfState` | 自己的位置、生命、饱食、氧气、装备、当前任务/闲置状态 |
| `OwnerContext` | 主人实时位置、近期行为、饱食度（仅外部来源可用时）、常待地点、放置的工作方块、建筑 |
| `ThreatBoard` | 相对自己/主人/家的敌对实体、危险信号与紧急度 |
| `PlaceBoard` | 家、农田、建筑、工作台、箱子、矿道、已发现村庄等热点 |
| `RecentEvents` | 最近显著变化（主人放了熔炉、农田成熟、家附近刷怪等） |
| `MemoryHints` | 记忆先验与可复用经验（来自 `MemoryHub`） |

`ContextPacket` 带 `audience`、`scope`、生成时间、各项的新鲜度/来源/置信度、token/尺寸预算与裁剪信息。按受众裁剪：

- **Chat 层**：短摘要，供游戏内自然对话；只有值得分享的真实经历才唤醒/旁白；
- **Worker 层**：可行动事件 + 位置 + 热点 + 记忆提示，随 `audience=worker` 事件或指令唤醒注入；
- **reflex 内部**：只取危机信号，不经过对话层；
- **DSH 插件**：消费 `/api/layers/stream?audience=chat|worker|plugin` 与 `/api/context/pack?audience=...` 的类型化上下文；插件不反向依赖服务端内部实现，Chat/Worker 保持非破坏性 Directive Mailbox 语义。

坚持事件驱动，不要求模型反复轮询 `mc_observe`。

## 5. 配套适配器 mod：统一能力扩展通道

**决定**：扩展能力统一由配套服务端适配器 mod（现有 `compat-mod` / MinecraftAgentMux-Compat）提供；机器人端通过可选端口（暂名 `AdapterContextPort` / `OwnerContextPort`）消费。**没有该 mod 就不获取这部分数据**。

### 5.1 原因与原版协议限制

Minecraft 原版协议下，机器人只能可靠拿到自己的饱食度与完整物品栏；对其他玩家只能看到视野/加载范围内的位置、生命、动作、装备与公开聊天。**原版不向其他客户端广播玩家的饱食度、完整背包，也无法知道视野外行为**。服务端适配器 mod 能读取服务端已有的玩家数据与方块事件，填补这一缺口。

### 5.2 适配器提供的数据（第一版建议）

- **能力声明**：mod 版本、协议版本、支持的数据项（如 `player.snapshot`、`player.events`、`world.attribution`、未来扩展项）与能力端点/游标起点；
- **玩家快照**：UUID/用户名、位置、维度、生命、饱食度、饱和度、经验等级、游戏模式、睡眠/骑乘、快捷栏选中槽、主手装备/护甲、背包摘要（完整物品栏是否暴露可配置）；
- **增量事件**（单调 `seq` + 时间戳）：加入/离开、切换维度、放方块、破坏方块、使用/食用物品、打开容器、合成、睡觉、受伤/死亡、丢弃物品等；方块事件带玩家身份与坐标，作为主人/自己放置建筑、工作台、农田的可靠归属证据；
- **世界上下文扩展点**：村庄/结构识别、聚类等后续能力作为新能力项加入，不在 mod 内写死业务决策。

### 5.3 机器人端接入约定

- 端口放在 `ports/` 或 `perception` 输入边界：`availability()`、`playerSnapshot(player)`、`playerEvents({ since })`（游标增量，必要时可升级推送）；只返回规范化记录，不做决策；
- 沿用现有适配器桥发现方式（服务器 SLP 标记 + 显式配置），不另造服务发现；能力未声明则消费方必须降级；
- 无 mod 时：`availability()` 不可用 → `perception` 不轮询、不报错刷屏、不猜测；协议可见的自身状态、视野内主人位置/动作、聊天仍照常工作，世界模型里对应字段标注不可用/缺席；
- 安全与隐私：桥只对受信任的本地/服务器侧开放，沿用现有绑定/配置；可配置只暴露主人和必要玩家、是否暴露完整背包；所有 `adapter-mod` 数据保留来源与时间戳，归属只作证据，由 `perception` 世界模型与 `knowledge` 规则判断是否认定为家/农田/工作台。

## 6. 持久化与 SQLite

### 6.1 作用域与生命周期

- 地图、热点、归属、经历全部按 `SessionIdentity` 派生作用域（`serverKey | dimension [| worldId]`）保存；**不换服务器且存档/维度未变即跨重启保留**，换服或新存档自动隔离。
- 世界模型在内存里维护实时视图 + 缓存；显著变化异步写入 SQLite，重启时从库恢复地图与热点，再叠加实时层。
- 动态实体（自己/主人/其他玩家/敌对实体实时位置）与当前活动威胁属于实时层，可保留 TTL/新鲜度语义，不固化成永久热点，也不写入持久地图缓存表。
- 持久地图缓存（`atlas_cells`、`atlas_hotspots`、`atlas_coverage`、`container_item_index`）写入后一直有效：不设 `expires_at`，不按时间过期/衰减/清理；只能由同一作用域/主键的新观测覆写（upsert），或由显式删除/世界重置路径移除。`observedAt`/`lastSeen`/`updatedAt`/`lastVerifiedAt` 仅作新鲜度元数据展示。

### 6.2 已有表与待新增表

已落地的记忆与地图表均由 `src/runtime/storage/sqlite-repositories.ts` 在启动时幂等创建（世界记忆、经历、经验、事故、危险点、候选方块、箱子、RAG 向量等）。

自身死亡事故（Mineflayer）由真实本玩家死亡事件写入现有事故表，保存事件时间、玩家身份、当前实际维度、已知世界作用域和死亡位置，以稳定事件 ID 去重；无需等待工具调用或兼容层轮询。兼容层玩家死亡事件仍是带玩家归属的经历，不作为自身死亡事故重复写入。仅有近期未消费的真实伤害包时可保存低置信可能来源，否则死因未知；不从任意聊天、附近实体或旧死亡状态推断，也不自动生成地形危险或敌对学习。事故保留现有数量上限，不受经历的滚动淘汰影响。HeadlessMC 暂未接入此自动事故写入，旧死亡也不补录。共享检索明确显示记录中的死者名称及可能死因/归因置信度或死因未知，不将记录者的“自身”误当作当前查询者；旧事故无可靠死者身份时显示未知。

地图/上下文建议新增迁移（`002_*`，名称实现时可调整）：

- `atlas_hotspots`：`id`、`scope_key`、`type`、`subtype`、`label`、`affiliation`、`owner_ref`、`bounds jsonb`/中心点、`confidence`、`source`、`evidence jsonb`、`first_seen`、`last_seen`、`memory_ref`、`metadata jsonb`；按 `(scope_key, type)`、更新时间与包围盒索引；不保存 `expires_at`，热点仅由新观测覆写或显式删除（`004_map_cache_no_expiry.sql` 移除旧列与索引），`first_seen`/`last_seen`/`updated_at` 仅作新鲜度元数据；
- `atlas_terrain` / `atlas_cells`：按作用域、缩放级别、瓦片/区域保存低分辨率地形或语义栅格（`payload` 可压缩存储），用于持久概览；高分辨率方块细节按需从世界模型懒加载/重算；
- `atlas_coverage`：已探索范围/扫描时间，支撑迷雾与「哪些区域还没感知」；
- 归属事实（谁放置/种植/建造）可作为热点 `evidence`/独立归因表保存；owner 原始快照含隐私，短 TTL 缓存或只持久化派生事实，不默认长期存完整背包。

### 6.3 向量检索说明

- 当前向量检索由 Node 进程内完成：BM25 + 中英分词 + RRF + 空间/时效加权；向量存 SQLite `rag_vectors` 表。当前量级（向量上限约 2000、文档数百到数千）与远程 embedding 默认可关闭的情况下，进程内余弦检索已足够且零外部依赖。

### 6.4 未加载区块缓存、持久化与索引（进阶工具的基础）

`mc_search` / `mc_get` / `mc_craft` 等进阶工具依赖环境感知系统能跨「已加载/未加载/重启」稳定回答物品与工作站在哪里；这是感知系统的核心要求，不是可选优化。

**加载状态与缓存语义**

- 每个区块/列必须有明确状态：`loaded`（实时可读）、`unloaded-cached`（曾观测过、当前未加载，保留最后已知快照并标注当前未加载与观测时间，不是过期删除）、`unknown`（从未观测）；**绝不能把未加载区块当成空气/空箱子**。
- 区块卸载时保留最后已知的低分辨率地形与方块/容器快照到会话内存 LRU + SQLite（按作用域/维度/区块坐标/观测时间/世界版本）。重新进入区块时先显示缓存，再用实时方块事件/差分更新并经 `updatedAt`、来源、置信度标注。
- 观测版本/时间只作新鲜度元数据：持久地图缓存没有 TTL/过期策略，不因 `observedAt`、`lastSeen`、`updatedAt` 或 `lastVerifiedAt` 老化而删除、隐藏或判定失效。新观测通过同一主键覆写旧值（容器内容以最近一次扫描/核验的 `lastVerifiedAt` 与计数覆写；世界方块变化通过增量方块事件、区块重载差分或新观测覆写）；`mc_get` 等动作到达后仍先复核。较早观测或未加载数据仍可用于规划，UI/AI 可依据观测时间标注新鲜度，但「当前未加载」与「过期失效」是两回事。

**持久化与索引（SQLite）**

- 现有 `memory_chests` 已保存建立过索引的容器内容（`items/counts/total_items/last_inspected_at`，按 `scope_key + pos_key`）。在其上增加/派生**容器物品倒排索引**（候选表 `container_item_index`：`scope_key, item_id, container_pos_key, count, last_verified_at, source, confidence`，或对 `counts` JSONB 建 GIN 索引 + 查询函数），使 `mc_search(item)` 不必全表扫描 JSONB；索引在容器扫描、取放、实时观察方块/容器界面时更新。
- 容器记录需带容器类型（箱子/熔炉/桶/潜影盒等，来自方块注册表/知识分类，不写死单个模组）、维度、坐标、最后核验时间（`lastVerifiedAt`，仅新鲜度元数据）与来源；未加载或较早核验的记录保留在索引中，不因时间被删除或从查询中隐藏（调用方可按新鲜度展示或显式筛选，但缓存本身不过期）。
- 拟新增感知缓存表（名称实现时定）：`atlas_cells`/`chunk_snapshots` 保存区块低分辨率地形/方块摘要（可按压缩 JSONB），`container_item_index` 保存物品倒排，`atlas_hotspots`/`atlas_coverage` 保存热点与探索覆盖；所有表按 `scope_key` 隔离，重启可恢复，且均无 `expires_at`、不做时间清理，只由新观测覆写或显式删除/世界重置更新。
- 空间索引：按作用域 + 坐标/区块查询附近容器、工作站、热点；地图的 2D 栅格与热点查询共享同一份缓存与覆盖信息，不重复扫描。

**`mc_search` / `mc_get` / `mc_craft` 的语义流程**

1. `mc_search({ item, count?, near?, radius?, includeUnloaded? })`：先查持久容器索引（全历史索引），再对附近已加载的箱子/熔炉/容器实时扫描并更新索引；合并去重、按距离与新鲜度排序，输出带唯一编号（会话内可用于 `mc_get`）的结果列表，每项含位置/维度、容器类型、数量、来源与 `live/indexed/stale` 新鲜度标注（仅展示，不代表缓存被过期删除）。
2. `mc_get({ id | item, count? })`：按唯一编号定位目标，自动寻路、接近/必要时加载区块、打开容器、取出所需数量、回读背包校验；若到达后发现目标已减少/移动/容器受保护，返回明确的失败码与更新后的候选列表（可重新搜索），绝不静默拿错或破坏建筑。
3. `mc_craft({ item, count?, ... })`：结合背包/已索引容器/附近工作站与配方规划，自动取料、寻路到最近可用工作台/工作站（或按策略先收集材料）、合成并回读背包校验；缺料时返回缺口与建议动作，不在缺少材料时假装成功。
4. 这些进阶工具把感知索引、寻路、容器操作、合成规划确定性串联；AI 也可用基础工具手动完成同样的步骤，或在编排预设脚本中把进阶工具当函数调用。

## 7. 持久 2D 地图（World Atlas）与 WebUI / DSH 插件页

### 7.1 服务分层

- `MapService`（`perception` 模块内）从 `WorldModel` + 持久热点/栅格产出**结构化 `MapScene`**：图层、地形栅格、区域/热点（ID、类型、多边形/点、标签、优先级）、坐标变换（世界坐标 ↔ 像素）、图例、比例尺、时间戳/新鲜度。
- 渲染器是适配器/接口层（不在领域模块内引入 Canvas/native 依赖）：把 `MapScene` 渲染成 PNG（以及页面用的 JSON/SVG 数据）；领域模块保持可单测。

### 7.2 图层与热点

- 持久层：地形/已探索区域、地点（家、农田、建筑、工作台群、箱子群、矿道、村庄、主人/自己常待地点）、危险点、刷怪/威胁热点、路线/勘测扇区；
- 实时层：自己、主人、其他玩家、敌对/被动实体位置与朝向、当前任务路径；
- 持久缓存与实时层分离：所有持久热点（村庄/建筑/农田/危险点/刷怪区域等）统一长期保留、不按时间衰减，观测时间仅作元数据；新观测覆写同一热点或显式删除。实时威胁的 `expiresAt`/TTL 只在实时层（`ThreatSignal`/`WorldModel`/运行期投影）生效，不写入 `atlas_hotspots`/`atlas_cells`。
- 支持「先集合再个体」：远缩放显示 L0/L1 区域和特征，放大懒加载 L2 方块与实体点。
- `atlas_cells` → `MapService` 的 terrain/coverage 投影已接（`src/runtime/adapters/atlas-map-source.ts`）：`layer='terrain'` 的 `AtlasCellRecord` 以 `cellX/cellZ` 为格网锚点，`payload.cellSize`（缺省取 options/default 1）为方块边长，世界坐标 = `cellX * cellSize` / `cellZ * cellSize`（再加 payload 内 `x`/`z` 局部偏移）。payload 接受 bundle `{ cellSize?, label?, palette?, cells?: [{ x?, z?, kind, color?, height?, blockName?, observedAt? }] }` 与单格 `{ kind | block | blockName, color?, height?, elevation?, blockName?, observedAt? }`；`kind` 可来自 `block`/`blockName`，`color` 只接受 hex；`options.zoom` 仅作可选记录过滤，不改变坐标换算。非法/空/未知 payload 不抛出，跳过并计入返回的 `stats.reasons`。`terrainCellsToAtlasRecords`（别名 `encodeAtlasTerrainCells`）按同一 bundle 约定反向聚合写入记录。`atlas_coverage` 经 `atlasCoverageToMapCoverage` 按 `regionSize`（默认 16 方块/格）转 `MapCoverageInput`。`/api/map/*` 的 atlas-backed `MapService` 与 `SessionRuntime` 的默认 `MapService` 均已接入；`runtime/adapters/atlas-terrain-writer.ts` 在 `SessionRuntime` 有 atlas 仓库时把协议方块采样按最高方块/列 upsert 为 terrain cells（`onBlockSamples` 回调，失败隔离），真实方块观测产生数据。

### 7.3 WebUI 与 DSH 插件页

- WebUI 增加「地图」主视图（与现有 3D 体素视图并列），交互式 2D 地图：平移/缩放、图层开关、热点点击详情（归属、来源、证据、最近变化、关联记忆）、搜索/定位、实时 SSE 更新、作用域/维度切换；
- 服务端新增 `/api/map/*`（建议）：`/api/map/scopes`、`/api/map/snapshot`、`/api/map/image`、`/api/map/hotspots`、`/api/map/hotspots/:id`、`/api/map/stream`；仅本地回环/现有信任边界暴露；
- DSH 插件页面复用同一套 `/api/map/*` 与前端地图模块（类似现在复用 `/ui/voxel-viewer.js` 的做法），不维护第二份地图逻辑；插件控制台展示当前作用域地图与热点，支持跳转/查看详情；
- DSH 插件通过现有的 owner 鉴权同源代理访问这些端点。

### 7.4 AI 读图与热点查询（设计原为独立 `mc_map`，**实际并入 `mc_observe` 动作**）

| action | 说明 |
| --- | --- |
| `image` | 按中心+半径或 bbox、图层与缩放级别渲染 PNG（MCP ImageContent），并返回图例、热点编号索引、世界↔像素坐标变换；可限制最大像素/标签密度，避免一次图过大 |
| `hotspots` | 按作用域、类型、bbox、时间筛选热点，返回结构化列表 |
| `inspect` | 传热点 ID 返回详情：边界、归属、来源/置信度、最近变化时间线、关联记忆、附近设施/威胁 |
| `refresh` | 要求重扫某区域并更新地图（正常由被动感知增量维护） |
| `legend` | 返回图层、颜色、符号说明 |

- 读图链路：模型先看概览图发现「家东北边有新农田」→ `inspect` 该热点 → 再决定 `goto` / `observe`；编号、图例和坐标变换必须随图返回，模型无需靠猜像素。
- 无视觉能力的模型仍可只取 `hotspots` / `inspect` 结构化结果；实际通过 `mc_observe` 的 `hotspots`/`inspect`/`legend` 等动作完成（旧 `mc_assist` 不保留）。
- 可选：相关上下文包附带小尺寸概览图或热点摘要，但不得让每轮对话都无故携带大图。

## 8. 模块归属与接口草案

- `perception`：感知输入端口/传感器、`WorldModel`、语义 LOD 聚类、地点/归属/威胁板、`ContextBroker`、`MapService`（`perception/{sensors,model,semantics,context,atlas}/` 可按此拆分）；
- `reflex`：订阅 `perception` 公共事件/ThreatBoard，策略与抢占，不反向被 perception 依赖；
- `memory`：通过 `MemoryRepository` 持久化经历/世界事实/地图表；接收 `WorldModel` 的显著变化事件；向感知提供先验；
- `companion` / DSH 适配层：消费 `ContextPacket`，暴露 SSE/端点；DSH 插件侧做展示与主人侧上下文上报；
- `knowledge`：方块标签/分类/模组注册表提供聚类与地点识别规则；
- `runtime` / `backends` / `ports`：适配器上下文端口实现（compat-mod 桥）、事件标准化、图像渲染适配器、SQLite 仓库实现；
- `interfaces` + `web`：`/api/map/*`、MCP `mc_map` 注册与 PNG 返回、WebUI 地图页/复用组件；
- `tools`：读图/热点/详情/图例并入 `mc_observe` 动作契约与 annotations（独立 `mc_map`、`mc_assist` 未落地且已从新工具面移除）。

核心类型草案（名称实现时统一）：`WorldSignal`、`WorldSnapshot`、`PerceivedPlace`、`PerceivedFeature`、`PerceivedBlock`、`OwnershipEvidence`、`ThreatSignal`、`OwnerContext`、`AdapterCapabilities`、`ContextPacket`、`MapScene`、`MapHotspot`、`MapLayer`。

## 9. 实施清单与完成度

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| `ports/` 的 `AdapterContextPort`、上下文/地图端口与能力声明、无 mod 降级 | ✅ 实现 | `src/ports/context.ts`、`src/runtime/adapters/compat-context*.ts`；无 mod/无桥/关闭时不轮询不猜测 |
| compat-mod 玩家快照、增量事件、方块归属、隐私配置 | ✅ 实现 | `/context/v1/{capabilities,players,events}`；`contextEnabled`、`contextExposeInventory`、`contextAllowPlayers`、`contextEventBufferSize`（`[compat]`） |
| `perception` 常驻被动循环、`WorldModel`、LOD 聚类、地点/威胁板、注入严格 TS | ✅ 模块已实现；✅ 协议轮询桥已接 | `passive-runtime`/`world-model`/`lod`/`threat-board`；`main.ts` 仅在 adapter context 存在时注入 unref 调度器；`runtime/backends/protocol-perception-bridge.ts` 在 `SessionRuntime` 有 raw backend 时默认启用（state 1.5s / 方块样本 8s，预算受 `maxBlockSamples` 限制），无事件 push；`reflex-runtime-adapter` 已订阅协议威胁 |
| 记忆双向联动（感知 → 记忆、记忆先验 → 感知/上下文） | ✅ 适配器已实现 | `runtime/adapters/perception-memory-sink.ts`、`memory-context-provider.ts`；覆盖受 mod 输入限制 |
| 持久缓存与索引：atlas 表、容器倒排、作用域隔离、不过期语义 | ✅ 结构/仓库已实现；✅ raw backend 适配已接入 | `sqlite-repositories.ts`；`acquisition-runtime-adapter` 的 live scanner/`getExecutor` 在有 raw backend 时由 `SessionRuntime` 默认装配 |
| `reflex` 订阅威胁、抢占去抖 | ✅ 模块已迁移并默认挂载 | `modules/reflex` + `runtime/backends/reflex-runtime-adapter.ts`；`SessionRuntime` 有 raw backend 时默认启动周期自保并订阅协议威胁（真实联调待做，可用 `SessionReflexOptions` 关闭/配置） |
| `ContextBroker` + `/api/context/pack` + `/api/layers/*` SSE + DSH 插件集成 | ✅ API 与插件重写已落盘；⚠️ 无真实联调 | 新端点见 `layer-api.ts`；插件用 `mc_layers`/`mc_worker_report`/`mc_worker_ack`；尚未在真实 DSH + 真实游戏会话验证 |
| SQLite atlas 持久化与重启恢复 | ✅ 仓库完成；✅ terrain 投影已接入 | 热点持久化与预载已接；`atlas_cells` terrain / `atlas_coverage` 投影经 `runtime/adapters/atlas-map-source.ts` 接入 `/api/map/*` 与 `SessionRuntime`；仍需真实写入端数据 |
| `MapService` + PNG + `/api/map/*` + 2D 地图页 + DSH iframe | ✅ 已实现 | `runtime/render/map-png.ts`、`interfaces/http/map-api.ts`、`src/web/`、插件页面 `iframe`；页面无 SSE 自动更新 |
| AI 读图/热点/图例/详情 | ✅ 并入 `mc_observe` | 无独立 `mc_map`/`mc_assist`；`mc_observe` 的 `scene/features/blocks/hotspots/inspect/legend/map_image`（PNG 多内容块） |
| 文档记录已知限制 | ✅ 本次更新 | README、architecture、architecture-redesign 与本文档均列明当前限制 |

## 10. 已知限制与非目标

- 未加载/未跟踪的区域与实体无法感知；地图只承诺「已知/已感知」范围，不用猜测填充。
- 无适配器 mod 时不获取主人的饱食度、完整背包、视野外行为等富上下文；不伪造、不轮询不存在的接口。
- 地图持久化不等于实时全知：重启后先恢复持久事实，再用实时感知增量更新。
- 不把 DSH 插件逻辑复制进领域模块，也不让领域模块依赖插件；页面与 AI 工具共享同一套 `MapService`/API。
- 仓库仅依赖内置 `node:sqlite`，不引入外部数据库或向量扩展。
