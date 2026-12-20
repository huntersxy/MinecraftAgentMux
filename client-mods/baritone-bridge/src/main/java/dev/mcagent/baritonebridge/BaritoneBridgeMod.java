package dev.mcagent.baritonebridge;

import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.client.event.ClientChatReceivedEvent;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.common.NeoForge;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Client-side NeoForge bridge for MinecraftAgentMux.
 *
 * The historical file/mod name is kept so existing HeadlessMC profiles can be
 * upgraded in place. Navigation no longer depends on Baritone. This mod only
 * exposes exact client-thread world, entity, inventory and interaction APIs.
 */
@Mod(value = BaritoneBridgeMod.MOD_ID, dist = { Dist.CLIENT })
public class BaritoneBridgeMod {
    public static final String MOD_ID = "mcagent_baritone_bridge";
    public static final String VERSION = "0.3.0";
    private static final Logger LOG = LoggerFactory.getLogger("mcagent-client-bridge");
    private static volatile String status = "ready";
    private static volatile String error = null;
    private final AgentBridgeServer bridgeServer;

    public BaritoneBridgeMod(IEventBus modEventBus) {
        this.bridgeServer = new AgentBridgeServer();
        NeoForge.EVENT_BUS.addListener(this::onClientTickPost);
        NeoForge.EVENT_BUS.addListener(this::onClientChatReceived);
        this.bridgeServer.start();
        LOG.info("mc-agent client bridge v{} loaded (project-owned navigation API)", VERSION);
    }

    public static String getStatus() {
        return status;
    }

    public static String getError() {
        return error;
    }

    private void onClientChatReceived(ClientChatReceivedEvent event) {
        try {
            String msg = event.getMessage() != null ? event.getMessage().getString() : null;
            String sender = event.getSender() != null ? event.getSender().toString() : null;
            bridgeServer.recordChat(msg, event.isSystem(), sender);
        } catch (Throwable ignored) {
        }
    }

    private void onClientTickPost(ClientTickEvent.Post event) {
        try {
            bridgeServer.onClientTick();
        } catch (Throwable ignored) {
        }
    }
}

