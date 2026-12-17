package dev.mcagent.compat.mixin;

import java.util.List;
import java.util.function.Consumer;

import dev.mcagent.compat.CompatConfig;
import dev.mcagent.compat.CompatInspect;
import dev.mcagent.compat.CompatMixinUtil;
import dev.mcagent.compat.CompatState;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.configuration.ServerConfigurationPacketListener;
import net.neoforged.neoforge.network.configuration.CheckExtensibleEnums;
import net.neoforged.neoforge.network.connection.ConnectionType;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * NeoForge CheckExtensibleEnums configuration task.
 *
 * <p>For OTHER connections the stock task disconnects when any clientbound networked enum is
 * extended on the server. When {@code compat.ignoreExtendedClientboundEnums} is enabled we
 * record the affected enum classes and finish the task instead. Real NeoForge clients still
 * run the stock enum comparison (the task is never bypassed for them).</p>
 */
@Mixin(CheckExtensibleEnums.class)
public abstract class CheckExtensibleEnumsMixin {
    @Inject(method = "start(Ljava/util/function/Consumer;)V", at = @At("HEAD"), cancellable = true)
    private void mcagent$skipExtendedEnumRejection(Consumer<Packet<?>> packetSender, CallbackInfo ci) {
        if (!CompatConfig.enabled() || !CompatConfig.ignoreExtendedClientboundEnums()) return;
        CheckExtensibleEnums self = (CheckExtensibleEnums) (Object) this;
        ServerConfigurationPacketListener listener = self.listener();
        if (listener == null) return;
        try {
            if (listener.getConnection().isMemoryConnection()) return;
        } catch (Throwable ignored) {
            // keep going for real network connections
        }
        ConnectionType type = CompatMixinUtil.connectionType(listener);
        if (type == null || !type.isOther()) return;

        List<CompatInspect.EnumInfo> extended = CompatInspect.extendedClientboundEnums();
        if (!extended.isEmpty()) {
            CompatState.recordExtensibleEnumCheckBypass();
            for (CompatInspect.EnumInfo info : extended) {
                CompatState.recordExtensibleEnumSkipped(info.className(), info.networkCheck());
            }
        }
        listener.finishCurrentTask(CheckExtensibleEnums.TYPE);
        ci.cancel();
    }
}
