// 打分规则单测：node scripts/test-score.mjs
// 不依赖 D1 / LLM / 网络，纯验证 report/src/score.mjs 的召回、去噪、重要度合成、候选配额。
import { composeImportance, isNoise, preScore, selectCandidates, watchHit } from "../report/src/score.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { if (cond) { pass++; console.log("  ✅ " + name); } else { fail++; console.log("  ❌ " + name + "  " + extra); } };

console.log("\n[1] 你点名的 7 类『想要的』信息（应被召回且重要度达标）");
const want = [
  { text: "DeepSeek harness 官方发布 V0.3.0-α.1 版本，支持官网对话导入、聊天模式", handle: "deepseekharness", tier: "S", min: 5 },
  { text: "OpenAI 设立全资子公司奥链（上海）供应链管理有限公司", handle: "openai", tier: "S", min: 4 },
  { text: "MiniMax 内部模型 MIM 开启小范围内测", handle: "minimax_ai", tier: "S", min: 4 },
  { text: "多方消息称 OpenAI GPT-6.3 Astra 即将发布", handle: "someone", tier: "A", min: 4, max: 4 },
  { text: "Code Arena 出现 fe-mewtwo-4，疑属 MAI", handle: "someone", tier: "A", min: 4 },
  { text: "千问 App 上线千问大小姐形象", handle: "qwendevs", tier: "S", min: 3 },
  { text: "OpenAI 发布冷冻电镜结果分析", handle: "openai", tier: "S", min: 4 },
];
for (const c of want) {
  const r = composeImportance({ text: c.text, handle: c.handle, tier: c.tier });
  const good = r.importance >= c.min && (c.max == null || r.importance <= c.max);
  ok(`"${c.text.slice(0, 22)}…" → imp=${r.importance}${r.reason ? " (" + r.reason + ")" : ""}（期望≥${c.min}${c.max != null ? "且≤" + c.max : ""}）`, good);
}

console.log("\n[2] 噪音（应被 isNoise 剔除）");
for (const t of ["gm everyone ☀️ have a great day", "We are hiring! join our team, link in bio", "Giveaway time! retweet to win a big prize", "hi"]) {
  ok(`噪音：${t.slice(0, 24)}`, isNoise({ text: t, handle: "x" }) === true);
}

console.log("\n[3] 非噪音但低价值（重要度应≤2，不进精选）");
for (const t of ["Beautiful sunset over the bay today, so peaceful", "Our new merch drop is live! shop now at the store", "Had a great lunch with friends today"]) {
  const r = composeImportance({ text: t, handle: "x", tier: "C" });
  ok(`低价值：${t.slice(0, 24)} → imp=${r.importance}`, r.importance <= 2);
}

console.log("\n[4] 关注清单命中（watchHit & 强制进候选）");
ok("watch 关键词 V0.3.0", watchHit({ text: "shipped V0.3.0 today", handle: "z" }) === true);
ok("watch handle deepseekharness", watchHit({ text: "anything", handle: "deepseekharness" }) === true);

console.log("\n[5] 候选配额：80 条 S 档官号刷屏 + 5 条 A 档重要发布（池子限 40 条），A 不能被挤掉、S 要限流");
const rows = [];
for (let i = 0; i < 80; i++) rows.push({ id: "s" + i, handle: "bigco" + (i % 8), tier: "S", text: "Excited to share our team attending the AI summit this week, come say hi at booth " + i });
for (let i = 0; i < 5; i++) rows.push({ id: "a" + i, handle: "researcher" + i, tier: "A", text: "We just released Model-X" + i + " v2.1, new SOTA on benchmark, open weights available" });
const picked = selectCandidates(rows, { maxCandidates: 40 });
const aKept = picked.filter((r) => r.id.startsWith("a")).length;
ok(`A 档重要发布保留 ${aKept}/5（应=5）`, aKept === 5);
const sKept = picked.filter((r) => r.id.startsWith("s")).length;
ok(`S 档官号被限流（≤64，实=${sKept}；总数≤40）`, sKept <= 64 && picked.length <= 40);

console.log("\n[6] 观点/评论/回顾/推荐（即使提到大公司名）应被压低，不能冒充发布");
const opinionCases = [
  { text: "用户吐槽 Google Gemini Notebook 漫画功能体验差，且功能迭代停滞，竞争力下降", handle: "someone", tier: "A", max: 2 },
  { text: "Happy Friday 🎉 Here is a look at this week's AI news roundup", handle: "someco", tier: "S", max: 2 },
  { text: "博主分享近期 AI 相关文章列表，涉及 LLM 就业市场与行业过度劳累", handle: "blogger", tier: "B", max: 2 },
  { text: "用户澄清某合作扩展并非 GPT-6.3 相关公告，属辟谣", handle: "someone", tier: "A", max: 2 },
];
for (const c of opinionCases) {
  const r = composeImportance({ text: c.text, handle: c.handle, tier: c.tier });
  ok(`降级：${c.text.slice(0, 20)}… → imp=${r.importance}（期望≤${c.max}）`, r.importance <= c.max);
}
console.log("\n[7] 官方真发布仍要够高（不能被误降级）");
const relCases = [
  { text: "Google 发布内置 Gemini 的智能眼镜", handle: "googleai", tier: "S", min: 4 },
  { text: "OpenAI 正式发布 GPT-5，多项 benchmark 登顶", handle: "openai", tier: "S", min: 5 },
];
for (const c of relCases) {
  const r = composeImportance({ text: c.text, handle: c.handle, tier: c.tier });
  ok(`真发布：${c.text.slice(0, 20)}… → imp=${r.importance}（期望≥${c.min}）`, r.importance >= c.min);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
