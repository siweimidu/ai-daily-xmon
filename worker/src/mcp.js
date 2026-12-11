// MCP（Model Context Protocol）服务端：让 AI 智能体通过标准协议读取本网站的全部内容。
// 传输：Streamable HTTP（单个 POST /mcp，JSON-RPC 2.0）。
// 工具：日报 / 搜索 / 账号时间线 / 实时流 / 采集统计。

const SITE = "https://siweimidu.github.io/ai-daily-xmon";
const PROTOCOL = "2024-11-05";

const TOOLS = [
  {
    name: "get_daily_report",
    description:
      "获取某一天的中文 AI 日报（事件标题、重要度、类目、中文摘要、原文链接、配图）。不传 date 时取最新一期。",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "日期 YYYY-MM-DD（北京时间），留空取最新" } },
    },
  },
  {
    name: "search_tweets",
    description: "在已采集的推文里全文搜索（中英文均可），返回匹配推文的原文、中文译文、作者、时间、链接、配图。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词，如 Qwen / 开源 / Anthropic" },
        days: { type: "number", description: "回溯天数，默认 3，最多 30" },
        limit: { type: "number", description: "返回条数，默认 20，最多 100" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_account_timeline",
    description: "获取某个 X 账号最近的推文（含中文译文）。",
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: "X 账号，如 nft_chen（不带 @）" },
        limit: { type: "number", description: "条数，默认 20，最多 100" },
      },
      required: ["handle"],
    },
  },
  {
    name: "get_live",
    description: "获取实时快讯流（官方号 + 爆料号 + 命中 AI 关键词的推文），按时间倒序。",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "number", description: "条数，默认 30，最多 100" } },
    },
  },
  {
    name: "list_accounts",
    description: "列出被监控的 X 账号（355 个），可按档位过滤。S=官方核心 1分钟轮询，A=3分钟，B=6分钟，C=15分钟。",
    inputSchema: {
      type: "object",
      properties: { tier: { type: "string", description: "档位 S/A/B/C，留空返回全部" } },
    },
  },
  {
    name: "get_collection_stats",
    description: "获取某天的采集统计：入库推文数、转发/回复/引用/带图数、按账号档位分布、发推最多的账号。",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "日期 YYYY-MM-DD（北京时间），留空取今天" } },
    },
  },
];

const j = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type, authorization, mcp-protocol-version",
      "access-control-allow-methods": "POST, GET, OPTIONS",
    },
  });

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const err = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

function textResult(obj) {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  return { content: [{ type: "text", text }] };
}

function cstDate(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);
}

function dayRange(dateStr) {
  const start = Math.floor(new Date(`${dateStr}T00:00:00+08:00`).getTime() / 1000);
  return [start, start + 86400];
}

