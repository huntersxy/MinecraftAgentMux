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
