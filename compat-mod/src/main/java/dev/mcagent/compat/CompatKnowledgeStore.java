package dev.mcagent.compat;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.minecraft.server.MinecraftServer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * File-backed, revision-ordered, tombstone-aware knowledge store hosted inside the
 * compat mod so multiple bots can incrementally push and pull shared knowledge
 * without overwriting each other or resurrecting deleted records.
 *
 * <p>Storage layout under {@code <serverDir>/<knowledgeSyncDir>/}:
 * <ul>
 *   <li>{@code meta.json} — stable {@code serverId}, {@code serverEpoch}, per-collection
 *       monotonic {@code syncSeq} counters, and tombstone compaction boundaries.</li>
 *   <li>{@code experiences.json} — cross-server portable experiences (vanilla/mod) and
 *       server-scoped experiences, with {@code syncSeq} per live item and tombstone.</li>
 *   <li>{@code presets.json} — custom automation presets (built-ins never enter here).</li>
 *   <li>{@code worlds/<worldHash>/world_entries.json} — strictly isolated to this server+world.</li>
 *   <li>{@code worlds/<worldHash>/atlas_hotspots.json} — protected zones / mines isolated to this
 *       server+world (high-volume {@code atlas_cells} are explicitly excluded).</li>
 * </ul>
 *
 * <p>All writes are synchronized and written atomically via temp file + move.</p>
 */
public final class CompatKnowledgeStore {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");
    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().create();

    public static final List<String> SYNC_COLLECTIONS = List.of(
            "experiences", "presets", "world_entries", "atlas_hotspots");
    public static final List<String> EXCLUDED_COLLECTIONS = List.of(
            "atlas_cells", "atlas_coverage", "episodes", "incidents", "rag_vectors");
    public static final Set<String> PORTABLE_COLLECTIONS = Set.of("experiences", "presets");
    public static final Set<String> WORLD_LOCAL_COLLECTIONS = Set.of("world_entries", "atlas_hotspots");
    private static final int MAX_EVIDENCE_ITEMS = 50;

    private static final class CollectionState {
        long nextSeq = 1L;
        long compactedBeforeSeq = 0L;
        long compactedBeforeAtMs = 0L;
        final Map<String, JsonObject> items = new LinkedHashMap<>();
        final Map<String, JsonObject> tombstones = new LinkedHashMap<>();
        boolean dirty = false;
    }

    public record ChangePage(
            String collection,
            String serverId,
            String worldId,
            String serverEpoch,
            long sinceSeq,
            long nextSeq,
            long latestSeq,
            long compactedBeforeSeq,
            String compactedBeforeAt,
            boolean hasMore,
            boolean tombstonesCompacted,
            List<JsonObject> items,
            List<JsonObject> tombstones) {}

    public record PushSummary(
            String collection,
            long latestSeq,
            long compactedBeforeSeq,
            String compactedBeforeAt,
            int accepted,
            int merged,
            int skipped,
            int tombstoneApplied,
            int tombstoneBlocked,
            int rejectedIncompatible,
            int rejectedWrongScope,
            int rejectedCompacted,
            int rejectedInvalid,
            List<JsonObject> results,
            List<JsonObject> conflicts) {}

    private Path rootDir;
    private Path metaFile;
    private String serverId = "";
    private String serverEpoch = "";
    private String worldId = "";
    private String worldPartition = "default";
    private String mcVersion = "1.21.1";
    private String modpackFingerprint = "";
    private Set<String> loadedModIds = Set.of();
    private boolean modListComplete = false;
    private final Map<String, CollectionState> collections = new LinkedHashMap<>();
    private final Object lock = new Object();
    private boolean initialized = false;

    public CompatKnowledgeStore() {
        for (String name : SYNC_COLLECTIONS) {
            collections.put(name, new CollectionState());
        }
    }

    public synchronized void start(MinecraftServer server) {
        synchronized (lock) {
            String dirName = CompatConfig.knowledgeSyncDir();
            Path serverDir = server != null ? server.getServerDirectory() : Path.of(".");
            this.rootDir = serverDir.resolve(dirName).toAbsolutePath().normalize();
            this.metaFile = this.rootDir.resolve("meta.json");
            this.serverEpoch = UUID.randomUUID().toString().replace("-", "").substring(0, 12);

            this.mcVersion = deriveMcVersion(server);
            this.worldId = deriveWorldId(server);
            this.worldPartition = sha256Hex(this.worldId).substring(0, 16);
            refreshModContext();

            try {
                Files.createDirectories(this.rootDir);
                Files.createDirectories(this.rootDir.resolve("worlds").resolve(this.worldPartition));
            } catch (IOException e) {
                LOG.warn("[minecraftagentmux-compat] failed to create knowledge sync dir {}: {}", rootDir, e.toString());
            }

            loadMeta();
            String configuredServerId = CompatConfig.knowledgeSyncServerId();
            if (configuredServerId != null && !configuredServerId.isBlank()) {
                this.serverId = configuredServerId.trim();
            } else if (this.serverId == null || this.serverId.isBlank()) {
                this.serverId = "srv-" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
            }

            for (String name : SYNC_COLLECTIONS) {
                CollectionState state = new CollectionState();
                collections.put(name, state);
                loadCollection(name, state);
                compactTombstonesLocked(name, state);
                if (state.dirty) {
                    saveCollectionLocked(name, state);
                }
            }
            saveMetaLocked();
            this.initialized = true;
            LOG.info("[minecraftagentmux-compat] knowledge sync store ready: serverId={} worldId={} mc={} fingerprint={} dir={}",
                    serverId, worldId, mcVersion, modpackFingerprint, rootDir);
        }
    }

    public synchronized void stop() {
        synchronized (lock) {
            if (!initialized) return;
            try {
                for (String name : SYNC_COLLECTIONS) {
                    CollectionState state = collections.get(name);
                    if (state != null && state.dirty) {
                        saveCollectionLocked(name, state);
                    }
                }
                saveMetaLocked();
            } catch (Throwable t) {
                LOG.warn("[minecraftagentmux-compat] failed to flush knowledge sync store: {}", t.toString());
            } finally {
                initialized = false;
            }
        }
    }

