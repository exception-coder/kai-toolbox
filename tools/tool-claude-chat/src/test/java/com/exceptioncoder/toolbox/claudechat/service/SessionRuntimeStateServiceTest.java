package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.api.dto.SessionRuntimeStateView;
import com.exceptioncoder.toolbox.claudechat.api.dto.NativeSessionStatus;
import com.exceptioncoder.toolbox.claudechat.api.dto.TurnFailure;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.domain.SessionStatus;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

/** 验证全链路状态聚合与发送门禁。 */
class SessionRuntimeStateServiceTest {

    private static final long NOW = 10_000L;

    @Test
    void consultationPreparationRemainsActiveWithoutClaimingTheEngineHasStarted() {
        var repository = org.mockito.Mockito.mock(ClaudeChatSessionRepository.class);
        var transport = org.mockito.Mockito.mock(SidecarClient.class);
        var service = new SessionRuntimeStateService(repository, transport);
        var stored = ClaudeChatSession.builder().id("consult-1").cwd("D:/workspace")
                .status(SessionStatus.IDLE).build();
        org.mockito.Mockito.when(repository.findById("consult-1")).thenReturn(java.util.Optional.of(stored));
        org.mockito.Mockito.when(transport.isConnected()).thenReturn(true);
        service.observeBackend("consult-1", SessionStatus.IDLE, null, false, 0, 1);
        service.observeSidecarTerminal("consult-1", 0);
        service.beginConsultPreparation("consult-1");
        service.observeBackend("consult-1", SessionStatus.IDLE, null, false, 0, 1);

        var snapshot = service.inspect("consult-1").orElseThrow();
        assertThat(snapshot.effectiveStatus()).isEqualTo("RUNNING");
        assertThat(snapshot.phase()).isEqualTo("preparing");
        assertThat(snapshot.sidecarActive()).isNull();
        assertThat(snapshot.canSend()).isFalse();
        assertThat(snapshot.canInterrupt()).isFalse();
        assertThat(service.canReload("consult-1").allowed()).isFalse();
        assertThat(service.canReleaseQueue("consult-1").code()).isEqualTo("CONSULT_PREPARING");
        org.mockito.Mockito.verify(transport, org.mockito.Mockito.never()).querySessionState(
                org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.anyLong());

        service.endConsultPreparation("consult-1");
        assertThat(service.canReleaseQueue("consult-1").allowed()).isTrue();
        service.beginConsultPreparation("consult-1");
        service.forget("consult-1");
        assertThat(service.inspect("consult-1").orElseThrow().phase()).isNotEqualTo("preparing");
        org.mockito.Mockito.when(transport.querySessionState(org.mockito.ArgumentMatchers.eq("consult-1"),
                org.mockito.ArgumentMatchers.isNull(), org.mockito.ArgumentMatchers.anyLong())).thenAnswer(call -> {
                    service.beginConsultPreparation("consult-1");
                    return java.util.Optional.empty();
                });
        assertThat(service.inspect("consult-1").orElseThrow().phase()).isEqualTo("preparing");
    }

    @Test
    void failedLiveProbeInvalidatesPreviouslyIdleSnapshot() {
        var repository = org.mockito.Mockito.mock(ClaudeChatSessionRepository.class);
        var transport = org.mockito.Mockito.mock(SidecarClient.class);
        var service = new SessionRuntimeStateService(repository, transport);
        var stored = ClaudeChatSession.builder().id("session-1").cwd("D:/workspace")
                .status(SessionStatus.IDLE).build();
        org.mockito.Mockito.when(repository.findById("session-1")).thenReturn(java.util.Optional.of(stored));
        org.mockito.Mockito.when(transport.isConnected()).thenReturn(true);
        service.observeBackend("session-1", SessionStatus.IDLE, null, false, 0, 1);
        service.observeSidecarTerminal("session-1", 0);
        assertThat(service.canReleaseQueue("session-1").allowed()).isTrue();
        org.mockito.Mockito.when(transport.querySessionState(org.mockito.ArgumentMatchers.eq("session-1"),
                org.mockito.ArgumentMatchers.isNull(), org.mockito.ArgumentMatchers.anyLong()))
                .thenReturn(java.util.Optional.empty());
        service.inspect("session-1");
        assertThat(service.canReleaseQueue("session-1").allowed()).isFalse();
        assertThat(service.canReleaseQueue("session-1").code()).isEqualTo("SIDECAR_UNREACHABLE");

        service.observeSidecarTerminal("session-1", 0);
        org.mockito.Mockito.when(transport.querySessionState(org.mockito.ArgumentMatchers.eq("session-1"),
                org.mockito.ArgumentMatchers.isNull(), org.mockito.ArgumentMatchers.anyLong())).thenAnswer(call -> {
                    service.observeSidecarTerminal("session-1", 0);
                    return java.util.Optional.empty();
                });
        assertThat(service.inspect("session-1").orElseThrow().canSend()).isFalse();
        assertThat(service.canReleaseQueue("session-1").allowed()).isTrue();
    }

