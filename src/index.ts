#!/usr/bin/env node
/**
 * Executable entry point for `mc-agent` / `minecraft-agent-mux`.
 *
 * Only the HTTP application is provided here (REST + MCP Streamable HTTP +
 * WebUI + map/layer/preset APIs). The argument parsing, startup, graceful
 * SIGINT/SIGTERM shutdown and error reporting live in `src/app/main.ts` so
 * they can be unit-tested without launching a process.
 */
import { runCli } from './app/main.ts';

process.exitCode = await runCli(process.argv.slice(2));
