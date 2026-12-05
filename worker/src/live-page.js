// 服务端渲染的实时快讯页（Worker 直接返回 HTML，不依赖前端 fetch / 跨域）
// 用 <meta http-equiv="refresh" content="60"> 每分钟自刷新，任何浏览器都能用。

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function cst(ts) {
  const d = new Date((Number(ts) || 0) * 1000 + 8 * 3600 * 1000);
  return d.toISOString().replace("T", " ").slice(0, 16).replace(/-/g, "/");
}

export function renderLivePage(items, { now = Math.floor(Date.now() / 1000), officialOnly = false, embed = false } = {}) {
  const cards = items
    .map((it) => {
      const imgs = (it.images || [])
        .map((u) => `<a href="${esc(u)}" target="_blank"><img loading="lazy" src="${esc(u)}" alt=""></a>`)
        .join("");
      return `<article class="item">
        <div class="head"><span class="who">@${esc(it.handle)}</span>
          ${it.official ? '<span class="badge">官方</span>' : ""}
          <span class="time">${cst(it.created_at)}</span></div>
        ${it.zh ? `<div class="txt zh">${esc(it.zh)}</div><details class="orig"><summary>原文</summary><div class="txt">${esc(it.text)}</div></details>` : `<div class="txt">${esc(it.text)}</div>`}
        ${imgs ? `<div class="imgs">${imgs}</div>` : ""}
        <div class="meta"><a href="${esc(it.url)}" target="_blank" rel="noopener">原文 ↗</a>${it.likes ? `<span>♥ ${it.likes}</span>` : ""}</div>
      </article>`;
    })
    .join("");

  const newest = items.length ? Math.max(...items.map((i) => i.created_at)) : 0;
  const newestAge = newest ? now - newest : null;
  const ageText = newestAge === null ? "—" : newestAge < 60 ? `${newestAge} 秒前` : `${Math.floor(newestAge / 60)} 分钟前`;

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>AI 实时快讯 · X 监控</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f6f7f9;color:#16181d;font:16px/1.65 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
a{color:#2563eb;text-decoration:none}a:hover{text-decoration:underline}
.top{position:sticky;top:0;z-index:9;background:rgba(255,255,255,.94);border-bottom:1px solid #e5e7eb}
.top-in{max-width:820px;margin:0 auto;padding:12px 20px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.brand{font-weight:700;font-size:18px}.brand em{font-style:normal;color:#2563eb}
.state{font-size:13px;color:#6b7280;display:flex;align-items:center;gap:7px}
.dot{width:8px;height:8px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.18)}
.tabs{margin-left:auto;display:flex;gap:6px}
.tab{border:1px solid #e5e7eb;background:#fff;border-radius:999px;padding:4px 12px;font-size:13px;color:#374151;text-decoration:none}
.tab.on{background:#2563eb;border-color:#2563eb;color:#fff}
.wrap{max-width:820px;margin:0 auto;padding:20px 20px 90px}
.item{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:16px 18px;margin:0 0 14px}
.head{display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:14px;margin-bottom:6px}
.who{font-weight:700;color:#111827}
.badge{font-size:11px;padding:1px 7px;border-radius:999px;background:#ecfdf5;color:#047857;border:1px solid #a7f3d0}
.time{color:#6b7280;font-size:12px}
.txt{white-space:pre-wrap;word-break:break-word;font-size:15px;margin:6px 0}
.txt.zh{font-size:15.5px;color:#111827}
.orig{margin:4px 0 0;font-size:13px}
.orig summary{cursor:pointer;color:#6b7280;font-size:12px;outline:none}
.orig .txt{color:#6b7280;font-size:13.5px;margin-top:6px;padding-left:10px;border-left:2px solid #e5e7eb}
.imgs{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin:10px 0 4px}
.imgs img{width:100%;height:150px;object-fit:cover;border-radius:10px;border:1px solid #e5e7eb;display:block}
.meta{font-size:12px;color:#6b7280;margin-top:6px;display:flex;gap:12px;flex-wrap:wrap}
.empty{text-align:center;color:#6b7280;padding:60px 20px;font-size:14px}
footer{color:#6b7280;font-size:12px;text-align:center;margin-top:24px}
</style>
${embed ? "<style>.top{display:none}</style>" : ""}\n<div class="top"><div class="top-in">
  <div class="brand">AI <em>实时快讯</em></div>
  <div class="state"><span class="dot"></span>服务端渲染 · 每 60 秒自动刷新</div>
  <div class="tabs">
    <a class="tab ${officialOnly ? "" : "on"}" href="/live">精选</a>
    <a class="tab ${officialOnly ? "on" : ""}" href="/live?official=1">官方全部</a>
    <a class="tab" href="/raw">全部原始</a>
  </div>
</div></div>
<div class="wrap">
  <div class="item" style="background:#f0f9ff;border-color:#bae6fd">
    <div style="font-size:13px;color:#0369a1">生成时间 <b>${cst(now)}</b>（北京时间）·
      本次 ${items.length} 条 · 最新一条 <b>${ageText}</b> ·
      下次刷新 <b>60 秒</b>后</div>
  </div>
  ${items.length ? cards : '<div class="empty">暂无数据，等待采集…</div>'}
  <footer>数据源：355 个 AI 相关 X 账号 · Cloudflare Worker 每分钟采集 · 时间均为 UTC+8</footer>
</div></html>`;
}
