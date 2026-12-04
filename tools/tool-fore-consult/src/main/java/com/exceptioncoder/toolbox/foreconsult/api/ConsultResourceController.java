package com.exceptioncoder.toolbox.foreconsult.api;

import com.exceptioncoder.toolbox.common.auth.annotation.RequireRole;
import com.exceptioncoder.toolbox.common.resource.ReadonlyResourceGateway;
import com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceService;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import com.exceptioncoder.toolbox.foreconsult.service.ConsultResourceAccess;
import java.util.List;

/** 资源管理目录与会话限定的只读工具适配。 */
@RestController
@RequestMapping("/api/fore-consult/resources")
public class ConsultResourceController {
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.foreconsult.service.ConsultSourceRoutingService routing;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.foreconsult.service.ConsultSourceSyncService sourceSync;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.foreconsult.backend.ConsultAnalysisSourceScope analysisSource;
    @org.springframework.beans.factory.annotation.Autowired
    private com.exceptioncoder.toolbox.foreconsult.service.ConsultErpLogs erpLogs;
    private final ConsultResourceService service;
    private final ConsultResourceAccess access;
    public ConsultResourceController(ConsultResourceService service,
                                     ConsultResourceAccess access) {
        this.service = service; this.access = access;
    }

    @GetMapping @RequireRole("ADMIN")
    public List<ReadonlyResourceGateway.Entry> catalog() { return service.catalog(); }

    @GetMapping("/sessions/{runtimeId}")
    public List<ReadonlyResourceGateway.Entry> discover(@PathVariable String runtimeId,
            @RequestHeader(value = "X-Consult-Resource-Token", required = false) String token) {
        access.require(runtimeId, token);
        return runtimeId.startsWith("external-") ? service.discoverExternal(analysisSource.resolve(runtimeId, null, null))
                : service.discover(runtimeId);
    }

    @PostMapping("/sessions/{runtimeId}/query")
    public Object query(@PathVariable String runtimeId, @RequestBody Query request,
                        @RequestHeader(value = "X-Consult-Resource-Token", required = false) String token) {
        access.require(runtimeId, token);
        return runtimeId.startsWith("external-")
                ? analysisSource.recordDatabaseQuery(runtimeId, service.queryExternal(
                        analysisSource.resolve(runtimeId, null, null), request.bindingId(), request.sql()))
                : service.query(runtimeId, request.bindingId(), request.sql());
    }
    public record Query(String bindingId, String sql) { }

    @PostMapping("/sessions/{runtimeId}/erp-logs")
    public Object erpLogs(@PathVariable String runtimeId, @RequestBody ErpLogQuery request,
            @RequestHeader(value = "X-Consult-Resource-Token", required = false) String token) {
        access.require(runtimeId, token);
        analysisSource.resolve(runtimeId, null, null);
        analysisSource.resolve(runtimeId, erpLogs.project(), null);
        return analysisSource.recordErpLogs(runtimeId, erpLogs.search(request.date(), request.keyword()));
    }

    public record ErpLogQuery(java.time.LocalDate date, String keyword) { }

    @GetMapping("/sessions/{runtimeId}/web")
    public Object webResources(@PathVariable String runtimeId,
            @RequestHeader(value = "X-Consult-Resource-Token", required = false) String token) {
        access.require(runtimeId, token);
        return runtimeId.startsWith("external-") ? service.webResources(analysisSource.resolve(runtimeId, null, null))
                : service.webResources(runtimeId);
    }

    @PostMapping("/sessions/{runtimeId}/web")
    public Object webPage(@PathVariable String runtimeId,
            @jakarta.validation.Valid @RequestBody com.exceptioncoder.toolbox.common.resource.WebResourceGateway.Request request,
            @RequestHeader(value = "X-Consult-Resource-Token", required = false) String token) {
        access.require(runtimeId, token);
        return runtimeId.startsWith("external-") ? service.webPage(runtimeId, analysisSource.resolve(runtimeId, null, null), request)
                : service.webPage(runtimeId, request);
    }

    @GetMapping("/sessions/{runtimeId}/source-routing")
    public Object sourceRouting(@PathVariable String runtimeId,
            @org.springframework.web.bind.annotation.RequestParam(required = false) String project,
            @org.springframework.web.bind.annotation.RequestParam(required = false) String path,
            @RequestHeader(value = "X-Consult-Resource-Token", required = false) String token) {
        access.require(runtimeId, token);
        var scope = runtimeId.startsWith("external-") ? analysisSource.resolve(runtimeId, project, path)
                : routing.forRuntime(runtimeId, project, path);
        return scope == null ? com.fasterxml.jackson.databind.node.NullNode.getInstance() : scope;
    }

    /** 同步是显式写动作，不能挂在只读路由GET上。 */
    @PostMapping("/sessions/{runtimeId}/source-sync")
    public com.exceptioncoder.toolbox.foreconsult.service.ConsultSourceSyncService.Result synchronizeSource(
            @PathVariable String runtimeId, @RequestBody SourceSync request,
            @RequestHeader(value = "X-Consult-Resource-Token", required = false) String token) {
        access.require(runtimeId, token);
        return sourceSync.synchronize(runtimeId, request.project());
    }

    public record SourceSync(String project) { }

    @PostMapping("/sessions/{runtimeId}/source-routing")
    public com.exceptioncoder.toolbox.foreconsult.domain.ConsultSourceRouting selectSource(@PathVariable String runtimeId,
            @RequestBody SelectSource request,
            @RequestHeader(value = "X-Consult-Resource-Token", required = false) String token) {
        access.require(runtimeId, token);
        return routing.focusRuntime(runtimeId, request.project(), request.evidencePath(), request.reason());
    }

    public record SelectSource(String project, String evidencePath, String reason) { }
}
