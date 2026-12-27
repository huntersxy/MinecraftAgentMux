package dev.mcagent.compat;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;

import net.minecraft.core.Registry;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.flag.FeatureFlag;
import net.minecraft.world.flag.FeatureFlags;
import net.neoforged.neoforge.registries.RegistryManager;
import net.neoforged.neoforge.registries.datamaps.DataMapType;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Read-only inspection helpers for the NeoForge configuration checks that can reject
 * vanilla-protocol (ConnectionType.OTHER) clients:
 * <ul>
 *   <li>mandatory registry data maps ({@link RegistryManager#getDataMaps()}),</li>
 *   <li>extensible enums with extended clientbound entries,</li>
 *   <li>custom (modded) feature flags.</li>
 * </ul>
 *
 * Only public NeoForge/Minecraft APIs are used, except for reading the (cached)
 * extensible-enum table which NeoForge keeps in a private helper method; that lookup is
 * reflective and degrades gracefully (returns an empty list and logs once) if unavailable.
 */
public final class CompatInspect {
    private static final Logger LOG = LoggerFactory.getLogger("minecraftagentmux-compat");

    public record DataMapInfo(String id, String registry, boolean mandatory, boolean synced) {}

    public record EnumInfo(String className, String networkCheck) {}

    private static volatile List<EnumInfo> cachedExtendedClientboundEnums = null;
    private static volatile boolean enumLookupWarned = false;

    private CompatInspect() {}

    /** All registered registry data map types (mandatory and optional, synced and local). */
    public static List<DataMapInfo> dataMaps() {
        List<DataMapInfo> out = new ArrayList<>();
        try {
            Map<ResourceKey<Registry<?>>, Map<ResourceLocation, DataMapType<?, ?>>> maps = RegistryManager.getDataMaps();
            if (maps != null) {
                for (Map.Entry<ResourceKey<Registry<?>>, Map<ResourceLocation, DataMapType<?, ?>>> regEntry : maps.entrySet()) {
                    String registry = regEntry.getKey() != null && regEntry.getKey().location() != null
                            ? regEntry.getKey().location().toString()
                            : "unknown";
                    Map<ResourceLocation, DataMapType<?, ?>> values = regEntry.getValue();
                    if (values == null) continue;
                    for (Map.Entry<ResourceLocation, DataMapType<?, ?>> entry : values.entrySet()) {
                        DataMapType<?, ?> type = entry.getValue();
                        if (type == null) continue;
                        ResourceLocation id = entry.getKey() != null ? entry.getKey() : type.id();
                        if (id == null) continue;
                        out.add(new DataMapInfo(id.toString(), registry, type.mandatorySync(), type.networkCodec() != null));
                    }
                }
            }
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] failed to inspect registry data maps: {}", t.toString());
        }
        out.sort(Comparator.comparing(DataMapInfo::id).thenComparing(DataMapInfo::registry));
        return out;
    }

    /** Registered data maps that are marked mandatorySync (these are what reject vanilla clients). */
    public static List<DataMapInfo> mandatoryDataMaps() {
        List<DataMapInfo> out = new ArrayList<>();
        for (DataMapInfo info : dataMaps()) {
            if (info.mandatory()) out.add(info);
        }
        return out;
    }

    /**
     * Extensible enums that are extended on the server and used in clientbound networking.
     * These are the entries that make NeoForge's CheckExtensibleEnums task reject OTHER connections.
     */
    public static List<EnumInfo> extendedClientboundEnums() {
        List<EnumInfo> cached = cachedExtendedClientboundEnums;
        if (cached != null) return cached;
        List<EnumInfo> out = new ArrayList<>();
        try {
            Class<?> cls = Class.forName("net.neoforged.neoforge.network.configuration.CheckExtensibleEnums");
            Method getEntries = cls.getDeclaredMethod("getEnumEntries");
            getEntries.setAccessible(true);
            Object raw = getEntries.invoke(null);
            if (raw instanceof Map<?, ?> entries) {
                for (Object value : entries.values()) {
                    if (value == null) continue;
                    Class<?> entryCls = value.getClass();
                    boolean clientbound = Boolean.TRUE.equals(entryCls.getMethod("isClientbound").invoke(value));
                    boolean extended = Boolean.TRUE.equals(entryCls.getMethod("isExtended").invoke(value));
                    if (!clientbound || !extended) continue;
                    Object className = entryCls.getMethod("className").invoke(value);
                    Object netCheck = entryCls.getMethod("networkCheck").invoke(value);
                    out.add(new EnumInfo(String.valueOf(className), String.valueOf(netCheck)));
                }
            }
            out.sort(Comparator.comparing(EnumInfo::className));
            cachedExtendedClientboundEnums = out;
            return out;
        } catch (Throwable t) {
            if (!enumLookupWarned) {
                enumLookupWarned = true;
                LOG.warn("[minecraftagentmux-compat] could not inspect extensible enum table (will still skip the OTHER check): {}", t.toString());
            }
            return List.of();
        }
    }

    /** Custom (modded) feature flags registered on the server (what makes CheckFeatureFlags reject OTHER). */
    public static List<ResourceLocation> moddedFeatureFlags() {
        List<ResourceLocation> out = new ArrayList<>();
        try {
            Map<ResourceLocation, FeatureFlag> flags = FeatureFlags.REGISTRY.getAllFlags();
            if (flags != null) {
                for (Map.Entry<ResourceLocation, FeatureFlag> e : flags.entrySet()) {
                    if (e.getValue() != null && e.getValue().isModded()) out.add(e.getKey());
                }
            }
        } catch (Throwable t) {
            LOG.warn("[minecraftagentmux-compat] failed to inspect custom feature flags: {}", t.toString());
        }
        out.sort(Comparator.comparing(ResourceLocation::toString));
        return out;
    }

}
