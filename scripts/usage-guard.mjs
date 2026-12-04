// 免费额度护栏：每天检查 D1 / R2 用量，超阈值自动降级采集，避免打满额度。
// 策略：
//   D1 读 < 60%   → normal（全档采集）
//   D1 读 60-80%  → warn（开 issue 提醒，不降级）
//   D1 读 > 80%   → no_c（停 C 档，省约 5 次/分钟）
//   D1 读 > 95%   → s_only（只保 S 档，省约 50 次/分钟）
//   R2 > 8GB      → warn
// 恢复正常后自动回到 normal。
import fs from "node:fs";

const CF_TOKEN = process.env.CF_API_TOKEN;
const CF_ACCOUNT = process.env.CF_ACCOUNT_ID;
const D1_DB = process.env.CF_D1_DATABASE_ID;
const R2_ACCOUNT = process.env.R2_ACCOUNT_ID || CF_ACCOUNT;
const R2_AK = process.env.R2_ACCESS_KEY_ID;
const R2_SK = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET = process.env.R2_BUCKET || "ai-xmon-media";

const D1_READ_LIMIT = 5_000_000;
const D1_WRITE_LIMIT = 100_000;
const R2_LIMIT_GB = 10;

if (!CF_TOKEN || !CF_ACCOUNT || !D1_DB) {
  console.error("缺 CF_API_TOKEN / CF_ACCOUNT_ID / CF_D1_DATABASE_ID");
  process.exit(1);
}

// ---------- D1 用量 ----------
async function d1Usage() {
  const today = new Date().toISOString().slice(0, 10);
  const q = `query {
    viewer { accounts(filter: { accountTag: "${CF_ACCOUNT}" }) {
      d1AnalyticsAdaptiveGroups(limit: 10, filter: { date_geq: "${today}", date_leq: "${today}" }) {
        dimensions { date }
        sum { rowsRead rowsWritten }
      }
    } }
  }`;
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${CF_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ query: q }),
  });
  const j = await res.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 200));
  const g = j.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups?.[0]?.sum ?? {};
  return { reads: g.rowsRead ?? 0, writes: g.rowsWritten ?? 0 };
}

async function d1Query(sql) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/d1/database/${D1_DB}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${CF_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sql }),
  });
  const j = await res.json();
  if (!j.success) throw new Error(JSON.stringify(j.errors).slice(0, 200));
  return j.result?.[0]?.results ?? [];
}

// ---------- R2 用量（SigV4） ----------
import crypto from "node:crypto";
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const hmac = (k, s) => crypto.createHmac("sha256", k).update(s).digest();

function signS3(method, path, query = "", payloadHash = sha256("")) {
  const HOST = `${R2_ACCOUNT}.r2.cloudflarestorage.com`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const ch = `host:${HOST}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const sh = "host;x-amz-content-sha256;x-amz-date";
  const cr = [method, path, query, ch, sh, payloadHash].join("\n");
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const sts = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(cr)].join("\n");
  let k = hmac("AWS4" + R2_SK, dateStamp);
  k = hmac(k, "auto"); k = hmac(k, "s3"); k = hmac(k, "aws4_request");
  const sig = crypto.createHmac("sha256", k).update(sts).digest("hex");
  return { HOST, amzDate, auth: `AWS4-HMAC-SHA256 Credential=${R2_AK}/${scope}, SignedHeaders=${sh}, Signature=${sig}`, payloadHash };
}

async function r2Bytes() {
  if (!R2_AK || !R2_SK) return null;
  let total = 0, token = null, pages = 0;
  do {
    const q = `list-type=2&max-keys=1000${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`;
    const { HOST, amzDate, auth, payloadHash } = signS3("GET", `/${R2_BUCKET}`, q);
    const res = await fetch(`https://${HOST}/${R2_BUCKET}?${q}`, {
      headers: { Authorization: auth, "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash },
    });
    const xml = await res.text();
    if (res.status !== 200) throw new Error(`R2 ${res.status}`);
    for (const m of xml.matchAll(/<Size>(\d+)<\/Size>/g)) total += Number(m[1]);
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/)?.[1] : null;
    pages++;
  } while (token && pages < 20);
  return total;
}

// ---------- 主流程 ----------
const usage = await d1Usage();
const readPct = usage.reads / D1_READ_LIMIT;
const writePct = usage.writes / D1_WRITE_LIMIT;

// 用「距离上次检查的增量」推算全天，而不是「累计 ÷ 已过分钟」。
// 后者会被当天早期的高消耗时段长期拉高，导致误判（实测把 24% 的当前速率算成 118%）。
const nowSec = Math.floor(Date.now() / 1000);
let prevReads = 0;
let prevAt = 0;
try {
  const rows = await d1Query("SELECT value FROM system_flags WHERE key='guard_reads'");
  if (rows[0]?.value) {
    const p = JSON.parse(rows[0].value);
    prevReads = Number(p.reads) || 0;
    prevAt = Number(p.at) || 0;
  }
} catch {}

