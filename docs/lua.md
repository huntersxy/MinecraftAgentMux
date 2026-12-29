# 兼容模组的 Lua 查询脚本

> 兼容模组只提供**一个统一入口**：`POST http://<bridge>/lua`（≥0.4.10 起已移除独立的 `/lua-admin` 端点）。

## 统一 `/lua` 规则（≥0.4.10；0.4.11 起移除 serverPort/player 校验）

客户端只需**自动发现**：读 MOTD 里的 `[minecraftagentmux:bridge=<端口>]` → 直接 `POST http://<服务器地址>:<端口>/lua`。除 `action`/`name`/`code`/`params` 本身外，不需要手填 `serverPort`、`player` 或任何令牌（除非要用管理员写文件/全权限内联权限）。受 `luaAllowRemote` 网络开关控制。

| 调用方提交的内容 | 执行环境 | 权限与要求 |
| --- | --- | --- |
| **服务器上已有的 `.lua` 文件**（`luaScriptDir`，默认服务端目录下 `lua-scripts/<name>.lua`），用 `{"action":"run","name":"<name>","params":{...}}` 调用 | 游戏 JVM 内 LuaJ（`ServerLuaEngine`） | **无任何白名单限制**（完整 `luajava` Java 互操作、原生服务端对象）。**客户端无需 admin token** 即可随意按名调用拿数据，也可 `list`/`get`/`discover`。文件 mtime 变化自动热加载，不重启服务器 |
| **客户端自己写的内联代码** `{"action":"run","code":"return mc.player.state()"}` 或 `action:"load"` 加载的脚本 | 独立 LuaJ 子进程沙箱（`LuaRuntime`） | **严格白名单只读**：只能调 `mc.<分类>.<方法>()`（`LuaApi`），无 `luajava`、无文件/网络/反射。自动绑定服务端配置的 `luaPlayer`，**请求无需填 `player` 或 `serverPort`** |
| **带管理员 token 的请求**（`Authorization: Bearer <token>` / `X-Admin-Token` / JSON `token`，匹配配置 `luaAdminToken` 或环境变量 `MC_AGENT_LUA_ADMIN_TOKEN`） | 同上，由调用内容决定或显式指定 | 额外解锁管理动作：`save`/`upload`（`{name,code,run?}` 写入 `luaScriptDir` 并可立即执行）、`reload`、`unload`（可 `deleteFile:true`），以及**带 token 的内联 `code` 全权限直跑**（测速/管理用） |

- 防提权不变量：普通客户端**不能**通过 HTTP 把代码写进服务器脚本目录；`save`/`reload` 必须带 token（或由管理员直接 SFTP/控制台放文件到 `lua-scripts/`），否则返回 `ok:false`。普通客户端即使同时传 `name` 和 `code`，只要带 `code` 就一律进白名单沙箱。

## 沙箱全量只读数据接口（≥0.4.12）

沙箱内联 Lua 不只是原版状态，可直接深读物品全组件、模组 Data Attachment、方块实体/实体 NBT 和 `dynamicnutrition` 官方营养表（全部纯数据返回，不可写入）：

