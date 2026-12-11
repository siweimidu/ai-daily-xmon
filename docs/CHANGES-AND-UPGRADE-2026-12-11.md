# ai-daily-xmon 改造说明与原理/升级方案（2026-12-11）

> 本文对应这次的三件事：①删掉「原始推文」「只看中文」两页及其代码逻辑；②让「实时快讯」像日报一样全部翻译成中文；③讲清这个网站的原理和可升级方向。

---

## 一、这次改了什么

### 1. 删除「原始推文（raw）」「只看中文（zh）」两个页面

这两页不是独立文件，而是 Worker 动态渲染 + GitHub Pages 上的 iframe 包装页。涉及的点全部清掉了：

| 位置 | 改动 |
|---|---|
| `scripts/build-pages.mjs` | 导航去掉「原始推文/只看中文」；`frames` 里删掉 raw.html、zh.html 两个包装页，只保留 live.html |
| `worker/src/index.js` | 删 `/raw` 路由；HEAVY 集合、cacheable 判断去掉 `/raw`；去掉 `renderRawPage` 引用 |
| `worker/src/raw-page.js` | **整文件删除** |
| `worker/src/d1-store.js` | 删 `rawTweets()` 方法（原本只给 /raw 用） |
| `worker/src/live-page.js` | 删顶部「全部原始」tab |
| `web/agent.html` | 导航去掉两页链接 |
| `report/src/generate.mjs` | 每日日报顶部导航去掉两页；底部「查看全部 N 条原始推文→」链接去掉 |
| `report/out/*.html`（历史日报） | 批量剥离两页导航和「原始推文」链接，避免线上旧页面 404 死链 |
| `README.md` | 同步删掉两页说明 |

结果：线上不再有 `/raw`、`/raw?f=zh`、`raw.html`、`zh.html`，导航只剩 今天的日报 / 实时快讯 / B站快讯 / Agent 接入 / RSS / 历史日报。

### 2. 实时快讯「全部翻译成中文」

原来的实时快讯大量是英文原文（你看到的 @googleresearch、@tencentcloud 英文就是证据）。原因有三个（见第三节），这次一起修：

- `worker/src/translate.js`：翻译提示词换成「翻译引擎」强约束（防止模型把推文当聊天来回答）；**输出必须含中文才采纳**，否则判失败不落库。
- `worker/src/poll.js`：把实时翻译范围从「仅官方号」放宽到「官方号 + 命中 AI 关键词」，且包了 try/catch，翻译失败绝不影响采集。
- `scripts/deploy-b.mjs`：给第二个 Cloudflare 账号（账号 B，实时快讯就是它供的）补上 **LLM 密钥** 和 **KEYWORDS 关键词**（原来这俩都没传，B 的 Worker 根本不会翻译、也不判关键词）。
- `.github/workflows/deploy.yml`：部署时把 `LLM_API_KEY / LLM_BASE_URL / LLM_MODEL` 传给两个账号的 Worker（原来 CI 里根本没传，等于线上 Worker 一直没翻译能力）。
- **新增 `scripts/translate-recent.mjs` + `.github/workflows/translate.yml`**：每 10 分钟跑一次，把「会进实时快讯」的近期推文（官方号或命中关键词、还没有中文的）批量翻译后写回两个 D1 库。它按 `google(gemini) → groq → agnes` 多模型兜底，输出必须含中文才采纳——这既补历史英文，也兜住 Worker 实时翻译漏掉的。

一句话：**新推文由 Worker 实时翻（约 1 分钟内），历史/漏掉的由定时任务每 10 分钟补，全流程用能真正翻译的模型，译文和日报同源。**

---

## 二、这个网站的原理

### 2.1 为什么不用「GitHub Actions 每分钟跑」

GitHub Actions 的定时最小 5 分钟，高峰期还常延迟 10–30 分钟，做不到「实时」。所以拆成两块：

- **Cloudflare Workers（1 分钟级发现）**：免费版 cron 精确到 1 分钟，但每次调用只有 10ms CPU、50 个子请求，全账号最多 5 个 cron。
- **GitHub Actions（每天出日报 + 部署 + 健康检查）**。

