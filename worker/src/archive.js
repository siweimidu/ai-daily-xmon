// 媒体归档：下载 + 落 R2。图片按 size 降级，视频只对高价值帖下（存储预算见 docs/COST.md）

import { MEDIA_UA } from "./sources.js";
import { tweetMediaPrefix } from "./normalize.js";

/** 媒体在桶里的完整 key：media/{y}/{m}/{d}/{tweetId}/{kind}_{idx}.{ext} */
export function keyFor({ tweetId, createdAt, kind, idx, ext }) {
  return `${tweetMediaPrefix(tweetId, createdAt)}/${kind}_${idx}.${ext}`;
}

/** 优先级：封面/图片先下，视频后下；越小越先 */
export function priorityFor(kind) {
  return kind === "thumb" ? 10 : kind === "image" ? 20 : 50;
}

/**
 * 下载并把流交给 bucket.put（Workers 里用 body 流直传，不落内存）。
 * 返回 { ok, bytes, contentType, error }
 */
export async function fetchToBucket({ fetchImpl = globalThis.fetch, bucket, key, url, timeoutMs = 25000 }) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: { "User-Agent": MEDIA_UA, Accept: "image/*,video/*,*/*" },
      signal: ac.signal,
    });
    if (!res.ok) {
      // 4xx 视为永久失败（原图被删/受限），重试没意义；5xx 和网络错误才值得重试
      return { ok: false, error: `http ${res.status}`, permanent: res.status >= 400 && res.status < 500 };
    }

    const contentType = res.headers.get("content-type") || "application/octet-stream";
    const length = Number(res.headers.get("content-length") || 0) || null;

    // R2 put 接受 ReadableStream；Workers 环境直接 passthrough
    await bucket.put(key, res.body, {
      httpMetadata: { contentType, cacheControl: "public, max-age=31536000" },
      customMetadata: { src: url.slice(0, 900) },
    });
    return { ok: true, bytes: length, contentType };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

/** 图片原图取不到时退到 large（X 的尺寸参数是 ?name=orig/large/medium） */
export function fallbackImageUrl(url) {
  if (!url) return url;
  if (/\?name=orig/i.test(url)) return url.replace(/name=orig/i, "name=large");
  return url;
}
