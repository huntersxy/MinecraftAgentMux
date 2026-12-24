# 配置、环境变量与排错

[返回首页](../README.md) · [MCP 工具参考](tools.md) · [系统架构与路由](architecture.md) · [HeadlessMC 客户端](headlessmc.md)

> **历史/legacy 文档**：本页大部分内容（旧 CLI 委托、`MC_AGENT_TOOLSETS`、JSON 记忆与旧工具行为）描述 `src/legacy/` 入口，仅供迁移期查阅。新入口的启动方式为 `npm run db:start && npm start`（`node src/index.ts serve`，默认 `127.0.0.1:8767`），数据库由 `MC_AGENT_DATABASE_URL` 配置（默认 `postgresql://postgres@127.0.0.1:55432/mcagent`，连接失败即退出）；当前工具面见 [tools.md](tools.md)，新环境变量（`MC_AGENT_HOST/PORT/OWNER/DATABASE_URL/EMBEDDING_*` 等）以 [README](../README.md) 与 [architecture.md](architecture.md) 为准。`npm run doctor`、`npm run mcp:stdio`、`npm run cli` 仍走旧入口，待迁移。

## 1. HTTP 服务与 CLI 委托

在仓库根目录前台启动（新架构需先启动 PostgreSQL；以下 `src/legacy/index.js serve` 命令属于旧入口）：

```sh
# 新入口（推荐）
npm run db:start
npm start

# 旧入口（legacy，待迁移）
node src/legacy/index.js serve --port 8877
```

Windows 也可使用后台脚本（前台与后台二选一，PID 写入 `run/pids/`）：

```powershell
.\start-mcp.ps1 -Port 8767 -Toolsets all
.\stop-mcp.ps1
```

修改端口后，MCP 客户端连接 `http://127.0.0.1:8877/mcp`，CLI 通过 `--url` 指向同一服务：

```sh
node src/legacy/index.js status --url http://127.0.0.1:8877
node src/legacy/index.js probe --host 127.0.0.1 --port 25570 --no-login-probe --url http://127.0.0.1:8877
node src/legacy/index.js connect 127.0.0.1:25570 --username AgentBot --url http://127.0.0.1:8877
```

- `--host` / `--port` 指向 Minecraft 游戏服，`--url` 指向本地控制服务。
- 省略 `--url` 且默认服务未运行时，CLI 会在当前进程内执行（独立 `connect` 完成后即断开，传 `--stay` 保持至 Ctrl+C）。
- MCP、REST 与 CLI 均支持 `host:port`、独立 `host` + `port` 与 IPv6 `[::1]:25570`；端口省略默认 `25565`。

---

## 2. stdio 模式

由 MCP 客户端直接拉起独立 Node 进程（使用**绝对路径**，切勿经过会向 stdout 打印文本的包装脚本）：

```json
{
  "mcpServers": {
    "minecraft-agent-mux": {
      "command": "node",
      "args": ["C:/path/to/mc-agent/src/legacy/index.js", "mcp", "--stdio"]
    }
  }
}
```

stdio 进程拥有独立游戏连接，无需同时运行 `npm start`；但多个进程默认共享磁盘路由缓存与 `.hmc-home/`。

---

## 3. 按服务器配置（`config/servers.json`）

无配置文件时使用内置默认值。需要定制时，复制 [config/servers.example.json](../config/servers.example.json) 为 `config/servers.json`（已被 `.gitignore` 忽略，禁止在 JSON 中写注释）：

```json
{
  "defaults": {
    "mode": "auto",
    "username": "AgentBot",
    "auth": "offline"
  },
  "servers": {
    "127.0.0.1:25570": { "mode": "mineflayer", "version": "1.21.1" },
    "localhost": { "username": "LocalBot" }
  }
}
```

