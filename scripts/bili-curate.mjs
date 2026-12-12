// 把 bili-free 抓到的「置顶原文/简介原文/UP回复」时间轴清单，交给 LLM 合并去重、按优先级+置信度排序，整理成编号资讯清单。
// 需要环境变量：LLM_POOL_JSON（[{base,key,model}]）或 LLM_API_KEY/LLM_BASE_URL/LLM_MODEL。在云端 Action 里由 Secrets 提供。
// 用法：node scripts/bili-curate.mjs   读/写 report/out/bili-apify-<date>.json（写入 curated 编号清单）
import fs from "node:fs";

const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = `report/out/bili-apify-${DAY}.json`;
if (!fs.existsSync(FILE)) { console.error("缺少 " + FILE + "（先跑 bili-free.mjs）"); process.exit(1); }
const rep = JSON.parse(fs.readFileSync(FILE, "utf8"));

const SYS = `你是资深 AI 资讯编辑。下面是一批 B站 AI 日报 UP 主给出的「时间轴清单原文」（来自各自的置顶评论 / 视频简介 / 置顶评论下 UP 主回复）。
要求：把多份清单里**同一件新闻的不同表述合并去重**；整理成一份**编号资讯清单**；按重要程度排序。
严格只输出 JSON 数组，不要任何多余文字。每个元素字段：
{"title": "中文简明标题（<=30字）", "summary": "一句话事实摘要（<=40字）", "ups": ["出现该条的UP名", ...], "priority": 1-5整数, "confidence": 0到1的小数}
排序规则：priority 降序；相同 priority 再按 confidence 降序。多UP互证、有具体型号/数字/benchmark 的给更高 confidence；纯传闻降低 confidence。不得编造原文没有的内容。`;

function pickPool() {
  const env = process.env;
  if (env.LLM_POOL_JSON) { try { const a = JSON.parse(env.LLM_POOL_JSON); if (Array.isArray(a) && a.length) return a; } catch {} }
  if (env.LLM_API_KEY && env.LLM_BASE_URL && env.LLM_MODEL) return [{ name: "llm", base: env.LLM_BASE_URL, key: env.LLM_API_KEY, model: env.LLM_MODEL }];
  return [];
}
async function chat(messages, { maxTokens = 6000 } = {}) {
  const pool = pickPool();
  if (!pool.length) throw new Error("没有可用的 LLM 配置");
  let lastErr;
  for (const p of pool) {
    try {
      const base = String(p.base || "").replace(/\/$/, "");
      const url = base.endsWith("/chat/completions") ? base : base + "/chat/completions";
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer " + p.key }, body: JSON.stringify({ model: p.model, messages, temperature: 0.2, max_tokens: maxTokens }) });
      const j = await res.json();
      const c = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      if (c) return c;
      lastErr = new Error("no content: " + JSON.stringify(j).slice(0, 150));
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("LLM 调用失败");
}
function parseJsonArray(s) {
  let t = String(s || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  // 1) 整体 JSON：数组 / {items:[]} / {list:[]} / 单个对象
  try {
    const j = JSON.parse(t);
    if (Array.isArray(j)) return j;
    if (j && Array.isArray(j.items)) return j.items;
    if (j && Array.isArray(j.list)) return j.list;
    if (j && Array.isArray(j.data)) return j.data;
    if (j && typeof j === "object" && (j.title || j.items)) return j.title ? [j] : [];
  } catch {}
  // 2) 截取 [ ... ] 数组
  const a = t.indexOf("["), b = t.lastIndexOf("]");
  if (a >= 0 && b > a) { try { const arr = JSON.parse(t.slice(a, b + 1)); if (Array.isArray(arr)) return arr; } catch {} }
  // 3) 兜底：从首个 { 到末个 } 包成数组
  const c = t.indexOf("{"), d = t.lastIndexOf("}");
  if (c >= 0 && d > c) { try { const one = JSON.parse("[" + t.slice(c, d + 1) + "]"); if (Array.isArray(one)) return one; } catch {} }
  return [];
}

(async () => {
  const feed = [];
  for (const u of rep.ups || []) for (const v of u.videos || []) if (v.rawText && v.entries > 0) feed.push({ up: u.name, bvid: v.bvid, source: v.source, text: v.rawText });
  console.log("有时间轴原文的 UP：", feed.length);
  if (!feed.length) { console.log("无时间轴原文，跳过 LLM 整理"); process.exit(0); }
  const content = await chat([{ role: "system", content: SYS }, { role: "user", content: JSON.stringify(feed) }]);
  const arr = parseJsonArray(content);
  if (!arr.length) { console.error("LLM 返回无法解析，保留旧 curated 跳过本轮整理：", String(content).slice(0, 160)); return; }
  const cleaned = arr.filter((x) => x && x.title).map((x, i) => ({
    no: i + 1, title: String(x.title).slice(0, 60), summary: String(x.summary || "").slice(0, 80),
    ups: Array.isArray(x.ups) ? x.ups : [], priority: Math.max(1, Math.min(5, Number(x.priority) || 3)),
    confidence: Math.max(0, Math.min(1, Number(x.confidence) || 0.5)),
  }));
  rep.curated = cleaned; rep.curatedCount = cleaned.length; rep.curatedAt = new Date().toISOString();
  fs.writeFileSync(FILE, JSON.stringify(rep, null, 2));
  console.log(`LLM 整理完成：${cleaned.length} 条编号资讯；写回 ${FILE}`);
  cleaned.slice(0, 8).forEach((x) => console.log(`  ${x.no}. [p${x.priority}|c${x.confidence}] ${x.title}  (${x.ups.length}UP)`));
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
