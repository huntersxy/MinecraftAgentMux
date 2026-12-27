package dev.mcagent.testmod;

import net.minecraft.network.FriendlyByteBuf;
import net.minecraft.network.codec.StreamCodec;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.resources.ResourceLocation;

/** Required clientbound payload (non-optional on purpose). */
public record TestSyncPayload(String text) implements CustomPacketPayload {
    public static final CustomPacketPayload.Type<TestSyncPayload> TYPE =
            new CustomPacketPayload.Type<>(ResourceLocation.fromNamespaceAndPath("mcagent_test", "sync"));

    public static final StreamCodec<FriendlyByteBuf, TestSyncPayload> STREAM_CODEC = StreamCodec.of(
            (FriendlyByteBuf buf, TestSyncPayload value) -> buf.writeUtf(value.text()),
            (FriendlyByteBuf buf) -> new TestSyncPayload(buf.readUtf()));

    @Override
    public CustomPacketPayload.Type<? extends CustomPacketPayload> type() {
        return TYPE;
    }
}