- **匹配顺序**：按小写 `host:port` → `host` → `*` 命中第一个条目（`localhost` 与 `127.0.0.1` 分别匹配）。
- **优先级**（高 → 低）：单次调用参数 > `servers` 对应条目 > JSON `defaults` > 环境变量 > 内置默认值。
- **合并规则**：`headlessmc.env`、`headlessmc.baritone` 及 `navigation.guard` / `scaffolding` / `pathfinder` 支持按字段覆盖，未声明字段保留默认。
- **结构化矿井参数**：`navigation.settings` 可预设 `routeShape`（`auto`/`ramp`/`spiral`）、`routeWidth`（1–3）、`routeHeadroom`（2–3）、`routeSearchRadius`（4–64）与 `protectRoutes`（默认 `true`），详见 [docs/navigation.md](navigation.md)。
- **协议端心跳超时（`keepAliveTimeoutMs`）**：默认 `null`（自动模式：以 `30000`ms 起步，若服务端在 `play` 阶段的 `keep_alive` 发包间隔超过基础值的 75%——例如安装了 `PacketFixer` 且 `timeout=120` 的模组服——会自动按观测间隔放宽，上限 `300000`ms）。也可在 `defaults` 或单服条目中显式指定 `1000`–`600000`（毫秒），或设为 `0` 禁用客户端超时断开（仍正常回复服务端 `keep_alive`）。
- **生效时机**：配置文件在进程启动时读取，修改后需重启服务。
- **多整合包隔离**：为不同 HeadlessMC 整合包指定独立 `headlessmcProfile` 与 `clientMods`（相对路径以仓库根目录为基准），详见 [docs/headlessmc.md](headlessmc.md)。
### 服务器模组与教程来源

新版 [服务端兼容模组](../compat-mod/README.md) 在注册表快照中提供实际加载的模组清单和部分书页。适配协议端自动读取。HeadlessMC 发现兼容标记或明确配置注册表地址后也会读取，保留客户端本身的注册表。`servers` 内的单服配置可以添加 `moddedRegistry`，例如 `{"url":"http://127.0.0.1:25595"}`。也支持 `port` 或 `snapshotFile`。旧快照仍可使用，未出现的模组只能视为未知。

`run/state/server-mods.json` 以服务器地址及端口为范围，保存最多 1000 条结构化模组提示。它们跨维度和重连复用，不参与坐标记忆与远程向量索引。更换注册表后，带旧快照标记的主动触发规则需重新确认。若同一地址改用另一套整合包，可通过 `forget_mod` 或 `remember_mod` 更正。

