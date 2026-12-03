package com.exceptioncoder.toolbox.foreconsult.service;

import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import com.exceptioncoder.toolbox.foreconsult.api.dto.ArchiveRequest;
import com.exceptioncoder.toolbox.foreconsult.api.dto.StartSessionRequest;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultSession;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultTurn;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultFeedbackRepository;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultSessionRepository;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultTurnExtractionRepository;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultTurnRepository;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ConsultServiceAccessTest {

    private final ConsultSessionRepository sessionRepo = mock(ConsultSessionRepository.class);
    private final ConsultTurnRepository turnRepo = mock(ConsultTurnRepository.class);
    private final ConsultFeedbackRepository feedbackRepo = mock(ConsultFeedbackRepository.class);
    private final ConsultTurnExtractionRepository extractionRepo = mock(ConsultTurnExtractionRepository.class);
    private final BusinessConsultModelPolicyService modelPolicyService = mock(BusinessConsultModelPolicyService.class);
    private final ConsultService service =
            new ConsultService(sessionRepo, turnRepo, feedbackRepo, extractionRepo, modelPolicyService);

    @AfterEach
    void clearAuthContext() {
        AuthContext.clear();
    }

    @Test
    void registersNativeForkForItsOwnerAndCurrentAccount() {
        var source = session("original", "7");
        source.setArchiveStatus("PENDING");
        source.setQuestionTitle("调拨");
        source.setSystemName("ERP");
        source.setEvidenceSystems("[\"erp\"]");
        when(sessionRepo.findByDevSessionId("source-chat")).thenReturn(Optional.of(source));
        when(modelPolicyService.get()).thenReturn(new com.exceptioncoder.toolbox.foreconsult.api.dto.BusinessConsultModelPolicyView(
                "model", "Model", "account", 1L, 4, "OK", 1L));
        var runtime = new ConsultRuntimePolicyProvider(sessionRepo, turnRepo, modelPolicyService, new com.fasterxml.jackson.databind.ObjectMapper());
        assertThatThrownBy(() -> runtime.registerFork("source-chat", 8L, "other", "account"))
                .isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> runtime.registerFork("source-chat", 7L, "other", "old-account"))
                .isInstanceOf(ResponseStatusException.class);
        assertThat(runtime.registerFork("source-chat", 7L, "fork-chat", "account")).isTrue();
        var saved = ArgumentCaptor.forClass(ConsultSession.class);
        verify(sessionRepo).insert(saved.capture());
        var fork = saved.getValue();
        assertThat(fork.getSessionId()).isEqualTo("fork-chat");
        assertThat(fork.getDevSessionId()).isEqualTo("fork-chat");
        assertThat(fork.getUserId()).isEqualTo("7");
        assertThat(fork.getEvidenceSystems()).isEqualTo(source.getEvidenceSystems());
        assertThat(fork.getQuestionTitle()).isEqualTo("调拨（分支）");
    }

    @Test
    void ownRecentAlwaysFiltersAdminIdentity() {
        authenticate(7L, "admin", "ADMIN");
        when(sessionRepo.findRecentByUserId("7", 1)).thenReturn(List.of(session("own", "7")));
        assertThat(service.listOwnRecent(1)).extracting(ConsultSession::getSessionId).containsExactly("own");
        verify(sessionRepo, never()).findRecent(1);
    }

    @Test
    void regularUserListsOnlyOwnSessions() {
        authenticate(7L, "yuy", "USER");
        ConsultSession own = session("own", "7");
        when(sessionRepo.findRecentByUserId("7", 50)).thenReturn(List.of(own));

        assertThat(service.listRecent(50)).containsExactly(own);
        verify(sessionRepo).findRecentByUserId("7", 50);
        verify(sessionRepo, never()).findRecent(50);
    }

    @Test
    void adminListsAllSessions() {
        authenticate(1L, "admin", "ADMIN");
        ConsultSession other = session("other", "7");
        when(sessionRepo.findRecent(50)).thenReturn(List.of(other));

        assertThat(service.listRecent(50)).containsExactly(other);
        verify(sessionRepo).findRecent(50);
        verify(sessionRepo, never()).findRecentByUserId("1", 50);
    }

    @Test
    void regularUserCannotReadAnotherUsersSession() {
        authenticate(7L, "yuy", "USER");
        when(sessionRepo.findById("other")).thenReturn(Optional.of(session("other", "8")));

        assertThatThrownBy(() -> service.get("other"))
                .isInstanceOf(ResponseStatusException.class)
                .satisfies(error -> assertThat(((ResponseStatusException) error).getStatusCode().value())
                        .isEqualTo(404));
    }

    @Test
    void adminCanReadAnotherUsersSession() {
        authenticate(1L, "admin", "ADMIN");
        ConsultSession other = session("other", "8");
        when(sessionRepo.findById("other")).thenReturn(Optional.of(other));

        assertThat(service.get("other")).isSameAs(other);
    }

    @Test
    void newSessionAlwaysUsesAuthenticatedUserId() {
        authenticate(7L, "yuy", "USER");
        StartSessionRequest request =
                new StartSessionRequest(
                        "ERP", "D:\\erp", List.of(), "260806-采购退货单入口", "question", "forged-user", "BIZ",
                        "codex", "gpt-6-astra", "low", "default", "C:\\Users\\zhang\\.codex", "v2");
        when(modelPolicyService.resolveForCurrentUser("gpt-6-astra")).thenReturn("current-sol-id");
        when(modelPolicyService.resolveCodexHome()).thenReturn("C:\\Users\\zhang\\.codex-account-wz");

        service.startSession(request, "server-built-prompt");

        ArgumentCaptor<ConsultSession> captor = ArgumentCaptor.forClass(ConsultSession.class);
        verify(sessionRepo).insert(captor.capture());
        assertThat(captor.getValue().getUserId()).isEqualTo("7");
        assertThat(captor.getValue().getQuestionTitle()).isEqualTo("260806-采购退货单入口");
        assertThat(captor.getValue().getPromptSnapshot()).isEqualTo("server-built-prompt");
        assertThat(captor.getValue().getEngine()).isEqualTo("codex");
        assertThat(captor.getValue().getModel()).isEqualTo("current-sol-id");
        assertThat(captor.getValue().getCodexReasoningEffort()).isEqualTo("low");
        assertThat(captor.getValue().getCodexHome()).isEqualTo("C:\\Users\\zhang\\.codex-account-wz");
        assertThat(captor.getValue().getOrchestrationVersion()).isEqualTo("v2");
    }

    @Test
    void newSessionUsesConfiguredModelWhenClientOmitsModel() {
        when(modelPolicyService.resolveForCurrentUser(null)).thenReturn("current-sol-id");
        when(modelPolicyService.resolveCodexHome()).thenReturn("C:\\Users\\zhang\\.codex-account-wz");
        StartSessionRequest request =
                new StartSessionRequest(
                        "ERP", "D:\\erp", List.of(), "260918-固定咨询模型", "question", null, "BIZ",
                        "codex", null, "low", "default", null, "v4");

        service.startSession(request, "server-built-prompt");

        ArgumentCaptor<ConsultSession> captor = ArgumentCaptor.forClass(ConsultSession.class);
        verify(sessionRepo).insert(captor.capture());
        assertThat(captor.getValue().getModel()).isEqualTo("current-sol-id");
    }

    @Test
    void renameQuestionTitlePreservesExistingDatePrefix() {
        authenticate(7L, "yuy", "USER");
        ConsultSession existing = session("own", "7");
        existing.setQuestionTitle("260805-旧标题");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(existing));

        ConsultSession updated = service.renameQuestionTitle("own", "新标题");

        assertThat(updated.getQuestionTitle()).isEqualTo("260805-新标题");
        verify(sessionRepo).updateQuestionTitle("own", "260805-新标题");
    }

    @Test
    void renameLegacyQuestionTitleAddsUtcDatePrefixFromCreatedAt() {
        authenticate(7L, "yuy", "USER");
        ConsultSession existing = session("own", "7");
        existing.setQuestionTitle("旧标题");
        existing.setCreatedAt(1_775_347_200_000L);
        when(sessionRepo.findById("own")).thenReturn(Optional.of(existing));

        ConsultSession updated = service.renameQuestionTitle("own", "新标题");

        assertThat(updated.getQuestionTitle()).isEqualTo("260405-新标题");
        verify(sessionRepo).updateQuestionTitle("own", "260405-新标题");
    }

    @Test
    void bindsDevSessionOnlyOnce() {
        authenticate(7L, "yuy", "USER");
        ConsultSession existing = session("own", "7");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(existing));
        when(sessionRepo.existsOtherByDevSessionId("own", "dev-1")).thenReturn(false);
        when(sessionRepo.bindDevSessionIdIfAbsent("own", "dev-1")).thenReturn(1);

        ConsultSession updated = service.linkDevSession("own", "dev-1");

        assertThat(updated.getDevSessionId()).isEqualTo("dev-1");
        verify(sessionRepo).bindDevSessionIdIfAbsent("own", "dev-1");
    }

    @Test
    void repeatedSameDevSessionBindingIsIdempotent() {
        authenticate(7L, "yuy", "USER");
        ConsultSession existing = session("own", "7");
        existing.setDevSessionId("dev-1");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(existing));
        when(sessionRepo.existsOtherByDevSessionId("own", "dev-1")).thenReturn(false);

        assertThat(service.linkDevSession("own", "dev-1")).isSameAs(existing);
        verify(sessionRepo, never()).bindDevSessionIdIfAbsent("own", "dev-1");
    }

    @Test
    void rejectsChangingExistingDevSessionBinding() {
        authenticate(7L, "yuy", "USER");
        ConsultSession existing = session("own", "7");
        existing.setDevSessionId("dev-1");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(existing));
        when(sessionRepo.existsOtherByDevSessionId("own", "dev-2")).thenReturn(false);

        assertThatThrownBy(() -> service.linkDevSession("own", "dev-2"))
                .isInstanceOf(ResponseStatusException.class)
                .satisfies(error -> assertThat(((ResponseStatusException) error).getStatusCode().value())
                        .isEqualTo(409));
        verify(sessionRepo, never()).bindDevSessionIdIfAbsent("own", "dev-2");
    }

    @Test
    void rejectsDevSessionAlreadyOwnedByAnotherConsult() {
        authenticate(7L, "yuy", "USER");
        ConsultSession existing = session("own", "7");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(existing));
        when(sessionRepo.existsOtherByDevSessionId("own", "dev-1")).thenReturn(true);

        assertThatThrownBy(() -> service.linkDevSession("own", "dev-1"))
                .isInstanceOf(ResponseStatusException.class)
                .satisfies(error -> assertThat(((ResponseStatusException) error).getStatusCode().value())
                        .isEqualTo(409));
        verify(sessionRepo, never()).bindDevSessionIdIfAbsent("own", "dev-1");
    }

    @Test
    void mapsConcurrentDuplicateBindingToConflict() {
        authenticate(7L, "yuy", "USER");
        ConsultSession existing = session("own", "7");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(existing));
        when(sessionRepo.existsOtherByDevSessionId("own", "dev-1")).thenReturn(false);
        when(sessionRepo.bindDevSessionIdIfAbsent("own", "dev-1"))
                .thenThrow(new DuplicateKeyException("duplicate"));

        assertThatThrownBy(() -> service.linkDevSession("own", "dev-1"))
                .isInstanceOf(ResponseStatusException.class)
                .satisfies(error -> assertThat(((ResponseStatusException) error).getStatusCode().value())
                        .isEqualTo(409));
    }

    @Test
    void rejectsTurnsFromAnotherDevSession() {
        authenticate(7L, "yuy", "USER");
        ConsultSession existing = session("own", "7");
        existing.setDevSessionId("dev-1");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(existing));
        ArchiveRequest request = new ArchiveRequest("dev-2", null, null, List.of());

        assertThatThrownBy(() -> service.syncTurns("own", request))
                .isInstanceOf(ResponseStatusException.class)
                .satisfies(error -> assertThat(((ResponseStatusException) error).getStatusCode().value())
                        .isEqualTo(409));
        verify(turnRepo, never()).deleteBySession("own");
    }

    private static void authenticate(long userId, String username, String role) {
        AuthContext.set(new AuthPrincipal(
                userId, username, List.of(role), List.of(), "jti", System.currentTimeMillis() + 60_000));
    }

    @Test
    void syncPreservesOriginalMessageTimeAndLegacyTimeInsteadOfRefreshTime() throws Exception {
        authenticate(7L, "yuy", "USER");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(session("own", "7")));
        var previous = com.exceptioncoder.toolbox.foreconsult.domain.ConsultTurn.builder()
                .turnIndex(2).question("旧客户端问题").createdAt(1700000000000L).build();
        when(turnRepo.findBySession("own")).thenReturn(List.of(previous));
        var request = new com.fasterxml.jackson.databind.ObjectMapper().readValue("""
                {"turns":[
                  {"turnIndex":1,"question":"税费问题","answer":"待核实","createdAt":1794477428094},
                  {"turnIndex":2,"question":"旧客户端问题","answer":"已补充"},
                  {"turnIndex":3,"question":"异常时间","createdAt":9223372036854775807}
                ]}
                """, ArchiveRequest.class);
        long before = System.currentTimeMillis();
        service.syncTurns("own", request);
        var saved = ArgumentCaptor.forClass(com.exceptioncoder.toolbox.foreconsult.domain.ConsultTurn.class);
        verify(turnRepo, org.mockito.Mockito.times(3)).insert(saved.capture());
        assertThat(saved.getAllValues().get(0).getCreatedAt()).isEqualTo(1794477428094L);
        assertThat(saved.getAllValues().get(1).getCreatedAt()).isEqualTo(1700000000000L);
        assertThat(saved.getAllValues().get(2).getCreatedAt()).isBetween(before, System.currentTimeMillis());
    }

    @Test
    void refreshPreservesOmittedImagesOnlyForTheSameMessage() throws Exception {
        authenticate(7L, "yuy", "USER");
        when(sessionRepo.findById("own")).thenReturn(Optional.of(session("own", "7")));
        String savedImages = """
                [{"name":"订单.png","path":"/sample/.kai-chat-attachments/dev/receipt.png","mime":"image/png"}]
                """.strip();
        var previous = List.of(1, 2, 3, 4).stream()
                .map(index -> ConsultTurn.builder().turnIndex(index).createdAt(1000L + index)
                        .question("见图").attachments(savedImages).build()).toList();
        when(turnRepo.findBySession("own")).thenReturn(previous);
        var request = new com.fasterxml.jackson.databind.ObjectMapper().readValue("""
                {"turns":[
                  {"turnIndex":1,"question":"见图","createdAt":1001},
                  {"turnIndex":2,"question":"见图","createdAt":2002},
                  {"turnIndex":3,"question":"另一条","createdAt":1003},
                  {"turnIndex":4,"question":"见图","createdAt":1004,"attachments":[]}
                ]}
                """, ArchiveRequest.class);
        service.syncTurns("own", request);
        var saved = ArgumentCaptor.forClass(ConsultTurn.class);
        verify(turnRepo, org.mockito.Mockito.times(4)).insert(saved.capture());
        assertThat(saved.getAllValues()).extracting(ConsultTurn::getAttachments)
                .containsExactly(savedImages, null, null, null);
    }

    private static ConsultSession session(String sessionId, String userId) {
        return ConsultSession.builder()
                .sessionId(sessionId)
                .userId(userId)
                .systemName("ERP")
                .systemSourcePath("D:\\erp")
                .archiveStatus("PENDING")
                .createdAt(System.currentTimeMillis())
                .build();
    }
}
