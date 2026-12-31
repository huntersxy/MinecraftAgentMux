package dev.mcagent.compat;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.zip.GZIPOutputStream;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import net.minecraft.server.MinecraftServer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Read-only registry HTTP server with an opt-in loopback Lua endpoint
 * exposing the NeoForge server's modded registry snapshot to MinecraftAgentMux protocol bots.
 *
 * <p>Endpoints:
 * <ul>
 *   <li>{@code GET /health} — liveness + snapshot hash & counts</li>
 *   <li>{@code GET /registry/summary} — hash, mod namespaces, counts</li>
 *   <li>{@code GET /registry/snapshot} — full modded registry JSON (auto gzip when client accepts gzip)</li>
 *   <li>{@code GET /registry/lookup?stateId=<n>} or {@code ?itemId=<n>} — instant single-id lookup</li>
 *   <li>{@code GET /context/v1/capabilities} — player/world context capability declaration</li>
 *   <li>{@code GET /context/v1/players/{uuidOrName}/snapshot} — server-side player snapshot</li>
 *   <li>{@code GET /context/v1/events?since=<seq>&limit=<n>} — incremental context events</li>
 * </ul>
 */
public final class CompatRegistryHttpServer {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");

    private static volatile HttpServer serverInstance = null;
    private static LuaRuntime scripts;
    private static java.util.concurrent.ExecutorService executor;
    private static volatile int boundPort = -1;
    private static volatile byte[] gzippedSnapshot = null;

    private CompatRegistryHttpServer() {}

    public static int boundPort() {
        return boundPort;
    }

    public static boolean isRunning() {
        return serverInstance != null && boundPort > 0;
    }

    public static Map<String, Object> statusInfo() {
        CompatRegistryExporter.Snapshot snap = CompatRegistryExporter.current();
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("enabled", CompatConfig.registryHttpEnabled());
        m.put("running", isRunning());
        m.put("luaEnabled", scripts != null);
        String adminToken = CompatConfig.luaAdminToken();
        m.put("luaAdminTokenConfigured", adminToken != null && !adminToken.isBlank());
        m.put("port", boundPort > 0 ? boundPort : CompatConfig.registryHttpPort());
        if (snap != null) {
            m.put("hash", snap.hash());
            m.put("counts", snap.summary().get("counts"));
            m.put("snapshotBytes", snap.utf8Bytes().length);
            m.put("gzipBytes", gzippedSnapshot != null ? gzippedSnapshot.length : null);
        }
        return m;
    }

