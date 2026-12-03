# 架构

## 1. 为什么不是「GitHub Actions 每分钟跑一次」

这是本方案最先要澄清的地方，因为它是平台限制，不是配置问题：

| 平台 | 最小粒度 | 实际表现 |
|---|---|---|
| GitHub Actions schedule | 5 分钟 | 高峰期常延迟 10–30 分钟，排队任务可能被丢弃；**做不到 1 分钟** |
| Cloudflare Workers Cron | **1 分钟** | 准点触发；免费版每次调用 **10ms CPU / 50 子请求**；全账号最多 **5 个 cron 触发器** |

所以：**Worker 负责 1 分钟级发现，GitHub Actions 负责每天出日报 + 部署 + 健康检查。** 代码在 GitHub，运行在 Cloudflare 免费额度内。

## 2. 数据源实测结论（2026-12-03 本机实测，不是文档抄的）

| 端点 | 结果 | 用途 |
|---|---|---|
| `GET /2/profile/{h}/statuses?since=<unix>&count=20` | 200 + `results[]`；**无新帖时 204 + 0 字节** | 主通道，轮询就靠 204 空响应把 CPU 压到 ≈0 |
| `GET /2/profile/{h}` | 200 + `user{}`；不存在 404 | 账号校验 |
| `GET /2/status/{id}`、`/2/thread/{id}` | 可用 | 长推串联、单帖补全 |
| `GET /2/profile/{h}/media` | 可用 | 新账号历史回填 |
| `cdn.syndication.twimg.com/tweet-result` | **连不通（http=000）** | 不可用 |
| `syndication.twitter.com/srv/timeline-profile` | 低频 200，**高频直接 429** | 仅末位兜底，10 分钟冷却 |
| `pbs.twimg.com` / `video.twimg.com` | 206 range 正常 | 图片原图 / 视频直取 |

其他关键事实：
- 必须有非空 `User-Agent`，否则 401。
- 限流 **1000 次/分钟/IP**。
- **`/statuses` 区分 handle 大小写**，`/profile/{h}` 不区分 —— 所以账号表必须存官方原始大小写。
- 突发并发时会**偶发 404**，同一 handle 几秒后恢复 200 → 404 必须可重试，不能一次判死。

## 3. 架构

```
        ┌─────────────── 每分钟（Cloudflare Cron × 5）───────────────┐
        │ ai-xmon-0..3   ROLE=discover，SHARD=0..3，各摸 ~48 账号     │
        │ ai-xmon-media  ROLE=media，从 media_pending 取 40 条下水     │
        └───────────────┬──────────────────────────────────────────┘
                        │  FxTwitter /statuses?since=   （204 秒过）
                        ▼
                 D1（accounts / tweets / media_pending / runs）
                        │
                        ▼
                 R2（media/{y}/{m}/{d}/{tweetId}/ 原图·封面·视频）

        ┌──────── 每天 06:30 CST（GitHub Actions）────────┐
        │ daily-report.yml → 规则初筛 → LLM 加工 → 聚类 → 跨期去重 │
        │                → report/out/YYYY-MM-DD.{json,md} → commit │
        │ deploy.yml（push 时 wrangler deploy 5 个 Worker）        │
        │ health.yml（每 30 分钟查 /health，断流自动开 issue）      │
        └───────────────────────────────────────────────────────┘
```

## 4. 分级 + 预算：免费版到底能扛多少

单次 cron 只能发 50 个子请求，所以「每分钟能摸多少账号」= 分片数 × 预算：

```
4 个发现分片 × 48 子请求 = 192 次轮询/分钟（免费版上限）
```

当前 176 个已验证账号按档位分配后的实际消耗：

| 档 | 账号数 | 间隔 | 每分钟消耗 |
|---|---|---|---|
| S | 26 | 1 分钟 | 26 |
| A | 49 | 1 分钟 | 49 |
| B | 48 | 5 分钟 | 9.6 |
| C | 53 | 15 分钟 | 3.5 |
| **合计** | **176** | | **≈ 88 / 分钟** |

