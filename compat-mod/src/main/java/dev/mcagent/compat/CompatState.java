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
 * Runtime state and observability for MinecraftAgentMux-Compat.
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
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");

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

        /** Compact form used by chat JSON responses (stays small enough for 4096-char chat limits). */
        synchronized Map<String, Object> toCompactMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", id);
            m.put("direction", direction);
            m.put("count", count);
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

        Map<String, Object> toCompactMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("name", name);
            m.put("protocol", protocol);
            m.put("compatBypass", compatMarked);
            m.put("loginAt", loginAt);
            return m;
        }
    }

    /**
     * Stat for configuration checks bypassed for OTHER connections: mandatory registry data
     * maps, extended clientbound extensible enums, and custom feature flags.
     */
    public static final class FeatureStat {
        public final String kind; // data_map | extensible_enum | feature_flag
        public final String id;
        public final String detail; // registry id / network check / null
        public final Boolean mandatory;
        public final String firstAt;
        public String lastAt;
        public long count;

        FeatureStat(String kind, String id, String detail, Boolean mandatory) {
            this.kind = kind;
            this.id = id;
            this.detail = detail;
            this.mandatory = mandatory;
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
            m.put("kind", kind);
            m.put("id", id);
            if (detail != null) m.put("detail", detail);
            if ("data_map".equals(kind)) {
                m.put("registry", detail);
                m.put("mandatory", mandatory != null ? mandatory : Boolean.TRUE);
            }
            m.put("count", count);
            m.put("firstAt", firstAt);
            m.put("lastAt", lastAt);
            return m;
        }

        /** Compact form used by chat JSON responses. */
        synchronized Map<String, Object> toCompactMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("kind", kind);
            m.put("id", id);
            if ("data_map".equals(kind)) {
                m.put("registry", detail);
                m.put("mandatory", mandatory != null ? mandatory : Boolean.TRUE);
            } else if ("extensible_enum".equals(kind) && detail != null) {
                m.put("networkCheck", detail);
            }
            m.put("count", count);
            return m;
        }
    }

    private static final Map<String, PayloadStat> OUTBOUND = new ConcurrentHashMap<>();
    private static final Map<String, PayloadStat> INBOUND = new ConcurrentHashMap<>();
    private static final Map<String, PayloadStat> REQUIRED = new ConcurrentHashMap<>();
    private static final Map<String, FeatureStat> DATA_MAPS = new ConcurrentHashMap<>();
    private static final Map<String, FeatureStat> EXTENSIBLE_ENUMS = new ConcurrentHashMap<>();
    private static final Map<String, FeatureStat> FEATURE_FLAGS = new ConcurrentHashMap<>();
    private static final Map<String, FeatureStat> SANITIZED_WIRE = new ConcurrentHashMap<>();
    private static final Map<UUID, SessionInfo> SESSIONS = new ConcurrentHashMap<>();
    private static final Map<Connection, Boolean> COMPAT_CONNECTIONS = Collections.synchronizedMap(new WeakHashMap<>());

    private static final AtomicLong COMPAT_JOINS = new AtomicLong();
    private static final AtomicLong CONFIG_BYPASSES = new AtomicLong();
    private static final AtomicLong OUTBOUND_DROPPED = new AtomicLong();
    private static final AtomicLong INBOUND_IGNORED = new AtomicLong();
    private static final AtomicLong REQUIRED_BYPASSED = new AtomicLong();
    private static final AtomicLong OPTIONAL_CHANNELS_RELAXED = new AtomicLong();
    private static final AtomicLong OPTIONAL_OUTBOUND_DROPPED = new AtomicLong();
    private static final AtomicLong DATA_MAP_NEGOTIATIONS_BYPASSED = new AtomicLong();
    private static final AtomicLong DATA_MAPS_SKIPPED = new AtomicLong();
    private static final AtomicLong EXTENSIBLE_ENUM_CHECKS_BYPASSED = new AtomicLong();
    private static final AtomicLong EXTENSIBLE_ENUMS_SKIPPED = new AtomicLong();
    private static final AtomicLong FEATURE_FLAG_CHECKS_BYPASSED = new AtomicLong();
    private static final AtomicLong FEATURE_FLAGS_SKIPPED = new AtomicLong();
    private static final AtomicLong ISOLATED_VANILLA_CONNECTIONS = new AtomicLong();
    private static final AtomicLong SANITIZED_DATA_COMPONENTS = new AtomicLong();
    private static final AtomicLong SANITIZED_RARITIES = new AtomicLong();
    private static final AtomicLong SANITIZED_ENTITY_DATA = new AtomicLong();
    private static final AtomicLong DROPPED_CUSTOM_PARTICLES = new AtomicLong();
    private static final AtomicLong FILTERED_MODDED_RECIPES = new AtomicLong();
    private static final AtomicLong COMMANDS_EXECUTED = new AtomicLong();
    private static final AtomicLong MENUS_OPENED = new AtomicLong();
    private static final AtomicLong MENU_CLICKS = new AtomicLong();
    private static final AtomicLong APPLES_GIVEN = new AtomicLong();
    private static final AtomicLong STARTER_ITEMS_STRIPPED = new AtomicLong();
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
            LOG.info("[minecraftagentmux-compat] vanilla-protocol connection: bypassing required network component {} (v{}, flow={}, optional={}) - reason: {}", id, version, flow, optional, reason);
        }
    }

    public static void recordOutboundSkipped(ResourceLocation id, String phase, String reason) {
        String key = id + "@" + phase;
        PayloadStat stat = OUTBOUND.computeIfAbsent(key, k -> new PayloadStat(id.toString(), "outbound", phase, reason, null, null, null));
        stat.hit();
        OUTBOUND_DROPPED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[minecraftagentmux-compat] dropped unsupported clientbound mod payload {} for vanilla-protocol connection (phase={}): {}", id, phase, reason);
        }
    }

    public static void recordInboundIgnored(ResourceLocation id, String phase, String reason) {
        String key = id + "@" + phase;
        PayloadStat stat = INBOUND.computeIfAbsent(key, k -> new PayloadStat(id.toString(), "inbound", phase, reason, null, null, null));
        stat.hit();
        INBOUND_IGNORED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[minecraftagentmux-compat] ignored unsupported serverbound mod payload {} from vanilla-protocol connection (phase={}): {}", id, phase, reason);
        }
    }

    public static void recordOptionalChannelRelaxed(ResourceLocation id, String version, String flow) {
        String idStr = id.toString();
        PayloadStat stat = REQUIRED.computeIfAbsent("optional:" + idStr, k -> new PayloadStat(idStr, "optional_relaxed", "configuration", "treated as optional for NeoForge negotiation via optionalNetworkChannels", version, flow, true));
        stat.hit();
        OPTIONAL_CHANNELS_RELAXED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[minecraftagentmux-compat] treating network channel {} (v{}, flow={}) as optional for NeoForge client negotiation", idStr, version, flow);
        }
    }

    public static void recordOptionalOutboundDropped(ResourceLocation id, String phase) {
        String key = "optional:" + id + "@" + phase;
        PayloadStat stat = OUTBOUND.computeIfAbsent(key, k -> new PayloadStat(id.toString(), "optional_outbound", phase, "NeoForge client did not negotiate this optional network channel", null, null, true));
        stat.hit();
        OPTIONAL_OUTBOUND_DROPPED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[minecraftagentmux-compat] dropped unnegotiated optional clientbound payload {} for NeoForge client (phase={})", id, phase);
        }
    }

    /** Called once per OTHER connection whose mandatory-data-map rejection was skipped. */
    public static void recordDataMapNegotiationBypass() {
        DATA_MAP_NEGOTIATIONS_BYPASSED.incrementAndGet();
    }

    public static void recordDataMapSkipped(String id, String registry, boolean mandatory) {
        FeatureStat stat = DATA_MAPS.computeIfAbsent(id, k -> new FeatureStat("data_map", id, registry, mandatory));
        stat.hit();
        DATA_MAPS_SKIPPED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[minecraftagentmux-compat] vanilla-protocol connection: skipping mandatory registry data map {} (registry={}) - vanilla clients do not have this synced data map", id, registry);
        }
    }

    public static void recordExtensibleEnumCheckBypass() {
        EXTENSIBLE_ENUM_CHECKS_BYPASSED.incrementAndGet();
    }

    public static void recordExtensibleEnumSkipped(String className, String networkCheck) {
        FeatureStat stat = EXTENSIBLE_ENUMS.computeIfAbsent(className, k -> new FeatureStat("extensible_enum", className, networkCheck, null));
        stat.hit();
        EXTENSIBLE_ENUMS_SKIPPED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[minecraftagentmux-compat] vanilla-protocol connection: skipping extended clientbound enum check for {} (networkCheck={}) - vanilla clients have no extended enum entries", className, networkCheck);
        }
    }

    public static void recordFeatureFlagCheckBypass() {
        FEATURE_FLAG_CHECKS_BYPASSED.incrementAndGet();
    }

    public static void recordFeatureFlagSkipped(String id) {
        FeatureStat stat = FEATURE_FLAGS.computeIfAbsent(id, k -> new FeatureStat("feature_flag", id, "modded", null));
        stat.hit();
        FEATURE_FLAGS_SKIPPED.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[minecraftagentmux-compat] vanilla-protocol connection: skipping custom feature flag check for {} - vanilla clients do not know this flag", id);
        }
    }

    public static void recordIsolatedVanillaConnection() {
        ISOLATED_VANILLA_CONNECTIONS.incrementAndGet();
    }

    private static void recordSanitizedWire(String kind, String id, AtomicLong total, String logLabel) {
        String key = kind + ":" + id;
        FeatureStat stat = SANITIZED_WIRE.computeIfAbsent(key, k -> new FeatureStat(kind, id, null, null));
        stat.hit();
        total.incrementAndGet();
        if (stat.count == 1 && CompatConfig.logSkippedPayloads()) {
            LOG.info("[minecraftagentmux-compat] vanilla-protocol connection: sanitized {} {}", logLabel, id);
        }
    }

    public static void recordSanitizedDataComponent(String id) {
        recordSanitizedWire("data_component", id, SANITIZED_DATA_COMPONENTS, "non-vanilla data component");
    }

    public static void recordSanitizedRarity(String name) {
        recordSanitizedWire("rarity", name, SANITIZED_RARITIES, "extended rarity");
    }

    public static void recordSanitizedEntityData(String id) {
        recordSanitizedWire("entity_data", id, SANITIZED_ENTITY_DATA, "unsupported entity data");
    }

    public static void recordDroppedCustomParticle(String id) {
        recordSanitizedWire("particle", id, DROPPED_CUSTOM_PARTICLES, "non-vanilla particle");
    }

    public static void recordFilteredModdedRecipe(String reason) {
        recordSanitizedWire("recipe", reason, FILTERED_MODDED_RECIPES, "modded/custom recipe");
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
        LOG.info("[minecraftagentmux-compat] vanilla-protocol player joined: {} uuid={} addr={} compatBypass={} skippedRequiredComponents={} droppedClientboundPayloads={} skippedDataMaps={}",
                info.name, info.uuid, info.address, marked, REQUIRED_BYPASSED.get(), OUTBOUND_DROPPED.get(), DATA_MAPS_SKIPPED.get());
    }

    public static void onLogout(ServerPlayer player) {
        SessionInfo removed = SESSIONS.remove(player.getUUID());
        if (removed != null) {
            LOG.info("[minecraftagentmux-compat] vanilla-protocol player left: {} (compatBypass={})", removed.name, removed.compatMarked);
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

    public static void addStarterItemsStripped(int count) {
        if (count > 0) STARTER_ITEMS_STRIPPED.addAndGet(count);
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
        DATA_MAPS.clear();
        EXTENSIBLE_ENUMS.clear();
        FEATURE_FLAGS.clear();
        SANITIZED_WIRE.clear();
        COMPAT_JOINS.set(0);
        CONFIG_BYPASSES.set(0);
        OUTBOUND_DROPPED.set(0);
        INBOUND_IGNORED.set(0);
        REQUIRED_BYPASSED.set(0);
        OPTIONAL_CHANNELS_RELAXED.set(0);
        OPTIONAL_OUTBOUND_DROPPED.set(0);
        DATA_MAP_NEGOTIATIONS_BYPASSED.set(0);
        DATA_MAPS_SKIPPED.set(0);
        EXTENSIBLE_ENUM_CHECKS_BYPASSED.set(0);
        EXTENSIBLE_ENUMS_SKIPPED.set(0);
        FEATURE_FLAG_CHECKS_BYPASSED.set(0);
        FEATURE_FLAGS_SKIPPED.set(0);
        ISOLATED_VANILLA_CONNECTIONS.set(0);
        SANITIZED_DATA_COMPONENTS.set(0);
        SANITIZED_RARITIES.set(0);
        SANITIZED_ENTITY_DATA.set(0);
        DROPPED_CUSTOM_PARTICLES.set(0);
        FILTERED_MODDED_RECIPES.set(0);
        COMMANDS_EXECUTED.set(0);
        MENUS_OPENED.set(0);
        MENU_CLICKS.set(0);
        APPLES_GIVEN.set(0);
        STARTER_ITEMS_STRIPPED.set(0);
    }

    public static Map<String, Object> statsMap() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("compatJoins", COMPAT_JOINS.get());
        m.put("configNegotiationBypasses", CONFIG_BYPASSES.get());
        m.put("requiredComponentSkips", REQUIRED_BYPASSED.get());
        m.put("optionalChannelsRelaxed", OPTIONAL_CHANNELS_RELAXED.get());
        m.put("optionalClientboundPayloadsDropped", OPTIONAL_OUTBOUND_DROPPED.get());
        m.put("dataMapNegotiationsBypassed", DATA_MAP_NEGOTIATIONS_BYPASSED.get());
        m.put("mandatoryDataMapsSkipped", DATA_MAPS_SKIPPED.get());
        m.put("extensibleEnumChecksBypassed", EXTENSIBLE_ENUM_CHECKS_BYPASSED.get());
        m.put("extensibleEnumsSkipped", EXTENSIBLE_ENUMS_SKIPPED.get());
        m.put("customFeatureFlagChecksBypassed", FEATURE_FLAG_CHECKS_BYPASSED.get());
        m.put("customFeatureFlagsSkipped", FEATURE_FLAGS_SKIPPED.get());
        m.put("isolatedVanillaConnections", ISOLATED_VANILLA_CONNECTIONS.get());
        m.put("sanitizedDataComponents", SANITIZED_DATA_COMPONENTS.get());
        m.put("sanitizedRarities", SANITIZED_RARITIES.get());
        m.put("sanitizedEntityData", SANITIZED_ENTITY_DATA.get());
        m.put("droppedCustomParticles", DROPPED_CUSTOM_PARTICLES.get());
        m.put("filteredModdedRecipes", FILTERED_MODDED_RECIPES.get());
        m.put("clientboundPayloadsDropped", OUTBOUND_DROPPED.get());
        m.put("serverboundPayloadsIgnored", INBOUND_IGNORED.get());
        m.put("commandsExecuted", COMMANDS_EXECUTED.get());
        m.put("menusOpened", MENUS_OPENED.get());
        m.put("menuClicks", MENU_CLICKS.get());
        m.put("applesGiven", APPLES_GIVEN.get());
        m.put("starterItemsStripped", STARTER_ITEMS_STRIPPED.get());
        m.put("activeCompatSessions", SESSIONS.size());
        return m;
    }

    private static List<Map<String, Object>> listOf(Map<String, PayloadStat> map, int limit) {
        List<PayloadStat> values = new ArrayList<>(map.values());
        values.sort(Comparator.comparingLong((PayloadStat s) -> s.count).reversed().thenComparing(s -> s.id));
        List<Map<String, Object>> out = new ArrayList<>();
        for (PayloadStat s : values) {
            if (out.size() >= limit) break;
            out.add(s.toCompactMap());
        }
        return out;
    }

    private static List<Map<String, Object>> listFeatureOf(Map<String, FeatureStat> map, int limit) {
        List<FeatureStat> values = new ArrayList<>(map.values());
        values.sort(Comparator.comparingLong((FeatureStat s) -> s.count).reversed().thenComparing(s -> s.id));
        List<Map<String, Object>> out = new ArrayList<>();
        for (FeatureStat s : values) {
            if (out.size() >= limit) break;
            out.add(s.toCompactMap());
        }
        return out;
    }

    public static List<Map<String, Object>> skippedDataMaps(int limit) {
        return listFeatureOf(DATA_MAPS, limit);
    }

    public static List<Map<String, Object>> skippedExtensibleEnums(int limit) {
        return listFeatureOf(EXTENSIBLE_ENUMS, limit);
    }

    public static List<Map<String, Object>> skippedFeatureFlags(int limit) {
        return listFeatureOf(FEATURE_FLAGS, limit);
    }

    public static Map<String, Object> payloadsMap(int payloadLimit, int featureLimit) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("adapter", CompatConfig.adapterId());
        m.put("totals", statsMap());
        m.put("requiredComponents", listOf(REQUIRED, payloadLimit));
        m.put("outbound", listOf(OUTBOUND, payloadLimit));
        m.put("inbound", listOf(INBOUND, payloadLimit));
        m.put("dataMaps", listFeatureOf(DATA_MAPS, featureLimit));
        m.put("extensibleEnums", listFeatureOf(EXTENSIBLE_ENUMS, featureLimit));
        m.put("customFeatureFlags", listFeatureOf(FEATURE_FLAGS, featureLimit));
        m.put("sanitizedWire", listFeatureOf(SANITIZED_WIRE, featureLimit));
        m.put("note", "requiredComponents are server mod network channels skipped for vanilla-protocol connections; outbound are clientbound mod payloads dropped before send; inbound are serverbound mod payloads ignored; dataMaps are mandatory registry data maps skipped for vanilla-protocol connections; extensibleEnums/customFeatureFlags are configuration checks bypassed for vanilla-protocol connections; sanitizedWire lists non-vanilla data components, extended rarities, entity data serializers, particles, and recipe serializers sanitized on isolated vanilla PLAY encoders.");
        return m;
    }

    public static List<Map<String, Object>> sessionsList() {
        List<SessionInfo> values = new ArrayList<>(SESSIONS.values());
        values.sort(Comparator.comparing(s -> s.loginAt));
        List<Map<String, Object>> out = new ArrayList<>();
        for (SessionInfo s : values) out.add(s.toMap());
        return out;
    }

    public static List<Map<String, Object>> sessionsCompact(int limit) {
        List<SessionInfo> values = new ArrayList<>(SESSIONS.values());
        values.sort(Comparator.comparing(s -> s.loginAt));
        List<Map<String, Object>> out = new ArrayList<>();
        for (SessionInfo s : values) {
            if (out.size() >= limit) break;
            out.add(s.toCompactMap());
        }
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
            if (out.size() >= 12) break;
            out.add(s.toCompactMap());
        }
        List<FeatureStat> features = new ArrayList<>();
        features.addAll(DATA_MAPS.values());
        features.addAll(EXTENSIBLE_ENUMS.values());
        features.addAll(FEATURE_FLAGS.values());
        features.sort(Comparator.comparingLong((FeatureStat s) -> s.count).reversed().thenComparing(s -> s.id));
        for (FeatureStat s : features) {
            if (out.size() >= 18) break;
            out.add(s.toCompactMap());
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
        m.put("sessions", sessionsCompact(3));
        m.put("topRequiredComponents", listOf(REQUIRED, 2));
        m.put("topClientboundDropped", listOf(OUTBOUND, 2));
        m.put("topServerboundIgnored", listOf(INBOUND, 2));
        m.put("topDataMaps", listFeatureOf(DATA_MAPS, 6));
        m.put("topExtensibleEnums", listFeatureOf(EXTENSIBLE_ENUMS, 6));
        m.put("topCustomFeatureFlags", listFeatureOf(FEATURE_FLAGS, 3));
        m.put("topSanitizedWire", listFeatureOf(SANITIZED_WIRE, 8));
        return m;
    }

    public static Map<String, Object> configMap() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("enabled", CompatConfig.enabled());
        m.put("admitVanillaClients", CompatConfig.admitVanillaClients());
        m.put("dropUnsupportedClientboundPayloads", CompatConfig.dropUnsupportedClientboundPayloads());
        m.put("ignoreUnsupportedServerboundPayloads", CompatConfig.ignoreUnsupportedServerboundPayloads());
        m.put("ignoreMandatoryRegistryDataMaps", CompatConfig.ignoreMandatoryRegistryDataMaps());
        m.put("ignoreExtendedClientboundEnums", CompatConfig.ignoreExtendedClientboundEnums());
        m.put("ignoreCustomFeatureFlags", CompatConfig.ignoreCustomFeatureFlags());
        m.put("isolateVanillaPipeline", CompatConfig.isolateVanillaPipeline());
        m.put("sanitizeVanillaPackets", CompatConfig.sanitizeVanillaPackets());
        m.put("dropParticlesForVanillaClients", CompatConfig.dropParticlesForVanillaClients());
        m.put("vanillaClientViewDistance", CompatConfig.vanillaClientViewDistance());
        m.put("stripStarterItemsForVanillaClients", CompatConfig.stripStarterItemsForVanillaClients());
        m.put("announceAdapterMarker", CompatConfig.announceAdapterMarker());
        m.put("adapterId", CompatConfig.adapterId());
        m.put("logSkippedPayloads", CompatConfig.logSkippedPayloads());
        m.put("optionalNetworkChannels", CompatConfig.optionalNetworkChannels());
        return m;
    }
}
