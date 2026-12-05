package com.exceptioncoder.toolbox.claudechat.repository;

import com.exceptioncoder.toolbox.claudechat.api.dto.MessageAuthor;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Repository;

import java.util.Collection;
import java.util.HashMap;
import java.util.Map;

@Repository
public class SharedMessageAuthorRepository {
    private final JdbcTemplate jdbc;
    private final NamedParameterJdbcTemplate named;

    public SharedMessageAuthorRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
        this.named = new NamedParameterJdbcTemplate(jdbc);
    }

    public boolean remember(String session, String message, MessageAuthor author) {
        return jdbc.update("""
                INSERT INTO claude_chat_shared_message_author(session_id,message_id,user_id,display_name)
                VALUES (?,?,?,?) ON CONFLICT(session_id,message_id) DO NOTHING
                """, session, message, author.userId(), author.displayName()) == 1;
    }

    public void bindTurn(String session, String message, String turn) {
        jdbc.update("""
                UPDATE claude_chat_shared_message_author SET turn_id=?, native_key=NULL
                WHERE session_id=? AND message_id=? AND (turn_id IS NULL OR turn_id<>?)
                """, turn, session, message, turn);
    }

    public boolean isUndispatchedBy(String session, String message, long userId) {
        return !jdbc.queryForList("""
                SELECT 1 FROM claude_chat_shared_message_author
                WHERE session_id=? AND message_id=? AND user_id=? AND turn_id IS NULL
                """, Integer.class, session, message, userId).isEmpty();
    }

    public MessageAuthor find(String session, String message) {
        return jdbc.query("""
                SELECT user_id, display_name FROM claude_chat_shared_message_author
                WHERE session_id=? AND message_id=?
                """, (rs, row) -> new MessageAuthor(rs.getLong(1), rs.getString(2)), session, message)
                .stream().findFirst().orElse(null);
    }

    public void bindNativeMessage(String session, String turn, String nativeKey) {
        jdbc.update("""
                UPDATE OR IGNORE claude_chat_shared_message_author SET native_key=?
                WHERE session_id=? AND turn_id=? AND native_key IS NULL
                """, nativeKey, session, turn);
    }

    public record AuthoredMessage(MessageAuthor author, String messageId) {}

    public Map<String, AuthoredMessage> findByNativeKeys(String sessionId, Collection<String> keys) {
        if (keys.isEmpty()) {
            return Map.of();
        }
        return named.query("""
                SELECT native_key,user_id,display_name,message_id FROM claude_chat_shared_message_author
                WHERE session_id=:session AND native_key IN (:keys)
                """, Map.of("session", sessionId, "keys", keys), rs -> {
            Map<String, AuthoredMessage> authors = new HashMap<>();
            while (rs.next()) {
                String key = rs.getString(4);
                authors.put(rs.getString(1), new AuthoredMessage(new MessageAuthor(rs.getLong(2), rs.getString(3)),
                        key.substring(key.indexOf(':') + 1)));
            }
            return authors;
        });
    }
}