88 ≪ 192，**有 2.2 倍余量**，按这个档位配比可扩展到约 380 个账号。代价是发现延迟分档：

- S / A 档：**约 60–90 秒**
- B 档：约 5–6 分钟
- C 档：约 15–16 分钟

如果要求 **300 个账号全部 1 分钟**：需要 300 次/分钟 > 192，只能升 Cloudflare Paid（$5/月，1000 子请求/次、250 个 cron），把 `SHARDS` 调到 1 即可，**代码不用改**。

## 5. 单次轮询流程

```
读 accounts WHERE shard=k AND enabled=1
  → 分级闸门过滤（(分钟数 + hash(handle)) % interval == 0，错开相位）
  → 按预算截断到 48 个
  → 并发 6 个 worker 同时拉（实测单账号往返 1.6s，串行 48 个要 77s，必须并发）
      → 204        → touch last_poll_ts，零解析
      → 200        → 过滤 created_timestamp > since
                   → INSERT OR IGNORE tweets（主键去重）
                   → 按媒体策略入队 media_pending
                   → last_seen_ts = max(created_timestamp)
      → 404/429/5xx→ 退避重试 1 次；仍失败记 fail_count（连续 6 次才停用账号）
```

## 6. 媒体策略（存储成本的关键）

| 类型 | 何时下 | 存什么 |
|---|---|---|
| `thumb`（视频封面） | 所有带视频的帖 | 必存，24–46KB |
| `image` | 所有带图的帖 | S 档存 `?name=orig`，其余存 `?name=large`（约 100KB） |
| `video` | **仅 S 档官方账号** | 选 ≤1080p 最高码率，实测 1.2–5.3MB |

`media/` 前缀配 R2 生命周期：图片 90 天、视频 14 天自动删；入报的素材由日报阶段复制到 `keep/` 长期保留。详见 `COST.md`。

## 7. 日报流水线（GitHub Actions）

```
① 取数      D1 查当日窗推文（JOIN accounts 拿 tier）
② 规则初筛   丢转发 / 丢纯喊话 / 短于 25 字丢弃；
             命中关键词 或 S·A 档 或 引用帖 或 赞≥200·转≥50 才留
③ LLM 加工   每 20 条一批 → 中文译文 / 40 字摘要 / 分类 / 重要度 1–5 /
             事件键 / 是否未经证实；失败重试 3 次后降级为原文
④ 事件聚类   同 event_key 合并，标题优先取官方号那条
⑤ 跨期去重   与 report/out/index.json 里前 4 天的 event_key 比对，命中即丢
⑥ 产出       report/out/YYYY-MM-DD.json（结构化）+ .md（人读）→ commit
```

## 8. 降级与告警

- **数据源**：FxTwitter → syndication（仅网络错误/5xx/429 触发，带 10 分钟冷却）；404 不降级，因为那是账号问题。
- **账号**：连续失败 6 次自动 `enabled=0`，`health.yml` 会汇总失效账号，人工确认后重新打开。
- **断流**：`/health` 若最后一次成功轮询超过 5 分钟 → 503 → `health.yml` 自动开 issue（同名未关闭不重复开）。
- **媒体**：单条失败重试 3 次后标 `failed`，不阻塞其它条目。

## 9. 已验证 / 未验证

**已在本机真实验证（见 `README.md` 的验证记录）**
- 204 增量语义、账号存在性（231 → 176 有效）
- 端到端发现 + 入库 + 媒体落盘（含 5.3MB 视频）
- 幂等：连跑两轮 `inserted=0`
- 性能：48 账号一轮 18.8s
- 纯函数自检 11 项

**需要你的 Cloudflare 账号才能验证**
- 免费版 10ms CPU 是否够（预估够：204 路径不解析 JSON；有帖时才 `JSON.parse` 约 1–2ms）
- 5 个 cron 触发器是否都能建（免费版上限正好 5）
- D1 / R2 实际用量
