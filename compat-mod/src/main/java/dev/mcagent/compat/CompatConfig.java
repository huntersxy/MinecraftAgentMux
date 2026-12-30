package dev.mcagent.compat;

import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

import net.minecraft.resources.ResourceLocation;
import net.neoforged.neoforge.common.ModConfigSpec;

/**
 * COMMON config (config/minecraftagentmux_compat-common.toml).
 * Every accessor falls back to its default when the spec is not loaded yet (the mixins can
 * run before the config thread finishes loading in unusual setups).
 */
public final class CompatConfig {
    public static final ModConfigSpec SPEC;
    private static final ModConfigSpec.BooleanValue ENABLED;
    private static final ModConfigSpec.BooleanValue ADMIT_VANILLA;
    private static final ModConfigSpec.BooleanValue DROP_CLIENTBOUND;
    private static final ModConfigSpec.BooleanValue IGNORE_SERVERBOUND;
    private static final ModConfigSpec.BooleanValue IGNORE_MANDATORY_DATA_MAPS;
    private static final ModConfigSpec.BooleanValue IGNORE_EXTENDED_ENUMS;
    private static final ModConfigSpec.BooleanValue IGNORE_CUSTOM_FEATURE_FLAGS;
    private static final ModConfigSpec.BooleanValue ISOLATE_VANILLA_PIPELINE;
    private static final ModConfigSpec.BooleanValue SANITIZE_VANILLA_PACKETS;
    private static final ModConfigSpec.BooleanValue DROP_PARTICLES_VANILLA;
    private static final ModConfigSpec.IntValue VANILLA_VIEW_DISTANCE;
    private static final ModConfigSpec.BooleanValue STRIP_STARTER_ITEMS_VANILLA;
    private static final ModConfigSpec.ConfigValue<List<? extends String>> VANILLA_STARTER_ITEMS;
    private static final ModConfigSpec.BooleanValue ANNOUNCE_MARKER;
    private static final ModConfigSpec.ConfigValue<String> ADAPTER_ID;
    private static final ModConfigSpec.BooleanValue LOG_SKIPPED;
    private static final ModConfigSpec.ConfigValue<List<? extends String>> OPTIONAL_NETWORK_CHANNELS;
    private static final ModConfigSpec.BooleanValue REGISTRY_HTTP_ENABLED;
    private static final ModConfigSpec.ConfigValue<String> REGISTRY_HTTP_BIND;
    private static final ModConfigSpec.IntValue REGISTRY_HTTP_PORT;
    private static final ModConfigSpec.BooleanValue REGISTRY_WRITE_FILE;
    private static final ModConfigSpec.ConfigValue<String> LUA_PLAYER;
    private static final ModConfigSpec.BooleanValue LUA_ALLOW_REMOTE;
    private static final ModConfigSpec.ConfigValue<String> LUA_ADMIN_TOKEN;
    private static final ModConfigSpec.ConfigValue<String> LUA_SCRIPT_DIR;
    private static final ModConfigSpec.BooleanValue CONTEXT_ENABLED;
    private static final ModConfigSpec.BooleanValue CONTEXT_EXPOSE_INVENTORY;
    private static final ModConfigSpec.ConfigValue<String> CONTEXT_ALLOW_PLAYERS;
    private static final ModConfigSpec.IntValue CONTEXT_EVENT_BUFFER_SIZE;
    private static final ModConfigSpec.BooleanValue KNOWLEDGE_SYNC_ENABLED;
    private static final ModConfigSpec.BooleanValue KNOWLEDGE_SYNC_ALLOW_REMOTE;
    private static final ModConfigSpec.ConfigValue<String> KNOWLEDGE_SYNC_TOKEN;
    private static final ModConfigSpec.ConfigValue<String> KNOWLEDGE_SYNC_DIR;
    private static final ModConfigSpec.ConfigValue<String> KNOWLEDGE_SYNC_SERVER_ID;
    private static final ModConfigSpec.IntValue KNOWLEDGE_SYNC_TOMBSTONE_RETENTION_DAYS;
    private static final ModConfigSpec.IntValue KNOWLEDGE_SYNC_MAX_BATCH_SIZE;
    private static final ModConfigSpec.IntValue KNOWLEDGE_SYNC_MAX_ENTRIES;

