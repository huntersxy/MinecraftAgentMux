package dev.mcagent.compat;

import java.util.Locale;

import io.netty.buffer.ByteBuf;
import io.netty.channel.ChannelHandlerContext;
import io.netty.handler.codec.MessageToByteEncoder;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.PacketListener;
import net.minecraft.network.ProtocolInfo;
import net.minecraft.network.ProtocolSwapHandler;
import net.minecraft.network.SkipPacketException;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.PacketType;
import net.minecraft.network.protocol.common.ClientboundCustomPayloadPacket;
import net.minecraft.network.protocol.game.ClientboundLevelParticlesPacket;
import net.minecraft.network.protocol.game.ClientboundUpdateRecipesPacket;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.util.profiling.jfr.JvmProfiler;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Clean outbound encoder installed in place of {@code PacketEncoder} strictly on
 * {@code ConnectionType.OTHER} (vanilla-protocol) PLAY connections.
 *
 * <p>Because this class does not inherit from {@code PacketEncoder}, third-party mods that
 * inject into {@code PacketEncoder.encode} to wrap, batch, dictionary-compress, or rewrite
 * packets without checking {@code ConnectionType.isOther()} (such as BandwidthOptimizer's
 * transparent transport wrapper) are bypassed cleanly for vanilla-protocol bots while real
 * NeoForge clients keep the stock {@code PacketEncoder} pipeline untouched.</p>
 */
public class VanillaCompatPacketEncoder<T extends PacketListener> extends MessageToByteEncoder<Packet<T>> {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");

    private final ProtocolInfo<T> protocolInfo;
    private final Connection connection;

    public VanillaCompatPacketEncoder(ProtocolInfo<T> protocolInfo, Connection connection) {
        this.protocolInfo = protocolInfo;
        this.connection = connection;
    }

    public ProtocolInfo<T> getProtocolInfo() {
        return this.protocolInfo;
    }

    @Override
    @SuppressWarnings("unchecked")
    protected void encode(ChannelHandlerContext ctx, Packet<T> packet, ByteBuf out) throws Exception {
        Packet<T> effective = packet;
        ConnectionProtocol protocol = this.protocolInfo.id();

        if (CompatConfig.enabled()) {
            // Belt-and-suspenders guard against mods that send custom payloads past
            // ServerCommonPacketListenerImpl.send() (e.g. direct Connection/Netty writes).
            if (CompatConfig.dropUnsupportedClientboundPayloads()
                    && effective instanceof ClientboundCustomPayloadPacket customPayloadPacket) {
                ResourceLocation id = null;
                try {
                    id = customPayloadPacket.payload().type().id();
                } catch (Throwable ignored) {
                    // fall through
                }
                if (id != null && VanillaCompatSanitizer.shouldDropUnnegotiatedCustomPayload(this.connection, protocol, id)) {
                    CompatState.recordOutboundSkipped(id, protocol.name().toLowerCase(Locale.ROOT),
                            "unnegotiated mod payload intercepted by isolated vanilla encoder");
                    ProtocolSwapHandler.handleOutboundTerminalPacket(ctx, packet);
                    return;
                }
            }

            if (effective instanceof ClientboundLevelParticlesPacket particlesPacket) {
                if (CompatConfig.dropParticlesForVanillaClients()) {
                    CompatState.recordDroppedCustomParticle(VanillaCompatSanitizer.particleIdOf(particlesPacket.getParticle()));
                    ProtocolSwapHandler.handleOutboundTerminalPacket(ctx, packet);
                    return;
                }
                if (CompatConfig.sanitizeVanillaPackets() && !VanillaCompatSanitizer.isVanillaParticle(particlesPacket.getParticle())) {
                    CompatState.recordDroppedCustomParticle(VanillaCompatSanitizer.particleIdOf(particlesPacket.getParticle()));
                    ProtocolSwapHandler.handleOutboundTerminalPacket(ctx, packet);
                    return;
                }
            }
            if (CompatConfig.sanitizeVanillaPackets()) {
                if (effective instanceof ClientboundUpdateRecipesPacket recipesPacket) {
                    effective = (Packet<T>) VanillaCompatSanitizer.sanitizeRecipesPacket(recipesPacket);
                }
            }
        }

        PacketType<? extends Packet<? super T>> packetType = effective.type();
        boolean sanitizeActive = CompatConfig.enabled() && CompatConfig.sanitizeVanillaPackets();
        if (sanitizeActive) VanillaCompatSanitizer.enter();
        try {
            this.protocolInfo.codec().encode(out, effective);
            int bytes = out.readableBytes();
            if (LOG.isDebugEnabled()) {
                LOG.debug(Connection.PACKET_SENT_MARKER, "COMPAT OUT: [{}:{}] {} -> {} bytes",
                        protocol.id(), packetType, effective.getClass().getName(), bytes);
            }
            JvmProfiler.INSTANCE.onPacketSent(protocol, packetType, ctx.channel().remoteAddress(), bytes);
        } catch (Throwable throwable) {
            LOG.error("[minecraftagentmux-compat] error sending vanilla-compat packet {}", packetType, throwable);
            if (effective.isSkippable()) {
                throw new SkipPacketException(throwable);
            }
            throw throwable;
        } finally {
            if (sanitizeActive) VanillaCompatSanitizer.exit();
            ProtocolSwapHandler.handleOutboundTerminalPacket(ctx, packet);
        }
    }
}
