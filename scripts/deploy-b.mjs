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

// 翻译用 LLM 与关键词：与账号 A 一致，从环境或本地密钥池读（仓库公开，不写入）
let LLM_KEY = process.env.LLM_KEY || "";
let LLM_BASE = process.env.LLM_BASE || "";
let LLM_MODEL = process.env.LLM_MODEL || "";
if (!LLM_KEY) {
  try {
    const pool = JSON.parse(fs.readFileSync(".llm-pool-final.json", "utf8"));
    const p = pool.find((x) => x.group === "agnes") || pool[0];
    if (p) { LLM_KEY = p.key; LLM_BASE = p.base; LLM_MODEL = p.model; }
  } catch {}
}
if (LLM_KEY) console.log(`翻译模型: ${LLM_MODEL} @ ${LLM_BASE}`);
else console.warn("⚠ 没有 LLM_KEY，账号 B 的 Worker 不会翻译推文");
let KEYWORDS = "";
try {
  const rules = JSON.parse(fs.readFileSync("config/rules.json", "utf8"));
  KEYWORDS = (rules.keywords || []).join(",");
} catch (e) { console.warn("读取 config/rules.json 失败:", e.message); }

// 实时页聚合源：B 的 /live 会再拉一次账号 A 的 /api/live 合并（A 有 5 分片，覆盖更全）
const A_LIVE_URL = process.env.A_LIVE_URL || "https://ai-xmon-0.352388732.workers.dev";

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
    ...(KEYWORDS ? ["--var", `KEYWORDS:${KEYWORDS}`] : []),
    ...(LLM_KEY ? ["--var", `LLM_KEY:${LLM_KEY}`, "--var", `LLM_BASE:${LLM_BASE}`, "--var", `LLM_MODEL:${LLM_MODEL}`] : []),
    ...(A_LIVE_URL ? ["--var", `A_LIVE_URL:${A_LIVE_URL}`] : []),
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
