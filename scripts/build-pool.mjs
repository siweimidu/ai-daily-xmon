// 把密钥文件整理成可直接用的 provider 池，并补测 Google 的正确端点。
import fs from "node:fs";

const SRC = "C:/Users/35238/Downloads/08_密钥与账号/freellmapi-keys-稳定免费的几家.json";
const j = JSON.parse(fs.readFileSync(SRC, "utf8"));

function normBase(g, base) {
  let b = String(base || "").replace(/\/$/, "");
  if (!b) return "";
  // Google 的 OpenAI 兼容端点是 /v1beta/openai，原文件里有写成裸域或 /v1 的
  if (/generativelanguage\.googleapis\.com/.test(b) && !/\/openai$/.test(b)) {
    b = "https://generativelanguage.googleapis.com/v1beta/openai";
  }
  return b;
}

const pool = [];
for (const [g, list] of Object.entries(j.groups ?? {})) {
  if (g === "cloudflare") continue;
  for (const it of list) {
    const base = normBase(g, it.baseUrl);
    if (!base) continue;
    let model;
    if (g === "agnes") model = "agnes-3.0-flash";
    else if (g === "groq") model = "openai/gpt-oss-120b";
    else if (g === "google") model = "gemini-3.1-flash-lite";
    else if (g === "modelscope") model = "Qwen/Qwen2.5-72B-Instruct";
    else continue;
    pool.push({ group: g, name: it.label, base, key: it.key, model });
  }
}

console.log(`构造 ${pool.length} 个 provider，逐个复测…\n`);

const ok = [];
const bad = [];
for (const p of pool) {
  process.stdout.write(".");
  try {
    const res = await fetch(`${p.base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${p.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: p.model, messages: [{ role: "user", content: "hi" }], max_tokens: 5 }),
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) ok.push(p);
    else {
      const t = await res.text();
      bad.push({ ...p, status: res.status, msg: t.slice(0, 80).replace(/\s+/g, " ") });
    }
  } catch (e) {
    bad.push({ ...p, status: 0, msg: e.message });
  }
}
console.log("\n");

console.log(`可用 ${ok.length} / ${pool.length}`);
for (const b of bad) console.log(`  ✗ ${String(b.name).padEnd(14)} [${b.group}] ${b.status} ${b.msg}`);

// 按组统计
const byGroup = {};
for (const p of ok) byGroup[p.group] = (byGroup[p.group] ?? 0) + 1;
console.log("\n可用分组：", JSON.stringify(byGroup));

fs.writeFileSync(".llm-pool.json", JSON.stringify(ok.map(({ group, name, base, key, model }) => ({ group, name, base, key, model })), null, 2));
console.log(`\n已写入 .llm-pool.json（${ok.length} 个）`);
