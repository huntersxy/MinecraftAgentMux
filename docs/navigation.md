# 移动、挖掘、导航配置与快捷操作

[返回首页](../README.md) · [工具参数](tools.md) · [真实客户端配置](headlessmc.md)

无论连接方式是协议端（`mineflayer` / `adapted:<id>`）还是真实客户端（`headlessmc` + Baritone + `mcagent_baritone_bridge`），以下导航和快捷操作均使用**相同的工具名、参数和返回结构**。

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

- `mc_nav_config` 可随时读取或热更新破坏/搭桥/跑酷/疾跑/开门/最大落差/危险与敌对生物规避/合法挖矿/自动换工具等参数；协议端直接更新 pathfinder `Movements`，真实客户端自动发送对应 Baritone `#set` 指令。
- `mc_mine` 默认使用 `countMode: "delta"`（再挖 N 个），在两种模式下语义一致；也支持坐标单点挖掘与 `from`/`to` 区域清空。
- 运行中可通过 `mc_path` 查进度、`mc_nav_action {"action":"pause"|"resume"}` 暂停/恢复、`mc_stop` 随时取消。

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
