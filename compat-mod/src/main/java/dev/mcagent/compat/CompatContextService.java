package dev.mcagent.compat;

import java.io.IOException;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.sun.net.httpserver.HttpExchange;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.Vec3;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Read-only player / world context HTTP API hosted on the existing
 * {@link CompatRegistryHttpServer} (same bind address and port, no separate listener):
 *
 * <ul>
 *   <li>{@code GET /context/v1/capabilities}</li>
 *   <li>{@code GET /context/v1/players/{uuidOrName}/snapshot}</li>
 *   <li>{@code GET /context/v1/events?since=<seq>&limit=<n>}</li>
 * </ul>
 *
 * <p>All responses are direct JSON objects (no {@code {ok,data}} envelope) with
 * {@code schemaVersion: 1} and {@code source: "adapter-mod"}. Timestamps are Unix epoch
 * milliseconds. Snapshot reads are executed on the server thread so player state is captured
 * consistently; event reads use the lock-protected ring buffer in {@link CompatContextEvents}.</p>
 */
public final class CompatContextService {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");
    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().serializeNulls().create();

    public static final String SOURCE = "adapter-mod";
    public static final String PROTOCOL_VERSION = "1";
    public static final int SCHEMA_VERSION = 1;
    public static final int DEFAULT_EVENT_LIMIT = 100;
    public static final int MAX_EVENT_LIMIT = 500;

    private static final List<String> CAPABILITIES = List.of(
            "player.snapshot",
            "player.events",
            "world.attribution");
    private static final String[] ARMOR_SLOTS = {"feet", "legs", "chest", "head"};
    private static final long SNAPSHOT_TIMEOUT_MS = 3000L;
    private static final String SNAPSHOT_PREFIX = "/context/v1/players/";
    private static final String SNAPSHOT_SUFFIX = "/snapshot";

    private static volatile MinecraftServer server = null;
    private static volatile String allowRawCache = null;
    private static volatile List<String> allowTokensCache = List.of();

    private CompatContextService() {}

    private record HttpResult(int status, Map<String, Object> body) {}

    public static void start(MinecraftServer mcServer) {
        server = mcServer;
        CompatContextEvents.reset();
    }

    public static void stop() {
        server = null;
        CompatContextEvents.reset();
    }

    /** True once the HTTP bridge has published the context API for the current server run. */
    static boolean isActive() {
        return server != null;
    }

    /** Context API requires both the context switch and the shared HTTP bridge. */
    public static boolean enabled() {
        return CompatConfig.contextEnabled() && CompatConfig.registryHttpEnabled();
    }

