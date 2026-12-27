/**
 * Embedding configuration resolution (environment is injected via `EnvPort`).
 *
 * Both retrieval paths must respect an explicit local-only setting.
 */
import type { EnvPort } from '../../ports/platform.ts';

export interface EmbeddingOptions {
  mode?: string;
  url?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
}

export interface EmbeddingSettings {
  mode: string;
  url: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

const LOCAL_ONLY = new Set(['local', 'off', 'none', 'disabled']);
const REMOTE_MODES = new Set(['auto', 'remote']);

export function embeddingConfig(options: EmbeddingOptions = {}, env?: EnvPort): EmbeddingSettings {
  const rawEnvMode = env?.get('MC_AGENT_EMBEDDING_MODE');
  const envMode = rawEnvMode === undefined ? undefined : rawEnvMode.trim().toLowerCase();
  const rawMode = options.mode;
  const mode = (rawMode !== undefined && rawMode !== '' ? rawMode
    : envMode !== undefined && envMode !== '' ? envMode : 'auto').trim().toLowerCase();
  const configured = envMode !== undefined && LOCAL_ONLY.has(envMode) ? envMode : mode;
  const normalized = LOCAL_ONLY.has(configured) || REMOTE_MODES.has(configured) ? configured : 'local';
  const rawUrl = options.url ?? env?.get('MC_AGENT_EMBEDDING_URL') ?? '';
  const rawApiKey = options.apiKey ?? env?.get('MC_AGENT_EMBEDDING_API_KEY') ?? '';
  const optModel = options.model;
  const envModel = env?.get('MC_AGENT_EMBEDDING_MODEL');
  const rawModel = optModel !== undefined && optModel !== '' ? optModel
    : envModel !== undefined && envModel !== '' ? envModel : 'text-embedding-3-small';
  const rawTimeout = options.timeoutMs ?? env?.get('MC_AGENT_EMBEDDING_TIMEOUT_MS');
  return {
    mode: normalized,
    url: rawUrl.trim(),
    apiKey: rawApiKey.trim(),
    model: rawModel.trim(),
    timeoutMs: Math.max(500, Number(rawTimeout) || 8000),
  };
}
