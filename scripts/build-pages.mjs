// 生成 GitHub Pages 的索引页（列出所有日期）
import fs from "node:fs";

const OUT = "_site";
// 实时快讯动态页走哪个 Worker。账号 A 额度满时切到账号 B。
const API_BASE = process.env.API_BASE || "https://ai-xmon-b-0.aixmon-b352.workers.dev";
fs.mkdirSync(OUT, { recursive: true });

// 历史日报里可能还带着「原始推文/只看中文」的旧导航，复制时统一剥掉，避免死链
const stripOldNav = (s) =>
  s
    .replace(/\n[ \t]*<a class="n" href="\.\/raw\.html">原始推文<\/a>/g, "")
    .replace(/\n[ \t]*<a class="n" href="\.\/zh\.html">只看中文<\/a>/g, "")
    .replace(/[ \t]*<a class="rawlink"[^>]*>查看全部[^<]*原始推文[^<]*<\/a>/g, "");

for (const f of fs.readdirSync("report/out")) {
  if (/\.(md|json|xml)$/.test(f)) { fs.copyFileSync(`report/out/${f}`, `${OUT}/${f}`); continue; }
  if (f.endsWith(".html")) { fs.writeFileSync(`${OUT}/${f}`, stripOldNav(fs.readFileSync(`report/out/${f}`, "utf8"))); continue; }
}

// 实时快讯页在下面「2)」处统一生成（复用日报 CSS，见 buildLive）
// Agent 接入说明页（MCP + RSS）
if (fs.existsSync("web/agent.html")) {
  fs.copyFileSync("web/agent.html", `${OUT}/agent.html`);
  console.log("已复制 agent.html");
}

const files = fs
  .readdirSync("report/out")
  .filter((f) => /^\d{4}-\d{2}-\d{2}\.html$/.test(f))
  .sort()
  .reverse();

// 顶部切换按钮（静态页共用一套）
const navHtml = (active) => `<nav class="nav4"><div class="nav4-in">
  <a class="n${active === "" ? " on" : ""}" href="./">今天的日报</a>
  <a class="n${active === "live.html" ? " on" : ""}" href="./live.html">实时快讯</a>
  <a class="n${active === "bili.html" ? " on" : ""}" href="./bili.html">B站快讯</a>
  <a class="n${active === "bili-timeline.html" ? " on" : ""}" href="./bili-timeline.html">B站时间轴</a>
  <a class="n${active === "agent.html" ? " on" : ""}" href="./agent.html">Agent 接入</a>
  <a class="n" href="./feed.xml">RSS</a>
  <a class="arc" href="./archive.html">历史日报 →</a>
</div></nav>`;

const NAV_CSS = `
*{box-sizing:border-box}
body{margin:0;background:#f6f7f9;color:#16181d;font:16px/1.7 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
a{color:#2563eb;text-decoration:none}a:hover{text-decoration:underline}
.nav4{position:sticky;top:0;z-index:60;background:#fff;border-bottom:1px solid #e5e7eb}
.nav4-in{max-width:1200px;margin:0 auto;padding:0 20px;display:flex;gap:4px;align-items:center;overflow-x:auto}
.nav4 .n{padding:11px 14px;font-size:14px;color:#4b5563;white-space:nowrap;border-bottom:2px solid transparent;text-decoration:none}
.nav4 .n.on{color:#2563eb;border-bottom-color:#2563eb;font-weight:600}
.nav4 .arc{margin-left:auto;font-size:12.5px;color:#9ca3af;padding:11px 6px;text-decoration:none;white-space:nowrap}
`;

