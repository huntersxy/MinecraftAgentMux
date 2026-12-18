package dev.mcagent.baritonebridge;

import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.client.event.ClientChatReceivedEvent;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.common.NeoForge;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Client-side NeoForge bridge for headless clients running Baritone 1.11.x
 * (Minecraft 1.21.1).
 *
 * Responsibilities:
 * 1. Pre-warms Baritone's lazy BlockOptionalMeta ServerLevelStub on a background
 *    thread as soon as the player enters a world, preventing Baritone 1.11.x's
 *    client-thread deadlock on first "#mine" / "#goto <block>".
 * 2. Runs a local loopback HTTP JSON API (AgentBridgeServer) so MinecraftAgentMux
 *    gives HeadlessMC real clients 100% unified capability parity with Mineflayer
 *    protocol bots (rich state, nearby blocks/entities, inventory, containers,
 *    slot clicks, look, world interaction, live recipes & crafting, chat capture).
 */
@Mod(value = BaritoneBridgeMod.MOD_ID, dist = { Dist.CLIENT })
public class BaritoneBridgeMod {
    public static final String MOD_ID = "mcagent_baritone_bridge";
    public static final String VERSION = "0.2.0";
    private static final Logger LOG = LoggerFactory.getLogger("mcagent-baritone-bridge");
    private static final AtomicBoolean STARTED = new AtomicBoolean(false);
    private static volatile String status = "idle";
    private static volatile String error = null;
    private final AgentBridgeServer bridgeServer;

    public BaritoneBridgeMod(IEventBus modEventBus) {
        this.bridgeServer = new AgentBridgeServer();
        NeoForge.EVENT_BUS.addListener(this::onClientTickPost);
        NeoForge.EVENT_BUS.addListener(this::onClientChatReceived);
        this.bridgeServer.start();
        LOG.info("mc-agent Baritone bridge v{} loaded (client-side Baritone registry warm-up + unified agent API)", VERSION);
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
        if (STARTED.get()) return;
        try {
            Class<?> mcClass = Class.forName("net.minecraft.client.Minecraft");
            Method getInstance = mcClass.getMethod("getInstance");
            Object mc = getInstance.invoke(null);
            if (mc == null) return;
            Field playerField = mcClass.getDeclaredField("player");
            playerField.setAccessible(true);
            if (playerField.get(mc) == null) return;
        } catch (Throwable ignored) {
            return;
        }
        if (!STARTED.compareAndSet(false, true)) return;
        Thread t = new Thread(this::warmUp, "mcagent-baritone-warmup");
        t.setDaemon(true);
        t.start();
    }

    private void warmUp() {
        try {
            Class<?> stub = null;
            for (String name : new String[] {
                "baritone.api.utils.BlockOptionalMeta$ServerLevelStub",
                "baritone.api.utils.BlockOptionalMeta$a"
            }) {
                try {
                    stub = Class.forName(name);
                    break;
                } catch (ClassNotFoundException ignored) {
                }
            }
            if (stub == null) {
                status = "baritone-absent";
                LOG.info("mc-agent Baritone bridge: Baritone classes not present; warm-up skipped");
                return;
            }
            status = "loading";
            CompletableFuture<?> future = null;
            for (Field f : stub.getDeclaredFields()) {
                if (Modifier.isStatic(f.getModifiers()) && CompletableFuture.class.isAssignableFrom(f.getType())) {
                    f.setAccessible(true);
                    Object value = f.get(null);
                    if (value instanceof CompletableFuture) {
                        future = (CompletableFuture<?>) value;
                    }
                    break;
                }
            }
            if (future != null) {
                future.join();
                status = "ready";
                LOG.info("mc-agent Baritone bridge: Baritone loot/registry warm-up READY (#mine will not deadlock)");
            } else {
                status = "ready-no-future";
                LOG.info("mc-agent Baritone bridge: Baritone server level stub initialised (no static CompletableFuture field found)");
            }
        } catch (Throwable t) {
            status = "failed";
            error = String.valueOf(t);
            LOG.warn("mc-agent Baritone bridge: warm-up failed: {}", String.valueOf(t), t);
        }
    }
}
