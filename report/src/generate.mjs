// 每日 AI 日报生成：D1 取当日推文 → 规则初筛 → LLM 翻译/摘要/评分/聚类 → 跨期去重 → JSON + Markdown
// 用法：
//   node report/src/generate.mjs --date 2026-12-03
//   node report/src/generate.mjs --local --no-llm     # 用本地 .local-run/state.json，不调模型
// 环境变量：CF_API_TOKEN / CF_ACCOUNT_ID / CF_D1_DATABASE_ID（远端）
//           LLM_API_KEY / LLM_BASE_URL / LLM_MODEL（模型）

import fs from "node:fs";
import path from "node:path";
import { keyFor } from "../../worker/src/archive.js";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] ?? true : d;
};
const has = (n) => argv.includes(`--${n}`);

const TZ_OFFSET = Number(process.env.TZ_OFFSET ?? 8);
const USE_LOCAL = has("local");
const NO_LLM = has("no-llm") || !(process.env.LLM_POOL_JSON || process.env.LLM_API_KEY || process.env.LLM_BASE_URL);
const OUT_DIR = path.resolve("report/out");
const RULES = JSON.parse(fs.readFileSync("config/rules.json", "utf8"));
// R2 公共读域名（r2.dev managed domain）。图片/封面直接公网可访问，日报才能"看见图文"。
const R2_PUBLIC_BASE = (process.env.R2_PUBLIC_BASE || "https://pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev").replace(/\/$/, "");

/** 由推文 + 媒体条目反推 R2 对象 key，拼成公网 URL */
function mediaUrl(tweet, m) {
  const key = keyFor({
    tweetId: tweet.id,
    createdAt: tweet.created_at,
    kind: m.kind,
    idx: m.idx ?? 0,
    ext: m.ext || (m.kind === "video" ? "mp4" : "jpg"),
  });
  return `${R2_PUBLIC_BASE}/${key}`;
}

function localDateStr(d = new Date()) {
  const t = new Date(d.getTime() + TZ_OFFSET * 3600_000);
  return t.toISOString().slice(0, 10);
}
const DAY = String(arg("date", localDateStr()));

/** 本地日界 → unix 秒区间 [start, end) */
function dayRange(day) {
  const start = Math.floor(new Date(`${day}T00:00:00Z`).getTime() / 1000) - TZ_OFFSET * 3600;
  return [start, start + 86400];
}

