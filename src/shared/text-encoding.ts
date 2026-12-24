/**
 * Automatic encoding fallback & garbled-chat safeguards.
 *
 * Solves two common Windows / cross-client text corruption pitfalls:
 *  1. Clients sending GBK/GB18030/CP936 JSON bytes (e.g. Windows cmd/curl) instead of UTF-8:
 *     `decodeHttpBody` tries strict UTF-8 first, then transparently falls back to `gb18030` -> `latin1`.
 *  2. Windows PowerShell 5.1 `Invoke-RestMethod -Body '<string>'` silently replacing non-ASCII
 *     characters with ASCII `?` (0x3F) before sending bytes on the wire:
 *     `normalizeChatMessage` supports `messageBase64` (lossless UTF-8 transport) and blocks
 *     obviously encoding-corrupted `???` / U+FFFD messages before they spam in-game chat
 *     (unless `force: true` is passed).
 */
import { AgentError, CODES } from './errors.ts';

export interface DecodedBody {
  text: string;
  encoding: string;
}

export interface DecodedJsonBody {
  value: unknown;
  encoding: string;
}

export type GarbledChatReason = 'replacement_char' | 'question_mark_flood' | 'question_mark_pattern';

export interface GarbledChatInfo {
  reason: GarbledChatReason;
  questionCount: number;
  questionRatio: number;
}

export interface ChatArgsInput {
  message?: unknown;
  messageBase64?: unknown;
  force?: unknown;
  allowGarbled?: unknown;
  [key: string]: unknown;
}

export type NormalizedChatArgs = ChatArgsInput & { message: string };

function normalizeCharsetLabel(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (!s) return null;
  if (s === 'utf8' || s === 'utf-8') return 'utf-8';
  if (s === 'gbk' || s === 'gb2312' || s === 'cp936' || s === 'x-gbk' || s === 'gb18030') return 'gb18030';
  if (s === 'latin1' || s === 'iso-8859-1' || s === 'windows-1252') return 'windows-1252';
  return s;
}

function extractCharset(contentType: string): string | null {
  const match = /charset\s*=\s*([^;\s]+)/i.exec(contentType);
  const label = match?.[1];
  return label === undefined ? null : normalizeCharsetLabel(label);
}

/**
 * Decode an HTTP request body Buffer into a JS string with automatic fallback:
 *  explicit non-UTF-8 charset -> strict UTF-8 -> GB18030 (GBK/CP936) -> Latin-1.
 */
export function decodeHttpBody(
  buffer: Buffer | Uint8Array | null | undefined,
  contentType = '',
): DecodedBody {
  if (!buffer || buffer.length === 0) return { text: '', encoding: 'utf-8' };
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const declared = extractCharset(contentType);

  if (declared && declared !== 'utf-8') {
    try {
      const text = new TextDecoder(declared, { fatal: true }).decode(buf);
      return { text, encoding: declared };
    } catch {
      /* fall through to auto-detection */
    }
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text, encoding: 'utf-8' };
    /* not valid UTF-8 — try GB18030 (covers GBK / GB2312 / Windows CP936) */
  } catch {
    // Fall through to legacy encodings below.
  }

  try {
    const text = new TextDecoder('gb18030', { fatal: true }).decode(buf);
    return { text, encoding: 'gb18030' };
  } catch {
    /* fall back to lossless byte-to-codepoint latin1 */
  }

  return { text: buf.toString('latin1'), encoding: 'latin1' };
}

/**
 * Decode and JSON.parse an HTTP request body Buffer with BOM stripping and charset fallback.
 */
export function decodeJsonBody(
  buffer: Buffer | Uint8Array | null | undefined,
  contentType = '',
): DecodedJsonBody {
  const { text, encoding } = decodeHttpBody(buffer, contentType);
  const cleaned = text.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) return { value: {}, encoding };
  return { value: JSON.parse(cleaned) as unknown, encoding };
}

/**
 * Detect chat strings that were almost certainly mangled by lossy charset conversion
 * (e.g. U+FFFD replacement chars or PowerShell 5.1 replacing CJK text with `???`).
 * Returns null if the message looks clean, or `{ reason, questionCount, questionRatio }`.
 */
export function detectGarbledChat(message: string | null | undefined): GarbledChatInfo | null {
  const text = message ?? '';
  if (!text) return null;
  if (text.includes('\uFFFD')) {
    return { reason: 'replacement_char', questionCount: 0, questionRatio: 0 };
  }
  // Never flag slash commands (e.g. /tellraw or command syntax)
  if (text.startsWith('/')) return null;

  const nonWs = text.replace(/\s+/g, '');
  if (!nonWs.length) return null;
  const qCount = nonWs.match(/\?/g)?.length ?? 0;
  const qRatio = qCount / nonWs.length;

  // Catch PowerShell 5.1 Latin-1 lossy conversion like "??(???/???/???/???)?????????!"
  // without false-positiving on normal questions ("?", "??", "???", "what???").
  if (qCount >= 4 && qRatio >= 0.45) {
    return { reason: 'question_mark_flood', questionCount: qCount, questionRatio: Math.round(qRatio * 1000) / 1000 };
  }
  if (qCount >= 4 && /\?{2,}[^\s\w?]+\?{2,}/.test(nonWs)) {
    return { reason: 'question_mark_pattern', questionCount: qCount, questionRatio: Math.round(qRatio * 1000) / 1000 };
  }
  return null;
}

/**
 * Resolve `message` (or `messageBase64`) for `mc_chat` and guard against encoding corruption.
 */
export function normalizeChatArgs(args: ChatArgsInput = {}): NormalizedChatArgs {
  let message = args.message;
  const rawBase64 = args.messageBase64;
  if ((message === undefined || message === null || message === '') && typeof rawBase64 === 'string' && rawBase64.trim()) {
    try {
      const raw = Buffer.from(rawBase64.trim(), 'base64');
      message = decodeHttpBody(raw).text;
    } catch {
      throw new AgentError(CODES.INVALID_ARGS, 'messageBase64 is not valid base64');
    }
  }
  if (typeof message !== 'string' || !message.trim()) {
    throw new AgentError(CODES.INVALID_ARGS, 'message (or messageBase64) must be a non-empty string');
  }
  if (args.force !== true && args.allowGarbled !== true) {
    const garbled = detectGarbledChat(message);
    if (garbled) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        `Refused to send likely encoding-corrupted chat message (${garbled.reason}): "${message.slice(0, 80)}". ` +
          'On Windows PowerShell 5.1, pass UTF-8 bytes ([System.Text.Encoding]::UTF8.GetBytes($json) with Content-Type: application/json; charset=utf-8), ' +
          'or pass messageBase64 (UTF-8 base64), or use MCP JSON-RPC / `node src/legacy/index.js tool chat ...`. Pass force=true if the question marks were intentional.',
        { garbled, preview: message.slice(0, 80) },
      );
    }
  }
  return { ...args, message };
}
