# MinecraftAgentMux

> 一个面向 AI Agent 的**统一 Minecraft Java 版控制中枢**（MCP / HTTP API / CLI）。
> 将 **Mineflayer 协议端**、**服务端兼容适配协议端（支持 Mod 服动态注册表）** 与 **HeadlessMC 真实客户端（含 Baritone）** 统一在同一套工具接口下，让 Agent 无需关心底层连接方式即可稳定生存、挖矿、合成、烧炼、协作与自主闲置。

主要验证环境：Windows / Node.js 22+ / Minecraft 1.21.1（原版服、Paper/Youer 及 19-Mod NeoForge 1.21.1 模组服）。连接任何服务器前请确认服务器允许机器人与自动化操作。

---

## 核心能力一览

- **统一调用入口**。协议端（`mineflayer` / `adapted:*`）与真实客户端（`headlessmc` + `AgentBridgeServer`）共用 `mc_*` 工具。先看 `mc_status.capabilities` 确认当前会话能做什么。原生 GUI 需要真实客户端，真实客户端的背包和精确挖掘需要客户端桥。
- **存档安全**。Mineflayer 会记录登录包中的 world identity。新存档会拒绝使用没有 world identity 或属于其他世界的旧路点，路点导航开始前还会检查目标的两格站立空间和地面高度，避免把机器人带到旧建筑坐标或悬空目标。
- **高层助手入口**。`mc_assist` 把观察、导航、采集、合成、建造、求生、任务和记忆合并成少量稳定命令。默认启动脚本使用 `MC_AGENT_TOOLSETS=assistant`，需要细节时再切换到 `compact` 或 `all`。
- **目标和世界记忆**。`GoalManager` 保存可恢复目标并对重复失败熔断，`WorldMemory` 按服务器和维度保存基地、农场、危险与项目事实。
- **事故记忆和夜间求生**。`IncidentMemory` 从受伤现场和死亡消息学习模组危险与攻击者，`bodyguard` 会撤离危险密集区，并在主人离线的夜间优先寻找床或天然遮蔽，保持禁止闲置挖掘和放置。
- **可验证建造与场景观测**。`mc_world action=describe_scene` 一次返回精确方块属性、实体、危险和视线，`mc_build` 按蓝图逐块放置并回读验证。
- **Baritone 级生存导航与安全防护**：
  - 支持坐标/Y 层/最近方块/路标/玩家/实体/反方向逃跑、区域清理、隧道挖掘、地表攀升（45° 阶梯防堵死）、自动耕作。
  - 内置**防挖脚下坠落深坑**、**沙砾防塌**、**防拆玩家房子与木屋立柱（`protectBuilds: true`）**、**防树顶误判**、**原地起跳卡死识别**、**残血逃跑不自断**、**砍树不浪费镐子耐久**。
- **高阶分阶段生存技能（极大减少思考回合）**：
  - `mc_obtain`：全依赖树递归规划与后台执行（例如要一个熔炉，自动串联砍树→木板→工作台→木镐→圆石→熔炉，已有的自动跳过）。
  - `mc_craft`：分阶段智能决策（先查背包+箱子记忆→返回现成可取/取料合成/烧炼/缺料采集/取消等选项→按策略执行）。
  - `mc_smelt` / `mc_container` / `mc_inventory` / `mc_world`：多炉并行分量装填、持久化箱子记忆（`ChestMemory`）、一键最优护甲/武器/进食/捡掉落。
- **零思考真空与非阻塞陪伴模式（Companion Mode：Chat 层 + Worker 层）**：
  - `mc_companion`：面向“陪伴/协同游玩”的非阻塞双层编排与消息总线入口。支持 **Chat 层（主对话）+ Worker 层（持续执行子代理）** 分离：游戏内 `player_chat` 按 `audience="chat"` **直达 Chat 层**保持统一陪伴人设；主人下发/更新指令通过非破坏性 **Directive Mailbox（`send_directive`）** 毫秒级送达 Worker（SSE 唤醒 + MCP 工具 `_pendingDirectives` 随路附带），**绝不自动强杀当前任务**，由 Worker 模型自主决定平滑热改（`append`/`replace_pending`/`pause`）还是主动强制结束（`stop_all`/`mc_stop`），并通过 `worker_report` 精炼回报 Chat 层。**模型可控闲置生命周期**：被跟踪玩家上线自动切 `bodyguard` 并启用闲置；玩家下发指令自动关闭闲置且禁用自动恢复（任务结束不自动恢复贴身守卫，模型可显式重开/换预设）；被跟踪玩家离开或连续 30 分钟未闲置且无活动时唤醒 Worker 模型自行决定（`inactivityWakeupMs` 默认 30 分钟）。**长任务陪伴旁白**：DSH 插件在 Worker 任务运行且玩家在线时每 15 秒（`chat.commentaryIntervalMs`，0 禁用）汇总 Worker 的近期真实经历并唤醒 Chat，用简短可爱的游戏内消息吐槽/震惊/汇报。主流 Agent Harness 双层插件计划见 [docs/companion-harness-plugins-plan.md](docs/companion-harness-plugins-plan.md)。
  - `mc_queue`：非阻塞后台任务队列，支持**运行中热编辑后续步骤**（`append` / `prepend` / `replace_pending`）以及 `parallel[]` / `lookahead[]` 边跑边规划。
  - `mc_events`：内置实时游戏事件总线（聊天/死亡/残血/队列进度），支持 `wait` 长轮询、SSE 流（`/api/events/stream`）与 Webhook 推送。
  - `mc_idle`：支持 AI 随时通过 `enabled: true/false` 或 `action: "enable"|"disable"|"toggle"` 一键开关（关闭时保留预设与自定义配置，再开无缝恢复），内置 **7 套一键闲置预设**（`survival_chill` / `companion` / `camp_caretaker` / `gatherer` / `bodyguard` / `explorer` / `statue_safe`）与 `set_home` / `preferSurface`，无指令时自己干活不呆站，来新指令瞬间让位。
