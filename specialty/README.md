# AIHOT-MedTech 专科日报

北京时间 2026-12-23 起，根目录 tick 按综合动态、当日专科和快讯编排，08:00 截稿。公众号概览框以小字展示工作日专科排班。下文保留旧版独立运行说明。


面向器械行业从业者的海外外科器械日报。工作日按专科轮换，北京 08:00 截稿。全球要闻看过去 24 小时，周一看 72 小时，专科看过去 7 天。

专科日报默认采用 **② 深度版**。手机读 `reader.txt`，每日目标 5–7 条、标题和正文共 500–800 字。头条用短段讲清结果及局限，其他消息简述主要变化。每条核对原文，缺证据时少发。点开单期 Markdown 可查来源，`reader.html` 保留全文和器械安全。仍在本地试刊，保留 general 和现有调度。

- 架构：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 决策记录：[docs/DECISIONS.md](docs/DECISIONS.md)
- 待办与扩展：[docs/TODO.md](docs/TODO.md)
- 当前阶段：[docs/CURRENT_PHASE.md](docs/CURRENT_PHASE.md)
- 给编码 agent 的约定：[AGENTS.md](AGENTS.md)

## 在仓库根目录运行

使用 Node.js 24。根目录的 `.env` 供联网判断使用，专科不需要第二份密钥。首次安装会按专科依赖锁安装原有的 XML 解析器和开发工具，general 的依赖保持原样。配置校验和离线检查不访问模型。

```bash
npm run specialty:setup
npm run specialty:check
npm run specialty -- validate
```

手动试刊用 `npm run --silent specialty:daily`。这会联网采集、判断并计费，工作日输出读者版，周末只采集和判断。专科只写入 `specialty/`。命令行指定的 `--snapshot`、`--baseline` 按调用位置解析。子目录内的历史调试指令以 `specialty/` 为当前目录，联网时优先用根目录入口。

## 历史回放

使用 `npm run --silent specialty -- replay --week YYYY-MM-DD --snapshot PATH --text` 回放本地快照。周日期填周一。试刊记录、原始材料、预算和缓存只保存在运行环境中。

本项目参考了 [AIHOT](https://github.com/KKKKhazix/AIHOT)（MIT 许可）的判断方法，搬用的代码片段会保留原出处与许可声明。
