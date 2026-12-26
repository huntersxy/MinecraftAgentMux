# Codex Minecraft companion

[Back to README](../README.md) · [DSH companion](../integrations/dsh-companion-plugin/README.md)

The Node process in integrations/codex-plugin uses the DSH SSE client to subscribe to the chat stream. It creates separate ephemeral Codex App Server threads for the owner and guests and reuses them while the process is running.

Start the MinecraftAgentMux game session as GPT. In PowerShell from the repository root, run `node integrations/codex-plugin/companion.mjs --owner your-player-name`. See the [plugin README](../integrations/codex-plugin/README.md) for model selection and local tasks.

The bridge discovers tool schemas using the worker audience and passes a gameplay allowlist to the isolated owner thread. The worker tools can observe the world, navigate, select inventory items, mine, craft, smelt and use fishing presets when the backend supports them. The bridge checks the original Minecraft session before dispatching calls. The guest thread has an empty tool list, and the bridge relays voice through the chat audience.

The plugin marketplace is `.agents/plugins/marketplace.json`. Game messages use a separate persistent Codex App Server conversation and do not reach the current desktop conversation with the available interface.
