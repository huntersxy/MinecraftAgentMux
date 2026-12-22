# `@mc-agent/companion-bridge`

零依赖 ESM 客户端 SDK，封装 MinecraftAgentMux **陪伴模式（Companion Mode）双层协议（Chat 层 + Worker 层）**。各 Agent Harness 插件直接引入本包即可复用 SSE 断线重连、事件聚合、按角色串行队列与指令邮箱写入，无需重复造轮子。

完整协议契约与双层架构见 [docs/companion-harness-plugins-plan.md](../../docs/companion-harness-plugins-plan.md)。

---

## 导出能力

- **`createCompanionHttpClient({ baseUrl })`**：封装 `/api/companion/*` 全部 HTTP 接口（`status`、`configure`、`brief`、`sendDirective`、`listDirectives`、`ackDirective`、`report`、`ackWakeups`、`dispatch`、`update`、`guide`、`health`）。
- **`openCompanionStream({ baseUrl, audience, format, since, signal, onEvent, onCursor, ... })`**：建立单路 SSE 唤醒流，维护 `Last-Event-ID` / `since` 游标并按 `1s → 2s → 5s → 15s → 30s` 指数退避重连。
- **`DualChannelCompanionBridge`**：
  - 同时维护 `audience=chat` 与 `audience=worker` 两条独立 SSE 流；
  - Chat 侧合并连发的游戏内聊天（默认 1.5s 窗口），Worker 侧合并连发指令（默认 1s 窗口）并统一拉取 `GET /api/companion/directives?pendingOnly=true`；
  - Chat 与 Worker 各自独立串行队列，互不阻塞；
  - 提供 `bridge.sendDirective({ text, mode, urgency, source })` 零延迟写入非破坏性指令邮箱。

---

## 快速使用

```js
import { DualChannelCompanionBridge } from '@mc-agent/companion-bridge';

const bridge = new DualChannelCompanionBridge({
  baseUrl: 'http://127.0.0.1:8767',
  onChat(update) {
    // update.type: 'event' | 'player_chat_batch'
  },
  onWorker(update) {
    // update.type: 'event' | 'owner_directives'
  },
});

bridge.start({ sinceChat, sinceWorker });
```

### 回调数据结构

| 角色 | `update.type` | 载荷结构 |
| --- | --- | --- |
| `chat` | `event` | `{ wakeup }`（`worker_report`、`player_presence`、`death`、`disconnected` 等） |
| `chat` | `player_chat_batch` | `{ wakeups }`（聚合窗口内的游戏内玩家连发聊天） |
| `worker` | `event` | `{ wakeup }`（`goal_blocked`、`danger_critical`、`goal_completed`、`queue_idle`、`task_completed` 等） |
| `worker` | `owner_directives` | `{ wakeups, directives, pendingCount }`（待处理的 Directive Mailbox 汇总） |

> 本 SDK 绝不会自动调用 `mc_stop` 或强制中止运行中任务：平滑热改（`append` / `prepend` / `replace_pending` / `pause`）还是显式强停（`stop_all` / `mc_stop`）完全由 Worker 模型自主决策。
