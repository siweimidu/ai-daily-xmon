// 把中国大模型公司的官方账号全部提到 S 档（1 分钟轮询），保证发布后 10 分钟内抓到。
import fs from "node:fs";

const PROMOTE = [
  "ZhipuAI",
  "ByteDanceSeed_",
  "BAAIBeijing",
  "XiaomiMiMoDevs",
  "vidu_ai",
  "LongCat_AI",
];

const accounts = JSON.parse(fs.readFileSync("config/accounts.json", "utf8"));
const src = JSON.parse(fs.readFileSync("config/accounts.source.json", "utf8"));

for (const h of PROMOTE) {
  const key = h.toLowerCase();
  for (const t of ["A", "B", "C"]) {
    const i = accounts[t].findIndex((x) => x.toLowerCase() === key);
    if (i >= 0) {
      accounts[t].splice(i, 1);
      if (!accounts.S.some((x) => x.toLowerCase() === key)) accounts.S.push(h);
      const a = src.accounts.find((x) => x.handle.toLowerCase() === key);
      if (a) a.tier = "S";
      console.log(`  ${h}: ${t} → S`);
    }
  }
}
accounts.S = [...new Set(accounts.S)];

fs.writeFileSync("config/accounts.json", JSON.stringify(accounts, null, 2));
src.tier_counts = { S: accounts.S.length, A: accounts.A.length, B: accounts.B.length, C: accounts.C.length };
fs.writeFileSync("config/accounts.source.json", JSON.stringify(src, null, 2));

const load = accounts.S.length + accounts.A.length / 3 + accounts.B.length / 6 + accounts.C.length / 15;
console.log(`\nS=${accounts.S.length} A=${accounts.A.length} B=${accounts.B.length} C=${accounts.C.length}`);
console.log(`负载 ${load.toFixed(1)}/分钟 / 容量 120，余量 ${(120 / load).toFixed(2)}x`);
