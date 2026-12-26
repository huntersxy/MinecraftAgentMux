package dev.mcagent.compat.mixin;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import dev.mcagent.compat.CompatConfig;
import dev.mcagent.compat.CompatState;
import net.minecraft.network.protocol.common.ServerCommonPacketListener;
import net.minecraft.network.protocol.common.ServerboundCustomPayloadPacket;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.neoforge.network.connection.ConnectionType;
import net.neoforged.neoforge.network.negotiation.NegotiableNetworkComponent;
import net.neoforged.neoforge.network.negotiation.NegotiationResult;
import net.neoforged.neoforge.network.negotiation.NetworkComponentNegotiator;
import net.neoforged.neoforge.network.registration.NetworkRegistry;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * NeoForge 21.1.x server network registry hooks.
 *
 * <p>Only the vanilla-protocol path is changed:</p>
 * <ul>
 *   <li>{@code initializeOtherConnection(ServerConfigurationPacketListener)} is the
 *       dedicated stock path for clients that did not perform the NeoForge handshake.
 *       Its negotiation against an empty client channel list fails whenever a mod
 *       registered a required payload, disconnecting the vanilla client. We keep the
 *       original negotiation result for real NeoForge clients (that method is never
 *       called for them) and for vanilla-protocol clients replace only a failed result
 *       with an empty successful result, recording every skipped required component.</li>
 *   <li>{@code handleModdedPayload(ServerCommonPacketListener, ...)} is only reached when
 *       a vanilla-protocol client sends a modded payload. Stock NeoForge disconnects with
 *       "No Channel"; we ignore and record it for OTHER connections.</li>
 * </ul>
 */
@Mixin(NetworkRegistry.class)
public abstract class NetworkRegistryMixin {
    @Redirect(
            method = "initializeNeoForgeConnection(Lnet/minecraft/network/protocol/configuration/ServerConfigurationPacketListener;Ljava/util/Map;)V",
            at = @At(
                    value = "INVOKE",
                    target = "Lnet/neoforged/neoforge/network/negotiation/NetworkComponentNegotiator;negotiate(Ljava/util/List;Ljava/util/List;)Lnet/neoforged/neoforge/network/negotiation/NegotiationResult;"))
    private static NegotiationResult mcagent$applyOptionalNetworkChannels(List<NegotiableNetworkComponent> server, List<NegotiableNetworkComponent> client) {
        if (!CompatConfig.hasOptionalNetworkChannels()) {
            return NetworkComponentNegotiator.negotiate(server, client);
        }
        List<NegotiableNetworkComponent> adjusted = null;
        for (int i = 0; i < server.size(); i++) {
            NegotiableNetworkComponent sc = server.get(i);
            if (!sc.optional() && CompatConfig.isOptionalNetworkChannel(sc.id())) {
                if (adjusted == null) {
                    adjusted = new ArrayList<>(server);
                }
                adjusted.set(i, new NegotiableNetworkComponent(sc.id(), sc.version(), sc.flow(), true));
                CompatState.recordOptionalChannelRelaxed(sc.id(), sc.version(), sc.flow().map(Enum::name).orElse("BOTH"));
            }
        }
        return NetworkComponentNegotiator.negotiate(adjusted != null ? adjusted : server, client);
    }

    @Redirect(
            method = "initializeOtherConnection(Lnet/minecraft/network/protocol/configuration/ServerConfigurationPacketListener;)Z",
            at = @At(
                    value = "INVOKE",
                    target = "Lnet/neoforged/neoforge/network/negotiation/NetworkComponentNegotiator;negotiate(Ljava/util/List;Ljava/util/List;)Lnet/neoforged/neoforge/network/negotiation/NegotiationResult;"))
    private static NegotiationResult mcagent$tolerateVanillaNegotiation(List<NegotiableNetworkComponent> server, List<NegotiableNetworkComponent> client) {
        NegotiationResult original = NetworkComponentNegotiator.negotiate(server, client);
        if (original.success() || !CompatConfig.enabled() || !CompatConfig.admitVanillaClients()) {
            return original;
        }
        Map<ResourceLocation, String> reasons = new HashMap<>();
        original.failureReasons().forEach((id, component) -> {
            String text;
            try {
                text = component.getString();
            } catch (Throwable t) {
                text = String.valueOf(component);
            }
            reasons.put(id, text);
        });
        CompatState.recordNegotiationBypass(server, client, reasons);
        // Preserve the original empty negotiation success shape: no modded channels for vanilla clients.
        return new NegotiationResult(List.of(), true, Map.of());
    }

    @Inject(
            method = "handleModdedPayload(Lnet/minecraft/network/protocol/common/ServerCommonPacketListener;Lnet/minecraft/network/protocol/common/ServerboundCustomPayloadPacket;)V",
            at = @At("HEAD"),
            cancellable = true)
    private static void mcagent$ignoreInboundModdedPayload(ServerCommonPacketListener listener, ServerboundCustomPayloadPacket packet, CallbackInfo ci) {
        if (!CompatConfig.enabled() || !CompatConfig.ignoreUnsupportedServerboundPayloads()) return;
        ConnectionType type;
        try {
            type = listener.getConnectionType();
        } catch (Throwable t) {
            return;
        }
        if (type == null || !type.isOther()) return;
        ResourceLocation id = packet.payload().type().id();
        if (id == null) return;
        String phase = "play";
        try {
            phase = listener.protocol().name().toLowerCase(Locale.ROOT);
        } catch (Throwable ignored) {
            // best effort
        }
        CompatState.recordInboundIgnored(id, phase, "modded payload not negotiated on this vanilla-protocol connection");
        ci.cancel();
    }
}
