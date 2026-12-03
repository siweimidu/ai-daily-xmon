# 上游项目分析：justlovemaki/CloudFlare-AI-Insight-Daily

> 1827 stars · JavaScript · Cloudflare Workers
> 我们的 `ai-daily` Worker 就是它的旧后端；现在被本项目 `ai-daily-xmon` 取代。

## 一、它的结构（读源码得到，不是猜的）

```
src/
├── dataSources/          11 个数据源适配器
│   ├── aibase.js         AIBase 资讯
│   ├── github-trending.js GitHub 趋势
│   ├── huggingface-papers.js  HF 论文
│   ├── jiqizhixin.js     机器之心
│   ├── xinzhiyuan.js     新智元
│   ├── qbit.js           量子位
│   ├── xiaohu.js         小红书
│   ├── reddit.js         Reddit
│   ├── twitter.js        Twitter
│   ├── papers.js         arXiv 论文
│   └── newsAggregator.js 新闻聚合
├── prompt/               4 段式提示词
│   ├── summarizationPromptStepOne.js  单条摘要
│   ├── summarizationPromptStepTwo.js  合并
│   ├── dailyAnalysisPrompt.js         深度分析
│   └── podcastFormattingPrompt.js     播客稿
├── handlers/
│   ├── genAIContent.js   内容生成（23KB，核心）
│   ├── genAIDailyPage.js 页面渲染
│   ├── commitToGitHub.js 提交到仓库
│   └── writeRssData.js   RSS 输出
└── htmlGenerators.js     35KB 的 HTML 生成器
```

## 二、值得抄的 6 个设计

### 1. 多源聚合，而不是单押 X
它接了 11 个源，其中**中文源占了 4 个**（机器之心、新智元、量子位、小红书）。
我们的项目只有 X，中文 AI 圈的信息其实大量在公众号/中文站，这是明显短板。

### 2. 分步摘要，而不是一次性喂完
它的流程是 Step One（单条摘要）→ Step Two（合并）→ 最终稿。
好处是每步 token 可控、错误可定位、长文不会丢信息。
我们现在是单步批处理，遇到超长推文会被截断。

### 3. 今日摘要（Daily Analysis）
不是罗列条目，而是以「资深 AI 分析师」视角写趋势判断。
**已采纳**：见 `makeDigest()`，输出 150–220 字，关键词加粗。

### 4. 播客稿生成
`podcastFormattingPrompt.js` 把日报改写成口语化播客脚本，带固定开场/结尾。
适合二次分发到小宇宙/播客平台。

### 5. RSS 输出
`writeRssData.js` 每天产出一份 RSS，可以订阅。
**已采纳**：见 `renderRss()` + `build-pages.mjs` 的汇总 feed。

### 6. 页面有导航结构
`htmlGenerators.js` 里的页面带侧栏、分类、锚点。
**已采纳**：见新版 `renderHtml()`，左侧固定目录 + 顶部分类筛选 + 锚点高亮。

## 三、还没做、但值得做的

| 项 | 价值 | 成本 |
|---|---|---|
| 接入中文 AI 媒体（机器之心/新智元/量子位） | 高——补上中文信息盲区 | 中（要处理反爬/格式） |
| HuggingFace Papers / arXiv 每日榜单 | 高——研究向内容 X 上覆盖不全 | 低（有公开 API） |
| 播客稿输出 | 中——多一种分发形态 | 低（一次 LLM 调用） |
| 分步摘要（长推文/thread） | 中——提升长内容质量 | 中 |

## 四、它不如我们的地方

| 维度 | 上游 | 本项目 |
|---|---|---|
| 时效 | 每天 1 次（00:00 UTC） | **每分钟**轮询 355 个账号 |
| 素材粒度 | 只有摘要文本 | 原文 + 图片原图 + 视频 + 封面，全部归档 R2 |
| 数据源稳定性 | 抓取别人的页面，易失效 | 走 FxTwitter 结构化接口 |
| 可追溯 | 摘要即全部 | 每条都能回到原始推文和媒体 |
| 成本 | 单 Worker + KV | 5 Worker + D1 + R2，仍在免费额度内 |

结论：上游强在**多源覆盖和内容加工深度**，我们强在**实时性和素材完整度**。
正确的做法是把它的「多源 + 深加工」接进来，而不是换掉我们的采集层。

## 五、本项目已落地的改动清单

1. `makeDigest()` —— 今日摘要，150–220 字，加粗关键词
2. `renderRss()` —— 每天一份 RSS，另有 `feed.xml` 汇总最近 10 期
3. `renderHtml()` 重写 —— 左侧固定目录（按分类分组）、顶部筛选 chips、锚点滚动高亮、回到顶部
4. `build-pages.mjs` —— 首页显示每期摘要预览 + RSS 订阅入口
5. LLM 密钥池 —— 30 个 provider 轮询，单点失败自动切换
