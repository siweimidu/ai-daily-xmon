// 每日 AI 日报生成：D1 取当日推文 → 规则初筛 → LLM 翻译/摘要/评分/聚类 → 跨期去重 → JSON + Markdown
// 用法：
//   node report/src/generate.mjs --date 2026-12-03
//   node report/src/generate.mjs --local --no-llm     # 用本地 .local-run/state.json，不调模型
// 环境变量：CF_API_TOKEN / CF_ACCOUNT_ID / CF_D1_DATABASE_ID（远端）
//           LLM_API_KEY / LLM_BASE_URL / LLM_MODEL（模型）

import fs from "node:fs";
import path from "node:path";
import { keyFor } from "../../worker/src/archive.js";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] ?? true : d;
};
const has = (n) => argv.includes(`--${n}`);

const TZ_OFFSET = Number(process.env.TZ_OFFSET ?? 8);
const USE_LOCAL = has("local");
const NO_LLM = has("no-llm") || !process.env.LLM_API_KEY;
const OUT_DIR = path.resolve("report/out");
const RULES = JSON.parse(fs.readFileSync("config/rules.json", "utf8"));
// R2 公共读域名（r2.dev managed domain）。图片/封面直接公网可访问，日报才能"看见图文"。
const R2_PUBLIC_BASE = (process.env.R2_PUBLIC_BASE || "https://pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev").replace(/\/$/, "");

/** 由推文 + 媒体条目反推 R2 对象 key，拼成公网 URL */
function mediaUrl(tweet, m) {
  const key = keyFor({
    tweetId: tweet.id,
    createdAt: tweet.created_at,
    kind: m.kind,
    idx: m.idx ?? 0,
    ext: m.ext || (m.kind === "video" ? "mp4" : "jpg"),
  });
  return `${R2_PUBLIC_BASE}/${key}`;
}

function localDateStr(d = new Date()) {
  const t = new Date(d.getTime() + TZ_OFFSET * 3600_000);
  return t.toISOString().slice(0, 10);
}
const DAY = String(arg("date", localDateStr()));

/** 本地日界 → unix 秒区间 [start, end) */
function dayRange(day) {
  const start = Math.floor(new Date(`${day}T00:00:00Z`).getTime() / 1000) - TZ_OFFSET * 3600;
  return [start, start + 86400];
}

