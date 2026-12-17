package dev.mcagent.compat.mixin;

import java.util.Map;
import java.util.Set;

import dev.mcagent.compat.CompatConfig;
import dev.mcagent.compat.CompatState;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.protocol.configuration.ServerConfigurationPacketListener;
import net.minecraft.server.network.ServerConfigurationPacketListenerImpl;
import net.neoforged.neoforge.network.connection.ConnectionType;
import net.neoforged.neoforge.network.filters.NetworkFilters;
import net.neoforged.neoforge.network.payload.ModdedNetworkQueryComponent;
import net.neoforged.neoforge.network.registration.ChannelAttributes;
import net.neoforged.neoforge.network.registration.NetworkPayloadSetup;
import net.neoforged.neoforge.network.registration.NetworkRegistry;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

/**
 * In stock NeoForge, finishing configuration for a vanilla-protocol connection
 * (ConnectionType.OTHER) calls {@code NetworkRegistry.initializeNeoForgeConnection(listener, Map.of())},
 * which runs the same strict negotiation again and disconnects on required payloads.
 *
 * <p>For OTHER connections admitted by this mod we instead install the empty payload setup
 * and the vanilla network filters (the exact state the stock vanilla path wants) without
 * re-negotiating. Real NeoForge clients still go through the original method.</p>
 */
@Mixin(ServerConfigurationPacketListenerImpl.class)
public abstract class ServerConfigurationPacketListenerImplMixin {
    @Redirect(
            method = "handleConfigurationFinished(Lnet/minecraft/network/protocol/configuration/ServerboundFinishConfigurationPacket;)V",
            at = @At(
                    value = "INVOKE",
                    target = "Lnet/neoforged/neoforge/network/registration/NetworkRegistry;initializeNeoForgeConnection(Lnet/minecraft/network/protocol/configuration/ServerConfigurationPacketListener;Ljava/util/Map;)V"))
    private static void mcagent$compatFinishConfiguration(ServerConfigurationPacketListener listener, Map<ConnectionProtocol, Set<ModdedNetworkQueryComponent>> clientChannels) {
        Connection connection = listener.getConnection();
        ConnectionType type = ChannelAttributes.getConnectionType(connection);
        if (type == null) {
            try {
                type = listener.getConnectionType();
            } catch (Throwable ignored) {
                // fall through
            }
        }
        if (CompatConfig.enabled() && type != null && type.isOther()) {
            CompatState.markCompatConnection(connection);
            NetworkFilters.cleanIfNecessary(connection);
            ChannelAttributes.setPayloadSetup(connection, NetworkPayloadSetup.empty());
            ChannelAttributes.setConnectionType(connection, type);
            NetworkFilters.injectIfNecessary(connection);
            return;
        }
        NetworkRegistry.initializeNeoForgeConnection(listener, clientChannels);
    }
}
