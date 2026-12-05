// 把 B 站置顶评论清单合并进当天已有的日报，然后重渲染（不调用 LLM，零 token）
// 用法: node scripts/merge-bili.mjs [YYYY-MM-DD]
//
// 逻辑：读 report/out/<date>.json（已有日报）→ 用 bili-<date>.json 重建「快讯」类目事件
// → 写回 JSON → 调用 generate.mjs --render-only 重渲染 HTML/MD/RSS

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const DAY = process.argv[2] || new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const OUT_DIR = "report/out";
const REPORT = path.join(OUT_DIR, `${DAY}.json`);
const BILI = path.join(OUT_DIR, `bili-${DAY}.json`);

if (!fs.existsSync(REPORT)) {
  console.log(`没有 ${REPORT}，跳过（当天日报还没生成）`);
  process.exit(0);
}
if (!fs.existsSync(BILI)) {
  console.log(`没有 ${BILI}，跳过`);
  process.exit(0);
}

const report = JSON.parse(fs.readFileSync(REPORT, "utf8"));
const bj = JSON.parse(fs.readFileSync(BILI, "utf8"));
const list = (bj.items || []).filter((x) => x.text && x.text.length >= 8);

// 按公司首次出现顺序给重要度（与 generate.mjs 保持一致）
const order = new Map();
for (const it of list) {
  const c = it.company || "其他";
  if (!order.has(c)) order.set(c, order.size);
}
const impOf = (c) => {
  const i = order.get(c || "其他") ?? 99;
  if (i < 5) return 5;
  if (i < 15) return 4;
  return 3;
};

const biliEvents = list.map((it, n) => {
  const t = it.tweet;
  const media = (t?.images || []).map((u, i) => ({ kind: "image", idx: i, src_url: u, ext: "jpg" }));
  return {
    event_key: `bili-${n}-${String(it.text).slice(0, 12)}`,
    title_zh: it.text,
    category: "快讯",
    importance: impOf(it.company),
    ai_related: true,
    rumor: false,
    merged_from: 1,
    from_bilibili: true,
    company: it.company || "",
    sources: [
      {
        id: t?.id || `bili-${n}`,
        handle: t?.handle || "B站置顶评论",
        monitored: t?.handle || "",
        tier: t ? "X" : "BILI",
        url: t?.url || "",
        created_at: t?.created_at || Math.floor(Date.now() / 1000),
        zh: it.text,
        summary: it.text,
        metrics: {},
        media,
        quoted: null,
      },
    ],
  };
});

// 先做一次迁移：老版本把 B 站条目混在 events 里，这里把它们挪出去
const before = (report.events || []).length;
const mixed = (report.events || []).filter((e) => e.from_bilibili || e.category === "快讯");
if (mixed.length) {
  report.events = (report.events || []).filter((e) => !(e.from_bilibili || e.category === "快讯"));
  console.log(`迁移：从 events 移出 ${mixed.length} 条旧 B 站条目（${before} → ${report.events.length}）`);
}

// B 站快讯单独存 bili_items，**不混进主日报的 events**（避免把精华淹掉）
report.bili_items = biliEvents;
report.stats = { ...(report.stats || {}), bili_count: biliEvents.length };
fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
console.log(`写入 bili_items ${biliEvents.length} 条（主日报 ${(report.events || []).length} 条保持不变）`);

// 重渲染（不调用 LLM）
const r = spawnSync(process.execPath, ["report/src/generate.mjs", "--date", DAY, "--render-only"], {
  stdio: "inherit",
  env: process.env,
});
if (r.status !== 0) { console.error("重渲染失败"); process.exit(1); }
console.log("重渲染完成");
