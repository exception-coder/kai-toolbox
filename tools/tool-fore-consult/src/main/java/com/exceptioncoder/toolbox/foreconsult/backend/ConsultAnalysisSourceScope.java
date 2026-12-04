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
import java.util.concurrent.ConcurrentLinkedQueue;
import com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceService.DatabaseQuery;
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

    public ConsultAnalysisSourceScope(ConsultBackendAuth auth, ProjectCatalog catalog,
            ProjectAccess projectAccess, ConsultResourceAccess signatures) {
        this.auth = auth;
        this.catalog = catalog;
        this.projectAccess = projectAccess;
        this.signatures = signatures;
    }

    List<String> projectsFor() {
        return auth.effectiveProjectIds();
    }

    Lease open(String taskId, ConsultBackendStore.Client client, ConsultAnalysisInput input, List<String> granted) {
        var ids = input.systemIds().isEmpty() ? granted : input.systemIds();
        if (!granted.containsAll(ids)) {
            throw new ConsultBackendException(403, "PROJECT_NOT_ALLOWED", "项目不在当前咨询范围", false);
        }
        if (input.externalUserId() != null) {
            auth.validateProjects(granted);
        }
        if (ids.isEmpty()) {
            return new Lease(null);
        }
        String runtimeId = "external-" + taskId;
        var historyProjects = input.externalUserId() == null ? ids : granted;
        if (active.putIfAbsent(runtimeId, new Grant(client.id(), client.version(), List.copyOf(ids),
                List.copyOf(historyProjects), new ConcurrentLinkedQueue<>())) != null) {
            throw new IllegalStateException("咨询分析源码范围已激活");
        }
        return new Lease(new AgentOneShotRunner.ConsultSource(runtimeId, signatures.issue(runtimeId)));
    }

    public ConsultSourceRouting resolve(String runtimeId, String projectId, String requestedPath) {
        return routing(requireGrant(runtimeId), projectId, requestedPath);
    }

    private Grant requireGrant(String runtimeId) {
        var grant = active.get(runtimeId);
        var client = grant == null ? null : auth.active(grant.clientId());
        if (client == null || client.version() != grant.version()
                || !auth.effectiveProjectIds().containsAll(grant.historyProjects())) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "咨询分析源码授权已失效");
        }
        auth.validateProjects(grant.historyProjects());
        return grant;
    }

    private ConsultSourceRouting routing(Grant grant, String projectId, String requestedPath) {
        var eligible = catalog.list(false).stream()
                .filter(project -> grant.projects().contains(project.id()) && project.available() && !project.excluded())
                .filter(project -> projectAccess.allowed(Path.of(project.path())))
                .map(project -> new ConsultSourceRouting.Project(project.id(), project.name(), project.name(), project.path()))
                .toList();
        var projects = grant.projects().stream().flatMap(id -> eligible.stream().filter(project -> project.id().equals(id))).toList();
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

    String conversationScope(List<String> projects) {
        return "consult:" + String.join(",", projects.stream().sorted().toList());
    }

    boolean canUpgradeLegacyScope(ConsultBackendStore.Client client, List<String> projects) {
        return projects.containsAll(auth.projectIds(client));
    }

    public Object recordDatabaseQuery(String runtimeId, DatabaseQuery query) {
        var grant = requireGrant(runtimeId);
        String id = "database-query-" + java.util.UUID.randomUUID();
        grant.databaseEvidence().add(new ConsultAnalysisEvidence.Packet(id, "SERVER_DATABASE_QUERY",
                "Forge 只读查询", "查询环境：" + query.environment() + "。仅支持本轮返回的数据范围。"));
        return java.util.Map.of("evidenceId", id, "result", query.result());
    }

    public Object recordErpLogs(String runtimeId,
            com.exceptioncoder.toolbox.foreconsult.service.ConsultErpLogs.Result logs) {
        var grant = requireGrant(runtimeId);
        String id = "erp-log-" + java.util.UUID.randomUUID();
        grant.databaseEvidence().add(new ConsultAnalysisEvidence.Packet(id, "SERVER_ERP_LOG", logs.file(),
                "ERP 生产日志，读取偏移 " + logs.startByte() + "，扫描 " + logs.scannedBytes()
                        + " 字节，返回 " + logs.matches().size() + " 段匹配。未覆盖文件其余部分。"));
        return java.util.Map.of("evidenceId", id, "result", logs);
    }

    private record Grant(String clientId, long version, List<String> projects, List<String> historyProjects,
                         ConcurrentLinkedQueue<ConsultAnalysisEvidence.Packet> databaseEvidence) {}

    final class Lease implements AutoCloseable {
        private final AgentOneShotRunner.ConsultSource source;

        private Lease(AgentOneShotRunner.ConsultSource source) { this.source = source; }
        AgentOneShotRunner.ConsultSource source() { return source; }

        List<ConsultAnalysisEvidence.Packet> databaseEvidence() {
            return source == null ? List.of() : List.copyOf(requireGrant(source.runtimeId()).databaseEvidence());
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
