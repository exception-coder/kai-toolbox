package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ClientMessage;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessageAuthor;
import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.SessionSharingRepository;
import com.exceptioncoder.toolbox.claudechat.repository.SharedDiscussionRepository;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.web.server.ResponseStatusException;

import java.nio.charset.StandardCharsets;
import java.sql.DriverManager;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class SharedDiscussionServiceTest {
    @Test
    void persistsMemberDiscussionAndOnlyPassesAuthorizedExplicitReferences() throws Exception {
        try (var connection = DriverManager.getConnection("jdbc:sqlite::memory:");
             var schema = getClass().getResourceAsStream("/db/claude-chat-discussion-schema.sql")) {
            var jdbc = new JdbcTemplate(new SingleConnectionDataSource(connection, true));
            jdbc.execute("CREATE TABLE claude_chat_session (id TEXT PRIMARY KEY)");
            jdbc.execute("INSERT INTO claude_chat_session VALUES ('one'), ('two')");
            for (String statement : new String(schema.readAllBytes(), StandardCharsets.UTF_8).split(";")) {
                if (!statement.isBlank()) jdbc.execute(statement);
            }
            var sharing = mock(SessionSharingService.class);
            var grants = mock(SessionSharingRepository.class);
            var chat = mock(ClaudeChatService.class);
            var messages = new SharedDiscussionRepository(jdbc);
            var discussion = new SharedDiscussionService(sharing, grants, messages, chat);
            var owner = new MessageAuthor(7, "房主");
            var writer = new MessageAuthor(8, "同事");
            when(sharing.requireReader("one")).thenReturn(ClaudeChatSession.builder().id("one").userId(7L).build());
            when(sharing.currentMessageAuthor()).thenReturn(writer);
            when(grants.canCollaborate("one", 8)).thenReturn(true);
            assertThatThrownBy(() -> discussion.configure("one", new SharedDiscussionService.Mode(true)))
                    .isInstanceOf(ResponseStatusException.class);
            when(sharing.currentMessageAuthor()).thenReturn(owner);
            discussion.configure("one", new SharedDiscussionService.Mode(true));
            when(sharing.currentMessageAuthor()).thenReturn(writer);
            var post = new SharedDiscussionService.Input(UUID.randomUUID(), "@AI 这行是普通聊天", List.of());
            discussion.post("one", post);
            discussion.post("one", post);
            discussion.post("one", new SharedDiscussionService.Input(UUID.randomUUID(), "未引用正文", List.of()));
            verifyNoInteractions(chat);
            var rows = discussion.read("one", null).items();
            assertThat(rows).hasSize(2);
            assertThat(rows.getFirst().author()).isEqualTo(writer);
            messages.setEnabled("two", true);
            messages.add("two", "other", "其他会话内容", writer);
            long outside = messages.recent("two", null).getFirst().id();
            assertThatThrownBy(() -> discussion.mention("one", new SharedDiscussionService.Input(
                    UUID.randomUUID(), "请分析", List.of(outside)))).isInstanceOf(ResponseStatusException.class);
            var mention = new SharedDiscussionService.Input(UUID.randomUUID(), "请分析", List.of(rows.getFirst().id()));
            discussion.mention("one", mention);
            var submitted = org.mockito.ArgumentCaptor.forClass(ClientMessage.Send.class);
            verify(chat).submitDiscussionMention(eq("one"), submitted.capture());
            assertThat(submitted.getValue().text()).contains("请分析", post.text()).doesNotContain("未引用正文", "其他会话内容");
            when(grants.canCollaborate("one", 8)).thenReturn(false);
            assertThatThrownBy(() -> discussion.post("one", post)).isInstanceOf(ResponseStatusException.class);
        }
    }
}
