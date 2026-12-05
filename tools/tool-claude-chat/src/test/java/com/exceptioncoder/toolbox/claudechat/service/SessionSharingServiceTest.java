package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.claudechat.repository.SessionSharingRepository;
import com.exceptioncoder.toolbox.common.auth.domain.AuthUser;
import com.exceptioncoder.toolbox.common.auth.repository.AuthUserRepository;
import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.Optional;
import java.util.Set;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class SessionSharingServiceTest {
    private final ClaudeChatSessionRepository sessions = mock(ClaudeChatSessionRepository.class);
    private final SessionSharingRepository shares = mock(SessionSharingRepository.class);
    private final AuthUserRepository users = mock(AuthUserRepository.class);
    private final ClaudeChatSessionAccessPolicy access = new ClaudeChatSessionAccessPolicy(sessions);
    @SuppressWarnings("unchecked")
    private final ObjectProvider<AuthUserRepository> provider = mock(ObjectProvider.class);
    private final SessionSharingService service = new SessionSharingService(sessions, shares, access, provider);
    private final ClaudeChatSession session = ClaudeChatSession.builder().id("one").userId(7L).cwd(".")
            .title("会话").engine("codex").authToken("never-expose").sdkSessionId("native-secret").build();

    @BeforeEach
    void setup() {
        when(provider.getIfAvailable()).thenReturn(users);
        when(sessions.findById("one")).thenReturn(Optional.of(session));
        for (long id : List.of(7L, 8L, 9L)) {
            when(users.findById(id)).thenReturn(Optional.of(AuthUser.builder().id(id).enabled(true).build()));
        }
    }

    @AfterEach
    void cleanup() { AuthContext.clear(); }

    @Test
    void countsOneLeasePerAccountAndDropsExpiredAndRevokedViewers() {
        var presence = new SharedSessionPresence();
        assertThat(presence.touch("one", 7, 0)).containsExactly(7L);
        assertThat(presence.touch("one", 7, 10_000)).containsExactly(7L);
        assertThat(presence.touch("one", 8, 31_000)).containsExactly(7L, 8L);
        assertThat(presence.touch("two", 7, 40_000)).containsExactly(7L);
        assertThat(presence.touch("one", 8, 45_000)).containsExactly(8L);
        presence.revoke(new SessionSharingService.SharedAccessRevoked("one", 8));
        assertThat(presence.touch("one", 7, 45_001)).containsExactly(7L);
    }

    @Test
    void checksTheCurrentShareBeforeReturningOnlineAccounts() {
        org.springframework.test.util.ReflectionTestUtils.setField(service, "presence", new SharedSessionPresence());
        login(8, "USER");
        assertThatThrownBy(() -> service.heartbeat("one")).isInstanceOf(ResponseStatusException.class);
        verify(shares, never()).onlineAccounts(anyString(), anyLong(), anyList());
        when(shares.contains("one", 8)).thenReturn(true);
        when(shares.onlineAccounts("one", 7, List.of(8L))).thenReturn(
                List.of(new SessionSharingRepository.OnlineAccount(8, "同事", "COLLABORATOR")));
        assertThat(service.heartbeat("one")).containsExactly(
                new SessionSharingService.PresentMember(8, "同事", "COLLABORATOR"));
    }

    @Test
    void projectsDistinguishSameTitlesAndOnlyResolveAfterAuthorization() {
        var catalog = mock(com.exceptioncoder.toolbox.common.project.ProjectCatalog.class);
        org.springframework.test.util.ReflectionTestUtils.setField(service, "projectCatalog", catalog);
        var base = java.nio.file.Path.of(".").toAbsolutePath().normalize();
        session.setCwd(base.resolve("alpha/frontend").toString());
        var other = ClaudeChatSession.builder().id("two").userId(7L).title("会话")
                .cwd(base.resolve("beta").toString()).build();
        when(catalog.list(false)).thenReturn(List.of(
                new com.exceptioncoder.toolbox.common.project.ProjectCatalog.Entry("a", null, "主工程甲", base.resolve("alpha").toString(), null, true, false, "registered"),
                new com.exceptioncoder.toolbox.common.project.ProjectCatalog.Entry("b", null, "主工程乙", base.resolve("beta").toString(), null, true, false, "registered")));
        login(8, "USER");
        when(shares.contains("one", 8)).thenReturn(true);
        when(shares.sharedSessions(8)).thenReturn(List.of("one", "two"));
        when(sessions.findByIds(List.of("one", "two"))).thenReturn(List.of(session, other));
        assertThat(service.sharedWithMe()).extracting(SessionSharingService.SharedSession::projectName)
                .containsExactly("主工程甲", "主工程乙");
        assertThat(service.view("one").projectName()).isEqualTo("主工程甲");
        clearInvocations(catalog);
        when(shares.contains("one", 8)).thenReturn(false);
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
        verifyNoInteractions(catalog);
    }

    @Test
    void defaultTitleMatchesOriginalSessionWithoutExposingItsPath() {
        login(8, "USER");
        when(shares.contains("one", 8)).thenReturn(true);
        session.setTitle("  ");
        session.setCwd("D:\\private\\yoooni-agent\\");
        assertThat(service.view("one").title()).isEqualTo("yoooni-agent");
        assertThat(service.view("one").projectName()).isNull();
        session.setTitle("新的会话名");
        assertThat(service.view("one").title()).isEqualTo("新的会话名");
    }

    @Test
    void unavailableProjectCatalogDoesNotBlockAnAuthorizedHistoricalSession() {
        var catalog = mock(com.exceptioncoder.toolbox.common.project.ProjectCatalog.class);
        org.springframework.test.util.ReflectionTestUtils.setField(service, "projectCatalog", catalog);
        when(catalog.list(false)).thenThrow(new IllegalStateException("目录暂不可读"));
        login(8, "USER");
        when(shares.contains("one", 8)).thenReturn(true);
        var view = service.view("one");
        assertThat(view.title()).isEqualTo("会话");
        assertThat(view.projectName()).isNull();
    }

    private void login(long id, String role) {
        AuthContext.set(new AuthPrincipal(id, "user", List.of(role), List.of(), "jti", Long.MAX_VALUE));
    }

    @Test
    void activeShareStatusIsOnlyVisibleToAuthorizedManagers() {
        var visible = List.of(session);
        assertThat(service.activeSharesForManagers(visible)).isEmpty();
        verify(shares, never()).activeSharedSessionIds();
        when(shares.activeSharedSessionIds()).thenReturn(Set.of("one", "out-of-scope"));
        login(7, "USER");
        assertThat(service.activeSharesForManagers(visible)).containsExactly("one");
        login(8, "USER");
        assertThat(service.activeSharesForManagers(visible)).isEmpty();
        login(9, "ADMIN");
        assertThat(service.activeSharesForManagers(visible)).containsExactly("one");
        when(users.findById(9L)).thenReturn(Optional.of(AuthUser.builder().id(9L).enabled(false).build()));
        assertThat(service.activeSharesForManagers(visible)).isEmpty();
    }

    @Test
    void ownerAndAdminManageButReaderAndThirdPersonCannot() {
        login(7, "USER");
        when(shares.contains("one", 8)).thenReturn(true);
        service.grant("one", 8);
        verify(shares).grant("one", 8, 7, null);
        login(9, "ADMIN");
        service.revoke("one", 8);
        verify(shares).revoke("one", 8);
        login(8, "USER");
        assertThatThrownBy(() -> service.recipients("one", "严伟")).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> service.grant("one", 9)).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> service.revoke("one", 8)).isInstanceOf(ResponseStatusException.class);
        login(9, "USER");
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
    }

    @Test
    void grantOnlyPermitsProjectionNotOriginalHttpOrWebsocketOwnership() {
        login(8, "USER");
        when(shares.contains("one", 8)).thenReturn(true);
        assertThat(service.view("one").title()).isEqualTo("会话");
        assertThat(access.canAccessCurrentUser("one")).isFalse();
        assertThat(access.canAccessOrClaimCurrentUser("one")).isFalse();
        var socket = mock(org.springframework.web.socket.WebSocketSession.class);
        when(socket.getAttributes()).thenReturn(java.util.Map.of(
                com.exceptioncoder.toolbox.common.auth.web.AuthenticatedHandshakeInterceptor.AUTH_PRINCIPAL_ATTRIBUTE,
                AuthContext.current().orElseThrow()));
        assertThat(access.canAccess(socket, "one")).isFalse();
        when(shares.contains("one", 8)).thenReturn(false);
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
    }

    @Test
    void deniesAnonymousDisabledDeletedOwnerlessAndSpecialSessions() {
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
        login(8, "USER");
        when(shares.contains("one", 8)).thenReturn(true);
        when(users.findById(8)).thenReturn(Optional.of(AuthUser.builder().enabled(false).build()));
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
        when(users.findById(8)).thenReturn(Optional.empty());
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
        login(7, "USER");
        session.setUserId(null);
        assertThatThrownBy(() -> service.grant("one", 9)).isInstanceOf(ResponseStatusException.class);
        session.setUserId(7L);
        session.setExecutionPolicy(SessionExecutionPolicy.CONSULT_READONLY);
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
        when(sessions.findById("one")).thenReturn(Optional.empty());
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
    }

    @Test
    void excludedProjectBlocksSharingAndReading() {
        var projectAccess = mock(com.exceptioncoder.toolbox.common.project.ProjectAccess.class);
        org.springframework.test.util.ReflectionTestUtils.setField(access, "projectAccess", projectAccess);
        when(projectAccess.allowed(any())).thenReturn(false);
        doThrow(new IllegalArgumentException("excluded")).when(projectAccess).requireAllowed(any());
        login(7, "USER");
        assertThatThrownBy(() -> service.grant("one", 8)).isInstanceOf(ResponseStatusException.class);
        login(8, "USER");
        when(shares.contains("one", 8)).thenReturn(true);
        assertThatThrownBy(() -> service.view("one")).isInstanceOf(ResponseStatusException.class);
        when(shares.sharedSessions(8)).thenReturn(List.of("one"));
        when(sessions.findByIds(List.of("one"))).thenReturn(List.of(session));
        assertThat(service.sharedWithMe()).isEmpty();
    }

    @Test
    void deletedRecipientsRemainRevocable() {
        login(7, "USER");
        when(shares.readerGrants("one")).thenReturn(List.of(new SessionSharingRepository.ReaderGrant(8L, null, false)));
        when(users.findRecipients(List.of(8L))).thenReturn(List.of());
        assertThat(service.readers("one")).extracting(SessionSharingService.SharedReader::id).containsExactly(8L);
        service.revoke("one", 8);
        verify(shares).revoke("one", 8);
    }

    @Test
    void recipientSearchIsBoundedAndDisabledTargetsCannotBeGranted() {
        login(7, "USER");
        assertThatThrownBy(() -> service.recipients("one", "严")).isInstanceOf(ResponseStatusException.class);
        service.recipients("one", " 严伟 ");
        verify(users).searchEnabledRecipients("严伟");
        when(users.findById(8)).thenReturn(Optional.of(AuthUser.builder().enabled(false).build()));
        assertThatThrownBy(() -> service.grant("one", 8)).isInstanceOf(ResponseStatusException.class);
        verify(shares, never()).grant(anyString(), anyLong(), anyLong(), nullable(Long.class));
    }
}
