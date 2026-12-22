# `@mc-agent/dsh-companion`

DeepSeek Harness (DSH) bundle for the **two-layer Minecraft Companion Mode** described in [`docs/companion-harness-plugins-plan.md`](../../docs/companion-harness-plugins-plan.md): a Chat layer (the user's current DSH session) plus a task-scoped one-shot Worker layer (a disposable DSH subagent under the Chat Agent that uses the host Harness model). The first wakeup of a task starts a fresh child; follow-up hooks for that same task re-trigger the same child context instead of spawning another subagent. No independent persistent Worker session is created or resumed. It is driven **purely by interactive conversation — no slash commands are registered** — and it ships a DSH-native live console page plus managed installation/self-update of MinecraftAgentMux.

## Built-in page and DSH settings

- A **Minecraft** entry is added to the left sidebar. Clicking it opens a DSH-styled native main panel covering the same live sections as the MinecraftAgentMux WebUI: connection status and actions, a 3D third-person/orbit/top-down voxel viewport, vitals and inventory, idle autonomy controls, navigation and background queue, built-in tool status/calls, custom tool management, and live events/chat.
- A **Minecraft companion** settings section is added to DSH Settings. The same runtime card also appears at the bottom of the built-in page.
- The page chrome and controls use DSH theme tokens (`--dsw-alias-*`); only the 3D voxel artwork uses its own canvas colors. It is a native React slot page, not an iframe of the WebUI.
- This page is an independent React implementation that polls the mc-agent HTTP API through an owner-authenticated same-origin proxy. Its 3D viewport is **not** reimplemented: it dynamically imports the standalone WebUI's own `/ui/voxel-viewer.js` (`VoxelViewer`, WebGL meshing, bot avatar, entities, path/beacon rendering, HUD compass/nametags, offline demo diorama, camera and opacity controls) through the same-origin proxy and drives that exact class.

## What it does

- **Chat Layer wakeups**: subscribes to `/api/companion/stream?audience=chat&format=prompt`; in-game `player_chat`, join-only `player_presence`, `worker_report`, `death`, and `disconnected` events are delivered to the bound Chat session as DSH user-message steering input. Rapid in-game chat bursts are merged (default 1.5 s). Players who leave never wake Chat or receive an in-game reply; the server routes tracked-player leaves to the Worker as a `player_presence(action="left")` idle decision, and the plugin acknowledges-and-drops any stale Chat leave envelope. Joins use a compact optional-greeting notice noting that the runtime auto-switched to `bodyguard`. The Chat agent replies in-game with `mc_chat` and forwards actionable requests with the native `mc_companion_mode` tool (`action="directive"`).
- **Model-controlled idle lifecycle**: a tracked player joining makes MinecraftAgentMux automatically switch to the `bodyguard` idle posture. Sending a player directive automatically turns IdleController off, sets `posture="off"`, and disables auto-restore, so bodyguard does **not** come back when the task ends; only the model may explicitly re-enable or choose a preset (`mc_idle` in the Worker, or the native `posture` action in Chat). After a tracked player leaves, the Worker is woken to decide whether to enter an idle mode and which preset. If the bot is not in idle mode and has no activity for 30 minutes (`inactivityWakeupMs`, default 30 min, 0 disables), the Worker receives one `idle_opportunity` wakeup and decides. The Chat and Worker guides plus leave/inactivity wakeup prompts describe the idle presets (`bodyguard`, `companion`, `camp_caretaker`, `survival_chill`, `gatherer`, `explorer`, `statue_safe`, `off`) and the exact `mc_idle`/posture calls; `mc_idle` is preloaded for Worker children.
- **Long-task companionship beats**: while a Worker task is active and a tracked player is online, the plugin wakes the Chat Layer about every 15 seconds (`chat.commentaryIntervalMs`, default 15000 ms, 0 disables) with a compact digest of the Worker's recent real experiences: active queue step/progress, recent action-tool events, step failures, building errors, health/danger events, and new Worker reports. Chat is instructed to treat these as its own lived experiences, react in-character with exactly one short `mc_chat` line (for example, cute shock when the farm was suddenly demolished), never mention Worker/tools/logs, and never start/stop/steer tasks. Beats stop when the task ends, no tracked player is online, or idle autonomy (not a Worker task) is running.
- **Task-scoped one-shot Worker subagents**: when the owner asks in natural conversation to play Minecraft / start companionship, the model calls the native `mc_companion_mode` tool (`action="start"`) from that Chat session. The plugin binds the conversation as Chat Layer and prepares task-scoped Worker support. The first wakeup of a task starts a fresh DSH `spawn` subagent under the Chat Agent (`delivery="caller"`), injects the Worker-layer prompt section and preloads the Minecraft MCP tools when possible. Follow-up hooks for the same task (`goal_completed`/`goal_blocked`/`goal_failed`, `queue_idle`/`queue_paused`/`queue_halted`, `task_completed`/`task_failed`, and newer directives while that task is active) are delivered **directly into the same child's own internal inbox** via `childAgent.steer(...)` (if its live handle was unloaded, the plugin first resumes that same child session, never through the parent Chat/user Agent). The wakeup message is tagged `source.kind = "mc-companion"` instead of spoofing `source.kind = "user"`; this re-triggers the existing task context rather than opening a new subagent or borrowing the user's conversation as sender. The child is retired when the Worker reports `status="completed"`, on explicit `stop_worker`, on idle TTL expiry, or when the plugin stops; the next task then gets a brand-new child. It is not an independent sidebar/session. Owner directive bursts are coalesced (default 1 s) and replaced by a single pending-directive bundle from `GET /api/companion/directives?pendingOnly=true`.
- **Non-destructive by design**: the plugin never calls `mc_stop` or cancels the Worker's active task implicitly. Directives are written to the Directive Mailbox; the Worker model chooses `append`/`prepend`/`replace_pending`, `pause`, or an explicit `stop_all` / `mc_stop`, then acknowledges with `ack_directive`. Wakeup envelopes are acknowledged automatically after delivery; directives stay pending until the Worker model acknowledges them.
- **Role-isolated prompts**: a compact bootstrap section teaches ordinary conversations to call the native `mc_companion_mode(action="start")` (and not MCP `mc_companion enable/configure`) before binding; the bound Chat session and each live one-shot Worker subagent receive detailed, self-contained role guides and wakeup instructions. Chat and Worker are **two halves of one companion persona** (left brain / right brain): the Chat Layer is the only voice to the owner/player (in-game replies only through MCP `mc_chat`, never mentioning "Worker"/internal layers), while the Worker is a silent executor that must never call `mc_chat`, use `announce`, or accept conversational/role-play directives, and reports only to the Chat Layer through `mc_companion(action="report")`. Both guides state the exact tool-loading and directive/ack flow so the model does not need to inspect source code.
- **Low-latency, lean one-shot Worker**: the plugin preloads `mc_chat` for Chat and prepares every fresh Worker child **inside the `agent/created` listener, before its first model request**: it applies a per-agent tool restriction (`agent.ctx.tools.restrict`) allowing only Minecraft action tools plus `load_tools`, and preloads the common action tools (`mc_companion`, `mc_assist`, `mc_status`, `mc_stop`, `mc_events`, `mc_screenshot`, `mc_observe`, `mc_state`, `mc_world`, `mc_inventory`, `mc_mine`, `mc_craft`, `mc_queue`, `mc_goto`, `mc_follow`, `mc_move`, `mc_look`, `mc_nav_action`, `mc_script`, `mc_obtain`, `mc_idle`). This hides unrelated DSH desktop/CUA, magpie, SSH, terminal, coding and direct-chat/raw-control tools and ensures the first model response already sees the action tools, avoiding the old post-activation race that caused extra `load_tools` turns. The same preparation runs again if the child session is resumed for a follow-up hook. **Worker reasoning effort is hard-locked to `low`**: fresh spawn options, host-default fallback selection, and resumed/steered children all call `model.select(... reasoningEffort: "low")`; `worker.reasoningEffort` is accepted only for backward compatibility and ignored. The bundle patch defines lean `mc-companion-worker` (`plugins: []`); set `worker.agentPreset` to select another preset. The Worker guide and owner-directive wakeups say **ACT NOW, NOT RESEARCH**: never call `load_tools`/`guide`/`brief` just to discover capabilities, make the first in-world call or dispatch the **whole task** as one chained async ActionQueue or goal in the first response (at most one cheap read when a coordinate is absolutely required; only a truly single-step request may use one atomic dispatch), then ack/report and end the turn. Background `goal_completed`, `queue_idle`, `task_completed`, and `task_failed` events re-trigger the same task-scoped Worker child for continuation; plain assistant text is never forwarded as a report, so milestones/completion must use `mc_companion(action="report")` with `status="completed"` to retire the task child.
- **MCP connector**: the bundle patch also inserts a `@deepseek-ai/dsh-mcp-client` row (`serverName: minecraft-agent-mux`, `toolLoading: on-demand`) pointing at `http://127.0.0.1:8767/mcp`. Tools appear as `mcp__minecraft-agent-mux__<tool>`.
- **Safe mining routes**: ordinary mining dispatches (`mc_assist collect mine` / `mc_mine`) and `mc_nav_action` (`staircase_mine` / `route_build`) now use the runtime's deterministic structured-route planner: buried targets are reached by a validated re-traversable 45° ramp or 3×3 spiral staircase with preserved floors/headroom, and implicit 1×1 vertical shafts are refused with `NO_SAFE_ROUTE`. The Worker guide tells the Worker not to bypass this with raw digging or scripts.

## Interactive conversation (no slash commands)

The plugin registers one native DSH tool, `mc_companion_mode`, aimed at the conversation where the user is chatting. The model calls it from ordinary dialogue (for example: “陪我玩 Minecraft 吧” / “去帮我砍点树” / “先别挖了，快回来” / “别玩了”). No slash commands are registered.

| Model tool action | Effect |
| --- | --- |
| `action="start"` (optional `owner`) | Bind this conversation as the Chat layer, enable companion mode on MinecraftAgentMux, prepare one-shot Worker subagents, and start both SSE streams. |
| `action="status"` | Report local binding and the MinecraftAgentMux companion summary. |
| `action="stop"` | Stop both streams, abort and dispose any live Worker subagent, and disable companion mode on MinecraftAgentMux. |
| `action="directive"`, `text`, optional `mode`/`urgency` | Write a non-destructive directive (default `mode="steer"`) to the Worker's Directive Mailbox; the active task keeps running. |
| `action="posture"`, optional `posture` | Read or set the idle posture (`companion`, `bodyguard`, `camp_caretaker`, `survival_chill`, `gatherer`, `explorer`, `statue_safe`, `off`). |
| `action="stop_worker"`, optional `reason` | Explicitly request `stop_all` for the Worker (only when the owner asks to stop/cancel work). |

`directive`/`posture`/`stop_worker` require the active, bound Chat conversation; `start` binds whichever conversation calls it, and `stop` is only accepted from the bound Chat conversation. The plugin injects Chat-layer guidance telling the model to tell the owner to keep talking naturally and never to mention commands.

## Configuration

The bundle patch row `mc-agent-companion` accepts:

```yaml
config:
  baseUrl: http://127.0.0.1:8767      # MinecraftAgentMux HTTP/MCP address
  mcpServerName: minecraft-agent-mux  # must match the MCP client row's serverName
  posture: companion                  # optional posture applied on enable
  commandTimeoutMs: 8000              # command HTTP timeout
  stateFile: <DSH_HOME>/mc-companion/state.json
  chat:
    coalesceWindowMs: 1500
    minPriority: normal               # low | normal | urgent
    commentaryIntervalMs: 15000        # long-task Chat companionship beat; 0 disables
  worker:
    coalesceWindowMs: 1000
    minPriority: normal
    provider: null                    # optional; host default when omitted
    model: null                       # must be set together with provider
    reasoningEffort: low                  # ignored; Worker subagents are always locked to low
    agentPreset: mc-companion-worker   # default lean preset defined by this bundle
    cwd: null                         # defaults to the Chat session's cwd
    title: Minecraft Worker (Companion) # subagent label
    threadIdleTtlMs: 600000            # idle task children are retired after this TTL
    maxThreads: 4                      # maximum retained Worker task children
```

Runtime state (the bound Chat session id and SSE cursors) is stored in `stateFile`, never in the profile's `cordis.patch.yml`. Old files containing `workerSessionId` are migrated automatically: that field is ignored and removed on the next write.
Invalid configuration values (for example a half-set `worker.provider`/`worker.model` pair or an unknown posture) fail plugin activation with an explicit error message.

When the plugin unloads while companion mode is active, it stops local streams, aborts and disposes all retained task-scoped Worker children, then requests `configure({ enabled: false, stopIdle: true })` on MinecraftAgentMux so an absent Harness does not leave the bot in companion posture. After reloading, simply ask in conversation to play Minecraft again.

## Managed runtime, installation hosting and self-update

The plugin manages the MinecraftAgentMux process so a user only needs to install this DSH plugin:

- If a healthy MinecraftAgentMux already answers at `baseUrl` (default `http://127.0.0.1:8767`), it is used in **external** mode and the plugin never stops or updates it.
- When the plugin runs from a linked repository checkout (`useLocalCheckout: true`), the local checkout is used directly and started with DSH's own Node/Electron runtime. Dependencies are installed automatically if missing.
- Otherwise the plugin downloads the configured source tarball (default `https://codeload.github.com/huntersxy/MinecraftAgentMux/tar.gz/refs/heads/master`), unpacks it into the managed install directory (default `$DSH_HOME/mc-companion/runtime`), installs production dependencies with the DSH launcher package manager (falling back to `pnpm`/`npm`), and starts `src/index.js serve` using DSH's own runtime. No separate Node installation or manual MCP setup is required.
- `runtime` configuration fields: `autoStart`, `autoInstall`, `useLocalCheckout`, `updateLocalCheckout`, `autoUpdate`, `updateIntervalHours`, `installDir`, `branch`, `sourceUrl`, plus `startTimeoutMs` / `installTimeoutMs` for slow machines.
- For supply-chain hardening, set `sourceSha256` to a known 64-hex digest (or point `sourceUrl` at an immutable commit/tag tarball). The default follows the project's `master` branch so self-update can pick up fixes; an explicit SHA-256 pin rejects any mismatched download.
- The managed `installDir` must stay inside `$DSH_HOME/mc-companion/` (default `$DSH_HOME/mc-companion/runtime`); the installer refuses to replace a non-empty directory that is not marked as its own managed install.
- The runtime settings card shows phase, mode, version, install directory, PID, health, last error and a live log tail, and offers Start / Stop / Restart / Install managed copy / Check for updates / Update. Update installs into a staging directory and only swaps it in after unpacking and dependency installation succeed; a source content hash is compared so self-update catches new commits even when `version` stays the same. Optional periodic self-update is driven by `autoUpdate` + `updateIntervalHours` (or `POST /api/mc-companion/check-update` / `.../update`).
- Runtime settings changes are saved through DSH's `configEditor` into the plugin row's `runtime` config; the plugin reloads with the new settings. Runtime state/log cursor lives under `$DSH_HOME/mc-companion/` and is never written into the profile patch file.
- Managed runtime install/update actions are owner-only HTTP endpoints under `/api/mc-companion/*`; the page calls same-origin proxy endpoints so the mc-agent service does not need CORS.

## Requirements and limitations

- First-time managed installation requires network access to the configured tarball URL and a working package manager (the DSH launcher's package manager, `pnpm`, or `npm`). A local repository checkout uses existing `node_modules` when present.
- Changing `baseUrl` away from the bundled MCP client's `http://127.0.0.1:8767/mcp` requires updating the `mc-agent-mcp` row in `cordis.patch.yml` to the same port; the managed installer uses `baseUrl` automatically.
- The Worker uses the Host Harness model route; no extra API key is introduced. If `worker.provider`/`worker.model` is set, it must be an available route in the current DSH model catalog.
- Tools load on demand per agent; each fresh task-scoped Worker subagent tries to receive the preloaded tools on activation and can call `load_tools` once if they are not yet visible. Follow-up turns in the same retained child keep the MCP tools loaded in that child's session history.
- The plugin manages one Chat layer binding and one Worker binding at a time. Starting companion mode from a different conversation rebinds the Chat layer; stopping disables companion mode and clears the binding.
- A failed rebind keeps the previous healthy binding running. If the bound Chat agent is no longer live when a wakeup arrives, the wakeup is logged and skipped (never acknowledged as handled).
- Worker children run under the Chat Agent via the DSH `spawn` provider. They keep context across follow-up hooks of the same task, but are not an independent persistent session: after completion/stop/TTL expiry they are disposed, and a new task starts a fresh child with no memory of the previous task.

## Development

The plugin vendors the shared SDK in `lib/companion-bridge.js` (kept in sync with `../companion-bridge/src/index.js`) so the bundle is self-contained when installed as a package. Syntax check and tests:

```sh
node --check integrations/companion-bridge/src/index.js
node --check integrations/dsh-companion-plugin/lib/companion-bridge.js
node --check integrations/dsh-companion-plugin/lib/runtime.js
node --check integrations/dsh-companion-plugin/lib/runtime-manager.js
node --check integrations/dsh-companion-plugin/client.js
node --test test/unit/companion-bridge.test.mjs test/unit/dsh-companion-plugin.test.mjs test/unit/dsh-runtime-manager.test.mjs
```
