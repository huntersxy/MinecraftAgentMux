package dev.mcagent.compat;

import java.util.Map;

/** Only the coarse visual needle, never the underlying target or range. */
final class CompassBearing {
    private static final String[] HEADINGS = {
        "south", "south-southwest", "southwest", "west-southwest",
        "west", "west-northwest", "northwest", "north-northwest",
        "north", "north-northeast", "northeast", "east-northeast",
        "east", "east-southeast", "southeast", "south-southeast"
    };

    static Map<String,Object> read(double dx, double dz) {
        if (Math.hypot(dx, dz) <= 6) return Map.of("status", "spinning");
        int sector = Math.floorMod(Math.round(Math.toDegrees(Math.atan2(-dx, dz)) / 22.5), 16);
        return Map.of("status", "pointing", "direction", HEADINGS[sector],
            "yaw", (sector > 8 ? sector - 16 : sector) * 22.5);
    }
}
