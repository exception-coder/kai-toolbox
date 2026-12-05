package com.exceptioncoder.toolbox.claudechat.api.dto;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonIgnore;
import java.util.List;
import java.util.Map;

/**
 * 历史会话的单条消息项，从 transcript jsonl 解析而来。
 * 形状与前端 ChatItem 对齐；按 kind 取用对应字段，其余为 null。
 * 旧分页 id 用 "h{全局行索引}"，字节分页用 "hb{源偏移}:{类型}"，与实时项 "i{seq}" 隔离。
 * ts：该消息时间（epoch ms，来自行级 timestamp），可空。
 * usage/latencyMs/ttftMs：仅 result 项有——由本轮 assistant 用量聚合 + 时间戳推导。
 * elapsedMs：tool 项从调用与结果时间戳推导，供会话轨迹按真实耗时绘制。
 */
public record ChatMessageView(
        String id,
        String kind,                 // user / assistant / tool / result
        String text,                 // user / assistant
        String forkAnchor,           // assistant：Claude message UUID / Codex turn ID
        String toolName,             // tool
        Object input,                // tool
        String output,               // tool
        Boolean isError,             // tool
        String stopReason,           // result
        Long ts,                     // 该消息时间（epoch ms），可空
        Map<String, Object> usage,   // result：本轮 token 用量（input/output/cache），可空
        Long latencyMs,              // result：本轮耗时（ms），可空
        Long ttftMs,                 // result：用户消息到首个模型动作的耗时（ms），可空
        Long elapsedMs,              // tool：本次调用耗时（ms），可空
        String turnId,               // user：平台稳定轮次 ID
        ReviewIntentView reviewIntent,
        String engine,
        @JsonInclude(JsonInclude.Include.NON_EMPTY) List<AttachmentRef> attachments,
        @JsonIgnore String nativeUserKey,
        @JsonInclude(JsonInclude.Include.NON_NULL) MessageAuthor author,
        @JsonInclude(JsonInclude.Include.NON_NULL) String sourceMessageId
) {
    public ChatMessageView(String id, String kind, String text, String forkAnchor, String toolName, Object input,
                           String output, Boolean isError, String stopReason, Long ts, Map<String, Object> usage,
                           Long latencyMs, Long ttftMs, Long elapsedMs, String turnId, ReviewIntentView reviewIntent,
                           String engine, List<AttachmentRef> attachments) {
        this(id, kind, text, forkAnchor, toolName, input, output, isError, stopReason, ts, usage,
                latencyMs, ttftMs, elapsedMs, turnId, reviewIntent, engine, attachments, null, null, null);
    }

    public ChatMessageView(String id, String kind, String text, String forkAnchor, String toolName, Object input,
                           String output, Boolean isError, String stopReason, Long ts, Map<String, Object> usage,
                           Long latencyMs, Long ttftMs, Long elapsedMs, String turnId, ReviewIntentView reviewIntent) {
        this(id, kind, text, forkAnchor, toolName, input, output, isError, stopReason, ts, usage,
                latencyMs, ttftMs, elapsedMs, turnId, reviewIntent, null, null);
    }

    public ChatMessageView inSegment(long segment, String source, String visibleText) {
        return new ChatMessageView("h-segment-" + segment + ":" + id, kind, visibleText, null, toolName, input, output,
                isError, stopReason, ts, usage, latencyMs, ttftMs, elapsedMs, turnId, reviewIntent, source, attachments,
                nativeUserKey, author, sourceMessageId);
    }

    public static ChatMessageView historyWarning(long segment, String engine, String text) {
        return new ChatMessageView("h-segment-unavailable:" + segment, "warning", text, null, null, null, null,
                null, null, null, null, null, null, null, null, null, engine, null);
    }
    public record ReviewIntentView(String intent, String classificationStatus, double confidence,
                                   String reason, List<String> signals,
                                   String extractedTitle, String extractedContent,
                                   String sourceMessageId) {}

    public record AttachmentRef(String name, String path, String mime) {}

    public ChatMessageView withAttachments(List<AttachmentRef> files) {
        return new ChatMessageView(id, kind, text, forkAnchor, toolName, input, output, isError, stopReason, ts,
                usage, latencyMs, ttftMs, elapsedMs, turnId, reviewIntent, engine, files, nativeUserKey, author, sourceMessageId);
    }

    public static ChatMessageView user(String id, String text, Long ts) {
        return user(id, text, ts, null);
    }

    public static ChatMessageView user(String id, String text, Long ts, String turnId) {
        return new ChatMessageView(id, "user", text, null, null, null, null, null, null, ts, null, null, null, null,
                turnId, null);
    }

    public static ChatMessageView assistant(String id, String text, Long ts) {
        return assistant(id, text, null, ts);
    }

    public static ChatMessageView assistant(String id, String text, String forkAnchor, Long ts) {
        return new ChatMessageView(id, "assistant", text, forkAnchor, null, null, null, null, null, ts, null, null, null, null,
                null, null);
    }

    public static ChatMessageView tool(String id, String toolName, Object input, String output, Boolean isError, Long ts) {
        return tool(id, toolName, input, output, isError, ts, null);
    }

    public static ChatMessageView tool(String id, String toolName, Object input, String output, Boolean isError,
                                       Long ts, Long elapsedMs) {
        return new ChatMessageView(id, "tool", null, null, toolName, input, output, isError, null, ts, null, null, null,
                elapsedMs, null, null);
    }

    public static ChatMessageView result(String id, String stopReason, Long ts, Map<String, Object> usage, Long latencyMs) {
        return result(id, stopReason, ts, usage, latencyMs, null);
    }

    public static ChatMessageView result(String id, String stopReason, Long ts, Map<String, Object> usage,
                                         Long latencyMs, Long ttftMs) {
        return new ChatMessageView(id, "result", null, null, null, null, null, null, stopReason, ts, usage,
                latencyMs, ttftMs, null, null, null);
    }

    public ChatMessageView withReviewIntent(ReviewIntentView value) {
        return new ChatMessageView(id, kind, text, forkAnchor, toolName, input, output, isError, stopReason, ts, usage,
                latencyMs, ttftMs, elapsedMs, turnId, value, engine, attachments, nativeUserKey, author, sourceMessageId);
    }

    public ChatMessageView withNativeUserKey(String value) {
        return new ChatMessageView(id, kind, text, forkAnchor, toolName, input, output, isError, stopReason, ts, usage,
                latencyMs, ttftMs, elapsedMs, turnId, reviewIntent, engine, attachments, value, author, sourceMessageId);
    }

    public ChatMessageView withAuthor(MessageAuthor value, String messageId) {
        return new ChatMessageView(id, kind, text, forkAnchor, toolName, input, output, isError, stopReason, ts, usage,
                latencyMs, ttftMs, elapsedMs, turnId, reviewIntent, engine, attachments, nativeUserKey, value, messageId);
    }
}
