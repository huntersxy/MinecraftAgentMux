import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { startApplication } from '../../src/app/main.ts';
import { createSessionRuntime } from '../../src/app/session-runtime.ts';
import type { SessionManager, SessionManagerOptions } from '../../src/app/session-manager.ts';
import type { ProcessCore } from '../../src/app/runtime-core.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import { createPresetSandbox } from '../../src/runtime/sandbox/preset-sandbox.ts';
import type { SessionIdentity } from '../../src/ports/index.ts';
import type { IdleOpportunity } from '../../src/modules/idle/index.ts';

const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'e2e.test:25565',
  host: 'e2e.test',
  port: 25565,
  dimension: 'overworld',
  worldId: 'E2E',
});

function createRawBackend(): EventEmitter {
  const raw = new EventEmitter();
  return Object.assign(raw, {
    state: (): Record<string, unknown> => ({
      connected: true, inWorld: true, dead: false, username: 'Bot', health: 20, food: 20, oxygen: 20,
      position: { x: 0, y: 64, z: 0 }, blockPosition: { x: 0, y: 64, z: 0 },
      game: { dimension: 'overworld', gameMode: 'survival' }, time: { timeOfDay: 6000 },
    }),
    inventory: (): Record<string, unknown> => ({ items: [], counts: {} }),
    observe: (): Record<string, unknown> => ({ nearbyEntities: { entities: [] } }),
    blocksAt: (): Record<string, unknown> => ({ blocks: [] }),
    findBlocks: (): Record<string, unknown> => ({ blocks: [] }),
    look: (): Record<string, unknown> => ({ ok: true }),
    move: (): Record<string, unknown> => ({ ok: true }),
    equip: (): Record<string, unknown> => ({ ok: true }),
    interact: (): Record<string, unknown> => ({ ok: true }),
    chat: (): Record<string, unknown> => ({ ok: true }),
    container: (): Record<string, unknown> => ({ open: false, slots: [] }),
    click: (): Record<string, unknown> => ({ ok: true }),
  });
}

function createFakeCore(): ProcessCore {
  return {
    platform: nodePlatform,
    env: { get: (): string | undefined => undefined },
    db: {
      pool: null,
      appliedMigrations: [],
      owned: false,
      close: (): Promise<void> => Promise.resolve(),
    },
    memory: null as unknown as ProcessCore['memory'],
    memoryRepository: null,
    atlasRepository: null,
    presetRepository: null,
    presetRegistry: null,
    presetSandbox: createPresetSandbox({}),
    adapterContext: null,
    close: (): Promise<void> => Promise.resolve(),
  };
}

