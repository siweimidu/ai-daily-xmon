// 生成「按当前名单同步 enabled 状态」的 SQL，避免 shell 拼接出错
import fs from "node:fs";

const a = JSON.parse(fs.readFileSync("config/accounts.json", "utf8"));
const handles = [...a.S, ...a.A, ...a.B, ...a.C].map((h) => h.toLowerCase());
const quoted = handles.map((h) => `'${h.replace(/'/g, "''")}'`).join(",");
const sql = `UPDATE accounts SET enabled = 1 WHERE LOWER(handle) IN (${quoted});
UPDATE accounts SET enabled = 0 WHERE LOWER(handle) NOT IN (${quoted});`;
fs.writeFileSync("worker/sync-enabled.sql", sql);
console.log(`生成 worker/sync-enabled.sql：启用 ${handles.length} 个，其余停用`);
