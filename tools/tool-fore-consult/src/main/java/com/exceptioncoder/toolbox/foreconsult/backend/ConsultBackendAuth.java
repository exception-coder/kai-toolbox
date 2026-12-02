package com.exceptioncoder.toolbox.foreconsult.backend;

import com.exceptioncoder.toolbox.common.auth.web.AuthContext;
import com.exceptioncoder.toolbox.common.project.ProjectAccess;
import com.exceptioncoder.toolbox.common.project.ProjectCatalog;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting;
import com.exceptioncoder.toolbox.foreconsult.service.ConsultSourceRoutingService;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.EnumMap;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/** Separate application authority: never mints a platform user or accepts a caller-selected owner. */
@Service
public class ConsultBackendAuth {
    private final ConsultSourceRoutingService consultRouting;
    private final ConsultBackendStore store;
    private final ProjectCatalog projects;
    private final ProjectAccess access;
    private final ObjectMapper mapper;
    private final boolean enabled;
    private final boolean authEnabled;
    private final SecureRandom random = new SecureRandom();
    private static final org.slf4j.Logger LOG = org.slf4j.LoggerFactory.getLogger(ConsultBackendAuth.class);
    private static final long WINDOW_MS = 60_000;
    private static final int REQUEST_LIMIT = 120;
    private static final int CLIENT_WINDOW_LIMIT = 1024;
    private RateWindow tokenWindow = new RateWindow(0);
    private final Map<String, RateWindow> requestWindows = new HashMap<>();

    enum Operation {
        TOKEN, ATTACHMENT_UPLOAD, ATTACHMENT_READ, ATTACHMENT_REUSE, ATTACHMENT_FIND,
        ANALYSIS_SUBMIT, ANALYZE_ONCE, TASK_STATUS, TASK_FIND, TASK_CANCEL, SESSION_START, UNSPECIFIED
    }

    private static final class RateWindow {
        private final long start;
        private final Map<Operation, Integer> operations = new EnumMap<>(Operation.class);
        private int total;

        private RateWindow(long start) { this.start = start; }
        private boolean expired(long now) { return now - start >= WINDOW_MS; }

        private boolean record(Operation operation, String clientRef, String reason) {
            int endpointCount = operations.merge(operation, 1, Integer::sum);
            boolean denied = ++total > REQUEST_LIMIT;
            if (denied) {
                LOG.warn("consult_api_limit operation={} clientRef={} reason={} windowStartMs={} windowMs={} count={} limit={} operationCount={} operations={}",
                        operation, clientRef, reason, start, WINDOW_MS, total, REQUEST_LIMIT, endpointCount, operations);
            } else {
                LOG.info("consult_api_call operation={} clientRef={} windowStartMs={} windowMs={} count={} limit={} operationCount={}",
                        operation, clientRef, start, WINDOW_MS, total, REQUEST_LIMIT, endpointCount);
            }
            return denied;
        }

        private ConsultBackendException exceeded(String reason, String message, Operation operation) {
            return new ConsultBackendException(429, "RATE_LIMITED", message, true, Map.of(
                    "reason", reason, "operation", operation.name(), "windowStartMs", start,
                    "windowMs", WINDOW_MS, "count", total, "limit", REQUEST_LIMIT));
        }
    }

    public ConsultBackendAuth(ConsultBackendStore store, ProjectCatalog projects, ProjectAccess access, ObjectMapper mapper,
            ConsultSourceRoutingService consultRouting,
            @Value("${toolbox.fore-consult.backend.enabled:false}") boolean enabled,
            @Value("${toolbox.auth.enabled:false}") boolean authEnabled) {
        this.store = store; this.projects = projects; this.access = access; this.mapper = mapper;
        this.consultRouting = consultRouting;
        this.enabled = enabled; this.authEnabled = authEnabled;
    }

    public void requireEnabled() {
        if (!enabled || !authEnabled) throw new ConsultBackendException(503, "INTEGRATION_DISABLED", "业务咨询后端接入尚未启用", true);
    }

    String administrator() {
        if (!authEnabled) throw new ConsultBackendException(503, "INTEGRATION_DISABLED", "应用授权管理要求开启平台认证", false);
        return AuthContext.current().filter(p -> p.hasAnyRole("ADMIN"))
                .map(p -> String.valueOf(p.userId())).orElseThrow(() -> new ConsultBackendException(403, "ADMIN_REQUIRED", "仅管理员可管理应用凭据", false));
    }

