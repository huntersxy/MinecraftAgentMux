package dev.mcagent.compat.mixin;

import dev.mcagent.compat.CompatConfig;
import dev.mcagent.compat.CompatMixinUtil;
import dev.mcagent.compat.CompatState;
import dev.mcagent.compat.VanillaCompatPacketEncoder;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.ProtocolInfo;
import net.minecraft.network.UnconfiguredPipelineHandler;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

/**
 * Installs {@link VanillaCompatPacketEncoder} in place of stock {@code PacketEncoder} strictly
 * when switching a {@code ConnectionType.OTHER} (vanilla-protocol) connection into PLAY state.
 * Real NeoForge connections continue using stock {@code PacketEncoder} unchanged.
 */
@Mixin(Connection.class)
public abstract class ConnectionMixin {
    @Redirect(
            method = "setupOutboundProtocol(Lnet/minecraft/network/ProtocolInfo;)V",
            at = @At(
                    value = "INVOKE",
                    target = "Lnet/minecraft/network/UnconfiguredPipelineHandler;setupOutboundProtocol(Lnet/minecraft/network/ProtocolInfo;)Lnet/minecraft/network/UnconfiguredPipelineHandler$OutboundConfigurationTask;"))
    private UnconfiguredPipelineHandler.OutboundConfigurationTask mcagent$isolateVanillaEncoder(ProtocolInfo<?> protocolInfo) {
        Connection self = (Connection) (Object) this;
        if (CompatConfig.enabled()
                && CompatConfig.isolateVanillaPipeline()
                && protocolInfo != null
                && protocolInfo.id() == ConnectionProtocol.PLAY
                && CompatMixinUtil.isOtherProtocolConnection(self)) {
            CompatState.markCompatConnection(self);
            CompatState.recordIsolatedVanillaConnection();
            return ctx -> ctx.pipeline().replace(ctx.name(), "encoder", new VanillaCompatPacketEncoder<>(protocolInfo, self));
        }
        return UnconfiguredPipelineHandler.setupOutboundProtocol(protocolInfo);
    }
}
