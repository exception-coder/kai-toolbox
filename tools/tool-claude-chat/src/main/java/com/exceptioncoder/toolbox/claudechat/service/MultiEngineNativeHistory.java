package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ChatMessageView;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.sqlite.SQLiteConfig;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Read-only native transcript readers for Hermes, ZCode, and Pi segments in multi-engine sessions.
 * Reads only the pinned native session record without copying transcripts into Forge's database.
 */
final class MultiEngineNativeHistory {
    private final ObjectMapper mapper;
    private final Path hermesStateDb;
    private final Path zcodeDb;
    private final Path piSessionsRoot;

    MultiEngineNativeHistory(ObjectMapper mapper) {
        this(mapper, defaultHermesStateDb(), defaultZcodeDb(), defaultPiSessionsRoot());
    }

    MultiEngineNativeHistory(ObjectMapper mapper, Path hermesStateDb, Path zcodeDb, Path piSessionsRoot) {
        this.mapper = mapper;
        this.hermesStateDb = hermesStateDb;
        this.zcodeDb = zcodeDb;
        this.piSessionsRoot = piSessionsRoot;
    }

    List<ChatMessageView> readHermes(String nativeId) throws IOException {
        if (nativeId == null || nativeId.isBlank() || !Files.isRegularFile(hermesStateDb)) return null;
        try (Connection conn = openReadOnlySqlite(hermesStateDb)) {
            if (!existsById(conn, "SELECT 1 FROM sessions WHERE id = ? LIMIT 1", nativeId)) return null;
            List<ChatMessageView> items = new ArrayList<>();
            String sql = """
                    SELECT id, role, content, timestamp
                    FROM messages
                    WHERE session_id = ? AND active = 1 AND role IN ('user', 'assistant')
                    ORDER BY id ASC
                    """;
            try (PreparedStatement ps = conn.prepareStatement(sql)) {
                ps.setString(1, nativeId);
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        long rowId = rs.getLong("id");
                        String role = rs.getString("role");
                        String content = rs.getString("content");
                        if (content == null || content.isBlank()) continue;
                        double rawTs = rs.getDouble("timestamp");
                        Long ts = rs.wasNull() || rawTs <= 0 ? null : (long) (rawTs * 1000.0);
                        String id = "hermes-" + rowId;
                        if ("user".equals(role)) items.add(ChatMessageView.user(id, content, ts));
                        else if ("assistant".equals(role)) items.add(ChatMessageView.assistant(id, content, ts));
                    }
                }
            }
            return items;
        } catch (SQLException failure) {
            throw new IOException("读取 Hermes 原生历史失败", failure);
        }
    }

    List<ChatMessageView> readZcode(String nativeId) throws IOException {
        if (nativeId == null || nativeId.isBlank() || !Files.isRegularFile(zcodeDb)) return null;
        try (Connection conn = openReadOnlySqlite(zcodeDb)) {
            if (!existsById(conn, "SELECT 1 FROM session WHERE id = ? LIMIT 1", nativeId)) return null;
            Map<String, StringBuilder> textByMessage = new HashMap<>();
            String partSql = """
                    SELECT message_id, data
                    FROM part
                    WHERE session_id = ?
                    ORDER BY COALESCE(sequence, 0) ASC, time_created ASC, rowid ASC
                    """;
            try (PreparedStatement ps = conn.prepareStatement(partSql)) {
                ps.setString(1, nativeId);
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        String messageId = rs.getString("message_id");
                        String data = rs.getString("data");
                        if (messageId == null || data == null || data.isBlank()) continue;
                        JsonNode node = mapper.readTree(data);
                        if (!"text".equals(node.path("type").asText())) continue;
                        String text = node.path("text").asText("");
                        if (text.isEmpty()) continue;
                        textByMessage.computeIfAbsent(messageId, ignored -> new StringBuilder()).append(text);
                    }
                }
            }
            List<ChatMessageView> items = new ArrayList<>();
            String msgSql = """
                    SELECT id, time_created, data
                    FROM message
                    WHERE session_id = ?
                    ORDER BY COALESCE(sequence, 0) ASC, time_created ASC, rowid ASC
                    """;
            try (PreparedStatement ps = conn.prepareStatement(msgSql)) {
                ps.setString(1, nativeId);
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        String msgId = rs.getString("id");
                        long created = rs.getLong("time_created");
                        Long ts = rs.wasNull() || created <= 0 ? null : created;
                        String data = rs.getString("data");
                        if (msgId == null || data == null || data.isBlank()) continue;
                        JsonNode node = mapper.readTree(data);
                        String role = node.path("role").asText();
                        if ("user".equals(role) && isZcodeInternalUserMessage(node.path("metadata"))) continue;
                        if (!"user".equals(role) && !"assistant".equals(role)) continue;
                        StringBuilder text = textByMessage.get(msgId);
                        if (text == null || text.toString().isBlank()) continue;
                        String id = "zcode-" + msgId;
                        if ("user".equals(role)) items.add(ChatMessageView.user(id, text.toString(), ts));
                        else items.add(ChatMessageView.assistant(id, text.toString(), ts));
                    }
                }
            }
            return items;
        } catch (SQLException failure) {
            throw new IOException("读取 ZCode 原生历史失败", failure);
        }
    }

    List<ChatMessageView> readPi(String nativeId) throws IOException {
        if (nativeId == null || nativeId.isBlank() || !nativeId.endsWith(".jsonl")
                || !Files.isDirectory(piSessionsRoot)) {
            return null;
        }
        Path candidate;
        try {
            candidate = Path.of(nativeId);
        } catch (RuntimeException invalid) {
            return null;
        }
        if (!Files.isRegularFile(candidate)) return null;
        Path realRoot = piSessionsRoot.toRealPath();
        Path realFile = candidate.toRealPath();
        if (!realFile.startsWith(realRoot)) return null;

        List<ChatMessageView> items = new ArrayList<>();
        try (BufferedReader reader = Files.newBufferedReader(realFile, StandardCharsets.UTF_8)) {
            String line;
            int index = 0;
            while ((line = reader.readLine()) != null) {
                index++;
                if (line.isBlank()) continue;
                JsonNode entry = mapper.readTree(line);
                if (!"message".equals(entry.path("type").asText())) continue;
                JsonNode message = entry.path("message");
                String role = message.path("role").asText();
                if (!"user".equals(role) && !"assistant".equals(role)) continue;
                String text = extractPiText(message.path("content"));
                if (text.isBlank()) continue;
                String id = "pi-" + entry.path("id").asText(String.valueOf(index));
                Long ts = timestamp(message.path("timestamp"));
                if (ts == null) ts = timestamp(entry.path("timestamp"));
                if ("user".equals(role)) items.add(ChatMessageView.user(id, text, ts));
                else items.add(ChatMessageView.assistant(id, text, ts));
            }
        }
        return items;
    }

    private static boolean isZcodeInternalUserMessage(JsonNode metadata) {
        if (metadata == null || metadata.isMissingNode() || metadata.isNull()) return false;
        return "model-only".equals(metadata.path("visibility").asText()) || metadata.has("runtimeMessage");
    }

    private static String extractPiText(JsonNode content) {
        if (content == null || content.isMissingNode() || content.isNull()) return "";
        if (content.isTextual()) return content.asText();
        if (!content.isArray()) return "";
        StringBuilder sb = new StringBuilder();
        for (JsonNode block : content) {
            if ("text".equals(block.path("type").asText())) {
                sb.append(block.path("text").asText(""));
            }
        }
        return sb.toString();
    }

    private static Long timestamp(JsonNode value) {
        if (value == null || value.isMissingNode() || value.isNull()) return null;
        if (value.isNumber()) return value.asLong();
        try {
            return Instant.parse(value.asText()).toEpochMilli();
        } catch (DateTimeParseException ignored) {
            return null;
        }
    }

    private static Connection openReadOnlySqlite(Path dbPath) throws SQLException {
        SQLiteConfig config = new SQLiteConfig();
        config.setReadOnly(true);
        config.setBusyTimeout(2_000);
        return config.createConnection("jdbc:sqlite:" + dbPath.toAbsolutePath());
    }

    private static boolean existsById(Connection conn, String sql, String id) throws SQLException {
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, id);
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next();
            }
        }
    }

    private static Path defaultHermesStateDb() {
        String configured = System.getenv("HERMES_HOME");
        if (configured != null && !configured.isBlank()) {
            return Path.of(configured).resolve("state.db");
        }
        boolean windows = System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
        String localAppData = System.getenv("LOCALAPPDATA");
        Path base = windows && localAppData != null && !localAppData.isBlank()
                ? Path.of(localAppData, "hermes")
                : Path.of(System.getProperty("user.home"), ".hermes");
        return base.resolve("state.db");
    }

    private static Path defaultZcodeDb() {
        return Path.of(System.getProperty("user.home"), ".zcode", "cli", "db", "db.sqlite");
    }

    private static Path defaultPiSessionsRoot() {
        return Path.of(System.getProperty("user.home"), ".pi", "agent", "sessions");
    }
}
