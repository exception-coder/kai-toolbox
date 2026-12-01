package com.exceptioncoder.toolbox.claudechat.repository;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.util.HashSet;
import java.util.List;
import java.util.Set;

@Repository
public class MultiEngineSessionRepository {
    private final JdbcTemplate jdbc;

    public MultiEngineSessionRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public void enable(String sessionId) {
        jdbc.update("INSERT INTO claude_chat_multi_engine (session_id) VALUES (?)", sessionId);
    }

    public boolean enabled(String sessionId) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM claude_chat_multi_engine WHERE session_id=?)", Boolean.class, sessionId));
    }

    public Set<String> enabledSessionIds() {
        return new HashSet<>(jdbc.queryForList("SELECT session_id FROM claude_chat_multi_engine", String.class));
    }

    public void remember(String sessionId, String engine, String nativeId, String codexHome) {
        jdbc.update("""
                INSERT INTO claude_chat_multi_engine_segment (session_id, engine, native_id, codex_home)
                VALUES (?, ?, ?, ?) ON CONFLICT(session_id, engine, native_id) DO NOTHING
                """, sessionId, engine, nativeId, codexHome);
    }

    public List<Segment> segments(String sessionId) {
        return jdbc.query("""
                SELECT id, engine, native_id, codex_home FROM claude_chat_multi_engine_segment
                WHERE session_id=? ORDER BY id DESC
                """, (rs, index) -> new Segment(rs.getLong("id"), rs.getString("engine"),
                rs.getString("native_id"), rs.getString("codex_home")), sessionId);
    }

    public record Segment(long id, String engine, String nativeId, String codexHome) {}
}
