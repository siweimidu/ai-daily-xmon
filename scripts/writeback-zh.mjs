// 把已生成的日报 JSON 里的译文写回 D1（不重跑模型，零 token）
import fs from "node:fs";

const A = process.env.CF_ACCOUNT_ID;
const D = process.env.CF_D1_DATABASE_ID;
const T = process.env.CF_API_TOKEN;

const files = process.argv.slice(2);
if (!files.length) {
  console.error("用法: node scripts/writeback-zh.mjs report/out/2026-12-03.json ...");
  process.exit(1);
}

for (const f of files) {
  if (!fs.existsSync(f)) { console.log(`跳过 ${f}（不存在）`); continue; }
  const rep = JSON.parse(fs.readFileSync(f, "utf8"));
  const pairs = [];
  for (const ev of rep.events || []) {
    for (const s of ev.sources || []) {
      if (s.zh && s.id) pairs.push([String(s.id), s.zh]);
    }
  }
  if (!pairs.length) { console.log(`${f}: 没有译文`); continue; }

  const esc = (s) => String(s).replace(/'/g, "''");
  const cases = pairs.map(([id, zh]) => `WHEN '${esc(id)}' THEN '${esc(zh)}'`).join(" ");
  const ids = pairs.map(([id]) => `'${esc(id)}'`).join(",");
  const sql = `UPDATE tweets SET zh = CASE id ${cases} END WHERE id IN (${ids}) AND zh IS NULL`;

  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${T}`, "content-type": "application/json" },
    body: JSON.stringify({ sql }),
  });
  const j = await res.json();
  console.log(`${f}: ${pairs.length} 条 → ${j.success ? "成功" : "失败 " + JSON.stringify(j.errors).slice(0, 150)}`);
}
