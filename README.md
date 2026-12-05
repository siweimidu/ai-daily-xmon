# AI 日报 · X 实时监控

> 监控 **355 个 AI 相关 X（Twitter）账号**，每分钟采集，自动翻译成中文，生成每日 AI 日报。
> 全程跑在 **Cloudflare Workers + GitHub Pages 免费额度**内，零服务器、零费用。

---

## 🔗 在线地址

| 页面 | 地址 | 说明 |
|---|---|---|
| **📰 今天的日报**（主页） | **https://siweimidu.github.io/ai-daily-xmon/** | 打开就是最新一期，39 个事件、带中文译文和配图 |
| ⚡ 实时快讯 | https://siweimidu.github.io/ai-daily-xmon/live.html | 官方发帖 1~2 分钟内可见，60 秒自动刷新 |
| 📋 原始推文 | https://siweimidu.github.io/ai-daily-xmon/raw.html | 当天全部推文，未筛选，可翻页核对 |
| 🀄 只看中文 | https://siweimidu.github.io/ai-daily-xmon/zh.html | 只显示有中文译文的推文 |
| 🗂 历史日报 | https://siweimidu.github.io/ai-daily-xmon/archive.html | 往期归档 |
| 📡 RSS 订阅 | https://siweimidu.github.io/ai-daily-xmon/feed.xml | 带图文的 RSS（Feedly / Inoreader / Reeder 可直接订阅） |
| 🤖 MCP 接口 | https://ai-xmon-0.352388732.workers.dev/mcp | AI 智能体读取本站数据的标准协议端点 |

> **主页就是今天的日报**，顶部有四个切换按钮：今天的日报 / 实时快讯 / 原始推文 / 只看中文。

---

## ✨ 功能

### 采集
- **355 个账号**，分四档轮询：S 档 1 分钟、A 档 3 分钟、B 档 6 分钟、C 档 15 分钟
- 5 个 Worker 分片并行，每片独立 cron，避开 Cloudflare 免费版 5 个 cron 槽位限制
- 数据源：FxTwitter API（主）+ X Syndication（备），204 空响应不消耗预算
- 图片 / 视频封面自动归档到 **Cloudflare R2**，超过 9GB 自动清理最旧对象

