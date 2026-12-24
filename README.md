# MinecraftAgentMux

> 面向 AI Agent 的**统一 Minecraft Java 版控制中枢**（MCP / HTTP API / WebUI / CLI）。
>
> 将 **Mineflayer 协议端**、**服务端兼容适配协议端（含 Mod 服动态注册表桥）** 与 **HeadlessMC 真实客户端（含客户端桥）** 收敛到同一套 `mc_*` 工具契约下，让 Agent 无需关心底层连接方式即可稳定生存、探索、挖矿、合成、建造、协作与自主闲置。

主要验证环境：Windows / Node.js 22+ / Minecraft 1.21.1（原版服、Paper/Youer 及多模组 NeoForge 1.21.1 服）。连接任何服务器前请确认目标服务器允许自动化与机器人连接。

---

## 核心特性

- **三后端统一入口**：协议端（`mineflayer` / `adapted:*`）与真实客户端（`headlessmc` + `AgentBridgeServer`）共用 47 个 `mc_*` 工具与统一状态/能力模型。连接后通过 `mc_status.capabilities` 确认当前会话支持的操作。
- **高层助手与聚焦工具集**：`mc_assist` 将观察、导航、采集、合成、建造、求生、任务、记忆与陪伴收敛为 16 个领域指令；通过 `MC_AGENT_TOOLSETS` 可按场景选择 `assistant`、`companion`、`companion_chat`、`companion_worker`、`compact`、`play`、`build`、`admin`、`all`、`readonly`。
- **结构化安全导航与矿井构筑**：地下挖矿与需破块到达的目标由 `route-planner` 规划可原路返回的 45° 斜坡或 3×3 旋转楼梯矿井，自动校验净空、楼板、流体、下落方块与建筑保护区，拒绝隐式 1×1 垂直下挖（无合法方案返回 `NO_SAFE_ROUTE`）；支持路点 world identity 校验，防止跨存档误用旧坐标。
- **高阶生存技能与可验证建造**：
  - `mc_obtain`：全依赖树递归规划与后台执行（如从零制作熔炉自动串联砍树→木板→工作台→木镐→圆石→熔炉，自动跳过已有资源）。
  - `mc_craft` / `mc_smelt` / `mc_container` / `mc_inventory`：分阶段合成规划、持久化箱子记忆（`ChestMemory`）、多炉并行装填、一键最优装备与自动进食。
  - `mc_world` / `mc_build`：单次规划级场景观测（`describe_scene`）、参数化建筑预设与蓝图逐块放置回读校验，建后自动登记建筑保护区。
- **统一 RAG 记忆中枢与生存反射**：`MemoryHub`（`src/legacy/core/memory/`）将 `WorldMemory`（基地/工作站/建筑保护区/路线）、`ExperienceMemory`（任务经验与坑点）、`IncidentMemory`（受伤死亡危险自学习）与 `ChestMemory`（容器物资）收拢为一个大模块，由混合 RAG 引擎（BM25 + 中英分词 + 可选远程向量 Embedding + RRF + 空间/时效加权）支持一次跨库召回；配合 `GoalManager` 与夜间/危险撤离反射保障长期稳定运行。
- **非阻塞双层陪伴与 Worker 动态闲置（Idle v2）**：`mc_companion` 原生支持 **Chat 层（主对话）+ Worker 层（持续执行子代理）** 分离——游戏内聊天按 `audience="chat"` 直达 Chat 层保持统一陪伴人设；Chat 通过非破坏性 Directive Mailbox（`send_directive`）毫秒级向 Worker 传令，绝不自动强杀运行中任务。`mc_idle` 采用双层设计：Layer A 保命反射（进食/重生/危险撤离/遇袭自卫）默认常驻；Layer B 由 Worker 根据当前发展阶段（`plan_context`）动态设计 `IdlePlan`（如开荒期砍树挖矿、有农田后 `tend_farm` 维护农田 + 收炉 + 挖矿/探索），同时保留 7 套快捷预设。
- **协议端原生玩内容 Mod**：配合服务端 [MinecraftAgentMux-Compat v0.3.0](compat-mod/README.md) 的动态注册表 HTTP 桥，自动同步全部模组方块、物品、食物、护甲、工具、实体与配方，协议端可直接识别、挖掘、烧炼、合成与穿戴模组内容。
- **内置 WebUI 控制台与可编程扩展**：`npm start` 自带实时 WebUI（含 3D 方块视口、状态面板、任务队列、实时事件与自定义工具管理），同时提供 `mc_script` 沙盒 JS 与 `mc_custom_tool` 持久化自定义工具管理。

---

## 快速开始

只需 **Node.js 22+ 与 npm**，无需安装 Java 或 Minecraft 客户端即可启动协议端服务：

