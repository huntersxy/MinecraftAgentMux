package dev.mcagent.compat;

import com.google.gson.*;
import com.sun.net.httpserver.HttpExchange;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Map;

/** Authenticated Lua endpoint, separate from the public registry handlers. */
final class LuaEndpoint {
    private final LuaRuntime runtime;
    private final byte[] authorization;
    private final String player;
    private final int port;
    private final boolean allowRemote;

    LuaEndpoint(LuaRuntime runtime, String token, String player, int port, boolean allowRemote) {
        this.runtime = runtime;
        this.authorization = ("Bearer " + token).getBytes(StandardCharsets.UTF_8);
        this.player = player;
        this.port = port;
        this.allowRemote = allowRemote;
    }

    void handle(HttpExchange ex) throws IOException {
        String auth = ex.getRequestHeaders().getFirst("Authorization");
        if ((!allowRemote && !ex.getRemoteAddress().getAddress().isLoopbackAddress())
                || !ex.getRequestMethod().equals("POST") || !ex.getRequestURI().getPath().equals("/lua")
                || auth == null || !MessageDigest.isEqual(authorization, auth.getBytes(StandardCharsets.UTF_8))) {
            send(ex, 403, Map.of("ok", false, "error", "forbidden"));
            return;
        }
        byte[] body = ex.getRequestBody().readNBytes(131073);
        if (body.length > 131072) {
            send(ex, 413, Map.of("ok", false, "error", "request too large"));
            return;
        }
        Map<String, Object> result;
        try {
            JsonObject input = JsonParser.parseString(new String(body, StandardCharsets.UTF_8)).getAsJsonObject();
            if (!player.equals(LuaRuntime.field(input,"player")) || !String.valueOf(port).equals(LuaRuntime.field(input,"serverPort"))) {
                send(ex, 403, Map.of("ok", false, "error", "player or server port mismatch"));
                return;
            }
            result = runtime.handle(input);
        } catch (IllegalArgumentException e) {
            result = Map.of("ok", false, "error", String.valueOf(e.getMessage()));
        } catch (Exception | StackOverflowError e) {
            result = Map.of("ok", false, "error", "invalid request or worker unavailable");
        }
        send(ex, 200, result);
    }

    private static void send(HttpExchange ex, int status, Object result) throws IOException {
        byte[] data = new GsonBuilder().serializeNulls().create().toJson(result).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.sendResponseHeaders(status, data.length);
        try (var stream = ex.getResponseBody()) { stream.write(data); }
    }
}