    static {
        ModConfigSpec.Builder b = new ModConfigSpec.Builder();
        b.push("compat");
        ENABLED = b
                .comment("Master switch for the vanilla-protocol admission layer. When false, NeoForge's stock checks apply unchanged.")
                .define("enabled", true);
        ADMIT_VANILLA = b
                .comment("Admit vanilla-protocol connections even when server mods registered required (non-optional) network payload channels. Skipped required channels are recorded and exposed via /mcagent payloads.")
                .define("admitVanillaClients", true);
        DROP_CLIENTBOUND = b
                .comment("For vanilla-protocol connections, drop clientbound mod payloads the client did not negotiate and record them instead of letting NeoForge throw / crash the server.")
                .define("dropUnsupportedClientboundPayloads", true);
        IGNORE_SERVERBOUND = b
                .comment("For vanilla-protocol connections, ignore inbound modded payloads (instead of disconnecting) and record them.")
                .define("ignoreUnsupportedServerboundPayloads", true);
        IGNORE_MANDATORY_DATA_MAPS = b
                .comment("For vanilla-protocol connections, skip NeoForge's mandatory registry data map rejection (e.g. Mekanism chemical_attribute_* data maps) and record each skipped data map id/registry. Real NeoForge clients still negotiate data maps. Disable to restore the stock rejection.")
                .define("ignoreMandatoryRegistryDataMaps", true);
        IGNORE_EXTENDED_ENUMS = b
                .comment("For vanilla-protocol connections, skip NeoForge's rejection when clientbound extensible enums are extended on the server and record the affected enum classes. Real NeoForge clients still run the stock enum check. Disable to restore the stock rejection.")
                .define("ignoreExtendedClientboundEnums", true);
        IGNORE_CUSTOM_FEATURE_FLAGS = b
                .comment("For vanilla-protocol connections, skip NeoForge's rejection when custom (modded) feature flags exist and record the flag ids. Real NeoForge clients still run the stock flag check. Disable to restore the stock rejection.")
                .define("ignoreCustomFeatureFlags", true);
        ISOLATE_VANILLA_PIPELINE = b
                .comment("For vanilla-protocol PLAY connections, install an isolated vanilla packet encoder in place of stock PacketEncoder so third-party PacketEncoder mixin rewriters (e.g. BandwidthOptimizer transparent transport) cannot wrap or corrupt unnegotiated vanilla connections. Real NeoForge clients keep the stock encoder pipeline untouched.")
                .define("isolateVanillaPipeline", true);
        SANITIZE_VANILLA_PACKETS = b
                .comment("For vanilla-protocol PLAY connections, strip non-vanilla DataComponentTypes (added and removed), clamp extended Rarity enum ordinals, omit non-vanilla EntityDataSerializers and ParticleTypes, and filter non-vanilla RecipeSerializers/custom Ingredients on the wire. World saves and real NeoForge clients are unaffected.")
                .define("sanitizeVanillaPackets", true);
        DROP_PARTICLES_VANILLA = b
                .comment("For vanilla-protocol (bot) connections, drop all ClientboundLevelParticlesPacket (both vanilla and modded) on the wire. Headless protocol bots cannot render particles; real NeoForge clients are unaffected.")
                .define("dropParticlesForVanillaClients", true);
        VANILLA_VIEW_DISTANCE = b
                .comment("Cap chunk view distance sent to vanilla-protocol (bot) connections (0 = use server view-distance). 5 chunks = 80 blocks radius (-58% loaded/sent chunks vs 8) while real NeoForge clients keep full server view-distance.")
                .defineInRange("vanillaClientViewDistance", 5, 0, 32);
        STRIP_STARTER_ITEMS_VANILLA = b
                .comment("For vanilla-protocol (bot) connections, strip configured first-join starter items (guide books, manuals, etc.) shortly after login so AI inventories are not cluttered. Real NeoForge clients keep all starter items unchanged.")
                .define("stripStarterItemsForVanillaClients", true);
        VANILLA_STARTER_ITEMS = b
                .comment("Starter item ids to strip for vanilla-protocol connections when stripStarterItemsForVanillaClients is enabled. Supports plain item ids (e.g. \"fidworkblock:startbook\") and Patchouli book specifiers (e.g. \"patchouli:guide_book#bakeries:baking_guide\").")
                .defineListAllowEmpty("vanillaStarterItemsToStrip", List.of(
                        "adorablehamsterpets:hamster_guide_book",
                        "fidworkblock:startbook",
                        "flavor_immersed_daily_argo:guide_book",
                        "flavor_immersed_daily_argo:fishing_handbook",
                        "maid_smart:blueprint_book",
                        "maid_smart:schedule_book",
                        "touhou_little_maid:smart_slab_init",
                        "patchouli:guide_book#touhou_little_maid:memorizable_gensokyo",
                        "patchouli:guide_book#bakeries:baking_guide",
                        "patchouli:guide_book#maid_restaurant:your_maid_serves"
                ), o -> o instanceof String s && !s.isBlank());
        ANNOUNCE_MARKER = b
                .comment("Append the [minecraftagentmux:adapter=<adapterId>] marker to the SLP MOTD at server start so MinecraftAgentMux auto-routing detects this mod. MinecraftAgentMux also recognizes the legacy [mc-agent:adapter=<id>] marker.")
                .define("announceAdapterMarker", true);
        ADAPTER_ID = b
                .comment("Adapter id announced in the SLP marker and reported by /mcagent status.")
                .define("adapterId", McAgentCompatMod.DEFAULT_ADAPTER_ID);
        LOG_SKIPPED = b
                .comment("Log the first time each skipped payload / required channel is observed (subsequent hits are counted silently to avoid log spam).")
                .define("logSkippedPayloads", true);
        OPTIONAL_NETWORK_CHANNELS = b
                .comment("Mod network channel ids or namespace wildcards (e.g. \"modid:*\" or \"modid:channel\") treated as optional during NeoForge client negotiation. Clients that have the mod still negotiate and use those channels normally; clients without it can join, and unnegotiated clientbound payloads on those channels are silently dropped instead of throwing. Empty = stock NeoForge negotiation.")
                .defineListAllowEmpty("optionalNetworkChannels", List.of(), o -> o instanceof String s && !s.isBlank());
        REGISTRY_HTTP_ENABLED = b
                .comment("Expose a lightweight read-only HTTP bridge (/registry/snapshot, /registry/summary) so protocol bots (Mineflayer) can dynamically load all modded blocks, items, entities, foods, armor, tools and recipes.")
                .define("registryHttpEnabled", true);
        REGISTRY_HTTP_BIND = b
                .comment("Bind address for the modded registry HTTP bridge (default 0.0.0.0; set 127.0.0.1 for local-only).")
                .define("registryHttpBind", "0.0.0.0");
        REGISTRY_HTTP_PORT = b
                .comment("TCP port for the modded registry HTTP bridge (default 25595; set 0 to auto-pick serverPort + 30). Automatically falls back to the next free port (+1..+5) if already in use (e.g. by RCON).")
                .defineInRange("registryHttpPort", 25595, 0, 65535);
        REGISTRY_WRITE_FILE = b
                .comment("Also write mcagent-registry-snapshot.json in the server directory at startup as a zero-network local fallback.")
                .define("registryWriteFile", true);
        LUA_PLAYER = b
                .comment("Player name that whitelist-sandboxed inline /lua code queries automatically (clients never pass player/serverPort). Empty falls back to MC_AGENT_LUA_PLAYER.")
                .define("luaPlayer", "");
        LUA_ALLOW_REMOTE = b
                .comment("Allow /lua requests from non-loopback addresses (auto-discovered via MOTD bridge port, no player/serverPort fields needed). Set false to restrict /lua to loopback callers.")
                .define("luaAllowRemote", true);
        LUA_ADMIN_TOKEN = b
                .comment("Optional Bearer token granting full Lua permissions on the unified /lua endpoint (save/upload/reload server scripts, run privileged inline code). Server scripts in luaScriptDir and client whitelist-sandboxed inline code work via /lua without any token. Falls back to MC_AGENT_LUA_ADMIN_TOKEN.")
                .define("luaAdminToken", "");
        LUA_SCRIPT_DIR = b
                .comment("Server-local directory of unrestricted, hot-reloadable .lua scripts (relative to server directory). Clients call any script here by name via POST /lua.")
                .define("luaScriptDir", "lua-scripts");
        CONTEXT_ENABLED = b
                .comment("Expose the read-only player/world context API (/context/v1/capabilities, /context/v1/players/{uuidOrName}/snapshot, /context/v1/events) on the existing registry HTTP bridge. No separate port is opened; disabled returns HTTP 503 context_disabled and stops event collection.")
                .define("contextEnabled", true);
        CONTEXT_EXPOSE_INVENTORY = b
                .comment("Expose full non-empty inventory/armor/offhand stacks in player snapshots (inventory.slots when summaryOnly=false). When false, snapshots expose only inventory summary counts plus heldItem/armor/offhand brief items.")
                .define("contextExposeInventory", false);
        CONTEXT_ALLOW_PLAYERS = b
                .comment("Comma/semicolon/whitespace separated player names or UUIDs allowed through the context API (snapshots and events). Empty allows all online players; * explicitly allows all. Events and snapshots for other players are filtered/denied.")
                .define("contextAllowPlayers", "");
        CONTEXT_EVENT_BUFFER_SIZE = b
                .comment("In-memory ring buffer capacity (number of most recent events kept) for /context/v1/events. Changes require a server restart.")
                .defineInRange("contextEventBufferSize", 2048, 64, 65536);
        KNOWLEDGE_SYNC_ENABLED = b
                .comment("Expose the incremental cross-bot knowledge sync API (/knowledge/v1/capabilities, /knowledge/v1/status, /knowledge/v1/changes, /knowledge/v1/push) on the existing registry HTTP bridge. Supports experiences/presets (cross-server portable) and world_entries/atlas_hotspots (world-local; excludes atlas_cells).")
                .define("knowledgeSyncEnabled", true);
        KNOWLEDGE_SYNC_ALLOW_REMOTE = b
                .comment("Allow /knowledge/v1/* requests from non-loopback addresses. Set false to restrict knowledge sync to loopback callers.")
                .define("knowledgeSyncAllowRemote", true);
        KNOWLEDGE_SYNC_TOKEN = b
                .comment("Optional Bearer token required for /knowledge/v1/push and /knowledge/v1/changes. Empty allows unauthenticated access on the bridge. Falls back to MC_AGENT_KNOWLEDGE_TOKEN.")
                .define("knowledgeSyncToken", "");
        KNOWLEDGE_SYNC_DIR = b
                .comment("Server-local directory for persisted knowledge sync collections and tombstones (relative to server directory).")
                .define("knowledgeSyncDir", "mcagent-knowledge");
        KNOWLEDGE_SYNC_SERVER_ID = b
                .comment("Optional stable server identifier announced by /knowledge/v1/capabilities. Empty generates and persists a UUID-based serverId in <knowledgeSyncDir>/meta.json.")
                .define("knowledgeSyncServerId", "");
        KNOWLEDGE_SYNC_TOMBSTONE_RETENTION_DAYS = b
                .comment("Days to retain deletion tombstones before compaction. Older tombstones advance compactedBeforeAt/compactedBeforeSeq to block ancient clients from resurrecting deleted keys.")
                .defineInRange("knowledgeSyncTombstoneRetentionDays", 90, 7, 3650);
        KNOWLEDGE_SYNC_MAX_BATCH_SIZE = b
                .comment("Maximum number of records returned per /knowledge/v1/changes page and accepted per push batch.")
                .defineInRange("knowledgeSyncMaxBatchSize", 200, 16, 1000);
        KNOWLEDGE_SYNC_MAX_ENTRIES = b
                .comment("Maximum number of live items kept per knowledge collection before oldest-entry eviction.")
                .defineInRange("knowledgeSyncMaxEntriesPerCollection", 5000, 100, 50000);
        b.pop();
        SPEC = b.build();
    }

