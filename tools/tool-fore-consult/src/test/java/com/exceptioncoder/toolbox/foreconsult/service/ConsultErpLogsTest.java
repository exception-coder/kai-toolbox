package com.exceptioncoder.toolbox.foreconsult.service;

import static org.assertj.core.api.Assertions.assertThat;
import org.junit.jupiter.api.Test;

class ConsultErpLogsTest {
    @Test void keepsContextAcrossSeverityLevelsAndSuppressesCredentialLines() {
        var snippets = ConsultErpLogs.context("""
                first partial line request-123
                INFO opening workflow
                WARN request-123 pending
                DEBUG authorization: hidden
                ERROR operation failed
                """, "request-123", true);
        assertThat(snippets).hasSize(1);
        assertThat(snippets.getFirst()).containsExactly("INFO opening workflow", "WARN request-123 pending",
                "[敏感日志行已隐藏]", "ERROR operation failed");
    }
}
