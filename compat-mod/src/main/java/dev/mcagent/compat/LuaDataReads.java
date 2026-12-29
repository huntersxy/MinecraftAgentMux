package dev.mcagent.compat;

import com.google.gson.*;
import java.util.*;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.Holder;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.nbt.*;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.neoforged.neoforge.attachment.AttachmentHolder;
import net.neoforged.neoforge.attachment.AttachmentType;
import net.neoforged.neoforge.capabilities.Capabilities;
import net.neoforged.neoforge.registries.NeoForgeRegistries;

/** Deep read-only projections: full item stacks/components, data attachments, NBT, capabilities. */
final class LuaDataReads {
    private static final Gson JSON = new GsonBuilder().serializeNulls().create();

    private LuaDataReads() {}

    static Map<String, Object> richStack(MinecraftServer server, ItemStack s, int slot) {
        Map<String, Object> out = new LinkedHashMap<>();
        String id = BuiltInRegistries.ITEM.getKey(s.getItem()).toString();
        out.put("slot", slot);
        out.put("id", id);
        out.put("count", s.getCount());
        out.put("damage", s.getDamageValue());
        out.put("maxDamage", s.getMaxDamage());
        out.put("maxStackSize", s.getMaxStackSize());
        out.put("empty", s.isEmpty());

        // Full codec/NBT serialization: id, count, and all non-default DataComponents (food, custom_data,
        // enchantments, attribute_modifiers, potion_contents, container_items, tool, etc.).
        try {
            Tag tag = s.save(server.registryAccess());
            JsonElement j = nbtToJson(tag, 0, new int[]{0});
            if (j.isJsonObject() && j.getAsJsonObject().has("components")) {
                out.put("components", gsonElementToJava(j.getAsJsonObject().get("components")));
            } else {
                out.put("components", Map.of());
            }
            out.put("nbt", gsonElementToJava(j));
        } catch (Throwable t) {
            out.put("serializeError", String.valueOf(t.getMessage()));
        }

        List<String> tags = new ArrayList<>();
        try {
            var stream = s.getTags();
            stream.limit(128).forEach(tk -> tags.add(tk.location().toString()));
        } catch (Throwable ignored) {}
        out.put("tags", tags);

        var fs = NutritionBridge.foodSummary(s);
        Map<String, Object> food = new LinkedHashMap<>();
        food.put("nutrition", fs.nutrition());
        food.put("saturation", fs.saturation());
        try {
            var fp = s.get(net.minecraft.core.component.DataComponents.FOOD);
            if (fp != null) {
                food.put("eatSeconds", fp.eatSeconds());
                food.put("alwaysEat", fp.canAlwaysEat());
            }
        } catch (Throwable ignored) {}
        out.put("food", food);

        // NeoForge item capabilities (energy, fluid tanks, internal inventory).
        Map<String, Object> caps = new LinkedHashMap<>();
        try {
            var e = s.getCapability(Capabilities.EnergyStorage.ITEM);
            if (e != null) caps.put("energy", Map.of("stored", e.getEnergyStored(), "capacity", e.getMaxEnergyStored()));
            var fl = s.getCapability(Capabilities.FluidHandler.ITEM);
            if (fl != null) {
                List<Map<String, Object>> tanks = new ArrayList<>();
                for (int i = 0; i < Math.min(16, fl.getTanks()); i++) {
                    var st = fl.getFluidInTank(i);
                    tanks.add(Map.of("fluid", BuiltInRegistries.FLUID.getKey(st.getFluid()).toString(),
                        "amount", st.getAmount(), "capacity", fl.getTankCapacity(i)));
                }
                caps.put("fluids", tanks);
            }
            var inv = s.getCapability(Capabilities.ItemHandler.ITEM);
            if (inv != null) {
                List<Map<String, Object>> slots = new ArrayList<>();
                for (int i = 0; i < Math.min(54, inv.getSlots()); i++) {
                    ItemStack inner = inv.getStackInSlot(i);
                    if (!inner.isEmpty()) slots.add(Map.of("slot", i, "id", BuiltInRegistries.ITEM.getKey(inner.getItem()).toString(), "count", inner.getCount()));
                }
                caps.put("inventorySlots", inv.getSlots());
                caps.put("items", slots);
            }
        } catch (Throwable ignored) {}
        if (!caps.isEmpty()) out.put("capabilities", caps);

        if (NutritionBridge.available() && !s.isEmpty()) {
            try { out.put("nutrition", NutritionBridge.forItem(mustPlayer(server), s.getItem()).get("nutrition")); }
            catch (Throwable ignored) {}
        }
        return out;
    }

