// 生成 GitHub Pages 的索引页（列出所有日期）
import fs from "node:fs";

const OUT = "_site";
fs.mkdirSync(OUT, { recursive: true });

for (const f of fs.readdirSync("report/out")) {
  if (/\.(html|md|json)$/.test(f)) fs.copyFileSync(`report/out/${f}`, `${OUT}/${f}`);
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
    try {
      n = JSON.parse(fs.readFileSync(`report/out/${d}.json`, "utf8")).events.length;
    } catch {}
    return `<li><a href="./${f}">${d}</a><span>${n} 个事件</span></li>`;
  })
  .join("\n");

fs.writeFileSync(
  `${OUT}/index.html`,
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 日报 · X 实时监控</title>
<style>
body{font:16px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;max-width:720px;margin:56px auto;padding:0 20px;color:#16181d;background:#fff}
h1{font-size:28px;margin:0 0 6px}
p.sub{color:#6b7280;font-size:14px;margin:0 0 28px}
ul{list-style:none;padding:0}
li{display:flex;justify-content:space-between;align-items:center;padding:14px 0;border-bottom:1px solid #f0f1f3}
a{color:#2563eb;text-decoration:none;font-weight:600;font-size:17px}
a:hover{text-decoration:underline}
span{color:#9ca3af;font-size:13px}
</style>
<h1>AI 日报 · X 实时监控</h1>
<p class="sub">355 个 AI 相关 X 账号 · 每分钟采集 · 每天 06:30 自动生成</p>
<ul>${rows}</ul>
</html>`
);
console.log(`索引页已生成，${files.length} 期`);
