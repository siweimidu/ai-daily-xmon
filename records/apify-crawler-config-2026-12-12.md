# Apify 爬虫配置记录（2026-12-12）

## 1) X 账号爬虫（366 个账号）
- Actor: apidojo/tweet-scraper  id=`61RPP7dywgiy0JPD0`
- 输入：twitterHandles = `config/x-accounts-merged.json` 的 366 个 handle（已保存）
- 说明：startUrls/searchTerms 置空，仅按 handle 抓最新推文

## 2) B站置顶评论爬虫（30 个 UP）
- Actor: lofomachines/bilibili-scraper  id=`lco853OL00H0dirw0`（便宜：约 $4.5/1000 结果，按档位更低）
- 输入：mode=videos, startUrls=`https://space.bilibili.com/{mid}`（`config/bili-ups.json` 的 30 个 UP）, getComments=true, commentsSort=top（置顶）, maxCommentsPerVideo=10, maxItems=300
- 已保存。
