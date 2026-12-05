package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.domain.QueuedChatMessage;
import com.exceptioncoder.toolbox.claudechat.domain.SessionStatus;
import com.exceptioncoder.toolbox.claudechat.api.dto.ServerMessage;
import com.exceptioncoder.toolbox.claudechat.api.dto.ClientMessage;
import com.exceptioncoder.toolbox.claudechat.repository.ChatSubmissionRepository;
import com.exceptioncoder.toolbox.claudechat.config.ClaudeChatProperties;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.claudechat.repository.MultiEngineSessionRepository;
import com.exceptioncoder.toolbox.claudechat.repository.QueueDeliveryStore;
import com.exceptioncoder.toolbox.claudechat.repository.QueuedChatMessageRepository;
import com.exceptioncoder.toolbox.llm.observability.AgentSpan;
import com.exceptioncoder.toolbox.llm.observability.AgentTelemetry;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.interceptor.TransactionInterceptor;
import org.springframework.test.util.ReflectionTestUtils;

import java.nio.file.Path;
import java.util.*;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** 实际 SQLite 事务 + 真实聊天编排；不启动运行服务，也不调用外部模型。 */
class QueueReliabilityTest {
    @TempDir Path root;
    private final Map<Class<?>, Object> deps = new HashMap<>();
    private final ObjectMapper mapper = new ObjectMapper();
    private SingleConnectionDataSource source;
    private JdbcTemplate jdbc;
    private QueueDeliveryStore store;
    private QueuedChatMessageRepository queue;
    private ChatSubmissionRepository submissions;
    private ClaudeChatService chat;

    @BeforeEach
    void prepare() throws Exception {
        source = new SingleConnectionDataSource("jdbc:sqlite:" + root.resolve("queue.db"), true);
        jdbc = new JdbcTemplate(source);
        new ResourceDatabasePopulator(new ClassPathResource("db/claude-chat-schema.sql"),
                new ClassPathResource("db/claude-chat-submission-schema.sql"),
                new ClassPathResource("db/claude-chat-queue-reliability-schema.sql")).execute(source);
        new com.exceptioncoder.toolbox.claudechat.config.ClaudeChatSchemaMigration(jdbc).addQueueServerContextColumn();
        ProxyFactory factory = new ProxyFactory(new QueueDeliveryStore(jdbc));
        factory.setProxyTargetClass(true);
        factory.addAdvice(new TransactionInterceptor(new DataSourceTransactionManager(source), new AnnotationTransactionAttributeSource()));
        store = (QueueDeliveryStore) factory.getProxy();
        queue = new QueuedChatMessageRepository(jdbc, mapper);
        var repo = mock(ClaudeChatSessionRepository.class);
        var session = ClaudeChatSession.builder().id("s").cwd(root.toString()).engine("codex")
                .sdkSessionId("native-s").status(SessionStatus.IDLE).build();
        when(repo.findById("s")).thenReturn(Optional.of(session));
        deps.put(ClaudeChatSessionRepository.class, repo);
        deps.put(QueueDeliveryStore.class, store);
        submissions = new ChatSubmissionRepository(jdbc, mapper);
        ProxyFactory queueProxy = new ProxyFactory(new QueuedChatMessageService(queue, repo, event -> {}, store, submissions));
        queueProxy.setProxyTargetClass(true);
        queueProxy.addAdvice(new TransactionInterceptor(new DataSourceTransactionManager(source), new AnnotationTransactionAttributeSource()));
        deps.put(QueuedChatMessageService.class, queueProxy.getProxy());
        deps.put(AgentWorkAdmissionGate.class, new AgentWorkAdmissionGate());
        deps.put(ClaudeChatProperties.class, spy(new ClaudeChatProperties()));
        deps.put(ObjectMapper.class, mapper);
        createChat();
        when(dep(SidecarClient.class).isConnected()).thenReturn(true);
        when(dep(SessionPlanStateService.class).writable("s")).thenReturn(true);
        when(dep(SessionRuntimeStateService.class).canReleaseQueue("s"))
                .thenReturn(new SessionRuntimeStateService.SendDecision(true, "CONSISTENT", "idle"));
        when(dep(AttachmentStorageService.class).loadImages(anyString(), anyList())).thenReturn(List.of());
        when(dep(AgentTelemetry.class).start(anyString(), any())).thenReturn(mock(AgentSpan.class));
        enqueue("q1", 1); enqueue("q2", 2);
    }
    private void createChat() throws Exception {
        var constructor = ClaudeChatService.class.getConstructors()[0];
        Object[] args = Arrays.stream(constructor.getParameterTypes()).map(type -> deps.computeIfAbsent(type,
                key -> key == List.class ? List.of() : mock(key))).toArray();
        chat = (ClaudeChatService) constructor.newInstance(args);
        ReflectionTestUtils.setField(chat, "submissions", submissions);
    }
    @AfterEach void close() { chat.stopRecovery(); source.destroy(); }
    private <T> T dep(Class<T> type) { return type.cast(deps.get(type)); }
    private void enqueue(String id, long created) { queue.upsert(new QueuedChatMessage(id, "s", id, null, null, List.of(), created)); }
    private JsonNode snapshot(String receipt) throws Exception {
        return mapper.readTree("{\"queueReceiptProtocol\":1,\"queueReceiptStoreId\":\"epoch\",\"sessionPresent\":true,\"active\":false,\"receipt\":" + receipt + "}");
    }
    private void state(JsonNode value) {
        when(dep(SidecarClient.class).querySessionState(eq("s"), nullable(String.class), anyLong())).thenReturn(Optional.of(value));
    }
    private void priorSuccess() { store.begin("s", "previous", null, null); store.settle("s", "previous", "end_turn", true); }
    private long sends() { return mockingDetails(dep(SidecarClient.class)).getInvocations().stream()
            .filter(i -> i.getMethod().getName().equals("userMessage")).count(); }
    private String completed(String turn, String reason) {
        return "{\"sessionId\":\"s\",\"turnId\":\"" + turn + "\",\"state\":\"COMPLETED\",\"stopReason\":\"" + reason + "\",\"queueReleaseSafe\":" + reason.equals("end_turn") + "}";
    }

