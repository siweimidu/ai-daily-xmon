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
function pickPool() { const env = process.env; if (env.BT_LLM_POOL_JSON) { try { const a = JSON.parse(env.BT_LLM_POOL_JSON); if (Array.isArray(a) && a.length) return a; } catch {} } if (env.LLM_POOL_JSON) { try { const a = JSON.parse(env.LLM_POOL_JSON); if (Array.isArray(a) && a.length) return a; } catch {} } if (env.LLM_API_KEY && env.LLM_BASE_URL && env.LLM_MODEL) return [{ name: "llm", base: env.LLM_BASE_URL, key: env.LLM_API_KEY, model: env.LLM_MODEL }]; return []; }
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
  const DATE0 = rep.date || DAY;
  const idq = (u) => (String(u || "").match(/status\/(\d+)/) || [])[1];

  // 清理标题里的 UP 名 / 编号
  const upNames = (rep.ups || []).map((u) => String(u.name || "").trim()).filter((n) => n.length >= 2).sort((a, b) => b.length - a.length);
  for (const it of cur) { let t = String(it.title || ""); for (const nm of upNames) if (nm && t.indexOf(nm) >= 0) t = t.split(nm).join(""); t = t.replace(/^[\s·\-|:：,，、]+/, "").replace(/\s{2,}/g, " ").trim(); if (t.length >= 2) it.title = t; }

  // 重置后重建
  for (const it of cur) { it.tweet = null; delete it.unmatched; }

  // 1) 覆盖表（人工核定，最高优先）
  const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
  let OV = []; try { OV = JSON.parse(fs.readFileSync(OVFILE, "utf8")); } catch {}
  const ovMap = new Map(); for (const o of OV) if (o.title && o.url) ovMap.set(norm(o.title), o);
  let fromOv = 0;
  for (const it of cur) {
    if (process.env.BT_NOOV) break;
    let o = ovMap.get(norm(it.title));
    if (!o) { let bj = 0; for (const [k, v] of ovMap) { const j = jac(bg(it.title), bg(v.title)); if (j > bj && j >= 0.9) { bj = j; o = v; } } }
    if (o) { const h = (o.url.match(/x\.com\/([^/]+)\//) || [])[1] || ""; it.tweet = { url: o.url, author: h.toLowerCase(), name: o.name || "", text: o.zh || "", images: (o.images || []).slice(0, 3), video: o.video || "", likes: 0, views: 0, via: "override" }; fromOv++; }
  }
  console.log("覆盖表直配:", fromOv);

  // 2) 推文墙池（仅作补充候选 + R2 媒体来源，不靠它单方面硬配）
  const wallPool = new Map();
  for (const f of (fs.existsSync("report/out") ? fs.readdirSync("report/out").filter((x) => /^wall-\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort().reverse().slice(0, 6) : [])) {
    let jj; try { jj = JSON.parse(fs.readFileSync("report/out/" + f, "utf8")); } catch { continue; }
    for (const w of jj.items || []) if (w && w.id && w.url && !wallPool.has(String(w.id))) {
      const vurl = w.video && w.video.url && (!w.video.duration || Number(w.video.duration) <= 300) ? w.video.url : "";
      wallPool.set(String(w.id), { url: w.url, handle: String(w.handle || "").toLowerCase(), name: w.name || "", text: w.zh || w.text || "", images: (w.images || []).slice(0, 3), video: vurl, likes: w.likes || 0, views: w.views || 0, _bg: bg((w.zh || "") + " " + (w.text || "") + " " + (w.name || "")) });
    }
  }
  const WALL = [...wallPool.values()];

  // 3) 同事件裁判（严格；优先带图 → 官方 → 互动高的）
  async function judgeEvent(it, cands) {
    const lines = cands.map((c, i) => `#${i} @${c.handle}${isOfficial(c.handle) ? "(官方)" : ""}${c.images && c.images.length ? "[图" + c.images.length + "]" : ""} 赞${c.likes || 0} 浏览${c.views || 0}: ${String(c.text || "").replace(/\s+/g, " ").slice(0, 170)}`);
    const sys = `你是新闻去重核对员。判断候选推文里哪一条【确实在报道与给定资讯标题相同的那一件事】。规则：公司、产品、具体事件要一致；同一产品同一事件的报道，即使措辞或角度不同（一方讲发布、一方讲用量/数据/价格变化）也算同一件事；但不同产品、或标题与推文指的是不同型号/代号（如标题说 Carbon、推文说 Helium；标题说 Krypton、推文说别的）的，不算（返回-1）；明显另一件事、或只是同领域泛泛而谈的，不算；拿不准也返回-1。若多条都在讲同一件事：优先带配图[图N]的，其次官方账号，再次互动高、信息全的。只输出 JSON：{"pick": 序号或-1}`;
    const usr = `资讯标题：${it.title}\n\n候选推文：\n${lines.join("\n")}\n\n哪一条是同一件事？`;
    for (let a = 0; a < 4; a++) {
      try { const content = await chat([{ role: "system", content: sys }, { role: "user", content: usr }], { maxTokens: 60 }); const o = parseObj(content); if (!o) { await sleep(300); continue; } const pk = Number(o.pick); if (!Number.isInteger(pk) || pk < 0 || pk >= cands.length) return -1; return pk; } catch (e) { await sleep(500); }
    }
    return -2;
  }
  const applyMatch = (it, c, via) => { it.tweet = { url: c.url, author: (c.handle || "").replace(/^@/, ""), name: c.name || "", text: String(c.text || "").slice(0, 900), images: (c.images || []).slice(0, 4), video: c.video || "", likes: c.likes || 0, views: c.views || 0, via }; delete it.unmatched; };
  // 水推过滤：已记录/纯链接/太短/转发占位 一律不用作贴文
  const isJunk = (t) => {
    let s = String(t || "").replace(/https?:\/\/\S+/g, "").replace(/t\.co\/\S+/g, "").replace(/\s+/g, " ").trim();
    if (s.length < 18) return true;
    if (/^(已记录|记录一下|记录[:：]|🧵|🗞|🔗|link[:：]?|RT\s*@|转推)/i.test(s)) return true;
    if (/已更新|已记录|已上线$|待更新$/.test(s) && s.length < 30) return true;
    return false;
  };
  const wallFor = (it, n) => { const ib = bg((it.title || "") + " " + (it.summary || "")); return WALL.map((c) => ({ c, j: jac(ib, c._bg) })).filter((x) => x.j > 0.03).sort((a, b) => b.j - a.j).slice(0, n || 8).map((x) => x.c); };

  // 4) 每条：LLM 英文关键词 → Apify 精确搜 → 同事件裁判（apify 为主 + wall 补充）
  async function matchOne(it, token) {
    let q = ""; try { q = await llmQuery(it); } catch { q = queryFor(it); }
    let apifyCands = [];
    if (token && !process.env.BT_NOAPIFY) {
      const list = await apifyTop(token, q);
      apifyCands = (list || []).map((tw) => { const mt = mediaOf(tw); return { handle: twHandle(tw), url: twUrl(tw), name: (tw.author && tw.author.name) || "", text: tw.text || "", images: mt.images || [], video: mt.video || "", likes: tw.likeCount || 0, views: tw.viewCount || 0 }; }).filter((c) => c.url && c.text && !isJunk(c.text));
    }
    const seen = new Set(); const cands = [];
    for (const c of [...apifyCands, ...wallFor(it, 10)]) { if (!c.url || seen.has(c.url) || isJunk(c.text)) continue; seen.add(c.url); cands.push(c); }
    if (!cands.length) { it.tweet = null; it.unmatched = true; it._q = q; return; }
    const pk = await judgeEvent(it, cands.slice(0, 30));
    it._q = q;
    if (pk >= 0) { applyMatch(it, cands[pk], apifyCands.length ? "apify" : "wall"); }
    else { it.tweet = null; it.unmatched = true; }
  }
  const workItems = cur.filter((x) => !x.tweet);
  let idx = 0, tokN = 0;
  const LANES = Math.max(1, Math.min(6, TOKENS.length || 1));
  console.log("逐条检索（apify为主，lane=" + LANES + "，token=" + TOKENS.length + "）待配:", workItems.length);
  await Promise.all(Array.from({ length: LANES }, async () => {
    while (idx < workItems.length) { const it = workItems[idx++]; const token = TOKENS.length && !process.env.BT_NOAPIFY ? TOKENS[tokN++ % TOKENS.length] : null; await matchOne(it, token); }
  }));
  const twA = cur.filter((x) => x.tweet).length;
  console.log("检索完成: 配上", twA, "/", cur.length, "| 未找到", cur.length - twA);

  // 近重复条目共享同一条已配推文（严格：共享≥2个产品/型号代号 + ≥1个事件词 + 标题相似≥0.20），绝不张冠李戴；不再“抢走”导致留空
  {
    const CODES = /(kimi|k3\.1|moonshot|月之暗面|昇腾|ascend|gemini\s*\d?|gpt-?[\d.]+|astra|deepseek|harness|qwen|claude|opus|krypton|carbon|neon|helium|inkling|hunyuan|混元|minimax|m4|perplexity|replit|bedrock|grok|sora|veo|suno|codex|agent arena|fable)/gi;
    const EVT = /(适配|训练|推理|出货|营收|收入|发布|更新|上线|涨价|价格|五折|会员|榜单|登顶|开源|融资|收购|合作|芯片|检查点|幻觉|提速|速度|恢复|降速|成本|额度|直播|视频|图片|数学|证明|泄漏|泄露|跳票|推迟|上市|财报)/g;
    const co = (s) => new Set((String(s).match(CODES) || []).map((x) => x.toLowerCase().replace(/\s+/g, "")));
    const ev = (s) => new Set(String(s).match(EVT) || []);
    const mi = cur.filter((x) => x.tweet); let prop = 0;
    for (const it of cur) {
      if (it.tweet) continue;
      const ic = co(it.title), ie = ev(it.title); let best = null, bs = 0;
      for (const m of mi) { const mc = co(m.title), me = ev(m.title); const sc = [...ic].filter((x) => mc.has(x)).length; const se = [...ie].filter((x) => me.has(x)).length; const jj = jac(bg(it.title), bg(m.title)); if (sc >= 2 && se >= 1 && jj >= 0.20) { const s = sc * 2 + se + jj; if (s > bs) { bs = s; best = m; } } }
      if (best) { it.tweet = { ...best.tweet, via: "dup" }; delete it.unmatched; prop++; }
    }
    console.log("近重复共享推文:", prop, "条; 配上:", cur.filter((x) => x.tweet).length);
  }

  // 5) 媒体：优先墙内 R2；apify 的 twimg 图/视频下载到本地同域托管；失效视频清掉
  {
    const base = "web/bili-media"; try { fs.mkdirSync(`${base}/${DATE0}`, { recursive: true }); } catch {}
    const tws = cur.filter((x) => x.tweet && x.tweet.url);
    const dl = async (u) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(20000) }); if (!r.ok) return null; const b = Buffer.from(await r.arrayBuffer()); if (b.length < 400) return null; return b; } catch { return null; } };
    const needLocal = (u) => /^https?:/i.test(u) && !String(u).startsWith(R2) && !String(u).startsWith("./bili-media/");
    const VID_MAX = 60 * 1024 * 1024;
    async function fixImages(it, id, urls) {
      const out = [];
      for (let i = 0; i < urls.length; i++) {
        const u = urls[i];
        if (!needLocal(u)) { out.push(u); continue; }
        const ext = (String(u).match(/\.(jpg|jpeg|png|webp|gif)/i)?.[1] || "jpg").toLowerCase().replace("jpeg", "jpg");
        const rel = `./bili-media/${DATE0}/${id}_${i}.${ext}`; if (fs.existsSync(`${base}/${DATE0}/${id}_${i}.${ext}`)) { out.push(rel); continue; }
        const buf = await dl(u);
        if (buf) { try { fs.writeFileSync(`${base}/${DATE0}/${id}_${i}.${ext}`, buf); out.push(rel); } catch { } }
      }
      it.tweet.images = out.slice(0, 4);
    }
    async function fixVideo(it, id, vurl) {
      if (!vurl) return; if (!needLocal(vurl)) { it.tweet.video = vurl; return; }
      const vrel = `./bili-media/${DATE0}/${id}_v.mp4`; if (fs.existsSync(`${base}/${DATE0}/${id}_v.mp4`)) { it.tweet.video = vrel; return; }
      try { const r = await fetch(vurl, { signal: AbortSignal.timeout(30000) }); if (!r.ok) { it.tweet.video = ""; return; } const len = Number(r.headers.get("content-length") || 0); if (len && len > VID_MAX) { it.tweet.video = ""; return; } const b = Buffer.from(await r.arrayBuffer()); if (b.length > VID_MAX) { it.tweet.video = ""; return; } fs.writeFileSync(`${base}/${DATE0}/${id}_v.mp4`, b); it.tweet.video = vrel; } catch { it.tweet.video = ""; }
    }
    let si = 0; const SP = 6;
    const w = async () => {
      while (si < tws.length) {
        const it = tws[si++]; const id = idq(it.tweet.url); if (!id) continue;
        const ww = wallPool.get(id);
        if (ww) { if ((!it.tweet.images || !it.tweet.images.length) && ww.images && ww.images.length) it.tweet.images = ww.images.slice(0, 3); if (!it.tweet.video && ww.video) it.tweet.video = ww.video; if (!it.tweet.name && ww.name) it.tweet.name = ww.name; if ((!it.tweet.text || String(it.tweet.text).length < 6) && ww.text) it.tweet.text = ww.text; }
        if (it.tweet.images && it.tweet.images.length) await fixImages(it, id, it.tweet.images);
        if (it.tweet.video) await fixVideo(it, id, it.tweet.video);
      }
    };
    await Promise.all(Array.from({ length: SP }, w));
    try { const ds = fs.readdirSync(base).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse(); for (const d of ds.slice(3)) fs.rmSync(`${base}/${d}`, { recursive: true, force: true }); } catch {}
    console.log("媒体完成: 有图", cur.filter((x) => x.tweet && x.tweet.images && x.tweet.images.length).length, "| 有视频", cur.filter((x) => x.tweet && x.tweet.video).length);
  }

  // 6) 正文翻译成中文（保留原文于 srcText）
  {
    const cj = (s) => { const t = String(s || ""); if (!t) return 0; return (t.match(/[\u4e00-\u9fa5]/g) || []).length / t.length; };
    let nt = 0;
    for (const it of cur) { if (!it.tweet || !it.tweet.text) continue; const t = String(it.tweet.text); if (cj(t) > 0.4) continue; const zh = await translateZh(t); if (zh && zh !== t) { it.tweet.srcText = t; it.tweet.text = zh; nt++; } }
    console.log("翻译成中文:", nt, "条");
  }

  // 7) 排序：重要度(priority) 分档 → 同级「有图/已配」优先 → 再按置信度
  cur.sort((a, b) => {
    const pa = Number(a.priority) || 0, pb = Number(b.priority) || 0; if (pb !== pa) return pb - pa;
    const ma = a.tweet ? ((a.tweet.images && a.tweet.images.length) ? 2 : (a.tweet.video ? 1.5 : 1)) : 0;
    const mb = b.tweet ? ((b.tweet.images && b.tweet.images.length) ? 2 : (b.tweet.video ? 1.5 : 1)) : 0;
    if (mb !== ma) return mb - ma;
    return (Number(b.confidence) || 0) - (Number(a.confidence) || 0);
  });
  cur.forEach((x, i) => { x.no = i + 1; delete x._q; });

  const keep = {}; for (const it of cur) if (it.tweet) keep[norm(it.title)] = it.tweet;
  fs.writeFileSync(FILE, JSON.stringify(rep, null, 2)); fs.writeFileSync(CACHE, JSON.stringify(keep, null, 2));
  const twN = cur.filter((x) => x.tweet).length, um = cur.filter((x) => !x.tweet).length, withImg = cur.filter((x) => x.tweet && ((x.tweet.images && x.tweet.images.length) || x.tweet.video)).length;
  const offN = cur.filter((x) => x.tweet && isOfficial(x.tweet.author)).length;
  console.log(`完成：有贴文 ${twN}/${cur.length}（官方 ${offN}）| 未找到 ${um} | 带图/视频 ${withImg}`);
})().catch((e) => console.error("ERR", e.message));
