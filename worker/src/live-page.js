// 服务端渲染的实时快讯页（Worker 直接返回 HTML，不依赖前端 fetch / 跨域）。
// 版面与「今天的日报」保持同一套视觉语言（顶部 nav4、蓝主色、白卡片），并做了实时场景的强化：
//  - 大公司/官方高亮（左侧蓝条 + 🔥 大公司徽章）
//  - 5 分钟内的条目带绿点
//  - 顶部统计（共几条 / 大公司几条 / 5 分钟内几条 / 最新一条多久前）
//  - 客户端筛选：全部 / 大公司 / 图文
//  - 每 30 秒自动刷新

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const pad = (n) => String(n).padStart(2, "0");
function cst(ts) {
  const d = new Date((Number(ts) || 0) * 1000 + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
function rel(ts, now) {
  const d = Math.max(0, now - (Number(ts) || 0));
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return `${Math.floor(d / 86400)} 天前`;
}

const NAV = `<nav class="nav4"><div class="nav4-in">
  <a class="n" href="./">今天的日报</a>
  <a class="n on" href="./live.html">实时快讯</a>
  <a class="n" href="./bili.html">B站快讯</a>
  <a class="n" href="./agent.html">Agent 接入</a>
  <a class="n" href="./feed.xml">RSS</a>
  <a class="arc" href="./archive.html">历史日报 →</a>
</div></nav>`;

const CSS = `
*{box-sizing:border-box}
body{margin:0;background:#f6f7f9;color:#16181d;font:16px/1.7 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
a{color:#2563eb;text-decoration:none}a:hover{text-decoration:underline}
.nav4{position:sticky;top:0;z-index:60;background:#fff;border-bottom:1px solid #e5e7eb}
.nav4-in{max-width:1000px;margin:0 auto;display:flex;gap:4px;align-items:center;padding:0 12px;height:52px;overflow-x:auto}
.nav4 .n{padding:8px 12px;border-radius:9px;color:#3f4652;font-size:14.5px;white-space:nowrap}
.nav4 .n.on{background:#eff6ff;color:#2563eb;font-weight:700}
.nav4 .arc{margin-left:auto;color:#6b7280;font-size:13.5px;white-space:nowrap}
.wrap{max-width:1000px;margin:0 auto;padding:18px 14px 64px}
.hero{margin:6px 0 14px}
.hero h1{font-size:27px;margin:0 0 6px;letter-spacing:.5px}
.hero .sub{color:#5b6472;font-size:14px;line-height:1.9}
.hero .sub b{color:#111827}.hero .sub .g{color:#059669}
.tabs{display:flex;gap:8px;margin:14px 0 4px;flex-wrap:wrap}
.tab{border:1px solid #e5e7eb;background:#fff;color:#374151;border-radius:999px;padding:6px 15px;font-size:13.5px;cursor:pointer;transition:.15s}
.tab:hover{border-color:#c7d2fe}
.tab.on{background:#2563eb;border-color:#2563eb;color:#fff;font-weight:700}
#list{display:flex;flex-direction:column;gap:12px;margin-top:8px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:15px 17px;box-shadow:0 1px 2px rgba(16,24,40,.04)}
.card.off{border-left:4px solid #2563eb;padding-left:14px}
.ch{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:7px}
.av{width:30px;height:30px;border-radius:50%;background:#dbeafe;color:#1d4ed8;font-weight:800;display:flex;align-items:center;justify-content:center;font-size:14px;flex:0 0 auto}
.who{font-size:14.5px}.who .hd{color:#8b93a1;font-weight:400}
.bd{font-size:11px;padding:1px 7px;border-radius:999px;background:#eff6ff;color:#1d4ed8;font-weight:700}
.bd.big{background:#fff7ed;color:#c2410c}
.bd.leak{background:#fef3c7;color:#92400e}
.tm{margin-left:auto;font-size:12.5px;color:#8b93a1;white-space:nowrap;display:flex;align-items:center;gap:5px}
.tm.fresh{color:#059669;font-weight:600}
.tm i{width:7px;height:7px;border-radius:50%;background:#10b981;display:inline-block;box-shadow:0 0 0 3px #d1fae5}
.tx{font-size:16.5px;line-height:1.72;white-space:pre-wrap;word-break:break-word;color:#111827}
.orig{margin-top:7px}
.orig summary{font-size:12.5px;color:#8b93a1;cursor:pointer}
.orig div{margin-top:5px;font-size:14px;color:#6b7280;white-space:pre-wrap;border-left:2px solid #eef0f3;padding-left:9px}
.imgs{display:flex;gap:8px;margin-top:11px;flex-wrap:wrap}
.imgs img{height:158px;border-radius:10px;border:1px solid #eef0f3;object-fit:cover;max-width:100%}
.cf{display:flex;gap:16px;align-items:center;margin-top:11px;font-size:12.5px;color:#8b93a1}
.cf a{margin-left:auto}
.empty{text-align:center;color:#8b93a1;padding:56px 0}
.pinned{background:linear-gradient(180deg,#fff7ed,#fffdf8);border:1px solid #fed7aa;border-radius:14px;padding:12px 14px 6px;margin:4px 0 14px}
.pinned h2{font-size:15px;margin:2px 0 8px;color:#c2410c;letter-spacing:.3px}
.pin{display:flex;gap:10px;align-items:center;padding:7px 4px;border-top:1px dashed #fde6c8;color:#33251a;font-size:13.5px;white-space:nowrap;overflow:hidden}
.pin:first-of-type{border-top:0}
.pin .pw{font-weight:700;color:#9a3412;flex:0 0 auto}
.pin .pt{color:#4b4238;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
.pin .pa{color:#b45309;flex:0 0 auto;font-size:12.5px;display:flex;align-items:center;gap:4px}
.pin.fresh .pa{color:#059669;font-weight:600}
.pin .pa i{width:6px;height:6px;border-radius:50%;background:#10b981;display:inline-block}
footer{margin-top:28px;color:#9aa1ad;font-size:12.5px;text-align:center}
@media(max-width:520px){.imgs img{height:112px}.hero h1{font-size:22px}.card{padding:13px 14px}}
`;

export function renderLivePage(items, { now = Math.floor(Date.now() / 1000), officialOnly = false, embed = false } = {}) {
  const officialCount = items.filter((it) => it.official).length;
  const freshCount = items.filter((it) => now - (it.created_at || 0) < 300).length;
  const newest = items.length ? rel(items[0].created_at, now) : "-";

  // 置顶条：大公司官方号永远在最上面，不会被聊天号刷屏挤掉
  const officialItems = items.filter((it) => it.official);
  const pinned = officialItems
    .slice(0, 8)
    .map((it) => {
      const fresh = now - (it.created_at || 0) < 300;
      const snippet = esc(String(it.zh || it.text || "").replace(/\s+/g, " ").slice(0, 72));
      return `<a class="pin ${fresh ? "fresh" : ""}" href="${esc(it.url)}" target="_blank" rel="noopener">
        <span class="pw">@${esc(it.handle)}</span>
        <span class="pt">${snippet}</span>
        <span class="pa">${fresh ? "<i></i>" : ""}${rel(it.created_at, now)}</span>
      </a>`;
    })
    .join("");

  const cards = items
    .map((it) => {
      const imgs = (it.images || [])
        .slice(0, 3)
        .map((u) => `<a class="im" href="${esc(u)}" target="_blank"><img loading="lazy" src="${esc(u)}" alt=""></a>`)
        .join("");
      const age = now - (it.created_at || 0);
      const fresh = age < 300;
      const zh = it.zh || "";
      const orig = zh && zh !== it.text ? `<details class="orig"><summary>原文</summary><div>${esc(it.text)}</div></details>` : "";
      return `<article class="card ${it.official ? "off" : ""}" data-official="${it.official ? 1 : 0}" data-media="${(it.images || []).length ? 1 : 0}">
        <div class="ch">
          <span class="av">${esc(String(it.name || it.handle || "?").slice(0, 1).toUpperCase())}</span>
          <span class="who"><b>${esc(it.name || it.handle)}</b> <span class="hd">@${esc(it.handle)}</span></span>
          ${it.official ? '<span class="bd big">🔥 大公司</span>' : it.leak ? '<span class="bd leak">📣 爆料</span>' : ""}
          <span class="tm ${fresh ? "fresh" : ""}" title="${cst(it.created_at)}">${fresh ? "<i></i>" : ""}${rel(it.created_at, now)}</span>
        </div>
        <div class="tx">${esc(zh || it.text)}</div>
        ${orig}
        ${imgs ? `<div class="imgs">${imgs}</div>` : ""}
        <div class="cf"><span>♥ ${it.likes || 0}</span><a href="${esc(it.url)}" target="_blank" rel="noopener">原文 ↗</a></div>
      </article>`;
    })
    .join("");

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>AI 实时快讯 · ${items.length} 条</title>
<style>${CSS}</style></head><body>
${embed ? "" : NAV}
<div class="wrap">
  <header class="hero">
    <h1>⚡ AI 实时快讯</h1>
    <div class="sub">共 <b>${items.length}</b> 条 · 大公司 <b>${officialCount}</b> 条 · 5 分钟内 <b class="g">${freshCount}</b> 条 · 最新 <b>${newest}</b> · 每 30 秒自动刷新</div>
    <div class="tabs">
      <button class="tab on" data-f="all">全部</button>
      <button class="tab" data-f="big">🔥 大公司</button>
      <button class="tab" data-f="media">🖼 图文</button>
    </div>
  </header>
  ${officialItems.length ? `<section class="pinned"><h2>🔥 大公司最新动态</h2>${pinned}</section>` : ""}
  <main id="list">${items.length ? cards : '<div class="empty">暂无数据，等待采集…</div>'}</main>
  <footer>数据源：356 个 AI 相关 X 账号 · Cloudflare Worker 每分钟采集 · 每 30 秒刷新 · 时间均为 UTC+8</footer>
</div>
<script>
(function(){
  var tabs=document.querySelectorAll('.tab');
  var cards=document.querySelectorAll('.card');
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