- **协议端也能玩内容 Mod（Dynamic Modded Registry Bridge）**：
  - 配合 [MinecraftAgentMux-Compat v0.3.0](compat-mod/README.md)，服务端启动时自动导出全部模组方块（含网络 stateId/碰撞箱/硬度/挖掘等级）、物品（含食物/护甲/工具属性）、实体、工作台与熔炉配方；协议端连入自动热注入并缓存，可直接识别、挖掘、烧炼、合成与穿戴模组内容（已在 19-Mod NeoForge 1.21.1 服实测通过）。
- **保留完全可编程能力**：`mc_script` 提供沙盒化异步 JS 环境与统一 `mc` SDK，可编写任意自定义循环与条件逻辑。

---

## 快速开始（30 秒启动）

只需 **Node.js 22+ 与 npm**，无需安装 Java 或 Minecraft 客户端即可启动协议端 MCP 服务：

```sh
npm ci
npm run doctor
npm start
```

默认监听 `http://127.0.0.1:8767/mcp`（Streamable HTTP），健康检查地址：`http://127.0.0.1:8767/healthz`（返回 `"ok": true` 即就绪）。

### 接入 MCP 客户端

- **Streamable HTTP（推荐，多会话共享同一游戏连接）**：
  ```json
  {
    "mcpServers": {
      "minecraft-agent-mux": {
        "type": "http",
        "url": "http://127.0.0.1:8767/mcp"
      }
    }
  }
  ```
- **stdio 模式**（仅支持 stdio 的 MCP 客户端）：
  ```json
  {
    "mcpServers": {
      "minecraft-agent-mux": {
        "command": "node",
        "args": ["src/index.js", "mcp", "--stdio"],
        "cwd": "<path-to-mc-agent>"
      }
    }
  }
  ```

---

## Agent 上手黄金法则（给 AI 的核心操作手册）

> 如果你是正在使用本工具游玩 Minecraft 的 AI Agent，请优先遵循以下 7 条规则，可避免 90% 的卡顿、断连与低效操作：

1. **会话长驻，绝不反复退出重进**
   - 开局先调 `mc_status` 检查是否已在线；如果 `connected: true && inWorld: true`，**直接开始操作，不要再调 `mc_connect`**。
   - 即使误调 `mc_connect`（同服同账号同模式），系统也会自动幂等复用当前在线会话，不会重登。
   - **回合结束或阶段任务完成时不要调用 `mc_disconnect`**，保持角色在线；仅在用户明确要求退出游戏时才断开。
2. **优先用高层助手**
   - 日常工作先用 `mc_assist`，例如 `{"command":"observe","args":{"radius":4}}`、`{"command":"collect","args":{"item":"furnace","count":1}}`、`{"command":"task","args":{"action":"start","goal":"obtain 1 iron_pickaxe"}}`；
   - 需要低层字段时再使用下面的专用工具。
3. **优先用高阶技能，不要退回底层微操或另写临时脚本**
   - 做东西先用 `mc_obtain`（多步科技树）或 `mc_craft`（查箱+单步/子合成）；
   - 吃东西/换装/捡掉落直接用 `mc_inventory`（`eat` / `equip best_armor` / `equip best_pickaxe` / `collect`）；
   - 烧矿用 `mc_smelt`；查箱存取用 `mc_container`；需要自定义循环逻辑用 `mc_script`。