    public record GrantRequest(String appId, String tenantId, List<String> projectIds, long expiresAt) {}
    public record Credential(String clientId, String clientSecret, String appId, String tenantId, long expiresAt, long version) {
        @Override public String toString() { return "Credential[redacted]"; }
    }
    public record AccessToken(String access_token, String token_type, long expires_in, String scope) {
        @Override public String toString() { return "AccessToken[redacted]"; }
    }

    public record ClientView(String clientId, String appId, String tenantId, List<String> projectIds,
                             long version, String status, long expiresAt, String changedBy, long changedAt,
                             boolean inheritsConsultProjects) {}
    public record ProjectOption(String id, String name) {}
    public record ManagementView(boolean enabled, List<ClientView> clients, List<ProjectOption> projects, boolean truncated) {}

    public ManagementView management(String query) {
        administrator();
        String search = query == null ? "" : query.trim();
        if (search.length() > 100) throw ConsultBackendException.invalid("搜索内容最多 100 字符");
        var rows = store.clients(search);
        long now = System.currentTimeMillis();
        var effectiveIds = effectiveProjectIds();
        var clients = rows.stream().limit(200).map(c -> new ClientView(c.id(), c.appId(), c.tenantId(),
                effectiveIds, c.version(), !c.enabled() ? "REVOKED" : c.expiresAt() <= now ? "EXPIRED" : "ACTIVE",
                c.expiresAt(), c.changedBy(), c.changedAt(),
                true)).toList();
        var options = consultRouting.candidates().stream()
                .map(p -> new ProjectOption(p.id(), p.name())).toList();
        return new ManagementView(enabled, clients, options, rows.size() > 200);
    }

    public synchronized Credential create(GrantRequest request) {
        return create(request, null);
    }

    /** Optional intent key protects browser retries without restricting existing multi-grant callers. */
    public synchronized Credential create(GrantRequest request, String intentKey) {
        String actor = administrator();
        if (request == null) throw ConsultBackendException.invalid("缺少授权内容");
        identifier(request.appId(), "appId"); identifier(request.tenantId(), "tenantId");
        validateExpiry(request.expiresAt());
        if (intentKey != null && !intentKey.matches("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"))
            throw ConsultBackendException.invalid("Idempotency-Key 必须为 UUID");
        String clientId = "fca_" + (intentKey == null ? UUID.randomUUID()
                : UUID.nameUUIDFromBytes((actor + ":" + intentKey.toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8)))
                .toString().replace("-", "");
        if (store.client(clientId).isPresent())
            throw new ConsultBackendException(409, "CREDENTIAL_ALREADY_ISSUED", "本次颁发已完成，密钥不能再次读取。请刷新列表核对应用，遗失密钥请显式轮换", false);
        String secret = randomValue();
        var client = new ConsultBackendStore.Client(clientId, request.appId(), request.tenantId(),
                hash(secret), "[]", 1, true, request.expiresAt());
        store.insertClient(client, actor);
        return credential(client, secret, 1);
    }

    public Credential rotate(String id) { return rotate(id, null); }

    public Credential rotate(String id, Long expiresAt) {
        String actor = administrator();
        var client = store.client(id).filter(ConsultBackendStore.Client::enabled).orElseThrow(ConsultBackendAuth::unauthorized);
        long until = expiresAt == null ? client.expiresAt() : expiresAt;
        validateExpiry(until);
        String secret = randomValue();
        if (!store.rotate(id, hash(secret), client.version(), until, actor)) throw new ConsultBackendException(409, "CREDENTIAL_CHANGED", "凭据已变更，请重新核对", false);
        return new Credential(client.id(), secret, client.appId(), client.tenantId(), until, client.version() + 1);
    }

    public void revoke(String id) { String actor = administrator(); store.revoke(id, actor); }

    private Credential credential(ConsultBackendStore.Client c, String secret, long version) {
        return new Credential(c.id(), secret, c.appId(), c.tenantId(), c.expiresAt(), version);
    }

