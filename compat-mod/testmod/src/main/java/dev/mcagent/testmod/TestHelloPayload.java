package dev.mcagent.testmod;

import net.minecraft.network.codec.StreamCodec;
import net.minecraft.network.protocol.common.custom.CustomPacketPayload;
import net.minecraft.resources.ResourceLocation;

/** Required serverbound payload with an empty body; used to test safe inbound ignore. */
public record TestHelloPayload() implements CustomPacketPayload {
    public static final TestHelloPayload INSTANCE = new TestHelloPayload();
    public static final CustomPacketPayload.Type<TestHelloPayload> TYPE =
            new CustomPacketPayload.Type<>(ResourceLocation.fromNamespaceAndPath("mcagent_test", "hello"));
    public static final StreamCodec<net.minecraft.network.FriendlyByteBuf, TestHelloPayload> STREAM_CODEC = StreamCodec.unit(INSTANCE);

    @Override
    public CustomPacketPayload.Type<? extends CustomPacketPayload> type() {
        return TYPE;
    }
}
