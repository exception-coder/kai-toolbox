package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ChatMessageView;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.github.luben.zstd.ZstdInputStream;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/** Read only the pinned Harness v4 transcript, never the model context or credentials store. */
final class DeepSeekNativeHistory {
    private final ObjectMapper mapper;
    private final Path sessions;

    DeepSeekNativeHistory(ObjectMapper mapper, Path home) {
        this.mapper = mapper;
        this.sessions = home.resolve("sessions");
    }

    List<ChatMessageView> read(String cwd, String nativeId) throws IOException {
        if (!UUID.fromString(nativeId).toString().equals(nativeId) || !Files.isDirectory(sessions)) return null;
        try (var directories = Files.list(sessions)) {
            for (Path workspace : directories.filter(Files::isDirectory).toList()) {
                Path log = workspace.resolve(nativeId).resolve("session.v4.jsonl.zstd");
                if (!Files.isRegularFile(log) || !log.toRealPath().startsWith(sessions.toRealPath())) continue;
                try (var source = Files.newInputStream(log);
                     var zstd = new ZstdInputStream(source);
                     var reader = new BufferedReader(new InputStreamReader(zstd, StandardCharsets.UTF_8))) {
                    JsonNode header = mapper.readTree(reader.readLine());
                    if (header == null || !"session".equals(header.path("type").asText())
                            || header.path("version").asInt() != 4 || !nativeId.equals(header.path("id").asText())
                            || !Files.isSameFile(Path.of(cwd), Path.of(header.path("cwd").asText()))) continue;
                    return readEvents(reader);
                }
            }
        }
        return null;
    }

    List<ChatMessageView> readEvents(BufferedReader reader) throws IOException {
        List<ChatMessageView> items = new ArrayList<>();
        String line;
        while ((line = reader.readLine()) != null) {
            if (line.isBlank()) continue;
            JsonNode event = mapper.readTree(line);
            JsonNode data = event.path("data");
            String id = "dsh-" + event.path("seq").asText();
            Long time = timestamp(event.path("time"));
            switch (event.path("type").asText()) {
                case "user/message" -> {
                    String prompt = MultiEngineSessionService.wrappedUserText(visibleText(data.path("content")));
                    if (prompt != null && !prompt.isBlank()) items.add(ChatMessageView.user(id, prompt, time));
                }
                case "assistant/message" -> {
                    String reply = visibleText(data.path("message").path("content"));
                    if (!reply.isBlank()) items.add(ChatMessageView.assistant(id, reply, time));
                }
                case "turn/end" -> items.add(ChatMessageView.result(id,
                        "completed".equals(data.path("reason").asText()) ? "end_turn" : data.path("reason").asText("error"),
                        time, null, null));
                default -> { /* Provider metadata, internal prompts and reasoning never enter the timeline. */ }
            }
        }
        return items;
    }

    private static String visibleText(JsonNode blocks) {
        StringBuilder text = new StringBuilder();
        for (JsonNode block : blocks) {
            if ("text".equals(block.path("type").asText())) text.append(block.path("text").asText());
        }
        return text.toString();
    }

    private static Long timestamp(JsonNode value) {
        if (value.isNumber()) return value.asLong();
        try { return Instant.parse(value.asText()).toEpochMilli(); }
        catch (DateTimeParseException ignored) { return null; }
    }
}
