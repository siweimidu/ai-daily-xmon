// B站快讯贴文匹配 v6：①日报事件(可信)强相似；②按标题覆盖表(config/bili-tweet-overrides.json)直配人工核定的最佳贴文；
// ③站点 live 池补充；④Apify Top 逐条搜索（拿官方/高热贴 + extendedEntities 图），未覆盖条目用 LLM 跨语言选贴。多账号轮换。
import fs from "node:fs";
const ACTOR = "CJdippxWmn9uRfooo";
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = process.env.BT_FILE || `report/out/bili-apify-${DAY}.json`, REP = process.env.BT_REP || `report/out/${DAY}.json`, CACHE = process.env.BT_CACHE || "report/out/bili-tweet-cache.json", OVFILE = "config/bili-tweet-overrides.json";
const ITEM_MAX = Number(process.env.APIFY_ITEM_MAX || 20);
const T_EVENT = Number(process.env.MATCH_EVENT_TH ?? 0.30);
const TEST_NOS = (process.env.BT_LIMIT_NOS || "").split(/[,\s]+/).filter(Boolean).map(Number);
const TOKENS = (() => { let l = []; if (process.env.APIFY_TOKENS) l = process.env.APIFY_TOKENS.split(/[\s,]+/); if (!l.length && process.env.APIFY_TOKEN) l = [process.env.APIFY_TOKEN]; return l.map((s) => s.trim()).filter(Boolean); })();
if (!fs.existsSync(FILE)) { console.error("缺 " + FILE); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const apiT = async (t, p, o = {}) => (await fetch("https://api.apify.com/v2" + p + (p.includes("?") ? "&" : "?") + "token=" + t, o)).json();
const ENT = /(GPT-?[0-9.]+|Claude|Gemini|Qwen|DeepSeek|Grok|Kimi|MiniMax|GLM-?[0-9.]*|Llama|Mistral|Opus|Sora|Veo|Midjourney|Nano Banana|FLUX|MCP|MAI-Code[-.0-9]*|ACE-Music[-A-Za-z0-9]*|SenseNova[-A-Za-z0-9]*|CANOS|Inkling[-A-Za-z0-9 ]*|RobotSkills|B300|PSIVal|KYC|Hermes|OpenAI|Anthropic|Google|Meta|NVIDIA|英伟达|微软|字节|阿里|腾讯|月之暗面|智谱|百度|小米|华为|宇树|商汤|闲鱼|Seedance|Kairos|SURROUND|MoGe|clef|WeMM|TRACE|Antigravity|SamTok|PyRUA)/gi;
const GENERIC = new Set(["openai", "anthropic", "google", "meta", "nvidia", "微软", "英伟达", "字节", "阿里", "腾讯", "百度", "小米", "华为", "agent", "mcp", "hermes"]);
const normk = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
const entsOf = (s) => new Set((String(s || "").match(ENT) || []).map(normk));
const specOf = (s) => new Set([...entsOf(s)].filter((e) => !GENERIC.has(e) && e.length >= 3));
const bg = (s) => { const t = String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, ""); const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; };
const jac = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };
const R2 = "https://pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev";
const r2u = (s, m) => { const d = new Date(s.created_at * 1000); const y = d.getUTCFullYear(), mo = String(d.getUTCMonth() + 1).padStart(2, "0"), da = String(d.getUTCDate()).padStart(2, "0"); return `${R2}/media/${y}/${mo}/${da}/${s.id}/${m.kind}_${m.idx ?? 0}.${m.ext || "jpg"}`; };
const OFFICIAL = /^(openai|openaidevs|openai_devs|openaidev|chatgpt|anthropicai|anthropic|claudeai|claude|claudedevs|claudecode|googledeepmind|deepmind|googleai|googlelabs|google|googleresearch|gemini|geminiapp|aiatmeta|meta|metaai|nvidia|nvidiaai|microsoft|microsoftai|msftresearch|alibabagroup|alibaba_qwen|qwen|tencenthunyuan|baidu_inc|bytedance|bytedanceseed_|xai|grok|bot|mistralai|huggingface|deepseek_ai|deepseek|moonshot|kimi_moonshot|zhipu|zai_org|minimax_ai|runwayml|nousresearch|opencode|unitree_robotics|unitree|ace_robotics|arena|sensetime|sensetime_ai|weixin_wechat|cloudflare|cloudflareai|kling_ai|klingai|fal)$/i;
const isOfficial = (h) => OFFICIAL.test(String(h || "").replace(/^@/, "").toLowerCase());
function bestSource(e, itemText) { const ib = bg(itemText || ""); const cand = (e && e.sources || []).map((s) => { const imgs = (s.media || []).filter((m) => m.kind === "image" || m.kind === "thumb").map((m) => r2u(s, m)); const off = isOfficial(s.handle); const tj = jac(ib, bg((s.summary || "") + " " + (s.zh || "") + " " + (s.text || ""))); return { s, imgs, score: (off ? 2.5 : 0) + tj * 3 + (imgs.length ? 1 : 0) }; }).filter((x) => x.s.id && x.s.url); if (!cand.length) return null; cand.sort((a, b) => b.score - a.score); const { s, imgs } = cand[0]; return { url: s.url, author: (s.handle || "").replace(/^@/, ""), text: (s.summary || s.zh || "").slice(0, 400), images: imgs.slice(0, 3), video: "" }; }

