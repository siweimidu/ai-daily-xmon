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

/**
 * R2 存储上限保护：超过 capBytes 时从「最早上传」的对象开始删，直到降到 targetBytes。
 * 用户要求「维持在 9GB」，所以 cap=9GB、target=8.5GB，留 0.5GB 缓冲避免每小时都触发。
 *
 * 注意：R2 的 lifecycle 只能按时间删，不能按总容量删，所以必须用代码实现。
 */
export async function enforceStorageCap(bucket, { capBytes, targetBytes, dryRun = false, log = () => {} } = {}) {
  const CAP = capBytes ?? 9 * 1024 ** 3;
  const TARGET = targetBytes ?? 8.5 * 1024 ** 3;

  const objs = [];
  let cursor;
  let pages = 0;
  do {
    const r = await bucket.list({ limit: 1000, cursor });
    for (const o of r.objects || []) {
      objs.push({ key: o.key, size: o.size ?? 0, uploaded: o.uploaded });
    }
    cursor = r.truncated ? r.cursor : undefined;
    pages++;
  } while (cursor && pages < 50);

  let total = objs.reduce((s, o) => s + o.size, 0);
  const before = total;

  if (total <= CAP) {
    return { action: "none", total, before, deleted: 0, freed: 0, objects: objs.length };
  }

  // 最早上传的排前面
  objs.sort((a, b) => new Date(a.uploaded).getTime() - new Date(b.uploaded).getTime());

  let deleted = 0;
  let freed = 0;
  const deletedKeys = [];
  for (const o of objs) {
    if (total <= TARGET) break;
    if (dryRun) { total -= o.size; freed += o.size; deleted++; deletedKeys.push(o.key); continue; }
    try {
      await bucket.delete(o.key);
      total -= o.size;
      freed += o.size;
      deleted++;
      deletedKeys.push(o.key);
    } catch (e) {
      log(`delete failed ${o.key}: ${e.message}`);
    }
  }

  // key 格式 media/{y}/{m}/{d}/{tweetId}/{kind}_{idx}.{ext}，第 5 段是推文 id。
  // 图片删了，贴文正文也要跟着删，否则 D1 里留一堆指向 404 图片的记录。
  const deletedTweetIds = [...new Set(deletedKeys.map((k) => String(k).split("/")[4]).filter(Boolean))];

  log(
    `storage cap: ${(before / 1024 ** 3).toFixed(2)}GB → ${(total / 1024 ** 3).toFixed(2)}GB，` +
      `删除 ${deleted} 个对象 / ${deletedTweetIds.length} 条贴文，释放 ${(freed / 1024 ** 2).toFixed(0)}MB`
  );
  return { action: "pruned", total, before, deleted, freed, objects: objs.length, deletedTweetIds };
}
