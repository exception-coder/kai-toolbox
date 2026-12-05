package com.exceptioncoder.toolbox.claudechat.service;

import com.exceptioncoder.toolbox.claudechat.domain.ClaudeChatSession;
import com.exceptioncoder.toolbox.claudechat.repository.ClaudeChatSessionRepository;
import com.exceptioncoder.toolbox.claudechat.repository.SessionSharingRepository;
import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.auth.web.AuthPrincipal;
import com.exceptioncoder.toolbox.common.auth.web.AuthenticatedHandshakeInterceptor;
import org.springframework.stereotype.Service;
import org.springframework.web.socket.WebSocketSession;

import java.util.List;

/** 统一执行 Claude Chat 会话访问策略。 */
@Service
public class ClaudeChatSessionAccessPolicy {

    private static final String ADMIN_ROLE = "ADMIN";

    private final ClaudeChatSessionRepository repository;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.common.project.ProjectAccess projectAccess;
    @org.springframework.beans.factory.annotation.Autowired
    private SessionSharingRepository sharing;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.claudechat.repository.SharedDiscussionRepository discussions;

    public void requireProjectAllowed(String path) {
        if (projectAccess != null && path != null && !path.isBlank()) projectAccess.requireAllowed(java.nio.file.Path.of(path));
    }

    private boolean projectAllowed(ClaudeChatSession session) {
        return projectAccess == null || session.getCwd() == null || session.getCwd().isBlank()
                || projectAccess.allowed(java.nio.file.Path.of(session.getCwd()));
    }

    public ClaudeChatSessionAccessPolicy(ClaudeChatSessionRepository repository) {
        this.repository = repository;
    }

    /** 返回 WebSocket 握手阶段解析出的认证用户；关闭鉴权时为空。 */
    public AuthPrincipal principal(WebSocketSession session) {
        Object value = session.getAttributes().get(AuthenticatedHandshakeInterceptor.AUTH_PRINCIPAL_ATTRIBUTE);
        return value instanceof AuthPrincipal principal ? principal : null;
    }

    /** 新会话归属用户；关闭鉴权时保留 null 兼容本地单用户模式。 */
    public Long ownerId(WebSocketSession session) {
        AuthPrincipal principal = principal(session);
        return principal == null ? null : principal.userId();
    }

    /** WebSocket 连接能否访问目标会话；ADMIN 可访问任意会话，普通用户仅访问本人会话。 */
    public boolean canAccess(WebSocketSession socket, String sessionId) {
        if (SessionExecutionPolicy.isCollaborationSocket(socket.getUri())) {
            return java.util.Objects.equals(SessionExecutionPolicy.collaborationTarget(socket.getUri()), sessionId)
                    && canCollaborate(socket, sessionId);
        }
        return repository.findById(sessionId).map(session -> canAccess(session, principal(socket))).orElse(false);
    }

    /** 管理员可以查阅咨询，但实时麦克风只能由咨询所有者绑定。 */
    public boolean canStartConsultVoice(WebSocketSession socket, String boundSessionId, String requestedSessionId) {
        if (!java.util.Objects.equals(boundSessionId, requestedSessionId) || boundSessionId == null) return false;
        Long userId = ownerId(socket);
        return userId != null && repository.findById(boundSessionId)
                .filter(session -> userId.equals(session.getUserId()))
                .filter(this::projectAllowed).isPresent();
    }

    public boolean canCollaborate(WebSocketSession socket, String sessionId) {
        return sessionId != null && repository.findById(sessionId)
                .map(session -> canCollaborate(session, principal(socket))).orElse(false);
    }

    public boolean canInteractCurrentUser(String sessionId) {
        return repository.findById(sessionId).map(this::canInteractCurrentUser).orElse(false);
    }

    public boolean canInteractCurrentUser(ClaudeChatSession session) {
        AuthPrincipal principal = AuthContext.current().orElse(null);
        return canAccess(session, principal) || canCollaborate(session, principal);
    }

    private boolean canCollaborate(ClaudeChatSession session, AuthPrincipal principal) {
        return sharing != null && principal != null && session.getUserId() != null
                && SessionExecutionPolicy.STANDARD.equals(SessionExecutionPolicy.normalize(session.getExecutionPolicy()))
                && projectAllowed(session) && (sharing.canCollaborate(session.getId(), principal.userId())
                    || session.getUserId().equals(principal.userId()) && discussions != null && discussions.enabled(session.getId()));
    }

    /** HTTP 当前用户能否访问目标会话。 */
    public boolean canAccessCurrentUser(String sessionId) {
        return repository.findById(sessionId)
                .map(session -> canAccess(session, AuthContext.current().orElse(null)))
                .orElse(false);
    }

    /** 列表已读取完整会话时直接复用实体，避免逐条再次查询数据库。 */
    public boolean canAccessCurrentUser(ClaudeChatSession session) {
        return canAccess(session, AuthContext.current().orElse(null));
    }

    /**
     * 明确写操作可由首个认证用户原子认领无归属历史会话；普通读取仍保持原访问边界。
     */
    public boolean canAccessOrClaimCurrentUser(String sessionId) {
        AuthPrincipal principal = AuthContext.current().orElse(null);
        ClaudeChatSession session = repository.findById(sessionId).orElse(null);
        if (session == null) {
            return false;
        }
        if (!projectAllowed(session)) return false;
        if (canAccess(session, principal)) {
            return true;
        }
        if (principal == null || session.getUserId() != null) {
            return false;
        }
        if (repository.claimOwnerIfUnassigned(sessionId, principal.userId())) {
            return true;
        }
        return repository.findById(sessionId)
                .map(current -> canAccess(current, principal))
                .orElse(false);
    }

    /** 当前用户能否批量操作项目下全部会话，避免项目级更新越过会话所有权边界。 */
    public boolean canAccessProjectCurrentUser(String groupName) {
        String normalizedGroupName = groupName == null ? null : groupName.trim();
        if (normalizedGroupName == null || normalizedGroupName.isEmpty()) {
            return true;
        }
        List<ClaudeChatSession> sessions = repository.findByGroupName(normalizedGroupName);
        if (sessions.isEmpty()) {
            return true;
        }
        AuthPrincipal principal = AuthContext.current().orElse(null);
        return sessions.stream().allMatch(session -> canAccess(session, principal));
    }

    private boolean canAccess(ClaudeChatSession session, AuthPrincipal principal) {
        if (principal == null) {
            if (session.getUserId() != null) {
                return false;
            }
        } else if (!principal.hasAnyRole(ADMIN_ROLE)
                && (session.getUserId() == null || !session.getUserId().equals(principal.userId()))) {
            return false;
        }
        return projectAllowed(session);
    }
}
