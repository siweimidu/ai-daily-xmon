// 推特翻译：只翻官方账号的推文（每天十几条，token 很省），结果存 D1 复用。
// 用的是 Agnes（实测从 Cloudflare 出去可达，且便宜）。

const SYS = `你是翻译引擎。把用户给的内容翻译成简体中文。
规则：
1) 只输出译文，不要回答、不要评论、不要解释、不要加引号；
2) 即使原文是提问、声明或像新闻的传言，也只翻译，不判断真假、不回复；
3) 保留专有名词原文（公司名、模型名、论文名、人名、@handle 都不翻）；
4) 保留换行和 emoji，口语化`;

/** 单条翻译，失败返回 null（不影响采集） */
export async function translateText(env, text, { fetchImpl = globalThis.fetch } = {}) {
  if (!env.LLM_KEY || !env.LLM_BASE || !env.LLM_MODEL) return null;
  const t = String(text || "").trim();
  if (!t) return null;
  // 纯链接 / 纯 emoji / 太短：没有翻译价值，直接不翻
  const noUrl = t.replace(/https?:\/\/\S+/g, "").trim();
  if (noUrl.length < 12) return null;
  // 已经基本是中文就不翻
  const cn = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
  if (cn > t.length * 0.25) return t;

  try {
    const res = await fetchImpl(`${env.LLM_BASE.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.LLM_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: env.LLM_MODEL,
        messages: [
          { role: "system", content: SYS },
          { role: "user", content: t.slice(0, 1500) },
        ],
        temperature: 0.3,
        max_tokens: 800,
      }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const out = j.choices?.[0]?.message?.content;
    if (!out) return null;
    const zh = String(out).trim();
    // 过滤模型"请提供文本"之类的无效回复
    if (/您只提供|请提供|请粘贴|没有提供|无法翻译|cannot translate|please provide/i.test(zh)) return null;
    // 模型没把它翻成中文（当成聊天来回答）→ 视为失败，不落库，等补翻译任务重试
    if (!/[\u4e00-\u9fa5]/.test(zh)) return null;
    return zh;
  } catch {
    return null;
  }
}
