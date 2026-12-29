package dev.mcagent.compat;

import com.google.gson.*;
import com.sun.net.httpserver.HttpExchange;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * Single unified /lua endpoint (auto-discovered via MOTD bridge port).
 * No player or serverPort fields required from clients.
 */
final class LuaEndpoint {
    private final ServerLuaEngine engine;
    private final boolean allowRemote;

    LuaEndpoint(ServerLuaEngine engine, boolean allowRemote) {
        this.engine = engine;
        this.allowRemote = allowRemote;
    }

    void handle(HttpExchange ex) throws IOException {
        if (!allowRemote && !ex.getRemoteAddress().getAddress().isLoopbackAddress()) {
            send(ex, 403, Map.of("ok", false, "error", "forbidden (non-loopback disabled by luaAllowRemote)"));
            return;
        }
        if (!"POST".equalsIgnoreCase(ex.getRequestMethod()) || !ex.getRequestURI().getPath().equals("/lua")) {
            send(ex, 404, Map.of("ok", false, "error", "use POST /lua"));
            return;
        }
        byte[] body = ex.getRequestBody().readNBytes(262145);
        if (body.length > 262144) {
            send(ex, 413, Map.of("ok", false, "error", "request too large (max 256 KiB)"));
            return;
        }
        JsonObject input;
        try {
            input = JsonParser.parseString(new String(body, StandardCharsets.UTF_8)).getAsJsonObject();
        } catch (Exception e) {
            send(ex, 400, Map.of("ok", false, "error", "invalid JSON body"));
            return;
        }

        boolean admin = adminTokenOk(ex, input);
        Map<String, Object> result;
        try {
            result = engine.handle(input, admin);
        } catch (Exception | StackOverflowError e) {
            result = Map.of("ok", false, "error", "lua request failed: " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName()));
        }
        send(ex, 200, result);
    }

    private boolean adminTokenOk(HttpExchange ex, JsonObject input) {
        String configured = CompatConfig.luaAdminToken();
        if (configured == null || configured.isBlank()) return false;
        String token = ex.getRequestHeaders().getFirst("X-Admin-Token");
        String auth = ex.getRequestHeaders().getFirst("Authorization");
        if (auth != null && auth.startsWith("Bearer ")) token = auth.substring(7).trim();
        if (configured.equals(token)) return true;
        JsonElement t = input.get("token");
        return t != null && t.isJsonPrimitive() && configured.equals(t.getAsString());
    }

    private static void send(HttpExchange ex, int status, Object result) throws IOException {
        byte[] data = new GsonBuilder().serializeNulls().create().toJson(result).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.sendResponseHeaders(status, data.length);
        try (var stream = ex.getResponseBody()) { stream.write(data); }
    }
}
