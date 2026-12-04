package com.exceptioncoder.toolbox.ops.service;

import com.exceptioncoder.toolbox.ops.domain.DatasourceType;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.Locale;

/** 咨询查询的执行前评估。使用估算值判断预算，不把计划估算当成实际扫描量。 */
public record ConsultSqlAssessment(String status, String source, Long estimatedRowsExamined, String explanation) {
    private static final long SCAN_BUDGET = 100_000;
    private static final long TEMPORARY_WORK_BUDGET = 32L * 1024 * 1024;
    private static final int PLAN_TIMEOUT_SECONDS = 3;
    private static final int MAX_PLAN_STEPS = 100;

    static ConsultSqlAssessment inspect(Connection conn, DatasourceType type, String sql) {
        try {
            return switch (type) {
                case MYSQL -> mysql(conn, sql);
                case ORACLE -> oracle(conn, sql);
                default -> unknown(sql, "当前数据库没有可用计划检查");
            };
        } catch (SQLException e) {
            return unknown(sql, "执行计划不可读或检查超时");
        }
    }

    private static ConsultSqlAssessment mysql(Connection conn, String sql) throws SQLException {
        long work = 0;
        long fanout = 1;
        int previousBlock = -1;
        int steps = 0;
        try (var stmt = conn.createStatement()) {
            stmt.setQueryTimeout(PLAN_TIMEOUT_SECONDS);
            stmt.setMaxRows(MAX_PLAN_STEPS + 1);
            try (var plan = stmt.executeQuery("EXPLAIN " + sql)) {
                while (plan.next()) {
                    if (++steps > MAX_PLAN_STEPS) return unknown(sql, "MySQL 执行计划过长");
                    var block = plan.getInt("id");
                    if (block != previousBlock) {
                        fanout = 1;
                        previousBlock = block;
                    }
                    long rows = plan.getLong("rows");
                    if (plan.wasNull() && plan.getString("table") != null) {
                        return unknown(sql, "MySQL 部分执行步骤缺少行数估算");
                    }
                    String selectType = plan.getString("select_type");
                    if (selectType != null && (selectType.startsWith("DEPENDENT") || selectType.startsWith("UNCACHEABLE"))) {
                        return unknown(sql, "MySQL 存在需反复执行的子查询，无法可靠估算扫描量");
                    }
                    long scanned = rows > Long.MAX_VALUE / fanout ? Long.MAX_VALUE : rows * fanout;
                    work = scanned > Long.MAX_VALUE - work ? Long.MAX_VALUE : work + scanned;
                    if (work > SCAN_BUDGET) return assessed("MYSQL_EXPLAIN", work);
                    String extra = plan.getString("Extra");
                    if (extra != null && (extra.contains("Using filesort") || extra.contains("Using temporary"))
                            && scanned > SCAN_BUDGET / 2) {
                        return new ConsultSqlAssessment("HIGH", "MYSQL_EXPLAIN", work,
                                "执行计划包含大范围排序或临时表，请缩小范围或调整查询。");
                    }
                    fanout = Math.max(1, scanned);
                }
            }
        }
        return steps == 0 ? unknown(sql, "MySQL 未返回执行计划") : assessed("MYSQL_EXPLAIN", work);
    }

