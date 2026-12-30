package dev.mcagent.compat;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.state.BlockState;

/**
 * Builds compact, machine-readable JSON payloads shared by the /mcagent commands (the command
 * prefix and chat prefix are kept for backward compatibility) and the
 * standard container menu actions. Chat output is prefixed with {@link #PREFIX} so an AI
 * or protocol bot can reliably extract the JSON object from Mineflayer chat/system logs.
 */
public final class CompatJson {
    public static final String PREFIX = "[mcagent:json] ";
    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().create();

    private CompatJson() {}

    public static String toJson(Object value) {
        return GSON.toJson(value);
    }

    private static double r3(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }

    private static Map<String, Object> map(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put(String.valueOf(kv[i]), kv[i + 1]);
        return m;
    }

    public static Map<String, Object> toMap(Object... kv) {
        return map(kv);
    }

    public static Map<String, Object> status(MinecraftServer server) {
        Map<String, Object> m = CompatState.statusMap(server);
        m.put("capabilities", map(
                "admitVanillaProtocolClients", CompatConfig.enabled() && CompatConfig.admitVanillaClients(),
                "ignoreMandatoryRegistryDataMaps", CompatConfig.enabled() && CompatConfig.ignoreMandatoryRegistryDataMaps(),
                "ignoreExtendedClientboundEnums", CompatConfig.enabled() && CompatConfig.ignoreExtendedClientboundEnums(),
                "ignoreCustomFeatureFlags", CompatConfig.enabled() && CompatConfig.ignoreCustomFeatureFlags(),
                "structuredCommands", true,
                "standardContainerMenu", "minecraft:generic_9x6",
                "payloadObservability", true,
                "dataMapObservability", true,
                "moddedRegistryBridge", CompatRegistryHttpServer.isRunning(),
                "playerContext", CompatConfig.contextEnabled() && CompatRegistryHttpServer.isRunning(),
                "knowledgeSync", CompatKnowledgeService.enabled(),
                "slpMarker", CompatConfig.marker()));
        m.put("registryBridge", CompatRegistryHttpServer.statusInfo());
        m.put("context", CompatContextService.statusInfo());
        m.put("knowledge", CompatKnowledgeService.statusInfo());
        return m;
    }

    public static Map<String, Object> registry() {
        CompatRegistryExporter.Snapshot snap = CompatRegistryExporter.current();
        Map<String, Object> m = map(
                "ok", snap != null,
                "adapter", CompatConfig.adapterId(),
                "bridge", CompatRegistryHttpServer.statusInfo());
        if (snap != null) {
            m.put("hash", snap.hash());
            m.put("mods", snap.summary().get("mods"));
            m.put("counts", snap.summary().get("counts"));
            m.put("generatedAt", snap.generatedAt());
        }
        return m;
    }

    public static Map<String, Object> version() {
        return map(
                "ok", true,
                "mod", McAgentCompatMod.MODID,
                "version", McAgentCompatMod.VERSION,
                "adapter", CompatConfig.adapterId(),
                "marker", CompatConfig.marker(),
                "minecraft", "1.21.1",
                "neoforge", "21.1.x",
                "side", "server");
    }

