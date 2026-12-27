package dev.mcagent.compat.mixin;

import java.util.List;
import java.util.function.Consumer;

import dev.mcagent.compat.CompatConfig;
import dev.mcagent.compat.CompatInspect;
import dev.mcagent.compat.CompatMixinUtil;
import dev.mcagent.compat.CompatState;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.network.protocol.configuration.ServerConfigurationPacketListener;
import net.neoforged.neoforge.network.configuration.RegistryDataMapNegotiation;
import net.neoforged.neoforge.network.connection.ConnectionType;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * NeoForge 21.1.x mandatory registry data map check.
 *
 * <p>Stock {@code RegistryDataMapNegotiation.run} disconnects any client that lacks the
 * {@code neoforge:known_registry_data_maps} channel (which is always true for
 * ConnectionType.OTHER protocol-bot connections) when any mod registered a data map with
 * {@code mandatorySync()}. Mekanism does this for its chemical attribute data maps.</p>
 *
 * <p>For OTHER connections only (and only when
 * {@code compat.ignoreMandatoryRegistryDataMaps} is enabled) we record the mandatory data
 * map ids/registries and finish the configuration task without rejecting the client. Real
 * NeoForge clients continue to negotiate data maps normally; with the toggle disabled the
 * stock rejection is unchanged.</p>
 */
@Mixin(RegistryDataMapNegotiation.class)
public abstract class RegistryDataMapNegotiationMixin {
    @Inject(method = "run(Ljava/util/function/Consumer;)V", at = @At("HEAD"), cancellable = true)
    private void mcagent$skipMandatoryRegistryDataMaps(Consumer<CustomPacketPayload> sender, CallbackInfo ci) {
        if (!CompatConfig.enabled() || !CompatConfig.ignoreMandatoryRegistryDataMaps()) return;
        RegistryDataMapNegotiation self = (RegistryDataMapNegotiation) (Object) this;
        ServerConfigurationPacketListener listener = self.listener();
        if (listener == null) return;
        try {
            if (listener.getConnection().isMemoryConnection()) return;
        } catch (Throwable ignored) {
            // keep going: a normal network connection is not a memory connection
        }
        ConnectionType type = CompatMixinUtil.connectionType(listener);
        if (type == null || !type.isOther()) return;

        List<CompatInspect.DataMapInfo> mandatory = CompatInspect.mandatoryDataMaps();
        if (!mandatory.isEmpty()) {
            CompatState.recordDataMapNegotiationBypass();
            for (CompatInspect.DataMapInfo info : mandatory) {
                CompatState.recordDataMapSkipped(info.id(), info.registry(), info.mandatory());
            }
        }
        // Vanilla-protocol clients never negotiate or receive KnownRegistryDataMapsPayload;
        // finishing the task directly mirrors the stock "no mandatory data maps" branch.
        listener.finishCurrentTask(RegistryDataMapNegotiation.TYPE);
        ci.cancel();
    }
}
