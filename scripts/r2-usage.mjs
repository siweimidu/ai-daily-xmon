// R2 用量统计：走 S3 API（SigV4 手签，零依赖）。
// 用法：node scripts/r2-usage.mjs
// 需要环境变量：R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET

import crypto from "node:crypto";

const ACCOUNT = process.env.R2_ACCOUNT_ID;
const AK = process.env.R2_ACCESS_KEY_ID;
const SK = process.env.R2_SECRET_ACCESS_KEY;
const BUCKET = process.env.R2_BUCKET || "ai-xmon-media";

if (!ACCOUNT || !AK || !SK) {
  console.error("缺环境变量：R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  process.exit(1);
}

const HOST = `${ACCOUNT}.r2.cloudflarestorage.com`;

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const hmac = (k, s) => crypto.createHmac("sha256", k).update(s).digest();

function sign(method, path, query = "", payloadHash = sha256("")) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const canonicalHeaders = `host:${HOST}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  let k = hmac("AWS4" + SK, dateStamp);
  k = hmac(k, "auto");
  k = hmac(k, "s3");
  k = hmac(k, "aws4_request");
  const signature = crypto.createHmac("sha256", k).update(stringToSign).digest("hex");
  return {
    amzDate,
    auth: `AWS4-HMAC-SHA256 Credential=${AK}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    payloadHash,
  };
}

async function s3(method, path, query = "") {
  const { amzDate, auth, payloadHash } = sign(method, path, query);
  const url = `https://${HOST}${path}${query ? "?" + query : ""}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: auth, "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash },
  });
  return { status: res.status, text: await res.text() };
}

const objects = [];
let token = null;
let pages = 0;
do {
  const q = `list-type=2&max-keys=1000${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`;
  const r = await s3("GET", `/${BUCKET}`, q);
  if (r.status !== 200) {
    console.error(`HTTP ${r.status}: ${r.text.slice(0, 300)}`);
    process.exit(1);
  }
  const xml = r.text;
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = m[1];
    const key = block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
    const size = Number(block.match(/<Size>(\d+)<\/Size>/)?.[1] ?? 0);
    const modified = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/)?.[1];
    objects.push({ key, size, modified });
  }
  token = xml.match(/<IsTruncated>true<\/IsTruncated>/) ? xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] : null;
  pages++;
} while (token && pages < 20);

const total = objects.reduce((s, o) => s + o.size, 0);
const byKind = {};
for (const o of objects) {
  const kind = o.key.split("/").pop()?.split("_")[0]?.replace(/\.\w+$/, "") ?? "?";
  byKind[kind] = byKind[kind] || { n: 0, bytes: 0 };
  byKind[kind].n++;
  byKind[kind].bytes += o.size;
}

console.log(`对象 ${objects.length} 个，总量 ${(total / 1024 / 1024).toFixed(2)} MB（${(total / 1024 / 1024 / 1024).toFixed(3)} GB）`);
for (const [k, v] of Object.entries(byKind)) {
  console.log(`  ${k.padEnd(8)} ${String(v.n).padStart(5)} 个  ${(v.bytes / 1024 / 1024).toFixed(2)} MB`);
}
const newest = objects.sort((a, b) => String(b.modified).localeCompare(String(a.modified)))[0];
if (newest) console.log(`最新对象：${newest.key}（${(newest.size / 1024).toFixed(0)}KB，${newest.modified}）`);
