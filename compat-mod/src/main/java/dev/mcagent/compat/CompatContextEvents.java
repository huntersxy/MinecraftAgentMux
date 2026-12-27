package dev.mcagent.compat;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import net.minecraft.server.level.ServerPlayer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Thread-safe, bounded in-memory ring buffer of server-side player/world context events.
 *
 * <p>Events are recorded on the Minecraft server thread by {@link CompatEvents} and queried
 * from HTTP bridge threads. Sequence numbers start at 1 and increase monotonically for the
 * lifetime of one server run; the {@code epoch} changes on every server start / reset so
 * clients can detect restart and reset their cursor.</p>
 *
 * <p>The buffer only stores normalized, non-sensitive fields (player UUID/name, position,
 * dimension, block/item registry ids and small payloads). Player IP/address data is never
 * recorded. Capacity is fixed at server start from {@code contextEventBufferSize}.</p>
 */
public final class CompatContextEvents {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");

    /** Stable order used by capabilities/README; all of these may be emitted by CompatEvents. */
    public static final List<String> EVENT_TYPES = List.of(
            "player_joined",
            "player_left",
            "block_placed",
            "block_broken",
            "item_used",
            "container_opened",
            "crafted",
            "death",
            "dimension_changed");

    public static final int DEFAULT_CAPACITY = 2048;

    private static final Object LOCK = new Object();
    private static final ArrayDeque<Stored> BUFFER = new ArrayDeque<>();
    private static String epoch = UUID.randomUUID().toString();
    private static long nextSeq = 1L;
    private static int capacity = DEFAULT_CAPACITY;

    private CompatContextEvents() {}

    private record Stored(long seq, Map<String, Object> data) {}

    /** Result of an atomic buffer query; includes the epoch so callers never mix epochs. */
    public record QueryResult(
            String epoch,
            List<Map<String, Object>> events,
            long nextSeq,
            long latestSeq,
            long earliestSeq,
            boolean hasMore,
            boolean truncated) {}

    /** Clear the buffer and start a fresh epoch / sequence space. Called on server start (and stop). */
    public static void reset() {
        int configured;
        try {
            configured = CompatConfig.contextEventBufferSize();
        } catch (Throwable ignored) {
            configured = DEFAULT_CAPACITY;
        }
        synchronized (LOCK) {
            BUFFER.clear();
            nextSeq = 1L;
            epoch = UUID.randomUUID().toString();
            capacity = Math.max(64, Math.min(65536, configured));
        }
    }

    public static String epoch() {
        synchronized (LOCK) {
            return epoch;
        }
    }

    public static int capacity() {
        synchronized (LOCK) {
            return capacity;
        }
    }

    public static int size() {
        synchronized (LOCK) {
            return BUFFER.size();
        }
    }

    public static long latestSeq() {
        synchronized (LOCK) {
            return nextSeq - 1L;
        }
    }

    public static long earliestSeq() {
        synchronized (LOCK) {
            return BUFFER.isEmpty() ? nextSeq : BUFFER.peekFirst().seq();
        }
    }

    /**
     * Record one normalized context event. Safe to call from any thread; failures are swallowed
     * (and logged without player-identifying details) so context collection can never disturb
     * gameplay.
     */
    public static void record(String type, ServerPlayer player, Map<String, Object> block, Map<String, Object> item, Map<String, Object> payload) {
        try {
            if (type == null || player == null) return;
            if (!CompatConfig.contextEnabled() || !CompatConfig.registryHttpEnabled()) return;
            if (!CompatContextService.isActive()) return;
            if (!CompatContextService.isPlayerAllowed(player.getUUID(), player.getGameProfile().getName())) return;

            long at = System.currentTimeMillis();
            Map<String, Object> event = new LinkedHashMap<>();
            event.put("at", at);
            event.put("type", type);
            event.put("player", CompatContextService.playerIdentity(player));
            event.put("position", CompatContextService.positionMap(player.getX(), player.getY(), player.getZ()));
            event.put("dimension", CompatContextService.dimensionOf(player));
            if (block != null) event.put("block", block);
            if (item != null) event.put("item", item);
            if (payload != null) event.put("payload", payload);

            synchronized (LOCK) {
                long seq = nextSeq++;
                Map<String, Object> ordered = new LinkedHashMap<>();
                ordered.put("seq", seq);
                ordered.putAll(event);
                BUFFER.addLast(new Stored(seq, ordered));
                while (BUFFER.size() > capacity) BUFFER.removeFirst();
            }
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] failed to record context event {}: {}", type, t.toString());
        }
    }

    /**
     * Query events for the inclusive cursor contract: returns up to {@code limit} events with
     * {@code seq >= since} in ascending order. {@code nextSeq} is the next unread sequence
     * (last returned seq + 1, or {@code since} when empty).
     */
    public static QueryResult query(long since, int limit) {
        synchronized (LOCK) {
            long latest = nextSeq - 1L;
            long earliest = BUFFER.isEmpty() ? nextSeq : BUFFER.peekFirst().seq();
            List<Map<String, Object>> out = new ArrayList<>();
            boolean hasMore = false;
            for (Stored stored : BUFFER) {
                if (stored.seq() < since) continue;
                if (out.size() >= limit) {
                    hasMore = true;
                    break;
                }
                out.add(stored.data());
            }
            long nextOut;
            if (out.isEmpty()) {
                nextOut = since;
            } else {
                Object lastSeq = out.get(out.size() - 1).get("seq");
                nextOut = ((Number) lastSeq).longValue() + 1L;
            }
            // Sequence 0 never exists; a client starting at since=0 is not missing real events
            // when earliest is 1, so normalize to 1 before checking for a gap.
            long requestedFirst = Math.max(1L, since);
            boolean truncated = !BUFFER.isEmpty() && requestedFirst < earliest;
            return new QueryResult(epoch, out, nextOut, latest, earliest, hasMore, truncated);
        }
    }
}