// —— 图片：Apify 的图在 extendedEntities.media（原脚本误读 tw.media）——
function mediaOf(tw) {
  const imgs = []; let video = "";
  const arr = (tw && tw.extendedEntities && tw.extendedEntities.media) || (Array.isArray(tw.media) ? tw.media : []) || [];
  for (const m of arr) {
    const u = m.media_url_https || m.media_url || m.url;
    const typ = String(m.type || "");
    if (/video|animated/i.test(typ)) {
      const vs = (m.video_info && m.video_info.variants || []).filter((v) => /mp4/.test(v.content_type || v.type || "")).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      if (vs[0] && vs[0].url) video = vs[0].url;
      if (u) imgs.push(u);
    } else if (u) imgs.push(u);
  }
  return { images: [...new Set(imgs)], video };
}
// 按推文 id 抓原始推文【全部】配图：有图全附；无图返回空；视频/动图用其封面图（不塞 mp4）
async function syndMedia(id) {
  if (!id) return null;
  try {
    const r = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=a`);
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || j.__typename !== "Tweet") return null;
    const imgs = [];
    if (Array.isArray(j.photos)) for (const p of j.photos) if (p && p.url) imgs.push(p.url);
    if (Array.isArray(j.mediaDetails)) for (const m of j.mediaDetails) { const u = m && m.media_url_https; if (u && !imgs.includes(u)) imgs.push(u); }
    const text = (j.note_tweet && j.note_tweet.text) || j.text || "";
    const likes = j.favorite_count || 0;
    return { images: [...new Set(imgs)], text, name: (j.user && j.user.name) || "", likes, views: j.views || j.view_count || 0 };
  } catch (e) { return null; }
}
async function trChunk(ch) {
  const q = encodeURIComponent(ch);
  const tries = [
    async () => { const r = await fetch("https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=" + q); const j = await r.json(); return (j[0] || []).map((x) => x[0]).join(""); },
    async () => { const r = await fetch("https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=zh-CN&q=" + q); const j = await r.json(); const a = Array.isArray(j) ? j : (j && j[0]); return Array.isArray(a) ? a.map((x) => Array.isArray(x) ? x[0] : x).join("") : (a || ""); },
    async () => { const r = await fetch("https://lingva.ml/api/v1/auto/zh/" + q); const j = await r.json(); return j && j.translation; },
    async () => { const r = await fetch("https://lingva.thedaviddelta.com/api/v1/auto/zh/" + q); const j = await r.json(); return j && j.translation; },
    async () => { const r = await fetch("https://api.mymemory.translated.net/get?q=" + encodeURIComponent(ch.slice(0, 480)) + "&langpair=auto|zh-CN"); const j = await r.json(); return j && j.responseData && j.responseData.translatedText; },
  ];
  for (const fn of tries) { try { const v = await fn(); if (v && String(v).trim()) return String(v).trim(); } catch { } }
  return "";
}
async function translateZh(text) {
  const t = String(text || "").trim(); if (!t) return t;
  const chunks = []; for (let i = 0; i < t.length; i += 1800) chunks.push(t.slice(i, i + 1800));
  const out = [];
  for (const ch of chunks) { const zh = await trChunk(ch); out.push(zh || ch); }
  return out.join("");
}
function twUrl(tw) { return tw.url || tw.twitterUrl || (tw.author && tw.author.userName && tw.id ? `https://x.com/${tw.author.userName}/status/${tw.id}` : ""); }
function twHandle(tw) { if (tw.author && tw.author.userName) return String(tw.author.userName).toLowerCase(); const u = twUrl(tw); const m = u.match(/x\.com\/([^/]+)\//); return m ? m[1].toLowerCase() : ""; }

// —— 单条 Top 搜索（带媒体）——
async function apifyTop(token, query) {
  try {
    const r = await apiT(token, `/acts/${ACTOR}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ searchTerms: [query], queryType: "Top", maxItems: ITEM_MAX }) });
    const rid = r && r.data && r.data.id; if (!rid) return [];
    for (let i = 0; i < 40; i++) {
      const s = await apiT(token, `/actor-runs/${rid}`); const st = s && s.data && s.data.status;
      if (st === "SUCCEEDED") return (await apiT(token, `/datasets/${s.data.defaultDatasetId}/items?clean=true&limit=100`)) || [];
      if (/FAILED|ABORT|TIMED/.test(st || "")) return [];
      await sleep(4000);
    }
    return [];
  } catch (e) { return []; }
}
function queryFor(it) {
  const s = (it.title || "") + " " + (it.summary || "");
  const runs = (s.match(/[A-Za-z][A-Za-z0-9.+\-/]*(?:\s+[A-Za-z0-9][A-Za-z0-9.+\-/]*)*/g) || []).map((x) => x.trim()).filter((x) => x.length >= 2);
  const spec = [...new Set(runs.filter((r) => !GENERIC.has(r.toLowerCase())))];
  if (spec.length) return spec.slice(0, 4).join(" ").slice(0, 60);
  return String(it.title || "").replace(/[（）()【】\[\]“”"·:：,，、!！?？]/g, " ").replace(/\s+/g, " ").trim().slice(0, 30);
}

// —— LLM 池（复用 bili-curate 同款：LLM_POOL_JSON 或 LLM_API_KEY/BASE/MODEL）——
function pickPool() { const env = process.env; if (env.LLM_POOL_JSON) { try { const a = JSON.parse(env.LLM_POOL_JSON); if (Array.isArray(a) && a.length) return a; } catch {} } if (env.LLM_API_KEY && env.LLM_BASE_URL && env.LLM_MODEL) return [{ name: "llm", base: env.LLM_BASE_URL, key: env.LLM_API_KEY, model: env.LLM_MODEL }]; return []; }
async function chatRaw(messages, { maxTokens = 800 } = {}) { const pool = pickPool(); if (!pool.length) throw new Error("no LLM"); let last; for (const p of pool) { try { const base = String(p.base || "").replace(/\/$/, ""); const url = base.endsWith("/chat/completions") ? base : base + "/chat/completions"; const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer " + p.key }, body: JSON.stringify({ model: p.model, messages, temperature: 0.1, max_tokens: maxTokens }) }); const j = await res.json(); if (j && j.error) { last = new Error("api:" + (j.error.message || JSON.stringify(j.error)).slice(0, 120)); continue; } const msg = j && j.choices && j.choices[0] && j.choices[0].message; const c = msg && (msg.content || msg.reasoning_content); if (c) return c; last = new Error("no content"); } catch (e) { last = e; } } throw last || new Error("LLM fail"); }
let __llm = 0; const __lq = []; const __acquire = async () => { if (__llm < 3) { __llm++; return; } await new Promise((r) => __lq.push(r)); __llm++; }; const __release = () => { __llm--; const n = __lq.shift(); if (n) n(); };
async function chat(messages, opts) { await __acquire(); try { return await chatRaw(messages, opts); } finally { __release(); } }
function parseObj(s) { let t = String(s || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim(); try { return JSON.parse(t); } catch {} const a = t.indexOf("{"), b = t.lastIndexOf("}"); if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} } return null; }
async function llmPick(it, cands) {
  const lines = cands.map((c, i) => `#${i} @${c.handle}${isOfficial(c.handle) ? "(官方)" : ""} 粉丝${c.followers || 0} 浏览${c.views || 0} 赞${c.likes || 0} ${String(c.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
  const sys = `判断候选里是否有【确实报道同一条新闻】的推文：公司、产品、事件都要一致才算；只是同公司/同领域但不同事件的一律不算（pick=-1）。优先官方账号(标注"官方")，其次互动量高的。只输出 JSON：{"pick": 序号或-1, "zh": "不超过40字的中文事实摘要"}`;
  const usr = `资讯标题：${it.title}\n摘要：${it.summary || ""}\n\n候选推文：\n${lines.join("\n")}\n\n选择最匹配的一条。`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const content = await chat([{ role: "system", content: sys }, { role: "user", content: usr }], { maxTokens: 700 });
      const o = parseObj(content); if (!o) { if (process.env.BT_DEBUG) console.log("  LLM parse fail(a" + attempt + "):", String(content).slice(0, 80)); await sleep(400); continue; }
      const pk = Number(o.pick); if (!Number.isInteger(pk) || pk < 0 || pk >= cands.length) return { pick: -1, zh: "" };
      return { pick: pk, zh: String(o.zh || "").slice(0, 60) };
    } catch (e) { if (process.env.BT_DEBUG) console.log("  LLM ERR(a" + attempt + "):", e.message); await sleep(500); }
  }
  return null;
}
async function llmQuery(it) {
  const sys = "把这条中文 AI 资讯转成一句用于在 X(Twitter) 搜索的英文关键词：保留产品/型号/公司/人名等专名（如 GPT-6.3、Kimi K3.1、Unsloth、MAI Code 2.1、MIM），去掉“发布/推出/上线/更新/登顶”等泛词。只输出关键词本身，不要引号、不要解释。";
  const usr = `${it.title || ""}\n${it.summary || ""}`;
  for (let a = 0; a < 3; a++) { try { const c = await chat([{ role: "system", content: sys }, { role: "user", content: usr }], { maxTokens: 60 }); const q = String(c || "").replace(/["'`\n\r]/g, " ").replace(/\s+/g, " ").trim(); if (q && q.length >= 2) return q.slice(0, 80); } catch (e) { await sleep(400); } }
  return queryFor(it);
}

// —— Crawl4AI Cloud 爬虫（x-search：无 X session 时仅支持 from:账号 取该号最新推文，带 media）——
const C4_KEYS = (() => { const s = process.env.CRAWL4AI_KEYS || process.env.CRAWL4AI_KEY || ""; return String(s).split(/[\s,]+/).map((x) => x.trim()).filter(Boolean); })();
let __c4 = 0;
const C4_MAP = [
  [/openai|gpt|codex|chatgpt|sora|helio|astra|gpt-live/i, ["OpenAI", "OpenAIDevs"]],
  [/anthropic|claude/i, ["AnthropicAI", "ClaudeAI", "ClaudeDevs", "ClaudeCode"]],
  [/google|gemini|deepmind|veo|antigravity/i, ["GoogleDeepMind", "GoogleAI", "GeminiApp", "Google"]],
  [/meta|llama|psi|surround/i, ["AIatMeta", "Meta"]],
  [/microsoft|mai[ -]?code|copilot|moge|azure/i, ["MicrosoftAI", "MSFTResearch", "Microsoft"]],
  [/nvidia|rubin|b300/i, ["nvidia", "NVIDIAAI"]],
  [/deepseek/i, ["deepseek_ai"]],
  [/alibaba|qwen|阿里/i, ["alibaba_qwen", "qwendevs", "AlibabaGroup"]],
  [/tencent|hunyuan|腾讯/i, ["tencenthunyuan", "TencentCloud"]],
  [/bytedance|seedance|sam ?tok|字节|seedream/i, ["ByteDance", "bytedanceseed_"]],
  [/minimax|mim/i, ["MiniMax_AI", "MiniMaxAI"]],
  [/kimi|moonshot|月之暗面/i, ["Kimi_Moonshot", "Moonshot_AI"]],
  [/mistral/i, ["MistralAI"]],
  [/grok|xai/i, ["grok", "xai"]],
  [/unitree|宇树/i, ["UnitreeRobotics"]],
  [/sensetime|商汤|sensenova/i, ["SenseTime_AI"]],
  [/wechat|微信|wemm/i, ["Weixin_WeChat"]],
  [/cloudflare|clef/i, ["Cloudflare"]],
  [/kling|可灵/i, ["Kling_ai"]],
  [/nous ?research|hermes/i, ["NousResearch"]],
  [/opencode/i, ["opencode"]],
  [/ace ?robotics|kairos/i, ["ace_robotics"]],
  [/unsloth/i, ["UnslothAI"]],
  [/hugging ?face|huggingpapers/i, ["HuggingPapers", "huggingface"]],
  [/mozilla|firefox/i, ["mozilla"]],
  [/semianalysis|rubin|nvl72/i, ["SemiAnalysis_"]],
  [/suno/i, ["suno_ai"]],
  [/perplexity/i, ["perplexity_ai"]],
  [/runway/i, ["runwayml"]],
  [/earendil|radius|pi\b/i, ["pidotdev"]],
];
function c4Handles(it) { const s = String(it.title || ""); const hs = new Set(); for (const [re, arr] of C4_MAP) if (re.test(s)) arr.forEach((h) => hs.add(h)); return [...hs].slice(0, 2); }
async function c4Search(handle) {
  if (!C4_KEYS.length) return [];
  const key = C4_KEYS[__c4++ % C4_KEYS.length];
  try {
    const r = await fetch("https://api.crawl4ai.com/tools/x-search", { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: JSON.stringify({ query: "from:" + handle, mode: "latest", limit: 15 }) });
    const j = await r.json();
    const rows = j.rows || (j.data && j.data.rows) || [];
    return rows.filter((x) => !x.is_retweet && !x.is_reply).map((x) => ({ url: x.url, id: String(x.id || ""), handle: String(x.author || handle).toLowerCase(), text: x.text || "", images: (x.media || []).slice(), video: "", views: x.views || 0, likes: x.likes || 0, rt: x.reposts || 0, reply: x.replies || 0, created: x.created || "" }));
  } catch (e) { return []; }
}
function chooseCand(it, cands) {
  if (!cands || !cands.length) return null;
  const s = (it.title || "") + " " + (it.summary || ""); const ispec = [...specOf(s)]; const ib = bg(s);
  const now = Date.now();
  const scored = cands.map((c) => { const nt = normk(c.text); const so = ispec.filter((k) => nt.includes(k)).length; const j = jac(ib, bg(c.text)); const age = c.created ? (now - Date.parse(c.created)) / 864e5 : 99; const rec = age < 1.5 ? 2 : age < 3 ? 1.2 : age < 6 ? 0.3 : -2.5; const sc = (isOfficial(c.handle) ? 2 : 0) + so * 2.5 + j * 4 + rec + Math.log10(1 + (c.views || 0)) * 0.3 + (c.images && c.images.length ? 0.3 : 0); return { c, sc, so, j, age }; }).filter((x) => (x.so > 0 || x.j >= 0.08) && x.age <= 7).sort((a, b) => b.sc - a.sc);
  return scored.length ? scored[0].c : null;
}

// —— Bright Data MCP（X-Posts 数据集 scraper：按推文URL批量取 完整正文/全部图片/互动）——
const BD_TOKEN = process.env.BRIGHTDATA_TOKEN || (process.env.BRIGHTDATA_TOKENS || "").split(/[\s,]+/).filter(Boolean)[0] || "";
const BD_DS = process.env.BRIGHTDATA_DATASET || "gd_lwxkxvnf1cynvib9co";
function bdParse(txt) { const m = String(txt || "").match(/=====UNTRUSTED_[a-f0-9]+_BEGIN=====([\s\S]*?)=====UNTRUSTED_[a-f0-9]+_END=====/); const body = m ? m[1] : String(txt || ""); const a = body.indexOf("{"), b = body.lastIndexOf("}"); if (a < 0 || b <= a) return null; try { return JSON.parse(body.slice(a, b + 1)); } catch { return null; } }
async function bdPosts(urls) {
  const map = new Map();
  if (!BD_TOKEN || !urls.length) return map;
  let SID = ""; const base = "https://mcp.brightdata.com/mcp?token=" + BD_TOKEN;
  async function rpc(id, method, params) { const r = await fetch(base, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(SID ? { "mcp-session-id": SID } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params: params || {} }) }); const sid = r.headers.get("mcp-session-id"); if (sid) SID = sid; const t = await r.text(); let p = t; if (t.includes("data:")) { const ls = t.split(/\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()); p = ls[ls.length - 1] || t; } try { return JSON.parse(p); } catch { return null; } }
  async function call(name, args) { const j = await rpc(10, "tools/call", { name, arguments: args }); const c = j && j.result && j.result.content; return Array.isArray(c) ? c.map((x) => x.text || "").join("\n") : ""; }
  try {
    await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "dsh", version: "1" } });
    await rpc(2, "notifications/initialized", {}).catch(() => {});
    const uniq = [...new Set(urls.filter(Boolean))];
    for (let i = 0; i < uniq.length; i += 12) {
      const chunk = uniq.slice(i, i + 12);
      const out = await call("run_scraper", { dataset_id: BD_DS, method: "collect_by_url", input: chunk.map((u) => ({ url: u })) });
      const j = bdParse(out);
      if (j && j.status === "ready" && Array.isArray(j.data)) for (const d of j.data) { if (!d) continue; const k = d.url || ("https://x.com/" + (d.user_posted || "") + "/status/" + d.id); if (k) map.set(k, d); if (d.id) map.set(String(d.id), d); }
    }
  } catch (e) { if (process.env.BT_DEBUG) console.log("BD ERR", e.message); }
  return map;
}

(async () => {
  const rep = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const cur = rep.curated || [];
  if (!cur.length) { console.error("无 curated"); process.exit(0); }
  const upNames = (rep.ups || []).map((u) => String(u.name || "").trim()).filter((n) => n.length >= 2).sort((a, b) => b.length - a.length);
  for (const it of cur) { let t = String(it.title || ""); for (const nm of upNames) if (nm && t.indexOf(nm) >= 0) t = t.split(nm).join(""); t = t.replace(/^[\s·\-|:：,，、]+/, "").replace(/\s{2,}/g, " ").trim(); if (t.length >= 2) it.title = t; }

  // 1) 日报事件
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

  // 2) 覆盖表（人工核定的最佳官方/热帖，按标题）
  const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
  let OV = []; try { OV = JSON.parse(fs.readFileSync(OVFILE, "utf8")); } catch {}
  const ovMap = new Map(); for (const o of OV) if (o.title && o.url) ovMap.set(norm(o.title), o);
  const ovQs = new Map(); for (const o of OV) if (o.title && Array.isArray(o.qs) && o.qs.length) ovQs.set(norm(o.title), o.qs);
  let fromOv = 0;
  for (const it of cur) {
    if (process.env.BT_NOOV) break;
    let o = ovMap.get(norm(it.title));
    if (!o) { let bj = 0; for (const [k, v] of ovMap) { const j = jac(bg(it.title), bg(v.title)); if (j > bj && j >= 0.85) { bj = j; o = v; } } }
    if (o) { const h = (o.url.match(/x\.com\/([^/]+)\//) || [])[1] || ""; it.tweet = { url: o.url, author: h.toLowerCase(), text: o.zh || "", images: (o.images || []).slice(0, 3), video: o.video || "", via: "override", sim: o.sim ?? 0.8 }; fromOv++; }
  }
  console.log("覆盖表直配:", fromOv);

  // 3) 缓存 + live 池
  let cache = {}; try { cache = JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch {}
  const cidOf = (u) => (String(u || "").match(/status\/(\d+)/) || [])[1];
  for (const it of cur) {
    if (it.tweet && it.tweet.images && it.tweet.images.length) continue;
    const c = cache[norm(it.title)] || cache[it.title];
    if (!c) continue;
    if (it.tweet && it.tweet.url) {
      // 只有缓存里是同一条推文，才补图（防张冠李戴）
      if (cidOf(c.url) && cidOf(c.url) === cidOf(it.tweet.url) && ((c.images && c.images.length) || c.video)) { it.tweet.images = (c.images || []).slice(0, 3); if (c.video && !it.tweet.video) it.tweet.video = c.video; }
    } else if ((c.images && c.images.length) || c.video) { it.tweet = { ...c }; }
  }
  let liveById = new Map();
  try {
    const live = await (await fetch("https://ai-xmon-b-0.aixmon-b352.workers.dev/api/live?limit=300&f=all")).json();
    const pool = (live.items || []).map((x) => ({ url: x.url, id: (String(x.url || "").match(/status\/(\d+)/) || [])[1], author: (x.handle || "").replace(/^@/, ""), text: x.zh || x.text || "", images: (x.images || []).slice(0, 3), bg: bg(x.zh || x.text || ""), norm: normk(x.zh || x.text || "") })).filter((p) => p.url && p.text);
    for (const p of pool) if (p.id) liveById.set(p.id, p);
    let fromLive = 0;
    for (const it of cur) {
      if (it.tweet) continue;
      const ib = bg((it.title || "") + " " + (it.summary || "")); const ispec = [...specOf((it.title || "") + " " + (it.summary || ""))];
      let best = null, bj = 0;
      for (const p of pool) { const j = jac(ib, p.bg); const shareSpec = ispec.some((k) => p.norm.includes(k)); if (!(j >= 0.30 || (j >= 0.22 && shareSpec))) continue; if (j > bj) { bj = j; best = p; } }
      if (best) { it.tweet = { url: best.url, author: best.author, text: best.text.slice(0, 400), images: best.images, video: "", via: "live", sim: Math.round(bj * 100) / 100 }; fromLive++; }
    }
    console.log("站点live池补充(≥0.30):", fromLive);
  } catch (e) { console.log("live 池跳过:", e.message); }

  // 4) Apify Top 逐条：仅对「还没有贴文」的条目搜索对应官方/热门贴（LLM 选 + 启发式兜底）
  const idq = (u) => (String(u || "").match(/status\/(\d+)/) || [])[1];
  let need = cur.filter((x) => !x.tweet);
  if (TEST_NOS.length) need = need.filter((x) => TEST_NOS.includes(x.no));
  let fromApify = 0, imgAttached = 0;
  if (need.length && (TOKENS.length || C4_KEYS.length)) {
    console.log("Apify 待处理条目:", need.length, "| tokens:", TOKENS.length);
    let idx = 0;
    const applyItem = async (it, list) => {
      const cands = (list || []).map((tw) => { const mt = mediaOf(tw); return { url: twUrl(tw), id: (String(twUrl(tw)).match(/status\/(\d+)/) || [])[1], handle: twHandle(tw), followers: tw.author && tw.author.followers || 0, views: tw.viewCount || 0, likes: tw.likeCount || 0, rt: tw.retweetCount || 0, text: tw.text || "", images: mt.images, video: mt.video, reply: tw.isReply }; }).filter((c) => c.url && c.text && !c.reply);
      if (!cands.length) return false;
      // 已有贴文（override/live/event）：按 id 补图
      if (it.tweet && it.tweet.url) {
        const id = (it.tweet.url.match(/status\/(\d+)/) || [])[1];
        const hit = cands.find((c) => c.id === id);
        if (hit && (!it.tweet.images || !it.tweet.images.length)) { if (hit.images.length) it.tweet.images = hit.images; if (hit.video && !it.tweet.video) it.tweet.video = hit.video; imgAttached++; }
        return !!(it.tweet.images && it.tweet.images.length);
      }
      // 未配贴文：先按实体/相似度筛，再 LLM 选
      const ispec = [...specOf((it.title || "") + " " + (it.summary || ""))];
      let pool = cands.filter((c) => ispec.some((k) => normk(c.text).includes(k)) || jac(bg(it.title + " " + (it.summary || "")), bg(c.text)) >= 0.06);
      if (!pool.length) pool = cands.slice();
      pool.sort((a, b) => (isOfficial(b.handle) - isOfficial(a.handle)) || (b.views - a.views) || (b.likes - a.likes));
      const top = pool.slice(0, 12);
      if (process.env.BT_DEBUG) console.log("DBG #" + it.no + " [" + (it.title || "").slice(0, 18) + "] cands=" + cands.length + " pool=" + pool.length + " q=" + queryFor(it));
      const pick = await llmPick(it, top);
      let chosen = null, zh = "";
      if (pick && pick.pick >= 0) { chosen = top[pick.pick]; zh = pick.zh || ""; }
      if (!chosen) {
        // 启发式兜底：官方优先 + 实体命中 + 词面重合 + 热度（LLM 限流/失败时也保证有合适贴文）
        const ib = bg((it.title || "") + " " + (it.summary || ""));
        const scored = cands.map((c) => { const nt = normk(c.text); const so = ispec.filter((k) => nt.includes(k)).length; const j = jac(ib, bg(c.text)); const sc = (isOfficial(c.handle) ? 3 : 0) + so * 2.5 + j * 4 + Math.log10(1 + (c.views || 0)) * 0.4 + (c.images && c.images.length ? 0.3 : 0); return { c, sc, so, j }; }).filter((x) => x.so > 0 || x.j >= 0.10).sort((a, b) => b.sc - a.sc);
        if (scored.length) chosen = scored[0].c;
      }
      if (chosen) {
        it.tweet = { url: chosen.url, author: chosen.handle, text: zh || String(chosen.text || "").slice(0, 180), images: chosen.images, video: "", via: "apify", sim: 0.6 };
        fromApify++; return true;
      }
      return false;
    };
    const lane = async (token) => {
      while (idx < need.length) {
        const it = need[idx++];
        if (it.tweet) continue;
        // ① 先用 Crawl4AI 按官方账号拉其最新推文（官方优先、带 media），LLM 核验是否同一件事
        if (C4_KEYS.length) {
          const hs = c4Handles(it);
          if (hs.length) {
            let cands = [];
            for (const h of hs) cands = cands.concat(await c4Search(h));
            if (cands.length) {
              cands.sort((a, b) => { const da = a.created ? Date.parse(a.created) : 0, db = b.created ? Date.parse(b.created) : 0; return db - da || (b.views || 0) - (a.views || 0); });
              const top = cands.slice(0, 12);
              const pick = await llmPick(it, top);
              if (pick && pick.pick >= 0) { const c = top[pick.pick]; it.tweet = { url: c.url, author: c.handle, text: pick.zh || String(c.text || "").slice(0, 180), images: (c.images || []).slice(), video: "", via: "crawl4ai", sim: 0.7 }; fromApify++; continue; }
            }
          }
        }
        // ② 再用 Apify Top 关键词通用搜索兜底（覆盖非官方/未映射账号）
        const q = queryFor(it); const list = await apifyTop(token, q); await applyItem(it, list);
      }
    };
    await Promise.all((TOKENS.length ? TOKENS : [null]).slice(0, 6).map(lane));
  }
  console.log("Apify 补图:", imgAttached, "| Apify+LLM 新配:", fromApify);

  // 4.5) 保证不漏：仍无贴文的，强制取 Apify Top 最热结果填入（不允许出现没配到的贴文）
  {
    let rest = cur.filter((x) => !x.tweet);
    if (rest.length && TOKENS.length) {
      let k = 0;
      for (const it of rest) {
        const list = await apifyTop(TOKENS[k++ % TOKENS.length], queryFor(it));
        const cs = (list || []).map((tw) => ({ url: twUrl(tw), handle: twHandle(tw), text: tw.text || "", views: tw.viewCount || 0 })).filter((c) => c.url);
        cs.sort((a, b) => b.views - a.views);
        if (cs[0]) { it.tweet = { url: cs[0].url, author: cs[0].handle, text: String(cs[0].text || "").slice(0, 180), images: [], video: "", via: "apify", sim: 0.4 }; }
      }
    }
    console.log("保底：仍无贴文", cur.filter((x) => !x.tweet).length, "条");
  }

  // 5) 取原始推文的【完整正文 + 全部图片 + 互动】，图片下载到 web/bili-media/<date>/ 随 Pages 同域托管。
  //    主用 Bright Data X-Posts（按推文URL批量），syndication 兜底；有图全附、无图不配。
  {
    const DATE = rep.date || DAY;
    const base = "web/bili-media";
    try { fs.mkdirSync(`${base}/${DATE}`, { recursive: true }); } catch {}
    const tws = cur.filter((x) => x.tweet && x.tweet.url);
    const bdMap = await bdPosts(tws.map((x) => x.tweet.url));
    if (BD_TOKEN) { let hit = 0; for (const it of tws) { const id = idq(it.tweet.url); if (bdMap.get(id) || bdMap.get(it.tweet.url)) hit++; } console.log("Bright Data 命中:", hit, "/", tws.length); }
    const dl = async (u) => { try { const r = await fetch(u); if (!r.ok) return null; const b = Buffer.from(await r.arrayBuffer()); if (b.length < 400) return null; return b; } catch { return null; } };
    const VID_MAX = 60 * 1024 * 1024;
    async function saveVideo(it, id, rec) {
      const vids = Array.isArray(rec.videos) ? rec.videos.filter((v) => v && (v.video_url || v.url)) : [];
      const cand = vids.find((v) => !v.duration || Number(v.duration) <= 300000); // ≤5分钟
      if (!cand) return;
      const url = cand.video_url || cand.url;
      try { const r = await fetch(url); if (!r.ok) return; const len = Number(r.headers.get("content-length") || 0); if (len && len > VID_MAX) return; const b = Buffer.from(await r.arrayBuffer()); if (b.length > VID_MAX) return; const rel = `./bili-media/${DATE}/${id}_v.mp4`; fs.writeFileSync(`${base}/${DATE}/${id}_v.mp4`, b); it.tweet.video = rel; } catch { }
    }
    async function applyImages(it, id, imgUrls) {
      const out = [];
      for (let i = 0; i < imgUrls.length; i++) {
        const u = imgUrls[i]; const ext = (String(u).match(/\.(jpg|jpeg|png|webp|gif)/i)?.[1] || "jpg").toLowerCase().replace("jpeg", "jpg");
        const rel = `./bili-media/${DATE}/${id}_${i}.${ext}`; const buf = await dl(u);
        if (buf) { try { fs.writeFileSync(`${base}/${DATE}/${id}_${i}.${ext}`, buf); out.push(rel); } catch { out.push(u); } } else out.push(u);
      }
      it.tweet.images = out; it.tweet.video = "";
    }
    let si = 0; const SP = 6;
    const w = async () => {
      while (si < tws.length) {
        const it = tws[si++]; const id = idq(it.tweet.url); if (!id) continue;
        const rec = bdMap.get(id) || bdMap.get(it.tweet.url);
        if (rec) {
          if (rec.description && String(rec.description).trim()) it.tweet.text = String(rec.description).trim();
          if (rec.name && String(rec.name).trim()) it.tweet.name = String(rec.name).trim();
          if (rec.likes) it.tweet.likes = rec.likes; if (rec.views) it.tweet.views = rec.views; if (rec.reposts) it.tweet.rt = rec.reposts;
          const photos = Array.isArray(rec.photos) ? rec.photos.filter(Boolean) : [];
          await applyImages(it, id, photos); it.tweet.video = ""; await saveVideo(it, id, rec); continue;
        }
        const m = await syndMedia(id); if (!m) continue;
        await applyImages(it, id, m.images);
        if (m.name && String(m.name).trim()) it.tweet.name = String(m.name).trim();
        if (m.text && String(m.text).trim()) it.tweet.text = String(m.text).trim();
        if (m.likes) it.tweet.likes = m.likes; if (m.views) it.tweet.views = m.views;
      }
    };
    await Promise.all(Array.from({ length: SP }, w));
    try { const ds = fs.readdirSync(base).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse(); for (const d of ds.slice(3)) fs.rmSync(`${base}/${d}`, { recursive: true, force: true }); } catch {}
    const localN = cur.filter((x) => x.tweet && x.tweet.images && x.tweet.images.some((u) => String(u).startsWith("./bili-media/"))).length;
    console.log("配图(本地托管):", cur.filter((x) => x.tweet && x.tweet.images && x.tweet.images.length).length, "条带图 | 已落地:", localN, "| 多图:", cur.filter((x) => x.tweet && x.tweet.images && x.tweet.images.length > 1).length);
  }

  // 5.5) 推文墙(wall-*.json) 兜底补充：推文+来源链接+中文+图片+R2视频(≤5min)+作者名（墙里是已采集的真实推文，含历史条目）
  {
    const norm2 = (s) => String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
    const bg2 = (s) => { const t = norm2(s); const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; };
    const contain = (a, b) => { if (!a.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / a.size; };
    const pool = new Map();
    try { for (const f of fs.readdirSync("report/out").filter((x) => /^wall-\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort().reverse().slice(0, 5)) { const jj = JSON.parse(fs.readFileSync("report/out/" + f, "utf8")); for (const it of jj.items || []) if (it && it.id && !pool.has(String(it.id))) pool.set(String(it.id), it); } } catch { }
    const wall = [...pool.values()].map((x) => ({ ...x, _bg: bg2((x.zh || "") + " " + (x.text || "")) }));
    if (wall.length) {
      for (const it of cur) {
        let w = null;
        if (it.tweet) w = pool.get(idq(it.tweet.url)) || null;
        if (!w) { const b1 = bg2(it.title + " " + (it.summary || "")); let bj = 0; for (const x of wall) { const j = contain(b1, x._bg); if (j > bj) { bj = j; w = x; } } if (bj < 0.4) w = null; }
        if (!w) continue;
        if (!it.tweet) it.tweet = { url: w.url, author: w.handle, name: w.name || "", text: w.zh || w.text || "", images: (w.images || []).slice(), video: "", likes: w.likes || 0, views: w.views || 0, via: "wall", sim: 0.6 };
        if ((!it.tweet.images || !it.tweet.images.length) && w.images && w.images.length) it.tweet.images = w.images.slice();
        if (!it.tweet.video && w.video && w.video.url && (!w.video.duration || Number(w.video.duration) <= 300)) { it.tweet.video = w.video.url; if (w.video.poster && (!it.tweet.images || !it.tweet.images.length)) it.tweet.images = [w.video.poster]; }
        if (!it.tweet.name && w.name) it.tweet.name = w.name;
        if ((!it.tweet.text || String(it.tweet.text).length < 5) && (w.zh || w.text)) it.tweet.text = w.zh || w.text;
        if (!it.tweet.likes) it.tweet.likes = w.likes || 0; if (!it.tweet.views) it.tweet.views = w.views || 0;
      }
      console.log("推文墙补充：有推文", cur.filter((x) => x.tweet).length, "/", cur.length, "| 有图", cur.filter((x) => x.tweet && x.tweet.images && x.tweet.images.length).length, "| 视频", cur.filter((x) => x.tweet && x.tweet.video).length);
    }
  }

  // 6) 正文翻译成中文（免费翻译：Google gtx，回退 MyMemory）
  {
    const cjkRatio = (s) => { const t = String(s || ""); if (!t) return 0; return (t.match(/[\u4e00-\u9fa5]/g) || []).length / t.length; };
    let nt = 0;
    for (const it of cur) { if (!it.tweet || !it.tweet.text) continue; const t = String(it.tweet.text); if (cjkRatio(t) > 0.4) continue; const zh = await translateZh(t); if (zh && zh !== t) { if (!it.tweet.src) it.tweet.src = t; it.tweet.text = zh; nt++; } }
    console.log("翻译成中文:", nt, "条");
  }

  const keep = {}; for (const it of cur) if (it.tweet) keep[norm(it.title)] = it.tweet;
  fs.writeFileSync(FILE, JSON.stringify(rep, null, 2)); fs.writeFileSync(CACHE, JSON.stringify(keep, null, 2));
  const twN = cur.filter((x) => x.tweet).length, withImg = cur.filter((x) => x.tweet && ((x.tweet.images && x.tweet.images.length) || x.tweet.video)).length;
  const offN = cur.filter((x) => x.tweet && isOfficial(x.tweet.author)).length;
  console.log(`完成：有贴文 ${twN}/${cur.length}（官方 ${offN}）| 带图 ${withImg}/${cur.length}`);
})().catch((e) => console.error("ERR", e.message));
