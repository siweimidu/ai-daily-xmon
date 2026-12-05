# 免费额度护栏（防扣费）

## 各服务的免费额度与超限行为

| 服务 | 免费额度 | 超限后果 | 是否扣费 |
|---|---|---|---|
| Cloudflare D1 | 500 万行读/天、10 万行写/天、5GB 存储 | 查询报错（如 12-03 那次） | **不扣费**，只是不可用 |
| Cloudflare Workers | 10 万请求/天、10ms CPU/次 | 请求被拒 | **不扣费** |
| Cloudflare R2 | 10GB 存储、100 万 A 类、1000 万 B 类/月 | 按量计费 | **会扣费**（唯一有扣费风险的一项） |
| GitHub Actions | 私有库 2000 分钟/月 | 停跑 | 不扣费（超额会拒绝） |

所以真正要把关的是 **R2 存储** 和 **D1 每日读写**（D1 虽不扣费，但超了会中断采集）。

## 自动化护栏：`usage-guard`

`.github/workflows/usage-guard.yml`，每 3 小时跑一次，逻辑在 `scripts/usage-guard.mjs`。

### D1 分级降级策略

推算方式用**两次检查之间的增量速率**（不是「累计 ÷ 已过时间」——后者会被当天早期的高消耗时段长期拉高，实测把 24% 的当前速率误判成 118%）。

| 推算全天读取 | 动作 |
|---|---|
| < 60% | normal —— 全档位采集（S 1分钟 / A 3分钟 / B 6分钟 / C 15分钟） |
| 60% ~ 80% | warn —— 开 issue 提醒，不降级 |
| ≥ 80% | no_c —— 停 C 档，省约 5 次/分钟 |
| ≥ 95% | s_only —— 只保留 S 档，省约 50 次/分钟 |

额度每天 00:00 UTC 重置后，下一次检查会自动恢复 normal。

**恢复时只恢复护栏自己停掉的账号**：accounts 表有 `guard_disabled` 标记，护栏只改 `guard_disabled=1` 的行。这样不会把「换名单后本来就要停用」的旧账号错误地重新启用（这个 bug 实际发生过一次，账号数从 355 变成 448）。

模式记录在 D1 的 `system_flags` 表（key=`guard_mode`），读数基线在 key=`guard_reads`，只在模式切换时写库，平时几乎零写入。

### R2 监控

超过 8GB 开 issue 提醒（10GB 是免费上限）。
> 注：如果 R2 的 S3 密钥被轮换，脚本会跳过 R2 检查并继续跑 D1 部分，不会中断。

## 已做的减量改动

| 改动 | 省了多少 |
|---|---|
| 移除种子 SQL 里的 `DELETE ... NOT IN` 全表扫描 | 每次部署从 87 万行读降到 355 行 |
| `health()` 去掉 `COUNT(*)`，改 `MAX(created_at)` | 每次健康检查从 1900 行降到 1 行 |
| 补 `idx_media_state2(state,priority,id)` | 媒体队列查询从全表扫描降到 40 行 |
| 补 `idx_runs_role_started` | 健康检查的 runs 统计不再全表扫 |
| **失败账号不再写 accounts 表** | 80 个抖动账号的反复 UPDATE 全部消除 |
| runs 记录降频到每 2 分钟一条 | 从 7 条/分钟降到 3.5 条/分钟 |
| runs 表每天清理（保留 3 天） | 防止表无限增长 |

## R2 存储 9GB 上限（自动清理，图片+贴文一起删）

R2 的 lifecycle 只能按时间删，不能按总容量删，所以用代码实现：

- 位置：`worker/src/archive.js` 的 `enforceStorageCap()`
- 触发：`ai-xmon-media` Worker **每 10 分钟**检查一次
- 逻辑：
  1. 列举全部对象，按 `uploaded` 从旧到新排序
  2. 总量超过 **9GB** 就逐个删除，直到降到 **8.5GB**
  3. 从被删对象的 key（`media/{y}/{m}/{d}/{tweetId}/...`）里解析出推文 ID
  4. **把这些推文正文和媒体队列记录也从 D1 一起删掉**（图片没了，贴文也不留）
- 配置：环境变量 `R2_CAP_GB` / `R2_TARGET_GB`（默认 9 / 8.5）
- 手动检查：`curl ".../storage?token=<RUN_TOKEN>&dry=1"`（只统计不删）
- 演练：`curl ".../storage?token=<RUN_TOKEN>&dry=1&capGB=0.5&targetGB=0.4"`（把上限压低看清理计划）

实测演练结果：当前 0.897GB，把上限压到 0.5GB 时，计划删除 **852 个对象 + 679 条贴文**，降到 0.337GB。

留 0.5GB 缓冲是为了避免每次检查都触发清理。

## 页面 token 显示

每次生成日报时累计所有模型调用的 `usage.total_tokens`，显示在页头绿色徽标里（`本次 21,415 tokens`），Markdown 版本也会写一行明细（含输入/输出拆分）。

数据在 `report/out/YYYY-MM-DD.json` 的 `stats.tokens`：`{ calls, prompt, completion, total }`。

## 手动检查

```bash
export CF_ACCOUNT_ID=99d7594da735bc3680854faad74c47c9
export CF_API_TOKEN=<同 GitHub Secret>
node scripts/d1-analytics.mjs      # 看每天读/写行数
node scripts/usage-guard.mjs       # 跑一次护栏逻辑（会按需降级）
```

## 如果不想用自动降级

把 `.github/workflows/usage-guard.yml` 里的 schedule 删掉即可，其他不受影响。
