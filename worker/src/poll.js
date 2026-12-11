// 分片轮询编排：不碰 env / D1 / R2，只依赖注入进来的 store / sources，方便本地干跑验证。

import { normalizeStatus, matchKeywords } from "./normalize.js";
import { shouldAlert, dispatchFlash, ALERT_HANDLES, LEAK_HANDLES } from "./alerts.js";
import { translateText } from "./translate.js";
import { COMPANY_HANDLES } from "./brands.js";

/** 分级轮询间隔（分钟）。2026-12-11 策略调整：用户选择「只追 46 个大公司官方号、免费源尽力」。
 *  做法：非官方长尾大幅降频（S15/A30/B60/C120），把省下来的请求预算全给官方号；
 *  官方号走下方 OFFICIAL_INTERVAL_MIN 的专用高频道（2 分钟一次），总量很小、更不易被限流。 */
export const TIER_INTERVAL_MIN = { S: 15, A: 30, B: 60, C: 120 };
/** 官方/大公司专用轮询间隔（分钟） */
export const OFFICIAL_INTERVAL_MIN = 2;

/** 各档图片归档质量：S 存原图，其余存 1024px（省 80%+ 存储） */
const TIER_IMAGE_QUALITY = { S: "orig", A: "large", B: "large", C: "large" };

/** 免费版单次调用 50 个子请求：轮询 N 次 + 批量写 D1 约 5~6 次 + 媒体触发 1 次，N 取 40 留足余量 */
export const DEFAULT_BUDGET = 40;

/**
 * 并发度 6：实测单账号一次往返约 1.6s，48 个串行要 77s，必然跨过 1 分钟窗口。
 * 6 并发后压到 ~13s；Workers 对单次调用同时打开的连接数也有上限，6 是安全值。
 */
export const CONCURRENCY = 4;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

export function shardOf(handle, shards) {
  let h = 0;
  const s = String(handle).toLowerCase();
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % shards;
}

/** 错开相位：同一档账号不会挤在同一分钟被一起摸。intervalOverride 用于官方号专用高频道 */
export function inThisMinute(handle, tier, minuteNum, intervalOverride) {
  const interval = intervalOverride ?? TIER_INTERVAL_MIN[tier] ?? 15;
  if (interval <= 1) return true;
  let h = 0;
  const s = String(handle).toLowerCase();
  for (let i = 0; i < s.length; i++) h = (h * 17 + s.charCodeAt(i)) >>> 0;
  return (minuteNum + h) % interval === 0;
}

/**
 * 跑一个分片的发现循环。
 * @returns {{polled:number, found:number, inserted:number, code:string, failures:Array}}
 */
