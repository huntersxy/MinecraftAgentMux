/**
 * Pure helpers shared by the session routing runtime (chat flattening, host
 * formatting, embedding config, keep-alive normalization).
 */
import { isIPv6 } from 'node:net';
import { asRecord, isRecord, pickString, readProp, toText, toTextOr } from './types.ts';

export const NAV_ENGINE = 'mcagent-a-star';
export const DANGER_HEALTH = 10;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function nowIso(): string {
  return new Date().toISOString();
}

function nbtUnwrap(value: unknown): unknown {
  let current: unknown = value;
  for (let i = 0; i < 12; i += 1) {
    if (
      isRecord(current)
      && !Array.isArray(current)
      && typeof current['type'] === 'string'
      && Object.hasOwn(current, 'value')
      && Object.getPrototypeOf(current) === Object.prototype
    ) {
      const type = current['type'];
      if (type === 'compound') {
        current = current['value'];
        continue;
      }
      if (type === 'list') {
        const inner: unknown = current['value'];
        current = isRecord(inner) && !Array.isArray(inner) ? inner['value'] : inner;
        continue;
      }
      if (type === 'string') {
        current = current['value'];
        continue;
      }
      if (['byte', 'short', 'int', 'long', 'float', 'double'].includes(type)) {
        return String(current['value']);
      }
      current = current['value'];
      continue;
    }
    break;
  }
  return current;
}

/** Flatten a Minecraft chat component / NBT / JSON string into plain text. */
export function flattenChat(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return '';
  if (depth > 14) return '';
  const unwrapped = nbtUnwrap(value);
  if (unwrapped === null || unwrapped === undefined) return '';
  if (typeof unwrapped === 'string') {
    const trimmed = unwrapped.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('"') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(unwrapped);
        if (parsed !== null && typeof parsed === 'object') return flattenChat(parsed, depth + 1);
      } catch {
        // Plain string that happens to start with a brace/bracket.
      }
    }
    return unwrapped;
  }
  if (typeof unwrapped === 'number' || typeof unwrapped === 'boolean') return String(unwrapped);
  if (Array.isArray(unwrapped)) return unwrapped.map((item: unknown) => flattenChat(item, depth + 1)).join('');
  if (typeof unwrapped === 'object') {
    const record = unwrapped as Record<string, unknown>;
    const toString = readProp(unwrapped, 'toString');
    const ctor = readProp(unwrapped, 'constructor');
    if (typeof toString === 'function' && isRecord(ctor) && ctor['name'] === 'ChatMessage') {
      try {
        const text = (toString as unknown as (this: unknown) => unknown).call(unwrapped);
        if (typeof text === 'string') return text;
      } catch {
        // Fall through to structured chat handling.
      }
    }
    const json = readProp(unwrapped, 'json');
    if (isRecord(json) && !record['text'] && !record['extra']) {
      return flattenChat(json, depth + 1);
    }
    let output = '';
    const text = nbtUnwrap(record['text']);
    if (typeof text === 'string') output += text;
    else if (text !== null && typeof text === 'object') output += flattenChat(text, depth + 1);
    const translate = nbtUnwrap(record['translate']);
    const fallback = nbtUnwrap(record['fallback']);
    const withRaw = nbtUnwrap(record['with']);
    if (typeof translate === 'string' || typeof fallback === 'string') {
      const args = Array.isArray(withRaw) ? withRaw.map((item: unknown) => flattenChat(item, depth + 1)) : [];
      if (typeof fallback === 'string') {
        let index = 0;
        output += fallback.replace(/%s/g, () => {
          const arg = args[index];
          index += 1;
          return arg ?? '';
        });
      } else if (typeof translate === 'string') {
        output += translate;
        if (args.length > 0) output += ` ${args.join(' ')}`;
      }
    }
    const extra = nbtUnwrap(record['extra']);
    if (Array.isArray(extra)) output += extra.map((item: unknown) => flattenChat(item, depth + 1)).join('');
    if (output === '' && typeof record['value'] === 'string') output = record['value'];
    if (output === '' && typeof record['name'] === 'string' && record['hoverEvent']) output = record['name'];
    return output;
  }
  return toText(unwrapped);
}

export function truncate(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}…(+${String(text.length - max)} chars)` : text;
}

export function formatHostPort(host: string, port: number): string {
  return isIPv6(host) ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;
}

export interface EmbeddingConfig {
  readonly mode: string;
  readonly url: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs: number;
}

const LOCAL_ONLY_EMBEDDING_MODES = new Set(['local', 'off', 'none', 'disabled']);

/** Port of the legacy embedding configuration resolution (env + memory config). */
export function embeddingConfig(options: unknown = {}): EmbeddingConfig {
  const record = asRecord(options);
  const env = process.env;
  const envMode = env['MC_AGENT_EMBEDDING_MODE']?.trim().toLowerCase();
  const mode = toTextOr(record['mode'], pickString('auto', envMode)).trim().toLowerCase();
  const configured = envMode !== undefined && LOCAL_ONLY_EMBEDDING_MODES.has(envMode) ? envMode : mode;
  const resolvedMode = LOCAL_ONLY_EMBEDDING_MODES.has(configured) || configured === 'auto' || configured === 'remote'
    ? configured
    : 'local';
  return {
    mode: resolvedMode,
    url: toText(record['url'] ?? env['MC_AGENT_EMBEDDING_URL'] ?? '').trim(),
    apiKey: toText(record['apiKey'] ?? env['MC_AGENT_EMBEDDING_API_KEY'] ?? '').trim(),
    model: toTextOr(record['model'], pickString('text-embedding-3-small', env['MC_AGENT_EMBEDDING_MODEL'])).trim(),
    timeoutMs: Math.max(500, Number(record['timeoutMs'] ?? env['MC_AGENT_EMBEDDING_TIMEOUT_MS']) || 8000),
  };
}

export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 30_000;
export const MIN_KEEP_ALIVE_TIMEOUT_MS = 1_000;
export const MAX_KEEP_ALIVE_TIMEOUT_MS = 600_000;
export const MAX_AUTO_KEEP_ALIVE_TIMEOUT_MS = 300_000;

/** Normalize a configured keep-alive timeout: null = auto, 0 = disabled, 1000..600000 ms. */
export function normalizeKeepAliveTimeoutMs(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') {
    throw new RangeError(
      `keepAliveTimeoutMs must be 0 (disable) or an integer in ${String(MIN_KEEP_ALIVE_TIMEOUT_MS)}..${String(MAX_KEEP_ALIVE_TIMEOUT_MS)} ms`,
    );
  }
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || (normalized !== 0 && (normalized < MIN_KEEP_ALIVE_TIMEOUT_MS || normalized > MAX_KEEP_ALIVE_TIMEOUT_MS))) {
    throw new RangeError(
      `keepAliveTimeoutMs must be 0 (disable) or an integer in ${String(MIN_KEEP_ALIVE_TIMEOUT_MS)}..${String(MAX_KEEP_ALIVE_TIMEOUT_MS)} ms`,
    );
  }
  return normalized;
}
