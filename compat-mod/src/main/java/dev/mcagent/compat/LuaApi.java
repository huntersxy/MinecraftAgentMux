package dev.mcagent.compat;

import com.google.gson.JsonObject;
import java.util.*;
import java.util.concurrent.TimeUnit;
import java.util.function.BiFunction;
import java.util.stream.IntStream;
import net.minecraft.core.*;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.phys.AABB;
import net.neoforged.neoforge.capabilities.Capabilities;
import static dev.mcagent.compat.LuaRuntime.field;

/** Read-only projections, never expose game objects, arbitrary NBT or Java methods to Lua. */
final class LuaApi implements LuaRuntime.Bridge {
    private final MinecraftServer server;
    private final String player;
    final Map<String, String> docs = new TreeMap<>();
    private final Map<String, BiFunction<ServerPlayer, JsonObject, Object>> handlers = new HashMap<>();
    private final Map<String, List<?>> snapshots = new HashMap<>();

    private void bind(String name, String signature, BiFunction<ServerPlayer, JsonObject, Object> query) {
        docs.put(name, signature);
        handlers.put(name, query);
    }

    private void snapshot(String name, String key, String description) {
        docs.put(name, "{query?,offset?,limit?} -> " + description + " (startup snapshot, max 16)");
        snapshots.put(name, (List<?>) CompatRegistryExporter.current().data().get(key));
    }

    LuaApi(MinecraftServer server, String player) {
        this.server = server;
        this.player = player;
        registerSnapshots();
        registerPlayer();
        registerInventory();
        registerWorld();
        registerEntities();
        registerRegistries();
        registerRecipes();
        registerDocumentation();
        registerCapabilities();
        registerDeepReads();
    }

    private void registerDeepReads() {
        bind("item.held", "() -> full main/off hand stack data: components, NBT, tags, food, item capabilities and dynamicnutrition values",
            (p,a) -> LuaDataReads.itemHeld(p));
        bind("item.get", "{item?:\"ns:id\",items?:[\"ns:id\"...],slot?} -> full stack components, NBT, tags, food, capabilities, nutrition (defaults to held item)",
            (p,a) -> LuaDataReads.itemGet(p, a));
        bind("inventory.full", "{slot?} -> rich stack data (all components/tags/food/capabilities/nutrition) for slot or all non-empty slots",
            (p,a) -> LuaDataReads.inventoryFull(p, a));
        bind("data.attachments", "{target?:player|entity|block,player?,entityId?|id?,x?,y?,z?,attachment?|query?} -> all present mod NeoForge data attachments (or one when attachment given)",
            (p,a) -> LuaDataReads.dataAttachments(p, a));
        bind("data.attachmentTypes", "{query?,offset?,limit?} -> registered NeoForge attachment type ids on this server (discover mod data keys)",
            (p,a) -> LuaDataReads.attachmentTypes(a));
        bind("blockEntity.inspect", "{x,y,z,side?} -> full block entity NBT, mod attachments and energy/item/fluid capabilities",
            (p,a) -> LuaDataReads.blockEntityInspect(p, a));
        bind("entity.inspect", "{id} or {radius?=8,query?,limit?=16} -> nearby entities with full NBT and mod attachments (within 32)",
            (p,a) -> LuaDataReads.entityInspect(p, a));
        bind("registry.foodNutrition", "{item:\"ns:id\"} or {items:[...]} or {slot?|held?:true} or {query?,minProtein?...} -> exact resolved dynamicnutrition values (carbohydrates,protein,fat,vitamins,minerals) via mod's NutritionTable.resolve",
            (p,a) -> {
                if (a.has("item") && a.get("item").isJsonPrimitive()) {
                    String id = a.get("item").getAsString();
                    Item it = BuiltInRegistries.ITEM.getOptional(ResourceLocation.parse(id))
                        .orElseThrow(() -> new IllegalArgumentException("unknown item: " + id));
                    return NutritionBridge.forItem(p, it);
                }
                if (a.has("items") && a.get("items").isJsonArray()) {
                    List<Map<String, Object>> rows = new ArrayList<>();
                    for (var el : a.getAsJsonArray("items")) {
                        if (rows.size() >= 64) break;
                        Item it = BuiltInRegistries.ITEM.getOptional(ResourceLocation.parse(el.getAsString())).orElse(null);
                        if (it != null) rows.add(NutritionBridge.forItem(p, it));
                    }
                    return Map.of("items", rows, "count", rows.size());
                }
                if (a.has("slot") || (a.has("held") && a.get("held").getAsBoolean())) {
                    ItemStack s = a.has("slot") ? p.getInventory().getItem(a.get("slot").getAsInt()) : p.getMainHandItem();
                    return NutritionBridge.forItem(p, s.getItem());
                }
                return NutritionBridge.tableQuery(p, a);
            });
        bind("registry.nutritionTable", "{query?,items?,onlyEdible?=true,minProtein?,minVitamins?,minCarbohydrates?,minFat?,minMinerals?,minTotal?,maxFat?,sortBy?:total|protein|vitamins|...,desc?=true,offset?=0,limit?=32,prewarm?} -> filtered/sorted full nutrition table from dynamicnutrition",
            (p,a) -> NutritionBridge.tableQuery(p, a));
    }

