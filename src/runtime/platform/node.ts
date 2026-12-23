/**
 * Node.js implementations of the platform ports.
 *
 * This is an adapter layer outside `src/modules/**`: domain modules only see
 * the port interfaces in `src/ports/platform.ts`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type {
  AsyncContextPort,
  ClockPort,
  EnvPort,
  FileStorePort,
  HashPort,
  HttpClientPort,
  HttpRequestInit,
  HttpResponsePort,
  IdPort,
  PlatformPorts,
} from '../../ports/platform.ts';

const nodeClock: ClockPort = Object.freeze({
  nowMs: (): number => Date.now(),
  nowIso: (): string => new Date().toISOString(),
});

const nodeIds: IdPort = Object.freeze({
  uuid: (): string => randomUUID(),
});

const nodeHashes: HashPort = Object.freeze({
  sha1Hex: (text: string): string => createHash('sha1').update(text).digest('hex'),
});

const nodeFiles: FileStorePort = Object.freeze({
  exists: (file: string): boolean => existsSync(file),
  readText: (file: string): string => readFileSync(file, 'utf8'),
  writeText: (file: string, text: string): void => {
    writeFileSync(file, text, 'utf8');
  },
  rename: (from: string, to: string): void => {
    renameSync(from, to);
  },
  ensureDir: (dir: string): void => {
    mkdirSync(dir, { recursive: true });
  },
  dirname: (file: string): string => path.dirname(file),
  join: (...parts: string[]): string => path.join(...parts),
});

const nodeEnv: EnvPort = Object.freeze({
  get: (name: string): string | undefined => process.env[name],
});

function wrapResponse(response: Response): HttpResponsePort {
  return {
    ok: response.ok,
    status: response.status,
    arrayBuffer: (): Promise<ArrayBuffer> => response.arrayBuffer(),
    text: (): Promise<string> => response.text(),
    json: (): Promise<unknown> => response.json().then((value: unknown) => value),
  };
}

const nodeHttp: HttpClientPort = Object.freeze({
  fetch: async (url: string, init: HttpRequestInit = {}): Promise<HttpResponsePort> => {
    const controller = new AbortController();
    const timeoutMs = init.timeoutMs ?? 0;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        controller.abort();
      }, timeoutMs)
      : null;
    try {
      const request: RequestInit = {
        method: init.method ?? 'GET',
        signal: controller.signal,
      };
      if (init.headers !== undefined) request.headers = init.headers;
      if (init.body !== undefined) request.body = init.body;
      if (init.redirect !== undefined) request.redirect = init.redirect;
      const response = await fetch(url, request);
      return wrapResponse(response);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  },
});

function createNodeAsyncContext<TStore>(): AsyncContextPort<TStore> {
  const storage = new AsyncLocalStorage<TStore>();
  return {
    getStore: (): TStore | undefined => storage.getStore(),
    run: <TResult>(store: TStore, fn: () => TResult): TResult => storage.run(store, fn),
  };
}

export const nodePlatform: PlatformPorts = Object.freeze({
  clock: nodeClock,
  ids: nodeIds,
  hashes: nodeHashes,
  files: nodeFiles,
  env: nodeEnv,
  http: nodeHttp,
  createAsyncContext: createNodeAsyncContext,
});