    private static ConsultSqlAssessment oracle(Connection conn, String sql) throws SQLException {
        if (sql.length() > 1_000) return unknown(sql, "SQL 超出 Oracle 游标文本匹配范围");
        String cursorSql = """
                SELECT sql_id, child_number FROM (
                  SELECT sql_id, child_number FROM v$sql
                  WHERE sql_text = ? AND DBMS_LOB.GETLENGTH(sql_fulltext) = LENGTH(?)
                    AND parsing_schema_name = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')
                  ORDER BY last_active_time DESC
                ) WHERE ROWNUM = 1
                """;
        String sqlId;
        int child;
        try (var stmt = conn.prepareStatement(cursorSql)) {
            stmt.setQueryTimeout(PLAN_TIMEOUT_SECONDS);
            stmt.setString(1, sql);
            stmt.setString(2, sql);
            try (var cursor = stmt.executeQuery()) {
                if (!cursor.next()) return unknown(sql, "Oracle 没有同一 SQL 的缓存执行计划");
                sqlId = cursor.getString(1);
                child = cursor.getInt(2);
            }
        }
        String planSql = """
                SELECT p.operation, p.options, p.cardinality, t.num_rows, p.temp_space
                FROM v$sql_plan p
                LEFT JOIN all_tables t ON t.owner = p.object_owner AND t.table_name = p.object_name
                WHERE p.sql_id = ? AND p.child_number = ?
                """;
        long work = 0;
        int steps = 0;
        try (var stmt = conn.prepareStatement(planSql)) {
            stmt.setQueryTimeout(PLAN_TIMEOUT_SECONDS);
            stmt.setMaxRows(MAX_PLAN_STEPS + 1);
            stmt.setString(1, sqlId);
            stmt.setInt(2, child);
            try (var plan = stmt.executeQuery()) {
                while (plan.next()) {
                    if (++steps > MAX_PLAN_STEPS) return unknown(sql, "Oracle 缓存执行计划过长");
                    String operation = plan.getString(1);
                    String options = plan.getString(2);
                    long rows = plan.getLong(3);
                    boolean estimateMissing = plan.wasNull();
                    if ("NESTED LOOPS".equals(operation) || "REMOTE".equals(operation)
                            || ("INDEX".equals(operation) && options != null && options.contains("SCAN") && options.contains("FULL"))) {
                        return unknown(sql, "Oracle 缓存计划包含重复、远程或全索引扫描，无法可靠估算");
                    }
                    if ("TABLE ACCESS".equals(operation) && "FULL".equals(options)) {
                        rows = plan.getLong(4);
                        estimateMissing = plan.wasNull();
                    }
                    if (estimateMissing && ("TABLE ACCESS".equals(operation) || "INDEX".equals(operation))) {
                        return unknown(sql, "Oracle 缓存计划缺少扫描统计");
                    }
                    work = rows > Long.MAX_VALUE - work ? Long.MAX_VALUE : work + rows;
                    if (work > SCAN_BUDGET) return assessed("ORACLE_CACHED_PLAN", work);
                    if (plan.getLong(5) > TEMPORARY_WORK_BUDGET) {
                        return new ConsultSqlAssessment("HIGH", "ORACLE_CACHED_PLAN", work,
                                "Oracle 计划的临时空间估算超过咨询预算，请缩小排序或聚合范围。");
                    }
                }
            }
        }
        return steps == 0 ? unknown(sql, "Oracle 缓存计划已失效") : assessed("ORACLE_CACHED_PLAN", work);
    }

    private static ConsultSqlAssessment assessed(String source, long rows) {
        return new ConsultSqlAssessment(rows > SCAN_BUDGET ? "HIGH" : "ASSESSED", source, rows,
                rows > SCAN_BUDGET ? "估算扫描量超过咨询预算，请优化过滤或连接条件后再查。" : "估算扫描量在咨询预算内。");
    }

    static ConsultSqlAssessment unknown(String sql, String reason) {
        String shape = SqlStatementPolicy.stripCommentsAndQuotedText(sql).toUpperCase(Locale.ROOT);
        // 无计划时只放行常量查询或带等值绑定且无批量算子的单表查证。
        boolean pointLookup = shape.matches("(?s)^\\s*SELECT\\s+[\\w.$#]+(?:\\s*,\\s*[\\w.$#]+)*"
                + "\\s+FROM\\s+[\\w.$#]+\\s+WHERE\\s+[A-Z_$#][\\w.$#]*\\s*=\\s*(?:-?\\d+\\s*)?$");
        boolean constant = shape.matches("(?s)^\\s*SELECT\\s+\\d+\\s*$");
        return new ConsultSqlAssessment(pointLookup || constant ? "UNASSESSED" : "UNASSESSED_BLOCKED",
                "NONE", null, reason + "。请使用具体业务标识及必要列，避免大范围聚合、排序或连接。");
    }

    void requireWithinBudget() {
        if ("HIGH".equals(status) || "UNASSESSED_BLOCKED".equals(status)) {
            String estimate = estimatedRowsExamined == null ? "" : " 估算扫描行数约 " + estimatedRowsExamined + "。";
            throw new IllegalArgumentException("CONSULT_SQL_RISK_" + status + ": 原查询未执行。" + estimate + explanation);
        }
    }
}
