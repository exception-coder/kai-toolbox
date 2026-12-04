package com.exceptioncoder.toolbox.foreconsult.backend;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import com.exceptioncoder.toolbox.common.auth.web.RequireAuthInterceptor;
import com.exceptioncoder.toolbox.common.project.ProjectAccess;
import com.exceptioncoder.toolbox.common.project.ProjectCatalog;
import com.exceptioncoder.toolbox.foreconsult.api.dto.BusinessConsultModelPolicyView;
import com.exceptioncoder.toolbox.foreconsult.service.BusinessConsultModelPolicyService;
import com.exceptioncoder.toolbox.foreconsult.service.orchestration.ConsultPlainWritingSkill;
import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class ConsultBackendIntegrationTest {
    @TempDir Path directory;
    private final ObjectMapper mapper = new ObjectMapper();
    private final AgentOneShotRunner runner = mock(AgentOneShotRunner.class);
    private final BusinessConsultModelPolicyService policy = mock(BusinessConsultModelPolicyService.class);
    private JdbcTemplate jdbc;
    private ConsultBackendStore store;
    private ConsultBackendAuth auth;
    private ConsultAnalysisService service;
    private ConsultAnalysisModel model;
    private ConsultAnalysisEvidence evidence;
    private ConsultAnalysisImages images;
    private ConsultBackendAuth.Credential credential;
    private ConsultBackendStore.Client principal;
    private MockMvc mvc;
    private ConsultAnalysisSourceScope sourceScope;
    private com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceAccess sourceSignatures;

    private static final String VALID_RESULT = """
        {"schemaVersion":"1.0","understanding":"用户报告标签打印没有反应",
         "category":"PRINTING","facts":[{"text":"调用方报告点击打印无反应","evidenceIds":["input"]}],
         "possibleCauses":[{"description":"可能为打印组件未就绪，需要核实","confidence":"POSSIBLE","evidenceIds":[]}],
         "recommendations":["先确认其他同事是否也无法打印"],"missingInformation":["是否出现报错提示？"],
         "unknowns":["尚未确认运行环境"],"humanHandoff":{"recommended":true,"reason":"需要核实现场环境"}}
        """;

    @BeforeEach void setup() throws Exception {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + directory.resolve("test.db")));
        String ddl = new String(getClass().getResourceAsStream("/db/consult-backend-schema.sql").readAllBytes(), StandardCharsets.UTF_8);
        for (String part : ddl.split(";")) if (!part.isBlank()) jdbc.execute(part);
        store = new ConsultBackendStore(jdbc);
        var root = Files.createDirectory(directory.resolve("project"));
        Files.writeString(root.resolve("Print.java"), "class Print {\n  void print() {}\n}\n");
        ProjectCatalog catalog = excluded -> List.of(new ProjectCatalog.Entry("erp", "system", "ERP", root.toString(), directory.toString(), true, false, "registry"));
        ProjectAccess access = path -> !path.getFileName().toString().equals("excluded.java");
        var routing = mock(com.exceptioncoder.toolbox.foreconsult.service.ConsultSourceRoutingService.class);
        when(routing.candidates()).thenReturn(List.of(new com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting.Project(
                "erp", "ERP", "ERP", root.toString())));
        auth = new ConsultBackendAuth(store, catalog, access, mapper, routing, true, true);
        sourceSignatures = new com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceAccess();
        sourceScope = new ConsultAnalysisSourceScope(auth, catalog, access, sourceSignatures);
        evidence = new ConsultAnalysisEvidence(catalog, access);
        images = new ConsultAnalysisImages(new ConsultImageStore(jdbc));
        when(runner.supportedEngines()).thenReturn(java.util.Set.of("codex"));
        when(runner.runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString())).thenReturn(VALID_RESULT);
        when(policy.get()).thenReturn(new BusinessConsultModelPolicyView("model", "Model", "private-account", 1L, 4, "OK", 1L));
        var beans = new StaticListableBeanFactory(Map.of("runner", runner));
        model = new ConsultAnalysisModel(beans.getBeanProvider(AgentOneShotRunner.class), policy, mapper, store, null, sourceScope);
        // Normal assertions are not latency checks; watchdog tests explicitly age started_at instead.
        service = new ConsultAnalysisService(store, auth, evidence, model, images, mapper, 30000);
        admin();
        credential = auth.create(new ConsultBackendAuth.GrantRequest("yoooni-agent", "tenant-a", List.of("erp"), System.currentTimeMillis() + 86400000));
        AuthContext.clear();
        principal = store.client(credential.clientId()).orElseThrow();
        mvc = MockMvcBuilders.standaloneSetup(new ConsultBackendController(auth, service, images), new ConsultBackendAdminController(auth, mapper, images, service))
                .setControllerAdvice(new ConsultBackendErrors()).addInterceptors(new RequireAuthInterceptor()).build();
    }

    @AfterEach void cleanup() { service.close(); AuthContext.clear(); }

    private void admin() { AuthContext.set(new AuthPrincipal(7, "operator", List.of("ADMIN"), List.of(), "jwt", Long.MAX_VALUE)); }
    private String input(String requestId) throws Exception {
        return mapper.writeValueAsString(Map.of("agentId", "it-support-partner", "tenantId", "tenant-a", "problemId", "IT-1",
                "conversationId", "conversation-1", "requestId", requestId, "title", "标签打印", "description", "点击打印没有反应",
                "systemIds", List.of("erp"), "replyMode", "CALLER"));
    }
    private String token() {
        return auth.token("Basic " + Base64.getEncoder().encodeToString((credential.clientId() + ":" + credential.clientSecret()).getBytes(StandardCharsets.UTF_8)), "client_credentials").access_token();
    }
    private void awaitTerminal(String id) throws Exception {
        long until = System.currentTimeMillis() + 60000;
        while (List.of("QUEUED", "RUNNING", "CANCEL_REQUESTED").contains(store.task(id).orElseThrow().status()) && System.currentTimeMillis() < until) Thread.sleep(10);
        assertThat(store.task(id).orElseThrow().status()).isNotIn("QUEUED", "RUNNING", "CANCEL_REQUESTED");
    }

    @Test void rateLimitReportsTheSharedOperationCountsAndDistinguishesTokenRequests() throws Exception {
        String bearer = "Bearer " + token();
        var logger = (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory.getLogger(ConsultBackendAuth.class);
        var captured = new ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>();
        captured.start();
        logger.addAppender(captured);
        try {
            for (int i = 0; i < 119; i++) {
                auth.authenticate(bearer, ConsultBackendAuth.Operation.TASK_STATUS);
            }
            mvc.perform(get("/api/fore-consult/v1/analysis-tasks").param("requestId", "missing")
                    .header("Authorization", bearer)).andExpect(status().isNotFound());
            mvc.perform(get("/api/fore-consult/v1/attachments/missing").header("Authorization", bearer))
                    .andExpect(status().isTooManyRequests()).andExpect(header().string("Retry-After", "5"))
                    .andExpect(jsonPath("$.details.reason").value("CLIENT_WINDOW"))
                    .andExpect(jsonPath("$.details.operation").value("ATTACHMENT_READ"))
                    .andExpect(jsonPath("$.details.count").value(121));

            for (int i = 0; i < 119; i++) {
                assertThatThrownBy(() -> auth.token(null, "client_credentials"))
                        .isInstanceOfSatisfying(ConsultBackendException.class, error -> assertThat(error.status()).isEqualTo(401));
            }
            mvc.perform(post("/api/fore-consult/v1/token").contentType("application/x-www-form-urlencoded")
                    .param("grant_type", "client_credentials")).andExpect(status().isTooManyRequests())
                    .andExpect(jsonPath("$.details.reason").value("TOKEN_WINDOW"))
                    .andExpect(jsonPath("$.details.count").value(121));

            var logs = captured.list.stream().map(ch.qos.logback.classic.spi.ILoggingEvent::getFormattedMessage).toList();
            assertThat(logs).anySatisfy(line -> assertThat(line).contains("consult_api_limit", "reason=CLIENT_WINDOW",
                    "TASK_STATUS=119", "TASK_FIND=1", "ATTACHMENT_READ=1"));
            assertThat(logs).anySatisfy(line -> assertThat(line).contains("consult_api_limit", "reason=TOKEN_WINDOW",
                    "clientRef=global", "count=121"));
            assertThat(logs).allSatisfy(line -> assertThat(line).doesNotContain(bearer, credential.clientId(), credential.clientSecret()));
        } finally {
            logger.detachAppender(captured);
            captured.stop();
        }
    }

    private String externalInput(String request, String user) throws Exception {
        var value = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input(request));
        value.put("externalUserId", user).put("replyMode", "FORGE_FLEX");
        return value.toString();
    }

    private String externalResult(String action) throws Exception {
        var value = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(VALID_RESULT);
        value.put("schemaVersion", "1.3").put("messageAction", action);
        value.putArray("missingInformation");
        value.putObject("humanHandoff").put("recommended", false).put("reason", "无需人工接手");
        value.putNull("businessResult");
        var replies = value.putArray("replyCandidates");
        if ("REPLY".equals(action)) replies.addObject().put("text", "请打开手机端扫码入口。").putArray("evidenceIds").add("input");
        return value.toString();
    }

    @Test void conversationIdAcceptsHanCodePointsAndPreservesStoredIdentity() throws Exception {
        var raw = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(externalInput("han-conversation-01", "user-a"));
        for (String id : List.of("itcs-feishu-曾红玲-a83f", "81f9cdd2-5342-42b7-abc1-a770c7474af2",
                "𠮷".repeat(100))) {
            raw.put("conversationId", id);
            assertThat(service.parse(raw.toString()).conversationId()).isEqualTo(id);
        }
        for (String id : List.of("", "曾 红玲", "曾红玲🙂", "曾红玲\n", "𠮷".repeat(101))) {
            raw.put("conversationId", id);
            assertThatThrownBy(() -> service.parse(raw.toString()))
                    .isInstanceOfSatisfying(ConsultBackendException.class, error ->
                            assertThat(error.code()).isEqualTo("INVALID_REQUEST"));
        }
        String id = "itcs-feishu-曾红玲-a83f";
        raw.put("conversationId", id);
        var task = service.submit(principal, raw.toString());
        assertThat(service.get(principal, task.taskId()).conversationId()).isEqualTo(id);
        assertThat(service.submit(principal, raw.toString()).taskId()).isEqualTo(task.taskId());
        raw.put("conversationId", "itcs-另一个");
        assertThatThrownBy(() -> service.submit(principal, raw.toString()))
                .isInstanceOfSatisfying(ConsultBackendException.class, error ->
                        assertThat(error.code()).isEqualTo("IDEMPOTENCY_CONFLICT"));
        for (String userId : List.of("itcs-feishu-曾红玲-0837", "𠮷".repeat(100))) {
            raw.put("externalUserId", userId);
            assertThat(service.parse(raw.toString()).externalUserId()).isEqualTo(userId);
        }
        for (String userId : List.of("曾 红玲", "曾红玲🙂", "𠮷".repeat(101))) {
            raw.put("externalUserId", userId);
            assertThatThrownBy(() -> service.parse(raw.toString())).hasMessageContaining("externalUserId");
        }
    }

    @Test void externalUserResumesNativeThreadAcrossServiceRecreationAndKeepsOwnersSeparate() throws Exception {
        var conversations = new java.util.ArrayList<AgentOneShotRunner.Conversation>();
        var instructions = new java.util.ArrayList<String>();
        when(runner.runConversation(any(), anyString(), any(), anyList(), any())).thenAnswer(call -> {
            var conversation = (AgentOneShotRunner.Conversation) call.getArgument(2);
            conversations.add(conversation);
            var request = (AgentOneShotRunner.ExecutionRequest) call.getArgument(0);
            instructions.add(request.systemPrompt());
            assertThat(request.systemPrompt()).containsOnlyOnce(ConsultPlainWritingSkill.instructions())
                    .containsOnlyOnce(ExternalConsultInstructions.TEXT)
                    .contains("messageAction", "不能按问号或关键词机械过滤", "REPLY 最多一条回复",
                            "UPDATE_ONLY/IGNORE 为空数组", "业务问题没有可靠回复才建议人工")
                    .doesNotContain("0–8 条", "恰好三项", "REPLY 最多给一条最合适的简短回复",
                            "没有可靠回复则返回空数组，humanHandoff.recommended=true");
            assertThat(request.toolPolicy()).isEqualTo(AgentOneShotRunner.TOOL_POLICY_CONSULT_READONLY);
            assertThat(sourceScope.resolve(request.consultSource().runtimeId(), "erp", "Print.java").focusedProject()).isEqualTo("erp");
            assertThat(request.userPrompt()).doesNotContain("不能按问号或关键词机械过滤", "平台表达Skill");
            ((java.util.function.Consumer<String>) call.getArgument(4)).accept(
                    conversation.threadId() == null ? "native-" + conversation.id() : conversation.threadId());
            return externalResult("REPLY");
        });
        var minimal = mapper.writeValueAsString(Map.of("tenantId", "tenant-a", "externalUserId", "itcs-feishu-曾红玲-0837",
                "requestId", "external-001", "description", "手机端怎么操作？"));
        var parsed = service.parse(minimal);
        assertThat(parsed.agentId()).isEqualTo(ConsultAnalysisInput.AGENT_ID);
        assertThat(parsed.problemId()).isNull();
        assertThat(parsed.conversationId()).isNull();
        assertThat(parsed.title()).isNull();
        assertThat(evidence.collect(parsed)).anySatisfy(packet -> {
            assertThat(packet.source()).isEqualTo("external-001");
            assertThat(packet.text()).isEqualTo("手机端怎么操作？");
        });
        for (var invalid : List.of(minimal.replace("\"externalUserId\":\"itcs-feishu-曾红玲-0837\"", "\"externalUserId\":null"),
                minimal.replace("itcs-feishu-曾红玲-0837", ""), minimal.replace("{", "{\"agentId\":\"other\","),
                minimal.replace("{", "{\"problemId\":\"\","), minimal.replace("{", "{\"title\":\"\","))) {
            assertThatThrownBy(() -> service.parse(invalid)).isInstanceOf(ConsultBackendException.class);
        }
        var first = service.submit(principal, minimal);
        assertThat(service.submit(principal, minimal).taskId()).isEqualTo(first.taskId());
        service.recover(); service.tick(); awaitTerminal(first.taskId());
        assertThat(service.get(principal, first.taskId()).status()).isEqualTo("SUCCEEDED");
        assertThat(service.get(principal, first.taskId()).problemId()).isNull();
        assertThat(service.get(principal, first.taskId()).conversationId()).isNull();
        assertThat(service.get(principal, first.taskId()).result().path("session").path("title").asText()).isEqualTo("itcs-feishu-曾红玲-0837-实施答疑");
        service.close();
        service = new ConsultAnalysisService(store, auth, evidence, model, images, mapper, 30000);
        service.recover();
        var second = service.submit(principal, externalInput("external-002", "itcs-feishu-曾红玲-0837"));
        service.tick(); awaitTerminal(second.taskId());
        assertThat(conversations.get(1).id()).isEqualTo(conversations.getFirst().id());
        assertThat(conversations.get(1).threadId()).isEqualTo("native-" + conversations.getFirst().id());
        var other = service.submit(principal, externalInput("external-003", "itcs-feishu-曾红玲-4921"));
        service.tick(); awaitTerminal(other.taskId());
        assertThat(conversations.get(2).id()).isNotEqualTo(conversations.getFirst().id());
        assertThat(conversations.get(2).threadId()).isNull();
        assertThat(instructions).hasSize(3).allSatisfy(value -> assertThat(value).isEqualTo(instructions.getFirst()));
        var saved = service.analyzeOnce(principal, minimal);
        assertThat(saved.result().path("session").path("id").asText()).isEqualTo(conversations.getFirst().id());
        verify(runner, times(3)).runConversation(any(), anyString(), any(), anyList(), any());
        var anotherClient = new ConsultBackendStore.Client("another-client", "app", "tenant-a", "hash", "[]", 1, true, Long.MAX_VALUE);
        var anotherTenant = new ConsultBackendStore.Client("another-client", "app", "tenant-b", "hash", "[]", 1, true, Long.MAX_VALUE);
        var input = service.parse(externalInput("external-004", "itcs-feishu-曾红玲-0837"));
        var a = store.externalSession(anotherClient, input, "account", "model");
        var b = store.externalSession(anotherTenant, input, "account", "model");
        assertThat(a.id()).isNotEqualTo(b.id()).isNotEqualTo(conversations.getFirst().id());
        mvc.perform(post("/api/fore-consult/v1/external-sessions/{id}/start", "itcs-feishu-曾红玲-0837")
                .header("Authorization", "Bearer " + token())).andExpect(status().isNotFound());
    }

    @Test void externalRequestsKeepIdempotencyRejectOverlapAndDoNotReplayUnknownTurns() throws Exception {
        var raw = externalInput("external-101", "user-a");
        var first = service.submit(principal, raw);
        assertThat(service.submit(principal, raw).taskId()).isEqualTo(first.taskId());
        assertThatThrownBy(() -> service.submit(principal, externalInput("external-102", "user-a")))
                .isInstanceOfSatisfying(ConsultBackendException.class, e -> assertThat(e.code()).isEqualTo("EXTERNAL_SESSION_BUSY"));
        when(runner.runConversation(any(), anyString(), any(), anyList(), any())).thenAnswer(call -> {
            ((java.util.function.Consumer<String>) call.getArgument(4)).accept("native-unknown");
            throw new IllegalStateException("connection lost before terminal");
        });
        service.recover(); service.tick(); awaitTerminal(first.taskId());
        assertThat(service.get(principal, first.taskId()).status()).isEqualTo("FAILED");
        service.recover();
        assertThatThrownBy(() -> service.submit(principal, externalInput("external-103", "user-a")))
                .isInstanceOfSatisfying(ConsultBackendException.class, e -> {
                    assertThat(e.code()).isEqualTo("EXTERNAL_SESSION_UNCERTAIN");
                    assertThat(e.details()).containsEntry("blockingTaskId", first.taskId());
                });
        verify(runner, times(1)).runConversation(any(), anyString(), any(), anyList(), any());
        assertThatThrownBy(() -> service.releaseVerifiedSession(principal.id(), first.taskId(), "native-unknown",
                "NOT_STARTED", "evidence-01")).isInstanceOf(ConsultBackendException.class);
        admin();
        assertThatThrownBy(() -> service.releaseVerifiedSession(principal.id(), first.taskId(), "another-thread",
                "NOT_STARTED", "evidence-01")).hasMessageContaining("线程或占用任务已变化");
        service.releaseVerifiedSession(principal.id(), first.taskId(), "native-unknown", "NOT_STARTED", "evidence-01");
        AuthContext.clear();
        assertThat(store.findExternalSession(principal.id(), principal.tenantId(), "user-a").orElseThrow().activeTaskId()).isNull();
        assertThat(service.get(principal, first.taskId()).status()).isEqualTo("FAILED");
        org.mockito.Mockito.doAnswer(call -> {
            AgentOneShotRunner.Conversation resumed = call.getArgument(2);
            assertThat(resumed.threadId()).isEqualTo("native-unknown");
            ((java.util.function.Consumer<String>) call.getArgument(4)).accept(resumed.threadId());
            return externalResult("REPLY");
        }).when(runner).runConversation(any(), anyString(), any(), anyList(), any());
        var resumed = service.submit(principal, externalInput("external-103", "user-a"));
        service.tick(); awaitTerminal(resumed.taskId());
        assertThat(service.get(principal, resumed.taskId()).status()).isEqualTo("SUCCEEDED");
        assertThat(store.findExternalSession(principal.id(), principal.tenantId(), "user-a").orElseThrow().activeTaskId()).isNull();
        org.mockito.Mockito.doAnswer(call -> {
            ((java.util.function.Consumer<String>) call.getArgument(4)).accept("native-stopped");
            throw new AgentOneShotRunner.ConversationTurnStoppedException();
        }).when(runner).runConversation(any(), anyString(), any(), anyList(), any());
        var stopped = service.submit(principal, externalInput("external-104", "user-b"));
        service.tick(); awaitTerminal(stopped.taskId());
        var session = store.findExternalSession(principal.id(), principal.tenantId(), "user-b").orElseThrow();
        assertThat(session.activeTaskId()).isNull();
        assertThat(session.threadId()).isEqualTo("native-stopped");
        assertThat(service.submit(principal, externalInput("external-105", "user-b")).status()).isEqualTo("QUEUED");
    }

    @Test void externalPreparationFailureReleasesOnlyItsOwnOccupancy() throws Exception {
        when(runner.runConversation(any(), anyString(), any(), anyList(), any())).thenAnswer(call -> {
            ((java.util.function.Consumer<String>) call.getArgument(4)).accept("native-before-send");
            throw new AgentOneShotRunner.ConversationNotStartedException(true);
        });
        var first = service.submit(principal, externalInput("preparation-01", "user-a"));
        service.recover(); service.tick(); awaitTerminal(first.taskId());
        var failed = service.get(principal, first.taskId());
        assertThat(failed.status()).isEqualTo("FAILED");
        assertThat(failed.error()).containsEntry("code", "EXTERNAL_SESSION_WRITER_BUSY")
                .containsEntry("retryable", false).containsEntry("manualRetryAllowed", true);
        var session = store.findExternalSession(principal.id(), principal.tenantId(), "user-a").orElseThrow();
        assertThat(session.activeTaskId()).isNull();
        assertThat(session.threadId()).isEqualTo("native-before-send");
        assertThat(service.submit(principal, externalInput("preparation-02", "user-a")).status()).isEqualTo("QUEUED");
    }

    @Test void externalActionsSeparateChatterFromHandoffAndRejectContradictoryResponses() throws Exception {
        var packets = evidence.collect(service.parse(externalInput("external-201", "user-a")));
        assertThat(model.validate(externalResult("IGNORE"), packets, true, List.of(), true, true).path("replyCandidates")).isEmpty();
        assertThat(model.validate(externalResult("UPDATE_ONLY"), packets, true, List.of(), true, true).path("messageAction").asText()).isEqualTo("UPDATE_ONLY");
        assertThatThrownBy(() -> model.validate(externalResult("REPLY").replace("\"REPLY\"", "\"IGNORE\""), packets, true, List.of(), true, true))
                .isInstanceOf(ConsultBackendException.class);
        assertThatThrownBy(() -> model.validate(externalResult("IGNORE"), packets, true, List.of(), true, false))
                .isInstanceOf(ConsultBackendException.class);
        assertThatThrownBy(() -> service.parse(externalInput("external-202", "user-a").replace("FORGE_FLEX", "CALLER")))
                .isInstanceOf(ConsultBackendException.class);
    }

    @Test void credentialsAreHashedAndRotationRevokesTokensWithoutDeletingTasks() throws Exception {
        String token = token();
        assertThat(auth.authenticate("Bearer " + token).id()).isEqualTo(credential.clientId());
        assertThat(principal.secretHash()).doesNotContain(credential.clientSecret());
        assertThat(jdbc.queryForObject("SELECT token_hash FROM consult_service_token", String.class)).doesNotContain(token);
        var task = service.submit(principal, input("request-001"));
        admin(); var rotated = auth.rotate(credential.clientId()); AuthContext.clear();
        assertThat(rotated.clientSecret()).isNotEqualTo(credential.clientSecret());
        assertThatThrownBy(() -> auth.authenticate("Bearer " + token)).isInstanceOf(ConsultBackendException.class);
        credential = rotated;
        var next = auth.authenticate("Bearer " + token());
        assertThat(service.get(next, task.taskId()).taskId()).isEqualTo(task.taskId());
        admin(); auth.revoke(credential.clientId()); AuthContext.clear();
        assertThatThrownBy(this::token).isInstanceOf(ConsultBackendException.class);
    }

    @Test void managementRequiresAdministratorAndNeverSerializesSecretsOrDigests() throws Exception {
        mvc.perform(get("/api/fore-consult/backend-clients")).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/fore-consult/backend-clients").header("Authorization", "Bearer " + token())).andExpect(status().isUnauthorized());
        AuthContext.set(new AuthPrincipal(8, "employee", List.of("USER"), List.of(), "jwt", Long.MAX_VALUE));
        mvc.perform(get("/api/fore-consult/backend-clients")).andExpect(status().isForbidden());
        admin();
        var response = mvc.perform(get("/api/fore-consult/backend-clients"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.clients[0].clientId").value(credential.clientId()))
                .andExpect(jsonPath("$.clients[0].status").value("ACTIVE"))
                .andExpect(jsonPath("$.projects[0].id").value("erp"))
                .andReturn().getResponse().getContentAsString();
        assertThat(response).doesNotContain(credential.clientSecret(), principal.secretHash(), "secretHash", "clientSecret", "token_hash");
        auth.create(new ConsultBackendAuth.GrantRequest("one_app", "tenant-a", List.of(), System.currentTimeMillis() + 86400000));
        assertThat(auth.management("one_").clients()).extracting(ConsultBackendAuth.ClientView::appId).containsExactly("one_app");
        assertThatThrownBy(() -> auth.management("x".repeat(101))).isInstanceOf(ConsultBackendException.class);
    }

    @Test void disabledAnalysisAllowsAdministratorPreparationButStillRejectsApplicationTokens() {
        var prepared = new ConsultBackendAuth(store, excluded -> List.of(), path -> true, mapper, mock(com.exceptioncoder.toolbox.foreconsult.service.ConsultSourceRoutingService.class), false, true);
        admin();
        assertThat(prepared.management("").enabled()).isFalse();
        var next = prepared.create(new ConsultBackendAuth.GrantRequest("prepared-app", "tenant-a", List.of(), System.currentTimeMillis() + 86400000));
        prepared.revoke(next.clientId());
        long version = store.client(next.clientId()).orElseThrow().version();
        prepared.revoke(next.clientId());
        assertThat(store.client(next.clientId()).orElseThrow().version()).isEqualTo(version);
        assertThat(prepared.management("prepared-app").clients().getFirst().status()).isEqualTo("REVOKED");
        assertThatThrownBy(() -> prepared.token("Basic unused", "client_credentials"))
                .isInstanceOfSatisfying(ConsultBackendException.class, e -> assertThat(e.code()).isEqualTo("INTEGRATION_DISABLED"));
        AuthContext.clear();
        assertThatThrownBy(() -> prepared.management("")).isInstanceOf(ConsultBackendException.class);
    }

    @Test void repeatedAndConcurrentIssuanceReusesIntentWithoutRestrictingIndependentGrants() throws Exception {
        String intent = java.util.UUID.randomUUID().toString();
        try (var pool = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            var futures = java.util.stream.IntStream.range(0, 6).mapToObj(i -> pool.submit(() -> {
                admin();
                try {
                    auth.create(new ConsultBackendAuth.GrantRequest("new-app", "tenant-a", List.of(), System.currentTimeMillis() + 86400000), intent);
                    return "CREATED";
                } catch (ConsultBackendException e) { return e.code(); }
                finally { AuthContext.clear(); }
            })).toList();
            var results = new java.util.ArrayList<String>();
            for (var future : futures) results.add(future.get());
            assertThat(results).filteredOn("CREATED"::equals).hasSize(1);
            assertThat(results).filteredOn("CREDENTIAL_ALREADY_ISSUED"::equals).hasSize(5);
        }
        admin();
        jdbc.update("UPDATE consult_service_client SET expires_at = 1 WHERE app_id = 'new-app'");
        assertThat(auth.management("new-app").clients().getFirst().status()).isEqualTo("EXPIRED");
        String grantBody = mapper.writeValueAsString(new ConsultBackendAuth.GrantRequest("new-app", "tenant-a", List.of(), System.currentTimeMillis() + 86400000));
        mvc.perform(post("/api/fore-consult/backend-clients").header("Idempotency-Key", intent).contentType("application/json").content(grantBody))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("CREDENTIAL_ALREADY_ISSUED"));
        mvc.perform(post("/api/fore-consult/backend-clients").header("Idempotency-Key", "invalid").contentType("application/json").content(grantBody))
                .andExpect(status().isBadRequest());
        assertThatThrownBy(() -> auth.create(new ConsultBackendAuth.GrantRequest("new-app", "tenant-a", List.of(), System.currentTimeMillis() + 86400000), intent))
                .isInstanceOfSatisfying(ConsultBackendException.class, e -> assertThat(e.code()).isEqualTo("CREDENTIAL_ALREADY_ISSUED"));
        auth.create(new ConsultBackendAuth.GrantRequest("new-app", "tenant-a", List.of(), System.currentTimeMillis() + 86400000));
        assertThat(auth.management("new-app").clients()).hasSize(2);
    }

    @Test void rejectsAnonymousAdministrationUserTokensWrongTenantAndOtherApplicationTasks() throws Exception {
        assertThatThrownBy(() -> auth.create(new ConsultBackendAuth.GrantRequest("app", "tenant", List.of(), System.currentTimeMillis() + 100000))).isInstanceOf(ConsultBackendException.class);
        mvc.perform(post("/api/fore-consult/backend-clients").contentType("application/json").content("{}")).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/fore-consult/v1/analysis-tasks/id").header("Authorization", "Bearer employee-jwt")).andExpect(status().isUnauthorized());
        assertThatThrownBy(() -> service.submit(principal, input("request-002").replace("tenant-a", "tenant-b"))).hasMessageContaining("企业");
        var task = service.submit(principal, input("request-002"));
        admin(); var other = auth.create(new ConsultBackendAuth.GrantRequest("other-app", "tenant-a", List.of("erp"), System.currentTimeMillis() + 100000)); AuthContext.clear();
        var outsider = store.client(other.clientId()).orElseThrow();
        assertThatThrownBy(() -> service.get(outsider, task.taskId())).hasMessageContaining("任务不存在");
        assertThatThrownBy(() -> service.cancel(outsider, task.taskId())).hasMessageContaining("任务不存在");
        admin(); var tenant = auth.create(new ConsultBackendAuth.GrantRequest("yoooni-agent", "tenant-b", List.of("erp"), System.currentTimeMillis() + 100000)); AuthContext.clear();
        assertThatThrownBy(() -> service.get(store.client(tenant.clientId()).orElseThrow(), task.taskId())).hasMessageContaining("任务不存在");
    }

    @Test void durableIdempotencySurvivesServiceRecreationAndRejectsChangedContentAndUnknownFields() throws Exception {
        String body = input("request-003");
        var first = service.submit(principal, body);
        assertThat(service.submit(principal, body).taskId()).isEqualTo(first.taskId());
        assertThatThrownBy(() -> service.submit(principal, body.replace("标签打印", "改了问题"))).hasMessageContaining("requestId");
        assertThatThrownBy(() -> service.submit(principal, body.replace("\"agentId\"", "\"codexHome\":\"other\",\"agentId\""))).hasMessageContaining("未知字段");
        assertThatThrownBy(() -> service.submit(principal, body.replace("\"tenant-a\"", "123"))).isInstanceOf(ConsultBackendException.class);
        assertThatThrownBy(() -> service.submit(principal, body.replace("\"tenantId\":\"tenant-a\"", "\"tenantId\":\"tenant-a\",\"tenantId\":\"tenant-a\""))).isInstanceOf(ConsultBackendException.class);
        var restored = new ConsultAnalysisService(store, auth, evidence, model, images, mapper, 30000);
        assertThat(restored.findRequest(principal, "request-003").taskId()).isEqualTo(first.taskId());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_analysis_task", Integer.class)).isEqualTo(1);
    }

    @Test void concurrentSameRequestCreatesOneTask() throws Exception {
        String body = input("request-004");
        try (var pool = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            var futures = java.util.stream.IntStream.range(0, 8).mapToObj(i -> pool.submit(() -> service.submit(principal, body).taskId())).toList();
            var ids = new java.util.HashSet<String>(); for (var f : futures) ids.add(f.get());
            assertThat(ids).hasSize(1);
        }
    }

    @Test void completedAnalysisUsesCurrentDefaultPolicyAndScopedConsultationTools() throws Exception {
        var task = service.submit(principal, input("request-005"));
        service.recover(); service.tick(); awaitTerminal(task.taskId());
        var result = service.get(principal, task.taskId());
        assertThat(result.status()).isEqualTo("NEEDS_INFORMATION");
        assertThat(result.policyVersion()).isEqualTo(4);
        assertThat(result.result().path("evidence").get(0).path("id").asText()).isEqualTo("input");
        assertThat(result.result().path("unknowns").toString()).contains("尚未确认运行环境");
        assertThat(result.result().path("evidenceLimitations").asText()).contains("不代表已核验");
        var capture = org.mockito.ArgumentCaptor.forClass(AgentOneShotRunner.ExecutionRequest.class);
        verify(runner).runManaged(capture.capture(), eq(task.taskId()));
        assertThat(capture.getValue().cwd()).isNull();
        assertThat(capture.getValue().toolPolicy()).isEqualTo(AgentOneShotRunner.TOOL_POLICY_CONSULT_READONLY);
        assertThat(capture.getValue().codexHome()).isEqualTo("private-account");
        assertThat(capture.getValue().systemPrompt()).doesNotContain("点击打印没有反应");
    }

    @Test void allCredentialsUseCurrentConsultationScopeAndContinueExistingUserThread() throws Exception {
        admin();
        long expires = System.currentTimeMillis() + 86400000;
        var enrolled = auth.create(new ConsultBackendAuth.GrantRequest("it-consult-service", "tenant-a", List.of(), expires));
        var other = auth.create(new ConsultBackendAuth.GrantRequest("other-client", "tenant-a", List.of("former-project"), expires));
        AuthContext.clear();
        var itcs = store.client(enrolled.clientId()).orElseThrow();
        assertThat(store.client(other.clientId()).orElseThrow().projects()).isEqualTo("[]");
        assertThat(auth.effectiveProjectIds()).containsExactly("erp");
        var request = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(externalInput("itcs-scope-01", "employee"));
        request.remove("systemIds");
        var previous = store.externalSession(itcs, service.parse(request.toString()), "private-account", "model");
        store.acquireExternalSession(previous, "legacy");
        store.bindExternalThread(previous.id(), "legacy", "existing-native-thread");
        store.releaseExternalSession(previous.id(), "legacy");
        var result = externalResult("REPLY");
        var resources = mock(com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceService.class);
        var resourceController = new com.exceptioncoder.toolbox.foreconsult.api.ConsultResourceController(resources, sourceSignatures);
        org.springframework.test.util.ReflectionTestUtils.setField(resourceController, "analysisSource", sourceScope);
        when(resources.queryExternal(any(com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting.class),
                eq("erp-binding"), eq("select 1"))).thenReturn(
                        new com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceService.DatabaseQuery("UAT", "bound-query"));
        when(runner.runConversation(any(), anyString(), any(), anyList(), any())).thenAnswer(call -> {
            var execution = call.<AgentOneShotRunner.ExecutionRequest>getArgument(0);
            var source = execution.consultSource();
            assertThat(source).isNotNull();
            assertThat(call.<AgentOneShotRunner.Conversation>getArgument(2).threadId()).isEqualTo("existing-native-thread");
            assertThat(sourceScope.resolve(source.runtimeId(), null, null).projects()).extracting("id").containsExactly("erp");
            assertThat(resourceController.query(source.runtimeId(),
                    new com.exceptioncoder.toolbox.foreconsult.api.ConsultResourceController.Query("erp-binding", "select 1"),
                    source.token())).isInstanceOfSatisfying(Map.class, receipt -> assertThat(receipt.get("result")).isEqualTo("bound-query"));
            return result;
        });
        var task = service.submit(itcs, request.toString());
        service.recover(); service.tick(); awaitTerminal(task.taskId());
        assertThat(service.get(itcs, task.taskId()).status()).isEqualTo("SUCCEEDED");
        assertThat(store.findExternalSession(itcs.id(), "tenant-a", "employee").orElseThrow().id()).isEqualTo(previous.id());
        request.put("requestId", "itcs-scope-02").put("tenantId", "another-tenant");
        assertThatThrownBy(() -> service.submit(itcs, request.toString())).hasMessageContaining("企业不在");
    }

    @Test void ordinaryPublicationKeepsErpBusinessAnswerAndItcsKeepsItsContract() throws Exception {
        admin();
        var enrolled = auth.create(new ConsultBackendAuth.GrantRequest(
                "it-consult-service", "tenant-a", List.of(), System.currentTimeMillis() + 86400000));
        AuthContext.clear();
        var itcs = store.client(enrolled.clientId()).orElseThrow();
        String question = "以前我们可以在系统将客户设置父子级关系，子集客户可以共享父级客户的授信和账期，现在怎么设置不了呢？";
        String answer = "在 ERP 客户列表选中子客户，点击「授信父级修改」，选择父客户并保存。";
        String followUpAnswer = "销售审核先校验子客户自身账期，进入父级授信校验后再检查父客户账期。";
        String technical = "表名：customer_credit。源码路径：src/CreditService.java";
        var request = mapper.createObjectNode().put("tenantId", "tenant-a").put("externalUserId", "employee")
                .put("requestId", "erp-parent-01").put("description", question);
        var validatedReply = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(externalResult("REPLY"));
        var candidate = (com.fasterxml.jackson.databind.node.ObjectNode) validatedReply.at("/replyCandidates/0");
        candidate.put("text", answer + "\n\n" + technical);
        var prompts = new java.util.ArrayList<String>();
        when(runner.runConversation(any(), anyString(), any(), anyList(), any())).thenAnswer(call -> {
            var execution = call.<AgentOneShotRunner.ExecutionRequest>getArgument(0);
            var conversation = call.<AgentOneShotRunner.Conversation>getArgument(2);
            prompts.add(execution.systemPrompt());
            call.<java.util.function.Consumer<String>>getArgument(4).accept(
                    conversation.threadId() == null ? "native-" + conversation.id() : conversation.threadId());
            return validatedReply.toString();
        });
        var original = service.submit(principal, request.toString());
        service.recover(); service.tick(); awaitTerminal(original.taskId());
        var first = service.get(principal, original.taskId());
        assertThat(first.result().at("/replyCandidates/0/text").asText()).isEqualTo(answer);

        request.put("requestId", "erp-parent-02").put("description", "表结构和代码路径发我，销售审核怎么取账期？");
        candidate.put("text", followUpAnswer + "\n\n" + technical);
        var followUp = service.submit(principal, request.toString());
        service.tick(); awaitTerminal(followUp.taskId());
        var next = service.findRequest(principal, "erp-parent-02");
        assertThat(next.result().at("/replyCandidates/0/text").asText()).isEqualTo(followUpAnswer);
        assertThat(next.result().at("/session/id")).isEqualTo(first.result().at("/session/id"));

        request.put("requestId", "erp-parent-itcs").put("description", question);
        var itcsTask = service.submit(itcs, request.toString());
        service.tick(); awaitTerminal(itcsTask.taskId());
        var itcsResult = service.findRequest(itcs, "erp-parent-itcs").result();
        assertThat(itcsResult.at("/replyCandidates/0/text").asText()).isEqualTo(followUpAnswer + "\n\n" + technical);
        assertThat(itcsResult.path("messageAction").asText()).isEqualTo("REPLY");
        assertThat(itcsResult.at("/session/source").asText()).isEqualTo("CONSULT_SDK");
        assertThat(prompts).hasSize(3);
        assertThat(prompts.get(0)).contains("【普通咨询发布边界】");
        assertThat(prompts.get(1)).contains("【普通咨询发布边界】");
        assertThat(prompts.get(2)).doesNotContain("【普通咨询发布边界】");
    }

    @Test void textOnlyAnalysisCanReadGrantedProjectsWithoutInputReferencesAndRevokesScopeAtExit() throws Exception {
        var issued = new java.util.concurrent.atomic.AtomicReference<AgentOneShotRunner.ConsultSource>();
        when(runner.runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString())).thenAnswer(call -> {
            AgentOneShotRunner.ExecutionRequest request = call.getArgument(0);
            var source = request.consultSource();
            issued.set(source);
            sourceSignatures.require(source.runtimeId(), source.token());
            assertThatThrownBy(() -> sourceSignatures.require(source.runtimeId(), "forged")).hasMessageContaining("签名无效");
            assertThat(sourceScope.resolve(source.runtimeId(), "erp", "Print.java").projects())
                    .extracting(com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting.Project::id).containsExactly("erp");
            assertThatThrownBy(() -> sourceScope.resolve(source.runtimeId(), "other", null)).hasMessageContaining("本轮授权");
            assertThatThrownBy(() -> sourceScope.resolve(source.runtimeId(), "erp", "../test.db")).hasMessageContaining("超出");
            assertThatThrownBy(() -> sourceScope.resolve(source.runtimeId(), "erp", "README.md"))
                    .isInstanceOfSatisfying(org.springframework.web.server.ResponseStatusException.class, error ->
                            assertThat(error.getStatusCode().value()).isEqualTo(404));
            assertThat(request.systemPrompt()).contains("自主用授权工具查清", "默认直接定向查源码");
            assertThat(request.systemPrompt()).contains("说明影响结果的关键条件和取值顺序");
            return VALID_RESULT;
        });
        var text = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input("text-source"));
        text.remove("systemIds");
        assertThat(service.analyzeOnce(principal, text.toString()).result().path("schemaVersion").asText()).isEqualTo("1.0");
        assertThatThrownBy(() -> sourceScope.resolve(issued.get().runtimeId(), null, null)).hasMessageContaining("已失效");
    }

    @Test void externalDatabaseEvidenceUsesOnlyAvailableUatBindingsAndExpiresWithTheTurn() throws Exception {
        var gateway = mock(com.exceptioncoder.toolbox.common.resource.ReadonlyResourceGateway.class);
        var resources = new com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceService(null, null, gateway);
        var controller = new com.exceptioncoder.toolbox.foreconsult.api.ConsultResourceController(resources, sourceSignatures);
        org.springframework.test.util.ReflectionTestUtils.setField(controller, "analysisSource", sourceScope);
        var database = new com.exceptioncoder.toolbox.common.resource.ReadonlyResourceGateway.Entry(
                "approved", "system", "ERP", "验收数据", "UAT", null, "AVAILABLE", null, "internal");
        var dev = new com.exceptioncoder.toolbox.common.resource.ReadonlyResourceGateway.Entry(
                "dev", "system", "ERP", "开发数据", "DEV", null, "AVAILABLE", null);
        var offline = new com.exceptioncoder.toolbox.common.resource.ReadonlyResourceGateway.Entry(
                "offline", "system", "ERP", "不可用验收库", "UAT", null, "UNAVAILABLE", null);
        when(gateway.discoverBound(anyString())).thenReturn(List.of(dev, offline, database));
        when(gateway.query(anyString(), eq(List.of("approved")), eq("approved"), eq("select 1")))
                .thenReturn(Map.of("rows", List.of(List.of(1))));
        var runtime = new java.util.concurrent.atomic.AtomicReference<AgentOneShotRunner.ConsultSource>();
        when(runner.runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString())).thenAnswer(call -> {
            var source = call.<AgentOneShotRunner.ExecutionRequest>getArgument(0).consultSource();
            runtime.set(source);
            assertThat(controller.discover(source.runtimeId(), source.token())).singleElement().satisfies(entry -> {
                assertThat(entry.bindingId()).isEqualTo("approved");
                assertThat(entry.environment()).isEqualTo("UAT");
                assertThat(entry.endpoint()).isNull();
            });
            for (String binding : List.of("private", "dev", "offline")) {
                assertThatThrownBy(() -> controller.query(source.runtimeId(),
                        new com.exceptioncoder.toolbox.foreconsult.api.ConsultResourceController.Query(binding, "select 1"),
                        source.token())).isInstanceOf(IllegalArgumentException.class);
            }
            var query = mapper.valueToTree(controller.query(source.runtimeId(),
                    new com.exceptioncoder.toolbox.foreconsult.api.ConsultResourceController.Query("approved", "select 1"),
                    source.token()));
            var answer = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(VALID_RESULT);
            ((com.fasterxml.jackson.databind.node.ArrayNode) answer.path("facts").get(0).path("evidenceIds"))
                    .add(query.path("evidenceId").asText());
            return answer.toString();
        });

        var result = service.analyzeOnce(principal, input("external-database-01")).result();
        assertThat(result.path("evidence").toString()).contains("SERVER_DATABASE_QUERY", "UAT").doesNotContain("rows", "internal");
        assertThatThrownBy(() -> controller.discover(runtime.get().runtimeId(), runtime.get().token())).hasMessageContaining("已失效");
        verify(gateway).query(anyString(), eq(List.of("approved")), eq("approved"), eq("select 1"));
    }

    @Test void cancellationKeepsPendingStateUntilWorkerExitsAndLateResultCannotWin() throws Exception {
        var entered = new CountDownLatch(1); var release = new CountDownLatch(1);
        when(runner.runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString())).thenAnswer(call -> {
            entered.countDown();
            while (release.getCount() != 0) { try { release.await(); } catch (InterruptedException ignored) { } }
            return VALID_RESULT;
        });
        var task = service.submit(principal, input("request-006"));
        service.recover(); service.tick(); assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
        assertThat(service.cancel(principal, task.taskId()).status()).isEqualTo("CANCEL_REQUESTED");
        release.countDown(); awaitTerminal(task.taskId());
        assertThat(service.get(principal, task.taskId()).status()).isEqualTo("CANCELLED");
        assertThat(service.get(principal, task.taskId()).result()).isNull();
    }

    @Test void timeoutAndRestartNeverConvertUnknownWorkToSuccessOrReplayIt() throws Exception {
        var task = service.submit(principal, input("request-007"));
        store.claim(task.taskId());
        store.cancel(task.taskId(), "ANALYSIS_TIMEOUT");
        store.finish(task.taskId(), "SUCCEEDED", VALID_RESULT, null);
        assertThat(service.get(principal, task.taskId()).status()).isEqualTo("TIMED_OUT");
        var interrupted = service.submit(principal, input("request-008")); store.claim(interrupted.taskId());
        service.recover(); service.tick();
        assertThat(service.get(principal, interrupted.taskId()).status()).isEqualTo("INTERRUPTED");
        assertThat(service.submit(principal, input("request-008")).taskId()).isEqualTo(interrupted.taskId());
        verifyNoInteractions(runner);
    }

    @Test void validatesEvidencePathsAndRejectsInventedReferencesAndExtraJson() throws Exception {
        var input = service.parse(input("request-009"));
        var packets = evidence.collect(input);
        assertThatThrownBy(() -> model.validate(VALID_RESULT.replace("\"input\"", "\"invented\""), packets)).isInstanceOf(ConsultBackendException.class);
        assertThatThrownBy(() -> model.validate(VALID_RESULT + " {}", packets)).isInstanceOf(Exception.class);
        var withRef = new ConsultAnalysisInput(input.agentId(), input.tenantId(), input.problemId(), input.conversationId(), input.requestId(), input.title(), input.description(), List.of(), null,
                List.of("erp"), null, List.of(), List.of(new ConsultAnalysisInput.EvidenceRef("erp", "Print.java", 1, 3)), List.of(), null, null, null, null).validated();
        assertThat(evidence.collect(withRef)).anyMatch(p -> p.kind().equals("SERVER_SOURCE") && p.text().contains("class Print"));
        var malicious = new ConsultAnalysisInput(withRef.agentId(), withRef.tenantId(), withRef.problemId(), withRef.conversationId(), withRef.requestId(), withRef.title(), withRef.description(), List.of(), null,
                List.of("erp"), null, List.of(), List.of(new ConsultAnalysisInput.EvidenceRef("erp", "../outside.java", 1, 1)), List.of(), null, null, null, null).validated();
        assertThatThrownBy(() -> evidence.collect(malicious)).isInstanceOf(ConsultBackendException.class);
    }

    @Test void httpContractReturnsAcceptedLocationAndOwnerOnlyLookupWithoutLeakingSecrets() throws Exception {
        String bearer = "Bearer " + token();
        var response = mvc.perform(post("/api/fore-consult/v1/analysis-tasks").header("Authorization", bearer)
                .contentType("application/json").content(input("request-010"))).andExpect(status().isAccepted())
                .andExpect(header().exists("Location")).andExpect(header().string("Cache-Control", "no-store")).andReturn();
        String id = mapper.readTree(response.getResponse().getContentAsString()).path("taskId").asText();
        mvc.perform(get("/api/fore-consult/v1/analysis-tasks/" + id).header("Authorization", bearer))
                .andExpect(status().isOk()).andExpect(jsonPath("status").value("QUEUED"));
        mvc.perform(get("/api/fore-consult/v1/analysis-tasks").param("requestId", "request-010").header("Authorization", bearer))
                .andExpect(status().isOk()).andExpect(jsonPath("taskId").value(id));
        assertThat(response.getResponse().getContentAsString()).doesNotContain(credential.clientSecret(), "private-account", "secret_hash");
    }

    @Test void expiredTicketsAndClientsFailAndAdminRenewalRetainsOriginalTaskOwnership() throws Exception {
        var task = service.submit(principal, input("request-011"));
        String token = token();
        jdbc.update("UPDATE consult_service_token SET expires_at = 1");
        assertThatThrownBy(() -> auth.authenticate("Bearer " + token)).isInstanceOf(ConsultBackendException.class);
        jdbc.update("UPDATE consult_service_client SET expires_at = 1");
        assertThatThrownBy(this::token).isInstanceOf(ConsultBackendException.class);
        admin(); credential = auth.rotate(credential.clientId(), System.currentTimeMillis() + 100000); AuthContext.clear();
        var renewed = auth.authenticate("Bearer " + token());
        assertThat(service.get(renewed, task.taskId()).taskId()).isEqualTo(task.taskId());
    }

    @Test void queueAdmissionAndPayloadAndScopeAreBoundedBeforeModelExecution() throws Exception {
        for (int i = 0; i < 8; i++) service.submit(principal, input("bounded-" + i));
        assertThatThrownBy(() -> service.submit(principal, input("bounded-9"))).hasMessageContaining("繁忙");
        assertThat(service.cancel(principal, store.request(principal.id(), "bounded-0").orElseThrow().id()).status()).isEqualTo("CANCELLED");
        assertThat(service.submit(principal, input("bounded-9")).status()).isEqualTo("QUEUED");
        assertThatThrownBy(() -> service.submit(principal, input("unknown-project").replace("\"erp\"", "\"srm\""))).hasMessageContaining("可见范围");
        mvc.perform(post("/api/fore-consult/v1/analysis-tasks").header("Authorization", "Bearer " + token())
                .contentType("application/json").content("x".repeat(196609))).andExpect(status().isPayloadTooLarge());
        verifyNoInteractions(runner);
    }

    @Test void watchdogTimesOutActualBlockingRunnerAndDoesNotAcceptItsLateText() throws Exception {
        var entered = new CountDownLatch(1);
        var stopped = new CountDownLatch(1);
        when(runner.runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString())).thenAnswer(call -> {
            entered.countDown(); stopped.await(); return VALID_RESULT;
        });
        when(runner.cancelManaged(anyString())).thenAnswer(call -> { stopped.countDown(); return true; });
        var task = service.submit(principal, input("timeout-actual"));
        service.recover(); service.tick(); assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
        jdbc.update("UPDATE consult_analysis_task SET started_at = 1 WHERE task_id = ?", task.taskId());
        service.tick(); awaitTerminal(task.taskId());
        assertThat(service.get(principal, task.taskId()).status()).isEqualTo("TIMED_OUT");
        assertThat(service.get(principal, task.taskId()).result()).isNull();
    }

    @Test void dedicatedRoutesKeepApplicationIdentitySeparateEvenWithGlobalJwtProtection() throws Exception {
        var properties = new com.exceptioncoder.toolbox.common.auth.config.AuthProperties();
        properties.setProtectedPatterns(List.of("/api/**"));
        properties.setWhitelist(List.of("/api/fore-consult/v1/token", "/api/fore-consult/v1/analysis-tasks", "/api/fore-consult/v1/analysis-tasks/**", "/api/fore-consult/v1/attachments", "/api/fore-consult/v1/attachments/**"));
        var jwt = mock(com.exceptioncoder.toolbox.common.auth.service.JwtService.class);
        var tokens = mock(com.exceptioncoder.toolbox.common.auth.service.TokenService.class);
        when(jwt.parse(anyString())).thenThrow(com.exceptioncoder.toolbox.common.auth.AuthException.tokenInvalid());
        var filter = new com.exceptioncoder.toolbox.common.auth.web.JwtAuthFilter(jwt, tokens, properties, mapper);
        var protectedMvc = MockMvcBuilders.standaloneSetup(new ConsultBackendController(auth, service, images), new ConsultBackendAdminController(auth, mapper, images, service))
                .setControllerAdvice(new ConsultBackendErrors()).addFilters(filter).addInterceptors(new RequireAuthInterceptor()).build();
        String bearer = "Bearer " + token();
        protectedMvc.perform(post("/api/fore-consult/v1/analysis-tasks").header("Authorization", bearer)
                .contentType("application/json").content(input("global-jwt-01"))).andExpect(status().isAccepted());
        protectedMvc.perform(post("/api/fore-consult/backend-clients").header("Authorization", bearer)
                .contentType("application/json").content("{}")).andExpect(status().isUnauthorized());
        protectedMvc.perform(post("/api/fore-consult/v1/analysis-tasks").header("Authorization", "Bearer employee-jwt")
                .contentType("application/json").content(input("global-jwt-02"))).andExpect(status().isUnauthorized());
        protectedMvc.perform(post("/api/fore-consult/v1/attachments").param("uploadId", "upload-jwt-01").header("Authorization", bearer)
                .contentType("image/png").content(png())).andExpect(status().isOk());
        protectedMvc.perform(get("/api/fore-consult/v1/attachments").param("uploadId", "upload-jwt-01").header("Authorization", "Bearer employee-jwt"))
                .andExpect(status().isUnauthorized());
    }

    private byte[] png() throws Exception {
        var bytes = new java.io.ByteArrayOutputStream();
        javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(3, 2, java.awt.image.BufferedImage.TYPE_INT_RGB), "png", bytes);
        return bytes.toByteArray();
    }

    private String extendedInput(String request, List<String> ids, String mode) throws Exception {
        var value = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input(request));
        value.set("attachmentIds", mapper.valueToTree(ids));
        value.put("replyMode", mode);
        return value.toString();
    }

    private com.fasterxml.jackson.databind.node.ObjectNode replies() throws Exception {
        var value = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(VALID_RESULT);
        value.put("schemaVersion", "1.1");
        var candidates = value.putArray("replyCandidates");
        for (String text : List.of("已看到您反馈的打印问题，请先确认其他同事是否也有相同情况。", "目前还不能确定原因，建议先查看页面是否有报错，再一起排查。", "为了继续判断，请补充打印时的报错提示或一张清晰截图。")) {
            candidates.addObject().put("text", text).putArray("evidenceIds").add("input");
        }
        return value;
    }

    @Test void originalImageUploadHasIndependentIdempotencyAndOwnerOnlyRecovery() throws Exception {
        byte[] bytes = png();
        var image = images.upload(principal, "upload-raw-01", "image/png", bytes);
        assertThat(images.upload(principal, "upload-raw-01", "image/png", bytes)).isEqualTo(image);
        try (var pool = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            var uploads = pool.invokeAll(java.util.stream.IntStream.range(0, 4)
                    .<java.util.concurrent.Callable<ConsultImageStore.Image>>mapToObj(i -> () -> images.upload(principal, "upload-raw-01", "image/png", bytes)).toList());
            for (var upload : uploads) assertThat(upload.get()).isEqualTo(image);
        }
        byte[] changed = java.util.Arrays.copyOf(bytes, bytes.length + 1);
        assertThatThrownBy(() -> images.upload(principal, "upload-raw-01", "image/png", changed)).hasMessageContaining("不同图片");
        assertThat(images.get(principal, "upload-raw-01", true).attachmentId()).isEqualTo(image.attachmentId());
        var restored = new ConsultAnalysisImages(new ConsultImageStore(jdbc));
        assertThat(restored.resolve(principal, List.of(image.attachmentId()), true).images().getFirst().base64Data())
                .isEqualTo(Base64.getEncoder().encodeToString(bytes));
        assertThatThrownBy(() -> images.upload(principal, "upload-raw-01", "image/jpeg", bytes)).hasMessageContaining("不同图片");
        admin();
        var sameTenant = auth.create(new ConsultBackendAuth.GrantRequest("other-app", "tenant-a", List.of(), System.currentTimeMillis() + 86400000));
        var otherTenant = auth.create(new ConsultBackendAuth.GrantRequest("yoooni-agent", "tenant-b", List.of(), System.currentTimeMillis() + 86400000));
        AuthContext.clear();
        for (var credential : List.of(sameTenant, otherTenant)) {
            var foreign = store.client(credential.clientId()).orElseThrow();
            assertThatThrownBy(() -> images.get(foreign, image.attachmentId(), false)).hasMessageContaining("不存在");
            var json = extendedInput("foreign-image-01", List.of(image.attachmentId()), "FORGE").replace("\"systemIds\":[\"erp\"]", "\"systemIds\":[]")
                    .replace("\"tenantId\":\"tenant-a\"", "\"tenantId\":\"" + foreign.tenantId() + "\"");
            assertThatThrownBy(() -> service.submit(foreign, json)).hasMessageContaining("不存在");
        }
        mvc.perform(get("/api/fore-consult/v1/attachments/" + image.attachmentId()).header("Authorization", "Bearer " + token()))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.sha256").value(image.sha256())).andExpect(jsonPath("$.image_bytes").doesNotExist());
        mvc.perform(post("/api/fore-consult/v1/attachments").param("uploadId", "upload-no-auth").contentType("image/png").content(bytes))
                .andExpect(status().isUnauthorized());
        mvc.perform(post("/api/fore-consult/v1/attachments").param("uploadId", "upload-http-type").header("Authorization", "Bearer " + token())
                .contentType("application/pdf").content(bytes)).andExpect(status().isUnsupportedMediaType())
                .andExpect(jsonPath("$.code").value("IMAGE_FORMAT_UNSUPPORTED"));
    }

    @Test void imageValidationLimitsExpiryCleanupAndQuotaAreExplicit() throws Exception {
        assertThatThrownBy(() -> images.upload(principal, "upload-invalid", "image/png", new byte[] {1, 2})).hasMessageContaining("损坏");
        assertThatThrownBy(() -> images.upload(principal, "upload-wrongtype", "image/jpeg", png())).hasMessageContaining("类型不符");
        assertThatThrownBy(() -> images.upload(principal, "upload-format", "image/svg+xml", png())).hasMessageContaining("仅支持");
        assertThatThrownBy(() -> images.upload(principal, "upload-oversize", "image/png", new byte[ConsultAnalysisImages.MAX_BYTES + 1])).hasMessageContaining("5MiB");
        byte[] hugeDimensions = png();
        java.nio.ByteBuffer.wrap(hugeDimensions).putInt(16, 10001);
        assertThatThrownBy(() -> images.upload(principal, "upload-dimensions", "image/png", hugeDimensions)).hasMessageContaining("2000 万");
        var animated = new java.io.ByteArrayOutputStream();
        byte[] original = png();
        animated.write(original, 0, 33);
        animated.write(new byte[] {0, 0, 0, 8, 'a', 'c', 'T', 'L', 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0});
        animated.write(original, 33, original.length - 33);
        assertThatThrownBy(() -> images.upload(principal, "upload-animated", "image/png", animated.toByteArray())).hasMessageContaining("动画");
        var image = images.upload(principal, "upload-expire", "image/png", png());
        jdbc.update("UPDATE consult_analysis_attachment SET byte_size = ?", 256 * 1024 * 1024);
        assertThatThrownBy(() -> images.upload(principal, "upload-quota", "image/png", png())).hasMessageContaining("额度");
        jdbc.update("UPDATE consult_analysis_attachment SET expires_at = 1 WHERE attachment_id = ?", image.attachmentId());
        assertThatThrownBy(() -> images.get(principal, image.attachmentId(), false)).hasMessageContaining("过期");
        assertThatThrownBy(() -> images.upload(principal, "upload-expire", "image/png", png())).hasMessageContaining("过期");
        assertThatThrownBy(() -> service.submit(principal, extendedInput("expired-admit", List.of(image.attachmentId()), "FORGE"))).hasMessageContaining("过期");
        images.clean();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_analysis_attachment WHERE image_bytes IS NULL", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_analysis_attachment", Integer.class)).isEqualTo(1);
        jdbc.update("UPDATE consult_analysis_attachment SET created_at = 1");
        images.clean();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_analysis_attachment", Integer.class)).isZero();
    }

    @Test void quotaReasonsAndConcurrentBoundaryAreIndependentOfMetadata() throws Exception {
        byte[] bytes = png();
        var limitedStore = new ConsultImageStore(jdbc, new ConsultImagePolicy(bytes.length * 2L, bytes.length * 4L, 2, 4, 1, 2, 48, 7));
        var limited = new ConsultAnalysisImages(limitedStore);
        try (var pool = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            var results = pool.invokeAll(java.util.stream.IntStream.range(0, 4)
                    .<java.util.concurrent.Callable<String>>mapToObj(i -> () -> {
                        try { limited.upload(principal, "boundary-" + i, "image/png", bytes); return "OK"; }
                        catch (ConsultBackendException e) { return e.details().get("reason").toString(); }
                    }).toList());
            assertThat(results.stream().map(f -> { try { return f.get(); } catch (Exception e) { throw new RuntimeException(e); } }).toList())
                    .containsExactlyInAnyOrder("OK", "OK", "APP_BYTES", "APP_BYTES");
        }
        long now = System.currentTimeMillis();
        for (var entry : Map.of("APP_COUNT", new ConsultImagePolicy(10000, 20000, 2, 4, 1, 2, 48, 7),
                "GLOBAL_COUNT", new ConsultImagePolicy(10000, 20000, 2, 2, 1, 2, 48, 7),
                "GLOBAL_BYTES", new ConsultImagePolicy(bytes.length * 2L, bytes.length * 2L, 2, 4, 1, 2, 48, 7)).entrySet()) {
            String client = entry.getKey().equals("APP_COUNT") ? principal.id() : "another-client";
            assertThatThrownBy(() -> new ConsultImageStore(jdbc, entry.getValue()).requireCapacity(client, bytes.length, now))
                    .isInstanceOfSatisfying(ConsultBackendException.class, e -> assertThat(e.details().get("reason")).isEqualTo(entry.getKey()));
        }
        jdbc.update("UPDATE consult_analysis_attachment SET expires_at = ?", now - 1);
        assertThat(limitedStore.usage(principal.id(), now).expiredBytes()).isEqualTo(bytes.length * 2L);
        limited.clean();
        assertThat(limitedStore.usage(principal.id(), now).metadataCount()).isEqualTo(1);
        assertThat(limitedStore.usage(principal.id(), now).activeBytes()).isZero();
        limited.upload(principal, "after-cleanup", "image/png", bytes);
        assertThat(limited.diagnostics(principal.id()).cleanup().status()).isEqualTo("OK");
    }

    @Test void metadataPruningIsGlobalAndNeverRemovesLiveContent() throws Exception {
        var live = images.upload(principal, "metadata-live", "image/png", png());
        images.upload(principal, "metadata-old-1", "image/png", png());
        images.upload(principal, "metadata-old-2", "image/png", png());
        admin();
        var grant = auth.create(new ConsultBackendAuth.GrantRequest("metadata-other", "tenant-a", List.of(), System.currentTimeMillis() + 86400000));
        AuthContext.clear();
        var other = store.client(grant.clientId()).orElseThrow();
        images.upload(other, "metadata-old-3", "image/png", png());
        images.upload(other, "metadata-old-4", "image/png", png());
        jdbc.update("UPDATE consult_analysis_attachment SET expires_at = 1 WHERE attachment_id <> ?", live.attachmentId());
        var limited = new ConsultAnalysisImages(new ConsultImageStore(jdbc, new ConsultImagePolicy(100000, 200000, 10, 20, 1, 1, 48, 7)));
        limited.clean();
        var stats = limited.diagnostics(null);
        assertThat(stats.usage().metadataCount()).isEqualTo(1);
        assertThat(stats.usage().activeCount()).isEqualTo(1);
        assertThat(stats.cleanup().released()).isEqualTo(4);
        assertThat(stats.cleanup().removed()).isEqualTo(3);
        assertThat(limited.resolve(principal, List.of(live.attachmentId()), true).images()).hasSize(1);
    }

    @Test void reusableReceiptRequiresSameApplicationHashTypeAndLifetime() throws Exception {
        var image = images.upload(principal, "reuse-image-01", "image/png", png());
        mvc.perform(get("/api/fore-consult/v1/attachments/reusable").header("Authorization", "Bearer " + token())
                .param("sha256", image.sha256()).param("mediaType", "image/png"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.attachmentId").value(image.attachmentId()));
        assertThat(images.reusable(principal, image.sha256(), "image/png", 600)).isEqualTo(image);
        assertThat(images.diagnostics(principal.id()).usage().totalCount()).isEqualTo(1);
        assertThatThrownBy(() -> images.reusable(principal, image.sha256(), "image/jpeg", 600)).hasMessageContaining("没有可复用");
        admin();
        var foreign = auth.create(new ConsultBackendAuth.GrantRequest("foreign-reuse", "tenant-a", List.of(), System.currentTimeMillis() + 86400000));
        AuthContext.clear();
        assertThatThrownBy(() -> images.reusable(store.client(foreign.clientId()).orElseThrow(), image.sha256(), "image/png", 600))
                .hasMessageContaining("没有可复用");
        images.upload(principal, "reuse-image-02", "image/png", png());
        assertThat(images.diagnostics(principal.id()).duplicates().extraCount()).isEqualTo(1);
        jdbc.update("UPDATE consult_analysis_attachment SET expires_at = ?", System.currentTimeMillis() + 1000);
        assertThatThrownBy(() -> images.reusable(principal, image.sha256(), "image/png", 600)).hasMessageContaining("没有可复用");
    }

    @Test void admissionProtectsImagesAcrossCleanupRecoveryAndRollsBackOnFailure() throws Exception {
        var image = images.upload(principal, "lease-image-01", "image/png", png());
        var task = service.submit(principal, extendedInput("lease-task-01", List.of(image.attachmentId()), "FORGE"));
        long until = images.get(principal, image.attachmentId(), false).expiresAt();
        assertThat(until).isGreaterThan(image.expiresAt());
        service.submit(principal, extendedInput("lease-task-01", List.of(image.attachmentId()), "FORGE"));
        assertThat(images.get(principal, image.attachmentId(), false).expiresAt()).isEqualTo(until);
        new ConsultImageStore(jdbc).clean(image.expiresAt() + 1000);
        assertThat(store.claim(task.taskId())).isTrue();
        store.recover();
        assertThat(store.task(task.taskId()).orElseThrow().status()).isEqualTo("INTERRUPTED");
        var restored = new ConsultAnalysisImages(new ConsultImageStore(jdbc));
        assertThat(restored.resolve(principal, List.of(image.attachmentId()), true).images()).hasSize(1);
        var other = images.upload(principal, "lease-image-02", "image/png", png());
        assertThatThrownBy(() -> images.admit(principal, List.of(other.attachmentId()), () -> { throw new IllegalStateException("insertion failed"); }))
                .hasMessage("insertion failed");
        assertThat(images.get(principal, other.attachmentId(), false).expiresAt()).isEqualTo(other.expiresAt());
        new ConsultImageStore(jdbc).clean(until + 1);
        assertThat(jdbc.queryForObject("SELECT image_bytes IS NULL FROM consult_analysis_attachment WHERE attachment_id = ?", Boolean.class, image.attachmentId())).isTrue();
    }

    @Test void admissionCannotKeepRenewingAnOldImage() throws Exception {
        var image = images.upload(principal, "lease-limit-01", "image/png", png());
        jdbc.update("UPDATE consult_analysis_attachment SET created_at = ?", System.currentTimeMillis() - 6 * 86400000L);
        assertThatThrownBy(() -> service.submit(principal, extendedInput("lease-limit-task", List.of(image.attachmentId()), "FORGE")))
                .isInstanceOfSatisfying(ConsultBackendException.class, e -> assertThat(e.code()).isEqualTo("ATTACHMENT_RETENTION_LIMIT"));
        assertThat(store.request(principal.id(), "lease-limit-task")).isEmpty();
    }

    @Test void storageDiagnosticsRequireAdminAndQuotaResponseIdentifiesDimension() throws Exception {
        images.upload(principal, "diagnostic-01", "image/png", png());
        jdbc.update("UPDATE consult_analysis_attachment SET byte_size = ?", 256L * 1024 * 1024);
        mvc.perform(post("/api/fore-consult/v1/attachments").param("uploadId", "diagnostic-02")
                .header("Authorization", "Bearer " + token()).contentType("image/png").content(png()))
                .andExpect(status().isTooManyRequests()).andExpect(jsonPath("$.code").value("IMAGE_QUOTA_EXCEEDED"))
                .andExpect(jsonPath("$.details.reason").value("APP_BYTES"));
        mvc.perform(get("/api/fore-consult/backend-clients/image-storage").header("Authorization", "Bearer " + token()))
                .andExpect(status().isUnauthorized());
        admin();
        mvc.perform(get("/api/fore-consult/backend-clients/image-storage").param("clientId", principal.id()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.application.usage.activeBytes").value(268435456))
                .andExpect(jsonPath("$.global.limits.globalBytes").value(1073741824))
                .andExpect(jsonPath("$.storage.diskUsableBytes").isNumber());
    }

    @Test void executionPlansDeduplicateReportsAndPreserveRepliesWhenDraftIsInvalid() throws Exception {
        var result = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(VALID_RESULT);
        result.putArray("missingInformation");
        var plan = result.putObject("executionPlan").put("type", "BUG_FIX").put("projectId", "erp")
                .put("issueKey", "print-button-no-response").put("title", "[ERP / 打印] 标签打印按钮无响应")
                .put("sourcePath", "Print.java").put("sourceLine", 2);
        plan.putArray("evidenceIds").add("input");
        var desc = plan.putObject("description").put("scenario", "UAT 标签打印").put("currentBehavior", "按钮无响应")
                .put("expectedBehavior", "打开打印预览");
        desc.putArray("verificationSteps").add("点击打印按钮");
        desc.putArray("acceptanceCriteria").add("预览正常打开");
        var keysUsed = new java.util.ArrayList<String>();
        when(runner.runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString())).thenAnswer(invocation -> {
            var request = invocation.<AgentOneShotRunner.ExecutionRequest>getArgument(0);
            assertThat(request.systemPrompt()).contains("BUG_FIX", "ENHANCEMENT");
            keysUsed.add(request.userPrompt());
            return result.toString();
        });

        var first = service.analyzeOnce(principal, input("plan-first")).result().path("executionPlan");
        assertThat(first.path("type").asText()).isEqualTo("BUG_FIX");
        String id = first.path("id").asText();
        assertThat(id).isNotBlank();
        plan.put("issueKey", "PRINT_BUTTON_NO_RESPONSE");
        var second = service.submit(principal, input("plan-second"));
        service.recover();
        service.tick();
        awaitTerminal(second.taskId());
        var saved = service.get(principal, second.taskId()).result().path("executionPlan");
        assertThat(saved.path("id").asText()).isEqualTo(id);
        assertThat(saved.path("source").path("taskId").asText()).isEqualTo(second.taskId());
        assertThat(keysUsed.get(1)).contains("existingPlanKeys", "print-button-no-response");

        plan.put("issueKey", "different-key-on-retry");
        assertThat(service.analyzeOnce(principal, input("plan-first")).result().path("executionPlan").path("id").asText())
                .isEqualTo(id);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_execution_plan", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_execution_plan_report", Integer.class)).isEqualTo(2);

        plan.putArray("evidenceIds").add("invented");
        var invalid = service.analyzeOnce(principal, input("plan-invalid")).result();
        assertThat(invalid.has("executionPlan")).isFalse();
        assertThat(invalid.path("understanding").asText()).isNotBlank();

        plan.putArray("evidenceIds").add("input");
        plan.put("type", "ENHANCEMENT").put("issueKey", "print-preview-add-shortcut");
        assertThat(service.analyzeOnce(principal, input("plan-enhancement")).result()
                .path("executionPlan").path("type").asText()).isEqualTo("ENHANCEMENT");
        jdbc.execute("DROP TABLE consult_execution_plan_report");
        plan.put("issueKey", "unregistered-plan");
        var unavailable = service.submit(principal, input("plan-store-down"));
        service.tick();
        awaitTerminal(unavailable.taskId());
        var completed = service.get(principal, unavailable.taskId());
        assertThat(completed.status()).isEqualTo("SUCCEEDED");
        assertThat(completed.result().has("executionPlan")).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_execution_plan", Integer.class)).isEqualTo(2);
    }

    @Test void directAnalysisReturnsResultsWithoutPersistingTasksOrImages() throws Exception {
        String raw = input("direct-test-01");
        mvc.perform(post("/api/fore-consult/v1/analyze-once").header("Authorization", "Bearer " + token())
                .contentType("application/json").content(raw))
                .andExpect(status().isOk()).andExpect(jsonPath("$.requestId").value("direct-test-01"))
                .andExpect(jsonPath("$.result.schemaVersion").value("1.0"));
        assertThat(store.request(principal.id(), "direct-test-01")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_analysis_attachment", Integer.class)).isZero();
        mvc.perform(post("/api/fore-consult/v1/analyze-once").contentType("application/json").content(raw))
                .andExpect(status().isUnauthorized());
        assertThatThrownBy(() -> service.analyzeOnce(principal, extendedInput("direct-test-02",
                List.of("img_11111111-1111-4111-8111-111111111111"), "FORGE")))
                .hasMessageContaining("不接受已上传附件");
    }

    @Test void externalImageRunsFromReferenceWithoutAttachmentStorage() throws Exception {
        byte[] bytes = png();
        String digest = java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(bytes));
        var ref = new ConsultAnalysisInput.ImageRef("itcs-picture", digest, "image/png");
        var input = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input("external-task-01"));
        input.put("replyMode", "FORGE");
        input.set("imageRefs", mapper.valueToTree(List.of(ref)));
        assertThatThrownBy(() -> service.submit(principal, input.toString())).hasMessageContaining("未配置");
        var source = mock(ConsultExternalImageSource.class);
        when(source.read(principal, ref, ConsultAnalysisImages.MAX_BYTES)).thenReturn(bytes);
        var output = replies();
        output.putArray("imageObservations").addObject().put("attachmentId", "external-itcs-picture")
                .put("readable", true).put("observation", "截图包含矩形");
        when(runner.supportsManagedImages(any())).thenReturn(true);
        when(runner.runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString(), anyList())).thenReturn(output.toString());
        service.close();
        service = new ConsultAnalysisService(store, auth, evidence, model, images, mapper, source, 5000);
        var task = service.submit(principal, input.toString());
        verify(source, never()).read(any(), any(), anyInt());
        service.recover();
        service.tick();
        awaitTerminal(task.taskId());
        var completed = service.get(principal, task.taskId());
        assertThat(completed.status()).isEqualTo("NEEDS_INFORMATION");
        assertThat(completed.result().path("imageInputs").get(0).path("sha256").asText()).isEqualTo(digest);
        verify(runner).runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString(),
                eq(List.of(new AgentOneShotRunner.ImageInput(Base64.getEncoder().encodeToString(bytes), "image/png"))));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM consult_analysis_attachment", Integer.class)).isZero();
        assertThat(store.task(task.taskId()).orElseThrow().input()).doesNotContain(Base64.getEncoder().encodeToString(bytes));
        assertThatThrownBy(() -> images.resolveExternal(principal, List.of(ref),
                mock(ConsultExternalImageSource.class, invocation -> new byte[] {1}))).hasMessageContaining("摘要");
    }

    @Test void directScreenshotLookupUsesCurrentApplicationProjectsAndKeepsSourceInternal() throws Exception {
        var root = directory.resolve("project");
        var another = Files.createDirectory(directory.resolve("another"));
        var ui = Files.createDirectories(root.resolve("WebRoot"));
        Files.writeString(ui.resolve("Shipment.jsp"), """
                <h2>染整生产单</h2>
                <label>净重出货</label>
                const restricted = orderStatus === "CLOSED";
                """);
        Files.writeString(Files.createDirectories(another.resolve("WebRoot")).resolve("Outside.jsp"),
                "<h2>染整生产单</h2><p>净重出货</p>FORBIDDEN_PROJECT_MARKER");
        ProjectCatalog catalog = excluded -> List.of(
                new ProjectCatalog.Entry("erp", "system", "ERP", root.toString(), directory.toString(), true, false, "registry"),
                new ProjectCatalog.Entry("other", "other", "Other", another.toString(), directory.toString(), true, false, "registry"));
        ProjectAccess access = path -> true;
        var search = new ConsultScreenshotSourceSearch(catalog, access);
        assertThat(search.find(List.of("erp", "other"), List.of("净重出货", "染整生产单"))).isEmpty();
        var feature = new ConsultScreenshotEvidence(search, mapper, List.of(principal.id()));
        var beans = new StaticListableBeanFactory(Map.of("runner", runner));
        model = new ConsultAnalysisModel(beans.getBeanProvider(AgentOneShotRunner.class), policy, mapper, store, feature, sourceScope);

        byte[] bytes = png();
        String digest = java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(bytes));
        var ref = new ConsultAnalysisInput.ImageRef("itcs-picture", digest, "image/png");
        var source = mock(ConsultExternalImageSource.class);
        when(source.read(principal, ref, ConsultAnalysisImages.MAX_BYTES)).thenReturn(bytes);
        service.close();
        service = new ConsultAnalysisService(store, auth, evidence, model, images, mapper, source, 30000);

        var input = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input("screenshot-rule-01"));
        input.remove("systemIds");
        input.put("title", "出货方式");
        input.put("description", "为什么这张单不能选图中的选项？");
        input.set("imageRefs", mapper.valueToTree(List.of(ref)));

        var output = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(VALID_RESULT);
        output.put("schemaVersion", "1.1");
        output.putArray("imageObservations").addObject().put("attachmentId", "external-itcs-picture")
                .put("readable", true).put("observation", "图中可见毛重和净重选项");
        output.putArray("facts").addObject().put("text", "单据关闭时限制切换")
                .putArray("evidenceIds").add("screenshot-source-1");
        when(runner.supportsManagedImages(any())).thenReturn(true);
        when(runner.runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString(), anyList())).thenAnswer(call -> {
            AgentOneShotRunner.ExecutionRequest request = call.getArgument(0);
            if (request.systemPrompt().startsWith("只定位业务截图")) {
                assertThat(request.toolPolicy()).isEqualTo(AgentOneShotRunner.TOOL_POLICY_DISABLED);
                return "[\"净重出货\",\"染整生产单\"]";
            }
            assertThat(request.toolPolicy()).isEqualTo(AgentOneShotRunner.TOOL_POLICY_CONSULT_READONLY);
            assertThat(request.userPrompt()).contains("orderStatus", "screenshot-source-1").doesNotContain("FORBIDDEN_PROJECT_MARKER");
            return output.toString();
        });

        var result = service.analyzeOnce(principal, input.toString()).result();
        assertThat(result.path("evidence").toString()).contains("screenshot-source-1").doesNotContain("Shipment.jsp", "orderStatus");
        assertThat(result.path("evidenceLimitations").asText()).contains("未核验运行版本");
        verify(runner, times(2)).runManaged(any(AgentOneShotRunner.ExecutionRequest.class), anyString(), anyList());

        var continuousOutput = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(externalResult("REPLY"));
        continuousOutput.putArray("imageObservations").addObject()
                .put("evidenceId", "external-itcs-picture").put("text", "图中可见毛重和净重选项");
        continuousOutput.set("facts", output.path("facts").deepCopy());
        when(runner.runConversation(any(), anyString(), any(), anyList(), any())).thenAnswer(call -> {
            var request = (AgentOneShotRunner.ExecutionRequest) call.getArgument(0);
            assertThat(request.systemPrompt()).containsOnlyOnce(ConsultPlainWritingSkill.instructions())
                    .contains("REPLY 最多一条回复", "imageObservations 可省略或为空", "已能给出办理方法时就收尾", "个案待核查项留在内部")
                    .doesNotContain("0–8 条", "对外回复第一句给出已核实的结论");
            var observationSchema = request.outputSchema().at("/properties/imageObservations/items");
            assertThat(observationSchema.path("required")).extracting(JsonNode::asText)
                    .containsExactlyInAnyOrder("attachmentId", "readable", "observation");
            assertThat(observationSchema.at("/properties/attachmentId/enum/0").asText()).isEqualTo("external-itcs-picture");
            assertThat(mapper.readTree(request.userPrompt()).has("forgeOutputContract")).isFalse();
            assertThat(request.userPrompt()).contains("orderStatus", "screenshot-source-1")
                    .doesNotContain("FORBIDDEN_PROJECT_MARKER");
            ((java.util.function.Consumer<String>) call.getArgument(4)).accept("native-screenshot");
            return continuousOutput.toString();
        });
        var minimal = mapper.writeValueAsString(Map.of("tenantId", "tenant-a", "externalUserId", "user-a",
                "requestId", "screenshot-continuous-01", "description", "为什么这张单不能选图中的选项？",
                "imageRefs", List.of(ref)));
        var task = service.submit(principal, minimal);
        service.recover(); service.tick(); awaitTerminal(task.taskId());
        var continuous = service.get(principal, task.taskId());
        assertThat(continuous.status()).isEqualTo("SUCCEEDED");
        assertThat(continuous.problemId()).isNull();
        assertThat(continuous.result().path("imageInputs")).hasSize(1);
        assertThat(continuous.result().path("imageObservations")).isEmpty();
        assertThat(continuous.result().path("evidenceLimitations").asText()).contains("缺少有效观察");
        assertThat(continuous.result().path("session").path("source").asText()).isEqualTo("CONSULT_SDK");
        assertThat(continuous.result().path("evidence").toString()).contains("screenshot-source-1")
                .doesNotContain("Shipment.jsp", "orderStatus");

        output.putArray("unknowns").add("内部实现位于 WebRoot/Shipment.jsp");
        assertThatThrownBy(() -> service.analyzeOnce(principal, input.toString()))
                .isInstanceOfSatisfying(ConsultBackendException.class, error -> assertThat(error.code()).isEqualTo("INVALID_ANALYSIS_OUTPUT"));
    }

    @Test void taskActuallyPassesOriginalBytesAndPersistsThreeStableCandidates() throws Exception {
        var image = images.upload(principal, "upload-model-01", "image/png", png());
        var output = replies();
        output.putArray("imageObservations").addObject().put("readable", true);
        when(runner.supportsManagedImages(any())).thenReturn(true);
        when(runner.runManaged(any(), anyString(), anyList())).thenAnswer(call -> {
            AgentOneShotRunner.ExecutionRequest request = call.getArgument(0);
            List<AgentOneShotRunner.ImageInput> actual = call.getArgument(2);
            assertThat(actual).containsExactly(new AgentOneShotRunner.ImageInput(Base64.getEncoder().encodeToString(png()), "image/png"));
            assertThat(request.userPrompt()).contains(image.attachmentId(), image.sha256());
            assertThat(request.systemPrompt()).containsOnlyOnce(ConsultPlainWritingSkill.instructions());
            assertThat(request.systemPrompt()).contains("不得为了区分候选而追加操作或信息追问", "对外候选只保留能直接回复的话")
                    .doesNotContain("可分别侧重说明、处理步骤、信息追问", "信息不足时给最少追问。");
            assertThat(request.toolPolicy()).isEqualTo(AgentOneShotRunner.TOOL_POLICY_CONSULT_READONLY);
            assertThat(request.cwd()).isNull();
            return output.toString();
        });
        String json = extendedInput("images-model-01", List.of(image.attachmentId()), "FORGE");
        var task = service.submit(principal, json);
        assertThat(task.attachmentIds()).containsExactly(image.attachmentId());
        assertThatThrownBy(() -> service.submit(principal, json.replace("FORGE", "CALLER"))).hasMessageContaining("不同内容");
        service.recover(); service.tick(); awaitTerminal(task.taskId());
        var complete = service.get(principal, task.taskId());
        assertThat(complete.status()).isEqualTo("NEEDS_INFORMATION");
        assertThat(complete.result().path("replyCandidatesGeneratedBy").asText()).isEqualTo("FORGE");
        assertThat(complete.result().path("replyCandidates")).hasSize(3);
        assertThat(complete.result().path("replyCandidates").get(2).path("id").asText()).isEqualTo("reply-3");
        assertThat(complete.result().path("imageInputs").get(0).path("sha256").asText()).isEqualTo(image.sha256());
        assertThat(complete.result().at("/imageObservations/0/attachmentId").asText()).isEqualTo(image.attachmentId());
        assertThat(complete.result().at("/imageObservations/0/observation").asText()).isEqualTo("模型未提供图片观察正文。");
        assertThat(complete.result().path("evidenceLimitations").asText()).contains("缺少模型观察正文");
        assertThat(complete.result().path("evidence").toString()).contains("CALLER_IMAGE");
        jdbc.update("UPDATE consult_analysis_attachment SET expires_at = 1"); images.clean();
        assertThat(service.submit(principal, json).result()).isEqualTo(complete.result());
        assertThat(service.findRequest(principal, task.requestId()).result()).isEqualTo(complete.result());
        verify(runner, never()).runManaged(any(), anyString());
        verify(runner, times(1)).runManaged(any(), anyString(), anyList());
    }

    @Test void multipleImagesRequireUnambiguousObservationIds() throws Exception {
        var first = images.upload(principal, "first-picture", "image/png", png());
        var second = images.upload(principal, "second-picture", "image/png", png());
        var inputs = List.of(first, second);
        var packets = evidence.collect(service.parse(input("multiple-images")));
        var raw = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(VALID_RESULT);
        raw.put("schemaVersion", "1.1");
        var observations = raw.putArray("imageObservations");
        observations.addObject().put("readable", true).put("observation", "第二张观察");
        var named = observations.addObject().put("readable", true).put("observation", "第一张观察");
        assertThatThrownBy(() -> model.validate(raw.toString(), packets, false, inputs))
                .isInstanceOf(ConsultBackendException.class);
        named.put("attachmentId", "unknown-picture");
        assertThatThrownBy(() -> model.validate(raw.toString(), packets, false, inputs))
                .isInstanceOf(ConsultBackendException.class);
        named.put("attachmentId", first.attachmentId());
        var result = model.validate(raw.toString(), packets, false, inputs);
        assertThat(result.at("/imageObservations/0/attachmentId").asText()).isEqualTo(second.attachmentId());
        assertThat(result.at("/imageObservations/1/attachmentId").asText()).isEqualTo(first.attachmentId());
    }

    @Test void unsupportedExpiredAndUnreadableImagesNeverBecomeSuccessfulTextOnlyAnalysis() throws Exception {
        var image = images.upload(principal, "upload-unsupported", "image/png", png());
        var unsupported = service.submit(principal, extendedInput("image-unsupported", List.of(image.attachmentId()), "CALLER"));
        service.recover(); service.tick(); awaitTerminal(unsupported.taskId());
        assertThat(service.get(principal, unsupported.taskId()).error().get("code")).isEqualTo("IMAGE_MODEL_UNSUPPORTED");
        var expired = service.submit(principal, extendedInput("image-expired-queue", List.of(image.attachmentId()), "CALLER"));
        jdbc.update("UPDATE consult_analysis_attachment SET expires_at = 1");
        service.tick(); awaitTerminal(expired.taskId());
        assertThat(service.get(principal, expired.taskId()).error().get("code")).isEqualTo("ATTACHMENT_EXPIRED");
        verify(runner, never()).runManaged(any(), anyString());
        verify(runner, never()).runManaged(any(), anyString(), anyList());
        var raw = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(VALID_RESULT);
        raw.put("schemaVersion", "1.1");
        assertThatThrownBy(() -> model.validate(raw.toString(), List.of(), false, List.of(image)))
                .isInstanceOfSatisfying(ConsultBackendException.class, error ->
                        assertThat(error.details()).containsEntry("validationReason", "MISSING_IMAGE_OBSERVATIONS"));
        raw.putArray("imageObservations").addObject().put("attachmentId", image.attachmentId()).put("readable", false);
        assertThatThrownBy(() -> model.validate(raw.toString(), evidence.collect(service.parse(input("no-model-read"))), false, List.of(image)))
                .hasMessageContaining("无法读取");
        raw.putArray("imageObservations");
        assertThatThrownBy(() -> model.validate(raw.toString(), List.of(), false, List.of(image))).isInstanceOf(ConsultBackendException.class);
    }

    @Test void candidateCountReferencesSensitiveTextAndModelFailureAreNotReplacedWithTemplates() throws Exception {
        var packets = evidence.collect(service.parse(input("validate-replies")));
        var output = replies();
        assertThat(model.validate(output.toString(), packets, true, List.of()).path("replyCandidates").get(0).path("id").asText()).isEqualTo("reply-1");
        var invalid = output.deepCopy(); invalid.withArray("replyCandidates").remove(2);
        assertThatThrownBy(() -> model.validate(invalid.toString(), packets, true, List.of())).isInstanceOf(ConsultBackendException.class);
        for (String text : List.of(" ", "x".repeat(4001), "SELECT password FROM users", "client_secret=private", "at a.Service.run(Service.java:42)")) {
            var unsafe = output.deepCopy(); ((com.fasterxml.jackson.databind.node.ObjectNode) unsafe.withArray("replyCandidates").get(0)).put("text", text);
            assertThatThrownBy(() -> model.validate(unsafe.toString(), packets, true, List.of())).isInstanceOf(ConsultBackendException.class);
        }
        var badRef = output.deepCopy(); ((com.fasterxml.jackson.databind.node.ObjectNode) badRef.withArray("replyCandidates").get(0)).putArray("evidenceIds").add("made-up");
        assertThatThrownBy(() -> model.validate(badRef.toString(), packets, true, List.of())).isInstanceOf(ConsultBackendException.class);
        when(runner.runManaged(any(), anyString())).thenThrow(new IllegalStateException("model failed"));
        var task = service.submit(principal, extendedInput("candidate-model-fail", List.of(), "FORGE"));
        service.recover(); service.tick(); awaitTerminal(task.taskId());
        assertThat(service.get(principal, task.taskId()).status()).isEqualTo("FAILED");
        assertThat(service.get(principal, task.taskId()).result()).isNull();
    }

    @Test void legacyNormalizedInputAndResultsRemainCompatibleAfterOptionalFieldsAreAdded() throws Exception {
        var original = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input("legacy-retry-01"));
        original.remove("replyMode");
        var parsed = service.parse(original.toString());
        String normalized = mapper.writeValueAsString(parsed);
        assertThat(normalized).doesNotContain("attachmentIds", "replyMode", "forgeReplies");
        var task = new ConsultBackendStore.Task(java.util.UUID.randomUUID().toString(), principal.id(), parsed.requestId(),
                ConsultBackendAuth.hash(normalized), normalized, "QUEUED", null, null, System.currentTimeMillis(), null, null, null);
        store.insertTask(task);
        assertThat(service.submit(principal, original.toString()).taskId()).isEqualTo(task.id());
        service.recover(); service.tick(); awaitTerminal(task.id());
        var result = service.get(principal, task.id()).result();
        assertThat(result.path("schemaVersion").asText()).isEqualTo("1.0");
        assertThat(result.path("replyCandidatesGeneratedBy").asText()).isEqualTo("CALLER");
        assertThat(result.has("replyCandidates")).isFalse();
    }

    @Test void flexibleDefaultUsesExistingCredentialsAndPersistsCallerBusinessMaterialWithoutTools() throws Exception {
        var request = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input("flex-default-01"));
        request.remove("replyMode");
        request.put("businessInstructions", "请用一句话直接建议；businessResult 返回 action 字段");
        request.putObject("businessContext").put("system", "ERP").put("manualExperience", "添加供应商资料，再关联仓库3619");
        request.put("title", "仓库供应商关联").put("description", "更正：供应商资料已存在，当前问题是仓库3619未关联供应商。");
        request.putArray("recentContext").add("此前猜测供应商资料缺失。").add("已重新登录，仓库关联仍为空。");
        request.put("errorText", "仓库关联厂商为空");
        request.putArray("attachmentTexts").addObject().put("id", "caller-note")
                .put("name", "仓库现场说明.txt").put("text", "现场资料确认仓库关联为空");
        var output = replies();
        output.put("schemaVersion", "1.2");
        output.withArray("replyCandidates").removeAll();
        output.withArray("replyCandidates").addObject().put("text", "供应商资料已存在，请建立仓库3619与对应供应商的关联。")
                .putArray("evidenceIds").add("business-context");
        output.putObject("businessResult").put("action", "建立仓库与供应商关联");
        when(runner.runManaged(any(), anyString())).thenReturn(output.toString());
        String bearer = "Bearer " + token();
        var accepted = mvc.perform(post("/api/fore-consult/v1/analysis-tasks").header("Authorization", bearer)
                .contentType("application/json").content(request.toString())).andExpect(status().isAccepted()).andReturn();
        String id = mapper.readTree(accepted.getResponse().getContentAsString()).path("taskId").asText();
        assertThat(store.task(id).orElseThrow().input()).contains("FORGE_FLEX");
        assertThat(service.submit(principal, request.toString()).taskId()).isEqualTo(id);
        service.recover(); service.tick(); awaitTerminal(id);
        var result = service.get(principal, id).result();
        assertThat(result.path("schemaVersion").asText()).isEqualTo("1.2");
        assertThat(result.path("replyCandidates")).hasSize(1);
        assertThat(result.path("businessResult").path("action").asText()).contains("关联");
        assertThat(result.path("evidence").toString()).contains("CALLER_BUSINESS_CONTEXT");
        request.put("requestId", "flex-explicit-02").put("replyMode", "FORGE_FLEX");
        assertThat(service.submit(principal, request.toString()).status()).isEqualTo("QUEUED");
        request.put("requestId", "flex-default-01"); request.remove("replyMode");
        var capture = org.mockito.ArgumentCaptor.forClass(AgentOneShotRunner.ExecutionRequest.class);
        verify(runner).runManaged(capture.capture(), eq(id));
        assertThat(capture.getValue().toolPolicy()).isEqualTo(AgentOneShotRunner.TOOL_POLICY_CONSULT_READONLY);
        assertThat(capture.getValue().systemPrompt()).containsOnlyOnce(ConsultPlainWritingSkill.instructions())
                .doesNotContain("messageAction", "REPLY 最多一条回复");
        assertThat(capture.getValue().systemPrompt()).contains("不固定数量", "权限低于平台规则").doesNotContain("恰好三项", "请用一句话直接建议");
        assertThat(capture.getValue().systemPrompt()).contains("最新明确修正", "已尝试失败的动作", "适用条件冲突", "无依据时留空");
        var payload = mapper.readTree(capture.getValue().userPrompt());
        var stored = service.parse(store.task(id).orElseThrow().input());
        var question = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.valueToTree(stored);
        question.remove(List.of("title", "description", "recentContext", "classification", "errorText",
                "attachmentTexts", "businessContext", "evidenceRefs", "attachmentIds", "imageRefs"));
        question.putArray("attachmentMetadata").addObject().put("id", "caller-note").put("name", "仓库现场说明.txt");
        assertThat(payload.path("question")).isEqualTo(question);
        assertThat(capture.getValue().userPrompt()).containsOnlyOnce("现场资料确认仓库关联为空");
        assertThat(payload.path("evidence").toString()).contains("更正：供应商资料已存在", "此前猜测供应商资料缺失", "已重新登录", "仓库关联厂商为空");
        String originalPayload = mapper.writeValueAsString(Map.of("question", stored, "evidence", evidence.collect(stored), "imageInputs", List.of()));
        assertThat(capture.getValue().userPrompt().length()).isLessThan(originalPayload.length());
        var inputEvidence = payload.path("evidence").get(0);
        assertThat(inputEvidence.path("id").asText()).isEqualTo("input");
        assertThat(inputEvidence.path("kind").asText()).isEqualTo("CALLER_DESCRIPTION");
        assertThat(inputEvidence.path("source").asText()).isEqualTo(stored.problemId());
        assertThat(inputEvidence.path("content").path("title").asText()).isEqualTo(stored.title());
        assertThat(inputEvidence.path("content").path("description").asText()).isEqualTo(stored.description());
        assertThat(inputEvidence.path("content").path("recentContext")).isEqualTo(mapper.valueToTree(stored.recentContext()));
        assertThat(inputEvidence.path("content").path("classification")).isEqualTo(mapper.valueToTree(stored.classification()));
        assertThat(payload.path("evidence").get(1).path("content")).isEqualTo(stored.businessContext());
        var originalEvidence = evidence.collect(stored);
        for (int index = 2; index < originalEvidence.size(); index++) {
            assertThat(payload.path("evidence").get(index)).isEqualTo(mapper.valueToTree(originalEvidence.get(index)));
        }
        // The synchronous ITCS entry must use the same contextual rules without creating a task.
        request.put("requestId", "flex-direct-context");
        var direct = mvc.perform(post("/api/fore-consult/v1/analyze-once").header("Authorization", bearer)
                .contentType("application/json").content(request.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.result.schemaVersion").value("1.2")).andReturn();
        assertThat(mapper.readTree(direct.getResponse().getContentAsString()).path("result")).isEqualTo(result);
        assertThat(store.request(principal.id(), "flex-direct-context")).isEmpty();
        var directCapture = org.mockito.ArgumentCaptor.forClass(AgentOneShotRunner.ExecutionRequest.class);
        verify(runner, times(2)).runManaged(directCapture.capture(), anyString());
        assertThat(directCapture.getAllValues().get(1).systemPrompt()).isEqualTo(capture.getValue().systemPrompt());
        assertThat(directCapture.getAllValues().get(1).toolPolicy()).isEqualTo(AgentOneShotRunner.TOOL_POLICY_CONSULT_READONLY);
        question.put("requestId", "flex-direct-context");
        assertThat(mapper.readTree(directCapture.getAllValues().get(1).userPrompt()).path("question"))
                .isEqualTo(question);
        assertThat(mapper.readTree(directCapture.getAllValues().get(1).userPrompt()).path("evidence"))
                .isEqualTo(payload.path("evidence"));
        request.put("requestId", "flex-default-01");
        request.withObject("businessContext").put("manualExperience", "另一条资料");
        assertThatThrownBy(() -> service.submit(principal, request.toString())).isInstanceOfSatisfying(ConsultBackendException.class,
                e -> assertThat(e.code()).isEqualTo("IDEMPOTENCY_CONFLICT"));
        assertThat(service.findRequest(principal, "flex-default-01").result()).isEqualTo(result);
    }

    @Test void productionConstructorWiresTheExistingTelemetryBean() {
        new org.springframework.boot.test.context.runner.ApplicationContextRunner()
                .withBean(ConsultBackendStore.class, () -> store)
                .withBean(ConsultBackendAuth.class, () -> auth)
                .withBean(ConsultAnalysisEvidence.class, () -> evidence)
                .withBean(AgentOneShotRunner.class, () -> runner)
                .withBean(BusinessConsultModelPolicyService.class, () -> policy)
                .withBean(ProjectCatalog.class, () -> excluded -> List.of())
                .withBean(ProjectAccess.class, () -> path -> true)
                .withBean(ConsultScreenshotSourceSearch.class)
                .withBean(ConsultScreenshotEvidence.class)
                .withBean(com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceAccess.class, () -> sourceSignatures)
                .withBean(ConsultAnalysisSourceScope.class)
                .withBean(ConsultAnalysisModel.class)
                .withBean(ConsultAnalysisImages.class, () -> images)
                .withBean(ObjectMapper.class, () -> mapper)
                .withBean(ConsultExternalImageSource.class, () -> mock(ConsultExternalImageSource.class))
                .withBean(com.exceptioncoder.toolbox.llm.observability.AgentTelemetry.class,
                        () -> com.exceptioncoder.toolbox.llm.observability.AgentTelemetry.noop(512))
                .withBean(ConsultAnalysisTelemetry.class)
                .withBean(ConsultAnalysisService.class)
                .run(context -> assertThat(context).hasNotFailed().hasSingleBean(ConsultAnalysisService.class)
                        .hasSingleBean(ConsultAnalysisTelemetry.class));
    }

    @Test void toleratesOneJsonFenceAndOnlyDefaultsBusinessResultWithoutCustomRules() throws Exception {
        var input = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input("format-only-01"));
        input.put("replyMode", "FORGE_FLEX");
        var output = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(VALID_RESULT);
        output.put("schemaVersion", "1.2");
        output.putArray("replyCandidates").addObject().put("text", "请检查打印入口")
                .putArray("evidenceIds").add("input");
        when(runner.runManaged(any(), anyString())).thenReturn("```json\n" + output + "\n```");
        assertThat(service.analyzeOnce(principal, input.toString()).result().path("businessResult").isNull()).isTrue();
        input.put("businessInstructions", "返回结构化业务分类");
        assertThatThrownBy(() -> service.analyzeOnce(principal, input.toString()))
                .isInstanceOfSatisfying(ConsultBackendException.class, ex ->
                        assertThat(ex.details()).containsEntry("validationField", "businessResult"));
        input.remove("businessInstructions");
        ((com.fasterxml.jackson.databind.node.ObjectNode) output.path("replyCandidates").get(0))
                .putArray("evidenceIds").add("PRIVATE_FAKE_ID");
        when(runner.runManaged(any(), anyString())).thenReturn(output.toString());
        assertThatThrownBy(() -> service.analyzeOnce(principal, input.toString()))
                .isInstanceOfSatisfying(ConsultBackendException.class, ex -> assertThat(ex.details())
                        .containsEntry("validationReason", "UNKNOWN_EVIDENCE_ID")
                        .containsEntry("validationField", "replyCandidates[0].evidenceIds")
                        .doesNotContainValue("PRIVATE_FAKE_ID"));
    }

    @Test void executionSummarySeparatesModelCompletionFromValidationFailureWithoutLoggingContent() throws Exception {
        var logger = (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory.getLogger(ConsultAnalysisTelemetry.class);
        var appender = new ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>();
        appender.list = new java.util.concurrent.CopyOnWriteArrayList<>();
        appender.start();
        logger.addAppender(appender);
        try {
            var request = (com.fasterxml.jackson.databind.node.ObjectNode) mapper.readTree(input("observed-invalid-01"));
            request.put("description", "PRIVATE_BUSINESS_TEXT");
            when(runner.runManaged(any(), anyString())).thenReturn("PRIVATE_MODEL_TEXT");
            var task = service.submit(principal, request.toString());
            service.recover(); service.tick(); awaitTerminal(task.taskId());
            var failed = service.get(principal, task.taskId());
            assertThat(failed.result()).isNull();
            assertThat(failed.error()).containsEntry("code", "INVALID_ANALYSIS_OUTPUT")
                    .containsEntry("validationReason", "JSON_SYNTAX").containsEntry("validationField", "$")
                    .containsEntry("retryable", false);
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (appender.list.stream().noneMatch(event -> event.getFormattedMessage().startsWith("Consult backend execution ")
                    && event.getFormattedMessage().contains(task.taskId()))
                    && System.nanoTime() < deadline) {
                Thread.sleep(10);
            }
            String summary = appender.list.stream().map(ch.qos.logback.classic.spi.ILoggingEvent::getFormattedMessage)
                    .filter(message -> message.startsWith("Consult backend execution ") && message.contains(task.taskId())).findFirst().orElseThrow();
            assertThat(summary).contains(task.taskId(), "observed-invalid-01")
                    .doesNotContain("PRIVATE_BUSINESS_TEXT", "PRIVATE_MODEL_TEXT", "private-account");
            var attributes = mapper.readTree(summary.substring("Consult backend execution ".length()));
            assertThat(attributes.path("consult.model.status").asText()).isEqualTo("SUCCEEDED");
            assertThat(attributes.path("consult.validation.status").asText()).isEqualTo("FAILED");
            assertThat(attributes.path("consult.outcome").asText()).isEqualTo("FAILED");
            assertThat(attributes.path("consult.mode").asText()).isEqualTo("ASYNC");
            assertThat(attributes.path("consult.error.code").asText()).isEqualTo("INVALID_ANALYSIS_OUTPUT");
            assertThat(attributes.path("consult.validation.reason").asText()).isEqualTo("JSON_SYNTAX");
            assertThat(attributes.path("consult.validation.field").asText()).isEqualTo("$");
            assertThat(attributes.path("consult.implementation.sha256").asText()).matches("[a-f0-9]{64}");
            assertThat(attributes.path("consult.prompt.sha256").asText()).matches("[a-f0-9]{64}");
            assertThat(attributes.path("consult.queue.ms").isNumber()).isTrue();
            assertThat(attributes.path("consult.evidence.ms").isNumber()).isTrue();
            assertThat(attributes.path("consult.images.ms").isNumber()).isTrue();
            var parsed = service.parse(request.toString());
            String original = mapper.writeValueAsString(Map.of("question", parsed,
                    "evidence", evidence.collect(parsed), "imageInputs", List.of()));
            assertThat(attributes.path("consult.input.original.chars").asInt()).isEqualTo(original.length());
            assertThat(attributes.path("consult.input.chars").asInt()).isLessThan(original.length());
        } finally {
            logger.detachAppender(appender);
            appender.stop();
        }
    }

    @Test void flexibleRepliesPermitZeroOneAndSeveralButRejectInventedEvidenceDuplicatesAndMissingHandoff() throws Exception {
        var packets = evidence.collect(service.parse(input("flex-counts-01")));
        for (int count : List.of(0, 1, 4, 8)) {
            var output = replies(); output.put("schemaVersion", "1.2"); output.putNull("businessResult");
            var candidates = output.putArray("replyCandidates");
            for (int i = 0; i < count; i++) candidates.addObject().put("text", "建议核对第" + i + "个已报告条件").putArray("evidenceIds").add("input");
            var saved = model.validate(output.toString(), packets, true, List.of(), true);
            assertThat(saved.path("replyCandidates")).hasSize(count);
            if (count == 0) {
                ((com.fasterxml.jackson.databind.node.ObjectNode) output.get("humanHandoff")).put("recommended", false);
                assertThatThrownBy(() -> model.validate(output.toString(), packets, true, List.of(), true)).isInstanceOf(ConsultBackendException.class);
            }
        }
        var output = replies(); output.put("schemaVersion", "1.2"); output.putNull("businessResult");
        var unsafeBusiness = output.deepCopy(); unsafeBusiness.putObject("businessResult").putObject("nested").put("password", "private");
        assertThatThrownBy(() -> model.validate(unsafeBusiness.toString(), packets, true, List.of(), true)).isInstanceOf(ConsultBackendException.class);
        output.withArray("replyCandidates").add(output.withArray("replyCandidates").get(0).deepCopy());
        assertThatThrownBy(() -> model.validate(output.toString(), packets, true, List.of(), true)).isInstanceOf(ConsultBackendException.class);
        output.withArray("replyCandidates").remove(3);
        ((com.fasterxml.jackson.databind.node.ObjectNode) output.withArray("replyCandidates").get(0)).putArray("evidenceIds").add("invented");
        assertThatThrownBy(() -> model.validate(output.toString(), packets, true, List.of(), true)).isInstanceOf(ConsultBackendException.class);
    }
}
