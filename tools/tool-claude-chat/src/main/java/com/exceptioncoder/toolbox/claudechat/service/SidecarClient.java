package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner;

import com.exceptioncoder.toolbox.claudechat.config.ClaudeChatProperties;
import com.exceptioncoder.toolbox.claudechat.api.dto.ClaudeSessionOptions;
import com.exceptioncoder.toolbox.claudechat.config.ClaudeChatWsProperties;
import com.exceptioncoder.toolbox.llm.observability.AgentRunMetadata;
import com.exceptioncoder.toolbox.llm.observability.TraceContext;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import jakarta.websocket.ContainerProvider;
import jakarta.websocket.WebSocketContainer;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.client.standard.StandardWebSocketClient;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.io.IOException;
import java.net.URI;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

/**
 * Java ↔ Node sidecar 的 WebSocket 客户端。
 *
 * 单条连接复用所有会话，靠消息里的 sessionId 路由。Node 侧事件经 {@link #listener}
 * 回调给 {@link ClaudeChatService}。连接断开（sidecar 崩溃）也通过 listener 上报。
 */
@Slf4j
@Component("claudeChatSidecarClient")
public class SidecarClient implements ReviewThreadForkGateway {
    @org.springframework.beans.factory.annotation.Autowired
    private ProjectSessionAccess projectSessionAccess;

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    private List<com.exceptioncoder.toolbox.llm.spi.AgentToolAssemblyProvider> toolAssemblyProviders = List.of();

    private final ClaudeChatProperties props;
    private final ClaudeChatWsProperties wsProps;
    private final ObjectMapper mapper;
    private final StandardWebSocketClient client;

    /** (sessionId|null, eventNode) -> 处理；sessionId 为 null 表示连接级事件（如断开） */
    private volatile BiConsumer<String, JsonNode> listener = (s, n) -> {};
    private volatile WebSocketSession session;
    private final Map<String, CompletableFuture<String>> pendingReviewForks = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<JsonNode>> pendingPlanReviews = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<JsonNode>> pendingSessionStateQueries = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<JsonNode>> pendingEngineCatalogQueries = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<JsonNode>> pendingConsultAccountQueries = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<JsonNode>> pendingDictationQueries = new ConcurrentHashMap<>();
    private final Map<String, Consumer<JsonNode>> dictationStreams = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<JsonNode>> pendingSubscriptionQuotaQueries = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<JsonNode>> pendingProjectRouteQueries = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<JsonNode>> pendingCodexDesktopQueries = new ConcurrentHashMap<>();
    /** 本实例已随 Spring 上下文停机；不得再建连、不得再上报断开 */
    private volatile boolean shuttingDown;
    private boolean sdkMaintenance;
    private Thread sdkMaintenanceOwner;
    private boolean sdkRecoveryBlocked;

    /** 与消息发送共用锁，阻止升级期间新工作进入旧运行时。 */
    public synchronized void beginSdkMaintenance() {
        if (sdkMaintenance) {
            throw new IllegalStateException("SDK 正在升级，请稍后重试");
        }
        sdkMaintenance = true;
        sdkMaintenanceOwner = Thread.currentThread();
    }

    /** 维护完成后允许重连和发送。 */
    public synchronized void endSdkMaintenance() {
        sdkMaintenance = false;
        sdkMaintenanceOwner = null;
    }

    /** 摘除旧连接，避免正常维护被上报为会话异常中断。 */
    public synchronized void disconnectForSdkUpgrade() {
        WebSocketSession previous = session;
        session = null;
        closeQuietly(previous);
    }

    synchronized void blockSdkRecovery() {
        sdkRecoveryBlocked = true;
        disconnectForSdkUpgrade();
    }

    /** 仅用于比对升级验收期间是否一直使用同一条已打开的连接。 */
    String sdkConnectionId() {
        WebSocketSession current = session;
        return current != null && current.isOpen() ? current.getId() : null;
    }

    public SidecarClient(ClaudeChatProperties props, ClaudeChatWsProperties wsProps, ObjectMapper mapper) {
        this.props = props;
        this.wsProps = wsProps;
        this.mapper = mapper;
        // 客户端接收缓冲默认过小，来自 sidecar 的大消息会超限被 1009 断连、确认丢失，调到可配置大值。
        WebSocketContainer container = ContainerProvider.getWebSocketContainer();
        container.setDefaultMaxTextMessageBufferSize(wsProps.getMaxMessageBytes());
        container.setDefaultMaxBinaryMessageBufferSize(wsProps.getMaxMessageBytes());
        this.client = new StandardWebSocketClient(container);
    }

    public void setListener(BiConsumer<String, JsonNode> listener) {
        this.listener = listener;
    }

    /** 幂等连接，带超时重试。需在 sidecar 进程已启动后调用。 */
    public synchronized void ensureConnected() throws IOException {
        if (props.getSidecarStartupError() != null && !props.getSidecarStartupError().isBlank()) {
            throw new IOException(props.getSidecarStartupError());
        }
        if (shuttingDown) {
            throw new IOException("sidecar 客户端已停机");
        }
        if (sdkRecoveryBlocked) {
            throw new IOException("SDK 恢复未完成，Sidecar 连接已暂停");
        }
        if (sdkMaintenance && sdkMaintenanceOwner != Thread.currentThread()) {
            throw new IOException("SDK 正在升级，请稍后重试");
        }
        if (session != null && session.isOpen()) {
            return;
        }
        // 旧连接不留：半开的连接会一直挂在 sidecar 上，其关闭回调还会误伤后来的新连接。
        // 先摘掉引用再关，免得自己触发的关闭又被当成一次「链路断开」上报。
        WebSocketSession stale = session;
        session = null;
        closeQuietly(stale);
        URI uri = URI.create("ws://127.0.0.1:" + props.getSidecarPort());
        long deadline = System.nanoTime() + props.getSidecarStartupTimeoutMs() * 1_000_000L;
        IOException last = null;
        while (System.nanoTime() < deadline) {
            var connection = client.execute(new ClientHandler(), uri.toString());
            try {
                WebSocketSession ws = connection.get(Math.max(1, deadline - System.nanoTime()), TimeUnit.NANOSECONDS);
                ws.setTextMessageSizeLimit(wsProps.getMaxMessageBytes());
                ws.setBinaryMessageSizeLimit(wsProps.getMaxMessageBytes());
                session = ws;
                log.info("[claude-chat] 已连接 sidecar {}", uri);
                return;
            } catch (InterruptedException e) {
                connection.whenComplete((late, error) -> closeQuietly(late));
                Thread.currentThread().interrupt();
                throw new IOException("连接 Sidecar 时被中断", e);
            } catch (Exception e) {
                connection.whenComplete((late, error) -> closeQuietly(late));
                last = new IOException("连接 sidecar 失败：" + e.getMessage(), e);
                sleep(300);
            }
        }
        throw last != null ? last : new IOException("连接 sidecar 超时");
    }

