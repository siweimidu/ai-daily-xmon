-- 待执行迁移（D1 额度恢复后跑一次）：补齐缺失索引，避免全表扫描
CREATE INDEX IF NOT EXISTS idx_tweets_alerted ON tweets(alerted, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tweets_zh ON tweets(created_at DESC) WHERE zh IS NOT NULL;
