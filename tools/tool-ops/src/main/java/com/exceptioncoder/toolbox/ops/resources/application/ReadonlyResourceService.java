package com.exceptioncoder.toolbox.ops.resources.application;

import com.exceptioncoder.toolbox.common.resource.ProjectSystemDirectory;
import com.exceptioncoder.toolbox.common.resource.ReadonlyResourceGateway;
import com.exceptioncoder.toolbox.common.resource.ResourceCall;
import org.springframework.stereotype.Service;
import java.nio.file.Path;
import java.util.List;

/** 咨询仅复用 QUERY，不能访问应用 CALL。 */
@Service
@lombok.extern.slf4j.Slf4j
public class ReadonlyResourceService implements ReadonlyResourceGateway {
    private final SystemResourceService resources;
    private final List<ProjectSystemDirectory> directories;

    public ReadonlyResourceService(SystemResourceService resources, List<ProjectSystemDirectory> directories) {
        this.resources = resources;
        this.directories = directories;
    }

    @Override
    public List<Entry> catalog() {
        return directories.stream().flatMap(directory -> directory.systems().stream())
                .flatMap(this::entries).toList();
    }

    private java.util.stream.Stream<Entry> entries(ProjectSystemDirectory.SystemIdentity system) {
        return resources.discover(system.id()).stream()
                        .filter(item -> !"application".equals(item.binding().providerId()))
                        .filter(item -> item.resource() == null || item.resource().capabilities().contains("QUERY"))
                        .map(item -> new Entry(item.binding().id(), system.id(), system.name(),
                                item.resource() == null ? item.binding().resourceId() : item.resource().name(),
                                item.resource() == null ? "UNKNOWN" : item.resource().environment(),
                                item.binding().purpose(), item.state(), item.resource() == null ? "/tools/reqpool/resources"
                                        : item.resource().configurationUrl(),
                                item.resource() == null ? null : item.resource().endpoint()));
    }

    @Override
    public List<Entry> discover(String sourcePath, List<String> bindingIds) {
        return discoverBound(sourcePath).stream().filter(entry -> bindingIds.contains(entry.bindingId())).toList();
    }

    @Override
    public List<Entry> discoverBound(String sourcePath) {
        return entries(systemForPath(sourcePath)).toList();
    }

    @Override
    public Object query(String sourcePath, List<String> bindingIds, String bindingId, String sql) {
        var resource = discover(sourcePath, bindingIds).stream().filter(entry -> entry.bindingId().equals(bindingId))
                .findFirst().orElseThrow(() -> new IllegalArgumentException("资源未在本咨询配置中授权或不属于当前系统"));
        if (!"AVAILABLE".equals(resource.state())) throw new IllegalArgumentException("资源当前不可查询：" + resource.state());
        try {
            Object result = resources.execute(bindingId, new ResourceCall("QUERY", sql, null, null, null, null));
            log.info("consult_resource_query system={} binding={} environment={} status=OK",
                    resource.systemId(), resource.bindingId(), resource.environment());
            var evidenceResource = new Entry(resource.bindingId(), resource.systemId(), resource.systemName(),
                    resource.name(), resource.environment(), null, resource.state(), null);
            return new QueryEvidence(evidenceResource, result);
        } catch (RuntimeException error) {
            log.warn("consult_resource_query system={} binding={} environment={} status=FAILED",
                    resource.systemId(), resource.bindingId(), resource.environment());
            throw error;
        }
    }

    /** 查询结果自带已核验的资源与环境，不向模型返回连接串或凭据。 */
    public record QueryEvidence(Entry resource, Object result) { }

    private ProjectSystemDirectory.SystemIdentity systemForPath(String sourcePath) {
        if (sourcePath == null || sourcePath.isBlank()) throw new IllegalArgumentException("咨询缺少目标源码目录");
        Path target = Path.of(sourcePath).toAbsolutePath().normalize();
        var matches = directories.stream().flatMap(directory -> directory.systems().stream())
                .filter(system -> system.sourcePath() != null && !system.sourcePath().isBlank()
                        && Path.of(system.sourcePath()).toAbsolutePath().normalize().equals(target)).toList();
        if (matches.size() != 1) throw new IllegalArgumentException("咨询目录未唯一关联项目库系统，请检查系统资源关联");
        return matches.getFirst();
    }
}