### 2.2 整体数据流

```
355 个 AI 账号
   │  每 1 分钟：Cloudflare Worker（分片）抓 FxTwitter 接口
   ▼
D1 数据库（tweets / accounts / media 等表）
   │                         ╲
   │ 实时路径                  ╲ 每日路径
   ▼                          ▼
/live（Worker 服务端渲染）     GitHub Actions 日报（LLM 翻译/摘要/评分/聚类 → report/out/*.html）
   │                          │
   ▼                          ▼
浏览器（60 秒自动刷新）        GitHub Pages 静态托管（siweimidu.github.io/ai-daily-xmon/）
```

### 2.3 它是怎么「爬」X（推特）的

不登录、不用 X 官方 API、不花 X 的钱。核心是第三方镜像接口 **FxTwitter**：

- `GET /2/profile/{handle}/statuses?since=<unix>&count=20`
  - 有更新 → `200` + JSON（推文列表）
  - 没更新 → `204` + 0 字节（绝大多数轮询走这条，几乎不耗 CPU，才塞得进免费版 10ms）
  - 缺 User-Agent → 401；限流约 1000 次/分钟/IP。
- 兜底：`syndication.twitter.com/srv/timeline-profile`（高频会 429，只做末位低频兜底）。
- 媒体：图片/视频地址在推文里，Worker 挑质量（S 档存原图、其余存 1024px）落到 R2，再通过 Worker 做图片代理（国内直连 pbs.twimg.com 打不开）。

**分档轮询**（`TIER_INTERVAL_MIN`）：S=1 分钟、A=3、B=6、C=15。用相位错开（`inThisMinute`）避免同一档账号挤在同一分钟被一起摸。355 账号按配比约 105 次/分钟，分片摊到多个 Worker。

**分片 + 双账号**（免费额度限制）：
- 账号 A：4 个发现分片 + 1 个媒体 Worker（S/A 档账号，约 153 个）。
- 账号 B：3 个发现分片（B/C 档账号，约 202 个）。**实时快讯页由账号 B 的 `/live` 提供**。
- 每个 Worker 每分钟拉自己分片里「到期」的账号；新推文才写库（幂等）。

### 2.4 实时快讯（/live）是怎么来的

它不是前端 fetch 拼的，而是 **Worker 服务端直接渲染 HTML**：

1. 每分钟 cron 采集 → 新推文写入 D1。
2. 打开 `/live` 时，Worker 从 D1 `recentForLive` 取最近 60 条，筛出 **「官方号 或 命中 AI 关键词」** 的前 30 条。
3. 每条若有中文译文 `zh` 就显示中文、原文折叠；没有就显示英文原文。
4. 页面 `<meta refresh 60>` 每 60 秒自动刷新；Worker 端缓存 90 秒。

所以「实时快讯不翻译」= 这一串里 `zh` 字段大量为空。

### 2.5 日报是怎么来的

`daily-report.yml`（GitHub Actions）从两个 D1 库取当天推文 → 规则初筛 → LLM 做翻译/摘要/评分/聚类/跨期去重 → 生成 `report/out/*.html|json|xml` → 提交 → 触发 `pages.yml` 发布。日报里的中文是「事件级」翻译，质量高、带摘要，这正是你要「跟日报一样」的基准。

---

## 三、为什么之前实时快讯基本没中文（三个真实原因）

1. **账号 B 的 Worker 根本没有 LLM 密钥。** `deploy-b.mjs` 只传了采集参数，没传 `LLM_KEY`；`deploy.yml` 也没把 LLM 密钥给部署步骤。B 是实时快讯的提供者 → 它压根没翻译能力。
2. **用的翻译模型「不会翻译」。** 之前 Worker 翻译指向的是 `agnes-3.0-flash`。实测它面对推文常常不翻译，而是**用英文反问/闲聊**（例如把「OpenAI 发布新模型」当成假新闻来澄清）。等于就算有 key，也在往库里写英文废话。
3. **覆盖范围太窄。** Worker 实时翻译只翻「官方号」；日报只把它**选中的那几十条事件**的译文写回库；B 库又因为没传 `KEYWORDS`，`keyword_hit` 恒为 0，非官方号的 AI 新闻根本进不了实时页。三者叠加 → 大量英文。

