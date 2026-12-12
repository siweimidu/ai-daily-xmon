// 筛选/打分纯函数模块（不碰 D1 / LLM / 网络），可单独单测。
// generate.mjs 负责取数 + 调 LLM 抽事实；本模块负责"软召回打分 + 规则合成重要度 + 去噪"。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dir, "../.."); // 仓库根
function loadJson(rel) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
  } catch {
    return {};
  }
}
export const RULES = loadJson("config/rules.json");
export const WATCHLIST = loadJson("config/watchlist.json");
export const BLOCKLIST = loadJson("config/blocklist.json");

const lower = (s) => String(s || "").toLowerCase();
export const normHandle = (h) => lower(h).replace(/^@/, "");

// 一线实验室/头部公司（重大发布可给 5 分）——canonical 名，全小写
export const FIRST_LINE = new Set([
  "openai", "deepseek", "anthropic", "google deepmind", "google", "meta", "xai",
  "qwen", "alibaba", "kimi", "moonshot", "minimax", "zhipu", "stepfun",
  "bytedance", "baidu", "tencent", "mai", "mistral", "nvidia", "cohere", "microsoft",
]);

// 文本 → 公司 canonical 名
const NAME_MAP = [
  [/openai|chatgpt/i, "OpenAI"],
  [/deepseek/i, "DeepSeek"],
  [/minimax|hailuo|海螺/i, "MiniMax"],
  [/qwen|千问|通义/i, "Qwen"],
  [/\bmai\b|microsoft ai/i, "MAI"],
  [/anthropic|claude/i, "Anthropic"],
  [/deepmind|gemini|谷歌|google/i, "Google DeepMind"],
  [/\bxai\b|grok/i, "xAI"],
  [/kimi|moonshot|月之暗面/i, "Kimi"],
  [/zhipu|\bglm\b|智谱/i, "Zhipu"],
  [/stepfun|stepfun|阶跃/i, "StepFun"],
  [/doubao|豆包|bytedance|字节|seed/i, "ByteDance"],
  [/baidu|文心|ernie|百度/i, "Baidu"],
  [/hunyuan|混元|tencent|腾讯/i, "Tencent"],
  [/\bmeta\b|llama/i, "Meta"],
  [/nvidia|英伟达/i, "NVIDIA"],
  [/mistral/i, "Mistral"],
  [/cohere/i, "Cohere"],
  [/microsoft|微软/i, "Microsoft"],
];
export function companyOf(text, handle) {
  const t = String(text || "");
  for (const [re, name] of NAME_MAP) if (re.test(t)) return name;
  const h = normHandle(handle);
  for (const [re, name] of NAME_MAP) if (re.test(h)) return name;
  return null;
}
export const isFirstLine = (co) => !!co && FIRST_LINE.has(lower(co));

// ---------- 检测器 ----------
const RE = {
  release: /发布|上线|推出|首发|开源|开放|开放权重|正式推出|版本|release|launch|introduc|announc|now available|general availability|unveil|ship|open-source|rollout|available now/i,
  version: /\bv?\d+\.\d+(\.\d+)?([-_.a-zA-Z0-9]*)?\b|版本|v\d/i,
  research: /论文|研究|技术报告|预训练|训练|基准|评测|刷新|超越|登顶|第一|榜首|benchmark|sota|paper|research|arxiv|evaluation|leaderboard|state-of-the-art|结果|冷冻电镜|cryo-?em|实验/i,
  corporate: /设立|成立|注册|子公司|全资|重组|裁员|组织架构|总部|战略合作|战略投资|收购|并购|合并|融资|估值|ipo|上市|领投|轮融资|acquir|subsidiar|merg|raise|funding|valuation|series [a-z]/i,
  rumor: /即将|疑似|疑属|传闻|据悉|网传|泄露|据传|多方消息|内部消息|爆料|出现|sighting|rumor|leak|reportedly|unconfirmed|teaser|invite-only/i,
  benchmark: /arena|榜单|排行榜|登顶|排名|benchmark|sota|超越|第一|榜首|eloi|leaderboard|state-of-the-art|刷新/i,
  innerTest: /内测|灰度|小范围|邀请制|beta|preview|预览版|early access|waitlist/i,
  app: /应用|工具|助手|插件|小程序|客户端|功能|形象|工作流|落地|产品|\bapp\b|\bagent\b|workflow|copilot|extension|feature/i,
  eventNotice: /出席|演讲|参加|报名|直播预告|devcon|meetup|webinar|conference|summit|发布会预告|报名开启|展台|booth/i,
  hasModel: /gpt|claude|gemini|qwen|llama|deepseek|grok|kimi|minimax|\bglm\b|ernie|doubao|mistral|\bphi\b|\bm\d\b|\bo[1-4]\b|sora|veo|kling|模型|大模型|千问|通义|混元|文心|豆包/i,
};
export const detectRelease = (t) => RE.release.test(t);
export const detectVersion = (t) => RE.version.test(t);
export const detectResearch = (t) => RE.research.test(t);
export const detectCorporate = (t) => RE.corporate.test(t);
export const detectRumor = (t) => RE.rumor.test(t);
export const detectBenchmark = (t) => RE.benchmark.test(t);
export const detectInnerTest = (t) => RE.innerTest.test(t);
export const detectApp = (t) => RE.app.test(t);
export const detectEventNotice = (t) => RE.eventNotice.test(t);
export const hasModel = (t) => RE.hasModel.test(t);

