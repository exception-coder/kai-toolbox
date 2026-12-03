package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import com.exceptioncoder.toolbox.common.auth.web.AuthenticatedHandshakeInterceptor;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.web.socket.WebSocketSession;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** 会话访问策略测试。 */
class ClaudeChatSessionAccessPolicyTest {

    private final ClaudeChatSessionRepository repository = mock(ClaudeChatSessionRepository.class);
    private final ClaudeChatSessionAccessPolicy policy = new ClaudeChatSessionAccessPolicy(repository);

    @AfterEach
    void clearAuthContext() {
        AuthContext.clear();
    }

    @Test
    void collaboratorCanInteractOnlyWithTheGrantedSessionAndLosesAccessOnRevoke() {
        var sharing = mock(com.exceptioncoder.toolbox.claudechat.repository.SessionSharingRepository.class);
        org.springframework.test.util.ReflectionTestUtils.setField(policy, "sharing", sharing);
        var shared = ClaudeChatSession.builder().id("session-1").userId(7L).build();
        when(repository.findById("session-1")).thenReturn(Optional.of(shared));
        var socket = socketFor(8L);
        when(socket.getUri()).thenReturn(java.net.URI.create("ws://localhost/api/claude-chat/collaboration/ws?session_id=session-1"));
        AuthContext.set(new AuthPrincipal(8L, "recipient", List.of("USER"), List.of(), "jti", Long.MAX_VALUE));
        when(sharing.canCollaborate("session-1", 8L)).thenReturn(true);
        assertThat(policy.canAccess(socket, "session-1")).isTrue();
        assertThat(policy.canAccess(socket, "elsewhere")).isFalse();
        assertThat(policy.canInteractCurrentUser(shared)).isTrue();
        assertThat(policy.canAccessCurrentUser(shared)).isFalse();
        when(sharing.canCollaborate("session-1", 8L)).thenReturn(false);
        assertThat(policy.canAccess(socket, "session-1")).isFalse();
        assertThat(policy.canInteractCurrentUser(shared)).isFalse();
        assertThat(policy.canAccess(socketFor(7L), "session-1")).isTrue();
    }

    @Test
    void allowsOwnerAndRejectsAnotherUser() {
        when(repository.findById("session-1"))
                .thenReturn(Optional.of(ClaudeChatSession.builder().id("session-1").userId(7L).build()));

        assertThat(policy.canAccess(socketFor(7L), "session-1")).isTrue();
        assertThat(policy.canAccess(socketFor(8L), "session-1")).isFalse();
    }

    @Test
    void rejectsLegacyOwnerlessSessionWhenAuthenticationIsEnabled() {
        when(repository.findById("legacy"))
                .thenReturn(Optional.of(ClaudeChatSession.builder().id("legacy").build()));

        assertThat(policy.canAccess(socketFor(8L), "legacy")).isFalse();
    }

    @Test
    void claimsLegacyOwnerlessSessionForAuthenticatedWrite() {
        AuthContext.set(new AuthPrincipal(8L, "owner", List.of("USER"), List.of(), "jti", 1L));
        when(repository.findById("legacy"))
                .thenReturn(Optional.of(ClaudeChatSession.builder().id("legacy").build()));
        when(repository.claimOwnerIfUnassigned("legacy", 8L)).thenReturn(true);

        assertThat(policy.canAccessOrClaimCurrentUser("legacy")).isTrue();
        verify(repository).claimOwnerIfUnassigned("legacy", 8L);
    }

    @Test
    void doesNotClaimLegacySessionForUnauthenticatedLocalAccess() {
        when(repository.findById("legacy"))
                .thenReturn(Optional.of(ClaudeChatSession.builder().id("legacy").build()));

        assertThat(policy.canAccessOrClaimCurrentUser("legacy")).isTrue();
        verify(repository, never()).claimOwnerIfUnassigned("legacy", 8L);
    }

    @Test
    void rejectsClaimWhenAnotherUserWinsTheRace() {
        AuthContext.set(new AuthPrincipal(8L, "owner", List.of("USER"), List.of(), "jti", 1L));
        ClaudeChatSession ownerless = ClaudeChatSession.builder().id("legacy").build();
        ClaudeChatSession claimed = ClaudeChatSession.builder().id("legacy").userId(9L).build();
        when(repository.findById("legacy")).thenReturn(Optional.of(ownerless), Optional.of(claimed));
        when(repository.claimOwnerIfUnassigned("legacy", 8L)).thenReturn(false);

        assertThat(policy.canAccessOrClaimCurrentUser("legacy")).isFalse();
    }

