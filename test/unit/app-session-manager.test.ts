import test from 'node:test';
import assert from 'node:assert/strict';

import type { SessionIdentity } from '../../src/ports/index.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import type { SessionControlPort } from '../../src/interfaces/http/app-server.ts';
import type { PassiveSchedulerPort } from '../../src/modules/perception/index.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import {
  createSessionRuntime,
  type SessionRuntime,
  type SessionRuntimeOptions,
} from '../../src/app/session-runtime.ts';
import {
  createSessionManager,
  type ConnectedBackend,
  type ConnectRequest,
  type DisconnectOptions,
  type LegacyAdapterRegistryLike,
  type LegacyBackendRegistryLike,
  type LegacyDecideOptions,
  type LegacyHeadlessMcBackendOptions,
  type LegacyMineflayerBackendOptions,
  type LegacyProbeOptions,
  type LegacyServerCacheLike,
  type SessionChangeEvent,
  type SessionManager,
  type SessionManagerOptions,
} from '../../src/app/session-manager.ts';
import type { ToolCallResult } from '../../src/tools/core/index.ts';

/* -------------------------------------------------------------------------- */
/* Small guards/helpers                                                       */
/* -------------------------------------------------------------------------- */

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, message = 'expected object'): UnknownRecord {
  assert.ok(isRecord(value), message);
  return value;
}

function structuredOf(result: ToolCallResult): UnknownRecord {
  assert.ok(result.structured !== undefined, 'tool result should carry a structured payload');
  return asRecord(result.structured, 'expected structured payload to be an object');
}

async function expectAgentError(run: () => unknown, code: string): Promise<AgentError> {
  let caught: unknown;
  try {
    await run();
  } catch (error: unknown) {
    caught = error;
  }
  assert.ok(caught instanceof AgentError, `expected AgentError(${code}), got ${String(caught)}`);
  assert.equal(caught.code, code);
  return caught;
}

/* -------------------------------------------------------------------------- */
/* Test doubles                                                               */
/* -------------------------------------------------------------------------- */

const DEFAULT_RAW_STATE: UnknownRecord = {
  position: { x: 0.5, y: 64, z: 0.5 },
  dimension: 'overworld',
  inWorld: true,
  health: 20,
  food: 20,
  oxygen: 300,
  onGround: true,
  inWater: false,
  inLava: false,
  dead: false,
  flying: false,
  gameMode: 'survival',
};

interface FakeRawBackendOptions {
  readonly name?: string;
  readonly state?: UnknownRecord;
  readonly worldIdentity?: unknown;
  readonly disconnectError?: Error;
  readonly stateError?: Error;
}

class FakeRawBackend {
  readonly name: string;
  connected = true;
  inWorld = true;
  worldIdentity: unknown;
  readonly disconnectCalls: UnknownRecord[] = [];
  stateCalls = 0;
  readonly stateValue: UnknownRecord;
  private readonly disconnectError: Error | undefined;
  private readonly stateError: Error | undefined;

  constructor(options: FakeRawBackendOptions = {}) {
    this.name = options.name ?? 'fake';
    this.stateValue = options.state ?? {
      ...DEFAULT_RAW_STATE,
      position: { x: 0.5, y: 64, z: 0.5 },
    };
    this.worldIdentity = options.worldIdentity;
    this.disconnectError = options.disconnectError;
    this.stateError = options.stateError;
  }

  state(): unknown {
    this.stateCalls += 1;
    if (this.stateError !== undefined) throw this.stateError;
    return { ...this.stateValue, position: { ...asRecord(this.stateValue['position']) } };
  }

  status(): unknown {
    return { ok: true, connected: this.connected, inWorld: this.inWorld, backend: 'fake' };
  }

  observe(): unknown {
    return {
      ok: true,
      state: this.state(),
      nearbyBlocks: { radius: 8, nonAir: 0 },
      nearbyEntities: { entities: [] },
    };
  }

  inventory(): unknown {
    return { ok: true, items: [], counts: {} };
  }

  disconnect(options: UnknownRecord = {}): unknown {
    this.disconnectCalls.push(options);
    this.connected = false;
    this.inWorld = false;
    if (this.disconnectError !== undefined) throw this.disconnectError;
    return { disconnected: true };
  }
}

interface ConnectorFake {
  readonly connectBackend: (request: ConnectRequest) => Promise<ConnectedBackend>;
  readonly calls: ConnectRequest[];
  readonly backends: FakeRawBackend[];
}

function createConnectorFake(
  handler?: (request: ConnectRequest, index: number) => ConnectedBackend | Promise<ConnectedBackend>,
): ConnectorFake {
  const calls: ConnectRequest[] = [];
  const backends: FakeRawBackend[] = [];
  let index = 0;
  const connectBackend = async (request: ConnectRequest): Promise<ConnectedBackend> => {
    const callIndex = index;
    index += 1;
    calls.push(request);
    if (handler !== undefined) {
      const result = await handler(request, callIndex);
      if (result.backend instanceof FakeRawBackend) backends.push(result.backend);
      return result;
    }
    const backend = new FakeRawBackend({ name: 'mineflayer' });
    backends.push(backend);
    return {
      backend,
      identity: {
        serverKey: 'ignored-server-key',
        host: request.host,
        port: request.port ?? 25565,
        dimension: 'minecraft:Overworld',
        worldId: `world-${String(callIndex)}`,
      },
      username: request.username ?? 'Bot',
      requestedUsername: request.username ?? 'Bot',
      mode: 'mineflayer',
      backendKind: 'mineflayer',
      auth: request.auth ?? 'offline',
    };
  };
  return { connectBackend, calls, backends };
}

interface FakeSchedulerHandle {
  readonly scheduler: PassiveSchedulerPort;
  readonly intervals: number[];
  readonly cancelCount: () => number;
}

function createFakeScheduler(): FakeSchedulerHandle {
  const intervals: number[] = [];
  let cancels = 0;
  return {
    intervals,
    cancelCount: () => cancels,
    scheduler: {
      every(intervalMs: number): () => void {
        intervals.push(intervalMs);
        return (): void => {
          cancels += 1;
        };
      },
    },
  };
}

interface FakeRuntimeOptions {
  readonly disposeError?: Error;
  readonly startError?: Error;
  readonly scopeKey?: string;
}

interface FakeRuntimeHandle {
  readonly runtime: SessionRuntime;
  readonly startCalls: () => number;
  readonly disposeCalls: () => number;
  readonly isDisposed: () => boolean;
}

function createFakeRuntime(options: FakeRuntimeOptions = {}): FakeRuntimeHandle {
  let started = 0;
  let disposeCalls = 0;
  let disposed = false;
  const runtime = {
    scopeKey: options.scopeKey ?? 'fake.example:25565|overworld',
    get disposed(): boolean {
      return disposed;
    },
    start(): boolean {
      started += 1;
      if (options.startError !== undefined) throw options.startError;
      return true;
    },
    dispose(): Promise<void> {
      disposeCalls += 1;
      disposed = true;
      return options.disposeError !== undefined
        ? Promise.reject(options.disposeError)
        : Promise.resolve();
    },
  } as unknown as SessionRuntime;
  return {
    runtime,
    startCalls: () => started,
    disposeCalls: () => disposeCalls,
    isDisposed: () => disposed,
  };
}

function createTestManager(overrides: Partial<SessionManagerOptions> = {}): SessionManager {
  return createSessionManager({
    core: { platform: nodePlatform },
    runtimeOptions: { passive: { enabled: false } },
    ...overrides,
  });
}

/* -------------------------------------------------------------------------- */
/* Explicit connect, reuse, switch and disconnect                             */
/* -------------------------------------------------------------------------- */