    /** 队列恢复只连接已监听的 Sidecar；单次有界，不启动或重启任何进程。 */
    public synchronized boolean connectQueueTransport() {
        if (isConnected()) return true;
        String startupError = props.getSidecarStartupError();
        if (shuttingDown || sdkMaintenance || sdkRecoveryBlocked || (startupError != null && !startupError.isBlank())) return false;
        var connection = client.execute(new ClientHandler(), "ws://127.0.0.1:" + props.getSidecarPort());
        try {
            WebSocketSession connected = connection.get(1_500L, TimeUnit.MILLISECONDS);
            connected.setTextMessageSizeLimit(wsProps.getMaxMessageBytes());
            connected.setBinaryMessageSizeLimit(wsProps.getMaxMessageBytes());
            session = connected;
            return true;
        } catch (Exception unavailable) {
            // 超时后迟到的连接仍需关闭，不能成为无人管理的额外观察者。
            connection.whenComplete((late, error) -> closeQuietly(late));
            if (unavailable instanceof InterruptedException) Thread.currentThread().interrupt();
            return false;
        }
    }

    /**
     * 随 Spring 上下文停机：断开连接并封死重连入口。
     *
     * <p>不做这一步，DevTools 热重启后旧上下文的本 bean 会连着不放、监听器照收事件、重连线程照跑，
     * 和新上下文抢同一个 sidecar —— 事件可能被投递到已经没有浏览器观察者的那一端，前端就永远等不到回复。
     */
    @PreDestroy
    public synchronized void shutdown() {
        shuttingDown = true;
        failPendingSessionStateQueries("sidecar客户端已停机");
        failPendingEngineCatalogQueries("sidecar客户端已停机");
        failPendingProjectRouteQueries("sidecar客户端已停机");
        WebSocketSession cur = session;
        session = null;
        closeQuietly(cur);
    }

    /** 当前生效的连接才代表链路状态；陈旧连接的事件不得改写 {@link #session} 或上报断开。 */
    private boolean isCurrent(WebSocketSession ws) {
        WebSocketSession cur = session;
        return cur != null && cur.getId().equals(ws.getId());
    }

    private static void closeQuietly(WebSocketSession ws) {
        if (ws == null) {
            return;
        }
        try {
            ws.close();
        } catch (Exception ignore) {
            // 关一条已经不用的连接，失败无所谓
        }
    }

    public boolean isConnected() {
        return session != null && session.isOpen();
    }

    public void startSession(String sessionId, String cwd, String model, String mode, String engine,
                             String apiBaseUrl, String authToken, String codexHome, boolean autoApprove,
                             String codexReasoningEffort, String codexSpeed, String toolPolicy) {
        startSession(sessionId, cwd, model, mode, engine, apiBaseUrl, authToken, codexHome, autoApprove,
                codexReasoningEffort, codexSpeed, toolPolicy, null);
    }

