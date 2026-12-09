package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.config.ClaudeChatProperties;
import com.exceptioncoder.toolbox.llm.observability.AgentRunMetadata;
import com.exceptioncoder.toolbox.llm.observability.AgentSpan;
import com.exceptioncoder.toolbox.llm.observability.AgentTelemetry;
import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner;
import com.fasterxml.jackson.databind.JsonNode;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;

/**
 * 复用 claude-chat 的 sidecar 跑「一次性 Agent 任务」：给定 system+user prompt，
 * 经 Claude 或 Codex 引擎执行，逐片回吐文本并在结束返回全文。
 *
 * <p>不建持久会话；调用方可通过 {@link ExecutionRequest} 指定工作目录和受限工具策略。
 * requestId 以 {@code oneshot:} 前缀，由 {@link ClaudeChatService#onSidecarEvent} 分发到本服务的 {@link #handle}。
 */
@Slf4j
@Service
public class AgentOneShotService implements AgentOneShotRunner {

    private static final String PREFIX = "oneshot:";
    private static final Set<String> SUPPORTED_ENGINES = Set.of(DEFAULT_ENGINE, "codex");
    static final Set<String> CONNECT_ENGINES = Set.of("claude", "codex", "pi", "copilot", "deepseekHarness",
            "zcode", "hermes", "qwen", "opencode");
    private static final long CONNECT_TIMEOUT_MS = TimeUnit.MINUTES.toMillis(2);

    private final SidecarProcessRegistry processRegistry;
    private final SidecarClient sidecar;
    private final ClaudeChatProperties props;
    private final AgentTelemetry telemetry;
    private final AgentWorkAdmissionGate admissionGate;
    private final CodexModelCatalogService modelCatalog;
    private final Map<String, Call> calls = new ConcurrentHashMap<>();

    public AgentOneShotService(SidecarProcessRegistry processRegistry, SidecarClient sidecar,
                               ClaudeChatProperties props, AgentTelemetry telemetry,
                               AgentWorkAdmissionGate admissionGate, CodexModelCatalogService modelCatalog) {
        this.processRegistry = processRegistry;
        this.sidecar = sidecar;
        this.props = props;
        this.telemetry = telemetry;
        this.admissionGate = admissionGate;
        this.modelCatalog = modelCatalog;
    }

    @Override
    public Set<String> supportedEngines() {
        return SUPPORTED_ENGINES;
    }

    /** 阻塞跑一次，返回完整文本。 */
    public String runOnce(String systemPrompt, String userPrompt, String model, String engine) {
        return execute(new ExecutionRequest(systemPrompt, userPrompt, null, model, engine,
                null, null, null, null, null, null), null, null);
    }

    /** 按调用方提供的会话配置执行独立的一次性任务。 */
    @Override
    public String runOnce(ExecutionRequest request) {
        return executeObserved(request, null, null).text();
    }

    @Override
    public ObservedResult runObserved(ExecutionRequest request) {
        return executeObserved(request, null, null);
    }

    @Override
    public String runManaged(ExecutionRequest request, String executionId) {
        return executeObserved(request, null, null, managedId(executionId)).text();
    }

    @Override
    public boolean supportsManagedImages(ExecutionRequest request) {
        return "codex".equals(request.engine()) && modelCatalog.supportsImages(request.codexHome(), request.model());
    }

    @Override
    public String runManaged(ExecutionRequest request, String executionId, List<ImageInput> images) {
        if (images == null || images.isEmpty()) return runManaged(request, executionId);
        if (!supportsManagedImages(request)) throw new UnsupportedOperationException("所选模型未声明图片输入能力");
        return executeObserved(request, null, List.copyOf(images), managedId(executionId)).text();
    }

    @Override
    public boolean cancelManaged(String executionId) {
        String id = managedId(executionId);
        if (!calls.containsKey(id)) return false;
        return sidecar.interrupt(id);
    }

