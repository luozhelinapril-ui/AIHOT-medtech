Reality version: W19 | Last verified: 2026-12-22 by Codex

# 变更记录

## W15–W19 工作日三段式日报

生产排期接入专科预处理、核验、公众号草稿和反馈。自 12 月 23 日起分为综合动态、专科信息和快讯，开篇显示工作日专科排班。预筛可识别 FDA 英文全称。主要改动位于 config/production.json、专科判断与编排、根目录调度及公众号渲染。回归检查使用 npm test 和 npm run specialty:check。运行数据由部署环境保存。

## W14.1 定时器修复（2026-12-20）

- 目标为避免无效 XML 和重载时额外执行。
- ops/install-launchd.sh 转义命令、校验临时文件后替换并关闭 RunAtLoad，docs/ARCHITECTURE.md 同步说明。
- 验证用 zsh -n、plutil -lint 和隔离模拟检查标签、命令及 1800 秒间隔。已有数据不变。

## W14 专科与 general 共存（2026-12-20）

- 目标是合入专科②及事实核验，同时保留 general 的生产行为。
- 根目录只改 `package.json` 的专科命令、README 和项目文档。把专科运行代码、配置、提示词、依赖锁及离线检查放在 `specialty/`。两版使用相同的 Flash 模型、推理设置和估算单价。专科可识别旧核验记录和扣费未决请求。
- 本地验证包括两版类型检查、`npm test`、`npm run specialty:check`、12 月 14–18 日回放与故障恢复。详见[专科验收](../specialty/docs/CURRENT_PHASE.md)。
- general 现有文件、预算、调度、备份范围与外发流程不变。专科历史运行文件留在独立的本机备份中，恢复方法见[专科使用说明](../specialty/README.md)。正式出刊前先恢复历史，保留去重和预算连续性。

## W13 工作日出刊与周一合刊

- 目标和改动：周末只采集、评分，工作日出刊。首次周一从 11 月 20 日实际出刊接续。
- 文件：selection/publish 配置、run 和 time、compose 的范围与去重、brief、运行文档，以及 Hermes 的草稿提醒脚本。
- 验证：本地测试、类型检查和无模型只读编排。模拟周一延迟出刊，周六草稿 9 条、周日草稿 2 条均进入模拟刊。
- 数据影响：保留原草稿与归档，正式编排时沿用既有写入流程。
