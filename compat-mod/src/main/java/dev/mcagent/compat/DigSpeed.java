package dev.mcagent.compat;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.DiggerItem;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;

/** Server-authoritative block break speed/progress and per-inventory-tool speed data. */
final class DigSpeed {
    private DigSpeed() {}

    static Map<String, Object> forPositions(ServerPlayer player, List<BlockPos> rawPositions) {
        ServerLevel level = player.serverLevel();
        Set<String> seen = new LinkedHashSet<>();
        List<Map<String, Object>> entries = new ArrayList<>();

        // Distinct inventory stacks for per-tool comparison (pure ItemStack.getDestroySpeed).
        List<ItemStack> candidateStacks = new ArrayList<>();
        Set<String> stackIds = new LinkedHashSet<>();
        String heldId = BuiltInRegistries.ITEM.getKey(player.getMainHandItem().getItem()).toString();
        for (int i = 0; i < player.getInventory().getContainerSize() && candidateStacks.size() < 24; i++) {
            ItemStack s = player.getInventory().getItem(i);
            if (s == null || s.isEmpty()) continue;
            String id = BuiltInRegistries.ITEM.getKey(s.getItem()).toString();
            if (stackIds.add(id)) candidateStacks.add(s);
        }

        for (BlockPos raw : rawPositions) {
            if (entries.size() >= 32) break;
            BlockPos pos = raw.immutable();
            if (!seen.add(pos.asLong() + ":" + pos.getX() + "," + pos.getY() + "," + pos.getZ())) continue;
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("x", pos.getX());
            row.put("y", pos.getY());
            row.put("z", pos.getZ());
            if (player.blockPosition().distSqr(pos) > 32 * 32 || level.isOutsideBuildHeight(pos) || !level.hasChunkAt(pos)) {
                row.put("loaded", false);
                entries.add(row);
                continue;
            }
            BlockState state = level.getBlockState(pos);
            float hardness = state.getDestroySpeed(level, pos);
            float progress = state.getDestroyProgress(player, level, pos);
            float ticksFloat = progress > 0 ? 1.0f / progress : -1f;
            long ticks = ticksFloat > 0 ? (long) Math.ceil(ticksFloat) : -1L;

            row.put("loaded", true);
            row.put("block", BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString());
            row.put("hardness", round3(hardness));
            row.put("preferredTool", preferredToolTag(state));
            row.put("heldItem", heldId);
            row.put("currentDestroySpeed", round3(player.getDestroySpeed(state)));
            row.put("progressPerTick", Math.round(progress * 100000.0) / 100000.0);
            row.put("ticksToBreak", ticks);
            row.put("digTimeMs", ticks > 0 ? ticks * 50L : -1L);
            row.put("canHarvestDrops", player.hasCorrectToolForDrops(state));

            Map<String, Object> speeds = new LinkedHashMap<>();
            for (ItemStack s : candidateStacks) {
                float sp = s.getDestroySpeed(state);
                String id = BuiltInRegistries.ITEM.getKey(s.getItem()).toString();
                if (s.getItem() instanceof DiggerItem || sp > 1.0f) speeds.put(id, round3(sp));
            }
            row.put("itemSpeeds", speeds);
            entries.add(row);
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("source", "server");
        out.put("heldItem", heldId);
        out.put("entries", entries);
        return out;
    }

    private static String preferredToolTag(BlockState state) {
        String found = null;
        for (var tag : state.getTags().toList()) {
            String p = tag.location().getPath();
            if (p.startsWith("mineable/")) {
                String kind = p.substring("mineable/".length());
                if (kind.equals("shovel") || kind.equals("pickaxe") || kind.equals("axe") || kind.equals("hoe")) return kind;
            }
            if (p.equals("sword") || p.equals("swords")) found = "sword";
        }
        return found;
    }

    private static double round3(float v) {
        return Math.round(v * 1000.0) / 1000.0;
    }
}
