package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.service.ClaudeChatSessionAccessPolicy;
import com.exceptioncoder.toolbox.claudechat.service.SidecarClient;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.AbstractWebSocketHandler;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.util.UriComponentsBuilder;

import java.io.IOException;
import java.util.UUID;

/** Each authenticated connection owns exactly one temporary dictation. */
@Component
public class ConsultDictationWebSocketHandler extends AbstractWebSocketHandler {
    private static final String STREAM = ConsultDictationWebSocketHandler.class.getName();
    private static final int MAX_FRAME_BYTES = 32000;
    private final CodexDictationController dictation;
    private final ClaudeChatSessionAccessPolicy access;
    private final SidecarClient sidecar;
    private final ObjectMapper mapper;

    public ConsultDictationWebSocketHandler(CodexDictationController dictation, ClaudeChatSessionAccessPolicy access,
                                           SidecarClient sidecar, ObjectMapper mapper) {
        this.dictation = dictation;
        this.access = access;
        this.sidecar = sidecar;
        this.mapper = mapper;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession socket) {
        socket.setBinaryMessageSizeLimit(MAX_FRAME_BYTES);
        socket.setTextMessageSizeLimit(16);
        var stream = new Stream(socket);
        socket.getAttributes().put(STREAM, stream);
        try {
            String sessionId = UriComponentsBuilder.fromUri(socket.getUri()).build().getQueryParams().getFirst("sessionId");
            String home = dictation.requireConsultHome(sessionId, id -> access.canAccess(socket, id));
            if (!sidecar.startDictationStream(stream.id, home, event -> receive(stream, event))) {
                fail(stream, "听写服务未连接，请稍后重试");
            }
        } catch (ResponseStatusException error) {
            fail(stream, error.getReason());
        } catch (RuntimeException error) {
            fail(stream, "听写服务暂不可用，请稍后重试");
        }
    }

    @Override
    protected void handleBinaryMessage(WebSocketSession socket, BinaryMessage message) {
        Stream stream = (Stream) socket.getAttributes().get(STREAM);
        if (stream == null || stream.stopping) return;
        int size = message.getPayloadLength();
        stream.bytes += size;
        if (size == 0 || size % 2 != 0 || size > MAX_FRAME_BYTES || stream.bytes > CodexDictationController.MAX_PCM_BYTES) {
            fail(stream, "录音格式无效或超过 120 秒");
            return;
        }
        byte[] pcm = new byte[size];
        message.getPayload().get(pcm);
        if (!sidecar.appendDictationStream(stream.id, pcm)) fail(stream, "听写服务已断开，请重新录音");
    }

    @Override
    protected void handleTextMessage(WebSocketSession socket, TextMessage message) {
        Stream stream = (Stream) socket.getAttributes().get(STREAM);
        if (stream == null || stream.stopping) return;
        if (!"stop".equals(message.getPayload())) {
            fail(stream, "无效的听写操作");
            return;
        }
        stream.stopping = true;
        if (!sidecar.stopDictationStream(stream.id)) fail(stream, "听写服务已断开，请重新录音");
    }

    @Override
    public void afterConnectionClosed(WebSocketSession socket, CloseStatus status) {
        Stream stream = (Stream) socket.getAttributes().remove(STREAM);
        if (stream != null) sidecar.cancelDictationStream(stream.id);
    }

    private void receive(Stream stream, JsonNode message) {
        String event = message.path("event").asText();
        switch (event) {
            case "ready" -> publish(stream, event, "", false);
            case "preview", "final" -> publish(stream, event, message.path("text").asText(), "final".equals(event));
            case "error" -> fail(stream, "NO_SPEECH".equals(message.path("errorCode").asText())
                    ? "没有识别到语音，请确认麦克风有声音后重新录音"
                    : message.path("error").asText("听写未完成，请重新录音"));
        }
    }

    private void fail(Stream stream, String message) {
        publish(stream, "error", message, true);
    }

    private void publish(Stream stream, String event, String text, boolean terminal) {
        var payload = mapper.createObjectNode().put("event", event).put("text", text);
        try {
            if (stream.socket.isOpen()) {
                stream.socket.sendMessage(new TextMessage(payload.toString()));
                if (terminal) stream.socket.close();
            }
        } catch (IOException | IllegalStateException ignored) {
            try { stream.socket.close(CloseStatus.SERVER_ERROR); }
            catch (IOException ignoredOnClose) { /* Connection already unavailable. */ }
        }
    }

    private static class Stream {
        final String id = UUID.randomUUID().toString();
        final WebSocketSession socket;
        int bytes;
        boolean stopping;

        Stream(WebSocketSession socket) {
            this.socket = new ConcurrentWebSocketSessionDecorator(socket, 3000, 256 * 1024);
        }
    }
}
