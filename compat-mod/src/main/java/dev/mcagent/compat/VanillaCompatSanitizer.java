package dev.mcagent.compat;

import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

import net.minecraft.core.component.DataComponentPatch;
import net.minecraft.core.component.DataComponentType;
import net.minecraft.core.component.DataComponents;
import net.minecraft.core.particles.ParticleOptions;
import net.minecraft.core.particles.ParticleType;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.syncher.EntityDataSerializer;
import net.minecraft.network.syncher.EntityDataSerializers;
import net.minecraft.network.protocol.game.ClientboundUpdateRecipesPacket;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.item.Rarity;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.item.crafting.RecipeHolder;
import net.minecraft.world.item.crafting.RecipeSerializer;
import net.neoforged.neoforge.network.registration.NetworkRegistry;

/**
 * Thread-scoped outbound wire sanitizer for vanilla-protocol (ConnectionType.OTHER)
 * connections. Active strictly inside {@link VanillaCompatPacketEncoder#encode}, so real
 * NeoForge clients, world saves, and server gameplay state are never affected.
 *
 * <p>Handles generic classes of wire incompatibilities introduced by mods:</p>
 * <ul>
 *   <li>Unnegotiated {@code ClientboundCustomPayloadPacket}s (even when written past
 *       {@code ServerCommonPacketListenerImpl.send}).</li>
 *   <li>Non-vanilla {@code DataComponentType} entries (added or removed) whose registry IDs
 *       have no length prefix in vanilla's {@code Slot} wire format.</li>
 *   <li>Extended {@code Rarity} enum ordinals beyond vanilla {@code 0..3}.</li>
 *   <li>Non-vanilla {@code EntityDataSerializer} IDs (NeoForge registers at {@code >= 256})
 *       and non-vanilla {@code ParticleType} values inside {@code SynchedEntityData} or
 *       {@code ClientboundLevelParticlesPacket}.</li>
 *   <li>Non-vanilla {@code RecipeSerializer}s and NeoForge custom {@code Ingredient}s inside
 *       {@code ClientboundUpdateRecipesPacket}.</li>
 * </ul>
 */
public final class VanillaCompatSanitizer {
    /** Vanilla 1.21.1 defines EntityDataSerializer IDs 0..30 (byte through quaternion). */
    public static final int MAX_VANILLA_ENTITY_DATA_SERIALIZER_ID = 30;
    /** Vanilla 1.21.1 Rarity enum ordinals are 0..3 (common, uncommon, rare, epic). */
    public static final int MAX_VANILLA_RARITY_ORDINAL = 3;
    /** Vanilla 1.21.1 built-in DataComponentType IDs are 0..56 (custom_data through container_loot). */
    public static final int MAX_VANILLA_DATA_COMPONENT_ID = 56;
    /** Vanilla 1.21.1 built-in ParticleType IDs are 0..108. */
    public static final int MAX_VANILLA_PARTICLE_TYPE_ID = 108;
    /** Vanilla 1.21.1 defines 23 RecipeSerializer IDs 0..22 (crafting_shaped through crafting_decorated_pot). */
    public static final int MAX_VANILLA_RECIPE_SERIALIZER_ID = 22;

    /**
     * Exact vanilla 1.21.1 RecipeSerializer ids. Backport mods can register newer-version
     * serializers (e.g. {@code minecraft:bundle_coloring} at id 25) under the {@code minecraft:}
     * namespace, so checking namespace alone is insufficient.
     */
    private static final Set<String> VANILLA_1_21_1_RECIPE_SERIALIZERS = Set.of(
            "minecraft:crafting_shaped",
            "minecraft:crafting_shapeless",
            "minecraft:crafting_special_armordye",
            "minecraft:crafting_special_bookcloning",
            "minecraft:crafting_special_mapcloning",
            "minecraft:crafting_special_mapextending",
            "minecraft:crafting_special_firework_rocket",
            "minecraft:crafting_special_firework_star",
            "minecraft:crafting_special_firework_star_fade",
            "minecraft:crafting_special_tippedarrow",
            "minecraft:crafting_special_bannerduplicate",
            "minecraft:crafting_special_shielddecoration",
            "minecraft:crafting_special_shulkerboxcoloring",
            "minecraft:crafting_special_suspiciousstew",
            "minecraft:crafting_special_repairitem",
            "minecraft:smelting",
            "minecraft:blasting",
            "minecraft:smoking",
            "minecraft:campfire_cooking",
            "minecraft:stonecutting",
            "minecraft:smithing_transform",
            "minecraft:smithing_trim",
            "minecraft:crafting_decorated_pot");

