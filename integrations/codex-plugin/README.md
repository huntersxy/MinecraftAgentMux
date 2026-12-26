# Codex Minecraft Companion

Subscribes to Minecraft player chat using the resumable SSE client shared with the DSH integration. The bridge keeps separate local Codex App Server conversations for owner requests and guest chat. Both can reply in Minecraft.

## Run locally

Use Windows, Node.js 22.18 or newer, Codex CLI, and a local MinecraftAgentMux server. Connect as GPT first and supply your Minecraft player name as --owner.

    node integrations/codex-plugin/companion.mjs --owner your-player-name --bot GPT

The default address is http://127.0.0.1:8767. Specify --url for another loopback port. The bridge uses the local Codex configuration. Use --model and --model-provider to override the defaults.

Ask GPT in Minecraft to check its inventory, walk somewhere, gather materials, craft an item or fish. The owner conversation uses the live MinecraftAgentMux worker catalogue, filtered to gameplay tools. It can call several tools per turn and report progress from the actual results. For example, say “GPT, check if you have enough materials for a pickaxe and craft one if you do.”

The bridge checks the server-reported player name against --owner. Use owner controls on a server you trust to enforce that player identity. Guests can start a conversation by beginning a line with the bot name, such as “GPT, hello” or “@GPT hello”. Their conversation has no gameplay tools. The last eight public chat lines help the companion understand who is speaking and what the current message refers to.

To start an owner task from the local terminal, add `--task` followed by a quoted Minecraft request. The result goes to the terminal. Tool availability depends on the backend. Each turn can make up to 16 tool calls. Longer tasks persist their next step and progress reports through the Companion layer API (`/api/layers/directives`, `/api/layers/reports`) for up to `--max-steps` (default 6) turns, resume from live worker events (`task_completed`, `task_failed`, `goal_*`, `danger_critical`, `death`), and recover pending owner directives across bridge restarts. Direct owner chat is prioritized ahead of background continuations; sending a stop/cancel message in chat (or stopping via `/api/layers/worker/stop`) interrupts the running turn, halts active world actions with `mc_stop`, and cancels the durable task. Ctrl+C stops the bridge and leaves the game session connected.

The Codex CLI configured login supplies the model provider. No extra API key is required.

From the repository root, install the setup skill with the local marketplace.

    codex plugin marketplace add .
    codex plugin add minecraft-companion@minecraft-agent-mux

## Desktop conversation

Minecraft messages wake the bridge's dedicated local Codex conversations. The existing desktop conversation requires a separate host integration.
