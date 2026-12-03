// 覆盖率抽查：拿 FxTwitter 原始 statuses 与 D1 里已存的推文逐条比对，找出漏抓。
// 用法：node --use-env-proxy scripts/coverage-check.mjs Techmeme OpenAI ClaudeAI
import fs from "node:fs";

const handles = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const sinceArg = process.argv.find((a) => a.startsWith("--since-mins="));
const SINCE_MIN = sinceArg ? Number(sinceArg.split("=")[1]) : 60;
if (!handles.length) {
  console.error("用法: node scripts/coverage-check.mjs [--since-mins=60] HANDLE [HANDLE...]");
  process.exit(1);
}

const CF_API_TOKEN = process.env.CF_API_TOKEN;
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
const CF_D1 = process.env.CF_D1_DATABASE_ID;
if (!CF_API_TOKEN || !CF_ACCOUNT_ID || !CF_D1) {
  console.error("缺 CF_API_TOKEN / CF_ACCOUNT_ID / CF_D1_DATABASE_ID");
  process.exit(1);
}

async function d1(sql, params = []) {
  const r = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/d1/database/${CF_D1}/query`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${CF_API_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ sql, params }),
    }
  );
  const j = await r.json();
  if (!j.success) throw new Error(JSON.stringify(j.errors));
  return j.result?.[0]?.results ?? [];
}

let totalRemote = 0;
let totalLocal = 0;
let missingTotal = 0;

for (const h of handles) {
  const res = await fetch(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(h)}/statuses?since=0&count=40`, {
    headers: { "User-Agent": "ai-xmon/1.0" },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 204) {
    console.log(`@${h}: 无推文`);
    continue;
  }
  if (!res.ok) {
    console.log(`@${h}: HTTP ${res.status}`);
    continue;
  }
  const data = await res.json();
  const cutoff = Math.floor(Date.now() / 1000) - SINCE_MIN * 60;
  // 只比对窗口内的推文；排除转发（我们本来就把转发单独标记，但照样入库，这里只测原创）
  const remote = (data.results ?? []).filter((s) => !s.reposted_by && Number(s.created_timestamp) >= cutoff);
  const ids = remote.map((s) => s.id);
  if (!ids.length) {
    console.log(`@${h.padEnd(16)} 近 ${SINCE_MIN} 分钟无原创推文`);
    continue;
  }
  const placeholders = ids.map(() => "?").join(",");
  const local = await d1(`SELECT id FROM tweets WHERE id IN (${placeholders})`, ids);
  const localSet = new Set(local.map((r) => r.id));
  const missing = remote.filter((s) => !localSet.has(s.id));

  totalRemote += remote.length;
  totalLocal += localSet.size;
  missingTotal += missing.length;

  const pct = ((localSet.size / remote.length) * 100).toFixed(1);
  console.log(`@${h.padEnd(16)} 近 ${SINCE_MIN} 分钟原始 ${String(remote.length).padStart(3)} 条，库里 ${String(localSet.size).padStart(3)} 条，覆盖率 ${pct}%`);
  for (const m of missing.slice(0, 3)) {
    const when = new Date(m.created_timestamp * 1000).toISOString();
    console.log(`    漏: ${m.id} ${when} ${String(m.text ?? "").replace(/\s+/g, " ").slice(0, 60)}`);
  }
}

console.log(`\n合计：原始 ${totalRemote} 条，命中 ${totalLocal} 条，遗漏 ${missingTotal} 条，覆盖率 ${((totalLocal / totalRemote) * 100).toFixed(1)}%`);
