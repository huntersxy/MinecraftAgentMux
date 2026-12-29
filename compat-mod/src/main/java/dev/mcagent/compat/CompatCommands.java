package dev.mcagent.compat;

import java.util.Map;

import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.arguments.IntegerArgumentType;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;

/**
 * Structured /mcagent commands (the /mcagent prefix is kept for backward compatibility;
 * the mod is MinecraftAgentMux-Compat). Every response is a single-line JSON object prefixed with
 * {@link CompatJson#PREFIX}; the result is an ordinary system/chat message so any
 * Mineflayer/Azalea protocol bot can read it through its chat log.
 */
public final class CompatCommands {
    private CompatCommands() {}

    public static void register(CommandDispatcher<CommandSourceStack> dispatcher) {
        dispatcher.register(Commands.literal("mcagent")
                .executes(ctx -> run(ctx.getSource(), CompatJson.help()))
                .then(Commands.literal("help").executes(ctx -> run(ctx.getSource(), CompatJson.help())))
                .then(Commands.literal("version").executes(ctx -> run(ctx.getSource(), CompatJson.version())))
                .then(Commands.literal("status").executes(ctx -> run(ctx.getSource(), CompatJson.status(ctx.getSource().getServer()))))
                .then(Commands.literal("payloads").executes(ctx -> run(ctx.getSource(), CompatJson.payloads())))
                .then(Commands.literal("datamaps").executes(ctx -> run(ctx.getSource(), CompatJson.dataMaps())))
                .then(Commands.literal("registry").executes(ctx -> run(ctx.getSource(), CompatJson.registry())))
                .then(Commands.literal("sessions").executes(ctx -> run(ctx.getSource(), CompatJson.sessions())))
                .then(Commands.literal("players").executes(ctx -> run(ctx.getSource(), CompatJson.players(ctx.getSource().getServer()))))
                .then(Commands.literal("where").executes(ctx -> {
                    ServerPlayer player = ctx.getSource().getPlayer();
                    if (player == null) return run(ctx.getSource(), notPlayer());
                    return run(ctx.getSource(), CompatJson.where(player));
                }))
                .then(Commands.literal("nearby")
                        .executes(ctx -> nearby(ctx.getSource(), 3))
                        .then(Commands.argument("radius", IntegerArgumentType.integer(1, 8))
                                .executes(ctx -> nearby(ctx.getSource(), IntegerArgumentType.getInteger(ctx, "radius")))))
                .then(Commands.literal("menu").executes(ctx -> openMenu(ctx.getSource())))
                .then(Commands.literal("open").executes(ctx -> openMenu(ctx.getSource())))
                .then(Commands.literal("lua")
                        .requires(src -> src.hasPermission(2))
                        .then(Commands.literal("reload").executes(ctx -> runAdminLuaAsync(ctx.getSource(), "reload", null)))
                        .then(Commands.literal("list").executes(ctx -> runAdminLuaAsync(ctx.getSource(), "list", null)))
                        .then(Commands.literal("run")
                                .then(Commands.argument("name", com.mojang.brigadier.arguments.StringArgumentType.word())
                                        .executes(ctx -> runAdminLuaAsync(ctx.getSource(), "run", ctx.getArgument("name", String.class))))))
                .then(Commands.literal("reset")
                        .requires(src -> src.hasPermission(2))
                        .executes(ctx -> {
                            CompatState.resetStats();
                            return run(ctx.getSource(), jsonMap("ok", true, "action", "reset", "adapter", CompatConfig.adapterId()));
                        })));
    }

    private static Map<String, Object> jsonMap(Object... kv) {
        Map<String, Object> m = new java.util.LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put(String.valueOf(kv[i]), kv[i + 1]);
        return m;
    }

    private static Map<String, Object> notPlayer() {
        return jsonMap("ok", false, "error", "requires_player", "adapter", CompatConfig.adapterId());
    }

    private static int runAdminLuaAsync(CommandSourceStack source, String action, String name) {
        ServerLuaEngine engine = ServerLuaEngine.forConsole(source.getServer());
        var input = new com.google.gson.JsonObject();
        input.addProperty("action", action);
        if (name != null) input.addProperty("name", name);
        java.util.concurrent.CompletableFuture
                .supplyAsync(() -> engine.handle(input, true))
                .whenComplete((res, err) -> source.getServer().execute(() -> {
                    Map<String, Object> body = res != null ? res : Map.of("ok", false, "error", String.valueOf(err));
                    source.sendSuccess(() -> Component.literal(CompatJson.PREFIX + CompatJson.toJson(body)), false);
                }));
        return 1;
    }

    private static int run(CommandSourceStack source, Map<String, Object> payload) {
        CompatState.incrementCommands();
        String json = CompatJson.toJson(payload);
        source.sendSuccess(() -> Component.literal(CompatJson.PREFIX + json), false);
        return 1;
    }

    private static int nearby(CommandSourceStack source, int radius) {
        ServerPlayer player = source.getPlayer();
        if (player == null) return run(source, notPlayer());
        return run(source, CompatJson.nearby(player, radius));
    }

    private static int openMenu(CommandSourceStack source) {
        ServerPlayer player = source.getPlayer();
        if (player == null) {
            // still give the console a useful JSON response
            CompatState.incrementCommands();
            source.sendSuccess(() -> Component.literal(CompatJson.PREFIX + CompatJson.toJson(jsonMap("ok", false, "error", "requires_player", "adapter", CompatConfig.adapterId()))), false);
            return 0;
        }
        int windowId = AgentCompatMenu.open(player);
        CompatState.incrementCommands();
        Map<String, Object> payload = jsonMap(
                "ok", true,
                "action", "menu_opened",
                "windowId", windowId,
                "menuType", "minecraft:generic_9x6",
                "title", McAgentCompatMod.DISPLAY_NAME,
                "adapter", CompatConfig.adapterId());
        payload.put("layout", CompatJson.menuLayout());
        String json = CompatJson.toJson(payload);
        source.sendSuccess(() -> Component.literal(CompatJson.PREFIX + json), false);
        return 1;
    }
}
