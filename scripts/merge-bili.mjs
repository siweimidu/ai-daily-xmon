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

if (!fs.existsSync(BILI)) {
  console.log(`没有 ${BILI}，跳过`);
  process.exit(0);
}

// 当天日报还没生成时（比如上午 10:00 那次），造一个只含 B 站条目的骨架，
// 保证 bili-<date>.html 照样能出，不受日报生成时间影响。
if (!fs.existsSync(REPORT)) {
  const start = Math.floor(new Date(`${DAY}T00:00:00+08:00`).getTime() / 1000);
  fs.writeFileSync(
    REPORT,
    JSON.stringify(
      {
        date: DAY,
        digest: "",
        generated_at: new Date().toISOString(),
        window: { start, end: start + 86400, start_iso: new Date(start * 1000).toISOString(), end_iso: new Date((start + 86400) * 1000).toISOString() },
        stats: { rows: 0, prefiltered: 0, clustered: 0, noise_dropped: 0, events: 0, deduped: 0, llm_enriched: 0, tokens: {} },
        events: [],
        bili_items: [],
        dropped: [],
      },
      null,
      2
    )
  );
  console.log(`当天日报还没生成，先建 ${DAY} 的骨架（只放 B 站快讯）`);
}

const report = JSON.parse(fs.readFileSync(REPORT, "utf8"));
const bj = JSON.parse(fs.readFileSync(BILI, "utf8"));
const list = (bj.items || []).filter((x) => x.text && x.text.length >= 8);

// 补齐推文原文：老版本 bili-*.json 里 tweet 只存了 id/url/图片，没有正文。
// 直接从 D1 按 id 查回来（免费、不调 LLM），这样页面才能显示"贴文"。
async function enrichTweetText() {
  const env = process.env;
  const need = [...new Set(list.filter((x) => x.tweet?.id && !x.tweet.text).map((x) => String(x.tweet.id)))];
  if (!need.length) return;
  const acc = env.CF_ACCOUNT_ID, db = env.CF_D1_DATABASE_ID, tk = env.CF_API_TOKEN;
  if (!acc || !db || !tk) { console.log("没配 CF 凭证，跳过原文补齐"); return; }
  const map = new Map();
  for (let i = 0; i < need.length; i += 50) {
    const chunk = need.slice(i, i + 50);
    const ph = chunk.map(() => "?").join(",");
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acc}/d1/database/${db}/query`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tk}`, "content-type": "application/json" },
        body: JSON.stringify({ sql: `SELECT id, text, zh FROM tweets WHERE id IN (${ph})`, params: chunk }),
      });
      const j = await res.json();
      for (const r of j.result?.[0]?.results ?? []) map.set(String(r.id), r);
    } catch (e) {
      console.warn("查原文失败:", e.message);
    }
  }
  let n = 0;
  for (const x of list) {
    const r = map.get(String(x.tweet?.id));
    if (r) { x.tweet.text = r.text || ""; if (!x.tweet.zh) x.tweet.zh = r.zh || ""; n++; }
  }
  console.log(`补齐推文原文 ${n}/${need.length} 条`);
}
await enrichTweetText();

// 没有 tweet 的补一个 X 搜索链接（老数据可能没存 search_url）
for (const x of list) {
  if (x.tweet || x.search_url) continue;
  const kw = (String(x.text).match(/\b[A-Za-z][A-Za-z0-9]{1,}[- ]?(?:\d+(?:\.\d+)?|[A-Z]\d+)(?:[- ][A-Za-z0-9.]+)*/g) || []).slice(0, 2);
  const q = kw.length ? kw.join(" OR ") : String(x.text).slice(0, 24);
  x.search_url = `https://x.com/search?q=${encodeURIComponent(q)}&f=live`;
}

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
        handle: t?.handle || "X搜索",
        monitored: t?.handle || "",
        tier: t ? "X" : "BILI",
        url: t?.url || it.search_url || "",
        created_at: t?.created_at || Math.floor(Date.now() / 1000),
        zh: t?.zh || it.text,
        summary: t?.text || "",
        tweet_text: t?.text || "",
        tweet_zh: t?.zh || "",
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
report.stats = { ...(report.stats || {}), bili_count: biliEvents.length, bili_tokens: bj.tokens?.total ?? 0 };
fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
console.log(`写入 bili_items ${biliEvents.length} 条（主日报 ${(report.events || []).length} 条保持不变）`);

// 重渲染（不调用 LLM）
const r = spawnSync(process.execPath, ["report/src/generate.mjs", "--date", DAY, "--render-only"], {
  stdio: "inherit",
  env: process.env,
});
if (r.status !== 0) { console.error("重渲染失败"); process.exit(1); }
console.log("重渲染完成");
