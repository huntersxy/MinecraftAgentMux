#!/usr/bin/env node
import { main } from "../src/cli.mjs";

try {
  const code = await main(process.argv.slice(2));
  if (typeof code === "number") process.exitCode = code;
} catch (error) {
  process.stderr.write(`错误: ${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
