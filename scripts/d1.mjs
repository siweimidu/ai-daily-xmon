// 直接查 D1（走 Cloudflare HTTP API，不经过 wrangler，避免 npm 噪音）
// 用法：node scripts/d1.mjs "SELECT ..."
// 需要环境变量：CF_API_TOKEN / CF_ACCOUNT_ID / CF_D1_DATABASE_ID
import process from "node:process";

const A = process.env.CF_ACCOUNT_ID;
const D = process.env.CF_D1_DATABASE_ID;
const T = process.env.CF_API_TOKEN;

if (!A || !D || !T) {
  console.error("缺环境变量：CF_ACCOUNT_ID / CF_D1_DATABASE_ID / CF_API_TOKEN");
  process.exit(1);
}

const sql = process.argv.slice(2).join(" ");
if (!sql) {
  console.error('用法: node scripts/d1.mjs "SELECT ..."');
  process.exit(1);
}

const res = await (async () => {
  let last;
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`, {
        method: "POST",
        headers: { Authorization: `Bearer ${T}`, "content-type": "application/json" },
        body: JSON.stringify({ sql }),
        signal: AbortSignal.timeout(30000),
      });
      return r;
    } catch (e) {
      last = e;
      await new Promise((r2) => setTimeout(r2, 800 + i * 700));
    }
  }
  throw last;
})();
const j = await res.json();
if (!j.success) {
  console.error("D1 错误:", JSON.stringify(j.errors));
  process.exit(1);
}
const rows = j.result?.[0]?.results ?? [];
if (!rows.length) {
  console.log("(无结果)");
} else {
  for (const r of rows) console.log(JSON.stringify(r));
  console.log(`\n(${rows.length} 行)`);
}
