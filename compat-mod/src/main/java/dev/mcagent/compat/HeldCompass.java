package dev.mcagent.compat;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import net.minecraft.core.BlockPos;
import net.minecraft.core.GlobalPos;
import net.minecraft.core.component.DataComponents;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ChunkPos;
import net.minecraft.world.level.Level;

/** Reads only the coarse visual needle of a held compass (16-wind direction + yaw,
 * or spinning), never exposing target coordinates or range. Supports vanilla
 * compass (lodestone or world spawn), recovery compass (last death), and AE2
 * meteorite compass. */
final class HeldCompass {
    static Map<String, Object> read(ServerPlayer player) {
        if (player.isSpectator() || !player.isAlive()) {
            throw new IllegalArgumentException("Player unavailable");
        }
        ItemStack held = player.getMainHandItem();
        if (held.isEmpty()) {
            throw new IllegalArgumentException("Equip a supported compass in your main hand first");
        }
        String itemId = BuiltInRegistries.ITEM.getKey(held.getItem()).toString();
        return switch (itemId) {
            case "minecraft:compass" -> readVanillaCompass(player, held, itemId);
            case "minecraft:recovery_compass" -> readGlobalTarget(player, player.getLastDeathLocation().orElse(null), itemId);
            case "ae2:meteorite_compass" -> readAe2MeteoriteCompass(player, held, itemId);
            default -> throw new IllegalArgumentException("Unsupported held compass item: " + itemId);
        };
    }

    private static Map<String, Object> readVanillaCompass(ServerPlayer player, ItemStack held, String itemId) {
        var tracker = held.get(DataComponents.LODESTONE_TRACKER);
        if (tracker != null) {
            return readGlobalTarget(player, tracker.target().orElse(null), itemId);
        }
        ServerLevel level = player.serverLevel();
        if (!Level.OVERWORLD.equals(level.dimension())) {
            return withItem(Map.of("status", "spinning"), itemId);
        }
        BlockPos spawn = level.getSharedSpawnPos();
        return withItem(CompassBearing.read(spawn.getX() - player.getX(), spawn.getZ() - player.getZ()), itemId);
    }

    private static Map<String, Object> readGlobalTarget(ServerPlayer player, GlobalPos target, String itemId) {
        if (target == null || !player.serverLevel().dimension().equals(target.dimension())) {
            return withItem(Map.of("status", "spinning"), itemId);
        }
        BlockPos pos = target.pos();
        return withItem(CompassBearing.read(pos.getX() - player.getX(), pos.getZ() - player.getZ()), itemId);
    }

    private static Map<String, Object> readAe2MeteoriteCompass(ServerPlayer player, ItemStack held, String itemId) {
        try {
            var service = Class.forName("appeng.server.services.compass.ServerCompassService",
                false, held.getItem().getClass().getClassLoader());
            var resolver = service.getMethod("getClosestMeteorite", ServerLevel.class, ChunkPos.class);
            var result = resolver.invoke(null, player.serverLevel(), player.chunkPosition());
            if (result instanceof Optional<?> position && position.orElse(null) instanceof BlockPos needle) {
                return withItem(CompassBearing.read(needle.getX() - player.getX(), needle.getZ() - player.getZ()), itemId);
            }
            return withItem(Map.of("status", "spinning"), itemId);
        } catch (ReflectiveOperationException | LinkageError unavailable) {
            throw new IllegalArgumentException("Unsupported compass protocol on this server");
        }
    }

    private static Map<String, Object> withItem(Map<String, Object> bearing, String itemId) {
        Map<String, Object> out = new LinkedHashMap<>(bearing);
        out.put("item", itemId);
        return out;
    }
}
