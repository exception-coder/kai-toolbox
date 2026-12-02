package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.config.ClaudeChatProperties;
import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class AttachmentStorageServiceTest {

    @TempDir
    Path tempDir;

    @Test
    void consultLimitOverridesDefaultAndIsRecheckedBeforeEveryUpload() throws Exception {
        var repository = mock(ClaudeChatSessionRepository.class);
        var metadata = mock(com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatAttachmentRepository.class);
        when(repository.findById("consult")).thenReturn(Optional.of(session(tempDir)));
        var policy = mock(com.exceptioncoder.toolbox.common.attachment.SessionAttachmentPolicy.class);
        when(policy.uploadLimit("consult")).thenReturn(java.util.OptionalLong.of(100L * 1024 * 1024));
        var service = new AttachmentStorageService(new ClaudeChatProperties(), repository, metadata);
        org.springframework.test.util.ReflectionTestUtils.setField(service, "attachmentPolicies", List.of(policy));
        var file = mock(org.springframework.web.multipart.MultipartFile.class);
        when(file.getSize()).thenReturn(60L * 1024 * 1024);
        when(file.getOriginalFilename()).thenReturn("report.html"); when(file.getContentType()).thenReturn("text/html");
        assertThat(service.store("consult", file).size()).isEqualTo(60L * 1024 * 1024);
        when(policy.uploadLimit("consult")).thenReturn(java.util.OptionalLong.of(40L * 1024 * 1024));
        assertThatThrownBy(() -> service.store("consult", file)).hasMessageContaining("40 MiB");
        when(policy.uploadLimit("consult")).thenReturn(java.util.OptionalLong.empty());
        assertThatThrownBy(() -> service.store("consult", file)).hasMessageContaining("50 MiB");
    }

    @Test
    void loadsImageOnlyFromCurrentSessionAttachmentDirectory() throws Exception {
        ClaudeChatSessionRepository repository = mock(ClaudeChatSessionRepository.class);
        when(repository.findById("review-1")).thenReturn(Optional.of(session(tempDir)));
        ClaudeChatProperties properties = new ClaudeChatProperties();
        properties.setMaxAttachmentBytes(1024);
        AttachmentStorageService service = new AttachmentStorageService(properties, repository);
        Path image = tempDir.resolve(".kai-chat-attachments/review-1/screen.png");
        Files.createDirectories(image.getParent());
        byte[] content = new byte[]{1, 2, 3, 4};
        Files.write(image, content);

        var images = service.loadImages("review-1", List.of(
                new AttachmentStorageService.ImageReference("screen.png", image.toString(), "image/png")));

        assertThat(images).hasSize(1);
        assertThat(images.getFirst().mimeType()).isEqualTo("image/png");
        assertThat(images.getFirst().base64Data()).isEqualTo(Base64.getEncoder().encodeToString(content));
    }

    @Test
    void rejectsPathOutsideCurrentSessionAttachmentDirectory() throws Exception {
        ClaudeChatSessionRepository repository = mock(ClaudeChatSessionRepository.class);
        when(repository.findById("review-1")).thenReturn(Optional.of(session(tempDir)));
        AttachmentStorageService service = new AttachmentStorageService(new ClaudeChatProperties(), repository);
        Path outside = tempDir.resolve("private.png");
        Files.write(outside, new byte[]{1});

        assertThatThrownBy(() -> service.loadImages("review-1", List.of(
                new AttachmentStorageService.ImageReference("private.png", outside.toString(), "image/png"))))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("不属于当前评审会话");
    }

    @Test
    void pathPromptUsesStoredAttachmentIdentityInsteadOfClientPath() throws Exception {
        var repo = mock(ClaudeChatSessionRepository.class);
        var metadata = mock(com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatAttachmentRepository.class);
        when(repo.findById("s")).thenReturn(Optional.of(session(tempDir)));
        Path image = tempDir.resolve(".kai-chat-attachments/s/screen.png");
        Files.createDirectories(image.getParent());
        Files.write(image, new byte[]{1});
        when(metadata.find("s", "att")).thenReturn(Optional.of(new com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatAttachment(
                "att", "s", "screen.png", "image/png", 1L, "screen.png", 0L)));
        var service = new AttachmentStorageService(new ClaudeChatProperties(), repo, metadata);
        var reference = new AttachmentStorageService.ImageReference("att", "screen.png", "C:/other/file.png", "image/png");
        assertThat(service.validatedAttachmentPaths("s", List.of(reference))).containsExactly(image.toRealPath().toString());
        assertThatThrownBy(() -> service.requireSessionReferences("s", List.of(reference)))
                .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("路径");
        service.requireSessionReferences("s", List.of(new AttachmentStorageService.ImageReference(
                "att", "screen.png", image.toString(), "image/png")));
    }

    private static ClaudeChatSession session(Path cwd) {
        return ClaudeChatSession.builder().id("review-1").cwd(cwd.toString()).build();
    }
}
