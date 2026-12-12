// B站 AI 日报：用 Apify 爬虫抓 30 个 UP 的最新视频，三处按序提取「时间轴清单」。
// 三处优先级：①置顶评论（扫描全部 topComments 找含时间码的）→ ②简介(description) → ③置顶评论下 UP 主第一条回复（需付费档 openclawai，免费档自动跳过）。
// 依赖：环境变量 APIFY_TOKEN（Apify API token）。读取 config/bili-ups.json。
// 用法：node scripts/bili-apify.mjs        输出 report/out/bili-apify-<date>.json
import fs from "node:fs";
import path from "node:path";

const TOKEN = process.env.APIFY_TOKEN || "";
const LOFO = "lco853OL00H0dirw0"; // lofomachines/bilibili-scraper
const OC = "openclawai~tiktok-douyin-bilibili-scraper"; // 带回复（需付费档）
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // 北京时间当天
const OUT = "report/out";

if (!TOKEN) { console.error("缺少 APIFY_TOKEN"); process.exit(1); }
const api = async (p, opt = {}) => {
  const res = await fetch("https://api.apify.com/v2" + p + (p.includes("?") ? "&" : "?") + "token=" + TOKEN, opt);
  return res.json();
};
async function runActor(actor, input, { pollMs = 5000, maxPolls = 120 } = {}) {
  const r = await api(`/acts/${actor}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const rid = r && r.data && r.data.id;
  if (!rid) { console.error("启动失败", actor, JSON.stringify(r).slice(0, 300)); return []; }
  for (let i = 0; i < maxPolls; i++) {
    const s = await api(`/actor-runs/${rid}`);
    const st = s && s.data && s.data.status;
    if (st === "SUCCEEDED") return api(`/datasets/${s.data.defaultDatasetId}/items?clean=true&limit=5000`);
    if (/FAILED|ABORT|TIMED/.test(st || "")) { console.error("run", st, actor); return []; }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return [];
}

// —— 时间轴解析（识别 mm:ss 或 h:mm:ss 行）——
const TS = /(\d{1,2})(?::(\d{2})){1,2}/;
function parseTimeline(text) {
  if (!text) return [];
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const ln = raw.trim(); if (!ln) continue;
    const m = ln.match(TS); if (!m) continue;
    let time = m[0];
    // 规范成 mm:ss（若给了 h:mm:ss 保留）
    if (/^\d{1,2}:\d{2}$/.test(time)) time = time.padStart(5, "0");
    const title = ln.replace(/\[?\d{1,2}(?::\d{2}){1,2}\]?/, "").replace(/^[\d]+[·.、)\-\s]*/, "").replace(/^\s*[-–—]\s*/, "").replace(/\s+/g, " ").trim();
    if (title.length >= 2 && !/^[\d:：\s]+$/.test(title)) out.push({ time, title });
  }
  return out;
}
const isTL = (t) => parseTimeline(t).length >= 3;

function extract3(video, replies) {
  const tc = (video.topComments || []).slice().sort((a, b) => (b.likeCount || 0) - (a.likeCount || 0));
  // ① 置顶评论：扫描全部 topComments，取第一条含时间码的
  const pinnedTL = tc.find((c) => isTL(c.message));
  if (pinnedTL) return { source: "置顶评论", timeline: parseTimeline(pinnedTL.message) };
  // ② 简介
  if (isTL(video.description)) return { source: "简介", timeline: parseTimeline(video.description) };
  // ③ 置顶评论下 UP 主第一条回复（若有回复数据）
  const upId = String(video.creatorId || "");
  const upReply = (replies || []).find((r) => String(r.authorId || r.uid || r.authorUserId || "") === upId && isTL(r.message || r.text || ""));
  if (upReply) return { source: "UP主回复", timeline: parseTimeline(upReply.message || upReply.text) };
  return { source: "未找到", timeline: [] };
}

// 简单跨 UP 去重：标题归一化后相似度高的只留置信度最高的一条
const norm = (s) => String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, "");
function bg(s) { const t = norm(s); const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; }
function jac(a, b) { let n = 0; for (const x of a) if (b.has(x)) n++; const u = a.size + b.size - n; return u ? n / u : 0; }

(async () => {
  const ups = JSON.parse(fs.readFileSync("config/bili-ups.json", "utf8"));
  const mids = (ups.mids || []).map(String);
  console.log("UP 数：", mids.length);
  // 1) profiles → 最新视频
  const prof = await runActor(LOFO, { mode: "profiles", startUrls: mids.map((m) => ({ url: "https://space.bilibili.com/" + m })), maxItems: 120 });
  const creators = (prof || []).filter((x) => x.type === "creator" || x.mid);
  const picks = [];
  for (const c of creators) {
    const tv = (c.topVideos || []).slice().sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
    if (tv[0] && tv[0].bvid) picks.push({ mid: String(c.mid), name: c.name, bvid: tv[0].bvid, title: tv[0].title, publishedAt: tv[0].publishedAt, url: tv[0].url });
  }
  console.log("最新视频：", picks.length);
  // 2) videos + 评论（lofomachines）
  const vids = await runActor(LOFO, { mode: "videos", startUrls: picks.map((p) => ({ url: p.url })), getComments: true, commentsSort: "top", maxCommentsPerVideo: 20, maxItems: 1200 });
  const byBvid = {}; (vids || []).forEach((v) => { if (v.bvid) byBvid[v.bvid] = v; });
  // 3) 可选：openclawai 回复（免费档会返回 hint 报错，自动跳过）
  let repliesByBvid = {};
  try {
    const oc = await runActor(OC, { mode: "video_comments", platform: "bilibili", urls: picks.map((p) => ({ url: p.url })), includeReplies: true, maxItems: 800 });
    (oc || []).forEach((x) => { if (x.bvid) (repliesByBvid[x.bvid] = repliesByBvid[x.bvid] || []).push(x); });
  } catch (e) { console.log("openclawai 跳过（多为免费档不支持回复）：", String(e.message || e).slice(0, 80)); }

  const results = [];
  for (const p of picks) {
    const v = byBvid[p.bvid] || {};
    const r = extract3(v, repliesByBvid[p.bvid] || []);
    results.push({ ...p, source: r.source, entries: r.timeline.length, timeline: r.timeline });
  }
  // 汇总所有条目 + 去重（按标题相似度）
  const flat = [];
  for (const r of results) for (const it of r.timeline) flat.push({ ...it, up: r.name, bvid: r.bvid, source: r.source, publishedAt: r.publishedAt });
  const kept = [];
  for (const it of flat) {
    const c = { it, bg: bg(it.title) };
    const dup = kept.find((k) => jac(k.bg, c.bg) >= 0.82);
    if (!dup) kept.push(c);
  }
  const items = kept.map((k) => k.it).sort((a, b) => String(a.time).localeCompare(String(b.time)));

  fs.mkdirSync(OUT, { recursive: true });
  const report = { date: DAY, generatedAt: new Date().toISOString(), ups: results, totalEntries: flat.length, uniqueItems: items.length, items };
  fs.writeFileSync(path.join(OUT, `bili-apify-${DAY}.json`), JSON.stringify(report, null, 2));
  const okUps = results.filter((r) => r.entries > 0).length;
  console.log(`完成：${okUps}/${results.length} 个 UP 提取到时间轴；条目 ${flat.length} → 去重后 ${items.length}；输出 report/out/bili-apify-${DAY}.json`);
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
