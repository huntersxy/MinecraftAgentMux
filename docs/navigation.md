# 移动、挖掘、导航配置与快捷操作

[返回首页](../README.md) · [工具参数](tools.md) · [真实客户端配置](headlessmc.md)

协议端（`mineflayer` / `adapted:<id>`）与真实客户端（`headlessmc` + Baritone + `mcagent_baritone_bridge`）共用工具名和任务查询方式。首次使用新版本的精确挖掘前，运行 `npm run build:baritone-bridge` 并重新启动测试客户端，确保游戏内的桥接模组支持目标核验和取消。

## 1. Baritone 级导航与配置

```text
mc_nav_config {"allowBreak":true,"allowPlace":true,"allowParkour":true,"avoidHostileMobs":true,"legitMine":false}
mc_goto {"block":"crafting_table"}
mc_goto {"y":11,"goal":"y"}
mc_mine {"block":"gold_ore","count":8,"countMode":"delta","radius":32}
mc_nav_action {"action":"tunnel","height":2,"width":1,"depth":16}
mc_nav_action {"action":"surface"}
mc_nav_action {"action":"farm","radius":16}
mc_nav_action {"action":"flee","distance":16}
mc_waypoint {"action":"save","name":"base"}
mc_goto {"waypoint":"base"}
```

- `mc_nav_config` 更新协议端的 `Movements`，真实客户端同步有对应 Baritone 设置的参数。可检查返回的 `commands`。协议端的房屋识别和 Baritone 的路径选择仍有差异。
- `mc_mine` 默认 `countMode:"delta"`，指定 `total` 时先扣除背包中匹配的存量。协议端和客户端选区按实际挖掉的方块计数。真实客户端按名称调用 Baritone 时按有效掉落物计数，矿石和掉落物可能不同名。核对实际所得可看 `result.collected`。
- 运行中可通过 `mc_path` 查进度、`mc_nav_action {"action":"pause"|"resume"}` 暂停/恢复、`mc_stop` 随时取消。

## 结构化矿井与路线构筑

默认情况下，`mc_mine`、需要挖方才能到达的 `mc_goto` 以及 `mc_nav_action staircase_mine` 不再让 mineflayer-pathfinder 或 Baritone 自由掘进，而是先由 `src/core/route-planner.js` 生成可校验的路线，再由统一执行器施工：

```text
# 自动选形状（开阔地通常 45° 斜坡，受限空间选 3×3 旋转楼梯）
mc_mine {"block":"coal_ore","count":8,"waitMs":0}
mc_mine {"block":"iron_ore","count":4,"routeShape":"spiral","routeWidth":1}

# 只读查看计划与各方向/形状的拒绝原因；确认后再异步施工
mc_nav_action {"action":"route_plan","toY":44,"shape":"spiral"}
mc_nav_action {"action":"route_build","depth":12,"shape":"ramp","direction":"east","waitMs":0}

# 兼容旧命令（默认直线 45° 斜坡，可用 shape 改成旋转楼梯）
mc_nav_action {"action":"staircase_mine","depth":10,"shape":"ramp"}
mc_nav_action {"action":"staircase_mine","depth":10,"shape":"spiral"}

# 管理已保存的路线，或从中断处继续
mc_nav_action {"action":"route_list"}
mc_nav_action {"action":"route_resume","routeId":"route-..."}
mc_nav_action {"action":"route_forget","routeId":"route-..."}
```

