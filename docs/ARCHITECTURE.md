Reality version: W19 | Last verified: 2026-12-22 by Codex

# AIHOT-MedTech 架构 v0.2

专科预筛检查药物信号时先归一化 FDA 英文全称。此前预筛拦截的条目在再次参与判断时按当前规则复查，可放行者进入常规评分。

## 三段式出刊与预览

北京时间 2026-12-23 起，预处理、截稿编排和漏跑补生成都按 `config/production.json` 中的 `threePartFrom` 启用三段式。先归并事件，依次编排综合动态、当日专科信息和快讯。三栏上限分别为 5、7、10 条，配置见 `specialty/config/three-part.json`。综合动态沿用专科流程的来源和评分。空栏省略，短稿缺少核验则不刊。正式三段式只将实际入刊事件写入出版记忆。交接校验三栏顺序、快讯清单和连续编号。

三段式公众号开篇方框在栏目条数下方按专科日历显示工作日排班，使用 12px 灰字。

用 `node specialty/scripts/preview-three-part.ts 2026-12-22` 从已核验稿件生成带原文链接的 HTML、Markdown 和纯文本。输出位于 `specialty/reports/three-part/日期/运行编号/`，不走正式发布。见[专科架构](../specialty/docs/ARCHITECTURE.md)。

本文只描述**当前的系统**。每一波改了什么见 `CHANGELOG.md`，为什么这样定见 `DECISIONS.md`。
标注“规划中（Wn）”的部分还没有实现。

## 两版日报的运行边界

根目录的 `src/run.ts` 按北京日期和 `config/production.json` 选择唯一流程。2026-12-22 起，`src/ops/specialty.ts` 通过子进程运行专科流程。12 月 22 日期次保留②。沿用根目录 .env、30 分钟 tick 和公众号草稿接口。专科使用独立预算、缓存和出版记忆，见[专科架构](../specialty/docs/ARCHITECTURE.md)。

工作日 00:00、07:30 起各预采集、判断和核验一次，不写出版记忆。按专科日历 08:00 截稿，晨间预处理完成后只做规则编排。若晨间漏跑或前次生成失败则走完整流程。生成最多 3 次，空刊不交接。周末 08:00 后只采集和判断一次。专科调度不执行 general 的采集、评测、邮箱反馈或自动应用建议。

`specialty/data/state/issues/日期.json` 指向已完成的正式归档。根目录校验完整标志、JSON 哈希与核验段落，依照 highlightIds 生成公众号图文、微信简报和反馈编号。草稿失败只重试投递，沿用每日 6 次上限。09:00 人工群发。Git 自动备份范围仍为根目录 data/ 和 daily-feed/，专科历史保留在本机。

## 这个系统做什么

常开的 Mac Mini 每天自动从 Tech Radar 验证过的信源采集外科医疗器械的更新，全部归档；由大模型（DeepSeek）判断每条是否属于范围、对器械从业者有多重要，并写好中文标题与摘要；周一至周五北京时间 07:45 按规则编排成一份日报（`daily-feed/`），自动放入公众号草稿箱，由 ZL 在 09:00 检查并手动群发。反馈、评测和校准建议由 ZL 确认后使用。

**核心交付是一份高质量的日报。** 本项目的重点是让它背后的“采集 → 判断”高效、可靠。

## 总体流程

