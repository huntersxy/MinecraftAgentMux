package dev.mcagent.compat;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URLDecoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Stream;
import java.util.zip.GZIPOutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Property;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Serves real block/entity textures, blockstate JSONs, resolved 3D model
 * elements, and wire blockstate property lookups directly from the server's
 * loaded mod JARs, resource packs, and cached vanilla 1.21.1 assets.
 *
 * <p>Endpoints:
 * <ul>
 *   <li>{@code GET /assets/v1/status} — asset index status &amp; counts</li>
 *   <li>{@code GET /assets/v1/texture?id=<ns:path>} — raw PNG bytes</li>
 *   <li>{@code POST /assets/v1/resolve} — batch resolve stateIds, block models,
 *       and missing texture PNGs (auto-gzipped)</li>
 * </ul>
 */
public final class CompatAssetsService {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");
    private static final String MC_VERSION = "1.21.1";
    private static final String MOJANG_MANIFEST_URL =
            "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
    private static final String BMCL_MANIFEST_URL =
            "https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json";
    private static final int MAX_REQUEST_BYTES = 512 * 1024;
    private static final int MAX_RESOLVE_BLOCKS = 512;
    private static final int MAX_RESOLVE_STATES = 2048;
    private static final int MAX_RETURN_TEXTURES = 320;
    private static final int MAX_PARENT_DEPTH = 10;

    private record AssetEntry(Path archive, String entryName) {}

    private static volatile MinecraftServer activeServer = null;
    private static volatile boolean ready = false;
    private static volatile boolean vanillaReady = false;
    private static volatile boolean vanillaFetchRunning = false;
    private static volatile String vanillaFetchError = null;
    private static volatile String indexHash = "empty";
    private static volatile int indexedJarCount = 0;

    private static final ConcurrentHashMap<String, AssetEntry> TEXTURES = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, AssetEntry> MODELS = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, AssetEntry> BLOCKSTATES = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, String> JSON_CACHE = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, byte[]> PNG_CACHE = new ConcurrentHashMap<>();

    private CompatAssetsService() {}

    public static void start(MinecraftServer server) {
        activeServer = server;
        rebuildIndex(server);
        if (!vanillaReady && server != null && !vanillaFetchRunning) {
            startVanillaAssetFetch(server);
        }
    }

    public static void stop() {
        activeServer = null;
        ready = false;
        PNG_CACHE.clear();
        JSON_CACHE.clear();
    }

