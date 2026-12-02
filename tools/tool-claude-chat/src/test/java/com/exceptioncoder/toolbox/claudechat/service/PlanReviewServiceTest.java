package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.claudechat.repository.PlanReviewRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.web.server.ResponseStatusException;
import java.sql.Connection;
import java.sql.DriverManager;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class PlanReviewServiceTest {
    Connection connection;
    JdbcTemplate jdbc;
    PlanReviewRepository repository;
    final ClaudeChatSessionRepository sessions = mock(ClaudeChatSessionRepository.class);
    final ClaudeChatSessionAccessPolicy access = mock(ClaudeChatSessionAccessPolicy.class);
    final EngineCatalogService catalog = mock(EngineCatalogService.class);
    final PlanReviewRunner runner = mock(PlanReviewRunner.class);
    final ClaudeChatSession source = ClaudeChatSession.builder().id("source").engine("codex")
            .sdkSessionId("original-native").cwd("project").executionPolicy("standard").build();
    final List<Runnable> work = new ArrayList<>();
    PlanReviewService service;

    @BeforeEach void setup() throws Exception {
        connection = DriverManager.getConnection("jdbc:sqlite::memory:");
        jdbc = new JdbcTemplate(new SingleConnectionDataSource(connection, true));
        jdbc.execute("PRAGMA foreign_keys=ON");
        jdbc.execute("CREATE TABLE claude_chat_session(id TEXT PRIMARY KEY)");
        jdbc.update("INSERT INTO claude_chat_session VALUES ('source')");
        try (var stream = getClass().getResourceAsStream("/db/claude-chat-plan-review-schema.sql")) {
            String schema = new String(stream.readAllBytes(), StandardCharsets.UTF_8);
            for (int pass = 0; pass < 2; pass++) for (String sql : schema.split(";")) if (!sql.isBlank()) jdbc.execute(sql);
        }
        repository = new PlanReviewRepository(jdbc);
        when(access.canAccessCurrentUser("source")).thenReturn(true);
        when(sessions.findById("source")).thenReturn(Optional.of(source));
        when(catalog.selectable(anyString())).thenReturn(true);
        when(runner.run(any(), anyString(), anyString(), anyString())).thenReturn(new PlanReviewRunner.Result("建议核验权限", "native-model"));
        service = fresh();
    }
    @AfterEach void close() throws Exception { connection.close(); }
    PlanReviewService fresh() { return new PlanReviewService(repository, sessions, access, catalog, runner, new ObjectMapper(), work::add); }
    PlanReviewService.Create command(String id) { return new PlanReviewService.Create(id, "message", "方案原文", "权限", List.of("codex", "claude")); }

    @Test void duplicateRequestsReuseSnapshotAndRejectDifferentMaterial() {
        String id = UUID.randomUUID().toString();
        service.create("source", command(id)); service.create("source", command(id));
        assertThat(work).hasSize(2);
        assertThatThrownBy(() -> service.create("source", new PlanReviewService.Create(id, "message", "不同方案", "权限", List.of("codex", "claude"))))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("409");
        assertThat(service.get("source", id).material).isEqualTo("方案原文");
    }

    @Test void structuredReviewRunsOneIsolatedSummaryAndSavesVersionedHumanDecisions() throws Exception {
        String id = UUID.randomUUID().toString();
        var mapper = new ObjectMapper();
        when(runner.run(any(), anyString(), anyString(), anyString())).thenAnswer(call -> {
            String prompt = call.getArgument(3);
            if (prompt.contains("独立评审发现")) {
                return new PlanReviewRunner.Result("""
                        {"schemaVersion":"1.0","inputRevision":"%s","summary":"保留一项独有发现","issues":[{
                          "id":"I1","title":"权限边界","kind":"unique","findingRefs":["claude:F1"],
                          "tradeoff":"依赖访问规则","options":[{"id":"check","title":"核对权限","description":"加权限校验"}],
                          "verification":"验证未授权用户场景"}]}
                        """.formatted(id), "summary-model");
            }
            return new PlanReviewRunner.Result(reviewResult(id, "claude".equals(call.getArgument(2)), "方案原文").toString(), "review-model");
        });
        var command = new PlanReviewService.Create(id, "message", "方案原文", "权限",
                List.of("codex", "claude"), "1.0", "codex");
        service.create("source", command);
        work.getFirst().run();
        assertThat(work).hasSize(2);
        work.get(1).run();
        assertThat(work).hasSize(3);
        work.get(2).run();
        var batch = service.get("source", id);
        assertThat(batch.comparison.status).isEqualTo("SUCCEEDED");
        assertThat(batch.comparison.structuredResult.at("/issues/0/findingRefs/0").asText()).isEqualTo("claude:F1");
        assertThat(batch.tasks.getFirst().structuredResult.at("/findings/0/evidence/0/quote").asText()).isEqualTo("方案原文");
        assertThat(batch.tasks.getLast().structuredResult.path("findings")).isEmpty();
        assertThat(batch.comparison.attemptId).isNotIn(batch.tasks.stream().map(t -> t.attemptId).toList());
        var record = (ObjectNode) mapper.readTree("""
                {"schemaVersion":"1.0","inputRevision":"%s","comparisonId":"%s","revision":1,"decisions":[
                  {"issueId":"I1","outcome":"ACCEPT","optionId":"check","reason":"仅补访问校验"}]}
                """.formatted(id, batch.comparison.attemptId));
        assertThat(service.saveDecisions("source", id, record).decisionRecord).isEqualTo(record);
        assertThat(fresh().saveDecisions("source", id, record).decisionRecord).isEqualTo(record);
        var mismatched = record.deepCopy().put("inputRevision", "other");
        assertThatThrownBy(() -> service.saveDecisions("source", id, mismatched))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("版本");
        var stale = record.deepCopy();
        ((ObjectNode) stale.at("/decisions/0")).put("reason", "覆盖其他人的编辑");
        assertThatThrownBy(() -> service.saveDecisions("source", id, stale))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("409");
        service.create("source", command);
        assertThat(work).hasSize(3);
        verify(runner, times(3)).run(any(), anyString(), anyString(), anyString());
    }

    @Test void malformedEvidenceIsRetainedButCannotEnterComparison() throws Exception {
        String id = UUID.randomUUID().toString();
        when(runner.run(any(), anyString(), eq("claude"), anyString())).thenReturn(
                new PlanReviewRunner.Result(reviewResult(id, true, "不存在的原文").toString(), "model"));
        when(runner.run(any(), anyString(), eq("codex"), anyString())).thenReturn(
                new PlanReviewRunner.Result(reviewResult(id, false, "").toString(), "model"));
        service.create("source", new PlanReviewService.Create(id, "m", "方案原文", "",
                List.of("claude", "codex"), "1.0", "codex"));
        List.copyOf(work).forEach(Runnable::run);
        var batch = service.get("source", id);
        assertThat(batch.tasks).extracting(task -> task.status).containsExactly("INCOMPLETE", "SUCCEEDED");
        assertThat(batch.tasks.getFirst().result).contains("不存在的原文");
        assertThat(batch.comparison).isNull();
        assertThat(work).hasSize(2);
    }

    private static ObjectNode reviewResult(String revision, boolean finding, String quote) {
        ObjectNode result = new ObjectMapper().createObjectNode()
                .put("schemaVersion", "1.0").put("inputRevision", revision).put("verdict", "conditional_recommend")
                .put("summary", "仅基于用户材料").put("recommendedOption", "A");
        var evaluations = result.putArray("evaluations");
        for (String option : List.of("A", "B")) {
            for (int dimension = 1; dimension <= 8; dimension++) {
                evaluations.addObject().put("optionId", option).put("dimensionId", "D0" + dimension)
                        .put("rating", "U").put("basis", "缺少证据").putArray("evidence");
            }
        }
        var findings = result.putArray("findings");
        if (finding) {
            findings.addObject().put("id", "F1").put("dimensionId", "D05").put("optionId", "A")
                    .put("severity", "P1").put("kind", "inference").put("description", "核对权限")
                    .put("impact", "可能访问越权").put("recommendation", "验证权限").put("requiresHumanDecision", true)
                    .putArray("evidence").addObject().put("source", "material").put("quote", quote);
        }
        result.putArray("assumptions"); result.putArray("uncertainties"); result.putArray("acceptanceCriteria");
        return result;
    }

    @Test void expandedEngineSelectionPreservesIndependentTasksAndRejectsUnsupportedOrUnavailable() {
        var all = PlanReviewService.ENGINES.stream().sorted().toList();
        var batch = service.create("source", new PlanReviewService.Create(UUID.randomUUID().toString(), "m", "方案", "", all));
        assertThat(batch.tasks).extracting(t -> t.engine).containsExactlyElementsOf(all);
        assertThat(work).hasSize(all.size());
        assertThatThrownBy(() -> service.create("source", new PlanReviewService.Create(UUID.randomUUID().toString(), "m", "方案", "", List.of("trae"))))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("400");
        when(catalog.selectable("zcode")).thenReturn(false);
        assertThatThrownBy(() -> service.create("source", new PlanReviewService.Create(UUID.randomUUID().toString(), "m", "方案", "", List.of("zcode"))))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("不可用");
    }

    @Test void independentFailureAndSuccessDoNotChangeSourceAndRetryOnlyFailedEngine() throws Exception {
        when(runner.run(any(), anyString(), eq("claude"), anyString())).thenThrow(new PlanReviewRunner.ReviewFailure("认证不可用"));
        var batch = service.create("source", command(UUID.randomUUID().toString()));
        List.copyOf(work).forEach(Runnable::run);
        var result = service.get("source", batch.id);
        assertThat(result.tasks).extracting(t -> t.status).containsExactly("FAILED", "SUCCEEDED");
        assertThat(result.tasks.getFirst().error).isEqualTo("认证不可用");
        verify(runner).run(eq(source), anyString(), eq("codex"), contains("方案原文"));
        assertThat(source.getEngine()).isEqualTo("codex");
        assertThat(source.getSdkSessionId()).isEqualTo("original-native");
        String retry = UUID.randomUUID().toString();
        service.retry("source", batch.id, "claude", retry); service.retry("source", batch.id, "claude", retry);
        assertThat(work).hasSize(3);
        assertThat(service.get("source", batch.id).tasks.getLast().result).isEqualTo("建议核验权限");
        verify(sessions, never()).switchEngine(anyString(), anyString(), anyString(), anyString(), anyString());
    }

    @Test void cancellationBeforeDispatchSkipsCallAndDuringRunRejectsLateResult() throws Exception {
        var batch = service.create("source", command(UUID.randomUUID().toString()));
        service.cancel("source", batch.id, "claude");
        work.getFirst().run();
        verify(runner, never()).run(any(), anyString(), eq("claude"), anyString());
        when(runner.run(any(), anyString(), eq("codex"), anyString())).thenAnswer(call -> {
            service.cancel("source", batch.id, "codex");
            return new PlanReviewRunner.Result("迟到意见", "model");
        });
        work.getLast().run();
        assertThat(service.get("source", batch.id).tasks).allSatisfy(task -> {
            assertThat(task.status).isEqualTo("CANCELLED"); assertThat(task.result).isNull();
        });
    }

    @Test void restartMarksUnconfirmedWithoutAutomaticReplay() {
        var batch = service.create("source", command(UUID.randomUUID().toString()));
        service = fresh();
        assertThat(service.get("source", batch.id).tasks).allSatisfy(task -> assertThat(task.status).isEqualTo("INTERRUPTED"));
        assertThat(work).hasSize(2);
        service.create("source", command(batch.id));
        assertThat(work).hasSize(2);
    }

    @Test void everyReadAndWriteChecksSourceAccess() {
        var batch = service.create("source", command(UUID.randomUUID().toString()));
        when(access.canAccessCurrentUser("source")).thenReturn(false);
        assertThatThrownBy(() -> service.list("source")).isInstanceOf(ResponseStatusException.class).hasMessageContaining("403");
        assertThatThrownBy(() -> service.get("source", batch.id)).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> service.cancel("source", batch.id, "claude")).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> service.retry("source", batch.id, "claude", UUID.randomUUID().toString())).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> service.create("source", command(UUID.randomUUID().toString()))).isInstanceOf(ResponseStatusException.class);
    }

    @Test void restrictedSessionsAndUnsupportedEngineAreRejectedBeforeDispatch() {
        source.setExecutionPolicy("review-only");
        assertThatThrownBy(() -> service.create("source", command(UUID.randomUUID().toString()))).isInstanceOf(ResponseStatusException.class);
        source.setExecutionPolicy("standard");
        assertThatThrownBy(() -> service.create("source", new PlanReviewService.Create(UUID.randomUUID().toString(), "m", "正文", "", List.of("trae"))))
                .isInstanceOf(ResponseStatusException.class);
        assertThat(work).isEmpty();
    }

    @Test void queuedWorkChecksProjectPolicyAgainAndDeletedSessionCascades() throws Exception {
        var batch = service.create("source", command(UUID.randomUUID().toString()));
        doThrow(new IllegalArgumentException("excluded")).when(access).requireProjectAllowed("project");
        work.forEach(Runnable::run);
        verify(runner, never()).run(any(), anyString(), anyString(), anyString());
        doNothing().when(access).requireProjectAllowed("project");
        assertThat(service.get("source", batch.id).tasks).allSatisfy(task -> assertThat(task.status).isEqualTo("FAILED"));
        jdbc.update("DELETE FROM claude_chat_session WHERE id='source'");
        assertThat(repository.list("source")).isEmpty();
    }

    @Test void capsActiveBatchesAndRejectsOversizedMaterial() {
        var old = service.create("source", command(UUID.randomUUID().toString()));
        service.cancel("source", old.id, "claude"); service.cancel("source", old.id, "codex");
        service.create("source", command(UUID.randomUUID().toString()));
        service.create("source", command(UUID.randomUUID().toString()));
        assertThatThrownBy(() -> service.retry("source", old.id, "codex", UUID.randomUUID().toString()))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("两批");
        assertThatThrownBy(() -> service.create("source", command(UUID.randomUUID().toString())))
                .isInstanceOf(ResponseStatusException.class).hasMessageContaining("两批");
        assertThatThrownBy(() -> service.create("source", new PlanReviewService.Create(UUID.randomUUID().toString(), "m", "x".repeat(100001), "", List.of("codex"))))
                .isInstanceOf(ResponseStatusException.class);
    }

    @Test void proposalModeRunsIndependentPlansAndSynthesizesWithMainEngine() throws Exception {
        when(runner.run(any(), any(), eq("claude"), any())).thenReturn(new PlanReviewRunner.Result("## Claude 独立方案\n分层解耦", "claude-4"));
        when(runner.run(any(), any(), eq("deepseekHarness"), any())).thenReturn(new PlanReviewRunner.Result("## DeepSeek 独立方案\n事件驱动", "deepseek-v4"));
        when(runner.run(any(), any(), eq("codex"), any())).thenReturn(new PlanReviewRunner.Result("## 综合推荐方案\n| 引擎 | 核心路线 |\n|---|---|\n| claude | 分层解耦 |", "gpt-5"));

        var batch = service.create("source", new PlanReviewService.Create(
                UUID.randomUUID().toString(), "", "需要设计一套多引擎方案对比流程", "最小改动",
                List.of("claude", "deepseekHarness"), null, "codex", "PROPOSAL"));
        while (!work.isEmpty()) work.removeFirst().run();

        var done = service.get("source", batch.id);
        assertThat(done.mode).isEqualTo("PROPOSAL");
        assertThat(done.tasks).allSatisfy(t -> assertThat(t.status).isEqualTo("SUCCEEDED"));
        assertThat(done.comparison).isNotNull();
        assertThat(done.comparison.engine).isEqualTo("codex");
        assertThat(done.comparison.status).isEqualTo("SUCCEEDED");
        assertThat(done.comparison.result).contains("综合推荐方案");
    }
}
