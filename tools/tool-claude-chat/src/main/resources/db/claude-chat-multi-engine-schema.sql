CREATE TABLE IF NOT EXISTS claude_chat_multi_engine (
    session_id TEXT PRIMARY KEY REFERENCES claude_chat_session(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS claude_chat_multi_engine_segment (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES claude_chat_multi_engine(session_id) ON DELETE CASCADE,
    engine TEXT NOT NULL,
    native_id TEXT NOT NULL,
    codex_home TEXT,
    UNIQUE(session_id, engine, native_id)
);

CREATE INDEX IF NOT EXISTS ix_claude_chat_multi_engine_segments
    ON claude_chat_multi_engine_segment(session_id, id);

CREATE TABLE IF NOT EXISTS claude_chat_multi_engine_success (
    session_id TEXT NOT NULL REFERENCES claude_chat_multi_engine(session_id) ON DELETE CASCADE,
    engine TEXT NOT NULL,
    PRIMARY KEY (session_id, engine)
);
