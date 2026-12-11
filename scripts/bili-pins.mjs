// B站置顶评论 → 今日 AI 资讯清单 → 与 X 库匹配 → 生成 report/out/bili-YYYY-MM-DD.json
//
// 输入：技能目录下的 out/latest.md（按公司分组的编号清单）
// 输出：结构化条目，每条尽量配上 X 原文链接 / 中文译文 / 配图
//
// 为什么要匹配：置顶评论里只有一句话，没有出处和配图。用户要求"再搜索推特官方账号以及你的信息源"，
// 所以拿这句话去 X 库里找同一条新闻，补上原文。

import fs from "node:fs";
import { fetchTweetsForCompanies, COMPANY_HANDLES, AGGREGATORS } from "./x-search.mjs";
import path from "node:path";

const SKILL_OUT = process.env.SKILL_OUT || path.resolve("skills/bili-pins/out");
const DATE = process.env.REPORT_DATE || new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

function parseLatestMd(md) {
  const items = [];
  let company = "";
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) continue;
    // "1. NVIDIA：" / "2. OpenAI：" —— 公司标题行
    const m = line.match(/^\s*\d+\.\s*(.+?)[：:]\s*$/);
    if (m) { company = m[1].trim(); continue; }
    // "1. 单条资讯" —— 没有公司分组的独立条目
    const m2 = line.match(/^\s*\d+\.\s*(.+)$/);
    if (m2) { items.push({ company: "", text: m2[1].trim() }); continue; }
    // 缩进的子条目
    if (/^\s{2,}/.test(raw)) {
      items.push({ company, text: line.trim() });
    }
  }
  return items;
}

const STOP = new Set(["the","and","for","with","from","that","this","are","was","has","have","new","ai","a","an","of","to","in","on","by","is","it","as","at","be","or","launch","release","introducing","announced","update"]);
// 公司通用名不算"区分度"：一条讲 NVIDIA 历史的推文和"英伟达开放某模型权重"都含 nvidia，
// 只靠这个词匹配会配出一堆无关内容。真正有区分度的是型号名/具体数字/专有名词。
const GENERIC = new Set(["nvidia","openai","google","meta","anthropic","microsoft","amazon","apple","tesla","xai","mistral","tencent","alibaba","baidu","bytedance","deepmind","huggingface","github","claude","gemini","chatgpt","gpt","ai","llm"]);
function tokens(text) {
  const t = String(text || "");
  const out = new Set();
  for (const w of t.match(/[A-Za-z][A-Za-z0-9.+-]{2,}/g) || []) {
    const lw = w.toLowerCase().replace(/[.+-]+$/, "");
    if (!STOP.has(lw) && !GENERIC.has(lw)) out.add(lw);
  }
  for (const n of t.match(/\d+(?:\.\d+)?/g) || []) out.add(n);
  return out;
}

function score(itemTok, tweetTok) {
  if (!itemTok.size || !tweetTok.size) return 0;
  let hit = 0;
  for (const t of itemTok) if (tweetTok.has(t)) hit++;
  return hit / itemTok.size;
}

