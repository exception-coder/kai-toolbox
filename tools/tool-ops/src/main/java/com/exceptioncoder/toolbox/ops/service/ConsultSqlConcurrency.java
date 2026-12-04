package com.exceptioncoder.toolbox.ops.service;

import java.util.HashMap;
import java.util.Map;

/** 咨询在进入共享 JDBC 池前即限制并发，预检和取数共用同一个名额。 */
final class ConsultSqlConcurrency {
    private final int totalLimit;
    private final int datasourceLimit;
    private final Map<String, Integer> activeByDatasource = new HashMap<>();
    private int active;

    ConsultSqlConcurrency(int totalLimit, int datasourceLimit) {
        if (datasourceLimit < 1 || totalLimit < datasourceLimit) {
            throw new IllegalArgumentException("咨询 SQL 并发配置无效");
        }
        this.totalLimit = totalLimit;
        this.datasourceLimit = datasourceLimit;
    }

    synchronized void acquire(String datasource) {
        int onDatasource = activeByDatasource.getOrDefault(datasource, 0);
        if (active >= totalLimit || onDatasource >= datasourceLimit) {
            throw new IllegalArgumentException("CONSULT_SQL_BUSY: 查询并发已满，原 SQL 未执行，请稍后再查");
        }
        activeByDatasource.put(datasource, onDatasource + 1);
        active++;
    }

    synchronized void release(String datasource) {
        int onDatasource = activeByDatasource.get(datasource);
        if (onDatasource == 1) activeByDatasource.remove(datasource);
        else activeByDatasource.put(datasource, onDatasource - 1);
        active--;
    }
}