    private void registerSnapshots() {
        snapshot("mods.list", "loadedMods", "installed mods with id,name,version");
        snapshot("mods.guides", "guides", "guide pages");
        snapshot("recipe.crafting", "craftingRecipes", "modded crafting and processing recipes");
        snapshot("recipe.smelting", "smeltingRecipes", "modded cooking recipes");
        snapshot("registry.items", "items", "modded item metadata");
        snapshot("registry.blocks", "blocks", "modded block metadata");
        snapshot("registry.entities", "entities", "modded entity metadata");
    }

    private void registerPlayer() {
        bind("player.compass", "() -> item, status, direction, yaw (or spinning). Requires held compass, recovery_compass or ae2:meteorite_compass",
            (p,a) -> HeldCompass.read(p));
        bind("player.digSpeed", "{positions:[{x,y,z},...]} (1..32, within 32) -> server break progress, digTimeMs, preferredTool and per-tool itemSpeeds", (p,a) -> {
            List<BlockPos> list = new ArrayList<>();
            if (a.has("positions") && a.get("positions").isJsonArray()) {
                for (var el : a.getAsJsonArray("positions")) {
                    if (list.size() >= 32) break;
                    var o = el.getAsJsonObject();
                    list.add(new BlockPos(number(o,"x",null,-30000000,30000000), number(o,"y",null,-4096,4096), number(o,"z",null,-30000000,30000000)));
                }
            }
            return DigSpeed.forPositions(p, list);
        });
        bind("player.modVitals", "() -> modded thirst/nutrition attributes, attachments and matching NBT summary", (p,a) -> ModVitals.read(p));
        bind("player.state", "() -> name,pos,health,maxHealth,food,air,level,sneaking,onGround", (p,a) ->
            Map.of("name", p.getGameProfile().getName(), "pos", xyz(p.blockPosition()), "health", p.getHealth(),
                "maxHealth", p.getMaxHealth(), "food", p.getFoodData().getFoodLevel(), "air", p.getAirSupply(),
                "level", p.experienceLevel, "sneaking", p.isShiftKeyDown(), "onGround", p.onGround()));
        bind("player.look", "() -> yaw,pitch,direction,velocity", (p,a) ->
            Map.of("yaw", p.getYRot(), "pitch", p.getXRot(), "direction", p.getDirection().getName(),
                "velocity", List.of(p.getDeltaMovement().x, p.getDeltaMovement().y, p.getDeltaMovement().z)));
        bind("player.survival", "() -> armor,absorption,saturation,fireTicks,frozenTicks,underwater,fallDistance", (p,a) ->
            Map.of("armor",p.getArmorValue(),"absorption",p.getAbsorptionAmount(),"saturation",p.getFoodData().getSaturationLevel(),
                "fireTicks",p.getRemainingFireTicks(),"frozenTicks",p.getTicksFrozen(),"underwater",p.isUnderWater(),"fallDistance",p.fallDistance));
        bind("player.experience", "() -> level,progress,toNext,total", (p,a) ->
            Map.of("level",p.experienceLevel,"progress",p.experienceProgress,"toNext",p.getXpNeededForNextLevel(),"total",p.totalExperience));
        bind("player.effects", "() -> active effects with id,duration,amplifier", (p,a) ->
            p.getActiveEffects().stream().limit(64).map(e -> Map.of("id", e.getEffect().getRegisteredName(),
                "duration", e.getDuration(), "amplifier", e.getAmplifier())).toList());
    }

