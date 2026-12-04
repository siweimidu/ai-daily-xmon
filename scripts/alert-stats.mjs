// 统计 shouldAlert 的触发量，确认不会刷屏
import { shouldAlert } from "../worker/src/alerts.js";

const A = process.env.CF_ACCOUNT_ID;
const D = process.env.CF_D1_DATABASE_ID;
const T = process.env.CF_API_TOKEN;

const sql = `SELECT id,handle,text,has_media,is_retweet,created_at FROM tweets WHERE created_at > strftime('%s','now')-86400 ORDER BY created_at DESC`;
const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`, {
  method: "POST",
  headers: { Authorization: `Bearer ${T}`, "content-type": "application/json" },
  body: JSON.stringify({ sql }),
});
const j = await res.json();
const rows = j.result?.[0]?.results ?? [];

const hit = rows.filter((r) => shouldAlert(r));
console.log(`近 24 小时共 ${rows.length} 条推文，命中快讯规则 ${hit.length} 条（${(hit.length / 24).toFixed(1)} 条/小时）\n`);
for (const r of hit.slice(0, 20)) {
  console.log(`  @${String(r.handle).padEnd(18)} ${String(r.text).replace(/\s+/g, " ").slice(0, 60)}`);
}

// 按账号统计
const byHandle = {};
for (const r of hit) byHandle[r.handle] = (byHandle[r.handle] ?? 0) + 1;
console.log("\n按账号：");
for (const [h, n] of Object.entries(byHandle).sort((a, b) => b[1] - a[1])) console.log(`  ${h}: ${n}`);
