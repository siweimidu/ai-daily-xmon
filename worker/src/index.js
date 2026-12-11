// Worker 入口。同一份代码部署 5 次：
//   ai-xmon-0..3  ROLE=discover SHARD=0..3
//   ai-xmon-media ROLE=media
// 5 个 cron 正好是 Cloudflare 免费版的上限。

import { createSources } from "./sources.js";
import { D1Store } from "./d1-store.js";
import { fetchToBucket, enforceStorageCap } from "./archive.js";
import { dispatchFlash } from "./alerts.js";
import { ALERT_HANDLES, LEAK_HANDLES } from "./alerts.js";
import { renderLivePage } from "./live-page.js";
import { COMPANY_HANDLES } from "./brands.js";
import { handleMcp } from "./mcp.js";
import { getMeter, flushMeter } from "./guard.js";
import { runShard, runMediaDrain } from "./poll.js";

/** D1 不可用时的兜底页：说清楚原因，不让用户看到一坨报错 */
function errorPage(title, e) {
  const msg = String(e?.message || e || "").slice(0, 300);
  const quota = /free tier daily row read limit|exceeded/i.test(msg);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · 暂不可用</title>
<style>
body{margin:0;background:#f6f7f9;color:#16181d;font:16px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
     display:flex;align-items:center;justify-content:center;min-height:90vh;padding:24px}
.box{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px 30px;max-width:560px}
h1{font-size:20px;margin:0 0 10px}
p{color:#4b5563;font-size:14.5px;margin:8px 0}
code{background:#f3f4f6;padding:2px 6px;border-radius:5px;font-size:12.5px;color:#6b7280;word-break:break-all}
a{color:#2563eb}
</style>
<div class="box"><h1>${title} 暂时取不到数据</h1>
<p>${quota
    ? "Cloudflare D1 今天的免费读取额度（500 万行）已经用完，<b>每天 UTC 00:00（北京时间 08:00）自动重置</b>。重置后自动恢复，不需要你做任何操作。"
    : "数据查询出错，稍后会自动恢复。"}</p>
<p>详细的日报不受影响，可以直接看 <a href="https://siweimidu.github.io/ai-daily-xmon/">今天的日报</a>。</p>
<details style="margin-top:14px"><summary style="color:#9ca3af;font-size:12px;cursor:pointer">技术细节</summary>
<p><code>${escHtml(msg)}</code></p></details></div></html>`;
}
function escHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const SHARDS = 4;

/** D1 行 → 实时页/API 统一的条目结构 */
function toLiveItem(r, official) {
  let media = [];
  try { media = JSON.parse(r.media_json || "[]"); } catch {}
  let likes = 0;
  try { likes = JSON.parse(r.metrics_json || "{}").likes ?? 0; } catch {}
  return {
    id: r.id,
    handle: r.author_handle || r.handle,
    monitored: r.handle,
    name: r.author_name,
    text: r.text,
    zh: r.zh || null,
    created_at: r.created_at,
    url: r.url,
    official: !!official,
    kw: r.keyword_hit === 1,
    images: media.filter((m) => m.kind === "image").map((m) => m.src_url).slice(0, 4),
    hasMedia: media.some((m) => m.kind === "image"),
    likes,
  };
}

/** 抽出来，cron 和手动 /run 走同一条路径 */
async function runOnce(env, startedAt, overrides = {}) {
  const t0 = Date.now();
  const store = new D1Store(env.DB);
  const role = env.ROLE || "discover";
  const logs = [];
  const log = (m) => logs.push(m);
  let stats = { polled: 0, found: 0, code: "ok" };

  try {
    if (role === "media") {
      const r = await runMediaDrain({
        store,
        bucket: env.BUCKET,
        writer: (args) => fetchToBucket(args),
        limit: Number(env.MEDIA_LIMIT || 40),
        log,
      });
      stats = { polled: r.taken, found: r.done, code: r.failed ? "partial" : "ok" };
    } else {
      const shard = Number(env.SHARD || 0);
      const keywords = env.KEYWORDS ? env.KEYWORDS.split(",").map((s) => s.trim()).filter(Boolean) : [];
      stats = await runShard({
        store,
        sources: createSources({ log }),
        shard,
        shards: Number(env.SHARDS || SHARDS),
        nowSec: startedAt,
        budget: Number(env.BUDGET || 48),
        keywords,
        coldStartMin: Number(overrides.coldStartMin ?? env.COLD_START_MIN ?? 30),
        force: !!overrides.force,
        envRef: env,
        log,
      });
    }
  } catch (e) {
    stats.code = "fatal";
    logs.push(`fatal: ${e.message}`);
  }

  // 定时派发 GitHub 工作流（GitHub 自带 schedule 在本仓库从不触发，只能靠 Worker 的 cron）。
  //   01:00 UTC = 09:00 CST → 日报（必须晚于 D1 额度重置）
  //   02:00 UTC = 10:00 CST → B 站置顶评论（第一次）
  //   08:00 UTC = 16:00 CST → B 站置顶评论（第二次）
  if (role !== "media" && Number(env.SHARD || 0) === 0 && env.DISPATCH !== "0" && env.GH_DISPATCH_TOKEN && env.GH_REPO) {
    const dt = new Date(startedAt * 1000);
    const h = dt.getUTCHours();
    const m = dt.getUTCMinutes();
    const jobs = [];
    if (m === 0) {
      if (h === 1) jobs.push("daily-report");
      if (h === 2 || h === 8) jobs.push("bili-pins");
    }
    // 每 5 分钟触发一次「实时快讯补翻译」（GitHub 自带 schedule 在本仓库不生效，只能靠 Worker 派发）
    if (m % 5 === 0) jobs.push("translate");
    for (const ev of jobs) {
      try {
        const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "ai-xmon-worker",
            "content-type": "application/json",
          },
          body: JSON.stringify({ event_type: ev }),
        });
        logs.push(`github dispatch ${ev}: ${r.status}`);
      } catch (e) {
        logs.push(`github dispatch ${ev} failed: ${e.message}`);
      }
    }
  }

  // R2 存储上限保护：每 10 分钟检查一次，超过 9GB 就从最早上传的对象开始删到 8.5GB，
  // 并把对应的贴文正文一起从 D1 删掉（用户要求：图片和贴文一起清）。
  // R2 生命周期只能按时间删、不能按容量删，所以这部分必须用代码做。
  if (role === "media" && new Date(startedAt * 1000).getUTCMinutes() % 10 === 0) {
    try {
      const cap = Number(env.R2_CAP_GB || 9) * 1024 ** 3;
      const target = Number(env.R2_TARGET_GB || 8.5) * 1024 ** 3;
      const r = await enforceStorageCap(env.BUCKET, { capBytes: cap, targetBytes: target, log });
      // R2 删了图片，D1 里对应的贴文也一起删（用户要求：图片和贴文一起清）
      let tweetsDeleted = 0;
      if (r.deletedTweetIds?.length) {
        try {
          tweetsDeleted = await store.deleteTweetsByIds(r.deletedTweetIds);
          logs.push(`storage: 联动删除 ${r.deletedTweetIds.length} 条贴文 / ${tweetsDeleted} 行`);
        } catch (e) {
          logs.push(`storage: 贴文联动删除失败 ${e.message}`);
        }
      }
      logs.push(`storage: ${r.action} ${(r.total / 1024 ** 3).toFixed(2)}GB (${r.deleted} 个已删)`);
      await store.recordRun({
        role: "storage",
        started_at: startedAt,
        dur_ms: Date.now() - t0,
        polled: r.objects,
        found: r.deleted,
        code: r.action,
        detail: `total=${(r.total / 1024 ** 3).toFixed(2)}GB before=${(r.before / 1024 ** 3).toFixed(2)}GB freed=${(r.freed / 1024 ** 2).toFixed(0)}MB`,
      });
    } catch (e) {
      logs.push(`storage guard failed: ${e.message}`);
    }
  }

  // 媒体排水兜底 + 第 5 分片兜底：ai-xmon-media 与 ai-xmon-4 都有各自的触发器/绑定，
  // 但免费版新建的 cron 生效慢（实测 shard4 十几分钟才跑一次），由 shard 0 每轮顺带触发。
  if (role !== "media" && Number(env.SHARD || 0) === 0) {
    const fire = async (binding, label) => {
      if (!binding) return;
      try {
        const u = new URL(`https://${label}.internal/run`);
        if (env.RUN_TOKEN) u.searchParams.set("token", env.RUN_TOKEN);
        const r = await binding.fetch(u.toString(), { headers: { "User-Agent": "ai-xmon-orchestrator/1.0" } });
        const j = await r.json().catch(() => null);
        logs.push(`${label}: ${r.status} done=${j?.found ?? "?"} of ${j?.polled ?? "?"}`);
      } catch (e) {
        logs.push(`${label}-trigger-failed: ${e.message}`);
      }
    };
    await fire(env.MEDIA, "media");
    await fire(env.SHARD4, "shard4");
  }

  // 每天 UTC 03:00 清一次 runs 表（只保留 3 天），避免无限增长拖慢查询
  const d = new Date(startedAt * 1000);
  if (role !== "media" && Number(env.SHARD || 0) === 0 && d.getUTCHours() === 3) {
    try {
      await store.pruneRuns(startedAt - 3 * 86400);
      logs.push("runs pruned");
    } catch (e) {
      logs.push(`prune failed: ${e.message}`);
    }
  }

  // runs 记录降频：每 2 分钟写一次（健康检查只需要知道"最近有没有跑"）。
  // 每分钟 5 个分片各写一条，加上索引大约 4 倍写入放大，是 D1 写额度的大头之一。
  const minute = Math.floor(startedAt / 60);
  const shouldRecord = role === "media" || minute % 2 === 0 || stats.code !== "ok";
  if (shouldRecord) {
    await store.recordRun({
      role,
      shard: role === "media" ? null : Number(env.SHARD || 0),
      started_at: startedAt,
      dur_ms: Date.now() - t0,
      polled: stats.polled ?? 0,
      found: stats.found ?? 0,
      code: stats.code ?? "ok",
      detail: logs.slice(0, 20).join(" | ").slice(0, 900),
    });
  }

  return { ...stats, role, shard: env.SHARD ?? null, ms: Date.now() - t0, log: logs.slice(0, 30) };
}

