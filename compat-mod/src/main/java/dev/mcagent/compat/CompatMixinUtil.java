package dev.mcagent.compat;

import java.util.concurrent.atomic.AtomicBoolean;

import net.minecraft.network.Connection;
import net.minecraft.network.protocol.configuration.ServerConfigurationPacketListener;
import net.neoforged.neoforge.network.connection.ConnectionType;
import net.neoforged.neoforge.network.registration.ChannelAttributes;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** Shared, defensive helpers for the configuration-task mixins (kept outside the mixin package). */
public final class CompatMixinUtil {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");
    private static final AtomicBoolean VOXY_LZ4_FIX_LOGGED = new AtomicBoolean(false);

    private CompatMixinUtil() {}

    public static void logVoxyLz4FixOnce(int compressedBytesRead, int uncompressedBytes) {
        if (VOXY_LZ4_FIX_LOGGED.compareAndSet(false, true)) {
            LOG.info("[minecraftagentmux-compat] applied Voxy LZ4Compressor.decompress length fix (compressed={}B -> uncompressed={}B)", compressedBytesRead, uncompressedBytes);
        }
    }

    public static ConnectionType connectionType(ServerConfigurationPacketListener listener) {
        if (listener == null) return null;
        try {
            ConnectionType type = listener.getConnectionType();
            if (type != null) return type;
        } catch (Throwable ignored) {
            // fall through to ChannelAttributes
        }
        try {
            return ChannelAttributes.getConnectionType(listener.getConnection());
        } catch (Throwable ignored) {
            return null;
        }
    }

    /**
     * Returns {@code true} only for real network connections whose negotiated type is
     * {@link ConnectionType#OTHER}. Never matches {@code NEOFORGE} or in-memory connections.
     */
    public static boolean isOtherProtocolConnection(Connection connection) {
        if (connection == null) return false;
        try {
            if (connection.isMemoryConnection()) return false;
        } catch (Throwable ignored) {
            // best effort
        }
        try {
            ConnectionType type = ChannelAttributes.getConnectionType(connection);
            if (type != null) return type.isOther();
        } catch (Throwable ignored) {
            // fall through to packet listener
        }
        try {
            if (connection.getPacketListener() instanceof ServerConfigurationPacketListener listener) {
                ConnectionType type = listener.getConnectionType();
                if (type != null) return type.isOther();
            }
        } catch (Throwable ignored) {
            // best effort
        }
        return false;
    }
}
