# 工具层重设计草案：通用原语、领域入口与可编程预设

> 状态：工具层核心决策已确认（2026-12-24），待确定具体原语/领域清单与预设 schema。
> 总体架构见 [architecture-redesign.md](architecture-redesign.md)；感知/上下文/地图见
> [perception-context-atlas-design.md](perception-context-atlas-design.md)。

## 1. 目标

收窄暴露给模型的工具面，把复杂度放进可编程、可复用的预设库：

```text
第一层：通用原语（少而稳、跨原版/模组/后端）
第二层：领域入口（每个领域只暴露一个工具，如 mc_fishing）
第三层：预设资源（如 mc_fishing_default、mc_fishing_1，不是独立 MCP 工具）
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
| **不保留旧工具** | 不设 `legacy` 兼容工具集、不保留旧 47 个业务 `mc_*` 工具名/别名、不保留 `mc_assist`；新工具面只由「通用原语 + 领域入口」组成。连接、状态、聊天、停止等基础能力按新原语设计保留（属基础设施原语，不算旧业务工具兼容） |
| 领域入口粒度 | 每个领域暴露一个入口（`mc_fishing`、`mc_building`、`mc_combat`、`mc_mining`、`mc_farming`、`mc_cooking`、`mc_trading` 等，约 8–12 个），不采用单一 `mc_skill` |
| 预设实现形态 | 声明式流程 + 沙箱脚本双形态：固定套路用声明式，AI 自定义高可编程预设用受限沙箱脚本；运行/保存前可 validate/dry-run |
| 自定义预设持久化 | AI/主人自定义预设（如 `mc_fishing_1`）持久化到 PostgreSQL，按作用域/用户区分，带版本历史、启用/禁用、删除、导出/导入；内置预设跟仓库走 |

## 3. 通用原语（候选清单，尚未定稿）

尽量接近「鼠标左键/右键、移动、瞄准、按键」级别，不写具体游戏内容或模组特判：

- **感知/反馈**：自身状态、世界观测/感知查询（`mc_perceive` 等）、GUI `screen`、背包/容器读取、地图/截图；
- **移动**：`mc_look`（瞄准/转向）、`mc_move`（前后左右/跳/潜行/冲刺/等待）；
- **手部动作**：`mc_use`（右键语义：使用物品/方块/实体、放置、进食等）、`mc_attack`（左键实体）、`mc_dig`（左键持续挖方块/破坏）、`mc_click`（GUI 槽位/界面点击）、`mc_press_key` / `mc_set_text`（输入与界面）；
- **交流**：聊天/命令；
- 每个动作支持目标（实体/方块/坐标/屏幕元素）、按住时长/次数等通用参数；不包含「钓鱼/开门/交易」等业务语义。

跨后端差异通过 `capabilities` 显式声明：协议端与真实客户端（HeadlessMC）能做的不同，尤其模组自定义 GUI；
不支持时返回结构化能力错误，不假装支持。

## 4. 领域入口与预设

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

## 6. 待讨论问题

1. 通用原语的具体清单、命名与参数契约（候选见第 3 节，尚未定稿）。
2. 领域入口的最终清单与边界（如 `mc_navigation`、`mc_storage`、`mc_survival` 是否单列；`mc_trading` 等）。
3. 预设 manifest 的最终 schema、沙箱脚本 API/资源限制、版本与迁移规则。
4. 新工具集如何划分（默认/按 DSH 角色/只读等）；由于旧工具不保留，DSH 插件的 Worker 白名单、工具预载、persona 引导与网页控制台需同步切换到新工具面。
5. 连接、会话管理、停止、事件订阅等基础原语是否沿用旧名（如 `mc_status`/`mc_connect`/`mc_stop`/`mc_chat`）仍建议沿用为基础设施工具，但业务工具（`mc_craft`/`mc_mine`/`mc_build`/`mc_obtain`/`mc_companion` 等）不再保留旧名。
