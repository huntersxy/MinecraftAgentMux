# client-mods/baritone-bridge — MinecraftAgentMux Baritone warm-up bridge

A tiny **client-side NeoForge 1.21.1 mod** (`mod id: mcagent_baritone_bridge`) that
lets the official Baritone 1.11.x mod run reliably inside a HeadlessMC headless
client.

> 改名说明（2026-12-17）：项目现名 **MinecraftAgentMux**。本客户端桥 mod 的 mod id `mcagent_baritone_bridge`、jar 名 `mcagent_baritone_bridge-0.1.0.jar`、显示名/日志前缀 `mc-agent Baritone bridge` 为兼容既有构建与 Baritone 能力检测而**保留旧名**（未在本次 compat-mod 改名范围内重建）。

## Why it exists

Baritone 1.11.3's `BlockOptionalMeta` lazily builds a *server* registry/loot stack
when a command needs block drop tables (`#mine`, `#goto <block>`):

```java
// Baritone 1.11.3, baritone.api.utils.BlockOptionalMeta$ServerLevelStub
private static CompletableFuture<RegistryAccess> registryAccess = load();   // <clinit>
...
public RegistryAccess registryAccess() { return registryAccess.join(); }
```

`load()` calls `ReloadableServerResources.loadResources(..., executor = Runnable::run, mc)`.
Minecraft's reload barrier hops onto the **client thread** (`Minecraft.execute`), so
joining that future from the client thread deadlocks. Baritone's chat-command
handler (`ExampleBaritoneControl.onSendChatMessage` → `#mine`) runs exactly there.

Observed symptom (measured on this machine, `evidence/logs/baritone-*.log`): the
first `#mine` in a real headless client froze the game thread forever —
`get_state`/`get_screen`/`render` all timed out (`MCP error -32001: Request timed out`),
CPU stayed busy, no crash report. `#goto <x> <z>` and `#follow` were unaffected.

## What the bridge does

On the first client tick where a player exists it starts a daemon thread that
touches Baritone's `ServerLevelStub` class, which triggers the static `load()` on
that background thread, then `join()`s it. The client thread stays free to pump
Minecraft's reload barriers, the future completes, and later `#mine` calls join an
already-completed future immediately.

It uses reflection only (class names `baritone.api.utils.BlockOptionalMeta$ServerLevelStub`
and the obfuscated `baritone.api.utils.BlockOptionalMeta$a` fallback), so it does
not link against Baritone and is inert when Baritone is absent
(`status = baritone-absent`).

Log markers used by `MinecraftAgentMux` capability detection (legacy bridge name retained):

```
mc-agent Baritone bridge v0.1.0 loaded (client-side Baritone registry warm-up)
mc-agent Baritone bridge: Baritone loot/registry warm-up READY (#mine will not deadlock)
mc-agent Baritone bridge: Baritone classes not present; warm-up skipped
mc-agent Baritone bridge: warm-up failed: <error>
```

## Build

No Gradle, no network: compiles against the NeoForge 1.21.1 libraries already in
`.hmc-home/mc/libraries` and packages a mod jar.

```powershell
node client-mods/baritone-bridge/build.mjs
# -> client-mods/baritone-bridge/build/mcagent_baritone_bridge-0.1.0.jar
```

`build/` is gitignored; rebuild after checkout. `MinecraftAgentMux` copies the jar into the
HeadlessMC client profile automatically (`config.headlessmc.baritone.bridgeJar`,
`MC_AGENT_BARITONE_BRIDGE_JAR` to override).

## License / scope

MIT, client-side only. It contains no Baritone code; Baritone itself stays an
unmodified LGPL-3.0 mod jar in `cache/baritone/`.