    @Override
    public String runConversation(ExecutionRequest request, String executionId, Conversation conversation,
            List<ImageInput> images, Consumer<String> onThreadId) {
        if (!"codex".equals(request.engine()) || !(TOOL_POLICY_DISABLED.equals(request.toolPolicy())
                || TOOL_POLICY_CONSULT_READONLY.equals(request.toolPolicy()) && request.consultSource() != null)) {
            throw new IllegalArgumentException("实施答疑会话需要受管 Codex 分析配置");
        }
        if (!images.isEmpty() && !supportsManagedImages(request)) {
            throw new UnsupportedOperationException("所选模型未声明图片输入能力");
        }
        return executeObserved(request, null, images, managedId(executionId), conversation, onThreadId).text();
    }

    private String managedId(String executionId) {
        if (executionId == null || !executionId.matches("[a-f0-9-]{36}")) throw new IllegalArgumentException("受管分析任务 ID 无效");
        return PREFIX + "consult-backend:" + executionId;
    }

    @Override
    public ObservedResult runObserved(ExecutionRequest request, List<ImageInput> images) {
        return executeObserved(request, null, images);
    }

    /** 按调用方提供的会话配置流式执行独立任务。 */
    @Override
    public String stream(ExecutionRequest request, Consumer<String> onDelta) {
        return execute(request, onDelta, null);
    }

    /** 阻塞跑一次，逐片回调 {@code onDelta}，结束返回完整文本。 */
    public String stream(String systemPrompt, String userPrompt, String model, String engine, Consumer<String> onDelta) {
        return execute(new ExecutionRequest(systemPrompt, userPrompt, null, model, engine,
                null, null, null, null, null, null), onDelta, null);
    }

    /** 附带图片的非流式执行：Claude/Codex 真正接收图片内容，不只是收到一段文字引用。 */
    @Override
    public String runOnce(String systemPrompt, String userPrompt, String model, String engine, List<ImageInput> images) {
        return execute(new ExecutionRequest(systemPrompt, userPrompt, null, model, engine,
                null, null, null, null, null, null), null, images);
    }

    /** 附带图片的流式执行；语义同 {@link #runOnce(String, String, String, List)}。 */
    @Override
    public String stream(String systemPrompt, String userPrompt, String model, String engine,
                         Consumer<String> onDelta, List<ImageInput> images) {
        return execute(new ExecutionRequest(systemPrompt, userPrompt, null, model, engine,
                null, null, null, null, null, null), onDelta, images);
    }

    private String execute(ExecutionRequest request, Consumer<String> onDelta, List<ImageInput> images) {
        return executeObserved(request, onDelta, images).text();
    }

    private ObservedResult executeObserved(ExecutionRequest request, Consumer<String> onDelta, List<ImageInput> images) {
        return executeObserved(request, onDelta, images, null);
    }

    private ObservedResult executeObserved(ExecutionRequest request, Consumer<String> onDelta, List<ImageInput> images, String managedId) {
        return executeObserved(request, onDelta, images, managedId, null, null);
    }

