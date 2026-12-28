package dev.mcagent.baritonebridge;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.client.multiplayer.MultiPlayerGameMode;
import net.minecraft.client.multiplayer.PlayerInfo;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.RegistryAccess;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.CraftingMenu;
import net.minecraft.world.inventory.InventoryMenu;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.crafting.AbstractCookingRecipe;
import net.minecraft.world.item.crafting.CraftingRecipe;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.RecipeHolder;
import net.minecraft.world.item.crafting.RecipeManager;
import net.minecraft.world.item.crafting.RecipeType;
import net.minecraft.world.level.GameType;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.neoforged.fml.loading.FMLPaths;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.PriorityQueue;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Local loopback HTTP JSON bridge embedded in the client-side NeoForge mod.
 * Gives the Node MinecraftAgentMux HeadlessMC backend full parity with the
 * Mineflayer protocol bot (state, nearby blocks/entities, inventory, open
 * containers, slot clicks, look, world interact, live recipes, crafting, chat).
 *
 * Every game-state read/mutation executes on Minecraft's client thread via
 * Minecraft.getInstance().execute(...).
 */
public final class AgentBridgeServer {
    private static final Logger LOG = LoggerFactory.getLogger("mcagent-client-bridge");
    private static final Gson GSON = new GsonBuilder().serializeNulls().create();
    private static final int CHAT_LIMIT = 300;
    private static final double MAX_REACH = 4.8;

    private final String token;
    private HttpServer server;
    private int port = -1;
    private final Deque<JsonObject> chatRing = new ArrayDeque<>();
    private final Object chatLock = new Object();

    private volatile ActiveDig activeDig = null;
    private volatile ActiveUse activeUse = null;

    private static boolean startVanillaUse(Minecraft mc) {
        HitResult previousHit = mc.hitResult;
        try {
            // The bridge endpoint is a pure item-use operation. A normal
            // right-click first tries the block under the crosshair, which can
            // consume the action before food reaches ItemStack.use().
            mc.hitResult = null;
            Method method = Minecraft.class.getDeclaredMethod("startUseItem");
            method.setAccessible(true);
            method.invoke(mc);
            return true;
        } catch (ReflectiveOperationException | RuntimeException ignored) {
            return false;
        } finally {
            mc.hitResult = previousHit;
        }
    }

    private static final class ActiveDig {
        final BlockPos pos;
        final Direction face;
        final String blockBefore;
        final String taskId;
        final long startedAt;
        final long deadline;
        final CompletableFuture<JsonObject> future = new CompletableFuture<>();
        boolean started = false;

        ActiveDig(BlockPos pos, Direction face, String blockBefore, long timeoutMs, String taskId) {
            this.taskId = taskId;
            this.pos = pos;
            this.face = face;
            this.blockBefore = blockBefore;
            this.startedAt = System.currentTimeMillis();
            this.deadline = this.startedAt + timeoutMs;
        }
    }

    private static final class ActiveUse {
        final InteractionHand hand;
        final int holdTicks;
        final JsonObject itemBefore;
        final String interactionResult;
        final boolean nativeStarted;
        final CompletableFuture<JsonObject> future = new CompletableFuture<>();
        int elapsedTicks = 0;
        boolean sawUsing = false;

        ActiveUse(InteractionHand hand, int holdTicks, JsonObject itemBefore, String interactionResult, boolean nativeStarted) {
            this.hand = hand;
            this.holdTicks = holdTicks;
            this.itemBefore = itemBefore;
            this.interactionResult = interactionResult;
            this.nativeStarted = nativeStarted;
        }
    }

    public AgentBridgeServer() {
        byte[] bytes = new byte[16];
        new SecureRandom().nextBytes(bytes);
        StringBuilder sb = new StringBuilder(32);
        for (byte b : bytes) sb.append(String.format("%02x", b));
        this.token = sb.toString();
    }

    public int getPort() {
        return port;
    }

    public void start() {
        try {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            port = server.getAddress().getPort();
            server.createContext("/health", ex -> handle(ex, this::handleHealth));
            server.createContext("/state", ex -> handle(ex, this::handleState));
            server.createContext("/observe", ex -> handle(ex, this::handleObserve));
            server.createContext("/blocks/find", ex -> handle(ex, this::handleFindBlocks));
            server.createContext("/blocks/at", ex -> handle(ex, this::handleBlocksAt));
            server.createContext("/blocks/box", ex -> handle(ex, this::handleBlocksBox));
            server.createContext("/inventory", ex -> handle(ex, this::handleInventory));
            server.createContext("/container", ex -> handle(ex, this::handleContainer));
            server.createContext("/container/click", ex -> handle(ex, this::handleContainerClick));
            server.createContext("/container/close", ex -> handle(ex, this::handleContainerClose));
            server.createContext("/look", ex -> handle(ex, this::handleLook));
            server.createContext("/interact", ex -> handle(ex, this::handleInteract));
            server.createContext("/recipes", ex -> handle(ex, this::handleRecipes));
            server.createContext("/craft", ex -> handle(ex, this::handleCraft));
            server.createContext("/chat", ex -> handle(ex, this::handleChat));
            server.setExecutor(Executors.newFixedThreadPool(4, r -> {
                Thread t = new Thread(r, "mcagent-bridge-http");
                t.setDaemon(true);
                return t;
            }));
            server.start();
            writeDescriptor();
            LOG.info("mc-agent client bridge HTTP API listening on http://127.0.0.1:{}", port);
        } catch (Throwable t) {
            LOG.warn("mc-agent client bridge HTTP API failed to start: {}", t.toString());
        }
    }