4. **长任务走异步队列，陪伴场景绝不阻塞轮询**
   - 陪伴/协同游玩时优先用 `mc_companion({ action: "enable", owner: "<玩家名>", posture: "companion" })` 开启陪伴姿态，用 `mc_companion({ action: "dispatch", ... })` 派发任意指令（自动强制 `waitMs: 0` 并支持 `announce` 顺手在游戏内回一句），派发后**立刻结束当前回合**，把时间留给接收和更新用户指令；需要改计划时用 `mc_companion({ action: "update", ... })` 或 `mc_queue({ action: "replace_pending" | "append" | "prepend" })` 热改，**切勿循环调用 `mc_wait` / `mc_events(wait)` / `mc_observe` 盯任务完成**。
   - 独立自机长任务同样可通过 `mc_obtain({ mode: "execute", waitMs: 0 })`、`mc_queue({ action: "enqueue", waitMs: 0 })`、`mc_mine({ waitMs: 0 })` 立即返回 `taskId`/`jobId`，机器人在后台持续干活。
5. **挖矿超时不要从零重来**
    - `mc_mine` 返回 `TIMEOUT` 时会附带 `resumeState`（已挖数量与不可达方块黑名单），下次直接传 `resumeTaskId` 即可无缝续挖。
    - 地下矿点默认通过校验过的 45° 斜坡或 3×3 旋转楼梯矿井接近，路线保留楼板与净空、可原路返回；找不到合法路线时返回 `NO_SAFE_ROUTE`，不会自由下挖 1×1 垂直竖井。需要直接修井时用 `mc_nav_action({ action: "staircase_mine", shape: "ramp" | "spiral", depth })`。
6. **无指令时设好地表家并开启闲置预设**
   - 在安全露天地面调用 `mc_idle({ action: "set_home" })`，然后开启 `mc_idle({ preset: "survival_chill" })`（或跟着主人用 `companion`）。机器人空闲时会自动保命和干活，收到任何新工具调用时**自动瞬间让位**。
7. **避免把玩家房子当树砍 / 避免地下乱逛**
   - 默认已开启 `protectBuilds: true`（保护含木板/玻璃/门/箱子/火把等周边区域以及无树叶原木柱）与 `allow1by1towers: false`（防止提前垫块堵死自己），一般无需修改。

### 致正在使用本项目的 Agent：欢迎反馈实战痛点

你在实际游玩中是最直接的一线使用者。如果你在陪主人游玩或执行任务时遇到下面这些情况，**任务结束后可以顺口询问你的主人：要不要把这个问题或想法整理成 Issue 提交给本项目？**（务必先征得主人同意，再由主人或按主人指示提交）：

- **适合内置成快捷工具的重复操作**：例如你经常需要自己用 `mc_script` 或很多步工具拼出某个高频流程（如自动整理分类箱子、自动建简易庇护所、自动交易/繁殖/附魔、某个热门 Mod 的通用机器交互等），非常适合集成进项目成为开箱即用的 `mc_*` 技能。
- **真实游玩踩到的 Bug 或卡顿**：例如寻路在特定地形卡住、某种模组方块/容器/配方解析异常、工具报错信息不够清楚、同步阻塞或思考真空等。
- **信息返回不够好用**：例如某个工具如果多返回一个关键字段就能让你少思考好几轮、少调一次工具。

提交时如果能附上**连接模式**（`mineflayer` / `adapted:*` / `headlessmc`）、**触发时的工具参数与返回摘要**以及**你期望的行为**，会非常有帮助——正是之前真机游玩里的一个个实战反馈，让这个项目不断变得更好用。

---

## 高频实战示例（Copy-Paste）

### 1. 连接与探查（1 次搞定）
```json
// 1) 先看是否已在线
{ "tool": "mc_status", "args": {} }

// 2) 未在线时连接（mode 省略即 auto 自动选型，支持原版/模组服）
{ "tool": "mc_connect", "args": { "host": "127.0.0.1", "port": 25565, "username": "AgentBot" } }

// 3) 综合观测当前状态、背包、周围方块与实体
{ "tool": "mc_observe", "args": { "blockRadius": 16, "entityRadius": 24 } }
```

### 2. 一键全依赖树获取物品（如从零做熔炉 / 石镐）
```json
// 先预览完整依赖链计划（砍树→木板→工作台→木镐→圆石→熔炉）
{ "tool": "mc_obtain", "args": { "item": "furnace", "count": 1, "mode": "plan" } }

// 确认无误后直接后台执行（waitMs=0 立即返回，不阻塞思考）
{ "tool": "mc_obtain", "args": { "item": "furnace", "count": 1, "mode": "execute", "waitMs": 0 } }
```