    @Test void multiEngineIconsRememberOnlyVerifiedSuccessfulTurns() throws Exception {
        new ResourceDatabasePopulator(new ClassPathResource("db/claude-chat-multi-engine-schema.sql")).execute(source);
        var sessions = new MultiEngineSessionRepository(jdbc);
        jdbc.update("INSERT INTO claude_chat_session(id,cwd,status,started_at,last_seen_at) VALUES ('s',?,'IDLE',0,0)", root.toString());
        sessions.enable("s");
        ReflectionTestUtils.setField(chat, "multiEngineSessions",
                new MultiEngineSessionService(sessions, mock(SessionHistoryService.class), dep(ClaudeChatSessionRepository.class), mapper));
        SessionCtx ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        var lifecycle = (TurnLifecycleCoordinator) ReflectionTestUtils.getField(chat, "turnLifecycle");
        assertThat(sessions.successfulEnginesBySession().get("s")).isEmpty();

        for (var entry : List.of(Map.entry("codex", "end_turn"), Map.entry("claude", "error"),
                Map.entry("antigravity", "interrupted"), Map.entry("deepseekHarness", "end_turn"))) {
            ctx.engine = entry.getKey();
            ctx.status = SessionStatus.RUNNING;
            store.begin("s", entry.getKey(), null, "epoch");
            lifecycle.adopt("s", entry.getKey());
            ReflectionTestUtils.invokeMethod(chat, "onResult", ctx, mapper.readTree(completed(entry.getKey(), entry.getValue())));
        }
        sessions.recordSuccess("s", "codex");
        assertThat(new MultiEngineSessionRepository(jdbc).successfulEnginesBySession().get("s"))
                .containsExactly("codex", "deepseekHarness");
    }

    @Test void blockedInquiryCanBeStoppedDeletedAndStaysStoppedAfterRecovery() throws Exception {
        store.begin("s", "previous", null, "epoch");
        store.settle("s", "previous", "error", false);
        for (int count = 0; count < 3; count++) store.beginCheck("s", store.runtime("s").orElseThrow(), "check" + count, "epoch");
        var turn = store.runtime("s").orElseThrow().turnId();
        store.markHung("s", turn);
        state(snapshot("null"));
        chat.cancelQueuedMessage("s", "q1", false);
        assertThat(queue.findBySessionId("s")).hasSize(2);
        assertThat(dep(QueuedChatMessageService.class).list("s").getFirst().deliveryState()).isEqualTo("CANCELLED");
        assertThat(store.settle("s", turn, "end_turn", true)).isFalse();
        chat.stopRecovery(); createChat();
        chat.reconcileQueue("s"); chat.reconcileQueue("s");
        assertThat(sends()).isZero();
        chat.cancelQueuedMessage("s", "q1", true);
        chat.cancelQueuedMessage("s", "q1", true);
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("user_cancelled");
        chat.requestQueueDispatch("s", "q2");
        assertThat(sends()).isEqualTo(1);
    }

    @Test void sharedSocketEnqueuesAtServerTimeAndRetryRetainsItsPosition() {
        SessionCtx ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        var ws = mock(org.springframework.web.socket.WebSocketSession.class);
        when(ws.getUri()).thenReturn(java.net.URI.create("ws://localhost/api/claude-chat/collaboration/ws?session_id=s"));
        when(ws.getId()).thenReturn("shared");
        ReflectionTestUtils.invokeMethod(chat, "bindViewer", ws, ctx);
        var backdated = new ClientMessage.Queue("aaa", "later", null, null, List.of(), 1L);
        long before = System.currentTimeMillis();
        chat.queueUserMessage(ws, backdated);
        var messages = queue.findBySessionId("s");
        assertThat(messages).extracting(QueuedChatMessage::id).containsExactly("q1", "q2", "aaa");
        assertThat(messages.getLast().createdAt()).isBetween(before, System.currentTimeMillis());
        chat.queueUserMessage(ws, backdated);
        assertThat(queue.findBySessionId("s")).isEqualTo(messages);
    }

    @Test void queuedEditKeepsIdentityPositionAndRejectsDispatchedOrDeletedInput() {
        var updated = chat.editQueuedMessage("s", "q2", "changed");
        assertThat(updated.createdAt()).isEqualTo(2);
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q1", "q2");
        assertThat(queue.findBySessionId("s").get(1).text()).isEqualTo("changed");
        store.begin("s", "t1", "q1", "epoch");
        assertThatThrownBy(() -> chat.editQueuedMessage("s", "q1", "unsafe"))
                .isInstanceOf(IllegalStateException.class);
        queue.delete("s", "q2");
        assertThatThrownBy(() -> chat.editQueuedMessage("s", "q2", "revived"))
                .isInstanceOf(IllegalStateException.class);
    }