```
launchd 每 30 分钟运行 npm run tick（加载时不立即执行，分钟随载入时间变化）
   ├─ 平时：每 2 小时一轮 采集 → 判断
   ├─ 出刊前 60 分钟内：每轮都采集 → 判断（出刊那一轮只需收尾）
   └─ 周一至周五北京时间 07:45 之后、当天还没出刊：采集 → 判断 → 编排 → 放公众号草稿 → 本地 git 提交

① 采集 src/collect/        9 个信源（config/sources.json）
   统一成 Item → 去重（条目 ID / 规范网址 / DOI / PMID）→ data/raw/YYYY/MM/<北京日期>.jsonl（全部保留）
   CT.gov 的状态基线 → data/state/ctgov-status.json
   每个信源每轮一条健康记录 → data/health/

② 判断 src/judge/          只判断“属于下一期”的条目（出刊范围，见下）；每个信源每天不超过 dailyCap
   预筛 → [打分 ×2 + 结构化]（并行）→ 平均分 ≥ writeFloor 时写中文文案
   → data/judged/YYYY/MM/<北京日期>.jsonl（落选的也保存）；术语 → data/terms/ledger.jsonl

③ 编排 src/compose/        出刊范围内、判断过的条目 → 归并同一事件 → 头条 / 四个栏目 / 补位 / 快讯 → 导语
   → daily-feed/YYYY/<日期>.json（正本）、.md（公众号版）、internal/<日期>.md（内部版）
   → data/state/reported.json（用过 / 考虑过的条目，防止重复）

④ 反馈 src/feedback/        微信 Hermes / 命令行 → data/feedback/judgments.jsonl；历史邮件回复仍可读取，“同意 P1”→ decisions.jsonl
                            → 参考示例（版本记在每条判断里）；“漏了”诊断 → data/feedback/diagnoses.jsonl（W3）
                            → 评测、《编辑建议》（规划中，W4）
⑦ 公众号 src/publish/       方案一（D-023）：自动放草稿，ZL 手动群发；公众号正文不含邮件的内部管理内容
⑧ 邮件 src/publish/email.ts  已于 2026-11-03 首次真实群发后关闭（email.enabled=false）
⑤ 运行记录与告警 src/ops/    data/runs/、内部版顶部告警、npm run doctor（W2）
```

## 一、采集

| 信源 | 方式 | 分级 | 状态 | 说明 |
|---|---|---|---|---|
| ClinicalTrials.gov | API v2 | T1 | active | 器械类干预；新注册 / 状态变化 / 结果发布；每天最多 80 条进入判断 |
| PubMed | E-utilities | T1 | active | “外科 × 器械/技术 × 证据类型”查询，每天最多 40 条进入判断 |
| Nature Surgery | RSS 1.0 | T2 | active | feed 里混有多年前的文章，靠出刊范围挡掉 |
| MedTech Intelligence、Med-Tech Insights、Medical Device Network | RSS | T2 | active | 整条 feed 全收，由预筛判断相关性 |
| BioWorld、MassDevice | RSS | T2 | probe | 经本机代理返回 403；只报错，不绕过 |
| Med Device Online | 列表页 | T2 | probe | 列表页规则未配置（W5） |

- **网络**：海外信源经本机代理（`.env` 的 `HTTPS_PROXY`，Node 以 `--use-env-proxy` 启动）；DeepSeek、Kimi 直连（`NO_PROXY`）。请求带诚实的 User-Agent，失败自动重试 2 次（网络错误、超时、429、5xx）。
- **去重**：条目 ID（信源 + 标识符或网址哈希）、规范网址、DOI、PMID，任一命中即视为已采集（`data/state/seen.json`）。CT.gov 同一个试验会产生多个事件，只按事件 ID 去重。
- **CT.gov 企业器械试验识别**：
  1. 规则层：主要发起方类别 `INDUSTRY` → 企业发起；任一合作方为 `INDUSTRY` → 医院/学术发起·企业参与；`NIH/FED/OTHER_GOV` → 政府/其他；`OTHER` 但名称像公司 → 交给模型。
  2. 模型层：在结构化这一步顺带判断，不多调一次模型。
  3. 状态变化与上一次看到的状态比对；第一次见到的老试验只记基线、不报告。
- **旧文标签**：发现时已发布超过 48 小时的条目标为 `stale`，只用于健康统计；进不进日报由出刊范围决定。

## 二、出刊范围（W1，D-013）

“下一期收录哪些条目”只在 `src/compose/scope.ts` 定义一次，判断和编排共用：

| 情况 | 规则 |
|---|---|
| **日常**：上一期在 72 小时内出过刊，或正常跨周末接续周五刊 | ① 上一期出刊之后才**第一次采集到**的条目；② 有具体时刻的，发布时间 ≥ 上一期出刊 − 6 小时；只有日期的（CT.gov、PubMed），日期 ≥ 上一期出刊那天（UTC）− 1 天 |
| **补追期**：第一期，或非计划间隔超过 72 小时 | 采集时刻和发布时间都最多往前追 72 小时；内部版顶部标明 |

