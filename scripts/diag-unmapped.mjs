import fs from "node:fs";
const j = JSON.parse(fs.readFileSync("report/out/bili-2026-12-05.json", "utf8"));
const noTweet = j.items.filter((x) => !x.tweet);
const comp = {};
for (const x of noTweet) {
  const k = x.company || "(空)";
  comp[k] = (comp[k] || 0) + 1;
}
console.log(`无贴文 ${noTweet.length} 条，按公司：`);
Object.entries(comp)
  .sort((a, b) => b[1] - a[1])
  .forEach(([k, v]) => console.log(`  ${v}  ${k}`));
