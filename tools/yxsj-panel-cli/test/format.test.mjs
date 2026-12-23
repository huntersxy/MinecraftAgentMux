import assert from "node:assert/strict";
import test from "node:test";
import { formatBytes, formatTable, formatUptime } from "../src/format.mjs";

test("formatBytes formats binary units", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1024), "1.00 KiB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.00 MiB");
});

test("formatUptime formats days, hours, minutes, seconds", () => {
  assert.equal(formatUptime(3723000), "1h 2m 3s");
  assert.equal(formatUptime(90061000), "1d 1h 1m 1s");
});

test("formatTable aligns columns", () => {
  const table = formatTable(["A", "BB"], [["x", "y"], ["long", "z"]]);
  const lines = table.split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^A +BB$/);
  assert.match(lines[1], /^-+ {2}-+$/);
  assert.match(lines[3], /^long +z$/);
});