    public static Map<String, Object> help() {
        List<Map<String, Object>> commands = new ArrayList<>();
        commands.add(map("usage", "/mcagent status", "description", "JSON status: server, config, stats, sessions, top skipped payloads"));
        commands.add(map("usage", "/mcagent payloads", "description", "JSON list of skipped required channels / dropped clientbound / ignored inbound mod payloads"));
        commands.add(map("usage", "/mcagent datamaps", "description", "JSON list of mandatory registry data maps / extended clientbound enums / custom feature flags skipped for vanilla-protocol connections"));
        commands.add(map("usage", "/mcagent registry", "description", "JSON summary of exported modded registries (blocks/items/entities/recipes) and HTTP bridge port/hash"));
        commands.add(map("usage", "/mcagent sessions", "description", "JSON list of active vanilla-protocol (compat) player sessions"));
        commands.add(map("usage", "/mcagent players", "description", "JSON list of online players with position/health/compat flag"));
        commands.add(map("usage", "/mcagent where", "description", "JSON position/dimension/health of the executing player"));
        commands.add(map("usage", "/mcagent nearby [radius 1-8]", "description", "JSON nearby block histogram and players (default radius 3)"));
        commands.add(map("usage", "/mcagent menu", "description", "Open the standard 9x6 chest menu (minecraft:generic_9x6): action slots 0-5, 8, 53"));
        commands.add(map("usage", "/mcagent version", "description", "JSON mod/version/adapter marker"));
        commands.add(map("usage", "/mcagent reset", "description", "Reset counters (permission level 2)"));
        commands.add(map("usage", "/mcagent help", "description", "This help"));
        Map<String, Object> m = map(
                "ok", true,
                "mod", McAgentCompatMod.MODID,
                "version", McAgentCompatMod.VERSION,
                "adapter", CompatConfig.adapterId(),
                "marker", CompatConfig.marker(),
                "jsonPrefix", PREFIX,
                "menuLayout", menuLayout(),
                "commands", commands);
        return m;
    }

    public static Map<String, Object> menuLayout() {
        return map(
                "menuType", "minecraft:generic_9x6",
                "slots", 54,
                "title", McAgentCompatMod.DISPLAY_NAME,
                "actions", map(
                        "0", "status",
                        "1", "players",
                        "2", "nearby",
                        "3", "payloads",
                        "4", "refresh",
                        "5", "sessions",
                        "8", "give_apple",
                        "53", "close"));
    }

    public static Map<String, Object> payloads() {
        // Keep the single-line chat JSON well below prismarine-chat's 4096-char flatten limit.
        return CompatState.payloadsMap(4, 6);
    }

    public static Map<String, Object> dataMaps() {
        Map<String, Object> totals = new LinkedHashMap<>();
        Map<String, Object> allStats = CompatState.statsMap();
        for (String key : new String[] {
                "dataMapNegotiationsBypassed", "mandatoryDataMapsSkipped",
                "extensibleEnumChecksBypassed", "extensibleEnumsSkipped",
                "customFeatureFlagChecksBypassed", "customFeatureFlagsSkipped" }) {
            totals.put(key, allStats.get(key));
        }
        Map<String, Object> m = map(
                "ok", true,
                "adapter", CompatConfig.adapterId(),
                "totals", totals,
                "skipped", CompatState.skippedDataMaps(6),
                "extensibleEnums", CompatState.skippedExtensibleEnums(6),
                "customFeatureFlags", CompatState.skippedFeatureFlags(4));
        m.put("config", map(
                "ignoreMandatoryRegistryDataMaps", CompatConfig.ignoreMandatoryRegistryDataMaps(),
                "ignoreExtendedClientboundEnums", CompatConfig.ignoreExtendedClientboundEnums(),
                "ignoreCustomFeatureFlags", CompatConfig.ignoreCustomFeatureFlags()));
        m.put("note", "Mandatory registry data maps / extended clientbound enums / custom feature flags are skipped only for vanilla-protocol (ConnectionType.OTHER) connections; real NeoForge clients keep the stock checks.");
        return m;
    }

    public static Map<String, Object> sessions() {
        Map<String, Object> m = map(
                "ok", true,
                "adapter", CompatConfig.adapterId(),
                "active", CompatState.sessionsList(),
                "stats", CompatState.statsMap());
        return m;
    }

    public static Map<String, Object> players(MinecraftServer server) {
        List<Map<String, Object>> list = new ArrayList<>();
        int total = 0;
        if (server != null) {
            for (ServerPlayer p : server.getPlayerList().getPlayers()) {
                total++;
                if (list.size() >= 32) continue;
                boolean compat = false;
                try {
                    compat = p.connection.getConnectionType().isOther();
                } catch (Throwable ignored) {
                    // best effort
                }
                list.add(map(
                        "name", p.getGameProfile().getName(),
                        "uuid", p.getUUID().toString(),
                        "x", r3(p.getX()),
                        "y", r3(p.getY()),
                        "z", r3(p.getZ()),
                        "health", r3(p.getHealth()),
                        "compat", compat));
            }
        }
        return map("ok", true, "adapter", CompatConfig.adapterId(), "count", total, "truncated", total > list.size(), "players", list);
    }

