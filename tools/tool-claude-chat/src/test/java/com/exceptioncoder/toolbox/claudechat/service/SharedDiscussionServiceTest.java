package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ClientMessage;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessageAuthor;
import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatAttachment;
import com.exceptioncoder.toolbox.claudechat.config.ClaudeChatSchemaMigration;
import com.exceptioncoder.toolbox.claudechat.repository.SessionSharingRepository;
import com.exceptioncoder.toolbox.claudechat.repository.SharedDiscussionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.web.server.ResponseStatusException;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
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
                if (!statement.isBlank()) jdbc.execute(statement.replace("attachment_ids TEXT NOT NULL DEFAULT '[]',", ""));
            }
            var migration = new ClaudeChatSchemaMigration(jdbc);
            migration.addDiscussionAttachmentColumn();
            migration.addDiscussionAttachmentColumn();
            var sharing = mock(SessionSharingService.class);
            var grants = mock(SessionSharingRepository.class);
            var chat = mock(ClaudeChatService.class);
            var attachments = mock(AttachmentStorageService.class);
            var messages = new SharedDiscussionRepository(jdbc, new ObjectMapper());
            var discussion = new SharedDiscussionService(sharing, grants, messages, chat, attachments);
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
            var post = new SharedDiscussionService.Input(UUID.randomUUID(), "@AI 这行是普通聊天", List.of(), null);
            discussion.post("one", post);
            discussion.post("one", post);
            discussion.post("one", new SharedDiscussionService.Input(UUID.randomUUID(), "未引用正文", List.of(), null));
            var metadata = new ClaudeChatAttachment("att_example", "one", "截图.png", "image/png", 120, "file.png", 1);
            var image = new AttachmentStorageService.ArchivedAttachment(metadata, Path.of("file.png"), "image/png");
            when(attachments.loadArchivedBatch("one", List.of(metadata.id()))).thenReturn(List.of(image));
            when(attachments.archivedMetadataBatch("one", List.of(metadata.id()))).thenReturn(List.of(metadata));
            when(attachments.loadArchived("one", metadata.id())).thenReturn(image);
            var picture = new SharedDiscussionService.Input(UUID.randomUUID(), "", List.of(), List.of(metadata.id()));
            discussion.post("one", picture);
            discussion.post("one", picture);
            verifyNoInteractions(chat);
            var page = discussion.read("one", null);
            assertThat(page.imagesSupported()).isTrue();
            var rows = page.items();
            assertThat(rows).hasSize(3);
            assertThat(rows.getFirst().author()).isEqualTo(writer);
            assertThat(rows.getLast().images()).containsExactly(new SharedDiscussionService.Image(metadata.id(), metadata.name()));
            assertThat(discussion.image("one", rows.getLast().id(), metadata.id())).isEqualTo(image);
            assertThatThrownBy(() -> discussion.image("one", rows.getFirst().id(), metadata.id()))
                    .isInstanceOf(ResponseStatusException.class);
            messages.setEnabled("two", true);
            messages.add("two", "other", "其他会话内容", writer, List.of());
            long outside = messages.recent("two", null).getFirst().id();
            assertThatThrownBy(() -> discussion.mention("one", new SharedDiscussionService.Input(
                    UUID.randomUUID(), "请分析", List.of(outside), null))).isInstanceOf(ResponseStatusException.class);
            var mention = new SharedDiscussionService.Input(UUID.randomUUID(), "请分析",
                    List.of(rows.getFirst().id(), rows.getLast().id()), List.of(metadata.id()));
            discussion.mention("one", mention);
            var submitted = org.mockito.ArgumentCaptor.forClass(ClientMessage.Send.class);
            verify(chat).submitDiscussionMention(eq("one"), submitted.capture());
            assertThat(submitted.getValue().text()).contains("请分析", post.text()).doesNotContain("未引用正文", "其他会话内容");
            assertThat(submitted.getValue().attachments()).containsExactly(
                    new ClientMessage.Send.Attachment(metadata.id(), metadata.name(), image.file().toString(), image.mime()));
            when(grants.canCollaborate("one", 8)).thenReturn(false);
            assertThatThrownBy(() -> discussion.post("one", post)).isInstanceOf(ResponseStatusException.class);
        }
    }
}
