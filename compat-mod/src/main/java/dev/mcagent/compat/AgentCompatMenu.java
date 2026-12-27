package dev.mcagent.compat;

import java.util.Map;

import net.minecraft.core.component.DataComponents;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.SimpleContainer;
import net.minecraft.world.SimpleMenuProvider;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.MenuType;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;

/**
 * Standard vanilla 9x6 chest menu (MenuType.GENERIC_9X6) exposed to protocol bots.
 * Mineflayer can read all 90 slots through its normal window handling (mc_screen) and
 * click container slots through bot.clickWindow (mc_click). Display slots are read-only;
 * action slots trigger server-side handlers, send a JSON acknowledgement in chat and
 * refresh the window contents.
 */
public class AgentCompatMenu extends ChestMenu {
    public static final int ACTION_STATUS = 0;
    public static final int ACTION_PLAYERS = 1;
    public static final int ACTION_NEARBY = 2;
    public static final int ACTION_PAYLOADS = 3;
    public static final int ACTION_REFRESH = 4;
    public static final int ACTION_SESSIONS = 5;
    public static final int ACTION_GIVE_APPLE = 8;
    public static final int ACTION_CLOSE = 53;
    private static final int MENU_SLOTS = 54;

    private final ServerPlayer owner;
    private final SimpleContainer container;

    private AgentCompatMenu(int containerId, Inventory inventory, ServerPlayer owner, SimpleContainer container) {
        super(MenuType.GENERIC_9x6, containerId, inventory, container, 6);
        this.owner = owner;
        this.container = container;
        this.populate();
    }

    public static int open(ServerPlayer player) {
        SimpleContainer container = new SimpleContainer(MENU_SLOTS);
        SimpleMenuProvider provider = new SimpleMenuProvider(
                (containerId, inventory, p) -> new AgentCompatMenu(containerId, inventory, player, container),
                Component.literal(McAgentCompatMod.DISPLAY_NAME));
        int windowId = player.openMenu(provider).orElse(-1);
        CompatState.incrementMenusOpened();
        return windowId;
    }

    private static boolean isActionSlot(int slot) {
        return slot == ACTION_STATUS || slot == ACTION_PLAYERS || slot == ACTION_NEARBY || slot == ACTION_PAYLOADS
                || slot == ACTION_REFRESH || slot == ACTION_SESSIONS || slot == ACTION_GIVE_APPLE || slot == ACTION_CLOSE;
    }

    private static ItemStack named(Item item, String name, int count) {
        ItemStack stack = new ItemStack(item, Math.max(1, Math.min(64, count)));
        stack.set(DataComponents.CUSTOM_NAME, Component.literal(name));
        return stack;
    }

    private String shortId(String id) {
        if (id == null) return "";
        return id.length() > 26 ? id.substring(0, 23) + "..." : id;
    }

    private void populate() {
        for (int i = 0; i < MENU_SLOTS; i++) this.container.setItem(i, ItemStack.EMPTY);
        // Row 0: clickable actions
        this.container.setItem(ACTION_STATUS, named(Items.BOOK, "action: status", 1));
        this.container.setItem(ACTION_PLAYERS, named(Items.PAPER, "action: players", 1));
        this.container.setItem(ACTION_NEARBY, named(Items.COMPASS, "action: nearby", 1));
        this.container.setItem(ACTION_PAYLOADS, named(Items.BARRIER, "action: payloads", 1));
        this.container.setItem(ACTION_REFRESH, named(Items.CLOCK, "action: refresh", 1));
        this.container.setItem(ACTION_SESSIONS, named(Items.NETHER_STAR, "action: sessions", 1));
        this.container.setItem(ACTION_GIVE_APPLE, named(Items.APPLE, "action: give_apple", 1));

        Map<String, Object> stats = CompatState.statsMap();
        // Row 1: summary counters (count is also encoded in stack size where <=64)
        this.container.setItem(9, named(Items.EMERALD, "compat: joins=" + stats.get("compatJoins"), 1 + (int) Math.min(63, (Long) stats.get("compatJoins"))));
        this.container.setItem(10, named(Items.IRON_INGOT, "compat: required_skips=" + stats.get("requiredComponentSkips"), 1));
        this.container.setItem(11, named(Items.GOLD_INGOT, "compat: clientbound_dropped=" + stats.get("clientboundPayloadsDropped"), 1));
        this.container.setItem(12, named(Items.REDSTONE, "compat: serverbound_ignored=" + stats.get("serverboundPayloadsIgnored"), 1));
        this.container.setItem(13, named(Items.DIAMOND, "compat: menu_clicks=" + stats.get("menuClicks"), 1));
        this.container.setItem(14, named(Items.EXPERIENCE_BOTTLE, "compat: commands=" + stats.get("commandsExecuted"), 1));
        this.container.setItem(15, named(Items.APPLE, "compat: apples_given=" + stats.get("applesGiven"), 1));
        this.container.setItem(16, named(Items.PLAYER_HEAD, "player: " + this.owner.getGameProfile().getName(), 1));
        this.container.setItem(17, named(Items.MAP, "adapter: " + CompatConfig.adapterId(), 1));
        // Extra summary row (slots 45-47; 45-52 are free before the close button at 53)
        this.container.setItem(45, named(Items.ENDER_EYE, "compat: data_map_skips=" + stats.get("mandatoryDataMapsSkipped") + " (checks=" + stats.get("dataMapNegotiationsBypassed") + ")", 1));
        this.container.setItem(46, named(Items.ENCHANTED_BOOK, "compat: enum_checks_bypassed=" + stats.get("extensibleEnumChecksBypassed"), 1));
        this.container.setItem(47, named(Items.NAME_TAG, "compat: feature_flag_checks_bypassed=" + stats.get("customFeatureFlagChecksBypassed"), 1));

        // Rows 2-3: top skipped payload ids (display only)
        int slot = 18;
        for (Map<String, Object> p : CompatState.skippedSummary()) {
            if (slot >= 36) break;
            String id = shortId(String.valueOf(p.get("id")));
            String dir = String.valueOf(p.get("kind") != null ? p.get("kind") : p.get("direction"));
            long count = ((Number) p.get("count")).longValue();
            Item icon = switch (dir) {
                case "outbound" -> Items.PAPER;
                case "inbound" -> Items.FEATHER;
                case "data_map" -> Items.ENDER_EYE;
                case "extensible_enum" -> Items.ENCHANTED_BOOK;
                case "feature_flag" -> Items.NAME_TAG;
                default -> Items.STRING;
            };
            this.container.setItem(slot++, named(icon, dir + ": " + id + " x" + count, 1));
        }

        // Row 4: active compat sessions (display only)
        slot = 36;
        for (Map<String, Object> s : CompatState.sessionsList()) {
            if (slot >= 45) break;
            this.container.setItem(slot++, named(Items.PLAYER_HEAD, "session: " + s.get("name") + " (" + s.get("protocol") + ")", 1));
        }

        // Row 5: close button
        this.container.setItem(ACTION_CLOSE, named(Items.BARRIER, "action: close", 1));
    }

