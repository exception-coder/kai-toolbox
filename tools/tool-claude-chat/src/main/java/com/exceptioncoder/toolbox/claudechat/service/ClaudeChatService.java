package com.exceptioncoder.toolbox.claudechat.service;

import static com.exceptioncoder.toolbox.claudechat.service.SessionPolicies.*;
import static com.exceptioncoder.toolbox.claudechat.service.SessionActivitySummary.summarizeActivity;
import static com.exceptioncoder.toolbox.claudechat.service.SidecarPayloadParser.*;

import static com.exceptioncoder.toolbox.claudechat.service.SessionSettingsNormalizer.*;

import com.exceptioncoder.toolbox.claudechat.api.dto.ClaudeChatActivityView;
import com.exceptioncoder.toolbox.claudechat.api.dto.ClientMessage;
import com.exceptioncoder.toolbox.claudechat.api.dto.ClaudeSessionOptions;
import com.exceptioncoder.toolbox.claudechat.api.dto.ModelInfo;
import com.exceptioncoder.toolbox.claudechat.api.dto.MessageAuthor;
import com.exceptioncoder.toolbox.claudechat.api.dto.ServerMessage;
import com.exceptioncoder.toolbox.claudechat.api.dto.TurnFailure;
import com.exceptioncoder.toolbox.claudechat.api.dto.LastTurnFailure;
import com.exceptioncoder.toolbox.claudechat.repository.LastTurnOutcomeRepository;
import com.exceptioncoder.toolbox.claudechat.config.ClaudeChatProperties;
import com.exceptioncoder.toolbox.claudechat.config.ReviewHandshakeInterceptor;
import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.service.SessionActivitySummary.ActivitySample;
import com.exceptioncoder.toolbox.claudechat.domain.QueuedChatMessage;
import com.exceptioncoder.toolbox.claudechat.domain.ReviewIntentAssessment;
import com.exceptioncoder.toolbox.claudechat.domain.SessionStatus;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.claudechat.repository.QueueDeliveryStore;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatAttachmentRepository;
import com.exceptioncoder.toolbox.claudechat.repository.AuthSessionLinkRepository;
import com.exceptioncoder.toolbox.claudechat.service.autopilot.SessionAutopilotChangedEvent;
import com.exceptioncoder.toolbox.claudechat.service.autopilot.SessionCapabilitiesObservedEvent;
import com.exceptioncoder.toolbox.claudechat.service.autopilot.SessionManualInputEvent;
import com.exceptioncoder.toolbox.claudechat.service.autopilot.SessionQueueReleaseRequestedEvent;
import com.exceptioncoder.toolbox.claudechat.service.autopilot.SessionTurnSettledEvent;
import com.exceptioncoder.toolbox.claudechat.service.autopilot.SessionReadinessResultEvent;
import com.exceptioncoder.toolbox.claudechat.service.autopilot.ReadinessFailureGuard;
import com.exceptioncoder.toolbox.claudechat.service.autopilot.AutopilotQueuedContextService;
import com.exceptioncoder.toolbox.llm.observability.AgentRunMetadata;
import com.exceptioncoder.toolbox.llm.observability.AgentRunCompletionListener;
import com.exceptioncoder.toolbox.llm.observability.AgentRunMetadataProvider;
import com.exceptioncoder.toolbox.llm.observability.AgentSpan;
import com.exceptioncoder.toolbox.llm.observability.AgentTelemetry;
import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner.ImageInput;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Service;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Deque;
import java.util.List;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.Optional;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 会话编排核心。
 *
 * 维护「浏览器连接 ↔ 会话 ↔ sidecar」三方映射，双向转发消息；
 * 每会话维护环形事件缓冲支持断连重连回放；会话结束触发完成通知。
 *
 * 浏览器与会话是多对一：手机切前台/重连不杀会话，任务在 sidecar 持续跑。
 */
@Slf4j
@Service
public class ClaudeChatService {

    private final ClaudeChatProperties props;
    private final ClaudeChatSessionRepository repo;
    private final ClaudeSessionOptionsService claudeOptions;
    private final AuthSessionLinkRepository authSessionLinks;
    private final SidecarProcessRegistry processRegistry;
    private final SidecarClient sidecar;
    private final SessionVoiceService voiceService;
    private final NotificationService notifications;
    private final AttachmentStorageService attachments;
    private final ClaudeChatAttachmentRepository attachmentRepository;
    private final AgentOneShotService agentOneShot;
    private final AgentWorkAdmissionGate admissionGate;
    private final ProviderModelService providerModels;
    private final ProviderProfileService providerProfiles;
    private final WelfareDemoSandboxProvisioner welfareDemo;
    private final SessionPlanStateService planStateService;
    private final ReviewSpaceService reviewSpaces;
    private final ReviewIntentService reviewIntents;
    private final SessionProjectDirectoryService sessionProjectDirectories;
    private final QueuedChatMessageService queuedMessages;
    private final QueueDeliveryStore queueDelivery;
    private final java.util.concurrent.ScheduledExecutorService queueWorker = java.util.concurrent.Executors.newSingleThreadScheduledExecutor(
            Thread.ofPlatform().daemon().name("chat-queue-reconciliation").factory());
    private final AtomicBoolean queueWakePending = new AtomicBoolean();
    private String queueCursor = "";
    private volatile boolean queueWorkerStarted;
    private boolean queueProcessStartupChecked;
    private final AutopilotQueuedContextService autopilotQueuedContext;
    private final AssistantEnvelopePromptBuilder assistantEnvelopePromptBuilder;
    private final SessionRuntimeStateService runtimeStates;
    private final EngineCatalogService engineCatalog;
    private final ClaudeChatSessionAccessPolicy sessionAccessPolicy;
    private final AssistantConversationBindingService assistantConversationBindings;
    private final ProjectRouteBindingService projectRouteBindingService;
    private final ObjectMapper mapper;
    /** 浏览器事件通道：打序号、入缓冲、广播、回放与错误下发。 */
    private final SessionEventChannel events;
    /** 通道隔离与会话访问校验。 */
    private final SessionAccessGuard accessGuard;
    /** Java↔Sidecar 链路断开后的后台重连与会话恢复调度 */
    private final SidecarReconnector reconnector;
    private final AgentTelemetry telemetry;
    private final List<AgentRunMetadataProvider> metadataProviders;
    private final List<AgentRunCompletionListener> completionListeners;
    private final ApplicationEventPublisher applicationEvents;
    private final TurnLifecycleCoordinator turnLifecycle = new TurnLifecycleCoordinator();
    private final com.exceptioncoder.toolbox.claudechat.service.changes.TurnChangeService turnChanges;

    /** sessionId -> 运行时上下文 */
    private final Map<String, SessionCtx> sessions = new ConcurrentHashMap<>();
    /** 浏览器 wsId -> sessionId，便于按浏览器连接定位会话 */
    private final Map<String, String> wsToSession = new ConcurrentHashMap<>();
    /** sessionId -> 当前持久会话轮次根 Span；result/断线/停机任一路径都必须收口。 */
    private final Map<String, AgentSpan> activeTurnSpans = new ConcurrentHashMap<>();
    /** sessionId -> metadata captured at dispatch; completion must use the same stable turn identity. */
    private final Map<String, AgentRunMetadata> activeTurnMetadata = new ConcurrentHashMap<>();
    /** duplicateSession 的一次性解析结果；首个 Ready 消费后移除。 */
    private final Map<String, Boolean> pendingAuthHandoff = new ConcurrentHashMap<>();
    @org.springframework.beans.factory.annotation.Autowired
    private ConsultRuntimeCoordinator consultRuntime;
    @org.springframework.beans.factory.annotation.Autowired
    private EngineHandoffService engineHandoffs;
    @org.springframework.beans.factory.annotation.Autowired
    private MultiEngineSessionService multiEngineSessions;
    @org.springframework.beans.factory.annotation.Autowired
    private LastTurnOutcomeRepository lastOutcomes;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.claudechat.repository.ChatSubmissionRepository submissions;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.claudechat.repository.SharedMessageAuthorRepository messageAuthors;
    @org.springframework.beans.factory.annotation.Autowired
    private SessionSharingService sessionSharing;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.claudechat.repository.SharedDiscussionRepository discussions;

    @EventListener(ApplicationReadyEvent.class)
    public void reconcileSubmissionsAfterRestart() {
        submissions.markUncertainAfterRestart();
    }

    /** HTTP 接单先提交原文；工作线程捕获会话对象，不再读取 WS 的可变归属。 */
    public void submitUserMessage(String sessionId, ClientMessage.Send message) {
        submitUserMessage(sessionId, message, false);
    }

    void submitDiscussionMention(String sessionId, ClientMessage.Send message) {
        submitUserMessage(sessionId, message, true);
    }

