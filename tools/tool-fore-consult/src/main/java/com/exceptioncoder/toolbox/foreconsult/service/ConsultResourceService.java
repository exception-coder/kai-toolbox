package com.exceptioncoder.toolbox.foreconsult.service;

import com.exceptioncoder.toolbox.common.resource.ReadonlyResourceGateway;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultDatabasePolicy;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultSession;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultSessionRepository;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultWorkflowRepository;
import org.springframework.stereotype.Service;
import java.util.List;

/** 自动咨询从已授权候选发现现有系统绑定；固定系统的旧咨询沿用原资源选择。 */
@Service
public class ConsultResourceService {
    @org.springframework.beans.factory.annotation.Autowired
    private ConsultSourceRoutingService sourceRouting;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.common.resource.WebResourceGateway webResources;
    @org.springframework.beans.factory.annotation.Autowired
    private ConsultPersonalWebService personalWeb;
    private final ConsultSessionRepository sessions;
    private final ConsultWorkflowRepository workflows;
    private final ReadonlyResourceGateway gateway;

    public ConsultResourceService(ConsultSessionRepository sessions, ConsultWorkflowRepository workflows,
                                  ReadonlyResourceGateway gateway) {
        this.sessions = sessions; this.workflows = workflows; this.gateway = gateway;
    }

    public List<ReadonlyResourceGateway.Entry> catalog() {
        return java.util.stream.Stream.concat(gateway.catalog().stream(), webResources == null
                ? java.util.stream.Stream.empty() : webResources.catalog().stream()).toList();
    }

    public List<ReadonlyResourceGateway.Entry> webResources(String runtimeId) {
        var session = sessions.findByDevSessionId(runtimeId)
                .orElseThrow(() -> new IllegalArgumentException("未关联咨询会话"));
        var personal = personalWeb == null ? List.<ReadonlyResourceGateway.Entry>of() : personalWeb.discover(session);
        return java.util.stream.Stream.concat(boundWeb(session).stream().map(Bound::entry), personal.stream()).toList();
    }

    public Object webPage(String runtimeId, com.exceptioncoder.toolbox.common.resource.WebResourceGateway.Request request) {
        if (request.bindingId() != null && request.bindingId().startsWith("personal-")) {
            return personalWeb.read(sessions.findByDevSessionId(runtimeId).orElseThrow(), request);
        }
        return readPage(runtimeId, boundWeb(session(runtimeId)), request);
    }

    public List<ReadonlyResourceGateway.Entry> webResources(ConsultSourceRouting scope) {
        return bound(candidatePaths(scope), webResources::discoverBound).stream().map(Bound::entry).toList();
    }

    public Object webPage(String runtimeId, ConsultSourceRouting scope, com.exceptioncoder.toolbox.common.resource.WebResourceGateway.Request request) {
        return readPage(runtimeId, bound(candidatePaths(scope), webResources::discoverBound), request);
    }

    private Object readPage(String runtimeId, List<Bound> resources, com.exceptioncoder.toolbox.common.resource.WebResourceGateway.Request request) {
        var selected = requireBound(resources, request.bindingId());
        // Keep same-system candidates for the existing URL/environment ambiguity check.
        var bindings = resources.stream().filter(resource -> resource.path().equals(selected.path()))
                .map(resource -> resource.entry().bindingId()).toList();
        return webResources.read(runtimeId, selected.path(), bindings, request);
    }

    private List<Bound> boundWeb(ConsultSession session) {
        if (webResources == null) {
            return List.of();
        }
        var routing = routing(session);
        var paths = routing == null ? List.of(session.getSystemSourcePath()) : candidatePaths(routing);
        return bound(paths, webResources::discoverBound);
    }

    public List<ReadonlyResourceGateway.Entry> discover(String runtimeId) {
        var session = session(runtimeId);
        var routing = routing(session);
        if (routing != null) {
            return discover(routing);
        }
        var scope = scope(session, "consult_resources");
        return gateway.discover(scope.sourcePath(), scope.bindings());
    }

