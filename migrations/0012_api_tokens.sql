-- Claude Code / Codex などのエージェントが /api/agent/* を呼ぶためのトークン。平文は保存せず SHA-256 だけを持つ。
CREATE TABLE IF NOT EXISTS api_tokens(id TEXT PRIMARY KEY,staff_id TEXT NOT NULL,name TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,last_used_at TEXT,revoked_at TEXT,FOREIGN KEY(staff_id) REFERENCES records(id));
CREATE INDEX IF NOT EXISTS api_tokens_staff ON api_tokens(staff_id,revoked_at);
