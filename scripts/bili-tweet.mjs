// B站快讯贴文匹配 v5：①日报事件(可信)强相似匹配；②对剩余条目用 Apify 按【具体型号/实体】精准搜，
// 且要求命中推文必须含该具体实体(防张冠李戴)，优先带图。bigram 相似度阈值防错配。多账号轮换。
import fs from "node:fs";
const ACTOR = "CJdippxWmn9uRfooo";
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = `report/out/bili-apify-${DAY}.json`, REP = `report/out/${DAY}.json`, CACHE = "report/out/bili-tweet-cache.json";
const MAX_TWEETS = Number(process.env.APIFY_MAX_TWEETS || 400), MAX_TERMS = Number(process.env.APIFY_MAX_TERMS || 60);
const T_EVENT = Number(process.env.MATCH_EVENT_TH ?? 0.30);
const TOKENS = (() => { let l = []; if (process.env.APIFY_TOKENS) l = process.env.APIFY_TOKENS.split(/[\s,]+/); if (!l.length && process.env.APIFY_TOKEN) l = [process.env.APIFY_TOKEN]; return l.map((s) => s.trim()).filter(Boolean); })();
if (!fs.existsSync(FILE)) { console.error("缺 " + FILE); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const apiT = async (t, p, o = {}) => (await fetch("https://api.apify.com/v2" + p + (p.includes("?") ? "&" : "?") + "token=" + t, o)).json();
const ENT = /(GPT-?[0-9.]+|Claude|Gemini|Qwen|DeepSeek|Grok|Kimi|MiniMax|GLM-?[0-9.]*|Llama|Mistral|Opus|Sora|Veo|Midjourney|Nano Banana|FLUX|MCP|MAI-Code[-.0-9]*|ACE-Music[-A-Za-z0-9]*|SenseNova[-A-Za-z0-9]*|CANOS|Inkling[-A-Za-z0-9 ]*|RobotSkills|B300|PSIVal|KYC|Hermes|OpenAI|Anthropic|Google|Meta|NVIDIA|英伟达|微软|字节|阿里|腾讯|月之暗面|智谱|百度|小米|华为|宇树|商汤|闲鱼)/gi;
const GENERIC = new Set(["openai", "anthropic", "google", "meta", "nvidia", "微软", "英伟达", "字节", "阿里", "腾讯", "百度", "小米", "华为", "agent", "mcp", "hermes"]);
const normk = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
const entsOf = (s) => new Set((String(s || "").match(ENT) || []).map(normk));
const specOf = (s) => new Set([...entsOf(s)].filter((e) => !GENERIC.has(e) && e.length >= 3));
const bg = (s) => { const t = String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, ""); const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; };
const jac = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };
const R2 = "https://pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev";
const r2u = (s, m) => { const d = new Date(s.created_at * 1000); const y = d.getUTCFullYear(), mo = String(d.getUTCMonth() + 1).padStart(2, "0"), da = String(d.getUTCDate()).padStart(2, "0"); return `${R2}/media/${y}/${mo}/${da}/${s.id}/${m.kind}_${m.idx ?? 0}.${m.ext || "jpg"}`; };
async function runSearch(token, terms, maxItems) { try { const r = await apiT(token, `/acts/${ACTOR}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ searchTerms: terms, queryType: "Latest", maxItems }) }); const rid = r && r.data && r.data.id; if (!rid) return null; for (let i = 0; i < 60; i++) { const s = await apiT(token, `/actor-runs/${rid}`); const st = s && s.data && s.data.status; if (st === "SUCCEEDED") return (await apiT(token, `/datasets/${s.data.defaultDatasetId}/items?clean=true&limit=1000`)) || []; if (/FAILED|ABORT|TIMED/.test(st || "")) return null; await sleep(5000); } return null; } catch (e) { return null; } }
const OFFICIAL = /^(openai|openaidevs|openai_devs|openaidev|chatgpt|anthropicai|anthropic|claudeai|claude|google|googleai|googledeepmind|deepmind|meta|metaai|nvidia|nvidiaai|microsoft|msft|alibaba|alibabagroup|tencent|baidu|bytedance|bytedanceintl|xai|xai_corp|grok|mistralai|cohere|huggingface|deepseek|moonshot|zhipu|minimax|runwayml|eleutherai)$/i;
function bestSource(e, itemText) { const ib = bg(itemText || ""); const cand = (e && e.sources || []).map((s) => { const imgs = (s.media || []).filter((m) => m.kind === "image" || m.kind === "thumb").map((m) => r2u(s, m)); const off = OFFICIAL.test(String(s.handle || "").replace(/^@/, "")); const tj = jac(ib, bg((s.summary || "") + " " + (s.zh || "") + " " + (s.text || ""))); return { s, imgs, score: (off ? 2.5 : 0) + tj * 3 + (imgs.length ? 1 : 0) }; }).filter((x) => x.s.id && x.s.url); if (!cand.length) return null; cand.sort((a, b) => b.score - a.score); const { s, imgs } = cand[0]; return { url: s.url, author: s.handle || "", text: (s.summary || s.zh || "").slice(0, 400), images: imgs.slice(0, 3), video: "" }; }

(async () => {
  const rep = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const cur = rep.curated || [];
  if (!cur.length) { console.error("无 curated"); process.exit(0); }
  // 去掉标题里混入的 UP 主名字（rep.ups[].name）
  const upNames = (rep.ups || []).map((u) => String(u.name || "").trim()).filter((n) => n.length >= 2).sort((a, b) => b.length - a.length);
  for (const it of cur) {
    let t = String(it.title || "");
    for (const nm of upNames) if (nm && t.indexOf(nm) >= 0) t = t.split(nm).join("");
    t = t.replace(/^[\s·\-|:：,，、]+/, "").replace(/\s{2,}/g, " ").trim();
    if (t.length >= 2) it.title = t;
  }
  let events = []; try { events = (JSON.parse(fs.readFileSync(REP, "utf8")).events) || []; } catch {}
  const evs = events.map((e) => ({ e, bg: bg((e.title_zh || "") + " " + (e.summary || "") + " " + (e.digest || "")), spec: specOf((e.title_zh || "") + (e.summary || "")) }));
  let fromEvent = 0;
  for (const it of cur) {
    it.tweet = null;
    const ib = bg((it.title || "") + " " + (it.summary || "")); const ispec = specOf((it.title || "") + (it.summary || ""));
    let best = null, bj = 0;
    for (const x of evs) { let j = jac(ib, x.bg); if ([...ispec].some((k) => x.spec.has(k))) j += 0.05; if (j > bj) { bj = j; best = x; } }
    if (best) { const shareSpec = [...ispec].some((k) => best.spec.has(k)); if (bj >= T_EVENT || (bj >= 0.22 && shareSpec)) { const src = bestSource(best.e, (it.title || "") + " " + (it.summary || "")); if (src) { it.tweet = { ...src, via: "event", sim: Math.round(bj * 100) / 100 }; fromEvent++; } } }
  }
  console.log("日报事件匹配(≥" + T_EVENT + "):", fromEvent, "/", cur.length);
  let cache = {}; try { cache = JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch {}
  for (const it of cur) if (!it.tweet) { const c = cache[it.title]; if (c && ((c.images && c.images.length) || c.video)) it.tweet = c; }
  // 站点已采集近期推文池补充（含 pbs 图），只用高相似(≥0.30 或 ≥0.22且含具体实体)才挂，确保对齐
  let fromLive = 0;
  try {
    const live = await (await fetch("https://ai-xmon-b-0.aixmon-b352.workers.dev/api/live?limit=200&f=all")).json();
    const pool = (live.items || []).map((it) => ({ url: it.url, author: it.handle || "", text: (it.zh || it.text || ""), images: (it.images || []).slice(0, 3), bg: bg(it.zh || it.text || ""), norm: normk(it.zh || it.text || "") })).filter((p) => p.url && p.text);
    for (const it of cur) {
      if (it.tweet) continue;
      const ib = bg((it.title || "") + " " + (it.summary || "")); const ispec = [...specOf((it.title || "") + (it.summary || ""))];
      let best = null, bj = 0;
      for (const p of pool) { const j = jac(ib, p.bg); const shareSpec = ispec.some((k) => p.norm.includes(k)); if (!(j >= 0.30 || (j >= 0.22 && shareSpec))) continue; if (j > bj) { bj = j; best = p; } }
      if (best) { it.tweet = { url: best.url, author: best.author, text: best.text.slice(0, 400), images: best.images, video: "", via: "live", sim: Math.round(bj * 100) / 100 }; fromLive++; }
    }
  } catch (e) {}
  console.log("站点live池补充(≥0.30):", fromLive);
  // Apify：默认关闭(免费actor搜索质量差,易张冠李戴)；如需启用设 env APIFY_MATCH=1
  const need = cur.filter((x) => !x.tweet && specOf((x.title || "") + (x.summary || "")).size > 0);
  let fromApify = 0, pulled = 0;
  if (process.env.APIFY_MATCH === "1" && need.length && TOKENS.length) {
    const terms = new Set(); for (const it of need) for (const x of (String((it.title || "") + " " + (it.summary || "")).match(ENT) || [])) { const t = x.trim(); if (t.length >= 3 && !GENERIC.has(normk(t))) terms.add(t); }
    const termList = [...terms].slice(0, MAX_TERMS); let tweets = [];
    if (termList.length) for (const token of TOKENS) { console.log("  apify …" + token.slice(-4)); const got = await runSearch(token, termList, MAX_TWEETS); if (got !== null) { tweets = got; break; } }
    pulled = tweets.length; console.log("  apify 拉取", pulled, "词", termList.length);
    const pool = tweets.map((tw) => { const url = tw.url || tw.twitterUrl || ""; const m = url.match(/x\.com\/([^/]+)\/status/); const media = Array.isArray(tw.media) ? tw.media : []; const imgs = media.filter((x) => !/video/i.test(x.type || "") && !/\.mp4/.test(x.url || "")).map((x) => x.url || x.media_url_https).filter(Boolean); if (!imgs.length && Array.isArray(tw.photos)) for (const x of tw.photos) imgs.push(x.url || x); const vid = media.find((x) => /video/i.test(x.type || "") || /\.mp4/.test(x.url || "")); return { url, handle: m ? m[1] : "", text: tw.text || tw.full_text || "", images: imgs.slice(0, 3), video: vid ? (vid.url || "") : "", norm: normk(tw.text || tw.full_text || ""), bg: bg(tw.text || tw.full_text || "") }; }).filter((t) => t.url && t.text);
    for (const it of need) {
      const ib = bg((it.title || "") + " " + (it.summary || "")); const ispec = [...specOf((it.title || "") + (it.summary || ""))];
      let best = null, bs = -1;
      for (const p of pool) { if (!ispec.some((k) => p.norm.includes(k))) continue; const j = jac(ib, p.bg); const score = j + (p.images.length ? 0.1 : 0) + (p.video ? 0.05 : 0); if (score > bs) { bs = score; best = p; } }
      if (best) { it.tweet = { url: best.url, author: best.handle, text: best.text.slice(0, 400), images: best.images, video: best.video, via: "apify", sim: Math.round(bs * 100) / 100 }; fromApify++; }
    }
  }
  console.log("apify 补充(含实体校验):", fromApify);
  // 每条清单匹配其来源 B站 视频（封面/时长/链接）→ 无贴文的条目也能看到相关图 + 视频
  const vids = [];
  for (const u of rep.ups || []) for (const v of u.videos || []) vids.push({ bvid: v.bvid, url: v.url, pic: v.pic || "", dur: v.dur || "", bg: bg((v.title || "") + " " + ((v.timeline || []).map((t) => t.title).join(" "))) });
  let fromVideo = 0;
  for (const it of cur) {
    if (it.tweet && it.tweet.images && it.tweet.images.length) continue; // 已有贴文图就不再用视频封面
    const ib = bg((it.title || "") + " " + (it.summary || ""));
    let best = null, bj = 0;
    for (const v of vids) { const j = jac(ib, v.bg); if (j > bj) { bj = j; best = v; } }
    if (best && bj >= 0.05 && best.pic) { it.video = { bvid: best.bvid, cover: best.pic, dur: best.dur, url: best.url }; fromVideo++; }
  }
  console.log("来源视频封面补充(无贴文图者):", fromVideo);
  const keep = {}; for (const it of cur) if (it.tweet && ((it.tweet.images && it.tweet.images.length) || it.tweet.video)) keep[it.title] = it.tweet;
  fs.writeFileSync(FILE, JSON.stringify(rep, null, 2)); fs.writeFileSync(CACHE, JSON.stringify(keep, null, 2));
  const withImg = cur.filter((x) => x.tweet && ((x.tweet.images && x.tweet.images.length) || x.tweet.video)).length;
  console.log(`完成：带图贴文 ${withImg}/${cur.length}`);
})().catch((e) => console.error("ERR", e.message));
