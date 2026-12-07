-- 勤務予定の修正権限はトークンの発行時に管理者が付与する。
CREATE TABLE IF NOT EXISTS api_token_shift_writers(
 token_id TEXT PRIMARY KEY REFERENCES api_tokens(id)
);
