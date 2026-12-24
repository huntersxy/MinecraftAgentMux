# 工具层重设计草案：通用原语、领域入口与可编程预设

> 状态：**核心设计已落地为新工具面**（21 个静态工具 + 动态领域入口 + 双形态预设，契约见 [tools.md](tools.md)），**真实后端适配与领域类别扩展未完**。本文保留设计决策与取舍记录；实际契约以 `src/tools/definitions/` 与 [tools.md](tools.md) 为准。
> 总体架构见 [architecture-redesign.md](architecture-redesign.md)；感知/上下文/地图见
> [perception-context-atlas-design.md](perception-context-atlas-design.md)。

**实现对照（与下文草案的差异）**

- ✅ 基础 15 个与进阶 6 个名称已冻结并实现声明与绑定：`mc_status/connect/disconnect/chat/wait/stop/look/move/use/attack/dig/click/screen/observe/inventory`；`mc_search/get/craft/smelt/goto/follow`。
- ✅ 领域入口动态生成与预设系统已实现：内置类别仅 `fishing`（`mc_fishing`，内置 `mc_fishing_default`、`mc_fishing_patience`）；`domainEntry` 实际支持 `skill/execute/save/list/get/validate/delete/enable/disable/export/import`（`help/doc/manual/describe` → `skill`，`run` → `execute`）；声明式与 JS 沙箱双形态；自定义预设校验通过即生效并存 PostgreSQL；chat/plugin 只读。
- ✅ 工具运行时（Zod、audience、execution 元数据、profiles 自动导出、错误归一化）与 `bindToolRuntime` 显式绑定已实现；`mc_map` 未成为独立工具，地图/读图能力并入 `mc_observe`。
- ✅ DSH 双层集成：插件已按新面重写（原生 `mc_layers`/`mc_worker_report`/`mc_worker_ack`），但无真实 DSH + 游戏联调。
- ✅ `acquisition-runtime-adapter`（`src/runtime/backends/acquisition-runtime-adapter.ts`）已把 `mc_search` live scanner、`mc_get` 的 `getExecutor`、`mc_craft` 与 `mc_smelt` 接到 raw backend，有 raw backend 时由 `SessionRuntime` 默认装配；仍待真实游戏联调，且可选 `InventoryService`/同步 `MemoryPort`/工作站放置/`collectDrops`/LOS 重试未接。`mc_build`/`mc_mine`/`mc_store`/`mc_travel` 等未成为新工具（分别归领域/预设或未实现）。工具集裁剪不再是旧 `MC_AGENT_TOOLSETS`，而是按声明 audience 生成 chat/worker/plugin/admin profile。

## 1. 目标

收窄暴露给模型的工具面，按使用方式把工具分成**基础 / 进阶 / 编排**三类，把复杂度放进可编程、可复用的预设库：

```text
基础工具：通用原语（少而稳、跨原版/模组/后端，类似鼠标左右键级别）
进阶工具：金手指型语义捷径（自动串联感知/寻路/开箱/合成等，如 mc_search / mc_get / mc_craft）
编排工具：领域入口（mc_fishing 等）+ 预设资源（mc_fishing_default、mc_fishing_1，预设不是独立 MCP 工具）
```

## 2. 已确认的决策

