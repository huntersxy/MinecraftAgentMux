package dev.mcagent.compat;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.bus.api.EventPriority;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.event.RegisterCommandsEvent;
import net.neoforged.neoforge.event.entity.living.LivingDeathEvent;
import net.neoforged.neoforge.event.entity.living.LivingEntityUseItemEvent;
import net.neoforged.neoforge.event.entity.player.PlayerContainerEvent;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.level.BlockEvent;
import net.neoforged.neoforge.event.server.ServerStartedEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import net.neoforged.neoforge.event.tick.ServerTickEvent;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Lifecycle / command / player events on the NeoForge game event bus.
 */
@EventBusSubscriber(modid = McAgentCompatMod.MODID, bus = EventBusSubscriber.Bus.GAME)
public final class CompatEvents {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");
    private static final Pattern BRIDGE_MARKER = Pattern.compile("(?i)\\s*\\[(?:minecraftagentmux|mc-agent):bridge=\\d{1,5}\\]");

    private CompatEvents() {}

    @SubscribeEvent
    public static void onRegisterCommands(RegisterCommandsEvent event) {
        CompatCommands.register(event.getDispatcher());
    }

    @SubscribeEvent
    public static void onServerStarted(ServerStartedEvent event) {
        MinecraftServer server = event.getServer();
        CompatState.setServerStartedAt(Instant.now().toString());
        try {
            CompatRegistryHttpServer.start(server);
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] failed to start modded registry bridge: {}", t.toString());
        }
        String marker = CompatConfig.marker();
        int bridgePort = CompatRegistryHttpServer.boundPort();
        String bridgeMarker = bridgePort > 0 ? "[minecraftagentmux:bridge=" + bridgePort + "]" : "";
        if (CompatConfig.enabled() && CompatConfig.announceAdapterMarker()) {
            try {
                String motd = server.getMotd();
                if (motd == null) motd = "";
                String cleaned = BRIDGE_MARKER.matcher(motd).replaceAll("").replaceAll("\\s+$", "");
                StringBuilder builder = new StringBuilder(cleaned);
                if (!cleaned.contains(marker)) {
                    if (builder.length() > 0) builder.append('\n');
                    builder.append(marker);
                }
                if (!bridgeMarker.isEmpty() && !cleaned.contains(bridgeMarker)) {
                    if (builder.length() > 0) builder.append('\n');
                    builder.append(bridgeMarker);
                }
                String updated = builder.toString();
                if (!updated.equals(motd)) {
                    server.setMotd(updated);
                    server.invalidateStatus();
                }
                CompatState.setAdapterMarkerAnnounced(marker);
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] failed to append SLP MOTD marker: {}", t.toString());
            }
        }
        LOG.info("[minecraftagentmux-compat] v{} ready: adapterId={} marker={} config={}",
                McAgentCompatMod.VERSION, CompatConfig.adapterId(), marker, CompatConfig.enabled() ? "enabled" : "disabled");
        LOG.info("[minecraftagentmux-compat] vanilla-protocol admission={} dropClientbound={} ignoreServerbound={} announceMarker={}",
                CompatConfig.admitVanillaClients(), CompatConfig.dropUnsupportedClientboundPayloads(),
                ConfigSafe.ignoreServerbound(), CompatConfig.announceAdapterMarker());
        LOG.info("[minecraftagentmux-compat] dataMapAdmission={} enumAdmission={} featureFlagAdmission={} isolateVanillaPipeline={} sanitizeVanillaPackets={}",
                CompatConfig.ignoreMandatoryRegistryDataMaps(), CompatConfig.ignoreExtendedClientboundEnums(),
                CompatConfig.ignoreCustomFeatureFlags(), CompatConfig.isolateVanillaPipeline(),
                CompatConfig.sanitizeVanillaPackets());
        try {
            int allMaps = CompatInspect.dataMaps().size();
            int mandatoryMaps = CompatInspect.mandatoryDataMaps().size();
            int extendedEnums = CompatInspect.extendedClientboundEnums().size();
            int moddedFlags = CompatInspect.moddedFeatureFlags().size();
            LOG.info("[minecraftagentmux-compat] registry checks: dataMaps={} mandatoryDataMaps={} extendedClientboundEnums={} customFeatureFlags={}",
                    allMaps, mandatoryMaps, extendedEnums, moddedFlags);
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] registry check summary failed: {}", t.toString());
        }
    }

    @SubscribeEvent
    public static void onServerStopping(ServerStoppingEvent event) {
        VanillaStarterItemCleaner.clearPending();
        CompatRegistryHttpServer.stop();
        LOG.info("[minecraftagentmux-compat] stopping; summary stats={}", CompatJson.toJson(CompatState.statsMap()));
    }

    @SubscribeEvent
    public static void onServerTick(ServerTickEvent.Post event) {
        try {
            VanillaStarterItemCleaner.tick(event.getServer());
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] starter item cleanup tick failed: {}", t.toString());
        }
    }

    @SubscribeEvent
    public static void onPlayerLoggedIn(PlayerEvent.PlayerLoggedInEvent event) {
        if (event.getEntity() instanceof ServerPlayer player) {
            try {
                CompatState.onLogin(player);
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] onLogin tracking failed: {}", t.toString());
            }
            try {
                VanillaStarterItemCleaner.schedule(player);
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] starter item cleanup schedule failed: {}", t.toString());
            }
            CompatContextEvents.record("player_joined", player, null, null, null);
        }
    }

    @SubscribeEvent
    public static void onPlayerLoggedOut(PlayerEvent.PlayerLoggedOutEvent event) {
        if (event.getEntity() instanceof ServerPlayer player) {
            try {
                VanillaStarterItemCleaner.cancel(player);
            } catch (Throwable ignored) {
                // best effort
            }
            try {
                CompatState.onLogout(player);
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] onLogout tracking failed: {}", t.toString());
            }
            CompatContextEvents.record("player_left", player, null, null, null);
        }
    }

    // ---------------------------------------------------------------------
    // Player/world context event collection (/context/v1/events)
    // Every hook is defensive: collection failures must never affect gameplay.
    // ---------------------------------------------------------------------

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onBlockPlaced(BlockEvent.EntityPlaceEvent event) {
        try {
            if (event.isCanceled()) return;
            if (event.getEntity() instanceof ServerPlayer player) {
                CompatContextEvents.record("block_placed", player,
                        CompatContextService.blockMap(event.getPos(), event.getPlacedBlock()), null, null);
            }
        } catch (Throwable ignored) {
            // context collection must never affect gameplay
        }
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void onBlockBroken(BlockEvent.BreakEvent event) {
        try {
            if (event.isCanceled()) return;
            if (event.getPlayer() instanceof ServerPlayer player) {
                CompatContextEvents.record("block_broken", player,
                        CompatContextService.blockMap(event.getPos(), event.getState()), null, null);
            }
        } catch (Throwable ignored) {
            // context collection must never affect gameplay
        }
    }

    @SubscribeEvent
    public static void onItemUsed(LivingEntityUseItemEvent.Finish event) {
        try {
            if (event.getEntity() instanceof ServerPlayer player) {
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("useDuration", event.getDuration());
                CompatContextEvents.record("item_used", player, null,
                        CompatContextService.itemMap(event.getItem()), payload);
            }
        } catch (Throwable ignored) {
            // context collection must never affect gameplay
        }
    }

    @SubscribeEvent
    public static void onContainerOpened(PlayerContainerEvent.Open event) {
        try {
            if (event.getEntity() instanceof ServerPlayer player) {
                String container = "unknown";
                try {
                    ResourceLocation key = BuiltInRegistries.MENU.getKey(event.getContainer().getType());
                    if (key != null) container = key.toString();
                } catch (Throwable ignored) {
                    // keep unknown
                }
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("container", container);
                CompatContextEvents.record("container_opened", player, null, null, payload);
            }
        } catch (Throwable ignored) {
            // context collection must never affect gameplay
        }
    }

    @SubscribeEvent
    public static void onItemCrafted(PlayerEvent.ItemCraftedEvent event) {
        try {
            if (event.getEntity() instanceof ServerPlayer player && !event.getCrafting().isEmpty()) {
                Map<String, Object> payload = new LinkedHashMap<>();
                try {
                    payload.put("slotCount", event.getInventory().getContainerSize());
                } catch (Throwable ignored) {
                    // optional
                }
                CompatContextEvents.record("crafted", player, null,
                        CompatContextService.itemMap(event.getCrafting()), payload);
            }
        } catch (Throwable ignored) {
            // context collection must never affect gameplay
        }
    }

    @SubscribeEvent
    public static void onPlayerDeath(LivingDeathEvent event) {
        try {
            if (event.getEntity() instanceof ServerPlayer player) {
                Map<String, Object> payload = new LinkedHashMap<>();
                try {
                    payload.put("damageType", event.getSource().getMsgId());
                } catch (Throwable ignored) {
                    // optional
                }
                CompatContextEvents.record("death", player, null, null, payload.isEmpty() ? null : payload);
            }
        } catch (Throwable ignored) {
            // context collection must never affect gameplay
        }
    }

    @SubscribeEvent
    public static void onDimensionChanged(PlayerEvent.PlayerChangedDimensionEvent event) {
        try {
            if (event.getEntity() instanceof ServerPlayer player) {
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("from", event.getFrom().location().toString());
                payload.put("to", event.getTo().location().toString());
                CompatContextEvents.record("dimension_changed", player, null, null, payload);
            }
        } catch (Throwable ignored) {
            // context collection must never affect gameplay
        }
    }

    /** Tiny guard so the log line cannot throw if config is unavailable early. */
    private static final class ConfigSafe {
        static boolean ignoreServerbound() {
            try {
                return CompatConfig.ignoreUnsupportedServerboundPayloads();
            } catch (Throwable t) {
                return true;
            }
        }
    }
}
