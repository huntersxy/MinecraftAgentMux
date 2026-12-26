package dev.mcagent.compat.mixin;

import java.nio.ByteBuffer;

import dev.mcagent.compat.CompatMixinUtil;
import net.jpountz.lz4.LZ4FastDecompressor;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Pseudo;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

/**
 * Workaround for an upstream bug in Voxy 0.4.14's {@code LZ4Compressor.decompress}:
 * {@code LZ4FastDecompressor.decompress(src, srcOff, dest, destOff, destLen)} returns
 * the number of <em>compressed</em> bytes read from {@code src}, not {@code destLen}.
 * Voxy passes that return value to {@code MemoryBuffer.subSize(...)}, truncating valid
 * decompressed 65KB+ section buffers down to compressed sizes and causing
 * {@code SaveLoadSystem3.deserialize} to falsely report "Corrupt section blob" and delete
 * healthy RocksDB entries.
 *
 * <p>Marked {@code @Pseudo} with {@code require = 0} so this mixin is silently skipped on
 * servers without Voxy or if a future Voxy release changes the method.</p>
 */
@Pseudo
@Mixin(targets = "me.cortex.voxy.common.config.compressors.LZ4Compressor", remap = false)
public abstract class VoxyLz4CompressorMixin {
    @Redirect(
            method = "decompress(Lme/cortex/voxy/common/util/MemoryBuffer;)Lme/cortex/voxy/common/util/MemoryBuffer;",
            at = @At(
                    value = "INVOKE",
                    target = "Lnet/jpountz/lz4/LZ4FastDecompressor;decompress(Ljava/nio/ByteBuffer;ILjava/nio/ByteBuffer;II)I"),
            require = 0)
    private int mcagent$fixLz4DecompressLength(
            LZ4FastDecompressor decompressor,
            ByteBuffer src,
            int srcOff,
            ByteBuffer dest,
            int destOff,
            int destLen) {
        int compressedBytesRead = decompressor.decompress(src, srcOff, dest, destOff, destLen);
        CompatMixinUtil.logVoxyLz4FixOnce(compressedBytesRead, destLen);
        return destLen;
    }
}