| 决策 | 内容 |
| --- | --- |
| 命名 | 工具与预设名统一使用英文：领域入口 `mc_fishing`、`mc_building`、`mc_combat`、`mc_mining`、`mc_farming`、`mc_cooking`、`mc_trading`…；预设 ID `mc_fishing_default`、`mc_fishing_1`… |
| 领域入口调用 | `mc_fishing({})` 返回该领域的一套 skill/教程：默认流程介绍、自定义方法、调用方法、全部配置清单、可用预设；不把每个预设注册成工具 |
| 预设执行 | `mc_fishing({ preset: "mc_fishing_default", args: {...} })` 执行默认预设；`preset: "mc_fishing_1"` 执行 AI 自定义预设（具体 action/参数形状实现时可统一细化） |
| 预设编写 | 支持 `action: "save"`（及 `list` / `get` / `validate` / `delete` 等管理动作）；AI 可根据实际场景写 `mc_fishing_1` 并保存 |
| 预设归属 | 每个预设带 manifest：名称、类别、版本、描述、参数 schema、默认配置、实现体、依赖能力、归属（内置 / 主人 / AI 创建） |
| **内置预设** | **内置预设跟仓库走**（源码内版本化、可 code review、可单测、随发布分发）；不依赖数据库或运行时手工创建 |
| **三类工具** | 基础（通用原语）、进阶（金手指型语义操作）、编排（领域入口 + 预设脚本），三者职责分开，见下文第 3、3.1、4 节 |
| **进阶工具** | 进阶工具是内置的确定性语义捷径，不是预设脚本；例如 `mc_search` 搜索物品 → 返回带唯一编号的结果列表，`mc_get` 按编号/物品自动寻路开箱拿取并校验，`mc_craft` 自动找最近工作台合成。名称与入参实现时细化 |
| **编排脚本可调用已有工具** | 预设的沙箱脚本/声明式流程可以把基础与进阶工具（以及其他公开函数）当作函数调用，用来编排复杂流程；不能直接访问内部模块或宿主环境 |
| **不保留旧工具** | 不设 `legacy` 兼容工具集、不保留旧 47 个业务 `mc_*` 工具名/别名、不保留 `mc_assist`；新工具面只由「通用原语 + 领域入口」组成。连接、状态、聊天、停止等基础能力按新原语设计保留（属基础设施原语，不算旧业务工具兼容） |
| 领域入口粒度 | 每个领域暴露一个入口（`mc_fishing`、`mc_building`、`mc_combat`、`mc_mining`、`mc_farming`、`mc_cooking`、`mc_trading` 等，约 8–12 个），不采用单一 `mc_skill` |
| 预设实现形态 | 声明式流程 + 沙箱脚本双形态：固定套路用声明式，AI 自定义高可编程预设用受限沙箱脚本；运行/保存前可 validate/dry-run |
| 自定义预设持久化 | AI/主人自定义预设（如 `mc_fishing_1`）持久化到 PostgreSQL，按作用域/用户区分，带版本历史、启用/禁用、删除、导出/导入；内置预设跟仓库走 |
| **基础工具首批清单** | `mc_status`、`mc_connect`、`mc_disconnect`、`mc_chat`、`mc_wait`、`mc_stop`、`mc_look`、`mc_move`、`mc_use`、`mc_attack`、`mc_dig`、`mc_click`、`mc_screen`、`mc_observe`、`mc_inventory`（约 15 个；其它目的由进阶工具/领域入口承担） |
| **进阶工具首批清单** | `mc_search`、`mc_get`、`mc_craft`、`mc_smelt`、`mc_goto`、`mc_follow`；建筑、采矿、仓储等不单列进阶工具，归领域入口或预设 |
| **自定义预设生效方式** | 校验通过即生效（`validate` / dry-run 可先跑）；沙箱受限 API、超时/步数/取消限制；主人可禁用/删除 |
| **DSH 插件重写** | 按新架构重写 DSH 插件（含页面、Chat/Worker 接入）：不再保留 `mc_companion` 等旧工具；陪伴控制、上下文注入与页面统一走新的 HTTP/SSE + `ContextPacket` + 新工具面 |

## 3. 基础工具：通用原语（候选清单，尚未定稿）

尽量接近「鼠标左键/右键、移动、瞄准、按键」级别，不写具体游戏内容或模组特判：

- **感知/反馈**：自身状态、世界观测/感知查询（`mc_perceive` 等）、GUI `screen`、背包/容器读取、地图/截图；
- **移动**：`mc_look`（瞄准/转向）、`mc_move`（前后左右/跳/潜行/冲刺/等待）；
- **手部动作**：`mc_use`（右键语义：使用物品/方块/实体、放置、进食等）、`mc_attack`（左键实体）、`mc_dig`（左键持续挖方块/破坏）、`mc_click`（GUI 槽位/界面点击）、`mc_press_key` / `mc_set_text`（输入与界面）；
- **交流**：聊天/命令；
- 每个动作支持目标（实体/方块/坐标/屏幕元素）、按住时长/次数等通用参数；不包含「钓鱼/开门/交易」等业务语义。

