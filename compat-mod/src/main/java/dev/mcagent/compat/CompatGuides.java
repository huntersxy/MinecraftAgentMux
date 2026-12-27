package dev.mcagent.compat;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

import com.google.gson.JsonElement;
import com.google.gson.JsonParser;

/** Bounded plain-text guide excerpts. Never unpack files or evaluate book markup. */
final class CompatGuides {
    private static final Pattern PAGE = Pattern.compile(
            "(?:assets|data)/([a-z0-9_.-]+)/(?:[^/]*(?:guide|book)[^/]*/[a-z0-9_./-]+\\.mdx?"
            + "|patchouli_books/[^/]+/(?:zh_cn|en_us)/entries/[a-z0-9_./-]+\\.json)");
    private static final int MAX_PAGE = 65536;
    private final List<Map<String, String>> pages = new ArrayList<>();
    private final Set<String> seen = new HashSet<>();
    private int remaining = 1500000;
    private boolean truncated;

    List<Map<String, String>> pages() { return pages; }
    boolean truncated() { return truncated; }

    void read(ZipFile zip, ZipEntry entry, String name) {
        if (name.length() > 240 || name.contains("..")) return;
        var match = PAGE.matcher(name);
        if (!match.matches()) return;
        if (seen.size() >= 1200) { truncated = true; return; }
        if (!seen.add(name)) return;
        if (remaining <= 0 || pages.size() >= 600 || entry.getSize() > MAX_PAGE) {
            truncated = true;
            return;
        }
        try (InputStream in = zip.getInputStream(entry)) {
            byte[] bytes = in.readNBytes(MAX_PAGE + 1);
            if (bytes.length > MAX_PAGE) { truncated = true; return; }
            String text = new String(bytes, StandardCharsets.UTF_8);
            if (name.endsWith(".json")) {
                var root = JsonParser.parseString(text).getAsJsonObject();
                StringBuilder book = new StringBuilder();
                if (root.has("name")) book.append(root.get("name").getAsString()).append(' ');
                for (JsonElement page : root.getAsJsonArray("pages")) {
                    if (page.isJsonPrimitive()) book.append(page.getAsString());
                    else if (page.isJsonObject() && page.getAsJsonObject().has("text"))
                        book.append(page.getAsJsonObject().get("text").getAsString());
                    book.append(' ');
                }
                text = book.toString();
            }
            // GuideME embeds item names in markup such as <ItemLink id="..."/>.
            // Keep the registry identifier when discarding the renderer tags.
            text = text.replaceAll("(?s)<!--.*?-->", " ")
                    .replaceAll("<[^>]*?\\b(?:id|item|block)=[\"']([a-zA-Z0-9_.:/-]+)[\"'][^>]*>", " [$1] ")
                    .replaceAll("<[^>]+>", " ")
                    .replaceAll("\\s+", " ").trim();
            if (text.isEmpty()) return;
            int limit = Math.min(6000, remaining);
            if (text.length() > limit) { text = text.substring(0, limit); truncated = true; }
            remaining -= text.length();
            pages.add(Map.of("mod", match.group(1), "path", name, "text", text));
        } catch (IOException | RuntimeException ignored) {
            // A malformed optional page must not prevent the registry export.
        }
    }
}