    private static ServerPlayer mustPlayer(MinecraftServer server) {
        String name = CompatConfig.luaPlayer();
        ServerPlayer p = name != null ? server.getPlayerList().getPlayerByName(name) : null;
        if (p == null && !server.getPlayerList().getPlayers().isEmpty()) p = server.getPlayerList().getPlayers().get(0);
        return p;
    }

    static Map<String, Object> itemGet(ServerPlayer p, JsonObject a) {
        MinecraftServer server = p.getServer();
        List<ItemStack> stacks = new ArrayList<>();
        List<Integer> slotIdx = new ArrayList<>();
        if (a.has("slot") && !a.get("slot").isJsonNull()) {
            int slot = a.get("slot").getAsInt();
            if (slot >= 0 && slot < p.getInventory().getContainerSize()) {
                stacks.add(p.getInventory().getItem(slot));
                slotIdx.add(slot);
            }
        } else if (a.has("items") && a.get("items").isJsonArray()) {
            for (var el : a.getAsJsonArray("items")) {
                if (stacks.size() >= 64) break;
                BuiltInRegistries.ITEM.getOptional(ResourceLocation.parse(el.getAsString())).ifPresent(it -> {
                    stacks.add(new ItemStack(it));
                    slotIdx.add(-1);
                });
            }
        } else {
            String id = a.has("item") ? a.get("item").getAsString() : "";
            if (id.isEmpty()) {
                // Default: main hand item.
                stacks.add(p.getMainHandItem());
                slotIdx.add(p.getInventory().selected);
            } else {
                var item = BuiltInRegistries.ITEM.getOptional(ResourceLocation.parse(id))
                    .orElseThrow(() -> new IllegalArgumentException("unknown item: " + id));
                stacks.add(new ItemStack(item));
                slotIdx.add(-1);
            }
        }
        if (stacks.size() == 1) return richStack(server, stacks.get(0), slotIdx.get(0));
        List<Map<String, Object>> list = new ArrayList<>();
        for (int i = 0; i < stacks.size(); i++) list.add(richStack(server, stacks.get(i), slotIdx.get(i)));
        return Map.of("items", list, "count", list.size());
    }