// 关键词/主题命中
export function topicHits(text) {
  const t = lower(text);
  const themes = new Set();
  let kw = 0;
  const topics = RULES.topics || {};
  for (const [name, words] of Object.entries(topics)) {
    for (const w of words || []) {
      if (w && t.includes(lower(w))) { themes.add(name); kw++; break; }
    }
  }
  return { themes, kw };
}

// ---------- 噪声判定（硬剔）----------
export function isNoise(r) {
  const text = String(r.text || "");
  const t = lower(text);
  if (r.is_retweet) return true;
  if (!text || text.trim().length < 20) return true;
  if (/^https?:\/\/\S+$/.test(text.trim())) return true; // 纯链接
  const neg = (RULES.negative || []).map(lower);
  if (neg.some((n) => n && (t === n || t.startsWith(n + " ") || t.includes(" " + n + " ")))) return true;
  const blk = (BLOCKLIST.keywords || []).map(lower);
  if (blk.some((n) => n && t.includes(n))) return true;
  const h = normHandle(r.handle);
  if ((BLOCKLIST.handles || []).map(normHandle).includes(h)) return true;
  return false;
}

// ---------- 关注清单命中 ----------
const WATCH_HANDLES = new Set((WATCHLIST.handles || []).map(normHandle));
const WATCH_KW = (WATCHLIST.keywords || []).map(lower);
const WATCH_COMPANIES = new Set((WATCHLIST.companies || []).map(lower));
export function watchHit(r) {
  const h = normHandle(r.handle);
  if (WATCH_HANDLES.has(h)) return true;
  const t = lower(r.text);
  if (WATCH_KW.some((k) => k && t.includes(k))) return true;
  const co = companyOf(r.text, r.handle);
  if (co && WATCH_COMPANIES.has(lower(co))) return true;
  return false;
}

// ---------- 候选打分（软召回，越大越该进模型）----------
export function preScore(r) {
  if (isNoise(r)) return -1e6;
  const t = String(r.text || "");
  const { kw } = topicHits(t);
  let s = 0;
  // 档位基础分
  s += r.tier === "S" ? 30 : r.tier === "A" ? 18 : r.tier === "B" ? 8 : r.tier === "C" ? 4 : 6;
  s += Math.min(kw, 6) * 3;
  if (detectRelease(t)) s += 8;
  if (detectVersion(t)) s += 4;
  if (detectResearch(t)) s += 6;
  if (detectBenchmark(t)) s += 6;
  if (detectCorporate(t)) s += 6;
  if (detectRumor(t)) s += 5;
  if (detectInnerTest(t)) s += 4;
  if (watchHit(r)) s += 1000;
  // 互动（对数，弱权重）
  try {
    const m = JSON.parse(r.metrics_json || "{}");
    const eng = (m.likes ?? 0) + (m.reposts ?? 0) * 3 + (m.views ?? 0) / 1000;
    s += Math.log10(1 + Math.max(0, eng));
  } catch {}
  if (detectEventNotice(t)) s -= 8;
  return s;
}

