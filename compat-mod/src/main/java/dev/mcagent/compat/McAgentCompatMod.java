package dev.mcagent.compat;

import net.neoforged.bus.api.IEventBus;
import net.neoforged.fml.ModContainer;
import net.neoforged.fml.common.Mod;
import net.neoforged.fml.config.ModConfig;
import net.neoforged.fml.event.config.ModConfigEvent;

/**
 * MinecraftAgentMux-Compat — a self-developed, server-only NeoForge 1.21.1 compatibility mod.
 *
 * <p>Lets plain vanilla-protocol clients (Mineflayer / Azalea / protocol bots and even a
 * vanilla client) join a NeoForge 21.1.x dedicated server that would normally reject them
 * because of required mod network payloads. Only connections that did NOT perform the
 * NeoForge handshake (ConnectionType.OTHER) are affected; real NeoForge clients keep the
 * stock negotiation behaviour.</p>
 *
 * <p>On top of the admission layer it provides AI-friendly interfaces:
 * a Server List Ping marker, structured /mcagent commands returning JSON (the /mcagent
 * command prefix and [mcagent:json] chat prefix are kept for backward compatibility), a vanilla
 * 9x6 chest container menu for Mineflayer window clicks, and observability of every
 * skipped mod payload / required channel.</p>
 */
@Mod(McAgentCompatMod.MODID)
public class McAgentCompatMod {
    public static final String MODID = "minecraftagentmux_compat";
    public static final String VERSION = "0.4.16";
    public static final String DEFAULT_ADAPTER_ID = "minecraftagentmux-compat";
    public static final String DISPLAY_NAME = "MinecraftAgentMux-Compat";

    public McAgentCompatMod(IEventBus modEventBus, ModContainer modContainer) {
        modContainer.registerConfig(ModConfig.Type.COMMON, CompatConfig.SPEC);
        modEventBus.addListener((ModConfigEvent.Loading e) -> {
            if (e.getConfig().getSpec() == CompatConfig.SPEC) {
                CompatConfig.refreshOptionalNetworkChannels();
                CompatConfig.refreshVanillaStarterItems();
            }
        });
        modEventBus.addListener((ModConfigEvent.Reloading e) -> {
            if (e.getConfig().getSpec() == CompatConfig.SPEC) {
                CompatConfig.refreshOptionalNetworkChannels();
                CompatConfig.refreshVanillaStarterItems();
            }
        });
    }
}