let projected;
let rateBasis;
const windowMin = (nowSec - prevAt) / 60;
if (prevAt > 0 && windowMin >= 5 && usage.reads >= prevReads) {
  const ratePerMin = (usage.reads - prevReads) / windowMin;
  projected = ratePerMin * 1440;
  rateBasis = `近 ${windowMin.toFixed(0)} 分钟增量`;
} else {
  const minutesElapsed = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  projected = minutesElapsed > 30 ? (usage.reads / minutesElapsed) * 1440 : usage.reads * 2;
  rateBasis = "累计平均（首次运行）";
}
const projPct = projected / D1_READ_LIMIT;

let r2 = null;
try { r2 = await r2Bytes(); } catch (e) { console.error("R2 检查失败:", e.message); }
const r2GB = r2 ? r2 / 1024 / 1024 / 1024 : null;

console.log("=== 免费额度使用情况 ===");
console.log(`D1 今日已读: ${usage.reads.toLocaleString()} 行 (${(readPct * 100).toFixed(1)}%)`);
console.log(`D1 今日已写: ${usage.writes.toLocaleString()} 行 (${(writePct * 100).toFixed(1)}%)`);
console.log(`按当前速率推算全天读取: ${Math.round(projected).toLocaleString()} 行 (${(projPct * 100).toFixed(1)}%)  [${rateBasis}]`);
if (r2GB !== null) console.log(`R2 存储: ${r2GB.toFixed(2)} GB / 10 GB (${((r2GB / R2_LIMIT_GB) * 100).toFixed(1)}%)`);

// 决定目标模式
let mode = "normal";
let reason = "";
if (projPct >= 0.95) { mode = "s_only"; reason = `推算读取 ${(projPct * 100).toFixed(0)}% ≥ 95%`; }
else if (projPct >= 0.80) { mode = "no_c"; reason = `推算读取 ${(projPct * 100).toFixed(0)}% ≥ 80%`; }
else if (projPct >= 0.60) { mode = "warn"; reason = `推算读取 ${(projPct * 100).toFixed(0)}% ≥ 60%`; }

// 读取上次状态
let lastMode = "normal";
try {
  const rows = await d1Query("SELECT value FROM system_flags WHERE key='guard_mode'");
  lastMode = rows[0]?.value ?? "normal";
} catch {
  await d1Query("CREATE TABLE IF NOT EXISTS system_flags (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)").catch(() => {});
}

console.log(`\n上次模式: ${lastMode}   本次目标: ${mode}${reason ? "  (" + reason + ")" : ""}`);

async function setEnabled(tiers, enabled) {
  const list = tiers.map((t) => `'${t}'`).join(",");
  if (enabled) {
    // 只恢复「之前被护栏停掉的」，绝不碰本来就被停用的旧账号
    await d1Query(`UPDATE accounts SET enabled=1, guard_disabled=0 WHERE guard_disabled=1`);
  } else {
    await d1Query(
      `UPDATE accounts SET enabled=0, guard_disabled=1 WHERE tier IN (${list}) AND enabled=1 AND guard_disabled=0`
    );
  }
}

if (mode !== lastMode) {
  if (mode === "normal" || mode === "warn") {
    // 恢复全部档位
    await setEnabled(["A", "B", "C"], true);
    console.log("已恢复全部档位采集");
  } else if (mode === "no_c") {
    await setEnabled(["A", "B"], true);
    await setEnabled(["C"], false);
    console.log("已停用 C 档（保留 S/A/B）");
  } else if (mode === "s_only") {
    await setEnabled(["A", "B", "C"], false);
    console.log("已只保留 S 档");
  }
  await d1Query(
    `INSERT INTO system_flags (key,value,updated_at) VALUES ('guard_mode','${mode}',${Math.floor(Date.now() / 1000)})
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
  );
  console.log(`模式已切换: ${lastMode} → ${mode}`);
} else {
  console.log("模式未变，不做调整");
}

// 记录本次读数，供下次算增量速率
await d1Query(
  `INSERT INTO system_flags (key,value,updated_at) VALUES ('guard_reads','${JSON.stringify({ reads: usage.reads, at: nowSec }).replace(/'/g, "''")}',${nowSec})
   ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
).catch((e) => console.error("保存 guard_reads 失败:", e.message));

// 输出给 workflow 判断是否要开 issue
const alert = projPct >= 0.60 || (r2GB !== null && r2GB >= 8) || writePct >= 0.80;
fs.writeFileSync(
  "usage-report.json",
  JSON.stringify({ reads: usage.reads, writes: usage.writes, projected: Math.round(projected), projPct, r2GB, mode, lastMode, reason, alert }, null, 2)
);
console.log(`\nALERT=${alert ? "yes" : "no"}`);