```sh
npm ci
npm run doctor
npm start
```

Windows 也可使用后台启停脚本：

```powershell
.\start-mcp.ps1              # 可选 -Port 8767 -Toolsets all|compact|assistant|companion
.\stop-mcp.ps1
```

服务默认监听 `http://127.0.0.1:8767`：
- MCP Streamable HTTP 端点：`http://127.0.0.1:8767/mcp`
- 实时 WebUI 控制台：`http://127.0.0.1:8767/`（或 `/ui`）
- 健康检查：`http://127.0.0.1:8767/healthz`

### 接入 MCP 客户端

- **Streamable HTTP（推荐，多会话共享同一游戏连接）**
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
- **stdio 模式（由 MCP 客户端直接拉起独立进程）**
  ```json
  {
    "mcpServers": {
      "minecraft-agent-mux": {
        "command": "node",
        "args": ["<绝对路径>/src/legacy/index.js", "mcp", "--stdio"]
      }
    }
  }
  ```

---

## Agent 上手黄金法则

面向直接调用本项目的 AI Agent，遵循以下 7 条规则可避免绝大多数断连、卡顿与低效微操：

1. **会话长驻，绝不反复退服重进**：开局先调 `mc_status`；若已 `connected: true && inWorld: true`，直接操作无需再调 `mc_connect`（同服同账号同模式调用 `mc_connect` 也会幂等复用）。**任务完成或回合结束时不要调用 `mc_disconnect`**，仅在用户明确要求退出游戏时断开。
2. **优先使用高层助手 `mc_assist`**：日常任务直接用 `mc_assist`（如 `observe`、`collect`、`craft`、`build`、`task`），需要细粒度参数时再使用专用工具。
3. **优先使用高阶技能，避免手写底层循环**：多步科技树用 `mc_obtain`，查箱+合成用 `mc_craft`，吃喝换装捡掉落用 `mc_inventory`，烧矿用 `mc_smelt`，存取箱子用 `mc_container`，自定义复杂逻辑用 `mc_script`。
4. **长任务走异步队列，绝不阻塞轮询**：长耗时任务传 `waitMs: 0`（`mc_obtain` / `mc_queue` / `mc_mine` / `mc_companion`），立刻交还回合；中途改主意用 `mc_queue` 热编辑（`append` / `prepend` / `replace_pending`）或 `mc_companion(action="send_directive")`，**切勿循环调用 `mc_wait` / `mc_events(wait)` / `mc_observe` 盯进度**。
5. **挖矿超时直接续跑，绝不盲挖竖井**：`mc_mine` 返回 `TIMEOUT` 时携带 `resumeState`，下次直接传 `resumeTaskId` 续挖；地下矿点自动走校验过的 45° 斜坡或 3×3 旋转楼梯矿井，无安全路线时返回 `NO_SAFE_ROUTE`。
6. **空闲时设好地表家并启用闲置预设**：在安全露天处执行 `mc_idle({ action: "set_home" })` 后按需启用预设（如 `survival_chill` / `companion` / `bodyguard`），收到新工具调用时自动瞬间让位。
7. **保持建筑保护开启**：默认已启用 `protectBuilds: true`、`protectRoutes: true` 与 `allow1by1towers: false`，防止误拆玩家房屋、矿井结构或把自己堵死在地下。

---

## 高频实战示例

### 1. 检查会话、连接与综合观测
```json
{ "tool": "mc_status", "args": {} }
{ "tool": "mc_connect", "args": { "host": "127.0.0.1", "port": 25565, "username": "AgentBot" } }
{ "tool": "mc_observe", "args": { "blockRadius": 16, "entityRadius": 24 } }
```

### 2. 全依赖树获取物品（异步执行）
```json
{ "tool": "mc_obtain", "args": { "item": "furnace", "count": 1, "mode": "plan" } }
{ "tool": "mc_obtain", "args": { "item": "furnace", "count": 1, "mode": "execute", "waitMs": 0 } }
```

### 3. 分阶段查箱合成
```json
{ "tool": "mc_craft", "args": { "item": "golden_apple", "count": 1, "mode": "plan", "inspectChests": true } }
{ "tool": "mc_craft", "args": { "item": "golden_apple", "count": 1, "mode": "execute", "strategy": "withdraw_and_craft" } }
```

### 4. 烧炼与一键最优装备
```json
{ "tool": "mc_smelt", "args": { "action": "start", "input": "raw_iron", "count": 8, "fuel": "coal", "fuelCount": 1 } }
{ "tool": "mc_smelt", "args": { "action": "collect" } }
{ "tool": "mc_inventory", "args": { "action": "equip", "item": "best_armor" } }
```

