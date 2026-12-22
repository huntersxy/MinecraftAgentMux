# 配置与排错

[返回首页](../README.md) · [工具参考](tools.md) · [路由规则](architecture.md)

## HTTP

在项目根目录运行 `npm start`。Windows 也可以用 `.\start-mcp.ps1 -Port 8767` 后台启动，用 `.\stop-mcp.ps1` 停止。前台和后台二选一，后台进程信息写入 `run/pids/`。

修改端口时，CLI 也要指向相同的服务。分别在两个终端运行：

```sh
node src/index.js serve --port 8877
```

```sh
node src/index.js status --url http://127.0.0.1:8877
```

MCP 客户端填 `http://127.0.0.1:8877/mcp`，CLI 的 `--url` 填基础地址。HTTP 会话共享同一个游戏连接。`/healthz` 仅反映服务状态，不能证明玩家已进服。

`probe` 和 `connect` 的 `--host`、`--port` 指游戏服。`--url` 单独指定本地控制服务。下面两条命令指向同一个游戏服，第一条只做 Ping，第二条使用运行中的服务进服。

```sh
node src/index.js probe --host 127.0.0.1 --port 25570 --no-login-probe --url http://127.0.0.1:8877
node src/index.js connect 127.0.0.1:25570 --username AgentBot --url http://127.0.0.1:8877
```

省略 `--url` 且默认服务拒绝连接时，CLI 会在本进程中执行。独立的 `connect` 输出结果后就断开，`--stay` 可保持到 Ctrl+C。指定了 `--url`、请求超时或收到无效响应时，CLI 会报告失败，避免重复提交动作。后续命令需要共享状态时，请先启动 HTTP 服务。

MCP、REST 和 CLI 都支持独立的主机与端口或 `host:port`。IPv6 带端口时使用 `[::1]:25570`。端口省略时默认为 25565，端口无效或两种写法互相冲突时返回 `INVALID_ARGS`。

## stdio

让 MCP 客户端直接启动 Node。按客户端要求填写以下配置，把路径改成实际的**绝对路径**。不要通过会向标准输出打印提示的外层脚本启动。

```json
{
  "mcpServers": {
    "minecraft-agent-mux": {
      "command": "node",
      "args": ["C:/projects/mc-agent/src/index.js", "mcp", "--stdio"]
    }
  }
}
```

该进程拥有独立的游戏连接，无需同时运行 `npm start`。多个进程默认仍共享磁盘缓存及 HeadlessMC 目录。

## 按服务器配置

无配置文件时使用内置值。需要定制时，从[示例](../config/servers.example.json)复制为 `config/servers.json`，保留需要的条目。该文件已忽略，已有配置无需覆盖。示例里的域名和模组路径仅作占位。

```json
{
  "defaults": { "mode": "auto", "username": "AgentBot", "auth": "offline" },
  "servers": {
    "127.0.0.1:25570": { "mode": "mineflayer", "version": "1.21.1" },
    "localhost": { "username": "LocalBot" }
  }
}
```

- 查找顺序为小写 `host:port`、`host`、`*`，只取第一个命中的对象。`localhost` 与 `127.0.0.1` 分开匹配。
- 对 `mode`、`username`、`version`、`auth`，优先级从高到低为调用参数、服务器条目、JSON 的 `defaults`、环境变量、内置值。未指定版本时从 Ping 推断。`headlessmc` 的 JSON 同名字段也会覆盖环境变量。`headlessmc.env`、`headlessmc.baritone` 及导航的 `guard`、`scaffolding`、`pathfinder` 支持按字段覆盖，其余字段保留默认值。
- 导航的 `navigation.settings` 还可配置结构化矿井参数：`routeShape`（`auto`/`ramp`/`spiral`）、`routeWidth`（1–3）、`routeHeadroom`（2–3）、`routeSearchRadius`（4–64）和 `protectRoutes`（默认 true）。详细含义和 `NO_SAFE_ROUTE` 处理见[导航文档](navigation.md)。
- 配置在启动时读取，改完需重启对应进程。JSON 解析失败会在标准错误输出警告并使用默认配置。不要在 JSON 中放注释。
- `auth: "microsoft"` 仅供 Mineflayer 尝试。自动探测使用离线账号，可能先被在线服拒绝。在线登录未完成端到端验证。
- 为不同整合包设置独立的 `headlessmcProfile`。`clientMods` 中的相对路径从仓库根目录计算，只指定信任的 JAR。见 [HeadlessMC 配置](headlessmc.md)。

## 环境变量

在启动服务的终端或 MCP 客户端环境里设置。程序不自动加载 `.env`。完整字段见 [src/config.js](../src/config.js)。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MC_AGENT_SERVERS_FILE` | `config/servers.json` | 指定另一份配置，推荐用绝对路径 |
| `MC_AGENT_HOST` / `MC_AGENT_PORT` | `127.0.0.1` / `8767` | HTTP 监听地址和端口 |
| `MC_AGENT_MODE` / `MC_AGENT_USERNAME` | `auto` / `AgentBot` | 默认模式和用户名 |
| `MC_AGENT_VERSION` / `MC_AGENT_AUTH` | 自动 / `offline` | 协议版本和认证方式 |
| `MC_AGENT_LOGIN_PROBE` | `true` | 设为 `false` 可跳过常规登录探测，见[缓存重试说明](architecture.md) |
| `MC_AGENT_PING_TIMEOUT_MS` / `MC_AGENT_PROBE_TIMEOUT_MS` | `5000` / `15000` | 状态查询与登录探测超时 |
| `MC_AGENT_RUN_DIR` | `run/` | 主程序日志、状态、截图目录，辅助脚本仍可能使用固定目录 |
| `MC_AGENT_CACHE_FILE` / `MC_AGENT_CACHE_TTL_MS` | `run/state/server-cache.json` / `21600000` | 路由缓存位置和有效期（6 小时） |
| `MC_AGENT_LOG_LEVEL` | `info` | 主程序日志级别 |

## 常见问题

| 现象 | 排查步骤 |
| --- | --- |
| `status` 总是未连接 | 检查 `/healthz` 和 CLI 的端口。确认没有混用 stdio、独立 CLI 和 HTTP 进程。 |
| `SERVER_UNREACHABLE` | 核对游戏服地址、端口和状态查询是否可用。不要把 MCP 端口当成游戏端口。 |
| 换了服务端模组仍选旧模式 | `node src/index.js connect 127.0.0.1:25565 --force-probe` 重新探测，或用 `node src/index.js cache --clear` 清空所有路由记录。 |
| `HEADLESSMC_UNAVAILABLE` | 检查 `npm run doctor` 的路径和 [HeadlessMC 安装](headlessmc.md)。只需协议机器人时先确认目标服允许它登录。 |
| `UNSUPPORTED_BY_MODE` | 对照 `mc_status.capabilities` 和[工具表](tools.md)检查当前后端。 |
| `CONNECT_FAILED` 或超时 | 查看 `decision.evidence`、`error.details` 和 `run/logs/`。首次启动真实客户端可能需要下载依赖，注意 MCP 客户端自身超时。 |
