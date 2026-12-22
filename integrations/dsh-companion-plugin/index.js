/** Host half of the Minecraft Companion DeepSeek Harness plugin. */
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
