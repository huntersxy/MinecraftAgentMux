# yxsj-panel-cli

游戏世界 / YxSJCloud 面板的独立命令行工具，与主项目 `MinecraftAgentMux` 的运行时代码、依赖和配置完全隔离。目录内自带独立的 `package.json`、入口脚本、测试与凭据配置。

> 本工具面向当前已授权的游戏面板与服务器。`config.local.json` 中的面板 API Key、SFTP 账号密码按你的要求直接硬编码在本机，并已在 `.gitignore` 中排除，不会进入 git。

## 安装与运行

```powershell
cd tools/yxsj-panel-cli
npm install

# 方式一：直接运行
node bin/yxsj-panel.mjs --help

# 方式二：Windows 批处理入口
.\bin\yxsj-panel.cmd --help

# 可选：注册全局命令 yxsj-panel
npm link
yxsj-panel --help
```

需要 Node.js 22+。唯一运行依赖是 `ssh2`（用于 SFTP 直连）。

## 凭据配置

配置文件默认位于本目录的 `config.local.json`，当前机器已经写入硬编码凭据。格式参考 [config.example.json](config.example.json)：

```json
{
  "baseUrl": "https://www.yxsjcloud.com",
  "apiKey": "面板 Client API Key",
  "defaultServer": "841574ee",
  "sftp": {
    "host": "n2-27.yxsjmc.cn",
    "port": 2423,
    "username": "SFTP 用户名",
    "password": "SFTP 密码"
  }
}
```

- `defaultServer` 可填服务器短 ID（identifier）、完整 UUID 或完整服务器名称。
- 可用 `--config <路径>` 或环境变量 `YXSJ_PANEL_CONFIG` 指定其他配置文件。
- 不要把 `config.local.json` 加入 git；本目录 `.gitignore` 已忽略 `config.local.json`、`*.local.json`、`node_modules/` 与 `*.log`。
- API Key 需要具备面板 Client API 相应权限；SFTP 命令需要 `sftp` 配置段。

## 命令

通用选项：`--server <ID|名称|UUID>`、`--config <路径>`、`--json`、`-h/--help`、`-V/--version`。所有列表/状态类命令都支持 `--json` 便于脚本处理。

### 服务器与监控

```powershell
yxsj-panel servers                              # 列出账号下的服务器
yxsj-panel info                                 # 服务器详情、限制、端口、SFTP、变量
yxsj-panel status                               # 实时状态、内存/CPU/磁盘、网络、运行时间
yxsj-panel activity --limit 20                  # 最近面板操作记录
yxsj-panel network                              # 网络端口分配（只读）
yxsj-panel account                              # 当前面板账号信息
```

### 电源与实例

```powershell
yxsj-panel power start --wait                   # 启动并等待 running
yxsj-panel restart --wait                       # 重启并等待 running
yxsj-panel stop --wait                          # 正常停止并等待 offline
yxsj-panel kill --yes                           # 强制停止（必须显式确认）
yxsj-panel wait --state running --timeout 180   # 等待指定状态
```

### 控制台、日志与启动配置

```powershell
yxsj-panel command list                         # 向控制台发送命令
yxsj-panel command --server 841574ee mcagent status
yxsj-panel logs --tail 100                      # 读取 logs/latest.log 最后 100 行
yxsj-panel logs --follow                        # 轮询跟踪日志，Ctrl+C 停止
yxsj-panel startup                              # 启动命令 + 启动变量
yxsj-panel startup set OPT_ARGS ""              # 修改可编辑的启动变量
yxsj-panel image                                # 列出可用 Java 运行镜像
yxsj-panel image set "Java 21"                  # 按显示名或完整镜像名切换镜像
```

### 面板文件 API

```powershell
yxsj-panel files ls /mods
yxsj-panel files read /server.properties
yxsj-panel files write /config/test.txt --from .\test.txt
yxsj-panel files upload .\test.txt /config
yxsj-panel files download /logs/latest.log .\latest.log
yxsj-panel files mkdir /backup-test
yxsj-panel files rename /a.txt /b.txt
yxsj-panel files rm /b.txt --yes
```

说明：面板上传接口是单次签名 URL；CLI 会用新的签名每次上传，并把目标目录正确拼到签名地址的 `directory` 查询参数。较大的文件或批量上传建议使用 SFTP。

### SFTP 直连

```powershell
yxsj-panel sftp ls /
yxsj-panel sftp stat /server.properties
yxsj-panel sftp get /logs/latest.log .\latest.log
yxsj-panel sftp put .\local.jar /mods/local.jar
yxsj-panel sftp mkdir /backup-test
yxsj-panel sftp rm /backup-test --recursive --yes
```

SFTP 的 `put` 会自动创建远端父目录，并在上传后校验本地/远端字节数；`get` 会自动创建本地父目录。

## 安全与限制

- `kill`、`files rm`、`sftp rm` 均需要 `--yes`；默认不会输出 API Key 或 SFTP 密码。
- 当前 `network` 为只读端口列表，未包含修改备注/新增分配等写操作；也未包含备份、数据库、子用户管理。
- `files upload` 仅支持单个普通文件；批量/超大文件请使用 `sftp put` 或外部同步工具。

## 测试

```powershell
npm test
```

单元测试使用 mock `fetch`，不依赖真实面板或服务器，也不会读取或输出 `config.local.json`，覆盖配置校验、面板 API 请求格式、文件/命令/启动变量/镜像端点和 CLI 参数入口。
