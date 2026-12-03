// 纯函数自检：分片、分级闸门、媒体挑选、归一化。不联网，跑得很快。
// 用法：node scripts/test-poll.mjs
import assert from "node:assert/strict";
import { shardOf, inThisMinute, TIER_INTERVAL_MIN } from "../worker/src/poll.js";
import { bestVideoVariant, atSize, pickMedia, normalizeStatus } from "../worker/src/normalize.js";

let pass = 0;
const t = (name, fn) => {
  fn();
  pass++;
  console.log("  ok  " + name);
};

t("shardOf 稳定且落在 0..3", () => {
  for (const h of ["OpenAI", "AnthropicAI", "Alibaba_Qwen", "deepseek_ai", "x"]) {
    const s = shardOf(h, 4);
    assert.equal(s, shardOf(h, 4), "同一 handle 必须稳定");
    assert.ok(s >= 0 && s < 4);
  }
});

t("shardOf 分布不塌缩", () => {
  const buckets = new Set();
  for (let i = 0; i < 200; i++) buckets.add(shardOf("acct" + i, 4));
  assert.equal(buckets.size, 4);
});

t("S/A 级每分钟都轮询", () => {
  assert.equal(TIER_INTERVAL_MIN.S, 1);
  assert.equal(TIER_INTERVAL_MIN.A, 3);
  for (const m of [0, 1, 2, 999]) assert.equal(inThisMinute("OpenAI", "S", m), true);
});

t("B 级 6 分钟内命中 1 次，C 级 15 分钟内 3 次", () => {
  let b = 0;
  let c = 0;
  for (let m = 0; m < 300; m++) {
    if (inThisMinute("SomeAcct", "B", m)) b++;
    if (inThisMinute("SomeAcct", "C", m)) c++;
  }
  assert.equal(b, 50, "6 分钟一次 → 300 分钟内 50 次");
  assert.equal(c, 20, "15 分钟一次 → 300 分钟内 20 次");
});

t("视频变体：优先 ≤1080p 的最高码率，避免 4K 吃存储", () => {
  const v = {
    formats: [
      { container: "m3u8", url: "a.m3u8" },
      { container: "mp4", bitrate: 832000, url: "480.mp4" },
      { container: "mp4", bitrate: 2176000, url: "720.mp4" },
      { container: "mp4", bitrate: 10368000, url: "4k.mp4" },
    ],
  };
  assert.equal(bestVideoVariant(v).url, "720.mp4");
});

t("视频变体：没有 formats 时退回顶层 url", () => {
  assert.equal(bestVideoVariant({ url: "x.mp4" }).url, "x.mp4");
  assert.equal(bestVideoVariant({}), null);
});

t("atSize 换尺寸参数", () => {
  assert.equal(atSize("https://pbs.twimg.com/media/a.jpg?name=orig", "large"), "https://pbs.twimg.com/media/a.jpg?name=large");
  assert.equal(atSize("https://pbs.twimg.com/media/a.jpg", "large"), "https://pbs.twimg.com/media/a.jpg?name=large");
});

t("pickMedia：wantVideo=false 时不下视频但保留封面", () => {
  const status = {
    media: {
      photos: [{ url: "https://pbs.twimg.com/media/p.jpg?name=orig", width: 1, height: 1 }],
      videos: [{ thumbnail_url: "https://pbs.twimg.com/media/t.jpg", formats: [{ container: "mp4", bitrate: 1000, url: "v.mp4" }] }],
    },
  };
  const off = pickMedia(status, { quality: "large", wantVideo: false });
  assert.deepEqual(off.map((m) => m.kind).sort(), ["image", "thumb"]);
  const on = pickMedia(status, { quality: "orig", wantVideo: true });
  assert.ok(on.some((m) => m.kind === "video" && m.src_url === "v.mp4"));
  assert.ok(on.some((m) => m.kind === "image" && m.src_url.includes("name=orig")));
});

t("pickMedia：media 为 {} 时返回空数组（接口实测就是这个形状）", () => {
  assert.deepEqual(pickMedia({ media: {} }), []);
  assert.deepEqual(pickMedia({}), []);
});

t("normalizeStatus 用 created_timestamp 而不是 created_at 字符串", () => {
  const { row } = normalizeStatus(
    {
      id: "123",
      text: "hello",
      created_at: "Wed Dec 02 18:25:51 +0000 2026",
      created_timestamp: 1796235951,
      lang: "en",
      likes: 5,
      replies: 1,
      author: { screen_name: "OpenAI", name: "OpenAI" },
      media: {},
    },
    { source: "fxtwitter", handle: "OpenAI", nowSec: 1796236000, quality: "large", wantVideo: false }
  );
  assert.equal(row.created_at, 1796235951);
  assert.equal(row.handle, "openai");
  assert.equal(row.has_media, 0);
  assert.equal(row.is_retweet, 0);
  assert.equal(row.is_quote, 0);
  assert.equal(JSON.parse(row.metrics_json).likes, 5);
});

t("normalizeStatus 识别转发/引用/回复", () => {
  const { row } = normalizeStatus(
    {
      id: "9",
      text: "rt",
      created_timestamp: 100,
      author: { screen_name: "Bob" },
      media: {},
      reposted_by: { screen_name: "Alice" },
      quote: { id: "8", text: "quoted", author: { screen_name: "Carol" } },
      replying_to: { screen_name: "Dave" },
    },
    { source: "fxtwitter", handle: "Alice", nowSec: 200, quality: "large", wantVideo: false }
  );
  assert.equal(row.is_retweet, 1);
  assert.equal(row.is_quote, 1);
  assert.equal(row.is_reply, 1);
  assert.equal(row.quoted_id, "8");
  assert.equal(JSON.parse(row.quoted_json).author, "Carol");
});

console.log(`\n${pass} 项全过`);