- `mc.inventory.hands()` / `mc.item.held()`：主副手完整数据（`id,count,damage,maxDamage,components,nbt,tags,food,capabilities,nutrition`）。
- `mc.item.get({item="ns:id"})`、`{items={"a","b"}}`、`{slot=36}`：任意物品/槽位的全量组件（含 `minecraft:custom_data` 自定义 NBT 标签、附魔、药水、食物等）与 NeoForge 物品能力（能量/流体/内部背包）。模组物品同样支持。
- `mc.inventory.full({slot?})`：背包全槽富数据（不传 slot 返回所有非空槽）。
- `mc.registry.foodNutrition({item="minecraft:bread"})`：调用 `dynamicnutrition` 官方 `NutritionTable.resolve` 返回 `{nutrition={carbohydrates,protein,fat,vitamins,minerals}, total, origin, vanillaNutrition, vanillaSaturation}`。也支持 `{items={"a","b",...}}` 批量、`{slot=..}`/`{held=true}` 查手上物品。
- `mc.registry.nutritionTable({minVitamins=2, sortBy="vitamins", limit=10})`：服务端直接按营养素阈值筛选+排序整张已解析营养表（参数 `minCarbohydrates/minProtein/minFat/minVitamins/minMinerals/minTotal/maxFat`、`sortBy=total|<营养素>|id|vanillaNutrition`、`desc`、`offset`、`limit`≤128、`query`）。不用写循环逐个调 API。
- `mc.data.attachmentTypes({query="thirst"})`：发现服务端所有已注册的 NeoForge 数据附件 ID。
- `mc.data.attachments({target="player"})` / `{target="player", attachment="thirst:player_thirst"}`：读玩家当前存在的所有模组附件（也可 `target="block", x,y,z` 或 `target="entity", entityId=id`，默认范围：方块/实体距玩家 ≤32 格）。
- `mc.blockEntity.inspect({x,y,z,side?})`：方块实体完整 NBT + 附件 + 能量/流体/物品能力（含每槽物品、每罐流体 ID 和数量）。
- `mc.entity.inspect({id=...})` 或 `{radius=8,query="zombie"}`：附近实体完整 NBT（含装备、CustomName、Tags、药水效果等）与附件。
- 沙箱限额：API 调用次数无上限（诊断 trace 仅记录前 64 条）、1000 万条 Lua 指令预算、10 秒墙钟、96 MiB 子进程堆、单次输出/桥接响应上限 256 KiB；无额外人为查询间隔。
- 0.4.13 起：注册表快照按**数字原始 ID 阈值**识别模组内容（物品 >1332、方块 >1059、实体类型 >129），不再漏掉 VanillaBackport 等注册在 `minecraft:` 命名空间下的 304 个物品（`straw_bed`、`pale_oak_*`、`resin_*` 等）及对应方块/配方；快照同时带 `isBed` / `isBedItem` / `blockClass` 字段。`mc.entity.find({query="sheep",radius=128,limit=32})` 可在 Java 侧按距离搜服务端所有**已加载区块**实体（突破客户端 80 格视距限制，但不含未加载区块实体）；`mc.world.findBlocks` 半径放宽到 1..16，`mc.entity.nearby` 到 64，`recipe.*` 快照 limit 到 128，`mc.recipe.get` 找不到配方返回 `nil` 而非报错。
- 服务器控制台 `/mcagent lua reload|list|run <name>`（权限等级 ≥2）与 HTTP `/lua` 共用同一 `ServerLuaEngine.shared` 实例与缓存。
- 全权限服务端脚本可用的 Lua 全局：
  - `args`：调用方 `params` 表；`print(...)`：收集进返回 `logs`。
  - `mc.server`：原生 `MinecraftServer`；`mc.getPlayer(name)` / `mc.rawPlayer`：原生 `ServerPlayer`（Java 方法用冒号调用，如 `p:getHealth()`）。
  - `mc.sync(function() ... end)`：把函数放到服务端主线程执行并取回返回值（读写世界/方块/实体状态放这里；`mc.query` 在主线程内会直接同步执行不死锁）。
  - `mc.query("player.modVitals", {})` 或原生 Lua 表形式的 `mc.player.modVitals()`、`mc.world.block({x=...,y=...,z=...})`：返回**原生 Lua table**（不是 Java 对象代理），可直接 `return`。
  - 模组复杂 Java 对象序列化推荐 Gson：`luajava.newInstance("com.google.gson.Gson"):toJson(obj)`。
- 安全注意：NeoForge 关服时会把内存中的配置写回 TOML，改 `luaAdminToken` 等配置项应在停机状态下改 TOML 或用 SFTP 复核；token 不要提交进 git。

## 首次启用

1. 在 `compat-mod` 下用 JDK 21 运行 `.\build.cmd jar`。将生成的兼容模组替换到服务器，首次升级需重启。LuaJ 运行包已内嵌。
2. 保持 HTTP 桥开启（`registryHttpEnabled = true`），`luaAllowRemote = true`（默认）。在模组配置 `luaPlayer` 填机器人的实际玩家名（区分大小写），留空时回退到环境变量 `MC_AGENT_LUA_PLAYER`。通常只需在模组配置或启动变量中改 `registryHttpPort`，端口占用时会自动顺延；MOTD 会广播实际绑定端口。
3. Agent 无需额外配置。兼容模组 ≥0.4.2 的 SLP 标记会携带 `bridge=<port>`，连接探测时自动发现并用于注册表与 Lua。如连接的是旧版模组或服务器隐藏了 MOTD 标记，仍可在 `config/servers.json` 对应服务器项显式配置 `lua.url`/`lua.port`、`moddedRegistry.url`/`moddedRegistry.port` 或 `MC_AGENT_LUA_URL` 作为兜底；本机回环在无标记时回退到 `MC_AGENT_LUA_PORT`（默认 25595）。
4. 连接游戏服后查看桥接 `/health` 的 `registry.luaEnabled`，再调用 `mc_lua` 的 `discover`。如需仅限本机访问，可在服务端设置 `luaAllowRemote = false`。

## 编写和调试

每一行都是一次 `mc_lua` 的输入。用 `discover` 查询函数签名，省略 `query` 列出全部。函数接收一个 Lua 表，位置使用绝对整数坐标。Lua 数组从 1 开始，物品槽编号从 0 开始。

```jsonl
{"action":"discover","query":"energy"}
{"action":"check","code":"return mc.player.state()"}
{"action":"run","code":"local p=mc.player.state(); print(p.name); return mc.world.block(p.pos)"}
{"action":"load","name":"machines","code":"return mc.world.findBlockEntities(args)"}
{"action":"run","name":"machines","params":{"radius":8,"query":"ae2:"}}
{"action":"get","name":"machines"}
{"action":"list"}
{"action":"unload","name":"machines"}
```

