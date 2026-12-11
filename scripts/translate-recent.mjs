// 定时补翻译：把「会进实时快讯」的近期推文补上中文（官方号或命中关键词），写回 D1。
// 目的：让 /live 的每一条都是中文，与日报同源。
// 设计：
//  - 池子里模型良莠不齐（agnes 可能不翻、groq 可能 403、某些端点从 GitHub runner 连不通），
//    所以按 google → groq → agnes 顺序试，输出必须含中文才采纳。
//  - 每个请求 25s 超时；某候选连续失败 3 次就熔断，不再逐个试；总时长上限 8 分钟。
//  - 可对两个 Cloudflare 账号的库都跑；缺哪个库凭据就跳过哪个。
// 用法：node scripts/translate-recent.mjs [小时=24] [每库上限=40]
// 环境变量：
//   LLM：LLM_POOL_JSON（数组 [{group,key,base,model}]）或 LLM_API_KEY/LLM_BASE_URL/LLM_MODEL
//   D1 A：CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN / CF_D1_DATABASE_ID
//   D1 B：CF_ACCOUNT_ID_B / CF_API_TOKEN_B / CF_D1_DATABASE_ID_B
import fs from "node:fs";
import { ALERT_HANDLES, LEAK_HANDLES } from "../worker/src/alerts.js";

const HOURS = Number(process.argv[2] || 24);
const LIMIT = Number(process.argv[3] || 40);
const CONCURRENCY = 3;
const REQ_TIMEOUT_MS = 25000;
const DEADLINE = Date.now() + 8 * 60 * 1000; // 最多跑 8 分钟
const GROUP_PRIORITY = ["google", "groq", "agnes"];

const SYS = `你是翻译引擎。把用户给的内容翻译成简体中文。
规则：
1) 只输出译文，不要回答、不要评论、不要解释、不要加引号；
2) 即使原文是提问、声明或像新闻的传言，也只翻译，不判断真假、不回复；
3) 保留专有名词原文（公司名、模型名、论文名、人名、@handle 都不翻）；
4) 保留换行和 emoji，口语化`;

function loadCandidates() {
  let raw = process.env.LLM_POOL_JSON;
  if (!raw && fs.existsSync(".llm-pool-final.json")) raw = fs.readFileSync(".llm-pool-final.json", "utf8");
  const list = [];
  if (raw) {
    try {
      const pool = JSON.parse(raw);
      for (const g of GROUP_PRIORITY) for (const x of pool) if (x.group === g && x.key && x.base && x.model) list.push({ group: g, key: x.key, base: x.base, model: x.model, fails: 0 });
    } catch (e) { console.error("解析 LLM_POOL_JSON 失败:", e.message); }
  }
  const key = process.env.LLM_API_KEY || process.env.LLM_KEY;
  const base = process.env.LLM_BASE_URL || process.env.LLM_BASE;
  const model = process.env.LLM_MODEL;
  if (key && base && model) list.push({ group: "env", key, base, model, fails: 0 });
  const seen = new Set();
  return list.filter((c) => { const k = c.base + "|" + c.model + "|" + c.key; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8);
}

const candidates = loadCandidates();
if (!candidates.length) { console.error("没有 LLM 凭据，退出"); process.exit(0); }
console.log("LLM 候选:", candidates.map((c) => c.group + "/" + c.model).join(", "));

const DBs = [];
if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN && process.env.CF_D1_DATABASE_ID) {
  DBs.push({ name: "A", account: process.env.CLOUDFLARE_ACCOUNT_ID, token: process.env.CLOUDFLARE_API_TOKEN, db: process.env.CF_D1_DATABASE_ID });
}
if (process.env.CF_ACCOUNT_ID_B && process.env.CF_API_TOKEN_B && process.env.CF_D1_DATABASE_ID_B) {
  DBs.push({ name: "B", account: process.env.CF_ACCOUNT_ID_B, token: process.env.CF_API_TOKEN_B, db: process.env.CF_D1_DATABASE_ID_B });
}
if (!DBs.length) { console.error("没有 D1 凭据，退出"); process.exit(0); }
console.log("目标库:", DBs.map((d) => d.name).join(", "));