    public boolean startSession(String sessionId, String cwd, String model, String mode, String engine,
                             String apiBaseUrl, String authToken, String codexHome, boolean autoApprove,
                             String codexReasoningEffort, String codexSpeed, String toolPolicy,
                             List<String> consultEvidenceSystems) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("type", "start");
        m.put("sessionId", sessionId);
        m.put("cwd", nz(cwd));
        m.put("model", nz(model));
        m.put("mode", nz(mode));
        m.put("engine", nz(engine));
        m.put("apiBaseUrl", nz(apiBaseUrl));
        m.put("authToken", nz(authToken));
        m.put("codexHome", nz(codexHome));
        m.put("autoApprove", autoApprove);
        m.put("codexReasoningEffort", nz(codexReasoningEffort));
        m.put("codexSpeed", nz(codexSpeed));
        m.put("toolPolicy", nz(toolPolicy));
        m.put("consultEvidenceSystems", consultEvidenceSystems == null ? List.of() : consultEvidenceSystems);
        return send(m);
    }

    /**
     * 福利签收演示会话：cwd = 一次性副本根、固定 claude 引擎、demo=true（sidecar 据此走沙箱硬裁决并注入
     * welfare_db MCP）。demoApiBase 供 welfare_db 工具回灌后端执行受限 SQL。
     */
    public void startDemoSession(String sessionId, String cwd, String demoApiBase) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("type", "start");
        m.put("sessionId", sessionId);
        m.put("cwd", nz(cwd));
        m.put("model", "");
        m.put("mode", "bypassPermissions");
        m.put("engine", "claude");
        m.put("apiBaseUrl", "");
        m.put("authToken", "");
        m.put("demo", true);
        m.put("demoApiBase", nz(demoApiBase));
        send(m);
    }

    /**
     * 恢复会话。mode / autoApprove 必须一并回灌——sidecar 重建后 Session 是全新对象，权限模式会退回
     * default。以前只靠前端收到 ready 再补发 setMode 纠正，可一旦当时没有浏览器在线（用户切走页面、
     * 或后端自愈式 resume），模式就长期停在 default：本该全自动的会话又开始弹审批，弹了也没人看。
     */
    public void resumeSession(String sessionId, String sdkSessionId, String cwd, String engine,
                              String apiBaseUrl, String authToken, String codexHome,
                              String mode, boolean autoApprove, String model,
                               String codexReasoningEffort, String codexSpeed, String toolPolicy) {
        resumeSession(sessionId, sdkSessionId, cwd, engine, apiBaseUrl, authToken, codexHome, mode, autoApprove,
                model, codexReasoningEffort, codexSpeed, toolPolicy, null);
    }

    public void resumeSession(String sessionId, String sdkSessionId, String cwd, String engine,
                              String apiBaseUrl, String authToken, String codexHome,
                              String mode, boolean autoApprove, String model,
                              String codexReasoningEffort, String codexSpeed, String toolPolicy,
                              List<String> consultEvidenceSystems) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("type", "resume");
        m.put("sessionId", sessionId);
        m.put("sdkSessionId", nz(sdkSessionId));
        m.put("cwd", nz(cwd));
        m.put("engine", nz(engine));
        m.put("apiBaseUrl", nz(apiBaseUrl));
        m.put("authToken", nz(authToken));
        m.put("codexHome", nz(codexHome));
        m.put("mode", nz(mode));
        m.put("autoApprove", autoApprove);
        m.put("model", nz(model));
        m.put("codexReasoningEffort", nz(codexReasoningEffort));
        m.put("codexSpeed", nz(codexSpeed));
        m.put("toolPolicy", nz(toolPolicy));
        m.put("consultEvidenceSystems", consultEvidenceSystems == null ? List.of() : consultEvidenceSystems);
        send(m);
    }

    public void userMessage(String sessionId, String text, String developerInstructions) {
        userMessage(sessionId, text, developerInstructions, null, List.of(), null, null, null, List.of());
    }

    static final String TASK_COMPLETION_INSTRUCTIONS = """
            在本轮最后检查原请求，正常向用户说明实际结果、可核对的依据、仍未完成的事项和需由用户决定的内容。
            遇到需要用户确认的方案、范围或权限时，说明选项及影响并停在确认处。当前引擎有用户提问工具时优先用它等待明确回复。
            无法在原轮询问时使用待确认回执。不得把沉默、已有回复或历史授权当作本次方案已获批准。
            然后另起最后一行写一个机器可读的 HTML 注释，只能从以下四项选择其一：
            <!-- forge-task:answered --> 仅用于已回答完整的咨询、解释或只读调研。
            <!-- forge-task:completed --> 仅用于已执行全部明确要求，且可核对验收结果的任务。
            <!-- forge-task:incomplete --> 用于未完成、验证缺失或无法确认全部要求已实现。
            <!-- forge-task:confirmation_required --> 用于等待用户确认方案、范围或操作授权。
            注释单独一行，后面不加文字。只有已经明确授权的原任务才可继续执行。
            """;

    public void userMessage(String sessionId, String text, String developerInstructions,
                            TraceContext traceContext, AgentRunMetadata telemetry) {
        userMessage(sessionId, text, developerInstructions, null, List.of(), null, traceContext, telemetry, List.of());
    }

    public void userMessage(String sessionId, String text, String developerInstructions,
                            String sessionContext, List<String> additionalDirectories, String turnId,
                            TraceContext traceContext, AgentRunMetadata telemetry,
                            List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images) {
        userMessage(sessionId, text, developerInstructions, sessionContext, additionalDirectories, turnId,
                traceContext, telemetry, images, null);
    }

    public void userMessage(String sessionId, String text, String developerInstructions,
                            String sessionContext, List<String> additionalDirectories, String turnId,
                            TraceContext traceContext, AgentRunMetadata telemetry,
                            List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
                            String turnToolPolicy) {
        userMessage(sessionId, text, developerInstructions, sessionContext, additionalDirectories, turnId,
                traceContext, telemetry, images, turnToolPolicy, null);
    }

    public void userMessage(String sessionId, String text, String developerInstructions,
                            String sessionContext, List<String> additionalDirectories, String turnId,
                            TraceContext traceContext, AgentRunMetadata telemetry,
                            List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
                            String turnToolPolicy, String voiceCallId) {
        userMessage(sessionId, text, developerInstructions, sessionContext, additionalDirectories, turnId,
                traceContext, telemetry, images, turnToolPolicy, voiceCallId, null);
    }

    public void userMessage(String sessionId, String text, String developerInstructions,
                            String sessionContext, List<String> additionalDirectories, String turnId,
                            TraceContext traceContext, AgentRunMetadata telemetry,
                            List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
                            String turnToolPolicy, String voiceCallId, Map<String, Object> consultAccount) {
        userMessage(sessionId, text, developerInstructions, sessionContext, additionalDirectories, turnId,
                traceContext, telemetry, images, turnToolPolicy, voiceCallId, consultAccount, false);
    }

    public void userMessage(String sessionId, String text, String developerInstructions,
                            String sessionContext, List<String> additionalDirectories, String turnId,
                            TraceContext traceContext, AgentRunMetadata telemetry,
                            List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
                            String turnToolPolicy, String voiceCallId, Map<String, Object> consultAccount, boolean queueCheck) {
        userMessage(sessionId, text, developerInstructions, sessionContext, additionalDirectories, turnId,
                traceContext, telemetry, images, turnToolPolicy, voiceCallId, consultAccount, queueCheck, null);
    }

    public void userMessage(String sessionId, String text, String developerInstructions,
                            String sessionContext, List<String> additionalDirectories, String turnId,
                            TraceContext traceContext, AgentRunMetadata telemetry,
                            List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
                            String turnToolPolicy, String voiceCallId, Map<String, Object> consultAccount,
                            boolean queueCheck, ClaudeSessionOptions configuredClaudeOptions) {
        userMessage(sessionId, text, developerInstructions, sessionContext, additionalDirectories, turnId, traceContext,
                telemetry, images, turnToolPolicy, voiceCallId, consultAccount, queueCheck, configuredClaudeOptions, null, null);
    }

    void userMessage(String sessionId, String text, String developerInstructions,
                     String sessionContext, List<String> additionalDirectories, String turnId,
                     TraceContext traceContext, AgentRunMetadata telemetry,
                     List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
                     String turnToolPolicy, String voiceCallId, Map<String, Object> consultAccount,
                     boolean queueCheck, ClaudeSessionOptions configuredClaudeOptions, ConsultRuntimeCoordinator.BrowserInput browserInput,
                     String originalUserText) {
        userMessage(sessionId, text, developerInstructions, sessionContext, additionalDirectories, turnId, traceContext,
                telemetry, images, turnToolPolicy, voiceCallId, consultAccount, queueCheck, configuredClaudeOptions,
                browserInput, originalUserText, null);
    }

    void userMessage(String sessionId, String text, String developerInstructions,
                     String sessionContext, List<String> additionalDirectories, String turnId,
                     TraceContext traceContext, AgentRunMetadata telemetry,
                     List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
                     String turnToolPolicy, String voiceCallId, Map<String, Object> consultAccount,
                     boolean queueCheck, ClaudeSessionOptions configuredClaudeOptions, ConsultRuntimeCoordinator.BrowserInput browserInput,
                     String originalUserText, String expectedEngine) {
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "user");
        message.put("sessionId", sessionId);
        message.put("text", nz(text));
        if (expectedEngine != null) message.put("expectedEngine", expectedEngine);
        if (configuredClaudeOptions != null) message.put("claudeOptions", configuredClaudeOptions);
        if (queueCheck) message.put("queueCheck", true);
        if (consultAccount != null) message.put("consultAccount", consultAccount);
        if (voiceCallId != null) message.put("voiceCallId", voiceCallId);
        message.put("developerInstructions", nz(developerInstructions));
        if (TASK_COMPLETION_INSTRUCTIONS.equals(developerInstructions)) message.put("taskCompletionReceipt", true);
        message.put("sessionContext", nz(sessionContext));
        message.put("additionalDirectories", additionalDirectories == null ? List.of() : additionalDirectories);
        if (turnId != null && !turnId.isBlank()) message.put("turnId", turnId);
        if (images != null && !images.isEmpty()) {
            message.put("images", images.stream()
                    .map(image -> Map.of("mediaType", image.mimeType(), "data", image.base64Data()))
                    .toList());
        }
        if (turnToolPolicy != null && !turnToolPolicy.isBlank()) {
            message.put("turnToolPolicy", turnToolPolicy);
        }
        String followUpTarget = browserInput == null ? null : browserInput.followUpTarget();
        toolAssemblyProviders.stream().map(provider -> provider.resolve(sessionId, originalUserText, followUpTarget))
                .flatMap(Optional::stream)
                .findFirst().ifPresent(assembly -> {
                    var trustedAssembly = new java.util.LinkedHashMap<String, Object>();
                    trustedAssembly.put("tools", assembly.tools());
                    trustedAssembly.put("mcpServers", assembly.mcpServers());
                    trustedAssembly.put("runtimeSessionId", sessionId);
                    trustedAssembly.put("runtimeToken", assembly.runtimeToken());
                    trustedAssembly.put("managedWebAccount", assembly.managedWebAccount());
                    if (browserInput != null && consultAccount != null
                            && (!assembly.managedWebAccount() || assembly.publicBrowserFollowUp())
                            && assembly.tools().contains("browser_open_and_click") && assembly.mcpServers().contains("forge_browser")) {
                        trustedAssembly.put("browserUserRequest", browserInput.userRequest());
                        if (browserInput.previousUserRequest() != null) {
                            trustedAssembly.put("previousBrowserUserRequest", browserInput.previousUserRequest());
                        }
                        if (browserInput.currentPageUrl() != null) {
                            trustedAssembly.put("browserCurrentPageUrl", browserInput.currentPageUrl());
                        }
                    }
                    message.put("consultToolAssembly", trustedAssembly);
                    message.put("developerInstructions", assembly.instructions());
                });
        putTelemetry(message, traceContext, telemetry);
        if (!send(message)) throw new IllegalStateException("Sidecar 未确认接收，发送状态待核对，不能自动重发问题");
    }

    public Optional<JsonNode> inspectConsultAccount(String codexHome, String model, long timeoutMs) {
        String id = UUID.randomUUID().toString();
        var future = new CompletableFuture<JsonNode>();
        pendingConsultAccountQueries.put(id, future);
        try {
            if (!send(Map.of("type", "inspectConsultAccount", "requestId", id, "codexHome", codexHome, "model", model))) return Optional.empty();
            return Optional.of(future.get(timeoutMs, TimeUnit.MILLISECONDS));
        } catch (Exception error) {
            if (error instanceof InterruptedException) Thread.currentThread().interrupt();
            return Optional.empty();
        } finally { pendingConsultAccountQueries.remove(id); }
    }

    /** 独立听写不进入会话运行事件流，不启动或中断代码任务。音频只在内存中转发。 */
    public Optional<JsonNode> codexDictation(String codexHome, byte[] pcm) {
        String id = UUID.randomUUID().toString();
        var future = new CompletableFuture<JsonNode>();
        pendingDictationQueries.put(id, future);
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "codexDictation");
        message.put("requestId", id);
        message.put("codexHome", nz(codexHome));
        if (pcm != null) {
            message.put("audio", java.util.Base64.getEncoder().encodeToString(pcm));
        }
        try {
            if (!send(message)) return Optional.empty();
            return Optional.of(future.get(75, TimeUnit.SECONDS));
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return Optional.empty();
        } catch (Exception error) {
            log.warn("[claude-chat] Codex 听写未完成 request={}", id);
            return Optional.empty();
        } finally {
            pendingDictationQueries.remove(id);
        }
    }

    public boolean startDictationStream(String id, String codexHome, Consumer<JsonNode> onEvent) {
        dictationStreams.put(id, onEvent);
        boolean sent = false;
        try {
            sent = send(Map.of("type", "codexDictationStart", "requestId", id, "codexHome", codexHome));
            return sent;
        } finally {
            if (!sent) dictationStreams.remove(id);
        }
    }

    public boolean appendDictationStream(String id, byte[] pcm) {
        return dictationStreams.containsKey(id) && send(Map.of("type", "codexDictationAppend",
                "requestId", id, "audio", java.util.Base64.getEncoder().encodeToString(pcm)));
    }

    public boolean stopDictationStream(String id) {
        return dictationStreams.containsKey(id) && send(Map.of("type", "codexDictationStop", "requestId", id));
    }

    public void cancelDictationStream(String id) {
        if (dictationStreams.remove(id) != null) {
            send(Map.of("type", "codexDictationCancel", "requestId", id));
        }
    }

    /** 为下一次正常准入的轮次绑定瞬时语音协商。 */
    public boolean prepareVoice(String sessionId,
                               com.exceptioncoder.toolbox.claudechat.api.dto.VoiceOffer offer) {
        return send(Map.of("type", "voicePrepare", "sessionId", sessionId, "offer", offer));
    }

    /** 在同一原生线程上重新协商音频，不发送新的代码轮次。 */
    public boolean reconnectVoice(String sessionId,
                                 com.exceptioncoder.toolbox.claudechat.api.dto.VoiceOffer offer) {
        return send(Map.of("type", "voiceReconnect", "sessionId", sessionId, "offer", offer));
    }

    /** 语音停止与续租不改变代码任务的中断状态。 */
    public boolean controlVoice(String sessionId, String callId, String action) {
        return send(Map.of("type", "voiceControl", "sessionId", sessionId, "callId", callId, "action", action));
    }

    /** 将新输入追加到 Sidecar 中正在执行的官方 Codex turn。 */
    public boolean steer(String sessionId, String text) {
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "steer");
        message.put("sessionId", sessionId);
        message.put("text", nz(text));
        return send(message);
    }

    /** 转发权限/提问决策到 sidecar。返回 false=sidecar 未连/发送失败（决策未送达），调用方据此告知前端别误以为已批准。 */
    public boolean decision(String sessionId, String reqId, String behavior,
                            Object updatedInput, Object answers) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("type", "decision");
        m.put("sessionId", sessionId);
        m.put("reqId", reqId);
        m.put("behavior", behavior);
        m.put("updatedInput", updatedInput);
        m.put("answers", answers);
        return send(m);
    }

    /**
     * 请求 sidecar 中断当前轮。
     *
     * @return true 表示中断消息已写入 sidecar WebSocket；false 表示链路不可用，调用方不能假装中断成功
     */
    public boolean interrupt(String sessionId) {
        return interrupt(sessionId, null);
    }

    public boolean interrupt(String sessionId, String turnId) {
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "interrupt");
        message.put("sessionId", sessionId);
        if (turnId != null && !turnId.isBlank()) message.put("turnId", turnId);
        return send(message);
    }

    public boolean queryTurnState(String sessionId, String turnId) {
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "queryTurnState");
        message.put("sessionId", sessionId);
        if (turnId != null && !turnId.isBlank()) message.put("turnId", turnId);
        return send(message);
    }

    public JsonNode planReview(String sessionId, String requestId, String engine, String cwd, String prompt,
                               String codexHome, String apiBaseUrl, String authToken) throws Exception {
        var future = new CompletableFuture<JsonNode>();
        pendingPlanReviews.put(requestId, future);
        try {
            var message = new LinkedHashMap<String, Object>();
            message.put("type", "planReview"); message.put("sessionId", sessionId);
            message.put("requestId", requestId); message.put("engine", engine); message.put("cwd", cwd);
            message.put("prompt", prompt); message.put("codexHome", codexHome);
            message.put("apiBaseUrl", apiBaseUrl); message.put("authToken", authToken);
            if (!send(message)) throw new IllegalStateException("Sidecar 未连接");
            return future.get(200, TimeUnit.SECONDS);
        } finally {
            pendingPlanReviews.remove(requestId);
            cancelPlanReview(requestId);
        }
    }

    public void cancelPlanReview(String requestId) {
        send(Map.of("type", "cancelPlanReview", "requestId", requestId));
        var future = pendingPlanReviews.get(requestId);
        if (future != null) future.completeExceptionally(new IllegalStateException("评审已取消"));
    }

    /** 查询指定会话在Sidecar与Agent适配层的实时快照，超时返回空而不是猜测状态。 */
    public Optional<JsonNode> querySessionState(String sessionId, String turnId, long timeoutMs) {
        String requestId = UUID.randomUUID().toString();
        CompletableFuture<JsonNode> future = new CompletableFuture<>();
        pendingSessionStateQueries.put(requestId, future);
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "querySessionState");
        message.put("requestId", requestId);
        message.put("sessionId", sessionId);
        if (turnId != null && !turnId.isBlank()) {
            message.put("turnId", turnId);
        }
        if (!send(message)) {
            pendingSessionStateQueries.remove(requestId);
            return Optional.empty();
        }
        try {
            return Optional.of(future.get(timeoutMs, TimeUnit.MILLISECONDS));
        } catch (Exception error) {
            log.warn("[claude-chat] 查询Sidecar会话状态失败 session={} request={}",
                    sessionId, requestId, error);
            return Optional.empty();
        } finally {
            pendingSessionStateQueries.remove(requestId);
        }
    }

    /** 当前会话订阅额度只读查询；按请求独立等待，不缓存或混用其他账号。 */
    public Optional<JsonNode> querySubscriptionQuota(String codexHome, String model, long timeoutMs) {
        String requestId = UUID.randomUUID().toString();
        CompletableFuture<JsonNode> future = new CompletableFuture<>();
        pendingSubscriptionQuotaQueries.put(requestId, future);
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "querySubscriptionQuota");
        message.put("requestId", requestId);
        message.put("codexHome", nz(codexHome));
        message.put("model", nz(model));
        try {
            if (!send(message)) {
                return Optional.empty();
            }
            return Optional.of(future.get(timeoutMs, TimeUnit.MILLISECONDS).path("quota"));
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return Optional.empty();
        } catch (Exception error) {
            log.warn("[claude-chat] 订阅额度查询未完成 request={}", requestId);
            return Optional.empty();
        } finally {
            pendingSubscriptionQuotaQueries.remove(requestId);
        }
    }

    /** 只读 Codex 原生项目/会话目录，按请求关联返回，不接入运行会话事件流。 */
    public Optional<JsonNode> queryCodexDesktop(String home, String kind, String cursor, String projectId) {
        String requestId = UUID.randomUUID().toString();
        CompletableFuture<JsonNode> future = new CompletableFuture<>();
        pendingCodexDesktopQueries.put(requestId, future);
        try {
            if (!send(Map.of("type", "queryCodexDesktop", "requestId", requestId,
                    "codexHome", home, "kind", kind, "cursor", nz(cursor), "projectId", nz(projectId)))) {
                return Optional.empty();
            }
            return Optional.of(future.get(45, TimeUnit.SECONDS));
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return Optional.empty();
        } catch (Exception error) {
            log.warn("[claude-chat] Codex 目录查询未完成 request={}", requestId);
            return Optional.empty();
        } finally {
            pendingCodexDesktopQueries.remove(requestId);
        }
    }

    /** 查询 Sidecar 权威引擎目录；失败或超时返回空，不在 Java 侧猜测实验引擎状态。 */
    public Optional<JsonNode> queryEngineCatalog(boolean refresh, long timeoutMs) {
        String requestId = UUID.randomUUID().toString();
        CompletableFuture<JsonNode> future = new CompletableFuture<>();
        pendingEngineCatalogQueries.put(requestId, future);
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "queryEngineCatalog");
        message.put("requestId", requestId);
        message.put("refresh", refresh);
        if (!send(message)) {
            pendingEngineCatalogQueries.remove(requestId);
            return Optional.empty();
        }
        try {
            return Optional.of(future.get(timeoutMs, TimeUnit.MILLISECONDS));
        } catch (Exception error) {
            log.warn("[claude-chat] 查询Sidecar引擎目录失败 request={}", requestId, error);
            return Optional.empty();
        } finally {
            pendingEngineCatalogQueries.remove(requestId);
        }
    }

    /** 使用 Sidecar 实际咨询路由函数核验目标系统和只读 MCP Tool。 */
    public Optional<JsonNode> inspectSystemRoute(String cwd, List<String> evidenceSystems, long timeoutMs) {
        String requestId = UUID.randomUUID().toString();
        CompletableFuture<JsonNode> future = new CompletableFuture<>();
        pendingProjectRouteQueries.put(requestId, future);
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("type", "inspectSystemRoute");
        message.put("requestId", requestId);
        message.put("cwd", nz(cwd));
        message.put("evidenceSystems", evidenceSystems == null ? List.of() : evidenceSystems);
        if (!send(message)) {
            pendingProjectRouteQueries.remove(requestId);
            return Optional.empty();
        }
        try {
            return Optional.of(future.get(timeoutMs, TimeUnit.MILLISECONDS));
        } catch (Exception error) {
            log.warn("[claude-chat] 查询Sidecar项目路由失败 request={}", requestId, error);
            return Optional.empty();
        } finally {
            pendingProjectRouteQueries.remove(requestId);
        }
    }

    public void setMode(String sessionId, String mode) {
        send(Map.of("type", "setMode", "sessionId", sessionId, "mode", nz(mode)));
    }

    /** 同步「弹窗自动允许」：由 sidecar 内同步裁决，不依赖浏览器在线。 */
    public void setAutoApprove(String sessionId, boolean autoApprove) {
        send(Map.of("type", "setAutoApprove", "sessionId", sessionId, "autoApprove", autoApprove));
    }

    public void setModel(String sessionId, String model) {
        send(Map.of("type", "setModel", "sessionId", sessionId, "model", nz(model)));
    }

    /** 主动同步模型清单：让 sidecar 重新询问 claude 二进制并回发最新 models。 */
    public void refreshModels(String sessionId) {
        send(Map.of("type", "refreshModels", "sessionId", sessionId));
    }

    /** 主动重发当前会话能力清单。 */
    public void refreshCapabilities(String sessionId) {
        send(Map.of("type", "refreshCapabilities", "sessionId", sessionId));
    }

    public void setCodexOptions(String sessionId, String reasoningEffort, String speed) {
        send(Map.of("type", "setCodexOptions", "sessionId", sessionId,
                "reasoningEffort", nz(reasoningEffort), "speed", nz(speed)));
    }

    /**
     * 会话内切引擎：sidecar 置新 engine 并把 sdkSessionId 设为 Java 提供的目标句柄
     * （切回曾用引擎为其原生句柄、首次为空＝起新会话）。Java 持久化映射、是权威源。
     */
    public boolean switchEngine(String sessionId, String engine, String sdkSessionId,
                             String apiBaseUrl, String authToken) {
        return send(Map.of("type", "switchEngine", "sessionId", sessionId,
                "engine", nz(engine), "sdkSessionId", nz(sdkSessionId),
                "apiBaseUrl", nz(apiBaseUrl), "authToken", nz(authToken)));
    }

    public boolean prepareEngineHandoff(String sessionId, String requestId, String engine, String nativeId, String prompt,
                                        String cwd, String codexHome, String apiBaseUrl, String authToken) {
        return send(Map.of("type", "prepareEngineHandoff", "sessionId", sessionId,
                "requestId", requestId, "engine", engine, "sdkSessionId", nz(nativeId), "prompt", prompt,
                "source", Map.of("cwd", cwd, "codexHome", nz(codexHome),
                        "apiBaseUrl", nz(apiBaseUrl), "authToken", nz(authToken))));
    }

    public boolean activateEngineHandoff(String sessionId, String engine, String nativeId, String apiBaseUrl, String authToken,
                                         String cwd, String codexHome, String mode, boolean autoApprove,
                                         String reasoningEffort, String speed) {
        return send(Map.of("type", "switchEngine", "sessionId", sessionId,
                "engine", engine, "sdkSessionId", nativeId, "apiBaseUrl", nz(apiBaseUrl),
                "authToken", nz(authToken), "handoffConfirmed", true,
                "activation", Map.of("cwd", cwd, "codexHome", nz(codexHome), "mode", nz(mode),
                        "autoApprove", autoApprove, "reasoningEffort", nz(reasoningEffort), "speed", nz(speed))));
    }

    public boolean selectMultiEngine(String sessionId, String requestId, String engine, String nativeId,
                                     String cwd, String codexHome, String mode, boolean autoApprove,
                                     String reasoningEffort, String speed) {
        return send(Map.of("type", "selectMultiEngine", "sessionId", sessionId,
                "requestId", requestId, "engine", engine, "sdkSessionId", nz(nativeId),
                "activation", Map.of("cwd", cwd, "codexHome", nz(codexHome), "mode", nz(mode),
                        "autoApprove", autoApprove, "reasoningEffort", nz(reasoningEffort), "speed", nz(speed))));
    }

    /** 会话内切服务商：仅透传 apiBaseUrl/authToken，sidecar 就地更新、下一轮生效（空 baseUrl＝官方）。 */
    public void switchProvider(String sessionId, String apiBaseUrl, String authToken) {
        send(Map.of("type", "switchProvider", "sessionId", sessionId,
                "apiBaseUrl", nz(apiBaseUrl), "authToken", nz(authToken)));
    }

    public void forkSession(String sessionId, String upToMessageId) {
        send(Map.of("type", "forkSession", "sessionId", sessionId, "upToMessageId", nz(upToMessageId)));
    }

    /** 一次性无状态生成（高质量简历优化用）。sessionId 约定以 {@code oneshot:} 前缀，事件由 AgentOneShotService 收。 */
    /** 一次性生成；engine 为 claude 或 codex。 */
    public void oneShot(String sessionId, String systemPrompt, String userPrompt, String model, String engine,
                        java.util.List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images) {
        var request = new com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ExecutionRequest(
                systemPrompt, userPrompt, null, model, engine,
                null, null, null, null, null, null);
        oneShot(sessionId, request, engine, images);
    }

    @Override
    public String forkForReview(String sourceThreadId, String lastTurnId, String codexHome, String reviewCwd) {
        String requestId = UUID.randomUUID().toString();
        CompletableFuture<String> future = new CompletableFuture<>();
        pendingReviewForks.put(requestId, future);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("type", "forkReviewThread");
        payload.put("requestId", requestId);
        payload.put("sourceThreadId", sourceThreadId);
        payload.put("lastTurnId", nz(lastTurnId));
        payload.put("codexHome", nz(codexHome));
        payload.put("reviewCwd", nz(reviewCwd));
        if (!send(payload)) {
            pendingReviewForks.remove(requestId);
            throw new IllegalStateException("Sidecar 未连接，无法创建完整上下文评审");
        }
        try {
            return future.get(30, TimeUnit.SECONDS);
        } catch (Exception e) {
            throw new IllegalStateException("创建 Codex 完整上下文评审失败：" + e.getMessage(), e);
        } finally {
            pendingReviewForks.remove(requestId);
        }
    }

    /** 按指定执行配置发起独立的一次性任务。 */
    public void oneShot(String sessionId,
                        com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ExecutionRequest request,
                        String normalizedEngine,
                        java.util.List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images) {
        oneShot(sessionId, request, normalizedEngine, images, null, null);
    }

    public void oneShot(String sessionId,
                        com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ExecutionRequest request,
                        String normalizedEngine,
                        java.util.List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
                        TraceContext traceContext,
                        AgentRunMetadata telemetry) {
        sendOneShot(sessionId, request, normalizedEngine, images, traceContext, telemetry, null);
    }

    public void conversationTurn(String sessionId,
            com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ExecutionRequest request,
            java.util.List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
            TraceContext traceContext, AgentRunMetadata telemetry,
            com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.Conversation conversation) {
        sendOneShot(sessionId, request, "codex", images, traceContext, telemetry, conversation);
    }

    private void sendOneShot(String sessionId,
            com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ExecutionRequest request,
            String normalizedEngine,
            java.util.List<com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput> images,
            TraceContext traceContext, AgentRunMetadata telemetry,
            com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.Conversation conversation) {
        Map<String, Object> payload = new LinkedHashMap<>();
        // Older sidecars must ignore this request instead of executing it with their default tool policy.
        payload.put("type", AgentOneShotRunner.TOOL_POLICY_CONNECT_TEXT.equals(request.toolPolicy())
                ? "vibeConnectInput" : "oneShot");
        payload.put("sessionId", sessionId);
        payload.put("systemPrompt", nz(request.systemPrompt()));
        payload.put("userPrompt", nz(request.userPrompt()));
        payload.put("cwd", nz(request.cwd()));
        payload.put("model", nz(request.model()));
        payload.put("engine", nz(normalizedEngine));
        payload.put("reasoningEffort", nz(request.reasoningEffort()));
        payload.put("speed", nz(request.speed()));
        payload.put("apiBaseUrl", nz(request.apiBaseUrl()));
        payload.put("authToken", nz(request.authToken()));
        payload.put("codexHome", nz(request.codexHome()));
        payload.put("toolPolicy", nz(request.toolPolicy()));
        if (request.outputSchema() != null) payload.put("outputSchema", request.outputSchema());
        if (request.consultSource() != null) {
            payload.put("consultSource", request.consultSource());
        }
        if (conversation != null) {
            payload.put("conversation", conversation);
        }
        putTelemetry(payload, traceContext, telemetry);
        if (images != null && !images.isEmpty()) {
            payload.put("images", images.stream()
                    .map(img -> Map.of("mediaType", img.mimeType(), "data", img.base64Data()))
                    .toList());
        }
        if (!send(payload)) {
            throw new IllegalStateException("分析请求未发送至 sidecar");
        }
    }

    private static void putTelemetry(Map<String, Object> payload, TraceContext traceContext,
                                     AgentRunMetadata telemetry) {
        if (traceContext != null && traceContext.valid()) {
            Map<String, Object> context = new LinkedHashMap<>();
            context.put("traceparent", traceContext.traceparent());
            if (traceContext.tracestate() != null) {
                context.put("tracestate", traceContext.tracestate());
            }
            payload.put("traceContext", context);
        }
        if (telemetry != null) {
            Map<String, Object> metadata = new LinkedHashMap<>();
            metadata.put("scope", nz(telemetry.scope()));
            metadata.put("correlationId", nz(telemetry.correlationId()));
            if (telemetry.turnIndex() != null) {
                metadata.put("turnIndex", telemetry.turnIndex());
            }
            metadata.put("engine", nz(telemetry.engine()));
            metadata.put("model", nz(telemetry.model()));
            metadata.put("attributes", telemetry.attributes());
            payload.put("telemetry", metadata);
        }
    }

    /** 发送一条消息到 sidecar。返回是否真正发出（未连接/异常返回 false，供决策类消息据此回告前端）。 */
    private synchronized boolean send(Map<String, ?> payload) {
        if (projectSessionAccess != null) projectSessionAccess.check(payload);
        if (sdkMaintenance && Thread.currentThread() != sdkMaintenanceOwner) {
            throw new IllegalStateException("SDK 正在升级，请完成后重试当前操作");
        }
        if (session == null || !session.isOpen()) {
            log.warn("[claude-chat] sidecar 未连接，丢弃消息 type={}", payload.get("type"));
            return false;
        }
        try {
            session.sendMessage(new TextMessage(mapper.writeValueAsString(payload)));
            return true;
        } catch (IOException e) {
            log.warn("[claude-chat] 发送到 sidecar 失败：{}", e.getMessage());
            return false;
        }
    }

    /** 连接失效时结束全部同步查询，避免调用线程等待到各自超时。 */
    private void failPendingSessionStateQueries(String message) {
        IllegalStateException error = new IllegalStateException(message);
        pendingSessionStateQueries.values().forEach(future -> future.completeExceptionally(error));
        pendingSessionStateQueries.clear();
    }

    /** 连接失效时结束全部引擎目录查询，避免请求线程等待到超时。 */
    private void failPendingEngineCatalogQueries(String message) {
        IllegalStateException error = new IllegalStateException(message);
        pendingPlanReviews.values().forEach(future -> future.completeExceptionally(error));
        pendingPlanReviews.clear();
        pendingConsultAccountQueries.values().forEach(future -> future.completeExceptionally(error));
        pendingConsultAccountQueries.clear();
        pendingDictationQueries.values().forEach(future -> future.completeExceptionally(error));
        pendingDictationQueries.clear();
        var streamError = mapper.createObjectNode().put("event", "error").put("error", "听写服务已断开，请重新录音");
        dictationStreams.forEach((id, consumer) -> {
            if (dictationStreams.remove(id, consumer)) consumer.accept(streamError);
        });
        pendingEngineCatalogQueries.values().forEach(future -> future.completeExceptionally(error));
        pendingEngineCatalogQueries.clear();
        pendingSubscriptionQuotaQueries.values().forEach(future -> future.completeExceptionally(error));
        pendingSubscriptionQuotaQueries.clear();
        pendingCodexDesktopQueries.values().forEach(future -> future.completeExceptionally(error));
        pendingCodexDesktopQueries.clear();
    }

    private void failPendingProjectRouteQueries(String message) {
        IllegalStateException error = new IllegalStateException(message);
        pendingProjectRouteQueries.values().forEach(future -> future.completeExceptionally(error));
        pendingProjectRouteQueries.clear();
    }

    private class ClientHandler extends TextWebSocketHandler {
        @Override
        protected void handleTextMessage(WebSocketSession ws, TextMessage message) {
            if (!isCurrent(ws)) {
                return;
            }
            try {
                JsonNode node = mapper.readTree(message.getPayload());
                if ("planReviewResult".equals(node.path("type").asText())) {
                    var future = pendingPlanReviews.get(node.path("requestId").asText());
                    if (future != null) future.complete(node);
                    return;
                }
                if ("reviewForked".equals(node.path("type").asText())) {
                    String requestId = node.path("requestId").asText();
                    CompletableFuture<String> future = pendingReviewForks.get(requestId);
                    if (future != null) {
                        if (node.hasNonNull("error")) future.completeExceptionally(new IllegalStateException(node.path("error").asText()));
                        else future.complete(node.path("sdkSessionId").asText());
                    }
                    return;
                }
                if ("sessionState".equals(node.path("type").asText())) {
                    String requestId = node.path("requestId").asText();
                    CompletableFuture<JsonNode> future = pendingSessionStateQueries.get(requestId);
                    if (future != null) {
                        future.complete(node);
                    }
                    return;
                }
                if ("subscriptionQuota".equals(node.path("type").asText())) {
                    CompletableFuture<JsonNode> future = pendingSubscriptionQuotaQueries.get(node.path("requestId").asText());
                    if (future != null) {
                        future.complete(node);
                    }
                    return;
                }
                if ("codexDesktopPage".equals(node.path("type").asText())) {
                    CompletableFuture<JsonNode> future = pendingCodexDesktopQueries.get(node.path("requestId").asText());
                    if (future != null) future.complete(node);
                    return;
                }
                if ("engineCatalog".equals(node.path("type").asText())) {
                    String requestId = node.path("requestId").asText();
                    CompletableFuture<JsonNode> future = pendingEngineCatalogQueries.get(requestId);
                    if (future != null) {
                        future.complete(node);
                    }
                    return;
                }
                if ("consultAccountInspection".equals(node.path("type").asText())) {
                    var future = pendingConsultAccountQueries.get(node.path("requestId").asText());
                    if (future != null) future.complete(node);
                    return;
                }
                if ("codexDictationResult".equals(node.path("type").asText())) {
                    var future = pendingDictationQueries.get(node.path("requestId").asText());
                    if (future != null) future.complete(node);
                    return;
                }
                if ("codexDictationEvent".equals(node.path("type").asText())) {
                    String id = node.path("requestId").asText();
                    String event = node.path("event").asText();
                    var consumer = ("final".equals(event) || "error".equals(event))
                            ? dictationStreams.remove(id) : dictationStreams.get(id);
                    if (consumer != null) consumer.accept(node);
                    return;
                }
                if ("systemRouteInspection".equals(node.path("type").asText())) {
                    String requestId = node.path("requestId").asText();
                    CompletableFuture<JsonNode> future = pendingProjectRouteQueries.get(requestId);
                    if (future != null) {
                        future.complete(node);
                    }
                    return;
                }
                String sessionId = node.path("sessionId").asText(null);
                listener.accept(sessionId, node);
            } catch (Exception e) {
                log.warn("[claude-chat] 解析 sidecar 消息失败：{}", e.getMessage());
            }
        }

        @Override
        public void afterConnectionClosed(WebSocketSession ws, CloseStatus status) {
            if (shuttingDown) {
                return;
            }
            if (!isCurrent(ws)) {
                // 陈旧连接的收尾：链路已由新连接接管，据此上报断开会把一次断开放大成多轮重连
                log.debug("[claude-chat] 陈旧 sidecar 连接关闭，忽略：{}", status);
                return;
            }
            failPendingSessionStateQueries("sidecar连接已关闭");
            failPendingEngineCatalogQueries("sidecar连接已关闭");
            failPendingProjectRouteQueries("sidecar连接已关闭");
            log.warn("[claude-chat] 与 sidecar 的连接已关闭：{}", status);
            session = null;
            // 连接级事件：任务可能仍在执行，由service核对快照后恢复，不将断线等同任务停止。
            listener.accept(null, null);
        }
    }

    private static String nz(String s) {
        return s == null ? "" : s;
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
