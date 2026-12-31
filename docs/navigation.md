# 统一导航、结构化矿井与高阶编排

[返回首页](../README.md) · [MCP 工具参考](tools.md) · [HeadlessMC 客户端](headlessmc.md)

> 导航模块位于 [src/modules/navigation/](../src/modules/navigation/index.ts)，对外通过 `mc_goto`/`mc_follow` 与领域预设调用，具体契约以 [工具契约](tools.md) 与 [架构](architecture.md) 为准。

协议端（Mineflayer 和适配模式）与 HeadlessMC 共用该导航服务。每个连接独立保存配置、当前任务和最近 20 个任务。移动、视角、方块读取与交互由当前后端完成。

### 水边安全到达

坐标 `mc_goto` 在 `allowWater:false` 时会验证实际落地点，不再只凭距离和 onGround 判断到达。小范围已完整观测的深水目标若没有可能的实面支撑，会在移动前返回 `UNSAFE_ARRIVAL`（`DEEP_WATER_PREFLIGHT`）；观测不完整仍由原规划处理，不凭未知地形宣称无路。

实际到达复核脚底、脚头、支撑高度和身体所处水边，湿边额外短暂停留读取，无法证明稳定支撑则返回失败而非 verified 到达。普通干地悬边、半砖/台阶及已有浅水涉行规则保留；不改变明确 `allowWater:true` 的游泳任务，也不保证未来地形、速度或其它动作绝不会造成落水。

若任务要求完全干路（如岸边操作），传 `dryOnly:true`：覆盖 `allowWater`，使用严格内部干路规划和终点干燥验证；未知或湿支撑不能作为已验证安全落点。

### 原版门洞通行

原版门打开后仍保留真实客户端薄门板碰撞，不将整个体素视为空气。规划只在已读取原版门碰撞盒的平地边上，按 0.6 格玩家身体宽度及少量余量选择横向通行区间；若门板方向或两块门扇阻断该区间，则拒绝该边。执行前及短步过程中复核实际开关、脚头净空、完整干燥支撑、身体扫掠范围和区域权限，先横向对准再短距离潜行通过，不跳、不破/放，不改变目标 `range` 验收。

普通路径仍使用原中心站位。模组门/栅栏门已确认的兼容行为不变；没有原版真实碰撞盒的其他后端及任意复杂模组形状不推断可通行，不将局部几何方案当作全局连续碰撞规划。

### 如何验证运行中的引擎

1. 连接后确认导航引擎为 `mcagent-a-star`；各配置名均指向同一个引擎。
2. 以 `waitMs=0` 启动导航，记录返回的 `taskId`。`mc_path` 可按这个 ID 查询 `task.state`、`task.progress`、`task.result` 和 `task.error`。指定已结束的 ID 调用 `mc_stop` 不会打断新任务。
3. 同一时刻一个会话只能运行一个导航任务。暂停在动作之间生效，超时仍按实际时间计算。恢复使用 `mc_nav_action` 的 `resume`，采矿失败或取消后可用 `resumeTaskId` 续作。

规划器只在已读取的方块上规划，执行几步后重新读取位置。普通移动可以清障、使用背包中已有的安全方块补地面或搭台阶。不会自动采集脚手架材料。HeadlessMC 需要可用的客户端桥接模组。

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

- `mc_mine` 默认 `countMode: "delta"`（本次新增挖掘量）；传 `total` 时先扣除背包存量。任务查询返回的 `task.result` 与直接调用返回的 `result` 都区分 `mined`、`collected` 与 `uncollectedDrops`。
- 运行中可通过 `mc_path` 查进度、`mc_nav_action({ action: "pause" | "resume" })` 暂停/恢复、`mc_stop` 随时取消。
- 低血量与连续掉血保护仍会以 `DANGER_LOW_HEALTH` 拒绝普通导航、采矿与探索；只有显式 `flee`/`invert` 脱身目标在受击或低血量时继续移动。死亡/0 血、岩浆、溺水与地形限制仍然生效，脱身过程由任务超时与卡住检测限定预算。

---

## 2. 结构化矿井与路线构筑（拒绝 1×1 垂直盲挖）

地下采矿和楼梯矿道施工使用 `src/modules/navigation/route-planner.ts` 预先生成可校验的结构化路线，再交由统一执行器分步施工：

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
