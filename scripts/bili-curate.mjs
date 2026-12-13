// 去重整理：把 bili-free 抓到的「时间轴清单」原文条目，只做【合并去重】，保留每一条不重复的内容，按重要度+置信度排序。
// 不丢弃、不交给 LLM 删减。用法：node scripts/bili-curate.mjs  读/写 report/out/bili-apify-<date>.json 的 curated
import fs from "node:fs";
const DAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const FILE = process.env.BT_FILE || `report/out/bili-apify-${DAY}.json`;
if (!fs.existsSync(FILE)) { console.error("缺少 " + FILE + "（先跑 bili-free.mjs）"); process.exit(1); }
const rep = JSON.parse(fs.readFileSync(FILE, "utf8"));
let items = (rep.items || []).filter((x) => x && x.title && String(x.title).trim())
  .map((x) => ({ ...x, title: String(x.title).replace(/^[\s·•\-]*(?:#?\d{1,3}[\.、:：\)）\s]+)+/, "").replace(/^[\s·•\-]+/, "").trim() }))
  .filter((x) => x.title);
// 只过滤「明显非资讯」的噪声（开场/结尾/三连/预告/结语/信息截至/分段小标题…），真实资讯一律保留
const NOISE = /^(开场|片头|结尾|结束|谢谢|感谢|一键三连|三连|求三连|关注|订阅|点赞|投币|收藏|转发|商务|合作|广告|预告|下期|本期|结语|信息截至|芯片与算力|BGM|音乐|背景音|字幕|up主|我们下期|下期见|see you|hello|大家好|废话|充电|打卡|来了|开始|以上|总结)/i;
items = items.filter((x) => String(x.title).trim().length >= 6 && !NOISE.test(String(x.title).trim()));
if (!items.length) { console.log("无 items，跳过"); process.exit(0); }

const norm = (s) => String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
function bigrams(s) { const t = norm(s); const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); if (t.length === 1) g.add(t); return g; }
function jac(a, b) { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); }
const RUMOR = /(传闻|爆料|网传|据悉|疑似|或有|或将|据说|传闻称)/;
const BIG = /(OpenAI|GPT|Gemini|Claude|DeepMind|Anthropic|NVIDIA|英伟达|Kimi|DeepSeek|Qwen|字节|阿里|腾讯|谷歌|微软|Meta|华为|昇腾|宇树|Sora|Veo|Codex|Qwen)/i;
const EVENT = /(发布|开源|上线|推出|登顶|突破|发布|更新|接入|获批|收购|融资|起诉|下线|涨价|降价)/;

// 合并去重：同一件事(标题 bigram 相似度高)归为一组，保留所有组
const groups = [];
for (const it of items) {
  const bg = bigrams(it.title);
  let hit = null;
  for (const g of groups) { if (jac(bg, g.bg) >= 0.6) { hit = g; break; } }
  if (hit) { hit.members.push(it); if (it.up) hit.ups.add(it.up); }
  else groups.push({ bg, members: [it], ups: new Set(it.up ? [it.up] : []) });
}

const curated = groups.map((g) => {
  // 代表标题：取最长（信息最全）的那条
  const rep = g.members.slice().sort((a, b) => String(b.title).length - String(a.title).length)[0];
  const title = String(rep.title).trim();
  const upsN = g.ups.size;
  let conf = 0.5 + 0.15 * Math.min(3, upsN - 1) + (/\d/.test(title) ? 0.08 : 0) + (EVENT.test(title) ? 0.05 : 0) - (RUMOR.test(title) ? 0.15 : 0);
  conf = Math.max(0.3, Math.min(0.98, conf));
  let pri = 3 + (upsN >= 2 ? 1 : 0) + (BIG.test(title) ? 1 : 0) - (RUMOR.test(title) ? 1 : 0);
  pri = Math.max(1, Math.min(5, pri));
  return { title, summary: "", ups: [...g.ups], priority: pri, confidence: Math.round(conf * 100) / 100 };
});

curated.sort((a, b) => (b.priority - a.priority) || (b.confidence - a.confidence) || (b.ups.length - a.ups.length));
curated.forEach((x, i) => { x.no = i + 1; });
rep.curated = curated; rep.curatedCount = curated.length; rep.curatedAt = new Date().toISOString();
fs.writeFileSync(FILE, JSON.stringify(rep, null, 2));
console.log(`去重完成：原始 ${items.length} 条 → 去重后 ${curated.length} 条（全部保留）；写回 ${FILE}`);
curated.slice(0, 12).forEach((x) => console.log(`  ${x.no}. [p${x.priority}|c${x.confidence}] ${x.title}`));
