// 服务端渲染的实时快讯页（Worker 直接返回 HTML）。
// 版面直接复用「今天的日报」那套 CSS 与卡片结构（nav4 / card / src-head / zh / imgs / tier / time），
// 做到「跟日报长得一样」。同时针对实时场景加了：大公司置顶条、5 分钟绿点、筛选、30 秒刷新。
// 图片走 Worker 的 /img 代理（国内 pbs.twimg.com 直连打不开）。

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = (n) => String(n).padStart(2, "0");
function cst(ts) {
  const d = new Date((Number(ts) || 0) * 1000 + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
function rel(ts, now) {
  const d = Math.max(0, now - (Number(ts) || 0));
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return `${Math.floor(d / 86400)} 天前`;
}

// —— 复用日报的 CSS（与今天的日报完全同一套视觉）——
const REPORT_CSS = `
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:#f6f7f9;color:#16181d;font:16px/1.65 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
a{color:inherit}
.nav4{position:sticky;top:0;z-index:60;background:#fff;border-bottom:1px solid #e5e7eb}
.nav4-in{max-width:1200px;margin:0 auto;padding:0 20px;display:flex;gap:4px;align-items:center;overflow-x:auto}
.nav4 .n{padding:11px 14px;font-size:14px;color:#4b5563;text-decoration:none;white-space:nowrap;border-bottom:2px solid transparent}
.nav4 .n:hover{color:#111827}
.nav4 .n.on{color:#2563eb;border-bottom-color:#2563eb;font-weight:600}
.nav4 .arc{margin-left:auto;font-size:12.5px;color:#9ca3af;padding:11px 6px;text-decoration:none;white-space:nowrap}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:22px 24px;margin:0 0 18px}
.card.off{border-left:4px solid #2563eb}
.src{border-top:none;padding:0}
.src-head{display:flex;gap:10px;align-items:center;font-size:14px;margin-bottom:5px;flex-wrap:wrap}
.src-head a{color:#2563eb;text-decoration:none;font-weight:600;padding:3px 0;display:inline-block;min-height:24px;line-height:18px}
.tier{font-size:12px;background:#eef2ff;color:#3730a3;padding:2px 8px;border-radius:999px;line-height:20px}
.tier.big{background:#fff7ed;color:#c2410c}
.tier.leak{background:#fef3c7;color:#92400e}
.time{color:#6b7280;font-size:12px}
.tm{color:#6b7280;font-size:12px;display:inline-flex;align-items:center;gap:5px}
.tm.fresh{color:#059669;font-weight:600}
.tm i{width:7px;height:7px;border-radius:50%;background:#10b981;display:inline-block;box-shadow:0 0 0 3px #d1fae5}
.zh{margin:6px 0;font-size:16px;max-width:44em;overflow-wrap:anywhere;word-break:break-word;color:#111827}
.orig{margin:6px 0}
.orig summary{font-size:12.5px;color:#9ca3af;cursor:pointer}
.orig div{margin-top:4px;font-size:14px;color:#6b7280;white-space:pre-wrap;border-left:2px solid #eef0f3;padding-left:9px;overflow-wrap:anywhere}
.imgs{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px;margin:10px 0}
.imgs img{width:100%;height:170px;object-fit:cover;border-radius:10px;border:1px solid #e5e7eb;display:block;transition:transform .15s}
.lb{cursor:zoom-in;display:block;line-height:0}
.lb:hover img{transform:scale(1.03)}
.meta{color:#6b7280;font-size:12px;margin-top:8px;display:flex;gap:14px;align-items:center}
.meta a{margin-left:auto;color:#2563eb}
.wrap{max-width:1200px;margin:0 auto;padding:24px 20px 80px}
h1{font-size:28px;margin:0 0 6px}
.sub{color:#6b7280;font-size:13px;margin-bottom:16px}
.sub b{color:#111827}.sub .g{color:#059669}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 18px}
.tab{border:1px solid #e5e7eb;background:#fff;border-radius:999px;padding:5px 13px;font-size:13px;color:#374151;cursor:pointer;transition:.15s}
.tab:hover{border-color:#93c5fd}
.tab.on{background:#2563eb;border-color:#2563eb;color:#fff}
.pinned{background:linear-gradient(180deg,#fff7ed,#fffdf8);border:1px solid #fed7aa;border-radius:14px;padding:14px 18px 8px;margin:0 0 18px}
.pinned h2{font-size:15px;margin:0 0 8px;color:#c2410c}
.pin{display:flex;gap:10px;align-items:center;padding:7px 2px;border-top:1px dashed #fde6c8;color:#33251a;font-size:13.5px;white-space:nowrap;overflow:hidden;text-decoration:none}
.pin:first-of-type{border-top:0}
.pin .pw{font-weight:700;color:#9a3412;flex:0 0 auto}
.pin .pt{color:#4b4238;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
.pin .pa{color:#b45309;flex:0 0 auto;font-size:12.5px;display:inline-flex;align-items:center;gap:4px}
.pin.fresh .pa{color:#059669;font-weight:600}
.pin .pa i{width:6px;height:6px;border-radius:50%;background:#10b981;display:inline-block}
.empty{text-align:center;color:#8b93a1;padding:56px 0}
footer{color:#6b7280;font-size:12px;text-align:center;margin-top:28px}
@media(max-width:900px){.imgs img{height:150px}.wrap{padding:16px 12px 60px}}
`;

const NAV = `<nav class="nav4"><div class="nav4-in">
  <a class="n" href="./">今天的日报</a>
  <a class="n on" href="./live.html">实时快讯</a>
  <a class="n" href="./bili.html">B站快讯</a>
  <a class="n" href="./agent.html">Agent 接入</a>
  <a class="n" href="./feed.xml">RSS</a>
  <a class="arc" href="./archive.html">历史日报 →</a>
</div></nav>`;

export function renderLivePage(items, { now = Math.floor(Date.now() / 1000), officialOnly = false, embed = false } = {}) {
  const officialCount = items.filter((it) => it.official).length;
  const freshCount = items.filter((it) => now - (it.created_at || 0) < 300).length;
  const zhCount = items.filter((it) => it.zh).length;
  const newest = items.length ? rel(items[0].created_at, now) : "-";

  const officialItems = items.filter((it) => it.official);
  const pinned = officialItems
    .slice(0, 8)
    .map((it) => {
      const fresh = now - (it.created_at || 0) < 300;
      const snippet = esc(String(it.zh || it.text || "").replace(/\s+/g, " ").slice(0, 76));
      return `<a class="pin ${fresh ? "fresh" : ""}" href="${esc(it.url)}" target="_blank" rel="noopener">
        <span class="pw">@${esc(it.handle)}</span><span class="pt">${snippet}</span>
        <span class="pa">${fresh ? "<i></i>" : ""}${rel(it.created_at, now)}</span></a>`;
    })
    .join("");

  const cards = items
    .map((it) => {
      const imgs = (it.images || [])
        .slice(0, 4)
        .map((u) => `<a class="lb" href="${esc(u)}" target="_blank"><img loading="lazy" src="${esc(u)}" alt=""></a>`)
        .join("");
      const fresh = now - (it.created_at || 0) < 300;
      const zh = it.zh || "";
      const orig = zh && zh !== it.text ? `<details class="orig"><summary>原文</summary><div>${esc(it.text)}</div></details>` : "";
      const badge = it.official
        ? '<span class="tier big">🔥 大公司</span>'
        : it.leak
        ? '<span class="tier leak">📣 爆料</span>'
        : "";
      return `<article class="card ${it.official ? "off" : ""}" data-official="${it.official ? 1 : 0}" data-media="${(it.images || []).length ? 1 : 0}">
        <div class="src">
          <div class="src-head">
            <a href="${esc(it.url)}" target="_blank">@${esc(it.handle)}</a>
            ${badge}
            <span class="time">${cst(it.created_at)}</span>
            <span class="tm ${fresh ? "fresh" : ""}" style="margin-left:auto">${fresh ? "<i></i>" : ""}${rel(it.created_at, now)}</span>
          </div>
          <p class="zh">${esc(zh || it.text || "📷 图片/视频（无文字）")}</p>
          ${orig}
          ${imgs ? `<div class="imgs">${imgs}</div>` : ""}
          <div class="meta"><span>♥ ${it.likes || 0}</span><a href="${esc(it.url)}" target="_blank" rel="noopener">原文 ↗</a></div>
        </div>
      </article>`;
    })
    .join("");

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>AI 实时快讯 · ${items.length} 条</title>
<style>${REPORT_CSS}</style></head><body>
${embed ? "" : NAV}
<div class="wrap">
  <h1>⚡ AI 实时快讯</h1>
  <div class="sub">共 <b>${items.length}</b> 条 · 大公司 <b>${officialCount}</b> 条 · 已翻译 <b>${zhCount}</b> 条 · 5 分钟内 <b class="g">${freshCount}</b> 条 · 最新 <b>${newest}</b> · 每 30 秒刷新</div>
  <div class="tabs">
    <button class="tab on" data-f="all">全部</button>
    <button class="tab" data-f="big">🔥 大公司</button>
    <button class="tab" data-f="media">🖼 图文</button>
  </div>
  ${officialItems.length ? `<section class="pinned"><h2>🔥 大公司最新动态</h2>${pinned}</section>` : ""}
  <main id="list">${items.length ? cards : '<div class="empty">暂无数据，等待采集…</div>'}</main>
  <footer>数据源：356 个 AI 相关 X 账号 · Cloudflare Worker 每分钟采集 · 每 30 秒刷新 · 时间均为 UTC+8</footer>
</div>
<script>
(function(){
  var tabs=document.querySelectorAll('.tab');var cards=document.querySelectorAll('.card');
  tabs.forEach(function(t){t.addEventListener('click',function(){
    tabs.forEach(function(x){x.classList.remove('on')});t.classList.add('on');
    var f=t.getAttribute('data-f');
    cards.forEach(function(c){
      var show=f==='all'||(f==='big'&&c.getAttribute('data-official')==='1')||(f==='media'&&c.getAttribute('data-media')==='1');
      c.style.display=show?'':'none';
    });
  });});
})();
</script>
</body></html>`;
}