export async function handleMcp(request, env, { D1Store, ALERT_HANDLES, LEAK_HANDLES }) {
  if (request.method === "OPTIONS") return j({}, 204);
  if (request.method === "GET") {
    return new Response(
      `ai-xmon MCP server\n\nPOST JSON-RPC 2.0 to this endpoint.\nTools: ${TOOLS.map((t) => t.name).join(", ")}\n`,
      { headers: { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" } }
    );
  }

  let body;
  try { body = await request.json(); } catch { return j(err(null, -32700, "Parse error")); }

  // 支持批量
  const batch = Array.isArray(body);
  const reqs = batch ? body : [body];
  const out = [];

  for (const req of reqs) {
    const { id, method, params } = req || {};
    if (method === "initialize") {
      out.push(ok(id, {
        protocolVersion: PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: "ai-xmon", version: "1.0.0" },
        instructions:
          "AI 日报 X 监控的数据接口。可以查日报、搜推文、看账号时间线、取实时流、看账号列表和采集统计。所有时间均为北京时间(UTC+8)。",
      }));
    } else if (method === "notifications/initialized" || method === "notifications/cancelled") {
      // 通知无响应
    } else if (method === "ping") {
      out.push(ok(id, {}));
    } else if (method === "tools/list") {
      out.push(ok(id, { tools: TOOLS }));
    } else if (method === "tools/call") {
      const name = params?.name;
      const a = params?.arguments || {};
      const store = new D1Store(env.DB);
      try {
        if (name === "get_daily_report") {
          const date = a.date || cstDate(0);
          const res = await fetch(`${SITE}/${date}.json`, { cf: { cacheTtl: 300 } });
          if (!res.ok) {
            out.push(ok(id, textResult({ error: `没有 ${date} 的日报（HTTP ${res.status}）`, available: `${SITE}/index.json` })));
          } else {
            const r = await res.json();
            out.push(ok(id, textResult({
              date: r.date,
              stats: { rows: r.stats?.rows, events: r.stats?.events, tokens: r.stats?.tokens?.total },
              events: (r.events || []).map((e) => ({
                title: e.title_zh,
                category: e.category,
                importance: e.importance,
                summary: (e.sources || []).map((s) => s.summary).filter(Boolean).slice(0, 2),
                images: (e.sources || []).flatMap((s) => (s.media || []).filter((m) => m.kind === "image").map((m) => m.src_url)).slice(0, 3),
                url: (e.sources || [])[0]?.url,
              })),
              url: `${SITE}/${date}.html`,
            })));
          }
        } else if (name === "search_tweets") {
          const q = String(a.query || "").trim();
          if (!q) { out.push(ok(id, textResult({ error: "query 不能为空" }))); break; }
          const days = Math.min(Number(a.days || 3), 30);
          const limit = Math.min(Number(a.limit || 20), 100);
          const since = Math.floor(Date.now() / 1000) - days * 86400;
          const rows = await store.searchTweets(q, since, limit);
          out.push(ok(id, textResult({ query: q, days, count: rows.length, tweets: rows.map(tweetOut) })));
        } else if (name === "get_account_timeline") {
          const h = String(a.handle || "").replace(/^@/, "").toLowerCase();
          const limit = Math.min(Number(a.limit || 20), 100);
          const rows = await store.timeline(h, limit);
          out.push(ok(id, textResult({ handle: h, count: rows.length, tweets: rows.map(tweetOut) })));
        } else if (name === "get_live") {
          const limit = Math.min(Number(a.limit || 30), 100);
          let rows = await store.recentForLive({ since: 0, limit: 200 });
          rows = rows.filter((r) => {
            const h = String(r.handle).toLowerCase();
            return ALERT_HANDLES.has(h) || LEAK_HANDLES.has(h) || r.keyword_hit === 1;
          }).slice(0, limit);
          out.push(ok(id, textResult({ count: rows.length, tweets: rows.map(tweetOut) })));
        } else if (name === "list_accounts") {
          const rows = await store.listAccounts(a.tier);
          out.push(ok(id, textResult({ count: rows.length, accounts: rows })));
        } else if (name === "get_collection_stats") {
          const date = a.date || cstDate(0);
          const [start, end] = dayRange(date);
          const stats = await store.collectionStats(start, end);
          out.push(ok(id, textResult({ date, ...stats })));
        } else {
          out.push(err(id, -32602, `Unknown tool: ${name}`));
        }
      } catch (e) {
        out.push(ok(id, { content: [{ type: "text", text: `工具执行失败：${e.message}` }], isError: true }));
      }
    } else {
      if (id !== undefined) out.push(err(id, -32601, `Method not found: ${method}`));
    }
  }

  if (batch) return j(out);
  return j(out[0] ?? { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
}

function tweetOut(r) {
  let imgs = [];
  try {
    imgs = JSON.parse(r.media_json || "[]").filter((m) => m.kind === "image").map((m) => m.src_url).slice(0, 4);
  } catch {}
  return {
    id: r.id,
    handle: r.author_handle || r.handle,
    time: new Date((r.created_at + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19) + " (UTC+8)",
    text: r.text,
    zh: r.zh || null,
    url: r.url,
    images: imgs,
  };
}
