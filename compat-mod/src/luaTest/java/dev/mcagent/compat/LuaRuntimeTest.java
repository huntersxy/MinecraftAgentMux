package dev.mcagent.compat;

import com.google.gson.*;
import java.util.*;
import java.util.concurrent.*;
import java.net.*;
import java.net.http.*;
import com.sun.net.httpserver.HttpServer;

/** Real child VM and local HTTP endpoint with a fake read-only world. No Minecraft server. */
public final class LuaRuntimeTest {
    private static void require(boolean ok, Object detail) {
        if (!ok) throw new AssertionError(detail);
    }

    private static Map<String,Object> script(LuaRuntime runtime, String action, String code, boolean expected) throws Exception {
        JsonObject input = new JsonObject();
        input.addProperty("name", "test");
        input.addProperty("action", action);
        input.addProperty("code", code);
        input.add("params", JsonParser.parseString("{\"x\":3,\"name\":\"测试\"}"));
        Map<String,Object> result = runtime.handle(input);
        require(result.get("ok").equals(expected), result);
        return result;
    }

    public static void main(String[] args) throws Exception {
        require("north".equals(CompassBearing.read(0,-10).get("direction")), "north");
        require("east".equals(CompassBearing.read(10,0).get("direction")), "east");
        require("spinning".equals(CompassBearing.read(0,6).get("status")), "spin");
        require(CompassBearing.read(100,100).equals(CompassBearing.read(8,8)), "no distance leak");
        CountDownLatch entered = new CountDownLatch(1);
        try (LuaRuntime runtime = new LuaRuntime(Map.of("world.block", "{x} -> id", "world.wait", "test"), (method, params) -> {
            if (method.equals("world.wait")) {
                entered.countDown();
                Thread.sleep(250);
                return null;
            }
            return Map.of("id", "mod:machine", "pos", params, "tags", List.of("a","b"));
        })) {
            require(script(runtime,"discover","",true).toString().contains("mc.world.block"), "discover");
            script(runtime,"check","error('must not run')",true);
            script(runtime,"load","local b = mc.world.block(args); print(b.id,args.name); return {b.pos.x,b.tags[2]}",true);
            var failed = script(runtime,"load","local =",false);
            require(failed.toString().contains("agent.lua"),failed);
            var result = script(runtime,"run","",true);
            require(result.toString().contains("mod:machine") && result.toString().contains("测试")
                && result.get("result").toString().equals("[3.0,\"b\"]"),result);
            require(script(runtime,"load","return 42",true).get("replaced").equals(true),"hot reload");
            require(script(runtime,"get","",true).get("code").equals("return 42"),"get");
            require(script(runtime,"run","",true).get("result").toString().equals("42.0"),"new version");
            script(runtime,"unload","",true);
            require(script(runtime,"list","",true).get("names").toString().equals("[]"),"unload");
            script(runtime,"run","assert(not (os or io or debug or package or require or luajava or load or loadfile or dofile or _G or string.dump))",true);
            script(runtime,"run","local t={};t.x=t;return t",false);
            script(runtime,"run","return string.rep('a',40000)",false);
            script(runtime,"run","return string.rep('a',75000000)",false);
            result = script(runtime,"run","while true do end",false);
            require(result.toString().contains("instruction limit"),result);
            result = script(runtime,"run","for i=1,49 do mc.world.block({x=i}) end",false);
            require(result.toString().contains("API call limit"),result);
            var pending = CompletableFuture.supplyAsync(() -> {
                try { return script(runtime,"run","while true do mc.world.wait() end",false); }
                catch (Exception e) { throw new CompletionException(e); }
            });
            require(entered.await(3,TimeUnit.SECONDS),"worker start");
            require(script(runtime,"stop","",true).get("stopped").equals(true),"stop");
            pending.get(2,TimeUnit.SECONDS);
            result = script(runtime,"run","while true do mc.world.wait() end",false);
            require(result.toString().contains("wall time limit"),result);
            script(runtime,"run","return 'recovered'",true);
            testHttp(runtime);
            System.out.println("Lua lifecycle, sandbox, limits, cancellation and HTTP checks passed");
        }
    }

    private static void testHttp(LuaRuntime runtime) throws Exception {
        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1",0), 4);
        http.createContext("/lua", new LuaEndpoint(runtime,"secret","Bot",25565,true)::handle);
        http.start();
        try (var client = HttpClient.newHttpClient()) {
            var uri = URI.create("http://127.0.0.1:" + http.getAddress().getPort() + "/lua");
            for (String token : List.of("wrong","secret")) {
                for (String player : List.of("Other","Bot")) {
                    var req = HttpRequest.newBuilder(uri).header("Authorization","Bearer " + token)
                        .POST(HttpRequest.BodyPublishers.ofString(new Gson().toJson(Map.of("action","run",
                            "player",player,"serverPort","25565","code","return mc.world.block({x=1}).id")))).build();
                    var res = client.send(req, HttpResponse.BodyHandlers.ofString());
                    boolean allowed = token.equals("secret") && player.equals("Bot");
                    require(allowed ? res.statusCode()==200 && res.body().contains("mod:machine") : res.statusCode()==403,res.body());
                }
            }
        } finally { http.stop(0); }
    }
}
