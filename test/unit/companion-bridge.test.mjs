import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';

import {
  DualChannelCompanionBridge,
  createCompanionHttpClient,
  buildCompanionUrl,
} from '../../integrations/companion-bridge/src/index.js';

test('DSH plugin no longer vendors or imports the legacy companion bridge', () => {
  const pluginLib = readFileSync(new URL('../../integrations/dsh-companion-plugin/lib/runtime.js', import.meta.url), 'utf8');
  assert.doesNotMatch(pluginLib, /companion-bridge/, 'runtime must use the new layer client');
  assert.match(pluginLib, /\.\/layer-client\.js/);
  assert.throws(
    () => readFileSync(new URL('../../integrations/dsh-companion-plugin/lib/companion-bridge.js', import.meta.url)),
    /ENOENT/,
    'the old embedded bridge SDK must not ship with the rewritten plugin',
  );
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(intervalMs);
  }
  throw new Error('waitFor timed out');
}

function createMockServer() {
  const requests = [];
  const streams = { chat: [], worker: [] };
  const pendingDirectives = [];
  let nextDirectiveId = 1;
  let owner = null;
  let posture = 'companion';
  let last = null;
  const openResponses = new Set();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const record = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body };
    requests.push(record);

    if (req.method === 'GET' && url.pathname === '/api/companion/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, companion: { enabled: true, owner, posture } } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/companion/configure') {
      if (body?.owner !== undefined) owner = body.owner;
      if (body?.posture !== undefined) posture = body.posture;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, action: 'configure', companion: { enabled: true, owner, posture } } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/companion/directives') {
      const directive = {
        id: nextDirectiveId++,
        revision: nextDirectiveId,
        text: body?.text || '',
        mode: body?.mode || 'steer',
        urgency: body?.urgency || 'normal',
        source: body?.source || 'chat_layer',
        status: 'pending',
      };
      pendingDirectives.push(directive);
      last = directive;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, action: 'send_directive', nonDestructive: true, activeTaskPreserved: true, directive, wakeupId: 900 } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/companion/directives') {
      const pendingOnly = url.searchParams.get('pendingOnly') === 'true';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        result: {
          ok: true,
          action: 'directives',
          pendingCount: pendingDirectives.filter((d) => d.status === 'pending').length,
          directives: pendingOnly ? pendingDirectives.filter((d) => d.status === 'pending') : pendingDirectives.slice(),
        },
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/companion/wakeups/ack') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, action: 'ack', acked: body?.ids?.length || 0 } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/companion/stream') {
      const audience = url.searchParams.get('audience') || 'all';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': companion-stream-connected\n\n');
      openResponses.add(res);
      res.on('close', () => openResponses.delete(res));
      const entry = {
        res,
        since: url.searchParams.get('since'),
        lastEventId: req.headers['last-event-id'] ?? null,
        send({ id, event, data }) {
          res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        },
        end() {
          try { res.end(); } catch { /* ignore */ }
        },
      };
      const bucket = streams[audience] || (streams[audience] = []);
      bucket.push(entry);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: `${req.method} ${url.pathname}` } }));
  });

  return {
    server,
    requests,
    streams,
    pendingDirectives,
    get lastDirective() { return last; },
    async close() {
      for (const response of [...openResponses]) {
        try { response.end(); } catch { /* ignore */ }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test('companion bridge builds URLs and calls companion HTTP endpoints', async () => {
  const mock = createMockServer();
  const address = await listen(mock.server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const url = buildCompanionUrl(baseUrl, '/api/companion/stream', { audience: 'chat', since: 7 });
    assert.equal(url.pathname, '/api/companion/stream');
    assert.equal(url.searchParams.get('audience'), 'chat');
    assert.equal(url.searchParams.get('since'), '7');

    const client = createCompanionHttpClient({ baseUrl });
    const directive = await client.sendDirective({ text: '砍点橡木', mode: 'steer', source: 'unit_test' });
    assert.equal(directive.directive.text, '砍点橡木');
    assert.equal(directive.nonDestructive, true);

    const pending = await client.listDirectives({ pendingOnly: true });
    assert.equal(pending.pendingCount, 1);
    assert.equal(pending.directives[0].mode, 'steer');

    await client.configure({ enabled: true, owner: 'Alex', posture: 'bodyguard' });
    const status = await client.status();
    assert.equal(status.companion.owner, 'Alex');
    assert.equal(status.companion.posture, 'bodyguard');

    await client.ackWakeups({ ids: [11, 12] });
    const ack = mock.requests.find((r) => r.path === '/api/companion/wakeups/ack');
    assert.deepEqual(ack.body.ids, [11, 12]);

    const missing = createCompanionHttpClient({ baseUrl });
    await assert.rejects(() => missing.update({ operation: 'stop_all' }), /NOT_FOUND|HTTP 404/);
  } finally {
    await mock.close();
  }
});

test('DualChannelCompanionBridge coalesces bursts, packs pending directives, and keeps roles independent', async () => {
  const mock = createMockServer();
  const address = await listen(mock.server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const chatUpdates = [];
  const workerUpdates = [];
  const cursors = [];
  const errors = [];
  let releaseChat = null;
  let chatBlockedOnce = false;
  const bridge = new DualChannelCompanionBridge({
    baseUrl,
    fetchImpl: fetch,
    reconnectDelaysMs: [20, 40],
    chat: { coalesceWindowMs: 30, minPriority: 'normal' },
    worker: { coalesceWindowMs: 30, minPriority: 'normal' },
    onChat: async (update) => {
      chatUpdates.push(update);
      if (!chatBlockedOnce && update.type === 'player_chat_batch') {
        chatBlockedOnce = true;
        await new Promise((resolve) => { releaseChat = resolve; });
      }
    },
    onWorker: async (update) => { workerUpdates.push(update); },
    onCursor: (role, cursor) => cursors.push({ role, cursor }),
    onError: (error, info) => errors.push({ error: error?.message || String(error), info }),
  });

  try {
    bridge.start({ sinceChat: 5 });
    await waitFor(() => mock.streams.chat.length === 1 && mock.streams.worker.length === 1);
    const chatStream = mock.streams.chat[0];
    const workerStream = mock.streams.worker[0];
    assert.equal(chatStream.since, '5');
    assert.equal(chatStream.lastEventId, '5');
    assert.equal(workerStream.since, null);

    const chatEvent = (id, summary, body) => ({
      event: 'player_chat',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: id,
        kind: 'player_chat',
        priority: 'normal',
        prompt: summary,
        wakeup: {
          id,
          kind: 'player_chat',
          audience: 'chat',
          priority: 'normal',
          summary,
          data: { sender: 'Alex', body },
          botContext: { connected: true, inWorld: true, posture: 'companion', health: 18, position: { x: 1, y: 64, z: 2 }, queueRunning: false, activeGoal: null, pendingDirectives: 0 },
        },
      },
    });

    chatStream.send({ id: 10, ...chatEvent(10, 'Player Alex said in Minecraft chat: "喂"', '喂') });
    chatStream.send({ id: 11, ...chatEvent(11, 'Player Alex said in Minecraft chat: "来砍树"', '来砍树') });
    await waitFor(() => chatUpdates.length === 1);
    assert.equal(chatUpdates[0].type, 'player_chat_batch');
    assert.deepEqual(chatUpdates[0].wakeups.map((w) => w.id), [10, 11]);

    // Chat callback is now blocked on a gate; Worker delivery must still progress.
    chatStream.send({ id: 12, event: 'worker_report', data: { event: 'mc_companion_wakeup', wakeupId: 12, kind: 'worker_report', priority: 'normal', wakeup: { id: 12, kind: 'worker_report', priority: 'normal', summary: 'Worker report: done', data: { status: 'milestone' }, botContext: { connected: true, inWorld: true } } } });

    mock.pendingDirectives.push({
      id: 1,
      revision: 1,
      text: '砍点橡木',
      mode: 'steer',
      urgency: 'normal',
      source: 'chat_layer',
      status: 'pending',
    });
    workerStream.send({
      id: 20,
      event: 'owner_directive',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 20,
        kind: 'owner_directive',
        priority: 'normal',
        wakeup: { id: 20, kind: 'owner_directive', priority: 'normal', summary: 'Owner directive #1', data: { directiveId: 1, revision: 1, text: '挖铁矿', mode: 'steer', urgency: 'normal', source: 'chat_layer' }, botContext: { connected: true, inWorld: true } },
      },
    });
    workerStream.send({
      id: 21,
      event: 'owner_directive',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 21,
        kind: 'owner_directive',
        priority: 'normal',
        wakeup: { id: 21, kind: 'owner_directive', priority: 'normal', summary: 'Owner directive #2', data: { directiveId: 2, revision: 2, text: '顺路砍橡木', mode: 'steer', urgency: 'normal', source: 'chat_layer' }, botContext: { connected: true, inWorld: true } },
      },
    });
    await waitFor(() => workerUpdates.length === 1);
    assert.equal(workerUpdates[0].type, 'owner_directives');
    assert.equal(workerUpdates[0].wakeups.length, 2);
    assert.equal(workerUpdates[0].directives.length, 1);
    assert.equal(workerUpdates[0].directives[0].text, '砍点橡木');
    const pendingRequest = mock.requests.find((r) => r.path === '/api/companion/directives' && r.method === 'GET');
    assert.equal(pendingRequest.query.pendingOnly, 'true');

    workerStream.send({
      id: 22,
      event: 'goal_blocked',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 22,
        kind: 'goal_blocked',
        priority: 'urgent',
        wakeup: { id: 22, kind: 'goal_blocked', priority: 'urgent', summary: 'Goal blocked: no path', data: { blocker: 'no path' }, botContext: { connected: true, inWorld: true } },
      },
    });
    await waitFor(() => workerUpdates.length === 2);
    assert.equal(workerUpdates[1].type, 'event');
    assert.equal(workerUpdates[1].wakeup.kind, 'goal_blocked');

    releaseChat();
    await waitFor(() => chatUpdates.length === 2);
    assert.equal(chatUpdates[1].type, 'event');
    assert.equal(chatUpdates[1].wakeup.kind, 'worker_report');

    assert.ok(cursors.some((c) => c.role === 'chat' && c.cursor >= 12));
    assert.ok(cursors.some((c) => c.role === 'worker' && c.cursor >= 22));
    assert.deepEqual(bridge.getCursors(), { chat: 12, worker: 22 });
    assert.deepEqual(errors, []);
  } finally {
    await bridge.stop();
    await mock.close();
  }
});