跨后端差异通过 `capabilities` 显式声明：协议端与真实客户端（HeadlessMC）能做的不同，尤其模组自定义 GUI；
不支持时返回结构化能力错误，不假装支持。

## 3.1 进阶工具：金手指型语义捷径（候选，尚未定稿）

进阶工具面向「说清目的就自动完成一套确定性动作」，自动组合 `perception`、`inventory`、`navigation`、`acquisition` 等模块，不需要预设脚本，也不需要 AI 自己拼底层步骤：

- **`mc_search`（示例）**：参数如 `item: "iron_ingot"`、可选数量/范围/是否包含历史索引；先查环境感知系统的**持久容器索引**（所有建立过索引的箱子/熔炉/容器），再对附近已加载的箱子/熔炉实时扫描，合并后输出结果列表：每项带**唯一编号**、物品、数量、容器类型与坐标/维度、距离、来源与新鲜度（实时扫描 / 索引记录 / 较早观测待核验）、`get` 所需信息。未加载或较早核验的记录不丢弃、不因时间从缓存中隐藏，仅按观测时间标注新鲜度并在动作到达后复核，不伪造实时性。
- **`mc_get`（示例）**：按 `mc_search` 返回的唯一编号取物（也支持直接按物品名/数量作为便捷参数）；自动寻路到容器、打开、取出目标数量、必要时关闭容器并回读背包校验。若目标已移动/数量不足，返回结构化失败并提示重新搜索，不静默拿错。旧「`mc_container` 存取 + 寻路 + 背包确认」被收敛到这个语义动作。
- **`mc_craft`（示例）**：给定目标物品/数量，自动结合背包、附近/已索引工作站与配方规划，走到最近可用工作台并完成合成与成品校验；材料不足时返回缺口与下一步建议（例如需要先 `mc_get`/`mc_search`）。与现有合成规划能力等价，但作为新工具面下的内置进阶能力。
- 其他候选进阶工具（待讨论）：`mc_smelt`、`mc_build`、`mc_mine`、`mc_goto`、`mc_store` 等——它们是「自动完成一类语义目标」的确定性能力；是否把某些并入领域入口或降级成编排预设，需逐项定清。
- 进阶工具与编排工具的区别：**进阶工具是系统内置、跨场景的通用语义动作**（搜、取、合、造…），**编排工具是某个内容领域的具体玩法/流程**（`mc_fishing` 的默认流程与各种自定义变体），前者是后者的工具箱之一。

## 3.2 移动工具体系（已确认：`mc_move` + `mc_goto` / `mc_follow`）

移动容易混，是因为「瞬时操作」「到达目标」「持续跟随」是三种不同语义，不能用一个 `move` 同时表达。方案是基础一个、进阶两个、编排不新增移动入口：

| 类别 | 工具 | 回答的问题 | 语义 |
| --- | --- | --- | --- |
| 基础 | `mc_move` | 「现在往这个方向走一下/跳一下」 | 开环的局部身体控制：前后左右、跳跃、潜行、冲刺，按相对时长或步数执行；不寻路、不保证到达、不自动绕障碍。供精细站位和预设脚本使用。 `mc_look`（瞄准）同样属于基础，与 `mc_move` 正交。 |
| 基础/生命周期 | `mc_stop` | 「停下」 | 取消正在执行的移动/导航任务；可以带 `taskId` 只停某一个。 |
| 进阶 | `mc_goto` | 「到那个地方/那个东西那里去」 | 一次性到达目标：自动规划路径、处理门/障碍/已有安全规则、到达后校验距离与位置并返回结果。目标支持坐标、方块、实体/玩家、感知热点 `placeId`、路点。 |
| 进阶 | `mc_follow` | 「跟着那个会动的东西」 | 持续跟随玩家/实体并保持距离；目标丢失、超时、到达停止条件或被 `mc_stop` 时结束并汇报原因。 |

