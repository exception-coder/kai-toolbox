package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.domain.QueuedChatMessage;
import com.exceptioncoder.toolbox.claudechat.service.AttachmentStorageService;
import com.exceptioncoder.toolbox.claudechat.service.ClaudeChatService;
import com.exceptioncoder.toolbox.claudechat.service.ClaudeChatSessionAccessPolicy;
import com.exceptioncoder.toolbox.claudechat.service.QueuedChatMessageService;
import org.junit.jupiter.api.Test;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.*;

class SharedQueueControllerTest {
    private final QueuedChatMessageService queue = mock(QueuedChatMessageService.class);
    private final ClaudeChatSessionAccessPolicy access = mock(ClaudeChatSessionAccessPolicy.class);
    private final ClaudeChatService chat = mock(ClaudeChatService.class);
    private final AttachmentStorageService files = mock(AttachmentStorageService.class);
    private final QueuedChatMessageController controller = new QueuedChatMessageController(queue, access, chat, files);

    @Test
    void sharedReadAndEditExposeOnlyTheDisplayedMessageAndAttachmentSummary() {
        var attachment = new QueuedChatMessage.Attachment("file", "notes.txt", "/local/path", "text/plain");
        var stored = new QueuedChatMessage("id", "s", "internal material", "visible", "developer",
                List.of(attachment), 3L, "context", "PAUSED", "paused");
        when(queue.list("s")).thenReturn(List.of(stored));
        when(queue.save("s", "id", "input", null, null, List.of(), null)).thenReturn(stored);
        when(queue.save("s", "id", "input", null, null, List.of(), 1L)).thenReturn(stored);
        when(chat.editQueuedMessage("s", "id", "edit")).thenReturn(stored);
        when(access.canInteractCurrentUser("s")).thenReturn(true);
        var visible = controller.list("s").getFirst();
        assertThat(visible).isEqualTo(new QueuedChatMessage("id", "s", "visible", "visible", null,
                List.of(new QueuedChatMessage.Attachment("file", "notes.txt", null, "text/plain")),
                3L, null, "PAUSED", "paused"));
        assertThat(controller.edit("s", "id", new QueuedChatMessageController.EditRequest("edit"))).isEqualTo(visible);
        var post = new QueuedChatMessageController.SaveRequest("id", "input", null, null, List.of(), 1L);
        assertThat(controller.save("s", post)).isEqualTo(visible);
        verify(queue).save("s", "id", "input", null, null, List.of(), null);
        when(access.canAccessCurrentUser("s")).thenReturn(true);
        assertThat(controller.list("s")).containsExactly(stored);
        assertThat(controller.save("s", post)).isEqualTo(stored);
        verify(queue).save("s", "id", "input", null, null, List.of(), 1L);
    }

    @Test
    void sharedQueueOperationsAreScopedAndRecheckPermissionOnEachRequest() {
        when(access.canInteractCurrentUser("s")).thenReturn(true);
        assertThatThrownBy(() -> controller.save("s", new QueuedChatMessageController.SaveRequest(
                "i", "hello", null, "developer", List.of(), null))).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> controller.save("s", new QueuedChatMessageController.SaveRequest(
                "i", "raw", "alias", null, List.of(), null))).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> controller.clear("s", null)).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> controller.confirm("s", null)).isInstanceOf(ResponseStatusException.class);
        controller.clear("s", new QueuedChatMessageController.ClearRequest(List.of("seen")));
        verify(chat).clearQueuedMessages("s", List.of("seen"));
        controller.dispatch("s", "seen");
        verify(chat).requestQueueDispatch("s", "seen");
        when(access.canInteractCurrentUser("s")).thenReturn(false);
        assertThatThrownBy(() -> controller.pause("s", "seen")).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> controller.delete("other", "seen")).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> controller.list("s")).isInstanceOf(ResponseStatusException.class);
        verifyNoMoreInteractions(chat);
        verifyNoInteractions(queue);
    }
}
