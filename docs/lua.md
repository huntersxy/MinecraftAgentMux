# 兼容模组的 Lua 查询脚本

`mc_lua` 让 Agent 在本机 NeoForge 服务器上组合查询、调试和热替换脚本。脚本可以找到没电的机器、筛选背包材料、核对配方和读取模组教程。实际操作继续使用 `mc_inventory`、`mc_container`、`mc_mine` 等已有工具。

## 首次启用

1. 在 `compat-mod` 下用 JDK 21 运行 `.\build.cmd testLua jar`。将生成的兼容模组替换到服务器，首次升级需重启。LuaJ 运行包已内嵌。
2. 保持注册表 HTTP 服务开启。建议将 `registryHttpBind` 设为 `127.0.0.1`。服务器进程设置 `MC_AGENT_LUA_PLAYER` 为机器人的实际玩家名（区分大小写），并设置 `MC_AGENT_LUA_TOKEN`。令牌使用 32–128 位随机字母、数字、下划线或短横线。两个变量缺一时脚本入口关闭。
3. Agent 进程设置相同的 `MC_AGENT_LUA_TOKEN`。如注册表端口有调整或发生冲突，将 `MC_AGENT_LUA_PORT` 设为实际的本机 HTTP 端口，默认 25595。不要把令牌放进工具参数、脚本或仓库。两个进程若从同一 PowerShell 会话启动，可在启动前运行以下命令，独立启动时通过各自的私密环境配置传入同一个值。

```powershell
$env:MC_AGENT_LUA_PLAYER = 'AgentBot'
$env:MC_AGENT_LUA_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

4. 使用本地地址连接游戏服，例 `127.0.0.1:25565`。查看注册表 `/health` 的 `registry.luaEnabled`，再调用 `mc_lua` 的 `discover`。两种后端都使用同一本机入口，服务端核对游戏端口和玩家名。Agent 固定请求 IPv4 回环地址，不跟随重定向。仅向可信调用方开放 Agent 服务，能调用该工具的人可使用已配置的权限。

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

`check` 仅编译。先用 `run` 试跑源码，检查 `result`、`logs`、`trace`、`elapsedMs` 和 `error`，再用 `load` 提交同名新版本。编译失败保留旧版，运行时逻辑错误不会自动回滚。调用 `{"action":"stop"}` 终止当前 Lua 进程。脚本只保存在本次服务器运行的内存中，每次执行都有独立环境。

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
