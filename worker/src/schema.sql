-- ai-xmon D1 schema
-- 只在发现新帖时写入；轮询本身是只读，符合 D1 免费额度（10 万行写/天）的用法。

CREATE TABLE IF NOT EXISTS accounts (
  handle        TEXT PRIMARY KEY,          -- 小写，不带 @
  display       TEXT,                      -- 原始大小写，仅展示用
  user_id       TEXT,                      -- 首次解析后缓存
  tier          TEXT NOT NULL,             -- S/A/B/C
  shard         INTEGER NOT NULL,          -- 0..N-1，同步账号时算好，避免每分钟全表扫
  tags          TEXT DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1,
  last_seen_ts  INTEGER NOT NULL DEFAULT 0,-- 传给 since 参数的游标
  last_poll_ts  INTEGER NOT NULL DEFAULT 0,
  fail_count    INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  last_source   TEXT,
  guard_disabled INTEGER NOT NULL DEFAULT 0, -- 1 = 被额度护栏停掉的，恢复时只动这些
  updated_at    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_accounts_shard ON accounts(shard, enabled);

CREATE TABLE IF NOT EXISTS tweets (
  id            TEXT PRIMARY KEY,          -- 推文 id，去重的唯一依据
  handle        TEXT NOT NULL,             -- 被监控的账号（谁的时间线里出现的）
  author_handle TEXT,                      -- 推文真实作者（转发时是原作者，与 handle 不同）
  author_name   TEXT,
  created_at    INTEGER NOT NULL,          -- unix 秒
  text          TEXT,
  lang          TEXT,
  url           TEXT,
  is_reply      INTEGER NOT NULL DEFAULT 0,
  is_retweet    INTEGER NOT NULL DEFAULT 0,
  is_quote      INTEGER NOT NULL DEFAULT 0,
  quoted_id     TEXT,
  quoted_json   TEXT,
  has_media     INTEGER NOT NULL DEFAULT 0,
  media_json    TEXT,                      -- 归一化后的媒体清单（不含二进制）
  metrics_json  TEXT,                      -- replies/reposts/likes/bookmarks/quotes/views
  raw_json      TEXT,                      -- 原始 status，留审计
  discovered_at INTEGER NOT NULL,
  source        TEXT NOT NULL,             -- fxtwitter / syndication
  keyword_hit   INTEGER NOT NULL DEFAULT 0,
  zh            TEXT,                      -- 中文译文（官方号 / 日报候选才有）
  alerted       INTEGER NOT NULL DEFAULT 0,-- 是否已推过快讯 issue
  ai_score      REAL,
  archived      INTEGER NOT NULL DEFAULT 0,-- 媒体是否已全量归档
  report_batch  TEXT                       -- 入报批次（YYYY-MM-DD），NULL=未入报
);

CREATE INDEX IF NOT EXISTS idx_tweets_created ON tweets(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tweets_batch   ON tweets(report_batch, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tweets_handle  ON tweets(handle, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tweets_alerted ON tweets(alerted, created_at DESC);

CREATE TABLE IF NOT EXISTS media_pending (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tweet_id   TEXT NOT NULL,
  kind       TEXT NOT NULL,                -- image / video / thumb
  idx        INTEGER NOT NULL DEFAULT 0,
  src_url    TEXT NOT NULL,
  r2_key     TEXT NOT NULL,
  priority   INTEGER NOT NULL DEFAULT 100, -- 越小越先下
  state      TEXT NOT NULL DEFAULT 'pending', -- pending / done / failed / skipped
  tries      INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(tweet_id, kind, idx)
);

CREATE INDEX IF NOT EXISTS idx_media_state ON media_pending(state, priority, id);

CREATE TABLE IF NOT EXISTS runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  role       TEXT NOT NULL,                -- discover / media
  shard      INTEGER,
  started_at INTEGER NOT NULL,
  dur_ms     INTEGER NOT NULL,
  polled     INTEGER NOT NULL DEFAULT 0,
  found      INTEGER NOT NULL DEFAULT 0,
  code       TEXT NOT NULL DEFAULT 'ok',
  detail     TEXT
);

CREATE TABLE IF NOT EXISTS system_flags (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_role_started ON runs(role, started_at);
