// D1 实现。写只发生在新帖/状态变更，读是每分钟几十行——符合免费额度。

import { keyFor, priorityFor } from "./archive.js";

// D1 单条语句最多 100 个绑定参数（不是 SQLite 的 999）。
// tweets 19 列 × 5 行 = 95 参数，卡在上限内。
const CHUNK = 5;

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

import { noteReads } from "./guard.js";

// 账号列表在 Worker 实例内存里缓存 3 分钟。// 之前每次 cron 都查一遍 accounts（每片 70 行 × 5 片 × 1440 次/天 ≈ 50 万行/天），
// 是 D1 每日 500 万行读额度里最大的一块。
const _acctCache = new Map(); // shard -> { at, rows }
const ACCT_TTL_MS = 180_000;

export class D1Store {
  constructor(db) {
    // 包一层：所有 .all() 自动把 meta.rows_read 记进额度护栏。
    // 这样不管以后谁加了什么查询，读取量都会被统计到，不会再有"隐形巨头"。
    this.db = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        const wrap = (s) => ({
          __raw: s, // batch() 需要原始 D1PreparedStatement
          all: async () => {
            const r = await s.all();
            noteReads(r.meta?.rows_read ?? 0);
            return r;
          },
          run: (...a) => s.run(...a),
          first: (...a) => s.first(...a),
        });
        return {
          ...wrap(stmt),
          bind: (...args) => wrap(stmt.bind(...args)),
        };
      },
      // batch 里传进来的是包装对象，要还原成原始语句
      batch: (stmts) => db.batch(stmts.map((s) => s?.__raw ?? s)),
      exec: (sql) => db.exec(sql),
    };
  }

  async getAccountsForShard(shard) {
    const hit = _acctCache.get(shard);
    if (hit && Date.now() - hit.at < ACCT_TTL_MS) return hit.rows;

    const { results } = await this.db
      .prepare(
        `SELECT handle, tier, last_seen_ts, last_poll_ts, fail_count
           FROM accounts
          WHERE enabled = 1 AND shard = ?
          ORDER BY CASE tier WHEN 'S' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 ELSE 3 END, handle
          LIMIT 120`
      )
      .bind(shard)
      .all();
    const rows = results ?? [];
    _acctCache.set(shard, { at: Date.now(), rows });
    return rows;
  }

  /**
   * 批量应用账号轮询结果。关键：免费版单次调用只有 50 个子请求，
   * 每个账号单独 UPDATE 会吃满预算（实测报 "Too many subrequests"），
   * 所以全部攒起来一次 batch 写完。
   * updates: [{handle, seenTs?, pollTs, source?, error?, countFail?}]
   */
  async applyAccountUpdates(updates) {
    if (!updates.length) return;
    const stmt = this.db.prepare(
      `UPDATE accounts
          SET last_seen_ts = MAX(last_seen_ts, ?),
              last_poll_ts = ?,
              last_source = COALESCE(?, last_source),
              fail_count = CASE WHEN ? = 1 THEN fail_count + 1 ELSE 0 END,
              last_error = ?,
              updated_at = ?
        WHERE handle = ?`
    );
    const batch = updates.map((u) =>
      stmt.bind(
        u.seenTs ?? 0,
        u.pollTs,
        u.source ?? null,
        u.error ? 1 : 0,
        u.error ? String(u.error).slice(0, 300) : null,
        u.pollTs,
        u.handle
      )
    );
    for (let i = 0; i < batch.length; i += 50) {
      await this.db.batch(batch.slice(i, i + 50));
    }
  }

  async touchAccount(handle, nowSec, source) {
    await this.db
      .prepare(
        `UPDATE accounts
            SET last_poll_ts = ?, last_source = ?, fail_count = 0, last_error = NULL, updated_at = ?
          WHERE handle = ?`
      )
      .bind(nowSec, source ?? null, nowSec, handle)
      .run();
  }

  async commitSeen(handle, newestTs, nowSec, source) {
    await this.db
      .prepare(
        `UPDATE accounts
            SET last_seen_ts = MAX(last_seen_ts, ?),
                last_poll_ts = ?,
                last_source = ?,
                fail_count = 0,
                last_error = NULL,
                updated_at = ?
          WHERE handle = ?`
      )
      .bind(newestTs, nowSec, source ?? null, nowSec, handle)
      .run();
  }

  async recordPollFailure(handle, error, nowSec) {
    // 实测接口会偶发 404 / 短时限流，一次失败不代表账号死了。
    // 只有连续 20 次失败才停用；syndication 的冷却/限流错误不计入（那是通道问题，不是账号问题）。
    const counts = /syndication|cooldown|429/i.test(String(error)) ? 0 : 1;
    await this.db
      .prepare(
        `UPDATE accounts
            SET fail_count = CASE WHEN ? = 0 THEN fail_count ELSE fail_count + 1 END,
                last_error = ?,
                last_poll_ts = ?,
                updated_at = ?,
                enabled = CASE WHEN fail_count + ? >= 20 THEN 0 ELSE enabled END
          WHERE handle = ?`
      )
      .bind(counts, String(error).slice(0, 300), nowSec, nowSec, counts, handle)
      .run();
  }

  /**
   * 多行 INSERT 写成一条语句。关键：D1 的 batch 里每条语句都算一次子请求，
   * 20 行拆成 20 条 statement 就是 20 次预算（实测会触发 Too many subrequests）。
   */
  async saveTweets(rows) {
    if (!rows.length) return 0;
    const COLS = 19;
    let inserted = 0;
    for (const part of chunk(rows, CHUNK)) {
      const values = part.map(() => `(${Array(COLS).fill("?").join(",")})`).join(",");
      const sql = `INSERT OR IGNORE INTO tweets
        (id, handle, author_handle, author_name, created_at, text, lang, url,
         is_reply, is_retweet, is_quote, quoted_id, quoted_json,
         has_media, media_json, metrics_json, raw_json, discovered_at, source)
        VALUES ${values}`;
      const params = [];
      for (const r of part) {
        params.push(
          r.id, r.handle, r.author_handle, r.author_name, r.created_at, r.text, r.lang, r.url,
          r.is_reply, r.is_retweet, r.is_quote, r.quoted_id, r.quoted_json,
          r.has_media, r.media_json, r.metrics_json, r.raw_json, r.discovered_at, r.source
        );
      }
      const res = await this.db.prepare(sql).bind(...params).run();
      inserted += res?.meta?.changes ?? 0;
    }
    return inserted;
  }

  async enqueueMedia(items) {
    if (!items.length) return;
    const COLS = 7;
    for (const part of chunk(items, CHUNK)) {
      const values = part.map(() => `(${Array(COLS).fill("?").join(",")})`).join(",");
      const sql = `INSERT OR IGNORE INTO media_pending
        (tweet_id, kind, idx, src_url, r2_key, priority, created_at) VALUES ${values}`;
      const params = [];
      for (const m of part) {
        params.push(
          m.tweet_id, m.kind, m.idx, m.src_url,
          keyFor({ tweetId: m.tweet_id, createdAt: m.created_at, kind: m.kind, idx: m.idx, ext: m.ext ?? (m.kind === "video" ? "mp4" : "jpg") }),
          priorityFor(m.kind), m.created_at
        );
      }
      await this.db.prepare(sql).bind(...params).run();
    }
  }

  async takeMedia(limit) {
    const { results } = await this.db
      .prepare(
        `SELECT id, tweet_id, kind, idx, src_url, r2_key, tries
           FROM media_pending
          WHERE state = 'pending'
          ORDER BY priority ASC, id ASC
          LIMIT ?`
      )
      .bind(limit)
      .all();
    return results ?? [];
  }

  async markMedia(id, state, error, bytes) {
    // tries 必须递增，否则永久 404 的媒体会无限重试占住队列
    await this.db
      .prepare(
        `UPDATE media_pending
            SET state = ?, last_error = ?, bytes = COALESCE(?, bytes), tries = tries + 1
          WHERE id = ?`
      )
      .bind(state, error ? String(error).slice(0, 300) : null, bytes ?? null, id)
      .run();
  }

  async recordRun(row) {
    await this.db
      .prepare(`INSERT INTO runs (role, shard, started_at, dur_ms, polled, found, code, detail) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(row.role, row.shard ?? null, row.started_at, row.dur_ms, row.polled ?? 0, row.found ?? 0, row.code ?? "ok", row.detail ?? null)
      .run();
  }

  /** 取还没推送过快讯的推文（inserted 后 alerted 仍为 0 的才是真正新的） */
  async getUnpushedAlerts(ids, limit = 3) {
    if (!ids.length) return [];
    const placeholders = ids.map(() => "?").join(",");
    const { results } = await this.db
      .prepare(`SELECT * FROM tweets WHERE id IN (${placeholders}) AND alerted = 0 LIMIT ?`)
      .bind(...ids, limit)
      .all();
    return results ?? [];
  }

  async markAlerted(id) {
    await this.db.prepare(`UPDATE tweets SET alerted = 1 WHERE id = ?`).bind(id).run();
  }

  async getTweet(id) {
    const { results } = await this.db.prepare(`SELECT * FROM tweets WHERE id = ?`).bind(id).all();
    return results?.[0] ?? null;
  }

  /** 查最近符合快讯条件但还没推过的推文（用于补推 / 验证） */
  async recentAlertCandidates(limit = 5) {
    const { results } = await this.db
      .prepare(`SELECT * FROM tweets WHERE alerted = 0 ORDER BY created_at DESC LIMIT ?`)
      .bind(limit)
      .all();
    return results ?? [];
  }

  /** 实时流：按时间倒序取推文，供 /api/live 使用（走 idx_tweets_created，只读 limit 行） */
  async recentForLive({ since = 0, limit = 60 } = {}) {
    const { results } = await this.db
      .prepare(
        `SELECT id, handle, author_handle, author_name, text, created_at, url,
                media_json, metrics_json, has_media, is_retweet, is_quote, quoted_json, keyword_hit, zh
           FROM tweets
          WHERE created_at > ?
          ORDER BY created_at DESC
          LIMIT ?`
      )
      .bind(since, limit)
      .all();
    return results ?? [];
  }

  /** 原始推文分页（/raw 用）：不做任何筛选，按时间倒序 */
  async rawTweets({ start, end, filter = "all", limit = 50, offset = 0 }) {
    let cond = "created_at >= ? AND created_at < ?";
    if (filter === "orig") cond += " AND is_retweet = 0 AND is_reply = 0";
    else if (filter === "media") cond += " AND has_media = 1";
    else if (filter === "kw") cond += " AND keyword_hit = 1";
    else if (filter === "zh") cond += " AND zh IS NOT NULL";

    const cnt = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM tweets WHERE ${cond}`)
      .bind(start, end)
      .all();
    const total = cnt.results?.[0]?.n ?? 0;

    const rows = await this.db
      .prepare(
        `SELECT id, handle, author_handle, text, created_at, url, media_json, keyword_hit, zh,
                has_media, is_retweet, is_reply, is_quote
           FROM tweets WHERE ${cond}
          ORDER BY created_at DESC
          LIMIT ? OFFSET ?`
      )
      .bind(start, end, limit, offset)
      .all();

    return { total, rows: rows.results ?? [] };
  }

  /** 取本批里还没翻译的推文（只翻官方号，控制 token） */
  async getUntranslated(ids, limit = 3) {
    if (!ids.length) return [];
    const ph = ids.map(() => "?").join(",");
    const { results } = await this.db
      .prepare(`SELECT id, handle, text FROM tweets WHERE id IN (${ph}) AND zh IS NULL LIMIT ?`)
      .bind(...ids, limit)
      .all();
    return results ?? [];
  }

  async setZh(id, zh) {
    await this.db.prepare(`UPDATE tweets SET zh = ? WHERE id = ?`).bind(zh, id).run();
  }

  /** MCP：全文搜索（限时间窗口，走 created_at 索引后再 LIKE） */
  async searchTweets(query, since, limit) {
    const like = `%${String(query).replace(/[%_]/g, (c) => "\\" + c)}%`;
    const { results } = await this.db
      .prepare(
        `SELECT id, handle, author_handle, text, zh, created_at, url, media_json
           FROM tweets
          WHERE created_at > ? AND (text LIKE ? ESCAPE '\\' OR zh LIKE ? ESCAPE '\\')
          ORDER BY created_at DESC LIMIT ?`
      )
      .bind(since, like, like, limit)
      .all();
    return results ?? [];
  }

  /** MCP：某账号最近推文 */
  async timeline(handle, limit) {
    const { results } = await this.db
      .prepare(
        `SELECT id, handle, author_handle, text, zh, created_at, url, media_json
           FROM tweets WHERE handle = ?
          ORDER BY created_at DESC LIMIT ?`
      )
      .bind(handle, limit)
      .all();
    return results ?? [];
  }

  /** MCP：账号列表 */
  async listAccounts(tier) {
    const sql = tier
      ? `SELECT handle, tier, shard, enabled FROM accounts WHERE enabled=1 AND tier=? ORDER BY handle`
      : `SELECT handle, tier, shard, enabled FROM accounts WHERE enabled=1 ORDER BY CASE tier WHEN 'S' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 ELSE 3 END, handle`;
    const stmt = this.db.prepare(sql);
    const { results } = tier ? await stmt.bind(tier).all() : await stmt.all();
    return results ?? [];
  }

  /** MCP：某天的采集统计 */
  async collectionStats(start, end) {
    const a = await this.db
      .prepare(
        `SELECT COUNT(*) total,
                SUM(is_retweet) retweets, SUM(is_reply) replies, SUM(is_quote) quotes,
                SUM(has_media) with_media, SUM(keyword_hit) keyword_hits,
                SUM(CASE WHEN zh IS NOT NULL THEN 1 ELSE 0 END) translated
           FROM tweets WHERE created_at >= ? AND created_at < ?`
      )
      .bind(start, end)
      .all();
    const b = await this.db
      .prepare(
        `SELECT a.tier tier, COUNT(*) n FROM tweets t
           LEFT JOIN accounts a ON a.handle = t.handle
          WHERE t.created_at >= ? AND t.created_at < ?
          GROUP BY a.tier ORDER BY n DESC`
      )
      .bind(start, end)
      .all();
    const c = await this.db
      .prepare(
        `SELECT handle, COUNT(*) n FROM tweets WHERE created_at >= ? AND created_at < ?
          GROUP BY handle ORDER BY n DESC LIMIT 10`
      )
      .bind(start, end)
      .all();
    return { ...(a.results?.[0] ?? {}), by_tier: b.results ?? [], top_handles: c.results ?? [] };
  }

  /** R2 清理联动：删掉这些推文及其媒体队列记录（分批，避免超 100 参数） */
  async deleteTweetsByIds(ids) {
    if (!ids?.length) return 0;
    let total = 0;
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const ph = chunk.map(() => "?").join(",");
      const r1 = await this.db.prepare(`DELETE FROM media_pending WHERE tweet_id IN (${ph})`).bind(...chunk).run();
      const r2 = await this.db.prepare(`DELETE FROM tweets WHERE id IN (${ph})`).bind(...chunk).run();
      total += (r2.meta?.changes ?? 0) + (r1.meta?.changes ?? 0);
    }
    return total;
  }

  /** 删除 N 秒前的运行记录（走 idx_runs_started，成本低） */
  async pruneRuns(beforeTs) {
    await this.db.prepare(`DELETE FROM runs WHERE started_at < ?`).bind(beforeTs).run();
  }

  /** 健康快照：给 /health 和 health.yml 用。
   *  注意别在这里做 COUNT(*)：tweets 表 2000+ 行、runs 表 5000+ 行，
   *  每次 /health 都全表扫一遍会把 D1 每日 500 万行读额度吃光。
   *  这里只取「最后一条」和「计数走索引的 pending」。 */
  async health() {
    const nowSec = Math.floor(Date.now() / 1000);
    const [acct, latestTweet, mediaPending, lastRun, recentRuns] = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE enabled = 1`),
      this.db.prepare(`SELECT MAX(created_at) AS created_at FROM tweets`),
      this.db.prepare(`SELECT COUNT(*) AS n FROM media_pending WHERE state = 'pending'`),
      this.db.prepare(`SELECT started_at, code FROM runs ORDER BY id DESC LIMIT 1`),
      this.db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE role='discover' AND started_at > ?`).bind(nowSec - 300),
    ]);
    const lastTweetAt = latestTweet.results?.[0]?.created_at ?? 0;
    return {
      accounts: acct.results?.[0]?.n ?? 0,
      stale_accounts: (recentRuns.results?.[0]?.n ?? 0) > 0 ? 0 : acct.results?.[0]?.n ?? 0,
      latest_tweet_at: lastTweetAt,
      latest_tweet_age_s: lastTweetAt ? nowSec - lastTweetAt : null,
      media_pending: mediaPending.results?.[0]?.n ?? 0,
      last_run: lastRun.results?.[0] ?? null,
      now: nowSec,
    };
  }
}
