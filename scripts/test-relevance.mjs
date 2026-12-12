// 相关性硬门槛自检：用真实翻车样本做断言（政治/犯罪/天气/招聘/活动预告不得进日报）。
// 用法：node scripts/test-relevance.mjs
import { relevanceOf, RELEVANCE_MIN } from "../report/src/score.mjs";

let pass = 0;
const cases = [];
const bad = (text, why) => cases.push({ text, want: "drop", why });
const good = (text, why, min = RELEVANCE_MIN) => cases.push({ text, want: "keep", why, min });

// ---- 真实翻车样本（2026-12-12 / 快讯页）----
bad("纽约市长曼达尼回应地铁袭击事件时聚焦无家可归问题，引发争议", "政治+犯罪，nft_chen 爆料号绕过筛选进日报");
bad("荒唐！梁杰财死后第8天，纽约市长曼达尼被问地铁致命袭击回应，第一反应是转向无家可归和心理健康危机。施袭者是未成年人。华人的命也是命。", "同上，原始中文长文");
bad("钱塘江的潮汐波看起来就像沙丘一样。", "纯自然景观");
bad("活动详情↓", "活动预告占位");
bad("从某种程度上说，AI 正在成长。它正从实验阶段迈向真正的生产环境。我们的解决方案架构师（Solutions Architects）与客户并肩作战，共同推动这一进程。亲力亲为，以客户为中心，每一周的工作都充满新挑战。看看你接下来能解决哪些问题", "招聘软文，只带 AI 字面");
bad("用户分享在巴拉圭遭遇断水断网的经历", "旅行/生活吐槽");
bad("Simbox 允许在 Linux 上模拟运行苹果生态", "非 AI 技术新闻");
bad("undefined", "归档占位");
bad("", "空");
bad("短", "过短");

// ---- 真新闻必须活下来 ----
good("谷歌发布 Gemini Transcribe Live 和 Gemini Transcribe 两个新音频转录模型，支持多语言及实时/离线场景。", "模型发布");
good("Amazon 发布开源模型 Ergo，搭配自研 Trainium3 芯片实现高性能低成本推理，每秒输出 400+ token。", "开源模型+芯片+推理");
good("MAI Code 2.1 是价格性能方面的游戏改变者！在 AA Coding 上与 GPT Astra 6.2 相当，但成本低 10 倍。", "模型对比");
good("MiniMax Code 技术报告介绍 PTC 技术，通过生成代码在沙箱执行逻辑，大幅降低 Agent 任务中的模型调用次数。", "技术报告");
good("巴西通过数字服务税法案，将影响在当地运营的 AI 巨头", "AI 政策，允许 0.8", 0.8);
good("阿里云发布新一代 AI 推理芯片，单卡算力提升 3 倍", "AI 芯片");

for (const c of cases) {
  const v = relevanceOf(c.text);
  const ok = c.want === "drop" ? v < RELEVANCE_MIN : v >= (c.min ?? RELEVANCE_MIN);
  if (ok) pass++;
  else console.log("FAIL", c.want, "->", v, "|", c.why, "|", c.text.slice(0, 40));
}
console.log(`相关性自检 ${pass}/${cases.length}`);
if (pass !== cases.length) process.exit(1);