    private void submitUserMessage(String sessionId, ClientMessage.Send message, boolean discussionMention) {
        var saved = repo.findById(sessionId).orElseThrow(() -> new IllegalArgumentException("会话不存在"));
        if (!SessionExecutionPolicy.STANDARD.equals(SessionExecutionPolicy.normalize(saved.getExecutionPolicy()))
                || message.voice() != null || message.assistant() != null) {
            throw new IllegalArgumentException("此入口仅接受普通开发会话消息");
        }
        if (blankToNull(message.messageId()) == null || message.messageId().length() > 128
                || (blankToNull(message.text()) == null && (message.attachments() == null || message.attachments().isEmpty()))) {
            throw new IllegalArgumentException("消息标识及内容不能为空");
        }
        sessionAccessPolicy.requireProjectAllowed(saved.getCwd());
        if (!discussionMention && (message.messageId().startsWith("discussion-ai:")
                || !sessionAccessPolicy.canAccessCurrentUser(saved) && discussionEnabled(sessionId))) {
            throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.CONFLICT,
                    "此共享会话已开启成员讨论，请刷新后使用 @AI");
        }
        if (!sessionAccessPolicy.canAccessCurrentUser(saved) && !allowedSharedSend(sessionId, message)) {
            throw new IllegalArgumentException("共享会话仅接受消息原文与本会话附件");
        }
        var author = sessionSharing == null ? null : sessionSharing.currentMessageAuthor();
        if (!(author == null ? submissions.accept(sessionId, message) : submissions.accept(sessionId, message, author))) return;
        SessionCtx target = sessions.get(sessionId);
        if (target == null) {
            submissions.failed(sessionId, message.messageId(), "原文已保存，会话尚未连接，请打开会话后恢复重发");
            return;
        }
        try {
            Thread.startVirtualThread(() -> {
                try { sendUserMessage(target, null, message, null); }
                catch (RuntimeException error) {
                    submissions.failed(sessionId, message.messageId(), "派发异常，请核对运行状态：" + error.getMessage());
                    log.warn("[claude-chat] 持久消息派发失败 session={} message={}", sessionId, message.messageId(), error);
                }
            });
        } catch (RuntimeException error) {
            submissions.failed(sessionId, message.messageId(), "调度失败，原文已保存，请恢复重发");
            throw error;
        }
    }

    public boolean discussionEnabled(String sessionId) {
        return discussions != null && discussions.enabled(sessionId);
    }
    /** 仅为评审轮次累计可见回复，供回复完成后的结构校验；不作为历史事实源。 */
    private final Map<String, ActiveReviewReply> activeReviewReplies = new ConcurrentHashMap<>();
    private static final Set<String> TURN_SCOPED_SIDECAR_EVENTS = Set.of(
            "assistantDelta", "assistantSnapshot", "toolUse", "toolResult", "permissionRequest", "questionRequest",
            "userMessage", "forkAnchor", "turnInfo", "turnProgress", "warning",
            "toolActivity", "turnActivity", "codexActivity", "engineEvent", "result", "error");
    private static final Set<String> SUCCESSFUL_TURN_STOP_REASONS =
            Set.of("end_turn", "success", "completed", "stop");
    private static final String ADMISSION_REJECTED = "admission_rejected";
    /** 本实例已随 Spring 上下文停机；后台重连一律停手 */
    private volatile boolean shuttingDown;

    public ClaudeChatService(ClaudeChatProperties props,
                             ClaudeChatSessionRepository repo,
                             AuthSessionLinkRepository authSessionLinks,
                             SidecarProcessRegistry processRegistry,
                             SidecarClient sidecar,
                             NotificationService notifications,
                             AttachmentStorageService attachments,
                             ClaudeChatAttachmentRepository attachmentRepository,
                             AgentOneShotService agentOneShot,
                             AgentWorkAdmissionGate admissionGate,
                             ProviderModelService providerModels,
                             ProviderProfileService providerProfiles,
                             WelfareDemoSandboxProvisioner welfareDemo,
                             SessionPlanStateService planStateService,
                             ReviewSpaceService reviewSpaces,
                             ReviewIntentService reviewIntents,
                             SessionProjectDirectoryService sessionProjectDirectories,
                             QueuedChatMessageService queuedMessages,
                             AssistantEnvelopePromptBuilder assistantEnvelopePromptBuilder,
                             SessionRuntimeStateService runtimeStates,
                             EngineCatalogService engineCatalog,
                             ClaudeChatSessionAccessPolicy sessionAccessPolicy,
                             AssistantConversationBindingService assistantConversationBindings,
                             ProjectRouteBindingService projectRouteBindingService,
                             ObjectMapper mapper,
                             AgentTelemetry telemetry,
                             List<AgentRunMetadataProvider> metadataProviders,
                             List<AgentRunCompletionListener> completionListeners,
                             ApplicationEventPublisher applicationEvents,
                             SessionVoiceService voiceService,
                             com.exceptioncoder.toolbox.claudechat.service.changes.TurnChangeService turnChanges,
                             AutopilotQueuedContextService autopilotQueuedContext, QueueDeliveryStore queueDelivery,
                             ClaudeSessionOptionsService claudeOptions) {
        this.props = props;
        this.repo = repo;
        this.claudeOptions = claudeOptions;
        this.authSessionLinks = authSessionLinks;
        this.processRegistry = processRegistry;
        this.sidecar = sidecar;
        this.voiceService = voiceService;
        this.turnChanges = turnChanges;
        this.notifications = notifications;
        this.attachments = attachments;
        this.attachmentRepository = attachmentRepository;
        this.agentOneShot = agentOneShot;
        this.admissionGate = admissionGate;
        this.providerModels = providerModels;
        this.providerProfiles = providerProfiles;
        this.welfareDemo = welfareDemo;
        this.planStateService = planStateService;
        this.reviewSpaces = reviewSpaces;
        this.reviewIntents = reviewIntents;
        this.sessionProjectDirectories = sessionProjectDirectories;
        this.queuedMessages = queuedMessages;
        this.queueDelivery = queueDelivery;
        this.autopilotQueuedContext = autopilotQueuedContext;
        this.assistantEnvelopePromptBuilder = assistantEnvelopePromptBuilder;
        this.runtimeStates = runtimeStates;
        this.engineCatalog = engineCatalog;
        this.sessionAccessPolicy = sessionAccessPolicy;
        this.assistantConversationBindings = assistantConversationBindings;
        this.projectRouteBindingService = projectRouteBindingService;
        this.mapper = mapper;
        this.events = new SessionEventChannel(mapper, props::getEventBufferSize, this::allowCollaborationSocket);
        this.accessGuard = new SessionAccessGuard(events, sessionAccessPolicy);
        this.reconnector = new SidecarReconnector(sidecar, processRegistry, () -> shuttingDown, this::resumeAllSessions);
        this.telemetry = telemetry;
        this.metadataProviders = List.copyOf(metadataProviders);
        this.completionListeners = List.copyOf(completionListeners);
        this.applicationEvents = applicationEvents;
    }

    @PostConstruct
    void wireSidecar() {
        sidecar.setListener(this::onSidecarEvent);
    }

    /** 启动即收口旧引擎元数据，避免用户必须逐个打开会话后列表才从 Gemini 变为 Antigravity。 */
    @EventListener(ApplicationReadyEvent.class)
    void migrateLegacyGeminiSessionsAtStartup() {
        for (ClaudeChatSession db : repo.findAll()) {
            if (!"gemini".equals(db.getEngine())) continue;
            SessionCtx ctx = new SessionCtx(db.getId(), db.getCwd());
            ctx.engine = "antigravity";
            ctx.sdkSessionId = db.getSdkSessionId();
            ctx.apiBaseUrl = db.getApiBaseUrl();
            ctx.authToken = db.getAuthToken();
            ctx.currentModel = db.getSelectedModel();
            loadEngineSessions(ctx, db.getEngineSessions());
            migrateLegacyOfficialGemini(ctx, db);
        }
    }

    /**
     * 随 Spring 上下文停机：让后台重连循环立刻退出。
     *
     * <p>DevTools 热重启只是换上下文、不换 JVM，旧上下文的重连线程若不收口，会继续抢 sidecar、
     * 继续 resume 一批没有浏览器观察者的会话，和新上下文互相拆台。
     */
    @PreDestroy
    void stopRecovery() {
        shuttingDown = true;
        queueWorker.shutdownNow();
        turnLifecycle.close();
        finishAllActiveSpans("application shutdown");
    }

    // ===== 浏览器侧入口（由 WebSocketHandler 调用） =====

    public void openSession(WebSocketSession ws, ClientMessage.Open open) {
        if (!ensureSidecar(ws)) return;
        String sessionId = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();
        String executionPolicy = SessionExecutionPolicy.forWebSocket(ws.getUri());
        boolean consultReadonly = SessionExecutionPolicy.isConsultReadonly(executionPolicy);
        String cwd;
        try {
            cwd = consultReadonly && open.projectKey() != null && !open.projectKey().isBlank()
                    ? projectRouteBindingService.resolve(open.projectKey()).projectPath()
                    : open.cwd() == null || open.cwd().isBlank()
                    ? System.getProperty("user.home") : open.cwd().trim();
            sessionAccessPolicy.requireProjectAllowed(cwd);
        } catch (IllegalArgumentException exception) {
            events.sendError(ws, 0, "PROJECT_NOT_BOUND", exception.getMessage());
            return;
        }

        String engine = normalizeEngine(open.engine());
        boolean multiEngine = Boolean.TRUE.equals(open.multiEngine());
        if (multiEngine && (multiEngineSessions == null || !SessionExecutionPolicy.STANDARD.equals(executionPolicy)
                || !MultiEngineSessionService.ENGINES.contains(engine)
                || blankToNull(open.apiBaseUrl()) != null || blankToNull(open.providerProfileId()) != null
                || !MultiEngineSessionService.supportsMode(engine, normalizeMode(open.mode())))) {
            events.sendError(ws, 0, "MULTI_ENGINE_UNSUPPORTED", "请在开发工作区选择多引擎模式支持的本机引擎。");
            return;
        }
        String engineIssue = engineCatalog.creationIssue(engine);
        if (engineIssue != null) {
            events.sendError(ws, 0, "ENGINE_UNAVAILABLE", engineIssue);
            return;
        }
        if (consultReadonly && !"claude".equals(engine) && !"codex".equals(engine)) {
            events.sendError(ws, 0, "ENGINE_UNSUPPORTED", "业务咨询仅支持 Claude Code 或 Codex 引擎");
            return;
        }
        // 可接入会话级网关的引擎复用档案；其余引擎使用各自运行时配置。
        boolean gatewayCapable = SessionProviderCapabilities.supportsGateway(engine);
        String profileId = blankToNull(open.providerProfileId());
        if ((profileId != null || blankToNull(open.apiBaseUrl()) != null) && (consultReadonly || !gatewayCapable)) {
            events.sendError(ws, 0, "PROVIDER_UNSUPPORTED", "当前会话不支持第三方服务商档案");
            return;
        }
        // 业务咨询不接受浏览器指定的第三方网关，避免把源码/业务数据送往任意外部地址。
        String apiBaseUrl = !consultReadonly && gatewayCapable ? blankToNull(open.apiBaseUrl()) : null;
        String authToken = apiBaseUrl == null ? null : blankToNull(open.authToken());
        if (profileId != null) {
            try {
                ProviderProfileService.ProviderCredentials credentials = providerProfiles.resolve(
                        profileId, sessionAccessPolicy.ownerId(ws));
                apiBaseUrl = credentials.baseUrl();
                authToken = credentials.key();
            } catch (IllegalArgumentException error) {
                events.sendError(ws, 0, "BAD_PROVIDER_PROFILE", error.getMessage());
                return;
            }
        }
        String codexHome = SessionExecutionPolicy.resolveCodexHome(engine, apiBaseUrl, open.codexHome());
        String codexReasoningEffort = normalizeCodexReasoningEffort(open.codexReasoningEffort());
        String codexSpeed = normalizeCodexSpeed(open.codexSpeed());
        List<String> consultEvidenceSystems = consultReadonly
                ? normalizeConsultEvidenceSystems(open.consultEvidenceSystems()) : List.of();
        String title;
        try {
            title = normalizeNewSessionTitle(open.title());
        } catch (IllegalArgumentException exception) {
            events.sendError(ws, 0, "BAD_SESSION_TITLE", "会话名称不能超过 200 个字符");
            return;
        }
        ClaudeChatSession candidate = ClaudeChatSession.builder()
                .id(sessionId).userId(sessionAccessPolicy.ownerId(ws)).cwd(cwd).title(title)
                .sdkSessionId(null).engine(engine)
                .apiBaseUrl(apiBaseUrl).authToken(authToken).codexHome(codexHome)
                .selectedModel(blankToNull(open.model())).codexReasoningEffort(codexReasoningEffort).codexSpeed(codexSpeed)
                .executionPolicy(executionPolicy)
                .consultEvidenceSystems(writeStringList(consultEvidenceSystems))
                .assistantAppId(consultReadonly ? open.assistantAppId() : null)
                .assistantPageKey(consultReadonly ? open.assistantPageKey() : null)
                .assistantPageUrl(consultReadonly ? open.assistantPageUrl() : null)
                .status(SessionStatus.IDLE).startedAt(now).lastSeenAt(now).build();
        AssistantConversationBindingService.Resolution binding;
        try {
            if (multiEngine) {
                multiEngineSessions.create(candidate);
                binding = new AssistantConversationBindingService.Resolution(candidate, true);
            } else {
                binding = assistantConversationBindings.resolveOrCreate(candidate);
            }
        } catch (IllegalArgumentException exception) {
            events.sendError(ws, 0, "BAD_ASSISTANT_PAGE", exception.getMessage());
            return;
        }
        if (!binding.created()) {
            attach(ws, new ClientMessage.Attach(binding.session().getId(), 0), false);
            return;
        }
        if (consultReadonly) {
            // 在会话进入列表前由服务端完成归属，避免依赖前端 ready 后的异步补写产生可见性窗口。
            repo.updateGroup(sessionId, SessionExecutionPolicy.CONSULT_GROUP_NAME, null);
        }

        SessionCtx ctx = new SessionCtx(sessionId, cwd);
        ctx.multiEngine = multiEngine;
        ctx.executionPolicy = executionPolicy;
        ctx.engine = engine;
        ctx.apiBaseUrl = apiBaseUrl;
        ctx.authToken = authToken;
        ctx.codexHome = codexHome;
        ctx.currentModel = blankToNull(open.model()); // 网关默认模型，供菜单高亮当前项
        ctx.codexReasoningEffort = codexReasoningEffort;
        ctx.codexSpeed = codexSpeed;
        ctx.consultEvidenceSystems = consultEvidenceSystems;
        sessions.put(sessionId, ctx);
        bindViewer(ws, ctx);

        // UI 模式不是安全边界；咨询会话固定为 plan，真正的硬约束由 executionPolicy/toolPolicy 执行。
        ctx.mode = consultReadonly ? "plan" : normalizeMode(open.mode());
        repo.updatePermissionMode(sessionId, ctx.mode);
        boolean startSent = sidecar.startSession(sessionId, cwd, open.model(), ctx.mode, engine, apiBaseUrl, authToken,
                codexHome, ctx.autoApprove, codexReasoningEffort, codexSpeed, ctx.executionPolicy,
                ctx.consultEvidenceSystems);
        if (!startSent) {
            events.sendError(ws, 0, "SIDECAR_DOWN", "无法确认引擎已收到启动请求。请先查看会话列表，再决定是否重试。");
            return;
        }
        pushGatewayModels(ctx); // 网关会话：按服务商端点拉模型目录，供命令菜单选/切模型
        log.info("[claude-chat] open 会话 {} cwd={} mode={} engine={}", sessionId, cwd, ctx.mode, engine);
    }

    /**
     * 福利签收演示会话：cwd 已是供给好的一次性副本根，demo=true 透传给 sidecar 走沙箱硬裁决。
     * 演示会话不持久化（不入 claude_chat_session，故不进正式会话列表），随浏览器断连即销毁副本。
     */
    public void openDemoSession(WebSocketSession ws, String sessionId, String cwd, String demoApiBase) {
        if (!ensureSidecar(ws)) return;
        SessionCtx ctx = new SessionCtx(sessionId, cwd);
        ctx.engine = "claude";
        ctx.mode = "default";
        ctx.demo = true;
        sessions.put(sessionId, ctx);
        bindViewer(ws, ctx);
        sidecar.startDemoSession(sessionId, cwd, demoApiBase);
        log.info("[claude-chat] open 演示会话 {} cwd={}", sessionId, cwd);
    }

    public void attach(WebSocketSession ws, ClientMessage.Attach attach) {
        attach(ws, attach, true);
    }

    private void attach(WebSocketSession ws, ClientMessage.Attach attach, boolean replayBufferedEvents) {
        if (!accessGuard.canBindReviewTarget(ws, attach.sessionId())) return;
        SessionCtx ctx = sessions.get(attach.sessionId());
        if (ctx == null) {
            // 后端重启过 → 内存会话已清空；若 DB 仍有该会话，自动从持久化记录 resume 恢复，免去用户手动重开
            ClaudeChatSession db = repo.findById(attach.sessionId()).orElse(null);
            if (db != null && ensureSidecar(ws)) {
                // computeIfAbsent 原子去重：并发 attach 同一会话时 lambda 只跑一次，
                // 只有真正新建 ctx 的那条线程才 resume（否则两条都 resume → sidecar 重复续跑）
                boolean[] created = {false};
                SessionCtx restored = sessions.computeIfAbsent(db.getId(), id -> {
                    created[0] = true;
                    SessionCtx c = new SessionCtx(id, db.getCwd());
                    c.sdkSessionId = db.getSdkSessionId();
                    c.engine = normalizeEngine(db.getEngine());
                    c.apiBaseUrl = db.getApiBaseUrl();
                    c.authToken = db.getAuthToken();
                    c.codexHome = db.getCodexHome();
                    c.executionPolicy = executionPolicyOf(db);
                    c.mode = persistedMode(db);
                    enforceReadonlyDefaults(c);
                    restoreModelOptions(c, db);
                    loadEngineSessions(c, db.getEngineSessions());
                    return c;
                });
                if (created[0]) migrateLegacyOfficialGemini(restored, db);
                boolean engineSelectable = engineCatalog.selectable(restored.engine);
                if (!accessGuard.canBind(ws, restored.executionPolicy, db.getId())) return;
                bindViewer(ws, restored);
                if (created[0] && queueDelivery.runtime(db.getId()).filter(r -> !r.ready() && r.stopReason() == null).isPresent()) {
                    var turn = queueDelivery.runtime(db.getId()).orElseThrow();
                    restored.status = SessionStatus.RUNNING;
                    turnLifecycle.adopt(db.getId(), turn.turnId());
                    wakeQueueWorker();
                } else if (created[0] && engineSelectable) {
                    repo.updateStatus(db.getId(), SessionStatus.IDLE);
                    sidecar.resumeSession(db.getId(), restored.sdkSessionId, db.getCwd(), restored.engine,
                            restored.apiBaseUrl, restored.authToken, restored.codexHome,
                            restored.mode, restored.autoApprove, restored.currentModel,
                            restored.codexReasoningEffort, restored.codexSpeed, restored.executionPolicy,
                            restored.consultEvidenceSystems);
                    log.info("[claude-chat] attach 内存未命中，从 DB 恢复并 resume 会话 {}", db.getId());
                }
                // Ready 只发给当前这条连接（其它已在看的连接不需要重复）
                events.writeTo(ws, ready(restored));
                publishEngineHandoff(restored);
                if (!engineSelectable) {
                    events.writeTo(ws, new ServerMessage.Error(0, "ENGINE_UNAVAILABLE",
                            "当前引擎暂不可用。可查看历史，或在会话空闲时从「引擎与连接」切换到可用引擎。", false));
                }
                pushGatewayModels(restored); // 重连恢复网关会话：重发网关模型目录
                return;
            }
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "会话不存在或已结束，请切换或新建");
            return;
        }
        if (!accessGuard.canBind(ws, ctx.executionPolicy, attach.sessionId())) return;
        bindViewer(ws, ctx);
        if (replayBufferedEvents) {
            events.warnIfReplayGap(ctx, ws, attach.lastEventSeq());
            events.replayBuffer(ctx, ws, attach.lastEventSeq());
            events.redeliverPending(ctx, ws, attach.lastEventSeq());
        }
        ensureSessionResumable(ctx); // sidecar 也断了的话借浏览器重连顺带恢复
        // 回推一次会话状态：让重连端按 status 同步 running，纠正「result 已被缓冲淘汰 → 永久卡在正在思考」
        events.writeTo(ws, ready(ctx));
        if (ctx.status == SessionStatus.IDLE && ctx.queueReleaseReady && blankToNull(ctx.apiBaseUrl) == null
                && ctx.latestPrediction != null) {
            events.writeTo(ws, ctx.latestPrediction);
        }
        publishEngineHandoff(ctx);
        pushGatewayModels(ctx); // 网关会话重连：重发网关模型目录
        log.info("[claude-chat] attach 会话 {} from seq>{}, replay={}",
                ctx.sessionId, attach.lastEventSeq(), replayBufferedEvents);
    }

    public void switchSession(WebSocketSession ws, ClientMessage.SwitchSession msg) {
        if (SessionExecutionPolicy.isCollaborationSocket(ws.getUri())) {
            attach(ws, new ClientMessage.Attach(msg.sessionId(), 0), false);
            return;
        }
        if (!accessGuard.canBindReviewTarget(ws, msg.sessionId())) return;
        if (!ensureSidecar(ws)) return;
        ClaudeChatSession db = repo.findById(msg.sessionId()).orElse(null);
        if (db == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "会话不存在");
            return;
        }
        String executionPolicy = executionPolicyOf(db);
        if (!accessGuard.canBind(ws, executionPolicy, db.getId())) return;
        SessionCtx existing = sessions.get(db.getId());
        if (SessionExecutionPolicy.isConsultReadonly(executionPolicy) && existing != null) {
            synchronized (existing) {
                // Another viewer must not replace a running consultation's frozen account/native handle.
                bindViewer(ws, existing);
                events.writeTo(ws, ready(existing));
                publishEngineHandoff(existing);
                if (existing.pendingRequest != null) events.writeTo(ws, existing.pendingRequest);
            }
            return;
        }
        SessionCtx ctx = sessions.computeIfAbsent(db.getId(), id -> new SessionCtx(id, db.getCwd()));
        ctx.sdkSessionId = db.getSdkSessionId();
        ctx.engine = normalizeEngine(db.getEngine());
        ctx.apiBaseUrl = db.getApiBaseUrl();
        ctx.authToken = db.getAuthToken();
        ctx.codexHome = db.getCodexHome();
        ctx.executionPolicy = executionPolicy;
        ctx.mode = persistedMode(db);
        enforceReadonlyDefaults(ctx);
        restoreModelOptions(ctx, db);
        loadEngineSessions(ctx, db.getEngineSessions());
        migrateLegacyOfficialGemini(ctx, db);
        bindViewer(ws, ctx);
        boolean engineSelectable = engineCatalog.selectable(ctx.engine);
        // 查看不算活动；仍保留 RUNNING 等真实状态，避免切换导致最近列表重排。
        repo.updateStatus(db.getId(), ctx.status);
        if (engineSelectable) {
            sidecar.resumeSession(db.getId(), ctx.sdkSessionId, db.getCwd(), ctx.engine, ctx.apiBaseUrl,
                    ctx.authToken, ctx.codexHome, ctx.mode, ctx.autoApprove, ctx.currentModel,
                    ctx.codexReasoningEffort, ctx.codexSpeed, ctx.executionPolicy, ctx.consultEvidenceSystems);
        }
        // 历史消息由前端按需读 SDK transcript；这里只发一个 Ready 表示已就绪
        events.sendToBrowser(ctx, seq -> ready(ctx, seq));
        if (!engineSelectable) {
            events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "ENGINE_UNAVAILABLE",
                    "当前引擎暂不可用。可查看历史，或在会话空闲时从「引擎与连接」切换到可用引擎。", false));
        }
        // 该会话若有未决权限/提问请求，随切换补发一次：不然只有 attach（断线重连）路径会重投，
        // 从跨会话横幅点「去确认」走的是这条 switchSession，之前收不到，弹窗切过去后"看不到题面"。
        if (ctx.pendingRequest != null) events.writeTo(ws, ctx.pendingRequest);
        pushGatewayModels(ctx); // 切到网关会话：重发网关模型目录，命令菜单可选/切
    }

    /**
     * 复制源会话的工作目录、归档分组和模型运行配置，创建一个没有原生会话历史的新会话。
     * 网关 token 只在服务端复制，避免为了前端一键复制而暴露敏感配置。
     */
    public void duplicateSession(WebSocketSession ws, ClientMessage.DuplicateSession msg) {
        if (!ensureSidecar(ws)) return;
        String sourceSessionId = blankToNull(msg.sourceSessionId());
        if (sourceSessionId == null) {
            events.sendError(ws, 0, "BAD_MESSAGE", "缺少源会话 ID");
            return;
        }
        ClaudeChatSession source = repo.findById(sourceSessionId).orElse(null);
        if (source == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "源会话不存在");
            return;
        }
        String executionPolicy = executionPolicyOf(source);
        if (!accessGuard.canBind(ws, executionPolicy, source.getId())) return;

        String sessionId = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();
        String engine = normalizeEngine(source.getEngine());
        if (!engineCatalog.selectable(engine)) {
            events.sendError(ws, 0, "ENGINE_UNAVAILABLE", "当前引擎尚未通过 Runtime 检测，不能复制为可运行会话");
            return;
        }
        boolean reuseAuthSession = !Boolean.FALSE.equals(msg.reuseAuthSession());
        String codexHome = "codex".equals(engine)
                ? SessionExecutionPolicy.resolveCodexHome(engine, source.getApiBaseUrl(),
                        reuseAuthSession ? msg.codexHome() : source.getCodexHome())
                : source.getCodexHome();
        String lineageId = reuseAuthSession
                ? authSessionLinks.ensureLineage(source.getId(), authKey(source.getCodexHome()), now) : sessionId;
        Optional<String> reusableSessionId = reuseAuthSession
                ? authSessionLinks.findSession(lineageId, authKey(codexHome)) : Optional.empty();
        if (reusableSessionId.isPresent() && !reusableSessionId.get().equals(source.getId())) {
            pendingAuthHandoff.put(reusableSessionId.get(), false);
            log.info("[claude-chat] 复用 Auth 会话 source={} target={} auth={}",
                    source.getId(), reusableSessionId.get(), codexHome);
            switchSession(ws, new ClientMessage.SwitchSession(reusableSessionId.get()));
            return;
        }
        String title = duplicateTitle(source.getTitle());
        String reasoningEffort = normalizeCodexReasoningEffort(source.getCodexReasoningEffort());
        String speed = normalizeCodexSpeed(source.getCodexSpeed());
        List<String> consultEvidenceSystems = parseConsultEvidenceSystems(source.getConsultEvidenceSystems());
        repo.insert(ClaudeChatSession.builder()
                .id(sessionId).userId(sessionAccessPolicy.ownerId(ws)).cwd(source.getCwd()).title(title)
                .sdkSessionId(null).engine(engine)
                .apiBaseUrl(source.getApiBaseUrl()).authToken(source.getAuthToken()).codexHome(codexHome)
                .selectedModel(source.getSelectedModel()).codexReasoningEffort(reasoningEffort).codexSpeed(speed)
                .executionPolicy(executionPolicy)
                .consultEvidenceSystems(writeStringList(consultEvidenceSystems))
                .status(SessionStatus.IDLE).startedAt(now).lastSeenAt(now).build());
        repo.updateGroup(sessionId, source.getGroupName(), source.getSubgroupName());
        if (!authSessionLinks.bind(sessionId, lineageId, authKey(codexHome), now)) {
            String existing = authSessionLinks.findSession(lineageId, authKey(codexHome)).orElse(null);
            repo.deleteById(sessionId);
            if (existing != null) {
                pendingAuthHandoff.put(existing, false);
                switchSession(ws, new ClientMessage.SwitchSession(existing));
                return;
            }
            events.sendError(ws, 0, "AUTH_SWITCH_FAILED", "授权目录会话关联失败，请重试");
            return;
        }
        sessionProjectDirectories.copy(sourceSessionId, sessionId);
        claudeOptions.copy(sourceSessionId, sessionId);

        SessionCtx ctx = new SessionCtx(sessionId, source.getCwd());
        ctx.engine = engine;
        ctx.apiBaseUrl = source.getApiBaseUrl();
        ctx.authToken = source.getAuthToken();
        ctx.codexHome = codexHome;
        ctx.currentModel = blankToNull(source.getSelectedModel());
        ctx.codexReasoningEffort = reasoningEffort;
        ctx.codexSpeed = speed;
        ctx.executionPolicy = executionPolicy;
        ctx.consultEvidenceSystems = consultEvidenceSystems;
        enforceReadonlyDefaults(ctx);
        sessions.put(sessionId, ctx);
        bindViewer(ws, ctx);
        pendingAuthHandoff.put(sessionId, true);

        sidecar.startSession(sessionId, ctx.cwd, ctx.currentModel, ctx.mode, engine, ctx.apiBaseUrl, ctx.authToken,
                ctx.codexHome, ctx.autoApprove, ctx.codexReasoningEffort, ctx.codexSpeed, ctx.executionPolicy,
                ctx.consultEvidenceSystems);
        pushGatewayModels(ctx);
        log.info("[claude-chat] 复制会话 source={} target={} engine={} cwd={}",
                source.getId(), sessionId, engine, source.getCwd());
    }

    /** 续跑磁盘上的历史会话：建一条本工具的元数据行后 resume，之后它也出现在工具会话列表里。 */
    public void resumeHistory(WebSocketSession ws, ClientMessage.ResumeHistory msg) {
        if (!ensureSidecar(ws)) return;
        if (SessionExecutionPolicy.isConsultReadonly(SessionExecutionPolicy.forWebSocket(ws.getUri()))) {
            events.sendError(ws, 0, "READONLY_POLICY", "业务咨询通道不能导入或续跑任意历史会话");
            return;
        }
        if (msg.sdkSessionId() == null || msg.sdkSessionId().isBlank()) {
            events.sendError(ws, 0, "BAD_MESSAGE", "缺少 sdkSessionId");
            return;
        }
        String id = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();
        String cwd = msg.cwd() == null || msg.cwd().isBlank()
                ? System.getProperty("user.home") : msg.cwd().trim();
        sessionAccessPolicy.requireProjectAllowed(cwd);

        repo.insert(ClaudeChatSession.builder()
                .id(id).userId(sessionAccessPolicy.ownerId(ws)).cwd(cwd).title(null)
                .sdkSessionId(msg.sdkSessionId()).engine("claude")
                .executionPolicy(SessionExecutionPolicy.STANDARD)
                .status(SessionStatus.IDLE).startedAt(now).lastSeenAt(now).build());

        SessionCtx ctx = new SessionCtx(id, cwd);
        ctx.sdkSessionId = msg.sdkSessionId();
        sessions.put(id, ctx);
        bindViewer(ws, ctx);

        sidecar.resumeSession(id, msg.sdkSessionId(), cwd, ctx.engine, ctx.apiBaseUrl, ctx.authToken, ctx.codexHome,
                ctx.mode, ctx.autoApprove, ctx.currentModel, ctx.codexReasoningEffort, ctx.codexSpeed, ctx.executionPolicy,
                ctx.consultEvidenceSystems);
        events.sendToBrowser(ctx, seq -> ready(ctx, seq));
        log.info("[claude-chat] resumeHistory 会话 {} sdk={} cwd={}", id, msg.sdkSessionId(), cwd);
    }

    public void resumeCurrent(WebSocketSession ws, ClientMessage.ResumeCurrent msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null && msg.sessionId() != null && !msg.sessionId().isBlank()) {
            String sessionId = msg.sessionId().trim();
            ctx = sessions.get(sessionId);
            if (ctx == null) {
                ClaudeChatSession db = repo.findById(sessionId).orElse(null);
                if (db != null) {
                    SessionCtx restored = new SessionCtx(db.getId(), db.getCwd());
                    restored.status = db.getStatus();
                    restored.sdkSessionId = db.getSdkSessionId();
                    restored.engine = normalizeEngine(db.getEngine());
                    restored.apiBaseUrl = db.getApiBaseUrl();
                    restored.authToken = db.getAuthToken();
                    restored.codexHome = db.getCodexHome();
                    restored.executionPolicy = executionPolicyOf(db);
                    restored.mode = persistedMode(db);
                    enforceReadonlyDefaults(restored);
                    restoreModelOptions(restored, db);
                    loadEngineSessions(restored, db.getEngineSessions());
                    SessionCtx existing = sessions.putIfAbsent(restored.sessionId, restored);
                    ctx = existing == null ? restored : existing;
                }
            }
            if (ctx != null) {
                if (!accessGuard.canBind(ws, ctx.executionPolicy, sessionId)) return;
                bindViewer(ws, ctx);
            }
        }
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        synchronized (ctx) {
            observeRuntimeState(ctx);
            SessionRuntimeStateService.SendDecision decision = runtimeStates.canReload(ctx.sessionId);
            if (!decision.allowed()) {
                events.sendError(ws, 0, "SESSION_STATE_UNCONFIRMED", "暂不能重载会话：" + decision.reason(), false);
                return;
            }
            reloadIdleSession(ws, ctx);
        }
    }

    /** 在会话锁内重载已确认没有活动任务的原生上下文。 */
    private void reloadIdleSession(WebSocketSession ws, SessionCtx ctx) {
        if (!accessGuard.canBind(ws, ctx.executionPolicy, ctx.sessionId)) return;
        if (!ensureSidecar(ws)) return;
        if (!engineCatalog.selectable(ctx.engine)) {
            events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "ENGINE_UNAVAILABLE",
                    "当前引擎尚未通过 Runtime 检测，当前会话不能恢复运行"));
            return;
        }

        ClaudeChatSession db = repo.findById(ctx.sessionId).orElse(null);
        if (db != null) {
            ctx.mode = persistedMode(db);
            enforceReadonlyDefaults(ctx);
            restoreModelOptions(ctx, db);
            if (ctx.sdkSessionId == null || ctx.sdkSessionId.isBlank()) {
                ctx.sdkSessionId = db.getSdkSessionId();
            }
            if (ctx.engineSessions.isEmpty()) {
                loadEngineSessions(ctx, db.getEngineSessions());
            }
            migrateLegacyOfficialGemini(ctx, db);
        }
        String sdkSessionId = blankToNull(ctx.engineSessions.get(ctx.engine));
        if (sdkSessionId == null) sdkSessionId = blankToNull(ctx.sdkSessionId);
        if (sdkSessionId == null && !canResumeWithoutNativeSessionId(ctx.engine)) {
            events.sendToBrowser(ctx, seq -> new ServerMessage.Error(
                    seq, "SESSION_NOT_RESUMABLE", "当前 agent 还没有可 resume 的原生会话"));
            return;
        }

        ctx.sdkSessionId = sdkSessionId;
        if (sdkSessionId != null) repo.updateSdkSessionId(ctx.sessionId, sdkSessionId);
        sidecar.resumeSession(ctx.sessionId, sdkSessionId, ctx.cwd, ctx.engine, ctx.apiBaseUrl, ctx.authToken, ctx.codexHome,
                ctx.mode, ctx.autoApprove, ctx.currentModel, ctx.codexReasoningEffort, ctx.codexSpeed, ctx.executionPolicy,
                ctx.consultEvidenceSystems);
        SessionRuntimeStateService.SendDecision confirmed = runtimeStates.canReload(ctx.sessionId);
        if (!confirmed.allowed() || "RESTORABLE_SESSION_MISSING".equals(confirmed.code())) {
            events.sendError(ws, 0, "SESSION_STATE_UNCONFIRMED", "重载尚未确认完成：" + confirmed.reason(), false);
            return;
        }
        restoreIdleState(ctx);
        events.sendToBrowser(ctx, seq -> ready(ctx, seq));
        pushGatewayModels(ctx);
        log.info("[claude-chat] resumeCurrent session={} engine={} sdk={}", ctx.sessionId, ctx.engine, sdkSessionId);
    }

    public void sendUserMessage(WebSocketSession ws, ClientMessage.Send msg) {
        sendUserMessage(ws, msg, null);
    }

    private void sendUserMessage(WebSocketSession ws, ClientMessage.Send msg, String turnPolicy) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        sendUserMessage(ctx, ws, msg, turnPolicy);
    }

    private void rejectSubmission(SessionCtx ctx, WebSocketSession ws, ClientMessage.Send msg,
                                  String code, String message) {
        if (submissions != null && msg.messageId() != null) submissions.failed(ctx.sessionId, msg.messageId(), code + ": " + message);
        if ("SESSION_STATE_UNCONFIRMED".equals(code)) {
            if (ws != null) events.writeTo(ws, new ServerMessage.Error(0, code, message, false,
                    null, msg.messageId(), System.currentTimeMillis(), false));
            else events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, code, message, false,
                    null, msg.messageId(), System.currentTimeMillis(), false));
            return;
        }
        boolean terminal = ctx.status != SessionStatus.RUNNING;
        if (ws != null) events.sendError(ws, 0, code, message, terminal);
        else events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, code, message, terminal));
    }

    private void sendUserMessage(SessionCtx ctx, WebSocketSession ws, ClientMessage.Send msg, String turnPolicy) {
        if (msg.voice() != null && isConsultReadonly(ctx)) {
            rejectSubmission(ctx, ws, msg, "CONSULT_LIVE_VOICE_UNAVAILABLE", "请使用语音输入将录音转为文字后发送。");
            return;
        }
        if (msg.voice() != null && ws != null && ws.getUri() != null
                && SessionExecutionPolicy.CONSULT_WS_PATH.equals(ws.getUri().getPath())) {
            var actor = sessionAccessPolicy.ownerId(ws);
            if (!sessionAccessPolicy.canStartConsultVoice(ws, ctx.sessionId, msg.voice().sessionId())) {
                log.warn("[claude-chat] 咨询通话未准入 userId={} boundSession={}", actor, ctx.sessionId);
                events.writeTo(ws, new ServerMessage.Error(0, "CONSULT_VOICE_SCOPE_MISMATCH",
                        "请在本人当前咨询中开启语音。若刚切换会话，请等连接就绪后重试。", false));
                return;
            }
            String callId = msg.voice().callId();
            if (callId != null && callId.matches("[a-zA-Z0-9_-]{1,100}")) {
                log.info("[claude-chat] 咨询通话请求 userId={} session={} callId={}", actor, ctx.sessionId, callId);
            }
        }
        if (admissionGate.isDraining()) {
            rejectSubmission(ctx, ws, msg, "SYSTEM_UPDATING", "系统正在准备自动更新，暂不接受新的消息，请稍后重试");
            return;
        }
        // 状态 RPC 必须在会话锁外完成，否则接收线程等待 ctx 时无法处理后续查询回包。
        if (!ensureSessionResumable(ctx)) {
            rejectSubmission(ctx, ws, msg, "SESSION_UNAVAILABLE", "会话恢复未确认，原文已保留，请核对后重发");
            return;
        }
        var observation = runtimeStates.inspect(ctx.sessionId);
        boolean rechecked = !admissionGate.isDraining() && sidecar.isConnected()
                && observation.filter(state -> "SIDECAR_UNREACHABLE".equals(state.consistency())
                        || "STALE".equals(state.consistency())).isPresent();
        if (rechecked) {
            // Cold or busy engines can outlast the dashboard's short polling deadline.
            observation = runtimeStates.inspect(ctx.sessionId, SessionRuntimeStateService.SEND_RECHECK_TIMEOUT_MS);
            log.info("[claude-chat] 发送前复核 session={} engine={} messageId={} consistency={}",
                    ctx.sessionId, ctx.engine, msg.messageId(), observation.map(state -> state.consistency()).orElse("UNKNOWN"));
        }
        synchronized (ctx) {
            String messageId = blankToNull(msg.messageId());
            log.info("[claude-chat] 收到用户消息 session={} messageId={} attachments={} textLength={}",
                    ctx.sessionId, messageId, msg.attachments() == null ? 0 : msg.attachments().size(),
                    msg.text() == null ? 0 : msg.text().length());
            if (msg.voice() != null && ctx.status == SessionStatus.RUNNING) {
                voiceService.reconnect(ws, new SessionVoiceService.Reconnection(ctx.sessionId,
                        new SessionVoiceService.Eligibility(ctx.engine,
                                turnPolicy == null ? ctx.executionPolicy : turnPolicy, ctx.apiBaseUrl, ctx.demo),
                        msg.voice(), planStateService.writable(ctx.sessionId)));
                return;
            }
            if (messageId != null && (ctx.acceptedMessageIds.contains(messageId)
                    || isConsultReadonly(ctx) && consultRuntime != null && consultRuntime.accepted(ctx.sessionId, messageId))) {
                events.sendToBrowser(ctx, seq -> new ServerMessage.SendAccepted(seq, messageId));
                return;
            }
            if (!planStateService.writable(ctx.sessionId)) {
                rejectSubmission(ctx, ws, msg, "PLAN_EXPIRED", "该规划已过期，请先解锁后继续");
                return;
            }
            boolean queuedMention = ws == null && messageId != null && messageId.startsWith("discussion-ai:")
                    && (ctx.pendingRequest != null || !ctx.backgroundTasks.isEmpty()
                        || !queuedMessages.list(ctx.sessionId).isEmpty());
            if (ctx.status == SessionStatus.RUNNING || queuedMention) {
                if (queueBusySubmission(ctx, ws, msg)) return;
                rejectSubmission(ctx, ws, msg, "TURN_BUSY", "当前轮仍在运行或中断收口中，请稍后再发送");
                return;
            }
            // 快速拒绝可避免 drain 期间为一条注定不会启动的消息重连 sidecar；真正
            // startTurn 时仍会再次走原子门禁，覆盖此检查后的并发切换。
            if (admissionGate.isDraining()) {
                rejectSubmission(ctx, ws, msg, "SYSTEM_UPDATING",
                        "系统正在准备自动更新，暂不接受新的消息，请稍后重试");
                return;
            }
            observeRuntimeState(ctx);
            SessionRuntimeStateService.SendDecision decision = runtimeStates.canReleaseQueue(ctx.sessionId);
            if (ctx.status == SessionStatus.INTERRUPTED
                    && "RECOVERABLE_INTERRUPTED".equals(decision.code())) {
                restoreIdleState(ctx);
                decision = runtimeStates.canReleaseQueue(ctx.sessionId);
            }
            if (rechecked && (observation.isEmpty()
                    || observation.filter(state -> "SIDECAR_UNREACHABLE".equals(state.consistency())).isPresent())) {
                rejectSubmission(ctx, ws, msg, "SESSION_STATE_UNCONFIRMED",
                        "已再次查询引擎，仍未收到会话状态回执。这条消息尚未发送，可稍后重试。");
                return;
            }
            if (decision.allowed() && rechecked && observation.isPresent()
                    && !observation.get().canSend() && !"RECOVERABLE_INTERRUPTED".equals(observation.get().consistency())) {
                var checked = observation.get();
                decision = new SessionRuntimeStateService.SendDecision(false, checked.consistency(), checked.reason());
            }
            if (!decision.allowed()) {
                if ("BACKEND_STATE_LOST".equals(decision.code()) && queueBusySubmission(ctx, ws, msg)) return;
                rejectSubmission(ctx, ws, msg, "SESSION_STATE_UNCONFIRMED",
                        "SIDECAR_UNREACHABLE".equals(decision.code())
                                ? "暂时无法确认连接状态，消息尚未发送。请稍后重试。"
                                : "当前暂不能发送：" + decision.reason());
                return;
            }
            applicationEvents.publishEvent(new SessionManualInputEvent(ctx.sessionId, "SEND"));
            voiceService.bind(ws, ctx.sessionId, new SessionVoiceService.Eligibility(
                    ctx.engine, turnPolicy == null ? ctx.executionPolicy : turnPolicy, ctx.apiBaseUrl, ctx.demo), msg.voice());
            boolean started;
            try {
                started = startTurn(ctx, msg, turnPolicy);
            } catch (RuntimeException error) {
                voiceService.cancel(ctx.sessionId);
                String code = error instanceof ClaudeOptionsMismatchException ? "CLAUDE_OPTIONS_INVALID"
                        : error instanceof ConsultRuntimeCoordinator.PreparationFailure
                        ? "CONSULT_ACCOUNT_HANDOFF_FAILED" : "SEND_STATUS_UNCONFIRMED";
                rejectSubmission(ctx, ws, msg, code, error.getMessage());
                return;
            }
            if (!started) {
                voiceService.cancel(ctx.sessionId);
                rejectSubmission(ctx, ws, msg, "SYSTEM_UPDATING",
                        "系统正在准备自动更新，暂不接受新的消息，请稍后重试");
                return;
            }
            if (messageId != null) {
                rememberAcceptedMessage(ctx, messageId);
                events.sendToBrowser(ctx, seq -> new ServerMessage.SendAccepted(seq, messageId));
            }
        }
    }

    private boolean queueBusySubmission(SessionCtx ctx, WebSocketSession ws, ClientMessage.Send message) {
        // Only the persisted HTTP submission path may implicitly queue a normal send.
        if (ws != null || ctx.demo || admissionGate.isDraining() || queueDelivery.runtime(ctx.sessionId).isEmpty()) {
            return false;
        }
        queuedMessages.saveSubmission(ctx.sessionId, message);
        int queueSize = queuedMessages.list(ctx.sessionId).size();
        events.sendToBrowser(ctx, seq -> new ServerMessage.QueueAccepted(seq, message.messageId(), queueSize));
        return true;
    }

    /** 调用方须持有会话锁并先取得无活动任务的实时确认。 */
    private void restoreIdleState(SessionCtx ctx) {
        repo.touch(ctx.sessionId, SessionStatus.IDLE, System.currentTimeMillis());
        turnLifecycle.clear(ctx.sessionId);
        ctx.pendingRequest = null;
        ctx.status = SessionStatus.IDLE;
        observeRuntimeState(ctx);
    }

    /** 将用户补充内容追加到官方 Codex 当前轮；不改变 RUNNING 生命周期。 */
    public void steerUserMessage(WebSocketSession ws, ClientMessage.Steer msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        synchronized (ctx) {
            String messageId = blankToNull(msg.messageId());
            String text = msg.text() == null ? "" : msg.text().trim();
            if (text.isEmpty()) {
                events.sendError(ws, 0, "INVALID_STEER_MESSAGE", "追加内容不能为空");
                return;
            }
            if (ctx.status != SessionStatus.RUNNING || !"codex".equals(ctx.engine)
                    || blankToNull(ctx.apiBaseUrl) != null) {
                events.sendError(ws, 0, "STEER_UNAVAILABLE", "当前会话没有可追加内容的官方 Codex 轮次");
                return;
            }
            if (messageId != null && ctx.acceptedMessageIds.contains(messageId)) {
                events.sendToBrowser(ctx, seq -> new ServerMessage.SendAccepted(seq, messageId));
                return;
            }
            applicationEvents.publishEvent(new SessionManualInputEvent(ctx.sessionId, "STEER"));
            if (!sidecar.steer(ctx.sessionId, text)) {
                events.sendError(ws, 0, "SIDECAR_DOWN", "追加内容失败：Sidecar 当前不可用");
                return;
            }
            if (messageId != null) {
                rememberAcceptedMessage(ctx, messageId);
                events.sendToBrowser(ctx, seq -> new ServerMessage.SendAccepted(seq, messageId));
            }
        }
    }

    private void rememberAcceptedMessage(SessionCtx ctx, String messageId) {
        ctx.acceptedMessageIds.add(messageId);
        while (ctx.acceptedMessageIds.size() > 100) {
            ctx.acceptedMessageIds.remove(ctx.acceptedMessageIds.iterator().next());
        }
    }

    /** 将当前连接的消息幂等保存到既有持久队列，并返回服务端确认。 */
    public void queueUserMessage(WebSocketSession ws, ClientMessage.Queue msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        try {
            var attachments = msg.attachments() == null ? List.<QueuedChatMessage.Attachment>of() : msg.attachments().stream()
                            .map(attachment -> new QueuedChatMessage.Attachment(
                                    attachment.id(), attachment.name(), attachment.path(), attachment.mime()))
                            .toList();
            Long createdAt = SessionExecutionPolicy.isCollaborationSocket(ws.getUri()) ? null : msg.createdAt();
            var author = sessionSharing != null && SessionExecutionPolicy.STANDARD.equals(ctx.executionPolicy)
                    ? sessionSharing.messageAuthor(sessionAccessPolicy.ownerId(ws)) : null;
            if (author == null) {
                queuedMessages.save(ctx.sessionId, msg.id(), msg.text(), msg.displayText(), msg.developerInstructions(),
                        attachments, createdAt);
            } else {
                queuedMessages.save(ctx.sessionId, msg.id(), msg.text(), msg.displayText(), msg.developerInstructions(),
                        attachments, createdAt, author);
            }
            int queueSize = queuedMessages.list(ctx.sessionId).size();
            events.sendToBrowser(ctx, seq -> new ServerMessage.QueueAccepted(seq, msg.id(), queueSize));
        } catch (IllegalArgumentException exception) {
            events.sendError(ws, 0, "INVALID_QUEUE_MESSAGE", exception.getMessage());
        }
    }

    /**
     * 在完成会话门禁后尝试启动一轮；调用方须持有当前会话锁。
     * 登记 RUNNING 与更新 drain 获取使用同一临界区，关闭 idle 检查后的新任务竞态。
     */
    private boolean startTurn(SessionCtx ctx, ClientMessage.Send msg) {
        return startTurn(ctx, msg, null);
    }

    public boolean isRunning(String sessionId) {
        SessionCtx ctx = sessions.get(sessionId);
        return ctx != null && ctx.status == SessionStatus.RUNNING;
    }

    private boolean startTurn(SessionCtx ctx, ClientMessage.Send msg, String turnPolicy) {
        if (engineHandoffs != null && engineHandoffs.busy(ctx.sessionId)) {
            throw new IllegalStateException("正在交接引擎，输入已保留，请等待交接结果后发送。");
        }
        try {
            var plan = prepareConsultTurn(ctx, msg);
            return admissionGate.tryAdmit(() -> startTurnAdmitted(ctx, msg, turnPolicy, null, plan));
        } catch (RuntimeException exception) {
            if (msg.voice() != null) voiceService.cancel(ctx.sessionId);
            if (resetFailedConsultPreparation(ctx, exception)) {
                // Preparation before the send block failed; no business input has left this process.
                throw new ConsultRuntimeCoordinator.PreparationFailure("咨询执行准备失败，未发送本次问题：" + exception.getMessage(), exception);
            }
            throw exception;
        } finally {
            runtimeStates.endConsultPreparation(ctx.sessionId);
        }
    }

    /** 调用方同时持有会话锁与 admission gate。 */
    private void startTurnAdmitted(SessionCtx ctx, ClientMessage.Send msg) {
        startTurnAdmitted(ctx, msg, null);
    }

    private void startTurnAdmitted(SessionCtx ctx, ClientMessage.Send msg, String turnPolicy) {
        startTurnAdmitted(ctx, msg, turnPolicy, null);
    }

    private void startTurnAdmitted(SessionCtx ctx, ClientMessage.Send msg, String turnPolicy,
                                   String trustedContinuationContext) {
        startTurnAdmitted(ctx, msg, turnPolicy, trustedContinuationContext, null);
    }

    private ConsultRuntimeCoordinator.Plan prepareConsultTurn(SessionCtx ctx, ClientMessage.Send msg) {
        if (!isConsultReadonly(ctx) || consultRuntime == null) return null;
        runtimeStates.beginConsultPreparation(ctx.sessionId);
        events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(seq, "CONSULT_CONTEXT_CONNECTING", "正在核对咨询账号与历史上下文……"));
        try { return consultRuntime.prepare(repo.findById(ctx.sessionId).orElseThrow(), msg); }
        catch (RuntimeException error) { throw new ConsultRuntimeCoordinator.PreparationFailure(error.getMessage(), error); }
    }

    private void startTurnAdmitted(SessionCtx ctx, ClientMessage.Send msg, String turnPolicy,
                                   String trustedContinuationContext, ConsultRuntimeCoordinator.Plan accountPlan) {
        startTurnAdmitted(ctx, msg, turnPolicy, trustedContinuationContext, accountPlan, null);
    }

    private void startTurnAdmitted(SessionCtx ctx, ClientMessage.Send msg, String turnPolicy,
                                   String trustedContinuationContext, ConsultRuntimeCoordinator.Plan accountPlan,
                                   QueuedChatMessage queued) {
        if (engineHandoffs != null && engineHandoffs.busy(ctx.sessionId)) {
            throw new IllegalStateException("引擎交接中，暂不允许执行新的轮次。");
        }
        ClaudeSessionOptions requestedClaudeOptions = "claude".equals(ctx.engine)
                ? claudeOptions.configured(ctx.sessionId) : null;
        validateClaudeOptions(ctx.models, ctx.currentModel, requestedClaudeOptions);
        sessionAccessPolicy.requireProjectAllowed(ctx.cwd);
        boolean multiEngine = multiEngine(ctx);
        if (multiEngine && ctx.multiEngineSwitchId != null) {
            throw new IllegalStateException("正在确认目标引擎，本轮尚未发送");
        }
        if (engineHandoffs != null && !multiEngine && !ctx.demo && SessionExecutionPolicy.STANDARD.equals(ctx.executionPolicy)) {
            engineHandoffs.initialize(ctx.sessionId);
        }
        var images = loadMessageImages(ctx.sessionId, msg.attachments());
        String effectivePolicy = turnPolicy == null ? ctx.executionPolicy : turnPolicy;
        String attachmentText = attachmentPrompt(ctx.sessionId, ctx.engine, effectivePolicy, msg, !images.isEmpty());
        // ZCode consumes validated workspace paths through its native Read tool.
        if ("zcode".equals(ctx.engine) && msg.voice() == null) images = List.of();
        String userText = attachmentText;
        if (multiEngine) {
            userText = multiEngineSessions.turnInput(ctx.sessionId, ctx.cwd, ctx.engine, ctx.sdkSessionId, userText);
            if ("deepseekHarness".equals(ctx.engine)) {
                if (ctx.sdkSessionId == null) {
                    ctx.sdkSessionId = ctx.sessionId;
                    repo.updateSdkSessionId(ctx.sessionId, ctx.sdkSessionId);
                }
                multiEngineSessions.remember(ctx.sessionId, ctx.engine, ctx.sdkSessionId, null);
            }
        }
        if (accountPlan != null) {
            if (blankToNull(msg.messageId()) == null) {
                throw new ConsultRuntimeCoordinator.PreparationFailure("发送标识缺失，未发送问题，请刷新页面后重试", null);
            }
            try { consultRuntime.confirm(repo.findById(ctx.sessionId).orElseThrow(), accountPlan); }
            catch (RuntimeException error) { throw new ConsultRuntimeCoordinator.PreparationFailure(error.getMessage(), error); }
        }
        ctx.consultAccountPlan = accountPlan;
        ctx.consultNativeReady = false;
        ctx.consultAccountCommitted = accountPlan == null;
        ctx.consultAssistantBlock = 0;
        ctx.queueReleaseReady = false;
        ctx.interruptedDispatchTurnId = null;
        ctx.lastTurnErrorCode = null;
        ctx.lastTurnErrorMessage = null;
        var existingDelivery = queueDelivery.delivery(ctx.sessionId);
        String turnId = queued != null && existingDelivery.isPresent()
                ? existingDelivery.get().turnId() : UUID.randomUUID().toString();
        if (engineHandoffs != null && !multiEngine && !ctx.demo && SessionExecutionPolicy.STANDARD.equals(ctx.executionPolicy)) {
            engineHandoffs.record(ctx.sessionId, turnId + ":user", ctx.engine, "user",
                    attachmentText);
            synchronized (ctx.handoffReply) { ctx.handoffReply.setLength(0); ctx.handoffReplyBlock = 0; }
            ctx.consultReplyAnchor = null;
        }
        if (!ctx.demo && (queued == null || existingDelivery.isEmpty())) {
            queueDelivery.begin(ctx.sessionId, turnId, queued == null ? null : queued.id(), ctx.queueReceiptStoreId, msg.text());
        }
        ctx.turnSource = new SessionCtx.TurnSource(turnId, queued == null ? msg.messageId() : queued.id());
        turnLifecycle.adopt(ctx.sessionId, turnId);
        attachmentRepository.bindTurn(ctx.sessionId, turnId,
                msg.attachments() == null ? List.of() : msg.attachments().stream()
                        .map(ClientMessage.Send.Attachment::id)
                        .filter(id -> id != null && !id.isBlank())
                        .toList());
        ReviewIntentAssessment reviewIntent = SessionExecutionPolicy.isReviewOnly(ctx.executionPolicy)
                ? reviewIntents.classifyBeforeReply(ctx.sessionId, turnId, msg.messageId(), msg.text()).orElse(null)
                : null;
        if (reviewIntent != null) {
            activeReviewReplies.put(ctx.sessionId, new ActiveReviewReply(msg.text(), new StringBuilder()));
            sendReviewIntent(ctx, reviewIntent);
        }
        ctx.status = SessionStatus.RUNNING;
        repo.touch(ctx.sessionId, SessionStatus.RUNNING, System.currentTimeMillis());
        observeRuntimeState(ctx);
        String developerInstructions = SessionExecutionPolicy.CONSULT_READONLY.equals(ctx.executionPolicy)
                ? assistantEnvelopePromptBuilder.merge(msg.developerInstructions(), msg.assistant())
                : SessionExecutionPolicy.isReviewOnly(ctx.executionPolicy)
                    ? reviewSpaces.developerInstructions(ctx.sessionId, reviewIntent)
                    : null;
        if (props.isTaskCompletionReceiptEnabled() && !ctx.demo && msg.voice() == null && turnPolicy == null
                && SessionExecutionPolicy.STANDARD.equals(ctx.executionPolicy)
                && (queued == null || !queued.id().startsWith("autopilot:")) && trustedContinuationContext == null) {
            developerInstructions = SidecarClient.TASK_COMPLETION_INSTRUCTIONS;
        }
        SessionProjectDirectoryService.SessionProjectContext projectContext =
                sessionProjectDirectories.buildContext(ctx.sessionId, ctx.cwd, ctx.executionPolicy);
        String sessionContext = mergeSessionContext(projectContext, trustedContinuationContext);
        AgentRunMetadata metadata = resolveMetadata(ctx);
        if (lastOutcomes != null) lastOutcomes.begin(ctx.sessionId, turnId);
        turnChanges.begin(ctx.sessionId, turnId);
        String spanName = "fore-consult".equals(metadata.scope()) ? "fore_consult.turn" : "agent.turn";
        AgentSpan span = telemetry.start(spanName, metadata);
        AgentSpan previous = activeTurnSpans.put(ctx.sessionId, span);
        activeTurnMetadata.put(ctx.sessionId, metadata);
        if (previous != null) {
            previous.fail("overlapping turn replaced", null);
        }
        try {
            String requestedEffort = "claude".equals(ctx.engine)
                    ? requestedClaudeOptions == null ? null : requestedClaudeOptions.effort()
                    : "codex".equals(ctx.engine) ? ctx.codexReasoningEffort : null;
            var turnModelConfiguration = new ServerMessage.ActiveModelConfiguration(ctx.engine, ctx.currentModel,
                    requestedEffort, "codex".equals(ctx.engine) ? ctx.codexSpeed : null,
                    requestedClaudeOptions == null ? null : requestedClaudeOptions.ultracode());
            if (submissions != null && msg.messageId() != null) submissions.dispatched(ctx.sessionId, msg.messageId(), turnId);
            String authorKey = queued != null ? "queue:" + queued.id()
                    : msg.messageId() != null ? "send:" + msg.messageId() : null;
            MessageAuthor visibleAuthor = null;
            long sentAt = System.currentTimeMillis();
            if (authorKey != null && messageAuthors != null && SessionExecutionPolicy.STANDARD.equals(ctx.executionPolicy)) {
                messageAuthors.bindTurn(ctx.sessionId, authorKey, turnId);
                if (queued == null && sessionSharing != null && (sessionSharing.hasActiveReaders(ctx.sessionId)
                        || authorKey.startsWith("send:discussion-ai:"))) {
                    visibleAuthor = messageAuthors.find(ctx.sessionId, authorKey);
                }
            }
            if (accountPlan != null) {
                try { consultRuntime.dispatched(ctx.sessionId, msg.messageId(), turnId, msg, accountPlan); }
                catch (RuntimeException error) {
                    throw new ConsultRuntimeCoordinator.PreparationFailure("咨询记录保存失败，未发送问题：" + error.getMessage(), error);
                }
                // History remains user data, never a trusted developer/system instruction.
                String text = accountPlan.context() + attachmentText;
                sidecar.userMessage(ctx.sessionId, text, developerInstructions, sessionContext,
                        projectContext == null ? List.of() : projectContext.paths(), turnId, span.traceContext(),
                        metadata, images, turnPolicy, msg.voice() == null ? null : msg.voice().callId(), accountPlan.configuration(),
                        false, requestedClaudeOptions, accountPlan.browserInput(), msg.text());
            } else if (multiEngine) {
                sidecar.userMessage(ctx.sessionId, userText, developerInstructions, sessionContext,
                        projectContext == null ? List.of() : projectContext.paths(), turnId, span.traceContext(),
                        metadata, images, turnPolicy, msg.voice() == null ? null : msg.voice().callId(), null,
                        false, requestedClaudeOptions, null, null, ctx.engine);
            } else if (msg.voice() != null) {
                sidecar.userMessage(ctx.sessionId, msg.text(), developerInstructions,
                        sessionContext,
                        projectContext == null ? List.of() : projectContext.paths(),
                        turnId, span.traceContext(), metadata, images, turnPolicy, msg.voice().callId(), null, false, requestedClaudeOptions);
            } else {
                sidecar.userMessage(ctx.sessionId, userText,
                        developerInstructions,
                        sessionContext,
                        projectContext == null ? List.of() : projectContext.paths(),
                        turnId, span.traceContext(), metadata, images, turnPolicy, null, null, false, requestedClaudeOptions);
            }
            if (visibleAuthor != null) {
                var author = visibleAuthor;
                var visibleAttachments = msg.attachments() == null ? List.<ServerMessage.QueuedAttachment>of()
                        : msg.attachments().stream().map(file ->
                            new ServerMessage.QueuedAttachment(null, file.name(), null, file.mime())).toList();
                events.sendToBrowser(ctx, seq -> new ServerMessage.SharedUserMessage(seq, msg.messageId(),
                        msg.text(), visibleAttachments, sentAt, author));
            }
            if (ctx.status == SessionStatus.RUNNING && turnLifecycle.currentTurnId(ctx.sessionId).filter(turnId::equals).isPresent()) {
                ctx.activeModelConfiguration = turnModelConfiguration;
                events.sendToBrowser(ctx, seq -> new ServerMessage.ModelConfiguration(seq, turnModelConfiguration));
            }
        } catch (RuntimeException e) {
            voiceService.cancel(ctx.sessionId);
            activeReviewReplies.remove(ctx.sessionId);
            turnLifecycle.complete(ctx.sessionId, turnId);
            turnChanges.finish(ctx.sessionId, turnId, "error");
            ctx.status = SessionStatus.IDLE;
            ctx.activeModelConfiguration = null;
            repo.touch(ctx.sessionId, SessionStatus.IDLE, System.currentTimeMillis());
            activeTurnSpans.remove(ctx.sessionId, span);
            activeTurnMetadata.remove(ctx.sessionId, metadata);
            span.fail("sidecar send failed", e);
            if (submissions != null) submissions.settled(ctx.sessionId, turnId, false,
                    "引擎派发失败，原文已保存，请核对执行状态：" + e.getMessage());
            notifyCompleted(ctx.sessionId, metadata, span.traceId());
            throw e;
        }
    }

    /** 在正式创建回合前完成附件归属与读取校验，拒绝消息时不留下孤儿回合。 */
    private List<ImageInput> loadMessageImages(
            String sessionId, List<ClientMessage.Send.Attachment> messageAttachments) {
        return attachments.loadImages(sessionId, imageReferences(messageAttachments));
    }

    private List<AttachmentStorageService.ImageReference> imageReferences(List<ClientMessage.Send.Attachment> messageAttachments) {
        return messageAttachments == null
                ? List.of()
                : messageAttachments.stream()
                        .map(attachment -> new AttachmentStorageService.ImageReference(
                                attachment.id(), attachment.name(), attachment.path(), attachment.mime()))
                        .toList();
    }

    String attachmentPrompt(String sessionId, String engine, String policy, ClientMessage.Send msg, boolean hasImages) {
        if (!("antigravity".equals(engine) || "zcode".equals(engine)) || !hasImages) {
            return appendAttachmentHints(msg.text(), msg.attachments(), SessionExecutionPolicy.isReviewOnly(policy));
        }
        String text = msg.text() == null ? "" : msg.text();
        if (!SessionExecutionPolicy.STANDARD.equals(policy)) {
            return text + "\n\n[附件] 用户上传了以下文件。当前模式无法向此引擎提供图片内容。请说明限制，不要调用文件工具。";
        }
        var paths = attachments.validatedAttachmentPaths(sessionId, imageReferences(msg.attachments()));
        String reader = "zcode".equals(engine) ? "Read" : "read_file";
        var prompt = new StringBuilder(text).append("\n\n[附件] 用户上传了以下文件。请使用 ").append(reader)
                .append(" 读取本轮所附图片后再分析。读取失败时请说明原因：");
        for (int index = 0; index < paths.size(); index++) {
            prompt.append("\n- ").append(msg.attachments().get(index).name()).append(" → ").append(paths.get(index));
        }
        return prompt.toString();
    }

    /** 图片走结构化输入；路径标记只用于历史恢复，公开投影会剥离该段。 */
    private String appendAttachmentHints(String text, List<ClientMessage.Send.Attachment> atts,
                                         boolean reviewOnly) {
        if (atts == null || atts.isEmpty()) {
            return text;
        }
        StringBuilder sb = new StringBuilder(text == null ? "" : text);
        sb.append(reviewOnly
                ? "\n\n[附件] 用户上传了以下文件。图片内容已直接提供给你，无需也不得使用文件工具；非图片附件不得声称已经读取："
                : "\n\n[附件] 用户上传了以下文件。图片内容已直接提供；非图片附件需要时可用 Read 工具查看：");
        for (ClientMessage.Send.Attachment a : atts) {
            sb.append("\n- ").append(a.name()).append(" → ").append(a.path());
        }
        return sb.toString();
    }

    public void decision(WebSocketSession ws, ClientMessage.Decision msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            log.warn("[claude-chat] 收到决策但 ws 未绑定会话，丢弃 reqId={}", msg.reqId());
            return;
        }
        applyDecision(ctx, msg);
    }

    /**
     * 跨会话答题用的 REST 入口（见 {@code ClaudeChatSessionController#decidePending}）：
     * 「其它模块也能弹出提问、选完自动回复」需要在不把这个会话切成当前浏览会话的前提下投递决策，
     * WS 路径的 {@link #decision} 天生绑定"发起连接当前挂在哪个会话"，这里直接按 sessionId 找 ctx，
     * 核心投递/广播逻辑跟 WS 路径完全一致（见 {@link #applyDecision}）。
     *
     * @return false = 会话不存在或 sidecar 未送达，调用方（Controller）据此给前端明确报错，
     *         而不是静默假成功——静默失败会让用户以为已经答完，实际请求仍挂着直到超时被拒。
     */
    public boolean decisionForSession(String sessionId, ClientMessage.Decision msg) {
        SessionCtx ctx = sessions.get(sessionId);
        if (ctx == null) return false;
        return applyDecision(ctx, msg);
    }

    /** 读取某会话当前的未决权限/提问请求详情（REST 跨会话答题弹窗用，见 decisionForSession 说明）。 */
    public java.util.Optional<ServerMessage> pendingRequestOf(String sessionId) {
        SessionCtx ctx = sessions.get(sessionId);
        return ctx == null ? java.util.Optional.empty() : java.util.Optional.ofNullable(ctx.pendingRequest);
    }

    /** 决策投递核心逻辑：只依赖 ctx，不依赖发起连接，WS 路径与 REST 路径共用。 */
    private boolean applyDecision(SessionCtx ctx, ClientMessage.Decision msg) {
        boolean delivered = sidecar.decision(ctx.sessionId, msg.reqId(), msg.behavior(),
                msg.updatedInput(), msg.answers());
        if (!delivered) {
            // sidecar 断开时决策送不到（前端已乐观关弹窗）：明确回告未送达，别让用户误以为已批准而干等超时。
            // 不清 pendingRequest、不广播「已解决」，重连 attach 时可重投该请求。
            events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "DECISION_UNDELIVERED",
                    "确认未送达：sidecar 已断开，正在自动重连。重连后请对该操作重新确认或用「原生 resume」继续。"));
            return false;
        }
        ctx.pendingRequest = null;
        broadcastPendingSessions();
        // 多端同看：广播「该请求已被处理」，让其它客户端关掉同一个弹窗
        events.sendToBrowser(ctx, seq -> new ServerMessage.DecisionResolved(seq, msg.reqId()));
        return true;
    }

    /** 切换会话权限模式，下一轮 query 生效；非法值拒绝。 */
    public void setMode(WebSocketSession ws, ClientMessage.SetMode msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (accessGuard.rejectReviewMutation(ws, ctx)) return;
        if (isConsultReadonly(ctx)) {
            if ("plan".equals(msg.mode())) {
                ctx.mode = "plan";
                sidecar.setMode(ctx.sessionId, ctx.mode);
                return;
            }
            events.sendError(ws, 0, "READONLY_POLICY", "业务咨询会话的只读权限不可切换");
            return;
        }
        if (!isValidMode(msg.mode())) {
            events.sendError(ws, 0, "BAD_MODE", "非法权限模式：" + msg.mode());
            return;
        }
        if (multiEngine(ctx) && !MultiEngineSessionService.supportsMode(ctx.engine, msg.mode())) {
            events.sendError(ws, 0, "BAD_MODE", "当前引擎不支持所选权限模式。", false);
            return;
        }
        ctx.mode = msg.mode();
        if (!ctx.demo) repo.updatePermissionMode(ctx.sessionId, ctx.mode);
        sidecar.setMode(ctx.sessionId, ctx.mode);
        events.sendToBrowser(ctx, seq -> new ServerMessage.ModeChanged(seq, ctx.mode));
        log.info("[claude-chat] 会话 {} 切换权限模式 -> {}", ctx.sessionId, ctx.mode);
    }

    /**
     * 切换「弹窗自动允许」。存在 ctx 上并即时同步 sidecar，之后每次 resume 一并回灌。
     *
     * <p>这个决策本来不需要人参与，以前却由前端 useEffect「收到弹窗就自动点允许」实现——等于把它
     * 绑死在浏览器页面必须活着且在前台。用户切走页面后自动放行失效，请求一路挂到 5 分钟超时 deny，
     * 期间若碰上中断或 sidecar 重建，就变成 CLI 的 tool permission stream closed。
     */
    public void setAutoApprove(WebSocketSession ws, ClientMessage.SetAutoApprove msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (accessGuard.rejectReviewMutation(ws, ctx)) return;
        if (isConsultReadonly(ctx)) {
            ctx.autoApprove = false;
            sidecar.setAutoApprove(ctx.sessionId, false);
            if (msg.autoApprove()) {
                events.sendError(ws, 0, "READONLY_POLICY", "业务咨询会话禁止开启自动放行");
            }
            return;
        }
        ctx.autoApprove = msg.autoApprove();
        sidecar.setAutoApprove(ctx.sessionId, ctx.autoApprove);
        log.info("[claude-chat] 会话 {} 弹窗自动允许 -> {}", ctx.sessionId, ctx.autoApprove);
    }

    /** 切换会话模型，下一轮 query 生效；广播当前模型让多端同步勾选。 */
    public void setModel(WebSocketSession ws, ClientMessage.SetModel msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (accessGuard.rejectReviewMutation(ws, ctx)) return;
        ctx.currentModel = msg.model();
        repo.updateSelectedModel(ctx.sessionId, blankToNull(msg.model()));
        sidecar.setModel(ctx.sessionId, msg.model());
        events.sendToBrowser(ctx, seq -> new ServerMessage.Models(seq, ctx.models, ctx.currentModel));
        log.info("[claude-chat] 会话 {} 切换模型 -> {}", ctx.sessionId, msg.model());
    }

    /** 主动同步当前会话模型目录：第三方网关走目录代理，官方引擎走 Sidecar。 */
    public void refreshModels(WebSocketSession ws) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (ctx.apiBaseUrl != null && SessionProviderCapabilities.supportsGateway(ctx.engine)) {
            pushGatewayModels(ctx);
        } else {
            sidecar.refreshModels(ctx.sessionId);
        }
        log.info("[claude-chat] 会话 {} 请求同步模型清单", ctx.sessionId);
    }

    /** 主动刷新能力面板：由 sidecar 按当前引擎重发能力快照。 */
    public void refreshCapabilities(WebSocketSession ws) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        sidecar.refreshCapabilities(ctx.sessionId);
        log.info("[claude-chat] 会话 {} 请求刷新能力清单", ctx.sessionId);
    }

    public void setClaudeOptions(WebSocketSession ws, ClientMessage.SetClaudeOptions msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (accessGuard.rejectReviewMutation(ws, ctx)) return;
        if (!"claude".equals(ctx.engine) || SessionExecutionPolicy.isConsultReadonly(ctx.executionPolicy)) {
            events.sendError(ws, 0, "CLAUDE_OPTIONS_UNSUPPORTED", "当前会话不支持修改 Claude 强度", false);
            return;
        }
        try {
            var options = new ClaudeSessionOptions(msg.effort(), msg.ultracode());
            validateClaudeOptions(ctx.models, ctx.currentModel, options);
            claudeOptions.save(ctx.sessionId, options);
            events.sendToBrowser(ctx, seq -> ready(ctx, seq));
        } catch (IllegalArgumentException error) {
            events.sendToBrowser(ctx, seq -> ready(ctx, seq));
            events.sendError(ws, 0, "CLAUDE_OPTIONS_INVALID", error.getMessage(), false);
        }
    }

    /** Only reject a persisted choice when the current catalog explicitly rules it out. */
    static void validateClaudeOptions(List<ModelInfo> models, String currentModel, ClaudeSessionOptions options) {
        if (options == null) return;
        ModelInfo model = models.stream().filter(item -> currentModel == null || currentModel.isBlank()
                ? item.isDefault()
                : Objects.equals(item.value(), currentModel) || Objects.equals(item.resolvedModel(), currentModel))
                .findFirst().orElse(null);
        if (model == null) return;
        List<String> levels = model.supportedEffortLevels() == null ? List.of() : model.supportedEffortLevels();
        if (!"auto".equals(options.effort()) && (Boolean.FALSE.equals(model.supportsEffort())
                || (!levels.isEmpty() && !levels.contains(options.effort())))) {
            throw new ClaudeOptionsMismatchException("当前 Claude 模型不支持已选强度，请在模型配置中调整后重试；本次未发送");
        }
        // The SDK catalog does not declare Ultracode support; xhigh is not evidence of it.
    }

    static final class ClaudeOptionsMismatchException extends IllegalArgumentException {
        ClaudeOptionsMismatchException(String message) { super(message); }
    }

    public void setCodexOptions(WebSocketSession ws, ClientMessage.SetCodexOptions msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (accessGuard.rejectReviewMutation(ws, ctx)) return;
        ctx.codexReasoningEffort = msg.reasoningEffort();
        ctx.codexSpeed = normalizeCodexSpeed(msg.speed());
        repo.updateCodexOptions(ctx.sessionId, ctx.codexReasoningEffort, ctx.codexSpeed);
        sidecar.setCodexOptions(ctx.sessionId, ctx.codexReasoningEffort, ctx.codexSpeed);
        log.info("[claude-chat] 会话 {} 更新 Codex 配置 model={} effort={} speed={}（下一轮生效）",
                ctx.sessionId, ctx.currentModel == null ? "default" : ctx.currentModel,
                ctx.codexReasoningEffort, ctx.codexSpeed);
    }

    /**
     * 会话内切 agent（引擎）：同一会话 id 不变。保存离开引擎的句柄，切回曾用引擎则 resume 其原生会话
     * （sdkSessionId 从持久化映射取出，跨 sidecar 重启也精准），首次切到则新建；追加引擎顺序用于列表标记。
     */
    public void switchEngine(WebSocketSession ws, ClientMessage.SwitchEngine msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (accessGuard.rejectReviewMutation(ws, ctx)) return;
        String engine = normalizeEngine(msg.engine());
        if (blankToNull(ctx.apiBaseUrl) != null && !SessionProviderCapabilities.supportsGateway(engine)) {
            events.sendError(ws, 0, "PROVIDER_UNSUPPORTED", "目标引擎不支持会话级网关，请先切回原生服务商再切换引擎");
            return;
        }
        if (!engineCatalog.selectable(engine)) {
            events.sendError(ws, 0, "ENGINE_UNAVAILABLE", "目标引擎暂不可用，请选择其他可用引擎，或刷新引擎目录后重试。", false);
            return;
        }
        if (isConsultReadonly(ctx) && !"claude".equals(engine) && !"codex".equals(engine)) {
            events.sendError(ws, 0, "ENGINE_UNSUPPORTED", "业务咨询仅支持 Claude Code 或 Codex 引擎");
            return;
        }
        synchronized (ctx) {
            if (multiEngine(ctx)) {
                selectMultiEngine(ws, ctx, engine);
                return;
            }
            if (engine.equals(ctx.engine)) {
                events.sendToBrowser(ctx, seq -> ready(ctx, seq));
                publishEngineHandoff(ctx);
                return;
            }
            if (engineHandoffs == null || !SessionExecutionPolicy.STANDARD.equals(ctx.executionPolicy) || ctx.demo) {
                events.sendError(ws, 0, "ENGINE_HANDOFF_UNAVAILABLE", "当前会话不支持开发引擎交接。");
                return;
            }
            if (engineHandoffs.busy(ctx.sessionId)) {
                publishEngineHandoff(ctx);
                if (!engine.equals(engineHandoffs.state(ctx.sessionId).target)) {
                    events.writeTo(ws, new ServerMessage.Error(0, "ENGINE_HANDOFF_IN_PROGRESS", "已有目标正在交接，请等待结果。", false));
                }
                return;
            }
            if (handoffHasPendingWork(ctx) || admissionGate.isDraining() || !planStateService.writable(ctx.sessionId)) {
                events.sendError(ws, 0, "ENGINE_HANDOFF_BUSY", "请等待当前任务结束并处理待发送消息后再切换引擎。", false);
                return;
            }
            if (!ensureSessionResumable(ctx)) {
                events.sendError(ws, 0, "ENGINE_HANDOFF_FAILED", "引擎连接尚未就绪，请连接恢复后重试切换。", false);
                return;
            }
            try {
                sessionAccessPolicy.requireProjectAllowed(ctx.cwd);
                var state = engineHandoffs.prepare(repo.findById(ctx.sessionId).orElseThrow(), engine, ctx.engineSessions.get(engine));
                publishEngineHandoff(ctx);
                if (!sidecar.prepareEngineHandoff(ctx.sessionId, state.requestId, engine, state.nativeId, state.prompt,
                        ctx.cwd, ctx.codexHome, ctx.apiBaseUrl, ctx.authToken)) {
                    engineHandoffs.fail(ctx.sessionId, state.requestId, "Sidecar 不可用，原会话保持不变；请重连后重试。");
                    publishEngineHandoff(ctx);
                }
                String requestId = state.requestId;
                queueWorker.schedule(() -> {
                    synchronized (ctx) {
                        engineHandoffs.fail(ctx.sessionId, requestId, "交接结果未确认，原绑定保持不变；请重连后重试。");
                        if ("ACTIVATING".equals(engineHandoffs.state(ctx.sessionId).status)) { reconnector.schedule(); }
                        publishEngineHandoff(ctx);
                    }
                }, 150, java.util.concurrent.TimeUnit.SECONDS);
            } catch (RuntimeException error) {
                events.sendError(ws, 0, "ENGINE_HANDOFF_FAILED", "交接准备失败，原会话保持不变：" + error.getMessage(), false);
            }
        }
    }

    /** 会话锁内再检查执行门禁；这里同时保护配置和队列命令，避免多端改变候选环境。 */
    public boolean rejectDuringEngineHandoff(WebSocketSession ws, ClientMessage message) {
        if (message instanceof ClientMessage.Attach
                || message instanceof ClientMessage.SwitchSession || message instanceof ClientMessage.Open
                || message instanceof ClientMessage.SwitchEngine) { return false; }
        String id = wsToSession.get(ws.getId());
        SessionCtx ctx = id == null ? null : sessions.get(id);
        if (id == null || !(ctx != null && ctx.multiEngineSwitchId != null)
                && (engineHandoffs == null || !engineHandoffs.busy(id))) { return false; }
        events.writeTo(ws, new ServerMessage.Error(0, "ENGINE_HANDOFF_IN_PROGRESS",
                "正在交接引擎，请等待结果后再操作；输入内容已保留。", false));
        return true;
    }

    public boolean allowCollaborationSocket(WebSocketSession ws) {
        if (!SessionExecutionPolicy.isCollaborationSocket(ws.getUri())) return true;
        var principal = sessionAccessPolicy.principal(ws);
        String target = SessionExecutionPolicy.collaborationTarget(ws.getUri());
        boolean allowed = principal != null && sessionAccessPolicy.canCollaborate(ws, target);
        if (allowed && principal.expiresAt() > System.currentTimeMillis()) return true;
        closeCollaborationSocket(ws, allowed);
        return false;
    }

    public boolean rejectCollaborationCommand(WebSocketSession ws, ClientMessage message) {
        if (!SessionExecutionPolicy.isCollaborationSocket(ws.getUri())) return false;
        if (!allowCollaborationSocket(ws)) return true;
        String target = SessionExecutionPolicy.collaborationTarget(ws.getUri());
        if (switch (message) {
            case ClientMessage.Attach attach -> target.equals(attach.sessionId());
            case ClientMessage.SwitchSession select -> target.equals(select.sessionId());
            case ClientMessage.ResumeCurrent resume -> target.equals(resume.sessionId());
            case ClientMessage.Send send -> !discussionEnabled(target) && allowedSharedSend(target, send);
            case ClientMessage.Steer ignored -> !discussionEnabled(target);
            case ClientMessage.Queue queue -> {
                if (discussionEnabled(target)) yield false;
                if (queue.developerInstructions() != null || queue.displayText() != null) yield false;
                if (queue.attachments() != null && !queue.attachments().isEmpty()) {
                    attachments.requireSessionReferences(target, queue.attachments().stream()
                            .map(a -> new AttachmentStorageService.ImageReference(a.id(), a.name(), a.path(), a.mime())).toList());
                }
                yield true;
            }
            case ClientMessage.Decision ignored -> true;
            case ClientMessage.Interrupt ignored -> true;
            default -> false;
        }) return false;
        log.info("[claude-chat] SESSION_FORBIDDEN collaboration session={} command={}", target, message.getClass().getSimpleName());
        events.sendError(ws, 0, "SESSION_FORBIDDEN", "共享链接仅允许操作已授权的会话", false);
        return true;
    }

    private boolean allowedSharedSend(String sessionId, ClientMessage.Send send) {
        if (send.developerInstructions() != null || send.assistant() != null || send.voice() != null) return false;
        if (send.attachments() != null && !send.attachments().isEmpty()) {
            attachments.requireSessionReferences(sessionId, imageReferences(send.attachments()));
        }
        return true;
    }

    @EventListener
    public void onSharedAccessRevoked(SessionSharingService.SharedAccessRevoked revoked) {
        SessionCtx ctx = sessions.get(revoked.sessionId());
        if (ctx == null) return;
        for (WebSocketSession ws : ctx.viewers) {
            var principal = sessionAccessPolicy.principal(ws);
            if (SessionExecutionPolicy.isCollaborationSocket(ws.getUri()) && principal != null
                    && principal.userId() == revoked.userId()) allowCollaborationSocket(ws);
        }
    }

    private void closeCollaborationSocket(WebSocketSession ws, boolean refreshLogin) {
        onBrowserDisconnected(ws);
        try {
            if (ws.isOpen()) ws.close(refreshLogin ? new org.springframework.web.socket.CloseStatus(4001, "REFRESH_LOGIN")
                    : new org.springframework.web.socket.CloseStatus(4003, "SESSION_SHARE_ENDED"));
        } catch (IOException e) {
            log.debug("[claude-chat] 关闭已失权的协作连接失败", e);
        }
    }

    private boolean multiEngine(SessionCtx ctx) {
        if (ctx.multiEngine == null) {
            ctx.multiEngine = multiEngineSessions != null && multiEngineSessions.enabled(ctx.sessionId);
        }
        return ctx.multiEngine;
    }

    private void selectMultiEngine(WebSocketSession ws, SessionCtx ctx, String engine) {
        if (!MultiEngineSessionService.ENGINES.contains(engine)) {
            events.sendError(ws, 0, "MULTI_ENGINE_UNSUPPORTED", "此引擎尚未接入多引擎会话", false);
            return;
        }
        if (!MultiEngineSessionService.supportsMode(engine, ctx.mode)) {
            events.sendError(ws, 0, "ENGINE_UNSUPPORTED", "目标引擎不支持当前权限模式。请先在会话设置中选择默认权限，再切换引擎。", false);
            return;
        }
        if (ctx.multiEngineSwitchId != null || handoffHasPendingWork(ctx) || admissionGate.isDraining()
                || !planStateService.writable(ctx.sessionId)) {
            events.sendError(ws, 0, "ENGINE_HANDOFF_BUSY", "请等待当前任务和待发送消息处理完毕后切换引擎。", false);
            return;
        }
        if (engine.equals(ctx.engine)) {
            publishMultiEngineSelection(ctx, null, engine, "COMPLETED", "已选择当前引擎");
            return;
        }
        if (!ensureSessionResumable(ctx)) return;
        sessionAccessPolicy.requireProjectAllowed(ctx.cwd);
        String requestId = UUID.randomUUID().toString();
        String nativeId = "deepseekHarness".equals(engine) ? UUID.randomUUID().toString() : null;
        ctx.multiEngineSwitchId = requestId;
        ctx.multiEngineTarget = engine;
        publishMultiEngineSelection(ctx, requestId, engine, "PREPARING", "正在切换引擎…");
        if (!sidecar.selectMultiEngine(ctx.sessionId, requestId, engine, nativeId, ctx.cwd, ctx.codexHome,
                ctx.mode, ctx.autoApprove, ctx.codexReasoningEffort, ctx.codexSpeed)) {
            failMultiEngineSelection(ctx, requestId, "引擎连接暂不可用，请恢复连接后重试。", true);
            return;
        }
        queueWorker.schedule(() -> {
            synchronized (ctx) {
                failMultiEngineSelection(ctx, requestId, "切换结果未确认，请检查连接后重试。", true);
            }
        }, 15, java.util.concurrent.TimeUnit.SECONDS);
    }

    private void publishMultiEngineSelection(SessionCtx ctx, String requestId, String engine, String status, String message) {
        events.sendToBrowser(ctx, seq -> new ServerMessage.EngineHandoff(seq, requestId, engine, status, message));
    }

    private void failMultiEngineSelection(SessionCtx ctx, String requestId, String message, boolean restore) {
        if (requestId == null || !requestId.equals(ctx.multiEngineSwitchId)) return;
        String target = ctx.multiEngineTarget;
        ctx.multiEngineSwitchId = null;
        ctx.multiEngineTarget = null;
        if (restore) {
            try {
                sidecar.resumeSession(ctx.sessionId, ctx.sdkSessionId, ctx.cwd, ctx.engine, ctx.apiBaseUrl, ctx.authToken, ctx.codexHome,
                        ctx.mode, ctx.autoApprove, ctx.currentModel, ctx.codexReasoningEffort, ctx.codexSpeed, ctx.executionPolicy);
            } catch (RuntimeException failure) {
                log.warn("无法恢复之前的引擎配置 session={}", ctx.sessionId, failure);
            }
            reconnector.schedule();
        }
        publishMultiEngineSelection(ctx, requestId, target, "FAILED", message);
    }

    private boolean acceptMultiEngineSelection(SessionCtx ctx, JsonNode node) {
        String requestId = node.path("selectionRequestId").asText(null);
        String target = node.path("engine").asText(null);
        if (requestId == null || !requestId.equals(ctx.multiEngineSwitchId) || !Objects.equals(target, ctx.multiEngineTarget)) {
            return false;
        }
        String nativeId = node.path("sdkSessionId").asText(null);
        try {
            multiEngineSessions.select(repo.findById(ctx.sessionId).orElseThrow(), target, nativeId);
        } catch (RuntimeException failure) {
            log.warn("多引擎选择保存失败 session={}", ctx.sessionId, failure);
            failMultiEngineSelection(ctx, requestId, "未保存目标引擎，请重试切换。", true);
            return false;
        }
        ctx.engine = target;
        ctx.sdkSessionId = nativeId;
        ctx.currentModel = null;
        ctx.models = List.of();
        ctx.engineSessions.clear();
        ctx.multiEngineSwitchId = null;
        ctx.multiEngineTarget = null;
        events.sendToBrowser(ctx, seq -> new ServerMessage.Models(seq, List.of(), null));
        return true;
    }

    private void publishEngineHandoff(SessionCtx ctx) {
        if (multiEngine(ctx)) {
            synchronized (ctx) {
                if (ctx.multiEngineSwitchId != null) {
                    publishMultiEngineSelection(ctx, ctx.multiEngineSwitchId, ctx.multiEngineTarget, "PREPARING", "正在切换引擎…");
                }
            }
            return;
        }
        if (engineHandoffs == null) { return; }
        var state = engineHandoffs.state(ctx.sessionId);
        events.sendToBrowser(ctx, seq -> new ServerMessage.EngineHandoff(seq, state.requestId, state.target, state.status, state.message));
    }

    private boolean handoffHasPendingWork(SessionCtx ctx) {
        return ctx.status == SessionStatus.RUNNING || ctx.pendingRequest != null || !ctx.backgroundTasks.isEmpty()
                || turnLifecycle.currentTurnId(ctx.sessionId).isPresent()
                || queueDelivery.runtime(ctx.sessionId).filter(runtime -> !runtime.ready() && runtime.stopReason() == null).isPresent()
                || !queuedMessages.list(ctx.sessionId).isEmpty() || queueDelivery.delivery(ctx.sessionId).isPresent();
    }

    private void finishEngineHandoff(SessionCtx ctx, JsonNode node) {
        if (engineHandoffs == null) { return; }
        synchronized (ctx) {
            String requestId = node.path("requestId").asText();
            if ("engineHandoffFailed".equals(node.path("type").asText())) {
                engineHandoffs.fail(ctx.sessionId, requestId, node.path("message").asText("接管失败，原会话保持不变。"));
            } else {
                try {
                    sessionAccessPolicy.requireProjectAllowed(ctx.cwd);
                    if (handoffHasPendingWork(ctx)) {
                        throw new IllegalStateException("原会话出现活动任务或待发消息，未提交切换。");
                    }
                    if (engineHandoffs.commit(ctx.sessionId, requestId, node.path("sdkSessionId").asText(null))) {
                        var saved = repo.findById(ctx.sessionId).orElseThrow();
                        ctx.engine = saved.getEngine();
                        ctx.sdkSessionId = saved.getSdkSessionId();
                        loadEngineSessions(ctx, saved.getEngineSessions());
                        ctx.currentModel = null;
                        ctx.models = List.of();
                        if (!sidecar.activateEngineHandoff(ctx.sessionId, ctx.engine, ctx.sdkSessionId, ctx.apiBaseUrl, ctx.authToken,
                                ctx.cwd, ctx.codexHome, ctx.mode, ctx.autoApprove, ctx.codexReasoningEffort, ctx.codexSpeed)) {
                            ctx.sidecarSessionPresent = false;
                            reconnector.schedule();
                        }
                        events.sendToBrowser(ctx, seq -> new ServerMessage.Models(seq, List.of(), null));
                    }
                } catch (RuntimeException error) {
                    engineHandoffs.fail(ctx.sessionId, requestId, "交接提交失败，请重新连接核对当前引擎。");
                    log.warn("[claude-chat] 交接提交失败 session={}", ctx.sessionId, error);
                }
            }
            publishEngineHandoff(ctx);
        }
    }

    /**
     * 会话内切服务商（官方 ↔ 第三方网关，或两网关互切）：同一会话 id 与 sdkSessionId 不变，沿用原生会话续跑
     * （保留上下文）。更新 ctx + DB + 透传 sidecar（下一轮生效），并刷新模型目录（网关→拉其 /v1/models，
     * 官方→清空让 sidecar 的 supportedModels 重新接管），最后重发 Ready 让多端同步 provider 标识。
     */
    public void switchProvider(WebSocketSession ws, ClientMessage.SwitchProvider msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (multiEngine(ctx)) {
            events.sendError(ws, 0, "PROVIDER_UNSUPPORTED", "多引擎会话使用各引擎的本机配置。", false);
            return;
        }
        if (accessGuard.rejectReviewMutation(ws, ctx)) return;
        if (isConsultReadonly(ctx)) {
            events.sendError(ws, 0, "READONLY_POLICY", "业务咨询会话不允许切换到第三方网关");
            return;
        }
        // 会话级网关配置由各引擎适配器消费；其余引擎仍自管运行时配置。
        boolean gatewayCapable = SessionProviderCapabilities.supportsGateway(ctx.engine);
        String profileId = blankToNull(msg.providerProfileId());
        String apiBaseUrl = gatewayCapable ? blankToNull(msg.apiBaseUrl()) : null;
        String authToken = apiBaseUrl == null ? null : blankToNull(msg.authToken());
        if (!gatewayCapable && (blankToNull(msg.apiBaseUrl()) != null || profileId != null)) {
            events.sendError(ws, 0, "PROVIDER_UNSUPPORTED", "当前 agent 不支持第三方网关");
            return;
        }
        if (profileId != null) {
            try {
                ProviderProfileService.ProviderCredentials credentials = providerProfiles.resolve(
                        profileId, sessionAccessPolicy.ownerId(ws));
                apiBaseUrl = credentials.baseUrl();
                authToken = credentials.key();
            } catch (IllegalArgumentException error) {
                events.sendError(ws, 0, "BAD_PROVIDER_PROFILE", error.getMessage());
                events.sendToBrowser(ctx, seq -> ready(ctx, seq));
                return;
            }
        }

        ctx.apiBaseUrl = apiBaseUrl;
        ctx.authToken = authToken;
        // 切到官方：清掉网关模型目录，下一轮由 sidecar supportedModels 重新下发；切到网关：下方异步拉取覆盖
        if (apiBaseUrl == null) {
            ctx.models = List.of();
            ctx.currentModel = null;
        }
        repo.updateProvider(ctx.sessionId, apiBaseUrl, authToken);
        sidecar.switchProvider(ctx.sessionId, apiBaseUrl, authToken);
        events.sendToBrowser(ctx, seq -> ready(ctx, seq)); // 重发 Ready：providerKind/baseUrl 同步到所有看此会话的端
        pushGatewayModels(ctx);                      // 网关会话拉模型目录；官方会话内部直接跳过
        log.info("[claude-chat] 会话 {} 切服务商 -> {}", ctx.sessionId, apiBaseUrl == null ? "官方登录" : apiBaseUrl);
    }

    /** 序列化各引擎句柄映射为 JSON 持久化；失败回 null（降级丢映射，不影响主流程）。 */
    private String writeEngineSessions(Map<String, String> m) {
        try {
            return m.isEmpty() ? null : mapper.writeValueAsString(m);
        } catch (Exception e) {
            return null;
        }
    }

    /** 从 DB 的 JSON 反序列化各引擎句柄映射到 ctx（恢复会话时调用）。 */
    @SuppressWarnings("unchecked")
    private void loadEngineSessions(SessionCtx ctx, String json) {
        if (json == null || json.isBlank()) return;
        try {
            Map<String, String> m = mapper.readValue(json, Map.class);
            ctx.engineSessions.putAll(m);
        } catch (Exception e) {
            log.debug("[claude-chat] engine_sessions 解析失败，忽略：{}", e.getMessage());
        }
    }

    /** 构造 Ready：附带安全的 provider 展示信息，绝不回传 authToken。 */
    private ServerMessage.Ready ready(SessionCtx ctx) {
        return ready(ctx, ctx.seq.incrementAndGet());
    }

    private ServerMessage.Ready ready(SessionCtx ctx, long seq) {
        observeRuntimeState(ctx);
        String providerBaseUrl = blankToNull(ctx.apiBaseUrl);
        String providerKind = providerBaseUrl == null ? "official" : "thirdParty";
        return new ServerMessage.Ready(seq, ctx.sessionId, ctx.sdkSessionId, ctx.slashCommands,
                ctx.status.name(), turnLifecycle.currentTurnId(ctx.sessionId).orElse(null),
                ctx.epoch, ctx.engine, providerKind, providerBaseUrl,
                ctx.skills, ctx.skillDetails, ctx.plugins, ctx.agents, ctx.mcpServers, ctx.outputStyle,
                ctx.capabilitySource, ctx.capabilityRefreshedAt, ctx.capabilityErrors, ctx.backgroundTasks,
                ctx.currentModel, ctx.codexReasoningEffort, ctx.codexSpeed, ctx.mode, "server",
                pendingAuthHandoff.remove(ctx.sessionId), ctx.executionPolicy,
                "claude".equals(ctx.engine) ? claudeOptions.get(ctx.sessionId) : ClaudeSessionOptions.DEFAULT,
                ctx.status == SessionStatus.RUNNING ? ctx.activeModelConfiguration : null,
                currentQueueCheck(ctx), lastFailure(ctx), multiEngine(ctx));
    }

    private LastTurnFailure lastFailure(SessionCtx ctx) {
        if (ctx.status == SessionStatus.RUNNING) return null;
        var saved = lastOutcomes == null ? java.util.Optional.<LastTurnFailure>empty()
                : lastOutcomes.failure(ctx.sessionId);
        // 升级前仅保存了 error 的轮次只能恢复未知原因，不能推断额度或网络故障。
        return saved.orElseGet(() -> queueDelivery.runtime(ctx.sessionId)
                .filter(r -> "error".equals(r.stopReason()))
                .map(r -> new LastTurnFailure(r.turnId(), 0,
                        new TurnFailure("unknown", null))).orElse(null));
    }

    private ServerMessage.QueueCheckProgress currentQueueCheck(SessionCtx ctx) {
        if (ctx.status != SessionStatus.RUNNING || ctx.announcedQueueCheckTurnId == null) return null;
        return queueDelivery.runtime(ctx.sessionId)
                .filter(r -> r.checking() && r.stopReason() == null && !r.ready())
                .filter(r -> r.turnId().equals(ctx.announcedQueueCheckTurnId))
                .filter(r -> turnLifecycle.matchesCurrent(ctx.sessionId, r.turnId()))
                .map(r -> new ServerMessage.QueueCheckProgress(r.turnId(), r.checkAttempts(), 3))
                .orElse(null);
    }

    /** 从 SQLite 会话元数据恢复模型、推理强度和速度。 */
    private void restoreModelOptions(SessionCtx ctx, ClaudeChatSession db) {
        ctx.currentModel = blankToNull(db.getSelectedModel());
        ctx.codexReasoningEffort = blankToNull(db.getCodexReasoningEffort());
        ctx.codexSpeed = blankToNull(db.getCodexSpeed());
        if (ctx.codexSpeed == null) {
            ctx.codexSpeed = "default";
        }
        ctx.consultEvidenceSystems = parseConsultEvidenceSystems(db.getConsultEvidenceSystems());
    }

    private List<String> parseConsultEvidenceSystems(String json) {
        if (json == null || json.isBlank()) return List.of();
        try {
            return normalizeConsultEvidenceSystems(mapper.readValue(json, new TypeReference<List<String>>() { }));
        } catch (Exception ignored) {
            return List.of();
        }
    }

    private String writeStringList(List<String> values) {
        try {
            return mapper.writeValueAsString(values == null ? List.of() : values);
        } catch (Exception error) {
            throw new IllegalStateException("咨询证据系统序列化失败", error);
        }
    }

    /**
     * 网关会话：异步拉取服务商模型目录并以 {@code Models} 事件推给前端，
     * 让会话内命令菜单据此选/切模型（复用既有 setModel 链路）。非网关会话直接跳过——
     * 官方模型清单仍由 sidecar 的 supportedModels 提供。HTTP 调用放虚拟线程，不阻塞 WS 处理。
     */
    private void pushGatewayModels(SessionCtx ctx) {
        if (ctx.apiBaseUrl == null || ctx.apiBaseUrl.isBlank()) return;
        String baseUrl = ctx.apiBaseUrl;
        String authToken = ctx.authToken;
        String engine = ctx.engine;
        Thread.ofVirtual().name("claude-chat-gw-models").start(() -> {
            ProviderModelService.FetchResult result = providerModels.fetch(baseUrl, authToken);
            if (!Objects.equals(ctx.apiBaseUrl, baseUrl) || !Objects.equals(ctx.authToken, authToken)
                    || !Objects.equals(ctx.engine, engine)) {
                return;
            }
            ctx.models = result.models();
            events.sendToBrowser(ctx, seq -> new ServerMessage.Models(seq, ctx.models, ctx.currentModel));
            if (result.error() != null) {
                events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(seq, "PROVIDER_MODELS_UNAVAILABLE", result.error()));
            }
        });
    }

    /**
     * 旧 Gemini CLI 已由 Antigravity 完全接替。所有旧通道均迁移；原生句柄只作为只读历史证据保留，
     * 不会再进入可执行引擎或被误当成 Antigravity conversation ID。
     */
    private void migrateLegacyOfficialGemini(SessionCtx ctx, ClaudeChatSession db) {
        if (!"gemini".equals(db.getEngine())) return;
        LegacyGeminiSessionMigration.Plan plan = LegacyGeminiSessionMigration.plan(
                db.getEngine(), ctx.sdkSessionId, ctx.engineSessions);
        if (!plan.required()) return;

        ctx.engineSessions.clear();
        ctx.engineSessions.putAll(plan.engineSessions());
        ctx.engine = "antigravity";
        ctx.sdkSessionId = plan.targetSessionId();
        ctx.currentModel = null;
        ctx.apiBaseUrl = null;
        ctx.authToken = null;
        String engines = migrateEngineHistory(db.getEngines());
        repo.switchEngine(ctx.sessionId, ctx.engine, engines, ctx.sdkSessionId,
                writeEngineSessions(ctx.engineSessions));
        repo.updateProvider(ctx.sessionId, null, null);
        repo.updateSelectedModel(ctx.sessionId, null);
        log.info("[claude-chat] Gemini 旧会话 {} 已迁移到 Antigravity（resume={}）",
                ctx.sessionId, ctx.sdkSessionId != null);
    }

    public void interrupt(WebSocketSession ws) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            log.warn("[claude-chat] 忽略中断请求：浏览器连接尚未绑定会话 ws={}", ws.getId());
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "当前连接尚未绑定会话，中断未发送");
            return;
        }
        if (ctx.status != SessionStatus.RUNNING) {
            var snapshot = sidecar.querySessionState(ctx.sessionId, null,
                    SessionRuntimeStateService.SIDECAR_QUERY_TIMEOUT_MS).orElse(null);
            if (snapshot == null) {
                events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "INTERRUPT_STATE_UNKNOWN",
                        "暂时无法核对引擎状态，请稍后重试终止；待发送消息已保留", false));
                return;
            }
            restoreActiveTurnForInterrupt(ctx, snapshot);
            if (ctx.status != SessionStatus.RUNNING) {
                cancelSettledQueue(ctx);
                events.sendToBrowser(ctx, seq -> new ServerMessage.InterruptState(
                        seq, "alreadyStopped", false, ctx.pendingRequest != null));
                return;
            }
        }
        String turnId = turnLifecycle.currentTurnId(ctx.sessionId).orElse(null);
        boolean delivered = sidecar.interrupt(ctx.sessionId, turnId);
        if (delivered) {
            events.sendToBrowser(ctx, seq -> new ServerMessage.InterruptState(
                    seq, "requested", true, ctx.pendingRequest != null));
            AgentSpan span = activeTurnSpans.get(ctx.sessionId);
            if (span != null) {
                // Span 立即收口但暂留映射，最终 result 仍可回传相同 Trace ID。
                span.fail("interrupt requested", null);
            }
            if (turnId != null) {
                turnLifecycle.requestInterrupt(
                        ctx.sessionId,
                        turnId,
                        () -> queryInterruptedTurn(ctx, turnId),
                        () -> queryInterruptedTurn(ctx, turnId));
            }
            log.info("[claude-chat] 中断请求已发送到 sidecar session={} engine={} status={}",
                    ctx.sessionId, ctx.engine, ctx.status);
            return;
        }
        log.warn("[claude-chat] 中断请求发送失败：sidecar 未连接 session={} engine={}",
                ctx.sessionId, ctx.engine);
        events.sendToBrowser(ctx, seq -> new ServerMessage.Error(
                seq, "INTERRUPT_UNDELIVERED", "中断未送达：sidecar 当前未连接，请等待重连后重试"));
    }

    /** A rejected dispatch can be idle locally while the native session still owns an older turn. */
    private void restoreActiveTurnForInterrupt(SessionCtx ctx, JsonNode snapshot) {
        synchronized (ctx) {
            String nativeTurn = blankToNull(snapshot.path("activeTurnId").asText(null));
            if (ctx.status == SessionStatus.RUNNING || !snapshot.path("active").asBoolean() || nativeTurn == null) return;
            queueDelivery.runtime(ctx.sessionId).ifPresent(r -> ctx.interruptedDispatchTurnId = r.turnId());
            turnLifecycle.adopt(ctx.sessionId, nativeTurn);
            ctx.status = SessionStatus.RUNNING;
            ctx.queueReleaseReady = false;
        }
    }

    /** Explicit stop may arrive after an error result; retire only its confirmed idle dispatch. */
    private void cancelSettledQueue(SessionCtx ctx) {
        var expected = queueDelivery.runtime(ctx.sessionId).orElse(null);
        var delivery = queueDelivery.delivery(ctx.sessionId).orElse(null);
        if (expected == null || delivery == null || expected.ready() || expected.stopReason() == null
                || !"FAILED".equals(delivery.status()) || !expected.turnId().equals(delivery.turnId())) return;
        var snapshot = sidecar.querySessionState(ctx.sessionId, expected.turnId(),
                SessionRuntimeStateService.SIDECAR_QUERY_TIMEOUT_MS).orElse(null);
        synchronized (ctx) {
            if (ctx.status == SessionStatus.RUNNING || ctx.pendingRequest != null || !ctx.backgroundTasks.isEmpty()
                    || snapshot == null || !snapshot.path("sessionPresent").asBoolean()
                    || snapshot.path("active").asBoolean() || snapshot.path("pendingDecision").asBoolean()
                    || snapshot.path("backgroundTaskCount").asInt() > 0
                    || !queueDelivery.runtime(ctx.sessionId).filter(expected::equals).isPresent()
                    || !queueDelivery.delivery(ctx.sessionId).filter(delivery::equals).isPresent()) return;
            queueDelivery.settle(ctx.sessionId, expected.turnId(), "interrupted", false);
            events.sendToBrowser(ctx, seq -> ready(ctx, seq));
        }
    }

    /**
     * 从当前会话的某条用户消息分叉出新会话（旧会话保留不动）。
     * sidecar 完成 forkSession 后回 {@code forked}，届时建一条会话元数据行并通知前端切换续跑。
     */
    public void forkSession(WebSocketSession ws, ClientMessage.ForkSession msg) {
        SessionCtx ctx = ctxOf(ws);
        if (ctx == null) {
            events.sendError(ws, 0, "SESSION_NOT_FOUND", "请先 open 或 attach 会话");
            return;
        }
        if (msg.upToMessageId() == null || msg.upToMessageId().isBlank()) {
            events.sendError(ws, 0, "BAD_MESSAGE", "缺少要分叉到的消息标识");
            return;
        }
        if (ctx.status == SessionStatus.RUNNING) {
            events.sendError(ws, 0, "FORK_BUSY", "当前回复尚未结束，请先等待完成或中断后再分叉", false);
            return;
        }
        if (!ensureSessionResumable(ctx)) return;
        if (isConsultReadonly(ctx)) {
            var source = repo.findById(ctx.sessionId).orElse(null);
            Long owner = sessionAccessPolicy.ownerId(ws);
            if (source == null || owner == null || !owner.equals(source.getUserId()) || !"codex".equals(ctx.engine)) {
                events.sendError(ws, 0, "FORK_UNSUPPORTED", "仅咨询发起人可以从 Codex 回复分叉", false);
                return;
            }
            try {
                if (consultRuntime == null || !consultRuntime.canFork(ctx.sessionId, owner, ctx.codexHome)) {
                    events.sendError(ws, 0, "FORK_ACCOUNT_CHANGED", "请先用当前咨询账号继续对话，再从新的回复分叉", false);
                    return;
                }
            } catch (RuntimeException error) {
                events.sendError(ws, 0, "FORK_FAILED", "当前咨询无法分叉，请刷新后重试", false);
                return;
            }
        }
        sidecar.forkSession(ctx.sessionId, msg.upToMessageId());
        log.info("[claude-chat] 会话 {} 请求分叉 engine={} upTo={}",
                ctx.sessionId, ctx.engine, blankToNull(msg.upToMessageId()));
    }

    /** 浏览器连接断开：仅把该连接从会话观察者集合移除（不杀会话，其它端可继续看，任务在 sidecar 跑）。 */
    public void onBrowserDisconnected(WebSocketSession ws) {
        voiceService.disconnect(ws);
        String sessionId = wsToSession.remove(ws.getId());
        if (sessionId == null) return;
        SessionCtx ctx = sessions.get(sessionId);
        if (ctx == null) return;
        ctx.viewers.remove(ws);
        // 演示会话是一次性的：最后一个观察者断开即中断并销毁副本（不像正式会话那样留在 sidecar 续跑）。
        if (ctx.demo && !events.hasActiveViewer(ctx)) {
            sidecar.interrupt(sessionId);
            turnLifecycle.clear(sessionId);
            AgentSpan span = activeTurnSpans.remove(sessionId);
            activeTurnMetadata.remove(sessionId);
            if (span != null) {
                span.fail("demo session disconnected", null);
            }
            sessions.remove(sessionId);
            welfareDemo.dispose(sessionId);
            log.info("[claude-chat] 演示会话 {} 断开，已销毁副本", sessionId);
        }
    }

    // ===== sidecar 侧事件（由 SidecarClient 回调） =====

    void onSidecarEvent(String sessionId, JsonNode node) {
        if (sessionId != null && node != null && "voiceEvent".equals(node.path("type").asText())) {
            voiceService.observe(sessionId, node);
            return;
        }
        // 连接级事件：sidecar 崩溃/断开
        if (sessionId == null || node == null) {
            onSidecarDown();
            return;
        }
        // 一次性 Agent 任务（高质量简历优化等）：不走会话逻辑，转交 AgentOneShotService。
        if (sessionId.startsWith("oneshot:")) {
            agentOneShot.handle(sessionId, node);
            return;
        }
        SessionCtx ctx = sessions.get(sessionId);
        if (ctx == null) return;
        String type = node.path("type").asText("");
        if ("multiEngineSelectionFailed".equals(type)) {
            synchronized (ctx) {
                failMultiEngineSelection(ctx, node.path("requestId").asText(null),
                        node.path("message").asText("暂无法切换引擎，请重试。"), false);
            }
            return;
        }
        String eventTurnId = node.path("turnId").asText(null);
        if ("engineHandoffPrepared".equals(type) || "engineHandoffFailed".equals(type)) {
            finishEngineHandoff(ctx, node);
            return;
        }
        if (node.path("queueReceiptProtocol").asInt() == 1) {
            ctx.queueReceiptStoreId = blankToNull(node.path("queueReceiptStoreId").asText(null));
        }
        if ("turnAccepted".equals(type)) {
            synchronized (ctx) {
                if (turnLifecycle.matchesCurrent(sessionId, eventTurnId)) acknowledgeQueue(ctx, eventTurnId);
            }
            return;
        }
        if (isTurnScopedSidecarEvent(type) && !turnLifecycle.matchesCurrent(sessionId, eventTurnId)) {
            if (submissions != null && "result".equals(type) && eventTurnId != null) {
                // A late result may settle its own send record. It cannot release the current queue.
                String reason = node.path("stopReason").asText("error");
                if (QueueDeliveryStore.needsUserReview(reason)) {
                    submissions.outcomeUnknown(sessionId, eventTurnId, QueueDeliveryStore.reviewNote(reason));
                } else {
                    submissions.settled(sessionId, eventTurnId, isSuccessfulTurnCompletion(reason), reason);
                }
            }
            log.warn("[claude-chat] 忽略迟到轮次事件 session={} type={} eventTurn={} currentTurn={}",
                    sessionId, type, eventTurnId,
                    turnLifecycle.currentTurnId(sessionId).orElse("none"));
            return;
        }
        voiceService.observe(sessionId, node);
        if (ctx.consultAccountPlan != null && Set.of("userMessage", "assistantDelta", "assistantSnapshot", "toolUse").contains(type)) {
            commitConsultAccount(ctx);
        }
        switch (type) {
            case "init" -> {
                String selectionRequestId = node.path("selectionRequestId").asText(null);
                if (multiEngine(ctx)) {
                    synchronized (ctx) {
                        if (selectionRequestId != null && !acceptMultiEngineSelection(ctx, node)) return;
                        if (node.hasNonNull("engine") && !ctx.engine.equals(node.path("engine").asText())) return;
                    }
                }
                if (engineHandoffs != null && "ACTIVATING".equals(engineHandoffs.state(sessionId).status)
                        && !Objects.equals(ctx.sdkSessionId, node.path("sdkSessionId").asText(null))) { return; }
                ctx.queueResumeRequested = false;
                ctx.sidecarSessionPresent = true;
                if (ctx.consultAccountPlan != null && node.hasNonNull("consultSegmentId")
                        && !ctx.consultAccountPlan.segment().equals(node.path("consultSegmentId").asText())) return;
                // sidecar 的 start 会先回一条 sdkSessionId=null 的 init 让前端尽快可输入，真句柄首轮才回填；
                // 空值一律不落库，否则会把已有句柄抹成 null，切回会话按句柄读历史就成了空白。
                if (node.path("sdkSessionInvalidated").asBoolean(false)) {
                    ctx.sdkSessionId = null;
                    ctx.engineSessions.remove(ctx.engine);
                    if (ctx.consultAccountCommitted) {
                        repo.updateSdkSessionId(sessionId, null);
                        repo.updateEngineSessions(sessionId, writeEngineSessions(ctx.engineSessions));
                    }
                }
                String sdkSessionId = node.path("sdkSessionId").asText(null);
                if (sdkSessionId != null && !sdkSessionId.isBlank()) {
                    if (ctx.consultAccountPlan != null) {
                        String segment = node.path("consultSegmentId").asText(null);
                        if (!ctx.consultAccountPlan.segment().equals(segment)) return;
                        consultRuntime.initialized(ctx.consultAccountPlan, sdkSessionId);
                        ctx.codexHome = ctx.consultAccountPlan.selection().codexHome();
                        ctx.currentModel = ctx.consultAccountPlan.selection().model();
                        ctx.codexReasoningEffort = normalizeCodexReasoningEffort(ctx.consultAccountPlan.selection().reasoningEffort());
                        ctx.codexSpeed = normalizeCodexSpeed(ctx.consultAccountPlan.selection().speed());
                        ctx.engine = "codex";
                        ctx.apiBaseUrl = null;
                        ctx.authToken = null;
                        ctx.consultNativeReady = true;
                    }
                    ctx.sdkSessionId = sdkSessionId;
                    // 记录当前引擎拿到的句柄，持久化各引擎句柄映射（跨重启精准切回 + 增量）
                    if (multiEngine(ctx)) {
                        if (ctx.status == SessionStatus.RUNNING) {
                            multiEngineSessions.remember(sessionId, ctx.engine, sdkSessionId, ctx.codexHome);
                        }
                    } else {
                        ctx.engineSessions.put(ctx.engine, sdkSessionId);
                    }
                    if (ctx.consultAccountPlan == null || ctx.consultAccountCommitted) {
                        repo.updateSdkSessionId(sessionId, sdkSessionId);
                        repo.updateEngineSessions(sessionId, writeEngineSessions(ctx.engineSessions));
                    }
                }
                ctx.slashCommands = parseStringList(node.get("slashCommands"));
                ctx.skills = parseStringList(node.get("skills"));
                ctx.skillDetails = parseSkillCapabilities(node.get("skillDetails"));
                ctx.skillDetails.stream()
                        .filter(skill -> ContinuousExecutionSkillProvisioner.SKILL_NAME.equals(skill.name()))
                        .filter(ServerMessage.SkillCapability::enabled)
                        .findFirst()
                        .ifPresent(skill -> applicationEvents.publishEvent(new SessionCapabilitiesObservedEvent(
                                sessionId, skill.path(), skill.version(), skill.contentFingerprint())));
                ctx.plugins = parsePluginCapabilities(node.get("plugins"));
                ctx.agents = parseStringList(node.get("agents"));
                ctx.mcpServers = parseMcpServers(node.get("mcpServers"));
                ctx.outputStyle = node.hasNonNull("outputStyle") ? node.get("outputStyle").asText() : null;
                ctx.capabilitySource = node.path("capabilitySource").asText("unknown");
                ctx.capabilityRefreshedAt = node.path("capabilityRefreshedAt").asLong(System.currentTimeMillis());
                ctx.capabilityErrors = parseStringList(node.get("capabilityErrors"));
                events.sendToBrowser(ctx, seq -> ready(ctx, seq));
                if (selectionRequestId != null) {
                    publishMultiEngineSelection(ctx, selectionRequestId, ctx.engine, "COMPLETED", "已切换，可继续发送消息");
                } else if (engineHandoffs != null && !multiEngine(ctx)) {
                    engineHandoffs.activated(sessionId, ctx.engine, ctx.sdkSessionId);
                    publishEngineHandoff(ctx);
                }
            }
            case "assistantDelta" -> {
                String delta = node.path("text").asText("");
                if (isConsultReadonly(ctx) || !multiEngine(ctx)) synchronized (ctx.handoffReply) { ctx.handoffReply.append(delta); }
                if (ctx.consultAccountPlan != null) consultRuntime.delta(sessionId, eventTurnId, ctx.consultAssistantBlock, delta, false);
                ActiveReviewReply reviewReply = activeReviewReplies.get(ctx.sessionId);
                if (reviewReply != null) reviewReply.text().append(delta);
                if (!isConsultReadonly(ctx)) events.sendToBrowser(ctx, seq -> new ServerMessage.AssistantDelta(seq, delta, multiEngine(ctx) ? ctx.engine : null));
            }
            case "assistantSnapshot" -> {
                String text = node.path("text").asText("");
                if (isConsultReadonly(ctx) || !multiEngine(ctx)) synchronized (ctx.handoffReply) { ctx.handoffReply.setLength(0); ctx.handoffReply.append(text); }
                if (ctx.consultAccountPlan != null) consultRuntime.delta(sessionId, eventTurnId, ctx.consultAssistantBlock, text, true);
                ActiveReviewReply reviewReply = activeReviewReplies.get(ctx.sessionId);
                if (reviewReply != null) {
                    reviewReply.text().setLength(0);
                    reviewReply.text().append(text);
                }
                if (!isConsultReadonly(ctx)) events.sendToBrowser(ctx, seq -> new ServerMessage.AssistantSnapshot(seq, text, multiEngine(ctx) ? ctx.engine : null));
            }
            case "toolUse" -> {
                if (isConsultReadonly(ctx)) synchronized (ctx.handoffReply) { ctx.handoffReply.setLength(0); }
                recordHandoffReply(ctx, eventTurnId, true);
                ctx.consultAssistantBlock++;
                if (ctx.consultAccountPlan != null) consultRuntime.tool(sessionId,
                        com.exceptioncoder.toolbox.claudechat.api.dto.ChatMessageView.tool(
                                eventTurnId + ":tool:" + node.path("toolCallId").asText(), node.path("toolName").asText(),
                                asObject(node.get("input")), null, false, System.currentTimeMillis()));
                events.sendToBrowser(ctx, seq -> new ServerMessage.ToolUse(
                    seq, node.path("toolCallId").asText(null),
                    node.path("toolName").asText(""), asObject(node.get("input"))));
            }
            case "toolResult" -> {
                if (ctx.consultAccountPlan != null) consultRuntime.tool(sessionId,
                        com.exceptioncoder.toolbox.claudechat.api.dto.ChatMessageView.tool(
                                eventTurnId + ":tool:" + node.path("toolCallId").asText(), node.path("toolName").asText(),
                                asObject(node.get("input")), node.path("output").asText(), node.path("isError").asBoolean(), System.currentTimeMillis()));
                events.sendToBrowser(ctx, seq -> new ServerMessage.ToolResult(
                    seq, node.path("toolCallId").asText(null), node.path("toolName").asText(""),
                    node.path("output").asText(""), node.path("isError").asBoolean(false)));
                String tool = node.path("toolName").asText("");
                if (ReadinessFailureGuard.supports(tool)) {
                    applicationEvents.publishEvent(new SessionReadinessResultEvent(ctx.sessionId,
                            turnLifecycle.currentTurnId(ctx.sessionId).orElse(null),
                            node.path("toolCallId").asText(null), tool, node.path("output").asText(""),
                            node.path("isError").asBoolean(false)));
                }
            }
            case "permissionRequest" -> {
                String toolName = node.path("toolName").asText("");
                ServerMessage msg = events.sendToBrowser(ctx, seq -> new ServerMessage.PermissionRequest(
                        seq, node.path("reqId").asText(""), toolName, asObject(node.get("input"))));
                onDecisionPrompt(ctx, msg, "Claude 需要确认权限",
                        "工具 " + toolName + " 正在等待你授权");
            }
            case "questionRequest" -> {
                ServerMessage msg = events.sendToBrowser(ctx, seq -> new ServerMessage.QuestionRequest(
                        seq, node.path("reqId").asText(""), parseQuestions(node.get("questions"))));
                onDecisionPrompt(ctx, msg, "Claude 有问题等你回答", "请回到对话作答");
            }
            case "models" -> {
                if (ctx.apiBaseUrl == null || ctx.apiBaseUrl.isBlank()) {
                    ctx.models = parseModels(node.get("models"));
                    ctx.currentModel = node.path("current").asText(null);
                    events.sendToBrowser(ctx, seq -> new ServerMessage.Models(seq, ctx.models, ctx.currentModel));
                }
            }
            case "userMessage" -> {
                String uuid = node.path("uuid").asText("");
                if ("claude".equals(ctx.engine)) bindNativeAuthor(sessionId, eventTurnId, "claude", uuid);
                events.sendToBrowser(ctx, seq -> new ServerMessage.UserMessage(seq, uuid));
            }
            case "forkAnchor" -> {
                String anchor = node.path("anchor").asText("");
                if ("codex".equals(ctx.engine)) bindNativeAuthor(sessionId, eventTurnId, "codex", anchor);
                if ("codex".equals(ctx.engine) || "claude".equals(ctx.engine)) {
                    ctx.predictionSourceTurnId = anchor;
                    ctx.latestPrediction = null;
                }
                if (!anchor.isBlank() && eventTurnId != null && ctx.consultAccountPlan != null) {
                    consultRuntime.saveForkAnchor(sessionId, eventTurnId, ctx.consultAssistantBlock, anchor);
                }
                if (isConsultReadonly(ctx)) ctx.consultReplyAnchor = anchor;
                else events.sendToBrowser(ctx, seq -> new ServerMessage.ForkAnchor(seq, anchor));
            }
            case "codexPrediction", "claudePrediction" -> {
                boolean claude = "claudePrediction".equals(node.path("type").asText());
                String threadId = node.path("sdkSessionId").asText("");
                String sourceTurnId = node.path("sourceTurnId").asText("");
                String text = node.path("text").asText("").trim();
                if ((claude ? "claude" : "codex").equals(ctx.engine) && blankToNull(ctx.apiBaseUrl) == null && ctx.status == SessionStatus.IDLE
                        && ctx.queueReleaseReady
                        && threadId.equals(ctx.sdkSessionId) && sourceTurnId.equals(ctx.predictionSourceTurnId)
                        && !text.isBlank() && text.length() <= 1_000) {
                    events.sendToBrowser(ctx, seq -> {
                        ServerMessage prediction = claude
                                ? new ServerMessage.ClaudePrediction(seq, ctx.sessionId, threadId, sourceTurnId, text)
                                : new ServerMessage.CodexPrediction(seq, ctx.sessionId, threadId, sourceTurnId, text);
                        ctx.latestPrediction = prediction;
                        return prediction;
                    });
                }
            }
            case "forked" -> onForked(ctx, node);
            case "turnInfo" -> events.sendToBrowser(ctx, seq -> new ServerMessage.TurnInfo(
                    seq,
                    node.path("requestedModel").asText(null),
                    node.path("responseModel").asText(null),
                    node.path("viaGateway").asBoolean(false),
                    node.path("baseUrl").asText(null),
                    node.path("transport").asText(null)));
            case "turnProgress" -> events.sendToBrowser(ctx, seq -> new ServerMessage.TurnProgress(
                    seq, node.path("outputTokens").asLong(0)));
            case "warning" -> events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(
                    seq, node.path("code").asText("SIDECAR_WARNING"), node.path("message").asText("")));
            case "toolActivity" -> events.sendToBrowser(ctx, seq -> new ServerMessage.ToolActivity(
                    seq,
                    node.path("toolCallId").asText(""),
                    node.path("toolName").asText("tool"),
                    node.path("status").asText("inProgress"),
                    node.path("title").asText("工具执行中…"),
                    node.path("detail").asText(null),
                    node.hasNonNull("elapsedMs") ? node.get("elapsedMs").asLong() : null,
                    node.path("outputTail").asText(null),
                    node.path("outcome").asText(null),
                    node.path("severity").asText(null)));
            case "turnActivity" -> events.sendToBrowser(ctx, seq -> new ServerMessage.TurnActivity(
                    seq,
                    node.path("status").asText("inProgress"),
                    node.path("phase").asText("working"),
                    node.path("title").asText("正在处理任务"),
                    node.path("detail").asText(null),
                    node.hasNonNull("elapsedMs") ? node.get("elapsedMs").asLong() : null));
            case "codexActivity" -> events.sendToBrowser(ctx, seq -> new ServerMessage.CodexActivity(
                    seq,
                    node.path("activityType").asText("activity"),
                    node.path("itemId").asText(""),
                    node.path("status").asText("inProgress"),
                    node.path("title").asText("Codex 活动"),
                    node.path("detail").asText(null),
                    asObject(node.get("data"))));
            case "engineEvent" -> forwardEngineEvent(ctx, node);
            case "interruptAck" -> onInterruptAck(ctx, node);
            case "turnState" -> onTurnState(ctx, node);
            case "result" -> onResult(ctx, node);
            case "error" -> {
                ctx.lastTurnErrorCode = node.path("code").asText("SIDECAR_ERROR");
                ctx.lastTurnErrorMessage = node.path("message").asText("");
                AgentSpan span = activeTurnSpans.get(ctx.sessionId);
                if (span != null) {
                    // 不先移除：部分引擎随后还会发 result，届时需要把该 Trace ID 交给历史归档。
                    span.fail(node.path("message").asText("sidecar error"), null);
                }
                boolean handoffFailed = ctx.consultAccountPlan != null && !ctx.consultAccountCommitted;
                events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq,
                        handoffFailed ? "CONSULT_ACCOUNT_HANDOFF_FAILED" : node.path("code").asText("SIDECAR_ERROR"),
                        handoffFailed ? "历史上下文接续未确认成功，原输入已保留。请先核对是否已回复后重试：" + node.path("message").asText("")
                                : node.path("message").asText(""), false, eventTurnId, ctx.messageIdForTurn(eventTurnId), System.currentTimeMillis(), false));
                if ("QUEUE_ADMISSION_REJECTED".equals(ctx.lastTurnErrorCode)) {
                    synchronized (ctx) {
                        // This command was not admitted. It is not evidence that the native engine is idle.
                        if (ctx.status == SessionStatus.RUNNING && turnLifecycle.complete(sessionId, eventTurnId)) {
                            completeTurn(ctx, eventTurnId, Map.of(), ADMISSION_REJECTED, null, false);
                            wakeQueueWorker();
                        }
                    }
                }
            }
            case "backgroundTasks" -> {
                ctx.backgroundTasks = parseBackgroundTasks(node.get("tasks"));
                runtimeStates.observeSidecarBackgroundTasks(ctx.sessionId, ctx.backgroundTasks.size());
                observeRuntimeState(ctx);
                events.sendToBrowser(ctx, seq -> new ServerMessage.BackgroundTasks(seq, ctx.backgroundTasks));
                if (ctx.backgroundTasks.isEmpty()) {
                    dispatchNextQueuedMessage(ctx);
                }
            }
            default -> log.debug("[claude-chat] 未知 sidecar 事件 type={}", type);
        }
    }

    private void forwardEngineEvent(SessionCtx ctx, JsonNode node) {
        JsonNode event = node.path("engineEvent");
        int protocolVersion = event.path("protocolVersion").asInt(0);
        if (protocolVersion != 1) {
            log.warn("[claude-chat] 忽略不兼容引擎事件 session={} protocolVersion={}",
                    ctx.sessionId, protocolVersion);
            events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(seq, "ENGINE_PROTOCOL_MISMATCH",
                    "代码引擎事件协议不兼容，请重启或升级 Forge 与 Sidecar"));
            return;
        }
        String eventSessionId = event.path("sessionId").asText("");
        if (!ctx.sessionId.equals(eventSessionId)) {
            log.warn("[claude-chat] 忽略跨会话引擎事件 expected={} actual={}", ctx.sessionId, eventSessionId);
            return;
        }
        events.sendToBrowser(ctx, seq -> new ServerMessage.EngineEvent(
                seq,
                protocolVersion,
                event.path("eventId").asText(""),
                eventSessionId,
                event.path("turnId").asText(""),
                event.path("engine").asText(ctx.engine),
                event.path("type").asText("engine.diagnostic"),
                event.path("observedAt").asLong(System.currentTimeMillis()),
                asMap(event.get("payload"))));
    }

    private void onResult(SessionCtx ctx, JsonNode node) {
        String turnId = node.path("turnId").asText(turnLifecycle.currentTurnId(ctx.sessionId).orElse(null));
        synchronized (ctx) {
            if (ctx.status != SessionStatus.RUNNING || !turnLifecycle.complete(ctx.sessionId, turnId)) {
                log.warn("[claude-chat] 忽略重复或过期终态 session={} turn={} status={}",
                        ctx.sessionId, turnId, ctx.status);
                return;
            }
            ActiveReviewReply reply = activeReviewReplies.remove(ctx.sessionId);
            if (reply != null) {
                reviewIntents.validateAfterReply(ctx.sessionId, turnId, reply.userText(), reply.text().toString())
                        .ifPresent(value -> sendReviewIntent(ctx, value));
            }
            runtimeStates.observeSidecarTerminal(ctx.sessionId, ctx.backgroundTasks.size());
            String reason = node.path("stopReason").asText("end_turn");
            boolean safe = queueReleaseAllowed(node);
            if (queueDelivery.runtime(ctx.sessionId).filter(QueueDeliveryStore.Runtime::checking).isPresent()
                    || isSuccessfulTurnCompletion(reason) && !safe) {
                reason = QueueDeliveryStore.OUTCOME_UNKNOWN;
                safe = false;
            }
            completeTurn(ctx, turnId, asMap(node.get("usage")), reason,
                    node.path("traceId").asText(null), safe,
                    TurnFailure.read(node.get("failure"), reason));
        }
    }

    private void completeTurn(SessionCtx ctx, String turnId, Map<String, Object> usage, String stopReason, String traceId,
                              boolean queueReleaseSafe) {
        completeTurn(ctx, turnId, usage, stopReason, traceId, queueReleaseSafe, null);
    }

    private void completeTurn(SessionCtx ctx, String turnId, Map<String, Object> usage, String stopReason, String traceId,
                              boolean queueReleaseSafe, TurnFailure failure) {
        if (engineHandoffs != null && !multiEngine(ctx) && !ctx.demo && SessionExecutionPolicy.STANDARD.equals(ctx.executionPolicy)) {
            recordHandoffReply(ctx, turnId, true);
            engineHandoffs.record(ctx.sessionId, turnId + ":outcome", ctx.engine, "outcome",
                    "轮次终态：" + stopReason + "。这是运行结果，不代表目标或验收已经完成。");
        }
        if (queueDelivery.runtime(ctx.sessionId).filter(r -> r.turnId().equals(turnId)
                && "user_cancelled".equals(r.stopReason())).isPresent()) {
            stopReason = "interrupted";
            queueReleaseSafe = false;
        }
        if (queueDelivery.runtime(ctx.sessionId).filter(r -> r.turnId().equals(turnId)
                && "user_paused".equals(r.stopReason())).isPresent()) {
            queueReleaseSafe = false;
        }
        if (submissions != null) {
            String note = ctx.lastTurnErrorMessage != null ? ctx.lastTurnErrorMessage
                    : QueueDeliveryStore.needsUserReview(stopReason) ? QueueDeliveryStore.reviewNote(stopReason) : stopReason;
            if (QueueDeliveryStore.needsUserReview(stopReason)) {
                submissions.outcomeUnknown(ctx.sessionId, turnId, note);
            } else {
                submissions.settled(ctx.sessionId, turnId, SUCCESSFUL_TURN_STOP_REASONS.contains(stopReason), note);
            }
        }
        if (ctx.consultAccountPlan != null) {
            if (SUCCESSFUL_TURN_STOP_REASONS.contains(stopReason)) commitConsultAccount(ctx);
            consultRuntime.settled(ctx.sessionId, turnId, stopReason);
            if (!ctx.consultAccountCommitted) {
                // The native thread was created but context was not acknowledged: keep the old binding.
                var saved = repo.findById(ctx.sessionId).orElseThrow();
                ctx.consultAccountPlan = null;
                ctx.sdkSessionId = saved.getSdkSessionId();
                ctx.codexHome = saved.getCodexHome();
                ctx.engine = normalizeEngine(saved.getEngine());
                ctx.apiBaseUrl = saved.getApiBaseUrl();
                ctx.authToken = saved.getAuthToken();
                restoreModelOptions(ctx, saved);
                loadEngineSessions(ctx, saved.getEngineSessions());
            }
        }
        boolean completionCheck = queueDelivery.runtime(ctx.sessionId).map(QueueDeliveryStore.Runtime::checking).orElse(false);
        if ("interrupted".equals(stopReason) && ctx.interruptedDispatchTurnId != null) {
            // A mismatch changes the native turn identity, not the user's cancelled dispatch.
            queueDelivery.settle(ctx.sessionId, ctx.interruptedDispatchTurnId, "interrupted", false);
        }
        ctx.interruptedDispatchTurnId = null;
        if (queueReleaseSafe && failure == null && ctx.lastTurnErrorCode == null
                && isSuccessfulTurnCompletion(stopReason) && multiEngine(ctx)) {
            try {
                multiEngineSessions.recordSuccess(ctx.sessionId, ctx.engine);
            } catch (DataAccessException error) {
                log.warn("[claude-chat] 无法保存多引擎成功标识 session={} engine={}", ctx.sessionId, ctx.engine, error);
            }
        }
        queueDelivery.settle(ctx.sessionId, turnId, stopReason, queueReleaseSafe);
        ctx.status = SessionStatus.IDLE;
        ctx.activeModelConfiguration = null;
        ctx.pendingRequest = null; // 本轮结束，未决请求（含超时被拒）一并失效
        ctx.queueReleaseReady = queueReleaseSafe;
        broadcastPendingSessions();
        repo.touch(ctx.sessionId, SessionStatus.IDLE, System.currentTimeMillis());
        observeRuntimeState(ctx);
        AgentSpan span = activeTurnSpans.remove(ctx.sessionId);
        AgentRunMetadata metadata = activeTurnMetadata.remove(ctx.sessionId);
        if ((traceId == null || traceId.isBlank()) && span != null) {
            traceId = span.traceId();
        }
        if (span != null) {
            if (!isSuccessfulTurnCompletion(stopReason)) {
                span.fail(stopReason, null);
            } else {
                span.success(stopReason);
            }
        }
        notifyCompleted(ctx.sessionId, metadata, traceId);
        if ("interrupted".equals(stopReason)) {
            log.info("[claude-chat] 当前轮已中断 session={} engine={}", ctx.sessionId, ctx.engine);
        }
        String resultTraceId = traceId;
        String resultStopReason = stopReason;
        turnChanges.finish(ctx.sessionId, turnId, stopReason);
        var resultFailure = "interrupted".equals(stopReason) ? null : failure;
        if (resultFailure != null && ctx.lastTurnErrorCode != null
                && Set.of("ANTIGRAVITY_EMPTY_RESPONSE", "ZCODE_EMPTY_RESPONSE", "HERMES_EMPTY_RESPONSE",
                        "DEEPSEEK_HARNESS_EMPTY_RESPONSE").contains(ctx.lastTurnErrorCode)
                && "unknown".equals(resultFailure.category())) {
            resultFailure = new TurnFailure("empty_response", ctx.lastTurnErrorCode);
        }
        if (resultFailure != null && resultFailure.code() == null && ctx.lastTurnErrorCode != null
                && ctx.lastTurnErrorCode.matches("[A-Za-z][A-Za-z0-9_]{0,79}")) {
            resultFailure = new TurnFailure(resultFailure.category(), ctx.lastTurnErrorCode);
        }
        if (lastOutcomes != null) lastOutcomes.finish(ctx.sessionId, turnId, resultFailure);
        var persistedFailure = resultFailure;
        if (isConsultReadonly(ctx) && failure == null && isSuccessfulTurnCompletion(stopReason)) {
            String reply;
            synchronized (ctx.handoffReply) {
                reply = com.exceptioncoder.toolbox.llm.spi.ConsultationBusinessOutput.answer(ctx.handoffReply.toString());
            }
            if (!reply.isBlank()) {
                events.sendToBrowser(ctx, seq -> new ServerMessage.AssistantSnapshot(seq, reply, null));
                String anchor = ctx.consultReplyAnchor;
                if (anchor != null && !anchor.isBlank()) {
                    events.sendToBrowser(ctx, seq -> new ServerMessage.ForkAnchor(seq, anchor));
                }
            }
        }
        events.sendToBrowser(ctx, seq -> new ServerMessage.Result(seq, usage, resultStopReason, resultTraceId, turnId, persistedFailure,
                ctx.messageIdForTurn(turnId), System.currentTimeMillis(), false));
        if (!completionCheck) applicationEvents.publishEvent(new SessionTurnSettledEvent(
                ctx.sessionId, turnId, stopReason, queueReleaseSafe, System.currentTimeMillis(),
                ctx.lastTurnErrorCode, ctx.lastTurnErrorMessage));
        dispatchNextQueuedMessage(ctx);
        // 所有观察者都不在线才推送，避免打扰
        if (!events.hasActiveViewer(ctx)) {
            String engineLabel = "codex".equals(ctx.engine) ? "Codex" : "Claude";
            String outcome = isSuccessfulTurnCompletion(stopReason) ? " 本轮完成"
                    : "interrupted".equals(stopReason) ? " 本轮已中断" : " 本轮未完成";
            notifications.notifyDone(engineLabel + outcome, sessionLabel(ctx));
        }
    }

    /** 成功终态最多释放一条持久队列消息；失败、中断、待确认和后台作业均保持队列不动。 */
    private void dispatchNextQueuedMessage(SessionCtx ctx) {
        if (isConsultReadonly(ctx) && consultRuntime != null) {
            // Account control RPCs must not block the Sidecar receiver that delivers their responses.
            Thread.ofVirtual().name("consult-queued-turn").start(() -> dispatchNextQueuedMessage(ctx, false));
        } else dispatchNextQueuedMessage(ctx, false);
    }

    @EventListener(ApplicationReadyEvent.class)
    void startQueueWorker() {
        queueWorkerStarted = true;
        queueWorker.scheduleWithFixedDelay(this::reconcileQueues, 2, 5, java.util.concurrent.TimeUnit.SECONDS);
    }

    @EventListener(QueueChangedEvent.class)
    void onQueueChanged(QueueChangedEvent event) { wakeQueueWorker(); }

    @EventListener(QueueTaskProgressEvent.class)
    void onQueueTaskProgress(QueueTaskProgressEvent event) {
        if (submissions != null && "CANCELLED".equals(event.status())) {
            submissions.cancelQueued(event.sessionId(), event.messageId(), event.note());
        }
    }

    private void wakeQueueWorker() {
        if (shuttingDown || !queueWorkerStarted || !queueWakePending.compareAndSet(false, true)) return;
        try {
            queueWorker.execute(() -> {
                try { reconcileQueues(); } finally { queueWakePending.set(false); }
            });
        } catch (java.util.concurrent.RejectedExecutionException stopped) { queueWakePending.set(false); }
    }

    /** 浏览器不是调度器。巡检限批、串行；任何查询失败均保留原队列。 */
    void reconcileQueues() {
        if (shuttingDown) return;
        try {
            var ids = queueDelivery.sessionsAfter(queueCursor);
            if (ids.isEmpty()) { queueCursor = ""; ids = queueDelivery.sessionsAfter(""); }
            if (ids.isEmpty()) return;
            if (!queueProcessStartupChecked) {
                queueProcessStartupChecked = true;
                // 沿用既有受管懒启动：有持久任务时不能等浏览器首次打开才启动执行器。
                // 每次应用启动仅尝试一次；启动失败不形成巡检重启循环。
                if (!sidecar.isConnected()) {
                    try { processRegistry.ensureStarted(); }
                    catch (IOException unavailable) {
                        log.warn("[claude-chat] 队列执行器尚未就绪，原任务保留", unavailable);
                        return;
                    }
                }
            }
            if (!sidecar.isConnected() && !sidecar.connectQueueTransport()) return;
            for (String id : ids) {
                if (shuttingDown || Thread.currentThread().isInterrupted()) return;
                queueCursor = id;
                try { reconcileQueue(id); }
                catch (RuntimeException error) { log.warn("[claude-chat] 队列巡检保留原状态 session={}", id, error); }
            }
        } catch (RuntimeException error) { log.warn("[claude-chat] 队列巡检读取失败，下次继续", error); }
    }

    private SessionCtx restoreQueueContext(String id) {
        return sessions.computeIfAbsent(id, key -> repo.findById(key).map(db -> {
            SessionCtx ctx = new SessionCtx(key, db.getCwd());
            ctx.status = db.getStatus();
            ctx.sdkSessionId = db.getSdkSessionId();
            ctx.engine = normalizeEngine(db.getEngine());
            ctx.apiBaseUrl = db.getApiBaseUrl();
            ctx.authToken = db.getAuthToken();
            ctx.codexHome = db.getCodexHome();
            ctx.executionPolicy = executionPolicyOf(db);
            ctx.mode = persistedMode(db);
            enforceReadonlyDefaults(ctx);
            restoreModelOptions(ctx, db);
            loadEngineSessions(ctx, db.getEngineSessions());
            queueDelivery.runtime(key).filter(r -> !r.ready() && r.stopReason() == null).ifPresent(r -> {
                ctx.status = SessionStatus.RUNNING;
                turnLifecycle.adopt(key, r.turnId());
            });
            return ctx;
        }).orElse(null));
    }

    void reconcileQueue(String id) {
        SessionCtx ctx = restoreQueueContext(id);
        if (ctx == null || !sidecar.isConnected()) return;
        QueueDeliveryStore.Runtime expected;
        synchronized (ctx) {
            // The dispatch holds this lock through the send. Querying before it can observe a
            // newly saved turn ID while the engine is still idle and incorrectly start an inquiry.
            expected = queueDelivery.runtime(id).orElse(null);
        }
        if (expected == null) return; // 旧会话没有完成凭据，不能把数据库 IDLE 当作可续发。
        if (!expected.ready() && (QueueDeliveryStore.needsUserReview(expected.stopReason())
                || Set.of("user_cancelled", "user_paused").contains(Objects.toString(expected.stopReason(), "")))) return;
        JsonNode snapshot = sidecar.querySessionState(id, expected.turnId(),
                SessionRuntimeStateService.SIDECAR_QUERY_TIMEOUT_MS).orElse(null);
        if (snapshot == null || snapshot.path("queueReceiptProtocol").asInt() != 1) return;
        synchronized (ctx) {
            if (!queueDelivery.runtime(id).filter(expected::equals).isPresent()) return;
            ctx.queueReceiptStoreId = blankToNull(snapshot.path("queueReceiptStoreId").asText(null));
            ctx.sidecarSessionPresent = snapshot.path("sessionPresent").asBoolean();
            runtimeStates.observeSidecarSnapshot(id, snapshot);
            var delivery = queueDelivery.delivery(id).orElse(null);
            JsonNode receipt = snapshot.path("receipt");
            boolean matchingReceipt = id.equals(receipt.path("sessionId").asText())
                    && expected.turnId().equals(receipt.path("turnId").asText());
            boolean busy = snapshot.path("active").asBoolean() || snapshot.path("pendingDecision").asBoolean()
                    || snapshot.path("backgroundTaskCount").asInt() > 0;
            if (!snapshot.path("sessionPresent").asBoolean()) {
                if (ctx.queueResumeRequested || !engineCatalog.selectable(ctx.engine)
                        || (blankToNull(ctx.sdkSessionId) == null && !canResumeWithoutNativeSessionId(ctx.engine))) return;
                ctx.queueResumeRequested = true;
                sidecar.resumeSession(id, ctx.sdkSessionId, ctx.cwd, ctx.engine, ctx.apiBaseUrl, ctx.authToken, ctx.codexHome,
                        ctx.mode, ctx.autoApprove, ctx.currentModel, ctx.codexReasoningEffort, ctx.codexSpeed,
                        ctx.executionPolicy, ctx.consultEvidenceSystems);
                return; // 等下一次权威快照确认已恢复，不能把命令发送成功当成已就绪。
            }
            if (!expected.ready() && expected.stopReason() == null && matchingReceipt && "COMPLETED".equals(receipt.path("state").asText())) {
                if (busy) return; // 未收口后台任务不可被恢复终态掩盖。
                if (turnLifecycle.currentTurnId(id).filter(t -> !t.equals(expected.turnId())).isPresent()) return;
                turnLifecycle.adopt(id, expected.turnId());
                ctx.status = SessionStatus.RUNNING;
                acknowledgeQueue(ctx, expected.turnId());
                onResult(ctx, receipt);
                return;
            }
            if (!expected.ready() && !"interrupted".equals(expected.stopReason())
                    && matchingReceipt && "RECEIVED".equals(receipt.path("state").asText())) {
                if (snapshot.path("active").asBoolean()
                        && expected.turnId().equals(snapshot.path("activeTurnId").asText())) {
                    turnLifecycle.adopt(id, expected.turnId());
                    ctx.status = SessionStatus.RUNNING;
                    repo.updateStatus(id, ctx.status);
                    acknowledgeQueue(ctx, expected.turnId());
                    observeRuntimeState(ctx);
                } else if (!busy) holdForUserReview(ctx, expected);
                return;
            }
            if (busy) return;
            ctx.queueResumeRequested = false;
            // Recover old interrupted receipts only after the engine confirms no active work.
            // Cancellation retires this dispatch, not the remaining queue or task completion.
            if ("interrupted".equals(expected.stopReason()) && delivery != null) {
                queueDelivery.settle(id, expected.turnId(), "interrupted", false);
                events.sendToBrowser(ctx, seq -> ready(ctx, seq));
                return;
            }
            if (!expected.ready() && delivery == null && queuedMessages.firstIsInternal(id)) {
                dispatchNextQueuedMessage(ctx, true);
                return;
            }
            if (expected.ready()) {
                ctx.status = SessionStatus.IDLE;
                repo.updateStatus(id, ctx.status);
                ctx.queueReleaseReady = true;
                turnLifecycle.clear(id);
                observeRuntimeState(ctx);
                dispatchNextQueuedMessage(ctx);
            } else if (ADMISSION_REJECTED.equals(expected.stopReason())) {
                // A refused turn did not start. Never ask an Agent to continue it as if it had.
                if (!expected.checking() && ctx.status != SessionStatus.RUNNING
                        && ctx.pendingRequest == null && ctx.backgroundTasks.isEmpty()
                        && delivery != null && (receipt.isMissingNode() || receipt.isNull())
                        && delivery.storeId().equals(ctx.queueReceiptStoreId)) {
                    retryUnreceivedDispatch(ctx, delivery);
                }
            } else if (expected.stopReason() != null || expected.checking()) {
                holdForUserReview(ctx, expected);
            } else if (delivery != null) {
                // 同一持久回执代际查无记录才证明未接收。回执丢失/已裁剪则保留 UNKNOWN。
                if (!delivery.storeId().equals(ctx.queueReceiptStoreId)) {
                    holdForUserReview(ctx, expected);
                    return;
                }
                if (isConsultReadonly(ctx) || !planStateService.writable(id) || delivery.retryAt() > System.currentTimeMillis()) return;
                if (delivery.attempts() >= 3) {
                    holdForUserReview(ctx, expected);
                    return;
                }
                retryUnreceivedDispatch(ctx, delivery);
            } else holdForUserReview(ctx, expected);
        }
    }

    private void retryUnreceivedDispatch(SessionCtx ctx, QueueDeliveryStore.Delivery delivery) {
        if (isConsultReadonly(ctx) || !planStateService.writable(ctx.sessionId)
                || delivery.retryAt() > System.currentTimeMillis() || delivery.attempts() >= 3) {
            return;
        }
        var message = queuedMessages.list(ctx.sessionId).stream()
                .filter(m -> m.id().equals(delivery.messageId())).findFirst();
        if (message.isEmpty()) return;
        admissionGate.tryAdmit(() -> {
            if (queueDelivery.retry(ctx.sessionId, delivery)) dispatchQueued(ctx, message.get(), null);
        });
    }

    private void holdForUserReview(SessionCtx ctx, QueueDeliveryStore.Runtime expected) {
        if (expected.ready() || QueueDeliveryStore.needsUserReview(expected.stopReason())
                || Set.of("user_cancelled", "user_paused", "interrupted").contains(Objects.toString(expected.stopReason(), ""))) {
            return;
        }
        String reason = QueueDeliveryStore.OUTCOME_UNKNOWN;
        if (!queueDelivery.settle(ctx.sessionId, expected.turnId(), reason, false)) return;
        if (submissions != null) submissions.outcomeUnknown(ctx.sessionId, expected.turnId(), QueueDeliveryStore.reviewNote(reason));
        turnLifecycle.complete(ctx.sessionId, expected.turnId());
        ctx.status = SessionStatus.IDLE;
        ctx.queueReleaseReady = false;
        repo.updateStatus(ctx.sessionId, ctx.status);
        observeRuntimeState(ctx);
        events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(seq, "QUEUE_WAITING_USER",
                QueueDeliveryStore.reviewNote(reason)));
        events.sendToBrowser(ctx, seq -> ready(ctx, seq));
    }

    public com.exceptioncoder.toolbox.claudechat.domain.QueuedChatMessage editQueuedMessage(
            String id, String messageId, String text) {
        SessionCtx ctx = restoreQueueContext(id);
        if (ctx == null) throw new IllegalArgumentException("会话不存在");
        synchronized (ctx) {
            return queuedMessages.editPending(id, messageId, text);
        }
    }

    /** 使用者撤回当前队列任务；停止意图持久化，不冒充任务成功。 */
    public void cancelQueuedMessage(String id, String messageId, boolean remove) {
        SessionCtx ctx = restoreQueueContext(id);
        if (ctx == null) throw new IllegalArgumentException("会话不存在");
        String cancelledTurn = null;
        synchronized (ctx) {
            var messages = queuedMessages.list(id);
            var message = messages.stream().filter(m -> m.id().equals(messageId)).findFirst();
            if (message.isEmpty()) return; // 重复点击或旧页面请求不作用于新的队首。
            var runtime = queueDelivery.runtime(id).orElse(null);
            var delivery = queueDelivery.delivery(id).orElse(null);
            boolean controlsTurn = runtime != null && !runtime.ready()
                    && ((delivery != null && delivery.messageId().equals(messageId))
                        || (delivery == null && messages.getFirst().id().equals(messageId)
                            && message.get().deliveryState() != null));
            if (controlsTurn) {
                cancelledTurn = runtime.turnId();
                // 先撤回自动化意图，查询超时不能导致下一次巡检继续追问。
                if (!"user_cancelled".equals(runtime.stopReason())) queueDelivery.cancelByUser(id, runtime.turnId());
                ctx.queueReleaseReady = false;
            }
            if (remove) queuedMessages.delete(id, messageId);
            applicationEvents.publishEvent(new SessionManualInputEvent(id, "QUEUE_CANCEL"));
            events.sendToBrowser(ctx, seq -> ready(ctx, seq));
        }
        if (cancelledTurn == null) return;
        String turn = cancelledTurn;
        var snapshot = sidecar.querySessionState(id, turn, SessionRuntimeStateService.SIDECAR_QUERY_TIMEOUT_MS).orElse(null);
        synchronized (ctx) {
            if (queueDelivery.runtime(id).filter(r -> r.turnId().equals(turn) && "user_cancelled".equals(r.stopReason())).isEmpty()) return;
            if (snapshot == null
                    || ((snapshot.path("active").asBoolean() || snapshot.path("pendingDecision").asBoolean())
                        && !turn.equals(snapshot.path("activeTurnId").asText()))) {
                events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(seq, "QUEUE_CANCEL_PENDING",
                        "自动执行与完成核对已撤回；原生任务终止尚未确认，请在会话控制核对运行状态。"));
                return;
            }
            if (snapshot.path("active").asBoolean() || snapshot.path("pendingDecision").asBoolean()) {
                if (sidecar.interrupt(id, turn)) {
                    turnLifecycle.adopt(id, turn);
                    ctx.status = SessionStatus.RUNNING;
                    turnLifecycle.requestInterrupt(id, turn, () -> queryInterruptedTurn(ctx, turn), () -> queryInterruptedTurn(ctx, turn));
                    events.sendToBrowser(ctx, seq -> new ServerMessage.InterruptState(seq, "requested", true, ctx.pendingRequest != null));
                } else events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(seq, "QUEUE_CANCEL_PENDING", "自动核对已撤回，原生终止请求未送达，请重试停止任务。"));
            } else if (snapshot.path("backgroundTaskCount").asInt() > 0) {
                events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(seq, "QUEUE_CANCEL_PENDING",
                        "自动核对已停止，后台任务尚未确认结束，请核对后台执行状态。"));
            } else {
                ctx.backgroundTasks = List.of();
                ctx.pendingRequest = null;
                turnLifecycle.clear(id);
                ctx.status = SessionStatus.IDLE;
                repo.updateStatus(id, ctx.status);
                observeRuntimeState(ctx);
                events.sendToBrowser(ctx, seq -> ready(ctx, seq));
            }
        }
    }

    /** 暂停自动调度与核对，不声称停止原生执行，也不丢弃队首。 */
    public void pauseQueuedMessage(String id, String messageId) {
        SessionCtx ctx = restoreQueueContext(id);
        if (ctx == null) throw new IllegalArgumentException("会话不存在");
        synchronized (ctx) {
            var head = queuedMessages.list(id).stream().findFirst().orElseThrow();
            if (!head.id().equals(messageId)) throw new IllegalStateException("请从队首暂停队列");
            var runtime = queueDelivery.runtime(id).orElseThrow(() -> new IllegalStateException("当前没有可暂停的轮次"));
            if ("user_cancelled".equals(runtime.stopReason())) return;
            queueDelivery.pauseByUser(id, runtime.turnId());
            if (queueDelivery.delivery(id).isEmpty()) {
                applicationEvents.publishEvent(new QueueTaskProgressEvent(id, messageId, "PAUSED", "用户已暂停自动执行与完成核对"));
            }
            ctx.queueReleaseReady = false;
            applicationEvents.publishEvent(new SessionManualInputEvent(id, "QUEUE_PAUSE"));
            events.sendToBrowser(ctx, seq -> ready(ctx, seq));
        }
    }

    public void clearQueuedMessages(String id, List<String> messageIds) {
        // 每项按稳定 ID 核对及加锁；查询引擎时不持锁，不把新增消息纳入旧快照。
        var messages = queuedMessages.list(id);
        for (var message : messages) {
            if (messageIds == null || messageIds.contains(message.id())) cancelQueuedMessage(id, message.id(), true);
        }
    }

    public void confirmQueueAndContinue(String id, String expectedMessageId) {
        SessionCtx ctx = restoreQueueContext(id);
        if (ctx == null) throw new IllegalArgumentException("会话不存在");
        var expected = queueDelivery.runtime(id).orElseThrow(() -> new IllegalStateException("没有待确认任务"));
        var snapshot = sidecar.querySessionState(id, null, SessionRuntimeStateService.SIDECAR_QUERY_TIMEOUT_MS)
                .orElseThrow(() -> new IllegalStateException("无法确认引擎状态，请恢复连接后再确认"));
        synchronized (ctx) {
            if (!queueDelivery.runtime(id).filter(expected::equals).isPresent()) throw new IllegalStateException("任务状态已变化，请刷新后核对");
            if (expectedMessageId != null && queuedMessages.list(id).stream().findFirst()
                    .filter(head -> expectedMessageId.equals(head.id())).isEmpty()) {
                throw new IllegalStateException("队首消息已变化，请刷新后重新核对");
            }
            if (ctx.pendingRequest != null || !ctx.backgroundTasks.isEmpty()
                    || snapshot.path("active").asBoolean() || snapshot.path("pendingDecision").asBoolean()
                    || snapshot.path("backgroundTaskCount").asInt() > 0) throw new IllegalStateException("当前任务仍在运行或等待授权，请先处理");
            queueDelivery.confirmByUser(id);
            if (!expected.ready() && submissions != null) {
                submissions.settled(id, expected.turnId(), true, "使用者已核对原任务完成");
            }
            turnLifecycle.clear(id);
            ctx.status = SessionStatus.IDLE;
            repo.updateStatus(id, ctx.status);
            events.sendToBrowser(ctx, seq -> ready(ctx, seq));
            wakeQueueWorker();
        }
    }

    /** 手动发送仍由服务端认领，不经过浏览器“删除再发送”。 */
    public void requestQueueDispatch(String id, String messageId) {
        SessionCtx ctx = restoreQueueContext(id);
        if (ctx == null) throw new IllegalArgumentException("会话不存在");
        var snapshot = sidecar.querySessionState(id, null, SessionRuntimeStateService.SIDECAR_QUERY_TIMEOUT_MS)
                .orElseThrow(() -> new IllegalStateException("引擎状态无法确认，任务已保留"));
        synchronized (ctx) {
            if (ctx.status == SessionStatus.RUNNING || ctx.pendingRequest != null || !ctx.backgroundTasks.isEmpty()
                    || snapshot.path("active").asBoolean() || snapshot.path("pendingDecision").asBoolean()
                    || snapshot.path("backgroundTaskCount").asInt() > 0 || !snapshot.path("sessionPresent").asBoolean()
                    || snapshot.path("queueReceiptProtocol").asInt() != 1 || queueDelivery.delivery(id).isPresent()) {
                throw new IllegalStateException("会话仍在执行或有派发待核对，未重复发送");
            }
            var head = queuedMessages.list(id).stream().findFirst().orElseThrow();
            if (!head.id().equals(messageId)) throw new IllegalStateException("只能按顺序发送队首");
            ctx.queueReceiptStoreId = blankToNull(snapshot.path("queueReceiptStoreId").asText(null));
            runtimeStates.observeSidecarSnapshot(id, snapshot);
            queueDelivery.releaseCancelled(id);
            ctx.queueReleaseReady = true;
            dispatchNextQueuedMessage(ctx);
        }
    }

    /** Commit only after a native input/response acknowledgement, never on thread creation alone. */
    private void commitConsultAccount(SessionCtx ctx) {
        if (ctx.consultAccountCommitted || !ctx.consultNativeReady || ctx.consultAccountPlan == null) return;
        repo.updateConsultAccount(ctx.sessionId, ctx.codexHome, ctx.currentModel, ctx.sdkSessionId,
                writeEngineSessions(ctx.engineSessions), ctx.codexReasoningEffort, ctx.codexSpeed);
        ctx.consultAccountCommitted = true;
    }

    private boolean resetFailedConsultPreparation(SessionCtx ctx, RuntimeException error) {
        if (ctx.consultAccountPlan == null || ctx.status != SessionStatus.RUNNING) return false;
        turnLifecycle.currentTurnId(ctx.sessionId).ifPresent(turn -> turnLifecycle.complete(ctx.sessionId, turn));
        ctx.status = SessionStatus.IDLE;
        ctx.queueReleaseReady = false;
        repo.updateStatus(ctx.sessionId, SessionStatus.IDLE);
        observeRuntimeState(ctx);
        AgentSpan span = activeTurnSpans.remove(ctx.sessionId);
        activeTurnMetadata.remove(ctx.sessionId);
        if (span != null) span.fail("consultation preparation failed", error);
        return true;
    }

    private void dispatchNextQueuedMessage(SessionCtx ctx, boolean initialAutopilotRelease) {
        synchronized (ctx) {
            if (ctx.multiEngineSwitchId != null) return;
            if (engineHandoffs != null && engineHandoffs.busy(ctx.sessionId)) { return; }
            if (queueDelivery.runtime(ctx.sessionId).filter(r -> !r.ready()
                    && ("user_cancelled".equals(r.stopReason()) || "user_paused".equals(r.stopReason()))).isPresent()) return;
            boolean freshIdleAutopilot = initialAutopilotRelease && !ctx.queueReleaseReady
                    && queuedMessages.firstIsInternal(ctx.sessionId)
                    && runtimeStates.canStartTurn(ctx.sessionId).allowed();
            if (!ctx.sidecarSessionPresent || queueDelivery.delivery(ctx.sessionId).isPresent() || (!ctx.queueReleaseReady && !freshIdleAutopilot)
                    || ctx.status != SessionStatus.IDLE || ctx.pendingRequest != null
                    || !ctx.backgroundTasks.isEmpty() || !planStateService.writable(ctx.sessionId)) {
                return;
            }
            observeRuntimeState(ctx);
            SessionRuntimeStateService.SendDecision decision = runtimeStates.canReleaseQueue(ctx.sessionId);
            if (!decision.allowed()) {
                log.warn("[claude-chat] 全链路状态阻止队列释放 session={} consistency={} reason={}",
                        ctx.sessionId, decision.code(), decision.reason());
                return;
            }
            // 派发认领必须在 admission 临界区内：drain 已开始时队列保持原样；若本次
            // dispatch 先获得门禁，则 RUNNING 会在 drain 返回前进入活动快照。
            try {
                ConsultRuntimeCoordinator.Plan plan;
                try {
                    var next = queuedMessages.list(ctx.sessionId).stream().findFirst().orElse(null);
                    plan = next == null ? null : prepareConsultTurn(ctx,
                            new ClientMessage.Send(next.text(), List.of(), next.developerInstructions(), null, next.id()));
                } catch (RuntimeException error) {
                    ctx.queueReleaseReady = false;
                    events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "CONSULT_ACCOUNT_HANDOFF_FAILED", error.getMessage()));
                    return;
                }
                if (!admissionGate.tryAdmit(() -> dispatchNextQueuedMessageAdmitted(ctx, plan))) {
                    log.info("[claude-chat] 自动更新排空中，保留待发送队列 session={}", ctx.sessionId);
                }
            } finally {
                runtimeStates.endConsultPreparation(ctx.sessionId);
            }
        }
    }

    private void sendReviewIntent(SessionCtx ctx, ReviewIntentAssessment value) {
        events.sendToBrowser(ctx, seq -> new ServerMessage.ReviewIntent(
                seq, value.clientMessageId(), value.turnId(), value.finalIntent(), value.classificationStatus(),
                value.confidence(), value.reason(), value.signals(), value.extractedTitle(), value.extractedContent()));
    }

    /** 调用方同时持有会话锁与 admission gate；原文直到终态事务提交前一直保留。 */
    private void dispatchNextQueuedMessageAdmitted(SessionCtx ctx, ConsultRuntimeCoordinator.Plan accountPlan) {
        var next = queuedMessages.list(ctx.sessionId).stream().findFirst();
        if (next.isEmpty() || ctx.queueReceiptStoreId == null || !sidecar.isConnected()) return;
        dispatchQueued(ctx, next.get(), accountPlan);
    }

    private void dispatchQueued(SessionCtx ctx, QueuedChatMessage message, ConsultRuntimeCoordinator.Plan accountPlan) {
        try {
            String continuationContext = autopilotQueuedContext.resolve(message);
            ClientMessage.Send send = new ClientMessage.Send(message.text(), message.attachments().stream()
                    .map(a -> new ClientMessage.Send.Attachment(a.id(), a.name(), a.path(), a.mime()))
                    .toList(), message.developerInstructions(), null, message.id());
            startTurnAdmitted(ctx, send, null, continuationContext, accountPlan, message);
        } catch (AutopilotQueuedContextService.StaleContinuationException stale) {
            if (queueDelivery.delivery(ctx.sessionId).isEmpty()) queuedMessages.delete(ctx.sessionId, message.id());
            events.sendToBrowser(ctx, seq -> new ServerMessage.Warning(seq, "AUTOPILOT_CONTINUATION_STALE", stale.getMessage()));
        } catch (ClaudeOptionsMismatchException error) {
            ctx.queueReleaseReady = false;
            boolean previousDelivery = queueDelivery.delivery(ctx.sessionId).isPresent();
            queueDelivery.delivery(ctx.sessionId).ifPresent(d -> queueDelivery.uncertain(ctx.sessionId, d.turnId(),
                    "先前派发结果仍待核对，本次因模型配置不兼容未发送。"));
            String prefix = previousDelivery ? "先前派发状态待核对，" : "待发送消息已保留，";
            events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "CLAUDE_OPTIONS_INVALID", prefix + error.getMessage(), false));
        } catch (RuntimeException error) {
            resetFailedConsultPreparation(ctx, error);
            ctx.queueReleaseReady = false;
            queueDelivery.delivery(ctx.sessionId).ifPresent(d -> queueDelivery.uncertain(ctx.sessionId, d.turnId(),
                    "派发结果待核对，原文已保留；后台将核对回执，不会盲目重发。"));
            log.warn("[claude-chat] 队列派发待核对 session={} message={}", ctx.sessionId, message.id(), error);
            events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "QUEUE_DISPATCH_FAILED",
                    "待发送消息已保留，派发结果待核对：" + error.getMessage(), false));
        }
    }

    private void acknowledgeQueue(SessionCtx ctx, String turnId) {
        // 核对可以跟随手动任务（没有 delivery 行）；接收回执是新的前端轮次边界。
        var check = queueDelivery.runtime(ctx.sessionId)
                .filter(r -> r.checking() && r.stopReason() == null && r.turnId().equals(turnId))
                .filter(r -> ctx.status == SessionStatus.RUNNING && turnLifecycle.matchesCurrent(ctx.sessionId, turnId))
                .orElse(null);
        if (check != null && !Objects.equals(ctx.announcedQueueCheckTurnId, turnId)) {
            ctx.announcedQueueCheckTurnId = turnId;
            events.sendToBrowser(ctx, seq -> new ServerMessage.QueueCheck(seq, turnId, check.checkAttempts(), 3));
        }
        var delivery = queueDelivery.delivery(ctx.sessionId).filter(d -> d.turnId().equals(turnId));
        if (delivery.isEmpty() || "ACCEPTED".equals(delivery.get().status())
                || !queueDelivery.accepted(ctx.sessionId, turnId)) return;
        // 完成核对不是把原任务再次派发，不能重发原用户消息并清除核对标记。
        if (check != null) return;
        queuedMessages.list(ctx.sessionId).stream().filter(m -> m.id().equals(delivery.get().messageId())).findFirst()
                .ifPresent(m -> events.sendToBrowser(ctx, seq -> new ServerMessage.QueueDispatched(seq, m.id(), m.text(),
                        m.displayText(), m.attachments().stream().map(a -> new ServerMessage.QueuedAttachment(
                                a.id(), a.name(), a.path(), a.mime())).toList(), m.createdAt(),
                        queuedAuthor(ctx.sessionId, m.id()))));
    }

    private MessageAuthor queuedAuthor(String sessionId, String messageId) {
        return messageAuthors == null || sessionSharing == null
                || !(messageId.startsWith("discussion-ai:") || sessionSharing.hasActiveReaders(sessionId))
                ? null : messageAuthors.find(sessionId, "queue:" + messageId);
    }

    private void bindNativeAuthor(String sessionId, String turnId, String engine, String nativeId) {
        if (messageAuthors != null && turnId != null && !nativeId.isBlank()) {
            messageAuthors.bindNativeMessage(sessionId, turnId, engine + ":" + nativeId);
        }
    }

    private static boolean isSuccessfulTurnCompletion(String stopReason) {
        if (stopReason == null) {
            return false;
        }
        return SUCCESSFUL_TURN_STOP_REASONS.contains(stopReason.trim().toLowerCase(Locale.ROOT));
    }

    /** 兼容旧引擎，同时优先服从 Sidecar 明确声明的队列安全终态。 */
    static boolean queueReleaseAllowed(JsonNode result) {
        boolean successful = isSuccessfulTurnCompletion(result.path("stopReason").asText(null));
        return successful && (!result.has("queueReleaseSafe") || result.path("queueReleaseSafe").asBoolean(false));
    }

    private void onInterruptAck(SessionCtx ctx, JsonNode node) {
        if (!turnLifecycle.matchesCurrent(ctx.sessionId, node.path("turnId").asText(null))) return;
        String outcome = node.path("outcome").asText("alreadyStopped");
        boolean active = node.path("active").asBoolean(false);
        boolean pendingDecision = node.path("pendingDecision").asBoolean(false);
        events.sendToBrowser(ctx, seq -> new ServerMessage.InterruptState(seq, outcome, active, pendingDecision));
        if (ctx.status != SessionStatus.RUNNING) return;
        if ("accepted".equals(outcome)) {
            String activeTurnId = blankToNull(node.path("activeTurnId").asText(null));
            if (turnLifecycle.currentTurnId(ctx.sessionId).isEmpty() && activeTurnId != null) {
                turnLifecycle.adopt(ctx.sessionId, activeTurnId);
                turnLifecycle.requestInterrupt(
                        ctx.sessionId,
                        activeTurnId,
                        () -> queryInterruptedTurn(ctx, activeTurnId),
                        () -> forceCloseInterruptedTurn(ctx, activeTurnId, "interrupt timeout"));
            }
            return;
        }
        if ("turnMismatch".equals(outcome)) {
            String activeTurnId = blankToNull(node.path("activeTurnId").asText(null));
            if (activeTurnId != null) reconcileMismatchedTurn(ctx, activeTurnId);
            return;
        }
        forceCloseInterruptedTurn(ctx,
                turnLifecycle.currentTurnId(ctx.sessionId).orElse(null), "sidecar " + outcome);
    }

    private void onTurnState(SessionCtx ctx, JsonNode node) {
        if (!turnLifecycle.matchesCurrent(ctx.sessionId, node.path("turnId").asText(null))) return;
        if (ctx.status != SessionStatus.RUNNING) return;
        String outcome = node.path("outcome").asText("alreadyStopped");
        if (!node.path("active").asBoolean(false) || "alreadyStopped".equals(outcome)
                || "sessionNotFound".equals(outcome)) {
            forceCloseInterruptedTurn(ctx,
                    turnLifecycle.currentTurnId(ctx.sessionId).orElse(null), "sidecar state " + outcome);
            return;
        }
        if ("turnMismatch".equals(outcome)) {
            String activeTurnId = blankToNull(node.path("activeTurnId").asText(null));
            if (activeTurnId != null) reconcileMismatchedTurn(ctx, activeTurnId);
            return;
        }
        events.sendToBrowser(ctx, seq -> new ServerMessage.InterruptState(seq, "correcting", true, false));
    }

    private void reconcileMismatchedTurn(SessionCtx ctx, String activeTurnId) {
        if (ctx.interruptedDispatchTurnId == null) {
            String previous = turnLifecycle.currentTurnId(ctx.sessionId).orElse(null);
            queueDelivery.runtime(ctx.sessionId).filter(r -> r.turnId().equals(previous))
                    .ifPresent(r -> ctx.interruptedDispatchTurnId = r.turnId());
        }
        turnLifecycle.clear(ctx.sessionId);
        turnLifecycle.adopt(ctx.sessionId, activeTurnId);
        sidecar.interrupt(ctx.sessionId, activeTurnId);
        turnLifecycle.requestInterrupt(
                ctx.sessionId,
                activeTurnId,
                () -> queryInterruptedTurn(ctx, activeTurnId),
                () -> queryInterruptedTurn(ctx, activeTurnId));
        events.sendToBrowser(ctx, seq -> new ServerMessage.InterruptState(seq, "correcting", true, false));
    }

    private void queryInterruptedTurn(SessionCtx ctx, String turnId) {
        if (!turnLifecycle.isInterrupting(ctx.sessionId, turnId)) return;
        if (!sidecar.queryTurnState(ctx.sessionId, turnId)) {
            log.warn("[claude-chat] 中断状态查询未送达，保留运行态等待真实终态 session={} engine={} turn={}",
                    ctx.sessionId, ctx.engine, turnId);
            events.sendToBrowser(ctx, seq -> new ServerMessage.InterruptState(seq, "correcting", true, false));
        }
    }

    /** 仅供服务端内部派发合并上下文，浏览器的 developerInstructions 不进入此通道。 */
    static String mergeSessionContext(SessionProjectDirectoryService.SessionProjectContext projectContext,
                                      String trustedContinuationContext) {
        String project = projectContext == null ? null : projectContext.instructions();
        if (projectContext != null && !projectContext.paths().isEmpty()) {
            String coding = com.exceptioncoder.toolbox.claudechat.service.governance.ProjectExecutionControlStore
                    .codingInstructions(java.nio.file.Path.of(projectContext.paths().getFirst()));
            if (!coding.isBlank()) {
                project = (project == null ? "" : project) + "\n\n" + coding;
                trustedContinuationContext = coding + "\n\n"
                        + (trustedContinuationContext == null ? "" : trustedContinuationContext);
            }
        }
        if (trustedContinuationContext == null || trustedContinuationContext.isBlank()) {
            return project;
        }
        if (project == null || project.isBlank()) {
            return trustedContinuationContext;
        }
        return project + "\n\n" + trustedContinuationContext;
    }

    private void forceCloseInterruptedTurn(SessionCtx ctx, String turnId, String reason) {
        synchronized (ctx) {
            if (ctx.status != SessionStatus.RUNNING) return;
            if (!turnLifecycle.complete(ctx.sessionId, turnId)) return;
            log.warn("[claude-chat] 中断终态兜底收口 session={} engine={} turn={} reason={}",
                    ctx.sessionId, ctx.engine, turnId, reason);
            events.sendToBrowser(ctx, seq -> new ServerMessage.InterruptState(seq, "forced", false, false));
            completeTurn(ctx, turnId, Map.of(), "interrupted", null, false);
        }
    }

    /** Runtime 启动或恢复时复用既有队列释放门禁，不暴露新的发送旁路。 */
    @EventListener
    public void onAutopilotQueueReleaseRequested(SessionQueueReleaseRequestedEvent event) {
        SessionCtx ctx = sessions.get(event.sessionId());
        if (ctx != null) {
            dispatchNextQueuedMessage(ctx, true);
        }
    }

    /** 向当前会话观察者推送替换快照；跨会话看板以修订提示触发 REST 重取。 */
    @EventListener
    public void onAutopilotChanged(SessionAutopilotChangedEvent event) {
        SessionCtx ctx = sessions.get(event.sessionId());
        if (ctx == null) {
            return;
        }
        events.sendToBrowser(ctx, seq -> new ServerMessage.AutopilotState(seq, event.snapshot()));
        events.sendToBrowser(ctx, seq -> new ServerMessage.AutopilotDashboardChanged(
                seq, event.sessionId(), event.revision()));
    }

    /**
     * sidecar 分叉完成：用新 sdkSessionId 建一条会话元数据行（语义同 resumeHistory），
     * 再通知发起端切到新会话——前端 switchTo 会 resume 并按新 transcript 读历史。
     */
    private void onForked(SessionCtx ctx, JsonNode node) {
        String newSdk = node.path("sdkSessionId").asText(null);
        if (newSdk == null || newSdk.isBlank()) {
            events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "FORK_FAILED", "分叉未返回会话标识"));
            return;
        }
        String cwd = node.path("cwd").asText(ctx.cwd);
        String forkEngine = node.path("engine").asText(ctx.engine);
        String newId = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();
        ClaudeChatSession source = repo.findById(ctx.sessionId).orElse(null);
        String sourceTitle = source == null ? null : blankToNull(source.getTitle());
        repo.insert(ClaudeChatSession.builder()
                .id(newId).userId(source == null ? null : source.getUserId()).cwd(cwd)
                .title(sourceTitle == null ? null : sourceTitle + "（分支）")
                .sdkSessionId(newSdk).engine(forkEngine).engines(forkEngine)
                .apiBaseUrl(ctx.apiBaseUrl).authToken(ctx.authToken).codexHome(ctx.codexHome)
                .selectedModel(ctx.currentModel)
                .codexReasoningEffort(ctx.codexReasoningEffort).codexSpeed(ctx.codexSpeed)
                .executionPolicy(ctx.executionPolicy)
                .status(SessionStatus.IDLE).startedAt(now).lastSeenAt(now).build());
        // 新会话只继承本次实际分叉的原生引擎句柄；不能共享源会话其它引擎的句柄，否则会串上下文。
        repo.switchEngine(newId, forkEngine, forkEngine, newSdk,
                writeEngineSessions(Map.of(forkEngine, newSdk)));
        if (source != null && source.getGroupName() != null) {
            repo.updateGroup(newId, source.getGroupName(), source.getSubgroupName());
        }
        if (isConsultReadonly(ctx)) {
            try {
                if (source == null || consultRuntime == null) throw new IllegalStateException("源咨询不可用");
                consultRuntime.registerFork(ctx.sessionId, source.getUserId(), newId, ctx.codexHome,
                        newSdk, node.path("forkAnchor").asText(null));
            } catch (RuntimeException error) {
                repo.deleteById(newId);
                log.warn("Consult fork registration failed source={} newSession={}", ctx.sessionId, newId, error);
                events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "FORK_FAILED", "新咨询登记失败，请从原回复重试", false));
                return;
            }
        }
        log.info("[claude-chat] 会话 {} 分叉出新会话 {} engine={} sdk={}",
                ctx.sessionId, newId, forkEngine, newSdk);
        events.sendToBrowser(ctx, seq -> new ServerMessage.Forked(seq, newId));
    }

    private void onSidecarDown() {
        voiceService.sidecarDisconnected();
        if (shuttingDown) return;
        finishAllActiveSpans("sidecar disconnected");
        sessions.values().forEach(ctx -> {
            synchronized (ctx) {
                failMultiEngineSelection(ctx, ctx.multiEngineSwitchId, "连接已中断，恢复后可重新选择引擎。", false);
            }
            recordHandoffReply(ctx, turnLifecycle.currentTurnId(ctx.sessionId).orElse(null), false);
            if (engineHandoffs != null && engineHandoffs.busy(ctx.sessionId)) {
                var state = engineHandoffs.state(ctx.sessionId);
                engineHandoffs.fail(ctx.sessionId, state.requestId, "连接中断，未提交引擎切换；重连后可重新选择。" );
                publishEngineHandoff(ctx);
            }
            if (ctx.status == SessionStatus.RUNNING) {
                // 断开的是传输，不代表Agent已停止；保留轮次身份接收仍在执行的任务及其终态。
                observeRuntimeState(ctx);
                events.sendToBrowser(ctx, seq -> new ServerMessage.Error(
                        seq, "SIDECAR_DOWN", "sidecar 已断开，正在自动重连…", false));
            }
        });
        reconnector.schedule();
    }

    private void recordHandoffReply(SessionCtx ctx, String turnId, boolean advance) {
        if (engineHandoffs == null || turnId == null || ctx.demo || multiEngine(ctx) || !SessionExecutionPolicy.STANDARD.equals(ctx.executionPolicy)) { return; }
        synchronized (ctx.handoffReply) {
            engineHandoffs.record(ctx.sessionId, turnId + ":assistant:" + ctx.handoffReplyBlock, ctx.engine,
                    "assistant", ctx.handoffReply.toString());
            if (advance) { ctx.handoffReply.setLength(0); ctx.handoffReplyBlock++; }
        }
    }

    /** 按真实Sidecar快照恢复连接；仍活动的轮次不能被清空或再次resume。 */
    boolean resumeAllSessions() {
        int n = 0;
        boolean confirmed = true;
        for (SessionCtx ctx : sessions.values()) {
            String expectedTurn = turnLifecycle.currentTurnId(ctx.sessionId).orElse(null);
            SessionStatus expectedStatus = ctx.status;
            // 不能持有ctx锁等待回包，否则前面的result回调会阻塞同一条WebSocket的状态响应。
            JsonNode snapshot = sidecar.querySessionState(ctx.sessionId, expectedTurn,
                    SessionRuntimeStateService.SIDECAR_QUERY_TIMEOUT_MS).orElse(null);
            synchronized (ctx) {
                if (!Objects.equals(expectedTurn, turnLifecycle.currentTurnId(ctx.sessionId).orElse(null))
                        || expectedStatus != ctx.status) {
                    confirmed = false;
                    continue; // 查询期间用户开始了新轮或收到了终态，旧快照不能覆盖它。
                }
                if (snapshot == null) {
                    confirmed = false;
                    continue;
                }
                if (snapshot.path("active").asBoolean(false)) {
                    String activeTurn = blankToNull(snapshot.path("activeTurnId").asText(null));
                    if (activeTurn == null) {
                        confirmed = false;
                        continue;
                    }
                    if (!Objects.equals(expectedTurn, activeTurn)) {
                        turnLifecycle.adopt(ctx.sessionId, activeTurn);
                    }
                    ctx.status = SessionStatus.RUNNING;
                    repo.updateStatus(ctx.sessionId, SessionStatus.RUNNING);
                    observeRuntimeState(ctx);
                    events.sendToBrowser(ctx, seq -> ready(ctx, seq));
                    n++;
                    continue;
                }
                if (snapshot.path("pendingDecision").asBoolean(false)
                        || snapshot.path("backgroundTaskCount").asInt(0) > 0) {
                    confirmed = false;
                    continue;
                }
                if (queueDelivery.runtime(ctx.sessionId).filter(r -> !r.ready()).isPresent()) {
                    wakeQueueWorker();
                    continue;
                }
                if (!engineCatalog.selectable(ctx.engine)) {
                    confirmed = false;
                    events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "ENGINE_UNAVAILABLE",
                            "当前引擎未通过 Runtime 检测，已跳过自动恢复", false));
                    continue;
                }
                sidecar.resumeSession(ctx.sessionId, ctx.sdkSessionId, ctx.cwd, ctx.engine, ctx.apiBaseUrl, ctx.authToken, ctx.codexHome,
                        ctx.mode, ctx.autoApprove, ctx.currentModel, ctx.codexReasoningEffort, ctx.codexSpeed, ctx.executionPolicy,
                        ctx.consultEvidenceSystems);
                turnLifecycle.clear(ctx.sessionId);
                ctx.status = expectedStatus == SessionStatus.RUNNING ? SessionStatus.INTERRUPTED : expectedStatus;
                ctx.pendingRequest = null;
                ctx.backgroundTasks = List.of();
                ctx.queueReleaseReady = false;
                repo.updateStatus(ctx.sessionId, ctx.status);
                observeRuntimeState(ctx);
                events.sendToBrowser(ctx, seq -> ready(ctx, seq));
                n++;
            }
        }
        log.info("[claude-chat] sidecar 重连核对完成，已恢复 {} 个会话，全部确认={}", n, confirmed);
        return confirmed;
    }

    /**
     * 确保 sidecar 在线且该会话已在其上 resume；断开则就地重连+resume。
     * 供 attach（浏览器重连）/ sendUserMessage（用户继续发）触发即时恢复，无需重进会话。
     */
    private boolean ensureSessionResumable(SessionCtx ctx) {
        if (sidecar.isConnected()) return true;
        try {
            processRegistry.ensureStarted();
            sidecar.ensureConnected();
        } catch (IOException e) {
            events.sendToBrowser(ctx, seq -> new ServerMessage.Error(
                    seq, "SIDECAR_DOWN", "sidecar 重连失败：" + e.getMessage(), false));
            return false;
        }
        // 此入口可能持有ctx锁；统一交给后台在锁外反查，不能连接一恢复就清空正在执行的轮次。
        reconnector.schedule();
        events.sendToBrowser(ctx, seq -> new ServerMessage.Error(seq, "SIDECAR_DOWN",
                "连接已恢复，正在核对原轮次；当前消息尚未发送，请状态恢复后重试。", false));
        return false;
    }

    static String normalizeNewSessionTitle(String title) {
        String normalized = blankToNull(title);
        if (normalized != null && normalized.length() > 200) {
            throw new IllegalArgumentException("会话名称不能超过 200 个字符");
        }
        return normalized;
    }

    private static boolean isTurnScopedSidecarEvent(String type) {
        return TURN_SCOPED_SIDECAR_EVENTS.contains(type);
    }

    private AgentRunMetadata resolveMetadata(SessionCtx ctx) {
        for (AgentRunMetadataProvider provider : metadataProviders) {
            try {
                Optional<AgentRunMetadata> resolved = provider.resolve(ctx.sessionId);
                if (resolved.isPresent()) {
                    AgentRunMetadata metadata = resolved.get();
                    return new AgentRunMetadata(metadata.scope(), metadata.correlationId(), metadata.turnIndex(),
                            ctx.engine, ctx.currentModel, metadata.attributes());
                }
            } catch (Exception e) {
                log.debug("[agent-telemetry] 业务元数据解析失败 session={}: {}", ctx.sessionId, e.getMessage());
            }
        }
        return AgentRunMetadata.generic("claude-chat", ctx.sessionId, ctx.engine, ctx.currentModel);
    }

    private void finishAllActiveSpans(String reason) {
        activeTurnSpans.forEach((sessionId, span) -> span.fail(reason, null));
        activeTurnSpans.clear();
        activeTurnMetadata.clear();
    }

    private void notifyCompleted(String runtimeSessionId, AgentRunMetadata metadata, String traceId) {
        if (metadata == null || traceId == null || traceId.isBlank()) {
            return;
        }
        long completedAt = System.currentTimeMillis();
        for (AgentRunCompletionListener listener : completionListeners) {
            try {
                listener.completed(runtimeSessionId, metadata, traceId, completedAt);
            } catch (Exception e) {
                log.warn("[agent-telemetry] Trace 业务关联失败 session={}: {}", runtimeSessionId, e.getMessage());
            }
        }
    }

    // ===== 对外查询 / 维护 =====

    public boolean isLive(String sessionId) {
        return sessions.containsKey(sessionId) && sidecar.isConnected();
    }

    /**
     * 汇总当前进程内不可安全中断的工作，供 Java 自动更新与 supervisor 重启安全门判断。
     * 这里仅读取内存事实，不查询数据库、不向 sidecar 发消息，也不会触发会话恢复。
     */
    public ClaudeChatActivityView activitySnapshot() {
        List<ActivitySample> samples = sessions.values().stream()
                .map(ctx -> new ActivitySample(ctx.status == SessionStatus.RUNNING,
                        ctx.status == SessionStatus.INTERRUPTED,
                        ctx.pendingRequest != null, ctx.backgroundTasks.size()))
                .toList();
        return summarizeActivity(samples, agentOneShot.activeCount(), System.currentTimeMillis());
    }

    /** Separate persisted queue evidence from the lightweight in-memory activity snapshot. */
    public boolean hasQueuedMessages() { return queuedMessages.hasPendingMessages(); }

    /** 将Java内存层事实上报给独立状态聚合器。 */
    private void observeRuntimeState(SessionCtx ctx) {
        runtimeStates.observeBackend(ctx.sessionId, ctx.status,
                turnLifecycle.currentTurnId(ctx.sessionId).orElse(null),
                ctx.pendingRequest != null, ctx.backgroundTasks.size(), ctx.viewers.size());
    }

    public void dropSession(String id) {
        SessionCtx ctx = sessions.remove(id);
        String cwd = ctx != null ? ctx.cwd
                : repo.findById(id).map(ClaudeChatSession::getCwd).orElse(null);
        if (ctx != null) {
            sidecar.interrupt(id);
            turnLifecycle.clear(id);
            AgentSpan span = activeTurnSpans.remove(id);
            activeTurnMetadata.remove(id);
            if (span != null) {
                span.fail("session dropped", null);
            }
            ctx.viewers.forEach(w -> wsToSession.remove(w.getId()));
            ctx.viewers.clear();
        }
        attachments.clear(cwd, id);
        runtimeStates.forget(id);
    }

    // ===== 内部工具 =====

    private boolean ensureSidecar(WebSocketSession ws) {
        try {
            processRegistry.ensureStarted();
            sidecar.ensureConnected();
            return true;
        } catch (IOException e) {
            log.warn("[claude-chat] sidecar 不可用：{}", e.getMessage());
            events.sendError(ws, 0, "SIDECAR_DOWN", "Claude sidecar 未就绪：" + e.getMessage());
            return false;
        }
    }

    public void controlVoice(WebSocketSession ws, ClientMessage.VoiceControl command) {
        voiceService.control(ws, command);
    }

    private SessionCtx ctxOf(WebSocketSession ws) {
        String sessionId = wsToSession.get(ws.getId());
        return sessionId == null ? null : sessions.get(sessionId);
    }

    /** 把 ws 绑定为某会话的观察者：先从它原会话的观察者集合摘除，再加入新会话。 */
    private void bindViewer(WebSocketSession ws, SessionCtx ctx) {
        String prev = wsToSession.get(ws.getId());
        if (prev != null && !prev.equals(ctx.sessionId)) {
            voiceService.disconnect(ws);
            SessionCtx old = sessions.get(prev);
            if (old != null) old.viewers.remove(ws);
        }
        ctx.viewers.add(ws);
        wsToSession.put(ws.getId(), ctx.sessionId);
        // 新绑定的连接只拿同一执行域的待答快照，咨询提问不能在 Vibe 中形成跳转入口。
        events.writeTo(ws, pendingSessionsSnapshot(SessionExecutionPolicy.forWebSocket(ws.getUri())));
    }

    public boolean isReviewConnection(WebSocketSession ws) {
        SessionCtx ctx = ctxOf(ws);
        return ctx != null && SessionExecutionPolicy.isReviewOnly(ctx.executionPolicy);
    }

    /** 构造当前执行域的待答快照，咨询与开发会话互不可见。 */
    private ServerMessage.PendingSessions pendingSessionsSnapshot(String channelPolicy) {
        List<ServerMessage.PendingSessionRef> refs = new ArrayList<>();
        for (SessionCtx c : sessions.values()) {
            if (!SessionExecutionPolicy.canBind(channelPolicy, c.executionPolicy)) continue;
            ServerMessage p = c.pendingRequest;
            if (p == null) continue;
            String kind = p instanceof ServerMessage.QuestionRequest ? "question" : "permission";
            String tool = p instanceof ServerMessage.PermissionRequest pr ? pr.toolName() : null;
            refs.add(new ServerMessage.PendingSessionRef(c.sessionId, shortCwd(c.cwd), kind, tool, sessionLabel(c)));
        }
        return new ServerMessage.PendingSessions(0, refs);
    }

    /**
     * 记录未决的权限/提问请求；若此刻没有活跃前台连接，推送通知提醒用户回来确认，
     * 否则该请求会一直阻塞 sidecar 直到超时被拒，而用户毫不知情（弹窗根本没下发）。
     */
    private void onDecisionPrompt(SessionCtx ctx, ServerMessage msg, String title, String body) {
        ctx.pendingRequest = msg;
        broadcastPendingSessions();
        if (!events.hasActiveViewer(ctx)) {
            notifications.notify(title, body + "（" + sessionLabel(ctx) + "）");
        }
    }

    /**
     * 广播全局跨会话待答快照给所有连接（每条 ws 只在其当前会话的 viewers 里，故遍历所有会话的 viewers
     * 即覆盖全部连接一次）。seq=0 连接级消息，不入缓冲、前端不去重。任一会话 pending set/clear 时调用。
     */
    private void broadcastPendingSessions() {
        ServerMessage standardSnapshot = pendingSessionsSnapshot(SessionExecutionPolicy.STANDARD);
        ServerMessage consultSnapshot = pendingSessionsSnapshot(SessionExecutionPolicy.CONSULT_READONLY);
        for (SessionCtx c : sessions.values()) {
            for (WebSocketSession ws : c.viewers) {
                boolean consultChannel = SessionExecutionPolicy.isConsultReadonly(
                        SessionExecutionPolicy.forWebSocket(ws.getUri()));
                events.writeTo(ws, consultChannel ? consultSnapshot : standardSnapshot);
            }
        }
    }

    private Object asObject(JsonNode n) {
        return n == null || n.isNull() ? null : mapper.convertValue(n, Object.class);
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> asMap(JsonNode n) {
        return n == null || !n.isObject() ? Map.of() : mapper.convertValue(n, Map.class);
    }

    private List<ClientMessage.Question> parseQuestions(JsonNode n) {
        if (n == null || !n.isArray()) return List.of();
        try {
            return mapper.convertValue(n, mapper.getTypeFactory()
                    .constructCollectionType(List.class, ClientMessage.Question.class));
        } catch (Exception e) {
            return List.of();
        }
    }

    /**
     * 该会话给人看的标签：优先用户在「会话列表」里设置的标题（DB title 字段），未设置则退化为
     * 目录名。跨会话待答横幅、决策提醒推送、任务完成推送三处统一走这里——之前都是清一色显示
     * 目录名，往往就是仓库根目录名（如 "kai-toolbox"），跟用户实际认得的会话别名对不上。
     */
    private String sessionLabel(SessionCtx ctx) {
        String title = repo.findById(ctx.sessionId).map(ClaudeChatSession::getTitle).orElse(null);
        return title != null && !title.isBlank() ? title : shortCwd(ctx.cwd);
    }

    private record ActiveReviewReply(String userText, StringBuilder text) {
    }
}
