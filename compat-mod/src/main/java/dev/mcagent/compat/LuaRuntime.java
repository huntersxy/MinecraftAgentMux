package dev.mcagent.compat;

import com.google.gson.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;

/** Per-server volatile registry. Never execute script code inside the game JVM. */
final class LuaRuntime implements AutoCloseable {
    interface Bridge {
        Object query(String method, JsonObject params) throws Exception;
    }

    private static final Gson JSON = new GsonBuilder().serializeNulls().create();
    private final Path worker;
    private final Map<String, String> sources = new ConcurrentHashMap<>();
    private final Map<String, String> methods;
    private final Bridge bridge;
    private final AtomicBoolean busy = new AtomicBoolean();
    private volatile Process running;
    private volatile boolean closed;

    LuaRuntime(Map<String, String> methods, Bridge bridge) throws IOException {
        this.methods = Map.copyOf(methods);
        this.bridge = bridge;
        worker = Files.createTempFile("mcagent-lua-", ".jar");
        worker.toFile().deleteOnExit();
        try (InputStream in = LuaRuntime.class.getResourceAsStream("/lua-worker.jar")) {
            if (in == null) throw new IOException("Missing lua-worker.jar");
            Files.copy(in, worker, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private synchronized boolean stop() {
        if (running == null) return false;
        terminate(running);
        return true;
    }

    private static void terminate(Process p) {
        p.destroyForcibly();
        try { p.waitFor(500, TimeUnit.MILLISECONDS); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    @Override public synchronized void close() throws IOException {
        closed = true;
        stop();
        sources.clear();
        for (int attempt = 0; ; attempt++) {
            try { Files.deleteIfExists(worker); break; }
            catch (FileSystemException locked) {
                if (attempt == 5) throw locked;
                java.util.concurrent.locks.LockSupport.parkNanos(20_000_000);
            }
        }
    }

    static String field(JsonObject input, String key) {
        JsonElement v = input.get(key);
        return v != null && v.isJsonPrimitive() && v.getAsJsonPrimitive().isString() ? v.getAsString() : "";
    }

    Map<String, Object> handle(JsonObject input) throws Exception {
        String action = field(input, "action");
        String name = field(input, "name");
        String code = field(input, "code");
        switch (action) {
            case "discover":
                String filter = field(input, "query").toLowerCase(Locale.ROOT);
                Map<String, String> found = new TreeMap<>();
                methods.forEach((k,v) -> {
                    if ((k + " " + v).toLowerCase(Locale.ROOT).contains(filter)) found.put("mc." + k, v);
                });
                return Map.of("ok", true, "methods", found, "language", "LuaJ 3 / Lua 5.2 subset",
                    "usage", "One table argument per function. args = params. print() for logs. Return one JSON value. Positions are absolute {x,y,z}.",
                    "example", "local p = mc.player.state(); print(p.name); return mc.world.block(p.pos)",
                    "limits", "48 calls, 500000 instructions, 5 seconds, 48 MiB heap, 32 named scripts");
            case "list": return Map.of("ok", true, "names", new TreeSet<>(sources.keySet()), "busy", busy.get());
            case "stop": return Map.of("ok", true, "stopped", stop());
            case "run", "load", "get", "unload", "check": break;
            default: throw new IllegalArgumentException("unknown action");
        }
        if (!(name.isEmpty() && (action.equals("check") || (action.equals("run") && !code.isBlank())))
                && !name.matches("[A-Za-z][A-Za-z0-9_-]{0,47}"))
            throw new IllegalArgumentException("invalid or missing name");
        if (!busy.compareAndSet(false, true)) throw new IllegalArgumentException("script busy");
        try {
            if (action.equals("get") || action.equals("unload") || (action.equals("run") && code.isEmpty())) {
                code = sources.get(name);
                if (code == null) throw new IllegalArgumentException("script not found");
                if (action.equals("get")) return Map.of("ok", true, "code", code);
                if (action.equals("unload")) {
                    sources.remove(name);
                    return Map.of("ok", true);
                }
            }
            if (code.isBlank() || code.length() > 32768 || code.indexOf('\u001b') >= 0)
                throw new IllegalArgumentException("expected Lua source, max 32768 characters");
            boolean load = action.equals("load");
            if (load && sources.size() >= 32 && !sources.containsKey(name))
                throw new IllegalArgumentException("script registry full");
            JsonObject request = new JsonObject();
            request.addProperty("code", code);
            request.addProperty("check", !action.equals("run"));
            request.add("methods", JSON.toJsonTree(List.copyOf(methods.keySet())));
            request.add("params", input.has("params") ? input.getAsJsonObject("params") : new JsonObject());
            Map<String, Object> result = execute(request);
            if (load && !closed && Boolean.TRUE.equals(result.get("ok"))) {
                result.put("replaced", sources.put(name, code) != null);
            }
            return result;
        } finally {
            busy.set(false);
        }
    }

    private synchronized Process start() throws IOException {
        if (closed) throw new IOException("server stopped");
        ProcessBuilder pb = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-Xmx48m", "-Xss512k", "-XX:ActiveProcessorCount=1", "-XX:+ExitOnOutOfMemoryError",
                "-Dfile.encoding=UTF-8", "-Dstdout.encoding=UTF-8", "-jar", worker.toString());
        pb.environment().clear();
        pb.redirectError(ProcessBuilder.Redirect.DISCARD);
        return running = pb.start();
    }

    private Map<String, Object> execute(JsonObject request) throws IOException {
        long started = System.nanoTime();
        Process p = start();
        AtomicBoolean expired = new AtomicBoolean();
        CompletableFuture.delayedExecutor(5, TimeUnit.SECONDS).execute(() -> {
            if (p.isAlive()) {
                expired.set(true);
                p.destroyForcibly();
            }
        });
        List<String> trace = new ArrayList<>();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("trace", trace);
        out.put("ok", false);
        try (BufferedWriter writer = p.outputWriter(StandardCharsets.UTF_8);
             BufferedReader reader = p.inputReader(StandardCharsets.UTF_8)) {
            String line = JSON.toJson(request);
            while (true) {
                writer.write(line);
                writer.newLine();
                writer.flush();
                line = reader.readLine();
                // The JVM itself may print a diagnostic before exiting on OOM.
                if (line == null || !line.startsWith("{")) throw new EOFException();
                JsonObject event = JsonParser.parseString(line).getAsJsonObject();
                if (!event.has("call")) {
                    out.put("ok", !event.has("error"));
                    for (String key : List.of("error", "logs", "result"))
                        if (event.has(key)) out.put(key, event.get(key));
                    break;
                }
                if (trace.size() >= 48) {
                    out.put("error", "API call limit");
                    break;
                }
                String method = field(event, "call");
                trace.add(method);
                try {
                    if (!methods.containsKey(method)) throw new IllegalArgumentException("unknown API");
                    JsonElement params = event.get("params");
                    Object value = bridge.query(method, params.isJsonNull() ? new JsonObject() : params.getAsJsonObject());
                    JsonObject reply = new JsonObject();
                    reply.add("value", JSON.toJsonTree(value));
                    line = JSON.toJson(reply);
                    if (line.length() > 65536) throw new IllegalArgumentException("API response too large");
                } catch (Exception e) {
                    String msg = e instanceof IllegalArgumentException ? e.getMessage() : "query failed or timed out";
                    line = JSON.toJson(Map.of("error", method + ": " + msg));
                }
            }
        } catch (IOException | JsonParseException e) {
            out.put("error", expired.get() ? "wall time limit" : "worker stopped or memory limit");
        } finally {
            terminate(p);
            running = null;
            out.put("elapsedMs", (System.nanoTime() - started) / 1_000_000);
        }
        return out;
    }
}
