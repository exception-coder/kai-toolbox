package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner;
import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ExecutionRequest;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeoutException;

/** Runs text turns with context confined to API-issued sessions. */
@Service
public class VibeConnectService {
    private static final String TEXT = "text";
    private static final String SESSION_PREFIX = "vc_";
    private static final Set<String> TEXT_ENGINES = Set.of("claude", "codex");
    private static final int MAX_CHARS = 8_000;
    private static final int HISTORY_TURNS = 4;
    private static final int MAX_SESSIONS = 128;
    private static final int MAX_ACTIVE_TURNS = 4;
    private static final long IDLE_NANOS = Duration.ofMinutes(30).toNanos();
    private static final String SYSTEM_PROMPT = """
            Reply to the current message in the JSON input. `history` contains the most recent turns.
            Use it as conversation context. Return only the answer to the current message.
            """;

    private final AgentOneShotRunner runner;
    private final ObjectMapper json;
    private final Map<String, Session> sessions = new HashMap<>();
    private int activeTurns;

    public VibeConnectService(AgentOneShotRunner runner, ObjectMapper json) {
        this.runner = runner;
        this.json = json;
    }

    public List<Capability> capabilities() {
        return runner.supportedEngines().stream().filter(TEXT_ENGINES::contains).sorted()
                .map(engine -> new Capability(engine, TEXT)).toList();
    }

    public Answer turn(String sessionId, String engine, String capability, String message) {
        if (engine == null || !TEXT_ENGINES.contains(engine) || !runner.supportedEngines().contains(engine)
                || !TEXT.equals(capability)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "不支持的引擎或能力");
        }
        if (message == null || message.isBlank() || message.length() > MAX_CHARS) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "message 必须为 1 至 8000 个字符的非空文本");
        }

        boolean newSession = sessionId == null;
        String id = newSession ? SESSION_PREFIX + UUID.randomUUID() : sessionId;
        Session session = acquire(id, engine, newSession);
        String answer = null;
        try {
            String input = json.valueToTree(new TurnInput(List.copyOf(session.history), message)).toString();
            String text = execute(engine, input);
            if (text == null || text.isBlank()) {
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "引擎未返回答复");
            }
            answer = text;
            return new Answer(id, engine, capability, answer);
        } finally {
            release(id, session, newSession, message, answer);
        }
    }

    private String execute(String engine, String input) {
        Path workspace = null;
        try {
            workspace = Files.createTempDirectory("forge-vibe-connect-");
            return runner.runOnce(new ExecutionRequest(SYSTEM_PROMPT, input, workspace.toString(), null, engine,
                    null, null, null, null, null, AgentOneShotRunner.TOOL_POLICY_CONNECT_TEXT));
        } catch (IOException | RuntimeException e) {
            if (e.getCause() instanceof TimeoutException) {
                throw new ResponseStatusException(HttpStatus.GATEWAY_TIMEOUT, "等待引擎答复超时");
            }
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "引擎执行失败");
        } finally {
            if (workspace != null) {
                try {
                    Files.deleteIfExists(workspace);
                } catch (IOException ignored) {
                    // The runtime can still be closing after cancellation. Never recursively delete its files.
                }
            }
        }
    }

    private synchronized Session acquire(String id, String engine, boolean newSession) {
        long now = System.nanoTime();
        sessions.values().removeIf(session -> !session.active && now - session.lastUsed >= IDLE_NANOS);
        Session session = newSession ? new Session(engine) : sessions.get(id);
        if (session == null) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "会话不存在或已过期");
        }
        if (!engine.equals(session.engine) || session.active) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "会话引擎已固定，且每次只允许执行一轮");
        }
        if ((newSession && sessions.size() >= MAX_SESSIONS) || activeTurns >= MAX_ACTIVE_TURNS) {
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS, "直连接口当前已满，请稍后再试");
        }
        if (newSession) {
            sessions.put(id, session);
        }
        session.active = true;
        activeTurns++;
        return session;
    }

    private synchronized void release(String id, Session session, boolean newSession, String message, String answer) {
        if (answer != null) {
            if (session.history.size() == HISTORY_TURNS) {
                session.history.removeFirst();
            }
            session.history.addLast(new Exchange(message, answer.substring(0, Math.min(answer.length(), MAX_CHARS))));
            session.lastUsed = System.nanoTime();
        } else if (newSession) {
            sessions.remove(id);
        }
        session.active = false;
        activeTurns--;
    }

    public record Capability(String engine, String capability) {}

    public record Answer(String sessionId, String engine, String capability, String text) {}

    private record TurnInput(List<Exchange> history, String message) {}

    private record Exchange(String user, String assistant) {}

    private static final class Session {
        private final String engine;
        private final Deque<Exchange> history = new ArrayDeque<>();
        private long lastUsed;
        private boolean active;

        private Session(String engine) {
            this.engine = engine;
        }
    }
}
