---
name: minecraft-companion
description: Connect Codex to live Minecraft chat through a loopback MinecraftAgentMux server.
---

# Minecraft chat companion

Connect MinecraftAgentMux as GPT. From the repository root, start the local Codex App Server bridge using your Minecraft player name.

    node integrations/codex-plugin/companion.mjs --owner your-player-name --bot GPT --model auto/gpt-6.2-sol

The bridge reuses one Codex conversation. Player chat can wake it, and Codex can reply in Minecraft. Only the configured owner can request following or stop following. Press Ctrl+C to stop the bridge. This does not disconnect the game.