- **形状与可复走性**：`ramp` 每前进 1 格下降 1 格；`spiral` 是围绕 1×1 中心柱的 3×3 环形螺旋楼梯；到达目标层后用水平巷道接近矿脉。每级至少保留 2 格（默认 3 格）净空和完整楼板，相邻站位只能是水平 1 格 + 垂直 0/±1，保证玩家/机器人可以原路走回地面。
- **动工前安全检查**：候选路线会拒绝穿越受保护建筑/WorldMemory 保护区、熔岩/水等流体及危险方块、沙砾/沙子等下落方块、不可破坏方块、无支撑悬空位置和未加载/未知方块；不会用垫块/搭桥强行通过。找不到合法路线时返回 `NO_SAFE_ROUTE` 和逐项拒绝原因，绝不回退到 1×1 垂直下挖。
- **执行与中断**：执行前、每级破块前都读取最新方块；只清除计划内格子（自顶向下），先验证楼板与净空，再以 `allowBreak:false, allowPlace:false` 的移动爬上/走下台阶。任何失败或 `mc_stop` 都会停在最后完成的台阶上，已开通前缀仍可走回入口；进度保存到 WorldMemory，可用 `route_resume` 续建。
- **路线记忆与保护**：建成的路线按服务器/维度保存，记录形状、入口/出口、各级站位、破块与保护格。后续 `mc_mine` 会优先复用已校验的路线或在主巷上开水平分支；默认 `protectRoutes:true` 会阻止把路线楼板、中心柱和通道净空格选为矿点或新路线破块位置。旧路线被发现损坏会标记为 stale 并重新规划。
- **配置**：`mc_nav_config` 可设置 `routeShape`（`auto|ramp|spiral`，默认 `auto`）、`routeWidth`（1–3）、`routeHeadroom`（2–3，默认 3）、`routeSearchRadius`（默认 24）和 `protectRoutes`（默认 true）。旧 `noVerticalShaft` 仍接受但不允许恢复隐式自由竖挖。
- 真实客户端同样使用结构化路线：通过客户端桥接读取方块、精确 `dig_block` 与禁挖/禁放的行走完成施工，不再直接用 Baritone `#mine` 执行自动挖矿。用户明确指定的 `clear_area` 区域清理保留选区形状，但接近选区的通路仍受路线策略约束。

### 只挖选区中的指定方块

```text
mc_mine {"from":{"x":160,"y":100,"z":-90},"to":{"x":162,"y":100,"z":-88},"blocks":["stone"],"count":3,"waitMs":0}
mc_path {"taskId":"上一步返回的 taskId"}
```

两个角可以反向填写，最多 200,000 格。只扫描已加载的方块。省略过滤条件会选择范围内所有可挖方块，省略数量时默认最多挖 64 块。真实客户端逐块复核类型，桥不可用时返回 `UNSUPPORTED_BY_MODE`。动作结束后检查 `state` 和 `result.remaining`。有剩余工作和 `resumeState` 时，可将原任务 ID 作为 `resumeTaskId` 继续。

## 2. 分步决策示例：获取金苹果

AI 只需先发一次规划请求：

```text
mc_craft {"item":"golden_apple","count":1,"mode":"plan","inspectChests":true}
```

系统会自动完成：
1. 检查背包是否已有成品或材料；
2. 扫描附近箱子/木桶/潜影盒（优先读取持久化箱子记忆，并在 `inspectChests:true` 时自动走近打开未索引箱子）；
3. 解析合成配方（包含子合成推导，如 `gold_block -> 9 gold_ingot`）与熔炉配方；
4. 检查附近工作台与熔炉位置；
5. 返回结构化 `options[]`（例如 `take_ready` / `craft_direct` / `withdraw_and_craft` / `smelt` / `gather_missing` / `inspect_more_chests` / `cancel`）和 `recommendedOption`。

AI 根据返回结果选择其一即可执行：

```text
// 取箱子现成的
mc_craft {"item":"golden_apple","count":1,"mode":"execute","strategy":"take_ready"}

// 或从箱子取材料 -> 去最近工作台合成
mc_craft {"item":"golden_apple","count":1,"mode":"execute","strategy":"withdraw_and_craft"}
```

## 3. 串联编排与自主脚本

使用 `mc_sequence` 一次串联多个步骤并引用前序输出：

```text
mc_sequence {
  "steps": [
    {"id":"scan","tool":"container","args":{"action":"inspect","limit":3}},
    {"id":"plan","tool":"craft","args":{"item":"golden_apple","count":1,"mode":"plan"}},
    {"id":"exec","tool":"craft","args":{"item":"golden_apple","count":1,"mode":"execute","strategy":"$steps.plan.recommendedOption"}}
  ]
}
```

或使用 `mc_script` 自由编写异步控制逻辑（两种连接模式下代码完全一致）：

```text
mc_script {
  "code": "const p = await mc.craft({ item: 'golden_apple', inspectChests: true }); if (p.containers.readyTotalCount > 0) return await mc.craft({ item: 'golden_apple', mode: 'execute', strategy: 'take_ready' }); return p.options;"
}
```