// ── 用 LLM 做「筛选 / 去重 / 排序」──────────────────────────────
// 技能自己的去重不够干净（实测 173 条里仍有同一事件多条、以及"鲸鱼娘跳舞"这类噪音）。
// 用户要的是像人工挑选过的那种 40~60 条纯净清单。
const CURATE_SYS = `你是 AI 行业情报编辑。用户给你一批从B站AI日报UP主置顶评论抓来的资讯条目（可能重复、可能有噪音）。
请严格筛选、去重、排序，输出纯净清单。

筛选规则：
1. **只要提到具体的模型名/产品名/公司名/项目名，就一律保留**（哪怕是小更新、小工具、单人项目）。
   例如 Meguru、PHOTON 35B、Juice-1、OpenCode Zen、Black Falcon、Perception Encoder、抖音官方CLI 这类都必须保留。
2. 只丢弃这几类：
   - 个人日常 / 与技术无关（如"鲸鱼娘跳舞"）
   - 没有具体主体的泛泛评论、纯情绪吐槽
   - 完全重复的同一句话
3. 同一事件的多条只保留信息最完整的一条（例如"OpenAI 营收未达预期"出现 3 次只留 1 条）；
   但同一公司的不同产品/不同动作要分别保留。
4. 不要因为"看起来不重要"就删掉有名字的条目。宁可多保留，也不要漏。

排序规则：
- 头部公司（NVIDIA/OpenAI/Anthropic/Google/微软/Meta/亚马逊/苹果/腾讯/阿里/字节/百度/DeepSeek/智谱/MiniMax/月之暗面/阶跃/xAI/Mistral/Ai2）的重大模型发布排最前
- 其次是有名字的新模型/新产品
- 最后是行业动态、融资、人事

输出要求：只输出 JSON 数组，不要解释。每项 {"company":"公司名","text":"一句话资讯"}。
目标 55~75 条。判断标准是"有没有具体的名字"，不是"重不重要"。`;

