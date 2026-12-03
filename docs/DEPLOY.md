# 部署

全程只需你已有的 GitHub + Cloudflare。**不需要服务器、不需要 n8n、不需要 X 官方 API key。**

## 0. 前置

- Node 20+（`node -v` 确认）
- Cloudflare 账号，已绑定支付方式（R2 需要绑卡才能开通免费额度）
- 一个 GitHub 仓库，**私有库就够**（重活都在 Worker，不吃 Actions 免费分钟数）

## 1. 建 Cloudflare 资源

```bash
npm install
npx wrangler login

# 以下 wrangler 命令都在 worker/ 目录里跑，否则找不到 wrangler.toml
cd worker

# D1
npx wrangler d1 create ai_xmon
#   → 复制返回的 database_id，填进 worker/wrangler.toml 的 REPLACE_WITH_YOUR_D1_DATABASE_ID

# R2
npx wrangler r2 bucket create ai-xmon-media

# 生命周期：图片/封面 90 天自动清（视频另见 COST.md）
npx wrangler r2 bucket lifecycle add ai-xmon-media "media/" --expire-days 90

cd ..
```

## 2. 建表 + 灌账号

```bash
cd worker
npx wrangler d1 execute ai_xmon --remote --file=src/schema.sql
cd ..

# accounts.json → worker/seed-accounts.sql → D1
node scripts/gen-seed-sql.mjs

cd worker
npx wrangler d1 execute ai_xmon --remote --file=seed-accounts.sql

# 确认
npx wrangler d1 execute ai_xmon --remote --command \
  "SELECT tier, COUNT(*) n, shard FROM accounts GROUP BY tier, shard ORDER BY tier, shard"
cd ..
```

账号表 `config/accounts.json` 已有 176 个**经真实接口校验**的账号。要增删直接改它，然后重跑第 2 步。
换一批候选：改 `config/accounts.candidates.json`，跑 `node --use-env-proxy scripts/validate-accounts.mjs`（需代理）。

## 3. 本地先跑通（强烈建议，别跳过）

这一步不碰 Cloudflare，直接证明采集链路在你机器上是活的：

```powershell
# Windows PowerShell，走 Clash
$env:HTTPS_PROXY = "http://127.0.0.1:7897"
node --use-env-proxy scripts/dryrun.mjs --limit 10 --media 8 --since-mins 720
```

看到 `found>0`、`media: done=N failed=0`、`.local-run/bucket/media/...` 里有文件，就说明数据源、解析、下载、落盘全通。
（Node 24 必须加 `--use-env-proxy`，否则 `fetch` 不认 `HTTPS_PROXY`。）

## 4. 部署 5 个 Worker

```bash
node scripts/deploy.mjs
```

它会依次部署 `ai-xmon-0..3`（ROLE=discover，SHARD=0..3）和 `ai-xmon-media`（ROLE=media）。
每个都带 `* * * * *` cron——**5 个正好是免费版 cron 上限**，别再往上加。

验证：

```bash
curl https://ai-xmon-0.<你的子域>.workers.dev/health
```

返回 `{"ok":true, "accounts":176, "stale_accounts":0, ...}` 即正常。`ok:false` 且 `last_run` 超过 5 分钟说明 cron 没跑起来。

## 4.5 推到 GitHub

```bash
git init -b main
git add .
git commit -m "feat: AI 日报 X 实时监控采集（Worker 1 分钟发现 + Actions 日报）"
git remote add origin git@github.com:<你>/ai-xmon.git
git push -u origin main
```

推上去后 `deploy.yml` 会自动部署 5 个 Worker 并把账号同步进 D1。

## 5. GitHub Secrets

| Secret | 用途 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 部署 Worker + 日报查 D1（权限：Workers Scripts:Edit、D1:Edit、Account Settings:Read） |
| `CLOUDFLARE_ACCOUNT_ID` | 同上 |
| `CF_D1_DATABASE_ID` | 日报查 D1 |
| `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` | 你的大模型（OpenAI 兼容格式） |
| `HEALTH_URL` | `https://ai-xmon-0.<子域>.workers.dev/health` |

`LLM_BASE_URL` 例：`https://api.openai.com/v1`、`https://dashscope.aliyuncs.com/compatible-mode/v1`。
`LLM_MODEL` 例：`gpt-4o-mini`、`qwen-plus`。

## 6. 打开 workflow

- `deploy.yml`：push 到 `main` 自动部署（也可手动触发）
- `daily-report.yml`：每天 06:30 CST 出日报，结果 commit 到 `report/out/`
- `health.yml`：每 30 分钟查健康，断流自动开 issue

手动试一次日报：

```bash
node report/src/generate.mjs --date 2026-12-03        # 需 D1 三个环境变量
node report/src/generate.mjs --local --no-llm         # 不联网，用本地状态
```

## 7. 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| Worker 报 `1102` | 单次 CPU 超 10ms | 确认 `count=20` 未改大；冷启动别用大窗口（把 cron 的 `BUDGET` 调小到 24 先跑） |
| 大量 `subrequest` 超限 | 预算设太大 | `BUDGET` 保持 ≤48；加账号时加 `SHARDS`（但 cron 上限 5，见下） |
| 大量 429 | 短时并发太高 | 降 `CONCURRENCY`（`worker/src/poll.js`，默认 6）；确认没别的东西共用同一出口 IP |
| 某账号一直 404 | 改名/注销/被保护 | 看 `accounts.last_error`；`validate-accounts.mjs` 重跑一遍换掉 |
| `/health` 一直 503 | cron 未生效 | `npx wrangler deployments list` 看有没有 5 个脚本；确认 `wrangler.toml` 的 `[triggers]` 没被 `--var` 覆盖掉 |
| 想上 300 账号全 1 分钟 | 免费版 192 次/分钟不够 | 升 Cloudflare Paid（$5/月），`SHARDS=1`，`BUDGET=48` 不变，重跑 `deploy.mjs` |

## 8. 加账号的正确姿势

1. 改 `config/accounts.json`（官方大小写！`/statuses` 区分大小写）
2. `node scripts/gen-seed-sql.mjs`
3. `npx wrangler d1 execute ai_xmon --remote --file=worker/seed-accounts.sql`
4. 新账号的 `last_seen_ts=0`，首次轮询会自动回溯 30 分钟；想补更多历史用 `/2/profile/{h}/media`

**别把 `SHARDS` 加到 5。** 免费版 cron 上限是 5 个，而媒体排水已经占了一个；分片数超过 4 就得先砍掉 media worker 或升级付费。
