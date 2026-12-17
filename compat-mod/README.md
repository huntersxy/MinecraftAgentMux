# mcagent-compat (`compat-mod/`)

Self-developed, server-only NeoForge 1.21.1 compatibility mod for mc-agent.

- Mod id: `mcagent_compat`, version `0.2.0`
- Adapter id / SLP marker: `mcagent-compat` / `[mc-agent:adapter=mcagent-compat]`
- Artifact: `build/libs/mcagent-compat-0.2.0.jar` (single server-only jar; a deploy copy is in `playground/downloads/mcagent-compat-0.2.0.jar`)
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
The resulting jar was also verified on NeoForge 21.1.268 (the playground server version).

## Install / deploy

Copy `build/libs/mcagent-compat-0.2.0.jar` (or `playground/downloads/mcagent-compat-0.2.0.jar`)
into `<neoforge-21.1.x-server>/mods/`, removing any older `mcagent-compat-0.1.0.jar` so there are
no duplicate modid jars, then restart the server.

- No server jar modification, no external binary patch/coremod.
- The mod appends `[mc-agent:adapter=<adapterId>]` to the server MOTD at startup (configurable),
  so mc-agent `mc_probe`/`mc_connect(auto)` routes to `adapted:mcagent-compat`.
- Config file: `config/mcagent_compat-common.toml` (`[compat]` section). New 0.2.0 keys default to
  `true` and are added automatically when an older config file is loaded:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch (off = NeoForge stock behaviour) |
| `admitVanillaClients` | `true` | Tolerate required payload channels for OTHER connections |
| `dropUnsupportedClientboundPayloads` | `true` | Drop/record un-negotiated clientbound mod payloads for OTHER connections |
| `ignoreUnsupportedServerboundPayloads` | `true` | Ignore/record inbound modded payloads from OTHER connections |
| `ignoreMandatoryRegistryDataMaps` | `true` | Skip mandatory registry data map rejection for OTHER connections and record skipped ids/registries (e.g. Mekanism `chemical_attribute_*`) |
| `ignoreExtendedClientboundEnums` | `true` | Skip extended clientbound extensible-enum rejection for OTHER connections and record affected enum classes |
| `ignoreCustomFeatureFlags` | `true` | Skip custom feature flag rejection for OTHER connections and record flag ids |
| `announceAdapterMarker` | `true` | Append `[mc-agent:adapter=<adapterId>]` to the SLP MOTD |
| `adapterId` | `mcagent-compat` | Adapter id in the SLP marker and `/mcagent status` |
| `logSkippedPayloads` | `true` | Log the first occurrence of each skipped payload/channel/data map/enum/flag id; later hits are counted silently |

- **After deploying to the playground server, restart mc-agent's MCP server too** (the probe
  login probe / protocol-bot client must load the updated `src/core/mineflayer-compat.js` etc.)
  and clear the server cache (`mc_cache {clear:true}`) so the old `headlessmc` decision is not
  reused. On the live playground server nothing is hot-reloaded.

## What it does

Only vanilla-protocol connections (`ConnectionType.OTHER`) are affected; real NeoForge clients keep
the stock handshake, negotiation and configuration validation.

1. Tolerates required server payload channels during `NetworkRegistry.initializeOtherConnection` and
   records every skipped required channel (optional channels absent from the client are ignored).
2. Skips the second strict negotiation for OTHER connections when configuration finishes.
3. Drops clientbound mod payloads the vanilla connection did not negotiate (before
   `NetworkRegistry.checkPacket` can throw) and records them; first occurrence per id is logged at
   INFO, later hits are counted silently.
4. Ignores inbound modded payloads from vanilla-protocol connections and records them instead of
   disconnecting.
5. **0.2.0 — mandatory registry data maps**: `RegistryDataMapNegotiation.run` would disconnect any
   client without the `neoforge:known_registry_data_maps` channel when mods register
   `mandatorySync()` data maps (Mekanism registers 5 `mekanism:chemical_attribute_*` /
   `chemical_solid_tag` maps). For OTHER connections with `ignoreMandatoryRegistryDataMaps=true` the
   mod records each mandatory id + registry and finishes the configuration task without rejecting
   the client; real NeoForge clients keep the stock negotiation.
6. **0.2.0 — extended clientbound enums**: `CheckExtensibleEnums.start` disconnects OTHER
   connections when a networked enum is extended clientbound (playground shipped 6 such classes:
   `DamageEffects`, `Boat$Type`, `RecipeBookType`, `ItemDisplayContext`, `Rarity`,
   `GrassColorModifier`). For OTHER connections (when enabled) the mod records the classes and
   finishes the task; real clients keep the enum comparison.
7. **0.2.0 — custom feature flags**: `CheckFeatureFlags.start` disconnects OTHER connections when
   modded feature flags exist. For OTHER connections (when enabled) the mod records the flag ids and
   finishes the task; real clients keep the flag comparison. The playground server registered 0
   custom flags, so this path is implemented/tested at the task level but not triggered there.
8. Adds AI-friendly interfaces: SLP marker, `/mcagent status|help|version|payloads|datamaps|sessions|players|where|nearby|menu|reset`
   JSON commands (`[mcagent:json] ` prefix) and a standard `minecraft:generic_9x6` 9x6 chest menu
   (`/mcagent menu`; action slots 0–5/8/53, read-only display slots; Mineflayer can read slots via
   `mc_screen` and click via `mc_click`). `/mcagent status`, `/mcagent payloads` and
   `/mcagent datamaps` include the skipped data map / enum / feature-flag records; menu slots 45–47
   show the corresponding counters and slots 18–35 list top skipped entries.

## Safety boundary / cost

- Every bypass is gated on `ConnectionType.OTHER` **and** the mod master switch **and** its own
  config key; with a key set to `false` NeoForge's stock rejection is restored.
- Real NeoForge clients never hit these branches (verified with the 0.1.0 real-client test; 0.2.0
  keeps the same `type.isOther()` guards).
- The protocol bot does **not** receive synced registry data maps, extended enum entries or custom
  feature flag definitions. Any mod gameplay that depends on client-side data-map/enum/flag
  knowledge is therefore approximate or unavailable on a protocol bot (server-side logic and
  vanilla protocol features remain intact).
- Chat JSON responses are deliberately compact and bounded (top-N lists without timestamps/reasons
  in `/mcagent status|payloads|datamaps`) to stay below Mineflayer/prismarine-chat's 4096-character
  flatten limit; full counters are still present in `stats`/`totals`.
- On modded 1.21.1 servers with modded recipe serializers, the `mc-agent` adapter drops the
  `declare_recipes` frame (play packet 0x77) before ProtoDef parses it, so server recipe
  synchronization is lost on that connection (same trade-off as the existing Paper 1.20.6 recipe
  bypass; local static recipes remain available).

See the root `README.md` section 4/11 for the full design, comparison table with azalea-bridge /
neoforge-bot-compat / HeadlessMC / Qiandengji, evidence and limitations.
