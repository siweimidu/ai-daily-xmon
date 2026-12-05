// 运行 B 站置顶评论技能，并处理 Cookie 失效。
//
// 策略（用户要求「Cookie 之后可能会失效，得有应对」）：
//   1. 优先用 BILI_COOKIE（GitHub Secret）或本地 .cookie/cookies.json
//   2. 跑完检查产出：如果 0 条 / 出现登录相关错误 → 判定 Cookie 失效
//   3. 自动降级：把 cookie 挪走，用匿名模式再跑一次（匿名能看公开视频，只是风控概率高些）
//   4. 两种都失败 → 写状态文件，由工作流开 issue 提醒换 Cookie
//
// 产出：skills/bili-pins/out/latest.md（技能原生产物）+ out/_status.json（本次运行状态）

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SKILL_DIR = path.resolve("skills/bili-pins");
const OUT_DIR = path.join(SKILL_DIR, "out");
const COOKIE_PATH = path.join(SKILL_DIR, ".cookie", "cookies.json");
const STATUS_PATH = path.join(OUT_DIR, "_status.json");

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(COOKIE_PATH), { recursive: true });

// 1) 从 Secret 写 cookie
const envCookie = process.env.BILI_COOKIE;
let hasCookie = false;
if (envCookie && envCookie.trim().startsWith("{")) {
  try {
    JSON.parse(envCookie);
    fs.writeFileSync(COOKIE_PATH, envCookie, "utf8");
    hasCookie = true;
    console.log("使用 BILI_COOKIE（GitHub Secret）");
  } catch (e) {
    console.warn("BILI_COOKIE 不是合法 JSON，忽略");
  }
} else if (fs.existsSync(COOKIE_PATH)) {
  hasCookie = true;
  console.log("使用本地 .cookie/cookies.json");
}

function runOnce(label) {
  console.log(`\n=== 运行 ${label} ===`);
  const r = spawnSync(process.execPath, ["scripts/daily.mjs"], {
    cwd: SKILL_DIR,
    stdio: "inherit",
    env: process.env,
  });
  const mdPath = path.join(OUT_DIR, "latest.md");
  let lines = 0;
  if (fs.existsSync(mdPath)) lines = fs.readFileSync(mdPath, "utf8").split("\n").filter((l) => /^\s*\d+\./.test(l)).length;
  return { code: r.status ?? 1, lines };
}

let mode = hasCookie ? "cookie" : "anonymous";
let res = runOnce(mode);

// 2) 判断是否疑似 Cookie 失效
const looksFailed = res.lines < 5;
if (hasCookie && looksFailed) {
  console.warn(`\n⚠ Cookie 模式只产出 ${res.lines} 行，疑似 Cookie 失效，切换匿名模式重试`);
  const bak = COOKIE_PATH + ".bak";
  try {
    if (fs.existsSync(COOKIE_PATH)) fs.renameSync(COOKIE_PATH, bak);
    mode = "anonymous-fallback";
    res = runOnce("匿名降级");
  } catch (e) {
    console.error("降级失败:", e.message);
  }
}

const ok = res.lines >= 5;
const status = {
  at: new Date().toISOString(),
  mode,
  ok,
  lines: res.lines,
  cookie_configured: hasCookie,
  action: ok ? "ok" : "need_cookie_refresh",
  hint: ok
    ? ""
    : "Cookie 可能已失效且匿名模式也没抓到内容。请重新扫码登录生成 .cookie/cookies.json，更新 GitHub Secret BILI_COOKIE。",
};
fs.writeFileSync(STATUS_PATH, JSON.stringify(status, null, 2));
console.log(`\n状态: ${JSON.stringify(status)}`);

if (!ok) process.exit(2);
