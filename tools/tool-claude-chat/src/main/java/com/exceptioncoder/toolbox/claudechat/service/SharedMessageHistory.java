package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.ChatMessageView;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessagePage;
import com.exceptioncoder.toolbox.claudechat.repository.SharedMessageAuthorRepository;
import org.springframework.stereotype.Component;

import java.util.Objects;

/** Joins independently stored author metadata to exact native message identities. */
@Component
public class SharedMessageHistory {
    private final SharedMessageAuthorRepository authors;

    public SharedMessageHistory(SharedMessageAuthorRepository authors) {
        this.authors = authors;
    }

    public MessagePage attachAuthors(String sessionId, MessagePage page) {
        var keys = page.items().stream().map(ChatMessageView::nativeUserKey).filter(Objects::nonNull).distinct().toList();
        var matches = authors.findByNativeKeys(sessionId, keys);
        if (matches.isEmpty()) return page;
        var items = page.items().stream().map(item -> {
            if (item.nativeUserKey() == null) return item;
            var match = matches.get(item.nativeUserKey());
            return match == null ? item : item.withAuthor(match.author(), match.messageId());
        }).toList();
        return new MessagePage(items, page.nextBefore(), page.transcriptMissing(), page.nextCursor(), page.historyGap());
    }
}
