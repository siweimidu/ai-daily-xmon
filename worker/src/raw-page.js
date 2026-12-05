// 原始推文列表页：把当天抓到的**全部**推文原样列出来，不做任何筛选。
// 用途：核对采集量、看被过滤掉的到底是什么、排查漏抓。

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function cst(ts, withSec = false) {
  const d = new Date((Number(ts) || 0) * 1000 + 8 * 3600 * 1000);
  const s = d.toISOString().replace("T", " ").replace(/-/g, "/");
  return withSec ? s.slice(0, 19) : s.slice(0, 16);
}

export function renderRawPage({ date, page, pageSize, total, rows, filter, baseUrl, officialSet, embed = false }) {
  const flags = (r) => {
    const f = [];
    if (r.is_retweet) f.push('<span class="f rt">转</span>');
    if (r.is_reply) f.push('<span class="f rp">回</span>');
    if (r.is_quote) f.push('<span class="f qt">引</span>');
    if (r.has_media) f.push('<span class="f md">图</span>');
    if (r.keyword_hit) f.push('<span class="f kw">词</span>');
    if (officialSet.has(String(r.handle).toLowerCase())) f.push('<span class="f of">官</span>');
    return f.join("");
  };

  const items = rows
    .map((r) => {
      let imgs = [];
      try { imgs = JSON.parse(r.media_json || "[]").filter((m) => m.kind === "image").slice(0, 2); } catch {}
      const thumb = imgs.length
        ? `<div class="thumbs">${imgs.map((m) => `<a href="${esc(m.src_url)}" target="_blank"><img src="${esc(m.src_url)}" loading="lazy" alt=""></a>`).join("")}</div>`
        : "";
      return `<article class="row">
        <div class="l1">
          <span class="h">@${esc(r.author_handle || r.handle)}</span>
          <span class="t">${cst(r.created_at, true)}</span>
          <span class="flags">${flags(r)}</span>
        </div>
        ${r.zh ? `<div class="tx zh">${esc(r.zh)}</div><details class="orig"><summary>原文</summary><div class="tx">${esc(String(r.text || "").slice(0, 400))}</div></details>` : `<div class="tx">${esc(String(r.text || "").slice(0, 400))}${String(r.text || "").length > 400 ? "…" : ""}</div>`}
        ${thumb}
        <div class="l2"><a href="${esc(r.url)}" target="_blank">原文 ↗</a><span>id ${esc(r.id)}</span></div>
      </article>`;
    })
    .join("");

  const pages = Math.max(1, Math.ceil(total / pageSize));
  const q = (p) => `${baseUrl}?date=${date}&page=${p}${filter && filter !== "all" ? `&f=${filter}` : ""}`;
  const pager = `
    <div class="pager">
      ${page > 1 ? `<a href="${q(page - 1)}">← 上一页</a>` : '<span class="off">← 上一页</span>'}
      <span class="pn">第 ${page} / ${pages} 页</span>
      ${page < pages ? `<a href="${q(page + 1)}">下一页 →</a>` : '<span class="off">下一页 →</span>'}
    </div>`;

  const tab = (key, label) =>
    `<a class="tab ${filter === key ? "on" : ""}" href="${baseUrl}?date=${date}&f=${key}">${label}</a>`;

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>原始推文 · ${esc(date)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f6f7f9;color:#16181d;font:15px/1.6 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
a{color:#2563eb;text-decoration:none}a:hover{text-decoration:underline}
.top{position:sticky;top:0;z-index:9;background:rgba(255,255,255,.96);border-bottom:1px solid #e5e7eb}
.top-in{max-width:960px;margin:0 auto;padding:12px 20px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.brand{font-weight:700;font-size:17px}.brand em{font-style:normal;color:#2563eb}
.meta{font-size:13px;color:#6b7280}
.tabs{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap}
.tab{border:1px solid #e5e7eb;background:#fff;border-radius:999px;padding:3px 11px;font-size:12.5px;color:#374151}
.tab.on{background:#2563eb;border-color:#2563eb;color:#fff}
.wrap{max-width:960px;margin:0 auto;padding:18px 20px 90px}
.row{background:#fff;border:1px solid #e5e7eb;border-radius:11px;padding:12px 15px;margin:0 0 10px}
.l1{display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:13.5px}
.h{font-weight:700;color:#111827}
.t{color:#6b7280;font-size:12px}
.flags{display:flex;gap:4px}
.f{font-size:10.5px;padding:0 5px;border-radius:4px;line-height:17px}
.f.rt{background:#fef3c7;color:#92400e}.f.rp{background:#e0e7ff;color:#3730a3}
.f.qt{background:#fae8ff;color:#86198f}.f.md{background:#dcfce7;color:#166534}
.f.kw{background:#dbeafe;color:#1e40af}.f.of{background:#ffedd5;color:#9a3412}
.tx{margin:6px 0 0;white-space:pre-wrap;word-break:break-word;font-size:14.5px}
.tx.zh{font-size:15px;color:#111827}
.orig{margin:3px 0 0}
.orig summary{cursor:pointer;color:#6b7280;font-size:11.5px}
.orig .tx{color:#6b7280;font-size:13px;padding-left:9px;border-left:2px solid #e5e7eb;margin-top:5px}
.thumbs{display:flex;gap:6px;margin-top:8px}
.thumbs img{width:96px;height:96px;object-fit:cover;border-radius:8px;border:1px solid #e5e7eb}
.l2{margin-top:7px;font-size:11.5px;color:#9ca3af;display:flex;gap:14px}
.pager{display:flex;gap:14px;justify-content:center;align-items:center;margin:22px 0;font-size:14px}
.pager .off{color:#cbd5e1}
.pn{color:#6b7280}
footer{color:#6b7280;font-size:12px;text-align:center;margin-top:20px}
</style>
${embed ? "<style>.top{display:none}</style>" : ""}\n<div class="top"><div class="top-in">
  <div class="brand">原始推文 · <em>${esc(date)}</em></div>
  <div class="meta">共 <b>${total}</b> 条 · 未做任何筛选 · 北京时间<br><span style="font-size:11.5px">此页是原始视图，只有官方号与日报候选带译文；日常阅读请用 <a href="/live">实时快讯</a></span></div>
  <div class="tabs">
    <a class="tab" href="/live">← 实时快讯</a>
    ${tab("all", "全部")}${tab("zh", "有译文")}${tab("orig", "原创")}${tab("media", "有图")}${tab("kw", "命中关键词")}
  </div>
</div></div>
<div class="wrap">
  ${items || '<div class="meta" style="text-align:center;padding:40px">这一天没有数据</div>'}
  ${pager}
  <footer>共 ${total} 条 · 每页 ${pageSize} 条 · 数据来自 D1 原始表，未经筛选</footer>
</div></html>`;
}