    public boolean isInitialized() {
        synchronized (lock) {
            return initialized;
        }
    }

    public void refreshModContext() {
        Set<String> ids = new TreeSet<>();
        boolean complete = false;
        CompatRegistryExporter.Snapshot snap = CompatRegistryExporter.current();
        if (snap != null) {
            Object rawLoaded = snap.summary().get("loadedMods");
            if (rawLoaded instanceof List<?> list) {
                for (Object entry : list) {
                    if (entry instanceof Map<?, ?> m) {
                        Object id = m.get("id");
                        Object ver = m.get("version");
                        if (id instanceof String s && !s.isBlank()) {
                            String idLower = s.trim().toLowerCase(Locale.ROOT);
                            String v = ver instanceof String vs ? vs.trim() : "";
                            ids.add(v.isEmpty() ? idLower : idLower + "@" + v);
                        }
                    }
                }
                complete = Boolean.TRUE.equals(snap.summary().get("modListComplete"));
            }
        }
        Set<String> plainIds = new TreeSet<>();
        for (String entry : ids) {
            int at = entry.indexOf('@');
            plainIds.add(at >= 0 ? entry.substring(0, at) : entry);
        }
        this.loadedModIds = Set.copyOf(plainIds);
        this.modListComplete = complete;
        this.modpackFingerprint = ids.isEmpty()
                ? (snap != null ? "reg-" + snap.hash() : "vanilla")
                : sha256Hex(String.join("|", ids)).substring(0, 16);
    }

    public Map<String, Object> capabilities() {
        synchronized (lock) {
            refreshModContext();
            Map<String, Object> watermarks = new LinkedHashMap<>();
            Map<String, Object> counts = new LinkedHashMap<>();
            for (String name : SYNC_COLLECTIONS) {
                CollectionState s = collections.get(name);
                long latest = s != null ? Math.max(0L, s.nextSeq - 1L) : 0L;
                watermarks.put(name, latest);
                Map<String, Object> c = new LinkedHashMap<>();
                c.put("items", s != null ? s.items.size() : 0);
                c.put("tombstones", s != null ? s.tombstones.size() : 0);
                c.put("latestSeq", latest);
                c.put("compactedBeforeSeq", s != null ? s.compactedBeforeSeq : 0L);
                c.put("compactedBeforeAt", s != null && s.compactedBeforeAtMs > 0
                        ? Instant.ofEpochMilli(s.compactedBeforeAtMs).toString() : null);
                counts.put(name, c);
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("serverId", serverId);
            m.put("serverEpoch", serverEpoch);
            m.put("worldId", worldId);
            m.put("mcVersion", mcVersion);
            m.put("modpackFingerprint", modpackFingerprint);
            m.put("loadedModsCount", loadedModIds.size());
            m.put("modListComplete", modListComplete);
            m.put("collections", SYNC_COLLECTIONS);
            m.put("portableCollections", List.copyOf(PORTABLE_COLLECTIONS));
            m.put("worldLocalCollections", List.copyOf(WORLD_LOCAL_COLLECTIONS));
            m.put("excludedCollections", EXCLUDED_COLLECTIONS);
            m.put("watermarks", watermarks);
            m.put("stats", counts);
            m.put("tombstoneRetentionDays", CompatConfig.knowledgeSyncTombstoneRetentionDays());
            m.put("maxBatchSize", CompatConfig.knowledgeSyncMaxBatchSize());
            m.put("maxEntriesPerCollection", CompatConfig.knowledgeSyncMaxEntriesPerCollection());
            String token = CompatConfig.knowledgeSyncToken();
            m.put("authRequired", token != null && !token.isBlank());
            return m;
        }
    }

    public Map<String, Object> statusInfo() {
        synchronized (lock) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("enabled", CompatConfig.knowledgeSyncEnabled());
            m.put("initialized", initialized);
            m.put("serverId", serverId);
            m.put("worldId", worldId);
            m.put("modpackFingerprint", modpackFingerprint);
            Map<String, Object> watermarks = new LinkedHashMap<>();
            for (String name : SYNC_COLLECTIONS) {
                CollectionState s = collections.get(name);
                watermarks.put(name, s != null ? Math.max(0L, s.nextSeq - 1L) : 0L);
            }
            m.put("watermarks", watermarks);
            return m;
        }
    }

    public ChangePage getChanges(String collection, long sinceSeq, int limit, String requestedWorldId) {
        synchronized (lock) {
            if (!initialized) {
                throw new IllegalStateException("knowledge_store_not_ready");
            }
            if (!SYNC_COLLECTIONS.contains(collection)) {
                throw new IllegalArgumentException("collection_not_syncable");
            }
            if (WORLD_LOCAL_COLLECTIONS.contains(collection)
                    && requestedWorldId != null && !requestedWorldId.isBlank()
                    && !requestedWorldId.equals(this.worldId)) {
                throw new IllegalArgumentException("world_id_mismatch");
            }
            CollectionState state = collections.get(collection);
            long latestSeq = Math.max(0L, state.nextSeq - 1L);
            boolean tombstonesCompacted = sinceSeq > 0 && sinceSeq < state.compactedBeforeSeq;

            List<JsonObject> candidates = new ArrayList<>();
            for (JsonObject item : state.items.values()) {
                long seq = readLong(item, "syncSeq", 0L);
                if (seq > sinceSeq) {
                    JsonObject copy = item.deepCopy();
                    copy.addProperty("_kind", "item");
                    candidates.add(copy);
                }
            }
            for (JsonObject tomb : state.tombstones.values()) {
                long seq = readLong(tomb, "syncSeq", 0L);
                if (seq > sinceSeq) {
                    JsonObject copy = tomb.deepCopy();
                    copy.addProperty("_kind", "tombstone");
                    candidates.add(copy);
                }
            }
            candidates.sort(Comparator.comparingLong(o -> readLong(o, "syncSeq", 0L)));

            int safeLimit = Math.max(1, Math.min(limit, CompatConfig.knowledgeSyncMaxBatchSize()));
            boolean hasMore = candidates.size() > safeLimit;
            int count = Math.min(candidates.size(), safeLimit);
            long nextSeq = sinceSeq;

            List<JsonObject> outItems = new ArrayList<>();
            List<JsonObject> outTombs = new ArrayList<>();
            for (int i = 0; i < count; i++) {
                JsonObject row = candidates.get(i);
                long seq = readLong(row, "syncSeq", 0L);
                if (seq > nextSeq) nextSeq = seq;
                String kind = readString(row, "_kind", "item");
                row.remove("_kind");
                if ("tombstone".equals(kind)) {
                    outTombs.add(row);
                } else {
                    outItems.add(row);
                }
            }
            if (!hasMore && latestSeq > nextSeq) {
                nextSeq = latestSeq;
            }
            String compactedBeforeAt = state.compactedBeforeAtMs > 0
                    ? Instant.ofEpochMilli(state.compactedBeforeAtMs).toString()
                    : null;
            return new ChangePage(
                    collection,
                    serverId,
                    worldId,
                    serverEpoch,
                    sinceSeq,
                    nextSeq,
                    latestSeq,
                    state.compactedBeforeSeq,
                    compactedBeforeAt,
                    hasMore,
                    tombstonesCompacted,
                    outItems,
                    outTombs);
        }
    }