    public static final Set<String> NEOFORGE_HANDSHAKE_BUILTINS = Set.of(
            "neoforge:register",
            "neoforge:unregister",
            "neoforge:network",
            "neoforge:modded_network_query",
            "neoforge:modded_network_setup_failed",
            "c:version",
            "c:register",
            "neoforge:common_version",
            "neoforge:common_register");

    private static final ThreadLocal<Boolean> ACTIVE = ThreadLocal.withInitial(() -> Boolean.FALSE);
    private static final Map<Class<?>, Field[]> INGREDIENT_FIELDS_CACHE = new ConcurrentHashMap<>();

    private VanillaCompatSanitizer() {}

    public static void enter() {
        ACTIVE.set(Boolean.TRUE);
    }

    public static void exit() {
        ACTIVE.set(Boolean.FALSE);
    }

    public static boolean isActive() {
        return Boolean.TRUE.equals(ACTIVE.get());
    }

    public static boolean isVanillaKey(ResourceLocation id) {
        return id != null && "minecraft".equals(id.getNamespace());
    }

    /**
     * Shared guard for unnegotiated clientbound custom payloads on vanilla-protocol connections.
     */
    public static boolean shouldDropUnnegotiatedCustomPayload(Connection connection, ConnectionProtocol protocol, ResourceLocation id) {
        if (id == null || "minecraft".equals(id.getNamespace())) return false;
        if (NEOFORGE_HANDSHAKE_BUILTINS.contains(id.toString())) return false;
        if (connection != null && protocol != null && NetworkRegistry.hasChannel(connection, protocol, id)) return false;
        return true;
    }

    public static boolean isVanillaParticle(ParticleOptions options) {
        if (options == null) return false;
        ParticleType<?> type = options.getType();
        if (type == null) return false;
        int id = BuiltInRegistries.PARTICLE_TYPE.getId(type);
        return id >= 0 && id <= MAX_VANILLA_PARTICLE_TYPE_ID && isVanillaKey(BuiltInRegistries.PARTICLE_TYPE.getKey(type));
    }

    public static boolean isVanillaDataComponent(DataComponentType<?> type) {
        if (type == null) return false;
        int id = BuiltInRegistries.DATA_COMPONENT_TYPE.getId(type);
        return id >= 0 && id <= MAX_VANILLA_DATA_COMPONENT_ID && isVanillaKey(BuiltInRegistries.DATA_COMPONENT_TYPE.getKey(type));
    }

    public static boolean isVanillaRecipeSerializer(RecipeSerializer<?> serializer) {
        if (serializer == null) return false;
        int id = BuiltInRegistries.RECIPE_SERIALIZER.getId(serializer);
        ResourceLocation key = BuiltInRegistries.RECIPE_SERIALIZER.getKey(serializer);
        return id >= 0 && id <= MAX_VANILLA_RECIPE_SERIALIZER_ID && key != null && VANILLA_1_21_1_RECIPE_SERIALIZERS.contains(key.toString());
    }

    public static String particleIdOf(ParticleOptions options) {
        if (options == null || options.getType() == null) return "unknown";
        ResourceLocation key = BuiltInRegistries.PARTICLE_TYPE.getKey(options.getType());
        return key != null ? key.toString() : options.getType().getClass().getName();
    }

    /**
     * Returns {@code true} when a {@code SynchedEntityData.DataValue} cannot be safely decoded
     * by a vanilla 1.21.1 protocol client and should be omitted from the entity metadata list.
     */
    public static boolean shouldSkipEntityData(EntityDataSerializer<?> serializer, Object value) {
        int id = EntityDataSerializers.getSerializedId(serializer);
        if (id < 0 || id > MAX_VANILLA_ENTITY_DATA_SERIALIZER_ID) {
            CompatState.recordSanitizedEntityData("serializer:" + id);
            return true;
        }
        if (value instanceof ParticleOptions options && !isVanillaParticle(options)) {
            CompatState.recordSanitizedEntityData("particle:" + particleIdOf(options));
            return true;
        }
        if (value instanceof List<?> list && !list.isEmpty() && list.get(0) instanceof ParticleOptions) {
            for (Object elem : list) {
                if (elem instanceof ParticleOptions po && !isVanillaParticle(po)) {
                    CompatState.recordSanitizedEntityData("particle:" + particleIdOf(po));
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Strip non-vanilla added/removed {@link DataComponentType} entries and clamp extended
     * {@link Rarity} enum ordinals so vanilla {@code Slot} decoders never misalign.
     * Fast-path returns the original instance with zero allocation when clean.
     */
    public static DataComponentPatch sanitizeDataComponentPatch(DataComponentPatch patch) {
        if (patch == null || patch.isEmpty()) return patch;
        boolean dirty = false;
        for (Map.Entry<DataComponentType<?>, Optional<?>> entry : patch.entrySet()) {
            DataComponentType<?> type = entry.getKey();
            if (!isVanillaDataComponent(type)) {
                dirty = true;
                break;
            }
            if (type == DataComponents.RARITY && entry.getValue().isPresent()) {
                Object val = entry.getValue().get();
                if (val instanceof Rarity rarity && rarity.ordinal() > MAX_VANILLA_RARITY_ORDINAL) {
                    dirty = true;
                    break;
                }
            }
        }
        if (!dirty) return patch;

        DataComponentPatch.Builder builder = DataComponentPatch.builder();
        for (Map.Entry<DataComponentType<?>, Optional<?>> entry : patch.entrySet()) {
            DataComponentType<?> type = entry.getKey();
            ResourceLocation key = BuiltInRegistries.DATA_COMPONENT_TYPE.getKey(type);
            if (!isVanillaDataComponent(type)) {
                CompatState.recordSanitizedDataComponent(key != null ? key.toString() : "unregistered");
                continue;
            }
            Optional<?> value = entry.getValue();
            if (value.isPresent()) {
                Object raw = value.get();
                if (type == DataComponents.RARITY && raw instanceof Rarity rarity && rarity.ordinal() > MAX_VANILLA_RARITY_ORDINAL) {
                    CompatState.recordSanitizedRarity(rarity.name());
                    builder.set(DataComponents.RARITY, Rarity.EPIC);
                } else {
                    setUnchecked(builder, type, raw);
                }
            } else {
                builder.remove(type);
            }
        }
        return builder.build();
    }

    @SuppressWarnings("unchecked")
    private static <T> void setUnchecked(DataComponentPatch.Builder builder, DataComponentType<T> type, Object value) {
        builder.set(type, (T) value);
    }

    /**
     * Filter {@link ClientboundUpdateRecipesPacket} so only recipes with vanilla serializers
     * and non-custom ingredients are sent to vanilla-protocol clients.
     */
    public static ClientboundUpdateRecipesPacket sanitizeRecipesPacket(ClientboundUpdateRecipesPacket packet) {
        List<RecipeHolder<?>> original = packet.getRecipes();
        if (original == null || original.isEmpty()) return packet;
        List<RecipeHolder<?>> kept = null;
        for (int i = 0; i < original.size(); i++) {
            RecipeHolder<?> holder = original.get(i);
            String dropReason = recipeDropReason(holder);
            if (dropReason != null) {
                if (kept == null) {
                    kept = new ArrayList<>(original.size());
                    for (int j = 0; j < i; j++) kept.add(original.get(j));
                }
                CompatState.recordFilteredModdedRecipe(dropReason);
            } else if (kept != null) {
                kept.add(holder);
            }
        }
        return kept == null ? packet : new ClientboundUpdateRecipesPacket(kept);
    }

    private static String recipeDropReason(RecipeHolder<?> holder) {
        if (holder == null || holder.value() == null) return "null_recipe";
        Recipe<?> recipe = holder.value();
        RecipeSerializer<?> serializer = recipe.getSerializer();
        ResourceLocation key = BuiltInRegistries.RECIPE_SERIALIZER.getKey(serializer);
        if (!isVanillaRecipeSerializer(serializer)) {
            return key != null ? key.toString() : serializer.getClass().getName();
        }
        try {
            if (hasCustomIngredient(recipe)) {
                return "custom_ingredient:" + key;
            }
        } catch (Throwable ignored) {
            // Best effort: some special recipes throw on getIngredients()
        }
        return null;
    }

    private static boolean hasCustomIngredient(Recipe<?> recipe) {
        for (Ingredient ingredient : recipe.getIngredients()) {
            if (ingredient != null && ingredient.isCustom()) return true;
        }
        for (Field field : ingredientFields(recipe.getClass())) {
            try {
                if (field.get(recipe) instanceof Ingredient ing && ing.isCustom()) return true;
            } catch (Throwable ignored) {
                // ignore inaccessible field
            }
        }
        return false;
    }

    private static Field[] ingredientFields(Class<?> type) {
        return INGREDIENT_FIELDS_CACHE.computeIfAbsent(type, cls -> {
            List<Field> found = new ArrayList<>();
            for (Class<?> cur = cls; cur != null && cur != Object.class; cur = cur.getSuperclass()) {
                for (Field f : cur.getDeclaredFields()) {
                    if (Ingredient.class.isAssignableFrom(f.getType())) {
                        try {
                            f.setAccessible(true);
                            found.add(f);
                        } catch (Throwable ignored) {
                            // skip inaccessible field
                        }
                    }
                }
            }
            return found.toArray(new Field[0]);
        });
    }
}