    private static final class OptionalChannelRules {
        static final OptionalChannelRules EMPTY = new OptionalChannelRules(List.of(), Set.of(), Set.of());
        final List<String> raw;
        final Set<String> exactIds;
        final Set<String> namespaces;

        OptionalChannelRules(List<String> raw, Set<String> exactIds, Set<String> namespaces) {
            this.raw = raw;
            this.exactIds = exactIds;
            this.namespaces = namespaces;
        }

        boolean isEmpty() {
            return exactIds.isEmpty() && namespaces.isEmpty();
        }

        boolean matches(ResourceLocation id) {
            if (id == null) return false;
            return namespaces.contains(id.getNamespace()) || exactIds.contains(id.toString());
        }
    }

    private static volatile OptionalChannelRules optionalChannelRules = OptionalChannelRules.EMPTY;
    private static volatile List<String> vanillaStarterItemRules = List.of();

    private CompatConfig() {}

    public static void refreshVanillaStarterItems() {
        List<? extends String> entries;
        try {
            entries = VANILLA_STARTER_ITEMS.get();
        } catch (Throwable ignored) {
            vanillaStarterItemRules = List.of();
            return;
        }
        if (entries == null || entries.isEmpty()) {
            vanillaStarterItemRules = List.of();
            return;
        }
        List<String> normalized = new java.util.ArrayList<>(entries.size());
        for (String raw : entries) {
            if (raw == null) continue;
            String s = raw.trim().toLowerCase(Locale.ROOT);
            if (!s.isEmpty()) normalized.add(s);
        }
        vanillaStarterItemRules = List.copyOf(normalized);
    }