    public PushSummary push(
            String collection,
            String clientId,
            String clientServerId,
            String clientWorldId,
            JsonArray itemsArray,
            JsonArray tombstonesArray) {
        synchronized (lock) {
            if (!initialized) {
                throw new IllegalStateException("knowledge_store_not_ready");
            }
            if (!SYNC_COLLECTIONS.contains(collection)) {
                throw new IllegalArgumentException("collection_not_syncable");
            }
            refreshModContext();
            boolean isWorldLocal = WORLD_LOCAL_COLLECTIONS.contains(collection);
            if (isWorldLocal && clientWorldId != null && !clientWorldId.isBlank()
                    && !clientWorldId.equals(this.worldId)) {
                throw new IllegalArgumentException("world_id_mismatch");
            }
            if (isWorldLocal && clientServerId != null && !clientServerId.isBlank()
                    && !clientServerId.equals(this.serverId)) {
                throw new IllegalArgumentException("server_id_mismatch");
            }

            CollectionState state = collections.get(collection);
            int maxEntries = CompatConfig.knowledgeSyncMaxEntriesPerCollection();
            int accepted = 0;
            int merged = 0;
            int skipped = 0;
            int tombApplied = 0;
            int tombBlocked = 0;
            int rejIncompat = 0;
            int rejScope = 0;
            int rejCompacted = 0;
            int rejInvalid = 0;
            List<JsonObject> results = new ArrayList<>();
            List<JsonObject> conflicts = new ArrayList<>();
            boolean changed = false;

            // 1) Apply tombstones FIRST so deletes in the same batch take priority over stale live items.
            if (tombstonesArray != null) {
                for (JsonElement el : tombstonesArray) {
                    if (el == null || !el.isJsonObject()) {
                        rejInvalid++;
                        continue;
                    }
                    JsonObject incomingTomb = normalizeTombstone(el.getAsJsonObject(), collection, clientId);
                    if (incomingTomb == null) {
                        rejInvalid++;
                        continue;
                    }
                    String key = readString(incomingTomb, "key", "");
                    if (isWorldLocal) {
                        String tServer = readString(incomingTomb, "sourceServer", "");
                        String tWorld = readString(incomingTomb, "sourceWorldId", "");
                        if ((!tServer.isEmpty() && !tServer.equals(this.serverId))
                                || (!tWorld.isEmpty() && !tWorld.equals(this.worldId))) {
                            rejScope++;
                            results.add(resultRow(key, "rejected_wrong_scope", 0L, null));
                            continue;
                        }
                        incomingTomb.addProperty("sourceServer", this.serverId);
                        incomingTomb.addProperty("sourceWorldId", this.worldId);
                    }

                    JsonObject existingTomb = state.tombstones.get(key);
                    JsonObject existingLive = state.items.get(key);

                    if (existingTomb != null && compareTombstones(incomingTomb, existingTomb) <= 0) {
                        skipped++;
                        results.add(resultRow(key, "tombstone_skipped", readLong(existingTomb, "syncSeq", 0L), null));
                        continue;
                    }
                    if (existingLive != null && !tombstoneWins(existingLive, incomingTomb)) {
                        // Existing live record is strictly newer than this tombstone (e.g. already rebuilt).
                        tombBlocked++;
                        conflicts.add(conflictRow(key, "live_newer_than_tombstone", existingLive));
                        results.add(resultRow(key, "tombstone_outdated", readLong(existingLive, "syncSeq", 0L), null));
                        continue;
                    }
                    long seq = state.nextSeq++;
                    incomingTomb.addProperty("syncSeq", seq);
                    state.tombstones.put(key, incomingTomb);
                    state.items.remove(key);
                    tombApplied++;
                    changed = true;
                    results.add(resultRow(key, "tombstone_applied", seq, null));
                }
            }

            // 2) Apply live items with strict scope/mod compatibility checks, tombstone checks, and deterministic merge.
            if (itemsArray != null) {
                for (JsonElement el : itemsArray) {
                    if (el == null || !el.isJsonObject()) {
                        rejInvalid++;
                        continue;
                    }
                    JsonObject incoming = normalizeItem(el.getAsJsonObject(), collection, clientId);
                    if (incoming == null) {
                        rejInvalid++;
                        continue;
                    }
                    String key = readString(incoming, "key", "");
                    String portability = readString(incoming, "portability", isWorldLocal ? "world" : "server");

                    // Scope isolation guard
                    if (isWorldLocal) {
                        String iServer = readString(incoming, "sourceServer", "");
                        String iWorld = readString(incoming, "sourceWorldId", "");
                        if ((!iServer.isEmpty() && !iServer.equals(this.serverId))
                                || (!iWorld.isEmpty() && !iWorld.equals(this.worldId))) {
                            rejScope++;
                            results.add(resultRow(key, "rejected_wrong_scope", 0L, null));
                            continue;
                        }
                        incoming.addProperty("portability", "world");
                        incoming.addProperty("sourceServer", this.serverId);
                        incoming.addProperty("sourceWorldId", this.worldId);
                    } else {
                        String iServer = readString(incoming, "sourceServer", "");
                        String iWorld = readString(incoming, "sourceWorldId", "");
                        if ("world".equals(portability)) {
                            if ((!iServer.isEmpty() && !iServer.equals(this.serverId))
                                    || (!iWorld.isEmpty() && !iWorld.equals(this.worldId))) {
                                rejScope++;
                                results.add(resultRow(key, "rejected_wrong_scope", 0L, null));
                                continue;
                            }
                        } else if ("server".equals(portability)) {
                            if (!iServer.isEmpty() && !iServer.equals(this.serverId)) {
                                rejScope++;
                                results.add(resultRow(key, "rejected_wrong_scope", 0L, null));
                                continue;
                            }
                        }
                        if (iServer.isEmpty()) {
                            incoming.addProperty("sourceServer", this.serverId);
                        }
                    }

                    // Mod compatibility guard: never store incompatible mod-dependent knowledge on this server.
                    if ("mod".equals(portability) && modListComplete) {
                        List<String> relatedMods = readStringList(incoming, "relatedMods");
                        List<String> missing = new ArrayList<>();
                        for (String modId : relatedMods) {
                            if (!"minecraft".equals(modId) && !loadedModIds.contains(modId)) {
                                missing.add(modId);
                            }
                        }
                        if (!missing.isEmpty()) {
                            rejIncompat++;
                            JsonObject r = resultRow(key, "rejected_incompatible_mod", 0L, null);
                            r.add("missingMods", toJsonArray(missing));
                            results.add(r);
                            continue;
                        }
                    }

                    // Tombstone anti-resurrection check
                    JsonObject tomb = state.tombstones.get(key);
                    if (tomb != null) {
                        if (tombstoneWins(incoming, tomb)) {
                            tombBlocked++;
                            conflicts.add(conflictRow(key, "blocked_by_tombstone", tomb));
                            results.add(resultRow(key, "blocked_by_tombstone", readLong(tomb, "syncSeq", 0L), null));
                            continue;
                        }
                        // Legitimate same-key rebuild (strictly higher revision, or same rev with strictly newer timestamp)
                        state.tombstones.remove(key);
                    }

                    // Post-compaction anti-resurrection boundary: reject ancient pre-compaction items
                    // that the server does not currently hold (unless explicitly recreated after compaction).
                    JsonObject existing = state.items.get(key);
                    if (existing == null && tomb == null && state.compactedBeforeAtMs > 0L) {
                        long updatedMs = parseIsoMs(readString(incoming, "updatedAt", ""));
                        long recreatedMs = parseIsoMs(readString(incoming, "recreatedAfter", ""));
                        if (updatedMs > 0L && updatedMs <= state.compactedBeforeAtMs
                                && recreatedMs <= state.compactedBeforeAtMs) {
                            rejCompacted++;
                            results.add(resultRow(key, "rejected_pre_compaction", 0L, null));
                            continue;
                        }
                    }

                    if (existing == null) {
                        // Enforce bounded store capacity (evict oldest by updatedAt if full)
                        if (state.items.size() >= maxEntries) {
                            evictOldestLiveLocked(state, maxEntries - 1);
                        }
                        long seq = state.nextSeq++;
                        incoming.addProperty("syncSeq", seq);
                        state.items.put(key, incoming);
                        accepted++;
                        changed = true;
                        results.add(resultRow(key, "accepted", seq, null));
                    } else {
                        JsonObject mergedDoc = mergeLiveRecord(collection, existing, incoming);
                        if (semanticEquals(existing, mergedDoc)) {
                            skipped++;
                            results.add(resultRow(key, "skipped", readLong(existing, "syncSeq", 0L), null));
                        } else {
                            long seq = state.nextSeq++;
                            mergedDoc.addProperty("syncSeq", seq);
                            state.items.put(key, mergedDoc);
                            merged++;
                            changed = true;
                            results.add(resultRow(key, "merged", seq, mergedDoc));
                        }
                    }
                }
            }

            if (changed) {
                compactTombstonesLocked(collection, state);
                saveCollectionLocked(collection, state);
                saveMetaLocked();
            }

            long latestSeq = Math.max(0L, state.nextSeq - 1L);
            String compactedBeforeAt = state.compactedBeforeAtMs > 0L
                    ? Instant.ofEpochMilli(state.compactedBeforeAtMs).toString()
                    : null;
            return new PushSummary(
                    collection,
                    latestSeq,
                    state.compactedBeforeSeq,
                    compactedBeforeAt,
                    accepted,
                    merged,
                    skipped,
                    tombApplied,
                    tombBlocked,
                    rejIncompat,
                    rejScope,
                    rejCompacted,
                    rejInvalid,
                    results,
                    conflicts);
        }
    }

