package dev.mcagent.compat;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import net.minecraft.core.component.TypedDataComponent;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.item.ItemStack;
import net.neoforged.neoforge.network.connection.ConnectionType;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Strips configured first-join starter items (guide books, manuals, etc.) from
 * vanilla-protocol (AI bot) players shortly after login while leaving real NeoForge
 * players untouched.
 *
 * <p>Because mods grant starter books at varying event priorities (or on the first
 * server ticks after join), each login schedules lightweight sweeps at ticks
 * 1, 10, 40, and 100 after login and then stops tracking that player until the next login.</p>
 */
public final class VanillaStarterItemCleaner {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");
    private static final int[] SWEEP_TICKS = { 1, 10, 40, 100 };
    private static final int MAX_TRACK_TICKS = SWEEP_TICKS[SWEEP_TICKS.length - 1];
    private static final ResourceLocation PATCHOULI_BOOK_COMPONENT = ResourceLocation.fromNamespaceAndPath("patchouli", "book");

    private static final class PendingCleanup {
        int ticksElapsed;
        int removedTotal;
    }

    private static final Map<UUID, PendingCleanup> PENDING = new ConcurrentHashMap<>();

    private VanillaStarterItemCleaner() {}

    public static void schedule(ServerPlayer player) {
        if (!CompatConfig.enabled() || !CompatConfig.stripStarterItemsForVanillaClients()) return;
        if (!isVanillaCompatPlayer(player)) return;
        PENDING.put(player.getUUID(), new PendingCleanup());
    }

    public static void cancel(ServerPlayer player) {
        if (player != null) PENDING.remove(player.getUUID());
    }

    public static void clearPending() {
        PENDING.clear();
    }

    public static void tick(MinecraftServer server) {
        if (PENDING.isEmpty() || server == null) return;
        if (!CompatConfig.enabled() || !CompatConfig.stripStarterItemsForVanillaClients()) {
            PENDING.clear();
            return;
        }
        List<String> rules = CompatConfig.vanillaStarterItemsToStrip();
        if (rules.isEmpty()) {
            PENDING.clear();
            return;
        }
        Iterator<Map.Entry<UUID, PendingCleanup>> it = PENDING.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<UUID, PendingCleanup> entry = it.next();
            UUID uuid = entry.getKey();
            PendingCleanup state = entry.getValue();
            state.ticksElapsed++;
            if (!shouldSweep(state.ticksElapsed)) continue;

            ServerPlayer player = server.getPlayerList().getPlayer(uuid);
            if (player == null || player.hasDisconnected() || !isVanillaCompatPlayer(player)) {
                it.remove();
                continue;
            }
            try {
                int removed = stripMatchingItems(player, rules);
                state.removedTotal += removed;
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] failed to strip starter items for {}: {}",
                        player.getGameProfile().getName(), t.toString());
            }
            if (state.ticksElapsed >= MAX_TRACK_TICKS) {
                it.remove();
            }
        }
    }

    private static boolean shouldSweep(int tick) {
        for (int t : SWEEP_TICKS) {
            if (t == tick) return true;
        }
        return false;
    }

    private static boolean isVanillaCompatPlayer(ServerPlayer player) {
        if (player == null || player.connection == null) return false;
        try {
            ConnectionType type = player.connection.getConnectionType();
            if (type != null && type.isOther()) return true;
        } catch (Throwable ignored) {
            // fall through
        }
        try {
            return CompatState.isCompatConnection(player.connection.getConnection());
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static int stripMatchingItems(ServerPlayer player, List<String> rules) {
        Inventory inv = player.getInventory();
        int removedCount = 0;
        List<String> removedDesc = new ArrayList<>();

        for (int slot = 0; slot < inv.getContainerSize(); slot++) {
            ItemStack stack = inv.getItem(slot);
            if (stack.isEmpty()) continue;
            String matched = matchRule(stack, rules);
            if (matched != null) {
                removedCount += stack.getCount();
                removedDesc.add(matched);
                inv.setItem(slot, ItemStack.EMPTY);
            }
        }

        if (player.containerMenu != null) {
            ItemStack carried = player.containerMenu.getCarried();
            if (!carried.isEmpty()) {
                String matched = matchRule(carried, rules);
                if (matched != null) {
                    removedCount += carried.getCount();
                    removedDesc.add(matched);
                    player.containerMenu.setCarried(ItemStack.EMPTY);
                }
            }
        }

        if (removedCount > 0) {
            inv.setChanged();
            if (player.inventoryMenu != null) player.inventoryMenu.broadcastChanges();
            if (player.containerMenu != null && player.containerMenu != player.inventoryMenu) {
                player.containerMenu.broadcastChanges();
            }
            CompatState.addStarterItemsStripped(removedCount);
            LOG.info("[minecraftagentmux-compat] stripped {} starter item(s) from vanilla-protocol player {}: {}",
                    removedCount, player.getGameProfile().getName(), removedDesc);
        }
        return removedCount;
    }

    private static String matchRule(ItemStack stack, List<String> rules) {
        ResourceLocation itemId = BuiltInRegistries.ITEM.getKey(stack.getItem());
        if (itemId == null) return null;
        String itemKey = itemId.toString().toLowerCase(Locale.ROOT);
        String patchouliBook = null;
        boolean patchouliLookedUp = false;

        for (String rule : rules) {
            int hashIdx = rule.indexOf('#');
            if (hashIdx < 0) {
                if (itemKey.equals(rule)) return itemKey;
                continue;
            }
            String ruleItem = rule.substring(0, hashIdx);
            if (!itemKey.equals(ruleItem)) continue;
            String ruleBook = rule.substring(hashIdx + 1);
            if (!patchouliLookedUp) {
                patchouliBook = extractPatchouliBookId(stack);
                patchouliLookedUp = true;
            }
            if (patchouliBook != null && patchouliBook.equals(ruleBook)) {
                return itemKey + "#" + patchouliBook;
            }
        }
        return null;
    }

    private static String extractPatchouliBookId(ItemStack stack) {
        for (TypedDataComponent<?> entry : stack.getComponents()) {
            ResourceLocation typeId = BuiltInRegistries.DATA_COMPONENT_TYPE.getKey(entry.type());
            if (PATCHOULI_BOOK_COMPONENT.equals(typeId)) {
                Object val = entry.value();
                if (val == null) return null;
                return val.toString().trim().toLowerCase(Locale.ROOT);
            }
        }
        return null;
    }
}