    public static Map<String, Object> where(ServerPlayer p) {
        Map<String, Object> m = map(
                "ok", true,
                "name", p.getGameProfile().getName(),
                "uuid", p.getUUID().toString(),
                "x", r3(p.getX()),
                "y", r3(p.getY()),
                "z", r3(p.getZ()),
                "blockPosition", map("x", p.blockPosition().getX(), "y", p.blockPosition().getY(), "z", p.blockPosition().getZ()),
                "dimension", p.serverLevel().dimension().location().toString(),
                "health", r3(p.getHealth()),
                "maxHealth", r3(p.getMaxHealth()),
                "food", p.getFoodData().getFoodLevel(),
                "onGround", p.onGround(),
                "adapter", CompatConfig.adapterId());
        try {
            m.put("latencyMs", p.connection.latency());
            m.put("compat", p.connection.getConnectionType().isOther());
            m.put("address", String.valueOf(p.connection.getConnection().getRemoteAddress()));
        } catch (Throwable ignored) {
            // best effort
        }
        return m;
    }

    public static Map<String, Object> nearby(ServerPlayer p, int requestedRadius) {
        int radius = Math.max(1, Math.min(8, requestedRadius));
        BlockPos origin = p.blockPosition();
        Map<String, Integer> counts = new LinkedHashMap<>();
        int nonAir = 0;
        for (int dx = -radius; dx <= radius; dx++) {
            for (int dy = -radius; dy <= radius; dy++) {
                for (int dz = -radius; dz <= radius; dz++) {
                    if (dx * dx + dy * dy + dz * dz > radius * radius) continue;
                    BlockPos pos = origin.offset(dx, dy, dz);
                    BlockState state = p.serverLevel().getBlockState(pos);
                    if (state.isAir()) continue;
                    nonAir++;
                    String id = BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString();
                    counts.merge(id, 1, Integer::sum);
                }
            }
        }
        List<Map.Entry<String, Integer>> sorted = new ArrayList<>(counts.entrySet());
        sorted.sort(Map.Entry.<String, Integer>comparingByValue().reversed().thenComparing(Map.Entry.comparingByKey()));
        List<Map<String, Object>> top = new ArrayList<>();
        for (Map.Entry<String, Integer> e : sorted) {
            if (top.size() >= 12) break;
            top.add(map("block", e.getKey(), "count", e.getValue()));
        }
        List<Map<String, Object>> nearbyPlayers = new ArrayList<>();
        MinecraftServer server = p.server;
        if (server != null) {
            for (ServerPlayer other : new ArrayList<>(server.getPlayerList().getPlayers())) {
                if (other == p) continue;
                double dist = other.position().distanceTo(p.position());
                if (dist > radius + 16.0) continue;
                nearbyPlayers.add(map("name", other.getGameProfile().getName(), "distance", r3(dist), "x", r3(other.getX()), "y", r3(other.getY()), "z", r3(other.getZ())));
            }
        }
        nearbyPlayers.sort(Comparator.comparingDouble(o -> ((Number) o.get("distance")).doubleValue()));
        if (nearbyPlayers.size() > 16) nearbyPlayers = new ArrayList<>(nearbyPlayers.subList(0, 16));
        return map(
                "ok", true,
                "radius", radius,
                "origin", map("x", origin.getX(), "y", origin.getY(), "z", origin.getZ()),
                "dimension", p.serverLevel().dimension().location().toString(),
                "nonAir", nonAir,
                "topBlocks", top,
                "nearbyPlayers", nearbyPlayers,
                "adapter", CompatConfig.adapterId());
    }
}
