// B站置顶评论 → 今日 AI 资讯清单 → 与 X 库匹配 → 生成 report/out/bili-YYYY-MM-DD.json
//
// 输入：技能目录下的 out/latest.md（按公司分组的编号清单）
// 输出：结构化条目，每条尽量配上 X 原文链接 / 中文译文 / 配图
//
// 为什么要匹配：置顶评论里只有一句话，没有出处和配图。用户要求"再搜索推特官方账号以及你的信息源"，
// 所以拿这句话去 X 库里找同一条新闻，补上原文。

import fs from "node:fs";
import path from "node:path";

const SKILL_OUT = process.env.SKILL_OUT || "C:/Users/35238/Documents/deepseek-harness/default-workspace/_skill_extract/AI日报置顶评论/out";
const DATE = process.env.REPORT_DATE || new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

function parseLatestMd(md) {
  const items = [];
  let company = "";
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) continue;
    // "1. NVIDIA：" / "2. OpenAI：" —— 公司标题行
    const m = line.match(/^\s*\d+\.\s*(.+?)[：:]\s*$/);
    if (m) { company = m[1].trim(); continue; }
    // "1. 单条资讯" —— 没有公司分组的独立条目
    const m2 = line.match(/^\s*\d+\.\s*(.+)$/);
    if (m2) { items.push({ company: "", text: m2[1].trim() }); continue; }
    // 缩进的子条目
    if (/^\s{2,}/.test(raw)) {
      items.push({ company, text: line.trim() });
    }
  }
  return items;
}

const STOP = new Set(["the","and","for","with","from","that","this","are","was","has","have","new","ai","a","an","of","to","in","on","by","is","it","as","at","be","or","launch","release","introducing","announced","update"]);
function tokens(text) {
  const t = String(text || "");
  const out = new Set();
  for (const w of t.match(/[A-Za-z][A-Za-z0-9.+-]{2,}/g) || []) {
    const lw = w.toLowerCase().replace(/[.+-]+$/, "");
    if (!STOP.has(lw)) out.add(lw);
  }
  for (const n of t.match(/\d+(?:\.\d+)?/g) || []) out.add(n);
  return out;
}

function score(itemTok, tweetTok) {
  if (!itemTok.size || !tweetTok.size) return 0;
  let hit = 0;
  for (const t of itemTok) if (tweetTok.has(t)) hit++;
  return hit / itemTok.size;
}

async function main() {
  const mdPath = path.join(SKILL_OUT, "latest.md");
  if (!fs.existsSync(mdPath)) {
    console.error(`找不到 ${mdPath}，先跑技能：node scripts/daily.mjs`);
    process.exit(1);
  }
  const items = parseLatestMd(fs.readFileSync(mdPath, "utf8"));
  console.log(`解析出 ${items.length} 条（按公司分组）`);

  // 读推文（两个库），用于匹配
  let tweets = [];
  const env = process.env;
  async function q(acc, db, token) {
    if (!acc || !db || !token) return [];
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acc}/d1/database/${db}/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        sql: `SELECT id, handle, author_handle, text, zh, url, created_at, media_json FROM tweets WHERE created_at > strftime('%s','now') - 172800 ORDER BY created_at DESC LIMIT 3000`,
      }),
    });
    const j = await res.json();
    if (!j.success) { console.warn("查询失败", JSON.stringify(j.errors).slice(0, 150)); return []; }
    return j.result?.[0]?.results ?? [];
  }
  const [a, b] = await Promise.all([
    q(env.CF_ACCOUNT_ID, env.CF_D1_DATABASE_ID, env.CF_API_TOKEN),
    q(env.CF_ACCOUNT_ID_B, env.CF_D1_DATABASE_ID_B, env.CF_API_TOKEN_B),
  ]);
  const seen = new Set();
  for (const t of [...a, ...b]) { if (!seen.has(t.id)) { seen.add(t.id); tweets.push(t); } }
  console.log(`候选推文 ${tweets.length} 条`);

  const tweetTok = tweets.map((t) => ({ t, tok: tokens(`${t.text} ${t.handle}`) }));

  let matched = 0;
  const out = items.map((it) => {
    const itTok = tokens(it.text);
    let best = null, bestScore = 0;
    for (const { t, tok } of tweetTok) {
      const s = score(itTok, tok);
      if (s > bestScore) { bestScore = s; best = t; }
    }
    let images = [];
    if (best) {
      try { images = JSON.parse(best.media_json || "[]").filter((m) => m.kind === "image").map((m) => m.src_url).slice(0, 3); } catch {}
    }
    const ok = best && bestScore >= 0.5;
    if (ok) matched++;
    return {
      company: it.company,
      text: it.text,
      matched: !!ok,
      match_score: Number(bestScore.toFixed(2)),
      tweet: ok ? { id: best.id, handle: best.author_handle || best.handle, url: best.url, zh: best.zh || null, images, created_at: best.created_at } : null,
    };
  });

  fs.mkdirSync("report/out", { recursive: true });
  const outPath = `report/out/bili-${DATE}.json`;
  fs.writeFileSync(outPath, JSON.stringify({ date: DATE, generated_at: new Date().toISOString(), count: out.length, matched, items: out }, null, 2));
  console.log(`写入 ${outPath}：${out.length} 条，其中 ${matched} 条匹配到 X 原文`);
}

main().catch((e) => { console.error(e); process.exit(1); });
