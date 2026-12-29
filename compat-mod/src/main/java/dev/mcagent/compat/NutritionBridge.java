package dev.mcagent.compat;

import com.google.gson.JsonObject;
import java.lang.reflect.Method;
import java.util.*;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;

/** Read-only bridge to dynamicnutrition's official resolved NutritionTable via reflection. */
final class NutritionBridge {
    private static volatile boolean initTried;
    private static volatile String unavailableReason;
    private static Object tableInstance;
    private static Method resolveMethod, prewarmMethod, originMethod, isPrewarmedMethod, isEdibleMethod;
    private static Method asMapMethod, totalMethod, nutrientNameMethod, sourceMethod;

    private NutritionBridge() {}

    static synchronized boolean available() {
        if (initTried) return unavailableReason == null;
        initTried = true;
        try {
            Class<?> dn = load("com.chillpavz.dynamicnutrition.DynamicNutrition");
            Class<?> tableCls = load("com.chillpavz.dynamicnutrition.nutrition.NutritionTable");
            Class<?> valuesCls = load("com.chillpavz.dynamicnutrition.nutrition.NutritionValues");
            Class<?> nutrientCls = load("com.chillpavz.dynamicnutrition.nutrition.Nutrient");
            Class<?> originCls = load("com.chillpavz.dynamicnutrition.nutrition.NutritionOrigin");

            Object t = dn.getMethod("table").invoke(null);
            if (t == null) throw new IllegalStateException("NutritionTable not initialized");
            tableInstance = t;
            resolveMethod = tableCls.getMethod("resolve", ServerLevel.class, Item.class);
            prewarmMethod = tableCls.getMethod("prewarm", ServerLevel.class);
            originMethod = tableCls.getMethod("origin", Item.class);
            isPrewarmedMethod = tableCls.getMethod("isPrewarmed");
            isEdibleMethod = tableCls.getMethod("isEdible", Item.class);
            asMapMethod = valuesCls.getMethod("asMap");
            totalMethod = valuesCls.getMethod("total");
            nutrientNameMethod = nutrientCls.getMethod("name");
            sourceMethod = originCls.getMethod("source");
            return true;
        } catch (Throwable e) {
            unavailableReason = String.valueOf(e);
            return false;
        }
    }

    private static Class<?> load(String name) throws ClassNotFoundException {
        for (ClassLoader cl : new ClassLoader[]{
            Thread.currentThread().getContextClassLoader(),
            NutritionBridge.class.getClassLoader(),
            ClassLoader.getSystemClassLoader()
        }) {
            if (cl == null) continue;
            try { return Class.forName(name, true, cl); } catch (ClassNotFoundException ignored) {}
        }
        return Class.forName(name);
    }

    /** Returns {available:false} map if mod missing, otherwise resolved row for one Item. */
    static Map<String, Object> forItem(ServerPlayer p, Item item) {
        if (!available()) return Map.of("available", false, "error", String.valueOf(unavailableReason));
        try {
            Map<String, Object> row = row(p, item);
            row.put("available", true);
            return row;
        } catch (Exception e) {
            return Map.of("available", false, "error", String.valueOf(e.getMessage()));
        }
    }

    private static Map<String, Object> row(ServerPlayer p, Item item) throws Exception {
        Object nv = resolveMethod.invoke(tableInstance, p.serverLevel(), item);
        Map<String, Object> nutrients = new LinkedHashMap<>();
        nutrients.put("carbohydrates", 0);
        nutrients.put("protein", 0);
        nutrients.put("fat", 0);
        nutrients.put("vitamins", 0);
        nutrients.put("minerals", 0);
        Map<?, ?> raw = (Map<?, ?>) asMapMethod.invoke(nv);
        if (raw != null) {
            for (Map.Entry<?, ?> e : raw.entrySet()) {
                String name = String.valueOf(nutrientNameMethod.invoke(e.getKey())).toLowerCase(Locale.ROOT);
                nutrients.put(name, ((Number) e.getValue()).intValue());
            }
        }
        int total = ((Number) totalMethod.invoke(nv)).intValue();
        String origin = "";
        try {
            Object o = originMethod.invoke(tableInstance, item);
            Object src = sourceMethod.invoke(o);
            origin = src instanceof Enum<?> en ? en.name() : String.valueOf(src);
        } catch (Throwable ignored) {}

        Map<String, Object> out = new LinkedHashMap<>();
        String id = BuiltInRegistries.ITEM.getKey(item).toString();
        out.put("id", id);
        out.put("nutrition", nutrients);
        out.put("total", total);
        out.put("origin", origin);
        FoodSummary fs = foodSummary(item.getDefaultInstance());
        out.put("vanillaNutrition", fs.nutrition());
        out.put("vanillaSaturation", fs.saturation());
        return out;
    }

    record FoodSummary(int nutrition, float saturation) {}

    static FoodSummary foodSummary(ItemStack stack) {
        var fp = stack.get(net.minecraft.core.component.DataComponents.FOOD);
        return fp != null ? new FoodSummary(fp.nutrition(), fp.saturation()) : new FoodSummary(0, 0f);
    }

    /**
     * Filter/sort the whole resolved nutrition table server-side so results fit IPC size caps.
     * Supports query, items[] (explicit list), min/max nutrients, sortBy, desc, offset, limit.
     */
    static Map<String, Object> tableQuery(ServerPlayer p, JsonObject a) {
        try { return tableQueryInner(p, a); }
        catch (Exception e) { return Map.of("available", false, "error", String.valueOf(e.getMessage())); }
    }