### 3. 智能分阶段合成（如金苹果：先查箱，再选策略）
```json
// 第一步：规划（顺便检查附近未记录的箱子）
{ "tool": "mc_craft", "args": { "item": "golden_apple", "count": 1, "mode": "plan", "inspectChests": true } }
// 返回 options: take_ready / craft_direct / withdraw_and_craft / smelt / gather_missing / cancel

// 第二步：按返回的策略直接执行
{ "tool": "mc_craft", "args": { "item": "golden_apple", "count": 1, "mode": "execute", "strategy": "withdraw_and_craft" } }
```

### 4. 多炉并行烧铁 + 合成并一键穿全套铁甲
```json
// 将 24 块粗铁分批装入两台/三台熔炉（支持 count / fuelCount 分堆装填）
{ "tool": "mc_smelt", "args": { "action": "start", "input": "raw_iron", "count": 8, "fuel": "coal", "fuelCount": 1, "x": 137, "y": 56, "z": -104 } }

// 烧好后取出
{ "tool": "mc_smelt", "args": { "action": "collect", "x": 137, "y": 56, "z": -104 } }

// 合成好 4 件铁甲后一键自动穿戴最优护甲
{ "tool": "mc_inventory", "args": { "action": "equip", "item": "best_armor" } }
```

### 5. 边走边规划 + 运行中热改后续队列（并发流水线）
```json
// 入队：走路的同时用 lookahead 并行扫箱子和查状态，结果存入 $steps.scan
{
  "tool": "mc_queue",
  "args": {
    "action": "enqueue",
    "waitMs": 0,
    "steps": [
      {
        "id": "go_home",
        "tool": "goto",
        "args": { "waypoint": "home", "range": 3 },
        "lookahead": [
          { "id": "inv", "tool": "inventory", "args": { "action": "summary" } },
          { "id": "scan", "tool": "container", "args": { "action": "scan", "radius": 20 } }
        ]
      },
      { "id": "mine_iron", "tool": "mine", "args": { "blocks": ["iron_ore", "deepslate_iron_ore"], "count": 12 } }
    ]
  }
}

// 走路途中临时改主意：热替换后续待执行步骤，不打断正在走的 go_home！
{
  "tool": "mc_queue",
  "args": {
    "action": "replace_pending",
    "steps": [
      { "id": "craft_pick", "tool": "craft", "args": { "item": "iron_pickaxe", "mode": "execute" } }
    ]
  }
}
```

### 6. 在模组服检索与使用模组物品 / 方块 / 配方
```json
// 按模组名或关键词查询已自动同步的模组内容
{ "tool": "mc_world", "args": { "action": "modded_registry", "mod": "farmersdelight", "query": "knife" } }

// 直接挖掘模组矿石、烧炼模组锭、合成模组物品（与原版写法完全一致）
{ "tool": "mc_mine", "args": { "blocks": ["create:zinc_ore", "mekanism:tin_ore"], "count": 6 } }
{ "tool": "mc_smelt", "args": { "action": "start", "item": "mekanism:ingot_tin", "count": 4 } }
{ "tool": "mc_craft", "args": { "item": "farmersdelight:iron_knife", "mode": "execute" } }
```

### 7. 设家、爬出洞穴与开启闲置预设
```json
// 在洞穴里时一键 45° 阶梯安全爬回露天地面
{ "tool": "mc_nav_action", "args": { "action": "surface", "radius": 24 } }

// 设为家（同时持久化 "home" 路标并绑定为闲置锚点）
{ "tool": "mc_idle", "args": { "action": "set_home" } }

// 开启悠闲生存预设（无指令时自己捡掉落/收炉/顺手采资源/防怪/天黑睡觉）
{ "tool": "mc_idle", "args": { "preset": "survival_chill" } }

// AI 随时一键关闭/重开/切换闲置模式（关闭时保留预设与参数，重开无缝恢复）
{ "tool": "mc_idle", "args": { "enabled": false } }
{ "tool": "mc_idle", "args": { "enabled": true } }
{ "tool": "mc_idle", "args": { "action": "toggle" } }
```

### 8. 开启非阻塞陪伴模式与异步编排（不占用主 Agent）
```json
// 1) 绑定主人并启用贴身陪伴姿态（后台自动跟随、护主、自动吃东西）
{ "tool": "mc_companion", "args": { "action": "enable", "owner": "Alex", "posture": "companion", "chatPolicy": "owner_or_mention" } }

// 2) 异步派发任务并顺手在游戏内回复一句（强制 waitMs=0，立即返回并交还回合）
{ "tool": "mc_companion", "args": { "action": "dispatch", "item": "iron_pickaxe", "count": 1, "announce": "收到，我去帮你做一把铁镐！" } }

// 3) 中途改主意：热更新进行中的计划，不打断也不重登
{ "tool": "mc_companion", "args": { "action": "update", "operation": "switch_posture", "posture": "bodyguard", "announce": "好的，马上切保镖模式保护你！" } }

// 4) 获取低 Token 简报 / 确认已处理的唤醒事件
{ "tool": "mc_companion", "args": { "action": "brief" } }
{ "tool": "mc_companion", "args": { "action": "ack", "upToId": 5 } }
```

