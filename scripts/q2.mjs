// 查账号 2 的 D1（临时排障用）
const T = process.env.T2;
const A = process.env.A2;
const D = process.env.D2;

const sql = process.argv[2];
if (!sql) { console.error("用法: node scripts/q2.mjs \"SELECT ...\""); process.exit(1); }

const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`, {
  method: "POST",
  headers: { Authorization: `Bearer ${T}`, "content-type": "application/json" },
  body: JSON.stringify({ sql }),
});
const j = await res.json();
if (!j.success) { console.log("错误:", JSON.stringify(j.errors).slice(0, 300)); process.exit(1); }
console.log(JSON.stringify(j.result?.[0]?.results ?? [], null, 1));