    private void sendJson(ServerPlayer player, Map<String, Object> payload) {
        player.displayClientMessage(Component.literal(CompatJson.PREFIX + CompatJson.toJson(payload)), false);
    }

    private void handleAction(int slot, ServerPlayer player) {
        CompatState.incrementMenuClicks();
        switch (slot) {
            case ACTION_STATUS -> sendJson(player, CompatJson.status(player.server));
            case ACTION_PLAYERS -> sendJson(player, CompatJson.players(player.server));
            case ACTION_NEARBY -> sendJson(player, CompatJson.nearby(player, 3));
            case ACTION_PAYLOADS -> sendJson(player, CompatJson.payloads());
            case ACTION_SESSIONS -> sendJson(player, CompatJson.sessions());
            case ACTION_GIVE_APPLE -> {
                ItemStack apples = new ItemStack(Items.APPLE, 1);
                player.addItem(apples);
                // Also push the player's own inventory window (id 0) so protocol clients that
                // only track their player inventory from window 0 see the new item immediately.
                try {
                    player.inventoryMenu.broadcastChanges();
                } catch (Throwable ignored) {
                    // best effort
                }
                CompatState.incrementApplesGiven();
                sendJson(player, CompatJson.toMap(
                        "ok", true,
                        "action", "give_apple",
                        "slot", slot,
                        "applesGiven", CompatState.statsMap().get("applesGiven"),
                        "menuClicks", CompatState.statsMap().get("menuClicks"),
                        "adapter", CompatConfig.adapterId()));
            }
            case ACTION_REFRESH -> sendJson(player, CompatJson.toMap(
                    "ok", true,
                    "action", "refresh",
                    "slot", slot,
                    "menuClicks", CompatState.statsMap().get("menuClicks"),
                    "stats", CompatState.statsMap(),
                    "adapter", CompatConfig.adapterId()));
            case ACTION_CLOSE -> {
                sendJson(player, CompatJson.toMap(
                        "ok", true,
                        "action", "close",
                        "slot", slot,
                        "menuClicks", CompatState.statsMap().get("menuClicks"),
                        "adapter", CompatConfig.adapterId()));
                player.closeContainer();
                return;
            }
            default -> {
                // unknown action: ignore
            }
        }
        this.populate();
        this.broadcastChanges();
    }

    @Override
    public void clicked(int slotId, int button, ClickType clickType, Player player) {
        if (player instanceof ServerPlayer serverPlayer && slotId >= 0 && slotId < MENU_SLOTS) {
            if (isActionSlot(slotId)) {
                this.handleAction(slotId, serverPlayer);
            }
            // Display-only slots are read-only: swallow clicks so items cannot be taken out.
            return;
        }
        super.clicked(slotId, button, clickType, player);
    }

    @Override
    public ItemStack quickMoveStack(Player player, int index) {
        // Keep the layout stable: disallow shift-click moves out of display slots.
        if (index >= 0 && index < MENU_SLOTS) return ItemStack.EMPTY;
        return super.quickMoveStack(player, index);
    }
}