### 9. 沙盒 JS 脚本（自定义复杂逻辑）
```json
{
  "tool": "mc_script",
  "args": {
    "code": "const st = await mc.state(); if (st.food < 16) await mc.inventory({ action: 'eat' }); return await mc.craft({ item: 'iron_pickaxe', mode: 'plan' });",
    "timeoutMs": 30000
  }
}
```

---

## MCP 工具速查表

### 连接与会话管理
| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `mc_status` | 查看当前连接状态、模式、能力与模组注册表摘要 | — |
| `mc_probe` | 探测服务器类型和连接模式，默认短暂登录。只需 Ping 时传 `loginProbe:false` | `host`, `port`, `mode`, `loginProbe` |
| `mc_connect` | 连接服务器（同服同账号幂等复用在线会话） | `host`, `port`, `username`, `mode`, `reconnect` |
| `mc_disconnect` | 断开游戏连接（仅用户要求离开时调用） | `keepClient` |
| `mc_adapters` | 列出已注册协议适配器 | — |
| `mc_cache` | 查看/清除按服务器缓存的路由决策 | `action: list\|clear` |

### 感知与观测
| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `mc_state` | 读取位置、血量、饱食度、朝向、时间、在线玩家等 | — |
| `mc_observe` | 综合观测（状态 + 周围方块统计 + 实体 + 背包 + 最近聊天） | `blockRadius`, `entityRadius`, `chatLimit` |
| `mc_screen` | 查看当前打开的容器槽位（熔炉/箱子/工作台）或客户端 GUI | — |
| `mc_screenshot` | 客户端截图（仅 `headlessmc` 尝试；协议端返回结构化提示） | `save`, `name` |
| `mc_logs` | 读取会话/客户端日志 | `lines`, `filter` |
| `mc_wait` | 等待指定时间并返回状态。等待聊天消息用 `mc_events` | `ms` 或 `ticks` |

### Baritone 级导航、挖掘与路标
| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `mc_goto` | 寻路到坐标 / Y 层 / 最近方块 / 路标 / 玩家 / 实体 / 远离目标 | `x,y,z`, `waypoint`, `block`, `target`, `goal`, `range`, `allowBreak`, `allowPlace`, `progressive`, `waitMs`。远距离未加载区块会分段预热，危险路径会有限绕行 |
| `mc_mine` | 智能挖掘（优先露头与集中矿脉、自动切工具、防坠落、防拆家、支持续跑；地下目标自动修可复走的斜坡/旋转楼梯路线） | `blocks`, `count`, `radius`, `resumeTaskId`, `legitMine`, `allowPlace`, `collect`, `waitMs`, `routeShape`, `routeWidth`。结果区分 `mined`、`collected`、`uncollectedDrops`，并带 `route` 摘要；无安全路线返回 `NO_SAFE_ROUTE` |
| `mc_follow` | 持续跟随玩家或实体 | `target`, `type`, `stopDistance`, `waitMs` |
| `mc_stop` | 立即停止当前导航/挖掘/脚本任务 | `taskId`, `reason` |
| `mc_path` | 查询当前导航任务进度、路径预览与最近任务历史 | `taskId` |
| `mc_nav_config` | 读取或调整寻路安全参数（双模式统一） | `allowBreak`, `allowPlace`, `allow1by1towers`, `protectBuilds`, `digCost`, `placeCost`, `maxFallHeight`, `dangerHealth`, `legitMine`, `routeShape`, `routeWidth`, `routeHeadroom`, `routeSearchRadius`, `protectRoutes` |
| `mc_nav_action` | Baritone 风格高级动作与结构化路线 | `action: surface\|explore\|tunnel\|staircase_mine\|route_plan\|route_build\|route_resume\|route_list\|route_forget\|farm\|flee\|clear_area\|pause\|resume`；`staircase_mine`/`route_build` 支持 `shape: ramp\|spiral\|auto` |
| `mc_waypoint` | 持久化路标与一键设家/回家 | `action: set_home\|home\|save\|list\|get\|delete\|goto`, `name`, `x,y,z` |