    // ---------------------------------------------------------------------
    // Merge & Tombstone Rules (must stay aligned with TS knowledge-scope.ts)
    // ---------------------------------------------------------------------

    static boolean tombstoneWins(JsonObject live, JsonObject tomb) {
        long liveRev = readLong(live, "revision", 1L);
        long tombRev = readLong(tomb, "revision", 1L);
        if (tombRev > liveRev) return true;
        if (liveRev > tombRev) return false;
        long liveMs = parseIsoMs(readString(live, "updatedAt", ""));
        long tombMs = parseIsoMs(readString(tomb, "deletedAt", ""));
        // Delete-wins tie-break prevents resurrection on simultaneous edit+delete at identical revision.
        return tombMs >= liveMs;
    }

    static int compareTombstones(JsonObject a, JsonObject b) {
        long revCmp = Long.compare(readLong(a, "revision", 1L), readLong(b, "revision", 1L));
        if (revCmp != 0) return (int) Math.signum(revCmp);
        long timeCmp = Long.compare(
                parseIsoMs(readString(a, "deletedAt", "")),
                parseIsoMs(readString(b, "deletedAt", "")));
        if (timeCmp != 0) return (int) Math.signum(timeCmp);
        return readString(a, "deletedBy", "").compareTo(readString(b, "deletedBy", ""));
    }

