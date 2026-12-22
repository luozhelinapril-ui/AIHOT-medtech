# AIHOT-MedTech

北京时间 2026-12-23 起，[工作日日报](specialty/README.md) 按综合动态、专科信息、快讯三段出刊。00:00 和 07:30 后各预处理一次，08:00 截稿后自动放公众号草稿，09:00 人工确认群发。周末只采集和判断。general 保留作回退。

首次安装运行 `npm run specialty:setup`，再运行 `npm run specialty:check`。正式调度用 `npm run tick`。手动 `npm run daily` 在截稿前只准备，截稿后出刊，不投递。两者都可能调用模型。查看当日进度用 `npm run status`，草稿预览用 `npm run publish -- --dry-run`。

- 架构：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 决策记录：[docs/DECISIONS.md](docs/DECISIONS.md)
- 变更记录（每一波改了什么）：[docs/CHANGELOG.md](docs/CHANGELOG.md)
- 待办与扩展：[docs/TODO.md](docs/TODO.md)
- 当前阶段：[docs/CURRENT_PHASE.md](docs/CURRENT_PHASE.md)
- 给编码 agent 的约定：[AGENTS.md](AGENTS.md)

公开仓库提供可运行的两版源码、配置、测试和使用说明。原始资料、已生成刊物、邮件和反馈记录、凭据、预算及缓存由各部署环境保管。

## 第一次运行

```bash
node -v                    # 需要 24 以上
npm install --ignore-scripts
cp -n .env.example .env       # 然后在 .env 里填 DEEPSEEK_API_KEY
npm run check:network      # 检查 GitHub、模型服务和每个信源能不能连上
npm run models:list        # 核对 DeepSeek 账号可用的模型名（config/models.json 用的是 deepseek-flash）
npm test                   # 离线测试，不访问任何外部服务
npm run daily              # 立即跑一期：采集 → 判断 → 编排
```

生成的日报：
- `daily-feed/2026/2026-10-26.md`：公众号版
- `daily-feed/2026/2026-10-26.json`：结构化正本
- `daily-feed/internal/2026-10-26.md`：内部版（分数、差一点入选、信源健康、企业器械试验、模型用量）

## 每天自动运行

```bash
zsh ops/install-launchd.sh             # 安装：每 30 分钟运行一次 npm run tick
zsh ops/install-launchd.sh uninstall   # 卸载
```

`tick` 每 2 小时采集并判断一轮；工作日北京时间 08:00 截稿后编排。公开版忽略运行数据，备份需在本机单独管理。每次运行都记在 `data/runs/`，用 `npm run doctor` 查看。

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run status` | 今天这期出了没有、上次采集时间、待判断条数、模型用量 |
| `npm run email -- --dry-run` | 生成邮件预览；去掉 `--dry-run` 立即发到邮箱（设置见 docs/PUBLISHING.md 第六节） |
| `npm run eval` | 评测：用人工判断过的样本检查打分、扫描门槛，报告在 `daily-feed/internal/eval/`（tick 会自动跑） |
| `npm run doctor` | 自检：定时任务是否在跑、信源、告警、数据完整性、git（`-- --net` 再检查代理） |
| `npm run collect -- --only pubmed,ctgov` | 只采集部分信源 |
| `npm run judge -- --limit 20` | 只判断 20 条（试提示词时省钱） |
| `npm run compose -- --day 2026-10-26` | 重新编排某一期（不重新采集和判断） |

## 目录

```
config/      信源、门槛与日报规格、分类、关注词、模型
prompts/     预筛、评分、结构化、写作、同事件、导语的提示词（改标准改这里）
src/         collect/ 采集  judge/ 判断  compose/ 编排  run.ts 命令入口
data/        raw/ 原始条目  judged/ 判断结果  health/ 信源健康  terms/ 术语台账  llm-usage/ 模型用量  state/ 去重与状态
daily-feed/  日报
```

本项目参考了 [AIHOT](https://github.com/KKKKhazix/AIHOT)（MIT 许可）的判断方法；`src/lib/dates.ts` 与 `src/lib/url.ts` 移植自 AIHOT，文件内注明了出处。