// ---------- 取数 ----------
async function d1Query(sql, params = []) {
  const { CF_API_TOKEN, CF_ACCOUNT_ID, CF_D1_DATABASE_ID } = process.env;
  if (!CF_API_TOKEN || !CF_ACCOUNT_ID || !CF_D1_DATABASE_ID) {
    throw new Error("缺 CF_API_TOKEN / CF_ACCOUNT_ID / CF_D1_DATABASE_ID，或加 --local 用本地状态");
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/d1/database/${CF_D1_DATABASE_ID}/query`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${CF_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const j = await res.json();
  if (!j.success) throw new Error("D1 查询失败: " + JSON.stringify(j.errors ?? j));
  return j.result?.[0]?.results ?? [];
}

/** 第二个 Cloudflare 账号的 D1（B/C 档账号）。没配就返回 null，退回单库模式。 */
function hasSecondary() {
  return !!(process.env.CF_ACCOUNT_ID_B && process.env.CF_D1_DATABASE_ID_B && process.env.CF_API_TOKEN_B);
}

async function d1QueryB(sql, params = []) {
  const { CF_API_TOKEN_B, CF_ACCOUNT_ID_B, CF_D1_DATABASE_ID_B } = process.env;
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID_B}/d1/database/${CF_D1_DATABASE_ID_B}/query`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${CF_API_TOKEN_B}`, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const j = await res.json();
  if (!j.success) throw new Error("D1-B 查询失败: " + JSON.stringify(j.errors ?? j));
  return j.result?.[0]?.results ?? [];
}

async function loadRemote([start, end]) {
  const SQL = `SELECT t.id, t.handle, t.author_handle, t.author_name, t.created_at, t.text, t.url, t.lang,
            t.is_retweet, t.is_quote, t.is_reply, t.quoted_json, t.media_json,
            t.metrics_json, t.keyword_hit, t.zh, a.tier
       FROM tweets t LEFT JOIN accounts a ON a.handle = t.handle
      WHERE t.created_at >= ? AND t.created_at < ?
      ORDER BY t.created_at DESC`;

  const [a, b] = await Promise.all([
    d1Query(SQL, [start, end]),
    hasSecondary() ? d1QueryB(SQL, [start, end]) : Promise.resolve([]),
  ]);

  if (!b.length) return a;

  // 两个账号的库合并去重（同一推文可能两边都抓到）
  const seen = new Set();
  const merged = [];
  for (const r of [...a, ...b]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    merged.push(r);
  }
  merged.sort((x, y) => y.created_at - x.created_at);
  console.log(`双库合并：A 库 ${a.length} 条 + B 库 ${b.length} 条 → 去重后 ${merged.length} 条`);
  return merged;
}

async function loadLocal([start, end]) {
  const p = path.resolve(".local-run/state.json");
  if (!fs.existsSync(p)) throw new Error("没有 .local-run/state.json，先跑 scripts/dryrun.mjs");
  const st = JSON.parse(fs.readFileSync(p, "utf8"));
  const tierOf = (h) => st.accounts?.[h]?.tier ?? st.accounts?.[Object.keys(st.accounts).find((k) => k.toLowerCase() === h)]?.tier ?? "C";
  return Object.values(st.tweets)
    .filter((t) => t.created_at >= start && t.created_at < end)
    .map((t) => ({ ...t, tier: tierOf(t.handle) }))
    .sort((a, b) => b.created_at - a.created_at);
}

// ---------- 第一层：规则初筛 ----------
function prefilter(rows) {
  const neg = RULES.negative ?? [];
  return rows.filter((r) => {
    const text = String(r.text ?? "").toLowerCase();
    if (r.is_retweet) return false;
    if (neg.some((n) => text === n || text.startsWith(n + " "))) return false;
    if (!r.text || r.text.trim().length < 25) return false;
    const m = JSON.parse(r.metrics_json || "{}");
    const likes = m.likes ?? 0;
    const reposts = m.reposts ?? 0;

    // 关键词在报表侧也重新算一遍：Worker 端的 KEYWORDS 环境变量曾经没配上，
    // 导致库里 keyword_hit 全是 0（历史数据也没法补）。这里用 rules.json 直接匹配，
    // 既修历史，也不依赖 Worker 配置。
    const kwText = String(r.text || "").toLowerCase();
    const kwHit = r.keyword_hit === 1 || (RULES.keywords || []).some((k) => k && kwText.includes(String(k).toLowerCase()));
    const negHit = (RULES.negative || []).some((n) => kwText.trim() === n || kwText.trim().startsWith(n + " "));
    if (negHit) return false;

    // S 档是 AI 公司/实验室官方号，发什么都与 AI 相关，全收。
    if (NO_FILTER_HANDLES.has(String(r.handle || "").toLowerCase())) return true;
    if (r.tier === "S") return true;

    // A/B/C 档（研究员、高管、媒体、爆料号）会发大量个人动态。
    // 必须命中 AI 关键词才算相关，光有互动不算。
    if (!kwHit) return false;

    // C 档账号多、噪音大，再要求一点互动量
    if (r.tier === "C") return likes >= 100 || reposts >= 20;
    return true;
  });
}

// ---------- 第二层：LLM ----------
// 免过滤账号：爆料号发的每条都可能是独家，不按关键词/互动量筛。
// 用户点名 @NFT_Chen（SuSu_酥酥）必须全收，且归到「爆料」类目。
const NO_FILTER_HANDLES = new Set(["nft_chen"]);

const SYS = `你是 AI 行业情报编辑，只关心 AI / 大模型 / 芯片算力 / AI 产品与融资相关的信息。

输入是一批 X 推文，输出严格 JSON 数组，每条对应一条输入，字段：
{"id":string,"ai_related":boolean,"zh":string,"summary":string,"category":"发布|融资|研究|产品|生态|观点|爆料|其他","importance":1-5,"event_key":string,"rumor":boolean}

要求：
- ai_related：这条内容是否真的与 AI 行业相关。个人生活分享、社交平台吐槽、非 AI 话题（体育/娱乐/天气/个人项目进度/年度总结/找朋友）、纯互动闲聊 → false。拿不准就给 false。
- zh：中文译文，保留专有名词原文（模型名、公司名、论文名不翻）。
- summary：40 字内的中文事实摘要，只写推文说了什么，不评价。
- importance（只有 ai_related=true 才有意义）：
  5 = 一线实验室重大模型发布 / 重大融资并购 / 行业级政策
  4 = 重要产品更新、可复现研究、有名字的模型/论文发布
  3 = 有价值的行业信息、观点、数据
  2 = 一般动态、例行宣传
  1 = 噪音、无信息量
- event_key：用 "公司-主题" 形式，同一事件的多条推文必须给同一个 key。
- rumor：只有"未经官方确认的爆料"才为 true，官方账号自述一律 false。
- 不要输出 JSON 以外的任何文字。`;

// ---------- LLM 密钥池 ----------
// LLM_POOL_JSON 形如 [{"name":"Agnes-1","base":"https://...","key":"sk-...","model":"agnes-3.0-flash"}, ...]
// 每批轮着用下一把，某把报错（401/403/429/5xx）就标记为本次运行不可用并换下一把。
let POOL = [];
(function initPool() {
  if (process.env.LLM_POOL_JSON) {
    try {
      POOL = JSON.parse(process.env.LLM_POOL_JSON);
    } catch (e) {
      console.error("LLM_POOL_JSON 解析失败:", e.message);
    }
  }
  if (!POOL.length) {
    POOL = [
      { name: process.env.LLM_MODEL, base: process.env.LLM_BASE_URL, key: process.env.LLM_API_KEY, model: process.env.LLM_MODEL },
      { name: process.env.LLM2_MODEL, base: process.env.LLM2_BASE_URL, key: process.env.LLM2_API_KEY, model: process.env.LLM2_MODEL },
      { name: process.env.LLM3_MODEL, base: process.env.LLM3_BASE_URL, key: process.env.LLM3_API_KEY, model: process.env.LLM3_MODEL },
    ].filter((p) => p.base && p.key && p.model);
  }
  // Agnes 优先（实测最稳），然后 Groq，Google 放最后
  const rank = (p) => (p.group === "agnes" ? 0 : p.group === "groq" ? 1 : 2);
  POOL.sort((a, b) => rank(a) - rank(b));
  console.log(`LLM 密钥池：${POOL.length} 个 provider`);
})();

let poolCursor = 0;
const deadProviders = new Set();

// 累计本次运行消耗的 token（所有 provider 调用加总）
const TOKEN_USAGE = { calls: 0, prompt: 0, completion: 0, total: 0 };

async function chat(messages, { maxTokens = 4000 } = {}) {
  if (!POOL.length) throw new Error("没有可用的 LLM 配置");

  const tried = [];
  for (let i = 0; i < POOL.length; i++) {
    const p = POOL[poolCursor++ % POOL.length];
    if (deadProviders.has(p.name) || !p.base || !p.key) continue;
    tried.push(p.name);

    const base = p.base.replace(/\/$/, "");
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${p.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: p.model, messages, temperature: 0.2, max_tokens: maxTokens }),
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 120).replace(/\s+/g, " ");
        // 401/403 = 这把 key 废了；429 = 限流；5xx = 服务端问题。都换下一把。
        if (res.status === 401 || res.status === 403) deadProviders.add(p.name);
        console.error(`  ! ${p.name} HTTP ${res.status}: ${body}`);
        continue;
      }
      const j = await res.json();
      if (j.usage) {
        TOKEN_USAGE.calls += 1;
        TOKEN_USAGE.prompt += j.usage.prompt_tokens ?? 0;
        TOKEN_USAGE.completion += j.usage.completion_tokens ?? 0;
        TOKEN_USAGE.total += j.usage.total_tokens ?? 0;
      }
      const c = j.choices?.[0]?.message?.content ?? "";
      if (!c) {
        console.error(`  ! ${p.name} 返回空内容`);
        continue;
      }
      return c;
    } catch (e) {
      console.error(`  ! ${p.name} 网络错误: ${String(e.message).slice(0, 80)}`);
    }
  }
  throw new Error(`所有 provider 均失败（尝试 ${tried.length} 个：${tried.slice(0, 6).join(",")}…）`);
}

function parseJsonArray(text) {
  // 去掉 ```json 围栏
  let s = String(text).replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  // 优先找数组
  let a = s.indexOf("[");
  let b = s.lastIndexOf("]");
  if (a >= 0 && b > a) {
    const arr = JSON.parse(s.slice(a, b + 1));
    if (Array.isArray(arr)) return arr;
  }
  // 模型有时只返回单个对象，包成数组
  const oa = s.indexOf("{");
  const ob = s.lastIndexOf("}");
  if (oa >= 0 && ob > oa) {
    const obj = JSON.parse(s.slice(oa, ob + 1));
    return Array.isArray(obj) ? obj : [obj];
  }
  throw new Error("模型没有返回 JSON");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function enrich(rows) {
  const out = [];
  // 批次 8 条、正文截 500 字：Groq 免费档 8000 TPM，20 条大文本一批直接打满。
  const BATCH = Number(process.env.LLM_BATCH || 8);
  const TEXT_LIMIT = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    const input = part.map((r) => ({
      id: r.id,
      handle: r.author_handle || r.handle,
      tier: r.tier,
      text: String(r.text).slice(0, TEXT_LIMIT),
      quoted: r.quoted_json ? JSON.parse(r.quoted_json).text?.slice(0, 200) ?? null : null,
    }));
    let got = null;
    for (let attempt = 0; attempt < 3 && !got; attempt++) {
      try {
        got = parseJsonArray(await chat([
          { role: "system", content: SYS },
          { role: "user", content: JSON.stringify(input) },
        ]));
      } catch (e) {
        console.error(`  批 ${Math.floor(i / BATCH) + 1} 第 ${attempt + 1} 次失败: ${String(e.message).slice(0, 90)}`);
        await sleep(4000 * (attempt + 1));
      }
    }
    const byId = new Map((got ?? []).map((x) => [String(x.id), x]));
    for (const r of part) {
      const g = byId.get(String(r.id));
      let importance = g?.importance ?? 2;
      let ai_related = g?.ai_related ?? true;

      // 规则兜底：中国大模型公司发模型，强制重要度 5。
      // 模型打分波动很大（同一批数据两轮能差 2 分），关键发布不能靠运气。
      const srcHandle = String(r.author_handle || r.handle).toLowerCase();
      const text = String(r.text || "");
      const isCnModelCo = CN_MODEL_HANDLES.has(srcHandle);
      const isEventNotice = /出席|演讲|参加|报名|直播预告|devcon|meetup|webinar|conference|summit|报名开启/i.test(text);
      const isModelRelease =
        !isEventNotice &&
        /发布|开源|上线|推出|首发|开放权重|正式推出|release|launch|open.?source|introduc|announc|available|now live|shipping|unveil/i.test(text) &&
        /模型|大模型|参数|权重|M\d|[\u4e00-\u9fa5]{2,}\d|model|parameter|weights|context/i.test(text);
      if (isCnModelCo && isModelRelease) {
        importance = 5;
        ai_related = true;
      }

      out.push({
        ...r,
        ai_related,
        zh: g?.zh ?? null,
        summary: g?.summary ?? String(r.text).replace(/\s+/g, " ").slice(0, 120),
        category: g?.category ?? (isCnModelCo && isModelRelease ? "发布" : "其他"),
        importance,
        // event_key 不带日期：跨天去重靠它稳定匹配同一个事件
        event_key: g?.event_key ?? `${r.handle}-${r.id}`,
        rumor: g?.rumor ?? false,
        enriched: !!g,
      });
    }
    const hit = got ? got.length : 0;
    console.log(`  批 ${Math.floor(i / BATCH) + 1}/${Math.ceil(rows.length / BATCH)}: ${part.length} 条，命中 ${hit}`);
    // 主动限速，别把免费档的 TPM 打满
    await sleep(1200);
  }
  return out;
}

// ---------- 中国大模型公司优先 ----------
// 用户要求：中国大模型公司发模型必须排在最前（今天第一条应是 MiniMax M4；
// 如果 DeepSeek 发模型，第一条应是 DeepSeek）。所以排序不只看 importance。
const CN_MODEL_HANDLES = new Set([
  "deepseek_ai", "deepseekharness",
  "kimi_moonshot", "kimidevs",
  "alibaba_qwen", "qwendevs", "alibabagroup", "alibaba_cloud",
  "zai_org", "zhipuai",
  "minimax_ai", "minimax_code", "hailuo_ai",
  "stepfun_ai",
  "baidu_inc",
  "kling_ai",
  "tencenthunyuan", "tencentcloud",
  "xiaomi", "xiaomimimo", "xiaomimimodevs",
  "trae_ai", "bytedancetalk", "bytedanceoss", "bytedanceseed_",
  "openbmb", "antlingagi", "baaibeijing", "vidu_ai", "longcat_ai",
  "manusai", "sheriyuo", "justinlin610", "jietang", "tianyi",
]);

function cnPriority(e) {
  const isCn = (e.sources || []).some((s) => CN_MODEL_HANDLES.has(String(s.handle).toLowerCase()));
  if (!isCn) return 0;
  const t = String(e.title_zh || "");
  // 「发布/开源/上线」是强信号；「完成预训练/技术报告」是弱信号
  if (/发布|开源|上线|推出|首发|开放权重|正式推出|release|launch|open.?source/i.test(t)) return 3;
  if (/完成预训练|技术报告|预告|即将|内测/i.test(t)) return 2;
  return 1;
}

function engagementScore(e) {
  let max = 0;
  for (const s of e.sources || []) {
    const m = s.metrics || {};
    const v = (m.likes ?? 0) + (m.reposts ?? 0) * 3 + (m.views ?? 0) / 1000;
    if (v > max) max = v;
  }
  return max;
}

function finalSort(a, b) {
  // 中国模型公司加成：重要性翻倍，再按发布强度加分。
  // 这样 DeepSeek 发模型（5×2=10）会压过 OpenAI 发模型（5×1=5）。
  const scoreA = a.importance * (cnPriority(a) > 0 ? 2 : 1) + (cnPriority(a) === 3 ? 1 : 0);
  const scoreB = b.importance * (cnPriority(b) > 0 ? 2 : 1) + (cnPriority(b) === 3 ? 1 : 0);
  return (
    scoreB - scoreA ||
    b.importance - a.importance ||
    engagementScore(b) - engagementScore(a) ||
    (b.sources?.length ?? 0) - (a.sources?.length ?? 0)
  );
}

// ---------- 同型号二次合并 ----------
// 模型给同一个产品发布的不同推文起了不同 event_key，实测 MiniCPM5 被拆成 5 条、
// MiniMax M4 被拆成 2 条。这里按标题里的"型号 token"做并查集合并。
function modelTokens(title) {
  const out = new Set();
  const t = String(title || "");
  // MiniCPM5 / A2.5B / M4 / GPT-6.2 / Qwen3.5
  for (const m of t.matchAll(/[A-Za-z][A-Za-z0-9.\-_]{0,24}\d[A-Za-z0-9.\-_]*/g)) {
    if (m[0].length >= 2) out.add(m[0].toLowerCase());
  }
  // "Step 5" / "Gemini 4" 这种「字母词 + 空格 + 数字」
  for (const m of t.matchAll(/\b([A-Z][a-z]{2,})\s(\d{1,2})\b/g)) {
    out.add(`${m[1]}${m[2]}`.toLowerCase());
  }
  // 3 位以上全大写缩写：GLM / OCR / GGUF
  for (const m of t.matchAll(/\b[A-Z]{3,}\b/g)) out.add(m[0].toLowerCase());
  // 去掉过于通用的词，避免误合并
  for (const w of ["api", "ai", "llm", "gpu", "tpu", "agi", "ceo", "app", "m4"]) out.delete(w);
  return out;
}

function mergeByModel(events) {
  const n = events.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const tokenMap = new Map();
  events.forEach((e, i) => {
    for (const tk of modelTokens(e.title_zh)) {
      if (!tokenMap.has(tk)) tokenMap.set(tk, []);
      tokenMap.get(tk).push(i);
    }
  });
  for (const [, idxs] of tokenMap) {
    // token 出现在 2~6 个事件里才认为是同一产品；太常见说明是泛词，跳过
    if (idxs.length >= 2 && idxs.length <= 6) {
      for (let k = 1; k < idxs.length; k++) union(idxs[0], idxs[k]);
    }
  }

  const groups = new Map();
  events.forEach((e, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(e);
  });

  const merged = [];
  for (const list of groups.values()) {
    if (list.length === 1) {
      merged.push(list[0]);
      continue;
    }
    list.sort(finalSort);
    const lead = list[0];
    const seen = new Set();
    const sources = [];
    for (const e of list) {
      for (const s of e.sources) {
        const k = s.url || `${s.handle}-${s.created_at}`;
        if (seen.has(k)) continue;
        seen.add(k);
        sources.push(s);
      }
    }
    merged.push({
      ...lead,
      importance: Math.max(...list.map((x) => x.importance)),
      ai_related: list.some((x) => x.ai_related),
      rumor: list.every((x) => x.rumor),
      sources: sources.slice(0, 6),
      merged_from: list.length,
    });
  }
  merged.sort(finalSort);
  return merged;
}

// ---------- 聚类 + 跨期去重 ----------
function cluster(items) {
  const map = new Map();
  for (const it of items) {
    const k = it.event_key;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(it);
  }
  const events = [...map.entries()].map(([key, list]) => {
    list.sort((a, b) => (b.importance - a.importance) || (a.created_at - b.created_at));
    const lead = list[0];
    const official = list.find((x) => x.tier === "S");
    return {
      event_key: key,
      title_zh: (official ?? lead).summary,
      category: lead.category,
      importance: Math.max(...list.map((x) => x.importance)),
      // 只要有一条来源是 AI 相关，这个事件就算相关
      ai_related: list.some((x) => x.ai_related),
      rumor: list.every((x) => x.rumor),
      sources: list.map((x) => ({
        id: x.id,
        handle: x.author_handle || x.handle,
        monitored: x.handle,
        tier: x.tier,
        url: x.url,
        created_at: x.created_at,
        zh: x.zh,
        summary: x.summary,
        metrics: JSON.parse(x.metrics_json || "{}"),
        media: JSON.parse(x.media_json || "[]"),
        quoted: x.quoted_json ? JSON.parse(x.quoted_json) : null,
      })),
    };
  });
  return events.sort(finalSort);
}

function loadPublishedIndex() {
  const p = path.join(OUT_DIR, "index.json");
  if (!fs.existsSync(p)) return { days: {} };
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    return { days: j.days ?? {} };
  } catch {
    return { days: {} };
  }
}

