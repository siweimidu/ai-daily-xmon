// 给 B站快讯（LLM 编号清单）每条用 Apify 搜对应贴文（kaitoeasyapi $0.14/1000），带入图文+来源链接。
// 读/写 report/out/bili-apify-<date>.json 的 rep.curated[]。阈值 APIFY_MAX_TWEETS 保证 $5/月内。
import fs from "node:fs";
const TOKEN = process.env.APIFY_TOKEN || "";
const ACTOR = "CJdippxWmn9uRfooo"; // kaitoeasyapi 可搜索
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = `report/out/bili-apify-${DAY}.json`;
const MAX_TWEETS = Number(process.env.APIFY_MAX_TWEETS || 300);
const MAX_TERMS = Number(process.env.APIFY_MAX_TERMS || 60);
if (!TOKEN) { console.error("缺 APIFY_TOKEN"); process.exit(0); }
if (!fs.existsSync(FILE)) { console.error("缺 " + FILE); process.exit(0); }
const api = async (p, opt = {}) => (await fetch("https://api.apify.com/v2" + p + (p.includes("?") ? "&" : "?") + "token=" + TOKEN, opt)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENT = /(GPT-?[0-9.]+[A-Za-z ]*|Claude[ A-Za-z0-9.]*|Gemini[ A-Za-z0-9.]*|Qwen[- A-Za-z0-9.]*|DeepSeek[ A-Za-z0-9.]*|Grok[ A-Za-z0-9.]*|Kimi[ A-Za-z0-9.]*|MiniMax[ A-Za-z0-9.]*|GLM-?[0-9.]*|Llama[ A-Za-z0-9.]*|Mistral[ A-Za-z0-9.]*|Opus[ A-Za-z0-9.]*|Sora[ A-Za-z0-9.]*|Veo[ A-Za-z0-9.]*|Midjourney|Nano Banana[ A-Za-z0-9.]*|FLUX|MCP|Agent|OpenAI|Anthropic|Google|Meta)/gi;
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
const tok = (s) => new Set((String(s || "").toLowerCase().match(/[a-z][a-z0-9.+-]{2,}|[\u4e00-\u9fa5]{2,}/g) || []));

(async () => {
  const rep = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const cur = rep.curated || [];
  if (!cur.length) { console.error("无 curated，先跑 bili-curate"); process.exit(0); }
  const terms = new Set();
  for (const it of cur) for (const x of (String((it.title || "") + " " + (it.summary || "")).match(ENT) || [])) { const t = x.trim(); if (t.length >= 3) terms.add(t); }
  const termList = [...terms].slice(0, MAX_TERMS);
  console.log("curated", cur.length, "搜索词", termList.length);
  let tweets = [];
  if (termList.length) {
    const run = await api(`/acts/${ACTOR}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ searchTerms: termList, queryType: "Latest", maxItems: MAX_TWEETS }) });
    const rid = run && run.data && run.data.id;
    if (rid) {
      let ds = null;
      for (let i = 0; i < 60; i++) { const s = await api(`/actor-runs/${rid}`); if (s.data.status === "SUCCEEDED") { ds = s.data.defaultDatasetId; break; } if (/FAILED|ABORT|TIMED/.test(s.data.status)) break; await sleep(5000); }
      if (ds) tweets = (await api(`/datasets/${ds}/items?clean=true&limit=1000`)) || [];
    }
  }
  const pool = tweets.map((tw) => {
    const url = tw.url || tw.twitterUrl || ""; const m = url.match(/x\.com\/([^/]+)\/status/);
    const imgs = [].concat(Array.isArray(tw.media) ? tw.media.map((x) => x.url || x.media_url_https) : []).concat(Array.isArray(tw.photos) ? tw.photos.map((x) => x.url || x) : []).filter((u) => typeof u === "string" && /^https?:/.test(u));
    return { url, handle: m ? m[1] : "", text: tw.text || tw.full_text || "", images: imgs.slice(0, 2), tok: tok(tw.text || tw.full_text || "") };
  }).filter((t) => t.url && t.text);
  let matched = 0;
  for (const it of cur) {
    const itk = tok((it.title || "") + " " + (it.summary || "")); const ents = (String((it.title || "") + (it.summary || "")).match(ENT) || []).map(keyOf);
    let best = null, bs = 0;
    for (const p of pool) { let sh = 0; for (const x of itk) if (p.tok.has(x)) sh++; const entHit = ents.some((e) => e && keyOf(p.text).includes(e)); if (!entHit && sh < 3) continue; const sc = sh + (entHit ? 4 : 0); if (sc > bs) { bs = sc; best = p; } }
    if (best && bs >= 4) { it.tweet = { url: best.url, author: best.handle, text: best.text.slice(0, 200), images: best.images }; matched++; }
  }
  fs.writeFileSync(FILE, JSON.stringify(rep, null, 2));
  console.log(`快讯贴文匹配 ${matched}/${cur.length}；拉取 ${tweets.length} 条（约 $${(tweets.length * 0.00014).toFixed(4)}）`);
})().catch((e) => console.error("ERR", e.message));