    static int compareVersions(JsonObject a, JsonObject b) {
        long revCmp = Long.compare(readLong(a, "revision", 1L), readLong(b, "revision", 1L));
        if (revCmp != 0) return (int) Math.signum(revCmp);
        long timeCmp = Long.compare(
                parseIsoMs(readString(a, "updatedAt", "")),
                parseIsoMs(readString(b, "updatedAt", "")));
        if (timeCmp != 0) return (int) Math.signum(timeCmp);
        return readString(a, "updatedBy", "").compareTo(readString(b, "updatedBy", ""));
    }

    private static JsonObject mergeLiveRecord(String collection, JsonObject existing, JsonObject incoming) {
        int cmp = compareVersions(incoming, existing);
        JsonObject winner = cmp >= 0 ? incoming : existing;
        JsonObject loser = cmp >= 0 ? existing : incoming;
        JsonObject out = winner.deepCopy();

        // Always keep max revision, earliest createdAt/firstSeen, latest updatedAt/lastSeen
        long maxRev = Math.max(readLong(existing, "revision", 1L), readLong(incoming, "revision", 1L));
        out.addProperty("revision", maxRev);
        out.addProperty("updatedAt", maxIso(readString(existing, "updatedAt", ""), readString(incoming, "updatedAt", "")));

        if (existing.has("recreatedAfter") || incoming.has("recreatedAfter")) {
            String rec = maxIso(readString(existing, "recreatedAfter", ""), readString(incoming, "recreatedAfter", ""));
            if (!rec.isEmpty()) out.addProperty("recreatedAfter", rec);
        }

        // Union relatedMods deterministically
        List<String> mergedMods = unionStrings(readStringList(winner, "relatedMods"), readStringList(loser, "relatedMods"));
        out.add("relatedMods", toJsonArray(mergedMods));

        // If winner wasn't explicitly pinned as vanilla and mods were unioned in, promote portability to mod.
        String portability = readString(out, "portability", "server");
        boolean explicitPort = readBoolean(out, "explicitPortability", false);
        if (!explicitPort && "vanilla".equals(portability) && !mergedMods.isEmpty()) {
            out.addProperty("portability", "mod");
        }

        JsonObject winnerData = asObject(winner.get("data"));
        JsonObject loserData = asObject(loser.get("data"));
        if (winnerData != null && loserData != null) {
            JsonObject mergedData = winnerData.deepCopy();
            switch (collection) {
                case "experiences" -> {
                    if (isBlankString(mergedData, "summary") && !isBlankString(loserData, "summary")) {
                        mergedData.add("summary", loserData.get("summary").deepCopy());
                    }
                    if (isBlankString(mergedData, "task") && !isBlankString(loserData, "task")) {
                        mergedData.add("task", loserData.get("task").deepCopy());
                    }
                    mergedData.add("lessons", toJsonArray(unionStrings(readStringList(winnerData, "lessons"), readStringList(loserData, "lessons"))));
                    mergedData.add("tags", toJsonArray(unionStrings(readStringList(winnerData, "tags"), readStringList(loserData, "tags"))));
                    mergedData.add("tools", toJsonArray(unionStrings(readStringList(winnerData, "tools"), readStringList(loserData, "tools"))));
                    mergedData.add("relatedMods", toJsonArray(mergedMods));
                    mergedData.addProperty("portability", readString(out, "portability", "server"));
                    mergedData.addProperty("revision", maxRev);
                    mergedData.addProperty("attempts", Math.max(readLong(winnerData, "attempts", 1L), readLong(loserData, "attempts", 1L)));
                    mergedData.addProperty("reuseCount", Math.max(readLong(winnerData, "reuseCount", 0L), readLong(loserData, "reuseCount", 0L)));
                    String minCreated = minIso(readString(winnerData, "createdAt", ""), readString(loserData, "createdAt", ""));
                    if (!minCreated.isEmpty()) mergedData.addProperty("createdAt", minCreated);
                    mergedData.addProperty("updatedAt", readString(out, "updatedAt", ""));
                    mergedData.remove("embedding");
                    mergedData.remove("embeddingModel");
                }
                case "world_entries" -> {
                    String minCreated = minIso(readString(winnerData, "createdAt", ""), readString(loserData, "createdAt", ""));
                    if (!minCreated.isEmpty()) mergedData.addProperty("createdAt", minCreated);
                    mergedData.addProperty("updatedAt", readString(out, "updatedAt", ""));
                    mergedData.add("relatedMods", toJsonArray(mergedMods));
                    mergedData.addProperty("revision", maxRev);
                }
                case "atlas_hotspots" -> {
                    String minFirst = minIso(readString(winnerData, "firstSeen", ""), readString(loserData, "firstSeen", ""));
                    if (!minFirst.isEmpty()) mergedData.addProperty("firstSeen", minFirst);
                    String maxLast = maxIso(readString(winnerData, "lastSeen", ""), readString(loserData, "lastSeen", ""));
                    if (!maxLast.isEmpty()) mergedData.addProperty("lastSeen", maxLast);
                    mergedData.addProperty("updatedAt", readString(out, "updatedAt", ""));
                    JsonArray ev = unionJsonElements(asArray(winnerData.get("evidence")), asArray(loserData.get("evidence")), MAX_EVIDENCE_ITEMS);
                    mergedData.add("evidence", ev);
                }
                case "presets" -> {
                    mergedData.add("tags", toJsonArray(unionStrings(readStringList(winnerData, "tags"), readStringList(loserData, "tags"))));
                    long maxVer = Math.max(readLong(winnerData, "version", 1L), readLong(loserData, "version", 1L));
                    mergedData.addProperty("version", maxVer);
                    String minCreated = minIso(readString(winnerData, "createdAt", ""), readString(loserData, "createdAt", ""));
                    if (!minCreated.isEmpty()) mergedData.addProperty("createdAt", minCreated);
                    mergedData.addProperty("updatedAt", readString(out, "updatedAt", ""));
                }
                default -> {}
            }
            out.add("data", mergedData);
        }
        return out;
    }

