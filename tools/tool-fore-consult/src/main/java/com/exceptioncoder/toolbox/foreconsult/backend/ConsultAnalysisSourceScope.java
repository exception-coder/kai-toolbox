package com.exceptioncoder.toolbox.foreconsult.backend;

import com.exceptioncoder.toolbox.common.project.ProjectAccess;
import com.exceptioncoder.toolbox.common.project.ProjectCatalog;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting;
import com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceAccess;
import com.exceptioncoder.toolbox.foreconsult.service.ConsultSourceRoutingService;
import com.exceptioncoder.toolbox.llm.spi.AgentOneShotRunner;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

/** Projects the existing application grant into the shared consultation source router for one turn. */
@Component
public class ConsultAnalysisSourceScope {
    private final ConsultBackendAuth auth;
    private final ProjectCatalog catalog;
    private final ProjectAccess projectAccess;
    private final ConsultResourceAccess signatures;
    private final ConcurrentHashMap<String, Grant> active = new ConcurrentHashMap<>();
    @org.springframework.beans.factory.annotation.Value("${toolbox.fore-consult.backend.database-grants:}")
    private String databaseGrants = "";

    public ConsultAnalysisSourceScope(ConsultBackendAuth auth, ProjectCatalog catalog,
            ProjectAccess projectAccess, ConsultResourceAccess signatures) {
        this.auth = auth;
        this.catalog = catalog;
        this.projectAccess = projectAccess;
        this.signatures = signatures;
    }

    Lease open(String taskId, ConsultBackendStore.Client client, ConsultAnalysisInput input) {
        var granted = auth.projectIds(client);
        var ids = input.systemIds().isEmpty() ? granted : input.systemIds();
        if (input.externalUserId() != null) {
            auth.validateProjects(granted);
        }
        if (ids.isEmpty()) {
            return new Lease(null);
        }
        String runtimeId = "external-" + taskId;
        if (active.putIfAbsent(runtimeId, new Grant(client.id(), client.version(), List.copyOf(ids),
                new AtomicInteger(), new ConcurrentHashMap<>())) != null) {
            throw new IllegalStateException("咨询分析源码范围已激活");
        }
        return new Lease(new AgentOneShotRunner.ConsultSource(runtimeId, signatures.issue(runtimeId)));
    }

    public ConsultSourceRouting resolve(String runtimeId, String projectId, String requestedPath) {
        var grant = requireGrant(runtimeId);
        var projects = catalog.list(false).stream()
                .filter(project -> grant.projects().contains(project.id()) && project.available() && !project.excluded())
                .filter(project -> projectAccess.allowed(Path.of(project.path())))
                .map(project -> new ConsultSourceRouting.Project(project.id(), project.name(), project.name(), project.path()))
                .toList();
        String focus = projects.size() == 1 ? projects.getFirst().id() : null;
        if (projectId != null || requestedPath != null) {
            var selected = projects.stream().filter(project -> project.id().equals(projectId == null ? focus : projectId))
                    .findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.FORBIDDEN, "项目不在本轮授权范围"));
            if (requestedPath != null) {
                ConsultSourceRoutingService.requireSourcePath(projectAccess, selected.path(), requestedPath);
            }
        }
        return new ConsultSourceRouting(true, focus, projects, null, null, null);
    }

    public List<String> databaseBindings(String runtimeId) {
        var grant = requireGrant(runtimeId);
        var prefix = grant.clientId() + ":";
        return java.util.Arrays.stream(databaseGrants.split(","))
                .map(String::strip).filter(item -> item.startsWith(prefix))
                .map(item -> item.substring(prefix.length()).strip()).filter(item -> !item.isEmpty())
                .distinct().toList();
    }

    public Object queryDatabase(String runtimeId, String environment, Supplier<Object> query) {
        var grant = requireGrant(runtimeId);
        int number = grant.queryCount().incrementAndGet();
        if (number > 3) throw new IllegalArgumentException("已达到本轮数据库查询上限");
        var result = query.get();
        requireGrant(runtimeId);
        String id = "database-query-" + java.util.UUID.randomUUID();
        grant.databaseEvidence().put(number, new ConsultAnalysisEvidence.Packet(id, "SERVER_DATABASE_QUERY",
                "Forge 只读查询", "查询环境：" + environment + "。仅支持本轮返回的数据范围。"));
        return java.util.Map.of("evidenceId", id, "result", result);
    }

    private Grant requireGrant(String runtimeId) {
        var grant = active.get(runtimeId);
        if (grant == null || auth.active(grant.clientId()).version() != grant.version()) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "咨询分析源码或资源授权已失效");
        }
        auth.validateProjects(grant.projects());
        return grant;
    }

    private record Grant(String clientId, long version, List<String> projects, AtomicInteger queryCount,
                         ConcurrentHashMap<Integer, ConsultAnalysisEvidence.Packet> databaseEvidence) {}

    final class Lease implements AutoCloseable {
        private final AgentOneShotRunner.ConsultSource source;

        private Lease(AgentOneShotRunner.ConsultSource source) { this.source = source; }
        AgentOneShotRunner.ConsultSource source() { return source; }

        List<ConsultAnalysisEvidence.Packet> databaseEvidence() {
            if (source == null) return List.of();
            return requireGrant(source.runtimeId()).databaseEvidence().entrySet().stream()
                    .sorted(java.util.Map.Entry.comparingByKey()).map(java.util.Map.Entry::getValue).toList();
        }

        void verifyCurrent() {
            if (source != null) {
                resolve(source.runtimeId(), null, null);
            }
        }

        @Override public void close() {
            if (source != null) {
                active.remove(source.runtimeId());
            }
        }
    }
}
