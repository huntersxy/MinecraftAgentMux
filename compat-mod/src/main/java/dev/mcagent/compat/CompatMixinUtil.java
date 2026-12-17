package dev.mcagent.compat;

import net.minecraft.network.protocol.configuration.ServerConfigurationPacketListener;
import net.neoforged.neoforge.network.connection.ConnectionType;
import net.neoforged.neoforge.network.registration.ChannelAttributes;

/** Shared, defensive helpers for the configuration-task mixins (kept outside the mixin package). */
public final class CompatMixinUtil {
    private CompatMixinUtil() {}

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
}
