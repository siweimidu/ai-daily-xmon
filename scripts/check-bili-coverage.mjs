// 核对 B 站清单对用户手动列表的覆盖率
import fs from "node:fs";

const USER = [
  "谷歌 AI Pro 家庭组在 Antigravity 降为入门配额",
  "字节 Seed 首次系统披露 AGI 路线",
  "阿里巴巴开放「百慕大」科研大模型",
  "腾讯公开 Hy4 的 416 次数学推理轨迹并开源 HyProver",
  "腾讯发布 WeGen2",
  "腾讯混元宣布 Hy3D V3.6 登顶榜首",
  "腾讯发布 FiatLux",
  "GLM 5.4 在 AA 得 42 分",
  "Artificial Analysis：MiniMax M4 跑分 47",
  "ModelBest 发布端侧智能体模型 MiniCPM5-15B-A2.5B",
  "Qoder 发布 Forge 模式",
  "扣子 12 月 11 日起升级为 TRAE 轻量版",
  "阶跃星辰发起 StepThesis 科研助力计划",
  "抖音官方 CLI 强升至 v1.0.11",
  "腾讯致歉并取消外部模型额度限制",
  "Anthropic 公开 pretraining loss",
  "Anthropic 下代模型 ECI 分数疑流出：Sonnet-Next 176",
  "Codex CLI 可以从终端开云端会话",
  "Tibo：OpenAI 黑客松奖金提高到百万美元",
  "马丁·什克雷利称 OpenAI 已解决 P=BQP 问题",
  "Google Antigravity v2.38 发布",
  "Antigravity 上线论文数据整理与引文核查",
  "微软 Copilot Fusion 以 60 分领跑编程代理榜单",
  "微软发布 Android 9B 多模态 GUI 智能体 Sico-GUI",
  "Meta 发布最先进视觉编码器 Perception Encoder",
  "Amazon 发布并开源 Chronos-3",
  "Mistral 发布多模态嵌入模型 Clipstral",
  "xAI 旗下 SpaceXSI 推出 Grok for Builders 计划",
  "Grok Bot 新增 Apple Health",
  "Grok Bot 1.0 演示",
  "Ai2 开源 27B 强化学习网页智能体",
  "Ai2 发布 4B 开源深度研究模型 DR Tulu 2",
  "OpenCode Zen 上线免费隐身模型",
  "Black Forest Labs 发布语言流模型 Flung 8B",
  "Kyutai 开源 Pocket TTS",
  "HigurashiAI 发布 122B 全双工语音对话模型 Haru",
  "日本开发者开源从零自研模型 Meguru",
  "日本开发者从零训练出大模型 PHOTON 35B A3B",
  "MagicPath 推出设计模型 Juice-1",
  "Ideogram 推出 CLI",
  "神秘视频模型 Black Falcon 曝光",
];

const j = JSON.parse(fs.readFileSync("report/out/bili-2026-12-05.json", "utf8"));
const all = j.items.map((x) => x.text).join(" | ").toLowerCase();

// 每条取几个特征词做匹配
const FEATURES = [
  ["antigravity", "ai pro"], ["seed", "agi"], ["百慕大"], ["hyprover", "416"], ["wegen2"],
  ["hy3d", "hy-3d"], ["fiatlux"], ["glm", "42"], ["minimax", "47"], ["minicpm5"],
  ["qoder"], ["扣子", "trae"], ["stepthesis"], ["抖音", "douyin"], ["致歉", "额度"],
  ["pretraining", "预训练"], ["sonnet-next", "sonnet next", "eci"], ["codex cli"], ["tibo", "黑客松"],
  ["p=bqp", "庞加莱"], ["v2.38"], ["引文", "论文数据"], ["copilot fusion", "fusion"], ["sico"],
  ["perception"], ["chronos"], ["clipstral"], ["grok for builders"], ["apple health"], ["grok bot"],
  ["27b", "网页智能体"], ["tulu"], ["opencode"], ["flung"], ["pocket tts"], ["haru"], ["meguru"],
  ["photon"], ["juice"], ["ideogram"], ["black falcon"],
];

let hit = 0;
const miss = [];
FEATURES.forEach((feats, i) => {
  const ok = feats.some((f) => all.includes(f.toLowerCase()));
  if (ok) hit++;
  else miss.push(`${i + 1}. ${USER[i]}`);
});
console.log(`覆盖 ${hit}/${USER.length}`);
if (miss.length) console.log("仍然缺：\n  " + miss.join("\n  "));
console.log(`B站清单总条数：${j.items.length}`);
