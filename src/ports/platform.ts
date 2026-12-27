/**
 * Platform ports injected into domain modules.
 *
 * Modules may not import Node built-ins or touch process/global state directly;
 * every effectful platform capability is provided through one of these ports.
 */

export interface ClockPort {
  nowMs(): number;
  nowIso(): string;
}

export interface IdPort {
  uuid(): string;
}

export interface HashPort {
  sha1Hex(text: string): string;
}

export interface FileStorePort {
  exists(file: string): boolean;
  readText(file: string): string;
  writeText(file: string, text: string): void;
  rename(from: string, to: string): void;
  ensureDir(dir: string): void;
  dirname(file: string): string;
  join(...parts: string[]): string;
}

export interface EnvPort {
  get(name: string): string | undefined;
}

export interface LoggerPort {
  debug(message: string, extra?: unknown): void;
  info(message: string, extra?: unknown): void;
  warn(message: string, extra?: unknown): void;
  error(message: string, extra?: unknown): void;
}

export interface HttpRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  redirect?: 'error' | 'follow' | 'manual';
}

export interface HttpResponsePort {
  readonly ok: boolean;
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export interface HttpClientPort {
  fetch(url: string, init?: HttpRequestInit): Promise<HttpResponsePort>;
}

export interface AsyncContextPort<TStore> {
  getStore(): TStore | undefined;
  run<TResult>(store: TStore, fn: () => TResult): TResult;
}

export interface PlatformPorts {
  clock: ClockPort;
  ids: IdPort;
  hashes: HashPort;
  files: FileStorePort;
  env: EnvPort;
  http: HttpClientPort;
  createAsyncContext<TStore>(): AsyncContextPort<TStore>;
}