    public static List<String> vanillaStarterItemsToStrip() {
        List<String> cached = vanillaStarterItemRules;
        if (!cached.isEmpty()) return cached;
        try {
            List<? extends String> entries = VANILLA_STARTER_ITEMS.get();
            if (entries != null && !entries.isEmpty()) {
                List<String> normalized = new java.util.ArrayList<>(entries.size());
                for (String raw : entries) {
                    if (raw == null) continue;
                    String s = raw.trim().toLowerCase(Locale.ROOT);
                    if (!s.isEmpty()) normalized.add(s);
                }
                return List.copyOf(normalized);
            }
        } catch (Throwable ignored) {
            /* fallback */
        }
        return List.of();
    }

    public static void refreshOptionalNetworkChannels() {
        List<? extends String> entries;
        try {
            entries = OPTIONAL_NETWORK_CHANNELS.get();
        } catch (Throwable ignored) {
            optionalChannelRules = OptionalChannelRules.EMPTY;
            return;
        }
        if (entries == null || entries.isEmpty()) {
            optionalChannelRules = OptionalChannelRules.EMPTY;
            return;
        }
        Set<String> exact = new HashSet<>();
        Set<String> namespaces = new HashSet<>();
        List<String> normalized = new java.util.ArrayList<>(entries.size());
        for (String raw : entries) {
            if (raw == null) continue;
            String s = raw.trim().toLowerCase(Locale.ROOT);
            if (s.isEmpty()) continue;
            if (s.endsWith(":*")) {
                String ns = s.substring(0, s.length() - 2);
                if (!ns.isEmpty() && !"minecraft".equals(ns)) {
                    namespaces.add(ns);
                    normalized.add(ns + ":*");
                }
            } else if (s.indexOf(':') < 0) {
                if (!"minecraft".equals(s)) {
                    namespaces.add(s);
                    normalized.add(s + ":*");
                }
            } else if (!s.startsWith("minecraft:")) {
                exact.add(s);
                normalized.add(s);
            }
        }
        if (exact.isEmpty() && namespaces.isEmpty()) {
            optionalChannelRules = OptionalChannelRules.EMPTY;
        } else {
            optionalChannelRules = new OptionalChannelRules(List.copyOf(normalized), Set.copyOf(exact), Set.copyOf(namespaces));
        }
    }