    @Test
    void allowsAdminToAccessLegacyOwnerlessSession() {
        when(repository.findById("legacy"))
                .thenReturn(Optional.of(ClaudeChatSession.builder().id("legacy").build()));

        assertThat(policy.canAccess(socketFor(2L, List.of("ADMIN", "USER")), "legacy")).isTrue();
    }

    @Test
    void allowsAdminToAccessAnotherUsersSessionOverWebSocket() {
        when(repository.findById("foreign"))
                .thenReturn(Optional.of(ClaudeChatSession.builder().id("foreign").userId(7L).build()));

        assertThat(policy.canAccess(socketFor(2L, List.of("ADMIN")), "foreign")).isTrue();
    }

    @Test
    void consultVoiceRequiresTheOwnerAndExactBoundSessionEvenForAdmins() {
        when(repository.findById("speakers-session")).thenReturn(Optional.of(
                ClaudeChatSession.builder().id("speakers-session").userId(7L).build()));
        when(repository.findById("admin-session")).thenReturn(Optional.of(
                ClaudeChatSession.builder().id("admin-session").userId(2L).build()));
        var speaker = socketFor(7L);
        var admin = socketFor(2L, List.of("ADMIN"));

        assertThat(policy.canAccess(admin, "speakers-session")).isTrue();
        assertThat(policy.canStartConsultVoice(admin, "speakers-session", "speakers-session")).isFalse();
        assertThat(policy.canStartConsultVoice(speaker, "admin-session", "admin-session")).isFalse();
        assertThat(policy.canStartConsultVoice(speaker, "speakers-session", "admin-session")).isFalse();
        assertThat(policy.canStartConsultVoice(speaker, "speakers-session", null)).isFalse();
        assertThat(policy.canStartConsultVoice(speaker, "speakers-session", "speakers-session")).isTrue();
        assertThat(policy.canStartConsultVoice(admin, "admin-session", "admin-session")).isTrue();
    }

    @Test
    void allowsAdminToAccessAnotherUsersSessionOverHttp() {
        AuthContext.set(new AuthPrincipal(2L, "admin", List.of("ADMIN"), List.of(), "jti", 1L));
        when(repository.findById("foreign"))
                .thenReturn(Optional.of(ClaudeChatSession.builder().id("foreign").userId(7L).build()));

        assertThat(policy.canAccessCurrentUser("foreign")).isTrue();
    }

    @Test
    void checksAlreadyLoadedSessionWithoutAnotherRepositoryQuery() {
        ClaudeChatSession own = ClaudeChatSession.builder().id("own").userId(7L).build();
        ClaudeChatSession foreign = ClaudeChatSession.builder().id("foreign").userId(8L).build();
        AuthContext.set(new AuthPrincipal(7L, "owner", List.of("USER"), List.of(), "jti", 1L));

        assertThat(policy.canAccessCurrentUser(own)).isTrue();
        assertThat(policy.canAccessCurrentUser(foreign)).isFalse();
        verify(repository, never()).findById("own");
        verify(repository, never()).findById("foreign");
    }

    @Test
    void rejectsProjectOperationWhenProjectContainsAnotherUsersSession() {
        AuthContext.set(new AuthPrincipal(7L, "owner", List.of("USER"), List.of(), "jti", 1L));
        when(repository.findByGroupName("ERP")).thenReturn(List.of(
                ClaudeChatSession.builder().id("own").userId(7L).build(),
                ClaudeChatSession.builder().id("foreign").userId(8L).build()));

        assertThat(policy.canAccessProjectCurrentUser("ERP")).isFalse();
    }

    @Test
    void allowsAdminToOperateProjectContainingAnotherUsersSession() {
        AuthContext.set(new AuthPrincipal(2L, "admin", List.of("ADMIN"), List.of(), "jti", 1L));
        when(repository.findByGroupName("ERP")).thenReturn(List.of(
                ClaudeChatSession.builder().id("foreign").userId(8L).build()));

        assertThat(policy.canAccessProjectCurrentUser("ERP")).isTrue();
    }

    private WebSocketSession socketFor(long userId) {
        return socketFor(userId, List.of("USER"));
    }

    private WebSocketSession socketFor(long userId, List<String> roles) {
        WebSocketSession socket = mock(WebSocketSession.class);
        AuthPrincipal principal = new AuthPrincipal(userId, "user", roles, List.of(), "jti", 1L);
        when(socket.getAttributes()).thenReturn(Map.of(
                AuthenticatedHandshakeInterceptor.AUTH_PRINCIPAL_ATTRIBUTE, principal));
        return socket;
    }
}
