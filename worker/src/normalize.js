// FxTwitter status → 库记录。字段名以 2026-12-03 实测为准，不要凭文档猜：
//   created_timestamp 是 unix 秒；created_at 是 "Wed Dec 02 18:25:51 +0000 2026" 字符串
//   统计字段是扁平的 replies/reposts/likes/bookmarks/quotes/views，不是 stats 对象
//   media 为空时是 {}（不是 null），所以用 Object.keys().length 判空

/** 微博客图片带尺寸参数，?name=orig 是最贵的一档，large 约 1024px 够做归档缩略 */
export function atSize(url, name) {
  if (!url) return url;
  return url.replace(/[?&]name=[a-z]+/i, "") + `?name=${name}`;
}

function extFromUrl(url, fallback = "jpg") {
  const m = String(url || "").match(/\.([a-z0-9]{2,4})(?:[?#]|$)/i);
  if (!m) return fallback;
  const e = m[1].toLowerCase();
  return e === "jpeg" ? "jpg" : e;
}

/** 从 variants/formats 里挑最合适的 mp4：优先 ≤1080p 的最高码率，避免 4K 吃存储 */
export function bestVideoVariant(video, maxBitrate = 2176000) {
  const list = (video?.formats || []).filter(
    (f) => f && f.container === "mp4" && typeof f.bitrate === "number" && f.url
  );
  if (!list.length) {
    // amplify_video 的顶层 url 本身就是 1080p 档，没有 formats 时直接用它
    return video?.url ? { url: video.url, container: "mp4", bitrate: null } : null;
  }
  const under = list.filter((f) => f.bitrate <= maxBitrate).sort((a, b) => b.bitrate - a.bitrate);
  if (under.length) return under[0];
  return list.sort((a, b) => a.bitrate - b.bitrate)[0];
}

/**
 * 媒体清单归一化。返回结构统一，供 media_pending 入队与日报素材使用。
 * quality: 'orig' 下原图，'large' 下 1024px（省 80%+ 存储）
 */
export function pickMedia(status, { quality = "large", wantVideo = false } = {}) {
  const out = [];
  const m = status?.media;
  if (!m || Object.keys(m).length === 0) return out;

  (m.photos || []).forEach((p, i) => {
    if (!p?.url) return;
    out.push({
      kind: "image",
      idx: i,
      src_url: atSize(p.url, quality),
      ext: extFromUrl(p.url, "jpg"),
      width: p.width ?? null,
      height: p.height ?? null,
    });
  });

  (m.videos || []).forEach((v, i) => {
    const variant = bestVideoVariant(v);
    if (v?.thumbnail_url) {
      out.push({ kind: "thumb", idx: i, src_url: v.thumbnail_url, ext: extFromUrl(v.thumbnail_url, "jpg") });
    }
    if (wantVideo && variant?.url) {
      out.push({
        kind: "video",
        idx: i,
        src_url: variant.url,
        ext: "mp4",
        bitrate: variant.bitrate ?? null,
        duration: v.duration ?? null,
        width: v.width ?? null,
        height: v.height ?? null,
      });
    }
  });

  return out;
}

export function hasMedia(status) {
  const m = status?.media;
  return !!m && Object.keys(m).length > 0;
}

/** 引用的推文只留结构化字段，别把整棵嵌套树塞进 D1 */
export function normalizeQuote(quote) {
  if (!quote || typeof quote !== "object") return null;
  return {
    id: quote.id ?? null,
    url: quote.url ?? null,
    text: quote.text ?? null,
    author: quote.author?.screen_name ?? null,
    author_name: quote.author?.name ?? null,
    created_at: quote.created_timestamp ?? null,
    media: pickMedia(quote, { quality: "large", wantVideo: false }),
  };
}

/** 主记录归一化 */
export function normalizeStatus(status, { source, handle, nowSec, quality, wantVideo }) {
  const createdAt = Number(status?.created_timestamp ?? 0);
  const author = status?.author?.screen_name ?? handle;
  const replyTo = status?.replying_to ? status.replying_to.screen_name : null;

  return {
    row: {
      id: String(status.id),
      // handle = 我们监控的账号（用于账号维度的清理与统计）
      // author_handle = 推文真实作者（转发时是原作者），展示用
      handle: String(handle).toLowerCase(),
      author_handle: String(author).toLowerCase(),
      author_name: status.author?.name ?? null,
      created_at: createdAt,
      text: status.text ?? "",
      lang: status.lang ?? null,
      url: status.url ?? `https://x.com/${author}/status/${status.id}`,
      is_reply: replyTo ? 1 : 0,
      is_retweet: status.reposted_by ? 1 : 0,
      is_quote: status.quote ? 1 : 0,
      quoted_id: status.quote?.id ?? null,
      quoted_json: status.quote ? JSON.stringify(normalizeQuote(status.quote)) : null,
      has_media: hasMedia(status) ? 1 : 0,
      media_json: JSON.stringify(pickMedia(status, { quality, wantVideo })),
      metrics_json: JSON.stringify({
        replies: status.replies ?? null,
        reposts: status.reposts ?? null,
        likes: status.likes ?? null,
        bookmarks: status.bookmarks ?? null,
        quotes: status.quotes ?? null,
        views: status.views ?? null,
      }),
      raw_json: JSON.stringify(status),
      discovered_at: nowSec,
      source,
    },
    media: pickMedia(status, { quality, wantVideo }),
  };
}

/** 关键词初筛：仅用于决定"这条值不值得下视频/进候选"，不用于丢弃入库 */
export function matchKeywords(text, keywords) {
  if (!text || !keywords?.length) return false;
  const t = text.toLowerCase();
  return keywords.some((k) => k && t.includes(String(k).toLowerCase()));
}

/** 图片/视频在桶里的目录前缀：按日期分桶，便于生命周期规则与按天回溯 */
export function tweetMediaPrefix(tweetId, createdAt) {
  const d = new Date(createdAt * 1000);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  return `media/${y}/${mo}/${da}/${tweetId}`;
}