- 不重复：每条只在它第一次被采集到之后的那一期出现；不漏：出刊前最后一轮采集到的也算。
- 省钱：判断只处理范围内的条目，feed 里的旧稿不会被送进模型。
- 参数在 `config/selection.json` 的 `edition`：`startGraceHours`、`dateOnlyGraceDays`、`catchUpHours`。

## 三、判断

- **读者**：器械行业从业者（产品、注册、临床、市场、商务、研发），兼顾投资人。
- **预筛**（`prompts/prefilter.md`）：只拦明显无关的（纯药物、非器械、营销推广）；拿不准的放行。
- **打分**（`prompts/score.md`）：同一标准独立打两次分（temperature 0.8），取平均；五个维度按事件类型加权；打分时不提供来源名称。门槛按信源分级：T1 60 / T1.5 65 / T2 76（`config/selection.json`，D-009：一周后再校准）。
- **结构化**（`prompts/structure.md`）：事件类型、专科、技术、公司、地区、监管阶段、关键事实、术语、试验发起方类型。分类只能从 `config/taxonomy.json` 选；术语优先复用已知术语。
- **写作**（`prompts/write.md`）：平均分 ≥ 50 才写：中文标题、结论先行的摘要、为什么值得关注、快讯句。
- **参考示例**：最近 8 条人工判断自动注入打分提示词（入口在 W3 上线后才有数据）。
- **关注词表**（`config/watchlist.json`）：已启用的术语注入打分与写作提示词；目前全部未启用。
- **模型与成本**：DeepSeek `deepseek-flash`（关闭思考模式），每一步可单独换模型（`config/models.json`）。每次调用按“模型 + 输入”缓存（`.cache/llm/`），重跑不重复付费；每天最多 1500 次、10 元，超过就停；用量记在 `data/llm-usage/`。首跑实测：100 次调用约 0.39 元。
- **失败处理**：单条失败留在队列，下一轮重试；预算用完或模型未配置时整轮停止并记日志。

## 四、编排

| 部分 | 规则 |
|---|---|
| 头条 | 分数最高的一条 |
| 正文 | 过门槛的，最多 12 条，同一信源最多 2 条；不足 8 条时用接近门槛（≥ 50 分）的补位 |
| 栏目 | 监管与审批 / 产品与商业 / 临床试验 / 研究前沿（按事件类型，`config/taxonomy.json`） |
| 快讯 | 其余写好文案的，最多 10 条 |
| 归并 | 同一事件只留分数最高的一条，其他来源标“另见”；7 天内报过的同一事件跳过，后续进展标“进展”。先用规则（NCT / PMID / DOI、标题相似度），拿不准的才问模型 |
| 导语 | 模型写，出现条目里没有的拉丁字母名称或关键数字就改用模板 |
| 内部版 | 告警 → 刊物正文 → 运行数字 → 信源健康 → 见报条目的分数 → 差一点入选 → 企业发起/参与的器械试验 → 新兴术语 → 反馈与诊断 → 本期范围内全部候选 |

同一期可以重跑（`npm run compose -- --day <日期>`），结果一致。

**日报 JSON 是对发布侧的接口**（`daily-feed/YYYY/<日期>.json`，类型见 `src/compose/index.ts` 的 `Edition`）：发布、简报、反馈命令都读它。字段只加不改；`window` 表示本期实际覆盖的时段。

## 五、术语涌现（D-010）

结构化抽出的术语记入台账；8 周内出现 ≥ 10 次、并覆盖 ≥ 2 种信源类型的新术语列在内部版。收录 / 忽略的确认入口在 W3–W4。

## 六、反馈与校准

