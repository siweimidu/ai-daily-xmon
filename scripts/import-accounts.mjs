// 从桌面的《AI-X-账号合并总表.csv》导入 366 个账号，分档并校验官方大小写。
// 用法：node --use-env-proxy scripts/import-accounts.mjs
//
// 分档规则（按 192 次/分钟免费预算算出，实测负载 142/分钟，余量 1.35x）：
//   S 1分钟：中文官方全部（用户核心关注：千问/DeepSeek/Kimi/智谱…）+ 非中文官方粉丝≥30万
//   A 3分钟：非中文官方 2万~30万 + 高管粉丝≥10万
//   B 6分钟：其余官方 + 其余高管
//   C 15分钟：爆料情报 + 日报媒体

import fs from "node:fs";

const CSV = "C:/Users/35238/Desktop/AI-X-账号合并总表.csv";
const UA = "ai-xmon/1.0";
const CONC = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const OFFICIAL = new Set(["①官方·国际前沿", "①官方·云与大厂AI", "①官方·中国", "①官方·开源新锐"]);
const CN = "①官方·中国";

function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (c === "," && !inQ) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function loadRows() {
  const raw = fs.readFileSync(CSV, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const rows = [];
  for (const l of lines.slice(1)) {
    const v = parseCsvLine(l);
    if (v.length < 10) continue;
    const handle = v[4].replace(/^@/, "").trim();
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) continue;
    rows.push({
      seq: Number(v[0]), section: v[1], company: v[2], name: v[3], handle,
      role: v[6], followers: Number(v[7] || 0), verified: v[9], status: v[11],
    });
  }
  return rows;
}

function assignTier(r) {
  if (r.section === CN) return "S";
  if (OFFICIAL.has(r.section)) {
    if (r.followers >= 300000) return "S";
    if (r.followers >= 20000) return "A";
    return "B";
  }
  if (r.section.startsWith("②")) return r.followers >= 100000 ? "A" : "B";
  return "C";
}

async function checkProfile(handle, tries = 3) {
  let last = "unknown";
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}`, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404) { last = "404"; await sleep(700 + i * 1000); continue; }
      if (!res.ok) { last = `http ${res.status}`; await sleep(500 + i * 800); continue; }
      const j = await res.json();
      const u = j.user;
      if (!u?.screen_name) { last = "no-user"; await sleep(500); continue; }
      return { ok: true, screen_name: u.screen_name, name: u.name ?? "", followers: Number(u.followers ?? 0), protected: !!u.protected };
    } catch (e) {
      last = e.message;
      await sleep(600 + i * 800);
    }
  }
  return { ok: false, reason: last };
}

const rows = loadRows();
// 同一 handle 只保留一次（取粉丝更准的第一条）
const uniq = new Map();
for (const r of rows) if (!uniq.has(r.handle.toLowerCase())) uniq.set(r.handle.toLowerCase(), r);
const list = [...uniq.values()];
console.log(`总表 ${rows.length} 行 → 唯一 handle ${list.length} 个，开始校验…\n`);

const results = [];
let cursor = 0;
async function worker() {
  while (cursor < list.length) {
    const r = list[cursor++];
    const p = await checkProfile(r.handle);
    results.push({ ...r, ...p });
    process.stdout.write(p.ok ? "." : "x");
    await sleep(220);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));
console.log("\n");

const ok = results.filter((r) => r.ok && !r.protected);
const bad = results.filter((r) => !r.ok || r.protected);

const final = ok.map((r) => ({ ...r, tier: assignTier(r) }));
const byTier = { S: [], A: [], B: [], C: [] };
for (const r of final) byTier[r.tier].push(r.screen_name);

// 排序：档内按粉丝降序
const rank = { S: 0, A: 1, B: 2, C: 3 };
final.sort((a, b) => rank[a.tier] - rank[b.tier] || b.followers - a.followers);
for (const t of ["S", "A", "B", "C"]) byTier[t] = final.filter((r) => r.tier === t).map((r) => r.screen_name);

fs.writeFileSync("config/accounts.json", JSON.stringify(byTier, null, 2));
fs.writeFileSync(
  "config/accounts.source.json",
  JSON.stringify(
    {
      generated_at: new Date().toISOString(),
      source: "AI-X-账号合并总表.csv",
      total_rows: rows.length,
      unique_handles: list.length,
      verified: ok.length,
      rejected: bad.map((r) => ({ handle: r.handle, section: r.section, reason: r.reason ?? "protected" })),
      tier_counts: { S: byTier.S.length, A: byTier.A.length, B: byTier.B.length, C: byTier.C.length },
      accounts: final.map((r) => ({
        handle: r.screen_name, tier: r.tier, section: r.section, company: r.company,
        name: r.name, followers: r.followers, verified: r.verified,
      })),
    },
    null,
    2
  )
);

const load = byTier.S.length + byTier.A.length / 3 + byTier.B.length / 6 + byTier.C.length / 15;
console.log(`校验通过 ${ok.length} / ${list.length}（拒绝 ${bad.length}）`);
console.log(`  S=${byTier.S.length}  A=${byTier.A.length}  B=${byTier.B.length}  C=${byTier.C.length}`);
console.log(`每分钟负载 ${load.toFixed(1)} / 上限 192，余量 ${(192 / load).toFixed(2)}x`);
if (bad.length) {
  console.log(`\n被拒：`);
  for (const b of bad.slice(0, 30)) console.log(`  ${String(b.handle).padEnd(20)} [${b.section}] ${b.reason ?? "protected"}`);
}
