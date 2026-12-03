# ai-xmon · AI 日报 X 实时监控采集

监控 180 个 X 账号，**约 1 分钟内**把新推文（全文 / 引用 / 图片原图 / 视频 / 封面）写进自己的库，每天定时吐出 AI 日报素材包。
代码在 GitHub，运行在 Cloudflare 免费额度内，月成本 ¥0。不用 n8n，不买服务器，不用 X 官方 API key。

> **当前状态：已实际部署并跑通。** 线上资源、实测数据、运维命令见 [docs/STATUS.md](docs/STATUS.md)。

## 为什么长这样

| 平台 | 最小粒度 | 结论 |
|---|---|---|
| GitHub Actions schedule | 5 分钟，且高峰期常延迟 10–30 分钟 | **做不到 1 分钟**，只用来出日报 / 部署 / 健康检查 |
| Cloudflare Workers Cron | **1 分钟** | 免费版每次 10ms CPU / 50 子请求 / 全账号 5 个 cron |

所以：**Worker 做 1 分钟级发现，GitHub Actions 做每日日报。**

## 数据源

主通道是 FxTwitter 公共接口（无需 key、无需登录）：

```
GET /2/profile/{handle}/statuses?since=<unix>&count=20
→ 有新帖 200 + results[]
→ 无新帖 204 + 0 字节      ← 绝大多数轮询走这条，解析开销约等于 0
```

这条 204 语义是整个方案能塞进免费版 10ms CPU 的关键。降级链与实测结论见 `docs/ARCHITECTURE.md`。

## 快速开始

```bash
npm install

# 1) 本地先证明链路是活的（不碰 Cloudflare）
$env:HTTPS_PROXY = "http://127.0.0.1:7897"      # Windows + Clash
node --use-env-proxy scripts/dryrun.mjs --limit 10 --media 8 --since-mins 720

# 2) 纯函数自检
node scripts/test-poll.mjs

# 3) 完整部署（建 D1/R2 → 建表 → 灌账号 → 部署 5 个 Worker）
#    见 docs/DEPLOY.md
```

## 目录

```
worker/src/          采集器（Cloudflare Worker，纯 ESM，无构建步骤）
  sources.js         FxTwitter 适配 + 204 增量 + 重试 + syndication 末位兜底
  normalize.js       字段归一化、媒体挑选、尺寸/码率决策
  poll.js            分片 + 分级闸门 + 并发轮询 + 媒体排水
  d1-store.js        D1 读写
  archive.js         下载并直传 R2
  index.js           Worker 入口（scheduled / health）
config/
  accounts.json      176 个经真实接口校验的账号（S/A/B/C 四档）
  rules.json         关键词与初筛规则
scripts/
  dryrun.mjs         本地端到端干跑
  validate-accounts.mjs  候选账号真实性校验
  gen-seed-sql.mjs   accounts.json → D1 种子 SQL
  deploy.mjs         部署 5 个 Worker
  health-check.mjs   健康检查
report/src/generate.mjs   日报生成（规则初筛 → LLM → 聚类 → 跨期去重）
.github/workflows/   deploy / daily-report / health
docs/                ARCHITECTURE / DEPLOY / COST
```

## 容量（免费版）

```
4 个发现分片 × 48 子请求 = 192 次轮询/分钟

S 30 个 @1 分钟  = 30
A 55 个 @1 分钟  = 55
B 49 个 @5 分钟  = 9.8
C 46 个 @15 分钟 = 3.1
                 ≈ 98/分钟  ≪ 192    ← 约 2 倍余量，可扩到约 350 个账号
```

发现延迟：**S/A 约 60–90 秒**，B 约 5–6 分钟，C 约 15–16 分钟。
要求 300 个全 1 分钟：升 Cloudflare Paid（$5/月），`SHARDS=1` 重跑部署，代码不改。

## 验证记录（本机与线上真实跑出来的，非估算）

| 项 | 结果 |
|---|---|
| 204 增量语义 | `since=当前时间` → HTTP 204、0 字节 ✅ |
| 账号校验 | 195 个候选 → **180 个通过**（S30/A55/B49/C46），含重试与粉丝阈值过滤 ✅ |
| 假号清理 | 剔除 `Anthropic`(个人号)、`PerpLEXIty`、`BaiduInc`、`Lightspeed`、重复的 `metaai`/`Runway` ✅ |
| 真实时覆盖率 | 近 90–120 分钟 **100%**（Techmeme 11/11 等）✅ |
| 发现延迟 | A 档平均 **87 秒** / B 档 204 秒 / C 档 523 秒 ✅ |
| 端到端发现 | 单轮 48 账号 16–18 秒（并发 6；串行需 77s，故必须并发）✅ |
| 媒体落盘 | R2 284 个对象、204MB、0 失败，含 7.4MB mp4 ✅ |
| 幂等 | 连续多轮无重复入库 ✅ |
| 日报 | 434 条 → 初筛 121 条 → 93 个事件，中文译文/分类/重要度/多源聚类 ✅ |
| 纯函数自检 | 11 项全过 ✅ |

## 已知限制

- 非官方通道：FxTwitter / syndication 可能改版或限流，`health.yml` 会在断流时自动开 issue。
- `/statuses` **区分 handle 大小写**，账号表必须存官方原始大小写（`revalidate.mjs` 会自动回填）。
- 突发并发会**偶发 404**，已做 3 次退避重试；连续失败 6 次才停用账号。
- 视频默认只归档 S 档或命中关键词的帖（存储预算），其余只留封面 + 链接。
- 免费版 cron 上限 5 个，账号里已有一个旧 `ai-daily` 占位，所以媒体 Worker 不配 cron，由 shard 0 通过 **service binding** 触发。
- R2 媒体保留 21 天自动清理（`media/` 前缀），原始 URL 永久存在 D1 的 `media_json` 里，历史素材随时可重下。

## 成本

详见 `docs/COST.md`。要点：Worker/D1/R2 全在免费额度内，R2 稳态约 7.5GB（靠生命周期规则压住）；
GitHub Actions 私有库约 820 分钟/月（额度 2000），公开库则完全免费。
