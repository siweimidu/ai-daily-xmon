// 部署第二个 Cloudflare 账号的 3 个分片（B/C 档账号）
// 用法: node scripts/deploy-b.mjs
import { spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

const NPX = process.platform === "win32" ? "npx.cmd" : "npx";
const WORKER_DIR = path.resolve("worker");
const RUN_TOKEN = process.env.RUN_TOKEN;
const GH_TOKEN = process.env.GH_DISPATCH_TOKEN || (fs.existsSync(".gh-token") ? fs.readFileSync(".gh-token", "utf8").trim() : "");
const GH_REPO = process.env.GH_REPO || "siweimidu/ai-daily-xmon";
const SHARDS = Number(process.env.SHARDS_B || 3);

if (!RUN_TOKEN) { console.error("缺 RUN_TOKEN"); process.exit(1); }

let failed = 0;
for (let i = 0; i < SHARDS; i++) {
  const name = `ai-xmon-b-${i}`;
  const args = [
    "wrangler", "deploy",
    "-c", "wrangler.b.toml",
    "--name", name,
    "--minify",
    "--var", `SHARD:${i}`,
    "--var", `SHARDS:${SHARDS}`,
    "--var", "ROLE:discover",
    "--var", "BUDGET:48",
    "--var", "COLD_START_MIN:720",
    "--var", "DISPATCH:0",
    "--var", `RUN_TOKEN:${RUN_TOKEN}`,
    "--var", `GH_REPO:${GH_REPO}`,
    ...(GH_TOKEN ? ["--var", `GH_DISPATCH_TOKEN:${GH_TOKEN}`] : []),
  ];
  const r = spawnSync(NPX, args, { cwd: WORKER_DIR, stdio: "pipe", encoding: "utf8", env: process.env });
  const combined = (r.stdout || "") + (r.stderr || "");
  const ok = /Deployed|Uploaded/.test(combined);
  if (!ok) {
    console.error(`✗ ${name}`);
    console.error((r.stderr || r.stdout || "").split("\n").slice(-6).join("\n"));
    failed++;
  } else {
    console.log(`✓ ${name}`);
  }
}
if (failed) { console.error(`\n${failed}/${SHARDS} 个失败`); process.exit(1); }
console.log(`\n账号 2 的 ${SHARDS} 个 Worker 部署完成`);