### 处理
- **关键词预筛**：76 个 AI 相关关键词 + 负面词表，A/B/C 档必须命中才进候选
- **每账号限流**：单账号每天最多贡献 6 条候选，防止高频搬运号刷屏
- **免过滤白名单**：官方号、爆料号（如 [@NFT_Chen](https://x.com/NFT_Chen)）全部收录
- **模型加工**：批量调用 LLM 做中文翻译、摘要、类目归类、重要度打分（1-5）
- **同类合并**：同型号 / 同产品的多条推文自动合并成一个事件
- **中国模型加权**：国产大模型发布在排序中权重翻倍

### 展示
- 日报页：目录导航、类目筛选、事件卡片、灯箱看图、RSS
- 实时页：服务端渲染，60 秒自刷新，不依赖 JS
- 全文中文翻译，原文可折叠对照

---

## 🏗 架构

```
┌─────────────────────────────────────────────────────────────┐
│  Cloudflare Workers（免费版）                                │
│                                                             │
│  ai-xmon-0 ─┐                                               │
│  ai-xmon-1 ─┤  每分钟 cron，各负责 1/5 账号                  │
│  ai-xmon-2 ─┤  → FxTwitter API → 预筛 → 写 D1               │
│  ai-xmon-3 ─┤  → 图片归档到 R2                              │
│  ai-xmon-4 ─┘                                               │
│                                                             │
│  ai-xmon-media   媒体下载 / R2 9GB 上限清理                  │
│                                                             │
│  /live  /raw  /mcp  /api/live   服务端渲染 + 标准协议        │
└─────────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────────────────────────┐
│  Cloudflare 账号 B（第二个账号，分摊 B/C 档）                 │
│  ai-xmon-b-0 / b-1 / b-2   每分钟 cron，202 个 B/C 账号      │
│  D1: ai-xmon-b   R2: ai-xmon-media-b                        │
└─────────────────────────────────────────────────────────────┘
              │                          │
              ▼                          ▼
      ┌───────────────┐          ┌──────────────┐
      │  D1 数据库     │          │  R2 对象存储  │
      │  账号/推文/队列 │          │  图片/视频    │
      └───────────────┘          └──────────────┘
              │
              ▼
┌─────────────────────────────────────────────────────────────┐
│  GitHub Actions（公开仓库，免费不限量）                       │
│                                                             │
│  daily-report.yml   每天 06:30 CST 生成日报                  │
│  pages.yml          构建并发布 GitHub Pages                  │
│  flash.yml          官方发帖 → 建 issue 推送通知             │
│  usage-guard.yml    额度监控与降级                           │
│  health.yml         断流检测与补跑                           │
└─────────────────────────────────────────────────────────────┘
```

---

## 📊 数据

| 指标 | 数值 |
|---|---|
| 监控账号 | 355 个（S 51 / A 102 / B 114 / C 88） |
| 日均入库推文 | 800 ~ 1800 条 |
| 日均生成事件 | 30 ~ 40 个 |
| 单期 token 消耗 | 约 4 万 tokens |
| 每次采集延迟 | 官方号 20 ~ 90 秒 |

---

## 🤖 MCP 接口（给 AI 智能体用）

标准 **Model Context Protocol**，Streamable HTTP 传输，JSON-RPC 2.0。

**端点**：`https://ai-xmon-0.352388732.workers.dev/mcp`

在 Claude Desktop / Cursor / Cline 等支持 MCP 的客户端里添加这个 URL 即可。

### 可用工具

| 工具 | 说明 |
|---|---|
| `get_daily_report` | 取某天的日报：事件标题、重要度、类目、中文摘要、配图、原文链接 |
| `search_tweets` | 全文搜索推文（中英文），返回原文 + 译文 + 配图 |
| `get_account_timeline` | 某账号最近的推文 |
| `get_live` | 实时快讯流（官方号 + 爆料号 + 关键词命中） |
| `list_accounts` | 355 个监控账号列表，可按 S/A/B/C 档过滤 |
| `get_collection_stats` | 某天的采集统计：转发/回复/引用/带图数、档位分布、发帖最多账号 |

### 调用示例

```bash
curl -X POST https://ai-xmon-0.352388732.workers.dev/mcp \
  -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"search_tweets","arguments":{"query":"Qwen","days":3,"limit":10}}}'
```

---

## 📡 RSS

**https://siweimidu.github.io/ai-daily-xmon/feed.xml**

每条事件包含：

- `<description>` 纯文本摘要
- `<content:encoded>` HTML 全文，含 `<img>` 标签
- `<enclosure>` 首图（Feedly / Inoreader 显示缩略图）
- `<media:content>` 每张配图（Media RSS）
- `<pubDate>` 发布时间

每期日报还有独立的 RSS：`https://siweimidu.github.io/ai-daily-xmon/2026-12-05.xml`

---

## 🛡 免费额度护栏

项目严格控制在 Cloudflare 免费额度内运行：

| 服务 | 免费额度 | 当前用法 | 超限后果 |
|---|---|---|---|
| Cloudflare D1 | **500 万行读 / 10 万行写 / 天 × 2 个账号 = 1000 万行读** | 见 `/health` 的 meter | **报错，不扣费** |
| Cloudflare Workers | 10 万请求 / 天 × 2 个账号 | ~6000 次 | 限流，不扣费 |
| Cloudflare R2 | **10 GB × 2 个账号 = 20 GB** | 0.9 GB + 少量 | **唯一可能计费的项** |
| GitHub Actions | 公开仓库免费不限 | — | 无 |

### 双账号分摊

| 账号 | 负责 | 资源 |
|---|---|---|
| 账号 A（主） | **S + A 档**（官方号、高管、研究员，共 153 个） | D1 `ai_xmon` + R2 `ai-xmon-media` + 5 个 Worker |
| 账号 B（副） | **B + C 档**（媒体、爆料、高频搬运，共 202 个） | D1 `ai-xmon-b` + R2 `ai-xmon-media-b` + 3 个 Worker |

- 所有官方号 / 爆料号都在账号 A，所以**实时页只读账号 A 就能覆盖全部重要信息**
- 日报生成时**合并两个库去重**，一篇报覆盖全部 355 个账号
- 采集负载分摊后，每个账号的 D1 读额度压力减半

### 三层护栏

1. **实时记账**：每次 D1 查询用返回的 `meta.rows_read` 累计，每分钟落盘一次
2. **70% 软线**：停掉所有重查询，页面走 Cache API 缓存
3. **85% 硬线**：所有查 D1 的页面直接返回说明页，绝不打爆
4. **额外**：`usage-guard.yml` 每 3 小时按增量速率推算全天，自动降级采集档位

额度每天 **UTC 00:00（北京 08:00）** 重置，自动恢复。

---

## 🚀 自己部署

### 前置
- Cloudflare 账号（免费）
- GitHub 账号
- 一个 LLM API（任意 OpenAI 兼容接口）

### 步骤

```bash
git clone https://github.com/siweimidu/ai-daily-xmon.git
cd ai-daily-xmon
npm install

# 1) 建 D1 和 R2
npx wrangler d1 create ai-xmon
npx wrangler r2 bucket create ai-xmon-media

# 2) 初始化表结构
npx wrangler d1 execute ai-xmon --file=worker/schema.sql --remote
npx wrangler d1 execute ai-xmon --file=worker/seed-accounts.sql --remote

# 3) 配环境变量（wrangler.toml 里的 database_id 改成你自己的）
export CLOUDFLARE_API_TOKEN=...
export RUN_TOKEN=...
node scripts/deploy.mjs

# 4) 配 GitHub Secrets
#    CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID / CF_D1_DATABASE_ID
#    RUN_TOKEN / MEDIA_URL / GH_DISPATCH_TOKEN / GH_REPO
#    LLM_POOL_JSON（LLM 密钥池）
```

### 本地跑日报

```bash
export CF_ACCOUNT_ID=... CF_D1_DATABASE_ID=... CF_API_TOKEN=...
export LLM_POOL_JSON="$(cat .llm-pool-final.json)"
node report/src/generate.mjs --date 2026-12-05
node scripts/build-pages.mjs   # 输出到 _site/
```

---

## 📁 目录结构

```
worker/
  src/
    index.js        入口：cron、/live、/raw、/mcp、/health、/storage
    poll.js         轮询分片逻辑、快讯派发、翻译
    d1-store.js     D1 读写（所有查询自动计入额度护栏）
    normalize.js    推文标准化、媒体挑选
    sources.js      FxTwitter / Syndication 数据源
    archive.js      R2 归档、9GB 上限清理
    alerts.js       官方号白名单、快讯规则
    translate.js    推文翻译
    live-page.js    实时页服务端渲染
    raw-page.js     原始推文列表渲染
    mcp.js          MCP 服务端（6 个工具）
    guard.js        读额度护栏（记账 + 双阈值拦截）
    schema.sql      表结构
  seed-accounts.sql 355 个账号种子数据

report/src/generate.mjs   日报生成（预筛 → LLM → 聚类 → 渲染 HTML/MD/RSS）

scripts/
  deploy.mjs          部署 6 个 Worker
  build-pages.mjs     构建 GitHub Pages
  usage-guard.mjs     额度监控
  backfill-zh.mjs     补翻译
  gen-seed-sql.mjs    生成账号种子 SQL
  test-poll.mjs       单元测试

docs/
  ARCHITECTURE.md   架构说明
  COST.md           成本与额度
  QUOTA-POLICY.md   额度护栏策略
  FLASH-ALERTS.md   即时快讯链路
  STATUS.md         当前状态
```

---

## 🧪 测试

```bash
node scripts/test-poll.mjs      # 15 项单元测试
node scripts/coverage-check.mjs # 覆盖率检查
```

---

## 📄 License

MIT

---

## ?? B վ�ö����ۣ�������Դ��

> **��λ��������Դ����������·��** �������� 356 �� X �˺ŵ�ʵʱ�ɼ���

- **Ƶ��**��ÿ������ ���� ����ʱ�� **10:00** �� **16:00**
- **��Դ**��30 �� AI �ձ��� UP ��������Ƶ���ö�����
- **����**��ץȡ �� �˶��Ƿ������� �� �� X ��ƥ��ԭ��/��ͼ �� ���뵱���ձ��ġ���Ѷ����Ŀ
- **��Ҫ��**���� X �¼�ͬ����ͷ����˾ֱ�Ӹ� 5 �֣�
- **Cookie ʧЧ**���Զ���������ģʽ�����߶�ʧ��ʱ�� incident issue ���Ѹ��� BILI_COOKIE
- **����**��skills/bili-pins/�����ܣ�+ scripts/bili-run.mjs����������+ scripts/bili-pins.mjs��ƥ�䣩+ scripts/merge-bili.mjs���� token �ϲ���
