package dev.mcagent.compat;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.WeakHashMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

import net.minecraft.network.Connection;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.neoforge.network.connection.ConnectionType;
import net.neoforged.neoforge.network.negotiation.NegotiableNetworkComponent;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Runtime state and observability for mc-agent Compat.
 *
 * Records:
 *  - required network components bypassed for vanilla-protocol connections,
 *  - clientbound mod payloads skipped (dropped) for vanilla-protocol connections,
 *  - serverbound mod payloads ignored for vanilla-protocol connections,
 *  - active vanilla-protocol (compat) player sessions and aggregate counters.
 *
 * Everything is thread-safe and bounded; logging is deduplicated per payload id so a mod
 * spamming a payload cannot flood the server log.
 */
public final class CompatState {
    private static final Logger LOG = LoggerFactory.getLogger("mcagent-compat");

    public static final class PayloadStat {
        public final String id;
        public final String direction; // outbound | inbound | required
        public final String phase;     // configuration | play | both
        public final String reason;
        public final String version;
        public final String flow;
        public final Boolean optional;
        public final String firstAt;
        public String lastAt;
        public long count;

        PayloadStat(String id, String direction, String phase, String reason, String version, String flow, Boolean optional) {
            this.id = id;
            this.direction = direction;
            this.phase = phase;
            this.reason = reason;
            this.version = version;
            this.flow = flow;
            this.optional = optional;
            this.firstAt = Instant.now().toString();
            this.lastAt = this.firstAt;
            this.count = 0;
        }

        synchronized void hit() {
            this.count++;
            this.lastAt = Instant.now().toString();
        }

