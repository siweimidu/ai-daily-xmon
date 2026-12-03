# 部署状态（2026-12-03 最终版）

## 线上资源

| 资源 | 值 |
|---|---|
| GitHub 仓库 | https://github.com/siweimidu/ai-daily-xmon （**公开**） |
| 图文日报 | https://siweimidu.github.io/ai-daily-xmon/ |
| D1 | `ai_xmon` / `c90ac313-8963-4ea2-a644-96b1975fd742`（APAC） |
| R2 | `ai-xmon-media`，公共读域名 `pub-0708f297139a4d9a96070f16eb21ca4f.r2.dev` |
| 发现分片 | `ai-xmon-0` ~ `ai-xmon-4`（5 个，各带 `* * * * *`） |
| 媒体 Worker | `ai-xmon-media`（无 cron，由 shard 0 每轮触发） |
| 健康检查 | https://ai-xmon-0.352388732.workers.dev/health |

## 账号表

来源：`C:\Users\35238\Desktop\AI-X-账号合并总表.csv`（391 行 / 366 唯一 handle）
校验后 **355 个有效**（11 个失效/受保护，脚本 `scripts/import-accounts.mjs` + `retry-rejected.mjs`）

| 档 | 数量 | 间隔 | 每分钟消耗 |
|---|---|---|---|
| S | 44 | 1 分钟 | 44 |
| A | 108 | 3 分钟 | 36 |
| B | 114 | 6 分钟 | 19 |
| C | 89 | 15 分钟 | 5.9 |
| 合计 | **355** | | **≈ 105/分钟** |

容量：5 分片 × 24 预算 = **120 次/分钟**，余量 1.14x。
S 档 = 30 个中文官方号（千问/DeepSeek/Kimi/智谱/MiniMax/月之暗面/字节/腾讯混元/百度…）+ 14 个全球核心实验室（OpenAI/Anthropic/Google DeepMind/Meta/Microsoft/NVIDIA/Mistral/HuggingFace…）。

## cron 槽位（免费版上限 5）

```
ai-daily        —          ← 已停用（脚本保留，只清空了触发器）
ai-xmon-0       * * * * *  ← 发现分片 0（兼触发媒体）
ai-xmon-1       * * * * *
ai-xmon-2       * * * * *
ai-xmon-3       * * * * *
ai-xmon-4       * * * * *
ai-xmon-media   —          ← 由 shard 0 通过 service binding 触发
总计 5/5
```

## 这一轮修复的关键问题（都是实测踩出来的）

### 1. 免费版子请求上限是 50/次，且 D1 batch 里每条语句都算一次

最初每个账号一次 `UPDATE`，29 个账号就用掉 29 次预算，直接报
`Too many subrequests by single Worker invocation`。

修法三层：
- 账号状态只在「有新帖或报错」时才写，且合并成一次 batch
- `saveTweets` / `enqueueMedia` 从「20 条 statement 的 batch」改成**一条多行 INSERT**
- `BUDGET` 从 48 降到 24，5 分片摊开

实测：修复后 20 次运行里子请求错误从「每次都有」降到 0~2 次。

### 2. 单次调用实际只能发约 30 个 fetch

实测 `BUDGET=18` 时零错误，`BUDGET=34` 时稳定报错 → 天花板约 30。
所以走 5 分片 × 24，而不是少分片大预算。

### 3. 分片要按负载均衡，不能按哈希

按 handle 哈希分片会得到 80/81/88/106 的偏斜。
改成「按每分钟请求权重贪心装箱」后：71/70/70/70/74 个账号，每片 **21.0 次/分钟**，完全均衡。

## 日报

- 每天 06:30 CST 自动生成，产物 `report/out/YYYY-MM-DD.{json,md,html}`
- Markdown 内嵌图片（`![图](r2公网URL)`），GitHub 上直接可见
- HTML 版发布到 GitHub Pages，有卡片式排版和图集
- 模型：主 `gemini-3.1-flash-lite`（Google AI Studio OpenAI 兼容端点），备 `openai/gpt-oss-120b`（Groq）

## 常用运维

```bash
export CF_ACCOUNT_ID=99d7594da735bc3680854faad74c47c9
export CF_D1_DATABASE_ID=c90ac313-8963-4ea2-a644-96b1975fd742
export CF_API_TOKEN=<GitHub Secret 里的同名值>

node scripts/d1.mjs "SELECT role,shard,COUNT(*) FROM runs WHERE started_at > strftime('%s','now')-600 GROUP BY role,shard"
node scripts/import-accounts.mjs     # 重新导入桌面总表
node scripts/gen-seed-sql.mjs        # 生成种子 SQL（默认 5 分片）
node scripts/deploy.mjs              # 部署 6 个 Worker
```

## 待办 / 已知风险

- **R2 访问密钥曾在仓库公开期间出现在历史提交里**，已通过重写历史清除，但建议到 Cloudflare 后台轮换这对 S3 凭证（`AI-Token`，ID `c163d4ae...`）。Worker 本身用的是 R2 binding，不受影响。
- `ai-daily` 旧 Worker 只停了 cron，脚本还在。确认不需要后可删。
- 偶尔仍有 0~2 次/10 分钟的单账号子请求超限，影响是那个账号本轮跳过，下一轮自动补上。
