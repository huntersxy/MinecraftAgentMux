# 统一导航、结构化矿井与高阶编排

[返回首页](../README.md) · [MCP 工具参考](tools.md) · [HeadlessMC 客户端](headlessmc.md)

协议端（`mineflayer` / `adapted:<id>`）与真实客户端（`headlessmc` + `AgentBridgeServer`）共用同一套导航工具、安全防护、结构化路线规划与任务查询接口。

---

## 1. 常用导航与安全配置

```json
{ "tool": "mc_nav_config", "args": { "allowBreak": true, "allowPlace": true, "allowParkour": true, "avoidHostileMobs": true, "protectBuilds": true, "protectRoutes": true } }
{ "tool": "mc_goto", "args": { "block": "crafting_table" } }
{ "tool": "mc_goto", "args": { "y": 11, "goal": "y" } }
{ "tool": "mc_mine", "args": { "blocks": ["iron_ore", "deepslate_iron_ore"], "count": 12, "countMode": "delta", "radius": 32 } }
{ "tool": "mc_nav_action", "args": { "action": "surface", "radius": 24 } }
{ "tool": "mc_nav_action", "args": { "action": "tunnel", "height": 2, "width": 1, "depth": 16 } }
{ "tool": "mc_nav_action", "args": { "action": "farm", "radius": 16 } }
{ "tool": "mc_nav_action", "args": { "action": "flee", "distance": 16 } }
{ "tool": "mc_waypoint", "args": { "action": "save", "name": "base" } }
{ "tool": "mc_goto", "args": { "waypoint": "base" } }
```

- `mc_mine` 默认 `countMode: "delta"`（本次新增挖掘量）；传 `total` 时先扣除背包存量。结果明确区分 `mined`、`collected` 与 `uncollectedDrops`。
- 运行中可通过 `mc_path` 查进度、`mc_nav_action({ action: "pause" | "resume" })` 暂停/恢复、`mc_stop` 随时取消。

---

## 2. 结构化矿井与路线构筑（拒绝 1×1 垂直盲挖）

默认情况下，`mc_mine`、需要破块才能到达的 `mc_goto` 以及 `mc_nav_action({ action: "staircase_mine" })` 不再放任底层寻路器自由掘进，而是由 `src/core/route-planner.js` 预先生成可校验的结构化路线，再交由统一执行器分步施工：

```json
// 自动选型（开阔地形优先 45° 斜坡，受限空间优先 3×3 旋转楼梯）
{ "tool": "mc_mine", "args": { "block": "coal_ore", "count": 8, "waitMs": 0 } }
{ "tool": "mc_mine", "args": { "block": "iron_ore", "count": 4, "routeShape": "spiral", "routeWidth": 1 } }

// 只读预览规划与各方向拒绝原因；确认后异步施工
{ "tool": "mc_nav_action", "args": { "action": "route_plan", "toY": 44, "shape": "spiral" } }
{ "tool": "mc_nav_action", "args": { "action": "route_build", "depth": 12, "shape": "ramp", "direction": "east", "waitMs": 0 } }

// 兼容旧指令（默认 45° 斜坡，可用 shape 切换旋转楼梯）
{ "tool": "mc_nav_action", "args": { "action": "staircase_mine", "depth": 10, "shape": "spiral" } }

// 管理已持久化路线或中断续建
{ "tool": "mc_nav_action", "args": { "action": "route_list" } }
{ "tool": "mc_nav_action", "args": { "action": "route_resume", "routeId": "route-..." } }
{ "tool": "mc_nav_action", "args": { "action": "route_forget", "routeId": "route-..." } }
```

### 核心安全保证

1. **可原路返回的几何结构**：`ramp` 每前进 1 格下降 1 格；`spiral` 围绕 1×1 中心柱构建 3×3 环形螺旋楼梯；到达目标层后用水平巷道接近矿脉。每级至少保留 2 格（默认 3 格）净空与完整楼板，相邻站位满足水平 1 格且垂直变化 ≤ 1。
2. **动工前全量安全校验**：自动拒绝穿越建筑保护区、流体（水/岩浆）、危险方块、下落方块（沙/沙砾）、不可破坏方块、无支撑悬空格及未加载区块；不靠强行垫块通过。若所有方向均不合法，返回 `NO_SAFE_ROUTE` 及逐方向拒绝原因，绝不回退到 1×1 垂直竖井。
3. **可中断与可续建**：每级破块前重新读取最新方块状态，自顶向下只清计划内格子，验证楼板与净空后以 `allowBreak: false, allowPlace: false` 行走通过。随时 `mc_stop` 会停在最后一个完整台阶，已开通段可原路走回入口，进度写入 `WorldMemory` 供 `route_resume` 续建。
4. **路线记忆与保护**：建成的路线按服务器与维度持久化；后续 `mc_mine` 优先复用已有路线或从主巷开水平分支。默认 `protectRoutes: true` 会保护楼板、中心柱与净空不被误挖；若检测到旧路线损坏，自动标记为 stale 并重新规划。
5. **跨后端一致**：真实客户端同样通过 `AgentBridgeServer` 读方块、精确 `dig_block` 与禁挖行走完成施工，不再依赖 Baritone `#mine`。

---

## 3. 选区定向挖掘与断点续挖

```json
{
  "tool": "mc_mine",
  "args": {
    "from": { "x": 160, "y": 100, "z": -90 },
    "to": { "x": 162, "y": 100, "z": -88 },
    "blocks": ["stone"],
    "count": 3,
    "waitMs": 0
  }
}
```

- `from` / `to` 两角可任意顺序填写，选区上限 200,000 格，仅扫描已加载区块；省略 `blocks` 匹配选区内所有可挖方块，省略 `count` 默认上限 64 块。
- 若任务超时或中断且返回了 `resumeState`，下次直接传 `resumeTaskId` 即可无缝续挖（保留已挖计数与不可达方块黑名单）。

---

## 4. 分阶段合成与流水线编排示例

### 分阶段规划合成（先查箱，再选策略）
```json
{ "tool": "mc_craft", "args": { "item": "golden_apple", "count": 1, "mode": "plan", "inspectChests": true } }
// 按返回的 recommendedOption（如 take_ready / craft_direct / withdraw_and_craft / smelt）执行：
{ "tool": "mc_craft", "args": { "item": "golden_apple", "count": 1, "mode": "execute", "strategy": "withdraw_and_craft" } }
```

### 多步流水线（`mc_sequence`）与沙盒脚本（`mc_script`）
```json
{
  "tool": "mc_sequence",
  "args": {
    "steps": [
      { "id": "scan", "tool": "container", "args": { "action": "inspect", "limit": 3 } },
      { "id": "plan", "tool": "craft", "args": { "item": "golden_apple", "count": 1, "mode": "plan" } },
      { "id": "exec", "tool": "craft", "args": { "item": "golden_apple", "count": 1, "mode": "execute", "strategy": "$steps.plan.recommendedOption" } }
    ]
  }
}
```
```json
{
  "tool": "mc_script",
  "args": {
    "code": "const p = await mc.craft({ item: 'golden_apple', inspectChests: true }); if (p.containers.readyTotalCount > 0) return await mc.craft({ item: 'golden_apple', mode: 'execute', strategy: 'take_ready' }); return p.options;"
  }
}
```
