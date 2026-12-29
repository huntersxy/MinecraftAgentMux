package dev.mcagent.compat;

import com.google.gson.*;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import org.luaj.vm2.*;
import org.luaj.vm2.lib.DebugLib;
import org.luaj.vm2.lib.VarArgFunction;
import org.luaj.vm2.lib.jse.CoerceJavaToLua;
import org.luaj.vm2.lib.jse.JsePlatform;
import org.luaj.vm2.lib.jse.LuajavaLib;

/**
 * Unified Lua engine behind the single /lua endpoint:
 * - Server-side scripts in luaScriptDir/*.lua run unrestricted (full Java interop, in-JVM,
 *   hot-reloaded on mtime change) and any client can call them by name to get data.
 * - Client-supplied inline code (and action=load) runs in the whitelist-only sandbox
 *   (separate LuaJ worker process + LuaApi bridge, no Java/file/network access).
 * - Callers authenticated with luaAdminToken may also manage server script files and run
 *   privileged inline code through this same /lua endpoint.
 */
final class ServerLuaEngine {
    private static ServerLuaEngine instance;

    private static final Gson JSON = new GsonBuilder().serializeNulls().create();
    private final MinecraftServer server;
    private final LuaRuntime sandbox;
    private final LuaApi whitelistApi;
    private final Map<String, Entry> scripts = new ConcurrentHashMap<>();
    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "mcagent-server-lua");
        t.setDaemon(true);
        return t;
    });

    private record Entry(String code, long mtime) {}

    static synchronized ServerLuaEngine shared(MinecraftServer server, LuaRuntime sandbox, LuaApi whitelistApi) {
        if (instance == null || instance.server != server || instance.sandbox != sandbox) {
            instance = new ServerLuaEngine(server, sandbox, whitelistApi);
        }
        return instance;
    }

    static synchronized ServerLuaEngine forConsole(MinecraftServer server) {
        if (instance != null) return instance;
        LuaApi api = new LuaApi(server, CompatConfig.luaPlayer());
        return new ServerLuaEngine(server, null, api);
    }

    static synchronized void shutdownShared() {
        if (instance != null) {
            instance.executor.shutdownNow();
            instance = null;
        }
    }

    private ServerLuaEngine(MinecraftServer server, LuaRuntime sandbox, LuaApi whitelistApi) {
        this.server = server;
        this.sandbox = sandbox;
        this.whitelistApi = whitelistApi;
    }

    private Path scriptDir() throws IOException {
        Path dir = server.getFile(CompatConfig.luaScriptDir());
        Files.createDirectories(dir);
        return dir;
    }

    private static boolean validName(String name) {
        return name != null && name.matches("[A-Za-z0-9_-]{1,64}");
    }

    private List<String> serverFiles() {
        List<String> files = new ArrayList<>();
        try {
            Path dir = scriptDir();
            try (var stream = Files.list(dir)) {
                stream.filter(Files::isRegularFile).filter(p -> p.toString().endsWith(".lua"))
                    .map(p -> p.getFileName().toString().replaceAll("\\.lua$", ""))
                    .filter(ServerLuaEngine::validName).sorted().forEach(files::add);
            }
        } catch (IOException ignored) { /* empty on io error */ }
        return files;
    }

    private boolean isServerFile(String name) {
        try {
            return validName(name) && Files.isRegularFile(scriptDir().resolve(name + ".lua"));
        } catch (IOException e) {
            return false;
        }
    }

    Map<String, Object> handle(JsonObject input, boolean admin) {
        long t0 = System.nanoTime();
        try {
            if (input == null) return err("invalid JSON body");
            String action = fieldStr(input, "action");
            String name = fieldStr(input, "name");
            String code = fieldStr(input, "code");
            if (action.isEmpty() || action.equals("discover") || action.equals("help")) {
                return discover(input);
            }
            switch (action) {
                case "list": {
                    List<String> files = serverFiles();
                    List<String> loadedPrivileged = new ArrayList<>(scripts.keySet());
                    Collections.sort(loadedPrivileged);
                    Map<String, Object> out = new LinkedHashMap<>();
                    out.put("ok", true);
                    out.put("dir", scriptDir().toString());
                    out.put("scripts", files);
                    out.put("files", files);
                    out.put("loadedPrivileged", loadedPrivileged);
                    if (sandbox != null) {
                        JsonObject listIn = new JsonObject();
                        listIn.addProperty("action", "list");
                        Map<String, Object> sb = sandbox.handle(listIn);
                        out.put("sandboxScripts", sb.get("names"));
                    }
                    out.put("serverScriptsUnrestricted", true);
                    out.put("inlineCodeSandboxed", !admin);
                    return out;
                }
                case "run": {
                    if (!code.isBlank()) {
                        if (admin) return runPrivileged(name.isEmpty() ? "inline" : name, code, paramsOf(input), input);
                        return runSandbox(input, false);
                    }
                    if (!validName(name)) return err("run requires a valid script name or inline code");
                    if (isServerFile(name) || (admin && scripts.containsKey(name))) {
                        return runServerFile(name, input);
                    }
                    return runSandbox(input, true);
                }
                case "load":
                case "check":
                case "stop":
                    return runSandbox(input, true);
                case "get": {
                    if (isServerFile(name)) {
                        Map<String, Object> out = new LinkedHashMap<>();
                        out.put("ok", true);
                        out.put("name", name);
                        out.put("code", readScript(name));
                        out.put("mode", "server-unrestricted");
                        return out;
                    }
                    return runSandbox(input, true);
                }
                case "unload": {
                    if (admin) return handleAdminFiles(input, action, name, t0);
                    if (isServerFile(name)) return err("cannot unload server script file from client; use action:'load' for sandbox scripts");
                    return runSandbox(input, true);
                }
                case "save":
                case "upload":
                case "reload":
                    if (!admin) {
                        return err("forbidden: saving server scripts requires admin token (or server-side SFTP/console). Clients can use action:'run' with inline code (whitelist sandbox), action:'load' for named sandbox scripts, or action:'run', name:<script> for unrestricted server scripts.");
                    }
                    return handleAdminFiles(input, action, name, t0);
                default:
                    return err("unknown action: " + action);
            }
        } catch (Throwable t) {
            return err(shortMsg(t, 500));
        }
    }

    private Map<String, Object> discover(JsonObject input) {
        String query = fieldStr(input, "query").toLowerCase(Locale.ROOT);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("endpoint", "/lua");
        out.put("mode", "unified: server files unrestricted; client inline code whitelist-sandboxed");
        out.put("serverScripts", serverFiles());
        out.put("howToCallServerScript", "{\"action\":\"run\",\"name\":\"<script>\",\"params\":{...}} -> runs lua-scripts/<name>.lua with full Java permissions (no token needed; auto hot-reloads when file changes)");
        out.put("howToRunClientCode", "{\"action\":\"run\",\"code\":\"return mc.player.state()\"} -> runs inline Lua in whitelist-only sandbox (no token/player/serverPort needed; auto-bound to server luaPlayer; no Java access)");
        Map<String, String> found = new TreeMap<>();
        if (whitelistApi != null) {
            whitelistApi.docs.forEach((k, v) -> {
                if ((k + " " + v).toLowerCase(Locale.ROOT).contains(query)) found.put("mc." + k, v);
            });
        }
        out.put("methods", found);
        out.put("privilegedApiNotes", "Unrestricted server scripts (and token-authenticated calls) also get luajava, mc.server (raw MinecraftServer), mc.getPlayer(name)/mc.rawPlayer (raw ServerPlayer), mc.sync(fn) (run on main thread), mc.query(method, tbl) and native mc.<cat>.<fn>({}) helpers.");
        return out;
    }

    private Map<String, Object> runSandbox(JsonObject input, boolean withName) throws Exception {
        if (sandbox == null) return err("whitelist sandbox unavailable (luaPlayer not configured)");
        if (!withName && !fieldStr(input, "name").isEmpty()) {
            JsonObject copy = input.deepCopy();
            copy.remove("name");
            return sandbox.handle(copy);
        }
        return sandbox.handle(input);
    }

    private Map<String, Object> handleAdminFiles(JsonObject input, String action, String name, long t0) throws IOException {
        switch (action) {
            case "save":
            case "upload": {
                String code = fieldStr(input, "code");
                if (!validName(name)) return err("invalid name (expected [A-Za-z0-9_-]{1,64})");
                if (code.isBlank() || code.length() > 131072) return err("code must be 1..131072 chars");
                writeScript(name, code);
                scripts.put(name, new Entry(code, mtime(name)));
                if (input.has("run") && input.get("run").getAsBoolean()) {
                    Map<String, Object> res = runPrivileged(name, code, paramsOf(input), input);
                    res.put("saved", true);
                    res.put("hotReloaded", true);
                    return res;
                }
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("ok", true);
                out.put("saved", true);
                out.put("name", name);
                out.put("bytes", code.getBytes(StandardCharsets.UTF_8).length);
                out.put("hotReloaded", true);
                return out;
            }
            case "reload": {
                Path dir = scriptDir();
                List<String> loaded = new ArrayList<>();
                List<String> errors = new ArrayList<>();
                try (var stream = Files.list(dir)) {
                    for (Path p : stream.filter(Files::isRegularFile).filter(p -> p.toString().endsWith(".lua")).toList()) {
                        String fn = p.getFileName().toString().replaceAll("\\.lua$", "");
                        if (!validName(fn)) continue;
                        try {
                            String code = Files.readString(p, StandardCharsets.UTF_8);
                            if (code.length() > 131072) {
                                errors.add(fn + ": too large");
                                continue;
                            }
                            scripts.put(fn, new Entry(code, Files.getLastModifiedTime(p).toMillis()));
                            loaded.add(fn);
                        } catch (Exception e) {
                            errors.add(fn + ": " + e.getMessage());
                        }
                    }
                }
                Collections.sort(loaded);
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("ok", errors.isEmpty());
                out.put("hotReloaded", true);
                out.put("loaded", loaded);
                out.put("count", loaded.size());
                if (!errors.isEmpty()) out.put("errors", errors);
                out.put("elapsedMs", (System.nanoTime() - t0) / 1_000_000);
                return out;
            }
            case "unload": {
                if (!validName(name)) return err("invalid name");
                scripts.remove(name);
                if (input.has("deleteFile") && input.get("deleteFile").getAsBoolean()) {
                    Files.deleteIfExists(scriptDir().resolve(name + ".lua"));
                }
                return Map.of("ok", true, "unloaded", name);
            }
            default:
                return err("unknown admin file action: " + action);
        }
    }

    private Map<String, Object> runServerFile(String name, JsonObject input) throws Exception {
        Path file = scriptDir().resolve(name + ".lua");
        if (Files.isRegularFile(file)) {
            long mt = Files.getLastModifiedTime(file).toMillis();
            Entry cached = scripts.get(name);
            if (cached == null || cached.mtime() != mt || (input.has("forceReload") && input.get("forceReload").getAsBoolean())) {
                String fresh = Files.readString(file, StandardCharsets.UTF_8);
                if (fresh.length() > 131072) return err("server script too large");
                scripts.put(name, new Entry(fresh, mt));
            }
        }
        Entry entry = scripts.get(name);
        if (entry == null) return err("server script not found: " + name);
        Map<String, Object> res = runPrivileged(name, entry.code(), paramsOf(input), input);
        res.put("mode", "server-unrestricted");
        res.put("hotReloaded", true);
        return res;
    }

    private static JsonObject paramsOf(JsonObject input) {
        return input.has("params") && input.get("params").isJsonObject() ? input.getAsJsonObject("params") : new JsonObject();
    }

    private String readScript(String name) throws IOException {
        Path f = scriptDir().resolve(name + ".lua");
        return Files.isRegularFile(f) ? Files.readString(f, StandardCharsets.UTF_8) : null;
    }

    private void writeScript(String name, String code) throws IOException {
        Path dir = scriptDir();
        Path target = dir.resolve(name + ".lua");
        Path tmp = dir.resolve(name + ".lua.part");
        Files.writeString(tmp, code, StandardCharsets.UTF_8);
        Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    }

    private long mtime(String name) throws IOException {
        Path f = scriptDir().resolve(name + ".lua");
        return Files.isRegularFile(f) ? Files.getLastModifiedTime(f).toMillis() : 0L;
    }

    private Map<String, Object> runPrivileged(String name, String code, JsonObject params, JsonObject opts) {
        int timeoutMs = clampInt(opts.has("timeoutMs") && opts.get("timeoutMs").isJsonPrimitive() ? opts.get("timeoutMs").getAsInt() : 15000, 500, 60000);
        int maxInstructions = clampInt(opts.has("maxInstructions") && opts.get("maxInstructions").isJsonPrimitive() ? opts.get("maxInstructions").getAsInt() : 20_000_000, 10_000, 200_000_000);
        JsonObject safeParams = params != null ? params : new JsonObject();
        Future<Map<String, Object>> future = executor.submit(() -> executeOnWorker(name, code, safeParams, maxInstructions));
        try {
            return future.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            future.cancel(true);
            return err("script timed out after " + timeoutMs + "ms");
        } catch (Exception e) {
            Throwable cause = e instanceof ExecutionException && e.getCause() != null ? e.getCause() : e;
            return err(cause.getMessage() != null ? cause.getMessage() : cause.getClass().getSimpleName());
        }
    }

    private Map<String, Object> executeOnWorker(String name, String code, JsonObject params, int maxInstructions) {
        long start = System.nanoTime();
        long budgetNanos = 60_000_000_000L;
        List<String> logs = new ArrayList<>();
        Globals g = JsePlatform.standardGlobals();
        ModLuajavaLib.modLoader = ServerLuaEngine.class.getClassLoader();
        ModLuajavaLib.serverLoader = server.getClass().getClassLoader();
        g.load(new ModLuajavaLib());
        g.load(new DebugLib() {
            long remaining = maxInstructions;
            int ticks;

            @Override public void onInstruction(int pc, Varargs v, int top) {
                if (--remaining <= 0) throw new LuaError("instruction limit exceeded");
                if ((++ticks & 0x3FF) == 0 && System.nanoTime() - start > budgetNanos) {
                    throw new LuaError("wall time limit exceeded");
                }
                super.onInstruction(pc, v, top);
            }
        });
        g.set("print", new VarArgFunction() {
            @Override public Varargs invoke(Varargs a) {
                if (logs.size() < 100) {
                    StringBuilder sb = new StringBuilder();
                    for (int i = 1; i <= a.narg() && sb.length() < 500; i++) {
                        if (i > 1) sb.append('\t');
                        sb.append(a.arg(i).tojstring());
                    }
                    logs.add(sb.substring(0, Math.min(sb.length(), 500)));
                }
                return LuaValue.NONE;
            }
        });

        LuaTable mc = new LuaTable();
        mc.set("server", CoerceJavaToLua.coerce(server));
        ServerPlayer initial = resolvePlayer("");
        if (initial != null) mc.set("rawPlayer", CoerceJavaToLua.coerce(initial));
        mc.set("getPlayer", new VarArgFunction() {
            @Override public Varargs invoke(Varargs a) {
                ServerPlayer p = resolvePlayer(a.arg1().tojstring());
                return p != null ? CoerceJavaToLua.coerce(p) : LuaValue.NIL;
            }
        });
        mc.set("sync", new VarArgFunction() {
            @Override public Varargs invoke(Varargs a) {
                LuaValue fn = a.arg1();
                if (server.isSameThread()) return fn.invoke(a.arg(2));
                CompletableFuture<Varargs> cf = new CompletableFuture<>();
                server.execute(() -> {
                    try {
                        cf.complete(fn.invoke(a.arg(2)));
                    } catch (Throwable t) {
                        cf.completeExceptionally(t);
                    }
                });
                try {
                    return cf.get(15, TimeUnit.SECONDS);
                } catch (Exception e) {
                    Throwable cause = e.getCause() != null ? e.getCause() : e;
                    throw new LuaError("server-thread sync failed: " + cause.getMessage());
                }
            }
        });
        if (whitelistApi != null) {
            mc.set("query", new VarArgFunction() {
                @Override public Varargs invoke(Varargs a) {
                    String method = a.arg1().tojstring();
                    JsonElement j = luaToJson(a.arg(2), 0);
                    try {
                        Object res = whitelistApi.query(method, j != null && j.isJsonObject() ? j.getAsJsonObject() : new JsonObject());
                        return jsonToLua(JSON.toJsonTree(res), 0);
                    } catch (Exception e) {
                        throw new LuaError("api query failed (" + method + "): " + e.getMessage());
                    }
                }
            });
            for (String key : whitelistApi.docs.keySet()) {
                String[] parts = key.split("\\.");
                if (parts.length != 2) continue;
                LuaTable cat = mc.get(parts[0]).istable() ? mc.get(parts[0]).checktable() : new LuaTable();
                mc.set(parts[0], cat);
                cat.set(parts[1], new VarArgFunction() {
                    @Override public Varargs invoke(Varargs a) {
                        JsonElement j = luaToJson(a.arg1(), 0);
                        try {
                            Object res = whitelistApi.query(key, j != null && j.isJsonObject() ? j.getAsJsonObject() : new JsonObject());
                            return jsonToLua(JSON.toJsonTree(res), 0);
                        } catch (Exception e) {
                            throw new LuaError("api query failed (" + key + "): " + e.getMessage());
                        }
                    }
                });
            }
        }
        g.set("mc", mc);
        g.set("args", jsonToLua(params, 0));

        try {
            LuaValue chunk = g.load(code, "@server:" + name + ".lua", g);
            LuaValue result = chunk.call();
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("ok", true);
            out.put("result", luaToJsonPlain(result, 0, new int[]{0}));
            out.put("logs", logs);
            out.put("elapsedMs", (System.nanoTime() - start) / 1_000_000);
            return out;
        } catch (Throwable t) {
            String msg = t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName();
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("ok", false);
            out.put("error", msg.length() > 1200 ? msg.substring(0, 1200) : msg);
            out.put("logs", logs);
            out.put("elapsedMs", (System.nanoTime() - start) / 1_000_000);
            return out;
        }
    }

    private ServerPlayer resolvePlayer(String requested) {
        List<ServerPlayer> list = server.getPlayerList().getPlayers();
        String wanted = requested != null && !requested.isBlank() ? requested : CompatConfig.luaPlayer();
        for (var p : list) {
            if (wanted != null && !wanted.isBlank() && wanted.equals(p.getGameProfile().getName())) return p;
        }
        return list.isEmpty() ? null : list.get(0);
    }

    public static final class ModLuajavaLib extends LuajavaLib {
        static volatile ClassLoader modLoader;
        static volatile ClassLoader serverLoader;

        public ModLuajavaLib() {
            super();
        }

        @Override protected Class<?> classForName(String name) throws ClassNotFoundException {
            ClassNotFoundException last = null;
            for (ClassLoader cl : new ClassLoader[]{ modLoader, serverLoader, ClassLoader.getSystemClassLoader() }) {
                if (cl == null) continue;
                try {
                    return Class.forName(name, true, cl);
                } catch (ClassNotFoundException e) {
                    last = e;
                }
            }
            throw last != null ? last : new ClassNotFoundException(name);
        }
    }

    private static JsonElement luaToJson(LuaValue v, int depth) {
        if (depth > 12) throw new LuaError("params nesting limit");
        return switch (v.type()) {
            case LuaValue.TNIL -> JsonNull.INSTANCE;
            case LuaValue.TBOOLEAN -> new JsonPrimitive(v.toboolean());
            case LuaValue.TNUMBER -> new JsonPrimitive(v.todouble());
            case LuaValue.TSTRING -> new JsonPrimitive(v.tojstring());
            case LuaValue.TTABLE -> {
                LuaTable t = v.checktable();
                int len = t.rawlen();
                int count = t.keyCount();
                if (len > 0 && len == count) {
                    JsonArray arr = new JsonArray();
                    for (int i = 1; i <= len; i++) arr.add(luaToJson(t.rawget(i), depth + 1));
                    yield arr;
                }
                JsonObject obj = new JsonObject();
                for (LuaValue k : t.keys()) obj.add(k.tojstring(), luaToJson(t.rawget(k), depth + 1));
                yield obj;
            }
            default -> throw new LuaError("unsupported JSON param type: " + v.typename());
        };
    }

    private static LuaValue jsonToLua(JsonElement e, int depth) {
        if (e == null || e.isJsonNull()) return LuaValue.NIL;
        if (e.isJsonPrimitive()) {
            JsonPrimitive p = e.getAsJsonPrimitive();
            if (p.isBoolean()) return LuaValue.valueOf(p.getAsBoolean());
            if (p.isNumber()) return LuaValue.valueOf(p.getAsDouble());
            return LuaValue.valueOf(p.getAsString());
        }
        if (depth > 12) throw new LuaError("params nesting limit");
        LuaTable t = new LuaTable();
        if (e.isJsonArray()) {
            int i = 0;
            for (JsonElement item : e.getAsJsonArray()) t.set(++i, jsonToLua(item, depth + 1));
        } else {
            for (var kv : e.getAsJsonObject().entrySet()) t.set(kv.getKey(), jsonToLua(kv.getValue(), depth + 1));
        }
        return t;
    }

    private static Object luaToJsonPlain(LuaValue v, int depth, int[] units) {
        if (++units[0] > 200_000 || depth > 16) throw new LuaError("result too large or cyclic");
        return switch (v.type()) {
            case LuaValue.TNIL -> null;
            case LuaValue.TBOOLEAN -> v.toboolean();
            case LuaValue.TNUMBER -> {
                double d = v.todouble();
                yield Double.isFinite(d) ? d : String.valueOf(d);
            }
            case LuaValue.TSTRING -> {
                String s = v.tojstring();
                yield s.length() > 2000 ? s.substring(0, 2000) : s;
            }
            case LuaValue.TTABLE -> {
                LuaTable t = v.checktable();
                int len = t.rawlen();
                int count = t.keyCount();
                if (len > 0 && len == count && len <= 1024) {
                    List<Object> list = new ArrayList<>();
                    for (int i = 1; i <= len; i++) list.add(luaToJsonPlain(t.rawget(i), depth + 1, units));
                    yield list;
                }
                Map<String, Object> map = new LinkedHashMap<>();
                int n = 0;
                for (LuaValue k : t.keys()) {
                    if (n++ >= 1024) break;
                    map.put(k.tojstring(), luaToJsonPlain(t.rawget(k), depth + 1, units));
                }
                yield map;
            }
            default -> v.tojstring();
        };
    }

    private static String fieldStr(JsonObject o, String k) {
        JsonElement e = o != null ? o.get(k) : null;
        return e != null && e.isJsonPrimitive() && e.getAsJsonPrimitive().isString() ? e.getAsString() : "";
    }

    private static int clampInt(int v, int min, int max) {
        return Math.max(min, Math.min(max, v));
    }

    private static String shortMsg(Throwable t, int max) {
        String msg = t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName();
        return msg.length() > max ? msg.substring(0, max) : msg;
    }

    private static Map<String, Object> err(String message) {
        return Map.of("ok", false, "error", message != null ? message : "error");
    }
}
