package com.exceptioncoder.toolbox.claudechat.config;

import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;

/**
 * 轻量幂等迁移：给既有库的 claude_chat_session 补 engine 列。
 *
 * <p>SchemaInitializer 的朴素分号切分每次启动都跑且要求 DDL 幂等（IF NOT EXISTS），
 * 而 {@code ALTER TABLE ... ADD COLUMN} 非幂等（重复执行报 duplicate column），不能放进 schema.sql。
 * 故在此用 try/catch 兜底：新装库（schema.sql 已含 engine 列）会命中「duplicate column」被忽略，
 * 旧库则补列成功。{@link ApplicationReadyEvent} 保证此时表已由 SchemaInitializer 建好。
 */
@Slf4j
@Component
public class ClaudeChatSchemaMigration {

    private final JdbcTemplate jdbc;

    public ClaudeChatSchemaMigration(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @EventListener(ApplicationReadyEvent.class)
    @Order(Ordered.HIGHEST_PRECEDENCE)
    public void addSessionCollaborationScope() {
        boolean present = jdbc.queryForList("PRAGMA table_info(claude_chat_session_temporary_reader)").stream()
                .anyMatch(column -> "collaborate".equals(column.get("name")));
        if (!present) {
            jdbc.execute("ALTER TABLE claude_chat_session_temporary_reader ADD COLUMN collaborate INTEGER NOT NULL DEFAULT 0");
        }
    }

    /** 先补内部续跑上下文列，再允许启动事件恢复队列；真实迁移失败必须显式暴露。 */
    @EventListener(ApplicationReadyEvent.class)
    @Order(Ordered.HIGHEST_PRECEDENCE)
    public void addQueueServerContextColumn() {
        boolean present = jdbc.queryForList("PRAGMA table_info(claude_chat_queued_message)").stream()
                .anyMatch(column -> "server_context".equals(column.get("name")));
        if (!present) {
            jdbc.execute("ALTER TABLE claude_chat_queued_message ADD COLUMN server_context TEXT");
            log.info("[claude-chat] 迁移：待发送队列已补服务端监督上下文列");
        }
    }

    /** 旧待办保留为未完成；重复启动不改写历史数据。 */
    @EventListener(ApplicationReadyEvent.class)
    @Order(Ordered.HIGHEST_PRECEDENCE)
    public void addCommunicationCompletionColumn() {
        boolean present = jdbc.queryForList("PRAGMA table_info(claude_chat_communication_record)").stream()
                .anyMatch(column -> "completed_at".equals(column.get("name")));
        if (!present) {
            jdbc.execute("ALTER TABLE claude_chat_communication_record ADD COLUMN completed_at INTEGER");
            log.info("[claude-chat] 迁移：开发待办已补完成时间列");
        }
    }

    @EventListener(ApplicationReadyEvent.class)
    @Order(Ordered.HIGHEST_PRECEDENCE)
    public void addDiscussionAttachmentColumn() {
        boolean present = jdbc.queryForList("PRAGMA table_info(claude_chat_discussion_message)").stream()
                .anyMatch(column -> "attachment_ids".equals(column.get("name")));
        if (!present) {
            jdbc.execute("ALTER TABLE claude_chat_discussion_message ADD COLUMN attachment_ids TEXT NOT NULL DEFAULT '[]'");
        }
    }

    @EventListener(ApplicationReadyEvent.class)
    public void addEngineColumn() {
        try {
            jdbc.execute("ALTER TABLE claude_chat_session ADD COLUMN engine TEXT DEFAULT 'claude'");
            log.info("[claude-chat] 迁移：claude_chat_session 已补 engine 列");
        } catch (Exception e) {
            // 列已存在（新装库）或表暂不存在：均无需处理，静默忽略
            log.debug("[claude-chat] engine 列迁移跳过：{}", e.getMessage());
        }
        try {
            jdbc.execute("ALTER TABLE claude_chat_session ADD COLUMN engines TEXT");
            log.info("[claude-chat] 迁移：claude_chat_session 已补 engines 列");
        } catch (Exception e) {
            log.debug("[claude-chat] engines 列迁移跳过：{}", e.getMessage());
        }
        try {
            jdbc.execute("ALTER TABLE claude_chat_session ADD COLUMN engine_sessions TEXT");
            log.info("[claude-chat] 迁移：claude_chat_session 已补 engine_sessions 列");
        } catch (Exception e) {
            log.debug("[claude-chat] engine_sessions 列迁移跳过：{}", e.getMessage());
        }
        // 回填：engines 为空的行用当前 engine 初始化，保证列表能显示
        try {
            jdbc.update("UPDATE claude_chat_session SET engines = engine WHERE engines IS NULL OR engines = ''");
        } catch (Exception e) {
            log.debug("[claude-chat] engines 回填跳过：{}", e.getMessage());
        }
        // 第三方网关凭证列（旧库补列；新库 schema.sql 已含）
        try {
            jdbc.execute("ALTER TABLE claude_chat_session ADD COLUMN api_base_url TEXT");
            log.info("[claude-chat] 迁移：claude_chat_session 已补 api_base_url 列");
        } catch (Exception e) {
            log.debug("[claude-chat] api_base_url 列迁移跳过：{}", e.getMessage());
        }
        try {
            jdbc.execute("ALTER TABLE claude_chat_session ADD COLUMN auth_token TEXT");
            log.info("[claude-chat] 迁移：claude_chat_session 已补 auth_token 列");
        } catch (Exception e) {
            log.debug("[claude-chat] auth_token 列迁移跳过：{}", e.getMessage());
        }
        try {
            jdbc.execute("ALTER TABLE claude_chat_session ADD COLUMN codex_home TEXT");
            log.info("[claude-chat] 迁移：claude_chat_session 已补 codex_home 列");
        } catch (Exception e) {
            log.debug("[claude-chat] codex_home 列迁移跳过：{}", e.getMessage());
        }
        addColumn("selected_model", "TEXT");
        addColumn("codex_reasoning_effort", "TEXT");
        addColumn("codex_speed", "TEXT DEFAULT 'default'");
        addColumn("permission_mode", "TEXT NOT NULL DEFAULT 'default'");
        addColumn("execution_policy", "TEXT DEFAULT 'standard'");
        addColumn("consult_evidence_systems", "TEXT");
        // 会话分组列（原在浏览器 localStorage，改后端持久化后跨端/换浏览器可见）
        try {
            jdbc.execute("ALTER TABLE claude_chat_session ADD COLUMN group_name TEXT");
            log.info("[claude-chat] 迁移：claude_chat_session 已补 group_name 列");
        } catch (Exception e) {
            log.debug("[claude-chat] group_name 列迁移跳过：{}", e.getMessage());
        }
        addColumn("subgroup_name", "TEXT");
        addColumn("favorite", "INTEGER NOT NULL DEFAULT 0");
        addColumn("user_id", "INTEGER");
        addColumn("assistant_app_id", "TEXT");
        addColumn("assistant_page_key", "TEXT");
        addColumn("assistant_page_url", "TEXT");
        try {
            jdbc.execute("""
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_claude_chat_assistant_page_binding
                    ON claude_chat_session(user_id, assistant_app_id, assistant_page_key)
                    WHERE user_id IS NOT NULL AND assistant_app_id IS NOT NULL AND assistant_page_key IS NOT NULL
                    """);
        } catch (Exception e) {
            log.debug("[claude-chat] assistant 页面会话唯一索引迁移跳过：{}", e.getMessage());
        }
        addPendingSqlColumn("ddl_evidence_status", "TEXT NOT NULL DEFAULT 'NOT_CHECKED'");
        addPendingSqlColumn("ddl_project", "TEXT");
        addPendingSqlColumn("ddl_baseline_path", "TEXT");
        addPendingSqlColumn("ddl_evidence_id", "TEXT");
        addPendingSqlColumn("ddl_verified_tables", "TEXT");
        addPendingSqlColumn("ddl_missing_tables", "TEXT");
        addPendingSqlColumn("ddl_checked_at", "INTEGER");
        addReviewSpaceColumn("token_ciphertext", "TEXT");
        addProjectDependencyColumn("dependency_project_key", "TEXT");
        addProjectDependencyColumn("relation_type", "TEXT NOT NULL DEFAULT 'DEPENDS_ON'");
        try {
            jdbc.update("""
                    UPDATE claude_chat_project_dependency
                    SET dependency_project_key = substr(dependency_project_path,
                        max(instr(dependency_project_path, '\\'), instr(dependency_project_path, '/')) + 1)
                    WHERE dependency_project_key IS NULL OR dependency_project_key = ''
                    """);
        } catch (Exception e) {
            log.debug("[claude-chat] project dependency projectKey 回填跳过：{}", e.getMessage());
        }
        // 兼容修复前已经创建的业务咨询会话：它们已有固定分组，但尚未持久化执行策略。
        try {
            jdbc.update("""
                    UPDATE claude_chat_session
                       SET execution_policy = 'consult-readonly'
                     WHERE group_name = '业务咨询'
                       AND (execution_policy IS NULL OR execution_policy = '' OR execution_policy = 'standard')
                    """);
        } catch (Exception e) {
            log.debug("[claude-chat] 业务咨询执行策略回填跳过：{}", e.getMessage());
        }
    }

    /** 为存量会话表幂等补列。 */
    private void addColumn(String column, String definition) {
        try {
            jdbc.execute("ALTER TABLE claude_chat_session ADD COLUMN " + column + " " + definition);
            log.info("[claude-chat] 迁移：claude_chat_session 已补 {} 列", column);
        } catch (Exception e) {
            log.debug("[claude-chat] {} 列迁移跳过：{}", column, e.getMessage());
        }
    }

    /** 为存量待执行 SQL 台账幂等补充 DDL 核验摘要列。 */
    private void addPendingSqlColumn(String column, String definition) {
        try {
            jdbc.execute("ALTER TABLE claude_chat_pending_sql ADD COLUMN " + column + " " + definition);
            log.info("[claude-chat] 迁移：claude_chat_pending_sql 已补 {} 列", column);
        } catch (Exception e) {
            log.debug("[claude-chat] pending sql {} 列迁移跳过：{}", column, e.getMessage());
        }
    }

    /** 为存量评审空间幂等补充可恢复令牌密文列。 */
    private void addReviewSpaceColumn(String column, String definition) {
        try {
            jdbc.execute("ALTER TABLE claude_chat_review_space ADD COLUMN " + column + " " + definition);
            log.info("[claude-chat] 迁移：claude_chat_review_space 已补 {} 列", column);
        } catch (Exception e) {
            log.debug("[claude-chat] review space {} 列迁移跳过：{}", column, e.getMessage());
        }
    }

    /** 为存量长期项目依赖幂等补充关系列。 */
    private void addProjectDependencyColumn(String column, String definition) {
        try {
            jdbc.execute("ALTER TABLE claude_chat_project_dependency ADD COLUMN " + column + " " + definition);
            log.info("[claude-chat] 迁移：claude_chat_project_dependency 已补 {} 列", column);
        } catch (Exception e) {
            log.debug("[claude-chat] project dependency {} 列迁移跳过：{}", column, e.getMessage());
        }
    }
}
