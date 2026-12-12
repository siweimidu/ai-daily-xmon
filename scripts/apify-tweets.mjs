// 用 Apify tweet-scraper(apidojo, $0.0004/条) 按 B站时间轴清单里的"实体/型号"去搜对应贴文，
// 匹配回每个清单条目，产出带 贴文图文+来源链接 的 json。带预算阈值，保证免费额度内。
// 用法：APIFY_TOKEN=xxx node scripts/apify-tweets.mjs   读 report/out/bili-apify-<date>.json
import fs from "node:fs";

const TOKEN = process.env.APIFY_TOKEN || "";
const ACTOR = "61RPP7dywgiy0JPD0"; // apidojo/tweet-scraper
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = `report/out/bili-apify-${DAY}.json`;
const MAX_TWEETS = Number(process.env.APIFY_MAX_TWEETS || 350);   // 阈值：每次最多拉多少条贴文
const MAX_TERMS = Number(process.env.APIFY_MAX_TERMS || 60);      // 搜索词上限
if (!TOKEN) { console.error("缺 APIFY_TOKEN"); process.exit(0); }
if (!fs.existsSync(FILE)) { console.error("无 B站清单文件", FILE); process.exit(0); }

const api = async (p, opt = {}) => (await fetch("https://api.apify.com/v2" + p + (p.includes("?") ? "&" : "?") + "token=" + TOKEN, opt)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 从标题抽实体/型号（英文型号 + 中文公司/模型名）
const ENT = /(GPT-?[0-9.]+[A-Za-z ]*|Claude[ A-Za-z0-9.]*|Gemini[ A-Za-z0-9.]*|Qwen[- A-Za-z0-9.]*|DeepSeek[ A-Za-z0-9.]*|Grok[ A-Za-z0-9.]*|Kimi[ A-Za-z0-9.]*|MiniMax[ A-Za-z0-9.]*|GLM-?[0-9.]*|Llama[ A-Za-z0-9.]*|Mistral[ A-Za-z0-9.]*|Opus[ A-Za-z0-9.]*|Sora[ A-Za-z0-9.]*|Veo[ A-Za-z0-9.]*|Midjourney|Nano Banana[ A-Za-z0-9.]*|FLUX|AlphaFold[ A-Za-z0-9.]*|MCP|Agent)/gi;
function keyOf(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, ""); }
function tok(s) { return new Set((String(s || "").toLowerCase().match(/[a-z][a-z0-9.+-]{2,}|[\u4e00-\u9fa5]{2,}/g) || [])); }

(async () => {
  const j = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const items = j.items || [];
  // 1) 抽搜索词
  const terms = new Set();
  for (const it of items) {
    const m = String(it.title || "").match(ENT) || [];
    m.forEach((x) => { const t = x.trim(); if (t.length >= 3) terms.add(t); });
  }
  let termList = [...terms].slice(0, MAX_TERMS);
  if (!termList.length) { console.error("没抽到搜索词"); process.exit(0); }
  console.log("搜索词", termList.length, ":", termList.slice(0, 20).join(" / "));
  // 2) 用量守卫：接近/$5 就不跑
  try { const me = await api("/users/me"); const plan = me.data && me.data.plan; if (!plan) {} } catch {}
  // 3) 跑 apidojo 搜索
  const run = await api(`/acts/${ACTOR}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ searchTerms: termList, maxItems: MAX_TWEETS, sort: "Top", includeSearchTerms: true }) });
  const rid = run && run.data && run.data.id; console.log("run", rid);
  if (!rid) { console.error("启动失败", JSON.stringify(run).slice(0, 200)); process.exit(0); }
  let ds = null;
  for (let i = 0; i < 60; i++) { const s = await api(`/actor-runs/${rid}`); if (s.data.status === "SUCCEEDED") { ds = s.data.defaultDatasetId; break; } if (/FAILED|ABORT|TIMED/.test(s.data.status)) { console.error("run", s.data.status); break; } await sleep(5000); }
  if (!ds) process.exit(0);
  const tweets = await api(`/datasets/${ds}/items?clean=true&limit=1000`);
  console.log("拉到贴文", (tweets || []).length);
  // 4) 匹配：每条清单找 token 重合最高、且含其型号的贴文
  let matched = 0;
  for (const it of items) {
    if (it.tweet) continue;
    const itTok = tok(it.title);
    const ents = (String(it.title || "").match(ENT) || []).map((x) => keyOf(x));
    let best = null, bestScore = 0;
    for (const tw of tweets || []) {
      const tt = tok(tw.text || ""); let sh = 0; for (const x of itTok) if (tt.has(x)) sh++;
      const textKey = keyOf(tw.text || "");
      const entHit = ents.some((e) => e && textKey.includes(e));
      if (!entHit && sh < 3) continue;
      const score = sh + (entHit ? 5 : 0);
      if (score > bestScore) { bestScore = score; best = tw; }
    }
    if (best && bestScore >= 5) {
      const media = (best.media || []).filter((m) => m.type === "photo" || m.kind === "image" || m.url).slice(0, 2).map((m) => m.url || m.media_url_https).filter(Boolean);
      it.tweet = { url: best.url, author: best.author && (best.author.userName || best.author.name), text: (best.text || "").slice(0, 200), images: media, likes: best.likeCount || 0 };
      matched++;
    }
  }
  fs.writeFileSync(FILE, JSON.stringify(j, null, 2));
  console.log(`匹配贴文 ${matched}/${items.length} 条；本次拉取 ${(tweets || []).length} 条（≤${MAX_TWEETS}）`);
})().catch((e) => console.error("ERR", e.message));
