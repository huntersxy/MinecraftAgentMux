import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_CONFIG_PATH = path.join(PACKAGE_ROOT, "config.local.json");

export class ConfigError extends Error {}

export async function loadConfig(explicitPath) {
  const configPath = explicitPath || process.env.YXSJ_PANEL_CONFIG || DEFAULT_CONFIG_PATH;
  let text;
  try {
    text = await readFile(configPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new ConfigError(`找不到配置文件 ${configPath}；请复制 config.example.json 为 config.local.json 并填入凭据`);
    }
    throw new ConfigError(`无法读取配置文件 ${configPath}: ${error?.message ?? String(error)}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`配置文件 ${configPath} 不是合法 JSON: ${error?.message ?? String(error)}`);
  }
  return validateConfig(raw);
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("配置文件必须是 JSON 对象");
  }
  let baseUrl;
  try {
    baseUrl = new URL(String(raw.baseUrl ?? ""));
  } catch {
    throw new ConfigError("配置项 baseUrl 不是合法 URL");
  }
  if (!["http:", "https:"].includes(baseUrl.protocol)) {
    throw new ConfigError("配置项 baseUrl 必须使用 http 或 https");
  }
  if (typeof raw.apiKey !== "string" || !raw.apiKey.trim()) {
    throw new ConfigError("配置项 apiKey 不能为空");
  }
  if (raw.defaultServer !== undefined && (typeof raw.defaultServer !== "string" || !raw.defaultServer.trim())) {
    throw new ConfigError("配置项 defaultServer 必须是非空字符串");
  }
  const config = {
    baseUrl: baseUrl.toString().replace(/\/+$/, ""),
    apiKey: raw.apiKey.trim(),
    defaultServer: raw.defaultServer ? raw.defaultServer.trim() : undefined,
  };
  if (raw.sftp !== undefined) {
    if (!raw.sftp || typeof raw.sftp !== "object" || Array.isArray(raw.sftp)) {
      throw new ConfigError("配置项 sftp 必须是对象");
    }
    const port = Number(raw.sftp.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ConfigError("配置项 sftp.port 不是合法端口");
    }
    if (typeof raw.sftp.host !== "string" || !raw.sftp.host.trim()) {
      throw new ConfigError("配置项 sftp.host 不能为空");
    }
    if (typeof raw.sftp.username !== "string" || !raw.sftp.username.trim()) {
      throw new ConfigError("配置项 sftp.username 不能为空");
    }
    if (typeof raw.sftp.password !== "string") {
      throw new ConfigError("配置项 sftp.password 必须是字符串");
    }
    config.sftp = {
      host: raw.sftp.host.trim(),
      port,
      username: raw.sftp.username.trim(),
      password: raw.sftp.password,
    };
  }
  return config;
}