默认附带 [AE2 1.21.1 指南](https://guide.appliedenergistics.org/1.21.1/getting-started/) 的中文要点。可以在 `config/servers.json` 顶层追加其他模组的可信资料。只在显式请求 `online:true` 时读取预设的 HTTPS 页面，不跟随重定向，不发送聊天、任务和服务器地址。网络文章按纯文本抽取，不执行网页脚本。以下为配置格式示例，需替换示例域名。

```json
{
  "modGuides": [{
    "mod": "example",
    "name": "Example Machines",
    "aliases": ["示例机械"],
    "minecraft": "1.21.1",
    "root": "https://docs.example.org/manual/",
    "pages": [{
      "path": "starter/",
      "title": "机器入门",
      "topics": ["动力", "power"],
      "text": "先核对机器的供能面和电压等级。"
    }]
  }]
}
```

### 存档隔离和向量服务

世界事实、路线、工作站、箱子、路标、经验与危险点按服务器、存档和维度分别使用。协议端优先使用登录数据提供的存档标识。种子和世界信息相同的副本可能无法自动区分。真实客户端或服务端没有提供可靠标识时，系统使用当前连接的临时标识，重连后默认不沿用旧坐标。

需要让 Mineflayer 与 HeadlessMC 在同一存档中持续共享记忆时，请在对应服务器配置中设置固定的 `memoryWorldId`。更换存档时也要更换这个值。下面的配置仅作示例。

```json
{
  "servers": {
    "127.0.0.1:25565": { "memoryWorldId": "survival-a" }
  }
}
```

旧版未绑定存档的记录保留在原文件，不自动归入任何已识别存档。需要核对时，可以给查询明确传入 `allScopes: true`，确认归属后在当前存档重新记录。旧版已被覆盖的摘要无法从现有记录还原。

### 任务学习的存储与迁移

- `run/state/task-episodes.json` 保存最近的单次执行与报告，默认上限 2000 条，可通过 `memory.maxEpisodes` 或 `MC_AGENT_EPISODE_MAX` 调整（20 至 20000 条）。旧经历滚出保留范围后，已经提炼的成功率仍然有效。
- `run/state/experience-memory.json` 保存可复用经验、自动策略摘要和累计计数。默认上限 500 条。两类文件都按服务器、存档和维度筛选，容量上限按文件计算。
- 首次加载含记录的 v1 经验文件时，先保留 `experience-memory.json.v1.bak`，再按原记录 ID 导入现有历史。旧报告缺少执行验证，不纳入策略胜率。迁移前已被覆盖的尝试无法还原。备份独立于在线清理操作。
- 启用远程向量服务后，只有检索文档和查询词参与向量化。单次经历不会作为独立文档发送。Worker 报告中提炼到摘要的文字仍可能参与向量化。

- **经验记忆与检索**：状态目录下 `experience-memory.json` 保存 Worker 终态提炼的可复用经验与执行统计。默认使用本地词法 RAG；在 `servers.json` 的 `memory.embedding`（或环境变量）配置 OpenAI 兼容 `/embeddings` 地址即可启用远程 embedding 混合检索（本地 + 余弦相似度），远程失败自动降级为本地检索：
  ```json
  {
    "memory": {
      "maxExperiences": 500,
      "embedding": {
        "mode": "auto",
        "url": "https://api.example.com/v1/embeddings",
        "model": "text-embedding-3-small",
        "apiKey": "optional-bearer-token",
        "timeoutMs": 8000
      }
    }
  }
  ```
  `mode` 可为 `auto`（有 `url` 用远程，否则本地）、`local`（强制本地）或 `remote`；`url` 也可只写到 `/v1`，程序会自动补 `/embeddings`。

  两条检索路径共用配置。设置 `MC_AGENT_EMBEDDING_MODE=local` 可强制禁用所有 Embedding 请求，即使配置中保留了远程 URL。启用远程时，索引和查询可能发送任务、经验、世界事实、容器内容和事故摘要，请选择可信端点。Worker 自动检索最多等待 500 毫秒，然后使用本地结果。后台向量请求仍受各自的超时设置限制。


---

## 4. 环境变量一览

程序不自动加载 `.env`，请在启动终端或 MCP 客户端环境中配置（新实现见 [src/runtime/session/config.ts](../src/runtime/session/config.ts)；旧脚本仍使用 legacy 配置）：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MC_AGENT_SERVERS_FILE` | `config/servers.json` | 服务器配置文件路径（推荐绝对路径） |
| `MC_AGENT_HOST` / `MC_AGENT_PORT` | `127.0.0.1` / `8767` | HTTP / MCP / WebUI 监听地址与端口 |
| `MC_AGENT_TOOLSETS` | `all` | 逗号分隔的 MCP 工具集（`assistant`/`companion`/`companion_chat`/`companion_worker`/`compact`/`play`/`build`/`admin`/`all`/`readonly`） |
| `MC_AGENT_MODE` / `MC_AGENT_USERNAME` | `auto` / `AgentBot` | 默认连接模式与用户名 |
| `MC_AGENT_VERSION` / `MC_AGENT_AUTH` | 自动推断 / `offline` | 协议版本与认证方式（`microsoft` 仅 Mineflayer 尝试） |
| `MC_AGENT_LOGIN_PROBE` | `true` | 设为 `false` 跳过登录探测，仅做 Server List Ping |
| `MC_AGENT_PING_TIMEOUT_MS` / `MC_AGENT_PROBE_TIMEOUT_MS` | `5000` / `15000` | Ping 与登录探测超时（毫秒） |
| `MC_AGENT_KEEP_ALIVE_TIMEOUT_MS` | 空（自动） | 协议端 `keep_alive` 静默超时（毫秒）：留空自动以 30s 起步并随服务端发包间隔放宽；`1000`–`600000` 固定值；`0` 禁用客户端超时（仍回应心跳） |
| `MC_AGENT_RUN_DIR` | `run/` | 日志、状态、截图根目录 |
| `MC_AGENT_CACHE_FILE` / `MC_AGENT_CACHE_TTL_MS` | `run/state/server-cache.json` / `21600000` | 路由缓存文件与有效期（默认 6 小时） |
| `MC_AGENT_LOG_LEVEL` | `info` | 主程序日志级别 |
| `MC_AGENT_NAV_ENGINE` | `mcagent-a-star` | 两端统一使用项目内置 A*。旧值仍可读取，保留在 navigation.requestedEngine 供排查，不再切换执行器 |
| `MC_AGENT_NAV_DANGER_HEALTH` / `MC_AGENT_NAV_DROWNING_OXYGEN` | `10` / `6` | 低血与溺水导航熔断阈值 |
| `MC_AGENT_NAV_STUCK_MS` / `MC_AGENT_NAV_MAX_STUCK_RECOVERIES` | `6000` / `3` | 卡死判定时间与最大自救次数 |
| `MC_AGENT_HEADLESSMC_ENABLED` | `true` | 设为 `false` 彻底禁用 HeadlessMC 后端 |
| `MC_AGENT_HMC_HOME` / `MC_AGENT_HMC_RUNTIME` | `.hmc-home/` / `auto` | HeadlessMC 数据根目录与运行方式（`auto`/`exe`/`jar`） |
| `MC_AGENT_HMC_BIN` / `MC_AGENT_HMC_JAR` | `cache/headlessmc-mcp/...` | `headlessmc-mcp` 可执行文件或 JAR 路径 |
| `MC_AGENT_JAVA_HOME` / `MC_AGENT_JAVA25` | `JAVA_HOME` / `cache/jdk-25/...` | 游戏用 JDK 21 目录与 `jar` 运行时所需的 Java 25 |
| `MC_AGENT_HMC_VERSION` / `MC_AGENT_HMC_LOADER` / `MC_AGENT_HMC_PROFILE` | `1.21.1` / `neoforge` / `mc-agent-neoforge` | 真实客户端版本、加载器与 profile 名 |
| `MC_AGENT_HMC_JVM_ARGS` | `-Xms256M -Xmx1536M` | 真实客户端 JVM 内存参数 |
| `MC_AGENT_HMC_LAUNCH_TIMEOUT` / `MC_AGENT_HMC_CONNECT_TIMEOUT` | `600` / `180` | 客户端启动与连服超时（**单位：秒**） |
| `MC_AGENT_HMC_EXTRA_MODS` | 空 | 分号分隔的额外客户端模组 JAR 路径 |
| `MC_AGENT_BARITONE_BRIDGE_JAR` | `client-mods/baritone-bridge/build/mcagent_baritone_bridge-0.3.0.jar` | 客户端桥接模组 JAR 路径 |
| `MC_AGENT_BARITONE_ENABLED` / `MC_AGENT_BARITONE_INSTALL` | `false` / `false` | 可选旧版 Baritone 兼容开关（常规导航不再依赖 Baritone） |
| `MC_AGENT_EPISODE_MAX` | `2000` | 单次经历保留条数 |
| `MC_AGENT_EXPERIENCE_MAX` | `500` | 经验记忆最多保留条目数 |
| `MC_AGENT_EMBEDDING_MODE` | `auto` | 经验检索模式：`auto` / `local` / `remote` |
| `MC_AGENT_EMBEDDING_MODE` | `auto` | local 强制本地，auto 和 remote 需要有效 URL 才会发起远程请求 |
| `MC_AGENT_EMBEDDING_URL` | 空 | OpenAI 兼容 embedding 端点（如 `https://host/v1/embeddings`）；为空只用本地词法 RAG |
| `MC_AGENT_EMBEDDING_MODEL` | `text-embedding-3-small` | 远程 embedding 模型名 |
| `MC_AGENT_EMBEDDING_API_KEY` | 空 | 远程 embedding Bearer Token（可选） |
| `MC_AGENT_EMBEDDING_TIMEOUT_MS` | `8000` | 远程 embedding 请求超时（毫秒） |

---

## 5. 常见故障排查

| 现象 / 错误码 | 排查建议 |
| --- | --- |
| `status` 一直显示未连接 | 核对 `/healthz` 端口与 CLI `--url`，确认未混用 stdio、独立 CLI 与 HTTP 进程 |
| `SERVER_UNREACHABLE` | 检查游戏服地址与端口（切勿填成 MCP 的 8767）；Windows 绑定 `server-ip=127.0.0.1` 时避免用 `localhost` |
| 服务端更换模组后仍走旧模式 | 传 `forceProbe: true` 重新连接，或运行 `node src/legacy/index.js cache --clear` 清空路由缓存 |
| `HEADLESSMC_UNAVAILABLE` | 运行 `npm run doctor` 检查 JDK 21 与 `headlessmc-mcp` 路径，参考 [docs/headlessmc.md](headlessmc.md) |
| `UNSUPPORTED_BY_MODE` | 查看 `mc_status.capabilities` 与 [MCP 工具参考](tools.md)，确认当前后端是否支持该动作 |
| `NO_SAFE_ROUTE` | 查看返回中的逐方向拒绝原因（如流体、保护区、下落方块或未加载区块），可调整 `routeShape`/`routeSearchRadius` 或先用 `route_plan` 诊断 |
| `CONNECT_FAILED` 或超时 | 检查 `decision.evidence`、`error.details` 与 `run/logs/`；首次启动真实客户端需下载游戏资源，注意调大客户端超时 |
