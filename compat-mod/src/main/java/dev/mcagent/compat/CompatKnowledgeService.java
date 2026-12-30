package dev.mcagent.compat;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import net.minecraft.server.MinecraftServer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * HTTP endpoint adapter for the cross-bot incremental knowledge sync protocol
 * ({@code /knowledge/v1/*}), mounted on the existing {@link CompatRegistryHttpServer}.
 *
 * <p>Routes:
 * <ul>
 *   <li>{@code GET /knowledge/v1/capabilities} — serverId, worldId, modpack fingerprint,
 *       syncable/excluded collections, watermarks, retention rules.</li>
 *   <li>{@code GET /knowledge/v1/status} — compact health/watermark summary.</li>
 *   <li>{@code GET /knowledge/v1/changes?collection=<c>&sinceSeq=<n>&limit=<n>&worldId=<w>} —
 *       incremental pull returning live items and tombstones strictly newer than {@code sinceSeq}.</li>
 *   <li>{@code POST /knowledge/v1/push} — incremental push with LWW + field/set merge,
 *       strict tombstone enforcement, scope isolation, and mod compatibility validation.</li>
 * </ul>
 */
public final class CompatKnowledgeService {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");
    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().serializeNulls().create();

    public static final String SOURCE = "adapter-mod";
    public static final String PROTOCOL_VERSION = "1";
    public static final int SCHEMA_VERSION = 1;
    private static final int MAX_PUSH_BYTES = 4 * 1024 * 1024;

    private static final CompatKnowledgeStore STORE = new CompatKnowledgeStore();

    private CompatKnowledgeService() {}

    public static void start(MinecraftServer server) {
        if (!CompatConfig.knowledgeSyncEnabled()) {
            LOG.info("[minecraftagentmux-compat] knowledge sync disabled by config");
            return;
        }
        STORE.start(server);
    }

    public static void stop() {
        STORE.stop();
    }

    public static boolean enabled() {
        return CompatConfig.knowledgeSyncEnabled() && CompatConfig.registryHttpEnabled() && STORE.isInitialized();
    }

    public static Map<String, Object> statusInfo() {
        return STORE.statusInfo();
    }

    public static void handleCapabilities(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            methodNotAllowed(ex, "GET");
            return;
        }
        if (!checkAccess(ex, false)) return;
        if (!enabled()) {
            sendError(ex, 503, "knowledge_sync_disabled");
            return;
        }
        Map<String, Object> body = base();
        body.put("protocolVersion", PROTOCOL_VERSION);
        body.put("modVersion", McAgentCompatMod.VERSION);
        body.put("adapter", CompatConfig.adapterId());
        body.putAll(STORE.capabilities());
        sendJson(ex, 200, body);
    }

    public static void handleStatus(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            methodNotAllowed(ex, "GET");
            return;
        }
        if (!checkAccess(ex, false)) return;
        Map<String, Object> body = base();
        body.putAll(STORE.statusInfo());
        sendJson(ex, 200, body);
    }

    public static void handleChanges(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            methodNotAllowed(ex, "GET");
            return;
        }
        if (!checkAccess(ex, true)) return;
        if (!enabled()) {
            sendError(ex, 503, "knowledge_sync_disabled");
            return;
        }
        Map<String, String> params;
        try {
            params = parseQuery(ex.getRequestURI().getRawQuery());
        } catch (IllegalArgumentException e) {
            sendError(ex, 400, "invalid_query");
            return;
        }
        String collection = params.getOrDefault("collection", "").trim().toLowerCase();
        if (collection.isEmpty()) {
            sendError(ex, 400, "collection_required");
            return;
        }
        long sinceSeq = 0L;
        if (params.containsKey("sinceSeq")) {
            try {
                sinceSeq = Long.parseLong(params.get("sinceSeq").trim());
                if (sinceSeq < 0L) throw new NumberFormatException("negative");
            } catch (NumberFormatException e) {
                sendError(ex, 400, "invalid_since_seq");
                return;
            }
        }
        int limit = CompatConfig.knowledgeSyncMaxBatchSize();
        if (params.containsKey("limit")) {
            try {
                limit = Integer.parseInt(params.get("limit").trim());
                if (limit <= 0) throw new NumberFormatException("non-positive");
            } catch (NumberFormatException e) {
                sendError(ex, 400, "invalid_limit");
                return;
            }
        }
        String worldId = params.get("worldId");

        try {
            CompatKnowledgeStore.ChangePage page = STORE.getChanges(collection, sinceSeq, limit, worldId);
            JsonObject out = baseJson();
            out.addProperty("collection", page.collection());
            out.addProperty("serverId", page.serverId());
            out.addProperty("worldId", page.worldId());
            out.addProperty("serverEpoch", page.serverEpoch());
            out.addProperty("sinceSeq", page.sinceSeq());
            out.addProperty("nextSeq", page.nextSeq());
            out.addProperty("latestSeq", page.latestSeq());
            out.addProperty("compactedBeforeSeq", page.compactedBeforeSeq());
            if (page.compactedBeforeAt() != null) {
                out.addProperty("compactedBeforeAt", page.compactedBeforeAt());
            } else {
                out.add("compactedBeforeAt", null);
            }
            out.addProperty("hasMore", page.hasMore());
            out.addProperty("tombstonesCompacted", page.tombstonesCompacted());
            JsonArray items = new JsonArray();
            for (JsonObject it : page.items()) items.add(it);
            out.add("items", items);
            JsonArray tombs = new JsonArray();
            for (JsonObject t : page.tombstones()) tombs.add(t);
            out.add("tombstones", tombs);
            sendRawJson(ex, 200, GSON.toJson(out));
        } catch (IllegalArgumentException e) {
            sendError(ex, 400, e.getMessage() != null ? e.getMessage() : "invalid_request");
        } catch (IllegalStateException e) {
            sendError(ex, 503, e.getMessage() != null ? e.getMessage() : "knowledge_store_not_ready");
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] knowledge changes failed: {}", t.toString());
            sendError(ex, 500, "knowledge_changes_failed");
        }
    }

    public static void handlePush(HttpExchange ex) throws IOException {
        if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
            methodNotAllowed(ex, "POST");
            return;
        }
        if (!checkAccess(ex, true)) return;
        if (!enabled()) {
            sendError(ex, 503, "knowledge_sync_disabled");
            return;
        }
        byte[] rawBytes = ex.getRequestBody().readNBytes(MAX_PUSH_BYTES + 1);
        if (rawBytes.length > MAX_PUSH_BYTES) {
            sendError(ex, 413, "payload_too_large");
            return;
        }
        JsonObject req;
        try {
            JsonElement parsed = JsonParser.parseString(new String(rawBytes, StandardCharsets.UTF_8));
            if (parsed == null || !parsed.isJsonObject()) {
                sendError(ex, 400, "invalid_json");
                return;
            }
            req = parsed.getAsJsonObject();
        } catch (Throwable t) {
            sendError(ex, 400, "invalid_json");
            return;
        }

        String collection = getString(req, "collection").toLowerCase();
        if (collection.isEmpty()) {
            sendError(ex, 400, "collection_required");
            return;
        }
        String clientId = getString(req, "clientId");
        String clientServerId = getString(req, "serverId");
        String clientWorldId = getString(req, "worldId");
        JsonArray items = req.has("items") && req.get("items").isJsonArray()
                ? req.getAsJsonArray("items") : new JsonArray();
        JsonArray tombstones = req.has("tombstones") && req.get("tombstones").isJsonArray()
                ? req.getAsJsonArray("tombstones") : new JsonArray();

        int maxBatch = CompatConfig.knowledgeSyncMaxBatchSize();
        if (items.size() + tombstones.size() > maxBatch * 2) {
            sendError(ex, 413, "batch_too_large");
            return;
        }

        try {
            CompatKnowledgeStore.PushSummary summary = STORE.push(
                    collection, clientId, clientServerId, clientWorldId, items, tombstones);
            JsonObject out = baseJson();
            out.addProperty("collection", summary.collection());
            out.addProperty("latestSeq", summary.latestSeq());
            out.addProperty("compactedBeforeSeq", summary.compactedBeforeSeq());
            if (summary.compactedBeforeAt() != null) {
                out.addProperty("compactedBeforeAt", summary.compactedBeforeAt());
            } else {
                out.add("compactedBeforeAt", null);
            }
            JsonObject counts = new JsonObject();
            counts.addProperty("accepted", summary.accepted());
            counts.addProperty("merged", summary.merged());
            counts.addProperty("skipped", summary.skipped());
            counts.addProperty("tombstoneApplied", summary.tombstoneApplied());
            counts.addProperty("tombstoneBlocked", summary.tombstoneBlocked());
            counts.addProperty("rejectedIncompatible", summary.rejectedIncompatible());
            counts.addProperty("rejectedWrongScope", summary.rejectedWrongScope());
            counts.addProperty("rejectedCompacted", summary.rejectedCompacted());
            counts.addProperty("rejectedInvalid", summary.rejectedInvalid());
            out.add("counts", counts);

            JsonArray resArr = new JsonArray();
            for (JsonObject r : summary.results()) resArr.add(r);
            out.add("results", resArr);

            JsonArray confArr = new JsonArray();
            for (JsonObject c : summary.conflicts()) confArr.add(c);
            out.add("conflicts", confArr);

            sendRawJson(ex, 200, GSON.toJson(out));
        } catch (IllegalArgumentException e) {
            sendError(ex, 400, e.getMessage() != null ? e.getMessage() : "invalid_request");
        } catch (IllegalStateException e) {
            sendError(ex, 503, e.getMessage() != null ? e.getMessage() : "knowledge_store_not_ready");
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] knowledge push failed: {}", t.toString());
            sendError(ex, 500, "knowledge_push_failed");
        }
    }

    private static boolean checkAccess(HttpExchange ex, boolean requireToken) throws IOException {
        if (!CompatConfig.knowledgeSyncAllowRemote()) {
            InetAddress addr = ex.getRemoteAddress() != null ? ex.getRemoteAddress().getAddress() : null;
            if (addr == null || !addr.isLoopbackAddress()) {
                sendError(ex, 403, "remote_forbidden");
                return false;
            }
        }
        if (requireToken) {
            String configured = CompatConfig.knowledgeSyncToken();
            if (configured != null && !configured.isBlank()) {
                String auth = ex.getRequestHeaders().getFirst("Authorization");
                String expected = "Bearer " + configured;
                if (auth == null || !constantTimeEquals(auth.trim(), expected)) {
                    sendError(ex, 401, "unauthorized");
                    return false;
                }
            }
        }
        return true;
    }

    private static boolean constantTimeEquals(String a, String b) {
        byte[] ba = a.getBytes(StandardCharsets.UTF_8);
        byte[] bb = b.getBytes(StandardCharsets.UTF_8);
        if (ba.length != bb.length) return false;
        int diff = 0;
        for (int i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
        return diff == 0;
    }

    private static Map<String, Object> base() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("schemaVersion", SCHEMA_VERSION);
        m.put("source", SOURCE);
        m.put("ok", true);
        return m;
    }

    private static JsonObject baseJson() {
        JsonObject o = new JsonObject();
        o.addProperty("schemaVersion", SCHEMA_VERSION);
        o.addProperty("source", SOURCE);
        o.addProperty("ok", true);
        return o;
    }

    private static void sendError(HttpExchange ex, int status, String error) throws IOException {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("schemaVersion", SCHEMA_VERSION);
        m.put("source", SOURCE);
        m.put("ok", false);
        m.put("error", error);
        sendJson(ex, status, m);
    }

    private static void methodNotAllowed(HttpExchange ex, String allow) throws IOException {
        ex.getResponseHeaders().set("Allow", allow);
        sendError(ex, 405, "method_not_allowed");
    }

    private static String getString(JsonObject obj, String key) {
        if (obj == null || !obj.has(key)) return "";
        JsonElement el = obj.get(key);
        return el != null && el.isJsonPrimitive() ? el.getAsString().trim() : "";
    }

    private static Map<String, String> parseQuery(String rawQuery) {
        Map<String, String> out = new LinkedHashMap<>();
        if (rawQuery == null || rawQuery.isEmpty()) return out;
        for (String pair : rawQuery.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String key = eq >= 0 ? pair.substring(0, eq) : pair;
            String value = eq >= 0 ? pair.substring(eq + 1) : "";
            out.put(URLDecoder.decode(key, StandardCharsets.UTF_8),
                    URLDecoder.decode(value, StandardCharsets.UTF_8));
        }
        return out;
    }

    private static void sendJson(HttpExchange ex, int status, Object data) throws IOException {
        sendRawJson(ex, status, GSON.toJson(data));
    }

    private static void sendRawJson(HttpExchange ex, int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }
}
