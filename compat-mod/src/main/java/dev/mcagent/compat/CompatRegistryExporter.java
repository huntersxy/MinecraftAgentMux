package dev.mcagent.compat;

import java.io.InputStream;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Holder;
import net.minecraft.core.NonNullList;
import net.minecraft.core.RegistryAccess;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.ItemTags;
import net.minecraft.tags.TagKey;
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
    private static final int SCHEMA_VERSION = 3;
    private static final int MAX_RECIPE_CHOICES = 128;
    // Vanilla 1.21.1 registry max raw IDs (verified against vanilla minecraft-data 1.21.1:
    // items max 1332 (count 1333), blocks max 1059, entity types max 129). Mod-added entries
    // (including VanillaBackport entries in the minecraft: namespace like straw_bed) get raw
    // IDs strictly above these thresholds while vanilla IDs stay unchanged.
    private static final int VANILLA_MAX_ITEM_ID = 1332;
    private static final int VANILLA_MAX_BLOCK_ID = 1059;
    private static final int VANILLA_MAX_ENTITY_ID = 129;

    private record LangBundle(Map<String, String> zh, Map<String, String> en) {}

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
        List<Map<String, Object>> vanillaBlockStates = new ArrayList<>();
        List<Map<String, Object>> items = new ArrayList<>();
        List<Map<String, Object>> entities = new ArrayList<>();
        List<Map<String, Object>> craftingRecipes = new ArrayList<>();
        List<Map<String, Object>> smeltingRecipes = new ArrayList<>();
        Map<Integer, Map<String, Object>> blockByStateId = new LinkedHashMap<>();
        Map<Integer, Map<String, Object>> itemById = new LinkedHashMap<>();
        Map<String, List<String>> tags = new LinkedHashMap<>();

        // Registry namespaces miss server-only utilities that register no content.
        List<Map<String, String>> loadedMods = new ArrayList<>();
        boolean modListComplete = false;
        try {
            for (var mod : net.neoforged.fml.ModList.get().getMods()) {
                loadedMods.add(Map.of("id", mod.getModId(), "name", mod.getDisplayName(),
                        "version", mod.getVersion().toString()));
            }
            loadedMods.sort(Comparator.comparing(row -> row.get("id")));
            modListComplete = true;
        } catch (RuntimeException e) {
            LOG.warn("Could not enumerate loaded mods", e);
        }
        CompatGuides guides = new CompatGuides();
        LangBundle lang = loadModLangMaps(server, guides);
        exportBlocks(blocks, vanillaBlockStates, blockByStateId, modNamespaces, lang);
        exportItems(items, itemById, modNamespaces, lang);
        exportEntities(entities, modNamespaces, lang);
        exportCommonItemTags(tags);
        if (server != null) {
            exportRecipes(server, craftingRecipes, smeltingRecipes, modNamespaces);
        }

        String generatedAt = Instant.now().toString();
        Map<String, Object> counts = new LinkedHashMap<>();
        counts.put("mods", modNamespaces.size());
        counts.put("loadedMods", loadedMods.size());
        counts.put("guides", guides.pages().size());
        counts.put("blocks", blocks.size());
        counts.put("blockStates", blockByStateId.size());
        counts.put("items", items.size());
        counts.put("entities", entities.size());
        counts.put("craftingRecipes", craftingRecipes.size());
        counts.put("smeltingRecipes", smeltingRecipes.size());
        counts.put("zhLangKeys", lang.zh().size());
        counts.put("tags", tags.size());

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("ok", true);
        payload.put("schemaVersion", SCHEMA_VERSION);
        payload.put("minecraft", "1.21.1");
        payload.put("adapter", CompatConfig.adapterId());
        payload.put("modVersion", McAgentCompatMod.VERSION);
        payload.put("mods", new ArrayList<>(modNamespaces));
        payload.put("loadedMods", loadedMods);
        payload.put("modListComplete", modListComplete);
        payload.put("guides", guides.pages());
        payload.put("guidesTruncated", guides.truncated());
        payload.put("counts", counts);
        payload.put("tags", tags);
        payload.put("blocks", blocks);
        payload.put("vanillaBlockStates", vanillaBlockStates);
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
        summary.put("loadedMods", loadedMods);
        summary.put("modListComplete", modListComplete);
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
            List<Map<String, Object>> vanillaStateOut,
            Map<Integer, Map<String, Object>> byStateId,
            Set<String> modNamespaces,
            LangBundle lang) {
        for (Block block : BuiltInRegistries.BLOCK) {
            ResourceLocation key = BuiltInRegistries.BLOCK.getKey(block);
            if (key == null) continue;
            int numericId = BuiltInRegistries.BLOCK.getId(block);
            if ("minecraft".equals(key.getNamespace()) && numericId <= VANILLA_MAX_BLOCK_ID) {
                try {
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
                    if (minState != Integer.MAX_VALUE) {
                        Map<String, Object> vEntry = new LinkedHashMap<>();
                        vEntry.put("name", key.toString());
                        vEntry.put("minStateId", minState);
                        vEntry.put("maxStateId", maxState);
                        vEntry.put("defaultState", defaultStateId >= 0 ? defaultStateId : minState);
                        if (maxState - minState + 1 != allStateIds.size()) {
                            vEntry.put("stateIds", allStateIds);
                        }
                        vanillaStateOut.add(vEntry);
                    }
                } catch (Throwable ignored) {
                    // skip unqueryable vanilla block
                }
                continue;
            }
            if (!"minecraft".equals(key.getNamespace())) modNamespaces.add(key.getNamespace());
            try {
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
                String descId = safeName(block::getDescriptionId);
                String enName = resolveEnName(descId, safeName(() -> block.getName().getString()), key.getPath(), lang);
                String zhName = resolveZhName(descId, key, "block", lang);
                String desc = resolveDescription(descId, key, lang);
                if (desc == null) desc = synthesizeBlockDesc(material, harvestTier, diggable);
                entry.put("displayName", enName);
                if (zhName != null) entry.put("zhName", zhName);
                if (desc != null) entry.put("description", desc);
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
                entry.put("isBed", block instanceof net.minecraft.world.level.block.BedBlock);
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
            Set<String> modNamespaces,
            LangBundle lang) {
        for (Item item : BuiltInRegistries.ITEM) {
            ResourceLocation key = BuiltInRegistries.ITEM.getKey(item);
            if (key == null) continue;
            int numericId = BuiltInRegistries.ITEM.getId(item);
            if ("minecraft".equals(key.getNamespace()) && numericId <= VANILLA_MAX_ITEM_ID) continue;
            if (!"minecraft".equals(key.getNamespace())) modNamespaces.add(key.getNamespace());
            try {
                ItemStack stack = new ItemStack(item);
                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("id", numericId);
                entry.put("name", key.toString());
                String descId = safeName(item::getDescriptionId);
                String enName = resolveEnName(descId, safeName(() -> item.getDescription().getString()), key.getPath(), lang);
                String zhName = resolveZhName(descId, key, "item", lang);
                entry.put("displayName", enName);
                if (zhName != null) entry.put("zhName", zhName);
                entry.put("stackSize", item.getDefaultMaxStackSize());
                boolean bedItem = item instanceof net.minecraft.world.item.BlockItem bi
                        && bi.getBlock() instanceof net.minecraft.world.level.block.BedBlock;
                entry.put("isBedItem", bedItem);
                if (item instanceof net.minecraft.world.item.BlockItem bi2) {
                    entry.put("blockClass", bi2.getBlock().getClass().getSimpleName());
                }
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

                String desc = resolveDescription(descId, key, lang);
                if (desc == null) desc = synthesizeItemDesc(fp, item instanceof ArmorItem a ? a : null, toolKind, maxDamage);
                if (desc != null) entry.put("description", desc);

                out.add(entry);
                byId.put(numericId, entry);
            } catch (Throwable t) {
                LOG.debug("[minecraftagentmux-compat] skipped item {}: {}", key, t.toString());
            }
        }
        out.sort(Comparator.comparingInt(m -> ((Number) m.get("id")).intValue()));
    }

    private static void exportEntities(List<Map<String, Object>> out, Set<String> modNamespaces, LangBundle lang) {
        for (EntityType<?> type : BuiltInRegistries.ENTITY_TYPE) {
            ResourceLocation key = BuiltInRegistries.ENTITY_TYPE.getKey(type);
            if (key == null) continue;
            int numericId = BuiltInRegistries.ENTITY_TYPE.getId(type);
            if ("minecraft".equals(key.getNamespace()) && numericId <= VANILLA_MAX_ENTITY_ID) continue;
            if (!"minecraft".equals(key.getNamespace())) modNamespaces.add(key.getNamespace());
            try {
                MobCategory cat = type.getCategory();
                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("id", numericId);
                entry.put("name", key.toString());
                String descId = safeName(type::getDescriptionId);
                String enName = resolveEnName(descId, safeName(() -> type.getDescription().getString()), key.getPath(), lang);
                String zhName = resolveZhName(descId, key, "entity", lang);
                String desc = resolveDescription(descId, key, lang);
                if (desc == null) desc = (cat == MobCategory.MONSTER) ? "模组敌对生物" : "模组生物";
                entry.put("displayName", enName);
                if (zhName != null) entry.put("zhName", zhName);
                entry.put("description", desc);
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
                boolean resultModded = !"minecraft".equals(resKey.getNamespace()) || resId > VANILLA_MAX_ITEM_ID;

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
                } else {
                    exportGenericProcessingRecipe(recipe, holder, resKey, resId, res.getCount(), resultModded, craftingOut);
                }
            } catch (Throwable t) {
                LOG.debug("[minecraftagentmux-compat] skipped recipe {}: {}", holder.id(), t.toString());
            }
        }
    }

    /**
     * Export modded machine recipes that implement the vanilla Recipe contract
     * but are not shaped/shapeless/cooking recipes. AE2's InscriberRecipe and
     * ChargerRecipe expose getIngredients(), so reflection keeps this compat
     * module independent of any particular mod jar at compile time.
     */
    private static void exportGenericProcessingRecipe(
            Recipe<?> recipe,
            RecipeHolder<?> holder,
            ResourceLocation resultKey,
            int resultId,
            int resultCount,
            boolean resultModded,
            List<Map<String, Object>> craftingOut) {
        try {
            Method getter = recipe.getClass().getMethod("getIngredients");
            Object raw = getter.invoke(recipe);
            if (!(raw instanceof Iterable<?> iterable)) return;

            boolean anyModded = resultModded;
            List<List<Integer>> ingredients = new ArrayList<>();
            for (Object value : iterable) {
                if (!(value instanceof Ingredient ingredient)) continue;
                List<Integer> choices = ingredientItemIds(ingredient);
                if (choices == null || choices.isEmpty()) continue;
                if (hasModdedItem(choices)) anyModded = true;
                ingredients.add(choices);
            }
            if (!anyModded || ingredients.isEmpty()) return;

            String simple = recipe.getClass().getSimpleName().toLowerCase(Locale.ROOT);
            String station = simple.contains("inscriber") ? "inscriber"
                    : simple.contains("charger") ? "charger"
                    : simple.contains("quartz") ? "quartz_cutting"
                    : "processing";
            Map<String, Object> rec = new LinkedHashMap<>();
            rec.put("id", holder.id().toString());
            rec.put("type", "processing");
            rec.put("station", station);
            rec.put("resultId", resultId);
            rec.put("result", formatItemName(resultKey));
            rec.put("count", resultCount);
            rec.put("ingredients", ingredients);
            craftingOut.add(rec);
        } catch (ReflectiveOperationException ignored) {
            // A custom recipe without a simple ingredient accessor is still a
            // valid server recipe. It is outside the compact protocol export.
        } catch (Throwable t) {
            LOG.debug("[minecraftagentmux-compat] skipped processing recipe {}: {}", holder.id(), t.toString());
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
            if (id > VANILLA_MAX_ITEM_ID) return true;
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

    private static void exportCommonItemTags(Map<String, List<String>> out) {
        List<TagKey<Item>> tagKeys = List.of(
                ItemTags.PLANKS,
                ItemTags.LOGS,
                ItemTags.LOGS_THAT_BURN,
                ItemTags.STONE_TOOL_MATERIALS,
                ItemTags.STONE_CRAFTING_MATERIALS,
                ItemTags.COALS,
                ItemTags.WOOL
        );
        for (TagKey<Item> tk : tagKeys) {
            try {
                List<String> members = new ArrayList<>();
                for (Holder<Item> holder : BuiltInRegistries.ITEM.getTagOrEmpty(tk)) {
                    ResourceLocation rl = BuiltInRegistries.ITEM.getKey(holder.value());
                    if (rl != null) members.add(formatItemName(rl));
                }
                if (!members.isEmpty()) {
                    out.put(tk.location().toString(), members);
                }
            } catch (Throwable ignored) {
                /* best effort */
            }
        }
    }

    private static LangBundle loadModLangMaps(MinecraftServer server, CompatGuides guides) {
        Map<String, String> zh = new HashMap<>();
        Map<String, String> en = new HashMap<>();
        Set<Path> visited = new LinkedHashSet<>();

        // 1) Try NeoForge ModList files (works in dev & production jars)
        try {
            var modList = net.neoforged.fml.ModList.get();
            if (modList != null) {
                for (var mf : modList.getModFiles()) {
                    Path filePath = mf.getFile().getFilePath();
                    if (filePath != null && Files.isRegularFile(filePath) && filePath.toString().endsWith(".jar")) {
                        if (visited.add(filePath.toAbsolutePath().normalize())) readLangFromJar(filePath, zh, en, guides);
                    }
                }
            }
        } catch (Throwable ignored) {
            /* fallback to mods/ folder scan below */
        }

        // 2) Scan server mods/*.jar directly as fallback
        if (server != null) {
            Path modsDir = server.getServerDirectory().resolve("mods");
            if (Files.isDirectory(modsDir)) {
                try (Stream<Path> files = Files.list(modsDir)) {
                    files.filter(p -> Files.isRegularFile(p) && p.toString().toLowerCase(Locale.ROOT).endsWith(".jar"))
                            .filter(p -> visited.add(p.toAbsolutePath().normalize()))
                            .forEach(p -> readLangFromJar(p, zh, en, null));
                } catch (Throwable ignored) {
                    /* best effort */
                }
            }
        }
        return new LangBundle(zh, en);
    }

    private static void readLangFromJar(Path jarPath, Map<String, String> zh, Map<String, String> en, CompatGuides guides) {
        try (ZipFile zip = new ZipFile(jarPath.toFile(), StandardCharsets.UTF_8)) {
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry ze = entries.nextElement();
                if (ze.isDirectory()) continue;
                String name = ze.getName().toLowerCase(Locale.ROOT);
                if (guides != null) guides.read(zip, ze, name);
                boolean isZh = name.startsWith("assets/") && name.endsWith("/lang/zh_cn.json");
                boolean isEn = name.startsWith("assets/") && name.endsWith("/lang/en_us.json");
                if (!isZh && !isEn) continue;
                try (InputStream in = zip.getInputStream(ze)) {
                    String text = new String(in.readAllBytes(), StandardCharsets.UTF_8);
                    JsonElement el = JsonParser.parseString(text);
                    if (!el.isJsonObject()) continue;
                    JsonObject obj = el.getAsJsonObject();
                    Map<String, String> target = isZh ? zh : en;
                    for (Map.Entry<String, JsonElement> kv : obj.entrySet()) {
                        if (kv.getValue() != null && kv.getValue().isJsonPrimitive()) {
                            String val = stripFormatting(kv.getValue().getAsString());
                            if (!val.isBlank()) target.putIfAbsent(kv.getKey(), val);
                        }
                    }
                } catch (Throwable ignored) {
                    /* ignore malformed lang json */
                }
            }
        } catch (Throwable ignored) {
            /* ignore unreadable jar */
        }
    }

    private static String stripFormatting(String s) {
        if (s == null) return "";
        return s.replaceAll("§[0-9a-fk-orA-FK-OR]", "").trim();
    }

    private static String resolveEnName(String descId, String raw, String fallbackPath, LangBundle lang) {
        if (descId != null && !descId.isEmpty()) {
            String fromMap = lang.en().get(descId);
            if (fromMap != null && !fromMap.isBlank()) return fromMap;
        }
        return cleanDisplayName(stripFormatting(raw), fallbackPath);
    }

    private static String resolveZhName(String descId, ResourceLocation key, String kind, LangBundle lang) {
        if (descId != null && !descId.isEmpty()) {
            String direct = lang.zh().get(descId);
            if (direct != null && !direct.isBlank()) return direct;
        }
        String alt = kind + "." + key.getNamespace() + "." + key.getPath();
        String v = lang.zh().get(alt);
        if (v != null && !v.isBlank()) return v;
        if ("item".equals(kind)) {
            String blk = lang.zh().get("block." + key.getNamespace() + "." + key.getPath());
            if (blk != null && !blk.isBlank()) return blk;
        } else if ("block".equals(kind)) {
            String it = lang.zh().get("item." + key.getNamespace() + "." + key.getPath());
            if (it != null && !it.isBlank()) return it;
        }
        return null;
    }

    private static String resolveDescription(String descId, ResourceLocation key, LangBundle lang) {
        List<String> candidates = new ArrayList<>();
        if (descId != null && !descId.isEmpty()) {
            candidates.add(descId + ".desc");
            candidates.add(descId + ".tooltip");
            candidates.add(descId + ".description");
        }
        String nsPath = key.getNamespace() + "." + key.getPath();
        candidates.add("tooltip." + nsPath);
        candidates.add("desc." + nsPath);
        candidates.add("item." + nsPath + ".tooltip");
        candidates.add("block." + nsPath + ".tooltip");
        for (String ck : candidates) {
            String z = lang.zh().get(ck);
            if (z != null && !z.isBlank()) return z.length() > 120 ? z.substring(0, 120) : z;
        }
        for (String ck : candidates) {
            String e = lang.en().get(ck);
            if (e != null && !e.isBlank()) return e.length() > 120 ? e.substring(0, 120) : e;
        }
        return null;
    }

    private static String synthesizeBlockDesc(String material, String harvestTier, boolean diggable) {
        if (!diggable) return "不可挖掘方块";
        if (material == null && harvestTier == null) return null;
        String tool = switch (material != null ? material : "") {
            case "mineable/pickaxe" -> "镐";
            case "mineable/axe" -> "斧";
            case "mineable/shovel" -> "锹";
            case "mineable/hoe" -> "锄";
            default -> "工具";
        };
        String tier = switch (harvestTier != null ? harvestTier : "") {
            case "diamond" -> "钻石级以上";
            case "iron" -> "铁级以上";
            case "stone" -> "石级以上";
            case "wood" -> "木级以上";
            default -> "";
        };
        return "方块（推荐" + tier + tool + "）";
    }

    private static String synthesizeItemDesc(FoodProperties fp, ArmorItem armor, String toolKind, int maxDamage) {
        List<String> parts = new ArrayList<>();
        if (fp != null && fp.nutrition() > 0) {
            parts.add("食物(饱食+" + fp.nutrition() + ")");
        }
        if (armor != null) {
            String slotZh = switch (armor.getEquipmentSlot()) {
                case HEAD -> "头盔";
                case CHEST -> "胸甲";
                case LEGS -> "护腿";
                case FEET -> "靴子";
                default -> "护甲";
            };
            parts.add(slotZh + "(护甲+" + armor.getDefense() + ")");
        }
        if (toolKind != null) {
            String tk = switch (toolKind) {
                case "pickaxe" -> "镐";
                case "axe" -> "斧";
                case "shovel" -> "锹";
                case "hoe" -> "锄";
                case "sword" -> "剑";
                case "shield" -> "盾牌";
                default -> toolKind;
            };
            parts.add(tk);
        }
        if (maxDamage > 0) {
            parts.add("耐久" + maxDamage);
        }
        return parts.isEmpty() ? null : String.join(" · ", parts);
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
