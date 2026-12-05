package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ClientMessage;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessageAuthor;
import com.exceptioncoder.toolbox.claudechat.repository.SessionSharingRepository;
import com.exceptioncoder.toolbox.claudechat.repository.SharedDiscussionRepository;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.UUID;

@Service
public class SharedDiscussionService {
    private final SessionSharingService sharing;
    private final SessionSharingRepository grants;
    private final SharedDiscussionRepository messages;
    private final ClaudeChatService chat;

    public SharedDiscussionService(SessionSharingService sharing, SessionSharingRepository grants,
                                   SharedDiscussionRepository messages, ClaudeChatService chat) {
        this.sharing = sharing;
        this.grants = grants;
        this.messages = messages;
        this.chat = chat;
    }

    public record Page(boolean enabled, boolean owner, List<SharedDiscussionRepository.Message> items, Long nextBefore) {}
    public record Input(UUID requestId, String text, List<Long> references) {}
    public record Mode(boolean enabled) {}

    public Page read(String id, Long before) {
        var session = sharing.requireReader(id);
        var author = sharing.currentMessageAuthor();
        var rows = messages.recent(id, before);
        var visible = rows.subList(0, Math.min(rows.size(), 40)).reversed();
        return new Page(messages.enabled(id), author != null && session.getUserId().equals(author.userId()),
                visible, rows.size() > 40 ? visible.getFirst().id() : null);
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
        if (!messages.add(id, requireRequest(input).toString(), requireText(input), author) && !messages.enabled(id)) {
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
        String text = requireText(input);
        if (!selected.isEmpty()) {
            StringBuilder prompt = new StringBuilder(text).append("\n\n手动引用的群聊消息（作为讨论资料）");
            for (var item : selected) {
                prompt.append("\n\n").append(item.author().displayName()).append("\n").append(item.text());
            }
            text = prompt.toString();
        }
        chat.submitDiscussionMention(id, new ClientMessage.Send(text, List.of(), null, null,
                "discussion-ai:" + author.userId() + ":" + requireRequest(input)));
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

    private static String requireText(Input input) {
        String text = input.text() == null ? "" : input.text().strip();
        if (text.isEmpty() || text.length() > 6000) throw invalid();
        return text;
    }

    private static ResponseStatusException invalid() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, "请输入有效消息，并仅引用本会话中至多五条讨论");
    }
}
