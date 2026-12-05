CREATE TABLE IF NOT EXISTS claude_chat_shared_message_author (
    session_id TEXT NOT NULL REFERENCES claude_chat_session(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    display_name TEXT NOT NULL,
    turn_id TEXT,
    native_key TEXT,
    PRIMARY KEY (session_id, message_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_shared_message_author_turn
    ON claude_chat_shared_message_author(session_id, turn_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_shared_message_author_native
    ON claude_chat_shared_message_author(session_id, native_key);