/** 96h 滑动窗口内的 event_key 集合（与既有日报去重口径一致） */
function recentKeys(index) {
  const cutoff = new Date(new Date(`${DAY}T00:00:00Z`).getTime() - 4 * 86400_000).toISOString().slice(0, 10);
  const keys = new Set();
  for (const [day, list] of Object.entries(index.days ?? {})) {
    if (day >= cutoff && day < DAY) for (const k of list) keys.add(k);
  }
  return keys;
}

function dedupeAcrossDays(events, index) {
  const seen = recentKeys(index);
  const fresh = [];
  const dropped = [];
  for (const e of events) {
    if (seen.has(e.event_key)) dropped.push(e);
    else fresh.push(e);
  }
  return { fresh, dropped };
}

function updateIndex(index, events) {
  const cutoff = new Date(new Date(`${DAY}T00:00:00Z`).getTime() - 4 * 86400_000).toISOString().slice(0, 10);
  const days = { ...(index.days ?? {}) };
  days[DAY] = events.map((e) => e.event_key);
  // 只保留窗口内的日期，index.json 不会无限膨胀
  for (const d of Object.keys(days)) if (d < cutoff) delete days[d];
  return { days: Object.fromEntries(Object.entries(days).sort()) };
}

// ---------- 渲染 ----------
function renderMarkdown(report) {
  const lines = [];
  lines.push(`# AI 日报素材 · ${report.date}`);
  lines.push("");
  lines.push(`> 采集窗口 ${report.window.start_iso} → ${report.window.end_iso}（UTC+${TZ_OFFSET}）`);
  lines.push(`> 入库推文 ${report.stats.rows} 条，初筛保留 ${report.stats.prefiltered} 条，剔除噪音/低价值 ${report.stats.noise_dropped || 0} 个，收录 ${report.stats.events} 个事件，跨期去重丢弃 ${report.stats.deduped} 个`);
  if (report.stats.tokens?.total) {
    lines.push(
      `> 本次模型调用 ${report.stats.tokens.calls} 次，消耗 ${report.stats.tokens.total.toLocaleString()} tokens（输入 ${report.stats.tokens.prompt.toLocaleString()} / 输出 ${report.stats.tokens.completion.toLocaleString()}）`
    );
  }
  lines.push("");
  if (report.digest) {
    lines.push("## 今日摘要");
    lines.push("");
    lines.push(report.digest);
    lines.push("");
  }
  report.events.forEach((e, i) => {
    lines.push(`## ${i + 1}. ${e.title_zh}`);
    lines.push("");
    lines.push(`- 分类：${e.category} ｜ 重要度：${e.importance}/5${e.rumor ? " ｜ **未经证实**" : ""}`);
    lines.push(`- 事件键：\`${e.event_key}\``);
    lines.push("");
    for (const s of e.sources) {
      lines.push(`### @${s.handle}（${s.tier} 档）`);
      lines.push("");
      if (s.zh) lines.push(`**中文**：${s.zh}`);
      lines.push("");
      lines.push(`**摘要**：${s.summary}`);
      lines.push("");
      lines.push(`- 链接：${s.url}`);
      lines.push(`- 时间：${fmtCST(s.created_at, true)}`);
      const m = s.metrics || {};
      lines.push(`- 互动：赞 ${m.likes ?? "-"} / 转 ${m.reposts ?? "-"} / 评 ${m.replies ?? "-"} / 阅 ${m.views ?? "-"}`);
      if (s.media?.length) {
        const imgs = s.media.filter((m) => m.kind === "image");
        const vids = s.media.filter((m) => m.kind === "video");
        // 图片直接内嵌，GitHub / 任何 Markdown 阅读器都能看到图
        for (const m of imgs) lines.push(`![图](${mediaUrl(s, m)})`);
        if (vids.length) {
          lines.push(`- 视频：${vids.map((v) => `[mp4](${mediaUrl(s, v)})`).join(" ")}`);
        }
        if (imgs.length > 1) lines.push("");
      }
      if (s.quoted) {
        lines.push(`- 引用 @${s.quoted.author}：${String(s.quoted.text ?? "").replace(/\s+/g, " ").slice(0, 200)}`);
      }
      lines.push("");
    }
  });
  if (report.dropped.length) {
    lines.push("## 已在前几期出现（本日去重丢弃）");
    lines.push("");
    for (const d of report.dropped) lines.push(`- \`${d.event_key}\` ${d.title_zh}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------- LLM 二次归并 ----------
// 规则合并只能抓"型号 token"，抓不到"同一件事的不同说法"（如两条 Perplexity 安全事件、
// 两条 OpenAI 插件更新）。这里把标题列表交给模型做一次分组，成本很低（只发标题）。
async function dedupeByLLM(events) {
  if (events.length < 2) return events;
  const list = events.map((e, i) => `${i + 1}. [${e.category}] ${e.title_zh}（来源 @${e.sources[0]?.handle ?? "?"}）`).join("\n");
  const prompt = `下面是同一天的 AI 新闻标题。请找出描述**同一件事**的条目并分组。

规则：
- 只有确实在讲同一件事才合并（同一产品发布的不同侧面算同一件，例如"发布模型"和"该模型登顶榜单"）
- 不同公司、不同产品、不同事件一律分开
- 每个编号必须出现且只出现一次

只输出 JSON，不要解释：
{"groups": [[1,5],[2],[3],[4]]}

标题列表：
${list}`;

  let groups = null;
  for (let attempt = 0; attempt < 3 && !groups; attempt++) {
    try {
      const txt = await chat([{ role: "user", content: prompt }], { maxTokens: 1200 });
      const s = txt.indexOf("{");
      const e2 = txt.lastIndexOf("}");
      if (s < 0 || e2 < s) throw new Error("没有 JSON");
      const obj = JSON.parse(txt.slice(s, e2 + 1));
      const g = obj.groups;
      if (!Array.isArray(g)) throw new Error("groups 不是数组");
      // 校验：编号必须恰好覆盖 1..n 各一次
      const seen = new Set();
      let okAll = true;
      for (const arr of g) {
        if (!Array.isArray(arr)) { okAll = false; break; }
        for (const x of arr) {
          const k = Number(x);
          if (!Number.isInteger(k) || k < 1 || k > events.length || seen.has(k)) { okAll = false; break; }
          seen.add(k);
        }
        if (!okAll) break;
      }
      if (!okAll || seen.size !== events.length) throw new Error(`分组不完整 ${seen.size}/${events.length}`);
      groups = g;
    } catch (e) {
      console.error(`  归并第 ${attempt + 1} 次失败: ${String(e.message).slice(0, 80)}`);
      await sleep(1500);
    }
  }
  if (!groups) return events;

  const out = [];
  for (const arr of groups) {
    const list2 = arr.map((x) => events[Number(x) - 1]).filter(Boolean);
    if (!list2.length) continue;
    if (list2.length === 1) { out.push(list2[0]); continue; }
    list2.sort(finalSort);
    const lead = list2[0];
    const seen = new Set();
    const sources = [];
    for (const e of list2) for (const s of e.sources) {
      const k = s.url || `${s.handle}-${s.created_at}`;
      if (seen.has(k)) continue;
      seen.add(k);
      sources.push(s);
    }
    out.push({
      ...lead,
      importance: Math.max(...list2.map((x) => x.importance)),
      ai_related: list2.some((x) => x.ai_related),
      rumor: list2.every((x) => x.rumor),
      sources: sources.slice(0, 6),
      merged_from: (lead.merged_from ?? 1) + list2.length - 1,
    });
  }
  out.sort(finalSort);
  return out;
}

// ---------- 今日摘要 ----------
// 借鉴上游 dailyAnalysisPrompt 的思路：不是罗列条目，而是提炼趋势与影响。
async function makeDigest(events) {
  if (!events.length) return "";
  const list = events
    .slice(0, 24)
    .map((e, i) => `${i + 1}. [${e.category}/重要度${e.importance}] ${e.title_zh}`)
    .join("\n");
  const prompt = `你是资深 AI 行业分析师。下面是今天的 AI 日报事件清单。

请写一段 150–220 字的「今日摘要」，要求：
- 只提炼今天最值得关注的 3–5 件事，不要逐条罗列
- 说清「发生了什么 + 意味着什么」，点出趋势或竞争格局的变化
- 对关键公司名/模型名加**加粗**
- 客观，不吹捧，不预测股价，不编造原文没有的信息
- 只输出摘要正文，不要标题、不要 Markdown 代码块

事件清单：
${list}`;
  try {
    const txt = await chat([{ role: "user", content: prompt }], { maxTokens: 600 });
    return String(txt).trim().replace(/^```\w*\s*/i, "").replace(/```$/, "").trim();
  } catch (e) {
    console.error("今日摘要生成失败:", e.message);
    return "";
  }
}

// ---------- RSS ----------
/** B 站置顶评论单独成页（不混进主日报） */
function renderBiliHtml(report, items) {
  const groups = new Map();
  for (const it of items) {
    const c = it.company || "其他";
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c).push(it);
  }

  const sections = [...groups.entries()]
    .map(([company, list]) => {
      const rows = list
        .map((e) => {
          const s = e.sources?.[0] || {};
          const imgs = (s.media || []).filter((m) => m.kind === "image").slice(0, 2);
          const thumb = imgs.length
            ? `<div class="imgs">${imgs.map((m) => `<a class="lb" href="${proxyImg(m.src_url)}" data-src="${proxyImg(m.src_url)}"><img loading="lazy" src="${proxyImg(m.src_url)}" alt=""></a>`).join("")}</div>`
            : "";
          const link = s.url ? `<a class="src" href="${esc(s.url)}" target="_blank">@${esc(s.handle)} ↗</a>` : `<span class="src">B站置顶评论</span>`;
          // 匹配到的推文：把原文和中文译文都放出来（用户要求"有具体贴文的，肯定要放上贴文"）
          const quote = s.tweet_text
            ? `<div class="quote"><div class="qhead">原文 · @${esc(s.handle)}</div><div class="qbody">${esc(s.tweet_text)}</div>${
                s.tweet_zh && s.tweet_zh !== e.title_zh ? `<div class="qzh">${esc(s.tweet_zh)}</div>` : ""
              }</div>`
            : "";
          return `<li class="item"><div class="tx">${esc(e.title_zh)}</div>${quote}${thumb}<div class="meta">${link}</div></li>`;
        })
        .join("");
      return `<section class="grp"><h2>${esc(company)}</h2><ul>${rows}</ul></section>`;
    })
    .join("");

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>B站快讯 · ${esc(report.date)}</title>
<link rel="alternate" type="application/rss+xml" title="AI 日报 RSS" href="./feed.xml">
<style>
*{box-sizing:border-box}
body{margin:0;background:#f6f7f9;color:#16181d;font:16px/1.7 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
a{color:#2563eb;text-decoration:none}a:hover{text-decoration:underline}
.nav4{position:sticky;top:0;z-index:60;background:#fff;border-bottom:1px solid #e5e7eb}
.nav4-in{max-width:900px;margin:0 auto;padding:0 20px;display:flex;gap:4px;align-items:center;overflow-x:auto}
.nav4 .n{padding:11px 14px;font-size:14px;color:#4b5563;white-space:nowrap;border-bottom:2px solid transparent}
.nav4 .n.on{color:#2563eb;border-bottom-color:#2563eb;font-weight:600}
.nav4 .arc{margin-left:auto;font-size:12.5px;color:#9ca3af;padding:11px 6px}
.wrap{max-width:900px;margin:0 auto;padding:24px 20px 90px}
h1{font-size:24px;margin:0 0 6px}
.sub{color:#6b7280;font-size:13.5px;margin:0 0 26px}
.grp{margin:0 0 26px}
.grp h2{font-size:16px;margin:0 0 10px;padding-bottom:6px;border-bottom:2px solid #e5e7eb}
.grp ul{list-style:none;padding:0;margin:0}
.item{background:#fff;border:1px solid #e5e7eb;border-radius:11px;padding:12px 15px;margin:0 0 9px}
.tx{font-size:15px;line-height:1.65}
.imgs{display:flex;gap:7px;margin-top:8px}
.imgs img{width:110px;height:110px;object-fit:cover;border-radius:8px;border:1px solid #e5e7eb;cursor:zoom-in}
.meta{margin-top:6px;font-size:12px}
.src{color:#6b7280}
.quote{margin:9px 0 0;padding:9px 12px;background:#f8fafc;border-left:3px solid #cbd5e1;border-radius:6px}
.qhead{font-size:11.5px;color:#94a3b8;margin-bottom:4px}
.qbody{font-size:13.5px;color:#475569;white-space:pre-wrap;word-break:break-word}
.qzh{font-size:13.5px;color:#1f2937;margin-top:6px;padding-top:6px;border-top:1px dashed #e2e8f0;white-space:pre-wrap;word-break:break-word}
#lb{position:fixed;inset:0;background:rgba(10,12,16,.93);display:none;align-items:center;justify-content:center;z-index:999;padding:24px}
#lb.on{display:flex}#lb img{max-width:94vw;max-height:88vh;object-fit:contain;border-radius:8px}
#lb .close{position:absolute;top:14px;right:22px;color:#fff;font-size:36px;cursor:pointer}
</style>
<nav class="nav4"><div class="nav4-in">
  <a class="n" href="./">今天的日报</a>
  <a class="n" href="./live.html">实时快讯</a>
  <a class="n" href="./raw.html">原始推文</a>
  <a class="n" href="./zh.html">只看中文</a>
  <a class="n on" href="./bili.html">B站快讯</a>
  <a class="arc" href="./archive.html">历史日报 →</a>
</div></nav>
<div class="wrap">
  <h1>B站快讯 · ${esc(report.date)}</h1>
  <p class="sub">来源：${items.length} 条 B 站 AI 日报类 UP 主当天视频的置顶评论 · 已与 X 原文交叉核对 · 与日报分开呈现</p>
  ${sections}
</div>
<div id="lb"><span class="close">×</span><img id="lbimg" alt=""></div>
<script>
document.addEventListener("click",function(e){
  if(e.target.tagName==="IMG"&&e.target.dataset.src){document.getElementById("lbimg").src=e.target.dataset.src;document.getElementById("lb").classList.add("on");}
  if(e.target.closest && e.target.closest("#lb")){document.getElementById("lb").classList.remove("on");document.getElementById("lbimg").src="";}
});
</script></html>`;
}

function renderRss(report, baseUrl) {
  // RSS 要能带图文：description 放纯文本，content:encoded 放 HTML（含 <img>），
  // 再补 enclosure / media:content 兼容各类阅读器（Feedly、Inoreader、Reeder、FreshRSS…）。
  const pickImages = (e) => {
    const out = [];
    for (const s of e.sources || []) {
      for (const m of s.media || []) {
        if (!m.src_url) continue;
        if (m.kind === "image" || m.kind === "thumb") out.push(m.src_url);
        if (out.length >= 3) return out;
      }
    }
    return out;
  };

  const items = report.events
    .map((e) => {
      const lead = e.sources[0] || {};
      const imgs = pickImages(e);
      const pub = lead.created_at ? new Date(lead.created_at * 1000).toUTCString() : new Date().toUTCString();

      const desc = [
        e.title_zh,
        "",
        ...e.sources.slice(0, 3).map((s) => `@${s.handle}：${s.summary || ""}`),
        lead.url ? `\n原文：${lead.url}` : "",
      ].join("\n");

      const html = [
        `<h2>${esc(e.title_zh)}</h2>`,
        ...imgs.map((u) => `<p><img src="${esc(proxyImg(u))}" alt="" style="max-width:100%"></p>`),
        ...e.sources.slice(0, 4).map(
          (s) =>
            `<p><strong>@${esc(s.handle)}</strong>${s.zh ? `<br>${esc(s.zh)}` : ""}${
              s.url ? `<br><a href="${esc(s.url)}">原文</a>` : ""
            }</p>`
        ),
      ].join("\n");

      const enc = imgs[0]
        ? `\n      <enclosure url="${esc(imgs[0])}" type="image/jpeg" length="0"/>` +
          imgs.map((u) => `\n      <media:content url="${esc(u)}" medium="image"/>`).join("")
        : "";

      return `    <item>
      <title>${esc(e.title_zh)}</title>
      <link>${esc(lead.url || baseUrl)}</link>
      <guid isPermaLink="false">${esc(report.date)}-${esc(e.event_key)}</guid>
      <pubDate>${pub}</pubDate>
      <category>${esc(e.category)}</category>
      <description>${esc(desc)}</description>
      <content:encoded><![CDATA[${html}]]></content:encoded>${enc}
    </item>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
     xmlns:content="http://purl.org/rss/1.0/modules/content/"
     xmlns:media="http://search.yahoo.com/mrss/"
     xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>AI 日报 · X 实时监控</title>
  <link>${esc(baseUrl)}</link>
  <atom:link href="${esc(baseUrl)}feed.xml" rel="self" type="application/rss+xml"/>
  <description>AI 日报 X 实时监控采集 · ${esc(report.date)} · ${report.events.length} 个事件</description>
  <language>zh-cn</language>
  <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items}
</channel></rss>`;
}

// ---------- 图文 HTML ----------
/** 统一按北京时间显示（之前用 toISOString 显示的是 UTC，导致 12-04 00:00(CST) 显示成 12-03 16:00） */// 图片代理：pbs.twimg.com 在国内被墙，统一改走 Worker 的 /img?u=... （Worker 取回后缓存 30 天）
const IMG_PROXY_BASE = process.env.IMG_PROXY_BASE || "https://ai-xmon-b-0.aixmon-b352.workers.dev";
function proxyImg(u) {
  if (!u || typeof u !== "string") return u;
  if (!/^https?:\/\//i.test(u)) return u;
  // 已经是代理地址就不重复包
  if (u.startsWith(IMG_PROXY_BASE)) return u;
  // 已经在 R2 上的图（国内可访问）直接用，不要再套一层代理
  if (/\.r2\.dev\//i.test(u) || /r2\.cloudflarestorage\.com/i.test(u)) return u;
  return `${IMG_PROXY_BASE}/img?u=${encodeURIComponent(u)}`;
}

function fmtCST(ts, withSeconds = false) {
  const d = new Date((Number(ts) || 0) * 1000 + 8 * 3600 * 1000);
  const s = d.toISOString().replace("T", " ");
  return withSeconds ? s.slice(0, 19) + " (UTC+8)" : s.slice(0, 16);
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function renderHtml(report) {
  const CATS = ["发布", "融资", "研究", "产品", "生态", "观点", "其他"];
  // 按分类统计，用于目录分组和筛选按钮
  const catCount = {};
  for (const e of report.events) catCount[e.category] = (catCount[e.category] ?? 0) + 1;
  const activeCats = CATS.filter((c) => catCount[c]);

  const cards = report.events
    .map((e, i) => {
      const srcs = e.sources
        .map((s) => {
          const imgs = (s.media || []).filter((m) => m.kind === "image");
          const vids = (s.media || []).filter((m) => m.kind === "video");
          const mediaHtml = imgs.length
            ? `<div class="imgs">${imgs
                .map((m) => {
                  const u = mediaUrl(s, m);
                  return `<a class="lb" href="${proxyImg(u)}" data-src="${proxyImg(u)}"><img loading="lazy" src="${proxyImg(u)}" alt=""></a>`;
                })
                .join("")}</div>`
            : "";
          const vidHtml = vids.length
            ? `<div class="vids">${vids.map((v) => `<a href="${mediaUrl(s, v)}" target="_blank">▶ 视频</a>`).join("")}</div>`
            : "";
          const m = s.metrics || {};
          return `<div class="src">
            <div class="src-head"><a href="${esc(s.url)}" target="_blank">@${esc(s.handle)}</a>
              <span class="tier">${esc(s.tier)}</span>
              <span class="time">${fmtCST(s.created_at)}</span></div>
            ${s.zh ? `<p class="zh">${esc(s.zh)}</p>` : ""}
            <p class="sum">${esc(s.summary)}</p>
            ${mediaHtml}${vidHtml}
            <div class="meta">赞 ${m.likes ?? "-"} · 转 ${m.reposts ?? "-"} · 评 ${m.replies ?? "-"} · 阅 ${m.views ?? "-"}</div>
          </div>`;
        })
        .join("");
      return `<article class="card" id="e${i + 1}" data-cat="${esc(e.category)}" data-imp="${e.importance}">
        <header><span class="rank">${i + 1}</span>
          <h2><a class="anchor" href="#e${i + 1}">${esc(e.title_zh)}</a></h2></header>
        <div class="tags"><span class="cat">${esc(e.category)}</span>
          <span class="imp imp-${e.importance}">重要度 ${e.importance}/5</span>
          ${e.rumor ? '<span class="rumor">未经证实</span>' : ""}</div>
        ${srcs}
      </article>`;
    })
    .join("\n");

  // 目录：按分类分组
  const toc = activeCats
    .map((c) => {
      const items = report.events
        .map((e, i) => ({ e, i }))
        .filter(({ e }) => e.category === c)
        .map(({ e, i }) => `<a class="toc-item" href="#e${i + 1}" data-cat="${esc(c)}"><b>${i + 1}</b>${esc(e.title_zh)}</a>`)
        .join("");
      return `<div class="toc-group" data-cat="${esc(c)}"><div class="toc-head">${esc(c)} <span>${catCount[c]}</span></div>${items}</div>`;
    })
    .join("");

  const chips = activeCats
    .map((c) => `<button class="chip" data-cat="${esc(c)}">${esc(c)} <span>${catCount[c]}</span></button>`)
    .join("");

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 日报 · ${esc(report.date)}</title>
<style>
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:#f6f7f9;color:#16181d;font:16px/1.65 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
a{color:inherit}
/* 顶栏 */
.nav4{position:sticky;top:0;z-index:60;background:#fff;border-bottom:1px solid #e5e7eb}
.nav4-in{max-width:1200px;margin:0 auto;padding:0 20px;display:flex;gap:4px;align-items:center;overflow-x:auto}
.nav4 .n{padding:11px 14px;font-size:14px;color:#4b5563;text-decoration:none;white-space:nowrap;border-bottom:2px solid transparent}
.nav4 .n:hover{color:#111827}
.nav4 .n.on{color:#2563eb;border-bottom-color:#2563eb;font-weight:600}
.nav4 .arc{margin-left:auto;font-size:12.5px;color:#9ca3af;padding:11px 6px;text-decoration:none;white-space:nowrap}
.topbar{position:sticky;top:44px;z-index:50;background:rgba(255,255,255,.92);backdrop-filter:blur(8px);border-bottom:1px solid #e5e7eb}
.topbar-in{max-width:1180px;margin:0 auto;padding:12px 20px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.brand{font-weight:700;font-size:17px;white-space:nowrap}
.brand span{color:#2563eb}
.stats{color:#6b7280;font-size:13px}
.tk{background:#f0fdf4;color:#166534;border:1px solid #bbf7d0;border-radius:999px;padding:1px 8px;font-size:12px;white-space:nowrap}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}
.chip{border:1px solid #e5e7eb;background:#fff;border-radius:999px;padding:3px 10px;font-size:12px;color:#374151;cursor:pointer;transition:.15s}
.chip:hover{border-color:#93c5fd}
.chip.on{background:#2563eb;border-color:#2563eb;color:#fff}
.chip span{opacity:1;font-size:12px;color:#4b5563}
/* 布局 */
.layout{max-width:1180px;margin:0 auto;padding:24px 20px 80px;display:grid;grid-template-columns:268px 1fr;gap:28px;align-items:start}
/* 目录 */
.toc{position:sticky;top:72px;max-height:calc(100vh - 100px);overflow:auto;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:16px 14px;font-size:13px}
.toc-title{font-weight:700;font-size:14px;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center}
.toc-title a{font-size:12px;color:#6b7280;text-decoration:none;font-weight:400;padding:6px 8px;display:inline-block;min-height:24px}
.toc-group{margin-bottom:14px}
.toc-head{font-size:12px;color:#6b7280;letter-spacing:.04em;margin-bottom:6px;display:flex;justify-content:space-between}
.toc-item{display:block;padding:5px 6px;border-radius:7px;color:#374151;text-decoration:none;line-height:1.45;margin-bottom:1px}
.toc-item:hover{background:#eff6ff;color:#1d4ed8}
.toc-item b{display:inline-block;min-width:20px;color:#6b7280;font-weight:600}
.toc-item.on{background:#eff6ff;color:#1d4ed8}
.toc-item.on b{color:#2563eb}
/* 正文 */
main{min-width:0}
h1{font-size:28px;margin:0 0 6px}
.sub{color:#6b7280;font-size:13px;margin-bottom:22px}
.rawlink{display:inline-block;margin-top:6px;font-size:12.5px;color:#1d4ed8;background:#eff6ff;border:1px solid #bfdbfe;border-radius:999px;padding:2px 10px}
.digest{background:linear-gradient(135deg,#eff6ff,#f5f3ff);border:1px solid #dbeafe;border-radius:14px;padding:18px 22px;margin:0 0 22px;font-size:15px;line-height:1.85;color:#1f2937;max-width:46em;overflow-wrap:anywhere}
.digest-h{font-size:12px;font-weight:700;letter-spacing:.08em;color:#2563eb;margin-bottom:8px}
.digest b{color:#111827}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:22px 24px;margin:0 0 18px;scroll-margin-top:80px}
.card.hide{display:none}
.card header{display:flex;gap:12px;align-items:flex-start}
.rank{flex:0 0 30px;height:30px;border-radius:8px;background:#111827;color:#fff;display:grid;place-items:center;font-size:14px;font-weight:600}
h2{font-size:18px;line-height:1.45;margin:0}
.anchor{text-decoration:none;color:inherit}
.anchor:hover{color:#2563eb}
.tags{margin:10px 0 14px;display:flex;gap:8px;flex-wrap:wrap}
.tags span{font-size:12px;padding:2px 9px;border-radius:999px;background:#f3f4f6;color:#374151}
.imp-5{background:#fee2e2!important;color:#991b1b!important}
.imp-4{background:#ffedd5!important;color:#9a3412!important}
.rumor{background:#fef3c7!important;color:#92400e!important}
.src{border-top:1px solid #f0f1f3;padding:13px 0 5px}
.src:first-of-type{border-top:none}
.src-head{display:flex;gap:10px;align-items:center;font-size:14px;margin-bottom:5px;flex-wrap:wrap}
.src-head a{color:#2563eb;text-decoration:none;font-weight:600;padding:3px 0;display:inline-block;min-height:24px;line-height:18px}
.tier{font-size:12px;background:#eef2ff;color:#3730a3;padding:2px 8px;border-radius:999px;line-height:20px}
.time{color:#6b7280;font-size:12px}
.zh{margin:5px 0;font-size:15px;max-width:43em;overflow-wrap:anywhere;word-break:break-word}
.sum{margin:3px 0;color:#4b5563;font-size:14px;max-width:44em;overflow-wrap:anywhere}
.imgs{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px;margin:10px 0}
.imgs img{width:100%;height:170px;object-fit:cover;border-radius:10px;border:1px solid #e5e7eb;display:block;transition:transform .15s}
.lb{cursor:zoom-in;display:block;line-height:0}
.lb:hover img{transform:scale(1.03)}
/* 站内灯箱：点图片原地放大，不跳新页面 */
#lb{position:fixed;inset:0;background:rgba(10,12,16,.93);display:none;align-items:center;justify-content:center;z-index:999;padding:24px}
#lb.on{display:flex}
#lb img{max-width:94vw;max-height:88vh;object-fit:contain;border-radius:8px;box-shadow:0 24px 70px rgba(0,0,0,.55)}
#lb .close{position:absolute;top:14px;right:22px;color:#fff;font-size:36px;line-height:1;cursor:pointer;opacity:.85}
#lb .close:hover{opacity:1}
#lb .nav{position:absolute;top:50%;transform:translateY(-50%);color:#fff;font-size:46px;cursor:pointer;padding:8px 18px;opacity:.55;user-select:none}
#lb .nav:hover{opacity:1}
#lb .prev{left:6px} #lb .next{right:6px}
#lb .cnt{position:absolute;bottom:16px;left:50%;transform:translateX(-50%);color:#cbd5e1;font-size:13px}
.vids a{display:inline-block;margin:6px 8px 0 0;font-size:13px;color:#2563eb;padding:5px 10px;border:1px solid #dbeafe;border-radius:8px;min-height:30px;line-height:20px}
.meta{color:#6b7280;font-size:12px;margin-top:6px}
footer{color:#6b7280;font-size:12px;text-align:center;margin-top:28px}
.backtop{position:fixed;right:24px;bottom:24px;width:42px;height:42px;border-radius:50%;background:#111827;color:#fff;display:grid;place-items:center;text-decoration:none;box-shadow:0 4px 14px rgba(0,0,0,.18);font-size:18px;z-index:60}
/* 移动端：目录折叠 */
@media(max-width:900px){
  .layout{grid-template-columns:1fr;padding-top:16px}
  .toc{position:static;max-height:none;order:-1}
  .toc-body{display:none}
  .toc.open .toc-body{display:block}
  .toc-title{cursor:pointer;margin:0}
  .imgs img{height:150px}
}
</style>
<nav class="nav4"><div class="nav4-in">
  <a class="n on" href="./">今天的日报</a>
  <a class="n" href="./live.html">实时快讯</a>
  <a class="n" href="./raw.html">原始推文</a>
  <a class="n" href="./zh.html">只看中文</a>
  <a class="n" href="./bili.html">B站快讯</a>
  <a class="arc" href="./archive.html">历史日报 →</a>
</div></nav>
<div class="topbar"><div class="topbar-in">
  <div class="brand">AI 日报 · <span>${esc(report.date)}</span></div>
  <div class="stats">${report.stats.events} 个事件 · ${report.stats.rows} 条推文 · <span class="tk">本次 ${(report.stats.tokens?.total ?? 0).toLocaleString()} tokens</span></div>
  <div class="chips">${chips}<button class="chip" data-cat="__all">全部</button></div>
</div></div>

<div class="layout">
  <aside class="toc" id="toc">
    <div class="toc-title" onclick="document.getElementById('toc').classList.toggle('open')">
      <span>目录</span><a href="#" onclick="event.stopPropagation();window.scrollTo({top:0});return false">↑ 顶部</a>
    </div>
    <div class="toc-body">${toc}</div>
  </aside>
  <main>
    <h1>AI 日报 · ${esc(report.date)}</h1>
    <div class="sub">采集窗口 ${esc(report.window.start_iso)} → ${esc(report.window.end_iso)}（UTC+${TZ_OFFSET}）<br>
    入库 ${report.stats.rows} 条推文 · 初筛保留 ${report.stats.prefiltered} 条 · 剔除噪音 ${report.stats.noise_dropped || 0} 个 · 收录 ${report.stats.events} 个事件<br><a class="rawlink" href="https://ai-xmon-0.352388732.workers.dev/raw?date=${report.date}" target="_blank">查看全部 ${report.stats.rows} 条原始推文（未筛选）→</a></div>
    ${report.digest ? `<div class="digest"><div class="digest-h">今日摘要</div>${report.digest.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>")}</div>` : ""}
    ${cards}
    <footer>由 ai-daily-xmon 自动生成 · 图片来源 X，已归档至 Cloudflare R2</footer>
  </main>
</div>
<a class="backtop" href="#" title="回到顶部">↑</a>
<div id="lb"><span class="close" title="关闭 (Esc)">×</span><span class="nav prev" title="上一张 (←)">‹</span><img id="lbimg" alt=""><span class="nav next" title="下一张 (→)">›</span><div class="cnt" id="lbcnt"></div></div>
<script>
(function(){
  var chips = document.querySelectorAll('.chip');
  var cards = document.querySelectorAll('.card');
  var tocItems = document.querySelectorAll('.toc-item');
  var tocGroups = document.querySelectorAll('.toc-group');
  function apply(cat){
    cards.forEach(function(c){ c.classList.toggle('hide', cat!=='__all' && c.dataset.cat!==cat); });
    tocItems.forEach(function(t){ t.style.display = (cat==='__all'||t.dataset.cat===cat)?'':'none'; });
    tocGroups.forEach(function(g){ g.style.display = (cat==='__all'||g.dataset.cat===cat)?'':'none'; });
    chips.forEach(function(b){ b.classList.toggle('on', b.dataset.cat===cat); });
  }
  chips.forEach(function(b){ b.addEventListener('click', function(){ apply(b.dataset.cat); }); });

  var obs = new IntersectionObserver(function(es){
    es.forEach(function(en){
      if(en.isIntersecting){
        tocItems.forEach(function(t){ t.classList.toggle('on', t.getAttribute('href')==='#'+en.target.id); });
      }
    });
  }, {rootMargin:'-80px 0px -70% 0px'});
  cards.forEach(function(c){ obs.observe(c); });

  // ---- 站内灯箱 ----
  var links = Array.prototype.slice.call(document.querySelectorAll('a.lb'));
  var lb = document.getElementById('lb');
  var lbimg = document.getElementById('lbimg');
  var lbcnt = document.getElementById('lbcnt');
  var cur = 0;
  function show(i){
    if(!links.length) return;
    cur = (i + links.length) % links.length;
    lbimg.src = links[cur].getAttribute('data-src') || links[cur].href;
    lbcnt.textContent = (cur+1) + ' / ' + links.length;
    lb.classList.add('on');
    document.body.style.overflow = 'hidden';
  }
  function hide(){
    lb.classList.remove('on');
    lbimg.src = '';
    document.body.style.overflow = '';
  }
  links.forEach(function(a, i){
    a.addEventListener('click', function(e){ e.preventDefault(); show(i); });
  });
  lb.querySelector('.close').addEventListener('click', hide);
  lb.querySelector('.prev').addEventListener('click', function(e){ e.stopPropagation(); show(cur-1); });
  lb.querySelector('.next').addEventListener('click', function(e){ e.stopPropagation(); show(cur+1); });
  // 点灯箱任意位置都关闭（上一张/下一张按钮已 stopPropagation）。之前只判 e.target===lb，图一大就没有空白可点。
  lb.addEventListener('click', function(){ hide(); });
  document.addEventListener('keydown', function(e){
    if(!lb.classList.contains('on')) return;
    if(e.key === 'Escape') hide();
    else if(e.key === 'ArrowLeft') show(cur-1);
    else if(e.key === 'ArrowRight') show(cur+1);
  });
})();
</script>
</html>`;
}

// ---------- main ----------
// --render-only：不跑采集和模型，直接用已有的 YYYY-MM-DD.json 重新渲染 html/md/xml。
// 调样式时用这个，几十毫秒出结果。
if (has("render-only")) {
  const jf = path.join(OUT_DIR, `${DAY}.json`);
  if (!fs.existsSync(jf)) { console.error(`找不到 ${jf}`); process.exit(1); }
  const rpt = JSON.parse(fs.readFileSync(jf, "utf8"));
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, `${DAY}.md`), renderMarkdown(rpt));
  fs.writeFileSync(path.join(OUT_DIR, `${DAY}.html`), renderHtml(rpt));
  fs.writeFileSync(path.join(OUT_DIR, `${DAY}.xml`), renderRss(rpt, `https://siweimidu.github.io/ai-daily-xmon/${DAY}.html`));
  if (rpt.bili_items?.length) {
    fs.writeFileSync(path.join(OUT_DIR, `bili-${DAY}.html`), renderBiliHtml(rpt, rpt.bili_items));
  }
  console.log(`已重渲染 ${DAY}（${rpt.events.length} 个事件${rpt.bili_items?.length ? ` + B站 ${rpt.bili_items.length} 条` : ""}）`);
  process.exit(0);
}

const range = dayRange(DAY);
console.log(`日报日期 ${DAY}（UTC+${TZ_OFFSET}），窗口 ${range[0]} → ${range[1]}`);


const rows = USE_LOCAL ? await loadLocal(range) : await loadRemote(range);
console.log(`取回 ${rows.length} 条推文`);

const filteredAll = prefilter(rows);
// 按「档位 + 互动 + 关键词命中数」排序后取前 N 条喂给模型。
// 不设上限的话热门日能到 300+ 条，token 会翻几倍；180 条足够覆盖当天重点。
const MAX_CANDIDATES = Number(process.env.MAX_CANDIDATES || 100);
const MAX_PER_HANDLE = Number(process.env.MAX_PER_HANDLE || 6);
const tierRank = { S: 0, A: 1, B: 2, C: 3 };
const kwCount = (r) => {
  const t = String(r.text || "").toLowerCase();
  return (RULES.keywords || []).reduce((n, k) => (k && t.includes(String(k).toLowerCase()) ? n + 1 : n), 0);
};
const eng = (r) => {
  try {
    const m = JSON.parse(r.metrics_json || "{}");
    return (m.likes ?? 0) + (m.reposts ?? 0) * 3;
  } catch { return 0; }
};

// 每个账号最多取 6 条：@marionawfal 一天 268 条、@rainmaker1973 137 条，
// 不限制的话它们会占满候选池，既吃 token 又把真正重要的发布挤掉。
const perHandle = new Map();
const filtered = [];
for (const r of filteredAll
  .slice()
  .sort((a, b) => (tierRank[a.tier] ?? 9) - (tierRank[b.tier] ?? 9) || kwCount(b) - kwCount(a) || eng(b) - eng(a))) {
  const k = String(r.handle || "").toLowerCase();
  const n = perHandle.get(k) ?? 0;
  if (n >= MAX_PER_HANDLE) continue;
  perHandle.set(k, n + 1);
  filtered.push(r);
  if (filtered.length >= MAX_CANDIDATES) break;
}

console.log(`规则初筛保留 ${filteredAll.length} 条 → 限每账号 ${MAX_PER_HANDLE} 条后取 ${filtered.length} 条送模型`);

const enriched = NO_LLM
  ? filtered.map((r) => ({
      ...r,
      ai_related: true,
      zh: null,
      summary: String(r.text).replace(/\s+/g, " ").slice(0, 120),
      category: "其他",
      importance: r.keyword_hit ? 3 : 2,
      event_key: `${r.handle}-${r.id}`,
      rumor: false,
      enriched: false,
    }))
  : await enrich(filtered);
if (NO_LLM) console.log("（--no-llm 或未配 LLM_API_KEY：跳过模型加工）");

// 爆料号强制归类，不依赖模型判断（模型对中文爆料经常归成「观点/其他」）
for (const x of enriched) {
  if (NO_FILTER_HANDLES.has(String(x.handle || "").toLowerCase())) x.category = "爆料";
}

// 把模型翻好的中文写回 D1 的 tweets.zh，这样 /raw 和 /live 也能看到中文，
// 不用为同一条推文重复付费翻译。失败不影响出报。
if (!NO_LLM) {
  const pairs = enriched.filter((x) => x.zh && x.id).map((x) => [String(x.id), x.zh]);
  if (pairs.length) {
    const esc = (s) => String(s).replace(/'/g, "''");
    const cases = pairs.map(([id, zh]) => `WHEN '${esc(id)}' THEN '${esc(zh)}'`).join(" ");
    const ids = pairs.map(([id]) => `'${esc(id)}'`).join(",");
    try {
      const r = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/d1/database/${process.env.CF_D1_DATABASE_ID}/query`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${process.env.CF_API_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ sql: `UPDATE tweets SET zh = CASE id ${cases} END WHERE id IN (${ids}) AND zh IS NULL` }),
        }
      );
      const j = await r.json();
      console.log(`译文写回 D1：${pairs.length} 条 ${j.success ? "成功" : "失败 " + JSON.stringify(j.errors).slice(0, 120)}`);
    } catch (e) {
      console.log(`译文写回 D1 失败：${e.message}`);
    }
  }
}

// 第三层：成稿过滤。
// 模型会把个人动态判成 ai_related=false / importance 1-2（实测能到 37%），
// 这些不进日报；再按重要度和来源数截断，保证日报长度可控。
const MIN_IMPORTANCE = Number(process.env.MIN_IMPORTANCE || 3);
const MAX_EVENTS = Number(process.env.MAX_EVENTS || 40);

const allEvents = cluster(enriched);
const relevant = allEvents.filter((e) => e.ai_related !== false && e.importance >= MIN_IMPORTANCE);
const noiseDropped = allEvents.length - relevant.length;
const mergedEvents = mergeByModel(relevant);
const mergeSaved = relevant.length - mergedEvents.length;
console.log(`聚类 ${allEvents.length} → 剔除噪音 ${noiseDropped} → 同型号合并省 ${mergeSaved}`);
const llmMerged = NO_LLM || mergedEvents.length < 2 ? mergedEvents : await dedupeByLLM(mergedEvents);
const llmMergeSaved = mergedEvents.length - llmMerged.length;
if (llmMergeSaved > 0) console.log(`LLM 二次归并再省 ${llmMergeSaved} 条`);
const events = llmMerged.slice(0, MAX_EVENTS);
console.log(`最终收录 ${events.length} 个事件（重要度≥${MIN_IMPORTANCE}）`);

const index = loadPublishedIndex();
const { fresh, dropped } = dedupeAcrossDays(events, index);

// ── 合并 B 站置顶评论清单 ────────────────────────────────────────
// 技能先抓 B 站 UP 主当天视频的置顶评论 → out/latest.md（按公司分组）
// → scripts/bili-pins.mjs 解析并与 X 库匹配 → report/out/bili-<date>.json
// 这里把清单并入日报，类目「快讯」，有匹配到 X 原文的带链接和配图。
const MAX_BILI = Number(process.env.MAX_BILI || 200);
let biliEvents = [];
{
  const biliPath = path.join(OUT_DIR, `bili-${DAY}.json`);
  if (fs.existsSync(biliPath)) {
    try {
      const bj = JSON.parse(fs.readFileSync(biliPath, "utf8"));
      const list = (bj.items || []).filter((x) => x.text && x.text.length >= 8);
      // 按公司首次出现顺序给重要度：越靠前越重要
      const order = new Map();
      for (const it of list) {
        const c = it.company || "其他";
        if (!order.has(c)) order.set(c, order.size);
      }
      const impOf = (c) => {
        const i = order.get(c || "其他") ?? 99;
        if (i < 5) return 5;
        if (i < 15) return 4;
        return 3;
      };
      biliEvents = list.slice(0, MAX_BILI).map((it, n) => {
        const t = it.tweet;
        const media = (t?.images || []).map((u, i) => ({ kind: "image", idx: i, src_url: u, ext: "jpg" }));
        return {
          event_key: `bili-${n}-${String(it.text).slice(0, 12)}`,
          title_zh: it.text,
          category: "快讯",
          importance: impOf(it.company),
          ai_related: true,
          rumor: false,
          merged_from: 1,
          from_bilibili: true,
          company: it.company || "",
          sources: [
            {
              id: t?.id || `bili-${n}`,
              handle: t?.handle || "B站置顶评论",
              monitored: t?.handle || "",
              tier: t ? "X" : "BILI",
              url: t?.url || "",
              created_at: t?.created_at || Math.floor(Date.now() / 1000),
              zh: it.text,
              summary: it.text,
              tweet_text: t?.text || "",
              tweet_zh: t?.zh || "",
              metrics: {},
              media,
              quoted: null,
            },
          ],
        };
      });
      console.log(`并入 B 站置顶评论 ${biliEvents.length} 条（匹配到 X 原文 ${list.filter((x) => x.matched).length} 条）`);
    } catch (e) {
      console.warn("读取 B 站清单失败：", e.message);
    }
  }
}
let finalEvents = fresh;
if (biliEvents.length) {
  // 关键：B 站快讯**不混进主日报**。主日报保持原来的精华（30-40 条），
  // B 站清单单独存 report.bili_items，渲染成独立页面（bili-<date>.html）。
  // 之前把 173 条混进主列表，把精华全淹了、目录也被撑爆。
  console.log(`B 站快讯 ${biliEvents.length} 条，单独成页（不并入主列表）`);
}


console.log("生成今日摘要…");
const digest = NO_LLM ? "" : await makeDigest(finalEvents);

const report = {
  date: DAY,
  digest,
  generated_at: new Date().toISOString(),
  window: {
    start: range[0],
    end: range[1],
    start_iso: new Date(range[0] * 1000).toISOString(),
    end_iso: new Date(range[1] * 1000).toISOString(),
  },
  stats: {
    rows: rows.length,
    prefiltered: filtered.length,
    clustered: allEvents.length,
    noise_dropped: noiseDropped,
    merge_saved: mergeSaved + llmMergeSaved,
    events: finalEvents.length,
    deduped: dropped.length,
    llm_enriched: enriched.filter((x) => x.enriched).length,
    tokens: { ...TOKEN_USAGE },
  },
  events: finalEvents,
  bili_items: biliEvents,
  dropped,
};

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, `${DAY}.json`), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(OUT_DIR, `${DAY}.md`), renderMarkdown(report));
fs.writeFileSync(path.join(OUT_DIR, `${DAY}.html`), renderHtml(report));
fs.writeFileSync(path.join(OUT_DIR, `${DAY}.xml`), renderRss(report, `https://siweimidu.github.io/ai-daily-xmon/${DAY}.html`));
if (biliEvents.length) {
  fs.writeFileSync(path.join(OUT_DIR, `bili-${DAY}.html`), renderBiliHtml(report, biliEvents));
  console.log(`B 站快讯页：report/out/bili-${DAY}.html（${biliEvents.length} 条）`);
}
fs.writeFileSync(path.join(OUT_DIR, "index.json"), JSON.stringify(updateIndex(index, fresh), null, 2));

console.log(`\n输出 report/out/${DAY}.{json,md,html,xml}`);
console.log(`事件 ${fresh.length} 个（重要度 5 的 ${fresh.filter((e) => e.importance === 5).length} 个，未经证实 ${fresh.filter((e) => e.rumor).length} 个）`);
for (const e of fresh.slice(0, 8)) console.log(`  [${e.importance}] ${e.title_zh}  ← ${e.sources.map((s) => "@" + s.handle).join(",")}`);