    public Object query(String runtimeId, String bindingId, String sql) {
        var session = session(runtimeId);
        var routing = routing(session);
        if (routing != null) {
            return queryBound(requireBound(boundDatabases(routing), bindingId), sql);
        }
        var scope = scope(session, "consult_resource_query");
        if (!scope.bindings().contains(bindingId)) {
            throw new IllegalArgumentException("本咨询未选择该数据库；请到Agent管理的业务咨询流程节点配置资源后发布，新建咨询使用新选择");
        }
        return gateway.query(scope.sourcePath(), scope.bindings(), bindingId, sql);
    }

    public List<ReadonlyResourceGateway.Entry> discover(ConsultSourceRouting scope) {
        return boundDatabases(scope).stream().map(Bound::entry).toList();
    }

    public List<ReadonlyResourceGateway.Entry> discoverExternal(ConsultSourceRouting scope) {
        return externalDatabases(scope).stream().map(Bound::entry)
                .map(entry -> new ReadonlyResourceGateway.Entry(entry.bindingId(), entry.systemId(), entry.systemName(),
                        entry.name(), entry.environment(), null, entry.state(), null, null, entry.kind())).toList();
    }

    public DatabaseQuery queryExternal(ConsultSourceRouting scope, String bindingId, String sql) {
        var selected = requireBound(externalDatabases(scope), bindingId);
        return new DatabaseQuery(selected.entry().environment(), queryBound(selected, sql));
    }

    private Object queryBound(Bound selected, String sql) {
        String bindingId = selected.entry().bindingId();
        return gateway.query(selected.path(), List.of(bindingId), bindingId, sql);
    }

    private List<Bound> boundDatabases(ConsultSourceRouting scope) {
        return bound(candidatePaths(scope), gateway::discoverBound);
    }

    private List<Bound> externalDatabases(ConsultSourceRouting scope) {
        return boundDatabases(scope).stream()
                .filter(resource -> "UAT".equals(resource.entry().environment())
                        && "AVAILABLE".equals(resource.entry().state())).toList();
    }

    public record DatabaseQuery(String environment, Object result) {}

    private ConsultSession session(String runtimeId) {
        return sessions.findByDevSessionId(runtimeId)
                .orElseThrow(() -> new IllegalArgumentException("未关联咨询会话"));
    }

    private ConsultSourceRouting routing(ConsultSession session) {
        return sourceRouting == null
                ? ConsultSourceRouting.read(session.getEvidenceRouteSnapshot())
                : sourceRouting.current(session);
    }

    private static List<String> candidatePaths(ConsultSourceRouting routing) {
        return routing.projects().stream()
                .filter(project -> routing.automatic() || project.id().equals(routing.focusedProject()))
                .map(ConsultSourceRouting.Project::path).toList();
    }

    private static List<Bound> bound(List<String> paths,
            java.util.function.Function<String, List<ReadonlyResourceGateway.Entry>> discover) {
        var result = new java.util.ArrayList<Bound>();
        for (String path : paths) {
            try {
                discover.apply(path).forEach(entry -> result.add(new Bound(path, entry)));
            } catch (IllegalArgumentException unavailable) {
                // A source-only candidate without a registered resource should not block the other projects.
            }
        }
        return List.copyOf(result);
    }

    private static Bound requireBound(List<Bound> resources, String id) {
        var matches = resources.stream().filter(resource -> resource.entry().bindingId().equals(id)).toList();
        if (matches.size() != 1) {
            throw new IllegalArgumentException("资源未唯一关联到本咨询的授权系统，请从资源发现结果选择");
        }
        return matches.getFirst();
    }

    private Scope scope(ConsultSession session, String tool) {
        var snapshot = workflows.session(session.getSessionId())
                .orElseThrow(() -> new IllegalArgumentException("咨询没有冻结的资源配置"));
        var nodes = ConsultDatabasePolicy.effective(snapshot.workflow()).nodes().stream()
                .filter(node -> node.enabled() && node.tools().contains(tool)).toList();
        if (nodes.isEmpty()) throw new IllegalArgumentException("本咨询未装配该资源工具");
        return new Scope(session.getSystemSourcePath(), nodes.stream()
                .flatMap(node -> node.resourceBindingIds().stream()).distinct().toList());
    }
    private record Scope(String sourcePath, List<String> bindings) { }
    private record Bound(String path, ReadonlyResourceGateway.Entry entry) { }
}
