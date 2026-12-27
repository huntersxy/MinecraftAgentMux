package dev.mcagent.testmod;

import com.mojang.logging.LogUtils;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.fml.ModContainer;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.server.ServerAboutToStartEvent;
import net.neoforged.neoforge.event.tick.ServerTickEvent;
import net.neoforged.neoforge.network.PacketDistributor;
import net.neoforged.neoforge.network.event.RegisterPayloadHandlersEvent;
import net.neoforged.neoforge.network.handling.IPayloadContext;
import net.neoforged.neoforge.network.registration.PayloadRegistrar;
import org.slf4j.Logger;

/**
 * Test-only mod for mc-agent Compat:
 *  - registers required (non-optional) play payloads in both directions, so stock NeoForge
 *    rejects vanilla-protocol clients during configuration negotiation;
 *  - sends mcagent_test:sync to players on join and every 200 ticks, which would hit
 *    NetworkRegistry.checkPacket (UnsupportedOperationException) on a vanilla connection
 *    unless a compat layer drops/records it.
 */
@Mod(McAgentTestMod.MODID)
public class McAgentTestMod {
    public static final String MODID = "mcagent_testmod";
    private static final Logger LOG = LogUtils.getLogger();
    private static int tickCounter = 0;

    public McAgentTestMod(IEventBus modEventBus, ModContainer modContainer) {
        modEventBus.addListener(McAgentTestMod::registerPayloads);
        NeoForge.EVENT_BUS.addListener(PlayerEvent.PlayerLoggedInEvent.class, McAgentTestMod::onLogin);
        NeoForge.EVENT_BUS.addListener(ServerTickEvent.Post.class, McAgentTestMod::onTick);
        NeoForge.EVENT_BUS.addListener(ServerAboutToStartEvent.class, e -> LOG.info("[mcagent-testmod] loaded; registers required payloads mcagent_test:sync (playToClient) and mcagent_test:hello (playToServer)"));
    }

    private static void registerPayloads(RegisterPayloadHandlersEvent event) {
        PayloadRegistrar registrar = event.registrar("1");
        // Deliberately NOT optional() -> required channels.
        registrar.playToClient(TestSyncPayload.TYPE, TestSyncPayload.STREAM_CODEC, (payload, ctx) -> {
            LOG.info("[mcagent-testmod] client handler received sync: {}", payload.text());
        });
        registrar.playToServer(TestHelloPayload.TYPE, TestHelloPayload.STREAM_CODEC, (payload, ctx) -> {
            LOG.info("[mcagent-testmod] server handler received hello from {}", ctx.player() != null ? ctx.player().getName().getString() : "?");
        });
    }

    private static void onLogin(PlayerEvent.PlayerLoggedInEvent event) {
        if (event.getEntity() instanceof ServerPlayer player) {
            LOG.info("[mcagent-testmod] sending mcagent_test:sync to {} on login", player.getGameProfile().getName());
            PacketDistributor.sendToPlayer(player, new TestSyncPayload("hello-on-login"));
        }
    }

    private static void onTick(ServerTickEvent.Post event) {
        tickCounter++;
        if (tickCounter % 100 != 0) return;
        MinecraftServer server = event.getServer();
        if (server == null || server.getPlayerList().getPlayers().isEmpty()) return;
        for (ServerPlayer player : server.getPlayerList().getPlayers()) {
            LOG.info("[mcagent-testmod] periodic mcagent_test:sync -> {}", player.getGameProfile().getName());
            PacketDistributor.sendToPlayer(player, new TestSyncPayload("periodic-tick-" + tickCounter));
        }
    }
}
