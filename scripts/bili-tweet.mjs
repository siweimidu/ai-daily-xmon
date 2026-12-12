// 给 B站快讯（LLM 编号清单）每条用 Apify 搜对应贴文：多账号 token 轮换、贴文缓存(省额度)、抓图文+视频+来源链接。
// 读/写 report/out/bili-apify-<date>.json 的 rep.curated[]；缓存 report/out/bili-tweet-cache.json。
import fs from "node:fs";
const ACTOR = "CJdippxWmn9uRfooo"; // kaitoeasyapi 可搜索，$0.14/1000
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = `report/out/bili-apify-${DAY}.json`;
const CACHE = "report/out/bili-tweet-cache.json";
const MAX_TWEETS = Number(process.env.APIFY_MAX_TWEETS || 400);
const MAX_TERMS = Number(process.env.APIFY_MAX_TERMS || 60);
const TOKENS = (() => {
  let list = [];
  if (process.env.APIFY_TOKENS) list = process.env.APIFY_TOKENS.split(/[\s,]+/);
  if (!list.length && process.env.APIFY_TOKEN) list = [process.env.APIFY_TOKEN];
  return list.map((s) => s.trim()).filter(Boolean);
})();
if (!TOKENS.length) { console.error("缺 APIFY token"); process.exit(0); }
if (!fs.existsSync(FILE)) { console.error("缺 " + FILE); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const apiT = async (token, p, opt = {}) => (await fetch("https://api.apify.com/v2" + p + (p.includes("?") ? "&" : "?") + "token=" + token, opt)).json();
const ENT = /(GPT-?[0-9.]+[A-Za-z ]*|Claude[ A-Za-z0-9.]*|Gemini[ A-Za-z0-9.]*|Qwen[- A-Za-z0-9.]*|DeepSeek[ A-Za-z0-9.]*|Grok[ A-Za-z0-9.]*|Kimi[ A-Za-z0-9.]*|MiniMax[ A-Za-z0-9.]*|GLM-?[0-9.]*|Llama[ A-Za-z0-9.]*|Mistral[ A-Za-z0-9.]*|Opus[ A-Za-z0-9.]*|Sora[ A-Za-z0-9.]*|Veo[ A-Za-z0-9.]*|Midjourney|Nano Banana[ A-Za-z0-9.]*|FLUX|MCP|Agent|OpenAI|Anthropic|Google|Meta)/gi;
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
const tok = (s) => new Set((String(s || "").toLowerCase().match(/[a-z][a-z0-9.+-]{2,}|[\u4e00-\u9fa5]{2,}/g) || []));

// 用某个 token 跑一次搜索；成功(SUCCEEDED)返回 items，否则返回 null 以便换号
async function runSearch(token, terms, maxItems) {
  try {
    const r = await apiT(token, `/acts/${ACTOR}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ searchTerms: terms, queryType: "Latest", maxItems }) });
    const rid = r && r.data && r.data.id;
    if (!rid) { console.error("  token run 启动失败:", JSON.stringify(r).slice(0, 120)); return null; }
    for (let i = 0; i < 60; i++) {
      const s = await apiT(token, `/actor-runs/${rid}`);
      const st = s && s.data && s.data.status;
      if (st === "SUCCEEDED") return (await apiT(token, `/datasets/${s.data.defaultDatasetId}/items?clean=true&limit=1000`)) || [];
      if (/FAILED|ABORT|TIMED/.test(st || "")) { console.error("  token run " + st); return null; }
      await sleep(5000);
    }
    return null;
  } catch (e) { console.error("  token err", e.message); return null; }
}

(async () => {
  const rep = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const cur = rep.curated || [];
  if (!cur.length) { console.error("无 curated，先跑 bili-curate"); process.exit(0); }
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch {}
  const norm = (s) => String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, "").slice(0, 40);
  // 1) 命中缓存（只认有图/有视频的缓存；无图的每小时重试，避免锁死无图结果）
  const need = [];
  for (const it of cur) {
    const k = norm(it.title);
    const c = cache[k];
    if (c && ((c.images && c.images.length) || c.video)) it.tweet = c;
    else need.push(it);
  }
  console.log("curated", cur.length, "缓存命中", cur.length - need.length, "待搜", need.length);
  // 2) 需要搜的抽词
  const terms = new Set();
  for (const it of need) for (const x of (String((it.title || "") + " " + (it.summary || "")).match(ENT) || [])) { const t = x.trim(); if (t.length >= 3) terms.add(t); }
  const termList = [...terms].slice(0, MAX_TERMS);
  let tweets = [];
  if (need.length && termList.length) {
    // 多账号轮换：某号失败/额度不足才换下一个；成功（哪怕 0 条）就停，避免白烧额度
    for (const token of TOKENS) {
      console.log("  尝试账号 …" + token.slice(-4));
      const got = await runSearch(token, termList, MAX_TWEETS);
      if (got !== null) { tweets = got; console.log("  账号 …" + token.slice(-4) + " 成功，拿到 " + got.length + " 条"); break; }
      console.log("  账号 …" + token.slice(-4) + " 失败/额度不足，换下一个");
    }
  }
  const pool = tweets.map((tw) => {
    const url = tw.url || tw.twitterUrl || ""; const m = url.match(/x\.com\/([^/]+)\/status/);
    const media = Array.isArray(tw.media) ? tw.media : [];
    const imgs = media.filter((x) => !/video/i.test(x.type || "") && !/\.mp4/.test(x.url || "")).map((x) => x.url || x.media_url_https).filter(Boolean);
    if (!imgs.length && Array.isArray(tw.photos)) for (const x of tw.photos) imgs.push(x.url || x);
    const vid = media.find((x) => /video/i.test(x.type || "") || /\.mp4/.test(x.url || ""));
    const video = vid ? (vid.url || vid.media_url_https) : (tw.videoUrl || "");
    const durText = (tw.duration || tw.videoDuration || "").toString();
    return { url, handle: m ? m[1] : "", text: tw.text || tw.full_text || "", images: imgs.slice(0, 3), video: video || "", dur: durText, tok: tok(tw.text || tw.full_text || "") };
  }).filter((t) => t.url && t.text);
  // 免费增强：并入站点已采集的 X 贴文（含 R2 图片），提高"每条看到贴文图片"的覆盖（Apify 仍为主）
  try {
    const live = await (await fetch("https://ai-xmon-b-0.aixmon-b352.workers.dev/api/live?limit=200&f=all")).json();
    for (const it of live.items || []) { const tx = it.zh || it.text || ""; if (!tx || !it.url) continue; pool.push({ url: it.url, handle: it.handle || "", text: tx, images: (it.images || []).slice(0, 3), video: "", dur: "", tok: tok(tx + " " + (it.text || "")) }); }
  } catch (e) {}
  // 再并入【当天日报已采集事件来源】——与清单同源的新闻，R2 真图，命中率和图片质量最高
  try {
    const rep2 = JSON.parse(fs.readFileSync(`report/out/${DAY}.json`, "utf8"));
    const R2 = "https://pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev";
    const r2u = (s, m) => { const d = new Date(s.created_at * 1000); const y = d.getUTCFullYear(), mo = String(d.getUTCMonth() + 1).padStart(2, "0"), da = String(d.getUTCDate()).padStart(2, "0"); return `${R2}/media/${y}/${mo}/${da}/${s.id}/${m.kind}_${m.idx ?? 0}.${m.ext || "jpg"}`; };
    for (const e of rep2.events || []) for (const s of e.sources || []) {
      if (!s.id || !s.url) continue;
      const imgs = (s.media || []).filter((m) => m.kind === "image" || m.kind === "thumb").map((m) => r2u(s, m));
      const tx = (s.summary || s.zh || s.text || "");
      pool.push({ url: s.url, handle: s.handle || "", text: tx, images: imgs.slice(0, 3), video: "", dur: "", tok: tok(tx + " " + (s.zh || "")) });
    }
  } catch (e) {}
  let matched = 0;
  for (const it of need) {
    const itk = tok((it.title || "") + " " + (it.summary || "")); const ents = (String((it.title || "") + (it.summary || "")).match(ENT) || []).map(keyOf);
    let best = null, bs = 0;
    for (const p of pool) { let sh = 0; for (const x of itk) if (p.tok.has(x)) sh++; const entHit = ents.some((e) => e && keyOf(p.text).includes(e)); if (!entHit && sh < 3) continue; const sc = sh + (entHit ? 4 : 0) + (p.images && p.images.length ? 5 : 0) + (p.video ? 2 : 0); if (sc > bs) { bs = sc; best = p; } }
    if (best && bs >= 3) { const tw = { url: best.url, author: best.handle, text: best.text.slice(0, 200), images: best.images, video: best.video || "", dur: best.dur || "" }; it.tweet = tw; cache[norm(it.title)] = tw; matched++; }
  }
  // 二次补齐：仍无图的条目 → 匹配当天日报事件(取该事件带 R2 图的来源)补图
  try {
    const rep2 = JSON.parse(fs.readFileSync(`report/out/${DAY}.json`, "utf8"));
    const R2 = "https://pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev";
    const r2u = (s, m) => { const d = new Date(s.created_at * 1000); const y = d.getUTCFullYear(), mo = String(d.getUTCMonth() + 1).padStart(2, "0"), da = String(d.getUTCDate()).padStart(2, "0"); return `${R2}/media/${y}/${mo}/${da}/${s.id}/${m.kind}_${m.idx ?? 0}.${m.ext || "jpg"}`; };
    const evs = (rep2.events || []).map((e) => ({ e, tk: tok((e.title_zh || "") + " " + (e.summary || "") + " " + (e.digest || "") + " " + (e.reason || "")) }));
    for (const it of cur) {
      if (it.tweet && ((it.tweet.images && it.tweet.images.length) || it.tweet.video)) continue;
      const itk = tok((it.title || "") + " " + (it.summary || ""));
      let best = null, bs = 0;
      for (const { e, tk: evtk } of evs) { let sh = 0; for (const x of itk) if (evtk.has(x)) sh++; if (sh > bs) { bs = sh; best = e; } }
      if (best && bs >= 2) {
        const cand = (best.sources || []).map((s) => ({ s, imgs: (s.media || []).filter((m) => m.kind === "image" || m.kind === "thumb").map((m) => r2u(s, m)) })).filter((x) => x.s.id && x.s.url && x.imgs.length).sort((a, b) => b.imgs.length - a.imgs.length);
        if (cand.length) { const { s, imgs } = cand[0]; it.tweet = { url: s.url, author: s.handle || "", text: (s.summary || s.zh || "").slice(0, 200), images: imgs.slice(0, 3), video: "" }; }
      }
    }
  } catch (e) {}
  // 清缓存：只保留今天 curated 且有图/视频的命中（无图的不缓存，下一轮重试）
  const keep = {}; for (const it of cur) { const k = norm(it.title); if (it.tweet && ((it.tweet.images && it.tweet.images.length) || it.tweet.video)) keep[k] = it.tweet; }
  fs.writeFileSync(FILE, JSON.stringify(rep, null, 2));
  fs.writeFileSync(CACHE, JSON.stringify(keep, null, 2));
  console.log(`本轮新匹配 ${matched}/${need.length}；累计带贴文 ${cur.filter((x) => x.tweet).length}/${cur.length}；拉取 ${tweets.length} 条（约 $${(tweets.length * 0.00014).toFixed(4)}）`);
})().catch((e) => console.error("ERR", e.message));
