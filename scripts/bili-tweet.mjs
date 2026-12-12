// B站快讯贴文匹配 v4：bigram 相似度 + 阈值 0.30（宁缺毋滥，杜绝"标题↔贴文不符"）。
// 优先匹配当天日报事件(可信来源配对)，强相似才用其来源推文；Apify(kaitoeasyapi,5号轮换)仅作严格补充。
import fs from "node:fs";
const ACTOR = "CJdippxWmn9uRfooo";
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = `report/out/bili-apify-${DAY}.json`;
const REP = `report/out/${DAY}.json`;
const CACHE = "report/out/bili-tweet-cache.json";
const MAX_TWEETS = Number(process.env.APIFY_MAX_TWEETS || 400);
const MAX_TERMS = Number(process.env.APIFY_MAX_TERMS || 60);
const T_EVENT = Number(process.env.MATCH_EVENT_TH ?? 0.30);
const T_APIFY = Number(process.env.MATCH_APIFY_TH ?? 0.40);
const TOKENS = (() => { let l = []; if (process.env.APIFY_TOKENS) l = process.env.APIFY_TOKENS.split(/[\s,]+/); if (!l.length && process.env.APIFY_TOKEN) l = [process.env.APIFY_TOKEN]; return l.map((s) => s.trim()).filter(Boolean); })();
if (!fs.existsSync(FILE)) { console.error("缺 " + FILE); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const apiT = async (t, p, o = {}) => (await fetch("https://api.apify.com/v2" + p + (p.includes("?") ? "&" : "?") + "token=" + t, o)).json();
const ENT = /(GPT-?[0-9.]+|Claude|Gemini|Qwen|DeepSeek|Grok|Kimi|MiniMax|GLM-?[0-9.]*|Llama|Mistral|Opus|Sora|Veo|Midjourney|Nano Banana|FLUX|MCP|MAI-Code[-.0-9]*|ACE-Music[-A-Za-z0-9]*|SenseNova[-A-Za-z0-9]*|CANOS|Inkling[-A-Za-z0-9 ]*|RobotSkills|B300|PSIVal|KYC|OpenAI|Anthropic|Google|Meta|NVIDIA|英伟达|微软|字节|阿里|腾讯|月之暗面|智谱|百度|小米|华为|宇树|商汤|闲鱼)/gi;
const GENERIC = new Set(["openai", "anthropic", "google", "meta", "nvidia", "微软", "英伟达", "字节", "阿里", "腾讯", "百度", "小米", "华为", "agent", "mcp"]);
const normk = (x) => x.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
const entsOf = (s) => new Set((String(s || "").match(ENT) || []).map(normk));
const specOf = (s) => new Set([...entsOf(s)].filter((e) => !GENERIC.has(e)));
const bg = (s) => { const t = String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, ""); const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; };
const jac = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };
const R2 = "https://pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev";
const r2u = (s, m) => { const d = new Date(s.created_at * 1000); const y = d.getUTCFullYear(), mo = String(d.getUTCMonth() + 1).padStart(2, "0"), da = String(d.getUTCDate()).padStart(2, "0"); return `${R2}/media/${y}/${mo}/${da}/${s.id}/${m.kind}_${m.idx ?? 0}.${m.ext || "jpg"}`; };