const wrap = (title, active, body, extraCss = "") => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<link rel="alternate" type="application/rss+xml" title="AI 日报 RSS" href="./feed.xml">
<style>${NAV_CSS}${extraCss}</style>
${navHtml(active)}
${body}</html>`;

// 1) 默认主页 = 最新一期**有事件**的日报
//    B 站流程在没有当天日报时会建一个 0 事件的骨架，不能让它顶掉首页。
let latest = files[0];
for (const f of files) {
  try {
    const j = JSON.parse(fs.readFileSync(`report/out/${f.replace(".html", ".json")}`, "utf8"));
    if ((j.events || []).length > 0) { latest = f; break; }
  } catch {}
}
if (latest) {
  fs.writeFileSync(`${OUT}/index.html`, stripOldNav(fs.readFileSync(`report/out/${latest}`, "utf8")));
  console.log(`主页 = ${latest}`);
}
// 2) 实时快讯页：复用「今天的日报」那套 CSS，前端拉 Worker 的 /api/live 渲染
//    （与日报 100% 同款版面：nav4 / topbar / 三栏 / 分类目录 + 序号目录 / 卡片 / 灯箱）
(function buildLive() {
  const tpl = fs.readFileSync("web/live.html", "utf8");
  let dailyCss = "";
  try {
    const idx = fs.readFileSync(`${OUT}/index.html`, "utf8");
    const m = idx.match(/<style>([\s\S]*?)<\/style>/);
    if (m) dailyCss = m[1];
  } catch {}
  const html = tpl
    .replace("<!--DAILY_CSS-->", dailyCss)
    .replace(/__API_BASE__/g, API_BASE);
  fs.writeFileSync(`${OUT}/live.html`, html);
  console.log(`已生成 live.html（复用日报 CSS ${dailyCss.length} 字节 + /api/live）`);
})();

// 快讯墙页已移除（与「实时快讯」内容重复，用户要求不要重复页面；全量 AI 观感由实时快讯页承担）

// 2.6) 漏斗调试页：静态读取当日 debug-<date>.json
(function buildDebug() {
  const base = latest ? latest.replace(".html", "") : (files[0] || "").replace(".html", "");
  let dailyCss = "";
  try {
    const idx = fs.readFileSync(`${OUT}/index.html`, "utf8");
    const m = idx.match(/<style>([\s\S]*?)<\/style>/);
    if (m) dailyCss = m[1];
  } catch {}
  let ok = false;
  try { fs.copyFileSync(`report/out/debug-${base}.json`, `${OUT}/debug.json`); ok = true; } catch {}
  const tpl = fs.readFileSync("web/debug.html", "utf8");
  fs.writeFileSync(`${OUT}/debug.html`, tpl.replace("<!--DAILY_CSS-->", dailyCss));
  console.log(`已生成 debug.html（${ok ? "debug-" + base + ".json" : "暂无 debug 数据"}）`);
})();

// 2.7) B站两页：时间轴页(原样清单) + 快讯页(LLM编号清单+Apify贴文)，都读 bili-apify-<date>.json
(function buildBili() {
  let af = [];
  try { af = fs.readdirSync("report/out").filter((f) => /^bili-apify-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse(); } catch {}
  const pickF = af.length ? af[0] : null;
  const date = pickF ? ((pickF.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || "") : new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const R2B = (process.env.R2_PUBLIC_BASE || "https://pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev").replace(/\/$/, "");
  const mediaUrl = (s, m) => { const d = new Date((s.created_at || 0) * 1000); const y = d.getUTCFullYear(), mo = String(d.getUTCMonth() + 1).padStart(2, "0"), da = String(d.getUTCDate()).padStart(2, "0"); const ext = m.ext || (m.kind === "video" ? "mp4" : "jpg"); return R2B + "/media/" + y + "/" + mo + "/" + da + "/" + s.id + "/" + m.kind + "_" + (m.idx == null ? 0 : m.idx) + "." + ext; };
  let quick = null;
  // 优先：用「当天日报的 bili_items」——已语义去重、已配推文+R2图文(数据库里现成的)
  try {
    const repF = "report/out/" + date + ".json";
    if (fs.existsSync(repF)) {
      const rep = JSON.parse(fs.readFileSync(repF, "utf8"));
      const bi = rep.bili_items || [];
      const ws = rep.window && rep.window.start, we = rep.window && rep.window.end;
      const inWin = (s) => !ws || ((s.created_at || 0) >= ws && (s.created_at || 0) < (we || 9e18));
      const curated = [];
      for (const b of bi) {
        const ss = (b.sources || []).filter((s) => s && s.url && inWin(s));
        if (!ss.length) continue; // 只收今天窗口内的
        const hasM = (s) => (s.media || []).some((m) => m.kind === "image" || m.kind === "thumb" || m.kind === "video");
        ss.sort((a, c) => (hasM(c) ? 1 : 0) - (hasM(a) ? 1 : 0) || ((c.metrics && c.metrics.views) || 0) - ((a.metrics && a.metrics.views) || 0));
        const s = ss[0];
        const imgs = (s.media || []).filter((m) => m.kind === "image" || m.kind === "thumb").map((m) => mediaUrl(s, m));
        const vm = (s.media || []).find((m) => m.kind === "video");
        const imp = Number(b.importance) || 3;
        curated.push({ title: b.title_zh || "", priority: imp, confidence: Math.max(0.5, Math.min(0.95, 0.58 + 0.06 * imp + (imgs.length ? 0.05 : 0))), date: rep.date || date, no: curated.length + 1, tweet: { url: s.url, author: (s.handle || "").replace(/^@/, ""), name: s.name || "", text: String(s.zh || s.tweet_zh || s.summary || "").slice(0, 900), images: imgs.slice(0, 4), video: vm ? mediaUrl(s, vm) : "", likes: (s.metrics && s.metrics.likes) || 0, views: (s.metrics && s.metrics.views) || 0, via: "dailyreport" } });
      }
      if (curated.length) quick = { date: rep.date || date, curated };
    }
  } catch (e) { console.log("从日报 bili_items 构建失败，回退 bili-apify：", e.message); }
  let dailyCss = "";
  try { const idx = fs.readFileSync(`${OUT}/index.html`, "utf8"); const m = idx.match(/<style>([\s\S]*?)<\/style>/); if (m) dailyCss = m[1]; } catch {}
  let ok = false;
  if (quick) { try { fs.writeFileSync(`${OUT}/bili-quick.json`, JSON.stringify(quick)); ok = true; console.log(`bili-quick ← 当天日报 bili_items：${quick.curated.length} 条，有图 ${quick.curated.filter((x) => x.tweet.images.length).length}，有视频 ${quick.curated.filter((x) => x.tweet.video).length}`); } catch {} }
  if (pickF) { try { fs.copyFileSync("report/out/" + pickF, `${OUT}/bili-apify.json`); if (!ok) { fs.copyFileSync("report/out/" + pickF, `${OUT}/bili-quick.json`); ok = true; console.log("bili-quick ← 回退 bili-apify：" + pickF); } } catch {} }
  const tlTpl = fs.readFileSync("web/bili-timeline.html", "utf8");
  fs.writeFileSync(`${OUT}/bili-timeline.html`, tlTpl.replace("<!--DAILY_CSS-->", dailyCss));
  const qTpl = fs.readFileSync("web/bili.html", "utf8");
  fs.writeFileSync(`${OUT}/bili.html`, qTpl.replace("<!--DAILY_CSS-->", dailyCss));
  console.log(`已生成 bili-timeline.html + bili.html`);
  try { if (fs.existsSync("web/bili-media")) fs.cpSync("web/bili-media", `${OUT}/bili-media`, { recursive: true }); } catch {}
})();

// 兜底：只有当上面没生成 bili.html 时，才用技能产物或占位符（避免覆盖 web/bili.html 生成的快讯页）
if (!fs.existsSync(`${OUT}/bili.html`)) {
  const biliFiles = fs.readdirSync("report/out").filter((f) => /^bili-\d{4}-\d{2}-\d{2}\.html$/.test(f)).sort().reverse();
  if (biliFiles.length) {
    fs.writeFileSync(`${OUT}/bili.html`, stripOldNav(fs.readFileSync(`report/out/${biliFiles[0]}`, "utf8")));
    console.log(`bili.html = ${biliFiles[0]}`);
  } else {
    fs.writeFileSync(`${OUT}/bili.html`, wrap("B站快讯", "bili.html", `<div style="padding:60px 20px;text-align:center;color:#6b7280">暂无 B 站快讯</div>`));
  }
}

// 3) 历史日报列表
const rows = files
  .map((f) => {
    const d = f.replace(".html", "");
    let n = 0;
    let digest = "";
    try {
      const j = JSON.parse(fs.readFileSync(`report/out/${d}.json`, "utf8"));
      n = j.events.length;
      // 摘要是 Markdown（含 **粗体**），要转成 HTML 再输出，否则页面上会显示一堆星号
    let dtxt = String(j.digest || "").replace(/<[^>]+>/g, "").slice(0, 170);
    dtxt = dtxt.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    dtxt = dtxt.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\*\*/g, "");
    digest = dtxt;
    } catch {}
    return `<li>
      <a href="./${f}">${d}</a>
      <span>${n} 个事件</span>
      ${digest ? `<p>${digest}${digest.length >= 150 ? "…" : ""}</p>` : ""}
    </li>`;
  })
  .join("\n");

fs.writeFileSync(
  `${OUT}/archive.html`,
  wrap(
    "历史日报 · AI 日报",
    "archive.html",
    `<div class="wrap">
  <h1>历史日报</h1>
  <p class="sub">355 个 AI 相关 X 账号 · 每分钟采集 · 每天 09:00 自动生成 · <a href="./feed.xml">RSS 订阅</a></p>
  <ul>${rows}</ul>