- **记录**（W6，D-022）：ZL **回复日报邮件**，每行一条：“👍2 / +2、👎5 太水 / -5、3 改80、漏了 <链接> 说明”，写入 `data/feedback/judgments.jsonl`（`origin: "email"`，只增不改，带当时的标题和系统分快照）。微信 Hermes（D-016）保留为备用入口。
  - 读信：`src/publish/imap.ts`（无依赖 IMAP，`imap.mail.me.com:993`，与发信同一账号和 App 专用密码；只读，`BODY.PEEK`，不标已读、不删）。随采集轮次一起查（平时每 2 小时，出刊前 1 小时每轮），判断这一轮就能用上新的参考示例。手动：`npm run inbox`。
  - 只认发件人在 `EMAIL_FEEDBACK_FROM`（默认 `EMAIL_TO`）里、并且是回复日报邮件的信（In-Reply-To / References 带日报的 Message-ID `aihot-medtech-<日期>-…`，或主题是某期日报）；编号按那一期。引用原信、签名之后的内容不读（`src/feedback/mime.ts`、`email-reply.ts`）。
  - 每封处理完马上记 UID 与 Message-ID（`data/state/inbox.json`），不重复；处理结果追加到 `data/feedback/inbox.jsonl`；随即回一封回执（“记下 N 条，M 条没处理”）。下一封日报开头再汇总：“已收到你的 N 条反馈 / 已落地 P1”。
  - 也认：“补发 10-28”（重发那一期的邮件）。
- **拍板**（W6）：需要 ZL 决定的事登记在 `data/state/proposals.json`（`src/feedback/proposals.ts`），编号 P1、P2…，日报邮件里列在“待你决定”。ZL 回“同意 P1 / 不同意 P2 理由”，记到 `data/feedback/decisions.jsonl`。
  - 换文件类的（例如评测过的候选提示词替换正式提示词）：tick 在部署窗口外（北京时间 06:30–09:00 以外，`config/ops.json` 的 `freeze`）自动落地：替换文件 → `docs/DECISIONS.md` 追加一条 → 开发记录 → 本地提交（`src/feedback/apply.ts`）。
  - 其余（加信源、改查询、换模型）由编码 agent 落地后 `npm run proposals -- applied P3 <说明>`；落地前邮件里一直显示“已同意、待落地”。
- **参考示例**：最近 8 条带标题的人工判断注入打分提示词。每条判断的 `promptVersions.examples` 记下当时用的示例版本（没有示例时为 `none`），内部版可以核对反馈是否已生效（W3）。
- **“漏了”诊断**（W3，`src/judge/missed.ts`）：每轮 tick 处理新的“漏了”反馈（没有就不花钱），沿流水线找出卡在哪一步，写入 `data/feedback/diagnoses.jsonl`：

  | 环节 | 含义 | 后续用途 |
  |---|---|---|
  | uncovered | 网站不在信源里 | 信源建议（D-006：只记录） |
  | not_collected | 网站在信源里，但这条没出现在 feed / 接口里 | 检查信源的抓取方式 |
  | out_of_scope | 采到了，但第一次采到时已是旧稿或没有日期 | 检查出刊范围参数 |
  | not_judged | 在范围内但没判断（超过每日上限 / 模型出错） | 检查 dailyCap |
  | blocked | 预筛拦下 | 校准预筛 |
  | low_score | 分数低于门槛 | 评分标准与门槛的校准样本（W4） |
  | not_used | 过了门槛但编排时没用上 | 检查归并与版面 |
  | used | 其实已经见报 | — |

  没采到的链接会现场抓取，按当前标准判断一次（约 4 次模型调用），看系统现在会不会选它。也可以手动运行 `npm run diagnose -- <链接>`。
- **内部版第八节“反馈与诊断”**：最近 7 天的反馈统计、你和系统意见不一致的条目（👎 了见报的、改分相差 ≥ 15）、“漏了”诊断、参考示例是否已用于本期打分。
- **评测**（W4a，`src/eval/`）：用人工判断过的样本检查“判断”这一层。
  - 样本：Tech Radar 的历史审核一次性导入 `data/eval/gold-techradar.jsonl`（加星或“确认 + 战略价值高”→ 应该见报；确认 → 值得看；以器械相关性弱 / 分量不够拒绝 → 不该见报；以“不属于神外”拒绝 → 范围差异，不计入指标；Tech Radar 的 AI 评审自动落定的不导入，只用人的判断）；ZL 的反馈每次现读（👍 值得看、👎 不该见报、漏了 → 应该见报、改分按分数归类）。
  - 材料：和日常一样——PubMed 按 PMID 取摘要、CT.gov 按 NCT 号取登记信息、反馈条目用当时的原始条目；取不到的退回“标题 + 摘要”并在报告中标明。缓存在 `data/eval/items.jsonl`。
  - 打分：只做预筛和两次打分，不带参考示例（防止反馈条目被自己的示例泄题）；有调用缓存，提示词不变时重评不花钱。模型用量与日常合并记账。
  - 指标：按门槛分组（研究与试验 T1 / 媒体 T2），当前门槛下“应该见报的过门槛”“值得看的过门槛 / 达到写作线”“不该见报的误入”“精确率”，并从 40 到 90 扫描门槛，给出 F1 最高的位置（正负例都 ≥ 5 条才给）。
  - 何时跑：tick 在当天这期出完、这一轮不采集、当天用量低于预算一半时，如果样本变了、预筛/打分提示词或门槛变了、或距上次满 7 天，就评测；每轮最多 8 分钟，没评完下一轮接着评。手动：`npm run eval`。
  - 输出：报告 `daily-feed/internal/eval/<日期>.md`，明细 `data/eval/runs/<日期>.json`，状态 `data/state/eval.json`。