// 各档每号在候选池的上限（压官方号刷屏）
const HANDLE_CAP = { S: 4, A: 5, B: 4, C: 3, O: 6 };

// ---------- 候选选择：watch 全收 + 分档配额 + 每号上限 ----------
export function selectCandidates(rows, opt = {}) {
  const maxC = opt.maxCandidates ?? 160;
  const force = new Set((opt.forceHandles || ["nft_chen"]).map(normHandle));
  const clean = rows.filter((r) => !isNoise(r));
  const scored = clean.map((r) => ({ r, s: preScore(r), h: normHandle(r.handle) })).sort((a, b) => b.s - a.s);

  const picked = [];
  const chosen = new Set();

  // 1) 关注/强制清单：优先全收（每号最多 12，不占档位配额）
  const wc = new Map();
  for (const x of scored) {
    if (!(watchHit(x.r) || force.has(x.h))) continue;
    const c = wc.get(x.h) || 0;
    if (c >= 12) continue;
    wc.set(x.h, c + 1);
    picked.push(x.r); chosen.add(x.r.id);
  }

  // 2) 分档硬上限 + 每号上限；顺序 A→S→B→C→O 保证非官方关键声音不被 S 挤掉，且 S 永不超 64
  const hardCap = { S: 64, A: 56, B: 24, C: 16, O: 30 };
  const cnt = { S: 0, A: 0, B: 0, C: 0, O: 0 };
  const hc = new Map();
  const tierOf = (t) => (hardCap[t] !== undefined ? t : "O");
  const tryAdd = (x) => {
    if (picked.length >= maxC || chosen.has(x.r.id)) return false;
    const t = tierOf(x.r.tier);
    if (cnt[t] >= hardCap[t]) return false;
    if ((hc.get(x.h) || 0) >= (HANDLE_CAP[t] ?? 6)) return false;
    hc.set(x.h, (hc.get(x.h) || 0) + 1);
    cnt[t]++;
    picked.push(x.r); chosen.add(x.r.id);
    return true;
  };
  for (const t of ["A", "S", "B", "C", "O"]) {
    for (const x of scored) {
      if (picked.length >= maxC) break;
      if (tierOf(x.r.tier) !== t) continue;
      tryAdd(x);
    }
  }
  // 3) 仍未满则按分补齐（同样受各档硬上限约束，S 不会反弹）
  for (const x of scored) {
    if (picked.length >= maxC) break;
    tryAdd(x);
  }
  return picked.slice(0, maxC);
}

// ---------- 规则合成重要度（替代纯 LLM 1-5）----------
// 观点/评论/回顾/推荐/推广/汇总类（即使提到大公司名，也不是"发布"）
const OPINION_RE = /吐槽|辟谣|澄清|并非|个人看法|我认为|觉得|预计|推测|为什么不|观点|评论|盘点|汇总|回顾|感慨|周年|纪念|文章列表|list of|roundup|weekly|thread|happy (friday|weekend|monday)|look at this week|hot take|unpopular opinion/i;
// 合作/集成（次重要，降权）
const PARTNER_RE = /合作|联手|携手|集成|入驻|接入|partner|integrat|collaborat/i;
// 「重大发布」门槛：带版本号 / 旗舰模型名 / 开源开放权重 / 全新首个
const MAJOR_RELEASE_RE = /\bv?\d+\.\d+(\.\d+)?([-_.a-zA-Z0-9]*)?\b|开源|开放权重|open.?weights|open.?source|全新|首次|首个|\bfirst\b|\b(gpt-?[4-9]|claude\s*[34]|gemini\s*[2-9]|qwen\s*\d|deepseek[- ]?v?\d|kimi\s*k?\d|llama\s*[3-9]|grok\s*[2-9]|minimax[-\s]?m?\d|\bo[1-5]\b|\bm[1-4]\b|sora\s*[2-9]|veo\s*[2-9])/i;

// 官方来源判定：S 档（AI 公司/实验室官方号）才算"官方发布"。第三方提到公司名不算。
const isOfficialSource = (item) => String(item.tier || "") === "S";

