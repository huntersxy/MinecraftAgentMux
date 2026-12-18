package dev.mcagent.compat;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

import net.minecraft.core.BlockPos;
import net.minecraft.core.NonNullList;
import net.minecraft.core.RegistryAccess;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.tags.BlockTags;
import net.minecraft.world.entity.EntityType;
import net.minecraft.world.entity.EquipmentSlot;
import net.minecraft.world.entity.MobCategory;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.item.ArmorItem;
import net.minecraft.world.item.AxeItem;
import net.minecraft.world.item.HoeItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.PickaxeItem;
import net.minecraft.world.item.ShieldItem;
import net.minecraft.world.item.ShovelItem;
import net.minecraft.world.item.SwordItem;
import net.minecraft.world.item.TieredItem;
import net.minecraft.world.item.crafting.AbstractCookingRecipe;
import net.minecraft.world.item.crafting.BlastingRecipe;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.item.crafting.RecipeHolder;
import net.minecraft.world.item.crafting.ShapedRecipe;
import net.minecraft.world.item.crafting.ShapelessRecipe;
import net.minecraft.world.item.crafting.SmokingRecipe;
import net.minecraft.world.level.EmptyBlockGetter;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.state.BlockState;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Exports all non-vanilla (modded) NeoForge registries — blocks (with wire stateIds, collision,
 * hardness, mining tool & harvest tier), items (with food/armor/tool metadata), entities,
 * crafting recipes, and cooking/smelting recipes — into a compact JSON snapshot that protocol
 * bots (Mineflayer / Azalea) can hot-inject into their local registry.
 */
public final class CompatRegistryExporter {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");
    private static final int SCHEMA_VERSION = 1;
    private static final int MAX_RECIPE_CHOICES = 8;

    public record Snapshot(
            String hash,
            String generatedAt,
            Map<String, Object> summary,
            Map<String, Object> data,
            String json,
            byte[] utf8Bytes,
            Map<Integer, Map<String, Object>> blockByStateId,
            Map<Integer, Map<String, Object>> itemById) {}

    private static volatile Snapshot currentSnapshot = null;

    private CompatRegistryExporter() {}

    public static Snapshot current() {
        return currentSnapshot;
    }

    public static Snapshot export(MinecraftServer server) {
        long t0 = System.currentTimeMillis();
        Set<String> modNamespaces = new TreeSet<>();
        List<Map<String, Object>> blocks = new ArrayList<>();
        List<Map<String, Object>> items = new ArrayList<>();
        List<Map<String, Object>> entities = new ArrayList<>();
        List<Map<String, Object>> craftingRecipes = new ArrayList<>();
        List<Map<String, Object>> smeltingRecipes = new ArrayList<>();
        Map<Integer, Map<String, Object>> blockByStateId = new LinkedHashMap<>();
        Map<Integer, Map<String, Object>> itemById = new LinkedHashMap<>();

        exportBlocks(blocks, blockByStateId, modNamespaces);
        exportItems(items, itemById, modNamespaces);
        exportEntities(entities, modNamespaces);
        if (server != null) {
            exportRecipes(server, craftingRecipes, smeltingRecipes, modNamespaces);
        }

        String generatedAt = Instant.now().toString();
        Map<String, Object> counts = new LinkedHashMap<>();
        counts.put("mods", modNamespaces.size());
        counts.put("blocks", blocks.size());
        counts.put("blockStates", blockByStateId.size());
        counts.put("items", items.size());
        counts.put("entities", entities.size());
        counts.put("craftingRecipes", craftingRecipes.size());
        counts.put("smeltingRecipes", smeltingRecipes.size());

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("ok", true);
        payload.put("schemaVersion", SCHEMA_VERSION);
        payload.put("minecraft", "1.21.1");
        payload.put("adapter", CompatConfig.adapterId());
        payload.put("modVersion", McAgentCompatMod.VERSION);
        payload.put("mods", new ArrayList<>(modNamespaces));
        payload.put("counts", counts);
        payload.put("blocks", blocks);
        payload.put("items", items);
        payload.put("entities", entities);
        payload.put("craftingRecipes", craftingRecipes);
        payload.put("smeltingRecipes", smeltingRecipes);

        String preHashJson = CompatJson.toJson(payload);
        String hash = sha256Hex(preHashJson).substring(0, 16);
        payload.put("hash", hash);
        payload.put("generatedAt", generatedAt);

        String finalJson = CompatJson.toJson(payload);
        byte[] utf8Bytes = finalJson.getBytes(StandardCharsets.UTF_8);

        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("ok", true);
        summary.put("schemaVersion", SCHEMA_VERSION);
        summary.put("minecraft", "1.21.1");
        summary.put("adapter", CompatConfig.adapterId());
        summary.put("modVersion", McAgentCompatMod.VERSION);
        summary.put("hash", hash);
        summary.put("generatedAt", generatedAt);
        summary.put("mods", new ArrayList<>(modNamespaces));
        summary.put("counts", counts);
        summary.put("snapshotBytes", utf8Bytes.length);

        Snapshot snap = new Snapshot(hash, generatedAt, summary, payload, finalJson, utf8Bytes, blockByStateId, itemById);
        currentSnapshot = snap;

        long elapsed = System.currentTimeMillis() - t0;
        LOG.info("[minecraftagentmux-compat] exported modded registry snapshot hash={} in {}ms: mods={} blocks={} states={} items={} entities={} crafting={} smelting={} size={}B",
                hash, elapsed, modNamespaces.size(), blocks.size(), blockByStateId.size(),
                items.size(), entities.size(), craftingRecipes.size(), smeltingRecipes.size(), utf8Bytes.length);

        if (server != null && CompatConfig.registryWriteFile()) {
            try {
                Path outPath = server.getServerDirectory().resolve("mcagent-registry-snapshot.json");
                Files.write(outPath, utf8Bytes);
                LOG.info("[minecraftagentmux-compat] wrote registry snapshot file: {}", outPath.toAbsolutePath());
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] failed to write registry snapshot file: {}", t.toString());
            }
        }
        return snap;
    }

    private static void exportBlocks(
            List<Map<String, Object>> out,
            Map<Integer, Map<String, Object>> byStateId,
            Set<String> modNamespaces) {
        for (Block block : BuiltInRegistries.BLOCK) {
            ResourceLocation key = BuiltInRegistries.BLOCK.getKey(block);
            if (key == null || "minecraft".equals(key.getNamespace())) continue;
            modNamespaces.add(key.getNamespace());
            try {
                int numericId = BuiltInRegistries.BLOCK.getId(block);
                BlockState defState = block.defaultBlockState();
                int defaultStateId = Block.BLOCK_STATE_REGISTRY.getId(defState);

                int minState = Integer.MAX_VALUE;
                int maxState = -1;
                List<Integer> allStateIds = new ArrayList<>();
                for (BlockState st : block.getStateDefinition().getPossibleStates()) {
                    int sid = Block.BLOCK_STATE_REGISTRY.getId(st);
                    if (sid >= 0) {
                        allStateIds.add(sid);
                        if (sid < minState) minState = sid;
                        if (sid > maxState) maxState = sid;
                    }
                }
                if (allStateIds.isEmpty() && defaultStateId >= 0) {
                    minState = defaultStateId;
                    maxState = defaultStateId;
                    allStateIds.add(defaultStateId);
                }
                if (minState == Integer.MAX_VALUE) continue;

                float hardness = 1.5f;
                try {
                    hardness = defState.getDestroySpeed(EmptyBlockGetter.INSTANCE, BlockPos.ZERO);
                } catch (Throwable ignored) {
                    hardness = 1.5f;
                }
                boolean emptyCollision = false;
                try {
                    emptyCollision = defState.getCollisionShape(EmptyBlockGetter.INSTANCE, BlockPos.ZERO).isEmpty();
                } catch (Throwable ignored) {
                    try {
                        emptyCollision = !defState.blocksMotion();
                    } catch (Throwable ignored2) {
                        emptyCollision = false;
                    }
                }
                boolean isAir = defState.isAir();
                boolean diggable = !isAir && hardness >= 0.0f && Float.isFinite(hardness);
                boolean transparent = false;
                try {
                    transparent = !defState.canOcclude();
                } catch (Throwable ignored) {
                    transparent = emptyCollision;
                }

                String material = null;
                if (defState.is(BlockTags.MINEABLE_WITH_PICKAXE)) material = "mineable/pickaxe";
                else if (defState.is(BlockTags.MINEABLE_WITH_AXE)) material = "mineable/axe";
                else if (defState.is(BlockTags.MINEABLE_WITH_SHOVEL)) material = "mineable/shovel";
                else if (defState.is(BlockTags.MINEABLE_WITH_HOE)) material = "mineable/hoe";

                String harvestTier = null;
                if (defState.is(BlockTags.NEEDS_DIAMOND_TOOL)) harvestTier = "diamond";
                else if (defState.is(BlockTags.NEEDS_IRON_TOOL)) harvestTier = "iron";
                else if (defState.is(BlockTags.NEEDS_STONE_TOOL)) harvestTier = "stone";
                else if (defState.requiresCorrectToolForDrops()) harvestTier = "wood";

                Item asItem = block.asItem();
                Integer dropItemId = (asItem != null && asItem != Items.AIR)
                        ? BuiltInRegistries.ITEM.getId(asItem)
                        : null;

                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("id", numericId);
                entry.put("name", key.toString());
                entry.put("displayName", cleanDisplayName(safeName(() -> block.getName().getString()), key.getPath()));
                entry.put("minStateId", minState);
                entry.put("maxStateId", maxState);
                entry.put("defaultState", defaultStateId >= 0 ? defaultStateId : minState);
                if (maxState - minState + 1 != allStateIds.size()) {
                    entry.put("stateIds", allStateIds);
                }
                entry.put("hardness", Float.isFinite(hardness) ? Math.round(hardness * 100.0) / 100.0 : -1);
                entry.put("diggable", diggable);
                entry.put("boundingBox", (isAir || emptyCollision) ? "empty" : "block");
                entry.put("transparent", transparent);
                if (material != null) entry.put("material", material);
                if (harvestTier != null) entry.put("harvestTier", harvestTier);
                if (dropItemId != null && dropItemId > 0) entry.put("dropItemId", dropItemId);

                out.add(entry);
                for (int sid : allStateIds) {
                    byStateId.put(sid, entry);
                }
            } catch (Throwable t) {
                LOG.debug("[minecraftagentmux-compat] skipped block {}: {}", key, t.toString());
            }
        }
        out.sort(Comparator.comparingInt(m -> ((Number) m.get("id")).intValue()));
    }

    private static void exportItems(
            List<Map<String, Object>> out,
            Map<Integer, Map<String, Object>> byId,
            Set<String> modNamespaces) {
        for (Item item : BuiltInRegistries.ITEM) {
            ResourceLocation key = BuiltInRegistries.ITEM.getKey(item);
            if (key == null || "minecraft".equals(key.getNamespace())) continue;
            modNamespaces.add(key.getNamespace());
            try {
                int numericId = BuiltInRegistries.ITEM.getId(item);
                ItemStack stack = new ItemStack(item);
                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("id", numericId);
                entry.put("name", key.toString());
                entry.put("displayName", cleanDisplayName(safeName(() -> item.getDescription().getString()), key.getPath()));
                entry.put("stackSize", item.getDefaultMaxStackSize());
                int maxDamage = stack.getMaxDamage();
                if (maxDamage > 0) entry.put("maxDurability", maxDamage);

                FoodProperties fp = null;
                try {
                    fp = item.getFoodProperties(stack, null);
                } catch (Throwable ignored) {
                    fp = null;
                }
                if (fp != null) {
                    Map<String, Object> food = new LinkedHashMap<>();
                    food.put("nutrition", fp.nutrition());
                    food.put("saturation", Math.round(fp.saturation() * 100.0) / 100.0);
                    entry.put("food", food);
                }

                if (item instanceof ArmorItem armor) {
                    String slot = armorSlotName(armor.getEquipmentSlot());
                    if (slot != null) {
                        Map<String, Object> arm = new LinkedHashMap<>();
                        arm.put("slot", slot);
                        arm.put("defense", armor.getDefense());
                        arm.put("toughness", Math.round(armor.getToughness() * 100.0) / 100.0);
                        entry.put("armor", arm);
                    }
                }

                String toolKind = null;
                if (item instanceof PickaxeItem) toolKind = "pickaxe";
                else if (item instanceof AxeItem) toolKind = "axe";
                else if (item instanceof ShovelItem) toolKind = "shovel";
                else if (item instanceof HoeItem) toolKind = "hoe";
                else if (item instanceof SwordItem) toolKind = "sword";
                else if (item instanceof ShieldItem) toolKind = "shield";
                if (toolKind != null) {
                    Map<String, Object> tool = new LinkedHashMap<>();
                    tool.put("kind", toolKind);
                    if (item instanceof TieredItem tiered) {
                        try {
                            tool.put("speed", Math.round(tiered.getTier().getSpeed() * 100.0) / 100.0);
                            tool.put("attackBonus", Math.round(tiered.getTier().getAttackDamageBonus() * 100.0) / 100.0);
                        } catch (Throwable ignored) {
                            /* best effort */
                        }
                    }
                    entry.put("tool", tool);
                }

                out.add(entry);
                byId.put(numericId, entry);
            } catch (Throwable t) {
                LOG.debug("[minecraftagentmux-compat] skipped item {}: {}", key, t.toString());
            }
        }
        out.sort(Comparator.comparingInt(m -> ((Number) m.get("id")).intValue()));
    }

    private static void exportEntities(List<Map<String, Object>> out, Set<String> modNamespaces) {
        for (EntityType<?> type : BuiltInRegistries.ENTITY_TYPE) {
            ResourceLocation key = BuiltInRegistries.ENTITY_TYPE.getKey(type);
            if (key == null || "minecraft".equals(key.getNamespace())) continue;
            modNamespaces.add(key.getNamespace());
            try {
                int numericId = BuiltInRegistries.ENTITY_TYPE.getId(type);
                MobCategory cat = type.getCategory();
                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("id", numericId);
                entry.put("name", key.toString());
                entry.put("displayName", cleanDisplayName(safeName(() -> type.getDescription().getString()), key.getPath()));
                entry.put("category", cat != null ? cat.getName() : "misc");
                entry.put("hostile", cat == MobCategory.MONSTER);
                entry.put("width", Math.round(type.getWidth() * 100.0) / 100.0);
                entry.put("height", Math.round(type.getHeight() * 100.0) / 100.0);
                out.add(entry);
            } catch (Throwable t) {
                LOG.debug("[minecraftagentmux-compat] skipped entity {}: {}", key, t.toString());
            }
        }
        out.sort(Comparator.comparingInt(m -> ((Number) m.get("id")).intValue()));
    }

    private static void exportRecipes(
            MinecraftServer server,
            List<Map<String, Object>> craftingOut,
            List<Map<String, Object>> smeltingOut,
            Set<String> modNamespaces) {
        RegistryAccess access = server.registryAccess();
        for (RecipeHolder<?> holder : server.getRecipeManager().getRecipes()) {
            try {
                Recipe<?> recipe = holder.value();
                ItemStack res = recipe.getResultItem(access);
                if (res == null || res.isEmpty()) continue;
                ResourceLocation resKey = BuiltInRegistries.ITEM.getKey(res.getItem());
                if (resKey == null) continue;
                int resId = BuiltInRegistries.ITEM.getId(res.getItem());
                boolean resultModded = !"minecraft".equals(resKey.getNamespace());

                if (recipe instanceof ShapedRecipe shaped) {
                    int w = shaped.getWidth();
                    int h = shaped.getHeight();
                    NonNullList<Ingredient> ings = shaped.getIngredients();
                    boolean anyModded = resultModded;
                    List<List<List<Integer>>> shape = new ArrayList<>();
                    for (int row = 0; row < h; row++) {
                        List<List<Integer>> rowList = new ArrayList<>();
                        for (int col = 0; col < w; col++) {
                            int idx = row * w + col;
                            Ingredient ing = idx < ings.size() ? ings.get(idx) : Ingredient.EMPTY;
                            List<Integer> choices = ingredientItemIds(ing);
                            if (choices != null && hasModdedItem(choices)) anyModded = true;
                            rowList.add(choices);
                        }
                        shape.add(rowList);
                    }
                    if (!anyModded) continue;
                    Map<String, Object> rec = new LinkedHashMap<>();
                    rec.put("id", holder.id().toString());
                    rec.put("type", "shaped");
                    rec.put("resultId", resId);
                    rec.put("result", formatItemName(resKey));
                    rec.put("count", res.getCount());
                    rec.put("width", w);
                    rec.put("height", h);
                    rec.put("inShape", shape);
                    craftingOut.add(rec);
                } else if (recipe instanceof ShapelessRecipe shapeless) {
                    boolean anyModded = resultModded;
                    List<List<Integer>> ingList = new ArrayList<>();
                    for (Ingredient ing : shapeless.getIngredients()) {
                        List<Integer> choices = ingredientItemIds(ing);
                        if (choices == null || choices.isEmpty()) continue;
                        if (hasModdedItem(choices)) anyModded = true;
                        ingList.add(choices);
                    }
                    if (!anyModded || ingList.isEmpty()) continue;
                    Map<String, Object> rec = new LinkedHashMap<>();
                    rec.put("id", holder.id().toString());
                    rec.put("type", "shapeless");
                    rec.put("resultId", resId);
                    rec.put("result", formatItemName(resKey));
                    rec.put("count", res.getCount());
                    rec.put("ingredients", ingList);
                    craftingOut.add(rec);
                } else if (recipe instanceof AbstractCookingRecipe cooking) {
                    NonNullList<Ingredient> ings = cooking.getIngredients();
                    if (ings.isEmpty()) continue;
                    List<Integer> inputIds = ingredientItemIds(ings.get(0));
                    if (inputIds == null || inputIds.isEmpty()) continue;
                    boolean anyModded = resultModded || hasModdedItem(inputIds);
                    if (!anyModded) continue;
                    List<String> inputNames = new ArrayList<>();
                    for (int iid : inputIds) {
                        Item it = BuiltInRegistries.ITEM.byId(iid);
                        ResourceLocation ik = BuiltInRegistries.ITEM.getKey(it);
                        if (ik != null) inputNames.add(formatItemName(ik));
                    }
                    String station = "furnace";
                    if (cooking instanceof BlastingRecipe) station = "blast_furnace";
                    else if (cooking instanceof SmokingRecipe) station = "smoker";
                    Map<String, Object> rec = new LinkedHashMap<>();
                    rec.put("id", holder.id().toString());
                    rec.put("station", station);
                    rec.put("inputs", inputNames);
                    rec.put("output", formatItemName(resKey));
                    rec.put("outputId", resId);
                    rec.put("cookingTime", cooking.getCookingTime());
                    smeltingOut.add(rec);
                }
            } catch (Throwable t) {
                LOG.debug("[minecraftagentmux-compat] skipped recipe {}: {}", holder.id(), t.toString());
            }
        }
    }

    private static List<Integer> ingredientItemIds(Ingredient ing) {
        if (ing == null || ing.isEmpty()) return null;
        ItemStack[] stacks = ing.getItems();
        if (stacks == null || stacks.length == 0) return null;
        Set<Integer> ids = new LinkedHashSet<>();
        for (ItemStack st : stacks) {
            if (st == null || st.isEmpty()) continue;
            int id = BuiltInRegistries.ITEM.getId(st.getItem());
            if (id > 0) ids.add(id);
            if (ids.size() >= MAX_RECIPE_CHOICES) break;
        }
        return ids.isEmpty() ? null : new ArrayList<>(ids);
    }

    private static boolean hasModdedItem(List<Integer> itemIds) {
        for (int id : itemIds) {
            Item it = BuiltInRegistries.ITEM.byId(id);
            ResourceLocation k = BuiltInRegistries.ITEM.getKey(it);
            if (k != null && !"minecraft".equals(k.getNamespace())) return true;
        }
        return false;
    }

    private static String formatItemName(ResourceLocation rl) {
        return "minecraft".equals(rl.getNamespace()) ? rl.getPath() : rl.toString();
    }

    private static String armorSlotName(EquipmentSlot slot) {
        if (slot == null) return null;
        return switch (slot) {
            case HEAD -> "head";
            case CHEST -> "torso";
            case LEGS -> "legs";
            case FEET -> "feet";
            default -> null;
        };
    }

    private static String safeName(java.util.function.Supplier<String> fn) {
        try {
            return fn.get();
        } catch (Throwable ignored) {
            return "";
        }
    }

    private static String cleanDisplayName(String raw, String fallbackPath) {
        if (raw != null && !raw.isBlank()
                && !raw.startsWith("block.")
                && !raw.startsWith("item.")
                && !raw.startsWith("entity.")) {
            return raw;
        }
        String[] parts = String.valueOf(fallbackPath).split("[_\\-]+");
        StringBuilder sb = new StringBuilder();
        for (String p : parts) {
            if (p.isEmpty()) continue;
            if (!sb.isEmpty()) sb.append(' ');
            sb.append(Character.toUpperCase(p.charAt(0)));
            if (p.length() > 1) sb.append(p.substring(1).toLowerCase(Locale.ROOT));
        }
        return sb.isEmpty() ? String.valueOf(fallbackPath) : sb.toString();
    }

    private static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] dig = md.digest(input.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(dig);
        } catch (Throwable t) {
            return Integer.toHexString(input.hashCode());
        }
    }
}
