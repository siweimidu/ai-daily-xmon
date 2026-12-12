// 免 Cookie B站时间轴抓取（零成本直连 api.bilibili.com）：抓 30 个 UP 主【当天发布的全部视频】，
// 对每支视频三处按序取时间轴：置顶评论 → 简介 → 置顶评论下 UP 主第一条回复。
// 用法：node scripts/bili-free.mjs   输出 report/out/bili-apify-<date>.json
import fs from "node:fs";
import { spaceVideos, view, pinnedComment, commentReplies, setGap } from "./bili-lib.mjs";
setGap(1100); // 匿名免 cookie，放慢间隔降低 -412 风控

const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const nowMs = Date.now();
const bjMidnightMs = Math.floor((nowMs + 8 * 3600e3) / 86400e3) * 86400e3 - 8 * 3600e3; // 北京当天 0 点
const todayStartSec = Math.floor(bjMidnightMs / 1000);
const MAXVID = Number(process.env.BILI_MAXVID || 15); // 每个 UP 当天最多处理多少支视频（防个别号刷屏导致超时）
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

async function videoTimeline(bvid, mid) {
  const vd = await view(bvid);
  const desc = (vd && vd.desc) || "";
  const aid = (vd && vd.aid) || 0;
  const ownerMid = (vd && vd.owner && vd.owner.mid) || mid;
  const nm = (vd && vd.owner && vd.owner.name) || "";
  const pc = aid ? await pinnedComment(aid, bvid, ownerMid) : { pin: null };
  const pinTxt = (pc.pin && pc.pin.content && pc.pin.content.message) || "";
  let source = null, tl = [], rawText = "";
  if (pinTxt && isTL(pinTxt)) { source = "置顶评论"; tl = parseTimeline(pinTxt); rawText = pinTxt; }
  else if (isTL(desc)) { source = "简介"; tl = parseTimeline(desc); rawText = desc; }
  else if (pc.pin && Number(pc.pin.rcount || 0) > 0) {
    const rr = await commentReplies(aid, bvid, pc.pin.rpid, ownerMid);
    const rt = (rr.upReply && rr.upReply.content && rr.upReply.content.message) || "";
    if (isTL(rt)) { source = "UP主回复"; tl = parseTimeline(rt); rawText = rt; }
  }
  return { nm, source: source || "未找到", entries: tl.length, timeline: tl, rawText };
}

(async () => {
  console.log("UP 数：", ups.length, "| 当天起点(秒)：", todayStartSec);
  const outUps = [];
  const flat = [];
  for (const mid of ups) {
    let name = "", videos = [];
    try {
      const sv = await spaceVideos(mid, 30);
      const today = (sv.vlist || []).filter((v) => Number(v.created) >= todayStartSec).slice(0, MAXVID);
      console.log(`mid ${mid} 当天视频 ${today.length}`);
      for (const v of today) {
        try {
          const r = await videoTimeline(v.bvid, mid);
          if (r.nm) name = r.nm;
          const rec = { bvid: v.bvid, title: v.title, url: "https://www.bilibili.com/video/" + v.bvid, pic: v.pic || "", dur: v.length || "", publishedAt: v.created ? new Date(v.created * 1000).toISOString() : "", source: r.source, entries: r.entries, rawText: r.rawText, timeline: r.timeline };
          videos.push(rec);
          for (const it of r.timeline) flat.push({ ...it, up: name || String(mid), bvid: v.bvid, source: r.source });
          console.log(`  ${v.bvid} 来源=${r.source} 条目=${r.entries}`);
        } catch (e) { console.log("  " + v.bvid + " ERR " + String(e.message || e).slice(0, 60)); }
      }
    } catch (e) { console.log("mid " + mid + " ERR " + String(e.message || e).slice(0, 60)); }
    outUps.push({ mid: String(mid), name, videos, videoCount: videos.length, entries: videos.reduce((a, b) => a + b.entries, 0) });
  }
  const report = { date: DAY, generatedAt: new Date().toISOString(), mode: "free-bilibili-api-alltoday", ups: outUps, totalEntries: flat.length, items: flat };
  fs.mkdirSync("report/out", { recursive: true });
  fs.writeFileSync(`report/out/bili-apify-${DAY}.json`, JSON.stringify(report, null, 2));
  const ok = outUps.filter((u) => u.entries > 0).length;
  console.log(`完成：${ok}/${outUps.length} UP 有清单；当天视频共 ${outUps.reduce((a, b) => a + b.videoCount, 0)} 支，条目 ${flat.length}`);
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
