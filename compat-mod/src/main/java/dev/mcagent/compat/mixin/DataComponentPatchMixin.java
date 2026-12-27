package dev.mcagent.compat.mixin;

import dev.mcagent.compat.VanillaCompatSanitizer;
import net.minecraft.core.component.DataComponentPatch;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyVariable;

/**
 * Strips non-vanilla {@code DataComponentType} entries and clamps extended {@code Rarity}
 * ordinals solely while {@link VanillaCompatSanitizer#isActive()} is true (i.e. inside
 * {@code VanillaCompatPacketEncoder.encode} for {@code ConnectionType.OTHER} connections).
 */
@Mixin(targets = "net.minecraft.core.component.DataComponentPatch$1")
public abstract class DataComponentPatchMixin {
    @ModifyVariable(
            method = "encode(Lnet/minecraft/network/RegistryFriendlyByteBuf;Lnet/minecraft/core/component/DataComponentPatch;)V",
            at = @At("HEAD"),
            argsOnly = true)
    private DataComponentPatch mcagent$sanitizeDataComponentPatch(DataComponentPatch patch) {
        return VanillaCompatSanitizer.isActive() ? VanillaCompatSanitizer.sanitizeDataComponentPatch(patch) : patch;
    }
}