</div>`,
    `.wrap{max-width:820px;margin:0 auto;padding:36px 20px 80px}
h1{font-size:26px;margin:0 0 4px}
p.sub{color:#6b7280;font-size:13.5px;margin:0 0 24px}
ul{list-style:none;padding:0}
li{padding:16px 0;border-bottom:1px solid #e5e7eb}
li a{font-weight:600;font-size:17px}
li span{color:#9ca3af;font-size:13px;margin-left:10px}
li p{margin:7px 0 0;color:#6b7280;font-size:13px;line-height:1.65}`
  )
);
console.log(`历史页已生成，${files.length} 期`);

// 汇总 RSS：取最近 10 期，合成一个可订阅的 feed.xml
const escXml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));

const items = [];
const pickImgs = (e) => {
  const out = [];
  for (const s of e.sources || []) {
    for (const m of s.media || []) {
      if (!m.src_url) continue;
      if (m.kind === "image" || m.kind === "thumb") out.push(m.src_url);
      if (out.length >= 3) return out;
    }
  }
  return out;
};

for (const f of files.slice(0, 10)) {
  const d = f.replace(".html", "");
  try {
    const j = JSON.parse(fs.readFileSync(`report/out/${d}.json`, "utf8"));
    for (const e of (j.events || []).slice(0, 20)) {
      const lead = (e.sources && e.sources[0]) || {};
      const imgs = pickImgs(e);
      const html = [
        `<h2>${escXml(e.title_zh)}</h2>`,
        ...imgs.map((u) => `<p><img src="${escXml(u)}" alt="" style="max-width:100%"></p>`),
        ...(e.sources || []).slice(0, 4).map(
          (s) =>
            `<p><strong>@${escXml(s.handle)}</strong>${s.zh ? `<br>${escXml(s.zh)}` : ""}${
              s.url ? `<br><a href="${escXml(s.url)}">原文</a>` : ""
            }</p>`
        ),
      ].join("\n");
      const enc = imgs.length
        ? `\n      <enclosure url="${escXml(imgs[0])}" type="image/jpeg" length="0"/>` +
          imgs.map((u) => `\n      <media:content url="${escXml(u)}" medium="image"/>`).join("")
        : "";
      items.push(`    <item>
      <title>${escXml(e.title_zh)}</title>
      <link>${escXml(lead.url || `https://siweimidu.github.io/ai-daily-xmon/${f}`)}</link>
      <guid isPermaLink="false">${escXml(d)}-${escXml(e.event_key)}</guid>
      <pubDate>${new Date((lead.created_at || 0) * 1000 || Date.now()).toUTCString()}</pubDate>
      <category>${escXml(e.category)}</category>
      <description>${escXml((e.sources || []).slice(0, 3).map((s) => `@${s.handle}：${s.summary || ""}`).join(" / "))}</description>
      <content:encoded><![CDATA[${html}]]></content:encoded>${enc}
    </item>`);
    }
  } catch {}
}
fs.writeFileSync(
  `${OUT}/feed.xml`,
  `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
     xmlns:content="http://purl.org/rss/1.0/modules/content/"
     xmlns:media="http://search.yahoo.com/mrss/"
     xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>AI 日报 · X 实时监控</title>
  <link>https://siweimidu.github.io/ai-daily-xmon/</link>
  <atom:link href="https://siweimidu.github.io/ai-daily-xmon/feed.xml" rel="self" type="application/rss+xml"/>
  <description>355 个 AI 相关 X 账号，每分钟采集，每天自动生成的中文 AI 日报（含图文）</description>
  <language>zh-cn</language>
  <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items.join("\n")}
</channel></rss>`
);
console.log(`RSS 已生成，${items.length} 条（含图文）`);

