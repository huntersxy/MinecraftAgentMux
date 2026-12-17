# mcagent-compat (`compat-mod/`)

Self-developed, server-only NeoForge 1.21.1 compatibility mod for mc-agent.

- Mod id: `mcagent_compat`, version `0.1.0`
- Adapter id / SLP marker: `mcagent-compat` / `[mc-agent:adapter=mcagent-compat]`
- Artifact: `build/libs/mcagent-compat-0.1.0.jar` (single server-only jar)
- Test-only helper mod: `testmod/` → `testmod/build/libs/mcagent-testmod-0.1.0.jar`

## Build (project-local Gradle home)

```powershell
cd D:\CODE\mc-agent\compat-mod
.\build.ps1 build --no-daemon      # or .\build.cmd build --no-daemon
```

`build.ps1`/`build.cmd` set `GRADLE_USER_HOME=compat-mod\.gradle-home`, so the Gradle 8.10.2
distribution (copied into `.gradle-home/wrapper/dists`) and all Maven/NeoForm caches stay inside
this project and do not touch the global `~/.gradle`. The build uses Gradle 8.10.2,
ModDevGradle 2.0.150 and NeoForge 21.1.248; `neoFormRuntime { useEclipseCompiler = true }` is
required on this machine because JDK 21.0.12's javac fails NeoFormRuntime's Minecraft source
recompile (`Line: 1 ..net.minecraft.ticks.package-info..: null`), while ECJ compiles it cleanly.

## Install

Copy `build/libs/mcagent-compat-0.1.0.jar` into `<neoforge-21.1.x-server>/mods/`.

- No server jar modification, no external binary patch/coremod.
- The mod appends `[mc-agent:adapter=<adapterId>]` to the server MOTD at startup (configurable),
  so mc-agent `mc_probe`/`mc_connect(auto)` routes to `adapted:mcagent-compat`.
- Config file: `config/mcagent_compat-common.toml` (`[compat]` section: `enabled`,
  `admitVanillaClients`, `dropUnsupportedClientboundPayloads`, `ignoreUnsupportedServerboundPayloads`,
  `announceAdapterMarker`, `adapterId`, `logSkippedPayloads`).

## What it does

Only vanilla-protocol connections (`ConnectionType.OTHER`) are affected; real NeoForge clients keep
the stock handshake and negotiation.

1. Tolerates required server payload channels during `NetworkRegistry.initializeOtherConnection` and
   records every skipped required channel (optional channels absent from the client are ignored).
2. Skips the second strict negotiation for OTHER connections when configuration finishes.
3. Drops clientbound mod payloads the vanilla connection did not negotiate (before
   `NetworkRegistry.checkPacket` can throw) and records them; first occurrence per id is logged at
   INFO, later hits are counted silently.
4. Ignores inbound modded payloads from vanilla-protocol connections and records them instead of
   disconnecting.
5. Leaves NeoForge's safe vanilla branches in `RegistryDataMapNegotiation`, `CheckExtensibleEnums`
   and `CheckFeatureFlags` untouched: servers that truly require mandatory data maps / extended
   clientbound enums / custom feature flags still reject vanilla clients.
6. Adds AI-friendly interfaces: SLP marker, `/mcagent status|help|version|payloads|sessions|players|where|nearby|menu|reset`
   JSON commands (`[mcagent:json] ` prefix) and a standard `minecraft:generic_9x6` 9x6 chest menu
   (`/mcagent menu`; action slots 0–5/8/53, read-only display slots; Mineflayer can read slots via
   `mc_screen` and click via `mc_click`).

See the root `README.md` section 4 for the full design, comparison table with azalea-bridge /
neoforge-bot-compat / HeadlessMC / Qiandengji, evidence and limitations.
