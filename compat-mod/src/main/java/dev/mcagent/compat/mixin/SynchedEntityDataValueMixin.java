package dev.mcagent.compat.mixin;

import dev.mcagent.compat.VanillaCompatSanitizer;
import net.minecraft.network.RegistryFriendlyByteBuf;
import net.minecraft.network.syncher.EntityDataSerializer;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Omits modded {@code EntityDataSerializer} entries and non-vanilla particle entries from
 * {@code SynchedEntityData} solely while {@link VanillaCompatSanitizer#isActive()} is true.
 */
@Mixin(targets = "net.minecraft.network.syncher.SynchedEntityData$DataValue")
public abstract class SynchedEntityDataValueMixin {
    @Shadow
    @Final
    private EntityDataSerializer<?> serializer;

    @Shadow
    @Final
    private Object value;

    @Inject(
            method = "write(Lnet/minecraft/network/RegistryFriendlyByteBuf;)V",
            at = @At("HEAD"),
            cancellable = true)
    private void mcagent$skipUnsupportedEntityData(RegistryFriendlyByteBuf buf, CallbackInfo ci) {
        if (VanillaCompatSanitizer.isActive() && VanillaCompatSanitizer.shouldSkipEntityData(this.serializer, this.value)) {
            ci.cancel();
        }
    }
}
