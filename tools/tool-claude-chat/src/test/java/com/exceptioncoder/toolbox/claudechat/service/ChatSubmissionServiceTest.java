package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ClientMessage;
import com.exceptioncoder.toolbox.claudechat.api.dto.ServerMessage;
import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ChatSubmissionRepository;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ChatSubmissionServiceTest {
    @Test
    void liveAndReplayedSharedDispatchOnlySendDisplayTextAndFileSummary() throws Exception {
        var mapper = new ObjectMapper();
        var events = new SessionEventChannel(mapper, () -> 20, ws -> true);
        var ctx = new SessionCtx("s", "workspace");
        var shared = mock(WebSocketSession.class);
        when(shared.isOpen()).thenReturn(true);
        when(shared.getUri()).thenReturn(URI.create("ws://localhost/api/claude-chat/collaboration/ws?session_id=s"));
        var owner = mock(WebSocketSession.class);
        when(owner.isOpen()).thenReturn(true);
        ctx.viewers.add(shared);
        ctx.viewers.add(owner);
        var file = new ServerMessage.QueuedAttachment("attachment", "design.pdf", "/local/file", "application/pdf");
        var event = events.sendToBrowser(ctx, seq -> new ServerMessage.QueueDispatched(seq, "id", "private prompt",
                "visible", List.of(file), 1L));
        events.replayBuffer(ctx, shared, 0);

        var captured = ArgumentCaptor.forClass(TextMessage.class);
        verify(shared, times(2)).sendMessage(captured.capture());
        for (var message : captured.getAllValues()) {
            var json = mapper.readTree(message.getPayload());
            assertEquals(event.seq(), json.get("seq").asLong());
            assertEquals("visible", json.get("text").asText());
            assertEquals("design.pdf", json.get("attachments").get(0).get("name").asText());
            assertFalse(message.getPayload().contains("/local/file"));
            assertFalse(message.getPayload().contains("private prompt"));
        }
        verify(owner).sendMessage(captured.capture());
        assertEquals(mapper.writeValueAsString(event), captured.getValue().getPayload());
    }

    @Test
    void persistsBeforeAsyncWorkAndDoesNotNeedViewerToRecordDispatchRejection() throws Exception {
        var service = mock(ClaudeChatService.class, CALLS_REAL_METHODS);
        var records = mock(ChatSubmissionRepository.class);
        var repository = mock(ClaudeChatSessionRepository.class);
        var access = mock(ClaudeChatSessionAccessPolicy.class);
        var gate = mock(AgentWorkAdmissionGate.class);
        var session = ClaudeChatSession.builder().id("owner").cwd("workspace").executionPolicy("standard").build();
        when(repository.findById("owner")).thenReturn(Optional.of(session));
        var message = new ClientMessage.Send("完整原文", null, null, null, "message");
        when(records.accept("owner", message)).thenReturn(true, false);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        when(gate.isDraining()).thenAnswer(call -> { entered.countDown(); assertTrue(release.await(5, TimeUnit.SECONDS)); return true; });
        ReflectionTestUtils.setField(service, "repo", repository);
        ReflectionTestUtils.setField(service, "submissions", records);
        ReflectionTestUtils.setField(service, "sessionAccessPolicy", access);
        ReflectionTestUtils.setField(service, "admissionGate", gate);
        ReflectionTestUtils.setField(service, "sessions", new ConcurrentHashMap<>(Map.of("owner", new SessionCtx("owner", "workspace"))));
        ReflectionTestUtils.setField(service, "events", new SessionEventChannel(new ObjectMapper(), () -> 20, ws -> true));
        var internal = new ClientMessage.Send("原文", null, "内部指令", null, "message");
        assertThrows(IllegalArgumentException.class, () -> service.submitUserMessage("owner", internal));
        verifyNoInteractions(records);
        service.submitUserMessage("owner", message);
        assertTrue(entered.await(5, TimeUnit.SECONDS));
        verify(records).accept("owner", message);
        // 浏览器离开原会话、甚至无任何在线观察者，都不参与已接单任务的执行归属。
        service.submitUserMessage("owner", message);
        release.countDown();
        verify(records, timeout(5000)).failed(eq("owner"), eq("message"), contains("SYSTEM_UPDATING"));
        verify(gate, times(1)).isDraining();
    }
}
