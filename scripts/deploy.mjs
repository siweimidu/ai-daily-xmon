// 部署 5 个 Worker：4 个发现分片（各带 1 个 cron）+ 1 个媒体 Worker（无 cron，由 shard 0 触发）。
// 免费版每账号只有 5 个 cron 槽位，其中 1 个被账号里已有的 ai-daily 占用，所以只能用这种结构。
import { spawnSync } from "node:child_process";
import path from "node:path";

const SHARDS = Number(process.env.SHARDS || 5);
const NPX = process.platform === "win32" ? "npx.cmd" : "npx";
const WORKER_DIR = path.resolve("worker");
const RUN_TOKEN = process.env.RUN_TOKEN;
if (!RUN_TOKEN) {
  console.error("缺 RUN_TOKEN 环境变量（/run 端点的访问口令）");
  process.exit(1);
}

// 媒体 Worker 的公网地址（workers.dev 子域 = 账号名）
const MEDIA_URL = process.env.MEDIA_URL || "https://ai-xmon-media.352388732.workers.dev";

const targets = [];
for (let i = 0; i < SHARDS; i++) {
  targets.push({
    name: `ai-xmon-${i}`,
    config: null,
    vars: [
      `SHARD:${i}`,
      `SHARDS:${SHARDS}`,
      "ROLE:discover",
      "BUDGET:24",
      "COLD_START_MIN:720",
      `RUN_TOKEN:${RUN_TOKEN}`,
      `MEDIA_URL:${MEDIA_URL}`,
    ],
  });
}
targets.push({
  name: "ai-xmon-media",
  config: "wrangler.media.toml",
  vars: ["ROLE:media", "MEDIA_LIMIT:40", `RUN_TOKEN:${RUN_TOKEN}`],
});

// 5 个分片各带 cron = 用满免费版 5 个槽位；媒体 Worker 无 cron，由 shard 0 每轮触发。

let failed = 0;
for (const t of targets) {
  const args = ["wrangler", "deploy"];
  if (t.config) args.push("--config", t.config);
  else args.push("--name", t.name);
  args.push("--minify");
  for (const v of t.vars) args.push("--var", v);
  console.log(`\n▶ npx ${args.join(" ")}`);
  const r = spawnSync(NPX, args, { stdio: "inherit", cwd: WORKER_DIR, shell: process.platform === "win32" });
  if (r.status !== 0) {
    console.error(`✗ ${t.name} 部署失败`);
    failed++;
  } else {
    console.log(`✓ ${t.name}`);
  }
}

if (failed) {
  console.error(`\n${failed}/${targets.length} 个部署失败`);
  process.exit(1);
}
console.log(`\n全部 ${targets.length} 个 Worker 部署完成`);