    public static Map<String, Object> statusInfo() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("enabled", CompatConfig.contextEnabled());
        m.put("active", server != null && CompatConfig.registryHttpEnabled());
        m.put("exposeInventory", CompatConfig.contextExposeInventory());
        m.put("allowlistConfigured", allowlistConfigured());
        m.put("eventEpoch", CompatContextEvents.epoch());
        m.put("earliestSeq", CompatContextEvents.earliestSeq());
        m.put("latestSeq", CompatContextEvents.latestSeq());
        m.put("bufferedEvents", CompatContextEvents.size());
        m.put("eventBufferSize", CompatContextEvents.capacity());
        m.put("eventTypes", CompatContextEvents.EVENT_TYPES);
        return m;
    }

    // ---------------------------------------------------------------------
    // Allow-list (empty = all online players; supports names, UUIDs, "*")
    // ---------------------------------------------------------------------

    private static List<String> allowTokens() {
        String raw;
        try {
            raw = CompatConfig.contextAllowPlayers();
        } catch (Throwable ignored) {
            raw = "";
        }
        if (raw.equals(allowRawCache)) return allowTokensCache;
        synchronized (CompatContextService.class) {
            if (!raw.equals(allowRawCache)) {
                List<String> parsed = new ArrayList<>();
                if (!raw.isBlank()) {
                    for (String part : raw.split("[,;\\s]+")) {
                        String token = part.trim();
                        if (!token.isEmpty()) parsed.add(token);
                    }
                }
                allowTokensCache = List.copyOf(parsed);
                allowRawCache = raw;
            }
            return allowTokensCache;
        }
    }

    static boolean allowlistConfigured() {
        return !allowTokens().isEmpty();
    }

    public static boolean isPlayerAllowed(java.util.UUID uuid, String name) {
        List<String> tokens = allowTokens();
        if (tokens.isEmpty()) return true;
        String uuidNorm = uuid != null ? uuid.toString().replace("-", "").toLowerCase(Locale.ROOT) : "";
        for (String token : tokens) {
            if ("*".equals(token)) return true;
            if (name != null && token.equalsIgnoreCase(name)) return true;
            if (!uuidNorm.isEmpty() && token.replace("-", "").equalsIgnoreCase(uuidNorm)) return true;
        }
        return false;
    }

    // ---------------------------------------------------------------------
    // Shared value builders (also used by CompatContextEvents)
    // ---------------------------------------------------------------------

    static double round3(double value) {
        if (!Double.isFinite(value)) return 0.0;
        return Math.round(value * 1000.0) / 1000.0;
    }

    static Map<String, Object> positionMap(double x, double y, double z) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("x", round3(x));
        m.put("y", round3(y));
        m.put("z", round3(z));
        return m;
    }

    static Map<String, Object> playerIdentity(ServerPlayer player) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("uuid", player.getUUID().toString());
        m.put("name", player.getGameProfile().getName());
        return m;
    }

    static String dimensionOf(ServerPlayer player) {
        try {
            return player.serverLevel().dimension().location().toString();
        } catch (Throwable ignored) {
            try {
                return player.level().dimension().location().toString();
            } catch (Throwable ignored2) {
                return "unknown";
            }
        }
    }

    static Map<String, Object> blockMap(BlockPos pos, BlockState state) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("x", pos.getX());
        m.put("y", pos.getY());
        m.put("z", pos.getZ());
        String id = "unknown";
        try {
            if (state != null) {
                ResourceLocation key = BuiltInRegistries.BLOCK.getKey(state.getBlock());
                if (key != null) id = key.toString();
            }
        } catch (Throwable ignored) {
            // keep unknown
        }
        m.put("name", id);
        return m;
    }

    /** Compact item summary: id/name are both the item registry id, matching block.name. */
    static Map<String, Object> itemMap(ItemStack stack) {
        Map<String, Object> m = new LinkedHashMap<>();
        String id = "unknown";
        int count = 0;
        if (stack != null && !stack.isEmpty()) {
            try {
                ResourceLocation key = BuiltInRegistries.ITEM.getKey(stack.getItem());
                if (key != null) id = key.toString();
            } catch (Throwable ignored) {
                // keep unknown
            }
            count = stack.getCount();
        }
        m.put("id", id);
        m.put("name", id);
        m.put("count", count);
        return m;
    }

    // ---------------------------------------------------------------------
    // Capabilities
    // ---------------------------------------------------------------------

    public static void handleCapabilities(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            methodNotAllowed(ex);
            return;
        }
        if (!enabled()) {
            sendError(ex, 503, "context_disabled");
            return;
        }
        sendJson(ex, 200, capabilities());
    }

    static Map<String, Object> capabilities() {
        Map<String, Object> m = base();
        m.put("protocolVersion", PROTOCOL_VERSION);
        m.put("modVersion", McAgentCompatMod.VERSION);
        m.put("adapter", CompatConfig.adapterId());
        List<String> caps = new ArrayList<>(CAPABILITIES);
        boolean knowledgeActive = CompatKnowledgeService.enabled();
        if (knowledgeActive) caps.add("knowledge.sync");
        m.put("capabilities", caps);
        m.put("eventEpoch", CompatContextEvents.epoch());

        Map<String, Object> cursor = new LinkedHashMap<>();
        cursor.put("firstSeq", CompatContextEvents.earliestSeq());
        cursor.put("latestSeq", CompatContextEvents.latestSeq());
        cursor.put("maxLimit", MAX_EVENT_LIMIT);
        m.put("eventCursor", cursor);
        m.put("eventTypes", CompatContextEvents.EVENT_TYPES);

        Map<String, Object> supports = new LinkedHashMap<>();
        boolean exposeInventory = CompatConfig.contextExposeInventory();
        supports.put("snapshot", true);
        supports.put("events", true);
        supports.put("worldAttribution", true);
        supports.put("knowledgeSync", knowledgeActive);
        supports.put("inventory", exposeInventory);
        supports.put("exposeInventory", exposeInventory);
        supports.put("allowlistConfigured", allowlistConfigured());
        supports.put("eventBufferSize", CompatContextEvents.capacity());
        supports.put("eventLimitDefault", DEFAULT_EVENT_LIMIT);
        supports.put("eventLimitMax", MAX_EVENT_LIMIT);
        supports.put("cursorSemantics", "inclusive_since_next_seq");
        supports.put("atFormat", "epoch_ms");
        m.put("supports", supports);
        return m;
    }

    // ---------------------------------------------------------------------
    // Player snapshot
    // ---------------------------------------------------------------------

    public static void handleSnapshot(HttpExchange ex) throws IOException {
        String reqPath = ex.getRequestURI().getPath();
        if (reqPath != null && reqPath.endsWith("/dig-speed")) {
            handleDigSpeed(ex);
            return;
        }
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            methodNotAllowed(ex);
            return;
        }
        if (!enabled()) {
            sendError(ex, 503, "context_disabled");
            return;
        }
        String rawPath = ex.getRequestURI().getRawPath();
        if (rawPath == null || !rawPath.startsWith(SNAPSHOT_PREFIX) || !rawPath.endsWith(SNAPSHOT_SUFFIX)) {
            sendError(ex, 404, "not_found");
            return;
        }
        String middle = rawPath.substring(SNAPSHOT_PREFIX.length(), rawPath.length() - SNAPSHOT_SUFFIX.length());
        if (middle.isEmpty() || middle.indexOf('/') >= 0 || middle.length() > 128) {
            sendError(ex, 400, "invalid_player");
            return;
        }
        String target;
        try {
            target = URLDecoder.decode(middle, StandardCharsets.UTF_8).trim();
        } catch (IllegalArgumentException e) {
            sendError(ex, 400, "invalid_player");
            return;
        }
        if (target.isEmpty()) {
            sendError(ex, 400, "invalid_player");
            return;
        }
        MinecraftServer srv = server;
        if (srv == null) {
            sendError(ex, 503, "context_unavailable");
            return;
        }
        final String query = target;
        HttpResult result;
        try {
            result = callOnServer(srv, () -> snapshotFor(srv, query));
        } catch (TimeoutException e) {
            sendError(ex, 503, "server_timeout");
            return;
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] context snapshot failed: {}", t.toString());
            sendError(ex, 500, "snapshot_failed");
            return;
        }
        sendJson(ex, result.status(), result.body());
    }

    private static HttpResult snapshotFor(MinecraftServer srv, String target) {
        ServerPlayer found = null;
        String targetNormUuid = normalizeUuid(target);
        for (ServerPlayer p : srv.getPlayerList().getPlayers()) {
            String name = p.getGameProfile().getName();
            if (target.equalsIgnoreCase(name)) {
                found = p;
                break;
            }
            if (!targetNormUuid.isEmpty() && targetNormUuid.equals(p.getUUID().toString().replace("-", "").toLowerCase(Locale.ROOT))) {
                found = p;
                break;
            }
        }
        if (found == null) {
            Map<String, Object> body = baseError("player_not_found");
            body.put("available", false);
            return new HttpResult(404, body);
        }
        if (!isPlayerAllowed(found.getUUID(), found.getGameProfile().getName())) {
            Map<String, Object> body = baseError("player_not_allowed");
            body.put("available", false);
            return new HttpResult(403, body);
        }
        return new HttpResult(200, buildSnapshot(found));
    }

    public static void handleDigSpeed(HttpExchange ex) throws IOException {
        String method = ex.getRequestMethod();
        if (!"POST".equalsIgnoreCase(method) && !"GET".equalsIgnoreCase(method)) {
            methodNotAllowed(ex);
            return;
        }
        if (!enabled()) {
            sendError(ex, 503, "context_disabled");
            return;
        }
        String rawPath = ex.getRequestURI().getRawPath();
        final String suffix = "/dig-speed";
        if (rawPath == null || !rawPath.startsWith(SNAPSHOT_PREFIX) || !rawPath.endsWith(suffix)) {
            sendError(ex, 404, "not_found");
            return;
        }
        String middle = rawPath.substring(SNAPSHOT_PREFIX.length(), rawPath.length() - suffix.length());
        if (middle.isEmpty() || middle.indexOf('/') >= 0 || middle.length() > 128) {
            sendError(ex, 400, "invalid_player");
            return;
        }
        final String target;
        try {
            target = URLDecoder.decode(middle, StandardCharsets.UTF_8).trim();
        } catch (IllegalArgumentException e) {
            sendError(ex, 400, "invalid_player");
            return;
        }
        final List<BlockPos> positions = new ArrayList<>();
        try {
            if ("POST".equalsIgnoreCase(method)) {
                String bodyText = new String(ex.getRequestBody().readNBytes(65537), StandardCharsets.UTF_8);
                if (bodyText.length() > 65536) {
                    sendError(ex, 413, "request_too_large");
                    return;
                }
                var obj = com.google.gson.JsonParser.parseString(bodyText).getAsJsonObject();
                var arr = obj.getAsJsonArray("positions");
                if (arr != null) {
                    for (int i = 0; i < arr.size() && i < 32; i++) {
                        var el = arr.get(i).getAsJsonObject();
                        positions.add(new BlockPos(el.get("x").getAsInt(), el.get("y").getAsInt(), el.get("z").getAsInt()));
                    }
                }
            } else {
                String query = ex.getRequestURI().getRawQuery();
                if (query != null && query.startsWith("positions=")) {
                    String raw = URLDecoder.decode(query.substring("positions=".length()), StandardCharsets.UTF_8);
                    for (String part : raw.split(";")) {
                        String[] xyz = part.split(",");
                        if (xyz.length == 3) positions.add(new BlockPos(Integer.parseInt(xyz[0].trim()), Integer.parseInt(xyz[1].trim()), Integer.parseInt(xyz[2].trim())));
                        if (positions.size() >= 32) break;
                    }
                }
            }
        } catch (Exception e) {
            sendError(ex, 400, "invalid_positions");
            return;
        }
        if (positions.isEmpty() || positions.size() > 32) {
            sendError(ex, 400, "positions_required_max_32");
            return;
        }
        MinecraftServer srv = server;
        if (srv == null) {
            sendError(ex, 503, "context_unavailable");
            return;
        }
        try {
            HttpResult result = callOnServer(srv, () -> {
                ServerPlayer found = null;
                String targetUuid = normalizeUuid(target);
                for (ServerPlayer p : srv.getPlayerList().getPlayers()) {
                    if (target.equalsIgnoreCase(p.getGameProfile().getName())
                        || (!targetUuid.isEmpty() && targetUuid.equals(p.getUUID().toString().replace("-", "").toLowerCase(Locale.ROOT)))) {
                        found = p;
                        break;
                    }
                }
                if (found == null) return new HttpResult(404, baseError("player_not_found"));
                if (!isPlayerAllowed(found.getUUID(), found.getGameProfile().getName())) return new HttpResult(403, baseError("player_not_allowed"));
                return new HttpResult(200, DigSpeed.forPositions(found, positions));
            });
            sendJson(ex, result.status(), result.body());
        } catch (TimeoutException e) {
            sendError(ex, 503, "server_timeout");
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] dig-speed failed: {}", t.toString());
            sendError(ex, 500, "dig_speed_failed");
        }
    }

    private static String normalizeUuid(String raw) {
        if (raw == null) return "";
        String compact = raw.trim().replace("-", "").toLowerCase(Locale.ROOT);
        if (compact.length() != 32) return "";
        for (int i = 0; i < compact.length(); i++) {
            char c = compact.charAt(i);
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return "";
        }
        return compact;
    }

    static Map<String, Object> buildSnapshot(ServerPlayer p) {
        long now = System.currentTimeMillis();
        Map<String, Object> m = base();
        m.put("player", playerIdentity(p));

        Vec3 pos = p.position();
        m.put("position", positionMap(pos.x, pos.y, pos.z));
        m.put("dimension", dimensionOf(p));
        m.put("health", round3(p.getHealth()));
        m.put("maxHealth", round3(p.getMaxHealth()));
        int food = 0;
        float saturation = 0.0f;
        try {
            food = p.getFoodData().getFoodLevel();
            saturation = p.getFoodData().getSaturationLevel();
        } catch (Throwable ignored) {
            // keep defaults
        }
        m.put("food", food);
        m.put("saturation", round3(saturation));
        m.put("modVitals", ModVitals.read(p));
        m.put("xpLevel", p.experienceLevel);
        String gameMode = "unknown";
        try {
            gameMode = p.gameMode.getGameModeForPlayer().getName();
        } catch (Throwable ignored) {
            // keep unknown
        }
        m.put("gameMode", gameMode);
        m.put("sleeping", p.isSleeping());

        Map<String, Object> vehicle = null;
        try {
            Entity v = p.getVehicle();
            if (v != null) {
                vehicle = new LinkedHashMap<>();
                String type = "unknown";
                try {
                    ResourceLocation key = BuiltInRegistries.ENTITY_TYPE.getKey(v.getType());
                    if (key != null) type = key.toString();
                } catch (Throwable ignored) {
                    // keep unknown
                }
                vehicle.put("type", type);
                vehicle.put("id", v.getUUID().toString());
                try {
                    vehicle.put("name", v.getName().getString());
                } catch (Throwable ignored) {
                    // optional
                }
            }
        } catch (Throwable ignored) {
            // vehicle stays null
        }
        m.put("vehicle", vehicle);

        Inventory inv = p.getInventory();
        int selected = 0;
        try {
            selected = inv.selected;
        } catch (Throwable ignored) {
            // keep 0
        }
        m.put("selectedHotbarSlot", selected);

        ItemStack main = p.getMainHandItem();
        Map<String, Object> heldItem = null;
        if (main != null && !main.isEmpty()) {
            heldItem = itemMap(main);
            heldItem.put("slot", selected);
        }
        m.put("heldItem", heldItem);

        Map<String, Object> offhand = null;
        try {
            ItemStack off = p.getOffhandItem();
            if (off != null && !off.isEmpty()) {
                offhand = itemMap(off);
                offhand.put("slot", 40);
            }
        } catch (Throwable ignored) {
            // offhand stays null
        }
        m.put("offhand", offhand);

        List<Map<String, Object>> armor = new ArrayList<>();
        try {
            for (int i = 0; i < ARMOR_SLOTS.length; i++) {
                ItemStack stack = inv.getItem(36 + i);
                if (stack == null || stack.isEmpty()) continue;
                Map<String, Object> entry = itemMap(stack);
                entry.put("slot", ARMOR_SLOTS[i]);
                armor.add(entry);
            }
        } catch (Throwable ignored) {
            // armor stays partial
        }
        m.put("armor", armor);

        boolean exposeInventory = CompatConfig.contextExposeInventory();
        List<Map<String, Object>> slots = new ArrayList<>();
        int usedSlots = 0;
        int itemCount = 0;
        int totalSlots = 41;
        try {
            totalSlots = inv.getContainerSize();
            for (int i = 0; i < totalSlots; i++) {
                ItemStack stack = inv.getItem(i);
                if (stack == null || stack.isEmpty()) continue;
                usedSlots++;
                itemCount += stack.getCount();
                if (exposeInventory) {
                    Map<String, Object> entry = itemMap(stack);
                    entry.put("slot", i);
                    try {
                        if (stack.isDamageableItem()) {
                            entry.put("damage", stack.getDamageValue());
                            entry.put("maxDamage", stack.getMaxDamage());
                        }
                    } catch (Throwable ignored) {
                        // damage metadata is optional
                    }
                    slots.add(entry);
                }
            }
        } catch (Throwable ignored) {
            // keep partial summary
        }
        Map<String, Object> inventory = new LinkedHashMap<>();
        inventory.put("summaryOnly", !exposeInventory);
        inventory.put("slots", slots);
        inventory.put("totalSlots", totalSlots);
        inventory.put("usedSlots", usedSlots);
        inventory.put("itemCount", itemCount);
        m.put("inventory", inventory);

        Map<String, Object> timestamp = new LinkedHashMap<>();
        timestamp.put("serverTime", now);
        timestamp.put("observedAt", now);
        m.put("timestamp", timestamp);
        m.put("at", now);
        return m;
    }

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------

    public static void handleEvents(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            methodNotAllowed(ex);
            return;
        }
        if (!enabled()) {
            sendError(ex, 503, "context_disabled");
            return;
        }
        Map<String, String> params;
        try {
            params = parseQuery(ex.getRequestURI().getRawQuery());
        } catch (IllegalArgumentException e) {
            sendError(ex, 400, "invalid_query");
            return;
        }
        long since = 1L;
        if (params.containsKey("since")) {
            String raw = params.get("since");
            try {
                since = Long.parseLong(raw.trim());
            } catch (Exception e) {
                sendError(ex, 400, "invalid_since");
                return;
            }
            if (since < 0L) {
                sendError(ex, 400, "invalid_since");
                return;
            }
        }
        int limit = DEFAULT_EVENT_LIMIT;
        if (params.containsKey("limit")) {
            String raw = params.get("limit");
            try {
                limit = Integer.parseInt(raw.trim());
            } catch (Exception e) {
                sendError(ex, 400, "invalid_limit");
                return;
            }
            if (limit <= 0) {
                sendError(ex, 400, "invalid_limit");
                return;
            }
            if (limit > MAX_EVENT_LIMIT) limit = MAX_EVENT_LIMIT;
        }
        CompatContextEvents.QueryResult result = CompatContextEvents.query(since, limit);
        Map<String, Object> m = base();
        m.put("epoch", result.epoch());
        m.put("events", result.events());
        m.put("nextSeq", result.nextSeq());
        m.put("latestSeq", result.latestSeq());
        m.put("earliestSeq", result.earliestSeq());
        m.put("hasMore", result.hasMore());
        m.put("truncated", result.truncated());
        sendJson(ex, 200, m);
    }

    // ---------------------------------------------------------------------
    // Server-thread bridge & HTTP helpers
    // ---------------------------------------------------------------------

    private static <T> T callOnServer(MinecraftServer srv, Supplier<T> task) throws Exception {
        if (srv.isSameThread()) return task.get();
        CompletableFuture<T> future = new CompletableFuture<>();
        srv.execute(() -> {
            try {
                future.complete(task.get());
            } catch (Throwable t) {
                future.completeExceptionally(t);
            }
        });
        try {
            return future.get(SNAPSHOT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (ExecutionException e) {
            Throwable cause = e.getCause();
            if (cause instanceof Exception exception) throw exception;
            throw new RuntimeException(cause);
        }
    }

    private static Map<String, Object> base() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("schemaVersion", SCHEMA_VERSION);
        m.put("source", SOURCE);
        m.put("ok", true);
        return m;
    }

    private static Map<String, Object> baseError(String error) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("schemaVersion", SCHEMA_VERSION);
        m.put("source", SOURCE);
        m.put("ok", false);
        m.put("error", error);
        return m;
    }

    private static void sendError(HttpExchange ex, int status, String error) throws IOException {
        sendJson(ex, status, baseError(error));
    }

    private static void methodNotAllowed(HttpExchange ex) throws IOException {
        ex.getResponseHeaders().set("Allow", "GET");
        sendError(ex, 405, "method_not_allowed");
    }

    private static Map<String, String> parseQuery(String rawQuery) {
        Map<String, String> out = new LinkedHashMap<>();
        if (rawQuery == null || rawQuery.isEmpty()) return out;
        for (String pair : rawQuery.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String key = eq >= 0 ? pair.substring(0, eq) : pair;
            String value = eq >= 0 ? pair.substring(eq + 1) : "";
            String decodedKey = URLDecoder.decode(key, StandardCharsets.UTF_8);
            String decodedValue = URLDecoder.decode(value, StandardCharsets.UTF_8);
            out.put(decodedKey, decodedValue);
        }
        return out;
    }

    private static void sendJson(HttpExchange ex, int status, Object data) throws IOException {
        byte[] bytes = GSON.toJson(data).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }
}