export default {
  async scheduled(event, env, ctx) {
    const startedAt = Math.floor(Date.now() / 1000);
    // 用 waitUntil 让任务跑完再结束调用；返回值供 /run 使用
    const p = runOnce(env, startedAt);
    ctx.waitUntil(p);
    // 每分钟把本实例的读取量落盘（护栏记账）
    if (env.DB) ctx.waitUntil(flushMeter(env.DB).catch(() => {}));
    return p;
  },

  /** /health 给 health.yml 与排障用；/run 手动触发一轮（带 RUN_TOKEN 保护） */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // ── 读额度硬护栏 ──────────────────────────────────────────
    // 70% 软线：重查询降级（走缓存）
    // 85% 硬线：直接停掉所有查 D1 的页面，避免把当天额度彻底打爆
    const HEAVY = new Set(["/live", "/api/live", "/mcp"]);
    let meter = null;
    if (HEAVY.has(url.pathname)) {
      try { meter = await getMeter(env.DB); } catch {}
      if (meter?.hard) {
        return new Response(errorPage("数据", new Error(`今日 D1 读取已用到 ${(meter.pct * 100).toFixed(0)}%，触发 85% 硬护栏`)), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
    }

    // 缓存（软线后强制走缓存，正常时也缓存 90 秒，减少重复读）
    const cacheable = url.pathname === "/live";
    const cacheKey = cacheable ? new Request(`https://cache.internal${url.pathname}${url.search}`, { method: "GET" }) : null;
    if (cacheable && request.method === "GET") {
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
      if (meter?.soft) {
        return new Response(errorPage("数据", new Error(`今日 D1 读取已用到 ${(meter.pct * 100).toFixed(0)}%，触发 70% 软护栏，暂停实时查询`)), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
    }

    if (url.pathname === "/run") {
      if (env.RUN_TOKEN && url.searchParams.get("token") !== env.RUN_TOKEN) {
        return new Response("forbidden\n", { status: 403 });
      }
      const out = await runOnce(env, Math.floor(Date.now() / 1000), {
        // ?cold=1440 一次性深度回填 24 小时用；只在 RUN_TOKEN 保护下手动触发
        coldStartMin: url.searchParams.get("cold") || undefined,
        force: url.searchParams.get("force") === "1",
      });
      return new Response(JSON.stringify(out, null, 2), {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    // 反馈：日报卡片 👍/👎 POST 到这里，落 D1 feedback 表（失败也不影响阅读）
    if (url.pathname === "/feedback") {
      const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST,OPTIONS", "content-type": "application/json; charset=utf-8" };
      if (request.method === "OPTIONS") return new Response(null, { headers: cors });
      try {
        const b = await request.json();
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS feedback(id TEXT, event_key TEXT, vote INTEGER, title TEXT, date TEXT, ts INTEGER)").run();
        await env.DB.prepare("INSERT INTO feedback(id,event_key,vote,title,date,ts) VALUES(?,?,?,?,?,?)").bind(String(b.id || ""), String(b.event_key || ""), Number(b.vote || 0), String(b.title || "").slice(0, 200), String(b.date || ""), Math.floor(Date.now() / 1000)).run();
        return new Response(JSON.stringify({ ok: true }), { headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 120) }), { headers: cors });
      }
    }

    if (url.pathname === "/storage") {
      if (env.RUN_TOKEN && url.searchParams.get("token") !== env.RUN_TOKEN) {
        return new Response("forbidden\n", { status: 403 });
      }
      const dryRun = url.searchParams.get("dry") === "1";
      // ?capGB=0.5 可以把上限临时压低，用来演练清理逻辑（配合 dry=1 只看计划不真删）
      const cap = Number(url.searchParams.get("capGB") || env.R2_CAP_GB || 9) * 1024 ** 3;
      const target = Number(url.searchParams.get("targetGB") || env.R2_TARGET_GB || 8.5) * 1024 ** 3;
      const r = await enforceStorageCap(env.BUCKET, { capBytes: cap, targetBytes: target, dryRun });
      return new Response(JSON.stringify({ ...r, capGB: cap / 1024 ** 3, targetGB: target / 1024 ** 3 }, null, 2), {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    if (url.pathname === "/alert-test") {
      if (env.RUN_TOKEN && url.searchParams.get("token") !== env.RUN_TOKEN) {
        return new Response("forbidden\n", { status: 403 });
      }
      const store = new D1Store(env.DB);
      const id = url.searchParams.get("id");
      if (!id) {
        // 不给 id 就列出最近的候选，方便挑一个测试
        const cands = await store.recentAlertCandidates(10);
        return new Response(JSON.stringify(cands.map((c) => ({ id: c.id, handle: c.handle, text: String(c.text).slice(0, 60) })), null, 2), {
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      const row = await store.getTweet(id);
      if (!row) return new Response("tweet not found\n", { status: 404 });
      const r = await dispatchFlash(env, row);
      if (r.ok) await store.markAlerted(id);
      return new Response(JSON.stringify({ ...r, handle: row.handle }, null, 2), {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    // MCP 服务端：AI 智能体通过 JSON-RPC 读取本站全部内容
    if (url.pathname === "/mcp") {
      try {
        return await handleMcp(request, env, { D1Store, ALERT_HANDLES, LEAK_HANDLES });
      } catch (e) {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Internal error: ${(e && e.message) || e}` } }),
          { status: 200, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" } }
        );
      }
    }

    // 图片代理：国内直连 pbs.twimg.com 打不开，浏览器只访问本 Worker，由它去取并缓存 30 天。
    if (url.pathname === "/img") {
      const u = url.searchParams.get("u");
      if (!u) return new Response("missing u\n", { status: 400 });
      let host = "";
      try { host = new URL(u).host; } catch { return new Response("bad u\n", { status: 400 }); }
      if (!/^(pbs|video)\.twimg\.com$/.test(host)) return new Response("forbidden host\n", { status: 403 });

      const cacheKey = new Request(`https://img-cache.internal/${encodeURIComponent(u)}`, { method: "GET" });
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;

      try {
        const r = await fetch(u, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; ai-xmon/1.0)", Referer: "https://x.com/" },
        });
        if (!r.ok) return new Response(`upstream ${r.status}\n`, { status: 502 });
        const res = new Response(r.body, {
          headers: {
            "content-type": r.headers.get("content-type") || "image/jpeg",
            "cache-control": "public, max-age=2592000, immutable",
            "access-control-allow-origin": "*",
          },
        });
        if (ctx) ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
        return res;
      } catch (e) {
        return new Response(`fetch failed: ${e.message}\n`, { status: 502 });
      }
    }

    // 服务端渲染的实时页：不依赖前端 fetch / 跨域，任何浏览器都能开
    if (url.pathname === "/live") {
      const officialOnly = url.searchParams.get("official") === "1";
      const embed = url.searchParams.get("embed") === "1";
      try {
        const store = new D1Store(env.DB);
        const nowSec = Math.floor(Date.now() / 1000);
        // 按「实际展示的作者」判定是不是大公司（公司转发个人不算大公司）
        const disp = (r) => String(r.author_handle || r.handle || "").toLowerCase();
        const isBrand = (r) => COMPANY_HANDLES.has(disp(r));
        const isLeak = (r) => LEAK_HANDLES.has(disp(r));
        // 取近 24h、足够多，避免“只显示几条”
        const rows = await store.recentForLive({ since: nowSec - 24 * 3600, limit: 400 });
        let items = rows.map((r) => { const it = toLiveItem(r, isBrand(r)); it.leak = isLeak(r); return it; });
        // 合并账号 A（B 只有 3 分片、A 有 5 分片，聚合两边覆盖更全；A 挂了不影响 B）
        if (env.A_LIVE_URL) {
          try {
            const ac = new AbortController();
            const tmr = setTimeout(() => ac.abort(), 2500);
            const ar = await fetch(`${String(env.A_LIVE_URL).replace(/\/$/, "")}/api/live?limit=200&f=all`, { headers: { "user-agent": "ai-xmon-agg" }, signal: ac.signal });
            clearTimeout(tmr);
            if (ar.ok) { const j = await ar.json(); if (Array.isArray(j.items)) items = items.concat(j.items.filter((x) => x && x.zh)); }
          } catch { /* ignore */ }
        }
        // 去重（按 id）+ 时间倒序：重复时优先保留「有中文译文」的那条（A/B 两库同一推文只留翻好的）
        const byId = new Map();
        for (const it of items) {
          if (!it || !it.id) continue;
          const ex = byId.get(it.id);
          if (!ex || (!ex.zh && it.zh)) byId.set(it.id, it);
        }
        items = [...byId.values()];
        items.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
        // 单号最多 5 条，避免高频号（如 @rainmaker1973）刷屏把大公司挤没
        const cap = new Map();
        items = items.filter((it) => {
          const k = it.monitored || it.handle;
          const n = cap.get(k) || 0;
          if (n >= 5) return false;
          cap.set(k, n + 1);
          return true;
        });
        // 默认只留有信息量的：官方(大公司) / 命中关键词 / 带图；official=1 只留官方
        items = officialOnly
          ? items.filter((it) => it.official)
          : items.filter((it) => it.official || it.kw || it.hasMedia || (it.images || []).length);
        items = items.slice(0, 150);
        // 图片走 Worker 的 /img 代理（国内直连 pbs.twimg.com 打不开）
        const imgBase = url.origin + "/img?u=";
        items = items.map((it) => ({ ...it, images: (it.images || []).map((u) => imgBase + encodeURIComponent(u)) }));
        const res = new Response(renderLivePage(items, { officialOnly, embed }), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=45" },
        });
        if (ctx) ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
        return res;
      } catch (e) {
        return new Response(errorPage("实时快讯", e), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
    }

    // 实时流 API：给 GitHub Pages 上的 live.html 轮询用
    if (url.pathname === "/api/live") {
      const since = Number(url.searchParams.get("since") || 0);
      const limit = Math.min(Number(url.searchParams.get("limit") || 120), 300);
      const officialOnly = url.searchParams.get("official") === "1";
      const all = url.searchParams.get("f") === "all";
      const store = new D1Store(env.DB);
      const nowSec = Math.floor(Date.now() / 1000);
      const sinceEff = since || nowSec - 24 * 3600;
      let rows = await store.recentForLive({ since: sinceEff, limit: 400 });
      const disp = (r) => String(r.author_handle || r.handle || "").toLowerCase();
      const isOfficial = (r) => COMPANY_HANDLES.has(disp(r));
      if (officialOnly) rows = rows.filter(isOfficial);
      else if (!all) rows = rows.filter((r) => isOfficial(r) || r.keyword_hit === 1 || r.has_media === 1);
      rows = rows.slice(0, limit);
      const items = rows.map((r) => { const it = toLiveItem(r, isOfficial(r)); it.leak = LEAK_HANDLES.has(disp(r)); return it; });
      return new Response(
        JSON.stringify({ ok: true, now: nowSec, count: items.length, items }, null, 0),
        {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "access-control-allow-origin": "*",
            "cache-control": "no-store",
          },
        }
      );
    }

    if (url.pathname !== "/health") return new Response("ai-xmon\n", { status: 200 });

    try {
      const store = new D1Store(env.DB);
      const h = await store.health();
      const stale = h.last_run ? h.now - h.last_run.started_at > 300 : true;
      let meter = null;
      try { meter = await getMeter(env.DB); } catch {}
      return new Response(
        JSON.stringify({ ok: !stale, stale, ...h, d1: meter ? { rows: meter.rows, pct: Number((meter.pct * 100).toFixed(1)), soft: meter.soft, hard: meter.hard } : null }, null, 2),
        {
          status: stale ? 503 : 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        }
      );
    } catch (e) {
      // D1 额度打满时不要让 /health 崩成 1101，要如实报告
      const quota = /free tier daily row read limit|exceeded/i.test(String(e.message));
      return new Response(
        JSON.stringify({ ok: false, stale: true, error: e.message, d1_quota_exceeded: quota }, null, 2),
        { status: 503, headers: { "content-type": "application/json; charset=utf-8" } }
      );
    }
  },
};
