// Both retrieval paths must respect an explicit local-only setting.
const localOnly = new Set(['local', 'off', 'none', 'disabled']);
export function embeddingConfig(options = {}) {
  const env = process.env;
  const envMode = env.MC_AGENT_EMBEDDING_MODE?.trim().toLowerCase();
  const mode = String(options.mode || envMode || 'auto').trim().toLowerCase();
  const configured = localOnly.has(envMode) ? envMode : mode;
  return {
    mode: localOnly.has(configured) || ['auto', 'remote'].includes(configured) ? configured : 'local',
    url: String(options.url ?? env.MC_AGENT_EMBEDDING_URL ?? '').trim(),
    apiKey: String(options.apiKey ?? env.MC_AGENT_EMBEDDING_API_KEY ?? '').trim(),
    model: String(options.model || env.MC_AGENT_EMBEDDING_MODEL || 'text-embedding-3-small').trim(),
    timeoutMs: Math.max(500, Number(options.timeoutMs ?? env.MC_AGENT_EMBEDDING_TIMEOUT_MS) || 8000),
  };
}
