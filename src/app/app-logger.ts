/**
 * Minimal stderr logger for the application entry point.
 *
 * This is intentionally dependency-free: the logger port only needs four
 * levels, and a logging sink must never break the caller. Debug output is off
 * by default; `quiet` keeps only errors.
 */
import type { LoggerPort } from '../ports/platform.ts';

export interface StderrLoggerOptions {
  /** Suppress info/warn/debug; errors are always written. */
  readonly quiet?: boolean;
  /** Enable debug lines (off by default). */
  readonly debug?: boolean;
  /** Output sink; defaults to `process.stderr.write`. */
  readonly write?: (line: string) => void;
  /** Line prefix; defaults to `[mc-agent]`. */
  readonly prefix?: string;
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

function formatExtra(extra: unknown): string {
  if (extra === undefined) return '';
  if (typeof extra === 'string') return ` ${extra}`;
  if (extra instanceof Error) return ` ${extra.name}: ${extra.message}`;
  try {
    const serialized: unknown = JSON.stringify(extra);
    return typeof serialized === 'string' ? ` ${serialized}` : '';
  } catch {
    return ' [unserializable]';
  }
}

/**
 * Creates a `LoggerPort` writing one line per entry to stderr (or a custom
 * sink). Every write is guarded so a failing sink cannot break shutdown,
 * request handling or game-session lifecycle code.
 */
export function createStderrLogger(options: StderrLoggerOptions = {}): LoggerPort {
  const quiet = options.quiet === true;
  const debugEnabled = options.debug === true && !quiet;
  const prefix = options.prefix ?? '[mc-agent]';
  const write = options.write ?? ((line: string): void => {
    process.stderr.write(line);
  });

  const emit = (level: LogLevel, message: string, extra?: unknown): void => {
    if (level === 'debug' && !debugEnabled) return;
    if (quiet && level !== 'error') return;
    const line = `${new Date().toISOString()} ${prefix} ${level.toUpperCase()} ${message}${formatExtra(extra)}\n`;
    try {
      write(line);
    } catch {
      // A logging sink must never break the caller.
    }
  };

  return {
    debug: (message: string, extra?: unknown): void => {
      emit('debug', message, extra);
    },
    info: (message: string, extra?: unknown): void => {
      emit('info', message, extra);
    },
    warn: (message: string, extra?: unknown): void => {
      emit('warn', message, extra);
    },
    error: (message: string, extra?: unknown): void => {
      emit('error', message, extra);
    },
  };
}
