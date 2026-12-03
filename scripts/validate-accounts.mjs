// 账号校验：用真实接口逐个验证候选 handle 是否存在，只把存在的写进 config/accounts.json，
// 并回填官方大小写（后续 shard 计算和展示都用它）。
// 用法：$env:HTTPS_PROXY=...; node --use-env-proxy scripts/validate-accounts.mjs

import fs from "node:fs";
import { createSources } from "../worker/src/sources.js";

const CONC = Number(process.env.CONC || 6);
const UA = "ai-xmon/1.0";
const candidates = JSON.parse(fs.readFileSync("config/accounts.candidates.json", "utf8"));

const tasks = [];
for (const [tier, handles] of Object.entries(candidates)) {
  if (tier.startsWith("_")) continue;
  for (const h of handles) tasks.push({ tier, handle: String(h).trim() });
}

function platformOfName(handle) {
  // 与 worker/src/poll.js shardOf 保持一致的哈希，避免同步时再算一次
  let h = 0;
  const s = handle.toLowerCase();
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

async function validate(handle) {
  const url = `https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 12000);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: ac.signal });
    if (res.status === 404) return { ok: false, reason: "404" };
    if (!res.ok) return { ok: false, reason: `http ${res.status}` };
    const j = await res.json();
    const user = j.user ?? j.profile ?? null;
    const sn = user?.screen_name ?? null;
    if (!sn) return { ok: false, reason: "no-user" };
    if (user?.protected) return { ok: false, reason: "protected" };
    return { ok: true, screen_name: sn, name: user?.name ?? null, followers: user?.followers ?? null };
  } catch (e) {
    return { ok: false, reason: e.message };
  } finally {
    clearTimeout(timer);
  }
}

const results = [];
let cursor = 0;
async function workerLoop() {
  while (cursor < tasks.length) {
    const t = tasks[cursor++];
    const r = await validate(t.handle);
    results.push({ ...t, ...r });
    process.stdout.write(r.ok ? "." : "x");
    await new Promise((r2) => setTimeout(r2, 120)); // 尊重 1000/min 限流
  }
}

console.log(`校验 ${tasks.length} 个候选账号（并发 ${CONC}）…`);
await Promise.all(Array.from({ length: CONC }, workerLoop));
console.log("");

// 去重 + 归并 tier（有效账号只保留一个，取更高档）
const byHandle = new Map();
for (const r of results) {
  if (!r.ok) continue;
  const key = r.screen_name.toLowerCase();
  const prev = byHandle.get(key);
  const rank = { S: 0, A: 1, B: 2, C: 3 };
  if (!prev || rank[r.tier] < rank[prev.tier]) {
    byHandle.set(key, { handle: r.screen_name, tier: r.tier, followers: r.followers, name: r.name });
  }
}

const out = { S: [], A: [], B: [], C: [] };
const meta = { generated_at: new Date().toISOString(), total_candidates: tasks.length, valid: byHandle.size };
for (const v of byHandle.values()) {
  out[v.tier].push(v.handle);
  meta[`shard_${platformOfName(v.handle) % 4}`] = (meta[`shard_${platformOfName(v.handle) % 4}`] ?? 0) + 1;
}

fs.writeFileSync("config/accounts.json", JSON.stringify(out, null, 2));
fs.writeFileSync(
  "config/accounts.validation.json",
  JSON.stringify(
    {
      ...meta,
      dropped: results.filter((r) => !r.ok).map((r) => ({ handle: r.handle, tier: r.tier, reason: r.reason })),
      valid_detail: [...byHandle.values()].sort((a, b) => (b.followers ?? 0) - (a.followers ?? 0)).slice(0, 400),
    },
    null,
    2
  )
);

console.log(`有效 ${byHandle.size} / ${tasks.length}`);
for (const t of ["S", "A", "B", "C"]) console.log(`  ${t}: ${out[t].length}`);
console.log(`分片分布: ${[0, 1, 2, 3].map((i) => `shard${i}=${meta[`shard_${i}`] ?? 0}`).join(" ")}`);
console.log(`写入 config/accounts.json`);