    public static synchronized void start(MinecraftServer mcServer) {
        stop();
        CompatRegistryExporter.Snapshot snap = CompatRegistryExporter.export(mcServer);
        gzippedSnapshot = gzip(snap.utf8Bytes());

        if (!CompatConfig.registryHttpEnabled()) {
            LOG.info("[minecraftagentmux-compat] registry HTTP bridge disabled by config (snapshot exported locally)");
            return;
        }

        int targetPort = CompatConfig.registryHttpPort();
        if (targetPort <= 0) {
            int mcPort = mcServer != null ? mcServer.getPort() : 25565;
            targetPort = (mcPort > 0 ? mcPort : 25565) + 30;
        }
        String bindHost = CompatConfig.registryHttpBind();

        HttpServer http = null;
        Throwable lastErr = null;
        for (int offset = 0; offset < 6; offset++) {
            int tryPort = targetPort + offset;
            if (tryPort > 65535) break;
            try {
                http = HttpServer.create(new InetSocketAddress(bindHost, tryPort), 16);
                break;
            } catch (Throwable t) {
                lastErr = t;
                http = null;
            }
        }
        if (http == null) {
            LOG.warn("[minecraftagentmux-compat] failed to bind registry HTTP bridge on {}:{}-{}: {}",
                    bindHost, targetPort, targetPort + 5, lastErr != null ? lastErr.toString() : "unknown");
            serverInstance = null;
            boundPort = -1;
            return;
        }
        try {
            http.createContext("/health", CompatRegistryHttpServer::handleHealth);
            http.createContext("/registry/summary", CompatRegistryHttpServer::handleSummary);
            http.createContext("/registry/snapshot", CompatRegistryHttpServer::handleSnapshot);
            http.createContext("/registry/lookup", CompatRegistryHttpServer::handleLookup);
            String player = CompatConfig.luaPlayer();
            try {
                LuaApi api = new LuaApi(mcServer, player != null ? player : "");
                if (player != null && !player.isBlank()) {
                    scripts = new LuaRuntime(api.docs, api);
                }
                ServerLuaEngine engine = ServerLuaEngine.shared(mcServer, scripts, api);
                http.createContext("/lua", new LuaEndpoint(engine, CompatConfig.luaAllowRemote())::handle);
            } catch (Exception e) {
                LOG.warn("Lua bridge unavailable", e);
            }
            http.createContext("/context/v1/capabilities", CompatContextService::handleCapabilities);
            http.createContext("/context/v1/players", CompatContextService::handleSnapshot);
            http.createContext("/context/v1/events", CompatContextService::handleEvents);
            http.createContext("/knowledge/v1/capabilities", CompatKnowledgeService::handleCapabilities);
            http.createContext("/knowledge/v1/status", CompatKnowledgeService::handleStatus);
            http.createContext("/knowledge/v1/changes", CompatKnowledgeService::handleChanges);
            http.createContext("/knowledge/v1/push", CompatKnowledgeService::handlePush);
            http.createContext("/assets/v1/status", CompatAssetsService::handleStatus);
            http.createContext("/assets/v1/texture", CompatAssetsService::handleTexture);
            http.createContext("/assets/v1/resolve", CompatAssetsService::handleResolve);
            CompatContextService.start(mcServer);
            CompatKnowledgeService.start(mcServer);
            CompatAssetsService.start(mcServer);
            executor = Executors.newFixedThreadPool(3, r -> {
                Thread t = new Thread(r, "mcagent-registry-http");
                t.setDaemon(true);
                return t;
            });
            http.setExecutor(executor);
            http.start();
            serverInstance = http;
            boundPort = http.getAddress().getPort();
            LOG.info("[minecraftagentmux-compat] registry HTTP bridge listening on http://{}:{} (snapshot={}B, gzip={}B, hash={})",
                    bindHost, boundPort, snap.utf8Bytes().length,
                    gzippedSnapshot != null ? gzippedSnapshot.length : 0, snap.hash());
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] failed to start registry HTTP bridge: {}", t.toString());
            try { http.stop(0); } catch (Throwable ignored) {}
            stop();
            serverInstance = null;
            boundPort = -1;
        }
    }

    public static synchronized void stop() {
        HttpServer http = serverInstance;
        serverInstance = null;
        boundPort = -1;
        CompatContextService.stop();
        CompatKnowledgeService.stop();
        CompatAssetsService.stop();
        ServerLuaEngine.shutdownShared();
        if (scripts != null) {
            try { scripts.close(); } catch (IOException e) { LOG.warn("Lua cleanup failed", e); }
            scripts = null;
        }
        if (executor != null) executor.shutdownNow();
        executor = null;
        if (http != null) {
            try {
                http.stop(0);
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
    }

    private static void handleHealth(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            sendJson(ex, 405, Map.of("ok", false, "error", "method_not_allowed"));
            return;
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        body.put("mod", McAgentCompatMod.MODID);
        body.put("version", McAgentCompatMod.VERSION);
        body.put("adapter", CompatConfig.adapterId());
        body.put("registry", statusInfo());
        body.put("context", CompatContextService.statusInfo());
        body.put("knowledge", CompatKnowledgeService.statusInfo());
        body.put("assets", CompatAssetsService.statusInfo());
        sendJson(ex, 200, body);
    }

    private static void handleSummary(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            sendJson(ex, 405, Map.of("ok", false, "error", "method_not_allowed"));
            return;
        }
        CompatRegistryExporter.Snapshot snap = CompatRegistryExporter.current();
        if (snap == null) {
            sendJson(ex, 503, Map.of("ok", false, "error", "snapshot_not_ready"));
            return;
        }
        Map<String, Object> out = new LinkedHashMap<>(snap.summary());
        out.put("port", boundPort);
        sendJson(ex, 200, out);
    }

    private static void handleSnapshot(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            sendJson(ex, 405, Map.of("ok", false, "error", "method_not_allowed"));
            return;
        }
        CompatRegistryExporter.Snapshot snap = CompatRegistryExporter.current();
        if (snap == null) {
            sendJson(ex, 503, Map.of("ok", false, "error", "snapshot_not_ready"));
            return;
        }
        String ae = ex.getRequestHeaders().getFirst("Accept-Encoding");
        boolean wantGzip = ae != null && ae.toLowerCase().contains("gzip") && gzippedSnapshot != null;
        byte[] bytes = wantGzip ? gzippedSnapshot : snap.utf8Bytes();
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "public, max-age=300");
        ex.getResponseHeaders().set("X-McAgent-Registry-Hash", snap.hash());
        if (wantGzip) {
            ex.getResponseHeaders().set("Content-Encoding", "gzip");
        }
        ex.sendResponseHeaders(200, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }

    private static void handleLookup(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            sendJson(ex, 405, Map.of("ok", false, "error", "method_not_allowed"));
            return;
        }
        CompatRegistryExporter.Snapshot snap = CompatRegistryExporter.current();
        if (snap == null) {
            sendJson(ex, 503, Map.of("ok", false, "error", "snapshot_not_ready"));
            return;
        }
        String q = ex.getRequestURI().getQuery();
        Map<String, String> params = parseQuery(q);
        if (params.containsKey("stateId")) {
            try {
                int sid = Integer.parseInt(params.get("stateId"));
                Map<String, Object> blk = snap.blockByStateId().get(sid);
                Map<String, Object> res = new LinkedHashMap<>();
                res.put("ok", blk != null);
                res.put("stateId", sid);
                res.put("block", blk);
                sendJson(ex, blk != null ? 200 : 404, res);
                return;
            } catch (NumberFormatException ignored) {
                sendJson(ex, 400, Map.of("ok", false, "error", "invalid_stateId"));
                return;
            }
        }
        if (params.containsKey("itemId")) {
            try {
                int iid = Integer.parseInt(params.get("itemId"));
                Map<String, Object> it = snap.itemById().get(iid);
                Map<String, Object> res = new LinkedHashMap<>();
                res.put("ok", it != null);
                res.put("itemId", iid);
                res.put("item", it);
                sendJson(ex, it != null ? 200 : 404, res);
                return;
            } catch (NumberFormatException ignored) {
                sendJson(ex, 400, Map.of("ok", false, "error", "invalid_itemId"));
                return;
            }
        }
        sendJson(ex, 400, Map.of("ok", false, "error", "provide stateId or itemId"));
    }

    private static Map<String, String> parseQuery(String q) {
        Map<String, String> out = new LinkedHashMap<>();
        if (q == null || q.isEmpty()) return out;
        for (String pair : q.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                out.put(pair.substring(0, eq), pair.substring(eq + 1));
            }
        }
        return out;
    }

    private static void sendJson(HttpExchange ex, int status, Object data) throws IOException {
        byte[] bytes = CompatJson.toJson(data).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }

    private static byte[] gzip(byte[] raw) {
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(Math.max(256, raw.length / 4));
            try (GZIPOutputStream gz = new GZIPOutputStream(baos)) {
                gz.write(raw);
            }
            return baos.toByteArray();
        } catch (Throwable t) {
            return null;
        }
    }
}
