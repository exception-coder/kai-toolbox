package com.exceptioncoder.toolbox.common.resource;

import java.util.List;

/** 只读数据库资源公共端口；配置和凭据由提供方持有。 */
public interface ReadonlyResourceGateway {
    List<Entry> catalog();
    List<Entry> discover(String sourcePath, List<String> bindingIds);
    default List<Entry> discoverBound(String sourcePath) {
        return discover(sourcePath, catalog().stream().map(Entry::bindingId).toList());
    }
    Object query(String sourcePath, List<String> bindingIds, String bindingId, String sql);

    record Entry(String bindingId, String systemId, String systemName, String name,
                 String environment, String purpose, String state, String configurationUrl, String endpoint, String kind) {
        public Entry(String bindingId, String systemId, String systemName, String name,
                     String environment, String purpose, String state, String configurationUrl, String endpoint) {
            this(bindingId, systemId, systemName, name, environment, purpose, state, configurationUrl, endpoint, "DB");
        }
        public Entry(String bindingId, String systemId, String systemName, String name,
                     String environment, String purpose, String state, String configurationUrl) {
            this(bindingId, systemId, systemName, name, environment, purpose, state, configurationUrl, null);
        }
    }
}