    private static boolean semanticEquals(JsonObject a, JsonObject b) {
        JsonObject ca = a.deepCopy();
        JsonObject cb = b.deepCopy();
        ca.remove("syncSeq");
        cb.remove("syncSeq");
        return ca.equals(cb);
    }

    private JsonObject normalizeItem(JsonObject raw, String collection, String clientId) {
        String key = readString(raw, "key", "").trim();
        if (key.isEmpty() || key.length() > 300) return null;
        JsonObject data = asObject(raw.get("data"));
        if (data == null) return null;
        JsonObject out = new JsonObject();
        out.addProperty("collection", collection);
        out.addProperty("key", key);

        long rev = Math.max(1L, readLong(raw, "revision", 1L));
        out.addProperty("revision", rev);

        String updatedAt = readString(raw, "updatedAt", "");
        if (parseIsoMs(updatedAt) <= 0L) updatedAt = Instant.now().toString();
        out.addProperty("updatedAt", updatedAt);

        String updatedBy = readString(raw, "updatedBy", "");
        if (updatedBy.isEmpty() && clientId != null) updatedBy = clientId;
        if (!updatedBy.isEmpty()) out.addProperty("updatedBy", updatedBy.length() > 128 ? updatedBy.substring(0, 128) : updatedBy);

        String portability = readString(raw, "portability", "").toLowerCase(Locale.ROOT);
        if (!Set.of("vanilla", "mod", "server", "world").contains(portability)) {
            portability = WORLD_LOCAL_COLLECTIONS.contains(collection) ? "world" : "server";
        }
        out.addProperty("portability", portability);
        if (raw.has("explicitPortability")) {
            out.addProperty("explicitPortability", readBoolean(raw, "explicitPortability", false));
        }

        List<String> mods = normalizeModList(readStringList(raw, "relatedMods"));
        out.add("relatedMods", toJsonArray(mods));

        String sourceServer = readString(raw, "sourceServer", "");
        if (!sourceServer.isEmpty()) out.addProperty("sourceServer", sourceServer);
        String sourceWorldId = readString(raw, "sourceWorldId", "");
        if (!sourceWorldId.isEmpty()) out.addProperty("sourceWorldId", sourceWorldId);
        String mcVer = readString(raw, "mcVersion", "");
        if (!mcVer.isEmpty()) out.addProperty("mcVersion", mcVer);
        String fp = readString(raw, "modpackFingerprint", "");
        if (!fp.isEmpty()) out.addProperty("modpackFingerprint", fp);
        String recreatedAfter = readString(raw, "recreatedAfter", "");
        if (!recreatedAfter.isEmpty() && parseIsoMs(recreatedAfter) > 0L) out.addProperty("recreatedAfter", recreatedAfter);

        JsonObject cleanData = data.deepCopy();
        if ("experiences".equals(collection)) {
            cleanData.remove("embedding");
            cleanData.remove("embeddingModel");
        }
        out.add("data", cleanData);
        return out;
    }

    private JsonObject normalizeTombstone(JsonObject raw, String collection, String clientId) {
        String key = readString(raw, "key", "").trim();
        if (key.isEmpty() || key.length() > 300) return null;
        JsonObject out = new JsonObject();
        out.addProperty("collection", collection);
        out.addProperty("key", key);
        out.addProperty("revision", Math.max(1L, readLong(raw, "revision", 1L)));

        String deletedAt = readString(raw, "deletedAt", "");
        if (parseIsoMs(deletedAt) <= 0L) deletedAt = Instant.now().toString();
        out.addProperty("deletedAt", deletedAt);

        String deletedBy = readString(raw, "deletedBy", "");
        if (deletedBy.isEmpty() && clientId != null) deletedBy = clientId;
        if (!deletedBy.isEmpty()) out.addProperty("deletedBy", deletedBy.length() > 128 ? deletedBy.substring(0, 128) : deletedBy);

        String scopeKey = readString(raw, "scopeKey", "");
        if (!scopeKey.isEmpty()) out.addProperty("scopeKey", scopeKey);
        String sourceServer = readString(raw, "sourceServer", "");
        if (!sourceServer.isEmpty()) out.addProperty("sourceServer", sourceServer);
        String sourceWorldId = readString(raw, "sourceWorldId", "");
        if (!sourceWorldId.isEmpty()) out.addProperty("sourceWorldId", sourceWorldId);
        String portability = readString(raw, "portability", "");
        if (!portability.isEmpty()) out.addProperty("portability", portability);
        String reason = readString(raw, "reason", "");
        if (!reason.isEmpty()) out.addProperty("reason", reason.length() > 120 ? reason.substring(0, 120) : reason);
        return out;
    }

    // ---------------------------------------------------------------------
    // Compaction & Eviction
    // ---------------------------------------------------------------------

    private void compactTombstonesLocked(String name, CollectionState state) {
        int retentionDays = CompatConfig.knowledgeSyncTombstoneRetentionDays();
        long cutoffMs = System.currentTimeMillis() - (retentionDays * 86_400_000L);
        List<String> toRemove = new ArrayList<>();
        long maxRemovedSeq = state.compactedBeforeSeq;
        long maxRemovedAtMs = state.compactedBeforeAtMs;
        for (Map.Entry<String, JsonObject> entry : state.tombstones.entrySet()) {
            JsonObject tomb = entry.getValue();
            long deletedMs = parseIsoMs(readString(tomb, "deletedAt", ""));
            if (deletedMs > 0L && deletedMs < cutoffMs) {
                toRemove.add(entry.getKey());
                long seq = readLong(tomb, "syncSeq", 0L);
                if (seq > maxRemovedSeq) maxRemovedSeq = seq;
                if (deletedMs > maxRemovedAtMs) maxRemovedAtMs = deletedMs;
            }
        }
        if (!toRemove.isEmpty()) {
            for (String k : toRemove) state.tombstones.remove(k);
            state.compactedBeforeSeq = maxRemovedSeq;
            state.compactedBeforeAtMs = maxRemovedAtMs;
            state.dirty = true;
            LOG.info("[minecraftagentmux-compat] compacted {} expired tombstones in collection={} (compactedBeforeSeq={})",
                    toRemove.size(), name, state.compactedBeforeSeq);
        }
    }

