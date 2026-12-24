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
    void manager.start().then(() => runtime.resumeFromState()).catch((error) => {
      manager.phase = 'error';
      manager.lastError = error?.message || String(error);
      try { ctx.logger?.warn?.(`mc-companion runtime auto-start failed: ${error?.message || error}`); } catch { /* ignore */ }
    });
  }
}