    private void registerInventory() {
        bind("inventory.list", "() -> all player slots (0 based), id,count,damage,maxDamage", (p,a) ->
            IntStream.range(0, p.getInventory().getContainerSize()).mapToObj(i -> stack(i, p.getInventory().getItem(i))).toList());
        bind("inventory.hands", "() -> main,off with full components/tags/food/capabilities/nutrition plus id,count,damage", (p,a) ->
            Map.of("main", LuaDataReads.richStack(p.getServer(), p.getMainHandItem(), p.getInventory().selected),
                "off", LuaDataReads.richStack(p.getServer(), p.getOffhandItem(), 40)));
        bind("inventory.menu", "{offset?} -> current menu slots (max 54)", (p,a) ->
            p.containerMenu.slots.stream().skip(offset(a)).limit(54).map(s -> stack(s.index, s.getItem())).toList());
        bind("inventory.inspect", "{slot} -> stack,componentTypes,item storage slots,energy and tank count", (p,a) -> {
            int slot = number(a,"slot",null,0,p.getInventory().getContainerSize()-1);
            ItemStack item = p.getInventory().getItem(slot);
            var energy = item.getCapability(Capabilities.EnergyStorage.ITEM);
            var fluid = item.getCapability(Capabilities.FluidHandler.ITEM);
            var items = item.getCapability(Capabilities.ItemHandler.ITEM);
            return Map.of("stack",stack(slot,item),"slots",items == null ? 0 : items.getSlots(),
                "energy",energy == null ? 0 : energy.getEnergyStored(),"capacity",energy == null ? 0 : energy.getMaxEnergyStored(),
                "tanks",fluid == null ? 0 : fluid.getTanks(),"componentTypes",item.getComponents().keySet().stream()
                    .limit(64).map(k -> String.valueOf(BuiltInRegistries.DATA_COMPONENT_TYPE.getKey(k))).toList());
        });
    }

    private void registerWorld() {
        bind("world.state", "() -> dimension,time,dayTime,rain,thunder,difficulty", (p,a) ->
            Map.of("dimension", p.level().dimension().location().toString(), "time", p.level().getGameTime(),
                "dayTime", p.level().getDayTime(), "rain", p.level().isRaining(), "thunder", p.level().isThundering(),
                "difficulty", p.level().getDifficulty().getKey()));
        bind("world.block", "{x,y,z} -> id,pos,state,light,signal,fluid,blockEntity", (p,a) -> {
            BlockPos pos = target(p,a);
            var l = p.serverLevel();
            var state = l.getBlockState(pos);
            return Map.of("id", id(state.getBlock()), "pos", xyz(pos), "state", state.toString(),
                "light", l.getMaxLocalRawBrightness(pos), "signal", l.getBestNeighborSignal(pos),
                "fluid", BuiltInRegistries.FLUID.getKey(state.getFluidState().getType()).toString(),
                "blockEntity", state.hasBlockEntity(),
                "isBed", state.getBlock() instanceof net.minecraft.world.level.block.BedBlock);
        });
        bind("world.biome", "{x,y,z} -> biome id,temperature,sky", (p,a) -> {
            BlockPos pos = target(p,a);
            var biome = p.level().getBiome(pos);
            return Map.of("id", biome.getRegisteredName(), "temperature", biome.value().getBaseTemperature(),
                "sky", p.level().canSeeSky(pos));
        });
        bind("world.findBlockEntities", "{radius?=8 (up to 64),query?,limit?} -> nearby machine block entities {id,type,pos} (loaded chunks only)", LuaApi::machines);
        bind("world.redstone", "{x,y,z} -> incoming signal strengths by side", (p,a) -> {
            BlockPos pos = target(p,a);
            var signals = new TreeMap<String,Integer>();
            for (var d : Direction.values()) {
                BlockPos neighbor = pos.relative(d);
                if (p.level().hasChunkAt(neighbor)) signals.put(d.getName(),p.level().getSignal(neighbor,d));
            }
            return signals;
        });
        bind("blockEntity.get", "{x,y,z} -> id,type,pos,state or nil", (p,a) -> {
            BlockPos pos = target(p,a);
            var be = p.level().getBlockEntity(pos);
            return be == null ? null : Map.of("id",id(be.getBlockState().getBlock()),"type",
                BuiltInRegistries.BLOCK_ENTITY_TYPE.getKey(be.getType()).toString(),"pos",xyz(pos),"state",be.getBlockState().toString());
        });
        bind("world.findBlocks", "{radius?=4 (up to 128),query?,limit?=64 (up to 1024)} -> matching blocks {id,pos} sorted NEAREST FIRST (shell scan with work budget)", (p,a) -> {
            int r = number(a, "radius", 4, 1, 128);
            int lim = number(a, "limit", 64, 1, 1024);
            BlockPos center = p.blockPosition();
            List<Map<String, Object>> found = new ArrayList<>();
            int budget = 300_000;
            outer:
            for (int shell = 0; shell <= r; shell++) {
                for (int dx = -shell; dx <= shell; dx++) {
                    for (int dy = -shell; dy <= shell; dy++) {
                        for (int dz = -shell; dz <= shell; dz++) {
                            if (Math.max(Math.max(Math.abs(dx), Math.abs(dy)), Math.abs(dz)) != shell) continue;
                            if (--budget <= 0) break outer;
                            BlockPos pos = center.offset(dx, dy, dz);
                            if (p.level().isOutsideBuildHeight(pos) || !p.level().hasChunkAt(pos)) continue;
                            String bid = id(p.level().getBlockState(pos).getBlock());
                            if (matches(bid, a)) {
                                found.add(Map.of("id", bid, "pos", xyz(pos)));
                                if (found.size() >= lim) break outer;
                            }
                        }
                    }
                }
            }
            return found;
        });
    }

