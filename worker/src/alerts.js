// 即时快讯：官方账号一发帖，立刻建 GitHub Issue → GitHub 会给仓库关注者发邮件/客户端推送。
// 这是唯一能做到「5 分钟内收到」的通道：GitHub 自带的 schedule 在本仓库从不触发，
// 而 Cloudflare Worker 是每分钟真在跑的，所以由它直接调 GitHub API 最可靠。

/** 爆料号：内容不一定命中英文关键词，但每条都值得展示；实时页和白名单都要放行 */
export const LEAK_HANDLES = new Set(["nft_chen"]);

/** 值得即时推送的官方账号（模型/产品发布为主，避免刷屏） */
export const ALERT_HANDLES = new Set([
  // 中国大模型公司
  "deepseek_ai", "deepseekharness",
  "kimi_moonshot", "kimidevs",
  "alibaba_qwen", "qwendevs", "alibabagroup",
  "zai_org", "zhipuai",
  "minimax_ai", "minimax_code", "hailuo_ai",
  "stepfun_ai",
  "baidu_inc",
  "tencenthunyuan", "tencentcloud",
  "xiaomi", "xiaomimimo",
  "bytedanceseed_", "bytedancetalk", "bytedanceoss",
  "openbmb", "antlingagi", "baaibeijing", "vidu_ai", "longcat_ai",
  "kling_ai", "manusai",
  // 国际一线
  "openai", "openaidevs", "anthropicai", "claudeai",
  "googledeepmind", "googleai", "googleresearch",
  "aiatmeta", "microsoft", "msftresearch",
  "nvidia", "nvidiaai",
  "mistralai", "huggingface", "xai", "grok", "cohere", "perplexity_ai",
]);

/** 发布/上线类动词。只推这类，日常闲聊不进快讯。 */
const RELEASE_RE =
  /发布|开源|上线|推出|首发|开放权重|正式推出|公测|内测|release|launch|open.?source|introduc|announc|available|now live|shipping|unveil/i;

/** 与模型/产品相关的名词，避免"announce a meeting"这类误报 */
const PRODUCT_RE = /模型|大模型|参数|权重|上下文|智能体|多模态|推理|开源|model|parameter|weights|context|agent|multimodal|benchmark|api/i;

const EVENT_NOTICE_RE = /出席|演讲|参加|报名|直播预告|devcon|meetup|webinar|conference|summit|招聘|hiring/i;

/**
 * 判断一条推文是否值得即时推送。
 * @param {{handle:string, text:string, has_media:number, is_retweet:number}} row
 */
export function shouldAlert(row) {
  const h = String(row.handle || "").toLowerCase();
  if (!ALERT_HANDLES.has(h)) return false;
  if (row.is_retweet) return false;
  const t = String(row.text || "");
  if (t.length < 12) return false;
  if (EVENT_NOTICE_RE.test(t)) return false;
  return RELEASE_RE.test(t) && PRODUCT_RE.test(t);
}

/** 从推文里挑出可公网访问的图片（原图直链，GitHub 里能直接渲染） */
export function imageUrls(mediaJson) {
  try {
    const arr = JSON.parse(mediaJson || "[]");
    return arr.filter((m) => m.kind === "image" && m.src_url).map((m) => m.src_url);
  } catch {
    return [];
  }
}

/**
 * 派发 GitHub repository_dispatch，由 .github/workflows/flash.yml 建 issue。
 * 为什么不直接建 issue：用用户的 PAT 建，作者就是用户自己，GitHub 不会推通知；
 * 由 github-actions[bot] 建才会触发邮件/客户端推送。
 */
export async function dispatchFlash(env, row, { fetchImpl = globalThis.fetch, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!env.GH_DISPATCH_TOKEN || !env.GH_REPO) return { ok: false, error: "no-token" };

  const payload = {
    tweet: {
      id: row.id,
      handle: row.handle,
      text: row.text || "",
      url: row.url || "",
      created_at: row.created_at,
      images: imageUrls(row.media_json),
      lag_seconds: row.created_at ? nowSec - row.created_at : null,
    },
  };

  try {
    const res = await fetchImpl(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "ai-xmon-worker",
        "content-type": "application/json",
      },
      body: JSON.stringify({ event_type: "flash", client_payload: payload }),
    });
    if (!res.ok) {
      const t = (await res.text()).slice(0, 200);
      return { ok: false, error: `http ${res.status} ${t}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
