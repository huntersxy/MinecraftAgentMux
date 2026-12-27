package dev.mcagent.compat.mixin;

import java.util.List;
import java.util.function.Consumer;

import dev.mcagent.compat.CompatConfig;
import dev.mcagent.compat.CompatInspect;
import dev.mcagent.compat.CompatMixinUtil;
import dev.mcagent.compat.CompatState;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.configuration.ServerConfigurationPacketListener;
import net.minecraft.resources.ResourceLocation;
import net.neoforged.neoforge.network.configuration.CheckFeatureFlags;
import net.neoforged.neoforge.network.connection.ConnectionType;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * NeoForge CheckFeatureFlags configuration task.
 *
 * <p>For OTHER connections the stock task disconnects when server mods registered custom
 * feature flags. When {@code compat.ignoreCustomFeatureFlags} is enabled we record the flag
 * ids and finish the task; real NeoForge clients keep the stock flag comparison.</p>
 */
@Mixin(CheckFeatureFlags.class)
public abstract class CheckFeatureFlagsMixin {
    @Inject(method = "start(Ljava/util/function/Consumer;)V", at = @At("HEAD"), cancellable = true)
    private void mcagent$skipCustomFeatureFlagRejection(Consumer<Packet<?>> packetSender, CallbackInfo ci) {
        if (!CompatConfig.enabled() || !CompatConfig.ignoreCustomFeatureFlags()) return;
        CheckFeatureFlags self = (CheckFeatureFlags) (Object) this;
        ServerConfigurationPacketListener listener = self.listener();
        if (listener == null) return;
        try {
            if (listener.getConnection().isMemoryConnection()) return;
        } catch (Throwable ignored) {
            // keep going for real network connections
        }
        ConnectionType type = CompatMixinUtil.connectionType(listener);
        if (type == null || !type.isOther()) return;

        List<ResourceLocation> flags = CompatInspect.moddedFeatureFlags();
        if (!flags.isEmpty()) {
            CompatState.recordFeatureFlagCheckBypass();
            for (ResourceLocation id : flags) {
                CompatState.recordFeatureFlagSkipped(id.toString());
            }
        }
        listener.finishCurrentTask(CheckFeatureFlags.TYPE);
        ci.cancel();
    }
}
