/** Small shared helpers (no external deps). */
import { isIPv6 } from 'node:net';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Returns false on timeout. The caller owns cancellation of the operation. */
export async function finishWithin(operation, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(operation).then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function nowIso() {
  return new Date().toISOString();
}

/** Unwrap prismarine-nbt / NBT-style typed wrappers ({type:'string',value:...}). */
function nbtUnwrap(v) {
  let cur = v;
  for (let i = 0; i < 12; i++) {
    if (cur && typeof cur === 'object' && !Array.isArray(cur) && typeof cur.type === 'string' && Object.prototype.hasOwnProperty.call(cur, 'value') && cur.constructor === Object) {
      if (cur.type === 'compound') { cur = cur.value; continue; }
      if (cur.type === 'list') { cur = cur.value && typeof cur.value === 'object' && !Array.isArray(cur.value) ? cur.value.value : cur.value; continue; }
      if (cur.type === 'string') { cur = cur.value; continue; }
      if (['byte', 'short', 'int', 'long', 'float', 'double'].includes(cur.type)) return String(cur.value);
      cur = cur.value;
      continue;
    }
    break;
  }
  return cur;
}

/** Flatten a Minecraft chat component / NBT / JSON string into plain text. */
export function flattenChat(value, depth = 0) {
  if (value === null || value === undefined) return '';
  if (depth > 14) return '';
  value = nbtUnwrap(value);
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    const s = value.trim();
    if (s.startsWith('{') || s.startsWith('"') || s.startsWith('[')) {
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object') return flattenChat(parsed, depth + 1);
      } catch {
        /* plain string that happens to start with a brace */
      }
    }
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((v) => flattenChat(v, depth + 1)).join('');
  if (typeof value === 'object') {
    if (typeof value.toString === 'function' && value.constructor?.name === 'ChatMessage') {
      try {
        return value.toString();
      } catch {
        /* fall through */
      }
    }
    if (value.json && typeof value.json === 'object' && !value.text && !value.extra) {
      return flattenChat(value.json, depth + 1);
    }
    let out = '';
    const text = nbtUnwrap(value.text);
    if (typeof text === 'string') out += text;
    else if (text && typeof text === 'object') out += flattenChat(text, depth + 1);
    const translate = nbtUnwrap(value.translate);
    const fallback = nbtUnwrap(value.fallback);
    const withRaw = nbtUnwrap(value.with);
    if (typeof translate === 'string' || typeof fallback === 'string') {
      const args = Array.isArray(withRaw) ? withRaw.map((w) => flattenChat(w, depth + 1)) : [];
      if (typeof fallback === 'string') {
        let i = 0;
        out += fallback.replace(/%s/g, () => (i < args.length ? args[i++] : ''));
      } else {
        out += translate;
        if (args.length) out += ' ' + args.join(' ');
      }
    }
    const extra = nbtUnwrap(value.extra);
    if (Array.isArray(extra)) out += extra.map((e) => flattenChat(e, depth + 1)).join('');
    if (!out && typeof value.value === 'string') out = value.value;
    if (!out && typeof value.name === 'string' && value.hoverEvent) out = value.name;
    return out;
  }
  return String(value);
}

export function truncate(str, max = 2000) {
  if (typeof str !== 'string') return str;
  return str.length > max ? str.slice(0, max) + `…(+${str.length - max} chars)` : str;
}

export function toJsonSafe(value, maxDepth = 8) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/** Convert a duration or tick count to milliseconds (20 ticks = 1s). */
export function ticksToMs(ticks) {
  return Math.max(0, Math.round((Number(ticks) || 0) * 50));
}

export function parseHostPort(input, defaultPort = 25565) {
  if (typeof input !== 'string' || !input.trim()) return null;
  let s = input.trim();
  // strip schemes like minecraft:// or tcp://
  s = s.replace(/^[a-z]+:\/\//i, '');
  s = s.replace(/\/.*$/, '');
  let host = s;
  let port = defaultPort;
  const m = s.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (m) {
    host = m[1];
    if (!isIPv6(host)) return null;
    if (m[2]) port = Number(m[2]);
  } else {
    const idx = s.indexOf(':');
    if (idx !== -1 && !isIPv6(s)) {
      host = s.slice(0, idx);
      const rawPort = s.slice(idx + 1);
      if (!/^\d+$/.test(rawPort)) return null;
      port = Number(rawPort);
    }
  }
  if (!host || /[\s\[\]@?#\\]/.test(host)) return null;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
  return { host, port };
}

export function formatHostPort(host, port) {
  return isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Read backend.state() whether the backend implements it synchronously
 * (Mineflayer protocol bot) or returns a promise (HeadlessMC / bridges).
 * Never throws: callers use this for best-effort context or safety checks.
 */
export async function readBackendState(backend, fallback = null) {
  if (!backend || typeof backend.state !== 'function') return fallback;
  try {
    const result = await Promise.resolve().then(() => backend.state());
    return result ?? fallback;
  } catch {
    return fallback;
  }
}
