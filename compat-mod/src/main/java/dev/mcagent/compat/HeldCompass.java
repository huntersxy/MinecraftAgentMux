package dev.mcagent.compat;

import java.util.LinkedHashMap;
import java.util.List;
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
 * or spinning), never exposing target coordinates or range. Uses an ordered
 * provider chain so any vanilla or modded compass carrying a standard
 * LodestoneTracker component works automatically alongside specialized providers
 * (world spawn, recovery compass, AE2 meteorite compass). */
final class HeldCompass {
    @FunctionalInterface
    interface CompassProvider {
        /** Return bearing map if this provider handles the held item, or null to fall through. */
        Map<String, Object> resolve(ServerPlayer player, ItemStack held, String itemId);
    }

    private static final List<CompassProvider> PROVIDERS = List.of(
        HeldCompass::resolveLodestoneComponent,
        HeldCompass::resolveVanillaSpawnCompass,
        HeldCompass::resolveRecoveryCompass,
        HeldCompass::resolveAe2MeteoriteCompass
    );

    static Map<String, Object> read(ServerPlayer player) {
        if (player.isSpectator() || !player.isAlive()) {
            throw new IllegalArgumentException("Player unavailable");
        }
        ItemStack held = player.getMainHandItem();
        if (held.isEmpty()) {
            throw new IllegalArgumentException("Equip a supported compass in your main hand first");
        }
        String itemId = BuiltInRegistries.ITEM.getKey(held.getItem()).toString();
        for (CompassProvider provider : PROVIDERS) {
            Map<String, Object> bearing = provider.resolve(player, held, itemId);
            if (bearing != null) return withItem(bearing, itemId);
        }
        throw new IllegalArgumentException("Unsupported held compass item: " + itemId);
    }

    /** Generic handler: any vanilla or modded item bound via DataComponents.LODESTONE_TRACKER. */
    private static Map<String, Object> resolveLodestoneComponent(ServerPlayer player, ItemStack held, String itemId) {
        var tracker = held.get(DataComponents.LODESTONE_TRACKER);
        if (tracker == null) return null;
        return bearingToGlobalPos(player, tracker.target().orElse(null));
    }

    private static Map<String, Object> resolveVanillaSpawnCompass(ServerPlayer player, ItemStack held, String itemId) {
        if (!"minecraft:compass".equals(itemId)) return null;
        ServerLevel level = player.serverLevel();
        if (!Level.OVERWORLD.equals(level.dimension())) return Map.of("status", "spinning");
        BlockPos spawn = level.getSharedSpawnPos();
        return CompassBearing.read(spawn.getX() - player.getX(), spawn.getZ() - player.getZ());
    }

    private static Map<String, Object> resolveRecoveryCompass(ServerPlayer player, ItemStack held, String itemId) {
        if (!"minecraft:recovery_compass".equals(itemId)) return null;
        return bearingToGlobalPos(player, player.getLastDeathLocation().orElse(null));
    }

    private static Map<String, Object> resolveAe2MeteoriteCompass(ServerPlayer player, ItemStack held, String itemId) {
        if (!"ae2:meteorite_compass".equals(itemId)) return null;
        try {
            var service = Class.forName("appeng.server.services.compass.ServerCompassService",
                false, held.getItem().getClass().getClassLoader());
            var resolver = service.getMethod("getClosestMeteorite", ServerLevel.class, ChunkPos.class);
            var result = resolver.invoke(null, player.serverLevel(), player.chunkPosition());
            if (result instanceof Optional<?> position && position.orElse(null) instanceof BlockPos needle) {
                return CompassBearing.read(needle.getX() - player.getX(), needle.getZ() - player.getZ());
            }
            return Map.of("status", "spinning");
        } catch (ReflectiveOperationException | LinkageError unavailable) {
            throw new IllegalArgumentException("Unsupported compass protocol on this server");
        }
    }

    private static Map<String, Object> bearingToGlobalPos(ServerPlayer player, GlobalPos target) {
        if (target == null || !player.serverLevel().dimension().equals(target.dimension())) {
            return Map.of("status", "spinning");
        }
        BlockPos pos = target.pos();
        return CompassBearing.read(pos.getX() - player.getX(), pos.getZ() - player.getZ());
    }

    private static Map<String, Object> withItem(Map<String, Object> bearing, String itemId) {
        Map<String, Object> out = new LinkedHashMap<>(bearing);
        out.put("item", itemId);
        return out;
    }
}
