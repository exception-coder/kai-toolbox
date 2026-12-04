-- 功能：业务咨询后端认证；变更：保存应用企业授权与凭据摘要；目的：隔离服务身份并支持轮换撤销
CREATE TABLE IF NOT EXISTS consult_service_client (
    client_id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    project_ids TEXT NOT NULL,
    version INTEGER NOT NULL,
    enabled INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    changed_by TEXT NOT NULL,
    changed_at INTEGER NOT NULL
);
-- 功能：业务咨询后端认证；变更：保存限时票据摘要和凭据版本；目的：避免明文落库并使旧版本票据失效
CREATE TABLE IF NOT EXISTS consult_service_token (
    token_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_version INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (client_id) REFERENCES consult_service_client(client_id)
);
CREATE INDEX IF NOT EXISTS idx_consult_service_token_expiry ON consult_service_token(expires_at);
-- 功能：业务咨询问题分析；变更：保存应用内幂等任务与执行结果；目的：断线可查询且取消后迟到结果不能覆盖
CREATE TABLE IF NOT EXISTS consult_analysis_task (
    task_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    input_json TEXT NOT NULL,
    status TEXT NOT NULL,
    result_json TEXT,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    policy_version INTEGER,
    UNIQUE (client_id, request_id),
    FOREIGN KEY (client_id) REFERENCES consult_service_client(client_id)
);
CREATE INDEX IF NOT EXISTS idx_consult_analysis_queue ON consult_analysis_task(status, created_at);

CREATE TABLE IF NOT EXISTS consult_execution_plan (
    plan_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    plan_type TEXT NOT NULL CHECK (plan_type IN ('BUG_FIX', 'ENHANCEMENT')),
    issue_key TEXT NOT NULL,
    title TEXT NOT NULL,
    owner_user_id INTEGER,
    owner_name TEXT,
    description_json TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_reported_at INTEGER NOT NULL,
    UNIQUE (tenant_id, client_id, project_id, plan_type, issue_key)
);
CREATE INDEX IF NOT EXISTS idx_consult_execution_plan_recent ON consult_execution_plan(last_reported_at DESC);
CREATE TABLE IF NOT EXISTS consult_execution_plan_report (
    tenant_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    plan_id TEXT NOT NULL REFERENCES consult_execution_plan(plan_id),
    task_id TEXT,
    session_id TEXT,
    evidence_ids_json TEXT NOT NULL,
    reported_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, client_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_consult_execution_plan_report_plan ON consult_execution_plan_report(plan_id);
-- 功能：IT客服原图分析；变更：原子保存应用归属、上传摘要与图片字节；目的：隔离原图并支持幂等恢复及定期清理
CREATE TABLE IF NOT EXISTS consult_analysis_attachment (
    attachment_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    upload_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    media_type TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    image_bytes BLOB,
    UNIQUE (client_id, upload_id),
    FOREIGN KEY (client_id) REFERENCES consult_service_client(client_id)
);
CREATE INDEX IF NOT EXISTS idx_consult_analysis_attachment_expiry ON consult_analysis_attachment(expires_at);
-- 功能：同应用原图复用；变更：按摘要和媒体类型查找有效回执；目的：避免遍历其他应用图片
CREATE INDEX IF NOT EXISTS idx_consult_attachment_reuse ON consult_analysis_attachment(client_id, content_hash, media_type, expires_at);
CREATE TABLE IF NOT EXISTS consult_external_session (
    session_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    external_user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    codex_home TEXT NOT NULL,
    model TEXT NOT NULL,
    project_ids TEXT NOT NULL,
    thread_id TEXT,
    active_task_id TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (client_id, tenant_id, external_user_id)
);

CREATE TABLE IF NOT EXISTS consult_external_session_switch (
    sequence_id INTEGER PRIMARY KEY,
    client_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    external_user_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    session_id TEXT NOT NULL UNIQUE,
    UNIQUE (client_id, external_user_id, request_id),
    FOREIGN KEY (client_id) REFERENCES consult_service_client(client_id)
);