    @Test void stopWithBackgroundWorkStillInterruptsMatchingTurnAndCanRetry() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        var active = (com.fasterxml.jackson.databind.node.ObjectNode) snapshot("null");
        active.put("active", true).put("activeTurnId", "t1").put("backgroundTaskCount", 2);
        state(active);
        when(dep(SidecarClient.class).interrupt("s", "t1")).thenReturn(false, true);
        chat.cancelQueuedMessage("s", "q1", false);
        chat.cancelQueuedMessage("s", "q2", false);
        verify(dep(SidecarClient.class), times(2)).interrupt("s", "t1");
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("user_cancelled");
        assertThat(sends()).isZero();
    }

    @Test void deletingActiveHeadTargetsItsTurnAndLateSuccessDoesNotReleaseTheNextMessage() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        var active = (com.fasterxml.jackson.databind.node.ObjectNode) snapshot("null");
        active.put("active", true).put("activeTurnId", "t1"); state(active);
        when(dep(SidecarClient.class).interrupt("s", "t1")).thenReturn(true);
        chat.cancelQueuedMessage("s", "q1", true);
        verify(dep(SidecarClient.class)).interrupt("s", "t1");
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        ReflectionTestUtils.invokeMethod(chat, "onResult", ctx,
                mapper.readTree("{\"turnId\":\"t1\",\"stopReason\":\"end_turn\",\"queueReleaseSafe\":true}"));
        state(snapshot(completed("t1", "end_turn"))); chat.reconcileQueue("s");
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("user_cancelled");
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        assertThat(sends()).isZero();
    }

    @Test void unknownNativeStateStillPersistsWithdrawalWithoutStoppingOtherWork() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        chat.cancelQueuedMessage("s", "q1", true);
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("user_cancelled");
        assertThat(store.beginCheck("s", store.runtime("s").orElseThrow(), "late-check", "epoch")).isFalse();
        var other = (com.fasterxml.jackson.databind.node.ObjectNode) snapshot("null");
        other.put("active", true).put("activeTurnId", "new-turn"); state(other);
        chat.cancelQueuedMessage("s", "q1", true);
        verify(dep(SidecarClient.class), never()).interrupt(anyString(), anyString());
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(store.delivery("s")).isEmpty();
        assertThatThrownBy(() -> enqueue("q1", 1)).isInstanceOf(IllegalStateException.class).hasMessageContaining("已撤回");
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        // 普通待发项删除不终止当前执行项。
        chat.cancelQueuedMessage("s", "q2", true);
        assertThat(queue.findBySessionId("s")).isEmpty();
    }

    @Test void stateQueryDoesNotHoldSessionLockAndRechecksTheTurnAfterRpc() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        var acquired = new java.util.concurrent.atomic.AtomicBoolean();
        when(dep(SidecarClient.class).querySessionState(eq("s"), nullable(String.class), anyLong())).thenAnswer(call -> {
            Thread receiver = Thread.ofVirtual().start(() -> { synchronized (ctx) { acquired.set(true); } });
            receiver.join(1000);
            assertThat(acquired).isTrue();
            assertThat(store.beginCheck("s", store.runtime("s").orElseThrow(), "new-check", "epoch")).isFalse();
            store.begin("s", "new-turn", null, "epoch");
            return Optional.of(snapshot("null"));
        });
        chat.cancelQueuedMessage("s", "q1", true);
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(store.runtime("s").orElseThrow().turnId()).isEqualTo("new-turn");
        verify(dep(SidecarClient.class), never()).interrupt(anyString(), anyString());
    }

    @Test void undeliveredInterruptDoesNotUndoTheDurableWithdrawal() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        var active = (com.fasterxml.jackson.databind.node.ObjectNode) snapshot("null");
        active.put("active", true).put("activeTurnId", "t1"); state(active);
        chat.cancelQueuedMessage("s", "q1", true);
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(store.delivery("s")).isEmpty();
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("user_cancelled");
    }

    @Test void pausedCheckSurvivesLateResultsAndBackendRecoveryWithoutSending() throws Exception {
        store.begin("s", "check", "q1", "epoch");
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        chat.pauseQueuedMessage("s", "q1");
        assertThat(dep(QueuedChatMessageService.class).list("s").getFirst().deliveryState()).isEqualTo("PAUSED");
        assertThat(store.beginCheck("s", store.runtime("s").orElseThrow(), "late", "epoch")).isFalse();
        assertThat(store.accepted("s", "check")).isFalse();
        ReflectionTestUtils.invokeMethod(chat, "onResult", ctx, mapper.readTree("{\"turnId\":\"check\",\"stopReason\":\"end_turn\",\"queueReleaseSafe\":true}"));
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("user_paused");
        chat.stopRecovery(); createChat(); state(snapshot(completed("check", "end_turn")));
        chat.reconcileQueue("s"); chat.reconcileQueue("s");
        assertThat(queue.findBySessionId("s")).hasSize(2);
        assertThat(sends()).isZero();
    }

    @Test void bulkClearKeepsUnseenMessagesAndDoesNotInterruptAnUnrelatedManualTurn() {
        store.begin("s", "manual", null, "epoch");
        enqueue("new", 3);
        chat.clearQueuedMessages("s", List.of("q1", "q2"));
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("new");
        assertThat(store.runtime("s").orElseThrow().stopReason()).isNull();
        verify(dep(SidecarClient.class), never()).interrupt(anyString(), anyString());
        verify(dep(org.springframework.context.ApplicationEventPublisher.class), atLeastOnce()).publishEvent(
                new com.exceptioncoder.toolbox.claudechat.service.autopilot.SessionManualInputEvent("s", "QUEUE_CANCEL"));
        assertThat(sends()).isZero();
    }

    @Test void lateEnqueueAndRepeatedInspectionDispatchExactlyOneWithoutBrowser() throws Exception {
        priorSuccess(); state(snapshot("null"));
        chat.reconcileQueue("s"); chat.reconcileQueue("s");
        assertThat(sends()).isEqualTo(1);
        assertThat(queue.findBySessionId("s")).hasSize(2); // 没有在发送前删除。
        assertThat(store.delivery("s").orElseThrow().messageId()).isEqualTo("q1");
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        assertThat(dispatchedDeveloperInstructions()).isNull();
    }

    @Test void configuredTaskCompletionReceiptIsRequestedForOrdinaryQueuedTurn() throws Exception {
        dep(ClaudeChatProperties.class).setTaskCompletionReceiptEnabled(true);
        priorSuccess();
        state(snapshot("null"));
        chat.reconcileQueue("s");
        assertThat(dispatchedDeveloperInstructions()).isEqualTo(SidecarClient.TASK_COMPLETION_INSTRUCTIONS);
    }

    private String dispatchedDeveloperInstructions() {
        var dispatch = mockingDetails(dep(SidecarClient.class)).getInvocations().stream()
                .filter(invocation -> invocation.getMethod().getName().equals("userMessage"))
                .findFirst().orElseThrow();
        return dispatch.getArgument(2);
    }
    @Test void interruptedDispatchRetiresOnlyCurrentItemAndAllowsNewManualTurn() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        store.settle("s", "t1", "interrupted", false);
        assertThat(store.delivery("s")).isEmpty();
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        state(snapshot(completed("t1", "interrupted")));
        chat.reconcileQueue("s"); chat.reconcileQueue("s");
        assertThat(sends()).isZero();
        store.begin("s", "manual-next", null, "epoch", "new instruction");
        assertThat(store.runtime("s").orElseThrow().turnId()).isEqualTo("manual-next");
        assertThat(store.settle("s", "t1", "end_turn", true)).isFalse();
        assertThat(queue.findBySessionId("s")).hasSize(1);
    }

    @Test void legacyInterruptedReceiptIsRecoveredOnlyWhenEngineIsIdle() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        store.settle("s", "t1", "error", false);
        jdbc.update("UPDATE claude_chat_queue_runtime SET stop_reason='interrupted' WHERE session_id='s'");
        var busy = (com.fasterxml.jackson.databind.node.ObjectNode) snapshot("null");
        busy.put("active", true);
        state(busy); chat.reconcileQueue("s");
        assertThat(store.delivery("s")).isPresent();
        state(snapshot("{\"sessionId\":\"s\",\"turnId\":\"t1\",\"state\":\"RECEIVED\"}"));
        chat.reconcileQueue("s"); chat.reconcileQueue("s");
        assertThat(store.delivery("s")).isEmpty();
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        assertThat(sends()).isZero();
    }

    @Test void explicitStopAfterErrorRequiresIdleProofAndDoesNotConfirmSuccess() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        store.settle("s", "t1", "error", false);
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        var busy = (com.fasterxml.jackson.databind.node.ObjectNode) snapshot("null");
        busy.put("backgroundTaskCount", 1);
        state(busy); ReflectionTestUtils.invokeMethod(chat, "cancelSettledQueue", ctx);
        assertThat(store.delivery("s")).isPresent();
        state(snapshot("null")); ReflectionTestUtils.invokeMethod(chat, "cancelSettledQueue", ctx);
        assertThat(store.delivery("s")).isEmpty();
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("interrupted");
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(sends()).isZero();
    }
    @Test void mismatchedInterruptSettlesOriginalDispatchOnlyAfterNativeTurnEnds() throws Exception {
        store.begin("s", "dispatch", "q1", "epoch");
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        ReflectionTestUtils.invokeMethod(chat, "onInterruptAck", ctx,
                mapper.readTree("{\"turnId\":\"dispatch\",\"outcome\":\"turnMismatch\",\"active\":true,\"activeTurnId\":\"native\"}"));
        assertThat(store.delivery("s")).isPresent(); // Still executing: do not release or retire early.
        ReflectionTestUtils.invokeMethod(chat, "onResult", ctx,
                mapper.readTree("{\"turnId\":\"native\",\"stopReason\":\"interrupted\"}"));
        state(snapshot("{\"sessionId\":\"s\",\"turnId\":\"dispatch\",\"state\":\"RECEIVED\"}"));
        chat.reconcileQueue("s"); chat.reconcileQueue("s");
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("interrupted");
        assertThat(store.delivery("s")).isEmpty();
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(sends()).isZero();
    }

    @Test void rejectedAdmissionEndsOnlyTheRejectedDispatchWithoutClaimingEngineIdle() throws Exception {
        store.begin("s", "rejected", "q1", "epoch");
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        chat.onSidecarEvent("s", mapper.readTree("{\"type\":\"error\",\"turnId\":\"rejected\",\"code\":\"QUEUE_ADMISSION_REJECTED\"}"));
        assertThat(ReflectionTestUtils.getField(ctx, "status")).isEqualTo(SessionStatus.IDLE);
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("admission_rejected");
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        assertThat(queue.findBySessionId("s")).hasSize(2);
        verify(dep(SessionRuntimeStateService.class), never()).observeSidecarTerminal(anyString(), anyInt());
        assertThat(sends()).isZero();
    }

    @Test void rejectedHeadWaitsForIdleAndRetriesItsOwnIdInsteadOfRunningAnInquiry() throws Exception {
        store.begin("s", "rejected", "q1", "epoch");
        store.settle("s", "rejected", "admission_rejected", false);
        jdbc.update("UPDATE claude_chat_queue_delivery SET retry_at=0 WHERE session_id='s'");
        var active = (com.fasterxml.jackson.databind.node.ObjectNode) snapshot("null");
        state(active.put("active", true).put("activeTurnId", "previous"));
        chat.reconcileQueue("s");
        assertThat(sends()).isZero();
        assertThatThrownBy(() -> store.confirmByUser("s")).isInstanceOf(IllegalStateException.class);
        state(((com.fasterxml.jackson.databind.node.ObjectNode) snapshot("null")).put("queueReceiptStoreId", "other"));
        chat.reconcileQueue("s");
        assertThat(sends()).isZero();
        state(snapshot("null"));
        chat.reconcileQueue("s");
        assertThat(sends()).isEqualTo(1);
        var runtime = store.runtime("s").orElseThrow();
        assertThat(runtime.turnId()).isEqualTo("rejected");
        assertThat(runtime.stopReason()).isNull();
        assertThat(runtime.checking()).isFalse();
        assertThat(store.delivery("s").orElseThrow().attempts()).isEqualTo(2);
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q1", "q2");
    }

    @Test void lateResultSettlesOnlyItsOwnSubmissionWhileAnotherTurnIsActive() throws Exception {
        var message = new ClientMessage.Send("first", List.of(), null, null, "message-1");
        submissions.accept("s", message);
        submissions.dispatched("s", message.messageId(), "previous");
        store.begin("s", "current", "q1", "epoch");
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        chat.onSidecarEvent("s", mapper.readTree("""
                {"type":"result","turnId":"previous","stopReason":"end_turn","queueReleaseSafe":true}
                """));
        assertThat(submissions.list("s").getFirst().status()).isEqualTo("COMPLETED");
        assertThat(store.runtime("s").orElseThrow().turnId()).isEqualTo("current");
        assertThat(ReflectionTestUtils.getField(ctx, "status")).isEqualTo(SessionStatus.RUNNING);
        assertThat(sends()).isZero();
    }

    @Test void nativeDisconnectKeepsSubmissionAndQueueUnknownWithoutAutomaticDispatch() throws Exception {
        var message = new ClientMessage.Send("保留原消息", List.of(), null, null, "message-unknown");
        submissions.accept("s", message);
        submissions.dispatched("s", message.messageId(), "lost-turn");
        store.begin("s", "lost-turn", "q1", "epoch");
        ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        chat.onSidecarEvent("s", mapper.readTree("""
                {"type":"result","turnId":"lost-turn","stopReason":"outcome_unknown","queueReleaseSafe":false}
                """));
        assertThat(submissions.list("s").getFirst().status()).isEqualTo("UNKNOWN");
        assertThat(submissions.list("s").getFirst().text()).isEqualTo(message.text());
        assertThat(store.delivery("s").orElseThrow().status()).isEqualTo("UNKNOWN");
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        state(snapshot(completed("lost-turn", "outcome_unknown")));
        chat.reconcileQueue("s");
        assertThat(sends()).isZero();
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q1", "q2");
    }

    @Test void busyHttpSubmissionKeepsTheMessageInTheDurableQueueWithItsOriginalId() {
        store.begin("s", "current", null, "epoch");
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        var message = new ClientMessage.Send("next", List.of(), null, null, "message-next");
        submissions.accept("s", message);
        ReflectionTestUtils.invokeMethod(chat, "sendUserMessage", ctx, null, message, null);
        assertThat(submissions.list("s").getFirst().status()).isEqualTo("QUEUED");
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q1", "q2", "message-next");
        assertThat(store.runtime("s").orElseThrow().turnId()).isEqualTo("current");
        assertThat(sends()).isZero();
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {true, false})
    void transientStateTimeoutRetriesTheReadBeforeDispatchingExactlyOnce(boolean webSocket) {
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        var runtimeStates = dep(SessionRuntimeStateService.class);
        var unavailable = mock(com.exceptioncoder.toolbox.claudechat.api.dto.SessionRuntimeStateView.class);
        when(unavailable.consistency()).thenReturn("SIDECAR_UNREACHABLE");
        var ready = mock(com.exceptioncoder.toolbox.claudechat.api.dto.SessionRuntimeStateView.class);
        when(ready.canSend()).thenReturn(true);
        when(runtimeStates.inspect("s")).thenReturn(Optional.of(unavailable));
        when(runtimeStates.inspect("s", SessionRuntimeStateService.SEND_RECHECK_TIMEOUT_MS)).thenAnswer(call -> {
            assertThat(Thread.holdsLock(ctx)).isFalse();
            return Optional.of(ready);
        });
        var message = new ClientMessage.Send("next", List.of(), null, null, "message-retry");
        submissions.accept("s", message);
        var ws = webSocket ? mock(org.springframework.web.socket.WebSocketSession.class) : null;
        ReflectionTestUtils.invokeMethod(chat, "sendUserMessage", ctx, ws, message, null);
        verify(runtimeStates).inspect("s");
        verify(runtimeStates).inspect("s", SessionRuntimeStateService.SEND_RECHECK_TIMEOUT_MS);
        assertThat(sends()).isEqualTo(1);
        assertThat(submissions.list("s").getFirst().status()).isEqualTo("DISPATCHED");
    }

    @Test void continuedStateTimeoutPreservesTheSubmissionWithoutDispatching() {
        when(dep(ClaudeChatProperties.class).getEventBufferSize()).thenReturn(128);
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        var runtimeStates = dep(SessionRuntimeStateService.class);
        var unavailable = mock(com.exceptioncoder.toolbox.claudechat.api.dto.SessionRuntimeStateView.class);
        when(unavailable.consistency()).thenReturn("SIDECAR_UNREACHABLE");
        when(runtimeStates.inspect("s")).thenReturn(Optional.of(unavailable));
        when(runtimeStates.inspect("s", SessionRuntimeStateService.SEND_RECHECK_TIMEOUT_MS)).thenReturn(Optional.of(unavailable));
        // A competing dashboard observation must not turn this failed recheck into permission to send.
        when(runtimeStates.canReleaseQueue("s")).thenReturn(
                new SessionRuntimeStateService.SendDecision(true, "CONSISTENT", "idle"));
        var message = new ClientMessage.Send("retained", List.of(), null, null, "message-retain");
        submissions.accept("s", message);
        ReflectionTestUtils.invokeMethod(chat, "sendUserMessage", ctx, null, message, null);
        verify(runtimeStates).inspect("s");
        verify(runtimeStates).inspect("s", SessionRuntimeStateService.SEND_RECHECK_TIMEOUT_MS);
        assertThat(sends()).isZero();
        var record = submissions.list("s").getFirst();
        assertThat(record.status()).isEqualTo("FAILED");
        assertThat(record.text()).isEqualTo("retained");
        ServerMessage.Error rejected = (ServerMessage.Error) ((SessionCtx) ctx).buffer.getLast();
        assertThat(rejected.sourceMessageId()).isEqualTo(message.messageId());
        assertThat(rejected.terminal()).isFalse();
    }

    @Test void freshBusyReadNeverDispatchesEvenWhenAnotherPollCachedIdle() {
        SessionCtx ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        var runtimeStates = dep(SessionRuntimeStateService.class);
        var stale = mock(com.exceptioncoder.toolbox.claudechat.api.dto.SessionRuntimeStateView.class);
        when(stale.consistency()).thenReturn("STALE");
        var busy = mock(com.exceptioncoder.toolbox.claudechat.api.dto.SessionRuntimeStateView.class);
        when(busy.consistency()).thenReturn("BACKEND_STATE_LOST");
        when(runtimeStates.inspect("s")).thenReturn(Optional.of(stale));
        when(runtimeStates.inspect("s", SessionRuntimeStateService.SEND_RECHECK_TIMEOUT_MS)).thenReturn(Optional.of(busy));
        var message = new ClientMessage.Send("retained", List.of(), null, null, "busy-id");
        ReflectionTestUtils.invokeMethod(chat, "sendUserMessage", ctx, mock(org.springframework.web.socket.WebSocketSession.class), message, null);
        assertThat(sends()).isZero();
    }

    @Test void queueInspectionWaitsUntilDispatchReleasesItsSessionLock() throws Exception {
        priorSuccess();
        state(snapshot("null"));
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        Thread inspection = Thread.ofPlatform().unstarted(() -> chat.reconcileQueue("s"));
        synchronized (ctx) {
            inspection.start();
            long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(5);
            while (inspection.isAlive() && inspection.getState() != Thread.State.BLOCKED
                    && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            assertThat(inspection.getState()).isEqualTo(Thread.State.BLOCKED);
            verify(dep(SidecarClient.class), never()).querySessionState(anyString(), nullable(String.class), anyLong());
        }
        inspection.join(5000);
        assertThat(inspection.isAlive()).isFalse();
        verify(dep(SidecarClient.class)).querySessionState(eq("s"), eq("previous"), anyLong());
    }

    @Test void explicitStopRestoresNativeOwnershipAfterRejectedDispatch() throws Exception {
        store.begin("s", "rejected", "q1", "epoch");
        store.settle("s", "rejected", "admission_rejected", false);
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        ReflectionTestUtils.invokeMethod(chat, "restoreActiveTurnForInterrupt", ctx,
                mapper.readTree("{\"active\":true,\"activeTurnId\":\"native-old\"}"));
        assertThat(ReflectionTestUtils.getField(ctx, "status")).isEqualTo(SessionStatus.RUNNING);
        assertThat(store.delivery("s")).isPresent();
        ReflectionTestUtils.invokeMethod(chat, "onResult", ctx,
                mapper.readTree("{\"turnId\":\"native-old\",\"stopReason\":\"interrupted\"}"));
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("interrupted");
        assertThat(store.delivery("s")).isEmpty();
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(sends()).isZero();
    }

    @Test void lateIdleInterruptAckCannotCloseANewerTurn() throws Exception {
        store.begin("s", "new-turn", "q1", "epoch");
        Object ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        ReflectionTestUtils.invokeMethod(chat, "onInterruptAck", ctx,
                mapper.readTree("{\"turnId\":\"old-turn\",\"outcome\":\"alreadyStopped\",\"active\":false}"));
        assertThat(ReflectionTestUtils.getField(ctx, "status")).isEqualTo(SessionStatus.RUNNING);
        assertThat(store.runtime("s").orElseThrow().stopReason()).isNull();
    }

    @Test void missedResultIsReconciledThenNextMessageStartsOnlyOnce() throws Exception {
        store.begin("s", "t1", "q1", "epoch");
        state(snapshot(completed("t1", "end_turn")));
        chat.reconcileQueue("s"); chat.reconcileQueue("s");
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(store.delivery("s").orElseThrow().messageId()).isEqualTo("q2");
        assertThat(sends()).isEqualTo(1);
    }
    @Test void backendRestartRestoresDurableGateWithoutAnyViewer() throws Exception {
        priorSuccess(); state(snapshot("null"));
        chat.stopRecovery(); createChat();
        when(dep(SidecarClient.class).isConnected()).thenReturn(false, false, true);
        when(dep(SidecarClient.class).connectQueueTransport()).thenReturn(true);
        chat.reconcileQueues();
        verify(dep(SidecarClient.class)).connectQueueTransport();
        assertThat(sends()).isEqualTo(1);
    }









    @Test void failedTaskStaysOnTheSameReceiptUntilUserConfirms() throws Exception {
        store.begin("s", "t1", "q1", "epoch", "finish q1");
        store.settle("s", "t1", "error", false);
        state(snapshot("null"));
        for (int count = 0; count < 5; count++) chat.reconcileQueue("s");
        var waiting = store.runtime("s").orElseThrow();
        assertThat(waiting.turnId()).isEqualTo("t1");
        assertThat(waiting.taskText()).isEqualTo("finish q1");
        assertThat(waiting.checkAttempts()).isZero();
        assertThat(waiting.stopReason()).isEqualTo("outcome_unknown");
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q1", "q2");
        assertThat(sends()).isZero();
        assertThatThrownBy(() -> chat.confirmQueueAndContinue("s", "outdated-head"))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("队首消息已变化");
        assertThat(store.runtime("s")).contains(waiting);
        assertThat(sends()).isZero();
        chat.confirmQueueAndContinue("s", "q1");
        chat.reconcileQueue("s");
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q2");
        assertThat(sends()).isEqualTo(1);
    }

    @Test void readyRestoresLegacyFailureWithoutInventingCauseAndSuppressesItWhileRunning() {
        store.begin("s", "legacy", null, null);
        store.settle("s", "legacy", "error", false);
        SessionCtx ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        ctx.status = SessionStatus.IDLE;
        ServerMessage.Ready ready = ReflectionTestUtils.invokeMethod(chat, "ready", ctx);
        assertThat(ready.lastTurnFailure().turnId()).isEqualTo("legacy");
        assertThat(ready.lastTurnFailure().failure().category()).isEqualTo("unknown");
        assertThat(ready.lastTurnFailure().failure().code()).isNull();
        ctx.status = SessionStatus.RUNNING;
        ServerMessage.Ready running = ReflectionTestUtils.invokeMethod(chat, "ready", ctx);
        assertThat(running.lastTurnFailure()).isNull();
    }

    @Test void originalTaskWaitingForUserRemainsHeldAfterServiceRecovery() throws Exception {
        var message = new ClientMessage.Send("请选择方案后执行", List.of(), null, null, "decision");
        submissions.accept("s", message);
        submissions.dispatched("s", message.messageId(), "original");
        store.begin("s", "original", "q1", "epoch", message.text());
        ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        chat.onSidecarEvent("s", mapper.readTree("""
                {"type":"result","turnId":"original","stopReason":"task_confirmation_required","queueReleaseSafe":false}
                """));
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("task_confirmation_required");
        assertThat(submissions.list("s").getFirst().status()).isEqualTo("UNKNOWN");
        assertThat(submissions.list("s").getFirst().text()).isEqualTo(message.text());
        chat.stopRecovery(); createChat();
        state(snapshot("null")); chat.reconcileQueue("s");
        assertThat(store.delivery("s").orElseThrow().note()).contains("确认");
        assertThat(sends()).isZero();
    }

    @Test void antigravityPromptsForValidatedPathsOnlyInStandardChat() {
        var msg = new ClientMessage.Send("分析", List.of(new ClientMessage.Send.Attachment(
                "att", "test.png", "untrusted-path", "image/png")), null, null, "submission");
        when(dep(AttachmentStorageService.class).validatedAttachmentPaths(eq("s"), anyList()))
                .thenReturn(List.of("verified-path"));
        assertThat(chat.attachmentPrompt("s", "antigravity", "standard", msg, true))
                .contains("read_file", "verified-path").doesNotContain("untrusted-path", "已直接提供");
        assertThat(chat.attachmentPrompt("s", "antigravity", "review-only", msg, true))
                .contains("不要调用文件工具").doesNotContain("read_file", "verified-path", "untrusted-path");
        assertThat(chat.attachmentPrompt("s", "zcode", "standard", msg, true))
                .contains("Read", "verified-path").doesNotContain("untrusted-path", "已直接提供");
        assertThat(chat.attachmentPrompt("s", "zcode", "review-only", msg, true)).doesNotContain("verified-path", "Read");
        assertThat(chat.attachmentPrompt("s", "codex", "standard", msg, true)).contains("图片内容已直接提供");
    }

    @Test void antigravityEmptyResponseSurvivesGenericTerminalError() throws Exception {
        when(dep(ClaudeChatProperties.class).getEventBufferSize()).thenReturn(128);
        store.begin("s", "empty", "q1", "epoch", "task");
        SessionCtx ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        chat.onSidecarEvent("s", mapper.readTree("""
                {"type":"error","turnId":"empty","code":"ANTIGRAVITY_EMPTY_RESPONSE","message":"empty"}
                """));
        chat.onSidecarEvent("s", mapper.readTree("""
                {"type":"result","turnId":"empty","stopReason":"error","failure":{"category":"unknown","code":"error"}}
                """));
        var result = ctx.buffer.stream().filter(ServerMessage.Result.class::isInstance)
                .map(ServerMessage.Result.class::cast).findFirst().orElseThrow();
        assertThat(result.failure().category()).isEqualTo("empty_response");
        assertThat(result.failure().code()).isEqualTo("ANTIGRAVITY_EMPTY_RESPONSE");
    }

    @Test void classifiedFailureReachesBrowserWithoutReleasingQueueOrNotifyingSuccess() throws Exception {
        when(dep(ClaudeChatProperties.class).getEventBufferSize()).thenReturn(128);
        new ResourceDatabasePopulator(new ClassPathResource("db/claude-chat-last-outcome-schema.sql")).execute(source);
        var outcomes = new com.exceptioncoder.toolbox.claudechat.repository.LastTurnOutcomeRepository(jdbc);
        outcomes.begin("s", "failed-turn");
        ReflectionTestUtils.setField(chat, "lastOutcomes", outcomes);
        store.begin("s", "failed-turn", "q1", "epoch", "task");
        SessionCtx ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        chat.onSidecarEvent("s", mapper.readTree("""
                {"type":"result","turnId":"failed-turn","stopReason":"failed","queueReleaseSafe":true,
                 "failure":{"category":"quota","code":"usageLimitExceeded"}}
                """));
        var result = ctx.buffer.stream().filter(ServerMessage.Result.class::isInstance)
                .map(ServerMessage.Result.class::cast).findFirst().orElseThrow();
        assertThat(result.failure().category()).isEqualTo("quota");
        assertThat(result.failure().code()).isEqualTo("usageLimitExceeded");
        ServerMessage.Ready restored = ReflectionTestUtils.invokeMethod(chat, "ready", ctx);
        assertThat(restored.lastTurnFailure().failure()).isEqualTo(result.failure());
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        assertThat(queue.findBySessionId("s")).hasSize(2);
        assertThat(sends()).isZero();
        verify(dep(NotificationService.class)).notifyDone(eq("Codex 本轮未完成"), anyString());
    }

    @Test void unresolvedManualTaskHoldsLaterMessagesWithoutAQueueDeliveryRow() throws Exception {
        when(dep(ClaudeChatProperties.class).getEventBufferSize()).thenReturn(128);
        store.begin("s", "manual", null, "epoch", "manual task");
        store.settle("s", "manual", "error", false);
        state(snapshot("null")); chat.reconcileQueue("s");
        SessionCtx ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        assertThat(ctx.buffer).noneMatch(ServerMessage.QueueCheck.class::isInstance);
        assertThat(store.runtime("s").orElseThrow().taskText()).isEqualTo("manual task");
        assertThat(dep(QueuedChatMessageService.class).list("s").getFirst().deliveryState()).isEqualTo("BLOCKED");
        assertThat(store.delivery("s")).isEmpty();
        assertThat(sends()).isZero();
    }

    @Test void unresolvedTaskDoesNotAnnounceAnInquiryOrReleaseQueue() throws Exception {
        when(dep(ClaudeChatProperties.class).getEventBufferSize()).thenReturn(128);
        store.begin("s", "original", "q1", "epoch", "original task");
        store.settle("s", "original", "error", false);
        state(snapshot("null")); chat.reconcileQueue("s");
        SessionCtx ctx = ReflectionTestUtils.invokeMethod(chat, "restoreQueueContext", "s");
        assertThat(ctx.status).isEqualTo(SessionStatus.IDLE);
        assertThat(ctx.buffer).noneMatch(ServerMessage.QueueCheck.class::isInstance);
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        assertThat(store.delivery("s").orElseThrow().status()).isEqualTo("UNKNOWN");
        assertThat(queue.findBySessionId("s")).hasSize(2);
        assertThat(sends()).isZero();
    }
    @Test void restoredLegacyCompletionInquiryCannotReleaseTheQueue() throws Exception {
        store.begin("s", "t1", "q1", "epoch", "finish q1");
        store.settle("s", "t1", "error", false);
        assertThat(store.beginCheck("s", store.runtime("s").orElseThrow(), "legacy", "epoch")).isTrue();
        var value = snapshot(completed("legacy", "end_turn"));
        ((com.fasterxml.jackson.databind.node.ObjectNode) value.path("receipt")).put("queueCheckOutcome", "COMPLETED");
        state(value); chat.reconcileQueue("s");
        assertThat(sends()).isZero();
        assertThat(store.runtime("s").orElseThrow().stopReason()).isEqualTo("outcome_unknown");
        assertThat(queue.findBySessionId("s")).extracting(QueuedChatMessage::id).containsExactly("q1", "q2");
    }

    @Test void supervisorRetiresOnlyFailedControlAndDispatchesItsCheckThroughTheIdleGate() throws Exception {
        queue.delete("s", "q1"); queue.delete("s", "q2");
        enqueue("autopilot:old", 1);
        store.begin("s", "failed-control", "autopilot:old", "epoch", "continue task");
        store.settle("s", "failed-control", "error", false);
        var messages = dep(QueuedChatMessageService.class);
        messages.retireFailedInternal("s");
        assertThat(store.delivery("s")).isEmpty();
        assertThat(store.runtime("s").orElseThrow().ready()).isFalse();
        messages.saveInternal("s", "autopilot:check-1", "check completion", "完成核对 1/3", "trusted check", 2L);
        when(dep(SessionRuntimeStateService.class).canStartTurn("s"))
                .thenReturn(new SessionRuntimeStateService.SendDecision(false, "SIDECAR_UNREACHABLE", "unknown"));
        state(snapshot("null")); chat.reconcileQueue("s");
        assertThat(sends()).isZero();
        when(dep(SessionRuntimeStateService.class).canStartTurn("s"))
                .thenReturn(new SessionRuntimeStateService.SendDecision(true, "CONSISTENT", "idle"));
        chat.reconcileQueue("s"); chat.reconcileQueue("s");
        assertThat(sends()).isEqualTo(1);
        assertThat(store.delivery("s").orElseThrow().messageId()).isEqualTo("autopilot:check-1");
        assertThat(store.runtime("s").orElseThrow().checking()).isFalse();
        // 未知派发和普通用户失败项都不能被监督清理。
        messages.retireFailedInternal("s");
        assertThat(store.delivery("s")).isPresent();
        store.settle("s", store.delivery("s").orElseThrow().turnId(), "end_turn", true);
        enqueue("user-next", 3); store.begin("s", "user-turn", "user-next", "epoch");
        store.settle("s", "user-turn", "error", false); messages.retireFailedInternal("s");
        assertThat(store.delivery("s").orElseThrow().messageId()).isEqualTo("user-next");
    }

}
