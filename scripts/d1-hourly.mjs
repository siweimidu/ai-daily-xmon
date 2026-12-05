// 按小时看 D1 读取，定位暴涨时段
const T = process.env.CF_API_TOKEN;
const A = process.env.CF_ACCOUNT_ID;
const DATE = process.argv[2] || new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

const query = `
query {
  viewer {
    accounts(filter: { accountTag: "${A}" }) {
      d1AnalyticsAdaptiveGroups(limit: 200, filter: { date: "${DATE}" }, orderBy: [datetimeHour_ASC]) {
        dimensions { datetimeHour }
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
  console.log("GraphQL 错误:", JSON.stringify(j.errors).slice(0, 600));
  process.exit(1);
}
const rows = j.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups ?? [];
console.log(`日期 ${DATE}（小时为 UTC）`);
console.log("小时   读行数      读查询   写行数");
for (const x of rows) {
  const s = x.sum || {};
  console.log(
    String(x.dimensions.datetimeHour).padEnd(6),
    String(s.rowsRead ?? 0).padStart(10),
    String(s.readQueries ?? 0).padStart(8),
    String(s.rowsWritten ?? 0).padStart(8)
  );
}
