-- 電話サーバー（音声ブリッジのあるサーバー）の生存確認。1行だけ持つ。
-- last_seen は最後に合図を受けた時刻。down_since は停止を Slack に知らせた後だけ入り、途絶える前の最後の合図の時刻を持つ。
CREATE TABLE IF NOT EXISTS voice_health(id INTEGER PRIMARY KEY CHECK(id=1),last_seen TEXT NOT NULL,down_since TEXT);