    private void writeDescriptor() {
        try {
            Path gameDir = FMLPaths.GAMEDIR.get();
            Path file = gameDir.resolve("mcagent-bridge.json");
            JsonObject desc = new JsonObject();
            desc.addProperty("port", port);
            desc.addProperty("token", token);
            desc.addProperty("pid", ProcessHandle.current().pid());
            desc.addProperty("modId", BaritoneBridgeMod.MOD_ID);
            desc.addProperty("version", BaritoneBridgeMod.VERSION);
            desc.addProperty("startedAt", Instant.now().toString());
            Files.writeString(file, GSON.toJson(desc), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            LOG.warn("mc-agent client bridge could not write mcagent-bridge.json: {}", t.toString());
        }
    }

    public void recordChat(String text, boolean system, String sender) {
        if (text == null) return;
        JsonObject entry = new JsonObject();
        entry.addProperty("at", Instant.now().toString());
        entry.addProperty("text", text);
        entry.addProperty("position", system ? "system" : "chat");
        if (sender != null) entry.addProperty("sender", sender);
        else entry.add("sender", JsonNull.INSTANCE);
        synchronized (chatLock) {
            chatRing.addLast(entry);
            while (chatRing.size() > CHAT_LIMIT) chatRing.removeFirst();
        }
    }

    public void onClientTick() {
        Minecraft mc = Minecraft.getInstance();
        if (mc == null) return;
        LocalPlayer player = mc.player;
        ClientLevel level = mc.level;
        MultiPlayerGameMode gm = mc.gameMode;

        ActiveDig dig = activeDig;
        if (dig != null && !dig.future.isDone()) {
            if (player == null || level == null || gm == null) {
                activeDig = null;
                dig.future.complete(errObj("NOT_IN_WORLD", "Player left world during dig_block"));
            } else {
                BlockState cur = level.getBlockState(dig.pos);
                String curName = blockName(cur.getBlock());
                if (cur.isAir() || !curName.equals(dig.blockBefore)) {
                    gm.stopDestroyBlock();
                    activeDig = null;
                    JsonObject res = new JsonObject();
                    res.addProperty("ok", true);
                    res.addProperty("action", "dig_block");
                    res.addProperty("broken", true);
                    res.addProperty("blockBefore", dig.blockBefore);
                    res.addProperty("blockAfter", curName);
                    res.add("target", blockPosObj(dig.pos));
                    res.addProperty("elapsedMs", System.currentTimeMillis() - dig.startedAt);
                    dig.future.complete(res);
                } else if (System.currentTimeMillis() >= dig.deadline) {
                    gm.stopDestroyBlock();
                    activeDig = null;
                    dig.future.complete(errObj("TIMEOUT", "dig_block timed out for " + dig.blockBefore));
                } else {
                    lookAtPoint(player, dig.pos.getX() + 0.5, dig.pos.getY() + 0.5, dig.pos.getZ() + 0.5);
                    if (!dig.started) {
                        gm.startDestroyBlock(dig.pos, dig.face);
                        dig.started = true;
                    } else {
                        gm.continueDestroyBlock(dig.pos, dig.face);
                    }
                    player.swing(InteractionHand.MAIN_HAND);
                }
            }
        }

        ActiveUse use = activeUse;
        if (use != null && !use.future.isDone()) {
            if (player == null || gm == null) {
                activeUse = null;
                use.future.complete(errObj("NOT_IN_WORLD", "Player left world during use_item"));
            } else {
                use.elapsedTicks++;
                ItemStack currentStack = use.hand == InteractionHand.OFF_HAND
                    ? player.getOffhandItem()
                    : player.getMainHandItem();
                boolean using = player.isUsingItem();
                // A few client/server combinations clear the local use state
                // before the server has received the release packet. Re-issue
                // the use packet while the requested hold is still active so
                // food and other consumables get a complete use cycle.
                if (!using && !currentStack.isEmpty() && use.elapsedTicks < use.holdTicks) {
                    gm.useItem(player, use.hand);
                    player.startUsingItem(use.hand);
                    using = player.isUsingItem();
                }
                if (using) use.sawUsing = true;
                boolean consumed = currentStack.isEmpty();
                boolean done = consumed || use.elapsedTicks >= Math.max(1, use.holdTicks)
                    || (use.sawUsing && !using && use.elapsedTicks >= 2);
                if (done) {
                    // Send the release packet even when the local client no
                    // longer reports an active use state. Some NeoForge
                    // builds clear LocalPlayer.isUsingItem() immediately
                    // after accepting useItem(), which used to leave food
                    // acknowledged as CONSUME without completing the server
                    // side consume action.
                    gm.releaseUsingItem(player);
                    activeUse = null;
                    ItemStack afterStack = use.hand == InteractionHand.OFF_HAND ? player.getOffhandItem() : player.getMainHandItem();
                    JsonObject res = new JsonObject();
                    res.addProperty("ok", true);
                    res.addProperty("action", "use_item");
                    res.addProperty("used", true);
                    res.addProperty("holdTicks", use.holdTicks);
                    res.addProperty("elapsedTicks", use.elapsedTicks);
                    res.addProperty("interactionResult", use.interactionResult);
                    res.addProperty("nativeStarted", use.nativeStarted);
                    res.addProperty("sawUsing", use.sawUsing);
                    res.addProperty("finalUsing", player.isUsingItem());
                    res.addProperty("useRemainingTicks", player.getUseItemRemainingTicks());
                    res.add("itemBefore", use.itemBefore);
                    res.add("itemAfter", itemObj(afterStack, use.hand == InteractionHand.OFF_HAND ? 45 : player.getInventory().selected));
                    use.future.complete(res);
                }
            }
        }
    }

    /* ----------------------------- HTTP plumbing ---------------------------- */

    @FunctionalInterface
    private interface RouteHandler {
        JsonObject apply(JsonObject body) throws Exception;
    }

    private void handle(HttpExchange ex, RouteHandler fn) {
        try {
            String tok = ex.getRequestHeaders().getFirst("X-McAgent-Token");
            if (tok == null || !tok.equals(token)) {
                sendJson(ex, 401, errObj("UNAUTHORIZED", "Invalid or missing bridge token"));
                return;
            }
            JsonObject body = new JsonObject();
            if ("POST".equalsIgnoreCase(ex.getRequestMethod())) {
                String raw = readAll(ex.getRequestBody());
                if (raw != null && !raw.isBlank()) {
                    JsonElement el = JsonParser.parseString(raw);
                    if (el != null && el.isJsonObject()) body = el.getAsJsonObject();
                }
            }
            JsonObject res = fn.apply(body);
            int status = (res != null && res.has("ok") && !res.get("ok").getAsBoolean()) ? 400 : 200;
            sendJson(ex, status, res != null ? res : new JsonObject());
        } catch (Throwable t) {
            LOG.debug("Bridge request {} failed: {}", ex.getRequestURI(), t.toString());
            sendJson(ex, 500, errObj("BRIDGE_ERROR", t.getMessage() != null ? t.getMessage() : t.toString()));
        }
    }

    private static String readAll(InputStream in) throws IOException {
        if (in == null) return "";
        return new String(in.readAllBytes(), StandardCharsets.UTF_8);
    }

    private static void sendJson(HttpExchange ex, int status, JsonObject obj) {
        try {
            byte[] bytes = GSON.toJson(obj).getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
            ex.sendResponseHeaders(status, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        } catch (IOException ignored) {
        }
    }

    private static JsonObject errObj(String code, String message) {
        JsonObject o = new JsonObject();
        o.addProperty("ok", false);
        o.addProperty("code", code);
        o.addProperty("message", message);
        return o;
    }

    private <T> T onClientThread(Callable<T> task, long timeoutMs) throws Exception {
        Minecraft mc = Minecraft.getInstance();
        if (mc == null) throw new IllegalStateException("Minecraft instance not initialised");
        CompletableFuture<T> fut = new CompletableFuture<>();
        mc.execute(() -> {
            try {
                fut.complete(task.call());
            } catch (Throwable t) {
                fut.completeExceptionally(t);
            }
        });
        return fut.get(timeoutMs, TimeUnit.MILLISECONDS);
    }

    private void waitTicks(int ticks) {
        try {
            Thread.sleep(Math.max(50L, ticks * 55L));
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    /* ----------------------------- helpers ---------------------------------- */

    private static double r3(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }

    private static double r2(double v) {
        return Math.round(v * 100.0) / 100.0;
    }

    private static String stripNs(ResourceLocation rl) {
        if (rl == null) return null;
        return "minecraft".equals(rl.getNamespace()) ? rl.getPath() : rl.toString();
    }

    private static String blockName(Block b) {
        if (b == null) return "air";
        return stripNs(BuiltInRegistries.BLOCK.getKey(b));
    }

    private static String itemName(Item item) {
        if (item == null) return null;
        return stripNs(BuiltInRegistries.ITEM.getKey(item));
    }

    private static String entityTypeName(Entity e) {
        if (e == null) return null;
        return stripNs(BuiltInRegistries.ENTITY_TYPE.getKey(e.getType()));
    }

    private static String normalizeName(String s) {
        if (s == null) return "";
        String lower = s.trim().toLowerCase(Locale.ROOT);
        return lower.startsWith("minecraft:") ? lower.substring("minecraft:".length()) : lower;
    }

    private static JsonObject vecObj(double x, double y, double z) {
        JsonObject o = new JsonObject();
        o.addProperty("x", r3(x));
        o.addProperty("y", r3(y));
        o.addProperty("z", r3(z));
        return o;
    }

    private static JsonObject blockPosObj(BlockPos p) {
        JsonObject o = new JsonObject();
        o.addProperty("x", p.getX());
        o.addProperty("y", p.getY());
        o.addProperty("z", p.getZ());
        return o;
    }

    private static JsonObject itemObj(ItemStack stack, int slot) {
        if (stack == null || stack.isEmpty()) return null;
        JsonObject o = new JsonObject();
        o.addProperty("slot", slot);
        String name = itemName(stack.getItem());
        o.addProperty("name", name);
        o.addProperty("displayName", stack.getHoverName() != null ? stack.getHoverName().getString() : name);
        o.addProperty("count", stack.getCount());
        if (stack.isDamageableItem()) {
            o.addProperty("durabilityUsed", stack.getDamageValue());
            o.addProperty("maxDurability", stack.getMaxDamage());
        }
        return o;
    }

    private static void lookAtPoint(LocalPlayer player, double x, double y, double z) {
        Vec3 eye = player.getEyePosition();
        double dx = x - eye.x;
        double dy = y - eye.y;
        double dz = z - eye.z;
        double horiz = Math.hypot(dx, dz);
        float yaw = (float) (Math.toDegrees(Math.atan2(dz, dx)) - 90.0);
        float pitch = (float) (-Math.toDegrees(Math.atan2(dy, horiz)));
        pitch = Math.max(-90f, Math.min(90f, pitch));
        player.setYRot(yaw);
        player.setXRot(pitch);
        player.setYHeadRot(yaw);
    }

    private static Direction parseFace(String face) {
        if (face == null) return Direction.UP;
        return switch (face.trim().toLowerCase(Locale.ROOT)) {
            case "down" -> Direction.DOWN;
            case "north" -> Direction.NORTH;
            case "south" -> Direction.SOUTH;
            case "east" -> Direction.EAST;
            case "west" -> Direction.WEST;
            default -> Direction.UP;
        };
    }

    private static int getInt(JsonObject o, String key, int def) {
        if (o == null || !o.has(key) || o.get(key).isJsonNull()) return def;
        try {
            return o.get(key).getAsInt();
        } catch (Exception e) {
            return def;
        }
    }

    private static double getDouble(JsonObject o, String key, double def) {
        if (o == null || !o.has(key) || o.get(key).isJsonNull()) return def;
        try {
            return o.get(key).getAsDouble();
        } catch (Exception e) {
            return def;
        }
    }

    private static boolean getBool(JsonObject o, String key, boolean def) {
        if (o == null || !o.has(key) || o.get(key).isJsonNull()) return def;
        try {
            return o.get(key).getAsBoolean();
        } catch (Exception e) {
            return def;
        }
    }

    private static String getString(JsonObject o, String key, String def) {
        if (o == null || !o.has(key) || o.get(key).isJsonNull()) return def;
        try {
            return o.get(key).getAsString();
        } catch (Exception e) {
            return def;
        }
    }

    /* ----------------------------- state / observe -------------------------- */

    private JsonObject buildState(Minecraft mc) {
        LocalPlayer player = mc.player;
        ClientLevel level = mc.level;
        MultiPlayerGameMode gm = mc.gameMode;
        JsonObject out = new JsonObject();
        out.addProperty("ok", true);
        boolean inWorld = player != null && level != null;
        out.addProperty("inWorld", inWorld);
        if (!inWorld) {
            out.addProperty("dead", false);
            return out;
        }
        out.addProperty("dead", !player.isAlive() || player.getHealth() <= 0f);
        out.addProperty("uuid", player.getUUID().toString());
        out.addProperty("username", player.getGameProfile() != null ? player.getGameProfile().getName() : player.getName().getString());
        out.add("position", vecObj(player.getX(), player.getY(), player.getZ()));
        out.add("blockPosition", blockPosObj(player.blockPosition()));
        out.addProperty("yawDeg", r2(player.getYRot()));
        out.addProperty("pitchDeg", r2(player.getXRot()));
        Vec3 vel = player.getDeltaMovement();
        out.add("velocity", vecObj(vel.x, vel.y, vel.z));
        out.addProperty("onGround", player.onGround());
        out.addProperty("health", r2(player.getHealth()));
        out.addProperty("food", player.getFoodData().getFoodLevel());
        out.addProperty("foodSaturation", r2(player.getFoodData().getSaturationLevel()));
        int airBubbles = Math.max(0, Math.min(20, Math.round(player.getAirSupply() / 15.0f)));
        out.addProperty("oxygen", airBubbles);
        out.addProperty("isInLava", player.isInLava());
        out.addProperty("isInWater", player.isInWater());

        JsonObject exp = new JsonObject();
        exp.addProperty("level", player.experienceLevel);
        exp.addProperty("points", player.totalExperience);
        exp.addProperty("progress", r3(player.experienceProgress));
        out.add("experience", exp);

        JsonObject game = new JsonObject();
        GameType mode = gm != null ? gm.getPlayerMode() : null;
        game.addProperty("gameMode", mode != null ? mode.getName() : null);
        String dim = level.dimension() != null ? stripNs(level.dimension().location()) : null;
        game.addProperty("dimension", dim);
        game.addProperty("difficulty", level.getDifficulty() != null ? level.getDifficulty().getKey() : null);
        game.addProperty("hardcore", level.getLevelData() != null && level.getLevelData().isHardcore());
        out.add("game", game);

        long dayTime = level.getDayTime();
        long timeOfDay = dayTime % 24000L;
        if (timeOfDay < 0) timeOfDay += 24000L;
        JsonObject time = new JsonObject();
        time.addProperty("age", level.getGameTime());
        time.addProperty("timeOfDay", timeOfDay);
        time.addProperty("day", dayTime / 24000L);
        time.addProperty("isDay", timeOfDay < 13000L);
        out.add("time", time);

        JsonObject weather = new JsonObject();
        weather.addProperty("isRaining", level.isRaining());
        weather.addProperty("thunderState", r3(level.getThunderLevel(1.0f)));
        out.add("weather", weather);

        int selected = player.getInventory().selected;
        out.addProperty("quickBarSlot", selected);
        JsonObject held = itemObj(player.getMainHandItem(), selected);
        out.add("heldItem", held != null ? held : JsonNull.INSTANCE);

        out.addProperty("entityCount", level.getEntityCount());
        JsonArray playersArr = new JsonArray();
        ClientPacketListener conn = mc.getConnection();
        int playerCount = 0;
        if (conn != null) {
            Collection<PlayerInfo> online = conn.getOnlinePlayers();
            playerCount = online.size();
            int n = 0;
            for (PlayerInfo pi : online) {
                if (n++ >= 30) break;
                JsonObject po = new JsonObject();
                po.addProperty("name", pi.getProfile() != null ? pi.getProfile().getName() : "unknown");
                po.addProperty("ping", pi.getLatency());
                playersArr.add(po);
            }
        }
        out.addProperty("playerCount", playerCount);
        out.add("players", playersArr);

        AbstractContainerMenu menu = player.containerMenu;
        boolean hasContainer = menu != null && menu != player.inventoryMenu;
        out.addProperty("hasOpenContainer", hasContainer);
        if (mc.screen != null) {
            out.addProperty("screen", mc.screen.getClass().getSimpleName());
        } else {
            out.add("screen", JsonNull.INSTANCE);
        }
        return out;
    }

    private JsonObject buildInventory(LocalPlayer player) {
        Inventory inv = player.getInventory();
        JsonArray itemsArr = new JsonArray();
        Map<String, Integer> counts = new LinkedHashMap<>();
        int totalCount = 0;
        int emptySlots = 0;
        // Hotbar 0..8, main 9..35 -> map to InventoryMenu slot indices for compatibility (hotbar 36..44, main 9..35)
        for (int i = 0; i < inv.items.size(); i++) {
            ItemStack st = inv.items.get(i);
            if (st.isEmpty()) {
                emptySlots++;
                continue;
            }
            int menuSlot = (i < 9) ? (36 + i) : i;
            JsonObject io = itemObj(st, menuSlot);
            io.addProperty("invSlot", i);
            itemsArr.add(io);
            String name = itemName(st.getItem());
            counts.put(name, counts.getOrDefault(name, 0) + st.getCount());
            totalCount += st.getCount();
        }
        JsonArray armorArr = new JsonArray();
        for (int i = 0; i < inv.armor.size(); i++) {
            ItemStack st = inv.armor.get(i);
            if (!st.isEmpty()) {
                // armor[0]=feet(8), armor[1]=legs(7), armor[2]=chest(6), armor[3]=head(5)
                int menuSlot = 8 - i;
                JsonObject io = itemObj(st, menuSlot);
                io.addProperty("armorIndex", i);
                armorArr.add(io);
            }
        }
        ItemStack off = player.getOffhandItem();
        JsonObject offObj = itemObj(off, 45);
        if (offObj != null) {
            itemsArr.add(offObj);
            String name = itemName(off.getItem());
            counts.put(name, counts.getOrDefault(name, 0) + off.getCount());
            totalCount += off.getCount();
        }

        JsonObject countsObj = new JsonObject();
        for (Map.Entry<String, Integer> e : counts.entrySet()) {
            countsObj.addProperty(e.getKey(), e.getValue());
        }
        JsonObject out = new JsonObject();
        out.addProperty("ok", true);
        out.addProperty("selectedSlot", inv.selected);
        JsonObject mainHand = itemObj(player.getMainHandItem(), 36 + inv.selected);
        out.add("mainHand", mainHand != null ? mainHand : JsonNull.INSTANCE);
        out.add("offHand", offObj != null ? offObj : JsonNull.INSTANCE);
        out.add("armor", armorArr);
        out.add("items", itemsArr);
        out.add("counts", countsObj);
        out.addProperty("itemCount", totalCount);
        out.addProperty("emptySlots", emptySlots);
        return out;
    }

    private JsonObject buildNearbyBlocks(LocalPlayer player, ClientLevel level, int radius) {
        BlockPos base = player.blockPosition();
        Map<String, Integer> counts = new HashMap<>();
        Map<String, double[]> nearest = new HashMap<>(); // [x, y, z, dist]
        int scanned = 0;
        int nonAir = 0;
        int r2 = radius * radius;
        BlockPos.MutableBlockPos mpos = new BlockPos.MutableBlockPos();
        for (int dx = -radius; dx <= radius; dx++) {
            for (int dy = -radius; dy <= radius; dy++) {
                for (int dz = -radius; dz <= radius; dz++) {
                    int d2 = dx * dx + dy * dy + dz * dz;
                    if (d2 > r2) continue;
                    scanned++;
                    mpos.set(base.getX() + dx, base.getY() + dy, base.getZ() + dz);
                    BlockState st = level.getBlockState(mpos);
                    if (st == null || st.isAir()) continue;
                    String name = blockName(st.getBlock());
                    if (name == null || name.equals("air") || name.equals("cave_air") || name.equals("void_air")) continue;
                    nonAir++;
                    counts.put(name, counts.getOrDefault(name, 0) + 1);
                    double dist = Math.sqrt(d2);
                    double[] prev = nearest.get(name);
                    if (prev == null || dist < prev[3]) {
                        nearest.put(name, new double[] { mpos.getX(), mpos.getY(), mpos.getZ(), dist });
                    }
                }
            }
        }
        List<Map.Entry<String, Integer>> sorted = new ArrayList<>(counts.entrySet());
        sorted.sort((a, b) -> Integer.compare(b.getValue(), a.getValue()));
        JsonObject countsObj = new JsonObject();
        int limit = Math.min(40, sorted.size());
        for (int i = 0; i < limit; i++) {
            countsObj.addProperty(sorted.get(i).getKey(), sorted.get(i).getValue());
        }
        JsonObject nearestObj = new JsonObject();
        for (Map.Entry<String, double[]> e : nearest.entrySet()) {
            JsonObject p = new JsonObject();
            p.addProperty("x", (int) e.getValue()[0]);
            p.addProperty("y", (int) e.getValue()[1]);
            p.addProperty("z", (int) e.getValue()[2]);
            p.addProperty("distance", r2(e.getValue()[3]));
            nearestObj.add(e.getKey(), p);
        }
        JsonObject out = new JsonObject();
        out.addProperty("radius", radius);
        out.add("origin", blockPosObj(base));
        out.addProperty("scanned", scanned);
        out.addProperty("nonAir", nonAir);
        out.add("counts", countsObj);
        out.add("nearest", nearestObj);
        out.addProperty("truncated", sorted.size() > 40);
        return out;
    }

    private JsonObject buildNearbyEntities(LocalPlayer player, ClientLevel level, int radius, int limit) {
        Vec3 self = player.position();
        List<JsonObject> list = new ArrayList<>();
        for (Entity e : level.entitiesForRendering()) {
            if (e == null || e == player) continue;
            double dist = e.position().distanceTo(self);
            if (dist > radius) continue;
            JsonObject eo = new JsonObject();
            eo.addProperty("id", e.getId());
            String typeName = entityTypeName(e);
            eo.addProperty("type", e instanceof Player ? "player" : (e instanceof ItemEntity ? "object" : (e instanceof LivingEntity ? "mob" : "other")));
            eo.addProperty("name", typeName);
            eo.addProperty("displayName", e.getDisplayName() != null ? e.getDisplayName().getString() : typeName);
            if (e instanceof Player p) {
                eo.addProperty("username", p.getGameProfile() != null ? p.getGameProfile().getName() : p.getName().getString());
                eo.addProperty("player", true);
            } else {
                eo.add("username", JsonNull.INSTANCE);
            }
            if (e instanceof ItemEntity ie) {
                ItemStack st = ie.getItem();
                if (st != null && !st.isEmpty()) {
                    eo.addProperty("itemName", itemName(st.getItem()));
                    eo.addProperty("itemCount", st.getCount());
                }
            }
            eo.add("position", vecObj(e.getX(), e.getY(), e.getZ()));
            eo.addProperty("distance", r2(dist));
            if (e instanceof LivingEntity le) {
                eo.addProperty("health", r2(le.getHealth()));
            }
            list.add(eo);
        }
        list.sort(Comparator.comparingDouble(a -> a.get("distance").getAsDouble()));
        JsonArray arr = new JsonArray();
        int n = Math.min(limit, list.size());
        for (int i = 0; i < n; i++) arr.add(list.get(i));
        JsonObject out = new JsonObject();
        out.addProperty("radius", radius);
        out.addProperty("total", list.size());
        out.add("entities", arr);
        out.addProperty("truncated", list.size() > limit);
        return out;
    }

    private JsonArray recentChat(int limit) {
        JsonArray arr = new JsonArray();
        if (limit <= 0) return arr;
        synchronized (chatLock) {
            int skip = Math.max(0, chatRing.size() - limit);
            int idx = 0;
            for (JsonObject entry : chatRing) {
                if (idx++ >= skip) arr.add(entry.deepCopy());
            }
        }
        return arr;
    }

    private JsonObject buildContainer(Minecraft mc) {
        LocalPlayer player = mc.player;
        JsonObject out = new JsonObject();
        out.addProperty("ok", true);
        if (player == null) {
            out.addProperty("open", false);
            out.add("screen", JsonNull.INSTANCE);
            return out;
        }
        AbstractContainerMenu menu = player.containerMenu;
        boolean isPlayerInv = (menu == null || menu == player.inventoryMenu);
        out.addProperty("open", !isPlayerInv);
        out.addProperty("isPlayerInventory", isPlayerInv);
        if (menu == null) {
            out.add("screen", JsonNull.INSTANCE);
            return out;
        }
        String menuType = "minecraft:player_inventory";
        if (!isPlayerInv) {
            try {
                ResourceLocation rl = BuiltInRegistries.MENU.getKey(menu.getType());
                if (rl != null) menuType = rl.toString();
            } catch (Throwable ignored) {
                menuType = menu.getClass().getSimpleName();
            }
        }
        out.addProperty("screen", isPlayerInv ? null : menuType);
        out.addProperty("menuType", menuType);
        out.addProperty("windowId", menu.containerId);
        out.addProperty("title", mc.screen != null && mc.screen.getTitle() != null ? mc.screen.getTitle().getString() : null);

        JsonArray slotsArr = new JsonArray();
        int containerSlots = 0;
        Inventory playerInv = player.getInventory();
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot sl = menu.slots.get(i);
            boolean isPlayerSlot = sl.container == playerInv;
            if (!isPlayerInv && !isPlayerSlot) containerSlots++;
            JsonObject so = new JsonObject();
            so.addProperty("index", i);
            so.addProperty("containerSlot", sl.getContainerSlot());
            so.addProperty("isPlayerSlot", isPlayerSlot);
            ItemStack st = sl.getItem();
            if (st != null && !st.isEmpty()) {
                so.add("item", itemObj(st, i));
            } else {
                so.addProperty("empty", true);
            }
            slotsArr.add(so);
        }
        out.addProperty("containerSlotCount", containerSlots);
        out.addProperty("totalSlots", menu.slots.size());
        out.add("slots", slotsArr);
        ItemStack carried = menu.getCarried();
        JsonObject carriedObj = itemObj(carried, -1);
        out.add("carried", carriedObj != null ? carriedObj : JsonNull.INSTANCE);
        out.addProperty("selectedSlot", playerInv.selected);
        return out;
    }

    /* ----------------------------- route handlers --------------------------- */

    private JsonObject handleHealth(JsonObject body) throws Exception {
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            JsonObject o = new JsonObject();
            o.addProperty("ok", true);
            o.addProperty("modId", BaritoneBridgeMod.MOD_ID);
            o.addProperty("version", BaritoneBridgeMod.VERSION);
            o.addProperty("port", port);
            o.addProperty("warmupStatus", BaritoneBridgeMod.getStatus());
            o.addProperty("warmupError", BaritoneBridgeMod.getError());
            o.addProperty("inWorld", mc.player != null && mc.level != null);
            o.addProperty("playerName", mc.player != null ? mc.player.getName().getString() : null);
            return o;
        }, 5000);
    }

    private JsonObject handleState(JsonObject body) throws Exception {
        return onClientThread(() -> buildState(Minecraft.getInstance()), 5000);
    }

    private JsonObject handleInventory(JsonObject body) throws Exception {
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.player == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
            return buildInventory(mc.player);
        }, 5000);
    }

    private JsonObject handleObserve(JsonObject body) throws Exception {
        int radius = Math.max(2, Math.min(16, getInt(body, "radius", 8)));
        int entityRadius = Math.max(1, Math.min(64, getInt(body, "entityRadius", 16)));
        boolean includeBlocks = getBool(body, "includeBlocks", true);
        boolean includeEntities = getBool(body, "includeEntities", true);
        boolean includeInventory = getBool(body, "includeInventory", true);
        int chatLimit = Math.max(0, Math.min(50, getInt(body, "chatLimit", 5)));
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.player == null || mc.level == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
            JsonObject out = new JsonObject();
            out.addProperty("ok", true);
            out.addProperty("observedAt", Instant.now().toString());
            out.add("state", buildState(mc));
            if (includeBlocks) out.add("nearbyBlocks", buildNearbyBlocks(mc.player, mc.level, radius));
            if (includeEntities) out.add("nearbyEntities", buildNearbyEntities(mc.player, mc.level, entityRadius, 30));
            if (includeInventory) out.add("inventory", buildInventory(mc.player));
            if (chatLimit > 0) out.add("chat", recentChat(chatLimit));
            return out;
        }, 10000);
    }

    private record FoundBlock(int x, int y, int z, int distanceSq, String name) {}
    // Preserve the old stable ordering of equidistant blocks (dx, dy, dz scan).
    private static final Comparator<FoundBlock> NEAREST = Comparator.comparingInt(FoundBlock::distanceSq)
        .thenComparingInt(FoundBlock::x).thenComparingInt(FoundBlock::y).thenComparingInt(FoundBlock::z);

    private JsonObject handleFindBlocks(JsonObject body) throws Exception {
        int radius = Math.max(1, Math.min(64, getInt(body, "radius", 24)));
        int maxCount = Math.max(1, Math.min(256, getInt(body, "maxCount", 32)));
        Set<String> targets = new HashSet<>();
        if (body.has("blocks") && body.get("blocks").isJsonArray()) {
            for (JsonElement el : body.getAsJsonArray("blocks")) {
                if (el.isJsonPrimitive()) targets.add(normalizeName(el.getAsString()));
            }
        } else if (body.has("block") && body.get("block").isJsonPrimitive()) {
            targets.add(normalizeName(body.get("block").getAsString()));
        }
        if (targets.isEmpty()) return errObj("INVALID_ARGS", "blocks array or block string is required");
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.player == null || mc.level == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
            BlockPos base = mc.player.blockPosition();
            ClientLevel level = mc.level;
            int r2 = radius * radius;
            PriorityQueue<FoundBlock> closest = new PriorityQueue<>(maxCount, NEAREST.reversed());
            Map<Block, String> names = new IdentityHashMap<>();
            int total = 0;
            BlockPos.MutableBlockPos mpos = new BlockPos.MutableBlockPos();
            for (int dx = -radius; dx <= radius; dx++) {
                for (int dy = -radius; dy <= radius; dy++) {
                    int xy2 = dx * dx + dy * dy;
                    if (xy2 > r2) continue;
                    int zLimit = (int) Math.sqrt(r2 - xy2);
                    for (int dz = -zLimit; dz <= zLimit; dz++) {
                        mpos.set(base.getX() + dx, base.getY() + dy, base.getZ() + dz);
                        BlockState st = level.getBlockState(mpos);
                        if (st == null || st.isAir()) continue;
                        String name = names.computeIfAbsent(st.getBlock(), AgentBridgeServer::blockName);
                        if (!targets.contains(name)) continue;
                        total++;
                        int d2 = xy2 + dz * dz;
                        if (closest.size() == maxCount) {
                            if (d2 >= closest.peek().distanceSq()) continue;
                            closest.poll();
                        }
                        closest.offer(new FoundBlock(mpos.getX(), mpos.getY(), mpos.getZ(), d2, name));
                    }
                }
            }
            List<FoundBlock> found = new ArrayList<>(closest);
            found.sort(NEAREST);
            JsonArray arr = new JsonArray();
            for (FoundBlock f : found) {
                JsonObject b = new JsonObject();
                b.addProperty("x", f.x());
                b.addProperty("y", f.y());
                b.addProperty("z", f.z());
                b.addProperty("name", f.name());
                b.addProperty("distance", r2(Math.sqrt(f.distanceSq())));
                arr.add(b);
            }
            JsonObject out = new JsonObject();
            out.addProperty("ok", true);
            out.add("origin", blockPosObj(base));
            out.addProperty("radius", radius);
            out.addProperty("total", total);
            out.addProperty("truncated", total > found.size());
            out.add("blocks", arr);
            return out;
        }, 12000);
    }

    private JsonObject handleBlocksAt(JsonObject body) throws Exception {
        List<BlockPos> positions = new ArrayList<>();
        if (body.has("positions") && body.get("positions").isJsonArray()) {
            for (JsonElement el : body.getAsJsonArray("positions")) {
                if (!el.isJsonObject()) continue;
                JsonObject po = el.getAsJsonObject();
                if (po.has("x") && po.has("y") && po.has("z")) {
                    positions.add(new BlockPos((int) Math.floor(po.get("x").getAsDouble()), (int) Math.floor(po.get("y").getAsDouble()), (int) Math.floor(po.get("z").getAsDouble())));
                }
            }
        } else if (body.has("x") && body.has("y") && body.has("z")) {
            positions.add(new BlockPos((int) Math.floor(body.get("x").getAsDouble()), (int) Math.floor(body.get("y").getAsDouble()), (int) Math.floor(body.get("z").getAsDouble())));
        }
        if (positions.isEmpty()) return errObj("INVALID_ARGS", "positions[] or x,y,z required");
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.level == null) return errObj("NOT_IN_WORLD", "Not in a world");
            JsonArray arr = new JsonArray();
            for (BlockPos pos : positions) {
                BlockState st = mc.level.getBlockState(pos);
                boolean loaded = mc.level.hasChunkAt(pos);
                JsonObject bo = blockPosObj(pos);
                String name = st != null ? blockName(st.getBlock()) : "air";
                bo.addProperty("name", name);
                bo.addProperty("loaded", loaded);
                bo.addProperty("known", loaded);
                boolean isAir = st == null || st.isAir();
                boolean replaceable = isAir || st.canBeReplaced();
                boolean solid = !isAir && !replaceable && !st.getCollisionShape(mc.level, pos).isEmpty();
                bo.addProperty("isAir", isAir);
                bo.addProperty("replaceable", replaceable);
                bo.addProperty("solid", solid);
                bo.addProperty("boundingBox", solid ? "block" : "empty");
                arr.add(bo);
            }
            JsonObject out = new JsonObject();
            out.addProperty("ok", true);
            out.add("blocks", arr);
            return out;
        }, 5000);
    }

    /**
     * Read a bounded voxel box for the project-owned path planner. The route is
     * intentionally separate from /observe because a planner needs exact
     * coordinates, including air cells, and must be able to treat an omitted
     * cell as unknown instead of silently treating it as empty.
     */
    private JsonObject handleBlocksBox(JsonObject body) throws Exception {
        if (!body.has("minX") || !body.has("maxX") || !body.has("minY") || !body.has("maxY")
            || !body.has("minZ") || !body.has("maxZ")) {
            return errObj("INVALID_ARGS", "minX, maxX, minY, maxY, minZ and maxZ are required");
        }
        int minX = (int) Math.floor(body.get("minX").getAsDouble());
        int maxX = (int) Math.floor(body.get("maxX").getAsDouble());
        int minY = (int) Math.floor(body.get("minY").getAsDouble());
        int maxY = (int) Math.floor(body.get("maxY").getAsDouble());
        int minZ = (int) Math.floor(body.get("minZ").getAsDouble());
        int maxZ = (int) Math.floor(body.get("maxZ").getAsDouble());
        if (maxX < minX || maxY < minY || maxZ < minZ) return errObj("INVALID_ARGS", "box maxima must be >= minima");
        long volume = (long) (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
        if (volume > 32000L) return errObj("INVALID_ARGS", "voxel box is too large (maximum 32000 cells)");
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.level == null) return errObj("NOT_IN_WORLD", "Not in a world");
            JsonArray arr = new JsonArray();
            BlockPos.MutableBlockPos pos = new BlockPos.MutableBlockPos();
            for (int x = minX; x <= maxX; x++) {
                for (int y = minY; y <= maxY; y++) {
                    for (int z = minZ; z <= maxZ; z++) {
                        pos.set(x, y, z);
                        BlockState st = mc.level.getBlockState(pos);
                        boolean loaded = mc.level.hasChunkAt(pos);
                        JsonObject bo = blockPosObj(pos);
                        String name = st != null ? blockName(st.getBlock()) : "air";
                        bo.addProperty("name", name);
                        bo.addProperty("loaded", loaded);
                        bo.addProperty("known", loaded);
                        boolean isAir = st == null || st.isAir();
                        boolean replaceable = isAir || st.canBeReplaced();
                        boolean solid = !isAir && !replaceable && !st.getCollisionShape(mc.level, pos).isEmpty();
                        bo.addProperty("isAir", isAir);
                        bo.addProperty("replaceable", replaceable);
                        bo.addProperty("solid", solid);
                        bo.addProperty("boundingBox", solid ? "block" : "empty");
                        arr.add(bo);
                    }
                }
            }
            JsonObject out = new JsonObject();
            out.addProperty("ok", true);
            out.addProperty("minX", minX);
            out.addProperty("maxX", maxX);
            out.addProperty("minY", minY);
            out.addProperty("maxY", maxY);
            out.addProperty("minZ", minZ);
            out.addProperty("maxZ", maxZ);
            out.addProperty("volume", volume);
            out.add("blocks", arr);
            return out;
        }, 12000);
    }

    private JsonObject handleContainer(JsonObject body) throws Exception {
        return onClientThread(() -> buildContainer(Minecraft.getInstance()), 5000);
    }

    private JsonObject handleContainerClick(JsonObject body) throws Exception {
        int slot = getInt(body, "slot", -1);
        int button = getInt(body, "button", 0);
        String modeStr = getString(body, "mode", "left").toLowerCase(Locale.ROOT);
        if (slot < 0 && !modeStr.equals("throw")) return errObj("INVALID_ARGS", "slot >= 0 is required");

        ClickType clickType = switch (modeStr) {
            case "shift", "quick_move" -> ClickType.QUICK_MOVE;
            case "number_key", "swap" -> ClickType.SWAP;
            case "throw" -> ClickType.THROW;
            case "clone" -> ClickType.CLONE;
            case "pickup_all" -> ClickType.PICKUP_ALL;
            default -> ClickType.PICKUP;
        };
        int btn = "right".equals(modeStr) ? 1 : button;

        JsonObject clickRes = onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.player == null || mc.gameMode == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
            AbstractContainerMenu menu = mc.player.containerMenu;
            if (menu == null) return errObj("ACTION_FAILED", "No container menu available");
            if (slot >= menu.slots.size()) {
                return errObj("INVALID_ARGS", "Slot " + slot + " out of range (0.." + (menu.slots.size() - 1) + ")");
            }
            mc.gameMode.handleInventoryMouseClick(menu.containerId, slot, btn, clickType, mc.player);
            JsonObject ok = new JsonObject();
            ok.addProperty("ok", true);
            return ok;
        }, 5000);
        if (!clickRes.get("ok").getAsBoolean()) return clickRes;
        waitTicks(2);
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            JsonObject res = new JsonObject();
            res.addProperty("ok", true);
            res.addProperty("clicked", true);
            res.addProperty("slot", slot);
            res.addProperty("button", btn);
            res.addProperty("mode", modeStr);
            res.add("container", buildContainer(mc));
            if (mc.player != null) res.add("inventory", buildInventory(mc.player));
            return res;
        }, 5000);
    }

    private JsonObject handleContainerClose(JsonObject body) throws Exception {
        JsonObject res = onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.player == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
            mc.player.closeContainer();
            JsonObject o = new JsonObject();
            o.addProperty("ok", true);
            o.addProperty("closed", true);
            return o;
        }, 5000);
        waitTicks(2);
        return res;
    }

    private JsonObject handleLook(JsonObject body) throws Exception {
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.player == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
            LocalPlayer p = mc.player;
            float prevYaw = p.getYRot();
            float prevPitch = p.getXRot();
            if (body.has("x") && body.has("y") && body.has("z")
                && !body.get("x").isJsonNull() && !body.get("y").isJsonNull() && !body.get("z").isJsonNull()) {
                lookAtPoint(p, body.get("x").getAsDouble(), body.get("y").getAsDouble(), body.get("z").getAsDouble());
            } else if (body.has("yaw") || body.has("pitch")) {
                float yaw = body.has("yaw") && !body.get("yaw").isJsonNull() ? (float) body.get("yaw").getAsDouble() : prevYaw;
                float pitch = body.has("pitch") && !body.get("pitch").isJsonNull() ? (float) body.get("pitch").getAsDouble() : prevPitch;
                pitch = Math.max(-90f, Math.min(90f, pitch));
                p.setYRot(yaw);
                p.setXRot(pitch);
                p.setYHeadRot(yaw);
            } else {
                return errObj("INVALID_ARGS", "Provide yaw/pitch (degrees) or x,y,z");
            }
            JsonObject res = new JsonObject();
            res.addProperty("ok", true);
            res.addProperty("previousYawDeg", r2(prevYaw));
            res.addProperty("previousPitchDeg", r2(prevPitch));
            res.addProperty("yawDeg", r2(p.getYRot()));
            res.addProperty("pitchDeg", r2(p.getXRot()));
            res.add("state", buildState(mc));
            return res;
        }, 5000);
    }

    private JsonObject handleInteract(JsonObject body) throws Exception {
        String action = getString(body, "action", "").toLowerCase(Locale.ROOT);
        switch (action) {
            case "cancel_dig" -> {
                String id = getString(body, "taskId", "");
                return onClientThread(() -> {
                    ActiveDig dig = activeDig;
                    if (dig != null && !id.isEmpty() && id.equals(dig.taskId)) {
                        activeDig = null;
                        MultiPlayerGameMode gm = Minecraft.getInstance().gameMode;
                        if (gm != null) gm.stopDestroyBlock();
                        dig.future.complete(errObj("CANCELLED", "Selection mining cancelled"));
                    }
                    JsonObject res = new JsonObject();
                    res.addProperty("ok", true);
                    return res;
                }, 5000);
            }
            case "switch_hotbar" -> {
                int slot = Math.max(0, Math.min(8, getInt(body, "slot", 0)));
                return onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
                    mc.player.getInventory().selected = slot;
                    JsonObject res = new JsonObject();
                    res.addProperty("ok", true);
                    res.addProperty("action", action);
                    res.addProperty("slot", slot);
                    JsonObject held = itemObj(mc.player.getMainHandItem(), 36 + slot);
                    res.add("heldItem", held != null ? held : JsonNull.INSTANCE);
                    res.add("state", buildState(mc));
                    return res;
                }, 5000);
            }
            case "respawn" -> {
                onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player != null) mc.player.respawn();
                    return true;
                }, 5000);
                waitTicks(4);
                return onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    JsonObject res = new JsonObject();
                    res.addProperty("ok", true);
                    res.addProperty("action", action);
                    res.addProperty("respawned", true);
                    res.add("state", buildState(mc));
                    return res;
                }, 5000);
            }
            case "drop_item" -> {
                int requestedCount = getInt(body, "count", -1);
                boolean all = getBool(body, "all", false) && requestedCount <= 0;
                int optSlot = getInt(body, "slot", -1);
                JsonObject res = onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
                    if (optSlot >= 0 && optSlot <= 8) mc.player.getInventory().selected = optSlot;
                    else if (optSlot >= 36 && optSlot <= 44) mc.player.getInventory().selected = optSlot - 36;
                    ItemStack before = mc.player.getMainHandItem().copy();
                    if (before.isEmpty()) return errObj("ACTION_FAILED", "No item held to drop");
                    int count = all
                        ? before.getCount()
                        : (requestedCount > 0 ? Math.min(requestedCount, before.getCount()) : 1);
                    if (all) mc.player.drop(true);
                    else if (count <= 1) mc.player.drop(false);
                    else {
                        // Vanilla Player.drop(boolean) only drops one unit unless
                        // true (whole stack). Repeat for the exact requested count
                        // so mc_inventory/count never discards extra items.
                        for (int i = 0; i < count; i++) mc.player.drop(false);
                    }
                    JsonObject o = new JsonObject();
                    o.addProperty("ok", true);
                    o.addProperty("action", action);
                    o.addProperty("dropped", true);
                    o.addProperty("all", all);
                    o.addProperty("count", count);
                    o.addProperty("droppedCount", count);
                    o.add("itemBefore", itemObj(before, 36 + mc.player.getInventory().selected));
                    return o;
                }, 5000);
                if (!res.get("ok").getAsBoolean()) return res;
                waitTicks(2);
                return onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player != null) {
                        JsonObject after = itemObj(mc.player.getMainHandItem(), 36 + mc.player.getInventory().selected);
                        res.add("heldItemAfter", after != null ? after : JsonNull.INSTANCE);
                        res.add("state", buildState(mc));
                    }
                    return res;
                }, 5000);
            }
            case "use_item" -> {
                boolean offhand = getBool(body, "offhand", false);
                int holdTicks = Math.max(0, Math.min(600, getInt(body, "holdTicks", 0)));
                InteractionHand hand = offhand ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND;
                CompletableFuture<JsonObject> fut = onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player == null || mc.gameMode == null) {
                        return CompletableFuture.completedFuture(errObj("NOT_IN_WORLD", "Player is not in a world"));
                    }
                    ItemStack stack = offhand ? mc.player.getOffhandItem() : mc.player.getMainHandItem();
                    if (stack.isEmpty()) {
                        return CompletableFuture.completedFuture(errObj("ACTION_FAILED", "No item held; nothing to use"));
                    }
                    JsonObject before = itemObj(stack.copy(), offhand ? 45 : 36 + mc.player.getInventory().selected);
                    // Prefer the same native path as a real right-click. It
                    // handles the current hit result, hand selection and item
                    // prediction before the bridge keeps the use active.
                    boolean nativeStarted = startVanillaUse(mc);
                    var useResult = nativeStarted
                        ? InteractionResult.CONSUME
                        : mc.gameMode.useItem(mc.player, hand);
                    if (!mc.player.isUsingItem()) mc.player.startUsingItem(hand);
                    if (holdTicks <= 0) {
                        JsonObject res = new JsonObject();
                        res.addProperty("ok", true);
                        res.addProperty("action", action);
                        res.addProperty("used", true);
                        res.addProperty("holdTicks", 0);
                        res.addProperty("interactionResult", useResult == null ? "null" : useResult.name());
                        res.add("itemBefore", before);
                        ItemStack after = offhand ? mc.player.getOffhandItem() : mc.player.getMainHandItem();
                        JsonObject afterObj = itemObj(after, offhand ? 45 : 36 + mc.player.getInventory().selected);
                        res.add("itemAfter", afterObj != null ? afterObj : JsonNull.INSTANCE);
                        return CompletableFuture.completedFuture(res);
                    }
                    ActiveUse u = new ActiveUse(hand, holdTicks, before, useResult == null ? "null" : useResult.name(), nativeStarted);
                    activeUse = u;
                    return u.future;
                }, 5000);
                JsonObject res = fut.get(Math.max(5000L, holdTicks * 70L + 5000L), TimeUnit.MILLISECONDS);
                if (res.get("ok").getAsBoolean()) {
                    waitTicks(2);
                    JsonObject st = onClientThread(() -> buildState(Minecraft.getInstance()), 5000);
                    res.add("state", st);
                }
                return res;
            }
            case "use_block" -> {
                if (!body.has("x") || !body.has("y") || !body.has("z")) return errObj("INVALID_ARGS", "x, y, z required");
                BlockPos target = new BlockPos((int) Math.floor(body.get("x").getAsDouble()), (int) Math.floor(body.get("y").getAsDouble()), (int) Math.floor(body.get("z").getAsDouble()));
                String requestedFace = getString(body, "face", "");
                Direction face = requestedFace.isBlank() ? null : parseFace(requestedFace);
                JsonObject res = onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player == null || mc.level == null || mc.gameMode == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
                    BlockState st = mc.level.getBlockState(target);
                    JsonObject itemBefore = itemObj(mc.player.getMainHandItem().copy(), 36 + mc.player.getInventory().selected);
                    Vec3 center = Vec3.atCenterOf(target);
                    double dist = mc.player.getEyePosition().distanceTo(center);
                    if (dist > MAX_REACH) return errObj("ACTION_FAILED", "Target is " + r2(dist) + " blocks away; max reach is " + MAX_REACH);
                    lookAtPoint(mc.player, center.x, center.y, center.z);
                    Direction effectiveFace = face;
                    if (effectiveFace == null) {
                        Vec3 delta = mc.player.getEyePosition().subtract(center);
                        effectiveFace = Direction.getNearest(delta.x, delta.y, delta.z);
                    }
                    Vec3 hitVec = center.add(effectiveFace.getStepX() * 0.5, effectiveFace.getStepY() * 0.5, effectiveFace.getStepZ() * 0.5);
                    InteractionResult ir = mc.gameMode.useItemOn(mc.player, InteractionHand.MAIN_HAND, new BlockHitResult(hitVec, effectiveFace, target, false));
                    mc.player.swing(InteractionHand.MAIN_HAND);
                    JsonObject o = new JsonObject();
                    o.addProperty("ok", true);
                    o.addProperty("action", action);
                    o.addProperty("used", true);
                    o.addProperty("interactionResult", ir.name());
                    o.addProperty("effectiveFace", effectiveFace.getName());
                    o.add("target", blockPosObj(target));
                    o.addProperty("block", blockName(st.getBlock()));
                    o.addProperty("distance", r3(dist));
                    o.add("itemBefore", itemBefore);
                    JsonObject itemAfter = itemObj(mc.player.getMainHandItem(), 36 + mc.player.getInventory().selected);
                    o.add("itemAfter", itemAfter != null ? itemAfter : JsonNull.INSTANCE);
                    return o;
                }, 5000);
                if (!res.get("ok").getAsBoolean()) return res;
                waitTicks(4);
                return onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    res.add("container", buildContainer(mc));
                    res.add("state", buildState(mc));
                    return res;
                }, 5000);
            }
            case "dig_block", "break_block" -> {
                if (!body.has("x") || !body.has("y") || !body.has("z")) return errObj("INVALID_ARGS", "x, y, z required");
                BlockPos target = new BlockPos((int) Math.floor(body.get("x").getAsDouble()), (int) Math.floor(body.get("y").getAsDouble()), (int) Math.floor(body.get("z").getAsDouble()));
                long timeoutMs = Math.max(500, Math.min(60000, getInt(body, "timeoutMs", 30000)));
                CompletableFuture<JsonObject> fut = onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player == null || mc.level == null || mc.gameMode == null) {
                        return CompletableFuture.completedFuture(errObj("NOT_IN_WORLD", "Player is not in a world"));
                    }
                    BlockState st = mc.level.getBlockState(target);
                    if (st.isAir()) {
                        return CompletableFuture.completedFuture(errObj("ACTION_FAILED", "Block at " + target.toShortString() + " is already air"));
                    }
                    Vec3 center = Vec3.atCenterOf(target);
                    double dist = mc.player.getEyePosition().distanceTo(center);
                    if (dist > MAX_REACH) {
                        return CompletableFuture.completedFuture(errObj("ACTION_FAILED", "Target is " + r2(dist) + " blocks away; max reach is " + MAX_REACH));
                    }
                    Vec3 delta = mc.player.getEyePosition().subtract(center);
                    Direction face = Direction.getNearest(delta.x, delta.y, delta.z);
                    if (activeDig != null && !activeDig.future.isDone()) {
                        return CompletableFuture.completedFuture(errObj("ACTION_FAILED", "Another dig is already in progress"));
                    }
                    String expected = normalizeName(getString(body, "expectedBlock", ""));
                    String actual = blockName(st.getBlock());
                    if (!expected.isEmpty() && !expected.equals(actual)) {
                        return CompletableFuture.completedFuture(errObj("ACTION_FAILED", "Target changed, expected " + expected + " but found " + actual));
                    }
                    ActiveDig dig = new ActiveDig(target, face, actual, timeoutMs, getString(body, "taskId", ""));
                    activeDig = dig;
                    return dig.future;
                }, 5000);
                JsonObject res = fut.get(timeoutMs + 5000L, TimeUnit.MILLISECONDS);
                if (res.get("ok").getAsBoolean()) {
                    res.add("state", onClientThread(() -> buildState(Minecraft.getInstance()), 5000));
                }
                return res;
            }
            case "place_block" -> {
                if (!body.has("x") || !body.has("y") || !body.has("z")) return errObj("INVALID_ARGS", "x, y, z required");
                BlockPos target = new BlockPos((int) Math.floor(body.get("x").getAsDouble()), (int) Math.floor(body.get("y").getAsDouble()), (int) Math.floor(body.get("z").getAsDouble()));
                Direction face = parseFace(getString(body, "face", "up"));
                final BlockState[] beforeHolder = new BlockState[1];
                JsonObject res = onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player == null || mc.level == null || mc.gameMode == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
                    ItemStack held = mc.player.getMainHandItem();
                    if (held.isEmpty()) return errObj("ACTION_FAILED", "No block item held in main hand");
                    BlockPos support = target.relative(face.getOpposite());
                    BlockState supState = mc.level.getBlockState(support);
                    if (supState.isAir() || supState.canBeReplaced()) {
                        return errObj("ACTION_FAILED", "Support block at " + support.toShortString() + " is missing or replaceable (" + blockName(supState.getBlock()) + ")");
                    }
                    BlockState destState = mc.level.getBlockState(target);
                    if (!destState.isAir() && !destState.canBeReplaced()) {
                        return errObj("ACTION_FAILED", "Target at " + target.toShortString() + " is occupied by " + blockName(destState.getBlock()));
                    }
                    if (held.getItem() instanceof BlockItem blockItem) {
                        BlockState placingState = blockItem.getBlock().defaultBlockState();
                        if (!placingState.getCollisionShape(mc.level, target).isEmpty() && mc.player.getBoundingBox().intersects(new AABB(target))) {
                            return errObj("ACTION_FAILED", "Cannot place block at " + target.toShortString() + ": player overlaps placement footprint");
                        }
                    }
                    beforeHolder[0] = destState;
                    Vec3 targetCenter = Vec3.atCenterOf(target);
                    double dist = mc.player.getEyePosition().distanceTo(targetCenter);
                    if (dist > MAX_REACH) return errObj("ACTION_FAILED", "Target is " + r2(dist) + " blocks away; max reach is " + MAX_REACH);
                    Vec3 hitVec = Vec3.atCenterOf(support).add(face.getStepX() * 0.5, face.getStepY() * 0.5, face.getStepZ() * 0.5);
                    lookAtPoint(mc.player, hitVec.x, hitVec.y, hitVec.z);
                    mc.gameMode.useItemOn(mc.player, InteractionHand.MAIN_HAND, new BlockHitResult(hitVec, face, support, false));
                    mc.player.swing(InteractionHand.MAIN_HAND);
                    JsonObject o = new JsonObject();
                    o.addProperty("ok", true);
                    o.addProperty("action", action);
                    o.add("target", blockPosObj(target));
                    o.addProperty("face", face.getName());
                    return o;
                }, 5000);
                if (!res.get("ok").getAsBoolean()) return res;
                waitTicks(3);
                return onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    BlockState after = mc.level != null ? mc.level.getBlockState(target) : null;
                    String afterName = after != null ? blockName(after.getBlock()) : null;
                    BlockState beforeState = beforeHolder[0];
                    boolean placed = after != null && !after.isAir() && (beforeState == null || !after.equals(beforeState));
                    res.addProperty("placed", placed);
                    res.addProperty("blockAfter", afterName);
                    if (mc.player != null) {
                        JsonObject held = itemObj(mc.player.getMainHandItem(), 36 + mc.player.getInventory().selected);
                        res.add("heldItemAfter", held != null ? held : JsonNull.INSTANCE);
                    }
                    res.add("state", buildState(mc));
                    return res;
                }, 5000);
            }
            case "attack_entity" -> {
                int entityId = getInt(body, "entityId", -1);
                String wanted = normalizeName(getString(body, "type", getString(body, "name", "")));
                double radius = Math.max(1.0, Math.min(32.0, getDouble(body, "radius", 6.0)));
                JsonObject res = onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player == null || mc.level == null || mc.gameMode == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
                    Entity target = null;
                    if (entityId >= 0) {
                        target = mc.level.getEntity(entityId);
                    } else if (!wanted.isEmpty()) {
                        double bestD = Double.MAX_VALUE;
                        for (Entity e : mc.level.entitiesForRendering()) {
                            if (e == null || e == mc.player) continue;
                            double d = e.position().distanceTo(mc.player.position());
                            if (d > radius) continue;
                            String n = normalizeName(entityTypeName(e));
                            String dn = e.getDisplayName() != null ? e.getDisplayName().getString().toLowerCase(Locale.ROOT) : "";
                            if (n.equals(wanted) || n.contains(wanted) || dn.equals(wanted)) {
                                if (d < bestD) {
                                    bestD = d;
                                    target = e;
                                }
                            }
                        }
                    } else {
                        return errObj("INVALID_ARGS", "Provide entityId or type/name");
                    }
                    if (target == null) return errObj("ACTION_FAILED", "Target entity not found within " + radius + " blocks");
                    double dist = mc.player.position().distanceTo(target.position());
                    if (dist > Math.min(6.0, radius)) return errObj("ACTION_FAILED", "Entity is " + r2(dist) + " blocks away; move closer before attacking");
                    lookAtPoint(mc.player, target.getX(), target.getY() + target.getBbHeight() * 0.6, target.getZ());
                    mc.gameMode.attack(mc.player, target);
                    mc.player.swing(InteractionHand.MAIN_HAND);
                    JsonObject eo = new JsonObject();
                    eo.addProperty("id", target.getId());
                    eo.addProperty("name", entityTypeName(target));
                    eo.add("position", vecObj(target.getX(), target.getY(), target.getZ()));
                    if (target instanceof LivingEntity le) eo.addProperty("health", r2(le.getHealth()));
                    JsonObject o = new JsonObject();
                    o.addProperty("ok", true);
                    o.addProperty("action", action);
                    o.addProperty("attacked", true);
                    o.add("entity", eo);
                    o.addProperty("entityId", target.getId());
                    return o;
                }, 5000);
                if (!res.get("ok").getAsBoolean()) return res;
                waitTicks(3);
                return onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    int tid = res.get("entityId").getAsInt();
                    res.addProperty("entityStillPresent", mc.level != null && mc.level.getEntity(tid) != null);
                    res.add("state", buildState(mc));
                    return res;
                }, 5000);
            }
            case "equip" -> {
                String wantedItem = normalizeName(getString(body, "item", ""));
                String dest = getString(body, "destination", "hand").toLowerCase(Locale.ROOT);
                int explicitSlot = getInt(body, "slot", -1);
                JsonObject res = onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player == null || mc.gameMode == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
                    Inventory inv = mc.player.getInventory();
                    int invIdx = -1;
                    if (explicitSlot >= 0) {
                        invIdx = explicitSlot >= 36 && explicitSlot <= 44 ? explicitSlot - 36 : explicitSlot;
                    } else if (!wantedItem.isEmpty()) {
                        for (int i = 0; i < inv.items.size(); i++) {
                            ItemStack st = inv.items.get(i);
                            if (!st.isEmpty() && normalizeName(itemName(st.getItem())).equals(wantedItem)) {
                                invIdx = i;
                                break;
                            }
                        }
                    }
                    if (invIdx < 0 || invIdx >= inv.items.size() || inv.items.get(invIdx).isEmpty()) {
                        return errObj("ACTION_FAILED", "Item \"" + wantedItem + "\" not found in inventory");
                    }
                    InventoryMenu im = mc.player.inventoryMenu;
                    int menuSlot = invIdx < 9 ? (36 + invIdx) : invIdx;
                    if ("hand".equals(dest)) {
                        if (invIdx < 9) {
                            inv.selected = invIdx;
                        } else {
                            mc.gameMode.handleInventoryMouseClick(im.containerId, menuSlot, inv.selected, ClickType.SWAP, mc.player);
                        }
                    } else if ("offhand".equals(dest)) {
                        mc.gameMode.handleInventoryMouseClick(im.containerId, menuSlot, 40, ClickType.SWAP, mc.player);
                    } else {
                        int targetSlot = switch (dest) {
                            case "head", "helmet" -> 5;
                            case "torso", "chest", "chestplate" -> 6;
                            case "legs", "leggings" -> 7;
                            case "feet", "boots" -> 8;
                            default -> -1;
                        };
                        if (targetSlot < 0) return errObj("INVALID_ARGS", "Unknown destination: " + dest);
                        mc.gameMode.handleInventoryMouseClick(im.containerId, menuSlot, 0, ClickType.PICKUP, mc.player);
                        mc.gameMode.handleInventoryMouseClick(im.containerId, targetSlot, 0, ClickType.PICKUP, mc.player);
                        if (!im.getCarried().isEmpty()) {
                            mc.gameMode.handleInventoryMouseClick(im.containerId, menuSlot, 0, ClickType.PICKUP, mc.player);
                        }
                    }
                    JsonObject o = new JsonObject();
                    o.addProperty("ok", true);
                    o.addProperty("action", action);
                    o.addProperty("equipped", true);
                    o.addProperty("item", wantedItem);
                    o.addProperty("destination", dest);
                    return o;
                }, 5000);
                if (!res.get("ok").getAsBoolean()) return res;
                waitTicks(2);
                return onClientThread(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    if (mc.player != null) res.add("inventory", buildInventory(mc.player));
                    res.add("state", buildState(mc));
                    return res;
                }, 5000);
            }
            default -> {
                return errObj("INVALID_ARGS", "Unknown interact action: " + action);
            }
        }
    }

    /* ----------------------------- recipes & craft -------------------------- */

    private JsonObject handleRecipes(JsonObject body) throws Exception {
        String wanted = normalizeName(getString(body, "item", ""));
        if (wanted.isEmpty()) return errObj("INVALID_ARGS", "item is required");
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.level == null) return errObj("NOT_IN_WORLD", "Not in a world");
            RecipeManager rm = mc.level.getRecipeManager();
            RegistryAccess ra = mc.level.registryAccess();

            JsonArray craftingArr = new JsonArray();
            for (RecipeHolder<CraftingRecipe> holder : rm.getAllRecipesFor(RecipeType.CRAFTING)) {
                CraftingRecipe r = holder.value();
                ItemStack resStack = r.getResultItem(ra);
                if (resStack == null || resStack.isEmpty()) continue;
                String resName = normalizeName(itemName(resStack.getItem()));
                if (!resName.equals(wanted)) continue;

                JsonObject ro = new JsonObject();
                ro.addProperty("id", holder.id().toString());
                ro.addProperty("result", resName);
                ro.addProperty("resultCount", resStack.getCount());
                ro.addProperty("requiresTable", !r.canCraftInDimensions(2, 2));

                // Group identical ingredients cleanly
                Map<String, Integer> groupCounts = new LinkedHashMap<>();
                Map<String, List<String>> groupChoices = new LinkedHashMap<>();
                for (Ingredient ing : r.getIngredients()) {
                    if (ing == null || ing.isEmpty()) continue;
                    ItemStack[] stacks = ing.getItems();
                    List<String> choices = new ArrayList<>();
                    Set<String> seen = new HashSet<>();
                    for (ItemStack s : stacks) {
                        if (s == null || s.isEmpty()) continue;
                        String n = normalizeName(itemName(s.getItem()));
                        if (seen.add(n)) choices.add(n);
                    }
                    if (choices.isEmpty()) continue;
                    String key = String.join("|", choices);
                    groupCounts.put(key, groupCounts.getOrDefault(key, 0) + 1);
                    groupChoices.putIfAbsent(key, choices);
                }
                JsonArray ingArr = new JsonArray();
                for (Map.Entry<String, Integer> e : groupCounts.entrySet()) {
                    JsonObject io = new JsonObject();
                    JsonArray ch = new JsonArray();
                    for (String c : groupChoices.get(e.getKey())) ch.add(c);
                    io.add("choices", ch);
                    io.addProperty("count", e.getValue());
                    ingArr.add(io);
                }
                ro.add("ingredients", ingArr);
                craftingArr.add(ro);
            }

            JsonArray smeltingArr = new JsonArray();
            for (RecipeType<? extends AbstractCookingRecipe> rt : List.of(RecipeType.SMELTING, RecipeType.BLASTING, RecipeType.SMOKING)) {
                String station = rt == RecipeType.BLASTING ? "blast_furnace" : rt == RecipeType.SMOKING ? "smoker" : "furnace";
                for (RecipeHolder<? extends AbstractCookingRecipe> holder : rm.getAllRecipesFor(rt)) {
                    AbstractCookingRecipe r = holder.value();
                    ItemStack resStack = r.getResultItem(ra);
                    if (resStack == null || resStack.isEmpty()) continue;
                    String resName = normalizeName(itemName(resStack.getItem()));
                    if (!resName.equals(wanted)) continue;
                    JsonObject so = new JsonObject();
                    so.addProperty("id", holder.id().toString());
                    so.addProperty("station", station);
                    so.addProperty("result", resName);
                    so.addProperty("resultCount", resStack.getCount());
                    JsonArray inputs = new JsonArray();
                    for (Ingredient ing : r.getIngredients()) {
                        for (ItemStack s : ing.getItems()) {
                            if (s != null && !s.isEmpty()) inputs.add(normalizeName(itemName(s.getItem())));
                        }
                    }
                    so.add("inputs", inputs);
                    smeltingArr.add(so);
                }
            }

            JsonObject out = new JsonObject();
            out.addProperty("ok", true);
            out.addProperty("item", wanted);
            out.add("crafting", craftingArr);
            out.add("smelting", smeltingArr);
            return out;
        }, 8000);
    }

    private JsonObject handleCraft(JsonObject body) throws Exception {
        String wanted = normalizeName(getString(body, "item", ""));
        int times = Math.max(1, Math.min(64, getInt(body, "count", 1)));
        String recipeId = getString(body, "recipeId", "");
        if (wanted.isEmpty()) return errObj("INVALID_ARGS", "item is required");

        // Find matching RecipeHolder on client thread
        JsonObject prep = onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.player == null || mc.level == null || mc.gameMode == null) return errObj("NOT_IN_WORLD", "Player is not in a world");
            AbstractContainerMenu menu = mc.player.containerMenu;
            boolean isTable = menu instanceof CraftingMenu;
            boolean isInv = menu == mc.player.inventoryMenu;
            if (!isTable && !isInv) {
                return errObj("ACTION_FAILED", "Close the current non-crafting container before crafting");
            }
            RecipeManager rm = mc.level.getRecipeManager();
            RegistryAccess ra = mc.level.registryAccess();
            RecipeHolder<CraftingRecipe> chosen = null;
            for (RecipeHolder<CraftingRecipe> holder : rm.getAllRecipesFor(RecipeType.CRAFTING)) {
                CraftingRecipe r = holder.value();
                ItemStack resStack = r.getResultItem(ra);
                if (resStack == null || resStack.isEmpty()) continue;
                if (!normalizeName(itemName(resStack.getItem())).equals(wanted)) continue;
                if (!recipeId.isEmpty() && !holder.id().toString().equals(recipeId)) continue;
                if (!isTable && !r.canCraftInDimensions(2, 2)) continue;
                chosen = holder;
                break;
            }
            if (chosen == null) {
                return errObj("ACTION_FAILED", "No matching crafting recipe for \"" + wanted + "\"" + (isTable ? "" : " in 2x2 inventory grid (open a crafting_table first)"));
            }
            int before = countItemInPlayer(mc.player, wanted);
            JsonObject o = new JsonObject();
            o.addProperty("ok", true);
            o.addProperty("recipeId", chosen.id().toString());
            o.addProperty("beforeCount", before);
            return o;
        }, 5000);
        if (!prep.get("ok").getAsBoolean()) return prep;

        String resolvedId = prep.get("recipeId").getAsString();
        int beforeCount = prep.get("beforeCount").getAsInt();
        int craftedOps = 0;

        for (int i = 0; i < times; i++) {
            boolean placed = onClientThread(() -> {
                Minecraft mc = Minecraft.getInstance();
                if (mc.player == null || mc.level == null || mc.gameMode == null) return false;
                AbstractContainerMenu menu = mc.player.containerMenu;
                for (RecipeHolder<CraftingRecipe> holder : mc.level.getRecipeManager().getAllRecipesFor(RecipeType.CRAFTING)) {
                    if (holder.id().toString().equals(resolvedId)) {
                        mc.gameMode.handlePlaceRecipe(menu.containerId, holder, false);
                        return true;
                    }
                }
                return false;
            }, 5000);
            if (!placed) break;
            waitTicks(3);
            boolean took = onClientThread(() -> {
                Minecraft mc = Minecraft.getInstance();
                if (mc.player == null || mc.gameMode == null) return false;
                AbstractContainerMenu menu = mc.player.containerMenu;
                if (menu == null || menu.slots.isEmpty()) return false;
                ItemStack result = menu.slots.get(0).getItem();
                if (result == null || result.isEmpty()) return false;
                mc.gameMode.handleInventoryMouseClick(menu.containerId, 0, 0, ClickType.QUICK_MOVE, mc.player);
                return true;
            }, 5000);
            if (!took) break;
            craftedOps++;
            waitTicks(2);
        }

        int finalOps = craftedOps;
        return onClientThread(() -> {
            Minecraft mc = Minecraft.getInstance();
            int afterCount = mc.player != null ? countItemInPlayer(mc.player, wanted) : beforeCount;
            JsonObject res = new JsonObject();
            res.addProperty("ok", afterCount > beforeCount);
            res.addProperty("item", wanted);
            res.addProperty("recipeId", resolvedId);
            res.addProperty("craftOperations", finalOps);
            res.addProperty("beforeCount", beforeCount);
            res.addProperty("afterCount", afterCount);
            res.addProperty("craftedCount", Math.max(0, afterCount - beforeCount));
            if (afterCount <= beforeCount) {
                res.addProperty("code", "ACTION_FAILED");
                res.addProperty("message", "Crafting produced 0 " + wanted + " (missing ingredients or full inventory)");
            }
            if (mc.player != null) res.add("inventory", buildInventory(mc.player));
            return res;
        }, 5000);
    }

    private static int countItemInPlayer(LocalPlayer player, String normalizedItem) {
        int count = 0;
        for (ItemStack st : player.getInventory().items) {
            if (!st.isEmpty() && normalizeName(itemName(st.getItem())).equals(normalizedItem)) {
                count += st.getCount();
            }
        }
        ItemStack off = player.getOffhandItem();
        if (!off.isEmpty() && normalizeName(itemName(off.getItem())).equals(normalizedItem)) {
            count += off.getCount();
        }
        return count;
    }

    private JsonObject handleChat(JsonObject body) {
        int lines = Math.max(1, Math.min(300, getInt(body, "lines", 50)));
        JsonObject out = new JsonObject();
        out.addProperty("ok", true);
        out.add("chatLog", recentChat(lines));
        synchronized (chatLock) {
            out.addProperty("total", chatRing.size());
        }
        return out;
    }
}
