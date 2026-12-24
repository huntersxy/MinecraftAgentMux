/** Tiny logger: timestamped lines to stderr, optional file, and an in-memory ring buffer. */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class Logger {
  constructor({ name = 'minecraft-agent-mux', file = null, level = 'info', bufferSize = 500, mirrorToConsole = true } = {}) {
    this.name = name;
    this.file = file;
    this.level = level;
    this.levels = { debug: 10, info: 20, warn: 30, error: 40 };
    this.buffer = [];
    this.bufferSize = bufferSize;
    this.mirrorToConsole = mirrorToConsole;
    if (file) {
      try {
        mkdirSync(dirname(file), { recursive: true });
      } catch {
        /* ignore */
      }
    }
  }

  log(level, message, extra) {
    if ((this.levels[level] ?? 20) < (this.levels[this.level] ?? 20)) return;
    const line = `[${new Date().toISOString()}] [${this.name}] ${level.toUpperCase()} ${message}${extra !== undefined ? ' ' + safeStringify(extra) : ''}`;
    this.buffer.push(line);
    if (this.buffer.length > this.bufferSize) this.buffer.splice(0, this.buffer.length - this.bufferSize);
    if (this.mirrorToConsole) process.stderr.write(line + '\n');
    if (this.file) {
      try {
        appendFileSync(this.file, line + '\n');
      } catch {
        /* logging must never throw */
      }
    }
  }

  debug(message, extra) {
    this.log('debug', message, extra);
  }
  info(message, extra) {
    this.log('info', message, extra);
  }
  warn(message, extra) {
    this.log('warn', message, extra);
  }
  error(message, extra) {
    this.log('error', message, extra);
  }
  tail(n = 50) {
    return this.buffer.slice(-n);
  }
}

function safeStringify(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
