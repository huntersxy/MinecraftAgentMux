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
        bind("inventory.hands", "() -> main,off", (p,a) ->
            Map.of("main", stack(p.getInventory().selected, p.getMainHandItem()), "off", stack(40, p.getOffhandItem())));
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
                "blockEntity", state.hasBlockEntity());
        });
        bind("world.biome", "{x,y,z} -> biome id,temperature,sky", (p,a) -> {
            BlockPos pos = target(p,a);
            var biome = p.level().getBiome(pos);
            return Map.of("id", biome.getRegisteredName(), "temperature", biome.value().getBaseTemperature(),
                "sky", p.level().canSeeSky(pos));
        });
        bind("world.findBlockEntities", "{radius?=8,query?} -> nearby machines {id,type,pos}, max radius 16, max 64", LuaApi::machines);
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
        bind("world.findBlocks", "{radius?=3,query?} -> blocks {id,pos}, max radius 4, max 64", (p,a) -> {
            int r = number(a, "radius", 3, 1, 4);
            BlockPos center = p.blockPosition();
            return BlockPos.betweenClosedStream(center.offset(-r,-r,-r), center.offset(r,r,r))
                .filter(pos -> p.level().hasChunkAt(pos) && !p.level().isOutsideBuildHeight(pos))
                .map(pos -> Map.of("id", id(p.level().getBlockState(pos).getBlock()), "pos", xyz(pos)))
                .filter(row -> matches(row.get("id"), a)).limit(64).toList();
        });
    }

    private void registerEntities() {
        bind("entity.nearby", "{radius?=8,query?} -> nearby entities {id,type,pos}, max radius 16, max 64", (p,a) -> {
            int r = number(a, "radius", 8, 1, 16);
            return p.serverLevel().getEntities(p, new AABB(p.blockPosition()).inflate(r),
                e -> !e.isInvisibleTo(p) && e.blockPosition().distSqr(p.blockPosition()) <= r*r)
                .stream().filter(e -> matches(type(e), a)).limit(64)
                .map(e -> Map.of("id", e.getId(), "type", type(e), "pos", xyz(e.blockPosition()))).toList();
        });
        bind("entity.get", "{id} -> nearby visible entity, health or dropped stack when applicable", (p,a) -> {
            Entity e = p.serverLevel().getEntity(number(a,"id",null,Integer.MIN_VALUE,Integer.MAX_VALUE));
            if (e == null || e.isInvisibleTo(p) || e.blockPosition().distSqr(p.blockPosition()) > 256) return null;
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
            var recipe = server.getRecipeManager().byKey(ResourceLocation.parse(field(a,"id")))
                .orElseThrow(() -> new IllegalArgumentException("unknown recipe")).value();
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

    public Object query(String method, JsonObject a) throws Exception {
        if (field(a,"query").length() > 96) throw new IllegalArgumentException("query too long");
        if (snapshots.containsKey(method)) {
            String query = field(a,"query").toLowerCase(Locale.ROOT);
            return snapshots.get(method).stream().filter(row -> query.isEmpty() || (
                row instanceof Map<?,?> fields && fields.values().stream().anyMatch(value ->
                    value instanceof String text && text.toLowerCase(Locale.ROOT).contains(query)))).skip(offset(a))
                .limit(number(a,"limit",4,1,16)).toList();
        }
        // Pace game work outside the tick thread. Never block the server waiting for Lua.
        Thread.sleep(50);
        var pending = server.submit(() -> {
            ServerPlayer p = server.getPlayerList().getPlayerByName(player);
            if (p == null) throw new IllegalArgumentException("configured player offline");
            return handlers.get(method).apply(p,a);
        });
        try {
            return pending.get(750, TimeUnit.MILLISECONDS);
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
        int r = number(a, "radius", 8, 1, 16);
        int scanned = 0;
        for (int x = (center.getX()-r)>>4; x <= (center.getX()+r)>>4; x++) {
            for (int z = (center.getZ()-r)>>4; z <= (center.getZ()+r)>>4; z++) {
                var chunk = p.serverLevel().getChunkSource().getChunkNow(x,z);
                if (chunk == null) continue;
                for (var be : chunk.getBlockEntities().values()) {
                    if (++scanned > 4096 || result.size() == 64) return result;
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
        if (pos.distSqr(p.blockPosition()) > 256 || p.level().isOutsideBuildHeight(pos) || !p.level().hasChunkAt(pos))
            throw new IllegalArgumentException("target must be loaded and within 16 blocks");
        return pos;
    }
}
