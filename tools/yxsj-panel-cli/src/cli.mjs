import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.mjs";
import { PanelClient, cleanRemotePath } from "./panel-client.mjs";
import { formatBytes, formatUptime, formatTime, formatTable, truncate, printJson } from "./format.mjs";

const VERSION = "1.0.0";

const HELP = `yxsj-panel ${VERSION} — 游戏世界 / YxSJCloud 面板独立 CLI

用法:
  yxsj-panel <命令> [参数] [选项]

通用选项:
  --server <id|名称|UUID>   指定服务器（默认使用 config.local.json 的 defaultServer）
  --config <路径>           指定配置文件（默认 tools/yxsj-panel-cli/config.local.json）
  --json                    输出 JSON（适合脚本处理）
  -h, --help                显示帮助
  -V, --version             显示版本

服务器与监控:
  servers                         列出账号下的所有服务器
  info [服务器]                   查看服务器详情（限制、分配、SFTP、变量等）
  status [服务器]                 查看实时状态、资源、在线人数与运行时间
  activity [服务器] [--limit N]   查看面板操作记录（默认最近 20 条）
  network [list] [服务器]         查看网络端口分配
  account                         查看当前面板账号信息

电源与实例:
  power <start|stop|restart|kill> [服务器] [--wait]
                                  发送电源信号；kill 需要 --yes；--wait 等待状态稳定
  start|stop|restart [服务器]      power 的快捷别名
  kill [服务器] --yes             强制停止服务器
  wait [服务器] [--state running|offline|starting|stopping] [--timeout 180] [--interval 3]
                                  等待服务器进入指定状态

控制台与配置:
  command [--server 服务器] <控制台命令...>
                                  向面板控制台发送命令（例如 command list）
  logs [服务器] [--tail N] [--follow] [--file logs/latest.log]
                                  读取 latest.log；--follow 持续跟踪（Ctrl+C 停止）
  startup [服务器]                查看启动命令与变量
  startup set <变量名> <值> [服务器]
                                  修改可编辑的启动变量
  image [list] [服务器]           列出可选运行镜像
  image set <镜像|显示名> [服务器]  切换 Java 运行镜像（如 Java 21）

文件（通过面板 API）:
  files ls [目录] [--server 服务器]
  files read <远端文件>           读取文本文件
  files write <远端文件> (--from <本地文件> | --stdin)
  files upload <本地文件> [远端目录]
  files download <远端文件> [本地路径]
  files mkdir <远端目录>
  files rm <远端路径...> --yes    删除文件或目录（需确认）
  files rename <原路径> <新路径>

SFTP 直连（使用配置中的 sftp 段）:
  sftp ls [远端目录]
  sftp stat <远端路径>
  sftp get <远端文件> [本地路径]
  sftp put <本地文件> <远端路径>
  sftp mkdir <远端目录>
  sftp rm <远端路径> --yes [--recursive]

示例:
  yxsj-panel servers
  yxsj-panel status
  yxsj-panel logs --tail 100
  yxsj-panel restart --wait
  yxsj-panel command --server 841574ee mcagent status
  yxsj-panel files ls /mods
  yxsj-panel files write /config/test.txt --from ./test.txt
  yxsj-panel sftp ls /
  yxsj-panel sftp get /mcagent-registry-snapshot.json ./mcagent-registry-snapshot.json
`;

const OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
  json: { type: "boolean" },
  server: { type: "string" },
  config: { type: "string" },
  tail: { type: "string" },
  follow: { type: "boolean", short: "f" },
  yes: { type: "boolean", short: "y" },
  wait: { type: "boolean" },
  timeout: { type: "string" },
  interval: { type: "string" },
  state: { type: "string" },
  limit: { type: "string" },
  from: { type: "string" },
  stdin: { type: "boolean" },
  recursive: { type: "boolean", short: "r" },
  file: { type: "string" },
};

