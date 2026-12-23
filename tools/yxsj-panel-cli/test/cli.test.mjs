import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = path.join(root, "bin", "yxsj-panel.mjs");

test("--help prints usage without loading credentials", () => {
  const result = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8", env: { ...process.env, YXSJ_PANEL_CONFIG: "Z:\\definitely-missing-config.json" } });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /yxsj-panel 1\.0\.0/);
  assert.match(result.stdout, /files upload/);
  assert.match(result.stdout, /sftp get/);
});

test("--version prints version", () => {
  const result = spawnSync(process.execPath, [bin, "--version"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), "yxsj-panel 1.0.0");
});

test("unknown command exits with a clear error", () => {
  const result = spawnSync(process.execPath, [bin, "not-a-command"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /未知命令/);
});