// ---------- 取数 ----------
async function d1Query(sql, params = []) {
  const { CF_API_TOKEN, CF_ACCOUNT_ID, CF_D1_DATABASE_ID } = process.env;
  if (!CF_API_TOKEN || !CF_ACCOUNT_ID || !CF_D1_DATABASE_ID) {
    throw new Error("缺 CF_API_TOKEN / CF_ACCOUNT_ID / CF_D1_DATABASE_ID，或加 --local 用本地状态");
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/d1/database/${CF_D1_DATABASE_ID}/query`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${CF_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const j = await res.json();
  if (!j.success) throw new Error("D1 查询失败: " + JSON.stringify(j.errors ?? j));
  return j.result?.[0]?.results ?? [];
}

async function loadRemote([start, end]) {
  return d1Query(
    `SELECT t.id, t.handle, t.author_handle, t.author_name, t.created_at, t.text, t.url, t.lang,
            t.is_retweet, t.is_quote, t.is_reply, t.quoted_json, t.media_json,
            t.metrics_json, t.keyword_hit, a.tier
       FROM tweets t LEFT JOIN accounts a ON LOWER(a.handle) = t.handle
      WHERE t.created_at >= ? AND t.created_at < ?
      ORDER BY t.created_at DESC`,
    [start, end]
  );
}

async function loadLocal([start, end]) {
  const p = path.resolve(".local-run/state.json");
  if (!fs.existsSync(p)) throw new Error("没有 .local-run/state.json，先跑 scripts/dryrun.mjs");
  const st = JSON.parse(fs.readFileSync(p, "utf8"));
  const tierOf = (h) => st.accounts?.[h]?.tier ?? st.accounts?.[Object.keys(st.accounts).find((k) => k.toLowerCase() === h)]?.tier ?? "C";
  return Object.values(st.tweets)
    .filter((t) => t.created_at >= start && t.created_at < end)
    .map((t) => ({ ...t, tier: tierOf(t.handle) }))
    .sort((a, b) => b.created_at - a.created_at);
}

// ---------- 第一层：规则初筛 ----------
function prefilter(rows) {
  const neg = RULES.negative ?? [];
  return rows.filter((r) => {
    const text = String(r.text ?? "").toLowerCase();
    if (r.is_retweet) return false;
    if (neg.some((n) => text === n || text.startsWith(n + " "))) return false;
    if (!r.text || r.text.trim().length < 25) return false;
    const m = JSON.parse(r.metrics_json || "{}");
    const likes = m.likes ?? 0;
    const reposts = m.reposts ?? 0;

    // S 档是 AI 公司/实验室官方号，发什么都与 AI 相关，全收。
    if (r.tier === "S") return true;

    // A/B/C 档（研究员、高管、媒体、爆料号）会发大量个人动态（Spotify Wrapped、
    // GitHub 年度回顾、吐槽互联网生态…）。必须命中 AI 关键词才算相关，光有互动不算。
    if (!r.keyword_hit) return false;

    // C 档账号多、噪音大，再要求一点互动量
    if (r.tier === "C") return likes >= 100 || reposts >= 20;
    return true;
  });
}

// ---------- 第二层：LLM ----------
const SYS = `你是 AI 行业情报编辑，只关心 AI / 大模型 / 芯片算力 / AI 产品与融资相关的信息。

输入是一批 X 推文，输出严格 JSON 数组，每条对应一条输入，字段：
{"id":string,"ai_related":boolean,"zh":string,"summary":string,"category":"发布|融资|研究|产品|生态|观点|其他","importance":1-5,"event_key":string,"rumor":boolean}

要求：
- ai_related：这条内容是否真的与 AI 行业相关。个人生活分享、社交平台吐槽、非 AI 话题（体育/娱乐/天气/个人项目进度/年度总结/找朋友）、纯互动闲聊 → false。拿不准就给 false。
- zh：中文译文，保留专有名词原文（模型名、公司名、论文名不翻）。
- summary：40 字内的中文事实摘要，只写推文说了什么，不评价。
- importance（只有 ai_related=true 才有意义）：
  5 = 一线实验室重大模型发布 / 重大融资并购 / 行业级政策
  4 = 重要产品更新、可复现研究、有名字的模型/论文发布
  3 = 有价值的行业信息、观点、数据
  2 = 一般动态、例行宣传
  1 = 噪音、无信息量
- event_key：用 "公司-主题" 形式，同一事件的多条推文必须给同一个 key。
- rumor：只有"未经官方确认的爆料"才为 true，官方账号自述一律 false。
- 不要输出 JSON 以外的任何文字。`;

async function chat(messages, { maxTokens = 4000 } = {}) {
  // 主 + 备 + 兜底三路。任何一路失败自动切下一路，避免单一免费渠道抖动把日报打空。
  const providers = [
    { name: process.env.LLM_MODEL, base: process.env.LLM_BASE_URL, key: process.env.LLM_API_KEY },
    { name: process.env.LLM2_MODEL, base: process.env.LLM2_BASE_URL, key: process.env.LLM2_API_KEY },
    { name: process.env.LLM3_MODEL, base: process.env.LLM3_BASE_URL, key: process.env.LLM3_API_KEY },
  ].filter((p) => p.base && p.key && p.name);

  if (!providers.length) throw new Error("没有可用的 LLM 配置");

  let lastErr;
  for (const p of providers) {
    const base = p.base.replace(/\/$/, "");
    // 429/503 这类临时错误，同一provider重试一次（等一下就好）
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${p.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: p.name, messages, temperature: 0.2, max_tokens: maxTokens }),
          signal: AbortSignal.timeout(120_000),
        });
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`${p.name} ${res.status}`);
          if (attempt === 0) { await sleep(8000); continue; }
          break;
        }
        if (!res.ok) throw new Error(`${p.name} ${res.status}: ${(await res.text()).slice(0, 160)}`);
        const j = await res.json();
        const c = j.choices?.[0]?.message?.content ?? "";
        if (!c) throw new Error(`${p.name} 返回空内容`);
        return c;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) { await sleep(3000); continue; }
      }
    }
    console.error(`  ! ${p.name} 不可用: ${String(lastErr?.message).slice(0, 100)}`);
  }
  throw lastErr;
}

function parseJsonArray(text) {
  const s = text.indexOf("[");
  const e = text.lastIndexOf("]");
  if (s < 0 || e < s) throw new Error("模型没有返回 JSON 数组");
  return JSON.parse(text.slice(s, e + 1));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function enrich(rows) {
  const out = [];
  // 批次 8 条、正文截 500 字：Groq 免费档 8000 TPM，20 条大文本一批直接打满。
  const BATCH = Number(process.env.LLM_BATCH || 8);
  const TEXT_LIMIT = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    const input = part.map((r) => ({
      id: r.id,
      handle: r.author_handle || r.handle,
      tier: r.tier,
      text: String(r.text).slice(0, TEXT_LIMIT),
      quoted: r.quoted_json ? JSON.parse(r.quoted_json).text?.slice(0, 200) ?? null : null,
    }));
    let got = null;
    for (let attempt = 0; attempt < 3 && !got; attempt++) {
      try {
        got = parseJsonArray(await chat([
          { role: "system", content: SYS },
          { role: "user", content: JSON.stringify(input) },
        ]));
      } catch (e) {
        console.error(`  批 ${Math.floor(i / BATCH) + 1} 第 ${attempt + 1} 次失败: ${String(e.message).slice(0, 90)}`);
        await sleep(4000 * (attempt + 1));
      }
    }
    const byId = new Map((got ?? []).map((x) => [String(x.id), x]));
    for (const r of part) {
      const g = byId.get(String(r.id));
      out.push({
        ...r,
        ai_related: g?.ai_related ?? true,
        zh: g?.zh ?? null,
        summary: g?.summary ?? String(r.text).replace(/\s+/g, " ").slice(0, 120),
        category: g?.category ?? "其他",
        importance: g?.importance ?? 2,
        // event_key 不带日期：跨天去重靠它稳定匹配同一个事件
        event_key: g?.event_key ?? `${r.handle}-${r.id}`,
        rumor: g?.rumor ?? false,
        enriched: !!g,
      });
    }
    const hit = got ? got.length : 0;
    console.log(`  批 ${Math.floor(i / BATCH) + 1}/${Math.ceil(rows.length / BATCH)}: ${part.length} 条，命中 ${hit}`);
    // 主动限速，别把免费档的 TPM 打满
    await sleep(1200);
  }
  return out;
}

// ---------- 聚类 + 跨期去重 ----------
function cluster(items) {
  const map = new Map();
  for (const it of items) {
    const k = it.event_key;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(it);
  }
  const events = [...map.entries()].map(([key, list]) => {
    list.sort((a, b) => (b.importance - a.importance) || (a.created_at - b.created_at));
    const lead = list[0];
    const official = list.find((x) => x.tier === "S");
    return {
      event_key: key,
      title_zh: (official ?? lead).summary,
      category: lead.category,
      importance: Math.max(...list.map((x) => x.importance)),
      // 只要有一条来源是 AI 相关，这个事件就算相关
      ai_related: list.some((x) => x.ai_related),
      rumor: list.every((x) => x.rumor),
      sources: list.map((x) => ({
        id: x.id,
        handle: x.author_handle || x.handle,
        monitored: x.handle,
        tier: x.tier,
        url: x.url,
        created_at: x.created_at,
        zh: x.zh,
        summary: x.summary,
        metrics: JSON.parse(x.metrics_json || "{}"),
        media: JSON.parse(x.media_json || "[]"),
        quoted: x.quoted_json ? JSON.parse(x.quoted_json) : null,
      })),
    };
  });
  return events.sort((a, b) => b.importance - a.importance || b.sources.length - a.sources.length);
}

function loadPublishedIndex() {
  const p = path.join(OUT_DIR, "index.json");
  if (!fs.existsSync(p)) return { days: {} };
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    return { days: j.days ?? {} };
  } catch {
    return { days: {} };
  }
}

/** 96h 滑动窗口内的 event_key 集合（与既有日报去重口径一致） */
function recentKeys(index) {
  const cutoff = new Date(new Date(`${DAY}T00:00:00Z`).getTime() - 4 * 86400_000).toISOString().slice(0, 10);
  const keys = new Set();
  for (const [day, list] of Object.entries(index.days ?? {})) {
    if (day >= cutoff && day < DAY) for (const k of list) keys.add(k);
  }
  return keys;
}

function dedupeAcrossDays(events, index) {
  const seen = recentKeys(index);
  const fresh = [];
  const dropped = [];
  for (const e of events) {
    if (seen.has(e.event_key)) dropped.push(e);
    else fresh.push(e);
  }
  return { fresh, dropped };
}

function updateIndex(index, events) {
  const cutoff = new Date(new Date(`${DAY}T00:00:00Z`).getTime() - 4 * 86400_000).toISOString().slice(0, 10);
  const days = { ...(index.days ?? {}) };
  days[DAY] = events.map((e) => e.event_key);
  // 只保留窗口内的日期，index.json 不会无限膨胀
  for (const d of Object.keys(days)) if (d < cutoff) delete days[d];
  return { days: Object.fromEntries(Object.entries(days).sort()) };
}

// ---------- 渲染 ----------
function renderMarkdown(report) {
  const lines = [];
  lines.push(`# AI 日报素材 · ${report.date}`);
  lines.push("");
  lines.push(`> 采集窗口 ${report.window.start_iso} → ${report.window.end_iso}（UTC+${TZ_OFFSET}）`);
  lines.push(`> 入库推文 ${report.stats.rows} 条，初筛保留 ${report.stats.prefiltered} 条，剔除噪音/低价值 ${report.stats.noise_dropped || 0} 个，收录 ${report.stats.events} 个事件，跨期去重丢弃 ${report.stats.deduped} 个`);
  lines.push("");
  report.events.forEach((e, i) => {
    lines.push(`## ${i + 1}. ${e.title_zh}`);
    lines.push("");
    lines.push(`- 分类：${e.category} ｜ 重要度：${e.importance}/5${e.rumor ? " ｜ **未经证实**" : ""}`);
    lines.push(`- 事件键：\`${e.event_key}\``);
    lines.push("");
    for (const s of e.sources) {
      lines.push(`### @${s.handle}（${s.tier} 档）`);
      lines.push("");
      if (s.zh) lines.push(`**中文**：${s.zh}`);
      lines.push("");
      lines.push(`**摘要**：${s.summary}`);
      lines.push("");
      lines.push(`- 链接：${s.url}`);
      lines.push(`- 时间：${new Date(s.created_at * 1000).toISOString()}`);
      const m = s.metrics || {};
      lines.push(`- 互动：赞 ${m.likes ?? "-"} / 转 ${m.reposts ?? "-"} / 评 ${m.replies ?? "-"} / 阅 ${m.views ?? "-"}`);
      if (s.media?.length) {
        const imgs = s.media.filter((m) => m.kind === "image");
        const vids = s.media.filter((m) => m.kind === "video");
        // 图片直接内嵌，GitHub / 任何 Markdown 阅读器都能看到图
        for (const m of imgs) lines.push(`![图](${mediaUrl(s, m)})`);
        if (vids.length) {
          lines.push(`- 视频：${vids.map((v) => `[mp4](${mediaUrl(s, v)})`).join(" ")}`);
        }
        if (imgs.length > 1) lines.push("");
      }
      if (s.quoted) {
        lines.push(`- 引用 @${s.quoted.author}：${String(s.quoted.text ?? "").replace(/\s+/g, " ").slice(0, 200)}`);
      }
      lines.push("");
    }
  });
  if (report.dropped.length) {
    lines.push("## 已在前几期出现（本日去重丢弃）");
    lines.push("");
    for (const d of report.dropped) lines.push(`- \`${d.event_key}\` ${d.title_zh}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------- 图文 HTML ----------
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function renderHtml(report) {
  const cards = report.events
    .map((e, i) => {
      const srcs = e.sources
        .map((s) => {
          const imgs = (s.media || []).filter((m) => m.kind === "image");
          const vids = (s.media || []).filter((m) => m.kind === "video");
          const mediaHtml = imgs.length
            ? `<div class="imgs">${imgs.map((m) => `<a href="${mediaUrl(s, m)}" target="_blank"><img loading="lazy" src="${mediaUrl(s, m)}" alt=""></a>`).join("")}</div>`
            : "";
          const vidHtml = vids.length
            ? `<div class="vids">${vids.map((v) => `<a href="${mediaUrl(s, v)}" target="_blank">▶ 视频</a>`).join("")}</div>`
            : "";
          const m = s.metrics || {};
          return `<div class="src">
            <div class="src-head"><a href="${esc(s.url)}" target="_blank">@${esc(s.handle)}</a>
              <span class="tier">${esc(s.tier)}</span>
              <span class="time">${new Date(s.created_at * 1000).toISOString().replace("T", " ").slice(0, 16)}</span></div>
            ${s.zh ? `<p class="zh">${esc(s.zh)}</p>` : ""}
            <p class="sum">${esc(s.summary)}</p>
            ${mediaHtml}${vidHtml}
            <div class="meta">赞 ${m.likes ?? "-"} · 转 ${m.reposts ?? "-"} · 评 ${m.replies ?? "-"} · 阅 ${m.views ?? "-"}</div>
          </div>`;
        })
        .join("");
      return `<article class="card">
        <header><span class="rank">${i + 1}</span>
          <h2>${esc(e.title_zh)}</h2></header>
        <div class="tags"><span class="cat">${esc(e.category)}</span>
          <span class="imp imp-${e.importance}">重要度 ${e.importance}/5</span>
          ${e.rumor ? '<span class="rumor">未经证实</span>' : ""}</div>
        ${srcs}
      </article>`;
    })
    .join("\n");

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 日报 · ${esc(report.date)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f6f7f9;color:#16181d;font:16px/1.65 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:32px 20px 80px}
h1{font-size:30px;margin:0 0 8px}
.sub{color:#6b7280;font-size:14px;margin-bottom:28px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:22px 24px;margin:0 0 20px}
.card header{display:flex;gap:12px;align-items:flex-start}
.rank{flex:0 0 30px;height:30px;border-radius:8px;background:#111827;color:#fff;display:grid;place-items:center;font-size:14px;font-weight:600}
h2{font-size:20px;line-height:1.4;margin:0}
.tags{margin:10px 0 16px;display:flex;gap:8px;flex-wrap:wrap}
.tags span{font-size:12px;padding:2px 9px;border-radius:999px;background:#f3f4f6;color:#374151}
.imp-5{background:#fee2e2!important;color:#991b1b!important}
.imp-4{background:#ffedd5!important;color:#9a3412!important}
.rumor{background:#fef3c7!important;color:#92400e!important}
.src{border-top:1px solid #f0f1f3;padding:14px 0 6px}
.src:first-of-type{border-top:none}
.src-head{display:flex;gap:10px;align-items:center;font-size:14px;margin-bottom:6px}
.src-head a{color:#2563eb;text-decoration:none;font-weight:600}
.tier{font-size:11px;background:#eef2ff;color:#3730a3;padding:1px 7px;border-radius:999px}
.time{color:#9ca3af;font-size:12px}
.zh{margin:6px 0;font-size:15px}
.sum{margin:4px 0;color:#4b5563;font-size:14px}
.imgs{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px;margin:10px 0}
.imgs img{width:100%;height:180px;object-fit:cover;border-radius:10px;border:1px solid #e5e7eb;display:block}
.vids a{display:inline-block;margin:6px 8px 0 0;font-size:13px;color:#2563eb}
.meta{color:#9ca3af;font-size:12px;margin-top:8px}
footer{color:#9ca3af;font-size:12px;text-align:center;margin-top:32px}
</style>
<div class="wrap">
<h1>AI 日报 · ${esc(report.date)}</h1>
<div class="sub">采集窗口 ${esc(report.window.start_iso)} → ${esc(report.window.end_iso)}（UTC+${TZ_OFFSET}）<br>
入库 ${report.stats.rows} 条推文 · 初筛保留 ${report.stats.prefiltered} 条 · 剔除噪音 ${report.stats.noise_dropped || 0} 个 · 收录 ${report.stats.events} 个事件</div>
${cards}
<footer>由 ai-daily-xmon 自动生成 · 图片来源 X，已归档至 Cloudflare R2</footer>
</div></html>`;
}

// ---------- main ----------
const range = dayRange(DAY);
console.log(`日报日期 ${DAY}（UTC+${TZ_OFFSET}），窗口 ${range[0]} → ${range[1]}`);

const rows = USE_LOCAL ? await loadLocal(range) : await loadRemote(range);
console.log(`取回 ${rows.length} 条推文`);

const filtered = prefilter(rows);
console.log(`规则初筛保留 ${filtered.length} 条`);

const enriched = NO_LLM
  ? filtered.map((r) => ({
      ...r,
      ai_related: true,
      zh: null,
      summary: String(r.text).replace(/\s+/g, " ").slice(0, 120),
      category: "其他",
      importance: r.keyword_hit ? 3 : 2,
      event_key: `${r.handle}-${r.id}`,
      rumor: false,
      enriched: false,
    }))
  : await enrich(filtered);
if (NO_LLM) console.log("（--no-llm 或未配 LLM_API_KEY：跳过模型加工）");

// 第三层：成稿过滤。
// 模型会把个人动态判成 ai_related=false / importance 1-2（实测能到 37%），
// 这些不进日报；再按重要度和来源数截断，保证日报长度可控。
const MIN_IMPORTANCE = Number(process.env.MIN_IMPORTANCE || 3);
const MAX_EVENTS = Number(process.env.MAX_EVENTS || 40);

const allEvents = cluster(enriched);
const relevant = allEvents.filter((e) => e.ai_related !== false && e.importance >= MIN_IMPORTANCE);
const noiseDropped = allEvents.length - relevant.length;
const events = relevant.slice(0, MAX_EVENTS);
console.log(`聚类 ${allEvents.length} 个事件 → 剔除噪音/低价值 ${noiseDropped} 个 → 取前 ${events.length} 个（重要度≥${MIN_IMPORTANCE}）`);

const index = loadPublishedIndex();
const { fresh, dropped } = dedupeAcrossDays(events, index);

const report = {
  date: DAY,
  generated_at: new Date().toISOString(),
  window: {
    start: range[0],
    end: range[1],
    start_iso: new Date(range[0] * 1000).toISOString(),
    end_iso: new Date(range[1] * 1000).toISOString(),
  },
  stats: {
    rows: rows.length,
    prefiltered: filtered.length,
    clustered: allEvents.length,
    noise_dropped: noiseDropped,
    events: events.length,
    deduped: dropped.length,
    llm_enriched: enriched.filter((x) => x.enriched).length,
  },
  events: fresh,
  dropped,
};

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, `${DAY}.json`), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(OUT_DIR, `${DAY}.md`), renderMarkdown(report));
fs.writeFileSync(path.join(OUT_DIR, `${DAY}.html`), renderHtml(report));
fs.writeFileSync(path.join(OUT_DIR, "index.json"), JSON.stringify(updateIndex(index, fresh), null, 2));

console.log(`\n输出 report/out/${DAY}.json / .md / .html`);
console.log(`事件 ${fresh.length} 个（重要度 5 的 ${fresh.filter((e) => e.importance === 5).length} 个，未经证实 ${fresh.filter((e) => e.rumor).length} 个）`);
for (const e of fresh.slice(0, 8)) console.log(`  [${e.importance}] ${e.title_zh}  ← ${e.sources.map((s) => "@" + s.handle).join(",")}`);
