package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.claudechat.service.ClaudeChatSessionAccessPolicy;
import com.exceptioncoder.toolbox.claudechat.service.SidecarClient;
import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import com.exceptioncoder.toolbox.common.auth.web.RequireAuthInterceptor;
import com.exceptioncoder.toolbox.common.exception.GlobalExceptionHandler;
import com.exceptioncoder.toolbox.llm.spi.ConsultationRuntimePolicy;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.JsonNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import java.io.ByteArrayInputStream;
import java.net.URI;
import java.util.HashMap;
import java.util.List;
import java.util.Optional;
import java.util.function.Consumer;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class CodexDictationControllerTest {
    private final ClaudeChatSessionRepository sessions = mock(ClaudeChatSessionRepository.class);
    private final ClaudeChatSessionAccessPolicy access = mock(ClaudeChatSessionAccessPolicy.class);
    private final SidecarClient sidecar = mock(SidecarClient.class);
    private final ConsultationRuntimePolicy consultation = mock(ConsultationRuntimePolicy.class);
    private final CodexDictationController controller = new CodexDictationController(sessions, access, sidecar,
            List.of(consultation));
    private final ObjectMapper mapper = new ObjectMapper();

    private void allow(String engine) {
        when(access.canAccessCurrentUser("session")).thenReturn(true);
        when(sessions.findById("session")).thenReturn(Optional.of(ClaudeChatSession.builder()
                .id("session").userId(7L).engine(engine).codexHome("selected-home").build()));
    }

    @AfterEach
    void clearIdentity() { AuthContext.clear(); }

    @Test
    void consultationRoutesRequireLoginAndAcceptDraftAudioFromOrdinaryUsers() throws Exception {
        var mvc = MockMvcBuilders.standaloneSetup(controller).addInterceptors(new RequireAuthInterceptor())
                .setControllerAdvice(new GlobalExceptionHandler()).build();
        String path = "/api/fore-consult/dictation";
        mvc.perform(get(path + "/available")).andExpect(status().isUnauthorized());
        mvc.perform(post(path).contentType("application/octet-stream").content(new byte[2]))
                .andExpect(status().isUnauthorized());
        verifyNoInteractions(consultation, sidecar);

        AuthContext.set(new AuthPrincipal(7L, "business", List.of("USER"), List.of(), "test", Long.MAX_VALUE));
        when(consultation.draftCodexHome()).thenReturn(Optional.of("business-default"));
        when(sidecar.codexDictation("business-default", null)).thenReturn(Optional.of(
                mapper.readTree("{\"available\":true}")));
        when(sidecar.codexDictation(eq("business-default"), eq(new byte[2]))).thenReturn(Optional.of(
                mapper.readTree("{\"text\":\"查询采购进度\"}")));
        mvc.perform(get(path + "/available")).andExpect(status().isOk())
                .andExpect(jsonPath("$.available").value(true)).andExpect(jsonPath("$.streaming").value(true));
        mvc.perform(post(path).contentType("application/octet-stream").content(new byte[2]))
                .andExpect(status().isOk()).andExpect(jsonPath("$.text").value("查询采购进度"));
        verifyNoInteractions(access, sessions);
    }

    @Test
    void consultationFollowUpRequiresAccessAndUsesCurrentPolicyEvenForLegacySessions() throws Exception {
        assertThrows(ResponseStatusException.class, () -> controller.consultAvailable("other"));
        allow("claude");
        assertThrows(ResponseStatusException.class, () -> controller.consultAvailable("session"));
        verifyNoInteractions(sidecar);
        when(consultation.resolve("session", 7L)).thenReturn(Optional.of(
                new ConsultationRuntimePolicy.Selection("consult", "current-business-home", "model", 1L, "")));
        when(sidecar.codexDictation("current-business-home", null)).thenReturn(Optional.of(
                mapper.readTree("{\"available\":true}")));
        assertEquals(true, controller.consultAvailable("session").get("available"));
        verify(consultation, never()).draftCodexHome();
    }

    @Test
    void rejectsUnauthorizedBeforeReadingAudioOrAccount() {
        assertThrows(ResponseStatusException.class, () -> controller.available("other"));
        assertThrows(ResponseStatusException.class,
                () -> controller.transcribe("other", new ByteArrayInputStream(new byte[2])));
        verifyNoInteractions(sidecar, sessions);
    }

    @Test
    void usesOnlyServerSelectedHomeAndReturnsFinalText() throws Exception {
        allow("codex");
        when(sidecar.codexDictation(eq("selected-home"), any(byte[].class)))
                .thenReturn(Optional.of(mapper.readTree("{\"text\":\"听写内容\"}")));
        assertEquals("听写内容", controller.transcribe("session", new ByteArrayInputStream(new byte[4])).get("text"));
        verify(sidecar).codexDictation(eq("selected-home"), eq(new byte[4]));
    }

    @Test
    void rejectsUnsupportedEngineEmptyOddAndOversizedPcm() {
        allow("claude");
        assertThrows(ResponseStatusException.class, () -> controller.available("session"));
        allow("codex");
        for (int size : new int[]{0, 1, 16000 * 2 * 120 + 2}) {
            assertThrows(ResponseStatusException.class,
                    () -> controller.transcribe("session", new ByteArrayInputStream(new byte[size])));
        }
        verifyNoInteractions(sidecar);
    }

    @Test
    void distinguishesNoSpeechFromAnUpstreamFailure() throws Exception {
        allow("codex");
        when(sidecar.codexDictation(eq("selected-home"), any(byte[].class)))
                .thenReturn(Optional.of(mapper.readTree("{\"errorCode\":\"NO_SPEECH\"}")),
                        Optional.of(mapper.readTree("{\"error\":\"上游不可用\"}")));
        assertEquals(422, assertThrows(ResponseStatusException.class,
                () -> controller.transcribe("session", new ByteArrayInputStream(new byte[2]))).getStatusCode().value());
        assertEquals(502, assertThrows(ResponseStatusException.class,
                () -> controller.transcribe("session", new ByteArrayInputStream(new byte[2]))).getStatusCode().value());
    }

    @Test
    void keepsFailureExplicitAndReturnsNoCredentialsFromAvailability() throws Exception {
        allow("codex");
        when(sidecar.codexDictation("selected-home", null)).thenReturn(Optional.of(
                mapper.readTree("{\"available\":false,\"error\":\"请检查当前账号\",\"authToken\":\"must-not-leak\"}")));
        var available = controller.available("session");
        assertEquals(false, available.get("available"));
        assertFalse(available.toString().contains("must-not-leak"));
        when(sidecar.codexDictation(eq("selected-home"), any(byte[].class)))
                .thenReturn(Optional.of(mapper.readTree("{\"error\":\"听写失败\"}")));
        assertThrows(ResponseStatusException.class,
                () -> controller.transcribe("session", new ByteArrayInputStream(new byte[2])));
    }

    @Test
    void streamingChecksFollowUpAccessBeforeAudioAndUsesTheSelectedPolicy() throws Exception {
        var handler = new ConsultDictationWebSocketHandler(controller, access, sidecar, mapper);
        var denied = dictationSocket("?sessionId=other");
        handler.afterConnectionEstablished(denied);
        verify(denied).close();
        verifyNoInteractions(sidecar, sessions);

        var allowed = dictationSocket("?sessionId=session");
        allow("claude");
        when(access.canAccess(allowed, "session")).thenReturn(true);
        when(consultation.resolve("session", 7L)).thenReturn(Optional.of(
                new ConsultationRuntimePolicy.Selection("consult", "current-business-home", "model", 1L, "")));
        when(sidecar.startDictationStream(anyString(), eq("current-business-home"), any())).thenReturn(true);
        when(sidecar.appendDictationStream(anyString(), any())).thenReturn(true);
        when(sidecar.stopDictationStream(anyString())).thenReturn(true);
        handler.afterConnectionEstablished(allowed);

        var id = ArgumentCaptor.forClass(String.class);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Consumer<JsonNode>> events = ArgumentCaptor.forClass(Consumer.class);
        verify(sidecar).startDictationStream(id.capture(), eq("current-business-home"), events.capture());
        events.getValue().accept(mapper.createObjectNode().put("event", "ready"));
        handler.handleBinaryMessage(allowed, new BinaryMessage(new byte[2]));
        events.getValue().accept(mapper.createObjectNode().put("event", "preview").put("text", "预览"));
        handler.handleTextMessage(allowed, new TextMessage("stop"));
        handler.handleTextMessage(allowed, new TextMessage("stop"));
        events.getValue().accept(mapper.createObjectNode().put("event", "final").put("text", "定稿。"));
        handler.afterConnectionClosed(allowed, CloseStatus.NORMAL);

        verify(sidecar).appendDictationStream(eq(id.getValue()), eq(new byte[2]));
        verify(sidecar).stopDictationStream(id.getValue());
        verify(sidecar).cancelDictationStream(id.getValue());
        var messages = ArgumentCaptor.forClass(TextMessage.class);
        verify(allowed, times(3)).sendMessage(messages.capture());
        assertEquals(List.of("ready", "preview", "final"), messages.getAllValues().stream().map(message -> {
            try { return mapper.readTree(message.getPayload()).path("event").asText(); }
            catch (Exception error) { throw new AssertionError(error); }
        }).toList());
        verify(allowed).close();
    }

    private WebSocketSession dictationSocket(String query) {
        var socket = mock(WebSocketSession.class);
        when(socket.getUri()).thenReturn(URI.create("ws://forge/api/fore-consult/dictation/ws" + query));
        when(socket.getAttributes()).thenReturn(new HashMap<>());
        when(socket.isOpen()).thenReturn(true);
        return socket;
    }
}
