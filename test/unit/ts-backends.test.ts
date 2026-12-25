import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DefaultHeadlessMcBackend, DefaultMineflayerBackend } from '../../src/backends/default-backends.ts';
import { HeadlessMcBackend } from '../../src/backends/headlessmc.ts';
import { MineflayerBackend } from '../../src/backends/mineflayer.ts';
import { ClientBridgeClient } from '../../src/backends/client-bridge.ts';
import { minecraftAngles, movement, slotClick, waitDuration } from '../../src/backends/controls.ts';
import {
  installKeepAliveWatchdog,
  installModdedBlockCompat,
  installProtocolDiagnostics,
  normalizeKeepAliveTimeoutMs,
} from '../../src/backends/mineflayer-compat.ts';
import { clampInt, finishWithin, flattenChat, truncate } from '../../src/backends/util.ts';
import type { LoggerPort } from '../../src/ports/index.ts';
import { CODES } from '../../src/shared/errors.ts';

function createSilentLogger(): LoggerPort {
  return {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
}

void test('DefaultMineflayerBackend and DefaultHeadlessMcBackend export the strict TS classes', () => {
  assert.equal(DefaultMineflayerBackend, MineflayerBackend);
  assert.equal(DefaultHeadlessMcBackend, HeadlessMcBackend);
});

void test('backends/controls normalizes angles, movement, waitDuration, and slotClick', () => {
  const angles = minecraftAngles(Math.PI, 0);
  assert.equal(angles.yawDeg, 0);
  assert.equal(angles.pitchDeg, 0);

  const mv = movement({ forward: 1, strafe: -1, jump: true, ticks: 5 });
  assert.equal(mv.ticks, 5);
  assert.equal(mv.durationMs, 250);
  assert.equal(mv.controls.forward, 1);
  assert.equal(mv.controls.strafe, -1);
  assert.equal(mv.controls.jump, true);

  const wd = waitDuration({ ticks: 4 });
  assert.equal(wd.waitedTicks, 4);
  assert.equal(wd.waitedMs, 200);

  const sc = slotClick({ button: 1, mode: 'shift' });
  assert.equal(sc.button, 1);
  assert.equal(sc.mode, 'shift');
  assert.equal(sc.type, 1);
});

void test('backends/util flattenChat, clampInt, truncate, and finishWithin work cleanly', async () => {
  assert.equal(
    flattenChat({ text: 'Hello ', extra: [{ text: 'World' }, { translate: 'chat.type', with: ['Alex'] }] }),
    'Hello Worldchat.type Alex',
  );
  assert.equal(clampInt('999', 1, 10, 5), 10);
  assert.equal(clampInt('not-a-number', 1, 10, 5), 5);
  assert.equal(truncate('abcdef', 4), 'abcd…(+2 chars)');
  assert.equal(await finishWithin(Promise.resolve(42), 500), true);
});

void test('backends/mineflayer-compat patches modded unknown blocks and monitors keep-alive / protocol diagnostics', () => {
  assert.equal(normalizeKeepAliveTimeoutMs(undefined), null);
  assert.equal(normalizeKeepAliveTimeoutMs(1000), 1_000);

  const block = { name: 'air', stateId: 99999, boundingBox: 'empty', diggable: true };
  const bot = {
    registry: {
      blocksByStateId: {},
      blocksByName: { air: { id: 0, name: 'air' } },
    },
    blockAt: (): typeof block => block,
  };
  installModdedBlockCompat(bot);
  const patched = bot.blockAt();
  assert.equal(patched.boundingBox, 'block');
  assert.equal(patched.diggable, false);
  assert.equal(patched.name, 'modded_block_99999');

  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const fakeClient = {
    on: (ev: string, fn: (...args: unknown[]) => void): void => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    off: (ev: string, fn: (...args: unknown[]) => void): void => {
      const list = listeners.get(ev) ?? [];
      listeners.set(ev, list.filter((x): boolean => x !== fn));
    },
  };
  const diag = installProtocolDiagnostics(fakeClient);
  assert.ok(diag);
  for (const fn of listeners.get('packet') ?? []) {
    fn({}, { name: 'keep_alive', state: 'play' });
  }
  const summary = diag.summary();
  assert.equal(summary.keepAlives, 1);
  diag.dispose();

  const watchdog = installKeepAliveWatchdog(fakeClient, { timeoutMs: 30_000 });
  assert.ok(watchdog);
  assert.equal(watchdog.summary().effectiveTimeoutMs, 30_000);
  watchdog.dispose();
});

void test('MineflayerBackend disconnected state, describe, and capabilities are well-formed', async () => {
  const backend = new MineflayerBackend({
    config: { mineflayer: { keepAliveTimeoutMs: 60_000 } },
    logger: createSilentLogger(),
    mode: 'mineflayer',
  });
  const caps = backend.capabilities();
  assert.equal(caps['connect'], true);
  assert.equal(caps['look'], true);
  assert.equal(caps['craft'], true);

  const st = backend.state();
  assert.equal(st['backend'], 'mineflayer');
  assert.equal(st['connected'], false);
  assert.equal(st['inWorld'], false);

  const desc = backend.describe();
  assert.equal(desc['connected'], false);
  assert.equal(desc['backend'], 'mineflayer');

  await assert.rejects(
    async () => {
      await backend.chat({ message: 'hi' });
    },
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === CODES.NOT_CONNECTED,
  );
});

void test('HeadlessMcBackend disconnected state, validation, and ClientBridgeClient discovery work cleanly', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-hmc-ts-'));
  try {
    const backend = new HeadlessMcBackend({
      config: {
        root: tmpDir,
        headlessmc: {
          homeDir: path.join(tmpDir, '.hmc-home'),
          profile: 'unit-test-profile',
          baritone: { enabled: false, install: false },
        },
      },
      logger: createSilentLogger(),
    });
    const st = await backend.state();
    assert.equal(st['backend'], 'headlessmc');
    assert.equal(st['connected'], false);
    assert.equal(st['inWorld'], false);

    const status = await backend.status();
    assert.equal(status['backend'], 'headlessmc');
    assert.equal(status['profile'], 'unit-test-profile');

    await assert.rejects(
      async () => {
        await backend.rawTool({ tool: 'not_allowed_tool' });
      },
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === CODES.INVALID_ARGS,
    );

    const bridge = new ClientBridgeClient({ profileDir: tmpDir, logger: createSilentLogger() });
    assert.equal(bridge.available, false);
    writeFileSync(path.join(tmpDir, 'mcagent-bridge.json'), JSON.stringify({ port: 0, token: 'abc', pid: 999999 }));
    const disc = await bridge.discover({ expectedPid: 123456 });
    assert.equal(disc.available, false);
    bridge.reset();
    assert.equal(bridge.port, null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
