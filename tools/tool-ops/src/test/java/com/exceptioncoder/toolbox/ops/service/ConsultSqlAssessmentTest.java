package com.exceptioncoder.toolbox.ops.service;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import com.exceptioncoder.toolbox.ops.domain.DatasourceType;
import com.exceptioncoder.toolbox.ops.domain.OpsDatasource;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.Statement;
import java.sql.Types;
import java.io.StringReader;
import org.junit.jupiter.api.Test;

class ConsultSqlAssessmentTest {
    @Test void mysqlBlocksHighScanBeforeExecutingOriginalSql() throws Exception {
        var pool = mock(OpsDataSourcePool.class);
        var ds = mock(OpsDatasource.class);
        var connection = mock(Connection.class);
        var planStatement = mock(Statement.class);
        var plan = mock(ResultSet.class);
        String sql = "select count(*) from order_items";
        when(ds.getType()).thenReturn(DatasourceType.MYSQL);
        when(pool.borrowSqlForConsult(ds)).thenReturn(connection);
        when(connection.createStatement()).thenReturn(planStatement);
        when(planStatement.executeQuery("EXPLAIN " + sql)).thenReturn(plan);
        when(plan.next()).thenReturn(true, false);
        when(plan.getLong("rows")).thenReturn(1_200_000L);
        var error = assertThrows(IllegalArgumentException.class,
                () -> new SqlConnector(pool).queryForConsult(ds, sql, 200));
        assertTrue(error.getMessage().contains("CONSULT_SQL_RISK_HIGH"));
        assertTrue(error.getMessage().contains("1200000"));
        verify(connection, times(1)).createStatement();
        verify(planStatement, never()).execute(sql);
        var lifecycle = inOrder(connection);
        lifecycle.verify(connection).setNetworkTimeout(any(), eq(12_000));
        lifecycle.verify(connection).setNetworkTimeout(any(), eq(0));
        lifecycle.verify(connection).close();
    }

    @Test void oracleReadsCachedPlanWithoutExecutingExplainPlanAndBoundsLargeText() throws Exception {
        var pool = mock(OpsDataSourcePool.class);
        var ds = mock(OpsDatasource.class);
        var connection = mock(Connection.class);
        var cursorStatement = mock(PreparedStatement.class);
        var planStatement = mock(PreparedStatement.class);
        var statement = mock(Statement.class);
        var cursor = mock(ResultSet.class);
        var plan = mock(ResultSet.class);
        var results = mock(ResultSet.class);
        var columns = mock(ResultSetMetaData.class);
        String sql = "select note from orders where id = 100";
        when(ds.getType()).thenReturn(DatasourceType.ORACLE);
        when(pool.borrowSqlForConsult(ds)).thenReturn(connection);
        when(connection.prepareStatement(contains("FROM v$sql\n"))).thenReturn(cursorStatement);
        when(connection.prepareStatement(contains("FROM v$sql_plan"))).thenReturn(planStatement);
        when(cursorStatement.executeQuery()).thenReturn(cursor);
        when(cursor.next()).thenReturn(true);
        when(cursor.getString(1)).thenReturn("abc");
        when(planStatement.executeQuery()).thenReturn(plan);
        when(plan.next()).thenReturn(true, false);
        when(plan.getString(1)).thenReturn("TABLE ACCESS");
        when(plan.getString(2)).thenReturn("BY INDEX ROWID");
        when(plan.getLong(3)).thenReturn(1L);
        when(connection.createStatement()).thenReturn(statement);
        when(statement.execute(sql)).thenReturn(true);
        when(statement.getResultSet()).thenReturn(results);
        when(results.getMetaData()).thenReturn(columns);
        when(columns.getColumnCount()).thenReturn(1);
        when(columns.getColumnLabel(1)).thenReturn("NOTE");
        when(columns.getColumnType(1)).thenReturn(Types.CLOB);
        when(results.next()).thenReturn(true, true, false);
        when(results.getCharacterStream(1)).thenReturn(new StringReader("ok"), new StringReader("x".repeat(100_000)));

        var response = new SqlConnector(pool).queryForConsult(ds, sql, 200);
        assertEquals("ORACLE_CACHED_PLAN", response.assessment().source());
        assertEquals(1, response.result().rowCount());
        assertTrue(response.result().truncated());
        verify(cursorStatement).setString(1, sql);
        verify(statement).setQueryTimeout(12);
        verify(statement).setMaxRows(201);
        verify(statement, never()).execute(startsWith("EXPLAIN"));
        verify(connection).close();

        when(plan.next()).thenReturn(true, false);
        when(plan.getString(2)).thenReturn("FULL");
        when(plan.getLong(4)).thenReturn(500_000L);
        var large = ConsultSqlAssessment.inspect(connection, DatasourceType.ORACLE, sql);
        assertEquals("HIGH", large.status());
        assertEquals(500_000L, large.estimatedRowsExamined());
    }

    @Test void unavailablePlanAllowsOnlyNarrowFallbacks() {
        assertEquals("UNASSESSED", ConsultSqlAssessment.unknown(
                "select id, status from orders where order_no = 'ABC-123'", "无计划").status());
        for (String sql : new String[]{"select count(*) from orders", "select id from orders where id = id",
                "select id from orders where id = 1 or id > 0", "select id from orders where id = 1 order by id"}) {
            assertThrows(IllegalArgumentException.class, () -> ConsultSqlAssessment.unknown(sql, "无计划").requireWithinBudget());
        }
    }
}
