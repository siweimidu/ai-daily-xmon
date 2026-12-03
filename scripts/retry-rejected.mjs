// 对 import-accounts 被拒的账号做单独慢速重试，通过后合并回 accounts.json
import fs from "node:fs";

const UA = "ai-xmon/1.0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const src = JSON.parse(fs.readFileSync("config/accounts.source.json", "utf8"));
const accounts = JSON.parse(fs.readFileSync("config/accounts.json", "utf8"));

const retry = src.rejected.map((r) => r.handle);
console.log(`重试 ${retry.length} 个（串行，间隔 1.2s）…\n`);

const recovered = [];
for (const h of retry) {
  let got = null;
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(h)}`, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20000),
      });
      if (res.status === 200) {
        const j = await res.json();
        const u = j.user;
        if (u?.screen_name && !u.protected) {
          got = { screen_name: u.screen_name, name: u.name ?? "", followers: Number(u.followers ?? 0) };
          break;
        }
      }
      if (res.status === 404) { console.log(`  ${h}: 404（第 ${i + 1} 次）`); }
    } catch (e) {
      console.log(`  ${h}: ${e.message}`);
    }
    await sleep(1200 + i * 1500);
  }
  if (got) {
    const orig = src.accounts.find((a) => a.handle.toLowerCase() === h.toLowerCase());
    recovered.push({
      handle: got.screen_name,
      tier: orig?.tier ?? "C",
      section: orig?.section ?? "",
      company: orig?.company ?? "",
      name: got.name,
      followers: got.followers,
    });
    console.log(`  ✓ ${h} → ${got.screen_name} (${got.followers})`);
  }
  await sleep(600);
}

if (recovered.length) {
  for (const r of recovered) accounts[r.tier].push(r.handle);
  for (const t of ["S", "A", "B", "C"]) accounts[t] = [...new Set(accounts[t])];
  fs.writeFileSync("config/accounts.json", JSON.stringify(accounts, null, 2));

  src.accounts.push(...recovered);
  src.tier_counts = { S: accounts.S.length, A: accounts.A.length, B: accounts.B.length, C: accounts.C.length };
  src.verified = src.accounts.length;
  fs.writeFileSync("config/accounts.source.json", JSON.stringify(src, null, 2));
}

const total = accounts.S.length + accounts.A.length + accounts.B.length + accounts.C.length;
const load = accounts.S.length + accounts.A.length / 3 + accounts.B.length / 6 + accounts.C.length / 15;
console.log(`\n恢复 ${recovered.length} 个`);
console.log(`最终 S=${accounts.S.length} A=${accounts.A.length} B=${accounts.B.length} C=${accounts.C.length} 合计 ${total}`);
console.log(`负载 ${load.toFixed(1)}/分钟，余量 ${(192 / load).toFixed(2)}x`);