### 高阶生存快捷技能
| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `mc_assist` | 高层意图入口（统一分派 16 类领域指令，适合小工具集配置） | `command: system\|observe\|navigate\|collect\|craft\|storage\|inventory\|build\|interact\|survive\|task\|memory\|chat\|screen\|companion\|stop`, `args` |
| `mc_obtain` | 全科技树递归规划与后台执行 | `item`, `count`, `mode: plan\|execute`, `waitMs` |
| `mc_craft` | 分阶段智能合成，支持可用替代材料和多个工作台回退 | `item`, `count`, `mode: plan\|execute`, `strategy`, `inspectChests` |
| `mc_build` | 参数化建筑预设（`starter_shelter`/`animal_pen`/`crop_farm`/`workstation_hub`/`bridge`/`staircase_entrance`）、场地平整、结构可用性校验（床净空/箱盖/栅栏门朝向/照明）与建后自动登记建筑保护区 | `action: presets\|plan\|verify\|prepare_site\|execute\|repair`, `preset`, `origin`, `blueprint`/`blocks`, `strictValidation`, `protectionMargin` |
| `mc_memory` | 按服务器与维度隔离的持久记忆：工作站去重复用（`stations`）、建筑禁挖保护区（`structures`/`is_protected`）及事件危险记忆 | `action: remember\|recall\|forget\|snapshot\|stations\|structures\|is_protected\|incidents\|deaths\|recent\|candidates\|risks\|risk_at`, `key`, `value`, `position` |
| `mc_container` | 箱子扫描、盘点（持久化 `ChestMemory`）、检索、存取 | `action: scan\|inspect\|search\|withdraw\|deposit`, `item`, `items`, `x,y,z` |
| `mc_inventory` | 背包摘要、智能换装、自动进食、丢弃、捡掉落 | `action: summary\|equip\|eat\|drop\|collect`, `item`（支持 `best_armor`/`best_pickaxe`/`best_sword`/`shield`/`food`） |
| `mc_smelt` | 熔炉规划、分量装填开烧、查进度、收成品 | `action: plan\|start\|status\|collect`, `item`, `input`, `fuel`, `count`, `fuelCount`, `x,y,z` |
| `mc_world` | 局部场景脉搏、方块/实体搜索、射线检测、区域扫描、出入口分析、结构渲染、穿门/围栏、查模组注册表、睡觉、交互、放置、战斗 | `action: describe_scene\|find_blocks\|blocks_at\|raycast\|region_scan\|inspect_entrance\|render_structure\|enter_pen\|modded_registry\|find_entities\|sleep\|use_block\|place_block\|combat_engage` |

### 异步编排、陪伴唤醒、事件、闲置与可编程接口
| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `mc_companion` | **非阻塞陪伴编排与双层消息总线**（主人/姿态绑定、极简简报、Chat→Worker 非破坏性 `send_directive`、Worker `directives`/`ack_directive`/`report`、强制异步 `dispatch`、热改 `update`、按 `audience=chat\|worker` 过滤的唤醒与 Webhook） | `action: status\|brief\|enable\|disable\|configure\|send_directive\|directives\|ack_directive\|report\|reports\|dispatch\|update\|wakeups\|ack\|subscribe\|unsubscribe\|subscriptions\|guide`, `audience`, `text`, `mode`, `urgency`, `owner`, `posture`, `directive`, `operation`, `announce` |
| `mc_queue` | 热编辑后台动作队列（支持 `parallel[]` 与 `lookahead[]`） | `action: enqueue\|append\|prepend\|insert\|replace_pending\|status\|pause\|resume\|cancel\|clear\|wait`, `steps`, `waitMs` |
| `mc_sequence` | 可组合多步流水线（支持 `$steps.<id>.*` 插值、条件分支、并行、后台运行） | `steps`, `background`, `waitMs`, `dryRun`, `dangerHealth` |
| `mc_events` | 游戏实时事件轮询、长轮询等待与 Webhook 推送 | `action: poll\|wait\|subscribe_webhook\|unsubscribe_webhook\|list_webhooks`, `sinceId`, `types`, `filter` |
| `mc_idle` | AI 可开关的自主闲置模式、7 套预设、自定义活动、一键设家和受伤抢占自卫 | `enabled`, `action: enable\|disable\|toggle\|stop\|status\|presets\|set_home`, `preset`, `homeWaypoint`, `preferSurface`, `idleDelayMs`, `radius`, `activities`, `gatherBlocks` |
| `mc_script` | 沙盒异步 JS 脚本（访问完整 `mc.*` SDK 与 `mc.runCustom`） | `code`, `params`, `timeoutMs`, `maxCalls` |
| `mc_custom_tool` | 持久化自定义工具全生命周期管理（注册/编辑/启停/参数校验/预检/运行/导入导出 JSON 包） | `action: list\|get\|register\|update\|enable\|disable\|delete\|validate\|run\|export\|import`, `name`, `kind`, `code`/`steps`, `paramsSchema`, `defaultArgs`, `params` |