async function readChatWakeup(url: string, trigger: () => void, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  try {
    const response = await fetch(url, { headers: { accept: 'text/event-stream' }, signal: controller.signal });
    assert.equal(response.status, 200);
    assert.ok(response.body !== null);
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder();
    let text = '';
    trigger();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      if (text.includes('event: wakeup')) break;
    }
    await reader.cancel().catch((): void => undefined);
    return text;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

void test('raw game chat event flows through SessionRuntime, Companion routing and the chat SSE stream', async () => {
  const raw = createRawBackend();
  type Runtime = Awaited<ReturnType<typeof createSessionRuntime>>;
  const runtimeBox: { current: Runtime | null } = { current: null };
  let resolveRuntime: ((runtime: Runtime) => void) | null = null;
  const runtimePromise = new Promise<Runtime>((resolve) => { resolveRuntime = resolve; });
  let companionPublishCount = 0;
  const managerFake: SessionManager = {
    connect: () => Promise.reject(new Error('not used in this test')),
    disconnect: () => Promise.reject(new Error('not used in this test')),
    status: (): Promise<Record<string, unknown>> => Promise.resolve({
      connected: true, inWorld: true, username: 'Bot', owner: 'Alex', state: 'connected',
    }),
    current: () => {
      const active = runtimeBox.current;
      if (active === null) return null;
      return {
        identity: IDENTITY,
        scopeKey: active.scopeKey,
        runtime: active,
        backend: raw,
        mode: 'mineflayer',
        backendKind: 'mineflayer',
        host: IDENTITY.host,
        port: IDENTITY.port,
        username: 'Bot',
        owner: { name: 'Alex' },
        connectedAt: new Date().toISOString(),
        fromCache: false,
      };
    },
    bindServerHooks: () => ({
      status: (): Promise<Record<string, unknown>> => Promise.resolve({ connected: true }),
      connect: () => Promise.reject(new Error('not used')),
      disconnect: () => Promise.reject(new Error('not used')),
    }),
    shutdown: async (): Promise<void> => {
      const active = runtimeBox.current;
      if (active !== null) await active.dispose();
      runtimeBox.current = null;
    },
    onChange: () => (): void => undefined,
  };

  const app = await startApplication({
    host: '127.0.0.1',
    port: 0,
    handleSignals: false,
    owner: 'Alex',
    createProcessCore: () => Promise.resolve(createFakeCore()),
    runtimeOptions: { idle: { enabled: false } },
    createSessionManager: (managerOptions: SessionManagerOptions): SessionManager => {
      // Capture the gameEvents callback wired by startApplication to companion.publishEvent.
      const runtimeOptions = managerOptions.runtimeOptions ?? {};
      const gameEvents = runtimeOptions.gameEvents;
      let wrappedEvents = gameEvents;
      if (gameEvents !== undefined && gameEvents !== false) {
        const innerOnEvent = gameEvents.onEvent;
        if (innerOnEvent !== undefined) {
          wrappedEvents = {
            ...gameEvents,
            onEvent: async (event: Parameters<typeof innerOnEvent>[0]): Promise<void> => {
              companionPublishCount += 1;
              await innerOnEvent(event);
            },
          };
        }
      }
      void (async (): Promise<void> => {
        const created = await createSessionRuntime({
          ...runtimeOptions,
          core: { platform: nodePlatform },
          backend: raw,
          identity: IDENTITY,
          idle: false,
          ...(wrappedEvents !== undefined ? { gameEvents: wrappedEvents } : {}),
        });
        runtimeBox.current = created;
        resolveRuntime?.(created);
      })();
      return {
        ...managerFake,
        current: () => managerFake.current(),
      };
    },
  });

  try {
    const runtime = await runtimePromise;
    assert.ok(runtime.gameEvents !== null);
    runtime.start();
    assert.equal(runtime.gameEvents.isRunning(), true);

    const sseText = await readChatWakeup(
      `${app.url}/api/layers/stream?audience=chat`,
      (): void => {
        raw.emit('gameEvent', {
          type: 'chat',
          data: { at: new Date().toISOString(), sender: 'Alex', text: '<Alex> hello Bot, come here' },
        });
      },
      4000,
    );
    assert.match(sseText, /event: wakeup/);
    assert.match(sseText, /player_chat|chat/);
    assert.ok(companionPublishCount >= 1, 'game event should be forwarded to companion.publishEvent');
  } finally {
    await app.close();
  }
});

void test('idle opportunities and replan events published by SessionRuntime wake the Worker layer through startApplication', async () => {
  let idleOptions: {
    readonly onOpportunity?: (opportunity: IdleOpportunity) => void;
    readonly onEvent?: (type: string, data: Readonly<Record<string, unknown>>) => void;
  } | undefined;
  const app = await startApplication({
    host: '127.0.0.1',
    port: 0,
    handleSignals: false,
    owner: 'Alex',
    createProcessCore: () => Promise.resolve(createFakeCore()),
    runtimeOptions: { idle: { enabled: false } },
    createSessionManager: (managerOptions: SessionManagerOptions): SessionManager => {
      const runtimeOptions = managerOptions.runtimeOptions ?? {};
      idleOptions = runtimeOptions.idle === false || runtimeOptions.idle === undefined
        ? undefined
        : runtimeOptions.idle;
      return {
        connect: () => Promise.reject(new Error('not used')),
        disconnect: () => Promise.reject(new Error('not used')),
        status: () => Promise.resolve({}),
        current: () => null,
        bindServerHooks: () => ({
          status: () => Promise.resolve({}),
          connect: () => Promise.reject(new Error('not used')),
          disconnect: () => Promise.reject(new Error('not used')),
        }),
        shutdown: () => Promise.resolve(),
        onChange: () => (): void => undefined,
      };
    },
  });
  try {
    assert.ok(idleOptions !== undefined);
    assert.equal(typeof idleOptions.onOpportunity, 'function');
    assert.equal(typeof idleOptions.onEvent, 'function');
    const frames: unknown[] = [];
    const stream = app.companionRuntime.companion.openStream('worker', (frame) => { frames.push(frame); });
    try {
      idleOptions.onOpportunity?.({
        kind: 'idle_opportunity',
        reason: 'replan',
        planId: 'plan-1',
        summary: 'Plan needs redesign after a mining failure',
        at: new Date().toISOString(),
      });
      idleOptions.onEvent?.('idle_replan_needed', { reason: 'stuck', planId: 'plan-2', summary: 'Replan after stuck' });
      for (let i = 0; i < 30 && frames.length < 2; i += 1) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
      }
    } finally {
      stream.unsubscribe();
    }
    assert.ok(frames.length >= 2, `expected two worker wakeups, got ${String(frames.length)}`);
    const text = JSON.stringify(frames);
    assert.match(text, /idle_opportunity/);
    assert.match(text, /idle_replan_needed|Plan needs redesign|Replan after stuck/);
  } finally {
    await app.close();
  }
});
