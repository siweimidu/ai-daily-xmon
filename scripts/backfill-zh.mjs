// 补翻译：把库里官方账号还没翻译的推文补上中文（一次性/按需跑）
// 用法：node scripts/backfill-zh.mjs [天数=3] [最多条数=60]
import fs from "node:fs";

const DAYS = Number(process.argv[2] || 3);
const LIMIT = Number(process.argv[3] || 60);

const A = process.env.CF_ACCOUNT_ID;
const D = process.env.CF_D1_DATABASE_ID;
const T = process.env.CF_API_TOKEN;

const pool = JSON.parse(fs.readFileSync(".llm-pool-final.json", "utf8"));
const p = pool.find((x) => x.group === "agnes") || pool[0];
if (!p) { console.error("没有可用 provider"); process.exit(1); }

async function d1(sql, params = []) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${T}`, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const j = await res.json();
  if (!j.success) throw new Error(JSON.stringify(j.errors).slice(0, 200));
  return j.result?.[0]?.results ?? [];
}

// ALERT_HANDLES 从 worker 源码读
const alertsSrc = fs.readFileSync("worker/src/alerts.js", "utf8");
const handles = [...alertsSrc.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
const uniq = [...new Set(handles)].filter((h) => h.length > 2 && !["string", "boolean", "number"].includes(h));
const inList = uniq.map((h) => `'${h}'`).join(",");

const rows = await d1(
  `SELECT id, handle, text FROM tweets
    WHERE zh IS NULL AND created_at > strftime('%s','now') - ?*86400
      AND LOWER(handle) IN (${inList})
    ORDER BY created_at DESC LIMIT ?`,
  [DAYS, LIMIT]
);
console.log(`待翻译 ${rows.length} 条（近 ${DAYS} 天，最多 ${LIMIT} 条）`);

const SYS = `你是翻译。把英文推文翻成简体中文。保留专有名词原文（公司名/模型名/人名/@handle 不翻），保留 emoji 和换行，口语化。只输出译文。`;

let ok = 0, fail = 0;
for (let i = 0; i < rows.length; i++) {
  const r = rows[i];
  const cn = (String(r.text).match(/[\u4e00-\u9fa5]/g) || []).length;
  if (cn > String(r.text).length * 0.25) {
    await d1(`UPDATE tweets SET zh = ? WHERE id = ?`, [r.text, r.id]);
    ok++;
    continue;
  }
  try {
    const res = await fetch(`${p.base.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${p.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: p.model,
        messages: [{ role: "system", content: SYS }, { role: "user", content: String(r.text).slice(0, 1500) }],
        temperature: 0.3,
        max_tokens: 800,
      }),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const j = await res.json();
    const zh = j.choices?.[0]?.message?.content?.trim();
    if (!zh) throw new Error("empty");
    await d1(`UPDATE tweets SET zh = ? WHERE id = ?`, [zh, r.id]);
    ok++;
    process.stdout.write(".");
  } catch (e) {
    fail++;
    process.stdout.write("x");
    if (fail === 1) console.error("\n首个错误:", e.message);
  }
  await new Promise((r2) => setTimeout(r2, 1300));
}
console.log(`\n完成：成功 ${ok}，失败 ${fail}`);
