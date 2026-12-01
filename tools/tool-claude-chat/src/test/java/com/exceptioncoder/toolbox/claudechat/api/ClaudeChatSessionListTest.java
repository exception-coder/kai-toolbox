package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSettingRepository;
import com.exceptioncoder.toolbox.claudechat.repository.MultiEngineSessionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.exceptioncoder.toolbox.claudechat.service.*;
import com.exceptioncoder.toolbox.claudechat.service.codexsync.CodexDesktopSyncService;
import com.exceptioncoder.toolbox.common.exception.GlobalExceptionHandler;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import java.util.List;
import java.util.Map;
import java.util.Set;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class ClaudeChatSessionListTest {
    private final ClaudeChatSessionRepository repository = mock(ClaudeChatSessionRepository.class);
    private final SessionHistoryService history = mock(SessionHistoryService.class);
    private final SessionPlanStateService plans = mock(SessionPlanStateService.class);
    private final ClaudeChatSessionAccessPolicy access = mock(ClaudeChatSessionAccessPolicy.class);
    private final ClaudeChatSettingRepository settings = mock(ClaudeChatSettingRepository.class);
    private final SessionSharingService sharing = mock(SessionSharingService.class);
    private final MultiEngineSessionRepository multiEngine = mock(MultiEngineSessionRepository.class);
    private final ClaudeChatSessionController controller = new ClaudeChatSessionController(repository,
            mock(ClaudeChatService.class), history, plans, mock(SessionProjectService.class),
            mock(SessionDeletionService.class), mock(SessionRuntimeStateService.class),
            mock(EngineCatalogService.class), access, mock(CodexDesktopSyncService.class),
            new SessionPinService(settings, new ObjectMapper()), sharing, multiEngine);

    @Test
    void listsNewSessionsWithoutSdkIdentityWithAnImmutableEmptyMissingSet() throws Exception {
        var newMultiEngine = session("codex", null);
        var legacy = session("claude", null);
        legacy.setEngines("codex,claude");
        var completedMultiEngine = session("codex", " ");
        when(multiEngine.successfulEnginesBySession()).thenReturn(Map.of(
                newMultiEngine.getId(), List.of(), completedMultiEngine.getId(), List.of("antigravity", "deepseekHarness")));
        when(repository.findAll()).thenReturn(List.of(newMultiEngine, legacy,
                session(null, null), completedMultiEngine));
        when(access.canAccessCurrentUser(any(ClaudeChatSession.class))).thenReturn(true);
        when(history.findMissingTranscriptsByLocation(any())).thenReturn(Set.of());
        when(plans.listStates(any())).thenReturn(Map.of());
        var mvc = MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler()).build();
        mvc.perform(get("/api/claude-chat/sessions")).andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(4))
                .andExpect(jsonPath("$[0].lastActivityAt").value(0))
                .andExpect(jsonPath("$[0].multiEngine").value(true))
                .andExpect(jsonPath("$[0].successfulEngines").isEmpty())
                .andExpect(jsonPath("$[1].multiEngine").value(false))
                .andExpect(jsonPath("$[1].successfulEngines").isEmpty())
                .andExpect(jsonPath("$[3].successfulEngines[0]").value("antigravity"))
                .andExpect(jsonPath("$[3].successfulEngines[1]").value("deepseekHarness"))
                .andExpect(jsonPath("$[0].transcriptMissing").value(false))
                .andExpect(jsonPath("$[1].transcriptMissing").value(false))
                .andExpect(jsonPath("$[2].transcriptMissing").value(false))
                .andExpect(jsonPath("$[3].transcriptMissing").value(false));
        verify(settings, times(1)).find("session-pins:local");
    }

    @Test
    void pinEndpointChecksAccessAndDoesNotUpdateActivityOrGlobalFavorites() throws Exception {
        when(access.canAccessCurrentUser("owned")).thenReturn(true);
        var mvc = MockMvcBuilders.standaloneSetup(controller).build();
        mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put("/api/claude-chat/sessions/owned/favorite"))
                .andExpect(status().isNoContent());
        mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put("/api/claude-chat/sessions/other/favorite"))
                .andExpect(status().isForbidden());
        verify(settings).upsert(org.mockito.ArgumentMatchers.eq("session-pins:local"), org.mockito.ArgumentMatchers.contains("owned"));
        verify(repository, never()).updateFavorite(any(), org.mockito.ArgumentMatchers.anyBoolean());
        verify(repository, never()).touch(any(), any(), org.mockito.ArgumentMatchers.anyLong());
    }

    @Test
    void marksOnlyKnownMissingTranscriptsAndStillFiltersInaccessibleSessions() throws Exception {
        var forbidden = session("codex", "forbidden");
        var shared = session("codex", " missing ");
        when(sharing.activeSharesForManagers(any())).thenReturn(Set.of(shared.getId(), forbidden.getId()));
        when(repository.findAll()).thenReturn(List.of(shared,
                session("claude", "present"), session("pi", "missing"), forbidden));
        when(access.canAccessCurrentUser(any(ClaudeChatSession.class))).thenReturn(true);
        when(access.canAccessCurrentUser(forbidden)).thenReturn(false);
        when(history.findMissingTranscriptsByLocation(any())).thenReturn(Set.of("missing"));
        when(plans.listStates(any())).thenReturn(Map.of());
        var mvc = MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler()).build();
        mvc.perform(get("/api/claude-chat/sessions")).andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(3))
                .andExpect(jsonPath("$[0].transcriptMissing").value(true))
                .andExpect(jsonPath("$[0].shared").value(true))
                .andExpect(jsonPath("$[1].shared").value(false))
                .andExpect(jsonPath("$[1].transcriptMissing").value(false))
                .andExpect(jsonPath("$[2].transcriptMissing").value(false));
    }

    private ClaudeChatSession session(String engine, String sdkId) {
        return ClaudeChatSession.builder().id(java.util.UUID.randomUUID().toString())
                .engine(engine).sdkSessionId(sdkId).build();
    }
}
