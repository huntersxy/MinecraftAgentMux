# Codex Minecraft companion

[Back to README](../README.md) · [DSH companion](../integrations/dsh-companion-plugin/README.md)

The Codex integration at integrations/codex-plugin reuses the DSH SSE client without duplicating its parser or adding dependencies. One Node process subscribes to the chat-audience stream and maintains a persistent Codex App Server conversation.

Start the MinecraftAgentMux game session as GPT. In PowerShell from the repository root, start `node integrations/codex-plugin/companion.mjs --owner your-player-name --model auto/gpt-6.2-sol`.

The bridge checks the existing game session and never connects or disconnects it. It exposes only game status, chat, owner-requested follow and owner-requested stop-following. Other players can chat without controlling movement. Ctrl+C leaves Minecraft connected.

The plugin marketplace is `.agents/plugins/marketplace.json`. Game messages use a separate persistent Codex App Server conversation and do not reach the current desktop conversation with the available interface.
