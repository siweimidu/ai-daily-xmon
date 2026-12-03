// 账号重校验：解决两个真实问题
//   1) 并发校验会把限流误判成 404（openai / TechCrunch / MetaAI 都被误删过）→ 加入退避重试
//   2) 同名假号会被当成官方号（Anthropic=某个 5229 粉丝的人，stepfun=14 粉丝）→ 加粉丝阈值
// 用法：$env:HTTPS_PROXY=...; node --use-env-proxy scripts/revalidate.mjs

import fs from "node:fs";

const UA = "ai-xmon/1.0";
// 各档最低粉丝数。低于这个值几乎可以断定是重名小号，不是我们要监控的机构/人物。
const MIN_FOLLOWERS = { S: 5000, A: 2000, B: 800, C: 150 };

// 真实存在但粉丝数偏低的中文/垂直账号，人工确认过，豁免阈值
const TRUSTED_SMALL = new Set(["zhipuai", "lmarena_ai", "allenai_org", "openbmb", "01ai_yi", "minimax_ai", "stepfun_ai"]);

// 名字像但不是我们要的账号（重名/山寨/低仿），人工核实后拉黑
const BLOCKLIST = new Set([
  "anthropic", // 是个人 "Paul Jankura"，真正的官方是 AnthropicAI
  "perplexity", // 是个人 "Flex_Lex"，真正的官方是 perplexity_ai
  "baiduinc", // 是个人 "小白"，真正的官方是 Baidu_Inc
  "lightspeed", // 个人号，真机构是 lightspeedvp
  "metaai", // 与 AIatMeta 同一机构，去重
  "runway", // 与 runwayml 同一机构，去重
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function profile(handle, tries = 4) {
  let last = "unknown";
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}`, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404) {
        last = "404";
        // 关键：404 可能是限流误报，退避后再试
        await sleep(800 + i * 1200);
        continue;
      }
      if (!res.ok) {
        last = `http ${res.status}`;
        await sleep(600 + i * 900);
        continue;
      }
      const j = await res.json();
      const u = j.user;
      if (!u?.screen_name) {
        last = "no-user";
        await sleep(600);
        continue;
      }
      return {
        ok: true,
        screen_name: u.screen_name,
        name: u.name ?? "",
        followers: Number(u.followers ?? 0),
        protected: !!u.protected,
        description: String(u.description ?? "").slice(0, 120),
      };
    } catch (e) {
      last = e.message;
      await sleep(700 + i * 900);
    }
  }
  return { ok: false, reason: last };
}

// 汇总所有候选：当前有效的 + 上次被丢弃的（给它们翻案机会）
const current = JSON.parse(fs.readFileSync("config/accounts.json", "utf8"));
const cand = JSON.parse(fs.readFileSync("config/accounts.candidates.json", "utf8"));

const tri = new Map(); // lower -> {handle, tier}
const add = (h, tier) => {
  const k = String(h).toLowerCase();
  const rank = { S: 0, A: 1, B: 2, C: 3 };
  const prev = tri.get(k);
  if (!prev || rank[tier] < rank[prev.tier]) tri.set(k, { handle: String(h), tier });
};

for (const [tier, list] of Object.entries(current)) if (!tier.startsWith("_")) for (const h of list) add(h, tier);
for (const [tier, list] of Object.entries(cand)) if (!tier.startsWith("_")) for (const h of list) add(h, tier);

const tasks = [...tri.values()];
console.log(`校验 ${tasks.length} 个账号（3 并发 + 404 退避重试）…\n`);

const results = [];
let cursor = 0;
async function worker() {
  while (cursor < tasks.length) {
    const i = cursor++;
    const t = tasks[i];
    const r = await profile(t.handle);
    results.push({ ...t, ...r });
    process.stdout.write(r.ok ? "." : "x");
    await sleep(260);
  }
}
await Promise.all([worker(), worker(), worker()]);
console.log("\n");

const accepted = [];
const rejected = [];
const suspicious = [];

for (const r of results) {
  if (!r.ok) {
    rejected.push({ handle: r.handle, tier: r.tier, reason: r.reason });
    continue;
  }
  if (r.protected) {
    rejected.push({ handle: r.handle, tier: r.tier, reason: "protected" });
    continue;
  }
  if (BLOCKLIST.has(r.screen_name.toLowerCase()) || BLOCKLIST.has(r.handle.toLowerCase())) {
    rejected.push({ handle: r.handle, tier: r.tier, reason: `黑名单（疑似重名：${r.name}）` });
    continue;
  }
  const min = MIN_FOLLOWERS[r.tier] ?? 150;
  if (r.followers < min && !TRUSTED_SMALL.has(r.screen_name.toLowerCase())) {
    rejected.push({
      handle: r.handle,
      tier: r.tier,
      reason: `粉丝 ${r.followers} < 阈值 ${min}（疑似重名小号：${r.name}）`,
    });
    continue;
  }
  accepted.push({
    handle: r.screen_name, // 用接口返回的官方大小写，/statuses 区分大小写
    tier: r.tier,
    followers: r.followers,
    name: r.name,
  });
}

// 同名不同 handle 的提醒（人工看一眼）
const byName = new Map();
for (const a of accepted) {
  const n = a.name.toLowerCase().replace(/\s+/g, "");
  if (!byName.has(n)) byName.set(n, []);
  byName.get(n).push(a.handle);
}
for (const [n, hs] of byName) if (hs.length > 1) suspicious.push({ name: n, handles: hs });

// 分档输出
const rank = { S: 0, A: 1, B: 2, C: 3 };
accepted.sort((a, b) => rank[a.tier] - rank[b.tier] || b.followers - a.followers);
const out = { S: [], A: [], B: [], C: [] };
for (const a of accepted) out[a.tier].push(a.handle);

fs.writeFileSync("config/accounts.json", JSON.stringify(out, null, 2));
fs.writeFileSync(
  "config/accounts.validation.json",
  JSON.stringify(
    {
      generated_at: new Date().toISOString(),
      total_candidates: tasks.length,
      accepted: accepted.length,
      by_tier: { S: out.S.length, A: out.A.length, B: out.B.length, C: out.C.length },
      accepted_detail: accepted,
      rejected,
      suspicious_duplicate_names: suspicious,
    },
    null,
    2
  )
);

console.log(`通过 ${accepted.length} / ${tasks.length}`);
console.log(`  S=${out.S.length} A=${out.A.length} B=${out.B.length} C=${out.C.length}`);
console.log(`\n拒绝 ${rejected.length} 个：`);
for (const r of rejected.slice(0, 40)) console.log(`  ${r.handle.padEnd(20)} [${r.tier}] ${r.reason}`);
if (rejected.length > 40) console.log(`  …还有 ${rejected.length - 40} 个，见 accounts.validation.json`);
