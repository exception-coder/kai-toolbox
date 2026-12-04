package com.exceptioncoder.toolbox.ops.service;

import static org.junit.jupiter.api.Assertions.assertThrows;
import org.junit.jupiter.api.Test;

class ConsultSqlConcurrencyTest {
    @Test void appliesPerDatasourceAndSharedLimitsAndRecoversOnRelease() {
        var capacity = new ConsultSqlConcurrency(4, 2);
        capacity.acquire("oracle");
        capacity.acquire("oracle");
        assertThrows(IllegalArgumentException.class, () -> capacity.acquire("oracle"));
        capacity.acquire("mysql");
        capacity.acquire("another");
        assertThrows(IllegalArgumentException.class, () -> capacity.acquire("different"));
        capacity.release("oracle");
        capacity.acquire("oracle");
        capacity.release("another");
        capacity.acquire("different");
    }
}