    public static Map<String, Object> statusInfo() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("ready", ready);
        m.put("vanillaReady", vanillaReady);
        m.put("vanillaFetchRunning", vanillaFetchRunning);
        if (vanillaFetchError != null) m.put("vanillaFetchError", vanillaFetchError);
        m.put("hash", indexHash);
        m.put("mcVersion", MC_VERSION);
        Map<String, Object> counts = new LinkedHashMap<>();
        counts.put("jars", indexedJarCount);
        counts.put("textures", TEXTURES.size());
        counts.put("models", MODELS.size());
        counts.put("blockstates", BLOCKSTATES.size());
        m.put("counts", counts);
        return m;
    }

    private static synchronized void rebuildIndex(MinecraftServer server) {
        long t0 = System.currentTimeMillis();
        TEXTURES.clear();
        MODELS.clear();
        BLOCKSTATES.clear();
        JSON_CACHE.clear();
        PNG_CACHE.clear();

        List<Path> archives = collectArchives(server);
        int count = 0;
        for (Path archive : archives) {
            if (indexArchive(archive)) count++;
        }
        indexedJarCount = count;
        vanillaReady = TEXTURES.containsKey("minecraft:block/stone")
                && TEXTURES.containsKey("minecraft:block/grass_block_top");
        indexHash = computeIndexHash(count, TEXTURES.size(), MODELS.size(), BLOCKSTATES.size(), vanillaReady);
        ready = true;
        LOG.info("[minecraftagentmux-compat] indexed {} asset archives in {}ms (textures={}, models={}, blockstates={}, vanillaReady={}, hash={})",
                count, System.currentTimeMillis() - t0, TEXTURES.size(), MODELS.size(), BLOCKSTATES.size(), vanillaReady, indexHash);
    }

    private static List<Path> collectArchives(MinecraftServer server) {
        LinkedHashSet<Path> out = new LinkedHashSet<>();

        // 1) Local cached vanilla asset pack (lowest priority so mods/resourcepacks can override).
        if (server != null) {
            Path cacheZip = server.getServerDirectory().resolve("cache").resolve("mcagent-vanilla-assets-" + MC_VERSION + ".zip");
            if (Files.isRegularFile(cacheZip)) {
                out.add(cacheZip.toAbsolutePath().normalize());
            }
            Path clientLibs = server.getServerDirectory().resolve("libraries").resolve("net").resolve("minecraft").resolve("client");
            addJarsRecursively(clientLibs, out, 3);
        }

        // 2) NeoForge loaded mod JARs.
        try {
            var modList = net.neoforged.fml.ModList.get();
            if (modList != null) {
                for (var mf : modList.getModFiles()) {
                    Path fp = mf.getFile().getFilePath();
                    if (fp != null && Files.isRegularFile(fp)) {
                        String low = fp.getFileName().toString().toLowerCase(Locale.ROOT);
                        if (low.endsWith(".jar") || low.endsWith(".zip")) {
                            out.add(fp.toAbsolutePath().normalize());
                        }
                    }
                }
            }
        } catch (Throwable ignored) {
            /* fallback to mods/ folder scan below */
        }

        // 3) Server mods/*.jar + resourcepacks/*.zip (higher priority overrides).
        if (server != null) {
            Path modsDir = server.getServerDirectory().resolve("mods");
            addTopArchives(modsDir, out);
            Path packsDir = server.getServerDirectory().resolve("resourcepacks");
            addTopArchives(packsDir, out);
        }

        return new ArrayList<>(out);
    }

    private static void addTopArchives(Path dir, Set<Path> out) {
        if (dir == null || !Files.isDirectory(dir)) return;
        try (Stream<Path> s = Files.list(dir)) {
            s.filter(Files::isRegularFile)
                    .filter(p -> {
                        String low = p.getFileName().toString().toLowerCase(Locale.ROOT);
                        return low.endsWith(".jar") || low.endsWith(".zip");
                    })
                    .sorted()
                    .forEach(p -> out.add(p.toAbsolutePath().normalize()));
        } catch (Throwable ignored) {
            /* ignore */
        }
    }

    private static void addJarsRecursively(Path dir, Set<Path> out, int maxDepth) {
        if (dir == null || !Files.isDirectory(dir)) return;
        try (Stream<Path> s = Files.walk(dir, maxDepth)) {
            s.filter(Files::isRegularFile)
                    .filter(p -> p.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".jar"))
                    .sorted()
                    .forEach(p -> out.add(p.toAbsolutePath().normalize()));
        } catch (Throwable ignored) {
            /* ignore */
        }
    }

    private static boolean indexArchive(Path archive) {
        try (ZipFile zip = new ZipFile(archive.toFile(), StandardCharsets.UTF_8)) {
            boolean foundAny = false;
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry ze = entries.nextElement();
                if (ze.isDirectory()) continue;
                String name = ze.getName();
                if (!name.startsWith("assets/")) continue;
                int nsEnd = name.indexOf('/', 7);
                if (nsEnd <= 7) continue;
                String ns = name.substring(7, nsEnd).toLowerCase(Locale.ROOT);
                String rest = name.substring(nsEnd + 1);
                if (rest.startsWith("textures/") && rest.endsWith(".png")) {
                    String path = rest.substring(9, rest.length() - 4).toLowerCase(Locale.ROOT);
                    if (path.startsWith("block/") || path.startsWith("blocks/")
                            || path.startsWith("entity/") || path.startsWith("colormap/")
                            || path.startsWith("models/")) {
                        TEXTURES.put(ns + ":" + path, new AssetEntry(archive, name));
                        foundAny = true;
                    }
                } else if (rest.startsWith("models/") && rest.endsWith(".json")) {
                    String path = rest.substring(7, rest.length() - 5).toLowerCase(Locale.ROOT);
                    if (path.startsWith("block/") || path.startsWith("item/")) {
                        MODELS.put(ns + ":" + path, new AssetEntry(archive, name));
                        foundAny = true;
                    }
                } else if (rest.startsWith("blockstates/") && rest.endsWith(".json")) {
                    String path = rest.substring(12, rest.length() - 5).toLowerCase(Locale.ROOT);
                    BLOCKSTATES.put(ns + ":" + path, new AssetEntry(archive, name));
                    foundAny = true;
                }
            }
            return foundAny;
        } catch (Throwable ignored) {
            return false;
        }
    }

    /**
     * Dedicated servers do not ship vanilla client textures. On first startup,
     * fetch Mojang's official 1.21.1 client jar once in a daemon thread and
     * extract only block/entity textures + block models + blockstates (~3 MB)
     * into {@code cache/mcagent-vanilla-assets-1.21.1.zip}.
     */
    private static void startVanillaAssetFetch(MinecraftServer server) {
        vanillaFetchRunning = true;
        vanillaFetchError = null;
        Thread t = new Thread(() -> {
            Path tempJar = null;
            try {
                Path cacheDir = server.getServerDirectory().resolve("cache");
                Files.createDirectories(cacheDir);
                Path outZip = cacheDir.resolve("mcagent-vanilla-assets-" + MC_VERSION + ".zip");
                if (Files.isRegularFile(outZip) && Files.size(outZip) > 100_000) {
                    rebuildIndex(server);
                    return;
                }

                HttpClient client = HttpClient.newBuilder()
                        .connectTimeout(Duration.ofSeconds(15))
                        .followRedirects(HttpClient.Redirect.NORMAL)
                        .build();

                String[] manifestUrls = { MOJANG_MANIFEST_URL, BMCL_MANIFEST_URL };
                String clientJarUrl = null;
                Throwable lastErr = null;
                for (String mUrl : manifestUrls) {
                    try {
                        HttpResponse<String> manifestResp = client.send(
                                HttpRequest.newBuilder(URI.create(mUrl))
                                        .timeout(Duration.ofSeconds(20))
                                        .GET()
                                        .build(),
                                HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                        if (manifestResp.statusCode() != 200) {
                            throw new IOException("Manifest HTTP " + manifestResp.statusCode());
                        }
                        JsonObject manifest = JsonParser.parseString(manifestResp.body()).getAsJsonObject();
                        String versionUrl = null;
                        for (JsonElement el : manifest.getAsJsonArray("versions")) {
                            JsonObject obj = el.getAsJsonObject();
                            if (MC_VERSION.equals(obj.get("id").getAsString())) {
                                versionUrl = obj.get("url").getAsString();
                                break;
                            }
                        }
                        if (versionUrl == null) {
                            throw new IOException("Minecraft version " + MC_VERSION + " not found in manifest");
                        }
                        if (mUrl.equals(BMCL_MANIFEST_URL)) {
                            versionUrl = versionUrl.replace("https://piston-meta.mojang.com", "https://bmclapi2.bangbang93.com")
                                    .replace("https://launchermeta.mojang.com", "https://bmclapi2.bangbang93.com");
                        }
                        HttpResponse<String> verResp = client.send(
                                HttpRequest.newBuilder(URI.create(versionUrl))
                                        .timeout(Duration.ofSeconds(20))
                                        .GET()
                                        .build(),
                                HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                        if (verResp.statusCode() != 200) {
                            throw new IOException("Version meta HTTP " + verResp.statusCode());
                        }
                        JsonObject verMeta = JsonParser.parseString(verResp.body()).getAsJsonObject();
                        String jarUrl = verMeta.getAsJsonObject("downloads")
                                .getAsJsonObject("client")
                                .get("url")
                                .getAsString();
                        if (mUrl.equals(BMCL_MANIFEST_URL)) {
                            jarUrl = jarUrl.replace("https://piston-data.mojang.com", "https://bmclapi2.bangbang93.com")
                                    .replace("https://launcher.mojang.com", "https://bmclapi2.bangbang93.com");
                        }
                        clientJarUrl = jarUrl;
                        break;
                    } catch (Throwable err) {
                        lastErr = err;
                    }
                }
                if (clientJarUrl == null) {
                    throw new IOException("All manifest mirrors failed: " + (lastErr != null ? lastErr.getMessage() : "unknown"));
                }

                tempJar = cacheDir.resolve("mcagent-vanilla-client-" + MC_VERSION + ".jar.tmp");
                HttpResponse<Path> jarResp = client.send(
                        HttpRequest.newBuilder(URI.create(clientJarUrl))
                                .timeout(Duration.ofSeconds(120))
                                .GET()
                                .build(),
                        HttpResponse.BodyHandlers.ofFile(tempJar));
                if (jarResp.statusCode() != 200) {
                    throw new IOException("Mojang client jar HTTP " + jarResp.statusCode());
                }

                Path tempOut = cacheDir.resolve("mcagent-vanilla-assets-" + MC_VERSION + ".zip.tmp");
                int copied = 0;
                try (ZipFile inZip = new ZipFile(tempJar.toFile(), StandardCharsets.UTF_8);
                     ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(tempOut))) {
                    Enumeration<? extends ZipEntry> entries = inZip.entries();
                    while (entries.hasMoreElements()) {
                        ZipEntry ze = entries.nextElement();
                        if (ze.isDirectory()) continue;
                        String n = ze.getName();
                        boolean keep = n.startsWith("assets/minecraft/textures/block/") && n.endsWith(".png")
                                || n.startsWith("assets/minecraft/textures/entity/") && n.endsWith(".png")
                                || n.startsWith("assets/minecraft/textures/colormap/") && n.endsWith(".png")
                                || n.startsWith("assets/minecraft/models/block/") && n.endsWith(".json")
                                || n.startsWith("assets/minecraft/blockstates/") && n.endsWith(".json");
                        if (!keep) continue;
                        zos.putNextEntry(new ZipEntry(n));
                        try (InputStream is = inZip.getInputStream(ze)) {
                            is.transferTo(zos);
                        }
                        zos.closeEntry();
                        copied++;
                    }
                }
                Files.move(tempOut, outZip, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
                LOG.info("[minecraftagentmux-compat] extracted {} vanilla {} asset files to {}",
                        copied, MC_VERSION, outZip.getFileName());
                if (activeServer != null) {
                    rebuildIndex(activeServer);
                }
            } catch (Throwable ex) {
                vanillaFetchError = ex.getClass().getSimpleName() + ": " + ex.getMessage();
                LOG.warn("[minecraftagentmux-compat] vanilla asset cache fetch failed (mod textures still available): {}", vanillaFetchError);
            } finally {
                vanillaFetchRunning = false;
                if (tempJar != null) {
                    try { Files.deleteIfExists(tempJar); } catch (Throwable ignored) {}
                }
            }
        }, "mcagent-vanilla-assets-fetch");
        t.setDaemon(true);
        t.start();
    }

    /* ------------------------------------------------------------------ */
    /* HTTP Handlers                                                       */
    /* ------------------------------------------------------------------ */

    public static void handleStatus(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            sendJson(ex, 405, Map.of("ok", false, "error", "method_not_allowed"), false);
            return;
        }
        sendJson(ex, 200, statusInfo(), false);
    }

    public static void handleTexture(HttpExchange ex) throws IOException {
        if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
            sendJson(ex, 405, Map.of("ok", false, "error", "method_not_allowed"), false);
            return;
        }
        Map<String, String> params = parseQuery(ex.getRequestURI().getRawQuery());
        String rawId = params.get("id");
        if (rawId == null || rawId.isBlank()) {
            sendJson(ex, 400, Map.of("ok", false, "error", "missing id"), false);
            return;
        }
        String key = normalizeTextureId(rawId);
        byte[] bytes = readPng(key);
        if (bytes == null) {
            sendJson(ex, 404, Map.of("ok", false, "error", "texture_not_found", "id", key), false);
            return;
        }
        ex.getResponseHeaders().set("Content-Type", "image/png");
        ex.getResponseHeaders().set("Cache-Control", "public, max-age=86400");
        ex.getResponseHeaders().set("X-McAgent-Assets-Hash", indexHash);
        ex.sendResponseHeaders(200, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }

    public static void handleResolve(HttpExchange ex) throws IOException {
        if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
            sendJson(ex, 405, Map.of("ok", false, "error", "method_not_allowed"), false);
            return;
        }
        byte[] bodyBytes = readLimited(ex.getRequestBody(), MAX_REQUEST_BYTES);
        JsonObject req;
        try {
            JsonElement parsed = JsonParser.parseString(new String(bodyBytes, StandardCharsets.UTF_8));
            if (!parsed.isJsonObject()) {
                sendJson(ex, 400, Map.of("ok", false, "error", "expected_json_object"), false);
                return;
            }
            req = parsed.getAsJsonObject();
        } catch (Throwable t) {
            sendJson(ex, 400, Map.of("ok", false, "error", "invalid_json"), false);
            return;
        }

        boolean includePng = !req.has("includePng") || req.get("includePng").getAsBoolean();
        Set<String> haveTextures = new HashSet<>();
        if (req.has("haveTextures") && req.get("haveTextures").isJsonArray()) {
            for (JsonElement el : req.getAsJsonArray("haveTextures")) {
                if (el.isJsonPrimitive()) haveTextures.add(normalizeTextureId(el.getAsString()));
            }
        }

        Map<String, Object> statesOut = new LinkedHashMap<>();
        Map<String, Object> modelsOut = new LinkedHashMap<>();
        LinkedHashSet<String> neededTextures = new LinkedHashSet<>();

        // 1) Resolve wire blockstate IDs -> block name + property map + model spec.
        if (req.has("stateIds") && req.get("stateIds").isJsonArray()) {
            int count = 0;
            for (JsonElement el : req.getAsJsonArray("stateIds")) {
                if (count >= MAX_RESOLVE_STATES) break;
                if (!el.isJsonPrimitive() || !el.getAsJsonPrimitive().isNumber()) continue;
                int sid = el.getAsInt();
                count++;
                BlockState state = Block.BLOCK_STATE_REGISTRY.byId(sid);
                if (state == null) continue;
                ResourceLocation blockKey = BuiltInRegistries.BLOCK.getKey(state.getBlock());
                if (blockKey == null) continue;
                String blockName = blockKey.toString();
                Map<String, String> props = extractStateProperties(state);
                String stateKey = formatBlockStateKey(blockName, props);

                Map<String, Object> sEntry = new LinkedHashMap<>();
                sEntry.put("block", blockName);
                if (!props.isEmpty()) sEntry.put("properties", props);
                sEntry.put("stateKey", stateKey);
                statesOut.put(String.valueOf(sid), sEntry);

                if (!modelsOut.containsKey(stateKey)) {
                    Map<String, Object> resolved = resolveBlockModel(blockName, props, neededTextures);
                    if (resolved != null) modelsOut.put(stateKey, resolved);
                }
            }
        }

        // 2) Resolve explicit block names or blockstate keys ("ns:name" or "ns:name[k=v,...]").
        if (req.has("blocks") && req.get("blocks").isJsonArray()) {
            int count = 0;
            for (JsonElement el : req.getAsJsonArray("blocks")) {
                if (count >= MAX_RESOLVE_BLOCKS) break;
                if (!el.isJsonPrimitive()) continue;
                String raw = el.getAsString().trim();
                if (raw.isEmpty()) continue;
                count++;
                ParsedBlockSpec spec = parseBlockSpec(raw);
                String key = formatBlockStateKey(spec.blockName(), spec.properties());
                if (!modelsOut.containsKey(key)) {
                    Map<String, Object> resolved = resolveBlockModel(spec.blockName(), spec.properties(), neededTextures);
                    if (resolved != null) modelsOut.put(key, resolved);
                }
            }
        }

        // 3) Resolve explicit texture IDs (e.g. Create partial models or entity textures).
        if (req.has("textures") && req.get("textures").isJsonArray()) {
            for (JsonElement el : req.getAsJsonArray("textures")) {
                if (!el.isJsonPrimitive()) continue;
                String tid = normalizeTextureId(el.getAsString());
                if (!tid.isEmpty()) neededTextures.add(tid);
            }
        }

        // 4) Resolve entity types -> best texture ID.
        Map<String, Object> entityTexturesOut = new LinkedHashMap<>();
        if (req.has("entities") && req.get("entities").isJsonArray()) {
            for (JsonElement el : req.getAsJsonArray("entities")) {
                if (!el.isJsonPrimitive()) continue;
                String raw = el.getAsString().trim();
                if (raw.isEmpty()) continue;
                String texId = findEntityTexture(raw);
                if (texId != null) {
                    entityTexturesOut.put(raw, texId);
                    neededTextures.add(texId);
                }
            }
        }

        // 5) Pack PNGs for textures the client doesn't already have cached.
        Map<String, String> texturesOut = new LinkedHashMap<>();
        if (includePng) {
            int emitted = 0;
            for (String tid : neededTextures) {
                if (emitted >= MAX_RETURN_TEXTURES) break;
                if (haveTextures.contains(tid)) continue;
                byte[] png = readPng(tid);
                if (png == null) continue;
                texturesOut.put(tid, Base64.getEncoder().encodeToString(png));
                emitted++;
            }
        }

        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("ok", true);
        resp.put("hash", indexHash);
        resp.put("vanillaReady", vanillaReady);
        resp.put("states", statesOut);
        resp.put("models", modelsOut);
        resp.put("entityTextures", entityTexturesOut);
        resp.put("textures", texturesOut);
        resp.put("missingTextures", neededTextures.stream().filter(t -> !TEXTURES.containsKey(t)).limit(64).toList());

        String ae = ex.getRequestHeaders().getFirst("Accept-Encoding");
        boolean wantGzip = ae != null && ae.toLowerCase(Locale.ROOT).contains("gzip");
        sendJson(ex, 200, resp, wantGzip);
    }

    /* ------------------------------------------------------------------ */
    /* Blockstate & Model Resolution                                       */
    /* ------------------------------------------------------------------ */

    private record ParsedBlockSpec(String blockName, Map<String, String> properties) {}

    private static ParsedBlockSpec parseBlockSpec(String raw) {
        String s = raw.trim().toLowerCase(Locale.ROOT);
        int lb = s.indexOf('[');
        String namePart = lb >= 0 ? s.substring(0, lb) : s;
        if (!namePart.contains(":")) namePart = "minecraft:" + namePart;
        Map<String, String> props = new TreeMap<>();
        if (lb >= 0) {
            int rb = s.indexOf(']', lb + 1);
            String inner = rb > lb ? s.substring(lb + 1, rb) : s.substring(lb + 1);
            for (String part : inner.split(",")) {
                int eq = part.indexOf('=');
                if (eq > 0) {
                    props.put(part.substring(0, eq).trim(), part.substring(eq + 1).trim());
                }
            }
        }
        return new ParsedBlockSpec(namePart, props);
    }

    private static String formatBlockStateKey(String blockName, Map<String, String> props) {
        if (props == null || props.isEmpty()) return blockName;
        TreeMap<String, String> sorted = new TreeMap<>(props);
        StringBuilder sb = new StringBuilder(blockName).append('[');
        boolean first = true;
        for (Map.Entry<String, String> e : sorted.entrySet()) {
            if (!first) sb.append(',');
            first = false;
            sb.append(e.getKey()).append('=').append(e.getValue());
        }
        sb.append(']');
        return sb.toString();
    }

    @SuppressWarnings({"rawtypes", "unchecked"})
    private static Map<String, String> extractStateProperties(BlockState state) {
        Map<String, String> out = new TreeMap<>();
        for (Property prop : state.getProperties()) {
            try {
                Comparable val = state.getValue(prop);
                out.put(prop.getName(), prop.getName(val));
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
        return out;
    }

    private record AppliedModel(String modelId, int rotX, int rotY, boolean uvlock) {}

    private static Map<String, Object> resolveBlockModel(
            String blockName,
            Map<String, String> props,
            Set<String> neededTextures) {
        String normalizedBlock = blockName.contains(":") ? blockName.toLowerCase(Locale.ROOT) : "minecraft:" + blockName.toLowerCase(Locale.ROOT);
        int colon = normalizedBlock.indexOf(':');
        String ns = normalizedBlock.substring(0, colon);
        String path = normalizedBlock.substring(colon + 1);

        List<AppliedModel> applied = resolveBlockstateModels(normalizedBlock, props);
        if (applied.isEmpty()) {
            String directModel = ns + ":block/" + path;
            if (MODELS.containsKey(directModel)) {
                applied = List.of(new AppliedModel(directModel, 0, 0, false));
            }
        }

        List<Map<String, Object>> parts = new ArrayList<>();
        Map<String, String> summaryFaces = new LinkedHashMap<>();
        boolean anyFullCube = false;

        for (AppliedModel am : applied) {
            ResolvedModelData data = resolveModelChain(am.modelId());
            if (data == null) continue;

            // Collect face summary from textures or elements.
            collectFaceSummary(data, summaryFaces);

            List<Map<String, Object>> partElements = new ArrayList<>();
            if (data.elements != null && !data.elements.isEmpty()) {
                for (JsonObject el : data.elements) {
                    Map<String, Object> normEl = convertElement(el, data.textures, neededTextures);
                    if (normEl != null) partElements.add(normEl);
                }
                if (partElements.size() == 1 && isUnitCube(partElements.get(0))) {
                    anyFullCube = true;
                }
            } else if (!summaryFaces.isEmpty()) {
                anyFullCube = true;
            }

            if (!partElements.isEmpty()) {
                Map<String, Object> part = new LinkedHashMap<>();
                part.put("rotX", am.rotX());
                part.put("rotY", am.rotY());
                part.put("uvlock", am.uvlock());
                part.put("elements", partElements);
                parts.add(part);
            }
        }

        // Also register summary face textures and fallback direct texture lookup.
        if (summaryFaces.isEmpty()) {
            String directTex = findDirectBlockTexture(ns, path);
            if (directTex != null) {
                for (String face : new String[]{"up", "down", "north", "south", "east", "west"}) {
                    summaryFaces.put(face, directTex);
                }
            }
        }
        for (String texId : summaryFaces.values()) {
            if (texId != null && !texId.isEmpty()) neededTextures.add(texId);
        }

        if (parts.isEmpty() && summaryFaces.isEmpty()) {
            return null;
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("block", normalizedBlock);
        if (!props.isEmpty()) out.put("properties", props);
        if (!summaryFaces.isEmpty()) out.put("faces", summaryFaces);
        if (!parts.isEmpty()) out.put("parts", parts);
        out.put("isFullCube", anyFullCube && parts.size() <= 1);
        return out;
    }

    private static List<AppliedModel> resolveBlockstateModels(String blockId, Map<String, String> props) {
        String jsonText = readAssetJson(BLOCKSTATES.get(blockId), "bs:" + blockId);
        if (jsonText == null) return Collections.emptyList();
        try {
            JsonObject root = JsonParser.parseString(jsonText).getAsJsonObject();
            List<AppliedModel> out = new ArrayList<>();
            if (root.has("variants") && root.get("variants").isJsonObject()) {
                JsonObject variants = root.getAsJsonObject("variants");
                JsonElement matched = null;
                int bestScore = -1;
                for (Map.Entry<String, JsonElement> kv : variants.entrySet()) {
                    int score = matchVariantKey(kv.getKey(), props);
                    if (score > bestScore) {
                        bestScore = score;
                        matched = kv.getValue();
                    }
                }
                if (matched == null && variants.has("")) matched = variants.get("");
                if (matched == null && !variants.entrySet().isEmpty()) {
                    matched = variants.entrySet().iterator().next().getValue();
                }
                if (matched != null) addAppliedModels(matched, out);
            } else if (root.has("multipart") && root.get("multipart").isJsonArray()) {
                for (JsonElement item : root.getAsJsonArray("multipart")) {
                    if (!item.isJsonObject()) continue;
                    JsonObject obj = item.getAsJsonObject();
                    boolean ok = !obj.has("when") || matchMultipartWhen(obj.get("when"), props);
                    if (ok && obj.has("apply")) {
                        addAppliedModels(obj.get("apply"), out);
                    }
                }
            }
            return out;
        } catch (Throwable ignored) {
            return Collections.emptyList();
        }
    }

    private static int matchVariantKey(String key, Map<String, String> props) {
        if (key == null || key.isBlank()) return 0;
        String[] parts = key.split(",");
        int matched = 0;
        for (String p : parts) {
            int eq = p.indexOf('=');
            if (eq <= 0) continue;
            String k = p.substring(0, eq).trim();
            String v = p.substring(eq + 1).trim();
            String actual = props.get(k);
            if (actual == null) {
                // If caller didn't supply properties, tolerate partial match with low score.
                if (props.isEmpty()) continue;
                return -1;
            }
            if (!actual.equals(v)) return -1;
            matched++;
        }
        return matched + 1;
    }

    private static boolean matchMultipartWhen(JsonElement whenEl, Map<String, String> props) {
        if (whenEl == null || !whenEl.isJsonObject()) return true;
        JsonObject when = whenEl.getAsJsonObject();
        if (when.has("OR") && when.get("OR").isJsonArray()) {
            for (JsonElement branch : when.getAsJsonArray("OR")) {
                if (matchMultipartWhen(branch, props)) return true;
            }
            return false;
        }
        if (when.has("AND") && when.get("AND").isJsonArray()) {
            for (JsonElement branch : when.getAsJsonArray("AND")) {
                if (!matchMultipartWhen(branch, props)) return false;
            }
            return true;
        }
        for (Map.Entry<String, JsonElement> kv : when.entrySet()) {
            if (!kv.getValue().isJsonPrimitive()) continue;
            String expected = kv.getValue().getAsString();
            String actual = props.get(kv.getKey());
            if (actual == null) return false;
            boolean anyMatch = false;
            for (String opt : expected.split("\\|")) {
                if (actual.equals(opt.trim())) {
                    anyMatch = true;
                    break;
                }
            }
            if (!anyMatch) return false;
        }
        return true;
    }

    private static void addAppliedModels(JsonElement el, List<AppliedModel> out) {
        if (el == null) return;
        JsonObject obj = null;
        if (el.isJsonObject()) {
            obj = el.getAsJsonObject();
        } else if (el.isJsonArray() && !el.getAsJsonArray().isEmpty()) {
            JsonElement first = el.getAsJsonArray().get(0);
            if (first.isJsonObject()) obj = first.getAsJsonObject();
        }
        if (obj == null || !obj.has("model")) return;
        String modelId = normalizeModelId(obj.get("model").getAsString());
        int rotX = obj.has("x") ? obj.get("x").getAsInt() : 0;
        int rotY = obj.has("y") ? obj.get("y").getAsInt() : 0;
        boolean uvlock = obj.has("uvlock") && obj.get("uvlock").getAsBoolean();
        out.add(new AppliedModel(modelId, rotX, rotY, uvlock));
    }

    private static final class ResolvedModelData {
        final Map<String, String> textures = new LinkedHashMap<>();
        List<JsonObject> elements = null;
    }

    private static ResolvedModelData resolveModelChain(String startModelId) {
        List<JsonObject> chain = new ArrayList<>();
        String current = normalizeModelId(startModelId);
        Set<String> visited = new HashSet<>();
        for (int depth = 0; depth < MAX_PARENT_DEPTH && current != null; depth++) {
            if (!visited.add(current)) break;
            String text = readAssetJson(MODELS.get(current), "m:" + current);
            if (text == null) break;
            try {
                JsonObject obj = JsonParser.parseString(text).getAsJsonObject();
                chain.add(obj);
                if (obj.has("parent") && obj.get("parent").isJsonPrimitive()) {
                    current = normalizeModelId(obj.get("parent").getAsString());
                } else {
                    current = null;
                }
            } catch (Throwable ignored) {
                break;
            }
        }
        if (chain.isEmpty()) return null;

        ResolvedModelData merged = new ResolvedModelData();
        // Walk from root parent down to leaf so child overrides parent.
        for (int i = chain.size() - 1; i >= 0; i--) {
            JsonObject obj = chain.get(i);
            if (obj.has("textures") && obj.get("textures").isJsonObject()) {
                for (Map.Entry<String, JsonElement> kv : obj.getAsJsonObject("textures").entrySet()) {
                    if (kv.getValue().isJsonPrimitive()) {
                        merged.textures.put(kv.getKey(), kv.getValue().getAsString());
                    }
                }
            }
            if (obj.has("elements") && obj.get("elements").isJsonArray()) {
                List<JsonObject> els = new ArrayList<>();
                for (JsonElement e : obj.getAsJsonArray("elements")) {
                    if (e.isJsonObject()) els.add(e.getAsJsonObject());
                }
                if (!els.isEmpty()) merged.elements = els;
            }
        }
        return merged;
    }

    private static String resolveTextureVar(String rawRef, Map<String, String> textures) {
        if (rawRef == null || rawRef.isBlank()) return null;
        String cur = rawRef.trim();
        for (int hop = 0; hop < 8; hop++) {
            if (!cur.startsWith("#")) {
                return normalizeTextureId(cur);
            }
            String varName = cur.substring(1);
            String next = textures.get(varName);
            if (next == null || next.isBlank()) return null;
            cur = next.trim();
        }
        return null;
    }

    private static void collectFaceSummary(ResolvedModelData data, Map<String, String> out) {
        Map<String, String> t = data.textures;
        String all = resolveTextureVar("#all", t);
        String top = firstNonNull(
                resolveTextureVar("#up", t),
                resolveTextureVar("#top", t),
                resolveTextureVar("#end", t),
                all,
                resolveTextureVar("#particle", t));
        String bottom = firstNonNull(
                resolveTextureVar("#down", t),
                resolveTextureVar("#bottom", t),
                resolveTextureVar("#end", t),
                top);
        String side = firstNonNull(
                resolveTextureVar("#side", t),
                resolveTextureVar("#wall", t),
                resolveTextureVar("#cross", t),
                resolveTextureVar("#crop", t),
                resolveTextureVar("#torch", t),
                resolveTextureVar("#texture", t),
                all,
                top);
        String north = firstNonNull(resolveTextureVar("#north", t), resolveTextureVar("#front", t), side);
        String south = firstNonNull(resolveTextureVar("#south", t), resolveTextureVar("#back", t), side);
        String east = firstNonNull(resolveTextureVar("#east", t), side);
        String west = firstNonNull(resolveTextureVar("#west", t), side);
        if (top != null) out.putIfAbsent("up", top);
        if (bottom != null) out.putIfAbsent("down", bottom);
        if (north != null) out.putIfAbsent("north", north);
        if (south != null) out.putIfAbsent("south", south);
        if (east != null) out.putIfAbsent("east", east);
        if (west != null) out.putIfAbsent("west", west);
    }

    private static Map<String, Object> convertElement(
            JsonObject el,
            Map<String, String> textures,
            Set<String> neededTextures) {
        double[] from = readVec3(el.get("from"));
        double[] to = readVec3(el.get("to"));
        if (from == null || to == null) return null;

        Map<String, Object> facesOut = new LinkedHashMap<>();
        if (el.has("faces") && el.get("faces").isJsonObject()) {
            for (Map.Entry<String, JsonElement> kv : el.getAsJsonObject("faces").entrySet()) {
                if (!kv.getValue().isJsonObject()) continue;
                JsonObject f = kv.getValue().getAsJsonObject();
                String rawTex = f.has("texture") && f.get("texture").isJsonPrimitive()
                        ? f.get("texture").getAsString()
                        : null;
                String texId = resolveTextureVar(rawTex, textures);
                if (texId == null) continue;
                neededTextures.add(texId);
                Map<String, Object> faceMap = new LinkedHashMap<>();
                faceMap.put("texture", texId);
                if (f.has("uv") && f.get("uv").isJsonArray()) {
                    double[] uv = readVec4(f.get("uv"));
                    if (uv != null) faceMap.put("uv", uv);
                }
                if (f.has("rotation") && f.get("rotation").isJsonPrimitive()) {
                    faceMap.put("rotation", f.get("rotation").getAsInt());
                }
                if (f.has("tintindex") && f.get("tintindex").isJsonPrimitive()) {
                    faceMap.put("tintindex", f.get("tintindex").getAsInt());
                }
                facesOut.put(kv.getKey().toLowerCase(Locale.ROOT), faceMap);
            }
        }
        if (facesOut.isEmpty()) return null;

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("from", from);
        out.put("to", to);
        if (el.has("rotation") && el.get("rotation").isJsonObject()) {
            JsonObject rot = el.getAsJsonObject("rotation");
            double[] origin = readVec3(rot.get("origin"));
            String axis = rot.has("axis") ? rot.get("axis").getAsString() : "y";
            double angle = rot.has("angle") ? rot.get("angle").getAsDouble() : 0.0;
            if (origin != null && Math.abs(angle) > 1e-4) {
                Map<String, Object> rMap = new LinkedHashMap<>();
                rMap.put("origin", origin);
                rMap.put("axis", axis);
                rMap.put("angle", angle);
                out.put("rotation", rMap);
            }
        }
        out.put("faces", facesOut);
        return out;
    }

    private static boolean isUnitCube(Map<String, Object> el) {
        if (el.containsKey("rotation")) return false;
        double[] from = (double[]) el.get("from");
        double[] to = (double[]) el.get("to");
        if (from == null || to == null) return false;
        return Math.abs(from[0]) < 1e-3 && Math.abs(from[1]) < 1e-3 && Math.abs(from[2]) < 1e-3
                && Math.abs(to[0] - 16) < 1e-3 && Math.abs(to[1] - 16) < 1e-3 && Math.abs(to[2] - 16) < 1e-3;
    }

    private static String findDirectBlockTexture(String ns, String path) {
        String[] candidates = {
                ns + ":block/" + path,
                ns + ":block/" + path + "_top",
                ns + ":block/" + path + "_side",
                ns + ":block/" + path + "_front",
                "minecraft:block/" + path,
        };
        for (String c : candidates) {
            if (TEXTURES.containsKey(c)) return c;
        }
        return null;
    }

    private static String findEntityTexture(String rawType) {
        String s = rawType.trim().toLowerCase(Locale.ROOT);
        String ns = "minecraft";
        String path = s;
        int colon = s.indexOf(':');
        if (colon > 0) {
            ns = s.substring(0, colon);
            path = s.substring(colon + 1);
        }
        String[] candidates = {
                ns + ":entity/" + path + "/" + path,
                ns + ":entity/" + path,
                ns + ":entity/" + path + "_0",
                "minecraft:entity/" + path + "/" + path,
                "minecraft:entity/" + path,
        };
        for (String c : candidates) {
            if (TEXTURES.containsKey(c)) return c;
        }
        String needle = ":entity/" + path;
        for (String key : TEXTURES.keySet()) {
            if (key.contains(needle)) return key;
        }
        return null;
    }

    /* ------------------------------------------------------------------ */
    /* Asset Reading & Helpers                                             */
    /* ------------------------------------------------------------------ */

    private static String readAssetJson(AssetEntry entry, String cacheKey) {
        if (entry == null) return null;
        String cached = JSON_CACHE.get(cacheKey);
        if (cached != null) return cached;
        byte[] bytes = readEntryBytes(entry);
        if (bytes == null) return null;
        String text = new String(bytes, StandardCharsets.UTF_8);
        if (JSON_CACHE.size() < 4096) JSON_CACHE.put(cacheKey, text);
        return text;
    }

    private static byte[] readPng(String textureId) {
        byte[] cached = PNG_CACHE.get(textureId);
        if (cached != null) return cached;
        AssetEntry entry = TEXTURES.get(textureId);
        if (entry == null) return null;
        byte[] bytes = readEntryBytes(entry);
        if (bytes == null) return null;
        if (PNG_CACHE.size() < 2048 && bytes.length <= 256 * 1024) {
            PNG_CACHE.put(textureId, bytes);
        }
        return bytes;
    }

    private static byte[] readEntryBytes(AssetEntry entry) {
        try (ZipFile zip = new ZipFile(entry.archive().toFile(), StandardCharsets.UTF_8)) {
            ZipEntry ze = zip.getEntry(entry.entryName());
            if (ze == null) return null;
            try (InputStream is = zip.getInputStream(ze)) {
                return is.readAllBytes();
            }
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String normalizeTextureId(String raw) {
        String s = raw.trim().toLowerCase(Locale.ROOT);
        if (s.endsWith(".png")) s = s.substring(0, s.length() - 4);
        if (s.startsWith("textures/")) s = s.substring(9);
        if (!s.contains(":")) s = "minecraft:" + s;
        return s;
    }

    private static String normalizeModelId(String raw) {
        String s = raw.trim().toLowerCase(Locale.ROOT);
        if (s.endsWith(".json")) s = s.substring(0, s.length() - 5);
        if (!s.contains(":")) s = "minecraft:" + s;
        return s;
    }

    private static double[] readVec3(JsonElement el) {
        if (el == null || !el.isJsonArray()) return null;
        JsonArray arr = el.getAsJsonArray();
        if (arr.size() < 3) return null;
        return new double[]{arr.get(0).getAsDouble(), arr.get(1).getAsDouble(), arr.get(2).getAsDouble()};
    }

    private static double[] readVec4(JsonElement el) {
        if (el == null || !el.isJsonArray()) return null;
        JsonArray arr = el.getAsJsonArray();
        if (arr.size() < 4) return null;
        return new double[]{
                arr.get(0).getAsDouble(),
                arr.get(1).getAsDouble(),
                arr.get(2).getAsDouble(),
                arr.get(3).getAsDouble(),
        };
    }

    private static String firstNonNull(String... values) {
        for (String v : values) {
            if (v != null && !v.isBlank()) return v;
        }
        return null;
    }

    private static byte[] readLimited(InputStream is, int limit) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int total = 0;
        int n;
        while ((n = is.read(buf)) >= 0) {
            total += n;
            if (total > limit) throw new IOException("request body too large");
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }

    private static Map<String, String> parseQuery(String rawQuery) {
        Map<String, String> out = new LinkedHashMap<>();
        if (rawQuery == null || rawQuery.isEmpty()) return out;
        for (String pair : rawQuery.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                String k = URLDecoder.decode(pair.substring(0, eq), StandardCharsets.UTF_8);
                String v = URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
                out.put(k, v);
            }
        }
        return out;
    }

    private static void sendJson(HttpExchange ex, int status, Object data, boolean gzip) throws IOException {
        byte[] raw = CompatJson.toJson(data).getBytes(StandardCharsets.UTF_8);
        byte[] bytes = raw;
        boolean encodedGzip = false;
        if (gzip && raw.length > 512) {
            try {
                ByteArrayOutputStream baos = new ByteArrayOutputStream(raw.length / 3);
                try (GZIPOutputStream gz = new GZIPOutputStream(baos)) {
                    gz.write(raw);
                }
                bytes = baos.toByteArray();
                encodedGzip = true;
            } catch (Throwable ignored) {
                bytes = raw;
            }
        }
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.getResponseHeaders().set("X-McAgent-Assets-Hash", indexHash);
        if (encodedGzip) ex.getResponseHeaders().set("Content-Encoding", "gzip");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }

    private static String computeIndexHash(int jars, int textures, int models, int blockstates, boolean vanilla) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            String seed = jars + ":" + textures + ":" + models + ":" + blockstates + ":" + vanilla + ":" + McAgentCompatMod.VERSION;
            return HexFormat.of().formatHex(md.digest(seed.getBytes(StandardCharsets.UTF_8))).substring(0, 16);
        } catch (Throwable ignored) {
            return Integer.toHexString(textures ^ (models << 4));
        }
    }
}
