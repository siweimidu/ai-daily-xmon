// 生成 GitHub Pages 的索引页（列出所有日期）
import fs from "node:fs";

const OUT = "_site";
fs.mkdirSync(OUT, { recursive: true });

for (const f of fs.readdirSync("report/out")) {
  if (/\.(html|md|json|xml)$/.test(f)) fs.copyFileSync(`report/out/${f}`, `${OUT}/${f}`);
}

// 实时快讯页（前端轮询 Worker 的 /api/live）
if (fs.existsSync("web/live.html")) {
  fs.copyFileSync("web/live.html", `${OUT}/live.html`);
  console.log("已复制 live.html");
}

const files = fs
  .readdirSync("report/out")
  .filter((f) => /^\d{4}-\d{2}-\d{2}\.html$/.test(f))
  .sort()
  .reverse();

const rows = files
  .map((f) => {
    const d = f.replace(".html", "");
    let n = 0;
    let digest = "";
    try {
      const j = JSON.parse(fs.readFileSync(`report/out/${d}.json`, "utf8"));
      n = j.events.length;
      digest = String(j.digest || "").replace(/<[^>]+>/g, "").slice(0, 150);
    } catch {}
    return `<li>
      <a href="./${f}">${d}</a>
      <span>${n} 个事件</span>
      ${digest ? `<p>${digest}${digest.length >= 150 ? "…" : ""}</p>` : ""}
    </li>`;
  })
  .join("\n");

fs.writeFileSync(
  `${OUT}/index.html`,
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 日报 · X 实时监控</title>
<link rel="alternate" type="application/rss+xml" title="AI 日报 RSS" href="./feed.xml">
<style>
body{font:16px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;max-width:760px;margin:56px auto;padding:0 20px;color:#16181d;background:#fff}
h1{font-size:28px;margin:0 0 6px}
p.sub{color:#6b7280;font-size:14px;margin:0 0 28px}
ul{list-style:none;padding:0}
li{padding:18px 0;border-bottom:1px solid #f0f1f3}
li a{color:#2563eb;text-decoration:none;font-weight:600;font-size:17px}
li a:hover{text-decoration:underline}
li span{color:#9ca3af;font-size:13px;margin-left:10px}
li p{margin:8px 0 0;color:#6b7280;font-size:13px;line-height:1.65}
.rss{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:#c2410c;text-decoration:none;border:1px solid #fed7aa;background:#fff7ed;padding:3px 10px;border-radius:999px}
</style>
<h1>AI 日报 · X 实时监控</h1>
<p class="sub">355 个 AI 相关 X 账号 · 每分钟采集 · 每天 06:30 自动生成 ·
  <a class="rss" href="./live.html" style="background:#eff6ff;border-color:#bfdbfe;color:#1d4ed8">🔴 实时快讯</a>
  <a class="rss" href="./feed.xml">RSS 订阅</a></p>
<ul>${rows}</ul>
</html>`
);
console.log(`索引页已生成，${files.length} 期`);

// 汇总 RSS：取最近 10 期，合成一个可订阅的 feed.xml
const escXml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));

const items = [];
for (const f of files.slice(0, 10)) {
  const d = f.replace(".html", "");
  try {
    const j = JSON.parse(fs.readFileSync(`report/out/${d}.json`, "utf8"));
    for (const e of (j.events || []).slice(0, 20)) {
      const lead = (e.sources && e.sources[0]) || {};
      items.push(`    <item>
      <title>${escXml(e.title_zh)}</title>
      <link>${escXml(lead.url || `https://siweimidu.github.io/ai-daily-xmon/${f}`)}</link>
      <guid isPermaLink="false">${escXml(d)}-${escXml(e.event_key)}</guid>
      <pubDate>${new Date((lead.created_at || 0) * 1000 || Date.now()).toUTCString()}</pubDate>
      <category>${escXml(e.category)}</category>
      <description>${escXml((e.sources || []).slice(0, 3).map((s) => `@${s.handle}：${s.summary || ""}`).join(" / "))}</description>
    </item>`);
    }
  } catch {}
}
fs.writeFileSync(
  `${OUT}/feed.xml`,
  `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>AI 日报 · X 实时监控</title>
  <link>https://siweimidu.github.io/ai-daily-xmon/</link>
  <description>355 个 AI 相关 X 账号，每分钟采集，每天自动生成的中文 AI 日报</description>
  <language>zh-cn</language>
  <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items.join("\n")}
</channel></rss>`
);
console.log(`RSS 已生成，${items.length} 条`);