    private void registerEntities() {
        bind("entity.nearby", "{radius?=8 (up to 512),query?,limit?} -> loaded entities near player (loaded chunks only)", (p,a) -> {
            int r = number(a, "radius", 8, 1, 512);
            return p.serverLevel().getEntities(p, new AABB(p.blockPosition()).inflate(r),
                e -> !e.isInvisibleTo(p) && e.blockPosition().distSqr(p.blockPosition()) <= r*r)
                .stream().filter(e -> matches(type(e), a)).limit(number(a, "limit", 64, 1, 512))
                .map(e -> Map.of("id", e.getId(), "type", type(e), "pos", xyz(e.blockPosition()))).toList();
        });
        bind("entity.find", "{query?,radius?=512 (0 or omit = all loaded chunks, max 4096),limit?=128 (max 1024)} -> {entities,returned,hint}: server-loaded entities sorted by distance, beyond client view distance; hint teaches how to explore further", (p,a) -> {
            Integer rArg = a.has("radius") && a.get("radius").isJsonPrimitive() ? a.get("radius").getAsInt() : null;
            int r = rArg == null ? 0 : number(a, "radius", 0, 0, 4096);
            int lim = number(a, "limit", 128, 1, 1024);
            String q = field(a, "query").toLowerCase(Locale.ROOT);
            var origin = p.position();
            List<Map<String, Object>> rows = new ArrayList<>();
            int totalLoaded = 0;
            for (Entity e : p.serverLevel().getAllEntities()) {
                totalLoaded++;
                if (!e.isAlive()) continue;
                String t = type(e);
                if (!q.isEmpty() && !t.toLowerCase(Locale.ROOT).contains(q)) continue;
                double d2 = e.position().distanceToSqr(origin);
                if (r > 0 && d2 > (double) r * r) continue;
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("id", e.getId());
                row.put("type", t);
                row.put("pos", xyz(e.blockPosition()));
                row.put("dist", Math.round(Math.sqrt(d2) * 10.0) / 10.0);
                row.put("health", e instanceof LivingEntity le ? le.getHealth() : -1.0);
                rows.add(row);
            }
            rows.sort((x, y) -> Double.compare(((Number) x.get("dist")).doubleValue(), ((Number) y.get("dist")).doubleValue()));
            List<Map<String, Object>> top = rows.stream().limit(lim).toList();
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("entities", top);
            out.put("returned", top.size());
            out.put("loadedEntitiesScanned", totalLoaded);
            out.put("radius", r == 0 ? "all-loaded" : r);
            String hint;
            if (top.isEmpty()) {
                hint = "当前已加载区块内没有匹配的存活实体。注意：实体只存在于已加载区块，未加载区块的动物存在磁盘里、查询不到；客户端 mc_observe 还受数据包视距限制（看不到远处实体）。做法：1) 先用 mc.entity.find({query='" + (q.isEmpty() ? "sheep" : q) + "', radius=0}) 看全部已加载实体；2) 若仍没有，用 mc_goto 朝草原/平原/开阔生物群系方向分段走出去（每段 60~80 格，allowBreak:true, allowPlace:true），到点后重新查询加载了新chunk的实体，循环几轮直到找到；不要因单点 128 格内为空就断言世界没有该生物。";
            } else {
                double nearest = ((Number) top.get(0).get("dist")).doubleValue();
                if (nearest > 45) {
                    hint = "最近的匹配在 " + nearest + " 格（pos=" + top.get(0).get("pos") + "），已超出客户端包视距所以 mc_observe 看不到它。直接朝它的 pos 分段 mc_goto 走过去（每段 60~80 格，到段点后重新调用本方法获取最新位置再逼近），走过去后就能用 mc_observe 观察到它并正常击杀/收集。";
                } else {
                    hint = "结果按距离升序排列；若需要实体详细信息（背包/方块/自定义NBT）可用 mc.entity.get({id=...})（支持512格内）。";
                }
            }
            out.put("hint", hint);
            return out;
        });
        bind("entity.get", "{id} -> nearby visible entity, health or dropped stack when applicable", (p,a) -> {
            Entity e = p.serverLevel().getEntity(number(a,"id",null,Integer.MIN_VALUE,Integer.MAX_VALUE));
            if (e == null || e.isInvisibleTo(p) || e.blockPosition().distSqr(p.blockPosition()) > 262144) return null;
            Map<String,Object> data = new LinkedHashMap<>();
            data.put("type",type(e));
            data.put("pos",xyz(e.blockPosition()));
            data.put("onFire",e.isOnFire());
            if (e instanceof LivingEntity living) {
                data.put("health",living.getHealth());
                data.put("maxHealth",living.getMaxHealth());
            }
            if (e instanceof ItemEntity drop) data.put("stack",stack(0,drop.getItem()));
            return data;
        });
    }

