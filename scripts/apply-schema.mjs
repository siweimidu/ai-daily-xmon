// 把 schema.sql 应用到指定的 D1（支持第二个账号）
// 用法: node scripts/apply-schema.mjs <accountId> <databaseId> <token>
import fs from "node:fs";

const [ACC, DB, TOKEN, FILE] = process.argv.slice(2);
if (!ACC || !DB || !TOKEN) {
  console.error("用法: node scripts/apply-schema.mjs <accountId> <databaseId> <token> [sqlFile]");
  process.exit(1);
}

const sql = fs.readFileSync(FILE || "worker/src/schema.sql", "utf8");
// 按分号切分（schema 里没有存储过程/触发器，简单切分安全）
const stmts = sql
  .split(";")
  .map((s) => s.replace(/--[^\n]*/g, "").trim())
  .filter(Boolean);

console.log(`共 ${stmts.length} 条语句`);

for (const s of stmts) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/d1/database/${DB}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sql: s }),
  });
  const j = await res.json();
  const head = s.split("\n")[0].slice(0, 60);
  if (!j.success) {
    console.log(`✗ ${head} → ${JSON.stringify(j.errors).slice(0, 160)}`);
  } else {
    console.log(`✓ ${head}`);
  }
}