    private ObservedResult executeObserved(ExecutionRequest request, Consumer<String> onDelta, List<ImageInput> images,
            String managedId, Conversation conversation, Consumer<String> onThreadId) {
        if (request == null || request.userPrompt() == null || request.userPrompt().isBlank()) {
            throw new IllegalArgumentException("一次性 Agent 任务的 userPrompt 不能为空");
        }
        boolean connect = TOOL_POLICY_CONNECT_TEXT.equals(request.toolPolicy());
        String id = managedId == null ? PREFIX + (connect ? "connect:" : "") + UUID.randomUUID() : managedId;
        String engine = normalizeEngine(request.engine(), connect ? CONNECT_ENGINES : SUPPORTED_ENGINES);
        AgentRunMetadata metadata = AgentRunMetadata.generic(
                "agent-oneshot", id, engine, request.model());
        AgentSpan span = telemetry.start("agent.oneshot", metadata);
        Call call = new Call(onDelta, managedId != null, connect);
        call.onThreadId = onThreadId;
        // Registration and drain acquisition use the same lock. Once a drain lease is acquired,
        // no one-shot can slip in after the updater's final idle snapshot.
        boolean admitted;
        try {
            admitted = admissionGate.tryAdmit(() -> {
                ensureReady();
                if (calls.putIfAbsent(id, call) != null) throw new IllegalStateException("受管分析任务正在执行，不可重复启动");
            });
        } catch (RuntimeException error) {
            span.fail("sidecar initialization failed", error);
            throw error;
        }
        if (!admitted) {
            span.fail("update drain active", null);
            throw new IllegalStateException("系统正在准备自动更新，暂不接受新的 Agent 任务，请稍后重试");
        }
        long timeoutMs = TOOL_POLICY_CONNECT_TEXT.equals(request.toolPolicy())
                ? Math.min(CONNECT_TIMEOUT_MS, props.getAgentOneShotTimeoutMs()) : props.getAgentOneShotTimeoutMs();
        try {
            if (conversation == null) {
                sidecar.oneShot(id, request, engine, images, span.traceContext(), metadata);
            } else {
                sidecar.conversationTurn(id, request, images, span.traceContext(), metadata, conversation);
            }
            // A managed cancellation must retain its slot until Sidecar acknowledges terminal execution.
            // The owning durable task supplies the deadline and cancellation signal. Unknown exits are not replayed.
            ObservedResult result = call.managed ? call.future.get()
                    : call.future.get(timeoutMs, TimeUnit.MILLISECONDS);
            span.success("end_turn");
            return result;
        } catch (TimeoutException e) {
            sidecar.interrupt(id);
            span.fail("timeout", e);
            long seconds = timeoutMs / 1000;
            String limit = seconds >= 60 ? (seconds / 60) + "分钟" : seconds + "s";
            throw new RuntimeException("高质量引擎超时：" + engine
                    + " 在 " + limit + " 内未返回结果", e);
        } catch (InterruptedException e) {
            // 先用未中断状态发送取消消息；Spring 的阻塞 WebSocket 发送遇到中断标记会关闭共享连接。
            try {
                sidecar.interrupt(id);
            } catch (Exception ignored) {
                // sidecar 已断开时无需二次处理，finally 仍会清理本地 call。
            } finally {
                Thread.currentThread().interrupt();
            }
            span.fail("interrupted", e);
            throw new RuntimeException("一次性 Agent 任务已取消", e);
        } catch (RuntimeException e) {
            span.fail(e.getMessage(), e);
            throw e;
        } catch (Exception e) {
            // ExecutionException：解出 sidecar 报的原因
            Throwable cause = e.getCause() != null ? e.getCause() : e;
            span.fail(cause.getMessage(), cause);
            if (cause instanceof ConversationTurnStoppedException stopped) throw stopped;
            if (cause instanceof ConversationNotStartedException notStarted) throw notStarted;
            throw new RuntimeException(cause.getMessage(), cause);
        } finally {
            calls.remove(id);
        }
    }

    private static String normalizeEngine(String engine, Set<String> supportedEngines) {
        if (engine == null || engine.isBlank()) {
            return DEFAULT_ENGINE;
        }
        for (String supported : supportedEngines) {
            if (supported.equalsIgnoreCase(engine.strip())) {
                return supported;
            }
        }
        throw new IllegalArgumentException("不支持的一次性 Agent 引擎: " + engine
                + "，支持的引擎: " + supportedEngines);
    }

    /** 当前尚未返回终态的一次性 Agent 调用数；只读快照，供自动重启安全门使用。 */
    public int activeCount() {
        return calls.size();
    }