void test('connect creates one runtime, normalizes identity, starts scheduling and exposes status/current/hooks', async () => {
  const connectorCalls: ConnectRequest[] = [];
  const backend = new FakeRawBackend({
    name: 'mineflayer',
    state: {
      ...DEFAULT_RAW_STATE,
      position: { x: 0.5, y: 64, z: 0.5 },
      dimension: 'overworld',
      game: { dimension: 'minecraft:The_Nether' },
    },
    worldIdentity: { id: 'world-abc', hashedSeed: 42 },
  });
  const scheduler = createFakeScheduler();
  const runtimeOptionsSpy: SessionRuntimeOptions[] = [];
  const createdHooks: { runtime: SessionRuntime; identity: SessionIdentity }[] = [];
  const disposedHooks: { runtime: SessionRuntime; identity: SessionIdentity }[] = [];
  const changes: SessionChangeEvent[] = [];
  const decision = { mode: 'mineflayer', backend: 'mineflayer', adapter: null, reason: 'unit-test' };
  const probe = { host: 'example.com', ping: { ok: true } };

  const manager = createSessionManager({
    core: { platform: nodePlatform },
    runtimeOptions: {
      passive: {
        scheduler: scheduler.scheduler,
        intervalMs: 60_000,
        threatSource: { readThreats: () => [] },
      },
    },
    connectBackend: (request) => {
      connectorCalls.push(request);
      return Promise.resolve({
        backend,
        username: 'Botty',
        requestedUsername: request.username ?? 'Botty',
        mode: 'mineflayer',
        backendKind: 'mineflayer',
        auth: 'offline',
        decision,
        probe,
      });
    },
    createRuntime: async (options) => {
      runtimeOptionsSpy.push(options);
      return await createSessionRuntime(options);
    },
    onRuntimeCreated: (runtime, identity) => {
      createdHooks.push({ runtime, identity });
    },
    onRuntimeDisposed: (runtime, identity) => {
      disposedHooks.push({ runtime, identity });
    },
  });
  manager.onChange((event) => {
    changes.push(event);
  });

  const result = await manager.connect({
    host: 'Example.COM',
    port: 25566,
    username: 'Botty',
    owner: { name: 'Owner', uuid: 'owner-uuid' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.connected, true);
  assert.equal(result.reused, false);
  assert.equal(result.identity.host, 'example.com');
  assert.equal(result.identity.port, 25566);
  assert.equal(result.identity.serverKey, 'example.com:25566');
  assert.equal(result.identity.dimension, 'the_nether');
  assert.equal(result.identity.worldId, 'world-abc');
  assert.equal(result.scopeKey, 'example.com:25566|the_nether|world-abc');
  assert.equal(result.mode, 'mineflayer');
  assert.equal(result.backend, 'mineflayer');
  assert.equal(result.username, 'Botty');
  assert.deepEqual(result.owner, { name: 'Owner', uuid: 'owner-uuid' });
  assert.equal(result.probe, probe);
  assert.equal(result.decision, decision);
  assert.equal(result.runtime.identity, result.identity);
  assert.equal(result.runtime.scopeKey, result.scopeKey);
  assert.equal(result.runtime.backend, backend);
  assert.equal(connectorCalls.length, 1);
  const firstCall = connectorCalls[0];
  assert.ok(firstCall !== undefined);
  assert.equal(firstCall.host, 'example.com');
  assert.equal(firstCall.port, 25566);
  assert.equal(firstCall.mode, 'auto');

  // Runtime received the resolved session inputs and optional overrides.
  assert.equal(runtimeOptionsSpy.length, 1);
  const firstRuntimeOptions = runtimeOptionsSpy[0];
  assert.ok(firstRuntimeOptions !== undefined);
  assert.equal(firstRuntimeOptions.backend, backend);
  assert.equal(firstRuntimeOptions.identity, result.identity);
  assert.equal(firstRuntimeOptions.username, 'Botty');
  assert.deepEqual(firstRuntimeOptions.owner, { name: 'Owner', uuid: 'owner-uuid' });
  assert.equal(firstRuntimeOptions.passive?.scheduler, scheduler.scheduler);

  // runtime.start() ran: the injected passive scheduler was armed exactly once.
  assert.deepEqual(scheduler.intervals, [60_000]);

  // Hooks and lifecycle events.
  assert.equal(createdHooks.length, 1);
  const firstCreatedHook = createdHooks[0];
  assert.ok(firstCreatedHook !== undefined);
  assert.equal(firstCreatedHook.runtime, result.runtime);
  assert.equal(firstCreatedHook.identity, result.identity);
  assert.equal(disposedHooks.length, 0);
  assert.deepEqual(changes.map((event) => event.type), ['connecting', 'connected']);
  assert.equal(changes[0]?.snapshot, null);
  const connectedChange = changes[1];
  assert.ok(connectedChange !== undefined);
  assert.equal(connectedChange.snapshot?.runtime, result.runtime);
  assert.equal(connectedChange.reused, false);

  // current() snapshot.
  const snapshot = manager.current();
  assert.ok(snapshot !== null);
  assert.equal(snapshot.runtime, result.runtime);
  assert.equal(snapshot.backend, backend);
  assert.equal(snapshot.identity, result.identity);
  assert.equal(snapshot.mode, 'mineflayer');
  assert.equal(snapshot.backendKind, 'mineflayer');
  assert.equal(snapshot.host, 'example.com');
  assert.equal(snapshot.port, 25566);
  assert.equal(snapshot.username, 'Botty');
  assert.equal(snapshot.connectedAt, result.connectedAt);
  assert.equal(snapshot.fromCache, false);
  assert.equal(snapshot.probe, probe);
  assert.equal(snapshot.decision, decision);

  // status() merges backend.state() safely.
  const status = await manager.status();
  assert.equal(status['ok'], true);
  assert.equal(status['connected'], true);
  assert.equal(status['inWorld'], true);
  assert.equal(status['host'], 'example.com');
  assert.equal(status['port'], 25566);
  assert.equal(status['username'], 'Botty');
  assert.deepEqual(status['owner'], { name: 'Owner', uuid: 'owner-uuid' });
  assert.equal(status['mode'], 'mineflayer');
  assert.equal(status['backend'], 'mineflayer');
  assert.equal(status['scopeKey'], result.scopeKey);
  assert.deepEqual(status['identity'], result.identity);
  assert.equal(status['connectedAt'], result.connectedAt);
  assert.equal(status['lastError'], null);
  assert.equal(status['shuttingDown'], false);
  assert.equal(status['changing'], false);
  assert.equal(status['connecting'], false);
  assert.equal(status['decision'], decision);
  assert.equal(asRecord(status['state'])['health'], 20);

  // The connected runtime exposes working tools backed by the fake raw backend.
  const toolStatus = structuredOf(await result.runtime.invokeTool('mc_status', {}));
  assert.equal(toolStatus['ok'], true);
  assert.equal(toolStatus['connected'], true);
  assert.equal(toolStatus['backend'], 'fake');
  const observed = structuredOf(
    await result.runtime.invokeTool('mc_observe', { action: 'state' }, { audience: 'chat' }),
  );
  assert.equal(observed['dimension'], 'overworld');
  assert.equal(observed['health'], 20);
  assert.equal(asRecord(observed['position'])['x'], 0.5);

  // Disconnect cancels the scheduler, disposes the runtime and disconnects the raw backend.
  const disconnected = await manager.disconnect({ reason: 'test done' });
  assert.equal(disconnected.ok, true);
  assert.equal(disconnected.wasConnected, true);
  assert.equal(disconnected.mode, 'mineflayer');
  assert.equal(disconnected.backend, 'mineflayer');
  assert.equal(result.runtime.disposed, true);
  assert.equal(backend.disconnectCalls.length, 1);
  assert.equal(backend.disconnectCalls[0]?.['force'], false);
  assert.equal(scheduler.cancelCount(), 1);
  assert.equal(disposedHooks.length, 1);
  assert.equal(disposedHooks[0]?.runtime, result.runtime);
  assert.equal(manager.current(), null);
  assert.equal(changes.at(-1)?.type, 'disconnected');
  assert.equal((await manager.status())['connected'], false);
});

void test('same-target connect reuses the active runtime; reconnect replaces runtime and backend', async () => {
  const connector = createConnectorFake();
  const created: SessionRuntime[] = [];
  const disposed: SessionRuntime[] = [];
  const manager = createTestManager({
    connectBackend: connector.connectBackend,
    onRuntimeCreated: (runtime) => {
      created.push(runtime);
    },
    onRuntimeDisposed: (runtime) => {
      disposed.push(runtime);
    },
  });

  const first = await manager.connect({ host: 'Same.Example', port: 25570, username: 'ReuseBot' });
  assert.equal(first.reused, false);
  assert.equal(first.identity.serverKey, 'same.example:25570');
  assert.equal(first.identity.dimension, 'overworld');
  assert.equal(first.identity.worldId, 'world-0');
  assert.equal(first.scopeKey, 'same.example:25570|overworld|world-0');

  const second = await manager.connect({ host: 'same.example', port: 25570 });
  assert.equal(second.reused, true);
  assert.equal(second.runtime, first.runtime);
  assert.equal(second.identity, first.identity);
  assert.equal(second.scopeKey, first.scopeKey);
  assert.equal(connector.calls.length, 1);
  assert.equal(created.length, 1);
  assert.equal(disposed.length, 0);
  assert.equal(manager.current()?.runtime, first.runtime);

  // An explicit mode equal to the active mode is also reusable.
  const third = await manager.connect({
    host: 'same.example',
    port: 25570,
    username: 'ReuseBot',
    mode: 'mineflayer',
  });
  assert.equal(third.reused, true);
  assert.equal(connector.calls.length, 1);

  // A different explicit mode is not the same session.
  const switchedMode = await manager.connect({ host: 'same.example', port: 25570, mode: 'headlessmc' });
  assert.equal(switchedMode.reused, false);
  assert.equal(connector.calls.length, 2);
  assert.equal(first.runtime.disposed, true);
  assert.equal(connector.backends[0]?.disconnectCalls.length, 1);
  assert.deepEqual(disposed, [first.runtime]);
  assert.equal(created.length, 2);
  assert.equal(manager.current()?.runtime, switchedMode.runtime);
  assert.notEqual(switchedMode.runtime, first.runtime);

  // reconnect forces a fresh session even for the exact same target.
  const fourth = await manager.connect({
    host: 'same.example',
    port: 25570,
    username: 'ReuseBot',
    reconnect: true,
  });
  assert.equal(fourth.reused, false);
  assert.equal(connector.calls.length, 3);
  assert.equal(switchedMode.runtime.disposed, true);
  const secondBackend = connector.backends[1];
  const firstBackend = connector.backends[0];
  assert.ok(secondBackend !== undefined);
  assert.equal(secondBackend.disconnectCalls.length, 1);
  assert.equal(firstBackend.disconnectCalls.length, 1);
  assert.equal(disposed.length, 2);
  assert.equal(manager.current()?.runtime, fourth.runtime);

  await manager.disconnect();
  assert.equal(fourth.runtime.disposed, true);
  assert.equal(disposed.length, 3);
});

void test('switching target disposes the old runtime and disconnects the old backend before connecting the new one', async () => {
  const order: string[] = [];
  const connector = createConnectorFake((request) => {
    const backend = new FakeRawBackend({ name: `raw-${request.host}` });
    order.push(`connect:${request.host}`);
    return {
      backend,
      mode: 'mineflayer',
      backendKind: 'mineflayer',
      username: request.username ?? 'Bot',
      requestedUsername: request.username ?? 'Bot',
    };
  });
  const disposedIdentities: string[] = [];
  const changes: SessionChangeEvent[] = [];
  const manager = createTestManager({
    connectBackend: connector.connectBackend,
    onRuntimeDisposed: (_runtime, identity) => {
      disposedIdentities.push(identity.serverKey);
      order.push(`disposed:${identity.serverKey}`);
    },
  });
  manager.onChange((event) => {
    changes.push(event);
  });

  const first = await manager.connect({ host: 'a.example', port: 25565 });
  assert.equal(first.identity.serverKey, 'a.example:25565');
  const second = await manager.connect({ host: 'b.example', port: 25566 });

  assert.equal(second.identity.serverKey, 'b.example:25566');
  assert.equal(second.reused, false);
  assert.equal(second.runtime.disposed, false);
  assert.equal(first.runtime.disposed, true);
  assert.equal(connector.calls.length, 2);
  assert.deepEqual(connector.calls.map((call) => call.host), ['a.example', 'b.example']);
  assert.equal(connector.backends.length, 2);
  assert.equal(connector.backends[0]?.disconnectCalls.length, 1);
  assert.equal(connector.backends[1]?.disconnectCalls.length, 0);
  assert.deepEqual(disposedIdentities, ['a.example:25565']);
  assert.deepEqual(order, ['connect:a.example', 'disposed:a.example:25565', 'connect:b.example']);
  assert.deepEqual(
    changes.map((event) => event.type),
    ['connecting', 'connected', 'disconnected', 'connecting', 'connected'],
  );
  assert.equal(changes[2]?.reason, 'switching session');
  assert.equal(manager.current()?.identity.serverKey, 'b.example:25566');
  assert.equal(manager.current()?.backend, connector.backends[1]);

  await manager.disconnect();
  const backendB = connector.backends[1];
  assert.equal(backendB.disconnectCalls.length, 1);
  assert.deepEqual(disposedIdentities, ['a.example:25565', 'b.example:25566']);
});

/* -------------------------------------------------------------------------- */
/* Failures, cleanup and error isolation                                      */
/* -------------------------------------------------------------------------- */

void test('failed backend connect keeps no active session, records lastError and a later retry succeeds', async () => {
  let shouldFail = true;
  const connector = createConnectorFake((request) => {
    if (shouldFail) throw new AgentError(CODES.SERVER_UNREACHABLE, 'server unreachable');
    return {
      backend: new FakeRawBackend({ name: 'mineflayer' }),
      mode: 'mineflayer',
      backendKind: 'mineflayer',
      username: request.username ?? 'Bot',
      requestedUsername: request.username ?? 'Bot',
    };
  });
  const changes: SessionChangeEvent[] = [];
  const manager = createTestManager({ connectBackend: connector.connectBackend });
  manager.onChange((event) => {
    changes.push(event);
  });

  const error = await expectAgentError(
    () => manager.connect({ host: 'none.example', port: 25565 }),
    CODES.SERVER_UNREACHABLE,
  );
  assert.equal(error.message, 'server unreachable');
  assert.equal(manager.current(), null);
  assert.equal(connector.calls.length, 1);
  assert.equal(changes.at(-1)?.type, 'connect-failed');
  assert.equal(changes.at(-1)?.error?.error.code, 'SERVER_UNREACHABLE');
  assert.equal(changes.at(-1)?.snapshot, null);

  const failedStatus = await manager.status();
  assert.equal(failedStatus['connected'], false);
  assert.equal(failedStatus['inWorld'], false);
  assert.equal(failedStatus['host'], null);
  assert.equal(failedStatus['identity'], null);
  assert.equal(failedStatus['lastError'] !== null, true);
  const lastError = asRecord(asRecord(failedStatus['lastError'])['error']);
  assert.equal(lastError['code'], 'SERVER_UNREACHABLE');
  assert.equal(lastError['message'], 'server unreachable');

  shouldFail = false;
  const retried = await manager.connect({ host: 'none.example', port: 25565 });
  assert.equal(retried.reused, false);
  assert.equal(retried.connected, true);
  assert.equal(connector.calls.length, 2);
  assert.equal(manager.current()?.runtime, retried.runtime);
  const retriedStatus = await manager.status();
  assert.equal(retriedStatus['connected'], true);
  assert.equal(retriedStatus['lastError'], null);
  await manager.disconnect();
});

void test('createRuntime failure disconnects the connected backend and leaves no active session', async () => {
  const connector = createConnectorFake();
  const disposedHooks: SessionRuntime[] = [];
  const manager = createTestManager({
    connectBackend: connector.connectBackend,
    createRuntime: () => Promise.reject(new Error('runtime boom')),
    onRuntimeDisposed: (runtime) => {
      disposedHooks.push(runtime);
    },
  });

  const error = await expectAgentError(() => manager.connect({ host: 'broken.example' }), CODES.CONNECT_FAILED);
  assert.equal(error.message, 'runtime boom');
  assert.equal(connector.backends[0]?.disconnectCalls.length, 1);
  assert.equal(disposedHooks.length, 0);
  assert.equal(manager.current(), null);
  const status = await manager.status();
  assert.equal(status['connected'], false);
  const lastError = asRecord(asRecord(status['lastError'])['error']);
  assert.equal(lastError['code'], 'CONNECT_FAILED');
});

void test('runtime start failure and onRuntimeCreated failure both dispose runtime and backend; retry works', async () => {
  // 1) runtime.start() throws.
  const startConnector = createConnectorFake();
  const failingRuntime = createFakeRuntime({ startError: new Error('start boom') });
  const startDisposed: SessionRuntime[] = [];
  const startManager = createTestManager({
    connectBackend: startConnector.connectBackend,
    createRuntime: () => Promise.resolve(failingRuntime.runtime),
    onRuntimeDisposed: (runtime) => {
      startDisposed.push(runtime);
    },
  });
  const startError = await expectAgentError(
    () => startManager.connect({ host: 'start-boom.example' }),
    CODES.CONNECT_FAILED,
  );
  assert.equal(startError.message, 'start boom');
  assert.equal(failingRuntime.startCalls(), 1);
  assert.equal(failingRuntime.disposeCalls(), 1);
  assert.equal(failingRuntime.isDisposed(), true);
  assert.equal(startConnector.backends[0]?.disconnectCalls.length, 1);
  assert.deepEqual(startDisposed, [failingRuntime.runtime]);
  assert.equal(startManager.current(), null);

  // 2) onRuntimeCreated throws after the runtime was saved as active.
  let hookShouldThrow = true;
  const hookConnector = createConnectorFake();
  const createdHooks: SessionRuntime[] = [];
  const disposedHooks: { runtime: SessionRuntime; identity: SessionIdentity }[] = [];
  const hookManager = createTestManager({
    connectBackend: hookConnector.connectBackend,
    onRuntimeCreated: (runtime) => {
      if (hookShouldThrow) throw new Error('hook boom');
      createdHooks.push(runtime);
    },
    onRuntimeDisposed: (runtime, identity) => {
      disposedHooks.push({ runtime, identity });
    },
  });
  const hookError = await expectAgentError(
    () => hookManager.connect({ host: 'hook-boom.example' }),
    CODES.CONNECT_FAILED,
  );
  assert.equal(hookError.message, 'hook boom');
  assert.equal(hookManager.current(), null);
  assert.equal(hookConnector.calls.length, 1);
  assert.equal(hookConnector.backends[0]?.disconnectCalls.length, 1);
  // The runtime was created and started before the hook threw; it is disposed and reported.
  assert.equal(disposedHooks.length, 1);
  const failedRuntime = disposedHooks[0]?.runtime;
  assert.ok(failedRuntime !== undefined);
  assert.equal(failedRuntime.disposed, true);
  assert.equal(disposedHooks[0]?.identity.serverKey, 'hook-boom.example:25565');
  assert.equal(createdHooks.length, 0);

  // Retrying after the hook stops throwing succeeds with a fresh runtime/backend.
  hookShouldThrow = false;
  const retried = await hookManager.connect({ host: 'hook-boom.example' });
  assert.equal(retried.reused, false);
  assert.equal(hookConnector.calls.length, 2);
  assert.notEqual(retried.runtime, failedRuntime);
  assert.equal(createdHooks.length, 1);
  assert.equal(createdHooks[0], retried.runtime);
  assert.equal(hookManager.current()?.runtime, retried.runtime);
  await hookManager.disconnect();
  assert.equal(disposedHooks.length, 2);
});

void test('disconnect isolates runtime/backend cleanup errors, forwards options and is idempotent', async () => {
  // A) backend.disconnect throws: runtime is still disposed, result reports the error.
  const backend = new FakeRawBackend({ disconnectError: new Error('disconnect boom') });
  const connector = createConnectorFake((request) => ({
    backend,
    mode: 'mineflayer',
    backendKind: 'mineflayer',
    username: request.username ?? 'Bot',
    requestedUsername: request.username ?? 'Bot',
  }));
  const created: SessionRuntime[] = [];
  const disposed: SessionRuntime[] = [];
  const changes: SessionChangeEvent[] = [];
  const manager = createTestManager({
    connectBackend: connector.connectBackend,
    onRuntimeCreated: (runtime) => {
      created.push(runtime);
    },
    onRuntimeDisposed: (runtime) => {
      disposed.push(runtime);
    },
  });
  manager.onChange((event) => {
    changes.push(event);
  });

  const connected = await manager.connect({ host: 'cleanup.example', username: 'Bot' });
  const result = await manager.disconnect({ reason: 'unit-test', force: true, keepClient: true });
  assert.equal(result.ok, true);
  assert.equal(result.disconnected, true);
  assert.equal(result.wasConnected, true);
  assert.equal(result.mode, 'mineflayer');
  assert.equal(result.backend, 'mineflayer');
  assert.ok((result.error ?? '').includes('disconnect boom'));
  assert.equal(connected.runtime.disposed, true);
  assert.equal(created.length, 1);
  assert.deepEqual(disposed, [connected.runtime]);
  assert.equal(backend.disconnectCalls.length, 1);
  assert.deepEqual(backend.disconnectCalls[0], { force: true, keepClient: true });
  assert.equal(manager.current(), null);
  assert.equal(changes.at(-1)?.type, 'disconnected');
  const status = await manager.status();
  assert.equal(status['connected'], false);
  assert.equal(status['host'], null);

  const again = await manager.disconnect({ force: true });
  assert.equal(again.ok, true);
  assert.equal(again.disconnected, true);
  assert.equal(again.wasConnected, false);
  assert.equal(backend.disconnectCalls.length, 1);
  assert.equal(disposed.length, 1);

  // B) runtime.dispose throws: backend.disconnect and onRuntimeDisposed still run.
  const backend2 = new FakeRawBackend({ name: 'mineflayer' });
  const fakeRuntime = createFakeRuntime({ disposeError: new Error('dispose boom') });
  const disposedHooks: SessionRuntime[] = [];
  const manager2 = createTestManager({
    connectBackend: () => Promise.resolve({
      backend: backend2,
      mode: 'mineflayer',
      backendKind: 'mineflayer',
      username: 'Bot',
      requestedUsername: 'Bot',
    }),
    createRuntime: () => Promise.resolve(fakeRuntime.runtime),
    onRuntimeDisposed: (runtime) => {
      disposedHooks.push(runtime);
    },
  });
  await manager2.connect({ host: 'broken-cleanup.example' });
  assert.equal(fakeRuntime.startCalls(), 1);
  const result2 = await manager2.disconnect();
  assert.equal(result2.ok, true);
  assert.equal(result2.wasConnected, true);
  assert.ok((result2.error ?? '').includes('dispose boom'));
  assert.equal(fakeRuntime.disposeCalls(), 1);
  assert.equal(fakeRuntime.isDisposed(), true);
  assert.equal(backend2.disconnectCalls.length, 1);
  assert.deepEqual(disposedHooks, [fakeRuntime.runtime]);
  assert.equal(manager2.current(), null);

  // The manager remains usable after error-isolated cleanup.
  const nextConnector = createConnectorFake();
  const manager3 = createTestManager({ connectBackend: nextConnector.connectBackend });
  const next = await manager3.connect({ host: 'fresh.example' });
  assert.equal(next.connected, true);
  await manager3.disconnect();
});

/* -------------------------------------------------------------------------- */
/* Shutdown and concurrency                                                   */
/* -------------------------------------------------------------------------- */

void test('shutdown is terminal and idempotent, disconnects the session and never closes the core', async () => {
  let closeCalls = 0;
  const coreWithClose = {
    platform: nodePlatform,
    close: (): Promise<void> => {
      closeCalls += 1;
      return Promise.resolve();
    },
  };
  const connector = createConnectorFake();
  const disposed: SessionRuntime[] = [];
  const changes: SessionChangeEvent[] = [];
  const manager = createSessionManager({
    core: coreWithClose,
    runtimeOptions: { passive: { enabled: false } },
    connectBackend: connector.connectBackend,
    onRuntimeDisposed: (runtime) => {
      disposed.push(runtime);
    },
  });
  manager.onChange((event) => {
    changes.push(event);
  });

  const connected = await manager.connect({ host: 'shutdown.example', username: 'Bot' });
  const firstShutdown = manager.shutdown();
  const secondShutdown = manager.shutdown();
  assert.equal(firstShutdown, secondShutdown);
  await Promise.all([firstShutdown, secondShutdown]);

  assert.equal(connected.runtime.disposed, true);
  const shutdownBackend = connector.backends[0];
  assert.ok(shutdownBackend !== undefined);
  assert.equal(shutdownBackend.disconnectCalls.length, 1);
  const shutdownPayload = shutdownBackend.disconnectCalls[0];
  assert.ok(shutdownPayload !== undefined);
  assert.equal(shutdownPayload['shutdown'], true);
  assert.equal(shutdownPayload['force'], false);
  assert.deepEqual(disposed, [connected.runtime]);
  assert.equal(closeCalls, 0);
  assert.equal(manager.current(), null);
  const status = await manager.status();
  assert.equal(status['shuttingDown'], true);
  assert.equal(status['connected'], false);

  await expectAgentError(() => manager.connect({ host: 'again.example' }), CODES.CANCELLED);
  assert.equal(connector.calls.length, 1);
  await manager.shutdown();
  assert.equal(shutdownBackend.disconnectCalls.length, 1);
  assert.equal(disposed.length, 1);
  const lateDisconnect = await manager.disconnect();
  assert.equal(lateDisconnect.ok, true);
  assert.equal(lateDisconnect.wasConnected, false);
  assert.equal(shutdownBackend.disconnectCalls.length, 1);
  assert.equal(changes.at(-1)?.type, 'shutdown');
  assert.equal(closeCalls, 0);
});

void test('concurrent connects are serialized; a pending connect does not block status and same-target calls reuse', async () => {
  const slowSignals: { started?: () => void; release?: () => void } = {};
  const slowStarted = new Promise<void>((resolve) => {
    slowSignals.started = resolve;
  });
  const slowGate = new Promise<void>((resolve) => {
    slowSignals.release = resolve;
  });
  const connector = createConnectorFake(async (request) => {
    if (request.host === 'slow.example') {
      slowSignals.started?.();
      await slowGate;
    }
    return {
      backend: new FakeRawBackend({ name: `raw-${request.host}` }),
      mode: 'mineflayer',
      backendKind: 'mineflayer',
      username: request.username ?? 'Bot',
      requestedUsername: request.username ?? 'Bot',
    };
  });
  const disposedKeys: string[] = [];
  const manager = createTestManager({
    connectBackend: connector.connectBackend,
    onRuntimeDisposed: (_runtime, identity) => {
      disposedKeys.push(identity.serverKey);
    },
  });

  const firstPromise = manager.connect({ host: 'slow.example' });
  await slowStarted;
  const secondPromise = manager.connect({ host: 'next.example' });

  // The second mutation is queued while the first is still waiting for its backend.
  const statusWhile = await manager.status();
  assert.equal(statusWhile['connected'], false);
  assert.equal(statusWhile['changing'], true);
  assert.equal(statusWhile['connecting'], true);
  assert.equal(connector.calls.length, 1);
  assert.equal(manager.current(), null);

  slowSignals.release?.();
  const first = await firstPromise;
  const second = await secondPromise;
  assert.equal(first.reused, false);
  assert.equal(first.identity.host, 'slow.example');
  assert.equal(first.runtime.disposed, true);
  assert.equal(second.reused, false);
  assert.equal(second.identity.host, 'next.example');
  assert.equal(second.runtime.disposed, false);
  assert.deepEqual(connector.calls.map((call) => call.host), ['slow.example', 'next.example']);
  assert.equal(connector.backends[0]?.disconnectCalls.length, 1);
  assert.deepEqual(disposedKeys, ['slow.example:25565']);
  assert.equal(manager.current()?.identity.host, 'next.example');
  assert.equal((await manager.status())['changing'], false);
  await manager.disconnect();

  // Two concurrent connects to the same target: first connects, second reuses it.
  const sameSignals: { started?: () => void; release?: () => void } = {};
  const sameStarted = new Promise<void>((resolve) => {
    sameSignals.started = resolve;
  });
  const sameGate = new Promise<void>((resolve) => {
    sameSignals.release = resolve;
  });
  const sameConnector = createConnectorFake(async (request) => {
    sameSignals.started?.();
    await sameGate;
    return {
      backend: new FakeRawBackend({ name: 'same-raw' }),
      mode: 'mineflayer',
      backendKind: 'mineflayer',
      username: request.username ?? 'Bot',
      requestedUsername: request.username ?? 'Bot',
    };
  });
  const sameManager = createTestManager({ connectBackend: sameConnector.connectBackend });
  const requestA = sameManager.connect({ host: 'same.example', username: 'Bot' });
  await sameStarted;
  const requestB = sameManager.connect({ host: 'same.example', username: 'Bot' });
  sameSignals.release?.();
  const [resultA, resultB] = await Promise.all([requestA, requestB]);
  assert.equal(resultA.reused, false);
  assert.equal(resultB.reused, true);
  assert.equal(resultB.runtime, resultA.runtime);
  assert.equal(sameConnector.calls.length, 1);
  await sameManager.disconnect();
});

/* -------------------------------------------------------------------------- */
/* Validation and server hooks                                                */
/* -------------------------------------------------------------------------- */

void test('invalid requests, unsupported modes and invalid disconnect options fail with AgentError', async () => {
  const connector = createConnectorFake();
  const manager = createTestManager({ connectBackend: connector.connectBackend });

  const invalidRequests: readonly unknown[] = [
    null,
    'not-an-object',
    {},
    { host: '' },
    { host: 'bad host' },
    { host: 'h', port: 0 },
    { host: 'h', port: 70_000 },
    { host: 'h', port: '25565' },
    { host: 'h', username: '' },
    { host: 'h', auth: 'yggdrasil' },
    { host: 'h', mode: 'bogus' },
    { host: 'h', mode: 'adapted:' },
    { host: 'h', clientMods: 'mod.jar' },
    { host: 'h', clientMods: [''] },
    { host: 'h', timeoutMs: 0 },
    { host: 'h', loginProbe: 'yes' },
    { host: 'h', owner: 'someone' },
    { host: 'h', owner: { name: 5 } },
  ];
  for (const request of invalidRequests) {
    await expectAgentError(
      () => manager.connect(request as ConnectRequest),
      CODES.INVALID_ARGS,
    );
  }
  assert.equal(connector.calls.length, 0);
  assert.equal(manager.current(), null);
  assert.equal((await manager.status())['lastError'], null);

  await expectAgentError(
    () => manager.disconnect({ force: 'yes' } as unknown as DisconnectOptions),
    CODES.INVALID_ARGS,
  );
  // Validation failure does not poison the manager.
  const validDisconnect = await manager.disconnect();
  assert.equal(validDisconnect.ok, true);
  assert.equal(validDisconnect.wasConnected, false);

  // A routing failure from an injected connector is preserved and recorded.
  const unsupported = createTestManager({
    connectBackend: () => Promise.reject(new AgentError(CODES.MODE_NOT_AVAILABLE, 'mode disabled by config')),
  });
  const routingError = await expectAgentError(
    () => unsupported.connect({ host: 'h.example', mode: 'headlessmc' }),
    CODES.MODE_NOT_AVAILABLE,
  );
  assert.equal(routingError.message, 'mode disabled by config');
  assert.equal(unsupported.current(), null);
  const lastError = asRecord(asRecord((await unsupported.status())['lastError'])['error']);
  assert.equal(lastError['code'], 'MODE_NOT_AVAILABLE');
});

void test('bindServerHooks delegates status/connect/disconnect and keeps connect results JSON-safe', async () => {
  const connector = createConnectorFake();
  const manager = createTestManager({ connectBackend: connector.connectBackend });
  const hooks = manager.bindServerHooks();
  const control: SessionControlPort = hooks;
  assert.ok(control.status !== undefined);
  assert.ok(control.connect !== undefined);
  assert.ok(control.disconnect !== undefined);

  const initial = await hooks.status();
  assert.equal(initial['connected'], false);
  assert.equal(initial['host'], null);

  const connected = await hooks.connect({ host: 'Hooks.Example', port: 25569, username: 'HookBot' });
  assert.equal(connected['ok'], true);
  assert.equal(connected['connected'], true);
  assert.equal(connected['reused'], false);
  assert.equal(connected['mode'], 'mineflayer');
  assert.equal(connected['backend'], 'mineflayer');
  assert.equal(connected['host'], 'hooks.example');
  assert.equal(connected['port'], 25569);
  assert.equal(connected['username'], 'HookBot');
  assert.equal(asRecord(connected['identity'])['serverKey'], 'hooks.example:25569');
  assert.equal(asRecord(connected['identity'])['dimension'], 'overworld');
  const runtimeSummary = asRecord(connected['runtime']);
  assert.equal(runtimeSummary['scopeKey'], connected['scopeKey']);
  assert.equal(runtimeSummary['disposed'], false);
  assert.equal('runtime' in connected, true);
  assert.doesNotThrow(() => JSON.stringify(connected));

  const status = await hooks.status();
  assert.equal(status['connected'], true);
  assert.equal(status['host'], 'hooks.example');
  assert.equal(status['username'], 'HookBot');

  await expectAgentError(() => hooks.connect({}), CODES.INVALID_ARGS);
  await expectAgentError(() => hooks.disconnect({ force: 'yes' }), CODES.INVALID_ARGS);

  const disconnected = await hooks.disconnect({ force: true, reason: 'http' });
  assert.equal(disconnected.ok, true);
  assert.equal(disconnected.wasConnected, true);
  const hooksBackend = connector.backends[0];
  assert.ok(hooksBackend !== undefined);
  assert.equal(hooksBackend.disconnectCalls.length, 1);
  const hooksDisconnect = hooksBackend.disconnectCalls[0];
  assert.ok(hooksDisconnect !== undefined);
  assert.equal(hooksDisconnect['force'], true);
  // reason is a manager-level label, not forwarded to the raw backend.
  assert.equal(hooksDisconnect['reason'], undefined);
  assert.equal((await hooks.status())['connected'], false);

  const again = await hooks.connect({ host: 'hooks.example', port: 25569, username: 'HookBot' });
  assert.equal(again['reused'], false);
  assert.equal(connector.calls.length, 2);
  await manager.disconnect();
  assert.equal(manager.current(), null);
});

/* -------------------------------------------------------------------------- */
/* Default connector: legacy low-level components behind injectable seams     */
/* -------------------------------------------------------------------------- */

const LEGACY_TEST_CONFIG = {
  defaults: { mode: 'auto', username: 'CfgBot', auth: 'offline', version: null, keepAliveTimeoutMs: null },
  probe: { loginProbe: true, timeoutMs: 11, probeTimeoutMs: 22 },
  companion: { owner: { name: 'ConfigOwner', uuid: 'cfg-owner' } },
  headlessmc: { enabled: true, profile: 'test-profile', mcVersion: '1.21.1' },
  cacheFile: 'unused-in-tests.json',
  cacheTtlMs: 60_000,
  moddedRegistry: {},
};

class FakeLegacyBackend {
  readonly name: string;
  connected = false;
  inWorld = false;
  readonly connectCalls: UnknownRecord[] = [];
  readonly disconnectCalls: UnknownRecord[] = [];
  cleanupCalls = 0;
  stateCalls = 0;
  private readonly stateValue: UnknownRecord;
  private readonly connectError: Error | undefined;

  constructor(options: { readonly name?: string; readonly state?: UnknownRecord; readonly connectError?: Error } = {}) {
    this.name = options.name ?? 'mineflayer';
    this.stateValue = options.state ?? {
      connected: true,
      inWorld: true,
      dimension: 'overworld',
      game: { dimension: 'minecraft:overworld' },
      username: 'CfgBot',
    };
    this.connectError = options.connectError;
  }

  connect(options: UnknownRecord = {}): Promise<unknown> {
    this.connectCalls.push(options);
    if (this.connectError !== undefined) return Promise.reject(this.connectError);
    this.connected = true;
    this.inWorld = true;
    return Promise.resolve({ backend: this.name, connected: true });
  }

  disconnect(options: UnknownRecord = {}): Promise<unknown> {
    this.disconnectCalls.push(options);
    this.connected = false;
    this.inWorld = false;
    return Promise.resolve({ disconnected: true });
  }

  cleanupFailedConnect(): Promise<void> {
    this.cleanupCalls += 1;
    return Promise.resolve();
  }

  state(): unknown {
    this.stateCalls += 1;
    return { ...this.stateValue };
  }
}

function asFakeLegacyBackend(value: unknown): FakeLegacyBackend {
  assert.ok(value instanceof FakeLegacyBackend, 'expected a FakeLegacyBackend');
  return value;
}

function createLegacyBackendRegistryFake(): LegacyBackendRegistryLike {
  return {
    connect: async (backend, context) => {
      const record = asRecord(context);
      const target = asRecord(record['target']);
      const req = asRecord(record['req']);
      const args = asRecord(record['args']);
      const fake = asFakeLegacyBackend(backend);
      await fake.connect({
        host: target['host'],
        port: target['port'],
        username: req['username'],
        version: req['version'],
        auth: req['auth'],
        timeoutMs: args['timeoutMs'],
        spawnWaitMs: args['spawnWaitMs'],
        keepAliveTimeoutMs: req['keepAliveTimeoutMs'],
        clientMods: args['clientMods'],
      });
      return { state: await fake.state() };
    },
  };
}

interface FakeServerCacheHandle {
  readonly cache: LegacyServerCacheLike;
  readonly getCalls: { host: string; port: number }[];
  readonly setCalls: { host: string; port: number; probe: unknown; decision: unknown }[];
  readonly invalidateCalls: { host: string; port: number }[];
}

function createFakeServerCache(
  initial: readonly { readonly host: string; readonly port: number; readonly entry: UnknownRecord }[] = [],
): FakeServerCacheHandle {
  const entries = new Map<string, UnknownRecord>();
  const keyOf = (host: string, port: number): string => `${host}:${port}`;
  for (const item of initial) entries.set(keyOf(item.host, item.port), item.entry);
  const getCalls: { host: string; port: number }[] = [];
  const setCalls: { host: string; port: number; probe: unknown; decision: unknown }[] = [];
  const invalidateCalls: { host: string; port: number }[] = [];
  const cache: LegacyServerCacheLike = {
    get(host, port) {
      getCalls.push({ host, port });
      return entries.get(keyOf(host, port)) ?? null;
    },
    set(host, port, options) {
      setCalls.push({ host, port, probe: options.probe, decision: options.decision });
      const entry: UnknownRecord = {
        probe: options.probe,
        decision: options.decision,
        checkedAt: 'test-now',
        host,
        port,
        expired: false,
      };
      entries.set(keyOf(host, port), entry);
      return entry;
    },
    invalidate(host, port) {
      invalidateCalls.push({ host, port });
      return entries.delete(keyOf(host, port));
    },
  };
  return { cache, getCalls, setCalls, invalidateCalls };
}

function vanillaProbeResult(): UnknownRecord {
  return {
    host: 'legacy.example',
    port: 25570,
    ping: { ok: true },
    classification: { family: 'vanilla', adapterMarkers: [] },
    loginProbe: { outcome: 'joined', stage: 'spawn' },
    clientVersion: { version: '1.21.1', source: 'ping', supported: true },
  };
}

void test('default connector routes auto via probe/decideMode, connects the legacy mineflayer backend and uses the route cache', async () => {
  const probeCalls: LegacyProbeOptions[] = [];
  const decideCalls: LegacyDecideOptions[] = [];
  const constructorCalls: LegacyMineflayerBackendOptions[] = [];
  const probeResult = vanillaProbeResult();
  const decisionResult = {
    requestedMode: 'auto',
    mode: 'mineflayer',
    backend: 'mineflayer',
    adapter: null,
    reason: 'unit-test decision',
    evidence: [],
    confidence: 0.9,
    alternatives: [],
    warning: null,
    probeDigest: {},
    error: null,
  };
  const adapterRegistry: LegacyAdapterRegistryLike = {
    get: () => null,
    pickForProbe: () => null,
  };
  const cache = createFakeServerCache();
  let adapterRegistryCreations = 0;
  const manager = createSessionManager({
    core: { platform: nodePlatform },
    config: LEGACY_TEST_CONFIG,
    runtimeOptions: { passive: { enabled: false } },
    legacy: {
      probeServer: (options) => {
        probeCalls.push(options);
        return Promise.resolve(probeResult);
      },
      decideMode: (options) => {
        decideCalls.push(options);
        return decisionResult;
      },
      createAdapterRegistry: () => {
        adapterRegistryCreations += 1;
        return adapterRegistry;
      },
      createBackendRegistry: () => createLegacyBackendRegistryFake(),
      createServerCache: () => cache.cache,
      createMineflayerBackend: (options) => {
        constructorCalls.push(options);
        return new FakeLegacyBackend({ name: 'mineflayer' });
      },
      createHeadlessMcBackend: () => {
        throw new Error('headlessmc must not be constructed for a mineflayer decision');
      },
    },
  });

  const result = await manager.connect({ host: 'Legacy.EXAMPLE', port: 25570, mode: 'auto' });
  assert.equal(result.ok, true);
  assert.equal(result.reused, false);
  assert.equal(result.mode, 'mineflayer');
  assert.equal(result.backend, 'mineflayer');
  assert.deepEqual(result.identity, {
    serverKey: 'legacy.example:25570',
    host: 'legacy.example',
    port: 25570,
    dimension: 'overworld',
  });
  assert.equal(result.scopeKey, 'legacy.example:25570|overworld');
  assert.equal(result.username, 'CfgBot');
  assert.deepEqual(result.owner, { name: 'ConfigOwner', uuid: 'cfg-owner' });
  assert.equal(result.probe, probeResult);
  assert.equal(result.fromCache, undefined);
  assert.equal(asRecord(result.decision)['mode'], 'mineflayer');
  assert.equal(result.runtime.identity, result.identity);

  // Probe options come from config + request defaults.
  assert.equal(probeCalls.length, 1);
  const probeOptions = probeCalls[0];
  assert.ok(probeOptions !== undefined);
  assert.equal(probeOptions.host, 'legacy.example');
  assert.equal(probeOptions.port, 25570);
  assert.equal(probeOptions.username, 'CfgBot');
  assert.equal(probeOptions.loginProbe, true);
  assert.equal(probeOptions.timeoutMs, 11);
  assert.equal(probeOptions.probeTimeoutMs, 22);
  assert.equal(probeOptions.version, undefined);
  assert.ok(typeof probeOptions.adapterForProbe === 'function');
  assert.equal(probeOptions.adapterForProbe({}), null);

  // Router context.
  assert.equal(decideCalls.length, 1);
  const firstDecideCall = decideCalls[0];
  assert.ok(firstDecideCall !== undefined);
  assert.equal(firstDecideCall.probe, probeResult);
  assert.equal(firstDecideCall.registry, adapterRegistry);
  assert.equal(firstDecideCall.requestedMode, 'auto');
  assert.equal(firstDecideCall.auth, 'offline');
  assert.equal(firstDecideCall.config, LEGACY_TEST_CONFIG);
  assert.equal(adapterRegistryCreations, 1);

  // Mineflayer backend construction + connect arguments prepared by the legacy registry path.
  assert.equal(constructorCalls.length, 1);
  const firstConstructorCall = constructorCalls[0];
  assert.ok(firstConstructorCall !== undefined);
  assert.equal(firstConstructorCall.config, LEGACY_TEST_CONFIG);
  assert.equal(firstConstructorCall.mode, 'mineflayer');
  assert.equal(firstConstructorCall.adapter, null);
  assert.equal(asRecord(firstConstructorCall.decision)['mode'], 'mineflayer');
  assert.equal(typeof firstConstructorCall.logger.info, 'function');
  const rawBackend = result.runtime.backend;
  assert.ok(rawBackend instanceof FakeLegacyBackend);
  assert.equal(rawBackend.name, 'mineflayer');
  const connectArgs = rawBackend.connectCalls[0] ?? {};
  assert.equal(connectArgs['host'], 'legacy.example');
  assert.equal(connectArgs['port'], 25570);
  assert.equal(connectArgs['username'], 'CfgBot');
  assert.equal(connectArgs['auth'], 'offline');
  assert.equal(connectArgs['version'], null);
  assert.equal(connectArgs['timeoutMs'], 45_000);
  assert.equal(connectArgs['spawnWaitMs'], 30_000);
  assert.equal(connectArgs['keepAliveTimeoutMs'], null);
  assert.equal(connectArgs['clientMods'], undefined);

  // The auto route evidence was cached (probe had a loginProbe).
  assert.equal(cache.getCalls.length, 1);
  assert.deepEqual(cache.getCalls[0], { host: 'legacy.example', port: 25570 });
  assert.equal(cache.setCalls.length, 1);
  const firstCacheSet = cache.setCalls[0];
  assert.ok(firstCacheSet !== undefined);
  assert.equal(firstCacheSet.probe, probeResult);
  assert.equal(asRecord(firstCacheSet.decision)['mode'], 'mineflayer');

  await manager.disconnect();
  assert.equal(rawBackend.disconnectCalls.length, 1);
  assert.deepEqual(rawBackend.disconnectCalls[0], { force: false });
  assert.equal(manager.current(), null);

  // A second connect after disconnect uses the cached route (no new probe).
  const cachedResult = await manager.connect({ host: 'legacy.example', port: 25570, username: 'CfgBot' });
  assert.equal(cachedResult.reused, false);
  assert.equal(cachedResult.fromCache, true);
  assert.equal(cachedResult.probe, probeResult);
  assert.equal(asRecord(cachedResult.decision)['fromCache'], true);
  assert.equal(probeCalls.length, 1);
  assert.equal(decideCalls.length, 2);
  const cachedDecideCall = decideCalls[1];
  assert.ok(cachedDecideCall !== undefined);
  assert.equal(cachedDecideCall.probe, probeResult);
  assert.equal(cache.getCalls.length, 2);
  assert.equal(cache.setCalls.length, 1);
  await manager.disconnect();
});

void test('default connector supports headlessmc and surfaces routing and probe failures', async () => {
  const probeResult = vanillaProbeResult();
  const hmcConstructed: LegacyHeadlessMcBackendOptions[] = [];
  const hmcBackend = new FakeLegacyBackend({
    name: 'headlessmc',
    state: {
      connected: true,
      inWorld: true,
      dimension: 'the_end',
      game: { dimension: 'minecraft:the_end' },
      username: 'HeadlessBot',
    },
  });
  const manager = createSessionManager({
    core: { platform: nodePlatform },
    config: LEGACY_TEST_CONFIG,
    runtimeOptions: { passive: { enabled: false } },
    legacy: {
      probeServer: () => Promise.resolve(probeResult),
      decideMode: () => ({ mode: 'headlessmc', backend: 'headlessmc', adapter: null }),
      createAdapterRegistry: () => ({ get: () => null, pickForProbe: () => null }),
      createBackendRegistry: () => createLegacyBackendRegistryFake(),
      createServerCache: () => createFakeServerCache().cache,
      createMineflayerBackend: () => {
        throw new Error('mineflayer must not be constructed for a headlessmc decision');
      },
      createHeadlessMcBackend: (options) => {
        hmcConstructed.push(options);
        return hmcBackend;
      },
    },
  });

  const result = await manager.connect({
    host: 'hmc.example',
    port: 25571,
    mode: 'headlessmc',
    clientMods: ['mods/a.jar'],
    timeoutMs: 1234,
  });
  assert.equal(result.mode, 'headlessmc');
  assert.equal(result.backend, 'headlessmc');
  assert.equal(result.identity.serverKey, 'hmc.example:25571');
  assert.equal(result.identity.dimension, 'the_end');
  assert.equal(result.scopeKey, 'hmc.example:25571|the_end');
  assert.equal(result.username, 'HeadlessBot');

  assert.equal(hmcConstructed.length, 1);
  const firstHmcConstruction = hmcConstructed[0];
  assert.ok(firstHmcConstruction !== undefined);
  assert.equal(firstHmcConstruction.config, LEGACY_TEST_CONFIG);
  assert.deepEqual(firstHmcConstruction.serverConfig, {});
  assert.equal(asRecord(firstHmcConstruction.decision)['backend'], 'headlessmc');
  const connectArgs = hmcBackend.connectCalls[0] ?? {};
  assert.equal(connectArgs['host'], 'hmc.example');
  assert.equal(connectArgs['port'], 25571);
  assert.deepEqual(connectArgs['clientMods'], ['mods/a.jar']);
  assert.equal(connectArgs['timeoutMs'], 1234);
  await manager.disconnect();

  // Routing decision errors are preserved with details and recorded in status.
  const blocked = createSessionManager({
    core: { platform: nodePlatform },
    config: LEGACY_TEST_CONFIG,
    runtimeOptions: { passive: { enabled: false } },
    legacy: {
      probeServer: () => Promise.resolve(probeResult),
      decideMode: () => ({
        mode: null,
        backend: null,
        error: {
          code: 'MODE_NOT_AVAILABLE',
          message: 'headlessmc backend disabled by config',
          details: { reason: 'disabled' },
        },
      }),
      createAdapterRegistry: () => ({ get: () => null, pickForProbe: () => null }),
      createBackendRegistry: () => createLegacyBackendRegistryFake(),
      createServerCache: () => createFakeServerCache().cache,
      createMineflayerBackend: () => {
        throw new Error('no backend should be constructed after a routing error');
      },
      createHeadlessMcBackend: () => {
        throw new Error('no backend should be constructed after a routing error');
      },
    },
  });
  const blockedError = await expectAgentError(
    () => blocked.connect({ host: 'blocked.example', mode: 'headlessmc' }),
    CODES.MODE_NOT_AVAILABLE,
  );
  assert.equal(blockedError.message, 'headlessmc backend disabled by config');
  const blockedDetails = asRecord(blockedError.details);
  assert.equal(blockedDetails['reason'], 'disabled');
  assert.equal(blockedDetails['host'], 'blocked.example');
  assert.equal(blockedDetails['port'], 25565);
  assert.equal(blocked.current(), null);
  const blockedLastError = asRecord(asRecord((await blocked.status())['lastError'])['error']);
  assert.equal(blockedLastError['code'], 'MODE_NOT_AVAILABLE');

  // Unsupported backend kinds produce MODE_UNSUPPORTED.
  const unsupported = createSessionManager({
    core: { platform: nodePlatform },
    config: LEGACY_TEST_CONFIG,
    runtimeOptions: { passive: { enabled: false } },
    legacy: {
      probeServer: () => Promise.resolve(probeResult),
      decideMode: () => ({ mode: 'custom:x', backend: 'custom' }),
      createAdapterRegistry: () => ({ get: () => null, pickForProbe: () => null }),
      createBackendRegistry: () => createLegacyBackendRegistryFake(),
      createServerCache: () => createFakeServerCache().cache,
    },
  });
  const unsupportedError = await expectAgentError(
    () => unsupported.connect({ host: 'custom.example' }),
    CODES.MODE_UNSUPPORTED,
  );
  assert.match(unsupportedError.message, /Unsupported backend "custom"/);
  assert.equal(unsupported.current(), null);

  // A probe/server failure is normalized to CONNECT_FAILED and recorded.
  const probeFailed = createSessionManager({
    core: { platform: nodePlatform },
    config: LEGACY_TEST_CONFIG,
    runtimeOptions: { passive: { enabled: false } },
    legacy: {
      probeServer: () => Promise.reject(new Error('network boom')),
      decideMode: () => ({ mode: 'mineflayer', backend: 'mineflayer' }),
      createAdapterRegistry: () => ({ get: () => null, pickForProbe: () => null }),
      createBackendRegistry: () => createLegacyBackendRegistryFake(),
      createServerCache: () => createFakeServerCache().cache,
    },
  });
  const probeError = await expectAgentError(
    () => probeFailed.connect({ host: 'down.example' }),
    CODES.CONNECT_FAILED,
  );
  assert.equal(probeError.message, 'network boom');
  assert.equal(asRecord(probeError.details)['host'], 'down.example');
  assert.equal(probeFailed.current(), null);
  const probeLastError = asRecord(asRecord((await probeFailed.status())['lastError'])['error']);
  assert.equal(probeLastError['code'], 'CONNECT_FAILED');
});

void test('default connector retries a failed cached route with a fresh probe and cleans up the failed backend', async () => {
  const staleProbe: UnknownRecord = {
    ping: { ok: true },
    classification: { family: 'vanilla', adapterMarkers: [] },
    loginProbe: { outcome: 'joined', stage: 'spawn' },
    clientVersion: { version: '1.21.1', source: 'ping', supported: true },
  };
  const freshProbe: UnknownRecord = {
    ...staleProbe,
    classification: { family: 'paper', adapterMarkers: [] },
  };
  const cache = createFakeServerCache([
    { host: 'cached.example', port: 25565, entry: { probe: staleProbe, checkedAt: 'old', expired: false } },
  ]);
  const probeCalls: LegacyProbeOptions[] = [];
  const decideProbes: unknown[] = [];
  const backends: FakeLegacyBackend[] = [];
  let failFirst = true;
  const manager = createSessionManager({
    core: { platform: nodePlatform },
    config: LEGACY_TEST_CONFIG,
    runtimeOptions: { passive: { enabled: false } },
    legacy: {
      probeServer: (options) => {
        probeCalls.push(options);
        return Promise.resolve(freshProbe);
      },
      decideMode: (options) => {
        decideProbes.push(options.probe);
        return { mode: 'mineflayer', backend: 'mineflayer', adapter: null };
      },
      createAdapterRegistry: () => ({ get: () => null, pickForProbe: () => null }),
      createBackendRegistry: () => createLegacyBackendRegistryFake(),
      createServerCache: () => cache.cache,
      createMineflayerBackend: () => {
        const backend = new FakeLegacyBackend(failFirst
          ? { connectError: new AgentError(CODES.CONNECT_FAILED, 'cached join failed') }
          : {});
        failFirst = false;
        backends.push(backend);
        return backend;
      },
      createHeadlessMcBackend: () => {
        throw new Error('headlessmc must not be constructed');
      },
    },
  });

  const result = await manager.connect({ host: 'cached.example', port: 25565 });
  assert.equal(result.mode, 'mineflayer');
  assert.equal(result.reused, false);
  assert.equal(result.fromCache !== true, true);
  assert.equal(result.identity.serverKey, 'cached.example:25565');

  // First attempt used the cached probe/decision; its backend failed and was cleaned up.
  assert.equal(backends.length, 2);
  const failedBackend = backends[0];
  const healthyBackend = backends[1];
  assert.ok(failedBackend !== undefined);
  assert.ok(healthyBackend !== undefined);
  assert.equal(failedBackend.cleanupCalls, 1);
  assert.equal(failedBackend.disconnectCalls.length, 0);
  assert.equal(healthyBackend.cleanupCalls, 0);
  assert.equal(healthyBackend.connectCalls.length, 1);
  assert.equal(manager.current()?.backend, healthyBackend);

  // The cache entry was invalidated, then a fresh probe was made and cached.
  assert.deepEqual(cache.invalidateCalls, [{ host: 'cached.example', port: 25565 }]);
  assert.deepEqual(cache.getCalls, [
    { host: 'cached.example', port: 25565 },
    { host: 'cached.example', port: 25565 },
  ]);
  assert.equal(probeCalls.length, 1);
  const freshProbeCall = probeCalls[0];
  assert.ok(freshProbeCall !== undefined);
  assert.equal(freshProbeCall.host, 'cached.example');
  assert.deepEqual(decideProbes, [staleProbe, freshProbe]);
  assert.equal(cache.setCalls.length, 1);
  const freshCacheSet = cache.setCalls[0];
  assert.ok(freshCacheSet !== undefined);
  assert.equal(freshCacheSet.probe, freshProbe);

  await manager.disconnect();
  assert.deepEqual(healthyBackend.disconnectCalls[0], { force: false });

  // A non-cached connect failure is not retried; the failed backend is cleaned up.
  const freshCache = createFakeServerCache();
  const failingProbeCalls: LegacyProbeOptions[] = [];
  const failingBackend = new FakeLegacyBackend({ connectError: new Error('join failed') });
  const failing = createSessionManager({
    core: { platform: nodePlatform },
    config: LEGACY_TEST_CONFIG,
    runtimeOptions: { passive: { enabled: false } },
    legacy: {
      probeServer: (options) => {
        failingProbeCalls.push(options);
        return Promise.resolve(freshProbe);
      },
      decideMode: () => ({ mode: 'mineflayer', backend: 'mineflayer', adapter: null }),
      createAdapterRegistry: () => ({ get: () => null, pickForProbe: () => null }),
      createBackendRegistry: () => createLegacyBackendRegistryFake(),
      createServerCache: () => freshCache.cache,
      createMineflayerBackend: () => failingBackend,
    },
  });
  const failure = await expectAgentError(
    () => failing.connect({ host: 'fail.example' }),
    CODES.CONNECT_FAILED,
  );
  assert.equal(failure.message, 'join failed');
  assert.equal(failingBackend.cleanupCalls, 1);
  assert.equal(failingBackend.connectCalls.length, 1);
  assert.equal(failingProbeCalls.length, 1);
  assert.equal(freshCache.invalidateCalls.length, 0);
  assert.equal(freshCache.getCalls.length, 1);
  assert.equal(freshCache.setCalls.length, 1);
  assert.equal(failing.current(), null);
  const failedLastError = asRecord(asRecord((await failing.status())['lastError'])['error']);
  assert.equal(failedLastError['code'], 'CONNECT_FAILED');
  assert.equal(asRecord(failedLastError['details'])['host'], 'fail.example');
});
