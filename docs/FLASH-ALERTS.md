# 官方发帖 5 分钟内通知（Flash Alerts）

## 为什么不能靠 GitHub 的定时任务

| 通道 | 最小粒度 | 实测表现 |
|---|---|---|
| GitHub Actions `schedule` | 5 分钟 | **本仓库跑了一周，0 次触发**（daily-report / health 都只有手动记录） |
| Cloudflare Worker Cron | **1 分钟** | 稳定每分钟触发，实测 5 个分片各 30 次/30 分钟 |

所以「5 分钟内」只能由 Worker 保证，GitHub 只负责**通知投递**。

## 链路

```
Cloudflare Worker（每分钟轮询 355 个账号）
  ↓ 发现新推文，且命中快讯规则
POST https://api.github.com/repos/{owner}/{repo}/dispatches
   event_type = "flash", client_payload = { tweet: {...} }
  ↓
.github/workflows/flash.yml（repository_dispatch 触发，实测 7 秒完成）
  ↓ 以 github-actions[bot] 身份建 issue
GitHub Issue（label: flash）
  ↓
GitHub 通知（邮件 / 手机客户端 / 网页通知）
```

**关键点：issue 必须由 `github-actions[bot]` 建。**
如果用用户的 PAT 直接建 issue，作者就是用户本人，GitHub 不会给自己的操作推通知（实测确认：#2 作者是 siweimidu，#3 作者是 github-actions[bot]）。

## 快讯规则（`worker/src/alerts.js`）

只推送「官方号 + 模型/产品发布」，避免刷屏：

1. **账号必须在 `ALERT_HANDLES` 白名单**（约 40 个）
   - 中国：DeepSeek、千问/Qwen、Kimi、智谱、MiniMax、阶跃、百度、腾讯混元、字节 Seed、OpenBMB、蚂蚁 Ling、智源、生数、美团 LongCat、可灵、Manus…
   - 国际：OpenAI、Anthropic、Google DeepMind、Meta、微软、NVIDIA、Mistral、HuggingFace、xAI、Cohere、Perplexity
2. **正文必须同时命中**发布动词（发布/开源/上线/release/launch/introducing…）和产品名词（模型/参数/权重/context/model/agent…）
3. **排除**：转发、会议通知（出席/演讲/DevCon/招聘）

**实测触发量：近 24 小时 1878 条推文中命中 13 条（0.5 条/小时）**，全部是真实发布（MiniMax M4、腾讯混元、Qwen API、Mistral Crashtral、OpenBMB MiniCPM5、百度 PaddleOCR…）。

## 延迟

```
S 档账号 1 分钟轮询 → 检测 60~90 秒
repo_dispatch + workflow 启动 → 约 10~30 秒
issue 创建 → 立刻
合计：通常 1~2 分钟，最坏 < 5 分钟
```

## 你需要做的设置（一次性）

GitHub 的 issue 通知默认只发给「关注这个仓库的人」：

1. 打开 https://github.com/siweimidu/ai-daily-xmon
2. 右上角 **Watch** → 选 **All Activity**（或至少 Issues）
3. 头像 → **Settings → Notifications** → 确认 `Email` 和 `Web and Mobile` 都开着

之后每条快讯都会以邮件 + 手机推送的形式到达。

## 运维

```bash
# 查看最近的快讯 issue
gh issue list --repo siweimidu/ai-daily-xmon --label flash

# 手动测试（会真的发一条 issue）
curl "https://ai-xmon-0.352388732.workers.dev/alert-test?token=<RUN_TOKEN>&id=<推文ID>"

# 看有哪些未推送的候选
curl "https://ai-xmon-0.352388732.workers.dev/alert-test?token=<RUN_TOKEN>"
```

## 与日报的关系

- **快讯**：秒级/分钟级，一条一发，走 issue
- **日报**：每天 06:30 CST，汇总当天所有事件，走 Pages

两者共用同一套采集数据（D1），互不干扰。
