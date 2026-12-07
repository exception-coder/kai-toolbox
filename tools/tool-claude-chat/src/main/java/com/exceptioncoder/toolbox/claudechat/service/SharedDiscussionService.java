package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ClientMessage;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessageAuthor;
import com.exceptioncoder.toolbox.claudechat.repository.SessionSharingRepository;
import com.exceptioncoder.toolbox.claudechat.repository.SharedDiscussionRepository;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.stream.Collectors;

@Service
public class SharedDiscussionService {
    private static final int MAX_IMAGES = 10;
    private final SessionSharingService sharing;
    private final SessionSharingRepository grants;
    private final SharedDiscussionRepository messages;
    private final ClaudeChatService chat;
    private final AttachmentStorageService attachments;

    public SharedDiscussionService(SessionSharingService sharing, SessionSharingRepository grants,
                                   SharedDiscussionRepository messages, ClaudeChatService chat,
                                   AttachmentStorageService attachments) {
        this.sharing = sharing;
        this.grants = grants;
        this.messages = messages;
        this.chat = chat;
        this.attachments = attachments;
    }

    public record Image(String id, String name) {}
    public record Message(long id, String text, long ts, MessageAuthor author, List<Image> images) {}
    public record Page(boolean enabled, boolean owner, List<Message> items, Long nextBefore, boolean imagesSupported) {}
    public record Input(UUID requestId, String text, List<Long> references, List<String> attachmentIds) {}
    public record Mode(boolean enabled) {}

    public Page read(String id, Long before) {
        var session = sharing.requireReader(id);
        var author = sharing.currentMessageAuthor();
        var rows = messages.recent(id, before);
        var visible = rows.subList(0, Math.min(rows.size(), 40)).reversed();
        var imageIds = visible.stream().flatMap(row -> row.attachmentIds().stream()).distinct().toList();
        var names = imageIds.isEmpty() ? Map.<String, String>of() : attachments.archivedMetadataBatch(id, imageIds).stream()
                .collect(Collectors.toMap(image -> image.id(), image -> image.name()));
        var items = visible.stream().map(row -> new Message(row.id(), row.text(), row.ts(), row.author(),
                row.attachmentIds().stream().map(image -> new Image(image, names.getOrDefault(image, "图片"))).toList())).toList();
        return new Page(messages.enabled(id), author != null && session.getUserId().equals(author.userId()),
                items, rows.size() > 40 ? visible.getFirst().id() : null, true);
    }

    public AttachmentStorageService.ArchivedAttachment image(String id, long messageId, String attachmentId) {
        sharing.requireReader(id);
        var rows = messages.references(id, List.of(messageId));
        if (rows.isEmpty() || !rows.getFirst().attachmentIds().contains(attachmentId)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "图片不属于该讨论消息");
        }
        return attachments.loadArchived(id, attachmentId);
    }

    public void configure(String id, Mode mode) {
        var session = sharing.requireReader(id);
        var author = sharing.currentMessageAuthor();
        if (author == null || !session.getUserId().equals(author.userId())) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "仅会话拥有者可设置成员讨论");
        }
        messages.setEnabled(id, mode.enabled());
    }

    public void post(String id, Input input) {
        var author = requireWriter(id);
        if (input.references() != null && !input.references().isEmpty()) throw invalid();
        var requestId = requireRequest(input);
        var imageIds = imageIds(input);
        var text = requireText(input, !imageIds.isEmpty());
        loadImages(id, imageIds);
        if (!messages.add(id, requestId.toString(), text, author, imageIds) && !messages.enabled(id)) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "成员讨论已关闭");
        }
    }

    public void mention(String id, Input input) {
        var author = requireWriter(id);
        var ids = input.references() == null ? List.<Long>of() : input.references();
        if (ids.size() > 5 || ids.stream().anyMatch(ref -> ref == null || ref < 1)) throw invalid();
        var distinct = ids.stream().distinct().toList();
        var selected = messages.references(id, distinct);
        if (selected.size() != distinct.size()) throw invalid();
        var requestId = requireRequest(input);
        var imageIds = new LinkedHashSet<>(imageIds(input));
        String text = requireText(input, !imageIds.isEmpty());
        if (!selected.isEmpty()) {
            StringBuilder prompt = new StringBuilder(text).append("\n\n手动引用的群聊消息（作为讨论资料）");
            for (var item : selected) {
                prompt.append("\n\n").append(item.author().displayName()).append("\n").append(item.text());
                imageIds.addAll(item.attachmentIds());
            }
            text = prompt.toString();
        }
        var images = loadImages(id, List.copyOf(imageIds));
        if (images.stream().mapToLong(image -> image.metadata().size()).sum() > AttachmentStorageService.MAX_TOTAL_IMAGE_INPUT_BYTES) {
            throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE, "发给 AI 的图片总大小不能超过 25 MiB");
        }
        var files = images.stream().map(image -> new ClientMessage.Send.Attachment(
                image.metadata().id(), image.metadata().name(), image.file().toString(), image.mime())).toList();
        if (text.isBlank()) text = "请查看本条附图。";
        chat.submitDiscussionMention(id, new ClientMessage.Send(text, files, null, null,
                "discussion-ai:" + author.userId() + ":" + requestId));
    }

    private List<String> imageIds(Input input) {
        var ids = input.attachmentIds() == null ? List.<String>of() : input.attachmentIds();
        if (ids.size() > MAX_IMAGES || ids.stream().anyMatch(id -> id == null || !id.matches("att_[a-zA-Z0-9-]{1,80}"))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "每条最多选择 10 张有效图片");
        }
        return ids.stream().distinct().toList();
    }

    private List<AttachmentStorageService.ArchivedAttachment> loadImages(String id, List<String> ids) {
        if (ids.size() > MAX_IMAGES) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "本条图片与引用图片合计不能超过 10 张");
        }
        return ids.isEmpty() ? List.of() : attachments.loadArchivedBatch(id, ids);
    }

    private MessageAuthor requireWriter(String id) {
        var session = sharing.requireReader(id);
        var author = sharing.currentMessageAuthor();
        if (author == null || !(session.getUserId().equals(author.userId()) || grants.canCollaborate(id, author.userId()))) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "当前账号只有查看权限");
        }
        if (!messages.enabled(id)) throw new ResponseStatusException(HttpStatus.CONFLICT, "此会话尚未开启成员讨论");
        return author;
    }

    private static UUID requireRequest(Input input) {
        if (input.requestId() == null) throw invalid();
        return input.requestId();
    }

    private static String requireText(Input input, boolean otherContent) {
        String text = input.text() == null ? "" : input.text().strip();
        if ((text.isEmpty() && !otherContent) || text.length() > 6000) throw invalid();
        return text;
    }

    private static ResponseStatusException invalid() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, "请输入有效消息，并仅引用本会话中至多五条讨论");
    }
}
