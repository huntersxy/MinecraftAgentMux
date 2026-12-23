package dev.mcagent.compat;

import java.time.Instant;
import java.util.regex.Pattern;

import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.event.RegisterCommandsEvent;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.server.ServerStartedEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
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
        CompatRegistryHttpServer.stop();
        LOG.info("[minecraftagentmux-compat] stopping; summary stats={}", CompatJson.toJson(CompatState.statsMap()));
    }

    @SubscribeEvent
    public static void onPlayerLoggedIn(PlayerEvent.PlayerLoggedInEvent event) {
        if (event.getEntity() instanceof ServerPlayer player) {
            try {
                CompatState.onLogin(player);
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] onLogin tracking failed: {}", t.toString());
            }
        }
    }

    @SubscribeEvent
    public static void onPlayerLoggedOut(PlayerEvent.PlayerLoggedOutEvent event) {
        if (event.getEntity() instanceof ServerPlayer player) {
            try {
                CompatState.onLogout(player);
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] onLogout tracking failed: {}", t.toString());
            }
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
