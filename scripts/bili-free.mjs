// 免费 B站时间轴抓取：spaceVideos→最新视频→view(简介)→置顶评论→置顶评论下UP第一条回复。零成本直连 B站接口。
// 用法：BILI_COOKIE='{...}' node scripts/bili-free.mjs   输出 report/out/bili-apify-<date>.json
import fs from "node:fs";
import { spaceVideos, view, pinnedComment, commentReplies, setGap } from "./bili-lib.mjs";
setGap(1400); // 匿名免 cookie 抓取，放慢间隔降低 -412 风控

const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const ups = JSON.parse(fs.readFileSync("config/bili-ups.json", "utf8")).mids || [];
const TS = /(\d{1,2})(?::(\d{2})){1,2}/;
function parseTimeline(text) {
  if (!text) return [];
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const ln = raw.trim(); if (!ln) continue; const m = ln.match(TS); if (!m) continue;
    let time = m[0]; if (/^\d{1,2}:\d{2}$/.test(time)) time = time.padStart(5, "0");
    const title = ln.replace(/\[?\d{1,2}(?::\d{2}){1,2}\]?/, "").replace(/^[\d]+[·.、)\-\s]*/, "").replace(/^\s*[-–—]\s*/, "").replace(/\s+/g, " ").trim();
    if (title.length >= 2 && !/^[\d:：\s]+$/.test(title)) out.push({ time, title });
  }
  return out;
}
const isTL = (t) => parseTimeline(t).length >= 3;
const bg = (s) => { const t = String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, ""); const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; };
const jac = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n++; const u = a.size + b.size - n; return u ? n / u : 0; };

(async () => {
  console.log("UP 数：", ups.length);
  const results = [];
  for (const mid of ups) {
    try {
      const sv = await spaceVideos(mid, 3);
      const v = (sv.vlist || [])[0];
      if (!v) { results.push({ mid, name: "", bvid: "", source: "无视频", entries: 0, timeline: [] }); continue; }
      const vd = await view(v.bvid);
      const desc = (vd && vd.desc) || "";
      const aid = (vd && vd.aid) || v.aid;
      const ownerMid = (vd && vd.owner && vd.owner.mid) || mid;
      const nm = (vd && vd.owner && vd.owner.name) || "";
      const pc = await pinnedComment(aid, v.bvid, ownerMid);
      const pinTxt = (pc.pin && pc.pin.content && pc.pin.content.message) || "";
      let source = null, tl = [], rawText = "";
      if (pinTxt && isTL(pinTxt)) { source = "置顶评论"; tl = parseTimeline(pinTxt); rawText = pinTxt; }
      else if (isTL(desc)) { source = "简介"; tl = parseTimeline(desc); rawText = desc; }
      else if (pc.pin && Number(pc.pin.rcount || 0) > 0) {
        const rr = await commentReplies(aid, v.bvid, pc.pin.rpid, ownerMid);
        const rt = (rr.upReply && rr.upReply.content && rr.upReply.content.message) || "";
        if (isTL(rt)) { source = "UP主回复"; tl = parseTimeline(rt); rawText = rt; }
      }
      results.push({ mid: String(ownerMid), name: nm, bvid: v.bvid, title: v.title, publishedAt: v.created ? new Date(v.created * 1000).toISOString() : "", url: "https://www.bilibili.com/video/" + v.bvid, source: source || "未找到", entries: tl.length, rawText, timeline: tl });
      console.log(`@${nm || mid} ${v.bvid} 来源=${source || "未找到"} 条目=${tl.length}`);
    } catch (e) { console.log("mid " + mid + " ERR " + String(e.message || e).slice(0, 80)); results.push({ mid, name: "", bvid: "", source: "error", entries: 0, timeline: [] }); }
  }
  // 跨 UP 去重
  const flat = [];
  for (const r of results) for (const it of r.timeline) flat.push({ ...it, up: r.name, bvid: r.bvid, source: r.source });
  const kept = [];
  for (const it of flat) { const c = { it, bg: bg(it.title) }; if (!kept.find((k) => jac(k.bg, c.bg) >= 0.82)) kept.push(c); }
  const items = kept.map((k) => k.it).sort((a, b) => String(a.time).localeCompare(String(b.time)));
  const report = { date: DAY, generatedAt: new Date().toISOString(), mode: "free-bilibili-api", ups: results, totalEntries: flat.length, uniqueItems: items.length, items };
  fs.mkdirSync("report/out", { recursive: true });
  fs.writeFileSync(`report/out/bili-apify-${DAY}.json`, JSON.stringify(report, null, 2));
  const src = {}; results.forEach((r) => (src[r.source] = (src[r.source] || 0) + 1));
  console.log(`完成：${results.filter((r) => r.entries > 0).length}/${results.length} UP 有清单；条目 ${flat.length}→去重 ${items.length}；来源分布 ${JSON.stringify(src)}`);
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