**`mc_goto` 目标模型（草案）**：

```ts
target:
  | { kind: "position"; x: number; y: number; z: number }
  | { kind: "block"; block: string; radius?: number }
  | { kind: "entity"; player?: string; entityId?: number; type?: string }
  | { kind: "place"; placeId?: string; placeType?: string; label?: string }
  | { kind: "waypoint"; name: string };
```

公共选项保持克制：`range`（到达容差）、`timeoutMs`、`dimension`（省略=当前维度）、少量安全选项（默认不挖不改建筑；显式允许时才可破/放方块用于到达）。不暴露一堆寻路调参给模型，内部使用导航模块默认策略。

**语义边界**

- `mc_move` 是「动作」：执行一段短输入并返回位移/状态；不承诺到达，不应拿来当长距离导航。
- `mc_goto` 是「到达」：只负责移动到指定目标并验证到达，不负责找物品、开箱子、合成；这些属于 `mc_search` / `mc_get` / `mc_craft`（它们内部调用导航服务，而不是反过来让模型手动串）。
- `mc_follow` 是「持续关系」：保持跟随直到停止条件；不要用定时循环 `mc_goto` 模拟。
- 目标来自感知热点/缓存时，允许目标是 `stale` 的：前往缓存位置后在现场校验；若目标已消失/变化，返回结构化失败（如 `TARGET_STALE` / `TARGET_NOT_FOUND`）并附最新感知信息，不假装到达。
- 维度不匹配不会偷偷跨维度寻路；跨维度旅行属于更高层的预设/编排能力（未来可加 `mc_travel` 或领域入口），不在 `mc_goto` 里硬塞传送逻辑。
- `mc_goto` 可被 `reflex` 的高优先级事件抢占（返回 `INTERRUPTED`/reason）；`mc_stop` 可取消；`mc_follow` 同理。
- 长距离/未加载区块目标：由感知缓存提供最后已知位置，导航按需逐段加载区块（渐进式接近）；找不到安全路线或目标区块无法到达时明确失败，不盲挖竖井。
- 旧工具 `mc_path` / `mc_nav_config` / `mc_nav_action` / `mc_waypoint` / `mc_goto` 的旧版动作集不保留为新工具面；路点属于感知/记忆资源，由 `mc_goto({ target: { kind: "waypoint" } })` 使用，探索/挖矿/建造等由各自进阶/领域/预设工具负责移动。

## 4. 编排工具：领域入口与预设

### 4.1 领域入口

- 每个领域一个稳定工具名：`mc_fishing`、`mc_building`、`mc_combat`、`mc_mining`、`mc_farming`、`mc_cooking`、`mc_trading` 等（具体最终清单待讨论）；
- 无参数调用返回 skill 文档（教程）——模型先读手册再调用真正预设；
- 预设不注册为 MCP 工具，只作为该领域下的资源 ID。

### 4.2 预设 manifest（草案）

- `id` / `name`（如 `mc_fishing_default`、`mc_fishing_1`）、`category`（如 `fishing`）、`version`、`description`；
- `paramsSchema`（参数类型、默认值、范围）、`config`（该类别全部配置项及默认值）；
- `implementation`：声明式流程或沙箱脚本（双形态均已确认支持）；
- `requirements`：依赖的后端/适配器 mod 能力、物品/方块/环境前置条件（如鱼竿、水域、模组）；
- `owner/source`：`builtin` / `owner` / `ai`，以及创建时间、修改时间、启用状态；
- 可附带示例、步骤说明、输出/失败语义、成功判定与回退策略。

### 4.3 实现形态（已确认双形态）

