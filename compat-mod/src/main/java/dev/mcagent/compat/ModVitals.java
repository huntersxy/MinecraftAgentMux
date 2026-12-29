package dev.mcagent.compat;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.NumericTag;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.ai.attributes.AttributeInstance;
import net.neoforged.neoforge.attachment.AttachmentType;
import net.neoforged.neoforge.registries.NeoForgeRegistries;

/** Read-only summary of modded thirst/nutrition attachments, attributes and persistent keys. */
final class ModVitals {
    private static final Gson JSON = new GsonBuilder().serializeNulls().create();

    private ModVitals() {}

    static Map<String, Object> read(ServerPlayer p) {
        Map<String, Object> out = new LinkedHashMap<>();
        Map<String, Double> attributes = new LinkedHashMap<>();
        Map<String, Object> attachments = new LinkedHashMap<>();
        Map<String, Object> nbt = new LinkedHashMap<>();

        try {
            for (ResourceLocation loc : BuiltInRegistries.ATTRIBUTE.keySet()) {
                if (!relevant(loc.getNamespace(), loc.getPath())) continue;
                BuiltInRegistries.ATTRIBUTE.getHolder(loc).ifPresent(holder -> {
                    AttributeInstance inst = p.getAttributes().getInstance(holder);
                    if (inst != null) attributes.put(loc.toString(), Math.round(inst.getValue() * 1000.0) / 1000.0);
                });
            }
        } catch (Throwable ignored) {
            // Attribute lookup is best-effort across modpack versions.
        }

        try {
            for (ResourceLocation key : NeoForgeRegistries.ATTACHMENT_TYPES.keySet()) {
                if (attachments.size() >= 12) break;
                if (!relevant(key.getNamespace(), key.getPath())) continue;
                AttachmentType<?> type = NeoForgeRegistries.ATTACHMENT_TYPES.get(key);
                if (type == null || !p.hasData(type)) continue;
                Object value = existingData(p, type);
                if (value == null) continue;
                try {
                    attachments.put(key.toString(), boundedJson(JSON.toJsonTree(value), 0));
                } catch (Throwable t) {
                    attachments.put(key.toString(), String.valueOf(value));
                }
            }
        } catch (Throwable ignored) {
            // Attachment lookup is best-effort.
        }

        try {
            CompoundTag tag = p.getPersistentData();
            for (String key : tag.getAllKeys()) {
                if (nbt.size() >= 16) break;
                String lower = key.toLowerCase(Locale.ROOT);
                if (!lower.contains("thirst") && !lower.contains("hydrat") && !lower.contains("nutrition")) continue;
                if (lower.startsWith("forge") || lower.startsWith("neoforge")) continue;
                if (tag.get(key) instanceof NumericTag) {
                    nbt.put(key, tag.getDouble(key));
                } else if (tag.get(key) != null && tag.get(key).getId() == 8) {
                    String s = tag.getString(key);
                    nbt.put(key, s.length() > 120 ? s.substring(0, 120) : s);
                } else if (tag.get(key) instanceof CompoundTag childTag) {
                    Map<String, Object> sub = new LinkedHashMap<>();
                    CompoundTag child = childTag;
                    for (String ck : child.getAllKeys()) {
                        if (sub.size() >= 16) break;
                        if (child.get(ck) instanceof NumericTag) sub.put(ck, child.getDouble(ck));
                    }
                    if (!sub.isEmpty()) nbt.put(key, sub);
                }
            }
        } catch (Throwable ignored) {
            // Persistent data summary is best-effort.
        }

        out.put("attributes", attributes);
        out.put("attachments", attachments);
        out.put("nbtSummary", nbt);
        return out;
    }

    @SuppressWarnings({"rawtypes", "unchecked"})
    private static Object existingData(ServerPlayer p, AttachmentType<?> type) {
        return p.getExistingDataOrNull((AttachmentType) type);
    }

    private static boolean relevant(String namespace, String path) {
        String ns = namespace.toLowerCase(Locale.ROOT);
        String p = path.toLowerCase(Locale.ROOT);
        return ns.equals("thirst") || ns.equals("dynamicnutrition")
            || p.contains("thirst") || p.contains("hydrat") || p.contains("nutrition");
    }

    private static Object boundedJson(JsonElement el, int depth) {
        if (el == null || el.isJsonNull()) return null;
        if (el.isJsonPrimitive()) {
            var prim = el.getAsJsonPrimitive();
            if (prim.isNumber()) return prim.getAsNumber();
            if (prim.isBoolean()) return prim.getAsBoolean();
            String s = prim.getAsString();
            return s.length() > 160 ? s.substring(0, 160) : s;
        }
        if (depth >= 4) return el.toString().substring(0, Math.min(200, el.toString().length()));
        if (el.isJsonArray()) {
            JsonArray arr = el.getAsJsonArray();
            java.util.List<Object> list = new java.util.ArrayList<>();
            for (int i = 0; i < arr.size() && i < 16; i++) list.add(boundedJson(arr.get(i), depth + 1));
            return list;
        }
        if (el.isJsonObject()) {
            Map<String, Object> map = new LinkedHashMap<>();
            int count = 0;
            for (Map.Entry<String, JsonElement> e : el.getAsJsonObject().entrySet()) {
                if (count++ >= 24) break;
                map.put(e.getKey(), boundedJson(e.getValue(), depth + 1));
            }
            return map;
        }
        return null;
    }
}
