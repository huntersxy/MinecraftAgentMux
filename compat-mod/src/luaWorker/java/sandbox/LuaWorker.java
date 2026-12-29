package sandbox;

import java.io.*;
import java.nio.charset.StandardCharsets;
import com.google.gson.*;
import org.luaj.vm2.*;
import org.luaj.vm2.compiler.LuaC;
import org.luaj.vm2.lib.*;
import org.luaj.vm2.lib.jse.JseMathLib;

/** One source chunk per process. Only JSON values ever cross the pipe. */
public final class LuaWorker {
    private static final BufferedReader IN = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    private static final Gson JSON = new GsonBuilder().serializeNulls().create();
    private static final JsonArray logs = new JsonArray();
    private static int units;

    private static void send(JsonObject event) {
        String line = JSON.toJson(event);
        if (line.length() > 262144) throw new LuaError("output exceeds 256 KiB");
        System.out.println(line);
    }

    private static LuaValue decode(JsonElement e, int depth) {
        if (depth > 16) throw new LuaError("input nesting limit");
        if (e == null || e.isJsonNull()) return LuaValue.NIL;
        if (e.isJsonPrimitive()) {
            JsonPrimitive p = e.getAsJsonPrimitive();
            if (p.isBoolean()) return LuaValue.valueOf(p.getAsBoolean());
            if (p.isNumber()) return LuaValue.valueOf(p.getAsDouble());
            return LuaValue.valueOf(p.getAsString());
        }
        LuaTable t = new LuaTable();
        if (e.isJsonArray()) {
            int i = 0;
            for (JsonElement v : e.getAsJsonArray()) t.set(++i, decode(v, depth + 1));
        } else {
            e.getAsJsonObject().entrySet().forEach(kv -> t.set(kv.getKey(), decode(kv.getValue(), depth + 1)));
        }
        return t;
    }

    private static JsonElement encode(LuaValue v, int depth) {
        if (depth > 12 || ++units > 262144) throw new LuaError("cyclic or oversized result");
        switch (v.type()) {
            case LuaValue.TNIL: return JsonNull.INSTANCE;
            case LuaValue.TBOOLEAN: return new JsonPrimitive(v.toboolean());
            case LuaValue.TNUMBER:
                if (!Double.isFinite(v.todouble())) throw new LuaError("non-finite number");
                return new JsonPrimitive(v.todouble());
            case LuaValue.TSTRING:
                units += v.rawlen();
                if (units > 262144) throw new LuaError("string limit");
                return new JsonPrimitive(v.tojstring());
            case LuaValue.TTABLE:
                LuaTable t = v.checktable();
                LuaValue[] keys = t.keys();
                if (keys.length > 2048) throw new LuaError("table limit");
                if (keys.length > 0 && t.rawlen() == keys.length) {
                    JsonArray a = new JsonArray();
                    for (int i = 1; i <= keys.length; i++) {
                        if (t.rawget(i).isnil()) throw new LuaError("expected dense array");
                        a.add(encode(t.rawget(i), depth + 1));
                    }
                    return a;
                }
                JsonObject obj = new JsonObject();
                for (LuaValue key : keys) {
                    if (key.type() != LuaValue.TSTRING) throw new LuaError("expected string keys or dense array");
                    obj.add(encode(key, depth + 1).getAsString(), encode(t.rawget(key), depth + 1));
                }
                return obj;
            default: throw new LuaError("non-JSON value: " + v.typename());
        }
    }

    private static LuaValue api(String method) {
        return new VarArgFunction() {
            public Varargs invoke(Varargs a) {
                JsonObject call = new JsonObject();
                call.addProperty("call", method);
                units = 0;
                call.add("params", encode(a.arg1(), 0));
                send(call);
                try {
                    JsonObject reply = JsonParser.parseString(IN.readLine()).getAsJsonObject();
                    if (reply.has("error")) throw new LuaError(reply.get("error").getAsString());
                    return decode(reply.get("value"), 0);
                } catch (IOException e) { throw new LuaError("bridge disconnected"); }
            }
        };
    }

    private static LuaValue execute(JsonObject request) {
        Globals g = new Globals();
        g.load(new BaseLib());
        g.load(new PackageLib());
        g.load(new TableLib());
        g.load(new StringLib());
        g.load(new JseMathLib());
        g.load(new DebugLib() {
            int budget = 10000000;
            @Override public void onInstruction(int pc, Varargs v, int top) {
                if (--budget <= 0) throw new Error("instruction limit");
                super.onInstruction(pc, v, top);
            }
        });
        LuaC.install(g);
        // LuaClosure checks instanceof Globals before firing instruction hooks.
        // Retain the VM hook without publishing a Lua-visible debug table.
        Globals env = new Globals();
        env.debuglib = g.debuglib;
        for (String key : "assert error ipairs next pairs pcall select tonumber tostring type math string table".split(" "))
            env.set(key, g.get(key));
        env.get("string").set("dump", LuaValue.NIL);
        env.set("print", new VarArgFunction() {
            public Varargs invoke(Varargs a) {
                if (logs.size() < 24) {
                    StringBuilder line = new StringBuilder();
                    for (int i = 1; i <= a.narg() && line.length() < 256; i++) {
                        if (i > 1) line.append('\t');
                        line.append(a.arg(i).tojstring());
                    }
                    logs.add(line.substring(0, Math.min(line.length(), 256)));
                }
                return NONE;
            }
        });
        LuaTable mc = new LuaTable();
        for (JsonElement entry : request.getAsJsonArray("methods")) {
            String name = entry.getAsString();
            String[] path = name.split("\\.");
            if (mc.get(path[0]).isnil()) mc.set(path[0], new LuaTable());
            mc.get(path[0]).set(path[1], api(name));
        }
        env.set("mc", mc);
        env.set("args", decode(request.get("params"), 0));
        LuaValue chunk = g.load(request.get("code").getAsString(), "@agent.lua", env);
        return request.get("check").getAsBoolean() ? LuaValue.TRUE : chunk.call();
    }

    public static void main(String[] args) throws IOException {
        JsonObject event = new JsonObject();
        event.add("logs", logs);
        try {
            LuaValue result = execute(JsonParser.parseString(IN.readLine()).getAsJsonObject());
            units = 0;
            event.add("result", encode(result, 0));
            send(event);
        } catch (Throwable t) {
            event.remove("result");
            String reason = t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage();
            event.addProperty("error", reason.substring(0, Math.min(reason.length(), 1024)));
            send(event);
        }
    }
}
