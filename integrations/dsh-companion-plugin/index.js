/**
 * Host half of the Minecraft Companion DeepSeek Harness plugin.
 *
 * Registers the native `mc_layers` control tool plus the Worker-only
 * `mc_worker_report` / `mc_worker_ack` tools, consumes the new
 * `/api/layers/stream` Chat/Worker SSE streams, and owns the runtime manager
 * for MinecraftAgentMux. It no longer calls removed companion MCP tools.
 */
import { CompanionRuntime } from './lib/runtime.js';
import { RuntimeManager } from './lib/runtime-manager.js';

export const name = 'mc-agent-dsh-companion';
export const inject = ['tools', 'systemPrompt', 'agents'];

export function apply(ctx, config = {}) {
  const runtime = new CompanionRuntime(ctx, config);
  const manager = new RuntimeManager(ctx, config);
  runtime.install();
  manager.installApi();
  ctx.effect(() => async () => {
    await runtime.dispose();
    await manager.dispose();
  }, 'mc-agent-dsh-companion: runtime');
  if (manager.settings.autoStart) {
    void (async () => {
      const attempts = 3;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          await manager.start();
          await runtime.resumeFromState();
          return;
        } catch (error) {
          manager.phase = 'error';
          manager.lastError = error?.message || String(error);
          try { ctx.logger?.warn?.(`mc-companion runtime auto-start failed (attempt ${attempt}/${attempts}): ${error?.message || error}`); } catch { /* ignore */ }
          if (manager.disposed) return;
          if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
          if (manager.disposed) return;
        }
      }
    })();
  }
}