export function composeImportance(item) {
  const T = String(item.text || "");
  const co = item.company || companyOf(T, item.handle);
  const official = isOfficialSource(item);
  const release = detectRelease(T), version = detectVersion(T), corporate = detectCorporate(T);
  const rumor = !!(item.isRumor || item.rumor) || detectRumor(T);
  const bench = detectBenchmark(T), inner = detectInnerTest(T);
  const model = hasModel(T) || version;
  const research = item.type === "research" || detectResearch(T);
  const notice = detectEventNotice(T);
  const opinion = item.type === "opinion" || OPINION_RE.test(T);
  const partnership = PARTNER_RE.test(T);
  const major = MAJOR_RELEASE_RE.test(T);
  const bigBench = /登顶|第一|榜首|超越|sota|state-of-the-art|刷新|beats?/i.test(T);

  if (notice) return { importance: 1, reason: "活动/报名预告", company: co };

  // 加权分数：官方/发布/模型/版本/重大/benchmark/研究/公司动作 累加；合作降权、观点推广强降权
  let s = 0;
  if (official) s += 1;
  if (release) s += 1;
  if (model) s += 1;
  if (version) s += 1;
  if (major) s += 2;
  if (bench) s += bigBench ? 3 : 2;
  if (research) s += 1;
  if (corporate) s += official ? 2 : 1;
  if (inner) s += 1;
  if (rumor) s += 1;
  if (partnership) s -= 1;
  if (opinion) s -= 4;

  // 基数按分数定档，5 分单独把关（只在"真·重大"时给，避免全文本信号叠加把一堆顶到 5）
  let imp = s >= 3 ? 4 : s >= 1 ? 3 : 2;
  const FLAGSHIP_RE = /\b(gpt-?[5-9]|claude\s*[45]|gemini\s*[3-9]|qwen\s*[3-9]|deepseek[- ]?v?[3-9]|kimi\s*k?[2-9]|llama\s*[4-9]|grok\s*[3-9]|minimax[-\s]?m?[2-9]|\bo[3-5]\b)/i;
  const isMajorLaunch = release && !opinion && (version || FLAGSHIP_RE.test(T));
  const isTopBench = bench && bigBench && model && !opinion;
  if (isMajorLaunch || isTopBench) imp = 5;

  // 硬约束：观点/推广封顶 2（噪音）；传闻封顶 4；关注清单（非观点）至少 3
  if (opinion) imp = Math.min(imp, 2);
  if (rumor) imp = Math.min(imp, 4);
  if (watchHit(item) && !opinion && imp < 3) imp = 3;
  imp = Math.max(1, Math.min(5, imp));

  let reason;
  if (opinion) reason = "观点/推广";
  else if (imp >= 5) reason = isTopBench ? "顶级 benchmark 登顶" : "一线实验室重大发布";
  else if (rumor) reason = "爆料/传闻(未经证实)";
  else if (imp === 4) reason = release ? (model || version ? "模型/产品发布" : "产品/合作更新") : research ? "研究/技术结果" : corporate ? "公司动态" : "重要动态";
  else if (imp === 3) reason = release ? "产品更新" : inner ? "内测/预览" : "一般动态";
  else reason = "其他";

  return { importance: imp, reason, company: co };
}

// ---------- 事件级打分 + 按当天排名分档（自适应，保证每天有 5 分且不爆）----------
export function eventScore(e) {
  const T = (e.title_zh || "") + " " + (e.summary_zh || "") + " " + ((e.sources || []).map((s) => (s.zh || "") + " " + (s.text || "")).join(" "));
  const official = (e.sources || []).some((s) => String(s.tier) === "S");
  let s = 0;
  if (official) s += 1;
  if (detectRelease(T)) s += 1;
  if (hasModel(T) || detectVersion(T)) s += 1;
  if (detectVersion(T)) s += 1;
  if (MAJOR_RELEASE_RE.test(T)) s += 2;
  if (detectBenchmark(T)) s += /登顶|第一|榜首|超越|sota|state-of-the-art|刷新|beats?/i.test(T) ? 3 : 2;
  if (detectResearch(T)) s += 1;
  if (detectCorporate(T)) s += official ? 2 : 1;
  if (detectInnerTest(T)) s += 1;
  if (detectRumor(T)) s += 1;
  if (PARTNER_RE.test(T)) s -= 1;
  if (OPINION_RE.test(T)) s -= 4;
  return s;
}

