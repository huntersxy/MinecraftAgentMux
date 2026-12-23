export class PanelApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "PanelApiError";
    this.status = status;
    this.code = code;
  }
}

export class PanelClient {
  constructor({ baseUrl, apiKey, fetchImpl = globalThis.fetch }) {
    if (!baseUrl || !apiKey) throw new Error("PanelClient 需要 baseUrl 和 apiKey");
    if (typeof fetchImpl !== "function") throw new Error("当前 Node 版本缺少 fetch，需要 Node 22+");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.serverCache = null;
  }

  buildUrl(endpoint, query) {
    const url = new URL(`${this.baseUrl}/api/client${endpoint}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    return url;
  }

  async request(method, endpoint, { query, json, rawBody, headers = {}, expect = [200, 201, 202, 204], timeoutMs = 30000, raw = false } = {}) {
    const url = this.buildUrl(endpoint, query);
    const requestHeaders = {
      Accept: "application/json",
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": "yxsj-panel-cli/1.0.0",
      ...headers,
    };
    let body;
    if (json !== undefined) {
      requestHeaders["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    } else if (rawBody !== undefined) {
      body = rawBody;
    }
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: requestHeaders,
        body,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new PanelApiError(`请求面板超时 (${method} ${endpoint})`, 0, "timeout");
      }
      throw new PanelApiError(`无法连接面板: ${error?.message ?? String(error)}`, 0, "network");
    }
    const text = await response.text();
    if (!expect.includes(response.status)) {
      let detail = text.trim().slice(0, 600);
      let code;
      try {
        const data = JSON.parse(text);
        const first = data?.errors?.[0];
        if (first) {
          detail = first.detail || first.message || detail;
          code = first.code;
        }
      } catch {
        // Keep raw text.
      }
      throw new PanelApiError(`面板返回 ${response.status}: ${detail || response.statusText}`, response.status, code);
    }
    if (raw) return text;
    if (!text) return null;
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("json")) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return text;
  }

  async requestText(method, endpoint, options = {}) {
    return this.request(method, endpoint, { ...options, raw: true });
  }

  async fetchSigned(url, { method = "GET", body, timeoutMs = 120000 } = {}) {
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        body,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new PanelApiError("访问签名文件地址超时", 0, "timeout");
      }
      throw new PanelApiError(`访问签名文件地址失败: ${error?.message ?? String(error)}`, 0, "network");
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).trim().slice(0, 400);
      throw new PanelApiError(`签名文件地址返回 ${response.status}${detail ? `: ${detail}` : ""}`, response.status, "signed_url");
    }
    return response;
  }

  async getServers() {
    const result = await this.request("GET", "");
    this.serverCache = (result?.data ?? []).map((item) => item.attributes);
    return this.serverCache;
  }

  async resolveServer(target) {
    if (!target) throw new PanelApiError("未指定服务器", 0, "missing_server");
    const servers = this.serverCache ?? (await this.getServers());
    const needle = String(target).toLowerCase();
    const match = servers.find((server) =>
      String(server.identifier).toLowerCase() === needle
      || String(server.uuid).toLowerCase() === needle
      || String(server.name ?? "").toLowerCase() === needle);
    if (!match) {
      const hints = servers.slice(0, 8).map((server) => server.identifier).join(", ");
      throw new PanelApiError(`找不到服务器 ${target}${hints ? `（可用: ${hints}）` : ""}`, 0, "unknown_server");
    }
    return match;
  }

  async getServer(id) {
    const result = await this.request("GET", `/servers/${encodeURIComponent(id)}`);
    return result.attributes;
  }

  async getAccount() {
    const result = await this.request("GET", "/account");
    return result.attributes;
  }

  async getResources(id) {
    const result = await this.request("GET", `/servers/${encodeURIComponent(id)}/resources`);
    return result.attributes;
  }

  async getActivity(id) {
    const result = await this.request("GET", `/servers/${encodeURIComponent(id)}/activity`);
    return (result?.data ?? []).map((item) => item.attributes);
  }

  async getNetworkAllocations(id) {
    const result = await this.request("GET", `/servers/${encodeURIComponent(id)}/network/allocations`);
    return (result?.data ?? []).map((item) => item.attributes);
  }

  async sendPower(id, signal) {
    if (!["start", "stop", "restart", "kill"].includes(signal)) {
      throw new PanelApiError(`不支持的电源操作: ${signal}`, 0, "bad_signal");
    }
    return this.request("POST", `/servers/${encodeURIComponent(id)}/power`, { json: { signal } });
  }

  async sendCommand(id, command) {
    return this.request("POST", `/servers/${encodeURIComponent(id)}/command`, { json: { command } });
  }

  async getStartup(id) {
    const result = await this.request("GET", `/servers/${encodeURIComponent(id)}/startup`);
    return {
      variables: (result?.data ?? []).map((item) => item.attributes),
      meta: result?.meta ?? {},
    };
  }

  async updateStartupVariable(id, key, value) {
    return this.request("PUT", `/servers/${encodeURIComponent(id)}/startup/variable`, { json: { key, value } });
  }

  async setDockerImage(id, image) {
    return this.request("PUT", `/servers/${encodeURIComponent(id)}/settings/docker-image`, { json: { docker_image: image } });
  }

  async listFiles(id, directory = "/") {
    const result = await this.request("GET", `/servers/${encodeURIComponent(id)}/files/list`, { query: { directory } });
    return (result?.data ?? []).map((item) => item.attributes);
  }

  async readFile(id, filePath) {
    return this.requestText("GET", `/servers/${encodeURIComponent(id)}/files/contents`, { query: { file: cleanRemotePath(filePath) } });
  }

  async writeFile(id, filePath, content, { contentType = "text/plain; charset=utf-8" } = {}) {
    return this.request("POST", `/servers/${encodeURIComponent(id)}/files/write`, {
      query: { file: cleanRemotePath(filePath) },
      rawBody: content,
      headers: { "Content-Type": contentType },
      expect: [200, 201, 204],
    });
  }

  async createDirectory(id, remotePath) {
    const { parent, name } = splitParentName(remotePath);
    if (!name) throw new PanelApiError("目录名不能为空", 0, "bad_path");
    return this.request("POST", `/servers/${encodeURIComponent(id)}/files/create-folder`, {
      json: { root: parent, name },
      expect: [200, 204],
    });
  }

  async deleteFiles(id, remotePaths) {
    const groups = new Map();
    for (const remotePath of remotePaths) {
      const { parent, name } = splitParentName(remotePath);
      if (!name) throw new PanelApiError(`不能删除根目录: ${remotePath}`, 0, "bad_path");
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(name);
    }
    for (const [root, files] of groups) {
      await this.request("POST", `/servers/${encodeURIComponent(id)}/files/delete`, {
        json: { root, files },
        expect: [200, 202, 204],
      });
    }
  }

  async renameFile(id, fromPath, toPath) {
    const from = cleanRemotePath(fromPath);
    const to = cleanRemotePath(toPath);
    if (!from || !to) throw new PanelApiError("重命名路径不能为空", 0, "bad_path");
    return this.request("PUT", `/servers/${encodeURIComponent(id)}/files/rename`, {
      json: { root: "/", files: [{ from, to }] },
      expect: [200, 204],
    });
  }

  async getDownloadUrl(id, filePath) {
    const result = await this.request("GET", `/servers/${encodeURIComponent(id)}/files/download`, {
      query: { file: cleanRemotePath(filePath) },
    });
    const url = result?.attributes?.url;
    if (!url) throw new PanelApiError("面板未返回下载地址", 0, "missing_url");
    return url;
  }

  async downloadFileBuffer(id, filePath, { timeoutMs = 120000 } = {}) {
    const url = await this.getDownloadUrl(id, filePath);
    const response = await this.fetchSigned(url, { timeoutMs });
    return Buffer.from(await response.arrayBuffer());
  }

  async uploadFile(id, localPath, remoteDir = "/") {
    const urlResult = await this.request("GET", `/servers/${encodeURIComponent(id)}/files/upload`, {
      query: { directory: remoteDir },
    });
    const url = urlResult?.attributes?.url;
    if (!url) throw new PanelApiError("面板未返回上传地址", 0, "missing_url");
    const { readFile, stat } = await import("node:fs/promises");
    const path = await import("node:path");
    const info = await stat(localPath);
    if (!info.isFile()) throw new PanelApiError("files upload 仅支持单个文件，目录请使用 SFTP 或自行遍历", 0, "not_file");
    const data = await readFile(localPath);
    const form = new FormData();
    form.append("files", new Blob([data], { type: "application/octet-stream" }), path.basename(localPath));
    const timeoutMs = Math.max(120000, Math.min(1800000, Math.ceil(info.size / 1024 / 500) * 1000));
    // Wings reads the target directory from the signed upload URL's query string.
    // A signed token is single-use, so construct a fresh URL for this upload.
    const uploadUrl = new URL(url);
    uploadUrl.searchParams.set("directory", remoteDir);
    const response = await this.fetchSigned(uploadUrl.toString(), { method: "POST", body: form, timeoutMs });
    await response.arrayBuffer().catch(() => null);
    return { bytes: info.size, remoteName: path.basename(localPath), directory: remoteDir };
  }
}

export function cleanRemotePath(value) {
  const normalized = String(value ?? "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized || normalized.split("/").includes("..")) {
    throw new PanelApiError(`非法路径: ${value}`, 0, "bad_path");
  }
  return normalized;
}

export function splitParentName(value) {
  const raw = String(value ?? "").replace(/\\/g, "/");
  const parts = raw.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..")) throw new PanelApiError(`非法路径: ${value}`, 0, "bad_path");
  if (!parts.length) return { parent: "/", name: "" };
  const name = parts.pop();
  return { parent: `/${parts.join("/")}`, name };
}
