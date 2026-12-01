package com.exceptioncoder.toolbox.claudechat.repository;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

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

    /** 所有多引擎会话及其已成功过的引擎。空列表表示该模式下还没有已核实的成功记录。 */
    public Map<String, List<String>> successfulEnginesBySession() {
        return jdbc.query("""
                SELECT mode.session_id, success.engine
                FROM claude_chat_multi_engine mode
                LEFT JOIN claude_chat_multi_engine_success success ON success.session_id=mode.session_id
                ORDER BY mode.session_id, success.engine
                """, rs -> {
            Map<String, List<String>> result = new HashMap<>();
            while (rs.next()) {
                var engines = result.computeIfAbsent(rs.getString("session_id"), ignored -> new ArrayList<>());
                String engine = rs.getString("engine");
                if (engine != null) {
                    engines.add(engine);
                }
            }
            return result;
        });
    }

    public void recordSuccess(String sessionId, String engine) {
        jdbc.update("""
                INSERT INTO claude_chat_multi_engine_success (session_id, engine)
                VALUES (?, ?) ON CONFLICT(session_id, engine) DO NOTHING
                """, sessionId, engine);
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