- **规划中（W4b）**：每周《编辑建议》（评测 + 反馈 + 信源健康 + 术语），确认后落地并记录。
- 护栏：系统能自己做的只有轮换参考示例；门槛、提示词、查询、信源、术语的任何变化都要 ZL 确认（D-008）。

## 七、运行与可靠性（W2）

- **定时**：`ops/install-launchd.sh` 安装前校验 plist，RunAtLoad 关闭，每 30 分钟 `npm run tick`。出刊前 60 分钟内（`config/selection.json` 的 `prePublishMinutes`）每轮都采集判断，工作日 07:45 后首轮出刊、放草稿，周末照常采集评分。
- **运行锁**：`.cache/tick.lock` 记录进程号和时间；上一轮的进程已经不在、或超过 `lockStaleHours`（2 小时），就清除残留锁继续，不会因为一次异常退出而停摆。
- **单步出错不中断**：tick 里的采集、判断、编排各是一“步”；采集或判断出错只记录，到出刊时间照样用已有的内容出刊。
- **运行记录**：每次运行（包括无事可做的 tick）追加一条到 `data/runs/YYYY/MM/<北京日期>.jsonl`：命令、开始与结束时间、每一步是否成功、耗时和摘要（新增条数、判断条数、失败条数、是否被预算打断），无事可做时写明原因。以此确认定时任务确实在跑。
- **告警**（`src/ops/alerts.ts`，阈值在 `config/ops.json`），写在内部版最顶部，`npm run doctor` 也会列出：

  | 告警 | 条件 |
  |---|---|
  | 信源连续失败 | active 信源连续 3 次采集失败（probe 信源不告警） |
  | 代理可能断开 | 最近一轮所有 active 信源都是网络错误 |
  | 判断提前停止 | 24 小时内判断被预算上限或模型配置打断 |
  | 判断失败偏多 | 24 小时内单条判断失败 ≥ 5 次 |
  | 运行步骤出错 | 24 小时内有任何一步失败 |
  | 预算接近上限 | 当天用量到上限的 80% |
  | 定时任务可能没在跑 | 上一次运行距今超过 90 分钟 |
  | 本期未判断 / 版面不足 | 范围内有条目没判断；正文（含头条）少于 9 条 |

- **自检** `npm run doctor [-- --net]`：环境（Node、密钥、代理；`--net` 时检查代理端口）、定时任务（上一次运行、24 小时 tick 次数）、出刊（最近一期、下一期范围）、每个信源的连续失败次数、告警、数据完整性（JSONL 可解析、原始条目 ID 唯一且字段齐全、判断结果对得上原始条目和索引、状态文件可读）、git 状态、磁盘占用。有 ❌ 时退出码为 1。
- **幂等**：采集靠去重、判断靠已判断索引（`data/state/judged.json`）和调用缓存、编排靠 `reported.json`，都可以安全重跑。
- **备份**：出刊后在本地 `git commit` data/ 与 daily-feed/；是否推送由 `config/ops.json` 的 `git.push` 决定（目前为 false，D-017）。
- **邮件（已停止，W7）**：ZL 于 2026-11-03 确认第一次公众号真实群发成功，`config/publish.json` 的 `email.enabled=false`；tick 不再发送日报或邮件告警（D-023）。历史 SMTP、重试、状态与邮件反馈代码仍保留，恢复需 ZL 确认。
  - 手动预览与测试仍可用；开发记录：`npm run note -- <波次> <一两句>`。