export async function runShard({
  store,
  sources,
  shard,
  shards,
  nowSec,
  budget = DEFAULT_BUDGET,
  keywords = [],
  coldStartMin = 30,
  force = false,
  envRef = null,
  log = () => {},
}) {
  const minuteNum = Math.floor(nowSec / 60);
  const accounts = await store.getAccountsForShard(shard, shards);
  // 分级闸门先筛，再按预算截断——budget 就是子请求上限，超了会被平台杀掉
  // force=true 用于一次性回填：忽略分级间隔，把所有账号都摸一遍
  // 官方/大公司走专用高频道（OFFICIAL_INTERVAL_MIN），其余按 tier 长尾降频
  const dueAll = force
    ? accounts
    : accounts.filter((a) => {
        const h = String(a.handle).toLowerCase();
        const isOfficial = COMPANY_HANDLES.has(h);
        return isOfficial ? inThisMinute(a.handle, "S", minuteNum, OFFICIAL_INTERVAL_MIN) : inThisMinute(a.handle, a.tier, minuteNum);
      });
  const due = dueAll.slice(0, budget);
  const stats = { polled: 0, found: 0, inserted: 0, code: "ok", failures: [] };

  const outcomes = await mapLimit(due, CONCURRENCY, async (acct) => {
    const since = acct.last_seen_ts > 0 ? acct.last_seen_ts : nowSec - coldStartMin * 60;
    let result;
    try {
      const h = String(acct.handle).toLowerCase();
      const isOfficial = COMPANY_HANDLES.has(h);
      result = await sources.statusesWithFallback(acct.handle, since, undefined, { allowSynd: isOfficial });
    } catch (e) {
      // 失败不写 accounts 表：FxTwitter 偶发 404 会让 80 个账号反复"失败→恢复"，
      // 每次都要 UPDATE 一次，D1 每日 10 万行写额度一半耗在这上面。
      // 失败信息记在 runs.detail 里，需要时查 runs 表即可。
      return { ok: false, handle: acct.handle, error: e.message, status: e.status ?? 0, update: null };
    }

    const fresh = (result.items || []).filter((it) => Number(it?.created_timestamp ?? 0) > since && it?.id);
    if (!fresh.length) {
      return {
        ok: true,
        handle: acct.handle,
        found: 0,
        inserted: 0,
        // prevFail>0 才写回，用来清零历史失败计数（否则偶发 404 会一直累积到把账号停用）
        update: { handle: acct.handle, pollTs: nowSec, source: result.source, prevFail: acct.fail_count },
      };
    }

    const wantVideo = acct.tier === "S";
    const quality = TIER_IMAGE_QUALITY[acct.tier] ?? "large";
    const rows = [];
    const mediaRows = [];

    for (const it of fresh) {
      const kw = matchKeywords(it.text, keywords);
      const norm = normalizeStatus(it, {
        source: result.source,
        handle: acct.handle,
        nowSec,
        quality,
        // 视频只在 S 档或命中关键词时才下，否则只留封面 + URL（存储预算见 docs/COST.md）
        wantVideo: wantVideo || kw,
      });
      norm.row.keyword_hit = kw ? 1 : 0;
      rows.push(norm.row);
      // 转发内容不进日报，也不归档媒体（省约 30% 存储）。原帖链接在 raw_json 里。
      if (norm.row.is_retweet) continue;
      for (const md of norm.media) {
        mediaRows.push({
          tweet_id: norm.row.id,
          kind: md.kind,
          idx: md.idx,
          src_url: md.src_url,
          ext: md.ext,
          created_at: norm.row.created_at,
        });
      }
    }

    const inserted = await store.saveTweets(rows);
    if (mediaRows.length) await store.enqueueMedia(mediaRows);

    // 官方号/命中关键词的新推文顺手翻成中文，存库供 /live 直接展示（与日报同一模型）
    if (envRef?.LLM_KEY) {
      try {
        const ids = rows
          .filter((r) => {
            if (r.keyword_hit === 1) return true;
            const h = String(r.handle).toLowerCase();
            return ALERT_HANDLES.has(h) || LEAK_HANDLES.has(h);
          })
          .map((r) => r.id);
        if (ids.length) {
          const todo = await store.getUntranslated(ids, 2);
          for (const t of todo) {
            const zh = await translateText(envRef, t.text);
            if (zh) {
              await store.setZh(t.id, zh);
              log(`zh @${t.handle}`);
            }
          }
        }
      } catch (e) {
        log(`zh 翻译跳过: ${e.message}`);
      }
    }

    // 即时快讯：官方号发布 → 建 GitHub Issue（GitHub 负责推送通知）
    const alertIds = rows.filter((r) => shouldAlert(r)).map((r) => r.id);
    if (alertIds.length && envRef?.GH_DISPATCH_TOKEN) {
      const unpushed = await store.getUnpushedAlerts(alertIds, 3);
      for (const t of unpushed) {
        const r = await dispatchFlash(envRef, t, { nowSec });
        if (r.ok) {
          await store.markAlerted(t.id);
          log(`flash dispatched @${t.handle}`);
        } else {
          log(`flash failed @${t.handle}: ${r.error}`);
        }
      }
    }

    const newest = fresh.reduce((mx, it) => Math.max(mx, Number(it.created_timestamp)), since);
    log(`+${fresh.length} @${acct.handle} via ${result.source}`);
    return {
      ok: true,
      handle: acct.handle,
      found: fresh.length,
      inserted,
      update: { handle: acct.handle, seenTs: newest, pollTs: nowSec, source: result.source, prevFail: acct.fail_count },
    };
  });

  // 只写「有新推文」和「有历史失败要清零」的账号。失败本身不落库（见上）。
  await store.applyAccountUpdates(
    outcomes
      .filter(Boolean)
      .map((o) => o.update)
      .filter((u) => u && (u.seenTs || (!u.error && u.prevFail > 0)))
  );

  for (const o of outcomes) {
    if (!o) continue;
    if (!o.ok) {
      stats.failures.push({ handle: o.handle, error: o.error, status: o.status });
      continue;
    }
    stats.polled++;
    stats.found += o.found;
    stats.inserted += o.inserted;
  }
  if (dueAll.length > due.length) stats.code = "budget-truncated";
  return stats;
}

/**
 * 媒体排水：按优先级把 pending 的媒体下到桶里。
 * 每次调用有子请求上限，所以 limit 默认 40，慢一点没关系——发现延迟才是关键指标。
 */
export async function runMediaDrain({ store, bucket, writer, limit = 40, log = () => {} }) {
  const items = await store.takeMedia(limit);
  let done = 0;
  let failed = 0;
  for (const it of items) {
    const key = it.r2_key;
    const r = await writer({ bucket, key, url: it.src_url });
    if (r.ok) {
      done++;
      await store.markMedia(it.id, "done", null, r.bytes ?? null);
    } else if (r.permanent) {
      // 404/403 这类永久失败直接判死，不占队列
      failed++;
      await store.markMedia(it.id, "failed", r.error, null);
    } else {
      failed++;
      await store.markMedia(it.id, it.tries + 1 >= 3 ? "failed" : "pending", r.error, null);
    }
  }
  if (items.length) log(`media: done=${done} failed=${failed} of ${items.length}`);
  return { done, failed, taken: items.length };
}
