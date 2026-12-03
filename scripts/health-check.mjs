// 健康检查：打 /health，超过 5 分钟没有成功轮询就退出非 0（workflow 据此开 issue）
const url = process.env.HEALTH_URL;
if (!url) {
  console.error("缺 HEALTH_URL");
  process.exit(2);
}
const res = await fetch(url, { headers: { "User-Agent": "ai-xmon-health/1.0" } });
const text = await res.text();
console.log(`HTTP ${res.status}`);
console.log(text);
if (res.status !== 200) {
  console.error("\n✗ 采集链路异常");
  process.exit(1);
}