- **声明式流程**：步骤 + 参数 + 条件/重试，易校验、可 dry-run、安全性好；
- **沙箱脚本**：给 AI 写 `mc_fishing_1` 等用，类似现有 `mc_script` 但只暴露受控 `mc.*` API（原语 + 领域能力），不能访问文件/网络/内部模块；有超时、取消、步数/调用预算与 schema 校验，保存或运行前可 `validate`/dry-run；
- 两者都支持：预设 manifest 声明实现形态；AI 可先用声明式，复杂场景写沙箱脚本。
- 预设脚本可把基础工具、进阶工具及公开的辅助函数当作函数调用（例如脚本里调用 `mc_use`、`mc_search`、`mc_get`），形成更高层流程；可调用的函数清单与版本包含在 `mc_fishing({})` 返回的 skill 文档里。

### 4.4 持久化

- **内置预设**：随仓库源码走，版本化、可 review、可测试；不存数据库；
- **AI/主人自定义预设**：持久化到 PostgreSQL，按作用域/用户区分，带版本历史、启用/禁用、删除、导出/导入；
- skill 文档由预设 manifest 与领域元数据生成，避免与实现漂移；文档可缓存但要带版本。

## 5. 工具运行时（与总体架构一致）

- 工具契约集中声明在 `src/tools/definitions/`（Zod 入参、描述、annotations、requirements、toolsets、并发/抢占语义）；实现与领域模块处理器显式绑定，取消 `McAgent` 分发 if 链；
- 统一中间件管道：校验 → 调用者/工具集策略 → `ActionContext` → 后端/适配器能力预检 → 并发/忙锁/抢占 → 安全策略（低血量/保护区等）→ 处理器 → 结果包装（含图片内容块与结果大小限制）→ 遥测/学习；
- 只读查询（感知、地图、记忆检索）不占忙锁；写动作按 `read` / `mutate` / `exclusive` 与任务运行时、`reflex` 优先级协作；
- `mc_map` 等图片工具需要 MCP 多内容块（`image/png` + 文本图例/热点索引/坐标变换），区别于普通 JSON 工具结果；
- `toolsets` 从定义元数据生成，不再手工维护清单；`mc_assist` 属于旧高层入口，不保留，由「通用原语 + 领域入口 + 返回的 skill 文档」替代。

## 6. 决策落点与剩余问题

1. **基础/进阶精确契约**：已落在 `src/tools/definitions/base.ts`、`advanced.ts` 并以 [tools.md](tools.md) 为文档；`mc_search` 结果 id、`mc_get` 取物执行与 `mc_craft`/`mc_smelt` 已由 acquisition runtime adapter 接 raw backend，真实游戏联调与可选端口补齐仍在后续。
2. **领域入口清单**：机制与自定义类别注入已实现，但仓库内置仅 `fishing`；`mc_building`/`mc_mining`/`mc_farming` 等尚未作为内置类别落地（需要时按同一 manifest 机制新增，无需加 `if` 分支）。
3. **预设 manifest/语法/限制**：最终 schema 在 `src/modules/automation/preset-types.ts`，声明式 `when/repeat/delayMs/onError`、模板引用、组步骤与沙箱白名单/超时/步数上限已实现并有单测；自定义预设版本/启用/导入导出已实现。
4. **工具 profile 与 DSH 预载**：现有实现按声明 audience 生成 chat/worker/plugin/admin profile；Worker 不调用 `mc_chat`/`mc_connect`/`mc_disconnect`；DSH Worker 预载 18 个静态工具并按需加载领域入口。是否进一步按任务裁剪 profile 留待真实联调数据决定。
5. **地图/WebUI**：`/api/map/*` 与 `src/web/` 已实现；`atlas_cells` terrain 投影已接入 `MapService`；SSE 自动更新与真实地图联调待做。
6. **兼容边界**：MCP 工具面已确定不保留旧业务工具；新 HTTP/层 API 与旧 `/api/companion/*` 不同，插件与服务端同仓切换；旧 `MC_AGENT_TOOLSETS`、`mcp:stdio`、`cli`、`doctor` 属 legacy 脚本/约定，待迁移或移除。