        synchronized Map<String, Object> toMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", id);
            m.put("direction", direction);
            m.put("count", count);
            if (phase != null) m.put("phase", phase);
            if (version != null) m.put("version", version);
            if (flow != null) m.put("flow", flow);
            if (optional != null) m.put("optional", optional);
            m.put("firstAt", firstAt);
            m.put("lastAt", lastAt);
            if (reason != null) m.put("reason", reason);
            return m;
        }
    }

    public static final class SessionInfo {
        public final String name;
        public final String uuid;
        public final String address;
        public final String loginAt;
        public final String protocol;
        public final boolean compatMarked;
        public final String connectionId;

        SessionInfo(String name, String uuid, String address, String loginAt, String protocol, boolean compatMarked, String connectionId) {
            this.name = name;
            this.uuid = uuid;
            this.address = address;
            this.loginAt = loginAt;
            this.protocol = protocol;
            this.compatMarked = compatMarked;
            this.connectionId = connectionId;
        }

        Map<String, Object> toMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("name", name);
            m.put("uuid", uuid);
            m.put("address", address);
            m.put("loginAt", loginAt);
            m.put("protocol", protocol);
            m.put("compatBypass", compatMarked);
            m.put("connectionId", connectionId);
            return m;
        }
    }

    private static final Map<String, PayloadStat> OUTBOUND = new ConcurrentHashMap<>();
    private static final Map<String, PayloadStat> INBOUND = new ConcurrentHashMap<>();
    private static final Map<String, PayloadStat> REQUIRED = new ConcurrentHashMap<>();
    private static final Map<UUID, SessionInfo> SESSIONS = new ConcurrentHashMap<>();
    private static final Map<Connection, Boolean> COMPAT_CONNECTIONS = Collections.synchronizedMap(new WeakHashMap<>());

    private static final AtomicLong COMPAT_JOINS = new AtomicLong();
    private static final AtomicLong CONFIG_BYPASSES = new AtomicLong();
    private static final AtomicLong OUTBOUND_DROPPED = new AtomicLong();
    private static final AtomicLong INBOUND_IGNORED = new AtomicLong();
    private static final AtomicLong REQUIRED_BYPASSED = new AtomicLong();
    private static final AtomicLong COMMANDS_EXECUTED = new AtomicLong();
    private static final AtomicLong MENUS_OPENED = new AtomicLong();
    private static final AtomicLong MENU_CLICKS = new AtomicLong();
    private static final AtomicLong APPLES_GIVEN = new AtomicLong();
    private static volatile String serverStartedAt = null;
    private static volatile String adapterMarkerAnnounced = null;

    private CompatState() {}

    public static void setServerStartedAt(String iso) {
        serverStartedAt = iso;
    }

    public static String getServerStartedAt() {
        return serverStartedAt;
    }

    public static void setAdapterMarkerAnnounced(String marker) {
        adapterMarkerAnnounced = marker;
    }

    public static String getAdapterMarkerAnnounced() {
        return adapterMarkerAnnounced;
    }

    public static void markCompatConnection(Connection connection) {
        if (connection != null) COMPAT_CONNECTIONS.put(connection, Boolean.TRUE);
    }

    public static boolean isCompatConnection(Connection connection) {
        return connection != null && COMPAT_CONNECTIONS.containsKey(connection);
    }

    /** Called from NetworkRegistryMixin when vanilla-channel negotiation would have failed. */
    public static void recordNegotiationBypass(List<NegotiableNetworkComponent> serverComponents, List<NegotiableNetworkComponent> clientComponents, Map<ResourceLocation, String> failureReasons) {
        CONFIG_BYPASSES.incrementAndGet();
        for (NegotiableNetworkComponent sc : serverComponents) {
            boolean matched = clientComponents.stream().anyMatch(cc -> cc.id().equals(sc.id()) && cc.version().equals(sc.version()));
            String failure = failureReasons.get(sc.id());
            // Optional channels that simply are absent from the client are skipped by stock
            // negotiation too; only record channels that actually blocked the vanilla client
            // (required missing channels / version or flow mismatches).
            if (matched && failure == null) continue;
            if (failure == null && sc.optional()) continue;
            String reason = failure != null ? failure : "required payload channel is not advertised by a vanilla-protocol client";
            recordRequiredComponent(sc.id().toString(), sc.version(), sc.flow().map(Enum::name).orElse("BOTH"), sc.optional(), reason);
        }
    }

    public static void recordRequiredComponent(String id, String version, String flow, boolean optional, String reason) {
        PayloadStat stat = REQUIRED.computeIfAbsent(id, k -> new PayloadStat(id, "required", "configuration", reason, version, flow, optional));
        stat.hit();
        REQUIRED_BYPASSED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[mcagent-compat] vanilla-protocol connection: bypassing required network component {} (v{}, flow={}, optional={}) - reason: {}", id, version, flow, optional, reason);
        }
    }

    public static void recordOutboundSkipped(ResourceLocation id, String phase, String reason) {
        String key = id + "@" + phase;
        PayloadStat stat = OUTBOUND.computeIfAbsent(key, k -> new PayloadStat(id.toString(), "outbound", phase, reason, null, null, null));
        stat.hit();
        OUTBOUND_DROPPED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[mcagent-compat] dropped unsupported clientbound mod payload {} for vanilla-protocol connection (phase={}): {}", id, phase, reason);
        }
    }

    public static void recordInboundIgnored(ResourceLocation id, String phase, String reason) {
        String key = id + "@" + phase;
        PayloadStat stat = INBOUND.computeIfAbsent(key, k -> new PayloadStat(id.toString(), "inbound", phase, reason, null, null, null));
        stat.hit();
        INBOUND_IGNORED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[mcagent-compat] ignored unsupported serverbound mod payload {} from vanilla-protocol connection (phase={}): {}", id, phase, reason);
        }
    }

    public static void onLogin(ServerPlayer player) {
        ConnectionType type = null;
        try {
            type = player.connection.getConnectionType();
        } catch (Throwable ignored) {
            // fall through
        }
        if (type == null || !type.isOther()) return; // real NeoForge clients are not tracked as compat sessions
        Connection conn = player.connection.getConnection();
        boolean marked = isCompatConnection(conn);
        String address;
        try {
            address = String.valueOf(conn.getRemoteAddress());
        } catch (Throwable t) {
            address = "unknown";
        }
        String proto;
        try {
            proto = player.connection.protocol().name().toLowerCase();
        } catch (Throwable t) {
            proto = "play";
        }
        SessionInfo info = new SessionInfo(
                player.getGameProfile().getName(),
                player.getUUID().toString(),
                address,
                Instant.now().toString(),
                proto,
                marked,
                Integer.toHexString(System.identityHashCode(conn)));
        SESSIONS.put(player.getUUID(), info);
        COMPAT_JOINS.incrementAndGet();
        LOG.info("[mcagent-compat] vanilla-protocol player joined: {} uuid={} addr={} compatBypass={} skippedRequiredComponents={} droppedClientboundPayloads={}",
                info.name, info.uuid, info.address, marked, REQUIRED_BYPASSED.get(), OUTBOUND_DROPPED.get());
    }

    public static void onLogout(ServerPlayer player) {
        SessionInfo removed = SESSIONS.remove(player.getUUID());
        if (removed != null) {
            LOG.info("[mcagent-compat] vanilla-protocol player left: {} (compatBypass={})", removed.name, removed.compatMarked);
        }
    }

    public static void incrementCommands() {
        COMMANDS_EXECUTED.incrementAndGet();
    }

    public static void incrementMenusOpened() {
        MENUS_OPENED.incrementAndGet();
    }

    public static void incrementMenuClicks() {
        MENU_CLICKS.incrementAndGet();
    }

    public static void incrementApplesGiven() {
        APPLES_GIVEN.incrementAndGet();
    }

    public static long getOutboundDropped() {
        return OUTBOUND_DROPPED.get();
    }

    public static long getRequiredBypassed() {
        return REQUIRED_BYPASSED.get();
    }

    public static long getCompatJoins() {
        return COMPAT_JOINS.get();
    }

    public static void resetStats() {
        OUTBOUND.clear();
        INBOUND.clear();
        REQUIRED.clear();
        COMPAT_JOINS.set(0);
        CONFIG_BYPASSES.set(0);
        OUTBOUND_DROPPED.set(0);
        INBOUND_IGNORED.set(0);
        REQUIRED_BYPASSED.set(0);
        COMMANDS_EXECUTED.set(0);
        MENUS_OPENED.set(0);
        MENU_CLICKS.set(0);
        APPLES_GIVEN.set(0);
    }

    public static Map<String, Object> statsMap() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("compatJoins", COMPAT_JOINS.get());
        m.put("configNegotiationBypasses", CONFIG_BYPASSES.get());
        m.put("requiredComponentSkips", REQUIRED_BYPASSED.get());
        m.put("clientboundPayloadsDropped", OUTBOUND_DROPPED.get());
        m.put("serverboundPayloadsIgnored", INBOUND_IGNORED.get());
        m.put("commandsExecuted", COMMANDS_EXECUTED.get());
        m.put("menusOpened", MENUS_OPENED.get());
        m.put("menuClicks", MENU_CLICKS.get());
        m.put("applesGiven", APPLES_GIVEN.get());
        m.put("activeCompatSessions", SESSIONS.size());
        return m;
    }

    private static List<Map<String, Object>> listOf(Map<String, PayloadStat> map, int limit) {
        List<PayloadStat> values = new ArrayList<>(map.values());
        values.sort(Comparator.comparingLong((PayloadStat s) -> s.count).reversed().thenComparing(s -> s.id));
        List<Map<String, Object>> out = new ArrayList<>();
        for (PayloadStat s : values) {
            if (out.size() >= limit) break;
            out.add(s.toMap());
        }
        return out;
    }

    public static Map<String, Object> payloadsMap(int limit) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("adapter", CompatConfig.adapterId());
        m.put("totals", statsMap());
        m.put("requiredComponents", listOf(REQUIRED, limit));
        m.put("outbound", listOf(OUTBOUND, limit));
        m.put("inbound", listOf(INBOUND, limit));
        m.put("note", "requiredComponents are server mod network channels skipped for vanilla-protocol connections; outbound are clientbound mod payloads dropped before send; inbound are serverbound mod payloads ignored.");
        return m;
    }

    public static List<Map<String, Object>> sessionsList() {
        List<SessionInfo> values = new ArrayList<>(SESSIONS.values());
        values.sort(Comparator.comparing(s -> s.loginAt));
        List<Map<String, Object>> out = new ArrayList<>();
        for (SessionInfo s : values) out.add(s.toMap());
        return out;
    }

    /** Merged top-N list (required + outbound + inbound) used by the container menu. */
    public static List<Map<String, Object>> skippedSummary() {
        List<PayloadStat> all = new ArrayList<>();
        all.addAll(REQUIRED.values());
        all.addAll(OUTBOUND.values());
        all.addAll(INBOUND.values());
        all.sort(Comparator.comparingLong((PayloadStat s) -> s.count).reversed().thenComparing(s -> s.id));
        List<Map<String, Object>> out = new ArrayList<>();
        for (PayloadStat s : all) {
            if (out.size() >= 18) break;
            out.add(s.toMap());
        }
        return out;
    }

    public static Map<String, Object> statusMap(MinecraftServer server) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("mod", McAgentCompatMod.MODID);
        m.put("version", McAgentCompatMod.VERSION);
        m.put("adapter", CompatConfig.adapterId());
        m.put("marker", CompatConfig.marker());
        m.put("serverStartedAt", serverStartedAt);
        Map<String, Object> srv = new LinkedHashMap<>();
        if (server != null) {
            try {
                srv.put("onlinePlayers", server.getPlayerList().getPlayerCount());
                srv.put("maxPlayers", server.getPlayerList().getMaxPlayers());
                srv.put("motd", server.getMotd());
            } catch (Throwable ignored) {
                // best effort
            }
        }
        m.put("server", srv);
        m.put("config", configMap());
        m.put("stats", statsMap());
        m.put("sessions", sessionsList());
        m.put("topRequiredComponents", listOf(REQUIRED, 5));
        m.put("topClientboundDropped", listOf(OUTBOUND, 5));
        m.put("topServerboundIgnored", listOf(INBOUND, 5));
        return m;
    }

    public static Map<String, Object> configMap() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("enabled", CompatConfig.enabled());
        m.put("admitVanillaClients", CompatConfig.admitVanillaClients());
        m.put("dropUnsupportedClientboundPayloads", CompatConfig.dropUnsupportedClientboundPayloads());
        m.put("ignoreUnsupportedServerboundPayloads", CompatConfig.ignoreUnsupportedServerboundPayloads());
        m.put("announceAdapterMarker", CompatConfig.announceAdapterMarker());
        m.put("adapterId", CompatConfig.adapterId());
        m.put("logSkippedPayloads", CompatConfig.logSkippedPayloads());
        return m;
    }
}
