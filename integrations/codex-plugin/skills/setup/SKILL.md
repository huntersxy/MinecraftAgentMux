---
name: minecraft-companion
description: Connect Codex to live Minecraft chat through a loopback MinecraftAgentMux server.
---

# Minecraft chat companion

Connect MinecraftAgentMux as GPT. From the repository root, start the local Codex App Server bridge using your Minecraft player name.

    node integrations/codex-plugin/companion.mjs --owner your-player-name --bot GPT

Player chat wakes the bridge's Codex conversations. Ask as the configured owner to use the Minecraft worker tools for navigation, gathering, crafting or other supported gameplay. Other players can address GPT at the beginning of a line, for example “@GPT hello”. Press Ctrl+C to stop the bridge while keeping the Minecraft session connected.
