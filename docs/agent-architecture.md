# 代理分层与记忆/陪伴设计（新实现）

[返回首页](../README.md) · [系统分层架构](architecture.md) · [工具契约](tools.md) · [DSH 双层集成](dsh-layered-integration.md) · [重构状态](architecture-redesign.md)

> 本文描述新的 TypeScript 分层里“模型决策—确定性执行—感知上下文—记忆与陪伴”的职责与设计。旧的 `McAgent`、`AgentSkills`、`mc_assist` 与 47 工具作为当前态的描述已废弃；相关历史见 [architecture-redesign.md](architecture-redesign.md) 与 [src/legacy/](../src/legacy/README.md)。

MinecraftAgentMux 将大语言模型决策与确定性游戏执行拆开：模型选择目标与少量参数，物理寻路、挖矿安全、合成推演、建造核验与生存反射由可单测的确定性代码完成。新架构进一步把领域能力放进严格 TS、完全注入的模块，经窄端口与调用级 `ActionContext` 协作。

## 1. 连接与后端抽象

- `SessionManager` 管理单一活动会话：解析配置、探测（legacy `probe`/`router`）、选 `mineflayer` / `adapted:<id>` / `headlessmc`、连接、幂等复用与切换；创建 `SessionRuntime` 并持有当前 `SessionIdentity`。
- `SessionRuntime` 为一次连接装配 `SessionToolHost`、`SessionBackendAdapter`、`NavigationService`、`SearchService`、`WorldModel`、`MapService`、`ContextBroker`、`PassivePerceptionRuntime` 与工具运行时。断开或切换时整批停止/销毁。
- 三种路径对上层提供统一工具契约，能力差异由 `mc_status` 的 `capabilities` 与结构化错误（`CAPABILITY_UNAVAILABLE`/`UNSUPPORTED_BY_MODE`/`GET_PORT_UNAVAILABLE`）显式表达，不假装支持。配置/探测/路由等连接组件在 `src/runtime/session/`；仅低层客户端后端构造仍过渡引用 `src/legacy/backends/`（见架构文档）。

## 2. 感知与上下文层

- **`perception` 模块**：LOD 语义聚类（L0 区域/地标 → L1 特征 → L2 方块与状态）、`WorldModel`、`ThreatBoard`、`PassivePerceptionRuntime`、`ContextBroker`、`MapService`、容器扫描端口与 `AtlasRepository` 端口。领域知识来自 `knowledge` 模块（方块标签/注册表），不针对具体方块或模组写死。
- **输入**：适配器 mod 的 `/context/v1/*` 玩家快照/事件/方块归属经 `AdapterContextPort` 归一化；无 mod 时不获取、不猜测、不轮询。协议可见状态与事件接入 `WorldModel` 的工作尚未完成（当前限制）。
- **`ContextBroker`**：按受众（chat / worker / plugin / reflex）裁剪 `ContextPacket`（来源、置信度、新鲜度、预算、裁剪信息）；已接入记忆上下文提供者（`MemoryContextProvider`）。
- **持久 2D 地图**：`MapService` 输出结构化 `MapScene`，`src/runtime/render/map-png.ts` 渲染 PNG；`/api/map/*` 与 `mc_observe` 的 `scene/features/hotspots/inspect/legend/map_image` 共享同一数据源；`src/web/` 是新地图控制台。地图缓存（`atlas_cells`、`atlas_hotspots` 等）只能覆写或显式删除，**永不按时间过期**；实时威胁/实体 TTL 只留在内存层。Atlas cells 的 terrain 投影已由 `runtime/adapters/atlas-map-source.ts` 接入 `MapService`（仍需真实写入端数据）。

## 3. 确定性执行与工具面

- 工具面只有 **基础 15 + 进阶 6 + 动态领域入口 `mc_<category>` + 预设资源**。基础工具是通用原语（`mc_move` 局部开环、`mc_use` 右键语义、`mc_dig` 持挖、`mc_attack` 持击、`mc_click` GUI 槽位/元素、`mc_observe` 只读感知/地图入口、`mc_inventory` 背包原语等）；进阶工具是确定性语义捷径（`mc_search` 搜索物品/容器、`mc_get` 按结果取物、`mc_craft` 规划/合成、`mc_smelt` 熔炼流程、`mc_goto` 一次性到达、`mc_follow` 持续跟随）。
- **移动语义拆分**：`mc_move` 开环短时输入；`mc_goto` 自动规划并校验到达（位置/方块/实体/感知 place/路点，默认不破不放方块）；`mc_follow` 持续关系直至停止/超时/丢失；`mc_stop` 取消移动与后台任务。
- **领域入口与预设**：`mc_fishing` 等由 `automation` 模块的 `PresetRegistry` 动态生成；`PresetManifest` 支持声明式步骤与受限沙箱两种实现，带参数 schema、配置默认值、版本、启用状态与归属；内置随仓库只读，自定义校验通过即生效并按作用域持久化 PostgreSQL。AI 先读 `mc_<domain>({})` 的 skill 手册，再执行/编写预设。
- 工具声明（`src/tools/definitions/`）与绑定（`src/runtime/tools/`）分离；audience profiles 从元数据导出（chat 只读/沟通、worker 执行但禁 `mc_chat`/连接、plugin 只读检查、admin 全量）。
- 领域模块继续承载原确定性算法（`navigation` 的 A*/路线规划/守卫与路点、`building` 的蓝图/预检/放置/保护区、`acquisition` 的 search/craft/smelt 规划与执行、`combat` 战术与伤害、`memory` 检索与学习）。**注意**：新工具面目前只把这些能力中的一部分接到真实入口；`mc_get` 的取物执行器、live 容器读取与 craft/smelt 的真实后端适配器尚未默认接通，详见架构文档与工具文档的“已知限制”。

