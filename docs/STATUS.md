# 部署状态（2026-12-03 实际部署）

## 线上资源

| 资源 | 值 |
|---|---|
| Cloudflare 账号 | `99d7594da735bc3680854faad74c47c9` |
| D1 数据库 | `ai_xmon` / `c90ac313-8963-4ea2-a644-96b1975fd742`（APAC） |
| R2 桶 | `ai-xmon-media` |
| GitHub 仓库 | `siweimidu/ai-daily-xmon`（私有） |
| 分片 0 | https://ai-xmon-0.352388732.workers.dev |
| 分片 1 | https://ai-xmon-1.352388732.workers.dev |
| 分片 2 | https://ai-xmon-2.352388732.workers.dev |
| 分片 3 | https://ai-xmon-3.352388732.workers.dev |
| 媒体 Worker | https://ai-xmon-media.352388732.workers.dev |
| 健康检查 | https://ai-xmon-0.352388732.workers.dev/health |

## 账号

**180 个**，全部经真实接口校验（含重试 + 粉丝阈值 + 黑名单）：

| 档 | 数量 | 轮询间隔 |
|---|---|---|
| S | 30 | 1 分钟 |
| A | 55 | 1 分钟 |
| B | 49 | 5 分钟 |
| C | 46 | 15 分钟 |

分片分布：shard0=40 shard1=47 shard2=46 shard3=47

## 架构上的两个关键修正（实测得出，不是设计假设）

### 1. 免费版 cron 只有 5 个槽位，且被旧项目占了一个

账号里已存在一个 `ai-daily` Worker 带 `0 0 * * *`。免费版每账号 5 个 cron，
4 个分片已占 4 个，媒体 Worker 加不进第 5 个。

**解法**：媒体 Worker 不配 cron，由 shard 0 在每轮结束时触发。

### 2. Worker 之间不能用 workers.dev 公网地址互调

`fetch("https://ai-xmon-media.xxx.workers.dev/run")` 从另一个 Worker 发出会稳定返回 **404**，
但同样的地址用 curl 或浏览器访问是 200。

**解法**：用 Cloudflare **service binding**：

```toml
[[services]]
binding = "MEDIA"
service = "ai-xmon-media"
```

代码里 `env.MEDIA.fetch("https://media.internal/run")`。实测 `media: 200 done=11 of 11`。

## 数据源实测

- `GET /2/profile/{h}/statuses?since=<unix>&count=20`：无新帖 **204 + 0 字节**
- **`/statuses` 区分 handle 大小写**（`/profile/{h}` 不区分）——账号表必须存官方大小写
- 突发并发下会**偶发 404**，同一账号几秒后恢复 200 → 已加退避重试（3 次）
- 限流 1000 次/分钟/IP
- `cdn.syndication.twimg.com` 连不通；`syndication.twitter.com` 高频即 429 → 仅末位兜底
- 媒体主机 `pbs.twimg.com` / `video.twimg.com` 可直取

## 实测结果

| 指标 | 结果 |
|---|---|
| 近 90–120 分钟推文覆盖率 | **100%**（Techmeme 11/11、Wired、fchollet 等全中） |
| A 档发现延迟 | 平均 **87 秒** |
| B 档发现延迟 | 平均 204 秒 |
| C 档发现延迟 | 平均 523 秒 |
| 单轮 48 账号耗时 | 16–18 秒（并发 6） |
| 4 个分片 cron | 各 10 次/10 分钟，稳定 1 次/分钟 |
| 媒体 | 270 个完成 / 0 失败，R2 226MB |
| 推文库 | 480 条 / 206 个作者 / 180 个监控账号 |
| 日报 | 388 条推文 → 初筛 105 条 → 77 个事件，中文译文/分类/重要度/多源聚类 |

## 数据模型上的一个关键区分

`tweets.handle` = **被监控的账号**；`tweets.author_handle` = **推文真实作者**。

这两个必须分开：转发时原作者不是被监控账号，如果混用会导致「按账号清理」时把转发内容误删（实测踩过，499→407）。
日报展示用 `author_handle`，账号统计和清理用 `handle`。转发不入日报、不归档媒体（省约 30% 存储）。

## 定时任务

| 工作流 | 时间 | 作用 |
|---|---|---|
| `deploy.yml` | push 到 main | 同步账号到 D1 + 部署 5 个 Worker |
| `daily-report.yml` | 每天 06:30 CST（22:30 UTC） | 生成日报并 commit 到 `report/out/` |
| `health.yml` | 每小时 | 查 `/health`，断流自动开 issue |

GitHub Actions 私有库额度 2000 分钟/月，当前用量约 820 分钟/月。

## 模型配置

| 用途 | 服务 | 模型 |
|---|---|---|
| 主 | Google AI Studio（OpenAI 兼容端点） | `gemini-3.1-flash-lite` |
| 备 | Groq | `openai/gpt-oss-120b` |

主通道失败自动切备用。

## 常用运维命令

```bash
# 健康
curl https://ai-xmon-0.352388732.workers.dev/health

# 手动跑一轮某个分片（需要 RUN_TOKEN，存在 GitHub Secret 与本地 .run-token）
curl "https://ai-xmon-0.352388732.workers.dev/run?token=<RUN_TOKEN>"

# 一次性深度回填 25 小时（忽略分级间隔）
curl "https://ai-xmon-0.352388732.workers.dev/run?token=<RUN_TOKEN>&cold=1500&force=1"

# R2 用量
node --use-env-proxy scripts/r2-usage.mjs

# 覆盖率抽查
node --use-env-proxy scripts/coverage-check.mjs --since-mins=120 Techmeme OpenAI
```
