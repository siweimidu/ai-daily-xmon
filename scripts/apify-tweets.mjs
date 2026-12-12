// 用 Apify 可搜索 actor(kaitoeasyapi, $0.00014/条≈$0.14/1000) 按 B站清单里的实体/型号搜对应贴文，
// 匹配回每个清单条目，产出带 贴文图文+来源链接 的 json。带预算阈值，保证免费额度内。
// 用法：APIFY_TOKEN=xxx node scripts/apify-tweets.mjs   读 report/out/bili-apify-<date>.json
import fs from "node:fs";

const TOKEN = process.env.APIFY_TOKEN || "";
const ACTOR = "CJdippxWmn9uRfooo"; // kaitoeasyapi/twitter-x-data-tweet-scraper-pay-per-result-cheapest
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = `report/out/bili-apify-${DAY}.json`;
const MAX_TWEETS = Number(process.env.APIFY_MAX_TWEETS || 300);   // 阈值：每次最多拉多少条贴文（$5/月内）
const MAX_TERMS = Number(process.env.APIFY_MAX_TERMS || 40);
if (!TOKEN) { console.error("缺 APIFY_TOKEN"); process.exit(0); }
if (!fs.existsSync(FILE)) { console.error("无 B站清单文件", FILE); process.exit(0); }

const api = async (p, opt = {}) => (await fetch("https://api.apify.com/v2" + p + (p.includes("?") ? "&" : "?") + "token=" + TOKEN, opt)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENT = /(GPT-?[0-9.]+[A-Za-z ]*|Claude[ A-Za-z0-9.]*|Gemini[ A-Za-z0-9.]*|Qwen[- A-Za-z0-9.]*|DeepSeek[ A-Za-z0-9.]*|Grok[ A-Za-z0-9.]*|Kimi[ A-Za-z0-9.]*|MiniMax[ A-Za-z0-9.]*|GLM-?[0-9.]*|Llama[ A-Za-z0-9.]*|Mistral[ A-Za-z0-9.]*|Opus[ A-Za-z0-9.]*|Sora[ A-Za-z0-9.]*|Veo[ A-Za-z0-9.]*|Midjourney|Nano Banana[ A-Za-z0-9.]*|FLUX|MCP|Agent)/gi;
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
const tok = (s) => new Set((String(s || "").toLowerCase().match(/[a-z][a-z0-9.+-]{2,}|[\u4e00-\u9fa5]{2,}/g) || []));

(async () => {
  const j = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const items = j.items || [];
  const terms = new Set();
  for (const it of items) for (const x of (String(it.title || "").match(ENT) || [])) { const t = x.trim(); if (t.length >= 3) terms.add(t); }
  const termList = [...terms].slice(0, MAX_TERMS);
  if (!termList.length) { console.error("没抽到搜索词"); process.exit(0); }
  console.log("搜索词", termList.length, ":", termList.slice(0, 18).join(" / "));
  const run = await api(`/acts/${ACTOR}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ searchTerms: termList, queryType: "Latest", maxItems: MAX_TWEETS }) });
  const rid = run && run.data && run.data.id; console.log("run", rid);
  if (!rid) { console.error("启动失败", JSON.stringify(run).slice(0, 200)); process.exit(0); }
  let ds = null;
  for (let i = 0; i < 60; i++) { const s = await api(`/actor-runs/${rid}`); if (s.data.status === "SUCCEEDED") { ds = s.data.defaultDatasetId; break; } if (/FAILED|ABORT|TIMED/.test(s.data.status)) { console.error("run", s.data.status); break; } await sleep(5000); }
  if (!ds) process.exit(0);
  const tweets = (await api(`/datasets/${ds}/items?clean=true&limit=1000`)) || [];
  console.log("拉到贴文", tweets.length);
  const tinfo = (tw) => {
    const url = tw.url || tw.twitterUrl || "";
    const m = url.match(/x\.com\/([^/]+)\/status/);
    const imgs = []
      .concat(Array.isArray(tw.media) ? tw.media.map((x) => x.url || x.media_url_https || x.fullUrl) : [])
      .concat(Array.isArray(tw.photos) ? tw.photos.map((x) => x.url || x) : [])
      .filter((u) => typeof u === "string" && /^https?:/.test(u));
    return { url, handle: m ? m[1] : (tw.author || ""), text: tw.text || tw.full_text || "", images: imgs.slice(0, 2), tok: tok((tw.text || tw.full_text || "")) };
  };
  const pool = tweets.map(tinfo).filter((t) => t.url && t.text);
  let matched = 0;
  for (const it of items) {
    if (it.tweet) continue;
    const itk = tok(it.title); const ents = (String(it.title || "").match(ENT) || []).map(keyOf);
    let best = null, bs = 0;
    for (const p of pool) { let sh = 0; for (const x of itk) if (p.tok.has(x)) sh++; const tk2 = keyOf(p.text); const entHit = ents.some((e) => e && tk2.includes(e)); if (!entHit && sh < 3) continue; const sc = sh + (entHit ? 5 : 0); if (sc > bs) { bs = sc; best = p; } }
    if (best && bs >= 5) { it.tweet = { url: best.url, author: best.handle, text: best.text.slice(0, 200), images: best.images, via: "apify-kaito" }; matched++; }
  }
  fs.writeFileSync(FILE, JSON.stringify(j, null, 2));
  console.log(`匹配贴文 ${matched}/${items.length}；本次拉取 ${tweets.length} 条（≤${MAX_TWEETS}，约 $${(tweets.length * 0.00014).toFixed(4)}）`);
})().catch((e) => console.error("ERR", e.message));
