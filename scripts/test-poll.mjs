// 纯函数自检：分片、分级闸门、媒体挑选、归一化。不联网，跑得很快。
// 用法：node scripts/test-poll.mjs
import assert from "node:assert/strict";
import { shardOf, inThisMinute, TIER_INTERVAL_MIN, OFFICIAL_INTERVAL_MIN } from "../worker/src/poll.js";
import { bestVideoVariant, atSize, pickMedia, normalizeStatus } from "../worker/src/normalize.js";
import { shouldAlert, ALERT_HANDLES, imageUrls } from "../worker/src/alerts.js";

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

t("分级间隔按配置命中（长尾降频 + 官方专用高频道）", () => {
  assert.equal(TIER_INTERVAL_MIN.S, 3);
  assert.equal(TIER_INTERVAL_MIN.A, 7);
  assert.equal(TIER_INTERVAL_MIN.B, 20);
  assert.equal(TIER_INTERVAL_MIN.C, 45);
  assert.equal(OFFICIAL_INTERVAL_MIN, 3);
  for (const [tier, interval] of Object.entries(TIER_INTERVAL_MIN)) {
    let hits = 0;
    for (let m = 0; m < interval * 10; m++) if (inThisMinute("SomeAcct", tier, m)) hits++;
    assert.equal(hits, 10, `${tier} 每 ${interval} 分钟一次`);
  }
  let oh = 0;
  for (let m = 0; m < OFFICIAL_INTERVAL_MIN * 10; m++) if (inThisMinute("OpenAI", "S", m, OFFICIAL_INTERVAL_MIN)) oh++;
  assert.equal(oh, 10, "官方号每 3 分钟一次");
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

t("shouldAlert：官方号发模型 → 推送", () => {
  assert.equal(
    shouldAlert({
      handle: "minimax_ai",
      text: "Introducing MiniMax M4: 2.74T parameters, 1M context",
      is_retweet: 0,
    }),
    true
  );
  assert.equal(
    shouldAlert({ handle: "alibaba_qwen", text: "Qwen4 开源发布，支持原生多模态", is_retweet: 0 }),
    true
  );
});

t("shouldAlert：非官方号 / 转发 / 会议通知 → 不推送", () => {
  // 不在 ALERT_HANDLES
  assert.equal(shouldAlert({ handle: "some_random_user", text: "Introducing our new model", is_retweet: 0 }), false);
  // 转发
  assert.equal(shouldAlert({ handle: "openai", text: "Introducing GPT-6 model", is_retweet: 1 }), false);
  // 会议通知
  assert.equal(shouldAlert({ handle: "qwendevs", text: "We will attend DevCon and announce our model", is_retweet: 0 }), false);
  // 闲聊（没有产品名词）
  assert.equal(shouldAlert({ handle: "openai", text: "Great launch party last night", is_retweet: 0 }), false);
});

t("ALERT_HANDLES 覆盖中国主要模型公司", () => {
  for (const h of ["deepseek_ai", "alibaba_qwen", "kimi_moonshot", "zai_org", "minimax_ai", "stepfun_ai", "baidu_inc", "openbmb", "tencenthunyuan"]) {
    assert.ok(ALERT_HANDLES.has(h), `缺少 ${h}`);
  }
});

t("imageUrls 从 media_json 提取图片", () => {
  const mj = JSON.stringify([
    { kind: "image", src_url: "https://a.jpg" },
    { kind: "thumb", src_url: "https://b.jpg" },
    { kind: "image", src_url: "https://c.jpg" },
  ]);
  assert.deepEqual(imageUrls(mj), ["https://a.jpg", "https://c.jpg"]);
  assert.deepEqual(imageUrls("bad json"), []);
});

console.log(`\n${pass} 项全过`);