    static Map<String, Object> itemHeld(ServerPlayer p) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("main", richStack(p.getServer(), p.getMainHandItem(), p.getInventory().selected));
        out.put("off", richStack(p.getServer(), p.getOffhandItem(), 40));
        return out;
    }

    static Map<String, Object> inventoryFull(ServerPlayer p, JsonObject a) {
        MinecraftServer server = p.getServer();
        if (a.has("slot") && !a.get("slot").isJsonNull()) {
            int slot = a.get("slot").getAsInt();
            if (slot < 0 || slot >= p.getInventory().getContainerSize())
                throw new IllegalArgumentException("invalid inventory slot");
            return richStack(server, p.getInventory().getItem(slot), slot);
        }
        List<Map<String, Object>> rows = new ArrayList<>();
        for (int i = 0; i < p.getInventory().getContainerSize(); i++) {
            ItemStack s = p.getInventory().getItem(i);
            if (!s.isEmpty()) rows.add(richStack(server, s, i));
        }
        return Map.of("items", rows, "count", rows.size(), "selected", p.getInventory().selected);
    }

    static Map<String, Object> attachments(AttachmentHolder holder, String query, MinecraftServer server, JsonObject specificKey) {
        Map<String, Object> out = new LinkedHashMap<>();
        String q = query == null ? "" : query.toLowerCase(Locale.ROOT);
        String oneId = specificKey != null && specificKey.has("attachment") && specificKey.get("attachment").isJsonPrimitive()
            ? specificKey.get("attachment").getAsString() : "";
        for (ResourceLocation key : NeoForgeRegistries.ATTACHMENT_TYPES.keySet()) {
            String k = key.toString();
            if (!oneId.isEmpty() && !oneId.equals(k)) continue;
            if (!q.isEmpty() && !k.toLowerCase(Locale.ROOT).contains(q)) continue;
            AttachmentType<?> type = NeoForgeRegistries.ATTACHMENT_TYPES.getHolder(key).map(Holder::value).orElse(null);
            if (type == null) continue;
            Object val;
            try {
                val = holder.getExistingDataOrNull(type);
            } catch (Throwable t) { continue; }
            if (val == null) continue;
            if (!oneId.isEmpty()) {
                return Map.of("attachment", k, "value", toJsonSafe(val));
            }
            out.put(k, toJsonSafe(val));
        }
        if (!oneId.isEmpty()) return Map.of("attachment", oneId, "value", JsonNull.INSTANCE);
        return out;
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static Object toJsonSafe(Object val) {
        try {
            JsonElement el = JSON.toJsonTree(val);
            el = boundedJson(el, 0, new int[]{0});
            return gsonElementToJava(el);
        } catch (Throwable t) {
            return String.valueOf(val);
        }
    }

    private static JsonElement boundedJson(JsonElement el, int depth, int[] budget) {
        if (depth > 16 || ++budget[0] > 40000) return new JsonPrimitive("[truncated]");
        if (el == null || el.isJsonNull() || el.isJsonPrimitive()) {
            if (el != null && el.isJsonPrimitive() && el.getAsJsonPrimitive().isString()) {
                String s = el.getAsString();
                return new JsonPrimitive(s.length() > 1000 ? s.substring(0, 1000) : s);
            }
            return el;
        }
        if (el.isJsonArray()) {
            JsonArray out = new JsonArray();
            int n = 0;
            for (JsonElement x : el.getAsJsonArray()) {
                if (++n > 1024) { out.add("[truncated]"); break; }
                out.add(boundedJson(x, depth + 1, budget));
            }
            return out;
        }
        JsonObject out = new JsonObject();
        int n = 0;
        for (Map.Entry<String, JsonElement> kv : el.getAsJsonObject().entrySet()) {
            if (++n > 1024) { out.addProperty("_truncated", true); break; }
            out.add(kv.getKey(), boundedJson(kv.getValue(), depth + 1, budget));
        }
        return out;
    }

    static Map<String, Object> attachmentTypes(JsonObject a) {
        String q = str(a, "query").toLowerCase(Locale.ROOT);
        int offset = intArg(a, "offset", 0, 0, 100000);
        int limit = intArg(a, "limit", 64, 1, 256);
        List<String> all = new ArrayList<>();
        for (ResourceLocation key : NeoForgeRegistries.ATTACHMENT_TYPES.keySet()) {
            String k = key.toString();
            if (q.isEmpty() || k.toLowerCase(Locale.ROOT).contains(q)) all.add(k);
        }
        Collections.sort(all);
        List<String> page = new ArrayList<>();
        for (int i = offset; i < Math.min(all.size(), offset + limit); i++) page.add(all.get(i));
        return Map.of("types", page, "returned", page.size(), "total", all.size());
    }

    static Map<String, Object> dataAttachments(ServerPlayer p, JsonObject a) {
        String target = str(a, "target").isEmpty() ? "player" : str(a, "target");
        AttachmentHolder holder = resolveHolder(p, target, a);
        if (holder == null) return Map.of("error", "target not found or not an attachment holder: " + target);
        String idKey = a.has("attachment") ? str(a, "attachment") : str(a, "id");
        JsonObject keyWrap = new JsonObject();
        if (!idKey.isEmpty()) keyWrap.addProperty("attachment", idKey);
        Map<String, Object> vals = attachments(holder, str(a, "query"), p.getServer(), keyWrap);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("target", target);
        out.put("attachments", vals);
        if (vals.isEmpty()) out.put("hint", "No serializable/present attachments matched. Use action discovery via data.attachmentTypes or check target.");
        return out;
    }

    private static AttachmentHolder resolveHolder(ServerPlayer p, String target, JsonObject a) {
        switch (target) {
            case "player": {
                String name = str(a, "player");
                ServerPlayer tp = name.isEmpty() ? p : p.getServer().getPlayerList().getPlayerByName(name);
                return tp != null ? tp : p;
            }
            case "entity": {
                int id = intArg(a, "entityId", intArg(a, "id", -1, Integer.MIN_VALUE, Integer.MAX_VALUE), Integer.MIN_VALUE, Integer.MAX_VALUE);
                Entity e = p.serverLevel().getEntity(id);
                if (e == null || e.distanceToSqr(p) > 64 * 64) return null;
                return e;
            }
            case "block": {
                BlockPos pos = new BlockPos(intArg(a, "x", 0, -30000000, 30000000), intArg(a, "y", 0, -4096, 4096), intArg(a, "z", 0, -30000000, 30000000));
                if (pos.distSqr(p.blockPosition()) > 32 * 32 || !p.level().hasChunkAt(pos)) return null;
                return p.level().getBlockEntity(pos);
            }
            default: return null;
        }
    }

    static Map<String, Object> blockEntityInspect(ServerPlayer p, JsonObject a) {
        BlockPos pos = new BlockPos(intArg(a, "x", 0, -30000000, 30000000), intArg(a, "y", 0, -4096, 4096), intArg(a, "z", 0, -30000000, 30000000));
        if (pos.distSqr(p.blockPosition()) > 32 * 32 || !p.level().hasChunkAt(pos))
            throw new IllegalArgumentException("position must be loaded and within 32 blocks");
        var level = p.serverLevel();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("pos", Map.of("x", pos.getX(), "y", pos.getY(), "z", pos.getZ()));
        out.put("block", BuiltInRegistries.BLOCK.getKey(level.getBlockState(pos).getBlock()).toString());
        var be = level.getBlockEntity(pos);
        if (be != null) {
            try {
                Tag tag = be.saveWithFullMetadata(serverReg(p));
                out.put("nbt", gsonElementToJava(nbtToJson(tag, 0, new int[]{0})));
            } catch (Throwable t) { out.put("nbtError", String.valueOf(t)); }
            Map<String, Object> at = attachments(be, "", p.getServer(), new JsonObject());
            if (!at.isEmpty()) out.put("attachments", at);
        }
        out.put("capabilities", blockCapabilities(level, pos, a));
        return out;
    }

    static Map<String, Object> blockCapabilities(net.minecraft.world.level.Level level, BlockPos pos, JsonObject a) {
        Map<String, Object> caps = new LinkedHashMap<>();
        Direction side = null;
        if (!str(a, "side").isEmpty()) side = Direction.byName(str(a, "side"));
        var e = level.getCapability(Capabilities.EnergyStorage.BLOCK, pos, side);
        if (e != null) caps.put("energy", Map.of("stored", e.getEnergyStored(), "capacity", e.getMaxEnergyStored(), "receive", e.canReceive(), "extract", e.canExtract()));
        var fl = level.getCapability(Capabilities.FluidHandler.BLOCK, pos, side);
        if (fl != null) {
            List<Map<String, Object>> tanks = new ArrayList<>();
            for (int i = 0; i < Math.min(32, fl.getTanks()); i++) {
                var st = fl.getFluidInTank(i);
                tanks.add(Map.of("fluid", BuiltInRegistries.FLUID.getKey(st.getFluid()).toString(), "amount", st.getAmount(), "capacity", fl.getTankCapacity(i)));
            }
            caps.put("tanks", tanks);
        }
        var inv = level.getCapability(Capabilities.ItemHandler.BLOCK, pos, side);
        if (inv != null) {
            List<Map<String, Object>> slots = new ArrayList<>();
            for (int i = 0; i < Math.min(128, inv.getSlots()); i++) {
                ItemStack s = inv.getStackInSlot(i);
                if (!s.isEmpty()) slots.add(Map.of("slot", i, "id", BuiltInRegistries.ITEM.getKey(s.getItem()).toString(), "count", s.getCount()));
            }
            caps.put("itemSlots", inv.getSlots());
            caps.put("items", slots);
        }
        return caps;
    }

    static Map<String, Object> entityInspect(ServerPlayer p, JsonObject a) {
        if (a.has("id") && !a.get("id").isJsonNull()) {
            Entity e = p.serverLevel().getEntity(a.get("id").getAsInt());
            if (e == null || e.distanceToSqr(p) > 32 * 32) throw new IllegalArgumentException("entity not found or beyond 32 blocks");
            return entityRow(e);
        }
        int r = intArg(a, "radius", 8, 1, 24);
        String q = str(a, "query").toLowerCase(Locale.ROOT);
        int limit = intArg(a, "limit", 16, 1, 32);
        List<Map<String, Object>> rows = new ArrayList<>();
        for (Entity e : p.serverLevel().getEntities(p, new net.minecraft.world.phys.AABB(p.blockPosition()).inflate(r))) {
            if (rows.size() >= limit) break;
            String type = BuiltInRegistries.ENTITY_TYPE.getKey(e.getType()).toString();
            if (!q.isEmpty() && !type.toLowerCase(Locale.ROOT).contains(q)) continue;
            rows.add(entityRow(e));
        }
        return Map.of("entities", rows, "count", rows.size());
    }

    private static Map<String, Object> entityRow(Entity e) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("id", e.getId());
        out.put("type", BuiltInRegistries.ENTITY_TYPE.getKey(e.getType()).toString());
        var bp = e.blockPosition();
        out.put("pos", Map.of("x", bp.getX(), "y", bp.getY(), "z", bp.getZ()));
        try {
            Tag tag = e.saveWithoutId(new CompoundTag());
            out.put("nbt", gsonElementToJava(nbtToJson(tag, 0, new int[]{0})));
        } catch (Throwable t) { out.put("nbtError", String.valueOf(t)); }
        Map<String, Object> at = attachments(e, "", e.getServer(), new JsonObject());
        if (!at.isEmpty()) out.put("attachments", at);
        return out;
    }

    static JsonElement nbtToJson(Tag tag, int depth, int[] budget) {
        if (tag == null) return JsonNull.INSTANCE;
        if (depth > 24 || ++budget[0] > 80000) return new JsonPrimitive("[truncated]");
        if (tag instanceof CompoundTag c) {
            JsonObject o = new JsonObject();
            int n = 0;
            for (String key : c.getAllKeys()) {
                if (++n > 2048) { o.addProperty("_truncated", true); break; }
                o.add(key, nbtToJson(c.get(key), depth + 1, budget));
            }
            return o;
        }
        if (tag instanceof ListTag l) {
            JsonArray arr = new JsonArray();
            for (int i = 0; i < Math.min(l.size(), 2048); i++) arr.add(nbtToJson(l.get(i), depth + 1, budget));
            return arr;
        }
        if (tag instanceof ByteArrayTag ba) {
            JsonArray arr = new JsonArray();
            byte[] data = ba.getAsByteArray();
            for (int i = 0; i < Math.min(data.length, 4096); i++) arr.add(data[i]);
            return arr;
        }
        if (tag instanceof IntArrayTag ia) {
            JsonArray arr = new JsonArray();
            int[] data = ia.getAsIntArray();
            for (int i = 0; i < Math.min(data.length, 4096); i++) arr.add(data[i]);
            return arr;
        }
        if (tag instanceof LongArrayTag la) {
            JsonArray arr = new JsonArray();
            long[] data = la.getAsLongArray();
            for (int i = 0; i < Math.min(data.length, 4096); i++) arr.add(data[i]);
            return arr;
        }
        if (tag instanceof StringTag s) return new JsonPrimitive(s.getAsString().length() > 2000 ? s.getAsString().substring(0, 2000) : s.getAsString());
        if (tag instanceof NumericTag num) return new JsonPrimitive(num.getAsNumber());
        return new JsonPrimitive(tag.getAsString());
    }

    private static Object gsonElementToJava(JsonElement el) {
        if (el == null || el.isJsonNull()) return null;
        if (el.isJsonPrimitive()) {
            JsonPrimitive p = el.getAsJsonPrimitive();
            if (p.isBoolean()) return p.getAsBoolean();
            if (p.isNumber()) return p.getAsNumber();
            return p.getAsString();
        }
        if (el.isJsonArray()) {
            List<Object> list = new ArrayList<>();
            for (JsonElement x : el.getAsJsonArray()) list.add(gsonElementToJava(x));
            return list;
        }
        Map<String, Object> map = new LinkedHashMap<>();
        for (Map.Entry<String, JsonElement> kv : el.getAsJsonObject().entrySet()) map.put(kv.getKey(), gsonElementToJava(kv.getValue()));
        return map;
    }

    private static net.minecraft.core.HolderLookup.Provider serverReg(ServerPlayer p) {
        return p.getServer().registryAccess();
    }

    private static String str(JsonObject o, String k) {
        return o.has(k) && o.get(k).isJsonPrimitive() ? o.get(k).getAsString() : "";
    }

    private static int intArg(JsonObject o, String k, int def, int min, int max) {
        if (!o.has(k) || o.get(k).isJsonNull()) return def;
        try { return Math.max(min, Math.min(max, o.get(k).getAsInt())); } catch (Exception e) { return def; }
    }
}
