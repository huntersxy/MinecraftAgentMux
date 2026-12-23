import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Disposable, SessionIdentity } from '../../src/ports/index.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import { SessionScope } from '../../src/runtime/session/session-scope.ts';

void test('node platform ports cover file, hash, id, env and async context capabilities', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-platform-'));
  try {
    const file = nodePlatform.files.join(dir, 'nested', 'value.txt');
    nodePlatform.files.ensureDir(nodePlatform.files.dirname(file));
    nodePlatform.files.writeText(file, 'hello');
    assert.equal(nodePlatform.files.exists(file), true);
    assert.equal(nodePlatform.files.readText(file), 'hello');
    assert.equal(nodePlatform.hashes.sha1Hex('hello'), 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d');
    assert.match(nodePlatform.ids.uuid(), /^[0-9a-f-]{36}$/);
    assert.ok(nodePlatform.clock.nowMs() > 0);
    assert.equal(nodePlatform.env.get('PATH'), process.env['PATH']);
    const context = nodePlatform.createAsyncContext<string>();
    assert.equal(context.getStore(), undefined);
    const seen = await context.run('scope-a', async () => {
      await Promise.resolve();
      return context.getStore();
    });
    assert.equal(seen, 'scope-a');
    assert.equal(context.getStore(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('SessionScope disposes registered services in reverse order and is single-use', async () => {
  const identity: SessionIdentity = { serverKey: '127.0.0.1:25565', host: '127.0.0.1', port: 25565, dimension: 'overworld' };
  const scope = new SessionScope(identity);
  const order: string[] = [];
  const first: Disposable = { dispose: () => { order.push('first'); } };
  const second: Disposable = { dispose: async () => { await Promise.resolve(); order.push('second'); } };
  scope.register(first);
  scope.register(second);
  const ctx = scope.actionContext({ traceId: 't1' });
  assert.equal(ctx.identity.serverKey, '127.0.0.1:25565');
  assert.equal(ctx.traceId, 't1');
  await scope.dispose();
  await scope.dispose();
  assert.deepEqual(order, ['second', 'first']);
  assert.equal(scope.isDisposed, true);
  assert.throws(() => scope.actionContext(), /disposed/);
});