    private static Map<String, Object> tableQueryInner(ServerPlayer p, JsonObject a) throws Exception {
        Map<String, Object> out = new LinkedHashMap<>();
        if (!available()) {
            out.put("available", false);
            out.put("error", String.valueOf(unavailableReason));
            return out;
        }
        long t0 = System.nanoTime();
        String query = str(a, "query").toLowerCase(Locale.ROOT);
        int offset = intArg(a, "offset", 0, 0, 100000);
        int limit = intArg(a, "limit", 32, 1, 128);
        boolean prewarm = a.has("prewarm") && a.get("prewarm").getAsBoolean();
        boolean wasPrewarmed = (boolean) isPrewarmedMethod.invoke(tableInstance);
        if (prewarm && !wasPrewarmed) {
            // Only compute when query is empty or matches many items; individual item resolve is cached anyway.
            prewarmMethod.invoke(tableInstance, p.serverLevel());
        }

        List<Item> candidates = new ArrayList<>();
        if (a.has("items") && a.get("items").isJsonArray()) {
            for (var el : a.getAsJsonArray("items")) {
                var item = BuiltInRegistries.ITEM.getOptional(ResourceLocation.parse(el.getAsString())).orElse(null);
                if (item != null) candidates.add(item);
            }
        } else {
            for (ResourceLocation rl : BuiltInRegistries.ITEM.keySet()) {
                Item item = BuiltInRegistries.ITEM.getOptional(rl).orElse(null);
                if (item == null) continue;
                String id = rl.toString();
                if (!query.isEmpty() && !id.toLowerCase(Locale.ROOT).contains(query)) continue;
                if (onlyEdible(a) && !(boolean) isEdibleMethod.invoke(null, item)) continue;
                candidates.add(item);
            }
        }

        List<Map<String, Object>> matched = new ArrayList<>();
        int scanned = 0;
        long deadline = System.nanoTime() + 4_500_000_000L; // Stay well within server-thread budget.
        for (Item item : candidates) {
            if (++scanned > 4000 || System.nanoTime() > deadline) break;
            Map<String, Object> r = row(p, item);
            if (!passes(r, a)) continue;
            matched.add(r);
        }
        final String sortBy = str(a, "sortBy").isEmpty() ? "total" : str(a, "sortBy").toLowerCase(Locale.ROOT);
        final boolean desc = !a.has("desc") || a.get("desc").getAsBoolean();
        matched.sort((x, y) -> {
            int c;
            if ("id".equals(sortBy)) c = String.valueOf(x.get("id")).compareTo(String.valueOf(y.get("id")));
            else if ("vanillaNutrition".equals(sortBy)) c = Integer.compare((int) x.get("vanillaNutrition"), (int) y.get("vanillaNutrition"));
            else c = Double.compare(metric(x, sortBy), metric(y, sortBy));
            return desc ? -c : c;
        });
        int totalMatches = matched.size();
        List<Map<String, Object>> page = new ArrayList<>();
        for (int i = offset; i < Math.min(matched.size(), offset + limit); i++) page.add(matched.get(i));

        out.put("available", true);
        out.put("items", page);
        out.put("returned", page.size());
        out.put("totalMatches", totalMatches);
        out.put("offset", offset);
        out.put("limit", limit);
        out.put("scannedCandidates", scanned);
        out.put("wasPrewarmed", wasPrewarmed);
        out.put("elapsedMs", (System.nanoTime() - t0) / 1_000_000);
        return out;
    }

    private static boolean onlyEdible(JsonObject a) {
        return !a.has("onlyEdible") || a.get("onlyEdible").getAsBoolean();
    }

    @SuppressWarnings("unchecked")
    private static double metric(Map<String, Object> row, String key) {
        Object n = row.get("nutrition");
        if (n instanceof Map<?, ?> m && m.get(key) instanceof Number num) return num.doubleValue();
        if ("total".equals(key) && row.get("total") instanceof Number num) return num.doubleValue();
        return 0;
    }

    @SuppressWarnings("unchecked")
    private static boolean passes(Map<String, Object> row, JsonObject a) {
        Map<String, Object> n = (Map<String, Object>) row.get("nutrition");
        String[][] keys = {{"carbohydrates", "minCarbohydrates"}, {"protein", "minProtein"}, {"fat", "minFat"},
                {"vitamins", "minVitamins"}, {"minerals", "minMinerals"}};
        for (String[] pair : keys) {
            if (a.has(pair[1]) && ((Number) n.get(pair[0])).doubleValue() < a.get(pair[1]).getAsDouble()) return false;
        }
        if (a.has("minTotal") && ((Number) row.get("total")).doubleValue() < a.get("minTotal").getAsDouble()) return false;
        if (a.has("maxFat") && ((Number) n.get("fat")).doubleValue() > a.get("maxFat").getAsDouble()) return false;
        if (a.has("maxCarbohydrates") && ((Number) n.get("carbohydrates")).doubleValue() > a.get("maxCarbohydrates").getAsDouble()) return false;
        return true;
    }

    private static String str(JsonObject o, String k) {
        return o.has(k) && o.get(k).isJsonPrimitive() ? o.get(k).getAsString() : "";
    }

    private static int intArg(JsonObject o, String k, int def, int min, int max) {
        if (!o.has(k)) return def;
        try { return Math.max(min, Math.min(max, o.get(k).getAsInt())); } catch (Exception e) { return def; }
    }
}