    public static boolean hasOptionalNetworkChannels() {
        return !optionalChannelRules.isEmpty();
    }

    public static boolean isOptionalNetworkChannel(ResourceLocation id) {
        OptionalChannelRules rules = optionalChannelRules;
        return !rules.isEmpty() && rules.matches(id);
    }

    public static List<String> optionalNetworkChannels() {
        return optionalChannelRules.raw;
    }

    private static boolean get(ModConfigSpec.BooleanValue value, boolean def) {
        try {
            return Boolean.TRUE.equals(value.get());
        } catch (Throwable ignored) {
            return def;
        }
    }

    public static boolean enabled() {
        return get(ENABLED, true);
    }

    public static boolean admitVanillaClients() {
        return get(ADMIT_VANILLA, true);
    }

    public static boolean dropUnsupportedClientboundPayloads() {
        return get(DROP_CLIENTBOUND, true);
    }

    public static boolean ignoreUnsupportedServerboundPayloads() {
        return get(IGNORE_SERVERBOUND, true);
    }

    public static boolean ignoreMandatoryRegistryDataMaps() {
        return get(IGNORE_MANDATORY_DATA_MAPS, true);
    }

    public static boolean ignoreExtendedClientboundEnums() {
        return get(IGNORE_EXTENDED_ENUMS, true);
    }

