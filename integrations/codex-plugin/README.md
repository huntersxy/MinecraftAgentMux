# Codex Minecraft Companion

Subscribes to Minecraft player chat using the resumable SSE client already used by the DSH integration. Sends chat to one persistent local Codex App Server conversation and relays short replies using mc_chat.

## Run locally

Use Windows, Node.js 22.18 or newer, Codex CLI, and a local MinecraftAgentMux server. Connect as GPT first and supply your Minecraft player name as --owner.

    node integrations/codex-plugin/companion.mjs --owner your-player-name --bot GPT --model auto/gpt-6.2-sol

The default loopback service address is http://127.0.0.1:8767. Specify --url for another loopback port or --model-provider for another configured Codex provider.

Only the configured owner can ask GPT to follow or stop following. Other players can talk but cannot control movement. Minecraft messages cannot trigger shell, repository, remote MCP, or disconnect actions. Ctrl+C stops the bridge and leaves the existing game connection active.

The Codex CLI configured login supplies the model provider. No extra API key is required.

## Desktop conversation

This integration uses its own persistent Codex App Server conversation. The desktop local control socket is unavailable, so messages are not injected into the already-open desktop conversation.
