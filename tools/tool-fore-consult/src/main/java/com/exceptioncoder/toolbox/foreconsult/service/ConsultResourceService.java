package com.exceptioncoder.toolbox.foreconsult.service;

import com.exceptioncoder.toolbox.common.resource.ReadonlyResourceGateway;
import com.exceptioncoder.toolbox.foreconsult.domain.ConsultDatabasePolicy;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultSessionRepository;
import com.exceptioncoder.toolbox.foreconsult.repository.ConsultWorkflowRepository;
import org.springframework.stereotype.Service;
import java.util.List;

/** 数据库读取冻结节点选择，网页读取当前系统绑定；不接受客户端指定系统或连接。 */
@Service
public class ConsultResourceService {
    @org.springframework.beans.factory.annotation.Autowired
    private ConsultSourceRoutingService sourceRouting;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.common.resource.WebResourceGateway webResources;
    @org.springframework.beans.factory.annotation.Autowired
    private ConsultPersonalWebService personalWeb;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.foreconsult.backend.ConsultAnalysisSourceScope externalScope;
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
        List<ReadonlyResourceGateway.Entry> shared;
        try { shared = webResources.discoverBound(webSourcePath(runtimeId)); }
        catch (IllegalArgumentException unavailable) {
            shared = List.of(); // 无公共账号时仍允许发现本人账号，或引导用户直接填写表单。
        }
        return java.util.stream.Stream.concat(shared.stream(), personal.stream()).toList();
    }

    public Object webPage(String runtimeId, com.exceptioncoder.toolbox.common.resource.WebResourceGateway.Request request) {
        if (request.bindingId() != null && request.bindingId().startsWith("personal-")) {
            return personalWeb.read(sessions.findByDevSessionId(runtimeId).orElseThrow(), request);
        }
        String sourcePath = webSourcePath(runtimeId);
        var bindings = webResources.discoverBound(sourcePath).stream()
                .map(ReadonlyResourceGateway.Entry::bindingId).toList();
        return webResources.read(runtimeId, sourcePath, bindings, request);
    }

    private String webSourcePath(String runtimeId) {
        var session = sessions.findByDevSessionId(runtimeId)
                .orElseThrow(() -> new IllegalArgumentException("未关联咨询会话"));
        var routing = sourceRouting == null
                ? com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting.read(session.getEvidenceRouteSnapshot())
                : sourceRouting.current(session);
        if (routing != null && routing.focusedProject() == null) {
            throw new IllegalArgumentException("尚未定位服务端系统，请先通过 source_projects 确认有证据的服务端焦点，再发现该系统的Web账号");
        }
        return session.getSystemSourcePath();
    }

    public List<ReadonlyResourceGateway.Entry> discover(String runtimeId) {
        if (runtimeId.startsWith("external-")) {
            var bindings = externalScope.databaseBindings(runtimeId);
            if (bindings.isEmpty()) return List.of();
            return externalScope.resolve(runtimeId, null, null).projects().stream()
                    .flatMap(project -> externalResources(project.path(), bindings).stream()).distinct().toList();
        }
        var scope = scope(runtimeId, "consult_resources");
        return gateway.discover(scope.sourcePath(), scope.bindings());
    }

    public Object query(String runtimeId, String bindingId, String sql) {
        if (runtimeId.startsWith("external-")) {
            var bindings = externalScope.databaseBindings(runtimeId);
            if (!bindings.contains(bindingId)) {
                throw new IllegalArgumentException("该应用未获此数据库的查询授权");
            }
            var target = externalScope.resolve(runtimeId, null, null).projects().stream()
                    .flatMap(project -> externalResources(project.path(), List.of(bindingId)).stream()
                            .filter(resource -> "AVAILABLE".equals(resource.state()))
                            .map(resource -> java.util.Map.entry(project.path(), resource)))
                    .findFirst().orElseThrow(() -> new IllegalArgumentException("该数据库不属于本轮授权项目或当前不可查询"));
            return externalScope.queryDatabase(runtimeId, target.getValue().environment(), () -> {
                try {
                    return gateway.query(target.getKey(), List.of(bindingId), bindingId, sql);
                } catch (RuntimeException error) {
                    throw new IllegalArgumentException("数据库只读查询未成功，请核对查询条件或请维护人员核对资源日志");
                }
            });
        }
        var scope = scope(runtimeId, "consult_resource_query");
        if (!scope.bindings().contains(bindingId)) {
            throw new IllegalArgumentException("本咨询未选择该数据库；请到Agent管理的业务咨询流程节点配置资源后发布，新建咨询使用新选择");
        }
        return gateway.query(scope.sourcePath(), scope.bindings(), bindingId, sql);
    }

    private List<ReadonlyResourceGateway.Entry> externalResources(String sourcePath, List<String> bindings) {
        try {
            return gateway.discover(sourcePath, bindings).stream()
                    .map(entry -> new ReadonlyResourceGateway.Entry(entry.bindingId(), entry.systemId(), entry.systemName(),
                            entry.name(), entry.environment(), null, entry.state(), null)).toList();
        } catch (IllegalArgumentException unavailable) {
            return List.of();
        }
    }

    private Scope scope(String runtimeId, String tool) {
        var session = sessions.findByDevSessionId(runtimeId)
                .orElseThrow(() -> new IllegalArgumentException("未关联咨询会话"));
        var routing = sourceRouting == null
                ? com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting.read(session.getEvidenceRouteSnapshot())
                : sourceRouting.current(session);
        if (routing != null && routing.focusedProject() == null) {
            throw new IllegalArgumentException("尚未定位服务端，请先探索源码并通过 source_projects 保存有证据的服务端焦点；不能按启动锚点查询数据库");
        }
        var snapshot = workflows.session(session.getSessionId())
                .orElseThrow(() -> new IllegalArgumentException("咨询没有冻结的资源配置"));
        var nodes = ConsultDatabasePolicy.effective(snapshot.workflow()).nodes().stream()
                .filter(node -> node.enabled() && node.tools().contains(tool)).toList();
        if (nodes.isEmpty()) throw new IllegalArgumentException("本咨询未装配该资源工具");
        return new Scope(session.getSystemSourcePath(), nodes.stream()
                .flatMap(node -> node.resourceBindingIds().stream()).distinct().toList());
    }
    private record Scope(String sourcePath, List<String> bindings) { }
}