    public static boolean ignoreCustomFeatureFlags() {
        return get(IGNORE_CUSTOM_FEATURE_FLAGS, true);
    }

    public static boolean isolateVanillaPipeline() {
        return get(ISOLATE_VANILLA_PIPELINE, true);
    }

    public static boolean sanitizeVanillaPackets() {
        return get(SANITIZE_VANILLA_PACKETS, true);
    }

    public static boolean dropParticlesForVanillaClients() {
        return get(DROP_PARTICLES_VANILLA, true);
    }

    public static int vanillaClientViewDistance() {
        try {
            Integer v = VANILLA_VIEW_DISTANCE.get();
            if (v != null && v >= 0 && v <= 32) return v;
        } catch (Throwable ignored) {
            /* fallback */
        }
        return 5;
    }

    public static boolean stripStarterItemsForVanillaClients() {
        return get(STRIP_STARTER_ITEMS_VANILLA, true);
    }

    public static boolean announceAdapterMarker() {
        return get(ANNOUNCE_MARKER, true);
    }

    public static boolean logSkippedPayloads() {
        return get(LOG_SKIPPED, true);
    }

    public static boolean registryHttpEnabled() {
        return get(REGISTRY_HTTP_ENABLED, true);
    }

    public static String registryHttpBind() {
        try {
            String s = REGISTRY_HTTP_BIND.get();
            if (s != null && !s.isBlank()) return s.trim();
        } catch (Throwable ignored) {
            /* fallback */
        }
        return "0.0.0.0";
    }

    public static int registryHttpPort() {
        try {
            Integer v = REGISTRY_HTTP_PORT.get();
            if (v != null && v >= 0 && v <= 65535) return v;
        } catch (Throwable ignored) {
            /* fallback */
        }
        return 25595;
    }

    public static boolean registryWriteFile() {
        return get(REGISTRY_WRITE_FILE, true);
    }

    public static String luaPlayer() {
        try {
            String s = LUA_PLAYER.get();
            if (s != null && !s.isBlank()) return s.trim();
        } catch (Throwable ignored) {
            /* fallback to environment */
        }
        String env = System.getenv("MC_AGENT_LUA_PLAYER");
        return env != null ? env.trim() : "";
    }

    public static boolean luaAllowRemote() {
        return get(LUA_ALLOW_REMOTE, true);
    }