    /** 由 ClaudeChatService 把 {@code oneshot:} 前缀的 sidecar 事件转发进来。 */
    public void handle(String requestId, JsonNode node) {
        Call call = calls.get(requestId);
        if (call == null) {
            return;
        }
        String type = node.path("type").asText("");
        switch (type) {
            case "init" -> {
                if (call.onThreadId != null && node.path("sdkSessionId").isTextual()) {
                    try { call.onThreadId.accept(node.path("sdkSessionId").asText()); }
                    catch (RuntimeException invalidIdentity) {
                        call.error = "持久会话身份保存失败";
                        sidecar.interrupt(requestId);
                    }
                }
            }
            case "assistantDelta" -> {
                String text = node.path("text").asText("");
                if (!text.isEmpty()) {
                    if ((call.managed || call.connect) && (call.error != null || call.text.length() + text.length() > 48000)) {
                        rejectOversizedManagedOutput(requestId, call);
                        return;
                    }
                    call.text.append(text);
                    if (call.onDelta != null) {
                        try {
                            call.onDelta.accept(text);
                        } catch (Exception e) {
                            // onDelta 抛异常（通常是 SSE 客户端断连）：
                            // 1. completeExceptionally 让 future.get() 立即解除阻塞，释放虚拟线程
                            // 2. sidecar.interrupt(requestId) 通知 sidecar 中止 Claude Agent 推理
                            //    sidecar 收到后调 session.interrupt() → AbortController.abort()，
                            //    真正停止 LLM token 生成，避免空跑浪费资源
                            log.debug("[agent-oneshot] onDelta 异常，取消任务 {} 并通知 sidecar 中断", requestId);
                            call.future.completeExceptionally(e);
                            calls.remove(requestId);
                            try {
                                sidecar.interrupt(requestId);
                            } catch (Exception ignored) {
                                // sidecar 断连时 interrupt 失败可忽略，任务会在 300s 超时后自然结束
                            }
                        }
                    }
                }
            }
            case "assistantSnapshot" -> {
                if ((call.managed || call.connect) && (call.error != null || node.path("text").asText("").length() > 48000)) {
                    rejectOversizedManagedOutput(requestId, call);
                    return;
                }
                call.text.setLength(0);
                call.text.append(node.path("text").asText(""));
            }
            case "result" -> {
                if (call.onThreadId != null && call.error == null && "not_started".equals(node.path("stopReason").asText())) {
                    call.future.completeExceptionally(new ConversationNotStartedException(
                            "CODEX_THREAD_WRITER_BUSY".equals(node.path("code").asText())));
                } else if (call.onThreadId != null && call.error == null && "interrupted".equals(node.path("stopReason").asText())) {
                    call.future.completeExceptionally(new ConversationTurnStoppedException());
                } else if (call.managed && (call.error != null || !"end_turn".equals(node.path("stopReason").asText()))) {
                    call.future.completeExceptionally(new IllegalStateException("受管分析引擎未正常完成"));
                } else if (call.connect && (call.error != null || !Set.of("end_turn", "success", "completed", "stop")
                        .contains(node.path("stopReason").asText()))) {
                    call.future.completeExceptionally(new IllegalStateException("直连引擎未正常完成"));
                } else {
                    call.future.complete(new ObservedResult(call.text.toString(), node.path("traceId").asText(null),
                            node.get("evidence"), node.get("trajectory"), requestId));
                }
            }
            case "error" -> {
                String message = node.path("message").asText("Claude Agent 执行失败");
                if (call.managed || call.connect) call.error = message;
                else call.future.completeExceptionally(new RuntimeException("高质量引擎失败：" + message));
            }
            case "toolUse", "permissionRequest", "toolActivity" -> {
                if (call.connect && call.error == null && (!"toolActivity".equals(type)
                        || "inProgress".equals(node.path("status").asText()))) {
                    call.error = "直连引擎请求了工具";
                    sidecar.interrupt(requestId);
                }
            }
            default -> {
                // init / models / toolUse 等忽略：oneShot 不涉及工具与会话生命周期。
            }
        }
    }

    private void rejectOversizedManagedOutput(String requestId, Call call) {
        if (call.error != null) return;
        call.error = "受管分析输出超过限制";
        call.text.setLength(0);
        try { sidecar.interrupt(requestId); }
        catch (RuntimeException unavailable) { log.warn("受管分析输出超限，取消尚未确认 request={}", requestId); }
    }

    /** 确保 sidecar 进程已启动并连接；不可用时抛出带引导的异常。 */
    private void ensureReady() {
        try {
            processRegistry.ensureStarted();
            sidecar.ensureConnected();
        } catch (IOException e) {
            throw new RuntimeException("高质量引擎不可用：无法启动/连接 Claude Agent sidecar（需已安装 node "
                    + "并构建 sidecar/claude-agent 的 dist/server.js）。原因：" + e.getMessage(), e);
        }
    }

    private static final class Call {
        final StringBuilder text = new StringBuilder();
        final Consumer<String> onDelta;
        final boolean managed;
        final boolean connect;
        volatile String error;
        Consumer<String> onThreadId;
        final CompletableFuture<ObservedResult> future = new CompletableFuture<>();

        Call(Consumer<String> onDelta, boolean managed, boolean connect) {
            this.onDelta = onDelta;
            this.managed = managed;
            this.connect = connect;
        }
    }
}