async function runSearch(token, terms, maxItems) {
  try { const r = await apiT(token, `/acts/${ACTOR}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ searchTerms: terms, queryType: "Latest", maxItems }) }); const rid = r && r.data && r.data.id; if (!rid) return null; for (let i = 0; i < 60; i++) { const s = await apiT(token, `/actor-runs/${rid}`); const st = s && s.data && s.data.status; if (st === "SUCCEEDED") return (await apiT(token, `/datasets/${s.data.defaultDatasetId}/items?clean=true&limit=1000`)) || []; if (/FAILED|ABORT|TIMED/.test(st || "")) return null; await sleep(5000); } return null; } catch (e) { return null; }
}
function bestSource(e) { const cand = (e && e.sources || []).map((s) => ({ s, imgs: (s.media || []).filter((m) => m.kind === "image" || m.kind === "thumb").map((m) => r2u(s, m)) })).filter((x) => x.s.id && x.s.url); if (!cand.length) return null; cand.sort((a, b) => b.imgs.length - a.imgs.length); const { s, imgs } = cand[0]; return { url: s.url, author: s.handle || "", text: (s.summary || s.zh || "").slice(0, 400), images: imgs.slice(0, 3), video: "" }; }

(async () => {
  const rep = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const cur = rep.curated || [];
  if (!cur.length) { console.error("无 curated"); process.exit(0); }
  let events = [];
  try { events = (JSON.parse(fs.readFileSync(REP, "utf8")).events) || []; } catch {}
  const evs = events.map((e) => ({ e, bg: bg((e.title_zh || "") + " " + (e.summary || "") + " " + (e.digest || "")), spec: specOf((e.title_zh || "") + (e.summary || "")) }));
  // 1) 日报事件匹配（bigram 相似度 ≥ 阈值；或 相似度≥0.22 且共享具体实体）
  let fromEvent = 0;
  for (const it of cur) {
    it.tweet = null;
    const ib = bg((it.title || "") + " " + (it.summary || "")); const ispec = specOf((it.title || "") + (it.summary || ""));
    let best = null, bj = 0;
    for (const x of evs) { let j = jac(ib, x.bg); const shareSpec = [...ispec].some((k) => x.spec.has(k)); if (shareSpec) j += 0.05; if (j > bj) { bj = j; best = x; } }
    if (best) {
      const shareSpec = [...ispec].some((k) => best.spec.has(k));
      const accept = bj >= T_EVENT || (bj >= 0.22 && shareSpec);
      if (accept) { const src = bestSource(best.e); if (src) { it.tweet = { ...src, via: "event", sim: Math.round(bj * 100) / 100 }; fromEvent++; } }
    }
  }
  console.log("日报事件匹配(≥" + T_EVENT + "):", fromEvent, "/", cur.length);
  // 2) 缓存(有图/视频)
  let cache = {}; try { cache = JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch {}
  for (const it of cur) if (!it.tweet) { const c = cache[it.title]; if (c && ((c.images && c.images.length) || c.video)) it.tweet = c; }
  // 3) Apify 严格补充（bigram 相似度≥阈值 且 共享具体实体）
  const need = cur.filter((x) => !x.tweet);
  let fromApify = 0, pulled = 0;
  if (need.length && TOKENS.length) {
    const terms = new Set(); for (const it of need) for (const x of (String((it.title || "") + " " + (it.summary || "")).match(ENT) || [])) { const t = x.trim(); if (t.length >= 3) terms.add(t); }
    const termList = [...terms].slice(0, MAX_TERMS); let tweets = [];
    if (termList.length) for (const token of TOKENS) { console.log("  apify …" + token.slice(-4)); const got = await runSearch(token, termList, MAX_TWEETS); if (got !== null) { tweets = got; break; } }
    pulled = tweets.length;
    const pool = tweets.map((tw) => { const url = tw.url || tw.twitterUrl || ""; const m = url.match(/x\.com\/([^/]+)\/status/); const media = Array.isArray(tw.media) ? tw.media : []; const imgs = media.filter((x) => !/video/i.test(x.type || "") && !/\.mp4/.test(x.url || "")).map((x) => x.url || x.media_url_https).filter(Boolean); if (!imgs.length && Array.isArray(tw.photos)) for (const x of tw.photos) imgs.push(x.url || x); const vid = media.find((x) => /video/i.test(x.type || "") || /\.mp4/.test(x.url || "")); return { url, handle: m ? m[1] : "", text: tw.text || tw.full_text || "", images: imgs.slice(0, 3), video: vid ? (vid.url || "") : "", bg: bg(tw.text || tw.full_text || "") }; }).filter((t) => t.url && t.text);
    for (const it of need) {
      const ib = bg((it.title || "") + " " + (it.summary || "")); const ispec = specOf((it.title || "") + " " + (it.summary || ""));
      let best = null, bj = 0;
      for (const p of pool) { const j = jac(ib, p.bg); const shareSpec = [...ispec].some((k) => normk(p.text).includes(k)); if (!shareSpec) continue; if (j > bj) { bj = j; best = p; } }
      if (best && bj >= T_APIFY) { it.tweet = { url: best.url, author: best.handle, text: best.text.slice(0, 400), images: best.images, video: best.video, via: "apify", sim: Math.round(bj * 100) / 100 }; fromApify++; }
    }
  }
  console.log("apify 补充(严格≥" + T_APIFY + "):", fromApify, "；拉取", pulled);
  const keep = {}; for (const it of cur) if (it.tweet && ((it.tweet.images && it.tweet.images.length) || it.tweet.video)) keep[it.title] = it.tweet;
  fs.writeFileSync(FILE, JSON.stringify(rep, null, 2)); fs.writeFileSync(CACHE, JSON.stringify(keep, null, 2));
  const withImg = cur.filter((x) => x.tweet && ((x.tweet.images && x.tweet.images.length) || x.tweet.video)).length;
  console.log(`完成：带图贴文 ${withImg}/${cur.length}`);
})().catch((e) => console.error("ERR", e.message));