### 5. 并发预规划与运行中热改队列
```json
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
```
```json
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

### 6. 模组服检索与操作
```json
{ "tool": "mc_world", "args": { "action": "modded_registry", "mod": "farmersdelight", "query": "knife" } }
{ "tool": "mc_mine", "args": { "blocks": ["create:zinc_ore", "mekanism:tin_ore"], "count": 6 } }
{ "tool": "mc_craft", "args": { "item": "farmersdelight:iron_knife", "mode": "execute" } }
```

### 7. 非阻塞陪伴模式与闲置控制
```json
{ "tool": "mc_companion", "args": { "action": "enable", "owner": "Alex", "posture": "companion", "chatPolicy": "players" } }
{ "tool": "mc_companion", "args": { "action": "send_directive", "text": "挖 12 块铁矿，顺路砍点橡木", "mode": "steer" } }
{ "tool": "mc_idle", "args": { "action": "set_home" } }
{ "tool": "mc_idle", "args": { "preset": "survival_chill" } }
```

---

## MCP 工具总览

完整参数契约见 [docs/tools.md](docs/tools.md)，工具集裁剪配置见 [docs/agent-architecture.md](docs/agent-architecture.md#mcp-工具集)。

| 分类 | 工具列表 |
| --- | --- |
| **连接与路由** | `mc_status`, `mc_probe`, `mc_connect`, `mc_disconnect`, `mc_adapters`, `mc_cache` |
| **感知与底层控制** | `mc_state`, `mc_observe`, `mc_screen`, `mc_screenshot`, `mc_chat`, `mc_move`, `mc_look`, `mc_interact`, `mc_click`, `mc_wait`, `mc_logs`, `mc_set_text`, `mc_press_key`, `mc_game_command`, `mc_backend_raw` |
| **统一导航与路标** | `mc_goto`, `mc_mine`, `mc_follow`, `mc_stop`, `mc_path`, `mc_nav_config`, `mc_nav_action`, `mc_waypoint` |
| **高阶生存与建造** | `mc_assist`, `mc_obtain`, `mc_craft`, `mc_smelt`, `mc_recipes`, `mc_container`, `mc_inventory`, `mc_world`, `mc_build`, `mc_memory` |
| **编排、陪伴、闲置与脚本** | `mc_companion`, `mc_queue`, `mc_sequence`, `mc_events`, `mc_idle`, `mc_script`, [`mc_lua`](docs/lua.md), `mc_custom_tool` |

### 7 套闲置预设（`mc_idle`）

| 预设名 | 定位 | 自动行为摘要 |
| --- | --- | --- |
| `survival_chill` | 悠闲生存（推荐） | 围绕 `home` 捡掉落、收熔炉、顺手采露头资源（保护建筑）、天黑睡觉、遇怪自卫 |
| `companion` | 贴身搭子 | 跟随目标玩家、护主清怪、捡掉落、自然张望 |
| `camp_caretaker` | 营地管家 | 守家收炉、捡掉落、盘点未记录箱子写入 `ChestMemory`、防怪、天黑睡觉 |
| `gatherer` | 勤劳采集 | 安全半径内采原木与露头矿（支持模组矿），背包空位 ≤ 3 自动停采 |
| `bodyguard` | 专职保镖 | 穿最优装备、贴身护主、主动清敌、残血拉扯；主人离线夜间寻床或天然遮蔽 |
| `explorer` | 好奇漫游 | 较大半径（28 格）地表安全漫步、观察实体、捡掉落与顺路记箱 |
| `statue_safe` | 原地保命 | 不主动走动，保留自动进食、自动重生、残血逃跑与自然张望 |

---

## 连接模式与 Mod 服支持

省略 `mode` 时默认 `auto` 自动路由，结果按服务器缓存在 `run/state/server-cache.json`：

| 模式 | 适用场景 | 特点与前置条件 |
| --- | --- | --- |
| `mineflayer` | 原版 / Paper / Purpur / Spigot 服 | 纯协议轻量直连，秒进服，无需 Java 或游戏本体 |
| `adapted:minecraftagentmux-compat` | 安装服务端兼容模组的 NeoForge 1.21.1 服 | 仍走轻量协议端，放宽握手校验并通过动态注册表桥同步全部模组内容 |
| `headlessmc` | 强依赖客户端逻辑或自定义原生 GUI 的重度 Mod 服 | 启动真实无头客户端 + `AgentBridgeServer`（见 [docs/headlessmc.md](docs/headlessmc.md)） |

在 NeoForge 1.21.1 服务端启用动态注册表桥：构建 [compat-mod](compat-mod/README.md) 生成 `minecraftagentmux-compat-0.3.0.jar` 放入服务端 `mods/`（玩家客户端无需安装），重启后即在 `25595` 端口（被占用自动顺延至 `25596..25600`）暴露只读 Gzip HTTP 接口供协议端自动拉取并缓存至 `cache/registries/`。

---

## WebUI、HTTP API 与 CLI

`npm start` 同时提供实时 WebUI 控制台与本地 REST API（默认仅监听 `127.0.0.1`，无鉴权，请勿直接暴露至公网）：

- **WebUI 与观测**：`GET /`（或 `/ui`）、`GET /healthz`、`GET /api/status`、`GET /api/dashboard`、`GET /api/world/view?radius=9`
- **会话与工具**：`POST /api/probe`、`POST /api/connect`、`POST /api/disconnect`、`POST /api/tool`、`GET /api/tools`、`GET/POST/DELETE /api/custom-tools`
- **事件与陪伴总线**：`GET /api/events`、`GET /api/events/stream`、`GET /api/companion/brief`、`GET /api/companion/stream?audience=chat|worker`、`GET/POST /api/companion/directives`、`POST /api/companion/directives/ack`、`GET/POST /api/companion/reports`、`GET /api/companion/wakeups`、`POST /api/companion/wakeups/ack`、`POST /api/companion/dispatch`、`POST /api/companion/update`、`GET/POST/DELETE /api/companion/webhooks`

CLI 常用命令（保持 `npm start` 运行时自动委托至 HTTP 服务）：

```sh
node src/legacy/index.js status
node src/legacy/index.js connect 127.0.0.1:25565 --username AgentBot
node src/legacy/index.js probe --host 127.0.0.1 --port 25565 --no-login-probe
node src/legacy/index.js goto 150 70 -116
node src/legacy/index.js mine iron_ore --count 12 --radius 40
node src/legacy/index.js tool craft '{"item":"golden_apple","mode":"plan"}'
node src/legacy/index.js tool idle '{"preset":"survival_chill"}'
node src/legacy/index.js disconnect
```

---

## 常见排错提示

- **Windows 连本地服提示 `Connection refused`**：服务端设置 `server-ip=127.0.0.1` 时，请使用 `127.0.0.1:25565` 而非 `localhost:25565`（避免 IPv6 `::1` 解析差异）。
- **PowerShell 5.1 调 `/api/tool` 发中文变 `???`**：请传 UTF-8 字节流（`[System.Text.Encoding]::UTF8.GetBytes($json)` + `charset=utf-8`），或直接使用 MCP / `node src/legacy/index.js tool`。
- **运行单元测试**：执行 `npm test` 运行纯无服单元测试套件；单测导航运行 `npm run test:nav`。

---

## 文档索引

| 主题 | 文档 |
| --- | --- |
| 项目流程图（全景与关键子流程） | [docs/flowchart.md](docs/flowchart.md) · [docs/flowchart.svg](docs/flowchart.svg) |
| 配置、环境变量与排错 | [docs/configuration.md](docs/configuration.md) · [config/servers.example.json](config/servers.example.json) |
| 完整 MCP 工具契约与导航示例 | [docs/tools.md](docs/tools.md) · [docs/navigation.md](docs/navigation.md) |
| 自动路由架构、代理分层与设计对齐 | [docs/architecture.md](docs/architecture.md) · [docs/agent-architecture.md](docs/agent-architecture.md) · [docs/mcpfabric-parity.md](docs/mcpfabric-parity.md) |
| 模块化重设计、被动感知/上下文与持久 2D 地图 | [docs/architecture-redesign.md](docs/architecture-redesign.md) · [docs/perception-context-atlas-design.md](docs/perception-context-atlas-design.md) |
| 工具层重设计：通用原语、领域入口与可编程预设 | [docs/tool-layer-redesign.md](docs/tool-layer-redesign.md) |
| DSH 插件重写：Chat + Worker 双层融合设计 | [docs/dsh-layered-integration.md](docs/dsh-layered-integration.md) |
| 陪伴模式双层插件计划与集成包 | [docs/companion-harness-plugins-plan.md](docs/companion-harness-plugins-plan.md) · [integrations/companion-bridge/README.md](integrations/companion-bridge/README.md) · [integrations/dsh-companion-plugin/README.md](integrations/dsh-companion-plugin/README.md) |
| 服务端 Compat 模组 / HeadlessMC / 客户端桥 | [compat-mod/README.md](compat-mod/README.md) · [docs/headlessmc.md](docs/headlessmc.md) · [client-mods/baritone-bridge/README.md](client-mods/baritone-bridge/README.md) |
| 本地测试服与多模组 Playground | [servers/README.md](servers/README.md) · [playground/README.md](playground/README.md) |
| 参与开发与贡献指南 | [CONTRIBUTING.md](CONTRIBUTING.md) |
