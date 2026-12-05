package com.exceptioncoder.toolbox.claudechat.repository;

import com.exceptioncoder.toolbox.claudechat.api.dto.MessageAuthor;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Map;

@Repository
public class SharedDiscussionRepository {
    public record Message(long id, String text, long ts, MessageAuthor author) {}

    private static final RowMapper<Message> MESSAGE = (row, index) -> new Message(
            row.getLong("seq"), row.getString("text"), row.getLong("created_at"),
            new MessageAuthor(row.getLong("user_id"), row.getString("display_name")));
    private final JdbcTemplate jdbc;
    private final NamedParameterJdbcTemplate named;

    public SharedDiscussionRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
        this.named = new NamedParameterJdbcTemplate(jdbc);
    }

    public boolean enabled(String sessionId) {
        return !jdbc.queryForList("SELECT 1 FROM claude_chat_discussion_mode WHERE session_id=?", Integer.class, sessionId).isEmpty();
    }

    public void setEnabled(String sessionId, boolean enabled) {
        if (enabled) jdbc.update("INSERT OR IGNORE INTO claude_chat_discussion_mode(session_id) VALUES (?)", sessionId);
        else jdbc.update("DELETE FROM claude_chat_discussion_mode WHERE session_id=?", sessionId);
    }

    public boolean add(String sessionId, String requestId, String text, MessageAuthor author) {
        return jdbc.update("""
                INSERT INTO claude_chat_discussion_message(session_id,request_id,user_id,display_name,text,created_at)
                SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM claude_chat_discussion_mode WHERE session_id=?)
                ON CONFLICT(session_id,user_id,request_id) DO NOTHING
                """, sessionId, requestId, author.userId(), author.displayName(), text, System.currentTimeMillis(), sessionId) == 1;
    }

    public List<Message> recent(String sessionId, Long before) {
        return jdbc.query("""
                SELECT seq,text,created_at,user_id,display_name FROM claude_chat_discussion_message
                WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT 41
                """, MESSAGE, sessionId, before == null ? Long.MAX_VALUE : before);
    }

    public List<Message> references(String sessionId, List<Long> ids) {
        if (ids.isEmpty()) return List.of();
        return named.query("""
                SELECT seq,text,created_at,user_id,display_name FROM claude_chat_discussion_message
                WHERE session_id=:session AND seq IN (:ids) ORDER BY seq
                """, Map.of("session", sessionId, "ids", ids), MESSAGE);
    }
}