## 4. 记忆、学习与目标监督

- **`MemoryHub` + `RagEngine`**（`src/modules/memory/`）：统一世界记忆（基地/工作站/保护区/路线）、经验记忆、事故/危险记忆、箱子记忆与单次经历。检索为 BM25 + 中英文分词 + 可选远程 embedding + RRF + 作用域/空间/时效加权；向量存 `memory_rag_vectors.vector double precision[]`，pgvector 暂缓。
- **学习**：`episodes`/`learning`/`skill-outcomes` 仍然以真实执行结果（背包净增量、任务终态、实际采集/移动结果）计分，自报成功不改变策略分数；`ExperienceMemory` 保存策略摘要。新工具面下 `mc_search`/`mc_get` 等真实执行链路尚未全部接通，因此这些学习通路的线上覆盖也有限（以模块单测为准）。
- **目标与监督**：旧的 `GoalManager` 目标/队列监督属 legacy；新 `automation` 模块提供预设注册/执行与沙箱编排，`reflex` 已通过 `reflex-runtime-adapter` 默认挂载到 `SessionRuntime`（周期 1s + 协议威胁订阅），`idle` 仍只有模块实现、尚未自动挂载到新会话（当前限制）。
- **记忆与感知联动**：`perception-memory-sink` 把显著感知变化写入记忆，`memory-context-provider` 把记忆先验注入 `ContextBroker`；上线依赖适配器 mod 输入。

## 5. 双层陪伴（Chat + Worker）与 DSH

- `companion` 模块（指令、报告、路由、控制器）与进程级 `CompanionRuntime` 实现：`audience=chat` 的玩家聊天与报告直达 Chat 层；`send_directive`/HTTP 指令是非破坏性邮箱；Worker 自主决定 `append/prepend/replace_pending/pause` 或显式停止；`POST /api/layers/worker/stop` 是唯一显式停止路由；Worker 报告只写经验，不计策略胜场。
- 事件流：`/api/layers/stream?audience=chat|worker|plugin` SSE（`Last-Event-ID`），帧内可附 `ContextPacket`；`/api/context/pack` 拉取快照；`/api/presets*` 管理预设。
- DSH 插件已重写为 **Chat（当前主会话）+ 任务级一次性 Worker 子代理**：原生控制工具 `mc_layers`，Worker 原生 `mc_worker_report` / `mc_worker_ack`；页面为分层控制台 + 共享地图 iframe。Worker profile 预载 18 个工具（基础去掉 `mc_chat/connect/disconnect` 12 个 + 进阶 6 个），动态领域入口经 `/mcp` `tools/list` 发现并按需加载；硬禁止 `mc_chat`、`mc_connect`、`mc_disconnect` 与旧工具名。
- **当前限制**：新旧 HTTP 接口、插件页面与 SSE 已有单测/模拟验证，但尚无真实 DSH 宿主 + 真实 Minecraft 会话的端到端联调；`CompanionRuntime` 不负责自动刷新绑定状态。详见 [dsh-layered-integration.md](dsh-layered-integration.md) 与 [integrations/dsh-companion-plugin/README.md](../integrations/dsh-companion-plugin/README.md)。

## 6. 工具 profile（摘要）

| audience | 默认工具集合（从声明元数据生成） |
| --- | --- |
| `chat` | `mc_status`、`mc_observe`、`mc_chat`、`mc_wait` 等只读/沟通工具；默认不含 `connect/disconnect`（显式授权除外）与任何世界写动作 |
| `worker` | 全部基础（15）+ 进阶（6）+ 领域入口；硬禁止 `mc_chat`、`mc_connect`、`mc_disconnect` |
| `plugin` | 只读检查子集：`mc_status`、`mc_observe`、`mc_screen`、`mc_wait`（领域入口可只读调用） |
| `admin` | 全量静态工具 + 领域入口（含 `mc_connect`/`mc_disconnect`/`mc_chat`） |

完整工具名称、入参与动作见 [tools.md](tools.md)。
