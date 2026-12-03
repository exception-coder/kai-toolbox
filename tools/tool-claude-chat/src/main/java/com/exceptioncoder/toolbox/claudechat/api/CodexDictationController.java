package com.exceptioncoder.toolbox.claudechat.api;

import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.claudechat.service.ClaudeChatSessionAccessPolicy;
import com.exceptioncoder.toolbox.claudechat.service.SidecarClient;
import com.exceptioncoder.toolbox.common.auth.annotation.RequireAuth;
import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.llm.spi.ConsultationRuntimePolicy;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;

/** Codex 听写：服务端解析账号，音频与文本不写入聊天历史。 */
@RestController
@RequireAuth
public class CodexDictationController {
    static final int MAX_PCM_BYTES = 16000 * 2 * 120;
    private final ClaudeChatSessionRepository sessions;
    private final ClaudeChatSessionAccessPolicy access;
    private final SidecarClient sidecar;
    private final List<ConsultationRuntimePolicy> consultPolicies;

    public CodexDictationController(ClaudeChatSessionRepository sessions,
                                   ClaudeChatSessionAccessPolicy access, SidecarClient sidecar,
                                   List<ConsultationRuntimePolicy> consultPolicies) {
        this.sessions = sessions;
        this.access = access;
        this.sidecar = sidecar;
        this.consultPolicies = consultPolicies;
    }

    @GetMapping("/api/claude-chat/sessions/{id}/dictation/available")
    public Map<String, Object> available(@PathVariable String id) {
        return checkAvailability(requireCodexSession(id).getCodexHome());
    }

    @GetMapping("/api/fore-consult/dictation/available")
    public Map<String, Object> consultAvailable(@RequestParam(required = false) String sessionId) {
        var availability = new HashMap<>(checkAvailability(requireConsultHome(sessionId)));
        availability.put("streaming", AuthContext.current().isPresent());
        return availability;
    }

    private Map<String, Object> checkAvailability(String codexHome) {
        var result = sidecar.codexDictation(codexHome, null);
        return result.<Map<String, Object>>map(value -> Map.of("available", value.path("available").asBoolean(),
                "message", value.path("error").asText("")))
                .orElseGet(() -> Map.of("available", false, "message", "听写服务未连接，请稍后重试"));
    }

    /** 输入必须为 16kHz、单声道 PCM16LE，最多 120 秒；先授权再读取有界请求体。 */
    @PostMapping(value = "/api/claude-chat/sessions/{id}/dictation", consumes = "application/octet-stream")
    public Map<String, String> transcribe(@PathVariable String id, InputStream body) throws IOException {
        return transcribePcm(requireCodexSession(id).getCodexHome(), body);
    }

    @PostMapping(value = "/api/fore-consult/dictation", consumes = "application/octet-stream")
    public Map<String, String> consultTranscribe(@RequestParam(required = false) String sessionId, InputStream body)
            throws IOException {
        return transcribePcm(requireConsultHome(sessionId), body);
    }

    private Map<String, String> transcribePcm(String codexHome, InputStream body) throws IOException {
        byte[] pcm = body.readNBytes(MAX_PCM_BYTES + 1);
        if (pcm.length == 0 || pcm.length > MAX_PCM_BYTES || pcm.length % 2 != 0) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "听写音频无效或超过 120 秒，请分段录音");
        }
        var result = sidecar.codexDictation(codexHome, pcm)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                        "听写服务未响应，请稍后重新录音"));
        String error = result.path("error").asText("");
        String text = result.path("text").asText("").trim();
        if ("NO_SPEECH".equals(result.path("errorCode").asText()) || (error.isBlank() && text.isBlank())) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY,
                    "没有识别到语音，请确认麦克风有声音后重新录音");
        }
        if (!error.isBlank()) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, error);
        return Map.of("text", text);
    }

    private String requireConsultHome(String sessionId) {
        return requireConsultHome(sessionId, access::canAccessCurrentUser);
    }

    String requireConsultHome(String sessionId, Predicate<String> canAccess) {
        if (sessionId == null) {
            return consultPolicies.stream().flatMap(policy -> policy.draftCodexHome().stream())
                    .filter(home -> !home.isBlank()).findFirst()
                    .orElseThrow(() -> new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                            "业务咨询默认账号未配置，请联系管理员"));
        }
        var session = requireAccessibleSession(sessionId, canAccess);
        return consultPolicies.stream().flatMap(policy -> policy.resolve(sessionId, session.getUserId()).stream())
                .map(ConsultationRuntimePolicy.Selection::codexHome).filter(home -> home != null && !home.isBlank())
                .findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.FORBIDDEN, "该会话未关联业务咨询"));
    }

    private ClaudeChatSession requireAccessibleSession(String id) {
        return requireAccessibleSession(id, access::canAccessCurrentUser);
    }

    private ClaudeChatSession requireAccessibleSession(String id, Predicate<String> canAccess) {
        if (!canAccess.test(id)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "无权访问该会话");
        }
        return sessions.findById(id)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "会话不存在"));
    }

    private ClaudeChatSession requireCodexSession(String id) {
        var session = requireAccessibleSession(id);
        if (!"codex".equals(session.getEngine())
                || (session.getApiBaseUrl() != null && !session.getApiBaseUrl().isBlank())) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "听写仅支持官方 Codex 引擎会话");
        }
        return session;
    }
}
