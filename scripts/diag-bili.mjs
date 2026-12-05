// 分析 B 站清单里的重复与图片复用
import fs from "node:fs";

const j = JSON.parse(fs.readFileSync("report/out/bili-2026-12-05.json", "utf8"));
const items = j.items;
console.log(`总数 ${items.length}`);

// 1) 图片复用
const imgCount = new Map();
for (const x of items) for (const u of x.tweet?.images || []) imgCount.set(u, (imgCount.get(u) || 0) + 1);
const reused = [...imgCount.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
console.log(`\n被复用的图片：${reused.length} 张`);
for (const [u, n] of reused.slice(0, 10)) {
  console.log(`  用了 ${n} 次: ...${u.slice(-45)}`);
  for (const x of items.filter((y) => (y.tweet?.images || []).includes(u))) {
    console.log(`      - ${x.text.slice(0, 50)}`);
  }
}

// 2) 同一条推文被多个条目引用
const idCount = new Map();
for (const x of items) if (x.tweet?.id) idCount.set(x.tweet.id, (idCount.get(x.tweet.id) || 0) + 1);
const dupTweet = [...idCount.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
console.log(`\n同一条推文被多个条目引用：${dupTweet.length} 个`);
for (const [id, n] of dupTweet.slice(0, 6)) {
  console.log(`  推文 ${id} 被 ${n} 条引用：`);
  for (const x of items.filter((y) => y.tweet?.id === id)) console.log(`      - ${x.text.slice(0, 55)}`);
}

// 3) 语义近似：中文二元组 + 数字
function grams(s) {
  const t = String(s).replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
  const g = new Set();
  for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2));
  return g;
}
const G = items.map((x) => grams(x.text));
console.log("\n相近条目（2-gram 相似度 > 0.35）：");
let shown = 0;
for (let i = 0; i < G.length; i++) {
  for (let k = i + 1; k < G.length; k++) {
    let inter = 0;
    for (const x of G[i]) if (G[k].has(x)) inter++;
    const uni = G[i].size + G[k].size - inter;
    const sim = uni ? inter / uni : 0;
    if (sim > 0.35) {
      console.log(`  ${(sim * 100).toFixed(0)}% | ${items[i].text.slice(0, 40)}`);
      console.log(`      | ${items[k].text.slice(0, 40)}`);
      if (++shown >= 15) break;
    }
  }
  if (shown >= 15) break;
}