/** 按当天分数排名分档：前 10% → 5，前 45% → 4，其余 → 3；观点/推广 → 2；传闻封顶 4。就地改 importance 并重排。 */
export function confidence(e) {
  const srcs = e.sources || [];
  let c = 0;
  if (srcs.some((s) => String(s.tier) === "S")) c += 2;      // 官方号来源
  if (srcs.length >= 2) c += 1.5;                             // 多源互证
  if (srcs.some((s) => s.media && s.media.length)) c += 1;    // 有配图/视频(可核验)
  if (e.rumor) c -= 2;                                        // 传闻未证实
  return c;
}
export function assignTiers(events) {
  const scored = events.map((e) => ({ e, ws: eventScore(e), cf: confidence(e) }));
  // 综合分 = 新闻价值 + 置信度权重（置信度高的同类事件排前）
  const composite = (x) => x.ws + x.cf * 1.2;
  scored.sort((a, b) => composite(b) - composite(a));
  const n = scored.length;
  const i5 = Math.max(1, Math.round(n * 0.1));
  const i4 = Math.max(i5, Math.round(n * 0.45));
  scored.forEach((x, i) => {
    let imp = i < i5 ? 5 : i < i4 ? 4 : 3;
    const r = String(x.e.reason || "");
    if (/观点|推广/.test(r)) imp = 2;
    if (x.e.rumor) imp = Math.min(imp, 4);
    x.e.importance = imp;
    x.e.confidence = Math.round(x.cf * 100) / 100;
  });
  // 展示排序：先重要度降序，再置信度降序，再综合分
  scored.sort((a, b) => (b.e.importance - a.e.importance) || (composite(b) - composite(a)));
  return scored.map((x) => x.e);
}

// ---------- 事件级去重：同一件事换个说法（标题高度相似）只留一条，合并来源 ----------
function _bg(s) { const t = String(s || "").toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, ""); const g = new Set(); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; }
function _jac(a, b) { let n = 0; for (const x of a) if (b.has(x)) n++; const u = a.size + b.size - n; return u ? n / u : 0; }
export function dedupeEvents(events, threshold = 0.7) {
  const sorted = events.slice().sort((a, b) => (b.importance || 0) - (a.importance || 0) || (b.confidence || 0) - (a.confidence || 0));
  const kept = [];
  for (const e of sorted) {
    const c = { e, bg: _bg(e.title_zh || "") };
    let merged = false;
    for (const k of kept) {
      if (_jac(k.bg, c.bg) >= threshold) {
        const ids = new Set((k.e.sources || []).map((s) => s.id));
        for (const s of (e.sources || [])) if (!ids.has(s.id)) { k.e.sources.push(s); ids.add(s.id); }
        k.e.merged_from = (k.e.merged_from || 1) + 1;
        k.e.importance = Math.max(k.e.importance || 0, e.importance || 0);
        merged = true;
        break;
      }
    }
    if (!merged) kept.push(c);
  }
  return kept.map((k) => k.e);
}

// ---------- AI 相关性判定（快讯墙去噪用）：只留真正跟 AI 有关的内容 ----------
const PROMO_RE = /招聘|内推|we are hiring|join (our|the) team|giveaway|抽奖|转发抽|关注抽|link in bio|dm me|报名开启|webinar reminder|subscribe|subscribe now|促销|优惠码|discount code/i;
export function isRelevant(text) {
  const T = String(text || "");
  if (!T || T.trim().length < 15) return false;
  if (isNoise({ text: T })) return false;
  if (PROMO_RE.test(T)) return false;
  if (topicHits(T).kw > 0) return true;
  if (hasModel(T)) return true;
  if (detectRelease(T) || detectResearch(T) || detectBenchmark(T) || detectCorporate(T) || detectApp(T) || detectRumor(T) || detectInnerTest(T)) return true;
  const co = companyOf(T, "");
  if (co && isFirstLine(co)) return true;
  return false;
}

