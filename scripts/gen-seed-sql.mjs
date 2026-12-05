// accounts.json → seed-accounts.sql（供 wrangler d1 execute 灌入）
// 分片用「按负载贪心装箱」而不是简单哈希：每个账号每分钟的请求权重 = 1/该档间隔，
// 依次放进当前累计负载最小的分片，保证 4 个分片每分钟的请求数基本相等（不会某个分片被挤爆）。
import fs from "node:fs";

const SHARDS = Number(process.env.SHARDS || 5);
const TIERS = (process.env.TIERS || 'S,A,B,C').split(',').map((t) => t.trim());
const OUT = process.env.OUT || 'worker/seed-accounts.sql';
const cfg = JSON.parse(fs.readFileSync("config/accounts.json", "utf8"));

const INTERVAL = { S: 1, A: 3, B: 6, C: 15 };
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

const seen = new Set();
const list = [];
let skipped = 0;

for (const [tier, handles] of Object.entries(cfg)) {
  if (tier.startsWith("_")) continue;
  if (!TIERS.includes(tier)) continue;
  for (const raw of handles) {
    const handle = String(raw).trim();
    if (!HANDLE_RE.test(handle)) {
      console.warn(`跳过非法 handle: ${JSON.stringify(handle)}`);
      skipped++;
      continue;
    }
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ handle, tier, weight: 1 / (INTERVAL[tier] ?? 15) });
  }
}

// 重的先放（首次适应递减），每次选当前负载最小的分片
list.sort((a, b) => b.weight - a.weight);
const loads = new Array(SHARDS).fill(0);
const shards = new Map();
for (const a of list) {
  let best = 0;
  for (let i = 1; i < SHARDS; i++) if (loads[i] < loads[best]) best = i;
  loads[best] += a.weight;
  shards.set(a.handle, best);
}

const esc = (s) => s.replace(/'/g, "''");
const lines = list.map(
  (a) =>
    `INSERT INTO accounts (handle, display, tier, shard, updated_at) VALUES ('${esc(a.handle)}','${esc(a.handle)}','${a.tier}',${shards.get(a.handle)},unixepoch()) ` +
    `ON CONFLICT(handle) DO UPDATE SET tier=excluded.tier, shard=excluded.shard, enabled=1, updated_at=excluded.updated_at;`
);
const lowerList = list.map((a) => esc(a.handle.toLowerCase()));

const sql = `-- 由 scripts/gen-seed-sql.mjs 生成，勿手改
-- 共 ${lines.length} 个账号，分片数 ${SHARDS}

${lines.join("\n")}

-- 注意：这里只做 UPSERT（按主键更新，成本极低）。
-- 早期版本这里还有两条全表扫描语句（UPDATE ... NOT IN / DELETE ... NOT IN），
-- 实测每次执行要读 87 万行，Deploy 工作流一天跑十几次直接把 D1 免费额度（500万行/天）打爆。
-- 换名单后的清理已挪到 worker/cleanup-accounts.sql，只在需要时手动执行一次。
`;
fs.writeFileSync(OUT, sql);

// 一次性清理脚本（不参与自动部署，只在主库生成时写）\nif (process.env.NO_CLEANUP !== "1") {
fs.writeFileSync(
  "worker/cleanup-accounts.sql",
  `-- 手动执行：换名单后清理已移除账号的推文
-- npx wrangler d1 execute ai_xmon --remote --file=cleanup-accounts.sql
-- 注意：全表扫描，执行一次约读 80 万行。不要放进 CI。

UPDATE accounts SET enabled = 0 WHERE LOWER(handle) NOT IN (${lowerList.map((h) => `'${h}'`).join(",")});

DELETE FROM tweets WHERE LOWER(handle) NOT IN (SELECT LOWER(handle) FROM accounts WHERE enabled = 1);

DELETE FROM media_pending WHERE tweet_id NOT IN (SELECT id FROM tweets);
`
);

const byShard = {};
const tierByShard = {};
for (const a of list) {
  const s = shards.get(a.handle);
  byShard[s] = (byShard[s] ?? 0) + 1;
  tierByShard[s] ??= { S: 0, A: 0, B: 0, C: 0 };
  tierByShard[s][a.tier]++;
}
console.log(`写入 ${OUT}：${lines.length} 个账号（跳过非法 ${skipped}）`);
console.log("分片账号数：" + Object.entries(byShard).map(([k, v]) => `shard${k}=${v}`).join(" "));
console.log("分片每分钟负载：" + loads.map((l, i) => `shard${i}=${l.toFixed(1)}`).join(" "));
console.log("分片档位分布：" + Object.entries(tierByShard).map(([k, v]) => `shard${k}[S${v.S}/A${v.A}/B${v.B}/C${v.C}]`).join(" "));