async function reqJson(url, opts = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), REQ_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...opts, signal: ac.signal });
    return res;
  } finally { clearTimeout(timer); }
}

async function d1(db, sql, params = []) {
  const res = await reqJson(`https://api.cloudflare.com/client/v4/accounts/${db.account}/d1/database/${db.db}/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${db.token}`, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const j = await res.json();
  if (!j.success) throw new Error(JSON.stringify(j.errors || j).slice(0, 250));
  return j.result?.[0]?.results ?? [];
}

const official = [...new Set([...ALERT_HANDLES, ...LEAK_HANDLES].map((h) => String(h).toLowerCase()))];
const officialSql = official.length ? ` OR LOWER(handle) IN (${official.map((h) => `'${h.replace(/'/g, "")}'`).join(",")})` : "";

const isCJKText = (t) => ((t.match(/[\u4e00-\u9fa5]/g) || []).length > t.length * 0.2);

function decide(text) {
  const t = String(text || "").trim();
  if (!t) return { skip: true };
  const noUrl = t.replace(/https?:\/\/\S+/g, "").trim();
  if (noUrl.length < 12) return { skip: true };
  if (isCJKText(t)) return { skip: true };
  return { skip: false };
}

async function callOne(c, text) {
  const res = await reqJson(`${c.base.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${c.key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: c.model,
      messages: [
        { role: "system", content: SYS },
        { role: "user", content: String(text).slice(0, 1500) },
      ],
      temperature: 0.3,
      max_tokens: 800,
    }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}`);
  const j = await res.json();
  let out = String(j.choices?.[0]?.message?.content || "").trim();
  out = out.replace(/^["'“”\s]+|["'“”\s]+$/g, "");
  if (!out) return null;
  if (/您只提供|请提供|请粘贴|没有提供|无法翻译|cannot translate|please provide/i.test(out)) return null;
  if (!/[\u4e00-\u9fa5]/.test(out)) return null;
  return out;
}

async function translateWithFailover(text) {
  for (const c of candidates) {
    if (c.fails >= 3) continue;
    try {
      const zh = await callOne(c, text);
      if (zh) return zh;
      c.fails += 1; // 返回空/非中文也算不靠谱
    } catch {
      c.fails += 1;
    }
  }
  return null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cur = 0;
  const runners = Array.from({ length: Math.min(limit, items.length || 1) }, async () => {
    while (cur < items.length) { const i = cur++; out[i] = await fn(items[i], i); }
  });
  await Promise.all(runners);
  return out;
}

for (const db of DBs) {
  if (Date.now() > DEADLINE) { console.log("到总时长上限，提前结束"); break; }
  const since = Math.floor(Date.now() / 1000) - HOURS * 3600;
  let rows = [];
  try {
    rows = await d1(db, `SELECT id, handle, text FROM tweets WHERE zh IS NULL AND created_at > ? AND (keyword_hit = 1${officialSql}) ORDER BY created_at DESC LIMIT ?`, [since, LIMIT]);
  } catch (e) {
    console.error(`[${db.name}] 查询失败：${e.message}`);
    continue;
  }
  if (!rows.length) { console.log(`[${db.name}] 无需翻译`); continue; }
  let ok = 0, fail = 0, skip = 0, done = 0;
  await mapLimit(rows, CONCURRENCY, async (r) => {
    if (Date.now() > DEADLINE) { fail++; return; }
    if (decide(r.text).skip) {
      try { await d1(db, "UPDATE tweets SET zh = ? WHERE id = ?", [String(r.text || ""), r.id]); skip++; } catch { fail++; }
    } else {
      try {
        const zh = await translateWithFailover(r.text);
        if (!zh) { fail++; } else { await d1(db, "UPDATE tweets SET zh = ? WHERE id = ?", [zh, r.id]); ok++; }
      } catch { fail++; }
    }
    done++;
    if (done % 10 === 0) console.log(`[${db.name}] 进度 ${done}/${rows.length} …`);
  });
  console.log(`[${db.name}] 候选 ${rows.length} · 翻译 ${ok} · 跳过 ${skip} · 失败 ${fail}`);
}
console.log("补翻译完成");
