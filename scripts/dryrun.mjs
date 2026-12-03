// 本地干跑：用真实网络跑完整发现+媒体链路，不碰 Cloudflare。
// 用法（必须带代理，注意 Node 24 的 --use-env-proxy）：
//   $env:HTTPS_PROXY="http://127.0.0.1:7897"
//   node --use-env-proxy scripts/dryrun.mjs --limit 8 --media 6

import fs from "node:fs";
import path from "node:path";
import { LocalStore, LocalBucket } from "./lib/local-store.mjs";
import { createSources } from "../worker/src/sources.js";
import { runShard, runMediaDrain } from "../worker/src/poll.js";
import { fetchToBucket } from "../worker/src/archive.js";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};

const RUN_DIR = path.resolve(".local-run");
const LIMIT = Number(arg("limit", 8));
const MEDIA_LIMIT = Number(arg("media", 10));
const SHARDS = Number(arg("shards", 4));
const BUDGET = Number(arg("budget", 48));
// 冷启动回溯窗口。真实部署时 first run 也该给大一点（如 720），之后靠 last_seen_ts 增量。
const SINCE_MINS = Number(arg("since-mins", 180));

const rules = JSON.parse(fs.readFileSync("config/rules.json", "utf8"));
const accountsFile = fs.existsSync("config/accounts.json") ? "config/accounts.json" : "config/accounts.candidates.json";
const cfg = JSON.parse(fs.readFileSync(accountsFile, "utf8"));

const nowSec = Math.floor(Date.now() / 1000);

const flat = [];
for (const [tier, handles] of Object.entries(cfg)) {
  if (tier.startsWith("_")) continue;
  // 保留官方大小写：/2/profile/{h}/statuses 是区分大小写的，/2/profile/{h} 不是
  for (const h of handles) flat.push({ handle: h, tier });
}

const store = new LocalStore(RUN_DIR);
// 干跑把样本一律按 S 档喂进去：绕过分级时间闸门，保证一次跑满（否则 B/C 档这一分钟会被跳过）
store.seedAccounts(
  flat.slice(0, LIMIT).map((a) => ({ ...a, tier: "S", last_seen_ts: nowSec - SINCE_MINS * 60 }))
);
const bucket = new LocalBucket(path.join(RUN_DIR, "bucket"));
const sources = createSources({ log: (m) => console.log("  ·", m) });

const t0 = Date.now();

console.log(`\n=== 发现阶段 · ${Math.min(LIMIT, flat.length)} 账号 · shard 0/${SHARDS} ===`);
const stats = await runShard({
  store,
  sources,
  shard: 0,
  shards: SHARDS,
  nowSec,
  // 干跑时绕过分级闸门：把所有账号都当 S 档，保证一次跑满
  budget: BUDGET,
  keywords: rules.keywords,
  log: (m) => console.log("  +", m),
});
console.log(`结果: polled=${stats.polled} found=${stats.found} inserted=${stats.inserted} code=${stats.code} 用时=${Date.now() - t0}ms`);
if (stats.failures.length) console.log("失败:", JSON.stringify(stats.failures.slice(0, 5)));

console.log(`\n=== 媒体阶段 · limit=${MEDIA_LIMIT} ===`);
const mr = await runMediaDrain({
  store,
  bucket,
  writer: (a) => fetchToBucket(a),
  limit: MEDIA_LIMIT,
  log: (m) => console.log("  " + m),
});

// 抽样打印几条，证明数据可用
const tweets = Object.values(store.state.tweets).sort((a, b) => b.created_at - a.created_at);
console.log(`\n=== 抽样 ${Math.min(5, tweets.length)} 条 ===`);
for (const t of tweets.slice(0, 5)) {
  const lag = t.discovered_at - t.created_at;
  const media = JSON.parse(t.media_json || "[]");
  console.log(`@${t.handle} ${new Date(t.created_at * 1000).toISOString()} 发现延迟=${lag}s 媒体=${media.map((m) => m.kind).join(",") || "无"}`);
  console.log(`   ${String(t.text).replace(/\s+/g, " ").slice(0, 100)}`);
}

const onDisk = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else onDisk.push({ p, size: fs.statSync(p).size });
  }
})(path.join(RUN_DIR, "bucket"));
const total = onDisk.reduce((s, f) => s + f.size, 0);
console.log(`\n=== 落盘 ===\n文件=${onDisk.length} 总量=${(total / 1024 / 1024).toFixed(2)}MB media=${mr.done} failed=${mr.failed}`);
for (const f of onDisk.slice(0, 6)) console.log(`  ${(f.size / 1024).toFixed(0)}KB  ${path.relative(RUN_DIR, f.p)}`);
console.log(`\nstate: ${path.relative(process.cwd(), path.join(RUN_DIR, "state.json"))}`);