test('companion SSE stream reconnects with Last-Event-ID and replays from the stored cursor', async () => {
  const mock = createMockServer();
  const address = await listen(mock.server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const chatEvents = [];
  const bridge = new DualChannelCompanionBridge({
    baseUrl,
    reconnectDelaysMs: [20, 40],
    chat: { coalesceWindowMs: 0 },
    worker: { coalesceWindowMs: 0 },
    onChat: (update) => { chatEvents.push(update); },
    onWorker: () => {},
    onError: () => {},
  });

  try {
    bridge.start();
    await waitFor(() => mock.streams.chat.length === 1);
    assert.equal(mock.streams.chat[0].since, null);
    mock.streams.chat[0].send({
      id: 1,
      event: 'player_chat',
      data: { event: 'mc_companion_wakeup', wakeupId: 1, kind: 'player_chat', priority: 'normal', wakeup: { id: 1, kind: 'player_chat', priority: 'normal', summary: 'first', data: { body: 'first' }, botContext: {} } },
    });
    await waitFor(() => chatEvents.length === 1);
    assert.equal(bridge.getCursors().chat, 1);

    // Drop the stream; the bridge must reconnect with since=1 and Last-Event-ID 1.
    mock.streams.chat[0].end();
    await waitFor(() => mock.streams.chat.length === 2);
    assert.equal(mock.streams.chat[1].since, '1');
    assert.equal(mock.streams.chat[1].lastEventId, '1');
    mock.streams.chat[1].send({
      id: 2,
      event: 'player_chat',
      data: { event: 'mc_companion_wakeup', wakeupId: 2, kind: 'player_chat', priority: 'normal', wakeup: { id: 2, kind: 'player_chat', priority: 'normal', summary: 'second', data: { body: 'second' }, botContext: {} } },
    });
    await waitFor(() => chatEvents.length === 2);
    const ids = chatEvents.flatMap((update) => update.wakeups
      ? update.wakeups.map((wakeup) => wakeup.id)
      : [update.wakeup.id]);
    assert.deepEqual(ids, [1, 2]);
    assert.equal(bridge.getCursors().chat, 2);
  } finally {
    await bridge.stop();
    await mock.close();
  }
});