> 实测结论（本次验证）：`google/gemini-3.1-flash-lite` 翻译中文质量最好；`groq` 当前返回 403（作兜底）；`agnes-3.0-flash` 在 Node 直连下也能翻、但偶发不翻，所以放在最后兜底并要求「必须含中文才采纳」。

---

## 四、升级方案（按性价比排序，讲清取舍）

### A. 立即可做、低成本

1. **翻译做多模型兜底 + 中文校验**（本次已做）：谁翻出中文用谁，避免被单个坏模型拖死。
2. **翻译彻底移出采集热路径**：现在 Worker 采集和翻译分离（翻译在独立定时任务），采集永不因翻译报错而中断。若你想要「秒级」而非 10 分钟，把翻译做成 **账号 B 上一个独立 Worker（它还有空闲 cron 槽）**，每分钟只做翻译，单独一份 50 子请求额度，绝不和采集抢额度。
3. **实时页做重要度排序/高亮**：日报里已有 LLM 评分（importance 1–5），把它也写回 tweets，实时页按分数把「大新闻」置顶/高亮，而不是纯时间倒序。

### B. 中期的结构性优化

4. **修掉 A/B 双账号的割裂（这是当前最容易被忽略的坑）**：实时页只读账号 B 的库，而 S/A 档头部账号（OpenAI、Anthropic、Google 等）在账号 A。也就是说**最该看的头部账号，实时页反而可能看不到**。方案：
   - 短期：实时页聚合两个库（一次渲染并发查 A+B，合并后排序）；
   - 长期：账号若升级 Cloudflare 付费（$5/月，Worker 无 10ms/50 限制），可以把 355 账号并到单账号单库，架构立刻简单，实时页也完整。
5. **换掉/兜住第三方通道**：FxTwitter 是免费第三方，改版就断（`health.yml` 会开 issue 提醒）。可以：加 X 官方 API（Basic $200/月）做付费兜底；或维护 nitter 多实例池；或在 `sources.js` 加第二适配器做多源。
6. **定时任务不够准时**：GitHub 的 cron 会延迟。翻译若要稳定低延迟，用独立 Cloudflare Worker cron（精确 1 分钟）；GitHub 只留日报这种「每天一次、慢点无所谓」的活。

### C. 长期产品化

7. **去重与聚类前置**：把日报的跨期去重/事件聚类逻辑也用到近实时，实时页按「事件」聚合（一条事件下挂多个来源），而不是一条条推文刷屏。
8. **前端增强**：分类筛选（发布/融资/研究/产品/生态/观点/爆料）、关键词搜索、按公司看、SSE 真·推送替代 60 秒刷新。
9. **可靠性/成本监控**：现有 usage-guard 已按 D1 读写降级；可再加「翻译积压量」「每模型成功率」两个指标，坏模型自动熔断。

### 成本现状

- Cloudflare Workers/D1/R2 + 私有→现为公开 GitHub 仓库的 Actions，**月成本≈¥0**（不含你自己的 LLM Key）。
- 唯一有扣费风险的是 R2 存储（超 10GB 才开始计费，已有容量护栏）。
- 若上量：Cloudflare 付费 $5/月 解决 Worker 限制；X 官方 API 视套餐另计。

---

## 五、这次改动的验证

- `node --check` 全部改动文件：0 语法错误。
- `node scripts/test-poll.mjs`：15 项纯函数自检全过。
- 本地跑 `scripts/build-pages.mjs` 构建 `_site`：确认 **raw.html / zh.html 已不存在**，`live.html` 正常、导航无残留链接，历史日报页无「原始推文」死链。
- 翻译实测（Node 直连代理）：gemini 三条样本文本均正确输出简体中文，CJK 校验通过。

> 线上生效需要把这份改动 push 到 `main`：会自动触发 `deploy.yml`（重部署 5+3 个 Worker）和 `pages.yml`（重建静态站）。**是否现在推送部署，等你确认。**