    public synchronized AccessToken token(String basic, String grantType) {
        requireEnabled();
        long now = System.currentTimeMillis();
        if (tokenWindow.expired(now)) tokenWindow = new RateWindow(now);
        if (tokenWindow.record(Operation.TOKEN, "global", "TOKEN_WINDOW")) {
            throw tokenWindow.exceeded("TOKEN_WINDOW", "认证请求过多，请稍后重试", Operation.TOKEN);
        }
        if (!"client_credentials".equals(grantType)) throw ConsultBackendException.invalid("grant_type 必须为 client_credentials");
        try {
            if (basic == null || !basic.startsWith("Basic ") || basic.length() > 512) throw unauthorized();
            String decoded = new String(Base64.getDecoder().decode(basic.substring(6)), StandardCharsets.UTF_8);
            int colon = decoded.indexOf(':');
            if (colon < 1) throw unauthorized();
            var c = active(decoded.substring(0, colon));
            String secret = decoded.substring(colon + 1);
            if (!MessageDigest.isEqual(hash(secret).getBytes(StandardCharsets.US_ASCII), c.secretHash().getBytes(StandardCharsets.US_ASCII))) throw unauthorized();
            String token = "fct_" + randomValue();
            long until = Math.min(now + 900000, c.expiresAt());
            store.token(hash(token), c, until);
            return new AccessToken(token, "Bearer", Math.max(0, (until - now) / 1000), "consult:analyze consult:read consult:cancel consult:attachments");
        } catch (IllegalArgumentException malformed) { throw unauthorized(); }
    }

    public ConsultBackendStore.Client authenticate(String bearer) {
        return authenticate(bearer, Operation.UNSPECIFIED);
    }

    synchronized ConsultBackendStore.Client authenticate(String bearer, Operation operation) {
        requireEnabled();
        if (bearer == null || !bearer.matches("Bearer fct_[A-Za-z0-9_-]{43}")) throw unauthorized();
        var client = store.tokenClient(hash(bearer.substring(7))).orElseThrow(ConsultBackendAuth::unauthorized);
        long now = System.currentTimeMillis();
        String clientRef = hash(client.id()).substring(0, 16);
        requestWindows.values().removeIf(window -> window.expired(now));
        if (!requestWindows.containsKey(client.id()) && requestWindows.size() >= CLIENT_WINDOW_LIMIT) {
            LOG.warn("consult_api_limit operation={} clientRef={} reason=CLIENT_WINDOW_CAPACITY activeWindows={} limit={}",
                    operation, clientRef, requestWindows.size(), CLIENT_WINDOW_LIMIT);
            throw new ConsultBackendException(429, "RATE_LIMITED", "请求繁忙，请稍后重试", true, Map.of(
                    "reason", "CLIENT_WINDOW_CAPACITY", "operation", operation.name(),
                    "activeWindows", requestWindows.size(), "limit", CLIENT_WINDOW_LIMIT));
        }
        var window = requestWindows.computeIfAbsent(client.id(), key -> new RateWindow(now));
        if (window.record(operation, clientRef, "CLIENT_WINDOW")) {
            throw window.exceeded("CLIENT_WINDOW", "当前应用请求过多，请降低查询频率", operation);
        }
        return client;
    }

    public ConsultBackendStore.Client active(String id) {
        return store.client(id).filter(c -> c.enabled() && c.expiresAt() > System.currentTimeMillis()).orElseThrow(ConsultBackendAuth::unauthorized);
    }

    public List<String> projectIds(ConsultBackendStore.Client client) {
        return readProjectIds(client.projects());
    }

    public List<String> effectiveProjectIds() {
        return consultRouting.candidates().stream().map(ConsultSourceRouting.Project::id).toList();
    }

    private List<String> readProjectIds(String projects) {
        try { return mapper.readValue(projects, new TypeReference<List<String>>() {}); }
        catch (Exception error) { throw new IllegalStateException("应用项目授权损坏", error); }
    }

    public void validateProjects(List<String> ids) {
        var catalog = projects.list(false);
        for (String id : ids) {
            identifier(id, "projectId");
            if (catalog.stream().noneMatch(p -> p.id().equals(id) && p.available() && !p.excluded() && access.allowed(Path.of(p.path()))))
                throw new ConsultBackendException(403, "PROJECT_NOT_ALLOWED", "项目未授权或当前不可用", false);
        }
    }

    static void identifier(String value, String name) {
        if (value == null || !value.matches("[A-Za-z0-9_.:-]{1,100}")) throw ConsultBackendException.invalid(name + " 格式无效");
    }

    private static void validateExpiry(long expiresAt) {
        if (expiresAt <= System.currentTimeMillis() || expiresAt > System.currentTimeMillis() + 366L * 86400000)
            throw ConsultBackendException.invalid("凭据有效期须在未来一年以内");
    }

    static String hash(String value) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8))); }
        catch (NoSuchAlgorithmException error) { throw new IllegalStateException(error); }
    }

    private String randomValue() { byte[] bytes = new byte[32]; random.nextBytes(bytes); return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes); }
    private static ConsultBackendException unauthorized() { return new ConsultBackendException(401, "INVALID_CLIENT_TOKEN", "应用凭据或票据无效、已过期或已撤销", false); }
}
