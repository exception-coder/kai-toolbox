CREATE TABLE IF NOT EXISTS claude_chat_discussion_mode (
    session_id TEXT PRIMARY KEY REFERENCES claude_chat_session(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS claude_chat_discussion_message (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES claude_chat_session(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    display_name TEXT NOT NULL,
    text TEXT NOT NULL,
    attachment_ids TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    UNIQUE(session_id, user_id, request_id)
);
CREATE INDEX IF NOT EXISTS ix_chat_discussion_page
    ON claude_chat_discussion_message(session_id, seq);
