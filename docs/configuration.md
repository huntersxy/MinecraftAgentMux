# 配置、环境变量与排错

[返回首页](../README.md) · [MCP 工具参考](tools.md) · [系统架构与路由](architecture.md) · [HeadlessMC 客户端](headlessmc.md)

当前入口为 `node src/index.ts serve`（默认监听 `http://127.0.0.1:8767`），持久化数据库为内置 `node:sqlite`（默认 `run/mcagent.sqlite`，可通过 `MC_AGENT_SQLITE_PATH` 覆盖）。工具契约见 [tools.md](tools.md)。

## 1. 服务启动与 MCP 接入

在仓库根目录启动 HTTP/MCP 服务（内置 SQLite 自动建表，无需外部数据库）：

```sh
npm start
```

开发热更新（进程内重载 `src/`、`config/`，不重启服务）：

```sh
npm run start:watch
```

后台启停脚本（PID 写入 `run/pids/`）：

```sh
node scripts/start-mcp.mjs --port 8767
node scripts/stop-mcp.mjs
```

MCP 客户端通过 Streamable HTTP 连接同一服务：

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

- 命令行参数（如 `--port 3000`）优先于环境变量 `MC_AGENT_HOST`、`MC_AGENT_PORT`。
- 控制接口默认无鉴权，请保持仅监听本机回环地址。

---

## 2. 按服务器配置（`config/servers.json`）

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
- **协议端心跳超时（`keepAliveTimeoutMs`）**：默认 `null`（自动模式：以 `30000`ms 起步，若服务端在 `play` 阶段的 `keep_alive` 发包间隔超过基础值的 75%——例如安装了 `PacketFixer` 的模组服——会自动按观测间隔放宽，上限 `300000`ms）。也可显式指定 `1000`–`600000`（毫秒），或设为 `0` 禁用客户端超时断开（仍正常回复 `keep_alive`）。
- **生效时机**：配置文件在进程启动时读取，修改后需重启服务。
- **多整合包隔离**：为不同 HeadlessMC 整合包指定独立 `headlessmcProfile` 与 `clientMods`（相对路径以仓库根目录为基准），详见 [docs/headlessmc.md](headlessmc.md)。

### 服务器模组与教程来源

[服务端兼容模组](../compat-mod/README.md) 在注册表快照中提供实际加载的模组清单和部分书页。适配协议端自动读取；HeadlessMC 发现兼容标记或明确配置注册表地址后也会读取。`servers` 内的单服配置可添加 `moddedRegistry`，例如 `{"url":"http://127.0.0.1:25595"}`，也支持 `port` 或 `snapshotFile`。

