// 直接从 X（经 FxTwitter）拉取一批账号的最新推文，作为"搜索"的实时语料。
// 不依赖我们自己的 D1 —— 账号 A 的库锁着的时候也能搜到真实贴文。

const API = "https://api.fxtwitter.com/2/profile";

// 公司名 → 可能的 X 账号（覆盖 B 站清单里出现频率最高的）
export const COMPANY_HANDLES = {
  阿里: ["alibaba_qwen", "qwendevs", "AlibabaGroup"],
  阿里巴巴: ["alibaba_qwen", "qwendevs", "AlibabaGroup"],
  Alibaba: ["alibaba_qwen", "qwendevs"],
  Qwen: ["alibaba_qwen", "qwendevs"],
  腾讯: ["tencenthunyuan", "TencentCloud"],
  Tencent: ["tencenthunyuan", "TencentCloud"],
  字节: ["bytedanceseed_", "ByteDanceTalk"],
  字节跳动: ["bytedanceseed_", "ByteDanceTalk"],
  ByteDance: ["bytedanceseed_"],
  百度: ["Baidu_Inc"],
  Baidu: ["Baidu_Inc"],
  智谱: ["Zai_org", "ZhipuAI"],
  Zhipu: ["Zai_org", "ZhipuAI"],
  GLM: ["Zai_org", "ZhipuAI"],
  MiniMax: ["MiniMax_AI", "MiniMax_Code"],
  月之暗面: ["Kimi_Moonshot", "kimidevs"],
  Kimi: ["Kimi_Moonshot", "kimidevs"],
  阶跃: ["StepFun_AI"],
  StepFun: ["StepFun_AI"],
  面壁: ["OpenBMB"],
  ModelBest: ["OpenBMB"],
  OpenAI: ["OpenAI", "OpenAIDevs"],
  Anthropic: ["AnthropicAI", "ClaudeAI"],
  Claude: ["AnthropicAI", "ClaudeAI"],
  Google: ["GoogleDeepMind", "GoogleAI"],
  Gemini: ["GoogleDeepMind", "GoogleAI"],
  Antigravity: ["GoogleDeepMind", "GoogleAI"],
  微软: ["Microsoft", "MSFTResearch"],
  Microsoft: ["Microsoft", "MSFTResearch"],
  Copilot: ["Microsoft", "MSFTResearch"],
  Meta: ["AIatMeta"],
  Amazon: ["AmazonScience"],
  AWS: ["AmazonScience"],
  NVIDIA: ["NVIDIAai", "nvidia"],
  英伟达: ["NVIDIAai", "nvidia"],
  Mistral: ["MistralAI"],
  xAI: ["xai", "grok"],
  Grok: ["xai", "grok"],
  Ai2: ["allenai_org"],
  "Black Forest": ["bfl_ml"],
  HuggingFace: ["huggingface"],
  "Hugging Face": ["huggingface"],
  Ideogram: ["ideogram_ai"],
  Kyutai: ["kyutai_labs"],
  Apple: ["Apple"],
  苹果: ["Apple"],
  DeepSeek: ["deepseek_ai"],
  Qoder: ["qoder_ai"],
  扣子: ["coze_official"],
  抖音: ["douyin"],
};

// 泛 AI 资讯号（什么都发，命中率高）
export const AGGREGATORS = ["nft_chen", "testingcatalog", "koltregaskes", "ai_for_success", "theturingpost", "techmeme", "ArtificialAnlys", "arena"];

async function fetchOne(handle, count = 40, fetchImpl = globalThis.fetch) {
  const url = `${API}/${handle}/statuses?count=${count}`;
  try {
    const res = await fetchImpl(url, { headers: { "User-Agent": "ai-xmon/1.0" } });
    if (!res.ok) return [];
    const j = await res.json();
    return (j.results || []).map((t) => ({
      id: String(t.id || t.tweet_id || ""),
      handle: t.author?.screen_name || handle,
      text: t.text || "",
      url: t.url || `https://x.com/${handle}/status/${t.id}`,
      created_at: t.created_timestamp || Math.floor(Date.now() / 1000),
      media_json: JSON.stringify(
        (t.media?.all || t.media?.photos || []).map((m, i) => ({
          kind: m.type === "video" ? "video" : "image",
          idx: i,
          src_url: m.url || m.thumbnail_url || "",
          ext: "jpg",
        }))
      ),
      zh: null,
      _source: "fxtwitter",
    })).filter((t) => t.id && t.text);
  } catch {
    return [];
  }
}

/** 按公司名拉取相关账号的最新推文；同一账号只拉一次 */
export async function fetchTweetsForCompanies(companies, { perAccount = 40, fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const wanted = new Set();
  for (const c of companies) {
    const key = Object.keys(COMPANY_HANDLES).find((k) => String(c || "").includes(k));
    if (key) for (const h of COMPANY_HANDLES[key]) wanted.add(h);
  }
  for (const h of AGGREGATORS) wanted.add(h);

  const list = [...wanted];
  log(`实时搜索：拉取 ${list.length} 个账号的最新 ${perAccount} 条推文`);
  const out = [];
  const seen = new Set();
  // 控制并发，避免 FxTwitter 限流
  for (let i = 0; i < list.length; i += 4) {
    const batch = list.slice(i, i + 4);
    const res = await Promise.all(batch.map((h) => fetchOne(h, perAccount, fetchImpl)));
    for (const arr of res) {
      for (const t of arr) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        out.push(t);
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  log(`实时搜索：拿到 ${out.length} 条候选推文`);
  return out;
}

/** 批量拉取任意账号列表的最新推文（全量监控账号用） */
export async function fetchManyAccounts(handles, { perAccount = 20, fetchImpl = globalThis.fetch, concurrency = 6 } = {}) {
  const out = [];
  const seen = new Set();
  let ok = 0, fail = 0;
  for (let i = 0; i < handles.length; i += concurrency) {
    const batch = handles.slice(i, i + concurrency);
    const res = await Promise.all(batch.map((h) => fetchOne(h, perAccount, fetchImpl)));
    for (const arr of res) {
      if (!arr.length) fail++;
      else ok++;
      for (const t of arr) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        out.push(t);
      }
    }
  }
  console.log(`全量拉取：成功 ${ok} 个账号 / 失败 ${fail} 个，共 ${out.length} 条推文`);
  return out;
}