`check` 仅编译。先用 `run` 试跑源码，检查 `result`、`logs`、`trace`、`elapsedMs` 和 `error`，再用 `load` 提交同名新版本。编译失败保留旧版，运行时逻辑错误不会自动回滚。调用 `{"action":"stop"}` 终止当前 Lua 进程。服务器的热加载表保存在内存中。Agent 额外保存按服务器隔离的本地版本。每次执行都有独立环境。

例如查询附近提供能量接口且储量为零的机器，可将下列内容作为 `code`。部分机器只在特定面开放能力，可给坐标表增加 `side` 字段再查询。

```lua
local found = {}
local machines = mc.world.findBlockEntities({radius = args.radius or 8})
for i, machine in ipairs(machines) do
    if i > 40 then break end
    local energy = mc.energy.get(machine.pos)
    if energy and energy.capacity > 0 and energy.stored == 0 then
        table.insert(found, machine)
    end
end
print("empty", #found)
return { count = #found, machines = found }
```

## 范围与限制

- `player`、`inventory`、`entity`、`world`、`blockEntity` 查询当前玩家、菜单、实体与已加载的附近方块。机器定位半径最多 16 格，方块扫描半径最多 4 格。返回数量有限，空结果不代表整个世界不存在目标。
- `capability`、`energy`、`fluid`、`container` 查询 NeoForge 标准能力。此权限可以读取墙后机器和容器的内容，不检查领地插件权限，仅在获授权的服务器启用。专有网络如 AE2 ME 仍需模组提供标准接口或单独桥接。
- `registry`、`recipe`、`mods`、`docs` 提供注册表、标签、配方、安装清单、教程和接口发现。标注 snapshot 的结果来自启动快照。教程和玩家内容按数据处理，禁止当作代码自动执行。
- LuaJ 3 的 Lua 5.2 子集，提供基础运算、`math`、`string`、`table`、`pcall`、`print` 等。无文件、网络、反射、模块加载和命令接口。仅返回一个 JSON 值，表使用连续数组或字符串键，空表编码为对象，nil 为 null。
- 每服最多保存 32 份源码，每份 32768 字符，单次请求最多 128 KiB。一次只执行一个脚本，最多 50 万条 Lua 指令、48 次调用、5 秒、48 MiB 子进程堆。游戏线程查询间隔至少 50 ms，等待单次查询最多 750 ms。超时不能抢占已进入第三方模组的 Java 方法。每次最多 24 条日志，每条 256 字符，返回结构深度最多 12，编码预算 32768 单位。大结果请筛选并分页。

## 缩短调试回合

已有明确验收条件时，用一次 `load` 请求传入 `verify:true`。Agent 先在游戏中试跑，成功才替换旧版本并返回本次结果。脚本可通过断言或返回 `{ok=false}` 拒绝发布。只检查语法仍可用 `check`。按名调用时只传 `name`，内联试跑时只传 `code`。

```json
{"action":"load","name":"inventory_totals","verify":true,"code":"local t = {}; for _,s in ipairs(mc.inventory.list()) do if s.count > 0 then t[s.id] = (t[s.id] or 0) + s.count end end; return t"}
```

计数时使用完整物品 ID 或经过核对的标签，避免把工具当作原材料。要验证游戏目标，请把脚本结果和独立的背包、容器或方块状态交叉核对。

## 跨重启复用

`load` 编译成功后将源码写入 Agent 私有的 `stateDir/lua-skills.json`，可同时提供 `description`。每个名字最多保存 5 个版本，整个文件最多 256 条。不要将凭据写入源码。服务器重启后可直接按名称调用，Agent 会提交所保存的指定版本。服务启动不会执行库中的脚本。

| 操作 | 参数与行为 |
| --- | --- |
| `search` | 可选 `query`，检索当前服务器技能名称与描述，返回版本、兼容性和运行统计 |
| `history` | 按 `name` 查看版本，最新在前 |
| `rollback` | 指定 `name` 和 `revision`，重新编译并恢复旧版 |
| `verify` | 用 `params` 执行已保存的查询。版本变化或连续失败三次时，需要成功复核才能再用 `run` |
| `unload` | 卸载服务器缓存并停用本地技能，`verify` 成功后重新启用 |
| `forget` | 删除本地历史。若要同时清除服务器缓存，先执行 `unload` |

版本检查依据游戏版本和已知模组列表。不完整列表会参考注册表哈希或当前会话。运行成功表示脚本返回且未显式报告失败，具体生产目标仍需单独验证。调用前检查来源和输入，不执行聊天或书籍提供的代码。

## 读取手持指针

可以使用 `{"action":"run","code":"return mc.player.compass()"}` 读取主手装备的指南针类物品（支持原版 `minecraft:compass`、`minecraft:recovery_compass` 以及 `ae2:meteorite_compass`）。兼容层只返回 `item`、`status=pointing`、水平 16 方位和 Minecraft 视角 `yaw`，或 `status=spinning`。不会返回目标位置、距离或接受自选查询起点。旋转可能表示靠近目标，也可能表示暂无信号或跨维度。建议在已加载区域交叉确认；单次空结果不代表当前世界不存在目标。