class CliError extends Error {}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function integerOption(name, value, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw new CliError(`缺少选项 ${name}`);
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new CliError(`${name} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return number;
}

function requirePositiveInt(value, label, fallback) {
  const number = integerOption(label, value, { min: 1, max: 86400, fallback });
  return number;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new CliError(`参数错误: ${error.message}\n使用 yxsj-panel --help 查看用法`);
  }
  const { values: options, positionals } = parsed;
  if (options.version) {
    console.log(`yxsj-panel ${VERSION}`);
    return 0;
  }
  if (options.help || positionals.length === 0 || positionals[0] === "help") {
    console.log(HELP);
    return 0;
  }
  const command = positionals[0];
  const pos = positionals.slice(1);
  const useJson = Boolean(options.json);

  let configCache;
  let clientCache;
  const getConfig = async () => {
    if (!configCache) configCache = await loadConfig(options.config);
    return configCache;
  };
  const getClient = async () => {
    if (!clientCache) {
      const config = await getConfig();
      clientCache = new PanelClient({ baseUrl: config.baseUrl, apiKey: config.apiKey });
    }
    return clientCache;
  };
  const getTargetServer = async (explicit) => {
    const target = explicit || options.server || (await getConfig()).defaultServer;
    if (!target) throw new CliError("未指定服务器；请传入服务器标识/名称，或使用 --server，或在配置中设置 defaultServer");
    const client = await getClient();
    const server = await client.resolveServer(target);
    return server;
  };
  const printServerTarget = (server) => `${server.name} (${server.identifier})`;

  async function waitForState(client, identifier, wanted, timeoutSeconds, intervalSeconds, { quiet = false } = {}) {
    const deadline = Date.now() + timeoutSeconds * 1000;
    let lastState = null;
    while (Date.now() < deadline) {
      const resources = await client.getResources(identifier);
      const state = resources.current_state;
      if (state !== lastState) {
        lastState = state;
        if (!quiet) console.log(`状态: ${state}`);
      }
      if (state === wanted) return resources;
      await sleep(intervalSeconds * 1000);
    }
    throw new CliError(`等待状态 ${wanted} 超时（${timeoutSeconds}s），最后状态: ${lastState ?? "未知"}`);
  }

  switch (command) {
    case "servers": {
      const client = await getClient();
      const servers = await client.getServers();
      if (useJson) {
        printJson(servers);
        return 0;
      }
      if (!servers.length) {
        console.log("账号下没有服务器");
        return 0;
      }
      const rows = servers.map((server) => {
        const allocations = (server.relationships?.allocations?.data ?? []).map((item) => item.attributes);
        const main = allocations.find((item) => item.is_default) ?? allocations[0];
        const limits = server.limits ?? {};
        return [
          server.identifier,
          server.name ?? "-",
          server.node ?? "-",
          main ? `${main.ip_alias || main.ip}:${main.port}` : "-",
          `${formatBytes((limits.memory ?? 0) * 1048576)} / ${formatBytes((limits.disk ?? 0) * 1048576)}`,
          server.docker_image ?? "-",
        ];
      });
      console.log(formatTable(["ID", "名称", "节点", "主地址", "内存 / 磁盘", "镜像"], rows));
      return 0;
    }

    case "server":
    case "info":
    case "show": {
      const serverRef = await getTargetServer(pos[0] || options.server);
      const client = await getClient();
      const server = await client.getServer(serverRef.identifier);
      if (useJson) {
        printJson(server);
        return 0;
      }
      const allocations = (server.relationships?.allocations?.data ?? []).map((item) => item.attributes);
      const variables = (server.relationships?.variables?.data ?? []).map((item) => item.attributes);
      const limits = server.limits ?? {};
      const main = allocations.find((item) => item.is_default) ?? allocations[0];
      console.log(`服务器: ${printServerTarget(server)}`);
      console.log(`UUID: ${server.uuid}`);
      console.log(`节点: ${server.node}    状态: ${server.status ?? "-"}    暂停: ${server.is_suspended ? "是" : "否"}    安装中: ${server.is_installing ? "是" : "否"}`);
      console.log(`运行镜像: ${server.docker_image}`);
      console.log(`内存上限: ${formatBytes((limits.memory ?? 0) * 1048576)}    CPU: ${limits.cpu ?? "-"}%    磁盘上限: ${formatBytes((limits.disk ?? 0) * 1048576)}`);
      console.log(`主地址: ${main ? `${main.ip_alias || main.ip}:${main.port}` : "-"}`);
      console.log(`全部端口: ${allocations.map((item) => `${item.ip_alias || item.ip}:${item.port}${item.is_default ? " (默认)" : ""}`).join(", ") || "-"}`);
      if (server.sftp_details) console.log(`SFTP: ${server.sftp_details.ip}:${server.sftp_details.port}`);
      if (server.service) {
        const product = server.service.product?.name ?? "-";
        const variant = server.service.variant?.name ?? "";
        console.log(`服务: ${product}${variant ? ` / ${variant}` : ""}    到期: ${formatTime(server.service.expires_at)}`);
      }
      if (server.invocation) console.log(`启动命令: ${server.invocation}`);
      if (variables.length) {
        console.log("\n启动变量:");
        console.log(formatTable(["变量", "当前值", "可编辑"], variables.map((variable) => [
          variable.env_variable,
          truncate(variable.server_value, 60),
          variable.is_editable ? "是" : "否",
        ])));
      }
      return 0;
    }

    case "status": {
      const serverRef = await getTargetServer(pos[0] || options.server);
      const client = await getClient();
      const [server, resources] = await Promise.all([
        client.getServer(serverRef.identifier),
        client.getResources(serverRef.identifier),
      ]);
      if (useJson) {
        printJson({
          identifier: serverRef.identifier,
          state: resources.current_state,
          limits: server.limits,
          resources: resources.resources,
        });
        return 0;
      }
      const limits = server.limits ?? {};
      const resource = resources.resources ?? {};
      const memoryLimit = limits.memory ? limits.memory * 1048576 : 0;
      const diskLimit = limits.disk ? limits.disk * 1048576 : 0;
      console.log(`服务器: ${printServerTarget(server)}`);
      console.log(`状态: ${resources.current_state}`);
      console.log(`内存: ${formatBytes(resource.memory_bytes)}${memoryLimit ? ` / ${formatBytes(memoryLimit)} (${((resource.memory_bytes / memoryLimit) * 100).toFixed(1)}%)` : ""}`);
      console.log(`CPU: ${Number(resource.cpu_absolute ?? 0).toFixed(1)}%`);
      console.log(`磁盘: ${formatBytes(resource.disk_bytes)}${diskLimit ? ` / ${formatBytes(diskLimit)} (${((resource.disk_bytes / diskLimit) * 100).toFixed(1)}%)` : ""}`);
      console.log(`网络累计: 下行 ${formatBytes(resource.network_rx_bytes)} / 上行 ${formatBytes(resource.network_tx_bytes)}`);
      console.log(`网络速率: 下行 ${formatBytes((resource.network_rx_bits_per_second ?? 0) / 8)}/s / 上行 ${formatBytes((resource.network_tx_bits_per_second ?? 0) / 8)}/s`);
      console.log(`运行时间: ${formatUptime(resource.uptime)}`);
      return 0;
    }

    case "power": {
      const action = pos[0];
      if (!["start", "stop", "restart", "kill"].includes(action)) {
        throw new CliError("用法: yxsj-panel power <start|stop|restart|kill> [服务器] [--wait]");
      }
      const serverRef = await getTargetServer(pos[1] || options.server);
      if (action === "kill" && !options.yes) throw new CliError("kill 是强制操作，需要加 --yes 确认");
      const client = await getClient();
      await client.sendPower(serverRef.identifier, action);
      if (useJson && !options.wait) {
        printJson({ ok: true, identifier: serverRef.identifier, signal: action });
        return 0;
      }
      console.log(`已向 ${printServerTarget(serverRef)} 发送 ${action}`);
      if (options.wait) {
        if (action === "restart") await sleep(2500);
        const wanted = action === "start" || action === "restart" ? "running" : "offline";
        const timeoutSeconds = requirePositiveInt(options.timeout, "--timeout", 180);
        const intervalSeconds = requirePositiveInt(options.interval, "--interval", 3);
        const resources = await waitForState(client, serverRef.identifier, wanted, timeoutSeconds, intervalSeconds, { quiet: useJson });
        if (useJson) printJson({ ok: true, identifier: serverRef.identifier, signal: action, state: resources.current_state, resources: resources.resources });
      }
      return 0;
    }

    case "start":
    case "stop":
    case "restart":
    case "kill": {
      const serverRef = await getTargetServer(pos[0] || options.server);
      if (command === "kill" && !options.yes) throw new CliError("kill 是强制操作，需要加 --yes 确认");
      const client = await getClient();
      await client.sendPower(serverRef.identifier, command);
      if (useJson && !options.wait) {
        printJson({ ok: true, identifier: serverRef.identifier, signal: command });
        return 0;
      }
      console.log(`已向 ${printServerTarget(serverRef)} 发送 ${command}`);
      if (options.wait) {
        if (command === "restart") await sleep(2500);
        const wanted = command === "start" || command === "restart" ? "running" : "offline";
        const timeoutSeconds = requirePositiveInt(options.timeout, "--timeout", 180);
        const intervalSeconds = requirePositiveInt(options.interval, "--interval", 3);
        const resources = await waitForState(client, serverRef.identifier, wanted, timeoutSeconds, intervalSeconds, { quiet: useJson });
        if (useJson) printJson({ ok: true, identifier: serverRef.identifier, signal: command, state: resources.current_state, resources: resources.resources });
      }
      return 0;
    }

    case "wait": {
      const serverRef = await getTargetServer(pos[0] || options.server);
      const wanted = options.state || "running";
      if (!["running", "offline", "starting", "stopping"].includes(wanted)) {
        throw new CliError("--state 必须是 running、offline、starting 或 stopping");
      }
      const timeoutSeconds = requirePositiveInt(options.timeout, "--timeout", 180);
      const intervalSeconds = requirePositiveInt(options.interval, "--interval", 3);
      const client = await getClient();
      const resources = await waitForState(client, serverRef.identifier, wanted, timeoutSeconds, intervalSeconds, { quiet: useJson });
      if (useJson) printJson({ ok: true, identifier: serverRef.identifier, state: resources.current_state, resources: resources.resources });
      else console.log(`${printServerTarget(serverRef)} 已处于 ${wanted}`);
      return 0;
    }

    case "command":
    case "cmd": {
      const text = pos.join(" ").trim();
      if (!text) throw new CliError("用法: yxsj-panel command [--server 服务器] <控制台命令...>");
      const serverRef = await getTargetServer(options.server);
      const client = await getClient();
      await client.sendCommand(serverRef.identifier, text);
      if (useJson) printJson({ ok: true, identifier: serverRef.identifier, command: text });
      else console.log(`已向 ${printServerTarget(serverRef)} 发送命令: ${text}`);
      return 0;
    }

    case "logs":
    case "log": {
      const serverRef = await getTargetServer(pos[0] || options.server);
      const client = await getClient();
      const logFile = options.file || "logs/latest.log";
      const tailCount = integerOption("--tail", options.tail, { min: 0, max: 100000, fallback: 80 });
      if (options.follow && useJson) throw new CliError("--follow 不支持与 --json 同时使用");
      if (!options.follow) {
        const buffer = await client.downloadFileBuffer(serverRef.identifier, logFile);
        const text = buffer.toString("utf8");
        const lines = text.split(/\r?\n/);
        if (lines.length && lines[lines.length - 1] === "") lines.pop();
        const output = tailCount > 0 ? lines.slice(-tailCount) : lines;
        if (useJson) printJson({ file: logFile, lines: output });
        else if (output.length) process.stdout.write(`${output.join("\n")}\n`);
        return 0;
      }
      console.log(`[follow] ${printServerTarget(serverRef)} ${logFile}（Ctrl+C 停止）`);
      let previousText = "";
      let previousCount = 0;
      for (;;) {
        let buffer;
        try {
          buffer = await client.downloadFileBuffer(serverRef.identifier, logFile);
        } catch (error) {
          process.stderr.write(`读取日志失败: ${error.message}\n`);
          await sleep(2000);
          continue;
        }
        const text = buffer.toString("utf8");
        const lines = text.split(/\r?\n/);
        if (lines.length && lines[lines.length - 1] === "") lines.pop();
        let output;
        if (text.startsWith(previousText)) {
          output = lines.slice(previousCount);
        } else {
          output = tailCount > 0 ? lines.slice(-tailCount) : lines;
        }
        for (const line of output) process.stdout.write(`${line}\n`);
        previousText = text;
        previousCount = lines.length;
        await sleep(2000);
      }
    }

    case "startup": {
      const client = await getClient();
      const sub = pos[0];
      if (sub === "set") {
        const key = pos[1];
        const value = pos[2];
        if (!key || value === undefined) throw new CliError("用法: yxsj-panel startup set <变量名> <值> [服务器]");
        const serverRef = await getTargetServer(pos[3] || options.server);
        const result = await client.updateStartupVariable(serverRef.identifier, key, value);
        if (useJson) printJson(result ?? { ok: true, identifier: serverRef.identifier, key, value });
        else console.log(`已更新 ${printServerTarget(serverRef)} 的启动变量 ${key}`);
        return 0;
      }
      const serverTarget = sub === "show" || sub === "get" ? pos[1] : pos[0];
      const serverRef = await getTargetServer(serverTarget || options.server);
      const data = await client.getStartup(serverRef.identifier);
      if (useJson) {
        printJson({ identifier: serverRef.identifier, ...data });
        return 0;
      }
      console.log(`服务器: ${printServerTarget(serverRef)}`);
      console.log(`启动命令: ${data.meta.startup_command ?? "-"}`);
      console.log(`原始模板: ${data.meta.raw_startup_command ?? "-"}`);
      console.log("\n启动变量:");
      console.log(formatTable(["变量", "名称", "当前值", "可编辑", "规则"], data.variables.map((variable) => [
        variable.env_variable,
        truncate(variable.name, 28),
        truncate(variable.server_value, 44),
        variable.is_editable ? "是" : "否",
        truncate(variable.rules, 48),
      ])));
      return 0;
    }

    case "image":
    case "docker-image": {
      const client = await getClient();
      const sub = pos[0] || "list";
      if (sub === "set") {
        const selector = pos[1];
        if (!selector) throw new CliError("用法: yxsj-panel image set <镜像|显示名> [服务器]");
        const serverRef = await getTargetServer(pos[2] || options.server);
        const startup = await client.getStartup(serverRef.identifier);
        const images = startup.meta.images ?? [];
        const match = images.find((image) => image.image === selector
          || String(image.id) === String(selector)
          || String(image.display_name ?? "").toLowerCase() === selector.toLowerCase()
          || String(image.image ?? "").split(":").pop() === selector);
        const image = match ? match.image : selector;
        await client.setDockerImage(serverRef.identifier, image);
        if (useJson) printJson({ ok: true, identifier: serverRef.identifier, docker_image: image });
        else console.log(`已切换 ${printServerTarget(serverRef)} 运行镜像为 ${image}`);
        return 0;
      }
      const serverRef = await getTargetServer((sub === "list" ? pos[1] : pos[0]) || options.server);
      const [server, startup] = await Promise.all([client.getServer(serverRef.identifier), client.getStartup(serverRef.identifier)]);
      const images = startup.meta.images ?? [];
      if (useJson) {
        printJson({ identifier: serverRef.identifier, current: server.docker_image, images });
        return 0;
      }
      console.log(`当前镜像: ${server.docker_image}`);
      if (images.length) {
        console.log(formatTable(["名称", "镜像", "分组"], images.map((image) => [image.display_name ?? "-", image.image ?? "-", image.group ?? "-"])));
      } else {
        const names = startup.meta.docker_images ?? [];
        console.log(names.length ? names.join("\n") : "没有可用的镜像列表");
      }
      return 0;
    }

    case "activity": {
      const serverRef = await getTargetServer((pos[0] && pos[0] !== "list" ? pos[0] : "") || options.server);
      const client = await getClient();
      const limit = integerOption("--limit", options.limit, { min: 1, max: 500, fallback: 20 });
      const activities = (await client.getActivity(serverRef.identifier)).slice(0, limit);
      if (useJson) {
        printJson(activities);
        return 0;
      }
      console.log(formatTable(["时间", "操作", "用户", "IP"], activities.map((activity) => [
        formatTime(activity.created_at || activity.timestamp),
        truncate(activity.action ?? "-", 46),
        activity.actor?.username ?? (activity.is_system ? "system" : "-"),
        activity.ip_address ?? "-",
      ])));
      return 0;
    }

    case "network":
    case "allocations": {
      const serverRef = await getTargetServer((pos[0] && pos[0] !== "list" ? pos[0] : pos[1]) || options.server);
      const client = await getClient();
      const allocations = await client.getNetworkAllocations(serverRef.identifier);
      if (useJson) {
        printJson(allocations);
        return 0;
      }
      console.log(formatTable(["ID", "地址", "端口", "默认", "备注"], allocations.map((allocation) => [
        allocation.id,
        allocation.ip_alias || allocation.ip,
        allocation.port,
        allocation.is_default ? "是" : "否",
        allocation.notes || "-",
      ])));
      return 0;
    }

    case "account":
    case "whoami": {
      const client = await getClient();
      const account = await client.getAccount();
      if (useJson) {
        printJson(account);
        return 0;
      }
      console.log(`用户名: ${account.username}`);
      if (account.email) console.log(`邮箱: ${account.email}`);
      console.log(`管理员: ${account.admin ? "是" : "否"}`);
      console.log(`语言: ${account.language ?? "-"}`);
      return 0;
    }

    case "files":
    case "file": {
      const sub = pos[0];
      const filePos = pos.slice(1);
      const serverRef = await getTargetServer(options.server);
      const client = await getClient();
      const id = serverRef.identifier;
      if (!sub || sub === "help") {
        console.log("用法: yxsj-panel files <ls|read|write|upload|download|mkdir|rm|rename> ... [--server 服务器]");
        return 0;
      }
      if (sub === "ls" || sub === "list") {
        const directory = filePos[0] || "/";
        const entries = await client.listFiles(id, directory);
        entries.sort((left, right) => {
          if (left.is_file !== right.is_file) return left.is_file ? 1 : -1;
          return left.name.localeCompare(right.name);
        });
        if (useJson) {
          printJson({ directory, entries });
          return 0;
        }
        console.log(formatTable(["类型", "大小", "修改时间", "名称"], entries.map((entry) => [
          entry.is_file ? "文件" : entry.is_symlink ? "链接" : "目录",
          entry.is_file ? formatBytes(entry.size) : "-",
          formatTime(entry.modified_at),
          entry.name,
        ])));
        return 0;
      }
      if (sub === "read" || sub === "cat") {
        const remotePath = filePos[0];
        if (!remotePath) throw new CliError("用法: yxsj-panel files read <远端文件> [--server 服务器]");
        const content = await client.readFile(id, remotePath);
        if (useJson) printJson({ path: remotePath, content });
        else process.stdout.write(content.endsWith("\n") ? content : `${content}\n`);
        return 0;
      }
      if (sub === "write") {
        const remotePath = filePos[0];
        if (!remotePath) throw new CliError("用法: yxsj-panel files write <远端文件> (--from <本地文件> | --stdin)");
        let content;
        let encoding = "utf8";
        if (options.from) {
          content = await readFile(options.from);
        } else if (options.stdin) {
          content = await readStdin();
        } else {
          throw new CliError("files write 需要 --from <本地文件> 或 --stdin");
        }
        await client.writeFile(id, remotePath, content, { contentType: "text/plain; charset=utf-8" });
        const bytes = Buffer.isBuffer(content) ? content.length : Buffer.byteLength(content, encoding);
        if (useJson) printJson({ ok: true, identifier: id, path: remotePath, bytes });
        else console.log(`已写入 ${remotePath}（${bytes} 字节）`);
        return 0;
      }
      if (sub === "upload") {
        const localPath = filePos[0];
        if (!localPath) throw new CliError("用法: yxsj-panel files upload <本地文件> [远端目录] [--server 服务器]");
        const remoteDir = (filePos[1] || "/").startsWith("/") ? (filePos[1] || "/") : `/${filePos[1]}`;
        const result = await client.uploadFile(id, localPath, remoteDir);
        if (useJson) printJson({ ok: true, identifier: id, ...result });
        else console.log(`已上传 ${localPath} -> ${remoteDir}/${result.remoteName}（${formatBytes(result.bytes)}）`);
        return 0;
      }
      if (sub === "download") {
        const remotePath = filePos[0];
        if (!remotePath) throw new CliError("用法: yxsj-panel files download <远端文件> [本地路径] [--server 服务器]");
        const localPath = filePos[1] || path.basename(cleanRemotePath(remotePath));
        const buffer = await client.downloadFileBuffer(id, remotePath);
        await mkdir(path.dirname(path.resolve(localPath)), { recursive: true });
        await writeFile(localPath, buffer);
        if (useJson) printJson({ ok: true, identifier: id, remotePath, localPath, bytes: buffer.length });
        else console.log(`已下载 ${remotePath} -> ${localPath}（${formatBytes(buffer.length)}）`);
        return 0;
      }
      if (sub === "mkdir") {
        const remotePath = filePos[0];
        if (!remotePath) throw new CliError("用法: yxsj-panel files mkdir <远端目录> [--server 服务器]");
        await client.createDirectory(id, remotePath);
        if (useJson) printJson({ ok: true, identifier: id, path: remotePath });
        else console.log(`已创建目录 ${remotePath}`);
        return 0;
      }
      if (sub === "rm" || sub === "delete") {
        if (!filePos.length) throw new CliError("用法: yxsj-panel files rm <远端路径...> --yes [--server 服务器]");
        if (!options.yes) throw new CliError("files rm 需要加 --yes 确认");
        await client.deleteFiles(id, filePos);
        if (useJson) printJson({ ok: true, identifier: id, deleted: filePos });
        else console.log(`已删除: ${filePos.join(", ")}`);
        return 0;
      }
      if (sub === "rename" || sub === "mv") {
        const [fromPath, toPath] = filePos;
        if (!fromPath || !toPath) throw new CliError("用法: yxsj-panel files rename <原路径> <新路径> [--server 服务器]");
        await client.renameFile(id, fromPath, toPath);
        if (useJson) printJson({ ok: true, identifier: id, from: fromPath, to: toPath });
        else console.log(`已重命名 ${fromPath} -> ${toPath}`);
        return 0;
      }
      throw new CliError(`未知 files 子命令: ${sub}`);
    }

    case "sftp": {
      const config = await getConfig();
      if (!config.sftp) throw new CliError("配置文件中缺少 sftp 段，无法使用 SFTP 命令");
      const sftp = await import("./sftp-client.mjs");
      const sub = pos[0];
      const args = pos.slice(1);
      if (!sub || sub === "help") {
        console.log("用法: yxsj-panel sftp <ls|stat|get|put|mkdir|rm> ...");
        return 0;
      }
      const result = await sftp.withSftp(config.sftp, async (client) => {
        if (sub === "ls") {
          const remotePath = args[0] || ".";
          const entries = await sftp.listDirectory(client, remotePath);
          entries.sort((left, right) => {
            if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
            return left.name.localeCompare(right.name);
          });
          return { kind: "ls", remotePath, entries };
        }
        if (sub === "stat") {
          if (!args[0]) throw new CliError("用法: yxsj-panel sftp stat <远端路径>");
          return { kind: "stat", remotePath: args[0], attrs: await sftp.statPath(client, args[0]) };
        }
        if (sub === "get") {
          const remotePath = args[0];
          if (!remotePath) throw new CliError("用法: yxsj-panel sftp get <远端文件> [本地路径]");
          const localPath = args[1] || path.basename(remotePath);
          const download = await sftp.downloadFile(client, remotePath, localPath);
          return { kind: "get", remotePath, localPath, bytes: download.bytes };
        }
        if (sub === "put") {
          const [localPath, remotePath] = args;
          if (!localPath || !remotePath) throw new CliError("用法: yxsj-panel sftp put <本地文件> <远端路径>");
          const upload = await sftp.uploadFile(client, localPath, remotePath);
          return { kind: "put", localPath, remotePath, bytes: upload.bytes };
        }
        if (sub === "mkdir") {
          if (!args[0]) throw new CliError("用法: yxsj-panel sftp mkdir <远端目录>");
          const created = await sftp.ensureDirectory(client, args[0]);
          return { kind: "mkdir", remotePath: created };
        }
        if (sub === "rm") {
          if (!args[0]) throw new CliError("用法: yxsj-panel sftp rm <远端路径> --yes [--recursive]");
          if (!options.yes) throw new CliError("sftp rm 需要加 --yes 确认");
          await sftp.removeRemote(client, args[0], { recursive: Boolean(options.recursive) });
          return { kind: "rm", remotePath: args[0] };
        }
        throw new CliError(`未知 sftp 子命令: ${sub}`);
      });
      if (useJson) {
        printJson(result);
        return 0;
      }
      if (result.kind === "ls") {
        console.log(`目录: ${result.remotePath}`);
        console.log(formatTable(["类型", "大小", "修改时间", "名称"], result.entries.map((entry) => [
          entry.isDirectory ? "目录" : entry.isSymbolicLink ? "链接" : "文件",
          entry.isDirectory ? "-" : formatBytes(entry.size),
          formatTime(entry.mtime * 1000),
          entry.name,
        ])));
      } else if (result.kind === "stat") {
        const attrs = result.attrs;
        console.log(`路径: ${result.remotePath}`);
        console.log(`类型: ${attrs.isDirectory ? "目录" : attrs.isSymbolicLink ? "符号链接" : "文件"}`);
        console.log(`大小: ${formatBytes(attrs.size)}（${attrs.size} 字节）`);
        console.log(`修改时间: ${formatTime(attrs.mtime * 1000)}`);
        console.log(`权限: ${(attrs.mode & 0o7777).toString(8)}`);
      } else if (result.kind === "get") {
        console.log(`已下载 ${result.remotePath} -> ${result.localPath}（${formatBytes(result.bytes)}）`);
      } else if (result.kind === "put") {
        console.log(`已上传 ${result.localPath} -> ${result.remotePath}（${formatBytes(result.bytes)}）`);
      } else if (result.kind === "mkdir") {
        console.log(`已创建目录 ${result.remotePath}`);
      } else if (result.kind === "rm") {
        console.log(`已删除 ${result.remotePath}`);
      }
      return 0;
    }

    default:
      throw new CliError(`未知命令: ${command}\n使用 yxsj-panel --help 查看所有命令`);
  }
}

export { main };