    @Test
    void nativeStatesDescribeActiveWorkWithoutReleasingSendGate() {
        var expected = java.util.Map.of("idle", "FINALIZING", "awaitingInput", "AWAITING_INPUT",
                "awaitingApproval", "AWAITING_DECISION", "requiresAction", "AWAITING_DECISION",
                "retrying", "RETRYING", "failed", "ENGINE_UNAVAILABLE", "unavailable", "ENGINE_UNAVAILABLE");
        expected.forEach((nativeState, effective) -> {
            var observation = new SessionRuntimeStateService.SidecarObservation(true, true, false, 0,
                    "turn-1", "working", "running", NOW,
                    new NativeSessionStatus("codex", nativeState, "turn-1", 2, 5, 1000L));
            var result = assess(SessionStatus.RUNNING, SessionStatus.RUNNING, "turn-1", observation);
            assertThat(result.effectiveStatus()).isEqualTo(effective);
            assertThat(result.canSend()).isFalse();
            assertThat(result.canInterrupt()).isTrue();
        });
        var awaitingAnswer = new SessionRuntimeStateService.SidecarObservation(true, true, true, 0,
                "turn-1", "working", "waiting", NOW,
                new NativeSessionStatus("codex", "awaitingInput", "turn-1", null, null, null));
        var answer = assess(SessionStatus.RUNNING, SessionStatus.RUNNING, "turn-1", awaitingAnswer);
        assertThat(answer.effectiveStatus()).isEqualTo("AWAITING_INPUT");
        assertThat(answer.canSend()).isFalse();
    }

    @Test
    void nativeEvidenceRejectsOtherTurnsAndUntrustedCodes() throws Exception {
        var mapper = new ObjectMapper();
        var node = mapper.readTree("""
                {"source":"claude","state":"retrying","turnId":"old","attempt":2,"maxAttempts":5}
                """);
        assertThat(NativeSessionStatus.read(node, "current")).isNull();
        assertThat(NativeSessionStatus.read(node, null)).isNull();
        assertThat(NativeSessionStatus.read(node, "old").attempt()).isEqualTo(2);
        var failure = mapper.readTree("""
                {"category":"authentication","code":"secret token in error prose"}
                """);
        assertThat(TurnFailure.read(failure, "error")).isEqualTo(new TurnFailure("authentication", null));
        assertThat(TurnFailure.read(failure, "interrupted")).isNull();
        assertThat(TurnFailure.read(null, "error").category()).isEqualTo("unknown");
        assertThat(ClaudeChatService.queueReleaseAllowed(mapper.readTree("""
                {"stopReason":"error","queueReleaseSafe":true,"failure":{"category":"quota"}}
                """))).isFalse();
    }

    @Test
    void shouldDetectGhostRunningWhenSidecarAlreadyStopped() {
        SessionRuntimeStateView state = assess(SessionStatus.RUNNING, SessionStatus.RUNNING, "turn-1",
                sidecar(false, null));

        assertThat(state.consistency()).isEqualTo("GHOST_RUNNING");
        assertThat(state.effectiveStatus()).isEqualTo("IDLE");
        assertThat(state.canSend()).isFalse();
        assertThat(state.canInterrupt()).isTrue();
    }

    @Test
    void shouldDetectBackendStateLossWhenSidecarStillRuns() {
        SessionRuntimeStateView state = assess(SessionStatus.IDLE, SessionStatus.IDLE, null,
                sidecar(true, "turn-sidecar"));

        assertThat(state.consistency()).isEqualTo("BACKEND_STATE_LOST");
        assertThat(state.effectiveStatus()).isEqualTo("RUNNING");
        assertThat(state.canSend()).isFalse();
    }

    @Test
    void shouldAllowSendOnlyForFreshConsistentIdleState() {
        SessionRuntimeStateView state = assess(SessionStatus.IDLE, SessionStatus.IDLE, null,
                sidecar(false, null));

        assertThat(state.consistency()).isEqualTo("CONSISTENT");
        assertThat(state.effectiveStatus()).isEqualTo("IDLE");
        assertThat(state.canSend()).isTrue();
        assertThat(state.canInterrupt()).isFalse();
    }

    @Test
    void shouldRejectTurnMismatch() {
        SessionRuntimeStateView state = assess(SessionStatus.RUNNING, SessionStatus.RUNNING, "turn-java",
                sidecar(true, "turn-sidecar"));

        assertThat(state.consistency()).isEqualTo("TURN_MISMATCH");
        assertThat(state.canSend()).isFalse();
    }