async function curate(items) {
  const poolRaw = process.env.LLM_POOL_JSON;
  if (!poolRaw) { console.log("没有 LLM_POOL_JSON，跳过筛选"); return null; }
  let pool;
  try { pool = JSON.parse(poolRaw); } catch { console.log("LLM_POOL_JSON 解析失败"); return null; }

  // 把条目编号后交给模型
  const numbered = items.map((it, i) => `${i + 1}. [${it.company || "其他"}] ${it.text}`).join("\n");
  const userMsg = `共 ${items.length} 条：\n\n${numbered}`;

  for (const p of pool.slice(0, 6)) {
    try {
      const res = await fetch(`${String(p.base).replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${p.key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: p.model,
          messages: [
            { role: "system", content: CURATE_SYS },
            { role: "user", content: userMsg },
          ],
          temperature: 0,
          max_tokens: 6000,
        }),
      });
      if (!res.ok) { console.warn(`  ${p.name} HTTP ${res.status}`); continue; }
      const j = await res.json();
      const txt = j.choices?.[0]?.message?.content || "";
      const s = txt.indexOf("["), e = txt.lastIndexOf("]");
      if (s < 0 || e < 0) { console.warn("  模型没返回数组"); continue; }
      const arr = JSON.parse(txt.slice(s, e + 1));
      const cleaned = arr
        .filter((x) => x && x.text && String(x.text).length >= 8)
        .map((x) => ({ company: String(x.company || "").trim(), text: String(x.text).trim() }));
      if (cleaned.length >= 10) {
        console.log(`筛选：${items.length} 条 → ${cleaned.length} 条（${p.name}）`);
        return cleaned;
      }
      console.warn(`  只返回 ${cleaned.length} 条，换下一个 provider`);
    } catch (err) {
      console.warn(`  ${p.name} 失败: ${err.message}`);
    }
  }
  return null;
}

async function main() {
  const mdPath = path.join(SKILL_OUT, "latest.md");
  if (!fs.existsSync(mdPath)) {
    console.error(`找不到 ${mdPath}，先跑技能：node scripts/daily.mjs`);
    process.exit(1);
  }
  const rawItems = parseLatestMd(fs.readFileSync(mdPath, "utf8"));
  console.log(`解析出 ${rawItems.length} 条原始条目`);

  // 先筛选去重，再匹配 X 原文
  const cleanPrefix = (s) => String(s).replace(/^#\d+[\.\s、]*/,"").trim();
  for (const r of rawItems) r.text = cleanPrefix(r.text);

  const curated = (await curate(rawItems)) || rawItems;

  // ── 回捞：模型可能把一些"有具体名字但看起来小"的条目合并掉了 ──
  // 对没被覆盖、且带专有名词（Hy3D / Sonnet-Next / PHOTON / OpenCode Zen 这类）的原始条目补回来。
  const PROPER = /\b[A-Z][A-Za-z0-9]*(?:[-\s.]?[A-Z0-9][A-Za-z0-9]*){0,3}\b|[\u4e00-\u9fa5]{2,}(?:CLI|Bot|Pro|Max|Mini|V\d)/;
  const tok = (s) => new Set((String(s).toLowerCase().match(/[a-z][a-z0-9.+-]{2,}|\d+(?:\.\d+)?/g) || []));
  const covered = curated.map((c) => tok(c.text));
  const extras = [];
  for (const raw of rawItems) {
    const rt = tok(raw.text);
    if (!rt.size) continue;
    const isCovered = covered.some((ct) => {
      let n = 0;
      for (const t of rt) if (ct.has(t)) n++;
      return n >= 2 || (rt.size <= 2 && n >= 1);
    });
    if (isCovered) continue;
    const latin = (raw.text.match(/[A-Za-z][A-Za-z0-9.+-]{2,}/g) || []).filter((w) => !/^(the|and|for|with|from|that|this)$/i.test(w));
    if (latin.length >= 1 && PROPER.test(raw.text)) extras.push(raw);
  }
  if (extras.length) {
    console.log(`回捞 ${extras.length} 条被合并掉的有名条目`);
    curated.push(...extras);
  }
  const items = curated;

  // 读推文（两个库），用于匹配
  let tweets = [];
  const env = process.env;
  async function q(acc, db, token) {
    if (!acc || !db || !token) return [];
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acc}/d1/database/${db}/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        sql: `SELECT id, handle, author_handle, text, zh, url, created_at, media_json FROM tweets WHERE created_at > strftime('%s','now') - 172800 ORDER BY created_at DESC LIMIT 3000`,
      }),
    });
    const j = await res.json();
    if (!j.success) { console.warn("查询失败", JSON.stringify(j.errors).slice(0, 150)); return []; }
    return j.result?.[0]?.results ?? [];
  }
  const [a, b] = await Promise.all([
    q(env.CF_ACCOUNT_ID, env.CF_D1_DATABASE_ID, env.CF_API_TOKEN),
    q(env.CF_ACCOUNT_ID_B, env.CF_D1_DATABASE_ID_B, env.CF_API_TOKEN_B),
  ]);
  const seen = new Set();
  for (const t of [...a, ...b]) { if (!seen.has(t.id)) { seen.add(t.id); tweets.push(t); } }
  console.log(`候选推文（D1）${tweets.length} 条`);

  // ① 最高优先级：今天日报里的事件来源。
  //    用户要求"先从今天的日报里面看看有没有，有就不用再搜了"。
  //    日报里的来源已经带中文译文和配图，质量比原始推文更高。
  let reportPath = `report/out/${DATE}.json`;
  if (!fs.existsSync(reportPath)) {
    // 今天日报还没生成（凌晨/上午跑的情况）→ 用最近一期现有的
    const cands = fs.readdirSync("report/out").filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
    if (cands.length) { reportPath = `report/out/${cands[0]}`; console.log(`今天的日报还没生成，改用 ${cands[0]}`); }
  }
  const reportTweets = [];
  if (fs.existsSync(reportPath)) {
    try {
      const rp = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      for (const e of rp.events || []) {
        for (const s of e.sources || []) {
          if (!s.id || !s.url) continue;
          reportTweets.push({
            id: String(s.id),
            handle: s.handle,
            text: s.zh || s.summary || "",
            zh: s.zh || "",
            url: s.url,
            created_at: s.created_at || 0,
            media_json: JSON.stringify(s.media || []),
            _fromReport: true,
          });
        }
      }
      console.log(`今日日报来源 ${reportTweets.length} 条（优先复用）`);
    } catch (e) {
      console.warn("读日报失败:", e.message);
    }
  }
  // 日报来源放最前面，匹配时优先命中
  // 日报来源可能已经在 D1 里了 —— 要给已有的那条打上 _fromReport 标记，
  // 否则 matchPool 会是空的（踩过这个坑）。
  let flagged = 0;
  for (const t of reportTweets) {
    const ex = tweets.find((x) => x.id === t.id);
    if (ex) {
      ex._fromReport = true;
      if (!ex.zh && t.zh) ex.zh = t.zh;
      if ((!ex.media_json || ex.media_json === "[]") && t.media_json) ex.media_json = t.media_json;
      flagged++;
    } else {
      seen.add(t.id);
      tweets.unshift(t);
      flagged++;
    }
  }
  console.log(`标记为日报来源：${flagged} 条`);

  // 再从 X 实时拉一批：账号 A 的库锁着 / 我们自己没采到的，这里能补上
  const companies = [...new Set(items.map((x) => x.company).filter(Boolean))];
  try {
    // ① 公司相关账号 + 泛资讯号
    const live = await fetchTweetsForCompanies(companies, { perAccount: 30 });
    // ② 我们自己监控的全部 356 个账号（覆盖最广）
    const fs2 = await import("node:fs");
    const cfg = JSON.parse(fs2.readFileSync("config/accounts.json", "utf8"));
    const allHandles = [...cfg.S, ...cfg.A, ...cfg.B, ...cfg.C];
    console.log(`再拉全部监控账号 ${allHandles.length} 个…`);
    const { fetchManyAccounts } = await import("./x-search.mjs");
    const all = await fetchManyAccounts(allHandles, { perAccount: 20 });
    live.push(...all);
    let added = 0;
    for (const t of live) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      tweets.push(t);
      added++;
    }
    console.log(`候选推文合计 ${tweets.length} 条（新拉 ${added} 条）`);
  } catch (e) {
    console.warn("实时拉取失败，仅用 D1 候选:", e.message);
  }

  const tweetTok = tweets.map((t) => ({ t, tok: tokens(`${t.text} ${t.handle}`) }));

  // 型号名/产品名（跨语言都能对上）：Qwen4-35B-A3B、GLM-5.4、MiniCPM5-15B…
  function modelKeysOf(text) {
    const keys = new Set();
    const re = /\b[A-Za-z][A-Za-z0-9]{1,}[- ]?(?:\d+(?:\.\d+)?|[A-Z]\d+)(?:[- ][A-Za-z0-9.]+)*/g;
    for (const m of String(text).match(re) || []) {
      const k = m.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (k.length >= 4) keys.add(k);
    }
    // 驼峰/专名（CryoAnalysisBench、AlphaFold、Transcribe…）——中文条目里也常有英文专名
    for (const m of String(text).match(/[A-Za-z][A-Za-z0-9]*/g) || []) {
      if (m.length >= 6 && /[a-z][A-Z]/.test(m)) keys.add(m.toLowerCase().replace(/[^a-z0-9]/g, ""));
    }
    return keys;
  }
  // 强 key：带数字的型号 或 驼峰专名——命中即可直接配（不需要额外共同词），但仍限定在公司/聚合号范围防误配
  function strongKeysOf(text) {
    const s = new Set();
    for (const k of modelKeysOf(text)) if (/\d/.test(k) && k.length >= 5) s.add(k);
    for (const m of String(text).match(/[A-Za-z][A-Za-z0-9]*/g) || []) {
      if (m.length >= 6 && /[a-z][A-Z]/.test(m)) s.add(m.toLowerCase().replace(/[^a-z0-9]/g, ""));
    }
    return s;
  }

  // ── 匹配：按型号名精确搜索（用户要求"调用搜索接口找对应贴文"）──────────
  // 之前的模糊打分会把"讲 NVIDIA 历史的推文"配给"NVIDIA 开放某模型权重"，
  // 因为两边都含 nvidia。现在改成：只认型号名/产品名的精确子串，
  // 在推文正文里搜得到才算匹配，搜不到就不配（宁可不配，也不能配错）。
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  // 只用"日报里已经审核过的来源"参与匹配：日报的事件是 LLM 归并过的，准确率高。
  // 实时拉来的推文只做兜底展示，不参与匹配（实测误配太多，比如"Sonnet 5.6"配到网友闲聊）。
  const matchPool = tweets.filter((t) => t._fromReport);
  console.log(`参与匹配的日报来源：${matchPool.length} 条`);

  // 按公司限定搜索范围：条目说"腾讯"，就只在腾讯官方号 + 泛资讯号里搜，
  // 从根上避免"讲 NVIDIA 历史的推文"配给"英伟达开放模型权重"。
  function handlesForCompany(company) {
    const key = Object.keys(COMPANY_HANDLES).find((k) => String(company || "").includes(k));
    const hs = new Set((key ? COMPANY_HANDLES[key] : []).map((h) => h.toLowerCase()));
    for (const a of AGGREGATORS) hs.add(a.toLowerCase());
    return hs;
  }
  const allTweets = tweets; // D1 + 实时拉取的全部候选
  const normAll = allTweets.map((t) => ({ t, n: norm(`${t.text} ${t.author_handle || t.handle}`) }));

  const usedTweet = new Set();
  const assign = new Map();
  for (let i = 0; i < items.length; i++) {
    // 只在"这条资讯所属公司"的账号范围内搜，避免跨公司误配
    const allowed = handlesForCompany(items[i].company);
    const scoped = normAll.filter((x) => {
      const h = String(x.t.author_handle || x.t.handle).toLowerCase();
      return allowed.has(h) || x.t._fromReport;
    });
    const keys = [...modelKeysOf(items[i].text)].sort((a, b) => b.length - a.length);
    const strongKs = strongKeysOf(items[i].text);
    const itTok = tokens(items[i].text);
    for (const key of keys) {
      if (key.length < 5) continue; // 太短的型号名容易误命中
      const strong = strongKs.has(key) || (key.length >= 6 && /\d/.test(key));
      const cands = scoped.filter((x) => !usedTweet.has(x.t.id) && x.n.includes(key));
      for (const hit of cands) {
        // 强 key（带数字型号 / 驼峰专名）在公司范围内命中即可配；弱 key 仍要求≥1 个额外共同词
        if (!strong) {
          const tt = tokens(`${hit.t.text} ${hit.t.author_handle || hit.t.handle}`);
          const nonModel = new Set([...itTok].filter((t) => !modelKeysOf(t).size && !/^\d+$/.test(t)));
          let shared = 0;
          for (const t of nonModel) if (tt.has(t)) shared++;
          if (shared < 1) continue;
        }
        usedTweet.add(hit.t.id);
        assign.set(i, { k: -1, s: strong ? 1.5 : 1, ref: hit.t });
        break;
      }
      if (assign.has(i)) break;
    }
  }
  console.log(`型号名精确匹配：${assign.size}/${items.length} 条`);

  // 第二道特征词匹配：实测误配率高（8 条错 3 条），默认关闭，要开设 ENABLE_FUZZY_MATCH=1
  const FUZZY = process.env.ENABLE_FUZZY_MATCH === "1";
  if (!FUZZY) console.log(`特征词匹配已关闭（保持准确率），当前命中 ${assign.size} 条`);
  const tweetTok2 = matchPool.map((t) => ({ t, tok: tokens(`${t.text} ${t.author_handle || t.handle}`) }));
  for (let i = 0; process.env.ENABLE_FUZZY_MATCH === "1" && i < items.length; i++) {
    if (assign.has(i)) continue;
    const itTok = tokens(items[i].text);
    if (itTok.size < 3) continue;
    let best = null, bestShared = 0;
    for (const cand of tweetTok2) {
      if (usedTweet.has(cand.t.id)) continue;
      let shared = 0;
      for (const k of itTok) if (cand.tok.has(k)) shared++;
      // 同等条件下优先日报已有的（用户要求优先复用日报）
      const bonus = cand.t._fromReport ? 1 : 0;
      if (shared + bonus > bestShared) { bestShared = shared + bonus; best = cand.t; }
    }
    if (best && bestShared >= 3) {
      usedTweet.add(best.id);
      assign.set(i, { k: tweets.indexOf(best), s: bestShared / 3 });
    }
  }
  console.log(`加特征词匹配后：${assign.size}/${items.length} 条`);

  // 第三道：人工确认过的映射（config/bili-overrides.json），优先级最高
  try {
    const ovPath = "config/bili-overrides.json";
    if (fs.existsSync(ovPath)) {
      const ov = JSON.parse(fs.readFileSync(ovPath, "utf8")).overrides || [];
      let applied = 0;
      for (let i = 0; i < items.length; i++) {
        const hit = ov.find((o) => String(items[i].text).includes(o.match));
        if (!hit) continue;
        // 找对应推文；找不到就造一个最小对象（至少有链接和 handle）
        const t = tweets.find((x) => x.url === hit.url) || {
          id: hit.url.split("/status/")[1] || hit.url,
          handle: hit.handle,
          text: hit.note || "",
          url: hit.url,
          created_at: Math.floor(Date.now() / 1000),
          media_json: "[]",
          zh: null,
        };
        assign.set(i, { k: tweets.indexOf(t) >= 0 ? tweets.indexOf(t) : -1, s: 2, manual: t });
        applied++;
      }
      console.log(`人工映射命中 ${applied} 条`);
    }
  } catch (e) {
    console.warn("读取人工映射失败:", e.message);
  }

  // ── 保底：精确匹配不到的条目，若公司映射到具体账号，就配该账号最近一条真实贴文（优先含型号/带图），
  //    保证「每条 B站快讯都有贴文放上去」，而不是留"@X搜索"空占位（用户明确要求）───────────
  let fb = 0;
  for (let i = 0; i < items.length; i++) {
    if (assign.has(i)) continue;
    const allowed = handlesForCompany(items[i].company);
    const keys = modelKeysOf(items[i].text);
    const cands = allTweets.filter((x) => allowed.has(String(x.author_handle || x.handle).toLowerCase()) && !usedTweet.has(x.id));
    if (!cands.length) continue;
    const scoreT = (x) => {
      const n = norm(`${x.text} ${x.author_handle || x.handle}`);
      let s = 0;
      for (const k of keys) if (n.includes(k)) { s += 2; break; }
      let mg = [];
      try { mg = JSON.parse(x.media_json || "[]"); } catch {}
      if (mg.some((m) => m.kind === "image")) s += 1;
      return s;
    };
    cands.sort((a, b) => scoreT(b) - scoreT(a) || (b.created_at || 0) - (a.created_at || 0));
    const best = cands[0];
    usedTweet.add(best.id);
    assign.set(i, { k: -1, s: 0.5, ref: best });
    fb++;
  }
  if (fb) console.log(`保底配置（同公司最近贴文）${fb} 条，当前总命中 ${assign.size}/${items.length}`);

  // ── 文本去重：同一件事换个说法只留一条 ──────────────────────────
  function bigrams(s) {
    const t = String(s).replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
    const g = new Set();
    for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2));
    return g;
  }
  function jaccard(a, b) {
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    const uni = a.size + b.size - inter;
    return uni ? inter / uni : 0;
  }

  const scored = items.map((it, i) => {
    const p = assign.get(i);
    return { it, i, p, grams: bigrams(it.text) };
  });

  // 相似度 > 0.38 视为同一件事（同公司或文本高度重合），保留信息更长/匹配分更高的那条
  const drop = new Set();
  for (let a = 0; a < scored.length; a++) {
    if (drop.has(a)) continue;
    for (let b = a + 1; b < scored.length; b++) {
      if (drop.has(b)) continue;
      const A = scored[a], B = scored[b];
      if (jaccard(A.grams, B.grams) < 0.38) continue;
      const keepA = (A.p?.s ?? 0) * 2 + A.it.text.length / 100 >= (B.p?.s ?? 0) * 2 + B.it.text.length / 100;
      drop.add(keepA ? b : a);
      if (!keepA) break;
    }
  }

  let matched = 0;
  const out = [];
  for (let i = 0; i < scored.length; i++) {
    if (drop.has(i)) continue;
    const { it, p } = scored[i];
    let tweet = null;
    if (p) {
      const t = p.manual || p.ref || (p.k >= 0 ? tweetTok[p.k].t : null);
      if (!t) { out.push({ company: it.company, text: it.text, matched: false, match_score: 0, tweet: null, search_url: null }); continue; }
      let images = [];
      try {
        images = JSON.parse(t.media_json || "[]")
          .filter((m) => m.kind === "image")
          .map((m) => m.src_url)
          .slice(0, 3);
      } catch {}
      tweet = { id: t.id, handle: t.author_handle || t.handle, url: t.url, text: t.text, zh: t.zh || null, images, created_at: t.created_at };
      matched++;
    }
    // 没匹配到推文的：给一个 X 搜索直达链接（用型号名/关键词搜），至少能一键找到
    let searchUrl = null;
    if (!tweet) {
      const kw = [...modelKeysOf(it.text)].slice(0, 2);
      const q = kw.length ? kw.join(" OR ") : it.text.slice(0, 24);
      searchUrl = `https://x.com/search?q=${encodeURIComponent(q)}&f=live`;
    }
    out.push({
      company: it.company,
      text: it.text,
      matched: !!tweet,
      match_score: p ? Number(p.s.toFixed(2)) : 0,
      tweet,
      search_url: searchUrl,
    });
  }
  console.log(`文本去重：${scored.length} → ${out.length} 条（移除 ${drop.size} 条换个说法的重复）`);

  // ── 按型号合并：同一个模型被"参数/跑分/成本"多个侧面报道，只留最全的一条 ──
  // 用户明确要求过：一句话换个表述就算重复。
  function modelKeys(text) {
    const keys = new Set();
    const re = /\b[A-Za-z][A-Za-z0-9]{1,}[- ]?(?:\d+(?:\.\d+)?|[A-Z]\d+)(?:[- ][A-Za-z0-9.]+)*/g;
    for (const m of String(text).match(re) || []) {
      const k = m.toLowerCase().replace(/[-\s]/g, "");
      if (k.length >= 4) keys.add(k);
    }
    return keys;
  }
  const withKeys = out.map((x) => ({ x, keys: modelKeys(x.text) }));
  const merged = [];
  const consumed = new Set();
  for (let i = 0; i < withKeys.length; i++) {
    if (consumed.has(i)) continue;
    let best = withKeys[i];
    const group = [i];
    for (let k = i + 1; k < withKeys.length; k++) {
      if (consumed.has(k)) continue;
      let share = false;
      for (const t of best.keys) if (withKeys[k].keys.has(t)) { share = true; break; }
      if (!share) continue;
      group.push(k);
      consumed.add(k);
      // 保留信息量更大的（文字更长）
      if (withKeys[k].x.text.length > best.x.text.length) best = withKeys[k];
    }
    consumed.add(i);
    merged.push(best.x);
    if (group.length > 1) console.log(`  同型号合并 ${group.length} 条 → ${best.x.text.slice(0, 40)}`);
  }
  out.length = 0;
  out.push(...merged);
  console.log(`按型号合并后：${merged.length} 条`);

  // ── 硬上限：按重要度打分排序后截断 ────────────────────────────
  // 模型每次返回的条数不稳定（72~162），这里用确定性规则兜底，保证每天规模一致。
  const TOP = ["nvidia","openai","anthropic","google","microsoft","meta","amazon","apple","腾讯","阿里","阿里巴巴","字节","百度","deepseek","智谱","minimax","月之暗面","阶跃","xai","mistral","ai2","black forest","hugging face","qwen","kimi","glm"];
  const ACTION = /发布|开源|上线|推出|登顶|跑分|融资|收购|降级|升级|公开|致谢|合作|开放|首发|更新|泄露|曝光|开源|release|launch/i;
  function impScore(x) {
    const t = x.text, c = (x.company || "").toLowerCase();
    let s = 0;
    if (TOP.some((k) => c.includes(k) || t.toLowerCase().includes(k))) s += 3;
    if (modelKeys(t).size) s += 2;
    if (ACTION.test(t)) s += 2;
    if (t.length >= 15 && t.length <= 70) s += 1;
    if (x.tweet) s += 1;
    return s;
  }
  for (const x of out) x._score = impScore(x);
  out.sort((a, b) => b._score - a._score);
  const MAX_ITEMS = Number(process.env.MAX_BILI_ITEMS || 120);
  if (out.length > MAX_ITEMS) {
    console.log(`硬上限：${out.length} → ${MAX_ITEMS} 条（按重要度截断）`);
    out.length = MAX_ITEMS;
  }
  for (const x of out) delete x._score;

  // ── 给匹配到的推文补中文翻译（卡片要像日报：中文在前、原文在后）────────
  const TOK = { calls: 0, total: 0 };
  async function translateMatched() {
    const poolRaw = process.env.LLM_POOL_JSON;
    if (!poolRaw) { console.log("没有 LLM_POOL_JSON，跳过翻译"); return; }
    let pool; try { pool = JSON.parse(poolRaw); } catch { return; }
    const need = out.filter((x) => x.tweet && x.tweet.text && !x.tweet.zh && String(x.tweet.text).length > 12);
    if (!need.length) return;
    console.log(`需要翻译 ${need.length} 条贴文`);
    const p0 = pool.find((x) => x.group === "agnes") || pool[0];
    for (let i = 0; i < need.length; i += 8) {
      const batch = need.slice(i, i + 8);
      const prompt = batch
        .map((x, idx) => `${idx + 1}. ${String(x.tweet.text).replace(/\s+/g, " ").slice(0, 600)}`)
        .join("\n");
      try {
        const res = await fetch(`${String(p0.base).replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${p0.key}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: p0.model,
            messages: [
              { role: "system", content: "把每条英文推文翻成简体中文。保留公司名/模型名/@handle 原文，保留数字。输出编号列表，每条一行，格式「1. 译文」。只输出译文，不要解释。" },
              { role: "user", content: prompt },
            ],
            temperature: 0.2,
            max_tokens: 3000,
          }),
        });
        if (!res.ok) continue;
        const j = await res.json();
        TOK.calls++;
        TOK.total += j.usage?.total_tokens ?? 0;
        const txt = j.choices?.[0]?.message?.content || "";
        const lines = txt.split("\n").map((l) => l.trim()).filter((l) => /^\d+[.、)]/.test(l));
        for (const line of lines) {
          const m = line.match(/^(\d+)[.、)]\s*(.+)$/);
          if (!m) continue;
          const idx = Number(m[1]) - 1;
          if (idx >= 0 && idx < batch.length) batch[idx].tweet.zh = m[2].trim();
        }
      } catch (e) {
        console.warn("翻译批次失败:", e.message);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    const done = out.filter((x) => x.tweet?.zh).length;
    console.log(`翻译完成：${done} 条有译文，消耗 ${TOK.total} tokens`);
  }
  await translateMatched();

  fs.mkdirSync("report/out", { recursive: true });
  const outPath = `report/out/bili-${DATE}.json`;
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      { date: DATE, generated_at: new Date().toISOString(), count: out.length, raw_count: rawItems.length, matched, tokens: TOK, items: out, raw_items: rawItems },
      null,
      2
    )
  );
  console.log(`写入 ${outPath}：原始 ${rawItems.length} 条 → 筛选后 ${out.length} 条，其中 ${matched} 条匹配到 X 原文`);
}

main().catch((e) => { console.error(e); process.exit(1); });
