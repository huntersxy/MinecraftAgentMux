package dev.mcagent.compat.mixin;

import java.util.Locale;

import dev.mcagent.compat.CompatConfig;
import dev.mcagent.compat.CompatState;
import dev.mcagent.compat.VanillaCompatSanitizer;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.common.ClientboundCustomPayloadPacket;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.network.ServerCommonPacketListenerImpl;
import net.minecraft.server.network.ServerConfigurationPacketListenerImpl;
import net.neoforged.neoforge.network.connection.ConnectionType;
import net.neoforged.neoforge.network.registration.NetworkRegistry;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Safety net for vanilla-protocol (ConnectionType.OTHER) connections.
 *
 * <p>Stock {@code ServerCommonPacketListenerImpl.send} calls
 * {@code NetworkRegistry.checkPacket}, which throws {@code UnsupportedOperationException}
 * for any clientbound custom payload whose channel the listener did not negotiate.
 * On vanilla connections a mod that sends its payload (even an optional one) therefore
 * crashes the server tick / disconnects. Here such payloads are dropped before
 * checkPacket and recorded in {@link CompatState} (once per id in the log, with counters
 * exposed by /mcagent payloads and the container menu).</p>
 *
 * <p>Payloads in the {@code minecraft} namespace and NeoForge's built-in configuration
 * handshake payloads are passed through untouched, so vanilla protocol clients receive the
 * same handshake bytes as before and real NeoForge clients are never affected.</p>
 */
@Mixin(ServerCommonPacketListenerImpl.class)
public abstract class ServerCommonPacketListenerImplMixin {
    @Shadow
    protected ConnectionType connectionType;

    @Shadow
    public abstract Connection getConnection();

    @Inject(
            method = "send(Lnet/minecraft/network/protocol/Packet;Lnet/minecraft/network/PacketSendListener;)V",
            at = @At("HEAD"),
            cancellable = true)
    private void mcagent$dropUnsupportedClientboundPayload(Packet<?> packet, PacketSendListener sendListener, CallbackInfo ci) {
        if (!(packet instanceof ClientboundCustomPayloadPacket customPayloadPacket)) return;
        ConnectionType type = this.connectionType;
        ResourceLocation id;
        try {
            id = customPayloadPacket.payload().type().id();
        } catch (Throwable t) {
            return;
        }
        if (type == null) return;
        if (!type.isOther()) {
            if (!CompatConfig.hasOptionalNetworkChannels() || !CompatConfig.isOptionalNetworkChannel(id)) return;
            if (VanillaCompatSanitizer.isVanillaKey(id) || VanillaCompatSanitizer.NEOFORGE_HANDSHAKE_BUILTINS.contains(id.toString())) return;
            ConnectionProtocol protocol = ((Object) this) instanceof ServerConfigurationPacketListenerImpl
                    ? ConnectionProtocol.CONFIGURATION
                    : ConnectionProtocol.PLAY;
            if (NetworkRegistry.hasChannel(this.getConnection(), protocol, id)) return;
            CompatState.recordOptionalOutboundDropped(id, protocol.name().toLowerCase(Locale.ROOT));
            ci.cancel();
            return;
        }
        if (!CompatConfig.enabled() || !CompatConfig.dropUnsupportedClientboundPayloads()) return;
        ConnectionProtocol protocol = null;
        try {
            protocol = ((Object) this) instanceof ServerConfigurationPacketListenerImpl
                    ? ConnectionProtocol.CONFIGURATION
                    : ConnectionProtocol.PLAY;
        } catch (Throwable ignored) {
            // best effort
        }
        if (!VanillaCompatSanitizer.shouldDropUnnegotiatedCustomPayload(this.getConnection(), protocol, id)) return;
        String phase = protocol != null ? protocol.name().toLowerCase(Locale.ROOT) : "unknown";
        CompatState.recordOutboundSkipped(id, phase, "vanilla-protocol connection has no negotiated channel for this mod payload");
        ci.cancel();
    }
}
