// 批量测试密钥可用性。按分组并发，输出可用/不可用。
import fs from "node:fs";

const p = process.argv[2] || "C:/Users/35238/Downloads/08_密钥与账号/freellmapi-keys-稳定免费的几家.json";
const j = JSON.parse(fs.readFileSync(p, "utf8"));

const groups = j.groups ?? {};
const results = [];

async function testOne(g, item) {
  const base = (item.baseUrl || "").replace(/\/$/, "");
  if (!base) return { group: g, label: item.label, ok: false, reason: "无 baseUrl" };

  // 按分组选模型
  let model;
  if (g === "agnes") model = "agnes-3.0-flash";
  else if (g === "groq") model = "openai/gpt-oss-120b";
  else if (g === "google") model = "gemini-3.1-flash-lite";
  else if (g === "modelscope") model = "Qwen/Qwen3-32B";
  else if (g === "cloudflare") {
    return { group: g, label: item.label, ok: null, reason: "Cloudflare AI Gateway，非 OpenAI 兼容，跳过" };
  } else model = "gpt-4o-mini";

  const t0 = Date.now();
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${item.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 5 }),
      signal: AbortSignal.timeout(25000),
    });
    const txt = await res.text();
    if (res.ok) return { group: g, label: item.label, ok: true, ms: Date.now() - t0, model };
    // 401/403 = key 无效；404 = 模型名不对（key 可能有效）；429 = 限流
    let tag = `HTTP ${res.status}`;
    if (res.status === 401) tag = "KEY无效(401)";
    else if (res.status === 403) tag = "禁止(403)";
    else if (res.status === 404) tag = "模型不存在(404)";
    else if (res.status === 429) tag = "限流(429)";
    return { group: g, label: item.label, ok: false, reason: `${tag} ${txt.slice(0, 60).replace(/\s+/g, " ")}` };
  } catch (e) {
    return { group: g, label: item.label, ok: false, reason: e.message };
  }
}

for (const [g, list] of Object.entries(groups)) {
  if (g === "cloudflare") continue;
  console.log(`\n=== ${g} (${list.length}) ===`);
  for (let i = 0; i < list.length; i += 4) {
    const part = list.slice(i, i + 4);
    const rs = await Promise.all(part.map((it) => testOne(g, it)));
    for (const r of rs) {
      results.push(r);
      const mark = r.ok === true ? "✓" : r.ok === null ? "-" : "✗";
      console.log(`  ${mark} ${String(r.label).padEnd(16)} ${r.ok ? `${r.ms}ms` : r.reason}`);
    }
  }
}

const okList = results.filter((r) => r.ok === true);
console.log(`\n可用 ${okList.length} / ${results.length}`);
fs.writeFileSync(".llm-key-test.json", JSON.stringify(results, null, 2));