    private void evictOldestLiveLocked(CollectionState state, int targetSize) {
        if (state.items.size() <= targetSize) return;
        List<Map.Entry<String, JsonObject>> entries = new ArrayList<>(state.items.entrySet());
        entries.sort(Comparator.comparingLong(e -> parseIsoMs(readString(e.getValue(), "updatedAt", ""))));
        int removeCount = entries.size() - Math.max(0, targetSize);
        for (int i = 0; i < removeCount; i++) {
            state.items.remove(entries.get(i).getKey());
        }
    }

    // ---------------------------------------------------------------------
    // Disk Persistence (atomic temp write + move)
    // ---------------------------------------------------------------------

    private Path collectionFile(String name) {
        if (WORLD_LOCAL_COLLECTIONS.contains(name)) {
            return rootDir.resolve("worlds").resolve(worldPartition).resolve(name + ".json");
        }
        return rootDir.resolve(name + ".json");
    }

    private void loadMeta() {
        if (metaFile == null || !Files.isRegularFile(metaFile)) return;
        try {
            String raw = Files.readString(metaFile, StandardCharsets.UTF_8);
            JsonObject obj = JsonParser.parseString(raw).getAsJsonObject();
            String savedServerId = readString(obj, "serverId", "");
            if (!savedServerId.isEmpty()) this.serverId = savedServerId;
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] could not read knowledge meta.json: {}", t.toString());
        }
    }

    private void saveMetaLocked() {
        if (metaFile == null) return;
        JsonObject meta = new JsonObject();
        meta.addProperty("schemaVersion", 1);
        meta.addProperty("serverId", serverId);
        meta.addProperty("serverEpoch", serverEpoch);
        meta.addProperty("worldId", worldId);
        meta.addProperty("worldPartition", worldPartition);
        meta.addProperty("mcVersion", mcVersion);
        meta.addProperty("modpackFingerprint", modpackFingerprint);
        meta.addProperty("updatedAt", Instant.now().toString());
        JsonObject seqObj = new JsonObject();
        JsonObject compSeqObj = new JsonObject();
        JsonObject compAtObj = new JsonObject();
        for (String name : SYNC_COLLECTIONS) {
            CollectionState s = collections.get(name);
            seqObj.addProperty(name, s != null ? s.nextSeq : 1L);
            compSeqObj.addProperty(name, s != null ? s.compactedBeforeSeq : 0L);
            compAtObj.addProperty(name, s != null && s.compactedBeforeAtMs > 0L
                    ? Instant.ofEpochMilli(s.compactedBeforeAtMs).toString() : "");
        }
        meta.add("nextSeq", seqObj);
        meta.add("compactedBeforeSeq", compSeqObj);
        meta.add("compactedBeforeAt", compAtObj);
        writeAtomic(metaFile, GSON.toJson(meta));
    }

    private void loadCollection(String name, CollectionState state) {
        Path file = collectionFile(name);
        if (!Files.isRegularFile(file)) return;
        try {
            String raw = Files.readString(file, StandardCharsets.UTF_8);
            JsonObject root = JsonParser.parseString(raw).getAsJsonObject();
            long maxSeq = Math.max(0L, readLong(root, "nextSeq", 1L) - 1L);
            state.compactedBeforeSeq = readLong(root, "compactedBeforeSeq", 0L);
            state.compactedBeforeAtMs = parseIsoMs(readString(root, "compactedBeforeAt", ""));
            JsonArray items = asArray(root.get("items"));
            if (items != null) {
                for (JsonElement el : items) {
                    if (el == null || !el.isJsonObject()) continue;
                    JsonObject obj = el.getAsJsonObject();
                    String key = readString(obj, "key", "");
                    if (key.isEmpty()) continue;
                    long seq = readLong(obj, "syncSeq", 0L);
                    if (seq > maxSeq) maxSeq = seq;
                    state.items.put(key, obj);
                }
            }
            JsonArray tombs = asArray(root.get("tombstones"));
            if (tombs != null) {
                for (JsonElement el : tombs) {
                    if (el == null || !el.isJsonObject()) continue;
                    JsonObject obj = el.getAsJsonObject();
                    String key = readString(obj, "key", "");
                    if (key.isEmpty()) continue;
                    long seq = readLong(obj, "syncSeq", 0L);
                    if (seq > maxSeq) maxSeq = seq;
                    state.tombstones.put(key, obj);
                }
            }
            state.nextSeq = Math.max(maxSeq + 1L, state.compactedBeforeSeq + 1L);
            state.dirty = false;
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] could not load knowledge collection {}: {}", name, t.toString());
        }
    }

    private void saveCollectionLocked(String name, CollectionState state) {
        Path file = collectionFile(name);
        JsonObject root = new JsonObject();
        root.addProperty("schemaVersion", 1);
        root.addProperty("collection", name);
        root.addProperty("serverId", serverId);
        if (WORLD_LOCAL_COLLECTIONS.contains(name)) {
            root.addProperty("worldId", worldId);
        }
        root.addProperty("nextSeq", state.nextSeq);
        root.addProperty("compactedBeforeSeq", state.compactedBeforeSeq);
        if (state.compactedBeforeAtMs > 0L) {
            root.addProperty("compactedBeforeAt", Instant.ofEpochMilli(state.compactedBeforeAtMs).toString());
        }
        root.addProperty("savedAt", Instant.now().toString());
        JsonArray items = new JsonArray();
        for (JsonObject obj : state.items.values()) items.add(obj);
        root.add("items", items);
        JsonArray tombs = new JsonArray();
        for (JsonObject obj : state.tombstones.values()) tombs.add(obj);
        root.add("tombstones", tombs);
        writeAtomic(file, GSON.toJson(root));
        state.dirty = false;
    }

    private static void writeAtomic(Path target, String content) {
        try {
            Files.createDirectories(target.getParent());
            Path tmp = target.resolveSibling(target.getFileName().toString() + ".tmp");
            Files.writeString(tmp, content, StandardCharsets.UTF_8);
            try {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException ignored) {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] atomic write failed for {}: {}", target, t.toString());
        }
    }

    // ---------------------------------------------------------------------
    // Identity & JSON helpers
    // ---------------------------------------------------------------------

    private static String deriveMcVersion(MinecraftServer server) {
        if (server != null) {
            try {
                String v = server.getServerVersion();
                if (v != null && !v.isBlank()) return v.trim();
            } catch (Throwable ignored) {
                // fallback
            }
        }
        return "1.21.1";
    }

    private static String deriveWorldId(MinecraftServer server) {
        if (server == null) return "default";
        String levelName = "world";
        try {
            String ln = server.getWorldData().getLevelName();
            if (ln != null && !ln.isBlank()) levelName = ln.trim();
        } catch (Throwable ignored) {
            // keep default
        }
        try {
            long seed = server.overworld().getSeed();
            String seedHash = sha256Hex(Long.toString(seed)).substring(0, 12);
            return levelName + ":" + seedHash;
        } catch (Throwable ignored) {
            return levelName;
        }
    }

    private static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(md.digest(input.getBytes(StandardCharsets.UTF_8)));
        } catch (Throwable t) {
            return Integer.toHexString(input.hashCode());
        }
    }

    private static JsonObject resultRow(String key, String status, long syncSeq, JsonObject mergedDoc) {
        JsonObject r = new JsonObject();
        r.addProperty("key", key);
        r.addProperty("status", status);
        if (syncSeq > 0L) r.addProperty("syncSeq", syncSeq);
        if (mergedDoc != null) r.add("merged", mergedDoc);
        return r;
    }

    private static JsonObject conflictRow(String key, String reason, JsonObject authoritative) {
        JsonObject c = new JsonObject();
        c.addProperty("key", key);
        c.addProperty("reason", reason);
        c.add("authoritative", authoritative.deepCopy());
        return c;
    }

    private static JsonObject asObject(JsonElement el) {
        return el != null && el.isJsonObject() ? el.getAsJsonObject() : null;
    }

    private static JsonArray asArray(JsonElement el) {
        return el != null && el.isJsonArray() ? el.getAsJsonArray() : null;
    }

    private static String readString(JsonObject obj, String key, String fallback) {
        if (obj == null || !obj.has(key)) return fallback;
        JsonElement el = obj.get(key);
        return el != null && el.isJsonPrimitive() ? el.getAsString() : fallback;
    }

    private static long readLong(JsonObject obj, String key, long fallback) {
        if (obj == null || !obj.has(key)) return fallback;
        JsonElement el = obj.get(key);
        if (el != null && el.isJsonPrimitive()) {
            try {
                return el.getAsLong();
            } catch (Throwable ignored) {
                return fallback;
            }
        }
        return fallback;
    }

    private static boolean readBoolean(JsonObject obj, String key, boolean fallback) {
        if (obj == null || !obj.has(key)) return fallback;
        JsonElement el = obj.get(key);
        if (el != null && el.isJsonPrimitive() && el.getAsJsonPrimitive().isBoolean()) {
            return el.getAsBoolean();
        }
        return fallback;
    }

    private static boolean isBlankString(JsonObject obj, String key) {
        String s = readString(obj, key, "");
        return s == null || s.isBlank();
    }

    private static List<String> readStringList(JsonObject obj, String key) {
        List<String> out = new ArrayList<>();
        if (obj == null || !obj.has(key)) return out;
        JsonArray arr = asArray(obj.get(key));
        if (arr == null) return out;
        for (JsonElement el : arr) {
            if (el != null && el.isJsonPrimitive()) {
                String s = el.getAsString().trim();
                if (!s.isEmpty()) out.add(s);
            }
        }
        return out;
    }

    private static List<String> normalizeModList(List<String> mods) {
        Set<String> seen = new TreeSet<>();
        for (String m : mods) {
            if (m == null) continue;
            String clean = m.trim().toLowerCase(Locale.ROOT);
            if (!clean.isEmpty() && !"minecraft".equals(clean)) {
                seen.add(clean);
            }
        }
        return new ArrayList<>(seen);
    }

    private static List<String> unionStrings(List<String> a, List<String> b) {
        Map<String, String> map = new LinkedHashMap<>();
        for (String s : a) {
            if (s == null) continue;
            String clean = s.trim();
            if (!clean.isEmpty()) map.putIfAbsent(clean.toLowerCase(Locale.ROOT), clean);
        }
        for (String s : b) {
            if (s == null) continue;
            String clean = s.trim();
            if (!clean.isEmpty()) map.putIfAbsent(clean.toLowerCase(Locale.ROOT), clean);
        }
        return new ArrayList<>(map.values());
    }

    private static JsonArray unionJsonElements(JsonArray a, JsonArray b, int maxItems) {
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        JsonArray out = new JsonArray();
        if (a != null) {
            for (JsonElement el : a) {
                if (el == null || el.isJsonNull()) continue;
                String sig = GSON.toJson(el);
                if (seen.add(sig) && out.size() < maxItems) out.add(el.deepCopy());
            }
        }
        if (b != null) {
            for (JsonElement el : b) {
                if (el == null || el.isJsonNull()) continue;
                String sig = GSON.toJson(el);
                if (seen.add(sig) && out.size() < maxItems) out.add(el.deepCopy());
            }
        }
        return out;
    }

    private static JsonArray toJsonArray(List<String> list) {
        JsonArray arr = new JsonArray();
        for (String s : list) arr.add(s);
        return arr;
    }

    private static long parseIsoMs(String iso) {
        if (iso == null || iso.isBlank()) return 0L;
        try {
            return Instant.parse(iso.trim()).toEpochMilli();
        } catch (Throwable ignored) {
            return 0L;
        }
    }

    private static String minIso(String a, String b) {
        long ma = parseIsoMs(a);
        long mb = parseIsoMs(b);
        if (ma <= 0L) return b != null ? b : "";
        if (mb <= 0L) return a != null ? a : "";
        return ma <= mb ? a : b;
    }

    private static String maxIso(String a, String b) {
        long ma = parseIsoMs(a);
        long mb = parseIsoMs(b);
        if (ma <= 0L) return b != null ? b : "";
        if (mb <= 0L) return a != null ? a : "";
        return ma >= mb ? a : b;
    }
}
