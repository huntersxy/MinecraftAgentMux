package dev.mcagent.compat.mixin;

import dev.mcagent.compat.CompatConfig;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.ServerGamePacketListenerImpl;
import net.neoforged.neoforge.network.connection.ConnectionType;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

/**
 * Caps chunk view distance for vanilla-protocol (bot) connections only, saving chunk
 * load/send/tracking overhead on multiplayer servers while real NeoForge players keep
 * the full server view-distance.
 */
@Mixin(ServerPlayer.class)
public abstract class ServerPlayerViewDistanceMixin {
    @Shadow
    public ServerGamePacketListenerImpl connection;

    @Inject(method = "requestedViewDistance", at = @At("RETURN"), cancellable = true)
    private void mcagent$capVanillaBotViewDistance(CallbackInfoReturnable<Integer> cir) {
        if (!CompatConfig.enabled()) return;
        int cap = CompatConfig.vanillaClientViewDistance();
        if (cap < 2) return;
        ServerGamePacketListenerImpl conn = this.connection;
        if (conn == null) return;
        ConnectionType type = conn.getConnectionType();
        if (type == null || !type.isOther()) return;
        int requested = cir.getReturnValueI();
        if (requested > cap) {
            cir.setReturnValue(cap);
        }
    }
}
