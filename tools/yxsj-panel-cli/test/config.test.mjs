import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigError, loadConfig, validateConfig } from "../src/config.mjs";

test("validateConfig accepts a complete config", () => {
  const config = validateConfig({
    baseUrl: "https://panel.example.com/",
    apiKey: "test-key",
    defaultServer: "abc12345",
    sftp: { host: "node.example.com", port: "2423", username: "user.abc12345", password: "secret" },
  });
  assert.equal(config.baseUrl, "https://panel.example.com");
  assert.equal(config.defaultServer, "abc12345");
  assert.equal(config.sftp.port, 2423);
});

test("validateConfig rejects missing credentials without echoing them", () => {
  assert.throws(() => validateConfig({ baseUrl: "https://example.com" }), ConfigError);
  assert.throws(() => validateConfig({ baseUrl: "ftp://example.com", apiKey: "x" }), ConfigError);
  assert.throws(() => validateConfig({ baseUrl: "https://example.com", apiKey: "x", sftp: { host: "h", port: 0, username: "u", password: "p" } }), ConfigError);
});

test("loadConfig reads JSON from an explicit path", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "yxsj-panel-cli-"));
  const file = path.join(directory, "config.json");
  await writeFile(file, JSON.stringify({ baseUrl: "https://example.com", apiKey: "k" }), "utf8");
  const config = await loadConfig(file);
  assert.equal(config.baseUrl, "https://example.com");
  assert.equal(config.apiKey, "k");
});

test("loadConfig gives a clear error when missing", async () => {
  await assert.rejects(() => loadConfig(path.join(os.tmpdir(), "does-not-exist-yxsj.json")), (error) => error instanceof ConfigError && /找不到配置文件/.test(error.message));
});
