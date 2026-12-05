package com.exceptioncoder.toolbox.claudechat.service;

import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Short-lived viewing state, with one entry per authenticated account and conversation. */
@Component
public class SharedSessionPresence {
    static final long LEASE_MILLIS = 35_000;
    private final Map<String, Map<Long, Long>> sessions = new HashMap<>();

    synchronized List<Long> touch(String sessionId, long userId, long now) {
        sessions.values().removeIf(accounts -> {
            accounts.values().removeIf(expiry -> expiry <= now);
            return accounts.isEmpty();
        });
        var accounts = sessions.computeIfAbsent(sessionId, ignored -> new HashMap<>());
        accounts.put(userId, now + LEASE_MILLIS);
        return accounts.keySet().stream().sorted().toList();
    }

    @EventListener
    synchronized void revoke(SessionSharingService.SharedAccessRevoked event) {
        var accounts = sessions.get(event.sessionId());
        if (accounts != null) {
            accounts.remove(event.userId());
            if (accounts.isEmpty()) {
                sessions.remove(event.sessionId());
            }
        }
    }
}