    private void registerRegistries() {
        bind("registry.tagNames", "{kind=item|block|entity|fluid,query?,offset?} -> up to 64 tag names", (p,a) ->
            registry(a).getTagNames().map(t -> t.location().toString()).filter(k -> matches(k,a)).skip(offset(a)).limit(64).toList());
        bind("registry.members", "{kind=item|block|entity|fluid,tag,offset?} -> up to 64 ids in tag", (p,a) ->
            members(registry(a),a));
        bind("registry.search", "{kind=item|block|entity|fluid,query?,offset?} -> up to 64 vanilla/modded ids", (p,a) ->
            registry(a).keySet().stream().map(Object::toString).filter(k -> matches(k,a)).skip(offset(a)).limit(64).toList());
        bind("registry.tags", "{kind=item|block|entity|fluid,id} -> up to 128 tag names", (p,a) ->
            registry(a).getHolder(ResourceLocation.parse(field(a,"id"))).orElseThrow(() -> new IllegalArgumentException("unknown id"))
                .tags().limit(128).map(t -> t.location().toString()).toList());
    }

    private void registerRecipes() {
        bind("recipe.search", "{query?,offset?} -> up to 32 recipe ids (all types)", (p,a) ->
            server.getRecipeManager().getRecipes().stream().map(h -> h.id().toString())
                .filter(k -> matches(k,a)).skip(offset(a)).limit(32).toList());
        bind("recipe.get", "{id} -> type,output,ingredients (up to 16 choices each)", (p,a) -> {
            var holder = server.getRecipeManager().byKey(ResourceLocation.parse(field(a,"id")));
            if (holder.isEmpty()) return null;
            var recipe = holder.get().value();
            return Map.of("type", BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType()).toString(),
                "output", stack(0, recipe.getResultItem(server.registryAccess())),
                "ingredients", recipe.getIngredients().stream().limit(32).map(ingredient ->
                    Arrays.stream(ingredient.getItems()).limit(16).map(s -> BuiltInRegistries.ITEM.getKey(s.getItem()).toString()).toList()).toList());
        });