### 底层交互与聊天（必要时微操）
| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `mc_chat` | 发聊天或 `/命令`（内置乱码问号拦截与 `messageBase64` 无损传输） | `message`, `messageBase64`, `force` |
| `mc_move` / `mc_look` | 基础移动（前后左右跳蹲疾跑）与视角转向 | `forward`, `strafe`, `jump`, `ticks` / `yaw`, `pitch`, `x,y,z` |
| `mc_interact` | 底层世界交互（使用物品/右键方块/挖块/放块/攻击/切栏/装备/重生/丢弃） | `action`, `x,y,z`, `face`, `entityId`, `slot`, `item` |
| `mc_click` | 点击容器槽位（双模式统一）或原生 GUI 按钮 | `slot`, `mode`, `button`, `elementId` |
| `mc_set_text` / `mc_press_key` / `mc_game_command` / `mc_backend_raw` | `headlessmc` 真实客户端专用 GUI 输入、按键、客户端命令与底层透传 | 见 [docs/tools.md](docs/tools.md) |

---

## 7 套闲置预设速查（`mc_idle`）

调用 `mc_idle({ preset: "<预设名>" })` 即可一键启用，也可以叠加覆盖任意参数（如 `homeWaypoint`、`radius`、`gatherBlocks`、`preferSurface`）：

| 预设名 | 定位 | 闲置时自动做的事 |
| --- | --- | --- |
| `survival_chill` | **悠闲生存（默认推荐）** | 围绕 `home`/锚点地表轮换：捡掉落、收熔炉、顺手砍树/挖露头煤铁矿（保护房子）、天黑睡觉、遇怪自卫、偶尔溜达张望 |
| `companion` | **贴身搭子** | 跟随 `target`（未指定则自动跟最近在线玩家）、护主清怪、捡掉落、自然看人张望 |
| `camp_caretaker` | **营地管家** | 守在营地附近：收熔炉成品、捡掉落、顺手盘点未记录箱子写入 `ChestMemory`、防怪、天黑睡觉 |
| `gatherer` | **勤劳采集** | 安全半径内采原木/露头矿（支持模组矿如 `create:zinc_ore`），背包空位 `<= 3` 自动停采 |
| `bodyguard` | **专职保镖** | 自动穿最优护甲武器、贴身护主、主动迎击靠近的敌对怪（含模组怪）、残血拉扯，主人离线的夜间寻找床或天然遮蔽 |
| `explorer` | **好奇漫游** | 较大半径（28 格）地表安全漫步、观察实体/玩家、捡掉落与顺路记箱子 |
| `statue_safe` | **原地保命** | 不乱走动，但保持自动进食、自动重生、残血逃跑和偶尔自然张望 |

---

## 连接模式与 Mod 服支持

省略 `mode` 时默认 `auto` 自动路由（结果会按服务器缓存在 `run/state/server-cache.json`）：

| 模式 | 适用场景 | 特点与前置条件 |
| --- | --- | --- |
| `mineflayer` | 原版 / Paper / Purpur / Spigot 服 | 纯协议轻量直连，秒进服，无需 Java/游戏本体 |
| `adapted:minecraftagentmux-compat` | 装有本仓库服务端兼容模组的 NeoForge 1.21.1 模组服 | 仍走轻量协议端，**自动跳过协议校验并同步全部模组方块/物品/食物/护甲/工具/配方** |
| `headlessmc` | 强依赖客户端逻辑/自定义 GUI 的重度 Mod（如 Create 列车、AE2 终端等）或强制客户端校验服 | 启动真实无头 MC 客户端 + Baritone + `AgentBridgeServer`，见 [docs/headlessmc.md](docs/headlessmc.md) |

### 在 NeoForge 1.21.1 模组服启用动态注册表桥（`compat-mod` v0.3.0）

1. 构建服务端兼容模组（需 JDK 21，仅需装在服务端 `mods/`，玩家客户端无需安装）：
   ```cmd
   cd compat-mod
   build.cmd jar
   ```
   产物：`compat-mod/build/libs/minecraftagentmux-compat-0.3.0.jar`。
2. 放入 NeoForge 1.21.1 服务端 `mods/` 目录并重启服务端。
3. 服务端启动后会自动导出模组注册表并在 **`25595` 端口**（若被占用自动顺延至 `25596..25600`，可在 `config/minecraftagentmux_compat-common.toml` 配置）提供只读 Gzip HTTP 接口（`/registry/summary`、`/registry/snapshot`）与游戏内 `/mcagent registry` 指令。
4. 协议端连入时自动拉取并按 SHA-256 缓存在 `cache/registries/`，之后即可用 `mc_mine` / `mc_craft` / `mc_smelt` / `mc_inventory` / `mc_world({ action: "modded_registry" })` 直接游玩模组内容。

---

## 本地 HTTP API 与命令行（CLI）

除了 MCP 协议外，`npm start` 同时提供**实时 WebUI 控制台**与本地 REST API（无鉴权，请保持仅监听 `127.0.0.1`）：