// ---------- AI 相关性硬门槛（出报前最后一道，人和类目都不能绕过）----------
// 背景：LLM 的 ai_related 在「拿不准」时偏 true，爆料号（nft_chen）与关注清单还会整条免筛，
// 结果政治、犯罪、天气、招聘这类纯社会新闻混进日报。这里用确定性规则兜底。
//
// 判定顺序：
//   1) 招聘/推广/活动预告 → 无条件 0（这类永远不是情报，不因提到公司名而放行）
//   2) 命中明确非 AI 事件（政治/犯罪/灾害/生活）且没有 AI 强锚点 → 0
//   3) 有 AI 强锚点（型号 / AI 公司 / 论文 / AI 技术词）→ 1
//   4) 只提了 AI 字面 → 0.55（政策监管语境 0.8）；其余 → 0
// 招聘/活动类：无条件出局（提到公司名也不算情报）
const JOBS_EVENT_RE = /招聘|(?<![围国域])内推|求职|简历|面试|hiring|we are hiring|join (our|the) team|careers|活动详情|活动预告|展台|展位|报名|扫码|快来体验|报名开启/i;
// 促销类：只有缺少 AI 强锚点时才出局（真发布贴常带 5 折/试用尾巴，不能因此误杀）
const PROMO_SOFT_RE = /免费体验|抽奖|giveaway|优惠码|discount code|\d折|折扣|名额|link in bio|dm me|subscribe/i;
const NON_AI_RE = /市长|议员|议会|选举|枪击|袭击|凶杀|谋杀|犯罪|治安|无家可归|移民|难民|战争|停火|地震|台风|洪水|海啸|潮汐|降雪|下雪|暴雨|天气|球赛|联赛|赛季|夺冠|歌手|明星|婚礼|离婚|去世|病逝|葬礼|彩票|签证|断水|断电|停电|旅游|美食|餐厅|房价|租房|龙卷风/i;
const AI_TECH_RE = /大模型|语言模型|多模态|预训练|模型训练|微调|推理|算力|芯片|\bgpu\b|\btpu\b|\bnpu\b|\bllm\b|\bagent\b|智能体|代理|benchmark|基准|评测|榜单|开源权重|权重量化|token|提示词|\bprompt\b|embedding|向量|蒸馏|强化学习|扩散模型|具身|机器人|自动驾驶|智能驾驶|\bfsd\b|robotaxi|语音识别|文生图|文生视频|图生视频|视频生成|数据中心|\bflux\b|黑森林|\bgenie\b|数字人|幻觉|机器学习|深度学习|神经网络|论文|arxiv|预印本|零样本|数据集|world model/i;
const AI_COMPANY_RE = /openai|anthropic|deepmind|deepseek|qwen|千问|通义|alibaba\s*cloud|阿里云|kimi|moonshot|月之暗面|minimax|海螺|zhipu|\bglm\b|智谱|stepfun|阶跃|doubao|豆包|bytedance|字节|seedance|baidu|百度|ernie|文心|tencent|腾讯|hunyuan|混元|nvidia|英伟达|mistral|cohere|perplexity|cognition|devin|replit|databricks|hugging ?face|vllm|together ?ai|groq|cerebras|scale ?ai|anysphere|cursor|midjourney|runway|pika|suno|elevenlabs|baai|智源|sensetime|商汤|iflytek|讯飞|moonshot|arc-agi|arc prize/i;
const AI_WEAK_RE = /\bai\b|人工智能/i;
const AI_POLICY_RE = /政策|法案|监管|禁令|合规|regulation|policy|ban|antitrust|税/i;

/** 0-1 相关性：1=明确 AI；0.8=AI 政策/监管；0.55=只提了 AI 字面；0=与 AI 无关 */
export function relevanceOf(text) {
  const T = String(text || "").replace(/\s+/g, " ").trim();
  if (/^undefined$/i.test(T)) return 0;
  if (T.replace(/\s+/g, "").length < 4) return 0; // 只挡「活动详情↓」这种纯占位
  if (JOBS_EVENT_RE.test(T)) return 0;
  const strong = hasModel(T) || AI_TECH_RE.test(T) || AI_COMPANY_RE.test(T);
  if (PROMO_SOFT_RE.test(T) && !strong) return 0;
  if (NON_AI_RE.test(T) && !strong) return 0;
  if (strong) return 1;
  if (AI_WEAK_RE.test(T)) return AI_POLICY_RE.test(T) ? 0.8 : 0.55;
  return 0;
}
export const RELEVANCE_MIN = 0.7;
