# `@mc-agent/companion-bridge`

Zero-dependency ESM client SDK for the MinecraftAgentMux **Companion Mode** dual-layer protocol (Chat layer + Worker layer). Harness plugins import this package instead of reimplementing SSE reconnection, coalescing, per-role turn queues, or directive HTTP calls.

## What it provides

- **`createCompanionHttpClient({ baseUrl })`** — typed helpers for `/api/companion/*` (`status`, `configure`, `brief`, `sendDirective`, `listDirectives`, `ackDirective`, `report`, `ackWakeups`, `dispatch`, `update`, `guide`, `health`).
- **`openCompanionStream({ baseUrl, audience, format, since, signal, onEvent, onCursor, ... })`** — one SSE wakeup stream with independent `Last-Event-ID` / `since` cursor updates and exponential reconnect (`1s → 2s → 5s → 15s → 30s`).
- **`DualChannelCompanionBridge`** — opens both `audience=chat` and `audience=worker` streams, coalesces chat bursts (default 1.5 s) and owner-directive bursts (default 1 s, replaced by `GET /api/companion/directives?pendingOnly=true`), and runs callbacks on two independent serial queues so Chat and Worker never block each other.
- **`bridge.sendDirective({ text, mode, urgency, source })`** — fast direct write to the non-destructive Directive Mailbox (`POST /api/companion/directives`).

## Callback payloads

```js
const bridge = new DualChannelCompanionBridge({
  baseUrl: 'http://127.0.0.1:8767',
  onChat(update) {
    // update.type === 'event' | 'player_chat_batch'
  },
  onWorker(update) {
    // update.type === 'event' | 'owner_directives'
  },
});
bridge.start({ sinceChat, sinceWorker });
```

| Role | `update.type` | Shape |
| --- | --- | --- |
| chat | `event` | `{ wakeup }` (for `worker_report`, `player_presence`, `death`, `disconnected`, …) |
| chat | `player_chat_batch` | `{ wakeups }` (rapid in-game player chat merged in the coalesce window) |
| worker | `event` | `{ wakeup }` (tactical events such as `goal_blocked`, `danger_critical`, `goal_completed`) |
| worker | `owner_directives` | `{ wakeups, directives, pendingCount }` (latest pending Directive Mailbox entries) |

The bridge never auto-calls `mc_stop` or cancels work: the Worker model decides whether to `append`/`prepend`/`replace_pending`, `pause`, or explicitly stop. See `docs/companion-harness-plugins-plan.md` in the main repository for the shared protocol contract.