- `GET  /`（或 `/ui`）— **WebUI 实时控制台**（内置 3D 第三人称方块视口、当前角色/背包/闲置/队列状态总览、内置工具状态、自定义工具注册与运行、实时事件与聊天）
- `GET  /healthz` — 服务健康检查与当前会话摘要
- `GET  /api/status` — 详细会话状态
- `GET  /api/dashboard` — WebUI 聚合仪表盘快照（会话、背包、导航、闲置、队列、内置/自定义工具状态与扩展）
- `GET  /api/world/view?radius=9` — 机器人周边 3D 方块表面裁剪体素、实体、路径与路标快照，同时返回可见方块的 `voxelStates`（坐标、方块名、stateId、属性）和记忆危险点
- `GET  /api/tools` & `GET/POST/DELETE /api/custom-tools` — 内置/自定义工具运行状态与持久化自定义工具管理
- `POST /api/probe` / `POST /api/connect` / `POST /api/disconnect` — 探测、连接与断开
- `POST /api/tool` — 调用任意统一工具：`{ "tool": "mc_craft", "args": { ... } }`（`tool` 带或不带 `mc_` 前缀，或 `custom:<名>` 均可）
- `GET  /api/events?since=0&waitMs=30000` & `GET /api/events/stream` — 实时原始事件轮询与 SSE 推送
- `GET  /api/companion/brief` & `GET /api/companion/stream?audience=chat|worker` & `GET/POST /api/companion/directives` & `POST /api/companion/directives/ack` & `GET/POST /api/companion/reports` & `GET /api/companion/wakeups` & `POST /api/companion/wakeups/ack` & `POST /api/companion/dispatch` & `POST /api/companion/update` & `GET/POST/DELETE /api/companion/webhooks` — 面向外部 Agent Harness（Chat 层 + Worker 层）的非阻塞陪伴简报、角色隔离唤醒 SSE 流、非破坏性指令收件箱、Worker 汇报与 Webhook 推送接口

CLI 常用命令（保持 `npm start` 在一个终端运行）：

```sh
node src/index.js status
node src/index.js connect 127.0.0.1:25565 --username Offline
node src/index.js probe --host 127.0.0.1 --port 25565 --no-login-probe
node src/index.js goto 150 70 -116
node src/index.js mine iron_ore --count 12 --radius 40
node src/index.js tool craft '{"item":"golden_apple","mode":"plan"}'
node src/index.js tool idle '{"preset":"survival_chill"}'
node src/index.js disconnect
```

---

## 常见排错提示

- **Windows 客户端连本地服提示 `Connection refused: getsockopt`**：如果服务端 `server.properties` 设置了 `server-ip=127.0.0.1`，客户端请填 **`127.0.0.1:25565`**，不要填 `localhost:25565`（Windows 可能解析到 IPv6 `::1`）。
- **Windows PowerShell 5.1 调 `/api/tool` 发中文变 `???`**：PowerShell 5.1 的 `Invoke-RestMethod -Body "<字符串>"` 默认按 Latin-1 编码。服务端已做三重兜底（自动识别 GBK/CP936、拦截 `???` 乱码防刷屏、支持 `mc_chat` 的 `messageBase64` 参数），在 PowerShell 5.1 里建议传 `[System.Text.Encoding]::UTF8.GetBytes($json)` 并加 `Content-Type: application/json; charset=utf-8`，或直接走 MCP / `node src/index.js tool`。
- **运行单元测试**。执行 `npm test` 可检查各连接入口、路由、导航安全、物品转移、合成烧炼、模组注册表、并发队列和闲置预设。

---

## 延伸文档

| 想了解 | 文档入口 |
| --- | --- |
| MCP 配置、端口修改、多服务器配置与排错 | [docs/configuration.md](docs/configuration.md) · [config/servers.example.json](config/servers.example.json) |
| 工具详细参数与导航示例 | [docs/tools.md](docs/tools.md) · [docs/navigation.md](docs/navigation.md) |
| 陪伴模式与主流 Agent Harness 插件计划 | [docs/companion-harness-plugins-plan.md](docs/companion-harness-plugins-plan.md) |
| 自动路由架构、代理分层与协议兼容机制 | [docs/architecture.md](docs/architecture.md) · [docs/agent-architecture.md](docs/agent-architecture.md) · [docs/mcpfabric-parity.md](docs/mcpfabric-parity.md) |
| NeoForge 兼容模组 / HeadlessMC / Baritone 桥 | [compat-mod/README.md](compat-mod/README.md) · [docs/headlessmc.md](docs/headlessmc.md) · [client-mods/baritone-bridge/README.md](client-mods/baritone-bridge/README.md) |
| 本地测试服、19-Mod Playground 与端到端测试 | [servers/README.md](servers/README.md) · [playground/README.md](playground/README.md) |
| 参与开发与代码结构 | [CONTRIBUTING.md](CONTRIBUTING.md) |
