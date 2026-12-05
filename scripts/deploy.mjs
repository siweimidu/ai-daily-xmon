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

// GitHub 派发用：Worker 每天 22:30 UTC 调用 GitHub API 触发日报（GitHub 自带 schedule 在本仓库不生效）
import fs from "node:fs";
let GH_TOKEN = process.env.GH_DISPATCH_TOKEN || "";
if (!GH_TOKEN && fs.existsSync(".gh-token")) GH_TOKEN = fs.readFileSync(".gh-token", "utf8").trim();
const GH_REPO = process.env.GH_REPO || "siweimidu/ai-daily-xmon";

// 翻译用 LLM：从本地密钥池文件读，不写进仓库（仓库是公开的）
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
else console.warn("⚠ 没有 LLM_KEY，Worker 不会翻译推文");

// 关键词列表：从 config/rules.json 读，传给 Worker（之前漏了，导致 keyword_hit 永远是 0）
let KEYWORDS = "";
try {
  const rules = JSON.parse(fs.readFileSync("config/rules.json", "utf8"));
  KEYWORDS = (rules.keywords || []).join(",");
  console.log(`关键词 ${(rules.keywords || []).length} 个，长度 ${KEYWORDS.length} 字符`);
} catch (e) {
  console.warn("读取 config/rules.json 失败:", e.message);
}
if (!GH_TOKEN) {
  console.warn("⚠ 没有 GH_DISPATCH_TOKEN：Worker 将无法主动派发日报/快讯（CI 里必须配这个 Secret）");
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
      "BUDGET:28",
      "COLD_START_MIN:720",
      `RUN_TOKEN:${RUN_TOKEN}`,
      `MEDIA_URL:${MEDIA_URL}`,
      ...(GH_TOKEN ? [`GH_DISPATCH_TOKEN:${GH_TOKEN}`] : []),
      `GH_REPO:${GH_REPO}`,
      ...(KEYWORDS ? [`KEYWORDS:${KEYWORDS}`] : []),
      ...(LLM_KEY ? [`LLM_KEY:${LLM_KEY}`, `LLM_BASE:${LLM_BASE}`, `LLM_MODEL:${LLM_MODEL}`] : []),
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