    public static String luaAdminToken() {
        try {
            String s = LUA_ADMIN_TOKEN.get();
            if (s != null && !s.isBlank()) return s.trim();
        } catch (Throwable ignored) {
            /* fallback */
        }
        String env = System.getenv("MC_AGENT_LUA_ADMIN_TOKEN");
        return env != null ? env.trim() : "";
    }

    public static String luaScriptDir() {
        try {
            String s = LUA_SCRIPT_DIR.get();
            if (s != null && !s.isBlank() && !s.contains("..")) return s.trim();
        } catch (Throwable ignored) {
            /* fallback */
        }
        return "lua-scripts";
    }

    public static boolean contextEnabled() {
        return get(CONTEXT_ENABLED, true);
    }

    public static boolean contextExposeInventory() {
        return get(CONTEXT_EXPOSE_INVENTORY, false);
    }

    public static String contextAllowPlayers() {
        try {
            String s = CONTEXT_ALLOW_PLAYERS.get();
            if (s != null) return s.trim();
        } catch (Throwable ignored) {
            /* fallback to empty (all online players) */
        }
        return "";
    }

    public static int contextEventBufferSize() {
        try {
            Integer v = CONTEXT_EVENT_BUFFER_SIZE.get();
            if (v != null && v >= 64 && v <= 65536) return v;
        } catch (Throwable ignored) {
            /* fallback */
        }
        return 2048;
    }

    public static boolean knowledgeSyncEnabled() {
        return get(KNOWLEDGE_SYNC_ENABLED, true);
    }

    public static boolean knowledgeSyncAllowRemote() {
        return get(KNOWLEDGE_SYNC_ALLOW_REMOTE, true);
    }

    public static String knowledgeSyncToken() {
        try {
            String s = KNOWLEDGE_SYNC_TOKEN.get();
            if (s != null && !s.isBlank()) return s.trim();
        } catch (Throwable ignored) {
            /* fallback */
        }
        String env = System.getenv("MC_AGENT_KNOWLEDGE_TOKEN");
        return env != null ? env.trim() : "";
    }

    public static String knowledgeSyncDir() {
        try {
            String s = KNOWLEDGE_SYNC_DIR.get();
            if (s != null && !s.isBlank() && !s.contains("..")) return s.trim();
        } catch (Throwable ignored) {
            /* fallback */
        }
        return "mcagent-knowledge";
    }

    public static String knowledgeSyncServerId() {
        try {
            String s = KNOWLEDGE_SYNC_SERVER_ID.get();
            if (s != null && !s.isBlank()) return s.trim();
        } catch (Throwable ignored) {
            /* fallback */
        }
        return "";
    }

    public static int knowledgeSyncTombstoneRetentionDays() {
        try {
            Integer v = KNOWLEDGE_SYNC_TOMBSTONE_RETENTION_DAYS.get();
            if (v != null && v >= 7 && v <= 3650) return v;
        } catch (Throwable ignored) {
            /* fallback */
        }
        return 90;
    }

    public static int knowledgeSyncMaxBatchSize() {
        try {
            Integer v = KNOWLEDGE_SYNC_MAX_BATCH_SIZE.get();
            if (v != null && v >= 16 && v <= 1000) return v;
        } catch (Throwable ignored) {
            /* fallback */
        }
        return 200;
    }

    public static int knowledgeSyncMaxEntriesPerCollection() {
        try {
            Integer v = KNOWLEDGE_SYNC_MAX_ENTRIES.get();
            if (v != null && v >= 100 && v <= 50000) return v;
        } catch (Throwable ignored) {
            /* fallback */
        }
        return 5000;
    }

    public static String adapterId() {
        try {
            String id = ADAPTER_ID.get();
            if (id != null && id.matches("[a-z0-9][a-z0-9_.-]*")) return id;
        } catch (Throwable ignored) {
            // fall through to default
        }
        return McAgentCompatMod.DEFAULT_ADAPTER_ID;
    }

    public static String marker() {
        return "[minecraftagentmux:adapter=" + adapterId() + "]";
    }
}
