/**
 * Shared low-level helpers for protocol and client backends (`src/backends/**`).
 */

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (isRecord(error) && typeof error['message'] === 'string') return error['message'];
  return String(error);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Returns false on timeout. The caller owns cancellation of the operation. */
export async function finishWithin(operation: unknown, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(operation).then((): boolean => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout((): void => {
          resolve(false);
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Unwrap prismarine-nbt / NBT-style typed wrappers ({type:'string',value:...}). */
function nbtUnwrap(v: unknown): unknown {
  let cur: unknown = v;
  for (let i = 0; i < 12; i++) {
    if (
      isRecord(cur)
      && typeof cur['type'] === 'string'
      && Object.prototype.hasOwnProperty.call(cur, 'value')
      && cur.constructor === Object
    ) {
      const nbtType = cur['type'];
      const inner = cur['value'];
      if (nbtType === 'compound') {
        cur = inner;
        continue;
      }
      if (nbtType === 'list') {
        cur = isRecord(inner) ? inner['value'] : inner;
        continue;
      }
      if (nbtType === 'string') {
        cur = inner;
        continue;
      }
      if (
        nbtType === 'byte'
        || nbtType === 'short'
        || nbtType === 'int'
        || nbtType === 'long'
        || nbtType === 'float'
        || nbtType === 'double'
      ) {
        return String(inner);
      }
      cur = inner;
      continue;
    }
    break;
  }
  return cur;
}

/** Flatten a Minecraft chat component / NBT / JSON string into plain text. */
export function flattenChat(rawValue: unknown, depth = 0): string {
  if (rawValue === null || rawValue === undefined) return '';
  if (depth > 14) return '';
  const value = nbtUnwrap(rawValue);
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    const s = value.trim();
    if (s.startsWith('{') || s.startsWith('"') || s.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(s);
        if (parsed !== null && typeof parsed === 'object') return flattenChat(parsed, depth + 1);
      } catch {
        /* plain string that happens to start with a brace */
      }
    }
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((v): string => flattenChat(v, depth + 1)).join('');
  if (typeof value === 'object') {
    const obj = value as UnknownRecord;
    const ctorName = (value as { constructor?: { name?: string } }).constructor?.name;
    if (ctorName === 'ChatMessage' && typeof (value as { toString?: unknown }).toString === 'function') {
      try {
        return (value as { toString(): string }).toString();
      } catch {
        /* fall through */
      }
    }
    if (isRecord(obj['json']) && !obj['text'] && !obj['extra']) {
      return flattenChat(obj['json'], depth + 1);
    }
    let out = '';
    const text = nbtUnwrap(obj['text']);
    if (typeof text === 'string') out += text;
    else if (text !== null && typeof text === 'object') out += flattenChat(text, depth + 1);
    const translate = nbtUnwrap(obj['translate']);
    const fallback = nbtUnwrap(obj['fallback']);
    const withRaw = nbtUnwrap(obj['with']);
    if (typeof translate === 'string' || typeof fallback === 'string') {
      const args = Array.isArray(withRaw) ? withRaw.map((w): string => flattenChat(w, depth + 1)) : [];
      if (typeof fallback === 'string') {
        let i = 0;
        out += fallback.replace(/%s/g, (): string => (i < args.length ? (args[i++] ?? '') : ''));
      } else if (typeof translate === 'string') {
        out += translate;
        if (args.length > 0) out += ` ${args.join(' ')}`;
      }
    }
    const extra = nbtUnwrap(obj['extra']);
    if (Array.isArray(extra)) out += extra.map((e): string => flattenChat(e, depth + 1)).join('');
    if (out === '' && typeof obj['value'] === 'string') out = obj['value'];
    if (out === '' && typeof obj['name'] === 'string' && obj['hoverEvent']) out = obj['name'];
    return out;
  }
  return typeof value === 'bigint' ? value.toString() : '';
}

export function truncate(str: string, max = 2000): string {
  return str.length > max ? `${str.slice(0, max)}…(+${str.length - max} chars)` : str;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
