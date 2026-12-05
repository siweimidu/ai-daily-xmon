// 真·读额度护栏：在 Worker 里实时记账 + 硬性拦截，不依赖 GitHub Actions 定时。
//
// 为什么需要：D1 免费版每天 500 万行「读」。之前的护栏只是每 3 小时查一次、开个 issue，
// 既不实时也不拦截，所以照样爆。这里改成：
//   1) 每次 D1 查询后用返回的 meta.rows_read 记账（累计在内存，每分钟落盘一次）
//   2) 超过软阈值（70%）后，所有「非必要」接口（实时页/原始页/搜索/MCP 统计）直接返回缓存或说明页
//   3) 超过硬阈值（85%）后，连分页也停，只保留缓存
// 记账本身的开销：每分钟 1 读 1 写，一天 1440 次，可以忽略。

const KEY = "read_meter";
const SOFT = 0.70; // 70% → 停重查询
const HARD = 0.85; // 85% → 只给缓存
const LIMIT = 5_000_000;

// 每个 isolate 的内存缓冲
let buf = { rows: 0, queries: 0, lastFlush: 0 };
let cachedMeter = { at: 0, value: null };

function todayKey() {
  return new Date().toISOString().slice(0, 10); // UTC 日期，与额度重置一致
}

/** 每次 D1 查询后调用，传入本次 rows_read */
export function noteReads(n) {
  if (!n || n < 0) return;
  buf.rows += n;
  buf.queries += 1;
}

/** 把内存缓冲落盘（最多每分钟一次） */
export async function flushMeter(db) {
  const now = Date.now();
  if (buf.rows === 0 || now - buf.lastFlush < 60_000) return;
  const date = todayKey();
  try {
    await db
      .prepare(
        `INSERT INTO system_flags (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
      )
      .bind(KEY, JSON.stringify({ date, rows: buf.rows, queries: buf.queries }), Math.floor(now / 1000))
      .run();
    buf = { rows: 0, queries: 0, lastFlush: now };
    cachedMeter = { at: 0, value: null };
  } catch {
    // 记账失败不影响主流程
  }
}

/** 读当前额度用量（isolate 内缓存 60 秒） */
export async function getMeter(db) {
  const now = Date.now();
  if (cachedMeter.value && now - cachedMeter.at < 60_000) return cachedMeter.value;

  let stored = { date: todayKey(), rows: 0, queries: 0 };
  try {
    const { results } = await db.prepare(`SELECT value FROM system_flags WHERE key = ?`).bind(KEY).all();
    if (results?.[0]?.value) {
      const p = JSON.parse(results[0].value);
      if (p.date === todayKey()) stored = p;
    }
  } catch {}

  // 加上本 isolate 还没落盘的部分
  const rows = stored.rows + buf.rows;
  const value = {
    date: todayKey(),
    rows,
    limit: LIMIT,
    pct: rows / LIMIT,
    soft: rows / LIMIT >= SOFT,
    hard: rows / LIMIT >= HARD,
  };
  cachedMeter = { at: now, value };
  return value;
}

/** 包一层：执行 D1 语句并自动记账 */
export async function tracked(stmt) {
  const r = await stmt.all();
  noteReads(r.meta?.rows_read ?? 0);
  return r;
}
