package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.domain.QueuedChatMessage;
import com.exceptioncoder.toolbox.claudechat.service.QueuedChatMessageService;
import com.exceptioncoder.toolbox.claudechat.service.ClaudeChatService;
import com.exceptioncoder.toolbox.claudechat.service.ClaudeChatSessionAccessPolicy;
import com.exceptioncoder.toolbox.claudechat.service.AttachmentStorageService;
import com.exceptioncoder.toolbox.claudechat.service.SessionSharingService;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.ModelAttribute;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;

/** Vibe Coding 会话待发送消息队列。 */
@RestController
@RequestMapping("/api/claude-chat/sessions/{sessionId}/queue")
public class QueuedChatMessageController {

    private final QueuedChatMessageService service;
    private final ClaudeChatService chat;
    private final ClaudeChatSessionAccessPolicy sessionAccessPolicy;
    private final AttachmentStorageService attachments;
    @org.springframework.beans.factory.annotation.Autowired
    private SessionSharingService sharing;

    public QueuedChatMessageController(QueuedChatMessageService service,
                                       ClaudeChatSessionAccessPolicy sessionAccessPolicy, ClaudeChatService chat,
                                       AttachmentStorageService attachments) {
        this.service = service;
        this.chat = chat;
        this.sessionAccessPolicy = sessionAccessPolicy;
        this.attachments = attachments;
    }

    @GetMapping
    public List<QueuedChatMessage> list(@PathVariable String sessionId) {
        boolean shared = requireAccess(sessionId);
        var messages = service.list(sessionId);
        return shared ? messages.stream().map(QueuedChatMessageController::sharedView).toList() : messages;
    }

    @ModelAttribute
    public void preventCaching(jakarta.servlet.http.HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
    }

    @PostMapping
    public QueuedChatMessage save(@PathVariable String sessionId, @RequestBody SaveRequest request) {
        boolean shared = requireAccess(sessionId);
        if (shared && chat.discussionEnabled(sessionId)) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "此共享会话已开启成员讨论，请刷新后使用 @AI");
        }
        if (shared && (request.developerInstructions() != null || request.displayText() != null)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "共享会话仅接受消息原文与本会话附件");
        }
        if (shared && request.attachments() != null) {
            attachments.requireSessionReferences(sessionId, request.attachments().stream()
                    .map(a -> new AttachmentStorageService.ImageReference(a.id(), a.name(), a.path(), a.mime())).toList());
        }
        var author = sharing == null ? null : sharing.currentMessageAuthor();
        var saved = author == null
                ? service.save(sessionId, request.id(), request.text(), request.displayText(),
                        request.developerInstructions(), request.attachments(), shared ? null : request.createdAt())
                : service.save(sessionId, request.id(), request.text(), request.displayText(),
                        request.developerInstructions(), request.attachments(), shared ? null : request.createdAt(), author);
        return shared ? sharedView(saved) : saved;
    }

    @org.springframework.web.bind.annotation.PutMapping("/{messageId}")
    public QueuedChatMessage edit(@PathVariable String sessionId, @PathVariable String messageId,
                                  @RequestBody EditRequest request) {
        boolean shared = requireAccess(sessionId);
        var edited = chat.editQueuedMessage(sessionId, messageId, request.text());
        return shared ? sharedView(edited) : edited;
    }

    public record EditRequest(String text) { }

    @PostMapping("/confirm")
    public ResponseEntity<Void> confirm(@PathVariable String sessionId, @RequestBody(required = false) ConfirmRequest request) {
        boolean collaborator = requireAccess(sessionId);
        String head = request == null ? null : request.expectedMessageId();
        if (collaborator && (head == null || head.isBlank())) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请刷新队列，核对队首消息后继续");
        }
        chat.confirmQueueAndContinue(sessionId, head);
        return ResponseEntity.accepted().build();
    }

    public record ConfirmRequest(String expectedMessageId) { }

    @PostMapping("/{messageId}/dispatch")
    public ResponseEntity<Void> dispatch(@PathVariable String sessionId, @PathVariable String messageId) {
        requireAccess(sessionId);
        chat.requestQueueDispatch(sessionId, messageId);
        return ResponseEntity.accepted().build();
    }

    @PostMapping("/{messageId}/stop")
    public ResponseEntity<Void> stop(@PathVariable String sessionId, @PathVariable String messageId) {
        requireAccess(sessionId);
        chat.cancelQueuedMessage(sessionId, messageId, false);
        return ResponseEntity.accepted().build();
    }

    @PostMapping("/{messageId}/pause")
    public ResponseEntity<Void> pause(@PathVariable String sessionId, @PathVariable String messageId) {
        requireAccess(sessionId);
        chat.pauseQueuedMessage(sessionId, messageId);
        return ResponseEntity.accepted().build();
    }

    @DeleteMapping("/{messageId}")
    public ResponseEntity<Void> delete(@PathVariable String sessionId, @PathVariable String messageId) {
        requireAccess(sessionId);
        chat.cancelQueuedMessage(sessionId, messageId, true);
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping
    public ResponseEntity<Void> clear(@PathVariable String sessionId, @RequestBody(required = false) ClearRequest request) {
        if (requireAccess(sessionId) && (request == null || request.messageIds() == null)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请选择本次要清空的待发送消息");
        }
        chat.clearQueuedMessages(sessionId, request == null ? null : request.messageIds());
        return ResponseEntity.noContent().build();
    }

    public record ClearRequest(List<String> messageIds) { }

    public record SaveRequest(String id, String text, String displayText, String developerInstructions,
                              List<QueuedChatMessage.Attachment> attachments, Long createdAt) {
    }

    private static QueuedChatMessage sharedView(QueuedChatMessage message) {
        String visibleText = message.displayText() == null ? message.text() : message.displayText();
        var files = message.attachments().stream().map(file ->
                new QueuedChatMessage.Attachment(file.id(), file.name(), null, file.mime())).toList();
        return new QueuedChatMessage(message.id(), message.sessionId(), visibleText, message.displayText(), null, files,
                message.createdAt(), null, message.deliveryState(), message.deliveryNote());
    }

    /** 返回 true 表示以协作者身份操作，需使用共享字段范围。 */
    private boolean requireAccess(String sessionId) {
        if (sessionAccessPolicy.canAccessCurrentUser(sessionId)) return false;
        if (!sessionAccessPolicy.canInteractCurrentUser(sessionId)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "当前用户不能访问该会话");
        }
        return true;
    }
}
