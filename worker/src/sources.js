// X 数据源适配层。
// 2026-12-03 实测结论（决定下面为什么这么写）：
//  1) GET /2/profile/{handle}/statuses?since=<unix>&count=20
//     - 有更新 → 200 + { results: [...] }
//     - 无更新 → 204 + 0 字节（绝大多数轮询走这条，解析开销≈0，才塞得进免费版 10ms CPU）
//     - 缺 User-Agent → 401
//     - 限流 1000 次/分钟/IP
//  2) cdn.syndication.twimg.com/tweet-result 连不通（http=000）
//  3) syndication.twitter.com/srv/timeline-profile 高频即 429，不能做规模路径
//     → 仅作末位低频兜底，带 10 分钟冷却
//  4) 媒体主机 pbs.twimg.com / video.twimg.com 均可直取（206 range 正常）

const FX = "https://api.fxtwitter.com";
const SYND = "https://syndication.twitter.com/srv/timeline-profile/screen-name/";
const UA = "ai-xmon/1.0";
const SYND_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export const MEDIA_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

export class SourceError extends Error {
  constructor(message, status, url) {
    super(message);
    this.name = "SourceError";
    this.status = status;
    this.url = url;
  }
  get retryable() {
    // 404 多半是 fxtwitter 限流伪装成未找到；不再狂重试（每次重试都是额外请求，越试越限），只等下一分钟再来
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

/** count 用 5：去掉 since 后每次都返回最近 N 条，N 要小以压住单次响应体积和免费版 10ms CPU */
const DEFAULT_COUNT = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createSources({ fetchImpl = globalThis.fetch, timeoutMs = 12000, log = () => {} } = {}) {
  let syndCooldownUntil = 0;

  async function req(url, ua, accept = "application/json") {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { headers: { "User-Agent": ua, Accept: accept }, signal: ac.signal });
    } catch (e) {
      throw new SourceError(`network: ${e.message}`, 0, url);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 增量拉某账号新帖。204 是正常返回，不是错误。 */
  async function statuses(handle, sinceSec, count = DEFAULT_COUNT) {
    return withRetry(() => statusesOnce(handle, sinceSec, count), handle);
  }

  async function statusesOnce(handle, sinceSec, count) {
    const enc = encodeURIComponent(handle);
    // 1) 优先带 since：如果接口接受，只回增量、响应最小、最不容易触发限流
    if (sinceSec > 0) {
      try {
        const r1 = await req(`${FX}/2/profile/${enc}/statuses?since=${Math.floor(sinceSec)}&count=${count}`, UA);
        if (r1.status === 204) return { source: "fxtwitter", items: [], empty: true };
        if (r1.status === 200) {
          const d1 = await r1.json();
          const items = Array.isArray(d1?.results) ? d1.results : [];
          return { source: "fxtwitter", items, empty: items.length === 0 };
        }
        // 其它状态（404/500…）继续走兜底
      } catch { /* 继续走兜底 */ }
    }
    // 2) 兜底：不带 since，拿最近 N 条，再在本地按时间过滤（2026-12-11 实测 since 有时会 404）
    const res = await req(`${FX}/2/profile/${enc}/statuses?count=${count}`, UA);
    if (res.status === 204) return { source: "fxtwitter", items: [], empty: true };
    if (res.status === 404) throw new SourceError("profile-not-found", 404, "");
    if (!res.ok) throw new SourceError(`http ${res.status}`, res.status, "");
    const data = await res.json();
    const all = Array.isArray(data?.results) ? data.results : [];
    const items = sinceSec > 0 ? all.filter((it) => Number(it?.created_timestamp ?? 0) > sinceSec) : all;
    return { source: "fxtwitter", items, empty: items.length === 0 };
  }

  /**
   * 实测踩到的坑：突发并发时接口会偶发 404（同一 handle 几秒后恢复 200），
   * 所以 404/429/5xx 都算可重试，退避一次再判死。
   */
  async function withRetry(fn, handle, tries = 3) {
    let lastErr;
    for (let i = 0; i < tries; i++) {
      try {
        return await fn();
      } catch (e) {
        lastErr = e;
        if (!e.retryable || i === tries - 1) break;
        await sleep(600 + i * 900);
      }
    }
    throw lastErr;
  }

  /** 单帖全量（补引用/thread/回填用） */
  async function status(id) {
    const url = `${FX}/2/status/${encodeURIComponent(id)}`;
    const res = await req(url, UA);
    if (!res.ok) throw new SourceError(`http ${res.status}`, res.status, url);
    const data = await res.json();
    return data?.status ?? data;
  }

  /** 长推串联：AI 官方发布常是 thread，日报要拼成一段 */
  async function thread(id) {
    const url = `${FX}/2/thread/${encodeURIComponent(id)}`;
    const res = await req(url, UA);
    if (!res.ok) throw new SourceError(`http ${res.status}`, res.status, url);
    const data = await res.json();
    return Array.isArray(data?.thread) ? data.thread : Array.isArray(data?.results) ? data.results : [];
  }

  /** 历史媒体回填（新账号首次接入时用，不参与每分钟轮询） */
  async function profileMedia(handle, sinceSec = 0) {
    const url = `${FX}/2/profile/${encodeURIComponent(handle)}/media?since=${Math.floor(sinceSec)}`;
    const res = await req(url, UA);
    if (res.status === 204) return [];
    if (!res.ok) throw new SourceError(`http ${res.status}`, res.status, url);
    const data = await res.json();
    return Array.isArray(data?.results) ? data.results : [];
  }

  /**
   * 末位兜底：syndication 的嵌入时间线。不支持 since，只能整页取最近约 20 条。
   * shortcut: 只在主通道连续失败时调用，且 429 后冷却 10 分钟；不做规模路径。
   * 升级条件：如果主通道长期不可用，应改走官方 API v2 而不是靠这里。
   */
  async function syndication(handle) {
    if (Date.now() < syndCooldownUntil) {
      throw new SourceError("syndication-cooldown", 429, "");
    }
    const url = SYND + encodeURIComponent(handle);
    const res = await req(url, SYND_UA, "text/html");
    if (res.status === 429) {
      syndCooldownUntil = Date.now() + 10 * 60_000;
      throw new SourceError("syndication-429", 429, url);
    }
    if (!res.ok) throw new SourceError(`http ${res.status}`, res.status, url);

    const html = await res.text();
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new SourceError("no-next-data", 0, url);

    const json = JSON.parse(m[1]);
    const entries = json?.props?.pageProps?.timeline?.entries ?? [];
    const items = [];
    for (const e of entries) {
      const t = e?.content?.tweet;
      if (!t?.id_str) continue;
      items.push({
        id: t.id_str,
        text: t.full_text ?? t.text ?? "",
        created_timestamp: Math.floor(new Date(t.created_at).getTime() / 1000),
        lang: t.lang ?? null,
        url: `https://x.com/${t.user?.screen_name ?? handle}/status/${t.id_str}`,
        author: { screen_name: t.user?.screen_name ?? handle, name: t.user?.name ?? null },
        replies: t.reply_count ?? null,
        reposts: t.retweet_count ?? null,
        likes: t.favorite_count ?? null,
        media: syndMedia(t),
        quote: null,
        reposted_by: t.retweeted_status_result ? { screen_name: handle } : null,
        replying_to: t.in_reply_to_screen_name ? { screen_name: t.in_reply_to_screen_name } : null,
        __source_partial: true,
      });
    }
    return { source: "syndication", items, empty: items.length === 0 };
  }

  function syndMedia(t) {
    const photos = [];
    const videos = [];
    const list = t?.mediaDetails ?? t?.extended_entities?.media ?? [];
    for (const m of list) {
      if (m.type === "photo" && m.media_url_https) {
        photos.push({ type: "photo", url: m.media_url_https + "?name=orig" });
      } else if (m.video_info?.variants) {
        videos.push({
          type: "video",
          thumbnail_url: m.media_url_https,
          formats: m.video_info.variants
            .filter((v) => v.content_type === "video/mp4" && v.url)
            .map((v) => ({ url: v.url, container: "mp4", bitrate: null })),
        });
      }
    }
    return photos.length || videos.length ? { photos, videos } : {};
  }

  /** 主通道失败时降级：非官方只在网络/5xx/429 降级；官方大公司(allowSynd)连 404 也降级到 syndication
   *  （官方号是用户最关心的、且只有 ~46 个，syndication 低频调用可控，带 10 分钟冷却） */
  async function statusesWithFallback(handle, sinceSec, count = DEFAULT_COUNT, opts = {}) {
    try {
      return await statuses(handle, sinceSec, count);
    } catch (e) {
      const transient = e.status === 0 || e.status === 429 || e.status >= 500;
      const trySynd = transient || (opts.allowSynd && e.status === 404);
      if (!trySynd) throw e;
      log(`primary failed @${handle}: ${e.message}, trying syndication`);
      try { return await syndication(handle); } catch { throw e; }
    }
  }

  return { statuses, statusesWithFallback, status, thread, profileMedia, syndication };
}