- **日志**：`ops/logs/<北京日期>.log`（不进 git）。

## 八、目录

```
config/      sources.json  selection.json  taxonomy.json  watchlist.json  models.json  ops.json（运行与告警）  publish.json（推送规则统一管理：公众号开关、工作日 09:00、人工确认、邮件开关）
prompts/     prefilter  score  structure  write  same-event  lede（.md）
src/
  collect/   index.ts（调度、去重、归档、健康） rss.ts  pubmed.ts  ctgov.ts  web-list.ts
  judge/     index.ts（流水线、待判断队列） llm.ts（调用、缓存、预算） prompts.ts  material.ts  priority.ts  terms.ts  missed.ts（“漏了”诊断）
  compose/   index.ts（选稿、归并、版面、导语） scope.ts（出刊范围） similar.ts（同一事件规则） render.ts
  lib/       types.ts  config.ts  paths.ts  time.ts  dates.ts  xml.ts  http.ts  jsonl.ts  text.ts  url.ts  ids.ts  log.ts
  ops/       runs.ts（运行记录） alerts.ts（告警规则） doctor.ts（自检与数据完整性）
  publish/   index.ts（草稿） email.ts（日报邮件、告警邮件） mail.ts（SMTP 设置与 MIME） smtp.ts（无依赖 SMTP 客户端） status.ts（系统状况） wechat-*.ts brief.ts
  ops/notes.ts  开发记录（进邮件的“最近完成的开发”）
  publish/imap.ts  无依赖 IMAP 客户端（W6）
  feedback/  cli.ts（反馈命令） mime.ts（解析收到的邮件） email-reply.ts（邮件回复：反馈、拍板、回执） proposals.ts（待你决定） apply.ts（落地同意的事项）
  feedback/  反馈命令（发布对话维护，见 docs/PUBLISHING.md）
  eval/      gold.ts（评测样本：Tech Radar 导入、反馈） run.ts（取材料、打分、指标、门槛扫描、报告）
  run.ts     命令入口：tick / daily / collect / judge / compose / status / doctor / diagnose / eval（以及发布侧的 publish / email / brief / feedback）
scripts/     check-network.ts  models-list.ts
tests/       collect.test.ts  pipeline.test.ts  ops.test.ts  feedback.test.ts  eval.test.ts  publish.test.ts / email.test.ts（发布侧）  fixtures/
data/        raw/  judged/  health/  runs/  llm-usage/  terms/  feedback/  eval/  state/（git 管理）
daily-feed/  YYYY/<日期>.{json,md}  internal/<日期>.md  internal/eval/<日期>.md
ops/         install-launchd.sh  logs/（不进 git）
.cache/      llm/ 调用缓存、tick.lock（不进 git）
```

## 九、已知风险

- **媒体覆盖偏薄（10-27 实测）**：MassDevice 对代理出口一直 403，BioWorld 大部分时间 403；能用的媒体源 24 小时只有个位数新稿（10-27 那期：Medical Device Network 2 条、Med-Tech Insights 1 条、BioWorld 4 条，MedTech Intelligence 与 Nature Surgery 0 条新稿）。正文因此只有 4 条（目标 8–12）。这是信源问题，不是门槛问题，需要 ZL 决定是否扩源（D-006）。
- Med Device Online 首页的“Latest Headlines”多为几个月前的企业新闻稿（例如 7 月 1 日的稿件），接入也补不了量，暂留 probe。
- PubMed 查询命中的多为个案报告和小样本研究（首跑 28 篇最高 47 分），性价比待 W5 调整。
- CT.gov 发起方类别不总准确，模型兜底的效果待真实数据检验。
- 事件归并 v1 偏保守：同一事件不同说法的报道可能各出一条。
- 评测样本（Tech Radar）偏神外、拒绝样本少，需要反馈补足。
- 出刊范围依赖上一期的出刊时刻：手动删除 `daily-feed` 里的期次会改变下一期的范围。
