# 工具层设计：通用原语、领域入口与可编程预设

[返回首页](../README.md) · [工具契约](tools.md) · [架构状态](architecture-redesign.md) · [感知与地图](perception-context-atlas-design.md)

> 当前工具面：**21 个静态工具**（基础 15 + 进阶 6）+ 动态领域入口 `mc_<category>` + 双形态预设。实际声明式契约以 `src/tools/definitions/` 与 [tools.md](tools.md) 为准。

## 1. 设计目标

收窄暴露给模型的工具面，按职责分成**基础 / 进阶 / 编排**三类，把领域复杂度放进可编程、可复用的预设库：

```text
基础工具：通用原语（少而稳、跨原版/模组/后端，接近鼠标左右键与移动）
进阶工具：确定性语义捷径（自动串联感知/寻路/开箱/合成，如 mc_search / mc_get / mc_craft）
编排工具：领域入口（mc_fishing 等）+ 预设资源（mc_fishing_default、mc_fishing_1，预设不是独立 MCP 工具）
```

## 2. 核心设计决策

| 决策 | 内容 |
| --- | --- |
| 命名 | 工具与预设名统一英文：领域入口如 `mc_fishing`、`mc_building`、`mc_combat`、`mc_mining`；预设 ID 如 `mc_fishing_default`、`mc_fishing_1` |
| 领域入口调用 | `mc_fishing({})` 返回该领域的 skill 手册（默认流程、自定义方法、配置清单、可用预设）；不把每个预设注册成独立工具 |
| 预设执行与管理 | 支持 `skill` / `execute` / `save` / `list` / `get` / `validate` / `delete` / `enable` / `disable` / `export` / `import`；`chat` 与 `plugin` 只读 |
| 预设归属 | manifest 包含名称、类别、版本、描述、参数 schema、默认配置、实现体、依赖能力与来源（`builtin` / `owner` / `ai`） |
| **内置预设** | 随仓库源码版本化（`src/modules/automation/builtin-presets.ts`），只读、不写数据库 |
| **自定义预设** | 持久化到 PostgreSQL（按会话作用域隔离），支持版本递增、启用/禁用、导出/导入；校验通过即生效 |
| **双形态实现** | 同时支持声明式步骤（`declarative`）与受限 JavaScript 沙箱脚本（`sandbox`） |
| **工具 profile** | 由 `src/tools/definitions/profiles.ts` 根据声明的 `audiences` 自动导出 `chat` / `worker` / `plugin` / `admin` 四类视图，不手写白名单 |

## 3. 工具分层

### 3.1 基础原语（15）

`mc_status`、`mc_connect`、`mc_disconnect`、`mc_chat`、`mc_wait`、`mc_stop`、`mc_look`、`mc_move`、`mc_use`、`mc_attack`、`mc_dig`、`mc_click`、`mc_screen`、`mc_observe`、`mc_inventory`。

- 地图读图、热点下钻与图例能力并入只读工具 `mc_observe`（`state` / `scene` / `features` / `blocks` / `hotspots` / `inspect` / `legend` / `map_image`）。
- 跨后端差异通过 `capabilities` 显式声明；不支持时返回结构化能力错误，不静默成功。

### 3.2 进阶工具（6）

`mc_search`、`mc_get`、`mc_craft`、`mc_smelt`、`mc_goto`、`mc_follow`。

- **`mc_search`**：先查持久容器索引，再合并附近已加载容器的实时扫描结果，返回带编号、数量、坐标、来源与新鲜度的列表；未加载或较早记录不丢弃，仅标注新鲜度。
- **`mc_get`**：按 `mc_search` 返回的编号或物品名前往容器取出并回读背包校验；目标移动/不足/受保护时返回结构化失败。
- **`mc_craft` / `mc_smelt`**：结合背包、工作站与配方规划/执行合成与烧炼；缺料时返回结构化缺口。
- **`mc_goto` / `mc_follow`**：与基础原语 `mc_move` 正交，区分“瞬时动作 / 一次性到达 / 持续跟随”。

```ts
// mc_goto.target 形状
type GotoTarget =
  | { kind: "position"; x: number; y: number; z: number }
  | { kind: "block"; block: string; radius?: number }
  | { kind: "entity"; player?: string; entityId?: number; type?: string }
  | { kind: "place"; placeId?: string; placeType?: string; label?: string }
  | { kind: "waypoint"; name: string };
```

- `mc_move` 负责短时局部控制，不寻路、不保证到达。
- `mc_goto` 负责一次性到达并校验，默认不破/不放方块，不跨维度寻路，可被 `reflex` 抢占或被 `mc_stop` 取消。
- `mc_follow` 负责持续跟随移动目标，直到停止条件、超时、丢失或 `mc_stop`。

## 4. 编排工具：领域入口与预设

- 机制由 `PresetRegistry` 动态生成 `mc_<category>`；当前内置类别为 `fishing`（入口 `mc_fishing`，内置预设 `mc_fishing_default`、`mc_fishing_patience`），其他类别按同一 manifest 机制扩展。
- **声明式实现**：`{ kind: "declarative", steps: [...] }`，支持 `when` / `repeat` / `delayMs` / `onError` 与 `$params` / `$config` / `$prev` / `$steps.<id>` 模板引用。
- **沙箱脚本实现**：`{ kind: "sandbox", language: "javascript", apiVersion: 1, source: "..." }`，仅开放白名单 `mc.*` API 与 `mc.log`，受超时、步数与取消信号限制。
- 自定义预设经 `save` / `import` 完整校验通过后立即生效并写入 PostgreSQL。

## 5. 工具运行时

- 工具契约集中声明在 `src/tools/definitions/`（Zod 入参、描述、`annotations`、`requirements`、`audiences`、并发/抢占策略），由 `bindToolRuntime` 显式绑定实现。
- 统一管道：校验 → 调用者/profile 策略 → `ActionContext` → 能力预检 → 并发/互斥/抢占 → 安全策略 → 处理器 → 结果包装（含 `image/png` 多内容块）→ 遥测/学习。
- 只读查询不占忙锁；写动作与任务运行时、`reflex` 优先级协作。

## 6. 当前落地状态

- 基础 15 + 进阶 6 静态工具、`mc_fishing` 领域入口、双形态预设与 audience profiles 已落地。
- `src/runtime/backends/acquisition-runtime-adapter.ts` 已在有 raw backend 时默认装配 `mc_search` live scanner、`mc_get` 执行器、`mc_craft` 与 `mc_smelt`；可选 `InventoryService`、同步 `MemoryPort`、工作站放置、`collectDrops` 与真实游戏联调仍在完善中。
- DSH 插件已接入 `mc_layers` / `mc_worker_report` / `mc_worker_ack` 与 `/api/layers/*`，Worker 预载 18 个静态工具并动态发现领域入口。
