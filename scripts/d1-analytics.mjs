// 查 D1 每日读行数（Cloudflare GraphQL Analytics）
const T = process.env.CF_API_TOKEN;
const A = process.env.CF_ACCOUNT_ID;

const query = `
query {
  viewer {
    accounts(filter: { accountTag: "${A}" }) {
      d1AnalyticsAdaptiveGroups(limit: 500, filter: { date_geq: "2026-11-28", date_leq: "2026-12-05" }, orderBy: [date_ASC]) {
        dimensions { date }
        sum { rowsRead rowsWritten readQueries writeQueries }
      }
    }
  }
}`;

const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
  method: "POST",
  headers: { Authorization: `Bearer ${T}`, "content-type": "application/json" },
  body: JSON.stringify({ query }),
});
const j = await res.json();
if (j.errors) {
  console.log("GraphQL 错误:", JSON.stringify(j.errors).slice(0, 500));
  process.exit(1);
}
const rows = j.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups ?? [];
console.log("日期         读行数        写行数      读查询   写查询");
for (const r of rows) {
  const d = r.dimensions.date;
  const s = r.sum || {};
  console.log(
    `${d}  ${String(s.rowsRead ?? 0).padStart(12)}  ${String(s.rowsWritten ?? 0).padStart(10)}  ${String(s.readQueries ?? 0).padStart(7)}  ${String(s.writeQueries ?? 0).padStart(7)}`
  );
}