默认附带 [AE2 1.21.1 指南](https://guide.appliedenergistics.org/1.21.1/getting-started/) 的中文要点，也可在 `config/servers.json` 顶层追加其他模组的可信资料：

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

### 存档隔离与向量检索

世界事实、路线、工作站、箱子、路标、经验与危险点按服务器、存档和维度作用域隔离（`serverKey | dimension [| worldId]`）。需要让 Mineflayer 与 HeadlessMC 在同一存档中持续共享记忆时，可在对应服务器配置中设置固定的 `memoryWorldId`：

```json
{
  "servers": {
    "127.0.0.1:25565": { "memoryWorldId": "survival-a" }
  }
}
```

经验记忆默认使用本地词法 RAG（BM25 + 中英文分词）；在 `servers.json` 的 `memory.embedding` 或环境变量中配置 OpenAI 兼容 `/embeddings` 地址即可启用远程向量混合检索，远程失败自动降级为本地检索：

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

设置 `MC_AGENT_EMBEDDING_MODE=local` 可强制禁用远程 Embedding 请求。

---

## 3. 环境变量一览

程序不自动加载 `.env`，请在启动终端或 MCP 客户端环境中配置（实现见 [src/runtime/session/config.ts](../src/runtime/session/config.ts)，示例见 [`.env.example`](../.env.example)）：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MC_AGENT_SQLITE_PATH` | `run/mcagent.sqlite` | SQLite 数据库文件路径（使用 Node 内置 `node:sqlite`） |
| `MC_AGENT_SERVERS_FILE` | `config/servers.json` | 服务器配置文件路径（推荐绝对路径） |
| `MC_AGENT_HOST` / `MC_AGENT_PORT` | `127.0.0.1` / `8767` | HTTP / MCP / WebUI 监听地址与端口 |
| `MC_AGENT_MODE` / `MC_AGENT_USERNAME` | `auto` / `AgentBot` | 默认连接模式与用户名 |
| `MC_AGENT_VERSION` / `MC_AGENT_AUTH` | 自动推断 / `offline` | 协议版本与认证方式（`microsoft` 仅 Mineflayer 尝试） |
| `MC_AGENT_LOGIN_PROBE` | `true` | 设为 `false` 跳过登录探测，仅做 Server List Ping |
| `MC_AGENT_PING_TIMEOUT_MS` / `MC_AGENT_PROBE_TIMEOUT_MS` | `5000` / `15000` | Ping 与登录探测超时（毫秒） |
| `MC_AGENT_KEEP_ALIVE_TIMEOUT_MS` | 空（自动） | 协议端 `keep_alive` 静默超时（毫秒）：留空自动以 30s 起步并随服务端发包间隔放宽；`1000`–`600000` 固定值；`0` 禁用客户端超时 |
| `MC_AGENT_RUN_DIR` | `run/` | 日志、状态、截图根目录 |
| `MC_AGENT_CACHE_FILE` / `MC_AGENT_CACHE_TTL_MS` | `run/state/server-cache.json` / `21600000` | 路由缓存文件与有效期（默认 6 小时） |
| `MC_AGENT_LOG_LEVEL` | `info` | 主程序日志级别 |
| `MC_AGENT_NAV_ENGINE` | `mcagent-a-star` | 两端统一使用项目内置 A* |
| `MC_AGENT_NAV_DANGER_HEALTH` / `MC_AGENT_NAV_DROWNING_OXYGEN` | `10` / `6` | 低血与溺水导航熔断阈值 |
| `MC_AGENT_NAV_STUCK_MS` / `MC_AGENT_NAV_MAX_STUCK_RECOVERIES` | `6000` / `3` | 卡死判定时间与最大自救次数 |
| `MC_AGENT_HEADLESSMC_ENABLED` | `true` | 设为 `false` 禁用 HeadlessMC 后端 |
| `MC_AGENT_HMC_HOME` / `MC_AGENT_HMC_RUNTIME` | `.hmc-home/` / `auto` | HeadlessMC 数据根目录与运行方式（`auto`/`exe`/`jar`） |
| `MC_AGENT_HMC_BIN` / `MC_AGENT_HMC_JAR` | `cache/headlessmc-mcp/...` | `headlessmc-mcp` 可执行文件或 JAR 路径 |
| `MC_AGENT_JAVA_HOME` / `MC_AGENT_JAVA25` | `JAVA_HOME` / `cache/jdk-25/...` | 游戏用 JDK 21 目录与 `jar` 运行时所需的 Java 25 |
| `MC_AGENT_HMC_VERSION` / `MC_AGENT_HMC_LOADER` / `MC_AGENT_HMC_PROFILE` | `1.21.1` / `neoforge` / `mc-agent-neoforge` | 真实客户端版本、加载器与 profile 名 |
| `MC_AGENT_HMC_JVM_ARGS` | `-Xms256M -Xmx1536M` | 真实客户端 JVM 内存参数 |
| `MC_AGENT_HMC_LAUNCH_TIMEOUT` / `MC_AGENT_HMC_CONNECT_TIMEOUT` | `600` / `180` | 客户端启动与连服超时（**单位：秒**） |
| `MC_AGENT_HMC_EXTRA_MODS` | 空 | 分号分隔的额外客户端模组 JAR 路径 |
| `MC_AGENT_CLIENT_BRIDGE_JAR` | `client-mods/client-bridge/build/mcagent_client_bridge-0.3.0.jar` | 客户端桥接模组 JAR 路径（兼容旧变量名 `MC_AGENT_BARITONE_BRIDGE_JAR`） |
| `MC_AGENT_EPISODE_MAX` / `MC_AGENT_EXPERIENCE_MAX` | `2000` / `500` | 单次经历与经验记忆保留上限 |
| `MC_AGENT_EMBEDDING_MODE` | `auto` | 经验检索模式：`auto` / `local` / `remote`（`local` 强制本地） |
| `MC_AGENT_EMBEDDING_URL` | 空 | OpenAI 兼容 embedding 端点（如 `https://host/v1/embeddings`） |
| `MC_AGENT_EMBEDDING_MODEL` | `text-embedding-3-small` | 远程 embedding 模型名 |
| `MC_AGENT_EMBEDDING_API_KEY` | 空 | 远程 embedding Bearer Token（可选） |
| `MC_AGENT_EMBEDDING_TIMEOUT_MS` | `8000` | 远程 embedding 请求超时（毫秒） |

SQLite 的单次经历上限仍是整个数据库的全局上限，而不是每个作用域分别保留。正常追加仅需通过时间索引定位待淘汰的最旧记录；同一时间戳仍使用 JavaScript 原有的 ID 排序与稳定扫描顺序处理，不改变保留规则。旧数据库自动增加可空时间缓存字段和索引，在首次保留清理时按需回填；旧版本写入的数据仍可读取和回填。无法安全缓存的旧时间格式或索引初始化失败时沿用原保留逻辑，避免因优化而丢失持久记忆。

---

## 4. 常见故障排查

| 现象 / 错误码 | 排查建议 |
| --- | --- |
| `status` 一直显示未连接 | 核对 `/healthz` 端口与 MCP 客户端 URL，确认服务已启动且调用 `mc_connect` 或 `POST /api/session/connect` |
| `SERVER_UNREACHABLE` | 检查游戏服地址与端口（切勿填成 MCP 的 8767）；Windows 绑定 `server-ip=127.0.0.1` 时避免用 `localhost` |
| 服务端更换模组后仍走旧模式 | 调用 `mc_connect` 时传入 `forceProbe: true` 强制重新探测 |
| `HEADLESSMC_UNAVAILABLE` | 检查 JDK 21 与 `headlessmc-mcp` 路径配置，参考 [docs/headlessmc.md](headlessmc.md) |
| `UNSUPPORTED_BY_MODE` | 查看 `mc_status.capabilities` 与 [MCP 工具参考](tools.md)，确认当前后端是否支持该动作 |
| `NO_SAFE_ROUTE` | 查看返回中的逐方向拒绝原因（如流体、保护区、下落方块或未加载区块），调整路线参数或位置后重试 |
| `CONNECT_FAILED` 或超时 | 检查 `decision.evidence`、`error.details` 与 `run/logs/`；首次启动真实客户端需下载游戏资源，注意调大客户端超时 |
| 地图/记忆重启后丢失 | 检查启动日志是否有 `using in-memory repositories` 警告，确认 `MC_AGENT_SQLITE_PATH`（默认 `run/mcagent.sqlite`）目录可写 |