    @Test
    void shouldKeepQueueBlockedWhileBackgroundTasksRemain() {
        SessionRuntimeStateService.SidecarObservation sidecar =
                new SessionRuntimeStateService.SidecarObservation(
                        true, false, false, 2, null, null, "idle", NOW);
        SessionRuntimeStateView state = assess(SessionStatus.IDLE, SessionStatus.IDLE, null, sidecar);

        assertThat(state.effectiveStatus()).isEqualTo("BACKGROUND_RUNNING");
        assertThat(state.canSend()).isFalse();
    }

    @Test
    void shouldRequireRecoveryBeforeSendingFromInterruptedState() {
        SessionRuntimeStateView state = assess(SessionStatus.INTERRUPTED, SessionStatus.INTERRUPTED, null,
                sidecar(false, null));
        assertThat(state.consistency()).isEqualTo("RECOVERABLE_INTERRUPTED");
        assertThat(state.canSend()).isFalse();
        assertThat(state.recommendedAction()).contains("恢复");
    }

    @Test
    void shouldNeverRecoverUnsafeInterruptedSnapshots() {
        var unsafe = java.util.List.of(
                sidecar(true, "old-turn"),
                new SessionRuntimeStateService.SidecarObservation(true, false, true, 0, null, null, "idle", NOW),
                new SessionRuntimeStateService.SidecarObservation(true, false, false, 1, null, null, "idle", NOW),
                new SessionRuntimeStateService.SidecarObservation(false, false, false, 0, null, null, "idle", NOW),
                new SessionRuntimeStateService.SidecarObservation(true, false, false, 0, null, null, "idle", -1));
        for (var snapshot : unsafe) {
            SessionRuntimeStateView state = assess(SessionStatus.INTERRUPTED, SessionStatus.INTERRUPTED,
                    null, snapshot);
            assertThat(state.consistency()).isNotEqualTo("RECOVERABLE_INTERRUPTED");
            assertThat(state.canSend()).isFalse();
        }
        assertThat(assess(SessionStatus.INTERRUPTED, SessionStatus.INTERRUPTED, null, null).canSend()).isFalse();
    }

    @Test
    void shouldRejectRecoveryWhenPersistenceDrifts() {
        assertThat(assess(SessionStatus.INTERRUPTED, SessionStatus.IDLE, null, sidecar(false, null))
                .consistency()).isEqualTo("PERSISTENCE_DRIFT");
    }

    @Test
    void shouldRequireExplicitReloadWhenSidecarSessionIsMissing() {
        var missing = new SessionRuntimeStateService.SidecarObservation(
                false, false, false, 0, null, null, "unknown", NOW);
        var state = assess(SessionStatus.INTERRUPTED, SessionStatus.INTERRUPTED, null, missing);
        assertThat(state.consistency()).isEqualTo("RESTORABLE_SESSION_MISSING");
        assertThat(state.canSend()).isFalse();
    }

    @Test
    void shouldBlockRecoveryWhileBackendStillHasPendingWork() {
        var stored = ClaudeChatSession.builder().id("session-1").cwd("D:/workspace")
                .status(SessionStatus.INTERRUPTED).build();
        for (var backend : java.util.List.of(
                new SessionRuntimeStateService.BackendObservation(SessionStatus.INTERRUPTED,
                        null, true, 0, 1, NOW),
                new SessionRuntimeStateService.BackendObservation(SessionStatus.INTERRUPTED,
                        null, false, 1, 1, NOW))) {
            var state = SessionRuntimeStateService.assess(stored, backend, true, sidecar(false, null), NOW);
            assertThat(state.consistency()).isNotEqualTo("RECOVERABLE_INTERRUPTED");
            assertThat(state.canSend()).isFalse();
            assertThat(state.recommendedAction()).contains("清理");
        }
    }

    private static SessionRuntimeStateView assess(SessionStatus persisted, SessionStatus backendStatus,
                                                  String backendTurnId,
                                                  SessionRuntimeStateService.SidecarObservation sidecar) {
        ClaudeChatSession stored = ClaudeChatSession.builder()
                .id("session-1")
                .cwd("D:/workspace")
                .status(persisted)
                .startedAt(1L)
                .lastSeenAt(1L)
                .build();
        SessionRuntimeStateService.BackendObservation backend =
                new SessionRuntimeStateService.BackendObservation(
                        backendStatus, backendTurnId, false, 0, 1, NOW);
        return SessionRuntimeStateService.assess(stored, backend, true, sidecar, NOW);
    }

    private static SessionRuntimeStateService.SidecarObservation sidecar(boolean active, String turnId) {
        return new SessionRuntimeStateService.SidecarObservation(
                true, active, false, 0, turnId, active ? "working" : null,
                active ? "running" : "idle", NOW);
    }
}
