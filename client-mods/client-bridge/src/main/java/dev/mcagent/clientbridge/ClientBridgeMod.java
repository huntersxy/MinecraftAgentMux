package dev.mcagent.clientbridge;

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
 * Exposes exact client-thread world, entity, inventory, container, recipe,
 * digging and placement APIs for HeadlessMC real clients.
 */
@Mod(value = ClientBridgeMod.MOD_ID, dist = { Dist.CLIENT })
public class ClientBridgeMod {
    public static final String MOD_ID = "mcagent_client_bridge";
    public static final String VERSION = "0.3.0";
    private static final Logger LOG = LoggerFactory.getLogger("mcagent-client-bridge");
    private static volatile String status = "ready";
    private static volatile String error = null;
    private final AgentBridgeServer bridgeServer;

    public ClientBridgeMod(IEventBus modEventBus) {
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

