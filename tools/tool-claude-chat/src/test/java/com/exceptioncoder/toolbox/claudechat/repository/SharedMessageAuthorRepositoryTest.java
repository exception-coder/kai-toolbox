package com.exceptioncoder.toolbox.claudechat.repository;

import com.exceptioncoder.toolbox.claudechat.api.dto.ChatMessageView;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessageAuthor;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessagePage;
import com.exceptioncoder.toolbox.claudechat.service.SharedMessageHistory;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import java.nio.charset.StandardCharsets;
import java.sql.DriverManager;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class SharedMessageAuthorRepositoryTest {
    @Test
    void preservesTheAuthenticatedAuthorAndOnlyProjectsExactNativeIdentity() throws Exception {
        try (var connection = DriverManager.getConnection("jdbc:sqlite::memory:");
             var schema = getClass().getResourceAsStream("/db/claude-chat-shared-message-author-schema.sql")) {
            var jdbc = new JdbcTemplate(new SingleConnectionDataSource(connection, true));
            jdbc.execute("PRAGMA foreign_keys = ON");
            jdbc.execute("CREATE TABLE claude_chat_session (id TEXT PRIMARY KEY)");
            jdbc.execute("INSERT INTO claude_chat_session VALUES ('one'), ('two')");
            var ddl = new String(java.util.Objects.requireNonNull(schema).readAllBytes(), StandardCharsets.UTF_8);
            for (int pass = 0; pass < 2; pass++) {
                for (String statement : ddl.split(";")) {
                    if (!statement.isBlank()) jdbc.execute(statement);
                }
            }
            var authors = new SharedMessageAuthorRepository(jdbc);
            var history = new SharedMessageHistory(authors);
            var sender = new MessageAuthor(8, "同事");
            authors.remember("one", "send:req", sender);
            assertThat(authors.remember("one", "send:req", new MessageAuthor(7, "所有者"))).isFalse();
            assertThat(authors.isUndispatchedBy("one", "send:req", sender.userId())).isTrue();
            assertThat(authors.isUndispatchedBy("one", "send:req", 7)).isFalse();
            authors.bindTurn("one", "send:req", "turn");
            assertThat(authors.isUndispatchedBy("one", "send:req", sender.userId())).isFalse();
            authors.bindNativeMessage("one", "turn", "codex:native");
            authors.bindNativeMessage("one", "turn", "codex:late");
            var page = new MessagePage(List.of(
                    ChatMessageView.user("old", "相同消息", 1L).withNativeUserKey("codex:late"),
                    ChatMessageView.user("new", "相同消息", 2L).withNativeUserKey("codex:native")), null, false);
            var projected = history.attachAuthors("one", page).items();
            assertThat(projected.getFirst().author()).isNull();
            assertThat(projected.getLast().author()).isEqualTo(sender);
            assertThat(projected.getLast().sourceMessageId()).isEqualTo("req");
            assertThat(history.attachAuthors("two", page)).isEqualTo(page);
            jdbc.execute("DELETE FROM claude_chat_session WHERE id='one'");
            assertThat(history.attachAuthors("one", page)).isEqualTo(page);
        }
    }
}