        bind("recipe.types", "() -> registered recipe types, up to 256", (p,a) ->
            BuiltInRegistries.RECIPE_TYPE.keySet().stream().limit(256).map(Object::toString).toList());
    }

    private void registerDocumentation() {
        bind("docs.list", "{query?} -> API signatures keyed by method", (p,a) -> {
            var result = new TreeMap<String,String>();
            docs.forEach((name,signature) -> { if (matches(name,a)) result.put(name,signature); });
            return result;
        });
    }

    private void registerCapabilities() {
        String at = "{x,y,z,side?} (side=up/down/north/south/east/west, loaded within 16) -> ";
        bind("capability.list", at + "energy,items,fluid flags", (p,a) -> {
            var l = p.serverLevel();
            var pos = target(p,a);
            var side = side(a);
            return Map.of("energy", l.getCapability(Capabilities.EnergyStorage.BLOCK,pos,side) != null,
                "items", l.getCapability(Capabilities.ItemHandler.BLOCK,pos,side) != null,
                "fluid", l.getCapability(Capabilities.FluidHandler.BLOCK,pos,side) != null);
        });
        bind("energy.get", at + "stored,capacity,receive,extract or nil", (p,a) -> {
            var e = p.serverLevel().getCapability(Capabilities.EnergyStorage.BLOCK,target(p,a),side(a));
            return e == null ? null : Map.of("stored", e.getEnergyStored(), "capacity", e.getMaxEnergyStored(),
                "receive", e.canReceive(), "extract", e.canExtract());
        });
        bind("fluid.get", at + "up to 16 tanks or nil", (p,a) -> {
            var f = p.serverLevel().getCapability(Capabilities.FluidHandler.BLOCK,target(p,a),side(a));
            if (f == null) return null;
            return IntStream.range(0, Math.min(16, f.getTanks())).mapToObj(i -> {
                var liquid = f.getFluidInTank(i);
                return Map.of("id", BuiltInRegistries.FLUID.getKey(liquid.getFluid()).toString(),
                    "amount", liquid.getAmount(), "capacity", f.getTankCapacity(i));
            }).toList();
        });
        bind("container.get", at + "size,slots (optional offset, max 54 slots) or nil", (p,a) -> {
            var inv = p.serverLevel().getCapability(Capabilities.ItemHandler.BLOCK,target(p,a),side(a));
            if (inv == null) return null;
            int start = offset(a);
            return Map.of("size", inv.getSlots(), "slots", IntStream.range(start, Math.min(inv.getSlots(),start+54))
                .mapToObj(i -> stack(i, inv.getStackInSlot(i))).toList());
        });
    }

    public Object query(String method, JsonObject inputArgs) throws Exception {
        if (!handlers.containsKey(method) && !snapshots.containsKey(method))
            throw new IllegalArgumentException("unknown method: " + method);
        final JsonObject a = inputArgs != null ? inputArgs : new JsonObject();
        if (field(a,"query").length() > 96) throw new IllegalArgumentException("query too long");
        if (snapshots.containsKey(method)) {
            String query = field(a,"query").toLowerCase(Locale.ROOT);
            return snapshots.get(method).stream().filter(row -> query.isEmpty() || (
                row instanceof Map<?,?> fields && fields.values().stream().anyMatch(value ->
                    value instanceof String text && text.toLowerCase(Locale.ROOT).contains(query)))).skip(offset(a))
                .limit(number(a,"limit",16,1,256)).toList();
        }
        if (server.isSameThread()) {
            ServerPlayer p = server.getPlayerList().getPlayerByName(player);
            if (p == null) throw new IllegalArgumentException("configured player offline");
            return handlers.get(method).apply(p, a);
        }
        var pending = server.submit(() -> {
            ServerPlayer p = server.getPlayerList().getPlayerByName(player);
            if (p == null) throw new IllegalArgumentException("configured player offline");
            return handlers.get(method).apply(p,a);
        });
        try {
            int timeoutMs = (method.startsWith("registry.nutrition") || method.equals("inventory.full")) ? 8000 : 2500;
            return pending.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (java.util.concurrent.ExecutionException e) {
            if (e.getCause() instanceof IllegalArgumentException badInput) throw badInput;
            throw e;
        } finally {
            pending.cancel(false);
        }
    }

    private static <T> List<String> members(Registry<T> registry, JsonObject a) {
        var tag = net.minecraft.tags.TagKey.create(registry.key(),ResourceLocation.parse(field(a,"tag")));
        return registry.getTag(tag).orElseThrow(() -> new IllegalArgumentException("unknown tag"))
            .stream().skip(offset(a)).limit(64).map(h -> h.getRegisteredName()).toList();
    }

    private static List<Object> machines(ServerPlayer p, JsonObject a) {
        List<Object> result = new ArrayList<>();
        var center = p.blockPosition();
        int r = number(a, "radius", 8, 1, 64);
        int maxOut = number(a, "limit", 64, 1, 256);
        int maxScan = Math.max(4096, r * r * 16);
        int scanned = 0;
        for (int x = (center.getX()-r)>>4; x <= (center.getX()+r)>>4; x++) {
            for (int z = (center.getZ()-r)>>4; z <= (center.getZ()+r)>>4; z++) {
                var chunk = p.serverLevel().getChunkSource().getChunkNow(x,z);
                if (chunk == null) continue;
                for (var be : chunk.getBlockEntities().values()) {
                    if (++scanned > maxScan || result.size() >= maxOut) return result;
                    if (be.getBlockPos().distSqr(center) > r*r || be.isRemoved()) continue;
                    String id = id(be.getBlockState().getBlock());
                    if (matches(id,a)) result.add(Map.of("id", id, "type",
                        BuiltInRegistries.BLOCK_ENTITY_TYPE.getKey(be.getType()).toString(), "pos", xyz(be.getBlockPos())));
                }
            }
        }
        return result;
    }

    private static Registry<?> registry(JsonObject a) {
        return switch (field(a,"kind")) {
            case "block" -> BuiltInRegistries.BLOCK;
            case "item" -> BuiltInRegistries.ITEM;
            case "fluid" -> BuiltInRegistries.FLUID;
            case "entity" -> BuiltInRegistries.ENTITY_TYPE;
            default -> throw new IllegalArgumentException("expected kind item/block/fluid/entity");
        };
    }

    private static String id(Block b) { return BuiltInRegistries.BLOCK.getKey(b).toString(); }
    private static String type(Entity e) { return BuiltInRegistries.ENTITY_TYPE.getKey(e.getType()).toString(); }
    private static boolean matches(Object value, JsonObject a) {
        String q = field(a,"query");
        return q.isEmpty() || value.toString().toLowerCase(Locale.ROOT).contains(q.toLowerCase(Locale.ROOT));
    }
    private static int offset(JsonObject a) { return number(a,"offset",0,0,1000000); }
    private static Map<String,Integer> xyz(BlockPos pos) { return Map.of("x",pos.getX(),"y",pos.getY(),"z",pos.getZ()); }
    private static Object stack(int i, ItemStack s) {
        return Map.of("slot",i,"id",BuiltInRegistries.ITEM.getKey(s.getItem()).toString(),
            "count",s.getCount(),"damage",s.getDamageValue(),"maxDamage",s.getMaxDamage());
    }

    private static Direction side(JsonObject a) {
        String key = field(a,"side");
        if (key.isEmpty()) return null;
        Direction side = Direction.byName(key);
        if (side == null) throw new IllegalArgumentException("invalid side");
        return side;
    }

    private static int number(JsonObject a, String key, Integer fallback, int min, int max) {
        if (!a.has(key) && fallback != null) return fallback;
        if (a.has(key) && a.get(key).isJsonPrimitive() && a.getAsJsonPrimitive(key).isNumber()) {
            double v = a.get(key).getAsDouble();
            if (v >= min && v <= max && v == (int)v) return (int)v;
        }
        throw new IllegalArgumentException(key + " must be an integer in " + min + ".." + max);
    }

    private static BlockPos target(ServerPlayer p, JsonObject a) {
        BlockPos pos = new BlockPos(number(a,"x",null,-30000000,30000000), number(a,"y",null,-4096,4096),
            number(a,"z",null,-30000000,30000000));
        if (pos.distSqr(p.blockPosition()) > 16384 || p.level().isOutsideBuildHeight(pos) || !p.level().hasChunkAt(pos))
            throw new IllegalArgumentException("target chunk must be loaded and within 128 blocks of the player");
        return pos;
    }
}
